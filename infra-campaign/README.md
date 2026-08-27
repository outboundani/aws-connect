# infra-campaign

CDK app for the outbound campaign. Depends on [`infra-connect`](../infra-connect/), [`infra-connect-admin`](../infra-connect-admin/), and [`infra-lambdas`](../infra-lambdas/) (reads their outputs from SSM).

## What it creates

- **Contact-list S3 bucket** (`dev-connect-poc-contact-list`) — SSE-KMS, HTTPS-only, versioned, block-public-access; `DESTROY` in dev — plus a sample `contacts/sample-contacts.csv` (illustrative; contacts are loaded manually for the POC).
- **Whisper flow** (`OUTBOUND_WHISPER`) — invokes the OutboundIQ ANI-lookup Lambda and sets the outbound caller ID to the returned ANI. There is no explicit fallback action: an empty `outbound_ani` makes Connect place the call with the queue's configured outbound caller ID. It is linked as the queue's outbound caller flow, so it runs for **agent-initiated calls only** (see [dial attribution](#dial-attribution-and-the-agentless-campaign)).
- **Queue outbound caller config** — the whisper flow link plus the queue's outbound caller ID number, taken from `connect/source-phone-number`. See [queue outbound caller config](#queue-outbound-caller-config) for why this lives here and not on the queue resource.
- **Campaign contact flow** (`CONTACT_FLOW`) — runs once the customer answers a campaign dial. A no-op that enables logging and disconnects, because anything it did would happen after the number was presented. The type is not incidental: `connectContactFlowId` accepts only Connect's inbound type. `CAMPAIGN` flows drive dialing and belong in `connectCampaignFlowArn`, which is unset here — contacts are pushed in with `PutOutboundRequestBatch` rather than drawn from a Customer Profiles segment. `OUTBOUND_WHISPER` flows cannot run on the campaign path at all.
- **Agentless campaign** (`AWS::ConnectCampaignsV2::Campaign`) — telephony, `OutboundMode: Agentless`, referencing the instance, campaign contact flow, source phone number, and queue. Answering-machine detection is disabled (`enableAnswerMachineDetection: false`), so campaign dispositions come from the disconnect reason rather than AMD. It carries an `owner` tag holding the instance ARN, which AWS requires for a campaign to be viewable or editable in the Connect admin website: the website reads campaign state through the instance's `AWSServiceRoleForAmazonConnect` service-linked role, and that role's campaign permissions are scoped by the tag. Removing it deploys fine and then 403s the UI on `connect-campaigns:GetCampaignState`.
- **Stack output `SourcePhoneNumberStatus`** — whether this deploy applied the claimed number or omitted it.
- **Lambda permission** allowing `connect.amazonaws.com` to invoke the ANI Lambda, plus an `AWS::Connect::IntegrationAssociation` registering it with the instance. Both are required — with the permission alone, `InvokeLambdaFunction` fails at runtime.
- SSM outputs, both for reference and diagnostics only (no stack reads them):
  - `/dev/connect-poc/campaign/whisper-flow-arn`
  - `/dev/connect-poc/campaign/campaign-arn` — carries the same condition as the campaign, so it does not exist while `connect/source-phone-number` is `TBD`.

## Reads from SSM

`connect/instance-arn`, `connect/instance-id`, `connect/queue-arn`, `connect/source-phone-number`, `lambda/ani-lookup-arn`.

## Queue outbound caller config

Two things are written onto `dev-connect-poc-queue` from this stack rather than from [`infra-connect-admin`](../infra-connect-admin/): the outbound caller flow, because the whisper flow does not exist when the queue is first created, and the outbound caller ID number, which is the fallback Connect presents whenever the whisper flow returns an empty `outbound_ani`.

`AWS::Connect::Queue` does have an `OutboundCallerConfig` property, so the number could be declared on the queue instead. It deliberately is not. CloudFormation does not manage that property today, which is what lets this stack own it without drift; declaring it would make CloudFormation a competing owner, and an `infra-connect-admin` deploy could then clear the whisper flow link written here out of band.

`UpdateQueueOutboundCallerConfig` takes `OutboundCallerConfig` as a whole and AWS does not document whether omitted members are merged or replaced, so every call sends every field it manages and exactly one call runs per deploy, selected by the `SourcePhoneNumberSet` / `SourcePhoneNumberUnset` conditions:

| Condition | Resource | Sends |
|-----------|----------|-------|
| Number is `TBD` | `LinkWhisperFlowToQueue` | `OutboundFlowId` only |
| Number is set | `LinkQueueOutboundCaller` | `OutboundFlowId` + `OutboundCallerIdNumberId` |

`OutboundCallerIdNumberId` needs a phone-number id or ARN, but the SSM parameter holds E.164 and reaches the template as an `AWS::SSM::Parameter::Value<String>` parameter that CloudFormation resolves at deploy time, so it cannot be converted at synth. A `LookupSourcePhoneNumber` custom resource calls `ListPhoneNumbersV2` with the number as `PhoneNumberPrefix` and hands the resulting `PhoneNumberArn` to the update call. Three consequences worth knowing:

- The number must be claimed **on this instance in the deploy region**, or the lookup returns nothing and the deploy fails. The campaign resource rejects the same value, so this is not a new failure mode, but it surfaces first and as a custom-resource error.
- `PhoneNumberPrefix` is validated against `\+?[0-9]{1,11}`. A `+1` number fits exactly; a longer subscriber number (for example `+44`) is rejected.
- `OutboundCallerIdName` is left unmanaged, so the number is what the customer sees. A name set by hand in the console may not survive a deploy.

Reverting the parameter to `TBD` swaps back to the flow-only resource. Whether that clears the caller ID number or leaves it stale depends on the same undocumented merge-versus-replace behaviour and has not been verified; the whisper flow link is sent on both paths either way.

## Dial attribution and the agentless campaign

The whisper flow can only set caller ID per contact on the path it is attached to. `updateQueueOutboundCallerConfig` makes it the queue's outbound caller flow, which runs for agent-initiated calls, and its blocks execute before the call is placed — so those dials get the ANI OutboundIQ assigned, recorded on the contact as `outbound_ani`.

Agentless campaign dials cannot. Amazon Connect fixes the caller ID at campaign-creation time via `ConnectSourcePhoneNumber`, and the campaign contact flow only runs after the call connects, so no Lambda can change what the customer sees. For those dials the contact's `SystemEndpoint` is the correct and authoritative `from_number`, and `post-call` will report `FromNumberFallback` with `from_number_source: system-endpoint` every time. Per-prospect ANI on the campaign path would require dialing through `StartOutboundVoiceContact`, which takes a `SourcePhoneNumber` per call.

## Prerequisites / manual steps

- Deploy `infra-connect`, `infra-connect-admin`, `infra-lambdas` first. `infra-connect` also onboards the instance to outbound campaigns, which the `ConnectCampaignsV2::Campaign` resource and both contact flows require.
- **Claiming the outbound number stays a manual console step**, and this stack deploys green without it. `source-phone-number` is gated on a CloudFormation condition (`SourcePhoneNumberSet`), so both the set and unset cases deploy. While it is `TBD` the campaign resource is skipped entirely; the flows, bucket, and Lambda wiring still deploy, so the environment is ready the moment the number is claimed.
- Once a number is claimed, set `source-phone-number` (see [`infra-connect`](../infra-connect/)) and re-run the **Deploy (dev)** workflow (`workflow_dispatch`) to apply it — it is read at deploy time, and no code change is needed to trigger it.
- **Load contacts** into the campaign (console/API); the S3 sample list is illustrative.

> The Connect flow-language `Type`/`Parameters` in [`lib/flows`](lib/flows/) are modeled on console exports. Validate against a fresh console export before a production deploy.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```
