# infra-connect

CDK app that provisions the Amazon Connect instance for the OutboundIQ POC.

## What it creates

- **Amazon Connect instance** (`CfnInstance`, `CONNECT_MANAGED` identity) with **inbound + outbound calls** and **contact-flow logging** enabled (logs go to CloudWatch automatically).
- SSM identifiers for downstream stacks: `/dev/connect-poc/connect/instance-arn`, `/connect/instance-id`.
- Manual-config placeholder SSM params (seeded `TBD`): `/connect/source-phone-number` and `/connect/default-ani`.

## Manual steps (post-deploy)

1. **Claim a phone number** for the instance (Connect console → Channels → Phone numbers; not reliably supported in CloudFormation) and set it:
   ```bash
   aws ssm put-parameter --overwrite --name /dev/connect-poc/connect/source-phone-number --type String --value "+1XXXXXXXXXX"
   ```
2. **Set the default fallback ANI** (used by the whisper flow when the OutboundIQ lookup fails):
   ```bash
   aws ssm put-parameter --overwrite --name /dev/connect-poc/connect/default-ani --type String --value "+1XXXXXXXXXX"
   ```
3. **Onboard the instance to outbound campaigns** (Connect console; no CloudFormation support) before deploying [`infra-campaign`](../infra-campaign/).

> Re-deploying this stack resets the two placeholders to `TBD`. Set them after the final `infra-connect` deploy and before deploying `infra-campaign`.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```

## Depended on by

- [`infra-connect-admin`](../infra-connect-admin/), [`infra-campaign`](../infra-campaign/) (read the instance ARN from SSM).
