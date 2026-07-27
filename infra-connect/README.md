# infra-connect

CDK app that provisions the Amazon Connect instance for the OutboundIQ POC.

## What it creates

- **Amazon Connect instance** (`CfnInstance`, `CONNECT_MANAGED` identity) with **inbound + outbound calls** and **contact-flow logging** enabled (logs go to CloudWatch automatically).
- **Outbound-campaigns onboarding** — an `AwsCustomResource` calling `connectcampaignsv2:StartInstanceOnboardingJob`, the equivalent of the console's enable toggle. [`infra-campaign`](../infra-campaign/) cannot create its contact flows or campaign without it, so it is automated rather than left to an operator. The call is idempotent, and the job also creates the `AWSServiceRoleForConnectCampaigns` service-linked role.
- SSM identifiers for downstream stacks: `/dev/connect-poc/connect/instance-arn`, `/connect/instance-id`.
- Manual-config placeholder SSM params (seeded `TBD`): `/connect/source-phone-number` and `/connect/default-ani`.

## Manual steps (whenever ready — deploys stay green without them)

1. **Claim a phone number** for the instance (Connect console → Channels → Phone numbers) and set it:
   ```bash
   aws ssm put-parameter --overwrite --name /dev/connect-poc/connect/source-phone-number --type String --value "+1XXXXXXXXXX"
   ```
2. **Set the default fallback ANI** (used by the whisper flow when the OutboundIQ lookup fails):
   ```bash
   aws ssm put-parameter --overwrite --name /dev/connect-poc/connect/default-ani --type String --value "+1XXXXXXXXXX"
   ```

Until both are real E.164 values, [`infra-campaign`](../infra-campaign/) deploys with no
campaign source number and no fallback caller-ID action in the whisper flow, so calls use
the queue's outbound caller ID. Once set, re-run the **Deploy (dev)** workflow to apply
them.

> Re-deploying this stack resets the two placeholders to `TBD`, so re-apply them afterwards.

Onboarding is asynchronous. If the custom resource reports a failure, the status stays
`FAILED` for 14 days until `delete-instance-onboarding-job` is called — see the
[deployment runbook](../docs/deployment-runbook.md) rollback section.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```

## Depended on by

- [`infra-connect-admin`](../infra-connect-admin/), [`infra-campaign`](../infra-campaign/) (read the instance ARN from SSM).
