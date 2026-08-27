# Post-Call Disposition Reporting Architecture

How a completed Amazon Connect dial becomes a record in OutboundIQ's reporting
suite: the event source and why it was chosen, the field-level mapping, what is
deliberately dropped, the latency budget, and what has to change before this runs
at production volume.

Companion documents: [Integration Findings](integration-findings.md) for the
ANI-assignment half of the round trip, [Phone Number Import
Mapping](phone-import-mapping.md) for the disposition registry this pipeline
depends on, and [Operators Manual](operators-manual.md) for the SSM parameters
and API key secret.

## Pipeline

```mermaid
flowchart TD
  disconnect["Contact reaches DISCONNECTED"] --> bus["EventBridge default bus (aws.connect)"]
  bus -->|"rule: eventType + instanceArn"| postcall["post-call Lambda (30s)"]
  bus -.->|"delivery failure after 2 retries"| eventdlq["contact-event DLQ"]
  postcall --> enrich["DescribeContact + GetContactAttributes"]
  enrich -->|"DescribeContact fails"| rethrow["Rethrow, let EventBridge retry"]
  rethrow -.-> eventdlq
  enrich --> map["mapEventToDial"]
  map -->|"not a dial / missing fields"| drop["Drop, emit metric"]
  map --> queue["post-call SQS queue"]
  queue --> reporting["reporting Lambda (batch 10)"]
  reporting -->|"POST /dials"| oiq["OutboundIQ Dials API"]
  reporting -.->|"3 failed receives"| dlq["post-call DLQ"]
```

Both hops are defined in
[lambdas-stack.ts](../infra-lambdas/lib/stacks/lambdas-stack.ts); the handlers
are
[post-call/handler.ts](../workflow-outbound-campaign/src/handlers/post-call/handler.ts)
and
[reporting/handler.ts](../workflow-outbound-campaign/src/handlers/reporting/handler.ts).

## Why EventBridge contact events, not Kinesis CTRs

The SOW left the event source open — "Kinesis Data Stream or EventBridge,
determined during implementation". EventBridge contact events were chosen, and
the reasoning matters because the trade-off is not one-sided.

In favour of contact events:

- **No enablement step.** Connect publishes contact events to the account's
  default event bus automatically. CTR streaming requires provisioning a Kinesis
  stream and configuring data streaming on the instance, which is more
  infrastructure to stand up and more to get wrong in a customer account.
- **Earlier signal.** The `DISCONNECTED` event fires at disconnect. A CTR is
  written once the contact is finalised, which is later.
- **Cheaper at POC scale.** A rule and a Lambda, with no always-on stream
  capacity to pay for or shards to manage.

Against, and accepted:

- **Best-effort delivery.** AWS documents contact event delivery as best effort,
  so an event can in principle be lost. A Kinesis CTR stream is durable. The
  target DLQ covers delivered-but-failed events; it cannot cover an event that
  never arrives.
- **No phone numbers in the payload.** Contact events carry neither the dialed
  number nor the caller ID, so every record requires two extra Connect API calls
  to enrich. A CTR carries all of it in one payload.
- **A read-after-write window.** A contact that has only just disconnected may
  not be readable yet, which is one of the reasons enrichment failures are
  retried rather than swallowed.

