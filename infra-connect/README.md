# infra-connect

CDK app that provisions the Amazon Connect instance for the OutboundIQ POC.

## What it creates

- **Amazon Connect instance** (`CfnInstance`, `CONNECT_MANAGED` identity) with **inbound + outbound calls** and **contact-flow logging** enabled (logs go to CloudWatch automatically).
- **Outbound-campaigns onboarding** — an `AwsCustomResource` calling `connectcampaignsv2:StartInstanceOnboardingJob`, the equivalent of the console's enable toggle. [`infra-campaign`](../infra-campaign/) cannot create its contact flows or campaign without it, so it is automated rather than left to an operator. The call is idempotent, and the job also creates the `AWSServiceRoleForConnectCampaigns` service-linked role. Its IAM policy mirrors the onboarding policy AWS documents; a missing action shows up as an asynchronous `IAM_ACCESS_DENIED`, so keep the two in step.
- **Stack output `CampaignsOnboardingStatus`** — the onboarding status as of the last deploy (`IN_PROGRESS`, `SUCCEEDED`, or `FAILED`).
- SSM identifiers for downstream stacks: `/dev/connect-poc/connect/instance-arn`, `/connect/instance-id`.
- Manual-config placeholder SSM params (seeded `TBD`): `/connect/source-phone-number` and `/connect/default-ani`. Only the first is read by a downstream stack; `default-ani` is reserved (see below).

## Manual steps (whenever ready — deploys stay green without them)

1. **Claim a phone number** for the instance (Connect console → Channels → Phone numbers) and set it:
   ```bash
   aws ssm put-parameter --overwrite --name /dev/connect-poc/connect/source-phone-number --type String --value "+1XXXXXXXXXX"
   ```

Until it is a real E.164 value, [`infra-campaign`](../infra-campaign/) deploys without the
campaign resource, so no campaign dialing happens. Once set, re-run the **Deploy (dev)**
workflow to apply it.

`/connect/default-ani` is **reserved and currently read by nothing**. It was intended as a
fallback caller ID for the whisper flow, but no such branch exists: when the OutboundIQ
lookup returns no ANI, the flow leaves `outbound_ani` empty and Connect places the call
with the queue's configured outbound caller ID. Setting it has no effect today.

> Re-deploying this stack resets both placeholders to `TBD`, so re-apply `source-phone-number` afterwards.

Onboarding is asynchronous, and `StartInstanceOnboardingJob` returns HTTP 200 with the
outcome in the body — so a failed onboarding leaves this stack green. Check the
`CampaignsOnboardingStatus` output after a deploy. Once it reports `FAILED` the status
is replayed for 14 days, and clearing it takes an explicit
`delete-instance-onboarding-job` followed by `start-instance-onboarding-job`; a plain
redeploy will not re-invoke the custom resource. See the recovery steps and the known
onboarding limitations in the [deployment runbook](../docs/deployment-runbook.md).

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```

## Depended on by

- [`infra-connect-admin`](../infra-connect-admin/), [`infra-campaign`](../infra-campaign/) (read the instance ARN from SSM).
