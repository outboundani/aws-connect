# Deployment Runbook

End-to-end procedure for standing up (and operating) the OutboundIQ x Amazon
Connect POC in an environment (examples use `dev`). This complements the
[Operators Manual](operators-manual.md), which is the reference for every SSM
parameter. Read the redeploy caveat there before setting manual values.

## 0. Prerequisites

- Node.js 20+ and npm.
- AWS credentials for the target account (the account/region resolve from
  `CDK_DEFAULT_ACCOUNT` / `CDK_DEFAULT_REGION`; see each app's
  `lib/config/environments.ts`).
- CDK-bootstrapped account/region (`npx cdk bootstrap`).

## 1. One-time CI/CD bootstrap

1. Deploy `infra-cicd`: `cd infra-cicd && npx cdk deploy --require-approval never`.
   GitHub org/repo and the immutable OIDC subject IDs default to this repository;
   see the [infra-cicd README](../infra-cicd/README.md) to deploy for another repo.
2. Set the **repository-level** `AWS_ROLE_ARN` (and optional `AWS_REGION`) GitHub
   Actions variable to the emitted `DeployRoleArn`. Environment-scoped variables
   override repository-level ones, so keep these at the repo level unless you add
   non-dev environments.
3. Run the **Validate OIDC Connection** workflow (`workflow_dispatch`) and confirm
   it passes before deploying any stacks.
4. In GitHub repo settings, configure branch protection on `main` to require the
   **`CI gate`** status check (not the dynamic `Build` matrix jobs). The deploy
   pipeline runs only after `CI` succeeds on `main` (`workflow_run` gate), so a
   required, passing CI gate is what prevents broken code from deploying.

## 2. Deploy the stacks (dependency order)

Deploy in this order (the `deploy-dev.yml` pipeline enforces it; for a local
deploy use `make deploy` or the per-app commands):

`infra-connect` -> `infra-connect-admin` -> `infra-lambdas` -> `infra-campaign`

`infra-campaign` deploys even while the manual Connect config below is still
`TBD` — this is allowed so the stack can be stood up before the outbound number
is claimed. **The campaign will not place valid calls until operators set
`connect/source-phone-number` and `connect/default-ani` to real E.164 values
(step 3) and redeploy `infra-campaign`** (both values are read at deploy time).

## 3. Manual configuration (not covered by IaC)

Set these after the owning stack's final deploy and before deploying
`infra-campaign`. See the [Operators Manual](operators-manual.md) for the full
inventory and CLI syntax.

1. **OutboundIQ API key** (Secrets Manager, seeded `CHANGE_ME` — runtime rejects
   the placeholder):
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id dev-connect-poc-outboundiq-api-key --secret-string '<key>'
   ```
2. **Claim a phone number** in the Connect console, then set
   `connect/source-phone-number` (E.164).
3. **Fallback ANI**: set `connect/default-ani` (E.164).
4. **Onboard the instance to outbound campaigns** (Connect console) before
   deploying `infra-campaign`.
5. **Subscribe to alarms**: the alarm SNS topic has no subscription unless
   `alarmSnsEmail` is set in `infra-lambdas` config. Add one out-of-band:
   ```bash
   aws sns subscribe \
     --topic-arn arn:aws:sns:<region>:<account>:dev-connect-poc-lambda-alarms \
     --protocol email --notification-endpoint you@example.com
   ```
   Confirm the subscription from the email AWS sends.

> Contact events: Amazon Connect publishes `Amazon Connect Contact Event` to the
> account default EventBridge bus automatically — there is **no** enablement
> step. Delivery is best-effort, so the post-call pipeline may occasionally miss
> a disconnect; the EventBridge target DLQ captures delivered-but-failed events.

## 4. Load contacts and import numbers

1. **Load contacts** into the campaign (console/API); the S3 sample list is
   illustrative only.
2. **Import numbers into OutboundIQ**: invoke the `number-import` Lambda (manual
   trigger). Start with a dry run to preview, then run for real:
   - `{ "dryRun": true }` — fetch/map only, no OutboundIQ writes.
   - `{}` — import all claimed numbers for `CONNECT_INSTANCE_ID`.
   The invocation **fails** (Lambda `Errors` alarm fires) on missing instance
   id, campaign-ensure failure, list failure, or any per-number error; the full
   summary is logged first. A clean run returns the summary object.

## 5. Smoke test / post-deploy verification

- **SSM**: `aws ssm get-parameters-by-path --path /dev/connect-poc --recursive
  --query "Parameters[].{Name:Name,Value:Value}" --output table` — confirm no
  `TBD`/`CHANGE_ME` remain.
- **ANI lookup**: place (or simulate) an outbound campaign call and confirm the
  whisper flow sets the ANI; check the `ani-lookup` logs and the
  `AniAssignedSuccess` metric.
- **Post-call -> reporting**: after a call disconnects, confirm a message flows
  through the post-call SQS queue and the `reporting` Lambda posts to
  `/dials` (`ItemsProcessed` metric, no DLQ growth).

## 6. Monitoring

Alarms (SNS-backed) cover: per-Lambda `Errors`; `ani-lookup` p99 duration
(>6.4s); post-call DLQ depth; and custom metric alarms for `ani-lookup`
(`ApiTimeout`, `AuthFailure`), `reporting` (`AuthFailure`, `MalformedResponse`),
and `number-import` (`AuthFailure`). Logs are structured JSON — query with
CloudWatch Logs Insights on `contactId` / `dial_id`.

## 7. Rollback and recovery

- **Failed deploy**: CloudFormation auto-rolls back a failed stack update. To
  revert an applied change, revert the offending commit on `main` (CI + deploy
  re-run) or `cd <app> && npx cdk deploy` from the previous commit. Re-apply any
  manual SSM/secret values afterward (redeploying a stack resets its seeded
  parameters — see the Operators Manual redeploy caveat).
- **Post-call DLQ replay**: if the `post-call` DLQ has messages (alarm fired),
  inspect them, fix the downstream cause (e.g. OutboundIQ auth/endpoint), then
  redrive from the DLQ back to the source queue (SQS console "Start DLQ redrive"
  or `aws sqs` receive/send). The `reporting` handler is idempotent-friendly via
  `dial_id`.
- **Contact-event DLQ**: delivered-but-failed EventBridge events land in the
  `dev-connect-poc-connect-contact-event-dlq` queue; inspect and re-drive the
  same way after fixing the post-call Lambda.
- **Secret/URL repoint**: rotate the API key or repoint `outboundiq/api-base-url`
  in place; runtime picks it up within the cache TTL (~60s SSM, ~5m secret) with
  no redeploy.
