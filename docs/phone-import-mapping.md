# Phone Number Import Mapping: Amazon Connect to OutboundIQ

This document is the field-level reference for the `number-import` Lambda: what
it reads from Amazon Connect and how each value maps onto the OutboundIQ API
calls it makes. It complements the [Deployment Runbook](deployment-runbook.md),
which covers how to run the import, and the
[Operators Manual](operators-manual.md), which is the reference for the SSM
parameters and the API key secret.

Scope is the import path only. The real-time ANI lookup (`/assignment`) and
post-call dial reporting (`/dials`) are separate flows documented in the
[workflow-outbound-campaign README](../workflow-outbound-campaign/README.md).
The import does, however, register the dispositions that `/dials` requires — see
[Disposition mapping](#disposition-mapping) — so it is a prerequisite for dial
reporting as well as for ANI assignment.

## Flow overview

The import is a single Lambda that runs everything sequentially in one
invocation. There is **no** Step Functions state machine. An EventBridge
Scheduler schedule invokes it nightly at 02:00 `America/New_York` with
`{ "dryRun": false }`; an operator can also invoke it from the AWS console or CLI
at any time. It does not react to Connect phone-number lifecycle events, so a
number claimed or released during the day is picked up on the next nightly run.

```mermaid
flowchart TD
  invoke["Nightly schedule, or manual invoke (console / CLI)"] --> resolve{"Instance id available?"}
  resolve -->|no| fail1["Throw: MissingInstanceId"]
  resolve -->|yes| describe["Connect DescribeInstance (alias)"]
  describe --> campaigns["Upsert inbound then outbound campaign"]
  campaigns -->|failure| fail2["Throw: campaigns are a prerequisite"]
  campaigns -->|ok| dispos["Upsert every disposition (count failures, continue)"]
  dispos --> list["Connect ListPhoneNumbersV2 (paginated)"]
  list --> parse{"Per number: E.164 supported?"}
  parse -->|no| skip["Skip and count"]
  parse -->|yes| ani["Upsert ANI"]
  ani --> more{"More numbers?"}
  skip --> more
  more -->|yes| parse
  more -->|no| errs{"Any per-item errors?"}
  errs -->|yes| fail3["Log summary, then throw"]
  errs -->|no| done["Return summary"]
```

The Connect instance id is the seed for everything: it selects which numbers are
listed and it derives both OutboundIQ campaign ids. It comes from the
`CONNECT_INSTANCE_ID` environment variable, or from `instanceId` on the
invocation event when an operator overrides it.

## Data pulled from Amazon Connect

Two read-only Connect APIs are called, and `connect:DescribeInstance` plus
`connect:ListPhoneNumbersV2` are the only Connect actions the Lambda's IAM policy
grants. (It also holds SSM read on `outboundiq/*` and read access to the API key
secret, which is what the sections below rely on.) The Connect statement is scoped
to the account and region rather than to a single instance ARN, because
`ListPhoneNumbersV2` does not support resource-level scoping.

### `DescribeInstance`

Called once, with `InstanceId`, purely to give the OutboundIQ campaigns a
human-readable name.

| Response field | How it is used |
|----------------|----------------|
| `Instance.InstanceAlias` | Trimmed and used as the campaign name base. When absent or blank, the instance id is used instead and a warning is logged. |

Every other field on the instance (ARN, status, service role, timestamps,
enabled attributes) is ignored.

### `ListPhoneNumbersV2`

Called with `InstanceId` and `MaxResults: 1000`, looping on `NextToken` until it
comes back absent, so all pages are collected before any ANI is written. This
returns the numbers **claimed to the instance**.

| Response field | How it is used |
|----------------|----------------|
| `ListPhoneNumbersSummaryList[].PhoneNumber` | The only value read from each summary. Expected in E.164 and split into the OutboundIQ `country_code` and `number`. |
| `NextToken` | Pagination cursor for the next request. |

The remaining `ListPhoneNumbersSummary` fields are deliberately not read:
`PhoneNumberId`, `PhoneNumberArn`, `PhoneNumberCountryCode`, `PhoneNumberType`,
`TargetArn`, `InstanceId`, `PhoneNumberDescription`, `Status`, and `Tags`. The
country code in particular is derived from the `PhoneNumber` prefix rather than
taken from `PhoneNumberCountryCode`, because OutboundIQ expects the dialing
prefix (`+1`) rather than the ISO country code (`US`).

## OutboundIQ API calls

All three resources live under the OutboundIQ `/custom` base path. The base URL
comes from the `outboundiq/api-base-url` SSM parameter (default
`https://api.outboundiq.cloud`, cached ~60s) and the API key comes from Secrets
Manager (cached ~5m), sent as `Authorization: Bearer <key>`. Each request has a
10 second timeout.

| Call | Method | Path | Payload |
|------|--------|------|---------|
| Create campaign | `POST` | `/custom/campaigns` | Campaign |
| Update campaign | `PUT` | `/custom/campaigns` | Campaign |
| Create dispo | `POST` | `/custom/dispos` | Disposition |
| Update dispo | `PUT` | `/custom/dispos` | Disposition |
| Create ANI | `POST` | `/custom/anis` | ANI |
| Update ANI | `PUT` | `/custom/anis` | ANI |

All three are written with the same upsert rule: attempt the `POST`, and if
OutboundIQ rejects it with a client error other than `401`/`403`, re-send the
identical payload as a `PUT`. Server errors, timeouts, and authentication
failures propagate instead.

The summary reports the create-versus-update split for dispositions
(`dispositionsCreated` / `dispositionsUpdated`) and ANIs (`created` / `updated`).
Campaigns do not: both are counted together as `campaignsEnsured`, which increments
once per successful upsert regardless of which verb succeeded.

## Campaign mapping

Two campaigns are ensured before any number is imported, so that the ANIs have a
pool to belong to. For instance id `I` with alias `A`:

| Campaign | `id` | `name` | `type` | `inbound_pool_id` |
|----------|------|--------|--------|-------------------|
| Inbound | `<I>-inbound` | `<A> Inbound` | `Inbound` | (omitted) |
| Outbound | `<I>-outbound` | `<A> Outbound` | `Outbound` | `<I>-inbound` |

The `-inbound` / `-outbound` derivation is shared with the `ani-lookup` handler
so both components agree on the campaign ids; see the
[Operators Manual](operators-manual.md#producer--consumer-overview) for how the
outbound id is reused as the `/assignment` `dialer_campaign`.

Ensuring the campaigns is a hard prerequisite: if either upsert fails, the
invocation aborts before `ListPhoneNumbersV2` is called, because ANI creates
would be rejected for a missing campaign.

## Disposition mapping

OutboundIQ requires a dispo to exist before `POST /dials` will accept it, so the
import registers the full set on every run. This is what makes the post-call
pipeline work; without it every reported dial carries a `disposition_name`
OutboundIQ has no record of.

Unlike campaigns and ANIs, none of this comes from Connect at runtime. Amazon
Connect has **no API that enumerates dispositions** — AWS documents them as "a
pre-defined list that you provide" — so the list is a static registry in
`src/common/dispositions.ts`, duplicated verbatim in both workflow components and
guarded by a drift test.

### Why the names look like Connect enums

The Dials API takes `campaign_id` but `disposition_name`: campaigns are matched
on the id we register, dispositions on the **name**. So each registered `name` is
the raw Connect value exactly as the `post-call` handler reports it, and the `id`
is free-form (`connect-` plus the lowercased name). A friendlier label would
break the match. A reachability test in `workflow-outbound-campaign` asserts the
two sets are identical in both directions, so neither side can be edited alone.

### The registry

Every entry is `type: "System"` and `success: false`. A machine cannot know
whether a call succeeded commercially, so `success` is reserved for the agent
dispositions we do not register yet. `contact` is true only where a human was
demonstrably on the line — a voicemail we reached is not contact with the
prospect.

| Source | `name` values | `contact` |
|--------|---------------|-----------|
| Answering-machine detection | `VOICEMAIL_BEEP`, `VOICEMAIL_NO_BEEP`, `AMD_UNANSWERED`, `AMD_UNRESOLVED_SILENCE`, `SIT_TONE_BUSY`, `SIT_TONE_INVALID_NUMBER`, `SIT_TONE_DETECTED`, `FAX_MACHINE_DETECTED`, `AMD_ERROR` | false |
| Voice `DisconnectReason`, connected | `CUSTOMER_DISCONNECT`, `AGENT_DISCONNECT`, `THIRD_PARTY_DISCONNECT`, `BARGED` | true |
| Voice `DisconnectReason`, not connected | `CONTACT_FLOW_DISCONNECT`, `OTHER`, `TELECOM_BUSY`, `TELECOM_NUMBER_INVALID`, `TELECOM_POTENTIAL_BLOCKING`, `TELECOM_UNANSWERED`, `TELECOM_TIMEOUT`, `TELECOM_ORIGINATOR_CANCEL`, `TELECOM_PROBLEM`, `CUSTOMER_NEVER_ARRIVED` | false |
| Outbound campaign `DisconnectReason` | `EXPIRED`, `OUTBOUND_DESTINATION_ENDPOINT_ERROR`, `OUTBOUND_RESOURCE_ERROR`, `OUTBOUND_ATTEMPT_FAILED`, `OUTBOUND_PREVIEW_DISCARDED`, `OUTBUND_PREVIEW_DISCARDED` | false |
| Our fallback | `COMPLETED` | true |

`CUSTOMER_DISCONNECT` is registered as:

```json
{
  "id": "connect-customer-disconnect",
  "name": "CUSTOMER_DISCONNECT",
  "type": "System",
  "contact": true,
  "success": false
}
```

Four entries need explaining:

- **`COMPLETED`** is not a Connect value. It is what `post-call` reports when
  Connect gives no disconnect reason at all, so it has to be registered like any
  other. It counts as contact because a voice contact that reached `DISCONNECTED`
  without a failure reason had media established.
- **`OUTBUND_PREVIEW_DISCARDED`** is not a typo on our side. AWS spells it without
  the "O" on the contact-events page and with it in the contact records data
  model; both are registered so neither can arrive unmatched.
- **Chat, task, and email disconnect reasons are absent** because only voice
  contacts are reportable dials.
- **`HUMAN_ANSWERED`, `ANSWERED`, `UNDETECTED`, `AMD_NOT_APPLICABLE`,
  `AMD_UNRESOLVED` and `ERROR` are absent** because `post-call` treats them as
  uninformative and falls through to the disconnect reason, so they can never be
  reported. Note `AMD_ERROR` *is* registered; only the bare legacy `ERROR` is
  filtered, because a disposition reading "ERROR" says nothing the disconnect
  reason does not say better.

### Failure behaviour

A disposition failure does **not** abort the run the way a campaign failure does,
because dispositions gate dial reporting rather than the ANI creates that follow.
Every entry is attempted, failures are counted, and the invocation throws at the
end. A partial sync means the dials resolving to the missing names will be
rejected, so the import must be re-run until it returns clean before dial
reporting can be trusted.

## ANI mapping

The Connect `PhoneNumber` is E.164 (`[+][country code][subscriber number]`) and
is split across the two OutboundIQ fields. Non-digits in the subscriber portion
are stripped, so `+1 (561) 123-4567` and `+15611234567` produce the same ANI.

| OutboundIQ ANI field | Required | Source | Notes |
|----------------------|----------|--------|-------|
| `country_code` | yes | `PhoneNumber` E.164 prefix | Only `+1` (US/Canada) and `+44` (UK) are accepted by the API; anything else is skipped. |
| `number` | yes | `PhoneNumber` without the country code | Digits only, e.g. `+15611234567` becomes `5611234567`. |
| `inbound_group_id` | yes | Derived from the Connect instance id | The inbound campaign id, `<instanceId>-inbound`. |
| `is_branded` | no | (not sent) | Connect has no equivalent. |
| `brand_name` | no | (not sent) | Connect has no equivalent. |
| `carrier_id` | no | (not sent) | Connect has no equivalent. |

A claimed number of `+15611234567` on instance `instance-abc` produces:

```json
{
  "country_code": "+1",
  "number": "5611234567",
  "inbound_group_id": "instance-abc-inbound"
}
```

Note that ANIs are attached to the **inbound** campaign, while `ani-lookup`
requests assignments against the **outbound** campaign. The two are linked by
`inbound_pool_id` on the outbound campaign, which is what makes the imported
numbers available as outbound caller IDs.

## Numbers that are skipped

A skipped number does not fail the import; it is counted in `skipped` on the
summary and the run continues.

| Condition | Behaviour |
|-----------|-----------|
| The list entry has no `PhoneNumber` | Counted as skipped, no log line. |
| Prefix is neither `+1` nor `+44` | Warning logged with the number, `AniSkipped` metric emitted. |
| Nothing but the prefix remains after stripping non-digits | Same as above. |

A `dryRun: true` invocation logs the campaigns, dispositions, and ANIs it would
write and makes no OutboundIQ calls at all, so `created`, `updated`,
`campaignsEnsured`, `dispositionsCreated`, and `dispositionsUpdated` all stay at
zero while `fetched` and `skipped` still reflect the real Connect data.

Because it never reaches the OutboundIQ client, a dry run also never reads the API
key, so it succeeds while the secret is still `CHANGE_ME`. That makes it a usable
check of the Connect side — instance id, IAM grants, pagination, which numbers
parse — before the key has been provisioned at all.

## Re-running the import

Every write is an upsert keyed on the payload itself, so re-running the import is
safe and converges on the current Connect state for numbers that still exist.
There is no dedup step beyond OutboundIQ treating the same `country_code`,
`number`, and `inbound_group_id` as the same ANI.

There is no delete or reconciliation pass. The import only ever adds or updates.

## Failure modes and metrics

Metrics are published to the `OutboundIQ/NumberImport` namespace with
`Environment`, `Component`, and `Handler` dimensions.

| Failure point | Behaviour | Metric |
|---------------|-----------|--------|
| No instance id available | Throws before any API call | `MissingInstanceId` |
| Campaign upsert fails, for any reason including auth | Throws; dispositions and numbers are never attempted | `CampaignError` only — **not** `AuthFailure`, unlike the disposition and ANI rows below, so a campaign auth failure does not trip the `AuthFailure` alarm and surfaces through `CampaignError` and the Lambda `Errors` alarm instead |
| One disposition upsert fails | Logged and counted, registry loop continues | `DispoError` |
| One disposition upsert fails on auth | Logged and counted, registry loop continues | `AuthFailure` |
| `ListPhoneNumbersV2` fails | Throws; campaigns and dispositions are already ensured | (Lambda `Errors`) |
| One ANI upsert fails | Logged and counted, loop continues | `AniError` |
| One ANI upsert fails on auth | Logged and counted, loop continues | `AuthFailure` |
| Any per-item error at the end | Full summary logged, then throws | (Lambda `Errors`) |

Success counters are `CampaignEnsured`, `DispoCreated`, `DispoUpdated`,
`NumbersFetched`, `AniCreated`, and `AniUpdated`. `CampaignEnsured` is emitted once
after both campaigns succeed, carrying the running total of `2`, rather than once
per campaign. `AuthFailure` has a dedicated CloudWatch alarm, as does the function's
`Errors` metric, so a partial run pages an operator rather than returning a success
payload someone has to read.

Neither side is retried in-process: the Connect calls use only the AWS SDK's
default retries, and a failed OutboundIQ write is not re-attempted beyond the
single `PUT` fallback. Recovery is re-invoking the Lambda.

## Inputs

Set on the function by `infra-lambdas`. See the
[Operators Manual](operators-manual.md) for the full parameter inventory and the
CLI syntax for setting them.

| Input | Value (dev) | Purpose |
|-------|-------------|---------|
| `CONNECT_INSTANCE_ID` env var | From `/dev/connect-poc/connect/instance-id` at deploy time | Default instance to import, and the seed for both campaign ids |
| `SSM_PARAM_PREFIX` env var | `/dev/connect-poc` | Prefix for the runtime parameter reads |
| `OUTBOUNDIQ_API_KEY_SECRET_ID` env var | ARN of `dev-connect-poc-outboundiq-api-key` | API key lookup; the seeded `CHANGE_ME` value is rejected |
| `outboundiq/api-base-url` parameter | `https://api.outboundiq.cloud` | API base URL, changeable without a redeploy |

The function itself runs with a 900s timeout and 256 MB of memory — the stack
default, which `number-import` does not override despite being the only batch
workload of the four.

## Known gaps

The mapping is deliberately minimal for the POC. These are the accepted gaps:

1. **Branding fields are never populated.** Connect has no equivalent of
   `is_branded`, `brand_name`, or `carrier_id`, so imported ANIs carry none of
   them. Set branding in OutboundIQ directly, and note that a re-run's `PUT`
   sends the same reduced payload, which may clear values set out of band.
   Closing this would mean sourcing branding from somewhere other than Connect,
   for example a tag convention on the claimed number or an SSM-held default.
2. **Numbers outside `+1` and `+44` are silently dropped.** They are counted and
   warned about, but a run consisting entirely of unsupported numbers still
   reports success. An instance operating in another region would import
   nothing. Closing this would mean either broadening what the Create ANI API
   accepts or failing the run when the skip count is non-zero.
3. **There is no reconciliation or delete.** A number released in Connect stays
   an active ANI in OutboundIQ indefinitely, so OutboundIQ can dial from a
   number the instance no longer owns. Closing this would mean diffing the
   listed numbers against the campaign's existing ANIs and removing the
   difference.
4. **Drift persists until the next nightly run.** The schedule bounds it at
   roughly 24 hours rather than "until an operator remembers", but OutboundIQ is
   still stale between a number being claimed or released and 02:00 Eastern.
   Closing this would mean reacting to Connect phone number lifecycle events
   instead of polling on a timer. The nightly cadence also makes gap 3 above
   continuous: anything edited in the OutboundIQ UI that the import writes is
   overwritten the following night.
5. **Campaign names track the instance alias.** Renaming the Connect instance
   alias renames both campaigns on the next run, since `name` is derived rather
   than stored. The `id` is stable, so this is cosmetic, but it makes the
   OutboundIQ campaign name an unreliable label to reference elsewhere.
6. **No agent dispositions are registered.** Only the system-assigned outcomes
   are. This matters more than it looks: `resolveDisposition` in `post-call`
   prefers an explicit `disposition` contact attribute over everything else, and
   any value written there is by definition unregistered, so `/dials` will reject
   that dial. Nothing sets the attribute today, which is the only reason this is
   latent rather than broken. Anything that starts setting it must have its values
   registered first. Closing this would mean either a static agent list alongside
   the system one, an SSM-held list operators can edit, or Connect predefined
   attributes (`CreatePredefinedAttribute` / `DescribePredefinedAttribute`) as an
   API-enumerable source of truth shared with the agent form.
7. **A re-run overwrites dispositions edited in OutboundIQ.** The `PUT` fallback
   sends the full payload, so any `contact` or `success` flag tuned in the
   OutboundIQ UI is reset on the next import — the same out-of-band overwrite
   hazard as the ANI branding fields in gap 1. Change the registry in code
   instead.