The enrichment cost is the significant one at scale — see
[Production considerations](#production-considerations).

## What counts as a reportable dial

Three filters run before any mapping, all in `handler`:

1. **Event type.** Anything other than `DISCONNECTED` is ignored at debug level.
   The rule already filters on it; the handler re-checks.
2. **Channel and initiation method.** `isReportableDial` accepts voice contacts
   whose initiation method is `OUTBOUND`, `API` or `EXTERNAL_OUTBOUND`. Inbound,
   transfers, callbacks and monitoring are not dials. An **absent** method is
   treated as outbound deliberately, so a new Connect value cannot silently drop
   real dials.
3. **Resolvable instance.** No instance id in the event ARN means no campaign id
   can be derived, so the record is skipped with
   `DispositionSkippedIncomplete`.

After mapping, a fourth filter applies: `campaign_id`, `campaign_name`,
`from_number` and `to_number` are required, and a record missing any of them is
skipped with `DispositionSkippedIncomplete` rather than reported with empty
strings. The reasoning is that a dial OutboundIQ cannot attribute is worse than
no dial at all.

`campaign_name` is a tripwire rather than a real filter: the derivation below
cannot produce an empty name, so if it ever fires the derivation is broken. It
is listed because an empty name is the one failure OutboundIQ does not report —
the dial is accepted and silently never shown.

## Field mapping

`mapEventToDial` produces the `POST /dials` payload defined by
`PostDialRequestSchema` in
[types.ts](../workflow-outbound-campaign/src/common/types.ts). Sources are the
contact event `detail`, the `DescribeContact` response, contact attributes, and
contact tags. Tags are merged with the event's own tags winning.

| Dial field | Source | Notes |
|------------|--------|-------|
| `campaign_id` | `tags.campaign_id`, else `<instance-id>-outbound` | Deliberately **not** Connect's campaign UUID — OutboundIQ knows this instance by the id `number-import` created and `ani-lookup` assigns against. Console test calls have no Connect campaign and still belong to it. |
| `campaign_name` | `attributes.campaign_name`, else `tags.campaign_name`, else `<instance alias> Outbound` | **Required in practice.** OutboundIQ matches a dial on the campaign *name*, not just `campaign_id`: a dial with an empty name is accepted by the API and then never appears in the dashboard. The derived value comes from the same helper `number-import` registers the campaign with, so the two cannot disagree. |
| `agent_name` | `DescribeUser` `Username` for `detail.agentInfo.agentArn` | Empty when there is no `agentArn` at all, which is every agentless dial. The user id is the fallback only when the ARN is present but the lookup fails. |
| `from_number` | precedence below | Required. |
| `disposition_name` | precedence below | Must exist in OutboundIQ or `POST /dials` rejects it. |
| `to_number` | `DescribeContact` `CustomerEndpoint`, else `tags.to_number` | Required. |
| `datetime` | `detail.disconnectTimestamp`, else `initiationTimestamp`, else now | |
| `call_direction` | mapped from `detail.initiationMethod` | `OUTBOUND`/`API`/`EXTERNAL_OUTBOUND` to `Outbound`, `INBOUND` to `Inbound`, default `Outbound`. |
| `zip` | `attributes.prospect_zip`, else `tags.zip` | |
| `sys_created_date_original` | date part of `initiationTimestamp`, falling back to `datetime` | `YYYY-MM-DD`. |
| `total_dial_attempts` | `attributes.total_dial_attempts`, else tag | |
| `skill_name` | `DescribeQueue` `Name` for `detail.queueInfo.queueArn` | Empty when the event carries no queue info. The queue id is the fallback only when the ARN is present but the lookup fails. |
| `lead_source` | `attributes.lead_source`, else tag | |
| `dial_id` | `detail.contactId` | |

Fields resolve through `firstNonEmpty`, which skips empty strings as well as
absent values — contact tags and attributes can legitimately hold an empty
string, which `??` alone would accept and so defeat the fallback.

### Resolved names

Three of the reported fields are labels behind a Connect id, resolved by
`resolveNames` in the handler and cached per id in
[connectContact.ts](../workflow-outbound-campaign/src/common/connectContact.ts):

| Field | Call | Fallback |
|-------|------|----------|
| `campaign_name` | `DescribeInstance` (alias) | The instance id, matching `number-import` |
| `skill_name` | `DescribeQueue` | The queue id |
| `agent_name` | `DescribeUser` | The user id |

All three are stable labels, so they are resolved once per id and reused for the
life of the execution environment. The per-dial Connect call count is therefore
unchanged: still the two enrichment reads, plus a handful of lookups per cold
start.

The alias behaves differently from the other two on failure, and the difference
is the point. OutboundIQ matches on the campaign name, so a name derived from
anything else produces an accepted-but-invisible dial; a `DescribeInstance`
failure therefore emits `ContactLookupFailed` and rethrows into the EventBridge
retry, exactly as an enrichment failure does. Nothing matches on `skill_name` or
`agent_name`, so those lookups log a warning and fall back to the id, and the
fallback is cached so a persistent failure such as a missing IAM grant costs one
call per execution environment rather than one per dial.

### `from_number` precedence

Ordered most to least trustworthy by `resolveFromNumber`:

1. `assigned-ani` — the `outbound_ani` attribute written by `ani-lookup`. The
   only source that is evidence of the number actually presented.
2. `contact-tag` — a `from_number` tag on the contact.
3. `system-endpoint` — the contact's `SystemEndpoint`, which is the queue's
   configured caller ID rather than a per-prospect ANI.
4. `none` — nothing available, so the record fails the required-field check.

Anything other than `assigned-ani` emits `FromNumberFallback` and logs the
source alongside the recorded ANI and its status, which is what lets an operator
tell a contact that never ran the whisper flow from one whose lookup ran and
found nothing. For agentless campaign dials `system-endpoint` is the correct and
authoritative answer and this fires on every dial — see
[Integration Findings](integration-findings.md#what-was-invalidated-and-why).

### Disposition precedence

`resolveDisposition` picks the most specific value available:

1. An explicit `disposition` contact attribute, or a `disposition` tag on the
   contact record. **Nothing sets this today**, and because it bypasses the
   registry an arbitrary value here would be rejected by `POST /dials`. Tracked as
   a known gap in [Phone Number Import Mapping](phone-import-mapping.md). Note this
   is the one field that reads the contact's tags directly rather than through the
   merge described above, so a `disposition` tag on the EventBridge event itself is
   not consulted — see open item 17 in the [Handoff
   Package](handoff.md#open-items).
2. `AnsweringMachineDetectionStatus`, unless it is one of the uninformative
   values in `UNINFORMATIVE_AMD_STATUSES`. `VOICEMAIL_BEEP` tells OutboundIQ far
   more than `CUSTOMER_DISCONNECT` does.
3. The disconnect reason, from the event or the contact.
4. `COMPLETED`, the fallback for a voice contact that disconnected with no
   failure reason.

Every name this can emit is registered in
[dispositions.ts](../workflow-outbound-campaign/src/common/dispositions.ts),
which `number-import` upserts into OutboundIQ. That shared file is the contract:
OutboundIQ matches dials on `disposition_name`, so a name the registry does not
contain is a rejected dial. A reachability test in the workflow component fails
if a resolvable value is ever missing from the registry.

## Delivery, retries and poison messages

**EventBridge to post-call.** The target has `retryAttempts: 2`, a two-hour
`maxEventAge`, and a dedicated DLQ. Enrichment failures rethrow precisely so
this retry path engages — `DescribeContact` is the only source of phone numbers,
so swallowing a failure would silently drop a dial, and retrying also covers the
read-after-write window on a just-disconnected contact.

**post-call to SQS.** A send failure emits `DispositionEnqueueFailed` and
rethrows, again to reach the EventBridge retry and DLQ.

**SQS to reporting.** Batch size 10 with `reportBatchItemFailures`, so only
failed records return in `batchItemFailures` and are retried individually.
Queue visibility timeout is 180s against a 30s Lambda timeout; three failed
receives route a message to the post-call DLQ, retained 14 days.

**Poison messages are dropped, not retried.** Invalid JSON and payloads that
fail `PostDialRequestSchema` can never succeed on retry, so `reporting` logs
them, emits `MalformedResponse`, and does **not** add them to
`batchItemFailures`. Only genuine downstream failures — network, HTTP status,
auth — propagate toward the DLQ. This is a deliberate asymmetry: it keeps one
malformed record from blocking a queue, at the cost of losing that record.

## Latency

Budgets, from the code rather than from measurement:

| Hop | Budget | Set in |
|-----|--------|--------|
| Disconnect to EventBridge delivery | Not controllable; best effort | AWS |
| `post-call` execution | 30s Lambda timeout | `lambdas-stack.ts` |
| Enrichment | Two concurrent Connect calls, unbounded within the Lambda timeout | `connectContact.ts` |
| SQS queue wait | Event-source driven, no artificial delay | `lambdas-stack.ts` |
| `reporting` execution | 30s Lambda timeout | `lambdas-stack.ts` |
| Each `POST /dials` | 3s hard client timeout | `outboundiqClient.ts` |

Reporting is asynchronous and off the call path, so latency here affects
reporting freshness only — never call placement. The sub-2-second target in the
SOW applies to the real-time ANI lookup, not to this pipeline; that measurement
belongs to [Integration Test Plan](integration-test-plan.md).

## Observability

All handlers emit structured JSON logs and EMF metrics in the
`OutboundIQ/Campaign` namespace, dimensioned by `Environment`, `Component` and
`Handler`.

| Handler | Metrics |
|---------|---------|
| `post-call` | `DispositionEnqueued`, `DispositionEnqueueFailed`, `DispositionSkippedIncomplete`, `FromNumberFallback`, `ContactLookupFailed` (enrichment or the instance-alias lookup) |
| `reporting` | `ItemsProcessed`, `ItemsFailed`, `AuthFailure`, `ApiError`, `MalformedResponse` |

These are metrics only. There are no CloudWatch Logs metric filters anywhere in
the stack — every custom metric above is emitted directly as EMF by the handler.

Alarmed, all notifying the `lambda-alarms` SNS topic: Lambda error count per
function, both DLQ depths above zero, and the EMF metrics
`DispositionSkippedIncomplete`, `ContactLookupFailed` (post-call) plus
`AuthFailure` and `MalformedResponse` (reporting). X-Ray tracing is active on
every function.

Note what is **not** alarmed:

- `FromNumberFallback` fires on every agentless campaign dial by design, so
  alarming it would be permanently in alarm. This one is deliberate.
- `DispositionEnqueueFailed` (post-call) and `ApiError` (reporting) have no alarm.
  The second matters most: `reporting`'s alarmed `MalformedResponse` covers only
  poison SQS messages, while every actual `POST /dials` failure — timeout, 5xx,
  unparseable body — is caught as `ApiError`. A total OutboundIQ outage therefore
  raises no metric alarm of its own. It does eventually surface, because failed
  records return in `batchItemFailures` and reach the post-call DLQ after three
  receives, and the DLQ-depth alarm does fire — but that is a slower and less
  specific signal than the metric implies.
- The success counters (`DispositionEnqueued`, `ItemsProcessed`) are emitted but
  never alarmed, so a pipeline that silently stops reporting is not paged.
- On the `ani-lookup` side, `MalformedResponse` and `ApiError` are likewise
  emitted without alarms; `ApiTimeout`, `AuthFailure` and `AttributeWriteFailed`
  are the three that alarm.

Tracked as open item 18 in the [Handoff Package](handoff.md#open-items).

## Production considerations

1. **Connect API throttling is the first scaling limit.** Every dial costs a
   `DescribeContact` and a `GetContactAttributes`. At campaign volume this is
   the component most likely to throttle, and it is the strongest argument for
   revisiting CTR streaming, where the same data arrives in the payload.
2. **A slow OutboundIQ API can hit the reporting Lambda ceiling.** Ten records
   per batch posted sequentially at up to 3s each is 30s, which is exactly the
   Lambda timeout. Healthy latency leaves ample headroom, but sustained slow
   responses would start timing out mid-batch. Either lower the batch size,
   post concurrently, or raise the timeout — and prefer a bulk endpoint if
   OutboundIQ offers one.
3. **Best-effort delivery has no backstop.** Nothing detects an event that never
   arrived. A periodic CTR-based reconciliation would close this, and is worth
   scoping for production.
4. **Agent dispositions are not registered.** Until the registry covers them,
   the explicit-`disposition` branch is unusable.
5. **Single environment.** Only `dev` exists in `lib/config/environments.ts`;
   log retention and alarm routing are dev-shaped.
6. **No dashboard.** Alarms exist, but there is no CloudWatch dashboard giving
   an operator dial throughput, fallback rate and DLQ depth in one view.

