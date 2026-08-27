# Orchestrated Dialing: Per-Contact ANI Without Connect Campaigns

How to deliver a per-contact ANI on agentless outbound dials, which the
`ConnectCampaignsV2` campaign cannot do. The dialing decision moves out of
Connect Campaigns and into a Step Functions state machine that asks OutboundIQ
for an ANI per contact and places the call with it via
`StartOutboundVoiceContact`.

This is a design document, not a record of something built. Nothing described
here exists in the repository yet. It is written to be implemented directly:
every contract, parameter and identifier an implementer needs is given
explicitly.

Companion documents: [Integration Findings](integration-findings.md) for why the
campaign path was invalidated, [Post-Call
Architecture](post-call-architecture.md) for the reporting half that this design
reuses unchanged, and [Production Roadmap](production-roadmap.md) for where this
sits in the sequence (it is item P1.3, and section 8 below addresses P1.4 and
P1.5).

## 1. Why this exists, and what cannot be reused

The POC established that a flow which runs *before* call placement can set
caller ID per contact, and that the agentless campaign path has no such flow —
its caller ID is bound at campaign-creation time and its flow runs after answer.
`StartOutboundVoiceContact` resolves this because it accepts a `SourcePhoneNumber`
per call.

### The whisper flow cannot run on this path

The obvious move is to reuse the validated
[whisper-flow.ts](../infra-campaign/lib/flows/whisper-flow.ts) — it already
invokes the ANI Lambda and sets caller ID from the result. That is not possible,
for two independent reasons:

