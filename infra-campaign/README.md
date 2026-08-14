# infra-campaign

CDK app for the outbound campaign. Depends on [`infra-connect`](../infra-connect/), [`infra-connect-admin`](../infra-connect-admin/), and [`infra-lambdas`](../infra-lambdas/) (reads their outputs from SSM).

## What it creates

- **Contact-list S3 bucket** (`dev-connect-poc-contact-list`) — SSE-KMS, HTTPS-only, versioned, block-public-access; `DESTROY` in dev — plus a sample `contacts/sample-contacts.csv` (illustrative; contacts are loaded manually for the POC).
- **Whisper flow** (`OUTBOUND_WHISPER`) — invokes the OutboundIQ ANI-lookup Lambda and sets the outbound caller ID to the returned ANI. There is no explicit fallback action: an empty `outbound_ani` makes Connect place the call with the queue's configured outbound caller ID. It is linked as the queue's outbound caller flow, so it runs for **agent-initiated calls only** (see [dial attribution](#dial-attribution-and-the-agentless-campaign)).
- **Campaign flow** (`CAMPAIGN`) — runs once the customer answers a campaign dial. It is currently a no-op that ends the flow; the whisper flow ARN is passed in but not yet wired to a `TransferToFlow`.
- **Agentless campaign** (`AWS::ConnectCampaignsV2::Campaign`) — telephony, `OutboundMode: Agentless`, referencing the instance, campaign flow, source phone number, and queue. It carries an `owner` tag holding the instance ARN, which AWS requires for a campaign to be viewable or editable in the Connect admin website: the website reads campaign state through the instance's `AWSServiceRoleForAmazonConnect` service-linked role, and that role's campaign permissions are scoped by the tag. Removing it deploys fine and then 403s the UI on `connect-campaigns:GetCampaignState`.
- **Stack output `SourcePhoneNumberStatus`** — whether this deploy applied the claimed number or omitted it.
- **Lambda permission** allowing `connect.amazonaws.com` to invoke the ANI Lambda.
- SSM output: `/dev/connect-poc/campaign/campaign-arn`.

## Reads from SSM

`connect/instance-arn`, `connect/instance-id`, `connect/queue-arn`, `connect/source-phone-number`, `lambda/ani-lookup-arn`.

## Dial attribution and the agentless campaign

The whisper flow can only set caller ID per contact on the path it is attached to. `updateQueueOutboundCallerConfig` makes it the queue's outbound caller flow, which runs for agent-initiated calls, and its blocks execute before the call is placed — so those dials get the ANI OutboundIQ assigned, recorded on the contact as `outbound_ani`.

Agentless campaign dials cannot. Amazon Connect fixes the caller ID at campaign-creation time via `ConnectSourcePhoneNumber`, and the campaign flow only runs after the call connects, so no Lambda can change what the customer sees. For those dials the contact's `SystemEndpoint` is the correct and authoritative `from_number`, and `post-call` will report `FromNumberFallback` with `from_number_source: system-endpoint` every time. Per-prospect ANI on the campaign path would require dialing through `StartOutboundVoiceContact`, which takes a `SourcePhoneNumber` per call.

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
