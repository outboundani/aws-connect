# infra-campaign

CDK app for the outbound campaign. Depends on [`infra-connect`](../infra-connect/), [`infra-connect-admin`](../infra-connect-admin/), and [`infra-lambdas`](../infra-lambdas/) (reads their outputs from SSM).

## What it creates

- **Contact-list S3 bucket** (`dev-connect-poc-contact-list`) — SSE-KMS, HTTPS-only, versioned, block-public-access; `DESTROY` in dev — plus a sample `contacts/sample-contacts.csv` (illustrative; contacts are loaded manually for the POC).
- **Whisper flow** (`OUTBOUND_WHISPER`) — invokes the OutboundIQ ANI-lookup Lambda, sets the outbound caller ID to the returned ANI (falls back to `/connect/default-ani` on `status != assigned` or error), greets the customer, and disconnects.
- **Campaign flow** (`CAMPAIGN`) — hands the connected contact off to the whisper flow.
- **Agentless campaign** (`AWS::ConnectCampaignsV2::Campaign`) — telephony, `OutboundMode: Agentless`, referencing the instance, campaign flow, source phone number, and queue.
- **Stack outputs `SourcePhoneNumberStatus` and `DefaultAniStatus`** — whether this deploy applied each manual call setting or omitted it.
- **Lambda permission** allowing `connect.amazonaws.com` to invoke the ANI Lambda.
- SSM output: `/dev/connect-poc/campaign/campaign-arn`.

## Reads from SSM

`connect/instance-arn`, `connect/instance-id`, `connect/queue-arn`, `connect/source-phone-number`, `connect/default-ani`, `lambda/ani-lookup-arn`.

## Prerequisites / manual steps

- Deploy `infra-connect`, `infra-connect-admin`, `infra-lambdas` first. `infra-connect` also onboards the instance to outbound campaigns, which the `ConnectCampaignsV2::Campaign` resource and both contact flows require.
- **Claiming the outbound number stays a manual console step**, and this stack deploys green without it. `source-phone-number` and `default-ani` are gated on separate CloudFormation conditions (`SourcePhoneNumberUnset`, `DefaultAniUnset`), so all four combinations of set and unset deploy. While `source-phone-number` is `TBD` the campaign is created with no `ConnectSourcePhoneNumber` (valid, because `ConnectQueueId` supplies the caller ID); while `default-ani` is `TBD` the whisper flow is published without its fallback caller-ID action, so a non-E.164 placeholder never reaches a flow. Calls then use the queue's outbound caller ID rather than the stack failing to deploy.
- Once a number is claimed, set `source-phone-number` and `default-ani` (see [`infra-connect`](../infra-connect/)) and re-run the **Deploy (dev)** workflow (`workflow_dispatch`) to apply them — both are read at deploy time, and no code change is needed to trigger it. Setting just one is fine; the other stays omitted.
- **Load contacts** into the campaign (console/API); the S3 sample list is illustrative.

> The Connect flow-language `Type`/`Parameters` in [`lib/flows`](lib/flows/) are modeled on console exports. Validate against a fresh console export before a production deploy.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```
