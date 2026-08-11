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

## Flow overview

The import is a single Lambda that runs everything sequentially in one
invocation. There is **no** Step Functions state machine and **no** schedule or
event trigger: an operator invokes it from the AWS console or CLI.

```mermaid
flowchart TD
  invoke["Manual invoke (console / CLI)"] --> resolve{"Instance id available?"}
  resolve -->|no| fail1["Throw: MissingInstanceId"]
  resolve -->|yes| describe["Connect DescribeInstance (alias)"]
  describe --> campaigns["Upsert inbound then outbound campaign"]
  campaigns -->|failure| fail2["Throw: campaigns are a prerequisite"]
  campaigns -->|ok| list["Connect ListPhoneNumbersV2 (paginated)"]
  list --> parse{"Per number: E.164 supported?"}
  parse -->|no| skip["Skip and count"]
  parse -->|yes| ani["Upsert ANI"]
  ani --> more{"More numbers?"}
  skip --> more
  more -->|yes| parse
  more -->|no| errs{"Any per-number errors?"}
  errs -->|yes| fail3["Log summary, then throw"]
  errs -->|no| done["Return summary"]
```

The Connect instance id is the seed for everything: it selects which numbers are
listed and it derives both OutboundIQ campaign ids. It comes from the
`CONNECT_INSTANCE_ID` environment variable, or from `instanceId` on the
invocation event when an operator overrides it.

## Data pulled from Amazon Connect

Two read-only Connect APIs are called, and the Lambda's IAM policy grants only
those two actions: `connect:DescribeInstance` and `connect:ListPhoneNumbersV2`.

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

Both resources live under the OutboundIQ `/custom` base path. The base URL comes
from the `outboundiq/api-base-url` SSM parameter (default
`https://api.outboundiq.cloud`, cached ~60s) and the API key comes from Secrets
Manager (cached ~5m), sent as `Authorization: Bearer <key>`. Each request has a
10 second timeout.

| Call | Method | Path | Payload |
|------|--------|------|---------|
| Create campaign | `POST` | `/custom/campaigns` | Campaign |
| Update campaign | `PUT` | `/custom/campaigns` | Campaign |
| Create ANI | `POST` | `/custom/anis` | ANI |
| Update ANI | `PUT` | `/custom/anis` | ANI |

Campaigns and ANIs are both written with the same upsert rule: attempt the
`POST`, and if OutboundIQ rejects it with a client error other than `401`/`403`,
re-send the identical payload as a `PUT`. Server errors, timeouts, and
authentication failures propagate instead. The summary counts these separately
as `created` and `updated`.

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

A `dryRun: true` invocation logs the campaigns and ANIs it would write and makes
no OutboundIQ calls at all, so `created`, `updated`, and `campaignsEnsured` all
stay at zero while `fetched` and `skipped` still reflect the real Connect data.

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
| Campaign upsert fails | Throws; numbers are never listed | `CampaignError` |
| `ListPhoneNumbersV2` fails | Throws; campaigns are already ensured | (Lambda `Errors`) |
| One ANI upsert fails | Logged and counted, loop continues | `AniError` |
| One ANI upsert fails on auth | Logged and counted, loop continues | `AuthFailure` |
| Any per-number error at the end | Full summary logged, then throws | (Lambda `Errors`) |

Success counters are `CampaignEnsured`, `NumbersFetched`, `AniCreated`, and
`AniUpdated`. `AuthFailure` has a dedicated CloudWatch alarm, as does the
function's `Errors` metric, so a partial run pages an operator rather than
returning a success payload someone has to read.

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
4. **The import is manual-invoke only.** OutboundIQ drifts from Connect from the
   moment a number is claimed or released until an operator re-runs the Lambda.
   Closing this would mean an EventBridge schedule, or reacting to Connect phone
   number lifecycle events.
5. **Campaign names track the instance alias.** Renaming the Connect instance
   alias renames both campaigns on the next run, since `name` is derived rather
   than stored. The `id` is stable, so this is cosmetic, but it makes the
   OutboundIQ campaign name an unreliable label to reference elsewhere.
