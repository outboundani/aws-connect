# infra-lambdas

CDK app that provisions the runtime infrastructure for the OutboundIQ Lambdas. It bundles handler code from two sibling workflow components with esbuild (`NodejsFunction`) — there is no separate packaging step:

- [`workflow-outbound-campaign`](../workflow-outbound-campaign/) — `ani-lookup`, `post-call`, `reporting`.
- [`workflow-outboundiq-number-import`](../workflow-outboundiq-number-import/) — `number-import`.

## What it creates

- **Secrets Manager** secret `dev-connect-poc-outboundiq-api-key`, seeded with the `CHANGE_ME` placeholder (populate after deploy).
- **Runtime SSM parameters** (read by the Lambdas at runtime, changeable without redeploy):
  - `/dev/connect-poc/outboundiq/api-base-url` (default `https://api.outboundiq.cloud`) — repoint to a dev endpoint here.
- **Post-call SQS queue + DLQ** — `maxReceiveCount: 3`, 180s visibility timeout against the 30s `reporting` timeout, DLQ retention 14 days. The main queue keeps the SQS default retention; only the DLQ sets 14 days.
- **Four Lambdas** (Node.js 24, 256 MB, X-Ray active): `ani-lookup` (8s timeout, matching Connect's flow-invoke limit), `post-call` (30s), `reporting` (30s, SQS event source with partial batch failure reporting), and `number-import` (900s timeout, nightly schedule + manual invoke). All four take the 256 MB stack default; none overrides it. The SQS, SSM and Secrets Manager clients come from the runtime; `@aws-sdk/client-connect` is bundled instead, because the handlers read `DescribeContact` fields added to the API in 2024 or later and the runtime's SDK minor is AWS's choice — a v3 client silently drops response fields its model predates.
- **EventBridge rule** matching Amazon Connect `DISCONNECTED` contact events for this instance -> post-call Lambda, with a dead-letter queue and capped retries. Connect publishes these events to the account default event bus automatically (no enablement step); delivery is best-effort.
- **EventBridge Scheduler schedule** `dev-connect-poc-number-import-nightly` — invokes `number-import` with `{ "dryRun": false }` at 02:00 `America/New_York` (`cron(0 2 * * ? *)`), retrying twice within one hour. Scheduler rather than an EventBridge rule because only Scheduler accepts a time zone, and a UTC cron would drift an hour off 2 AM Eastern twice a year. There is no dead-letter queue: the payload is a two-field constant with no diagnostic value, so failures surface through the `number-import` errors alarm instead.
- **Contact-scoped Connect IAM** on the campaign handlers, all limited to `instance/<instance-id>/contact/*`: `post-call` gets `connect:DescribeContact` and `connect:GetContactAttributes` (contact events carry no phone numbers), and `ani-lookup` gets `connect:UpdateContactAttributes` to record the assigned ANI for post-call reporting. See the [workflow README](../workflow-outbound-campaign/README.md#dial-attribution).
- **CloudWatch alarms** (SNS-backed): per-Lambda errors, ANI duration (>6.4s ≈ 80% of the 8s limit), post-call and contact-event DLQ depth, and custom metric alarms for `ani-lookup` (`ApiTimeout`, `AuthFailure`, `AttributeWriteFailed`), `post-call` (`DispositionSkippedIncomplete`, `ContactLookupFailed`), `reporting` (`AuthFailure`, `MalformedResponse`), and `number-import` (`AuthFailure`). These are EMF metrics emitted by the handlers, not CloudWatch Logs metric filters — the stack creates none. Several emitted metrics have no alarm, including `reporting`'s `ApiError`, which is where every `POST /dials` failure lands; see [Post-Call Architecture](../docs/post-call-architecture.md#observability). The alarm SNS topic has no subscription unless `alarmSnsEmail` is set in config, which reads the `ALARM_SNS_EMAIL` environment variable (the deploy pipeline passes the repository variable of the same name). Leaving it unset only means no subscriber. A value that is not a single valid email address is dropped with a synth warning instead of failing the stack, since `AWS::SNS::Subscription` rejects a malformed endpoint and this variable is only an optional convenience. The **stack output `AlarmSubscriptionStatus`** reports which of the three cases applied.

## SSM outputs (for downstream stacks)

- `/dev/connect-poc/lambda/ani-lookup-arn` — read by [`infra-campaign`](../infra-campaign/) for the whisper flow's Lambda invoke.
- `/dev/connect-poc/lambda/post-call-arn`
- `/dev/connect-poc/lambda/number-import-arn`
- `/dev/connect-poc/sqs/post-call-url`

Only the first is consumed by another stack; the other three are published for
reference and diagnostics.

## Commands

```bash
npm install
npm run typecheck
npm run lint
npm test                                  # synths + esbuild-bundles the handlers
npx cdk synth --context environment=dev
npx cdk deploy --context environment=dev
```

## Configuration / TBD placeholders

- AWS account/region resolve from your CLI credentials (`CDK_DEFAULT_ACCOUNT` / `CDK_DEFAULT_REGION`). To pin them, edit [`lib/config/environments.ts`](lib/config/environments.ts).
- After deploy, set the real OutboundIQ API key: `aws secretsmanager put-secret-value --secret-id dev-connect-poc-outboundiq-api-key --secret-string '<key>'`. Until this is done the nightly `number-import` run fails every night on the `CHANGE_ME` placeholder and raises its errors and `AuthFailure` alarms — expected in a fresh environment, and the deploy itself stays green.

## Depends on

- [`workflow-outbound-campaign`](../workflow-outbound-campaign/) and [`workflow-outboundiq-number-import`](../workflow-outboundiq-number-import/) (handler source, bundled at synth time — install both before synthing/deploying this app).
- `connect/instance-id` and `connect/instance-arn` in SSM (published by [`infra-connect`](../infra-connect/)); the former scopes the Connect IAM grants and the number-import env var, the latter scopes the EventBridge rule to this instance.
