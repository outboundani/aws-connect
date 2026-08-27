# Operators Manual: SSM Parameters

This document is the operational reference for the AWS Systems Manager (SSM)
Parameter Store parameters used across the `connect-poc` project. It covers
every parameter, which components write and read it, and how each value is set
(dynamically at deploy time, or manually by an operator).

## Naming convention

All parameters live under a per-environment prefix:

```
/{env}/{project}/{key}
```

For the `dev` environment (`project = connect-poc`) the prefix is
`/dev/connect-poc`. Examples below use the `dev` prefix; substitute the
environment name for other environments.

Full paths are produced by `ssmParamPath(config, key)` in each infra component's
`lib/config/naming.ts`. The prefix on its own comes from `ssmParamPrefix(config)`,
which exists only in `infra-lambdas`, and is what the runtime Lambdas receive as
the `SSM_PARAM_PREFIX` environment variable.

## How parameters are set

Each parameter is set in one of three ways:

- **Dynamic (deploy)** — Written by a CDK stack from a resource attribute (for
  example a Lambda ARN or the Connect instance id). CloudFormation sets the value
  on every deploy. Operators should not edit these by hand; a redeploy will
  overwrite them.
- **Seeded + operator override** — The stack seeds a usable default on deploy,
  but the value is read at runtime so an operator can change it without a
  redeploy. Note the redeploy caveat below.
- **Manual placeholder** — The stack seeds a placeholder that an operator MUST
  replace before the dependent component works. Only one parameter is of this kind
  today, `connect/source-phone-number`, seeded `TBD`.

