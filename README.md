## Original brief

> This is an AWS Connect project. It consists of a single provisioned Connect
> instance configured with an outbound campaign module. The campaign consists of a
> single queue, one sample contact list, and one campaign flow configured to invoke
> a whisper flow. The whisper flow receives contact context and calls a custom Typescript
> Lambda that does a OutboundIQ ANI JSON API call for the contact location and returns the
> preferred outbound call number ot use. CloudWatch logs API timeouts > 3s, malformed responses,
> authentication failures, and success metrics. The flow sets the outbound ANI to
> the returned phone number from the API response, with a Default fallback on Lambda error. CloudWatch logs Lambda timeouts >
> 8s. During the call the flow says hello and disconnects. After the
> call a post-call Lambda captures the disposition, maps it to a custom schema, and
> enqueues it on a post-call SQS (with a DLQ after 3 retries, retained 2 weeks). A
> reporting Lambda consumes the queue and posts to the OutboundIQ reporting API, with CloudWatch
> logging processing errors, API issues, and success metrics.
> OutboundIQ documentation is available at https://docs.outboundiq.cloud/reference/assignment
> Experimental Amazon Connect CDK Constructs available at https://github.com/aws-samples/sample-cdk-constructs-for-amazon-connect

### Where the implementation diverged from the brief

The brief above is the original ask, kept for reference. Two things turned out
differently once built, both documented in
[Integration Findings](docs/integration-findings.md):

- **The campaign's flow does not say hello, and cannot invoke the whisper flow.**
  It is a no-op that disconnects immediately, because anything it did would
  happen after the customer answered. The brief's wiring is not available at all:
  a campaign's `connectContactFlowId` accepts only `CONTACT_FLOW`, Connect's
  inbound type, and outbound whisper flows run solely for calls an agent places
  from the CCP.
- **Per-contact ANI works only on agent-initiated calls.** Agentless campaign
  dials take their caller ID from the campaign's fixed
  `ConnectSourcePhoneNumber`, set at campaign-creation time, so no flow or Lambda
  can vary it per prospect. Two routes around this are designed and neither is
  built: [Orchestrated Dialing](docs/orchestrated-dialing.md) leaves Connect
  Campaigns for `StartOutboundVoiceContact`, and [Managed Campaign
  ANI](docs/managed-campaign-ani.md) stays inside Campaigns using a `MANAGED`
  campaign and a `CAMPAIGN` flow.

## Documentation

| Document | What it covers |
|----------|----------------|
| [Sandbox Configuration](docs/sandbox-configuration.md) | What is deployed: instance settings, admin objects, flows, Lambdas, access model |
| [Deployment Runbook](docs/deployment-runbook.md) | How to stand the environment up, configure it, and recover |
| [Operators Manual](docs/operators-manual.md) | Every SSM parameter: who writes it, who reads it, how it is set |
| [Integration Findings](docs/integration-findings.md) | Whether the whisper flow + Lambda pattern works, and the alternatives assessed |
| [Orchestrated Dialing](docs/orchestrated-dialing.md) | Design (not built) for per-contact ANI on agentless dials via `StartOutboundVoiceContact` |
| [Managed Campaign ANI](docs/managed-campaign-ani.md) | Design (not built) for per-prospect ANI inside Connect Campaigns, via a `MANAGED` campaign and a `CAMPAIGN` flow |
| [Post-Call Architecture](docs/post-call-architecture.md) | Disposition reporting: event source rationale, field mapping, retries, scaling |
| [Phone Number Import Mapping](docs/phone-import-mapping.md) | Field-level mapping from Connect phone inventory to OutboundIQ |
| [Integration Test Plan](docs/integration-test-plan.md) | Call matrix, error scenarios, latency method, pass/fail criteria |
| [Production Roadmap](docs/production-roadmap.md) | What production would require, and the follow-on Marketplace sequencing |
| [Handoff Package](docs/handoff.md) | Deliverable index, access inventory, open items |

## Components (monorepo)

Each `infra-*` folder is a self-contained, independently deployable CDK app.

| Component | Purpose |
|-----------|---------|
| [`infra-cicd`](infra-cicd/) | One-time GitHub OIDC provider + scoped deploy role (manual bootstrap) |
| [`infra-connect`](infra-connect/) | Amazon Connect instance (outbound enabled) |
| [`infra-connect-admin`](infra-connect-admin/) | Hours, queue, routing profile, security profile, sample agent |
| [`infra-lambdas`](infra-lambdas/) | IaC for the Typescript Lambdas: SQS + DLQ, secrets, EventBridge, alarms (packages both runtime components) |
| [`infra-campaign`](infra-campaign/) | Contact flows, contact-list bucket, outbound campaign |
| [`workflow-outbound-campaign`](workflow-outbound-campaign/) | Typescript Lambda runtime code: ANI lookup / post-call / reporting handlers + shared `common/` |
| [`workflow-outboundiq-number-import`](workflow-outboundiq-number-import/) | Typescript Lambda runtime code: nightly number import (Connect claimed numbers -> OutboundIQ campaigns + dispositions + ANIs) |

## Stack / SSM dependency graph

Cross-stack values are shared via SSM Parameter Store (no hard CloudFormation
exports), keeping components independently deployable.

