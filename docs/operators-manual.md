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

The prefix is produced by `ssmParamPath(config, key)` in each infra component's
`lib/config/naming.ts`, and the runtime Lambdas receive `/{env}/{project}` via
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
- **Manual placeholder** — The stack seeds a placeholder (`TBD` or a blank
  space) that an operator MUST replace before the dependent component works.

> Redeploy caveat: any parameter that a stack seeds (the "seeded" and "manual
> placeholder" kinds) is reset to its seed value whenever that stack is
> redeployed, because the value is declared in the CDK code. Re-apply manual
> values after redeploying the owning stack. Purely dynamic parameters are
> always refreshed from the current resource attributes and need no action.

## Parameter inventory

### `connect/*` — Amazon Connect identifiers and manual call settings

| Parameter (dev path) | Written by | Read by | How set | Seed value |
|----------------------|------------|---------|---------|------------|
| `/dev/connect-poc/connect/instance-arn` | `infra-connect` | `infra-connect-admin`, `infra-campaign` | Dynamic (deploy) | Connect instance ARN |
| `/dev/connect-poc/connect/instance-id` | `infra-connect` | `infra-lambdas` (number-import `CONNECT_INSTANCE_ID`), `infra-campaign` | Dynamic (deploy) | Connect instance id |
| `/dev/connect-poc/connect/queue-arn` | `infra-connect-admin` | `infra-campaign` | Dynamic (deploy) | Connect queue ARN |
| `/dev/connect-poc/connect/source-phone-number` | `infra-connect` | `infra-campaign` | Manual placeholder | `TBD` |
| `/dev/connect-poc/connect/default-ani` | `infra-connect` | `infra-campaign` | Manual placeholder | `TBD` |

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
| `/dev/connect-poc/campaign/campaign-arn` | `infra-campaign` | (reference / diagnostics) | Dynamic (deploy) | Outbound campaign ARN |

## Producer / consumer overview

```mermaid
flowchart LR
  connect["infra-connect"]
  admin["infra-connect-admin"]
  lambdas["infra-lambdas"]
  campaign["infra-campaign"]
  runtime["workflow-* Lambdas (runtime)"]

  connect -->|"connect/instance-arn, instance-id"| admin
  connect -->|"connect/instance-arn, instance-id, source-phone-number, default-ani"| campaign
  connect -->|"connect/instance-id"| lambdas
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

## Manual setup runbook

These are the only parameters an operator must set by hand. Everything else is
populated automatically at deploy.

Neither one blocks a deploy, and neither depends on the other: `infra-campaign` gates
each on its own CloudFormation condition. While `connect/source-phone-number` is
`TBD` the campaign is created with no source phone number; while
`connect/default-ani` is `TBD` the whisper flow is published without its fallback
caller-ID action. Either way calls fall back to the outbound caller ID of the queue
behind the flow instead of the stack failing to deploy, and a `TBD` placeholder never
reaches a published flow. Set them whenever the number is claimed — one at a time is
fine.

1. `connect/source-phone-number` — the claimed outbound source phone number in
   E.164 (owned by `infra-connect`).
2. `connect/default-ani` — the fallback outbound ANI in E.164, used when the
   OutboundIQ lookup fails (owned by `infra-connect`).

Both are read at deploy time, so after setting them run the **Deploy (dev)**
workflow via `workflow_dispatch` to apply them, then check the campaign stack's
`SourcePhoneNumberStatus` and `DefaultAniStatus` outputs to confirm what was applied.
Mind the redeploy caveat above: a later `infra-connect` deploy resets them to `TBD`.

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

Repeat for `connect/default-ani` and (if needed) `outboundiq/api-base-url`. You
can also edit these in the AWS console under
Systems Manager > Parameter Store.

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
  will succeed.
- Consumed by: `ani-lookup`, `reporting` (campaign) and `number-import` via the
  `OUTBOUNDIQ_API_KEY_SECRET_ID` environment variable. The key may be stored as
  a raw string or as `{ "apiKey": "..." }`.

```bash
aws secretsmanager put-secret-value \
  --secret-id "dev-connect-poc-outboundiq-api-key" \
  --secret-string "YOUR_UNIVERSAL_API_KEY"
```