> Redeploy caveat: any parameter that a stack seeds (the "seeded" and "manual
> placeholder" kinds) is reset to its seed value whenever that stack is
> redeployed, because the value is declared in the CDK code. Re-apply manual
> values after redeploying the owning stack. Purely dynamic parameters are
> always refreshed from the current resource attributes and need no action.

## Parameter inventory

### `connect/*` — Amazon Connect identifiers and the manually set source number

| Parameter (dev path) | Written by | Read by | How set | Seed value |
|----------------------|------------|---------|---------|------------|
| `/dev/connect-poc/connect/instance-arn` | `infra-connect` | `infra-connect-admin`, `infra-campaign`, `infra-lambdas` (the contact-disconnect EventBridge rule's `instanceArn` filter) | Dynamic (deploy) | Connect instance ARN |
| `/dev/connect-poc/connect/instance-id` | `infra-connect` | `infra-lambdas` (number-import `CONNECT_INSTANCE_ID`), `infra-campaign` | Dynamic (deploy) | Connect instance id |
| `/dev/connect-poc/connect/queue-arn` | `infra-connect-admin` | `infra-campaign` | Dynamic (deploy) | Connect queue ARN |
| `/dev/connect-poc/connect/source-phone-number` | `infra-connect` | `infra-campaign` (campaign source number **and** the queue's outbound caller ID) | Manual placeholder | `TBD` |

### `outboundiq/*` — OutboundIQ runtime configuration

| Parameter (dev path) | Written by | Read by | How set | Seed value |
|----------------------|------------|---------|---------|------------|
| `/dev/connect-poc/outboundiq/api-base-url` | `infra-lambdas` | `workflow-outbound-campaign` (ani-lookup, reporting) and `workflow-outboundiq-number-import` (number-import) at runtime | Seeded + operator override | `https://api.outboundiq.cloud` |

### `lambda/*` and `sqs/*` — Lambda / queue references for downstream stacks

| Parameter (dev path) | Written by | Read by | How set | Seed value |
|----------------------|------------|---------|---------|------------|
| `/dev/connect-poc/lambda/ani-lookup-arn` | `infra-lambdas` | `infra-campaign` | Dynamic (deploy) | ani-lookup Lambda ARN |
| `/dev/connect-poc/lambda/post-call-arn` | `infra-lambdas` | (reference / diagnostics) | Dynamic (deploy) | post-call Lambda ARN |
| `/dev/connect-poc/lambda/number-import-arn` | `infra-lambdas` | (reference / diagnostics) | Dynamic (deploy) | number-import Lambda ARN |
| `/dev/connect-poc/sqs/post-call-url` | `infra-lambdas` | (reference / diagnostics) | Dynamic (deploy) | post-call SQS queue URL |

### `campaign/*` — Campaign references

| Parameter (dev path) | Written by | Read by | How set | Seed value |
|----------------------|------------|---------|---------|------------|
| `/dev/connect-poc/campaign/campaign-arn` | `infra-campaign` | (reference / diagnostics) | Dynamic (deploy) | Outbound campaign ARN. **Created only when `connect/source-phone-number` is set** — it carries the same CloudFormation condition as the campaign itself, so while the number is `TBD` this parameter does not exist. |
| `/dev/connect-poc/campaign/whisper-flow-arn` | `infra-campaign` | (reference / diagnostics) | Dynamic (deploy) | Whisper contact flow ARN |

## Producer / consumer overview

```mermaid
flowchart LR
  connect["infra-connect"]
  admin["infra-connect-admin"]
  lambdas["infra-lambdas"]
  campaign["infra-campaign"]
  runtime["workflow-* Lambdas (runtime)"]

  connect -->|"connect/instance-arn, instance-id"| admin
  connect -->|"connect/instance-arn, instance-id, source-phone-number"| campaign
  connect -->|"connect/instance-id, instance-arn"| lambdas
  admin -->|"connect/queue-arn"| campaign
  lambdas -->|"lambda/ani-lookup-arn"| campaign
  lambdas -->|"outboundiq/api-base-url (all)"| runtime
```

Both workflow Lambdas derive their OutboundIQ campaign ids from the Connect
instance id using the shared `campaignIds` helper (`<instance-id>-inbound` /
`<instance-id>-outbound`). `number-import` reads the instance id from the
`CONNECT_INSTANCE_ID` env var (sourced from `connect/instance-id`) and creates
the campaigns; `ani-lookup` reads it from the contact event's `InstanceARN` and
sends `<instance-id>-outbound` as the `/assignment` `dialer_campaign`. When the
ARN is missing, `ani-lookup` omits it and the API key's default campaign applies.
See [Phone Number Import Mapping](phone-import-mapping.md) for the campaign and
ANI payloads `number-import` writes.

## Manual setup runbook

This is the only parameter an operator must set by hand. Everything else is
populated automatically at deploy.

It does not block a deploy: `infra-campaign` gates the campaign resource on a
CloudFormation condition, so while `connect/source-phone-number` is `TBD` the campaign
is skipped rather than the stack failing, and a `TBD` placeholder never reaches a
published flow. Set it whenever the number is claimed.

1. `connect/source-phone-number` — the claimed outbound source phone number in
   E.164 (owned by `infra-connect`). It must be claimed on the Connect instance
   **in the deploy region**: `infra-campaign` resolves its ARN with
   `ListPhoneNumbersV2` to set the queue's outbound caller ID, and a number that
   is not found there fails the deploy.

It is read at deploy time, so after setting it run the **Deploy (dev)** workflow via
`workflow_dispatch` to apply it, then check the campaign stack's
`SourcePhoneNumberStatus` output to confirm what was applied. Mind the redeploy caveat
above: a later `infra-connect` deploy resets it to `TBD`.

Setting or clearing this parameter also switches which custom resource writes the
queue's outbound caller config, so confirm the result on the queue itself:

```bash
aws connect describe-queue --instance-id <instance-id> --queue-id <queue-id> \
  --query "Queue.OutboundCallerConfig"
```

`OutboundFlowId` must remain the whisper flow. What happens to
`OutboundCallerIdNumberId` when the parameter goes back to `TBD` — cleared, or left
stale — depends on undocumented API behaviour and has not been verified; record the
answer here the first time it is observed.

Optionally override:

- `outboundiq/api-base-url` — repoint the runtime Lambdas at a non-production
  OutboundIQ endpoint (e.g. a dev API) without a redeploy.

### Setting a parameter (AWS CLI)

```bash
aws ssm put-parameter \
  --name "/dev/connect-poc/connect/source-phone-number" \
  --value "+15611234567" \
  --type String \
  --overwrite
```

Repeat for `outboundiq/api-base-url` if needed. You can also edit these in the AWS
console under Systems Manager > Parameter Store.

### Verifying

```bash
aws ssm get-parameters-by-path \
  --path "/dev/connect-poc" \
  --recursive \
  --query "Parameters[].{Name:Name,Value:Value}" \
  --output table
```

## Deployment ordering

Because parameters flow between stacks, deploy in dependency order (the
`deploy-dev.yml` pipeline enforces this):

`infra-connect` -> `infra-connect-admin` -> `infra-lambdas` -> `infra-campaign`

The runtime Lambdas (`workflow-outbound-campaign`,
`workflow-outboundiq-number-import`) are bundled into `infra-lambdas` and read
`outboundiq/*` at invocation time.

## Related: Secrets Manager (not SSM)

The OutboundIQ API key is stored in Secrets Manager, not SSM, but is set the
same way operationally (manual placeholder replaced after deploy):

- Secret name: `dev-connect-poc-outboundiq-api-key` (created by `infra-lambdas`).
- Seed value: `CHANGE_ME` — the runtime code rejects this placeholder, so it
  must be replaced with the real key before any Lambda that calls OutboundIQ
  will succeed. `number-import` runs nightly at 02:00 `America/New_York`
  regardless, so an environment left on the placeholder raises that Lambda's
  errors and `AuthFailure` alarms every night until the key is set. That is the
  expected symptom of an unpopulated secret, not a fault in the import.
- Consumed by: `ani-lookup`, `reporting` (campaign) and `number-import` via the
  `OUTBOUNDIQ_API_KEY_SECRET_ID` environment variable. The key may be stored as
  a raw string or as `{ "apiKey": "..." }`.

```bash
aws secretsmanager put-secret-value \
  --secret-id "dev-connect-poc-outboundiq-api-key" \
  --secret-string "YOUR_UNIVERSAL_API_KEY"
```
