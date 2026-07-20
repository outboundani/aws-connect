# infra-campaign

CDK app for the outbound campaign. Depends on [`infra-connect`](../infra-connect/), [`infra-connect-admin`](../infra-connect-admin/), and [`infra-lambdas`](../infra-lambdas/) (reads their outputs from SSM).

## What it creates

- **Contact-list S3 bucket** (`dev-connect-poc-contact-list`) — SSE-KMS, HTTPS-only, versioned, block-public-access; `DESTROY` in dev — plus a sample `contacts/sample-contacts.csv` (illustrative; contacts are loaded manually for the POC).
- **Whisper flow** (`OUTBOUND_WHISPER`) — invokes the OutboundIQ ANI-lookup Lambda, sets the outbound caller ID to the returned ANI (falls back to `/connect/default-ani` on `status != assigned` or error), greets the customer, and disconnects.
- **Campaign flow** (`CAMPAIGN`) — hands the connected contact off to the whisper flow.
- **Agentless campaign** (`AWS::ConnectCampaignsV2::Campaign`) — telephony, `OutboundMode: Agentless`, referencing the instance, campaign flow, source phone number, and queue.
- **Lambda permission** allowing `connect.amazonaws.com` to invoke the ANI Lambda.
- SSM output: `/dev/connect-poc/campaign/campaign-arn`.

## Reads from SSM

`connect/instance-arn`, `connect/instance-id`, `connect/queue-arn`, `connect/source-phone-number`, `connect/default-ani`, `lambda/ani-lookup-arn`.

## Prerequisites / manual steps

- Deploy `infra-connect`, `infra-connect-admin`, `infra-lambdas` first.
- Set the `source-phone-number` and `default-ani` SSM params (see [`infra-connect`](../infra-connect/)). The stack **deploys fine while these are still `TBD`**, but the campaign will not place valid calls until both are real E.164 values. They are read at deploy time, so **update the params and redeploy `infra-campaign`** once the number is claimed.
- **Onboard the instance to outbound campaigns** in the Connect console (no CloudFormation support) — the `ConnectCampaignsV2::Campaign` resource requires this.
- **Load contacts** into the campaign (console/API); the S3 sample list is illustrative.

> The Connect flow-language `Type`/`Parameters` in [`lib/flows`](lib/flows/) are modeled on console exports. Validate against a fresh console export before a production deploy.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```