1. **Outbound whisper flows are agent-only.** Per [AWS contact initiation
   methods](https://docs.aws.amazon.com/connect/latest/adminguide/contact-initiation-methods.html),
   an outbound whisper flow runs when an agent places an outbound call from the
   CCP (direct dial and callback). For a contact created by
   `StartOutboundVoiceContact`, AWS documents that an **inbound**-type flow is
   played to the customer after the call connects. No outbound whisper flow is
   involved at any point.
2. **The API rejects the flow type outright.** `ContactFlowId` must reference a
   flow that could be attached to an inbound number. Passing an
   `OUTBOUND_WHISPER` flow id fails with
   `InvalidParameterException: ContactFlow type is invalid`.

So `whisper-flow.ts` and the `ani-lookup` Lambda stay exactly as they are and
continue to serve the agent-initiated path, which remains validated. What
carries across to this design is the **OutboundIQ contract** — `assignAni()` and
`POST /assignment` in
[outboundiqClient.ts](../workflow-outbound-campaign/src/common/outboundiqClient.ts)
— not the flow that wraps it.

### An inbound flow is still required, and still cannot affect the ANI

`ContactFlowId` is a required parameter, so an inbound-type flow must exist even
though nothing it does can influence the number presented. Placement precedes
flow execution: the ANI is determined entirely by the `SourcePhoneNumber`
request parameter and is presented to the handset at ring time, which is
verifiable on a ringing phone without answering it. This is the same ordering
that made the campaign flow a no-op.

The practical consequence for testing is useful — a minimal flow is sufficient
to validate per-contact ANI. What the flow's contents do affect is the
disposition half of the round trip, which is section 5.

## 2. Reference architecture

The structure follows
[aws-samples/amazon-connect-agentless-outbound-campaign](https://github.com/aws-samples/amazon-connect-agentless-outbound-campaign),
an AWS sample that builds an agentless campaign from `StartOutboundVoiceContact`
and Step Functions rather than from Connect Campaigns. Using it as the reference
is deliberate: it settles several details that would otherwise be guesses.

| Detail | What the sample establishes |
|--------|------------------------------|
| Request shape | `TrafficType: "CAMPAIGN"` paired with `AnswerMachineDetectionConfig` |
| Caller ID | `SourcePhoneNumber` sent with **no** `QueueId` |
| Pacing | `Map` with `MaxConcurrency: 1` and a `Wait` state per iteration |
| Failure tolerance | `ToleratedFailurePercentage: 100`, so one bad contact cannot abort a batch |
| Flow language | A console-exported flow using `CheckOutboundCallStatus`, with confirmed operand values |
| Flow type | `"type": "contactFlow"` — the inbound type, as expected |

Where this design diverges: the sample dials every contact from a single static
`SourcePhoneNumber` held in state-machine config, so it does not do per-contact
ANI at all. Resolving the source number per contact from OutboundIQ is the whole
addition, and it is the reason a Lambda appears in an otherwise low-code design
— Step Functions cannot call `POST /assignment` with a Secrets Manager key and
schema validation natively.

```mermaid
flowchart TD
  start["Manual start or EventBridge schedule"] --> map["DistributedMap<br/>MaxConcurrency 1, ToleratedFailurePercentage 100"]
  csv[("S3 contact-list CSV<br/>S3CsvItemReader")] --> map
  map --> resolve["resolve-dial-ani Lambda"]
  resolve -->|"POST /assignment"| oiq["OutboundIQ API"]
  oiq --> resolve
  resolve --> choice{"outbound_ani_status"}
  choice -->|assigned| dialAni["StartOutboundVoiceContact<br/>SourcePhoneNumber = assigned ANI"]
  choice -->|fallback| dialQueue["StartOutboundVoiceContact<br/>QueueId, queue default caller ID"]
  dialAni -->|"InvalidParameterException"| dialQueue
  dialAni --> wait["Wait, pacing"]
  dialQueue --> wait
  dialAni --> connect["Amazon Connect places the call"]
  dialQueue --> connect
  connect --> flow["dialer-flow, CONTACT_FLOW type<br/>CheckOutboundCallStatus"]
  connect --> events["DISCONNECTED contact event"]
  events --> postcall["post-call Lambda, unchanged"]
  postcall --> reporting["SQS to reporting, POST /dials"]
```

## 3. The `resolve-dial-ani` handler

Target path
`workflow-outbound-campaign/src/handlers/resolve-dial-ani/handler.ts`. It is
deliberately thin: the state machine owns dialing, retry and pacing, so this
handler only resolves an ANI and shapes the result for the dial states.

### Contract

```ts
/** One row of the contact list, projected by the Map state's itemSelector. */
export interface ResolveDialAniEvent {
  index: string;
  prospect_phone: string;
  prospect_zip?: string;
  [column: string]: string | undefined; // further CSV columns pass through
}

export interface ResolveDialAniResult {
  index: string;
  /** E.164, for DestinationPhoneNumber. Empty when status is "unroutable". */
  destination_phone_number: string;
  /** The assigned ANI, or "" otherwise. The Choice state gates on status, not this. */
  source_phone_number: string;
  /** "unroutable" means do not dial at all — see E.164 normalisation below. */
  outbound_ani_status: "assigned" | "fallback" | "unroutable";
  /** Passed verbatim as StartOutboundVoiceContact Attributes. */
  attributes: Record<string, string>;
}

export async function handler(event: ResolveDialAniEvent): Promise<ResolveDialAniResult>;
```

The OutboundIQ call is identical to the one `ani-lookup` already makes:

```ts
const result = await assignAni({
  prospectPhone,
  prospectZip,
  dialerCampaign: outboundCampaignId(instanceId),
  realTime: true,
  e164: true,
});
```

`instanceId` comes from the `CONNECT_INSTANCE_ID` environment variable rather
than from a contact event, because there is no contact yet.
`outboundCampaignId` is from
[campaignIds.ts](../workflow-outbound-campaign/src/common/campaignIds.ts), which
is duplicated verbatim per workflow component under a drift-guard test — an
implementer must reuse the existing copy in `workflow-outbound-campaign` and
must not introduce a third.

### Attributes written at contact creation

```ts
const attributes: Record<string, string> = {
  // Omitted entirely rather than set empty: resolveFromNumber treats an empty
  // string as absent anyway, and an empty attribute is noise on the contact.
  ...(assignedAni ? { outbound_ani: assignedAni } : {}),
  outbound_ani_status: status,
  prospect_phone: destinationPhoneNumber,
  ...(prospectZip ? { prospect_zip: prospectZip } : {}),
  ...passthroughColumns,
};
```

`outbound_ani` is the load-bearing one. `resolveFromNumber` in
[post-call/handler.ts](../workflow-outbound-campaign/src/handlers/post-call/handler.ts)
already ranks that attribute first, so the reporting pipeline reports
`from_number_source: assigned-ani` with **no change to `post-call` or
`reporting`**. Setting it at contact creation is strictly better than the
whisper path's `UpdateContactAttributes` call: no extra Connect API request, no
700ms `ATTRIBUTE_WRITE_TIMEOUT_MS` hop, and no window in which the contact
exists without the attribute.

Two constraints to respect: `Attributes` accepts at most 32 key/value pairs, and
keys are limited to alphanumerics with `.`, `_` and `-`. Passthrough CSV columns
must be filtered against both, since the contact list is operator-supplied.

### Fallback taxonomy

The handler never throws. Every failure returns
`outbound_ani_status: "fallback"` with an empty `source_phone_number`, and the
state machine sends `QueueId` instead so Connect uses the queue's configured
outbound caller ID. Mirror `ani-lookup`'s metric names so the two dial paths are
comparable in CloudWatch, using `standardDimensions("resolve-dial-ani")`:

| Condition | Error class | Metric | Status |
|-----------|-------------|--------|--------|
| ANI assigned | — | `AniAssignedSuccess` | `assigned` |
| `success: false` or no `ani` | — | `NoAniAvailable` | `fallback` |
| OutboundIQ exceeded 3s | `ApiTimeoutError` | `ApiTimeout` | `fallback` |
| 401 / 403 | `AuthenticationError` | `AuthFailure` | `fallback` |
| Body failed `AssignAniResponseSchema` | `MalformedResponseError` | `MalformedResponse` | `fallback` |
| Any other non-2xx or transport failure | `ApiRequestError` and others | `ApiError` | `fallback` |
| Missing or unparseable prospect phone | — | `UnroutableContact` | `unroutable` |

Error classes are from
[errors.ts](../workflow-outbound-campaign/src/common/errors.ts).

The last row differs from `ani-lookup`, which treats a missing prospect phone as
a `MalformedResponse` fallback. It can afford to: the flow already has a
destination and will place the call regardless. Here the prospect phone *is* the
destination, so there is nothing to dial and the row must be skipped instead.

### Latency budget, and one alarm that does not transfer

Set the Lambda timeout to 10s. Connect's 8s flow-invoke ceiling does not apply
here because the handler is not invoked from a flow — this is the first time the
3s OutboundIQ client timeout has real headroom above it.

That has a direct consequence for observability: the existing
`dev-connect-poc-workflow-ani-lookup-duration` alarm fires at 6400ms because
that is 80% of Connect's 8s limit. That threshold is meaningless for this
handler. Set a duration alarm derived from the sub-2-second SOW target instead,
not from a copied constant.

### E.164 normalisation

`DestinationPhoneNumber` is validated by the API against
`\+[1-9]\d{1,14}$`. The committed
[sample-contacts.csv](../infra-campaign/assets/contacts/sample-contacts.csv)
holds bare ten-digit numbers (`5559876543`), which the API will reject.

Normalise in the handler rather than editing the CSV, so operator-supplied lists
are handled too. Note the inherited limitation: the repository parses only `+1`
and `+44` today (roadmap P2.3), so a normaliser should prefix bare ten-digit
numbers with `+1` and pass through values already in E.164.

Anything else is **unroutable**, and must not be dialed on a guess. Because a Map
iteration cannot simply skip its work, this needs an explicit third status rather
than being handled inside the handler: return
`outbound_ani_status: "unroutable"`, emit a metric, and give the `Choice` state a
branch to a `Succeed` state that ends the iteration without dialing. The
alternative — throwing — would consume the iteration's retries and count against
`toleratedFailurePercentage` for what is a data-quality problem, not a failure.
Skip the OutboundIQ call too: assigning an ANI to a number that will never be
dialed wastes an assignment.

## 4. State machine design

Every component pins `aws-cdk-lib` at `^2.261.0`, which has the L2 constructs
this needs (`DistributedMap`, `S3CsvItemReader`, `LambdaInvoke`,
`CallAwsService`), so there is no need for a raw ASL asset.

### Contact intake

Read the contact list directly from the existing bucket with a distributed map,
which avoids both a loader Lambda and the 256KB state payload limit:

```ts
const dialMap = new sfn.DistributedMap(this, "DialContacts", {
  maxConcurrency: 1,
  toleratedFailurePercentage: 100,
  itemReader: new sfn.S3CsvItemReader({
    bucket: contactBucket,
    key: "contacts/sample-contacts.csv",
    csvHeaders: sfn.CsvHeaders.useFirstRow(),
  }),
  itemSelector: {
    index: sfn.JsonPath.stringAt("$$.Map.Item.Index"),
    prospect_phone: sfn.JsonPath.stringAt("$$.Map.Item.Value.prospect_phone"),
    prospect_zip: sfn.JsonPath.stringAt("$$.Map.Item.Value.prospect_zip"),
  },
});

dialMap.itemProcessor(resolveAni.next(chooseCallerId));
```

`ItemReader` is only supported in distributed mode, which is why this is a
`DistributedMap` even though concurrency is 1. `toleratedFailurePercentage: 100`
matches the sample and is the right default for a dialer: a single unroutable
contact must not abandon the remainder of the list.

Two things about the data: every CSV value arrives as a string, and
`itemSelector` must name each column explicitly, so adding a passthrough column
means changing both the selector here and the handler. If passthrough columns
matter more than explicitness, project `$$.Map.Item.Value` wholesale instead and
let the handler filter.

### Resolving the ANI

The first state of the item processor, importing the resolver by ARN from SSM so
`infra-campaign` does not need a code dependency on `infra-lambdas`:

```ts
const resolveAni = new tasks.LambdaInvoke(this, "ResolveDialAni", {
  lambdaFunction: lambda.Function.fromFunctionArn(
    this,
    "ResolveDialAniFn",
    resolveDialAniArn, // ssm.StringParameter.valueForStringParameter(...)
  ),
  // Unwrap the Lambda result so downstream states see ResolveDialAniResult at $.
  outputPath: "$.Payload",
  retryOnServiceExceptions: true,
});
```

`outputPath: "$.Payload"` is what lets the dial states reference
`$.destination_phone_number` directly rather than
`$.Payload.destination_phone_number`. `retryOnServiceExceptions` covers
throttling and transient service faults; it does not retry handler failures,
which is correct here because the handler does not fail — it returns a fallback.

### Two dial states, not one

**This is the most important implementation detail in this document.** ASL
cannot conditionally omit a parameter, and the `StartOutboundVoiceContact`
documentation is explicit that when a queue is specified, the number displayed
for caller ID is the queue's. Sending both `SourcePhoneNumber` and `QueueId`
would therefore **silently discard the assigned ANI** — the calls would still
connect, reporting would still look plausible, and every prospect would see the
queue's number. It is a failure with no error.

So a `Choice` selects between two otherwise-identical dial states:

```ts
const dialWithAssignedAni = startOutboundVoiceContact(this, "DialWithAssignedAni", {
  SourcePhoneNumber: sfn.JsonPath.stringAt("$.source_phone_number"),
});

const dialWithQueueFallback = startOutboundVoiceContact(this, "DialWithQueueFallback", {
  QueueId: queueId,
});

const chooseCallerId = new sfn.Choice(this, "AniAssigned")
  .when(
    sfn.Condition.stringEquals("$.outbound_ani_status", "unroutable"),
    new sfn.Succeed(this, "SkipUnroutableContact"),
  )
  .when(
    sfn.Condition.stringEquals("$.outbound_ani_status", "assigned"),
    dialWithAssignedAni,
  )
  .otherwise(dialWithQueueFallback);
```

Order matters: `unroutable` is tested first so a bad number cannot fall through
to the queue-fallback branch and be dialed anyway.

Shared parameters, factored into the `startOutboundVoiceContact` helper above:

```ts
new tasks.CallAwsService(scope, id, {
  service: "connect",
  action: "startOutboundVoiceContact",
  // Set explicitly to match the documented IAM action name. CDK would otherwise
  // derive `connect:startOutboundVoiceContact` from the SDK action, which IAM
  // resolves the same way but which reads as a typo in a review.
  iamAction: "connect:StartOutboundVoiceContact",
  // The `/contact/*` suffix is required; the bare instance ARN does not grant it.
  iamResources: [`${instanceArn}/contact/*`],
  parameters: {
    InstanceId: instanceId,
    ContactFlowId: dialerFlowId,
    DestinationPhoneNumber: sfn.JsonPath.stringAt("$.destination_phone_number"),
    Attributes: sfn.JsonPath.objectAt("$.attributes"),
    TrafficType: "CAMPAIGN",
    AnswerMachineDetectionConfig: {
      EnableAnswerMachineDetection: true,
      AwaitAnswerMachinePrompt: true,
    },
    ClientToken: sfn.JsonPath.format(
      "{}-{}",
      sfn.JsonPath.stringAt("$$.Execution.Name"),
      sfn.JsonPath.stringAt("$.index"),
    ),
    ...callerId,
  },
  resultPath: "$.dial",
});
```

`ClientToken` derived from execution name plus row index gives idempotency that
survives a retry: `StartOutboundVoiceContact` deduplicates on it, so a retried
state cannot place a second call to the same prospect.

### Retry and the unclaimed-number catch

```ts
dialWithAssignedAni
  .addRetry({
    errors: ["Connect.TooManyRequestsException", "Connect.ThrottlingException"],
    interval: Duration.seconds(2),
    backoffRate: 2,
    maxAttempts: 4,
  })
  .addCatch(dialWithQueueFallback, {
    errors: ["Connect.InvalidParameterException"],
    resultPath: "$.dialError",
  });
```

Two behaviours worth understanding:

- **Throttle retry** absorbs the documented 2 TPS rate limit and 5 TPS burst
  limit declaratively. Getting this for free is the main reason the design is a
  state machine rather than a Lambda loop.
- **The catch is the inventory-drift guard.** `SourcePhoneNumber` must be a
  number claimed on the Connect instance. OutboundIQ should only ever return
  such a number, because `number-import` is what publishes the instance's
  inventory into OutboundIQ — but if the two drift (a number released in
  Connect still lingers in OutboundIQ, which is a known gap), the API rejects
  the dial. Catching into the fallback state means the prospect still gets
  called, on the queue's number, instead of the row being lost. Apply the same
  retry to `dialWithQueueFallback`, but no catch — it has nowhere left to fall
  back to.

### Pacing

A single `Wait` state closes each iteration, reached from both dial states:

```ts
const paceDials = new sfn.Wait(this, "PaceDials", {
  time: sfn.WaitTime.duration(Duration.seconds(3)),
});

dialWithAssignedAni.next(paceDials);
dialWithQueueFallback.next(paceDials);
```

Because `maxConcurrency` is 1, this serialises the whole list: each iteration
resolves, dials, then waits before the next begins. The wait therefore sets the
dial rate directly.

Three seconds matches the sample. The reasoning is worth stating because the
binding constraint is not the one people expect — see section 8.

## 5. The inbound dialer flow

Add `infra-campaign/lib/flows/dialer-flow.ts` alongside the existing builders and
register it as a `CfnContactFlow` with `type: "CONTACT_FLOW"` — Connect's
inbound type, which is what the API accepts.

Use a fresh GUID prefix so the hard-coded identifiers cannot collide with the
other builders (`whisper-flow.ts` uses `00000000-…`, `campaign-flow.ts` uses
`10000000-…`):

```ts
const IDS = {
  logging: "20000000-0000-4000-8000-000000000001",
  checkStatus: "20000000-0000-4000-8000-000000000002",
  disconnect: "20000000-0000-4000-8000-000000000003",
} as const;
```

The flow is `UpdateFlowLoggingBehavior`, then `CheckOutboundCallStatus`, then
`DisconnectParticipant`:

```json
{
  "Identifier": "20000000-0000-4000-8000-000000000002",
  "Type": "CheckOutboundCallStatus",
  "Parameters": {},
  "Transitions": {
    "NextAction": "20000000-0000-4000-8000-000000000003",
    "Conditions": [
      {
        "NextAction": "20000000-0000-4000-8000-000000000003",
        "Condition": { "Operator": "Equals", "Operands": ["CallAnswered"] }
      },
      {
        "NextAction": "20000000-0000-4000-8000-000000000003",
        "Condition": { "Operator": "Equals", "Operands": ["VoicemailBeep"] }
      },
      {
        "NextAction": "20000000-0000-4000-8000-000000000003",
        "Condition": { "Operator": "Equals", "Operands": ["VoicemailNoBeep"] }
      },
      {
        "NextAction": "20000000-0000-4000-8000-000000000003",
        "Condition": { "Operator": "Equals", "Operands": ["NotDetected"] }
      }
    ],
    "Errors": [
      {
        "NextAction": "20000000-0000-4000-8000-000000000003",
        "ErrorType": "NoMatchingError"
      }
    ]
  }
}
```

The two surrounding blocks are trivial. `UpdateFlowLoggingBehavior` is identical
to the one in `whisper-flow.ts`, and the terminator is
`DisconnectParticipant` — not the `EndFlowExecution` the existing builders use,
because this flow is holding a live call that should be hung up:

```json
{
  "Identifier": "20000000-0000-4000-8000-000000000003",
  "Type": "DisconnectParticipant",
  "Parameters": {},
  "Transitions": {}
}
```

This block and its four operand values are transcribed from the AWS sample's
console export, which matters more here than it might elsewhere: the repository's
standing caveat is that its flow language is hand-modelled from exports and
should be validated against a fresh one before any production deploy (roadmap
P2.1). These operands are from a real export and can be relied on.

Be honest about what the block buys in this form. Every branch converges on
disconnect, so it changes no behaviour. Its value is that answering-machine
detection is exercised on a real dial, the outcome is visible in flow logs, and
the operand values are proven for whenever branch-specific behaviour is wanted.
`AnsweringMachineDetectionStatus` reaches the contact — and therefore
`resolveDisposition` — because AMD was enabled on the API request, not because
this block is present.

Two constraints on any future elaboration of this flow:

- **It must not transfer to a queue.** A queued contact routes to an agent and
  the dial stops being agentless.
- **`MessageParticipant` is the block to add** for a spoken message, per the
  sample, together with `UpdateContactTextToSpeechVoice` to select a voice.

## 6. Infrastructure placement

The resolver Lambda goes in `infra-lambdas`; the flow and the state machine go in
`infra-campaign`. The reasoning is non-obvious enough to record, because
choosing otherwise creates real problems.

Deploy order is fixed:

`infra-connect` → `infra-connect-admin` → `infra-lambdas` → `infra-campaign`

`infra-campaign` is last, so it can resolve everything the state machine needs
from SSM **at synth time**: the queue ARN (written by `infra-connect-admin`), the
instance id (`infra-connect`), the resolver ARN (`infra-lambdas`), and the
dialer flow id from the flow it creates itself. It also already owns the
contact-list bucket, so `S3CsvItemReader` can take the bucket construct directly
rather than reconstructing an ARN from a name.

Placing the state machine in `infra-lambdas` instead would force the dialer flow
id and queue id to be read at runtime, or create a cross-stack cycle with the
bucket. Neither is necessary.

### New SSM parameters

Following the conventions in [Operators Manual](operators-manual.md):

| Parameter (dev path) | Written by | Read by | How set | Seed value |
|----------------------|------------|---------|---------|------------|
| `/dev/connect-poc/lambda/resolve-dial-ani-arn` | `infra-lambdas` | `infra-campaign` | Dynamic (deploy) | resolve-dial-ani Lambda ARN |
| `/dev/connect-poc/campaign/dialer-flow-arn` | `infra-campaign` | (reference / diagnostics) | Dynamic (deploy) | Dialer contact flow ARN |
| `/dev/connect-poc/campaign/dialer-state-machine-arn` | `infra-campaign` | (reference / diagnostics) | Dynamic (deploy) | Dialer state machine ARN |

The state machine takes the flow **id**, not the ARN. Derive it the way the stack
already derives queue and flow ids, with the existing `idFromArn` helper in
[campaign-stack.ts](../infra-campaign/lib/stacks/campaign-stack.ts):
`idFromArn(dialerFlow.attrContactFlowArn, "/contact-flow/")`.

### IAM

The resolver Lambda needs strictly less than `ani-lookup` does, because it never
touches the Connect API:

| Principal | Permission | Scope |
|-----------|-----------|-------|
| resolve-dial-ani | `secretsmanager:GetSecretValue` | The `outboundiq-api-key` secret |
| resolve-dial-ani | `ssm:GetParameter`, `ssm:GetParameters` | `/{env}/{project}/outboundiq/*` |

The state machine role needs:

| Permission | Scope | Why |
|-----------|-------|-----|
| `lambda:InvokeFunction` | The resolver function | `LambdaInvoke` |
| `connect:StartOutboundVoiceContact` | `instance/{id}/contact/*` | Both dial states |
| `s3:GetObject`, `s3:ListBucket` | The contact-list bucket | `S3CsvItemReader` |
| `kms:Decrypt` | The S3-managed key | The bucket is `KMS_MANAGED` |
| `states:StartExecution`, `states:DescribeExecution`, `states:StopExecution` | Itself | Distributed Map runs child executions |

The last row is the one most easily missed — a distributed map fans out into
child executions of the same state machine, so the role must be able to start
and inspect them.

### What stays as it is

- The `ConnectCampaignsV2` campaign remains, as the documented fixed-ANI
  fallback. This design does not replace it; it offers a second dialing path
  with different trade-offs.
- `post-call` and `reporting` are untouched. That is the strongest evidence the
  design fits: the reporting half already ranks `outbound_ani` first, so
  orchestrated dials report correctly without a line changing.
- `whisper-flow.ts`, `ani-lookup` and the queue's outbound caller config are
  untouched, and the agent-initiated path keeps working exactly as validated.

## 7. Observability

Metrics from the new handler, in the existing `OutboundIQ/Campaign` namespace
with `Handler: resolve-dial-ani`, are the table in section 3. Add error-count
and duration alarms as for every other function, remembering that the 6400ms
threshold does not transfer.

Two signals change meaning on this path, and both are worth acting on:

1. **`FromNumberFallback` becomes alarmable.** Today it fires on every agentless
   campaign dial by design, which is why [Post-Call
   Architecture](post-call-architecture.md#observability) records it as
   deliberately unalarmed. On the orchestrated path a fallback means the ANI
   lookup failed or the number was rejected — a genuine defect signal. Alarm it
   for this path once orchestrated dialing is the primary one, but note that a
   single account running both paths cannot distinguish them on this metric
   alone.
2. **`SourceNumberRejected` is worth emitting explicitly.** The state machine's
   catch handles the unclaimed-number case silently. Because it is the visible
   symptom of Connect and OutboundIQ inventories drifting, it deserves a metric
   rather than only a state-machine execution history. Emitting it requires a
   small pass-through state or a resolver invocation on the catch path.

Step Functions execution history covers what the state machine itself does, so
per-dial logging in the handler need not duplicate it. Enable state machine
logging at `ERROR` level with `includeExecutionData` for the prototype; a
distributed map at volume makes `ALL` expensive.

## 8. Production design: pacing, retry and AMD

The prototype above proves per-contact ANI. It is not a production dialer. This
section addresses roadmap items P1.4 and P1.5 without pretending otherwise.

### Pacing is bound by concurrency, not by the API rate limit

The instinct is to pace against the `StartOutboundVoiceContact` rate limit of 2
TPS. That is the wrong constraint. The binding one is **concurrent active calls
per instance**, which defaults to 10.

By Little's Law, sustained concurrent calls equals dial rate times average call
duration. With `MaxConcurrency: 1` and a 3-second `Wait`, the dial rate is 0.33
per second, so:

| Average call duration | Concurrent calls at 0.33 dials/sec | Against a quota of 10 |
|-----------------------|------------------------------------|------------------------|
| 15s | 5 | Comfortable |
| 30s | 10 | Exactly saturated |
| 60s | 20 | Breaches — fast busy tone |

So the sample's 3-second wait is not arbitrary: it is roughly the fastest safe
rate for 30-second calls at the default quota. The general form is

```
minimum wait seconds  ≈  average call duration / concurrent call quota
```

with a floor of 0.5s imposed by the 2 TPS API limit. Raising the concurrency
quota moves the binding constraint to the API rate limit at a quota of about 60.
A breach is user-visible: Connect returns a fast busy tone, and the
`CallsBreachingActiveCallsQuota` CloudWatch metric populates.

A production pacer should therefore:

- Treat the concurrency quota as the control variable and derive rate from it,
  rather than configuring a fixed wait.
- Feed back from observed average call duration and the concurrency-percentage
  metric rather than assuming a duration.
- Request quota increases as a deliberate capacity step, since neither quota
  scales silently (roadmap P4.6).

### Attempt state and retry scheduling

The prototype has no memory: it dials every row of a CSV once and forgets. A
production dialer needs durable per-contact attempt state, which is what the AWS
sample's DynamoDB tables model — one table keyed on the contact, one keyed on
`campaignExecutionId` plus `phoneNumber` recording each attempt and its
`contactId`.

Adopt that shape, with additions the sample does not need:

| Concern | Design |
|---------|--------|
| Attempt ledger | DynamoDB keyed on contact, with attempt count, last outcome, last `contactId`, next-eligible timestamp |
| Retry policy | Outcome-driven, from the disposition `post-call` already resolves — no answer retries sooner than voicemail, human answer not at all |
| Scheduling | Query next-eligible contacts per run instead of scanning a CSV; EventBridge schedule replaces manual start |
| Attempt caps | Per-contact and per-campaign, enforced before dialing |
| Closing the loop | `post-call` writes the outcome back to the ledger; it currently only forwards to SQS |

That last row is the significant new integration point, and the reason retry
cannot be bolted on independently: retry decisions need dispositions, and
dispositions arrive asynchronously through the EventBridge pipeline. Note that
`total_dial_attempts` already exists in `PostDialRequestSchema` and is populated
from a contact attribute today, so an attempt ledger can supply it properly
rather than relying on the caller to pass it in.

### Compliance is the least visible loss

Leaving Connect Campaigns gives up more than pacing. Calling-window and
time-zone controls are the ones most likely to be forgotten, because their
absence is invisible until it is a violation. An orchestrator must own:

- Per-contact time zone, derived from the prospect number or ZIP, and permitted
  calling windows. The AWS sample carries `BusinessHourStartTime`,
  `BusinessHourEndTime` and `BusinessHourTimeZone` in its config but does not
  appear to enforce them — a gap worth not inheriting.
- Suppression and do-not-call checks, before the ANI lookup rather than after,
  so a suppressed contact never consumes an ANI assignment.
- Attempt caps per rolling period, which are a regulatory constraint in some
  jurisdictions and not merely a tuning parameter.

### What `TrafficType: "CAMPAIGN"` still provides

Not everything is lost. Sending `TrafficType: "CAMPAIGN"` keeps the call
classified as campaign traffic and is what enables
`AnswerMachineDetectionConfig`, so answering-machine detection — the input
`resolveDisposition` most wants — survives the move off Connect Campaigns. What
does not survive is campaign-level pacing, attempt scheduling and the
compliance controls above.

### Summary of ownership

| Capability | Connect Campaigns | Orchestrated dialing |
|-----------|-------------------|----------------------|
| Per-contact ANI | No — fixed at campaign creation | **Yes** |
| Answering-machine detection | Supported by the service, but **off in the POC campaign** (`enableAnswerMachineDetection: false`) | Yes, via `AnswerMachineDetectionConfig` |
| Pacing | Managed | Must be built |
| Attempt scheduling and retry | Managed | Must be built |
| Calling windows and time zones | Managed | Must be built |
| Disposition reporting | Same EventBridge pipeline | Same, unchanged |

## 9. Implementation checklist

In dependency order. Component CI commands are in the repository's ci-checks
rule; run them per changed component.

1. **`workflow-outbound-campaign`** — add
   `src/handlers/resolve-dial-ani/handler.ts` per section 3, reusing
   `assignAni`, `outboundCampaignId`, `emitMetric`, `standardDimensions` and
   `Logger` from `src/common/`. Add `tests/resolve-dial-ani.test.ts` covering
   the assigned path, every fallback row in the taxonomy table, E.164
   normalisation including the unroutable case, and attribute key filtering.
2. **`infra-lambdas`** — add a fifth `CampaignLambda` (`ResolveDialAni`,
   `handlerName: "resolve-dial-ani"`, timeout 10s, no event source) with the
   env and IAM from section 6, publish `lambda/resolve-dial-ani-arn`, and add
   error, duration and `AuthFailure`/`ApiTimeout` alarms. Update the Lambda
   count assertion in `test/lambdas-stack.test.ts` from 4 to 5.
3. **`infra-campaign`** — add `lib/flows/dialer-flow.ts` per section 5 and
   register the `CONTACT_FLOW` flow; publish `campaign/dialer-flow-arn`.
4. **`infra-campaign`** — add the state machine per section 4, with the role
   permissions from section 6, and publish
   `campaign/dialer-state-machine-arn`. Extend `test/campaign-stack.test.ts` to
   assert the flow type, the state machine, and that the role carries
   `connect:StartOutboundVoiceContact`.
5. **Docs** — add the new SSM parameters to [Operators
   Manual](operators-manual.md), record results in [Integration Test
   Plan](integration-test-plan.md), and update [Sandbox
   Configuration](sandbox-configuration.md) with what is deployed.

Prerequisites for a meaningful live run are the same as the existing test plan's,
plus one: at least two ANIs available in the OutboundIQ outbound campaign, or
per-contact selection cannot be distinguished from a static number.

## 10. Still open

Two questions only a live run can settle, both recorded so an implementer does
not mistake them for decided:

1. **Whether `TrafficType: "CAMPAIGN"` needs more than the existing onboarding.**
   `infra-connect` already onboards the instance to outbound campaigns via a
   custom resource, and the AWS sample requires the same instance setting for
   `CheckOutboundCallStatus` to work. That is likely sufficient, but it has not
   been exercised through `StartOutboundVoiceContact`.
2. **Whether OutboundIQ returns ANIs strictly from the instance's claimed
   inventory.** This determines whether the unclaimed-number catch is a
   never-taken safety net or a routine path. It is a question for OutboundIQ,
   and it interacts with the known gap that `number-import` neither reconciles
   nor deletes, so a number released in Connect lingers in OutboundIQ (roadmap
   P2.4).

A third item is a decision rather than an unknown: whether orchestrated dialing
replaces the agentless campaign or runs alongside it. This document assumes
alongside, because that keeps the campaign as a documented fallback and lets the
two be compared on the same instance. Choosing to replace it would simplify the
`FromNumberFallback` alarm in section 7.
