# Integration Findings: Whisper Flow + Lambda

This is the POC's verdict on the proposed integration pattern: a Lambda invoked
from an Amazon Connect flow that asks OutboundIQ for the optimal ANI and sets it
as the outbound caller ID before the call is placed.

It complements the [Post-Call Architecture](post-call-architecture.md), which
covers the reporting half of the round trip, and the
[Integration Test Plan](integration-test-plan.md), which is where the measured
results that close out this verdict are recorded. The recommended alternative for
the campaign path is designed in [Orchestrated
Dialing](orchestrated-dialing.md).

## Verdict

The pattern works, but only on one of the two outbound paths in Amazon Connect,
and the path it does not work on is the one an outbound campaign uses.

| Dial path | Per-prospect ANI | Verdict |
|-----------|------------------|---------|
| Agent-initiated outbound (queue's outbound caller flow) | Yes | **Validated** — the whisper flow invokes the Lambda before placement and sets caller ID from its response |
| Agentless campaign dial (`ConnectCampaignsV2`) | No | **Invalidated** — caller ID is fixed at campaign-creation time and no flow or Lambda can change it per contact |

The mechanism itself is sound. The constraint is where Connect lets a flow run
relative to call placement, not anything about OutboundIQ's API or the Lambda.

## What was validated

The whisper flow is registered as the queue's outbound caller flow by the
`UpdateQueueOutboundCallerConfig` custom resource in
[campaign-stack.ts](../infra-campaign/lib/stacks/campaign-stack.ts), so it runs
for agent-initiated outbound calls on that queue, and its blocks execute
**before** the call is placed. That ordering is the whole reason the pattern
works.

```mermaid
flowchart LR
  agent["Agent places outbound call"] --> logging["UpdateFlowLoggingBehavior"]
  logging --> invoke["InvokeLambdaFunction (ani-lookup, 8s, synchronous)"]
  invoke -->|success| complete["CompleteOutboundCall"]
  invoke -->|"NoMatchingError"| complete
  complete --> endflow["EndFlowExecution"]
  complete -.->|"CallerId.Number = $.External.outbound_ani"| placed["Call placed with assigned ANI"]
```

Three details in [whisper-flow.ts](../infra-campaign/lib/flows/whisper-flow.ts)
were confirmed against a working flow exported from the Connect console, and are
the non-obvious parts of making this work:

- The block that places the call is `CompleteOutboundCall`, not
  `CallPhoneNumber`.
- `CallerId` takes JSONPath syntax: `{ "Number": "$.External.outbound_ani" }`.
- The Lambda invoke is `SYNCHRONOUS` with `ResponseValidation` of `STRING_MAP`,
  so the handler must return a flat map of strings.

### Failure handling

The SOW asks for error handling covering Lambda timeout beyond 8s, function
error, and invalid response, each falling back to a default ANI. All three are
handled, though by two mechanisms rather than three separate flow branches:

- **In the Lambda.** Every failure path in
  [ani-lookup/handler.ts](../workflow-outbound-campaign/src/handlers/ani-lookup/handler.ts)
  returns `{ outbound_ani: "", status: "fallback" }` rather than throwing —
  OutboundIQ timeouts (`ApiTimeoutError`, 3s client timeout in
  [outboundiqClient.ts](../workflow-outbound-campaign/src/common/outboundiqClient.ts)),
  auth failures, malformed responses, an absent prospect number, and a
  successful call that yields no ANI.
- **In the flow.** The `InvokeLambdaFunction` block carries
  `InvocationTimeLimitSeconds: "8"` and an `Errors` transition on
  `NoMatchingError` that routes to `CompleteOutboundCall`, so a Lambda that
  times out or errors outright still reaches call placement.

Both paths converge on the same fallback: an empty `outbound_ani` makes Connect
place the call with the queue's configured outbound caller ID. There is no
distinct fallback *action* in the flow, and no branch per error type — the
fallback is implicit in the empty value. That is deliberate (it keeps the flow
one path deep) but it means the error branches are not separately visible in the
Connect flow designer, and a reviewer expecting three labelled branches will not
find them.

The 8s ceiling is Connect's flow-invoke limit, and the whole budget is defended:
the OutboundIQ call is capped at 3s, the contact-attribute write at 700ms
(`ATTRIBUTE_WRITE_TIMEOUT_MS` in
[connectContact.ts](../workflow-outbound-campaign/src/common/connectContact.ts)),
and a p99 duration alarm fires at 6400ms, which is 80% of the limit.

## What was invalidated, and why

Agentless campaign dials cannot carry a per-prospect ANI. Two independent
reasons, either of which alone is sufficient:

1. **Caller ID is bound at campaign-creation time.** The
   `AWS::ConnectCampaignsV2::Campaign` resource takes a single
   `ConnectSourcePhoneNumber`, applied to every dial the campaign places.
2. **The campaign's contact flow runs too late.** It begins executing once the
   customer answers, at which point the number has already been presented. The
   flow in [campaign-flow.ts](../infra-campaign/lib/flows/campaign-flow.ts) is
   consequently a no-op that enables logging and disconnects. Transferring it to
   the whisper flow would not help, because transferring after answer could not
   change caller ID either.

This is observable at runtime rather than merely theoretical. For campaign
dials, `post-call` finds no `outbound_ani` attribute on the contact, falls back
to the contact's `SystemEndpoint`, emits the `FromNumberFallback` metric and
logs `from_number_source: system-endpoint`. Every campaign dial does this, every
time, by design — see
[Post-Call Architecture](post-call-architecture.md#from_number-precedence).

The practical consequence is worth stating plainly: ANI optimization is the
product, so on the agentless campaign path the integration reports dials
accurately but does not optimize them.

Both reasons are specific to an *agentless* campaign with no campaign flow,
which is the only campaign this POC built and measured. A `CAMPAIGN` flow, the
third type described below, does run before placement and its `PutDialRequest`
block takes a `SourceEndpoint` per dial, which would defeat both. `infra-campaign`
now deploys such a flow to test exactly that, deliberately attached to nothing:
no dial has been placed through it, so it neither confirms nor overturns the
finding above. See [campaign dial
flow](../infra-campaign/README.md#campaign-dial-flow-unverified).

Attaching that flow to the campaign this stack deploys would not be enough on
its own. The flow has no prospect number to look an ANI up against, because a
campaign fed by `PutOutboundRequestBatch` has no Customer Profiles profile to
read one from. [Managed Campaign ANI](managed-campaign-ani.md) designs the route
that would — a `MANAGED` campaign drawing recipients from a segment — and is
equally untested. It is recorded there as a design, with its unverified fields
enumerated, rather than folded into this verdict.

## Alternative hook points evaluated

The SOW names three alternatives to assess if the primary approach did not
behave as expected. Since it behaved as expected on one path and not the other,
each is assessed specifically for the campaign path. The first entry below is
not from the SOW; it is here because it is what anyone seeing a working whisper
flow proposes next, and the answer is a flat constraint rather than a judgement.

### Attaching the whisper flow to the campaign

**Not possible.** The campaign's `connectContactFlowId` accepts only
`CONTACT_FLOW`, Connect's inbound type — which is also the only type the
console's campaign dropdown offers. An `OUTBOUND_WHISPER` flow cannot be
selected there at all, because Connect runs whisper flows only for calls an
agent places from the CCP. That is the same constraint that confines the
validated path to agent dials, and it is why the whisper flow is attached to the
queue rather than to the campaign.

Copying the whisper flow's contents into a `CONTACT_FLOW` does not recover
anything either, for the reason in the previous section: `CompleteOutboundCall`
runs before placement, and the campaign's flow starts after answer.

A third type is worth naming to keep the vocabulary straight, since it sounds
like the one wanted. A `CAMPAIGN` flow orchestrates dialing itself
(`PutDialRequest`, wait, evaluate call progress, retry) and is passed as the
separate `connectCampaignFlowArn` property, which this campaign leaves unset;
contacts are pushed in with `PutOutboundRequestBatch` rather than drawn from a
Customer Profiles segment, so there is no attempt cadence for such a flow to
manage. It governs how dials are paced and retried, never which number they
present.

### Customer queue flow

**Not viable.** A queue flow executes while a contact waits for an agent, which
is after the call has connected. It has no opportunity to influence the number
presented to the prospect. Same root cause as the campaign flow.

### Outbound campaigns API pre-call triggers

**Not viable as configured.** `ConnectCampaignsV2` exposes no per-contact
pre-dial hook that can override the source number; the source number is campaign
scope, not contact scope, which is reason 1 above. The only lever available is
campaign granularity — one campaign per source number — which does not scale to
per-prospect selection and would defeat the algorithm's purpose.

Worth confirming with AWS before the roadmap is finalized, since this is the
alternative most likely to change as the Campaigns V2 API evolves.

### Contact-flow-level ANI manipulation

**Viable only where it is already used.** `CompleteOutboundCall` with a
JSONPath `CallerId` is exactly this technique, and it works — on the flow that
executes before placement. Applied to any flow that runs post-answer it has no
effect on what the prospect saw. So this is not a new alternative; it is a
restatement of the validated path, and it is confined to agent-initiated calls
for the reason given below.

### `StartOutboundVoiceContact` (the recommended path)

**Viable, and the recommendation.** The API accepts a `SourcePhoneNumber` per
call, which is precisely the per-prospect control the campaign path lacks. The
dialing decision moves out of Connect Campaigns and into a caller that asks
OutboundIQ for an ANI and then places the call with it.

**The whisper flow cannot be reused on this path.** This is worth stating
plainly, because reusing the validated flow is the first thing anyone tries. Two
independent reasons:

1. Outbound whisper flows are agent-only. Per [AWS contact initiation
   methods](https://docs.aws.amazon.com/connect/latest/adminguide/contact-initiation-methods.html),
   they run when an agent places a call from the CCP; a contact created by
   `StartOutboundVoiceContact` plays an **inbound**-type flow after the customer
   answers, with no whisper flow at any point.
2. The API rejects the flow type. Passing an `OUTBOUND_WHISPER` flow id fails
   with `InvalidParameterException: ContactFlow type is invalid`.

The flow is not needed, because `SourcePhoneNumber` is the same control one layer
up. What carries across is the OutboundIQ contract, not the flow. Note also that
`ContactFlowId` is required, so an inbound flow must exist even though nothing it
does can affect the number presented — placement precedes flow execution, the
same ordering that made the campaign flow a no-op.

The trade-off is real and should not be glossed over: adopting it means giving
up what Connect Campaigns provides out of the box — pacing, retry and attempt
scheduling, and campaign-level compliance controls — or rebuilding those in the
orchestration layer. Answering-machine detection is the exception: it survives
via `AnswerMachineDetectionConfig` and `TrafficType: "CAMPAIGN"` on the API
request. This is a production architecture decision with meaningful scope, not a
configuration change; it is designed in [Orchestrated
Dialing](orchestrated-dialing.md) and sequenced in the [Production
Roadmap](production-roadmap.md).

## Recommendation

1. Treat the agent-initiated path as proven and use it for any near-term
   demonstration of ANI optimization.
2. Do not represent the agentless campaign path as ANI-optimizing. It reports
   dials correctly and presents the campaign's fixed number.
3. Scope `StartOutboundVoiceContact` as the production dialing path, including
   the pacing and retry responsibilities that come with it. [Orchestrated
   Dialing](orchestrated-dialing.md) is the design; note that it reuses the
   OutboundIQ contract rather than the whisper flow, which cannot run there.
4. Confirm the Campaigns V2 assessment above with AWS before committing the
   roadmap, since it is the one finding here that depends on a service
   limitation rather than on observed behaviour.

## Still open

This verdict rests on code and on the flow semantics confirmed from console
exports. What it does not yet include is measured evidence from live calls:
round-trip latency against the sub-2-second target, and the three error
scenarios exercised end to end. Those belong to
[Integration Test Plan](integration-test-plan.md) and are the remaining
prerequisite for signing this finding off.