```mermaid
flowchart LR
    cicd[infra-cicd] -. bootstrap .-> all[all deploys]
    connect[infra-connect] -->|instance-arn, ANI| admin[infra-connect-admin]
    connect -->|instance-arn| campaign[infra-campaign]
    connect -->|"instance-id, instance-arn"| lambdas[infra-lambdas]
    admin -->|queue-arn| campaign
    lambdas -->|ani-lookup-arn| campaign
    campaignwf[workflow-outbound-campaign] -. bundled .-> lambdas
    importwf[workflow-outboundiq-number-import] -. bundled .-> lambdas
```

Deploy order: `infra-cicd` (once) -> `infra-connect` -> `infra-connect-admin` ->
`infra-lambdas` -> `infra-campaign`. The pipeline deploys these strictly in sequence
and stops the chain if one fails.

## CI/CD

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml): on PR/push, detects changed
  components (`dorny/paths-filter`) and runs typecheck + lint + `format:check` + test (and
  `cdk synth` for the CDK apps) only for those.
- [`.github/workflows/deploy-dev.yml`](.github/workflows/deploy-dev.yml): runs after the
  `CI` workflow completes on `main` and only if it succeeded (gated via `workflow_run`), or
  on manual dispatch (which deploys the full stack). It assumes the OIDC role and deploys
  changed components in dependency order via [`reusable-deploy.yml`](.github/workflows/reusable-deploy.yml).
  Configure branch protection to require the `CI gate` check so unreviewed/failing code
  cannot land on `main` and trigger a deploy.
- [`.github/workflows/validate-oidc.yml`](.github/workflows/validate-oidc.yml): manual
  (`workflow_dispatch`) check that GitHub can assume the deploy role via OIDC. Run it after
  the `infra-cicd` bootstrap, before deploying stacks.
- After deploying `infra-cicd`, set the `AWS_ROLE_ARN` (and optional `AWS_REGION`,
  `ALARM_SNS_EMAIL`) **repository-level** variable to the emitted deploy-role ARN.
  Environment-scoped variables override repository-level ones if you later add non-dev
  environments.

Deploys are designed to stay green with no manual AWS configuration in place: the
instance is onboarded to outbound campaigns automatically, and the manual call setting
is gated on a condition, so both the set and unset cases deploy. While
`connect/source-phone-number` is `TBD` the campaign resource is skipped. A malformed
`ALARM_SNS_EMAIL` is likewise dropped with a warning rather than failing the stack.
Missing configuration surfaces at call time, not deploy time.
See the [deployment runbook](docs/deployment-runbook.md) and the
[phone number import mapping](docs/phone-import-mapping.md).

## Runtime configuration (no redeploy)

The OutboundIQ integration is configured at runtime via SSM Parameter Store, so the
endpoint can be repointed without redeploying the Lambdas:

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `/dev/connect-poc/outboundiq/api-base-url` | `https://api.outboundiq.cloud` | API base URL (change to a dev endpoint here) |

The API key lives in Secrets Manager (`dev-connect-poc-outboundiq-api-key`, seeded
`CHANGE_ME`). The Lambdas cache SSM/secret reads for ~60s, so changes take effect
within the cache TTL.

## Prerequisites

- Node.js 24 and npm (matches CI and the Lambda runtime)
- AWS account (**TBD** — resolves from your CLI credentials; see each app's `lib/config/environments.ts`)
- CDK-bootstrapped account/region (`npx cdk bootstrap`)

## Local development

```bash
# per component
cd <component> && npm install && npm run typecheck && npm run lint && npm test

# or, with the root task runner (POSIX make; Linux/macOS/Git Bash/WSL)
make install
make ci        # typecheck + lint + format-check + test across all components
make deploy    # cdk deploy the infra apps in dependency order (ENV=dev)
```

> On native Windows PowerShell, run the per-component `npm` commands (make is not
> required).

## Manual steps (not covered by IaC)

These require the AWS console / CLI and are POC-scoped to `dev`:

1. **Bootstrap CI/CD** (once): deploy `infra-cicd`, then set the repository-level
   `AWS_ROLE_ARN` GitHub Actions variable and run the **Validate OIDC Connection**
   workflow.
2. **Populate the API key**: `aws secretsmanager put-secret-value --secret-id dev-connect-poc-outboundiq-api-key --secret-string '<key>'`.
3. **Claim a phone number** in the Connect console and set `/dev/connect-poc/connect/source-phone-number`.
4. **Load contacts** into the campaign (console/API); the S3 sample list is illustrative.
5. **Optionally invoke the `number-import` Lambda** (`{}`, or `{ "dryRun": true }` to
   preview first). It registers the OutboundIQ campaigns, dispositions, and ANIs, and
   runs itself nightly at 02:00 Eastern, so claiming or releasing numbers needs no
   manual re-run — invoke it only to avoid waiting for the next run. Deploying alone
   registers nothing, and OutboundIQ rejects a dial whose disposition does not already
   exist, so this gates dial reporting as well as ANI assignment.

Onboarding the instance to outbound campaigns is **not** a manual step: `infra-connect`
does it via a custom resource. Check the `CampaignsOnboardingStatus` stack output, and
follow the recovery steps in the [deployment runbook](docs/deployment-runbook.md) if it
reports `FAILED`.

See each component's README for details.
