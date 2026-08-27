# Deployment Runbook

End-to-end procedure for standing up (and operating) the OutboundIQ x Amazon
Connect POC in an environment (examples use `dev`). This complements the
[Operators Manual](operators-manual.md), which is the reference for every SSM
parameter. Read the redeploy caveat there before setting manual values.

## 0. Prerequisites

- Node.js 24 and npm (matches CI and the Lambda runtime).
- AWS credentials for the target account (the account/region resolve from
  `CDK_DEFAULT_ACCOUNT` / `CDK_DEFAULT_REGION`; see `lib/config/environments.ts` in
  each of the four runtime apps, or `lib/config/settings.ts` in `infra-cicd`).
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

Deploy in this order (the `deploy-dev.yml` pipeline enforces it and stops the
chain if a stack fails; for a local deploy use `make deploy` or the per-app
commands):

`infra-connect` -> `infra-connect-admin` -> `infra-lambdas` -> `infra-campaign`

**No AWS configuration has to be in place first.** All four stacks deploy green on
an empty account, so the pipeline can run on every merge from day one. Two things
make that true:

- `infra-connect` onboards the instance to outbound campaigns itself (a custom
  resource calling `StartInstanceOnboardingJob`). This is not optional
  configuration: without it neither contact flow nor the campaign can be created.
  It is asynchronous and nothing waits for it; the two stacks deploying in between
  supply the wait. See the onboarding limitations in section 7.
- `infra-campaign` gates everything that depends on the manually set
  `connect/source-phone-number` on a CloudFormation condition, so both the set and
  unset cases deploy. While `connect/source-phone-number` is `TBD` the campaign
  resource and the phone-number lookup are skipped entirely, the queue gets its
  whisper flow link without a caller ID number, and a placeholder can never reach a
  published flow. The flows, bucket, and Lambda wiring deploy either way.

The consequence is that an unconfigured deployment fails at **call time**, not at
deploy time: calls use the queue's outbound caller ID, and the Lambdas reject the
`CHANGE_ME` API key.

## 3. Manual configuration (apply whenever ready)

None of these block a deploy. See the [Operators Manual](operators-manual.md) for
the full inventory and CLI syntax.

1. **OutboundIQ API key** (Secrets Manager, seeded `CHANGE_ME` — runtime rejects
   the placeholder):
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id dev-connect-poc-outboundiq-api-key --secret-string '<key>'
   ```
   Takes effect within the cache TTL (~5m); no redeploy.
2. **Claim a phone number** in the Connect console, then set
   `connect/source-phone-number` (E.164). It is read at deploy time, so afterwards
   run the **Deploy (dev)** workflow via `workflow_dispatch` to apply it — it deploys
   all four stacks and needs no code change. Confirm via the
   `SourcePhoneNumberStatus` output on the campaign stack.
3. **Alarm subscription**: set the `ALARM_SNS_EMAIL` repository variable and the
   next deploy creates the subscription. Confirm it from the email AWS sends. A value
   that is not a single valid address is ignored with a synth warning rather than
   failing the deploy — check the `AlarmSubscriptionStatus` output on the lambdas
   stack to see which happened. To add one without a deploy:
   ```bash
   aws sns subscribe \
     --topic-arn arn:aws:sns:<region>:<account>:dev-connect-poc-lambda-alarms \
     --protocol email --notification-endpoint you@example.com
   ```

> Contact events: Amazon Connect publishes `Amazon Connect Contact Event` to the
> account default EventBridge bus automatically — there is **no** enablement
> step. Delivery is best-effort, so the post-call pipeline may occasionally miss
> a disconnect; the EventBridge target DLQ captures delivered-but-failed events.

The steps above are the manual configuration that exists. Everything else is
owned by CloudFormation and belongs in code, not the Connect console.
[infra-campaign](../infra-campaign) owns the contact flows' names, types and
content, the queue's outbound caller config, and the campaign's settings —
including which contact flow, queue and source number it references, and whether
answering-machine detection is on. The queue itself is created by
[infra-connect-admin](../infra-connect-admin); `infra-campaign` only reads its
ARN and writes its outbound caller config.

One property of a console edit is worth knowing, because the obvious assumption
is wrong. CloudFormation does not continuously reconcile drift, so an edit made
in the console is **not** undone by the next deploy on its own. It persists until
something changes that resource's properties in the template, at which point it
is overwritten without warning. Until then the console and the template disagree
and only the console is visible. To check a live campaign:

```bash
aws connectcampaignsv2 describe-campaign --id <campaign-id>
```

Compare `channelSubtypeConfig.telephony.defaultOutboundConfig.connectContactFlowId`
with the flow the template creates. A mismatch means the campaign was edited out
of band; changing the flow in code and deploying restores it.

## 4. Load contacts and import numbers

1. **Load contacts** into the campaign (console/API); the S3 sample list is
   illustrative only.
2. **Import numbers into OutboundIQ**: the `number-import` Lambda runs itself
   nightly at 02:00 `America/New_York`, so newly claimed numbers reach OutboundIQ
   with no action required. **Releases are the exception**: the import only creates
   and updates, so a number released in Connect stays an active ANI in OutboundIQ
   until it is removed there by hand (see the "Releasing a phone number" section
   below). Two reasons to invoke it by hand:
   - `{ "dryRun": true }` — pre-flight check. Fetches and maps numbers and logs
     what would be written, with no OutboundIQ writes. Do this once after the
     API key is set, rather than discovering a misconfiguration at 2 AM.
   - `{}` — import immediately, when numbers are needed before the next nightly
     run. Imports all claimed numbers for `CONNECT_INSTANCE_ID`.
   The invocation **fails** (Lambda `Errors` alarm fires) on missing instance
   id, campaign-ensure failure, list failure, or any per-item error; the full
   summary is logged first. A clean run returns the summary object. This applies
   equally to the nightly run: while the API key is still `CHANGE_ME` it fails
   and alarms every night, which is expected rather than a regression. See
   [Phone Number Import Mapping](phone-import-mapping.md) for what is read from
   Connect, what is sent to OutboundIQ, and which numbers are skipped.

   > This step also registers the dispositions that `POST /dials` requires, so it
   > gates dial reporting as well as ANI assignment — the post-call verification
   > in step 5 is not meaningful until it has run clean. Deploying alone registers
   > nothing. On a clean run `dispositionsCreated + dispositionsUpdated` equals the
   > full registry size; anything less means dials resolving to the missing names
   > will be rejected, so re-run until the summary is clean.

3. **Verify the first nightly run** (after the next 02:00 Eastern): confirm a
   `number-import complete` entry in
   `/aws/lambda/dev-connect-poc-workflow-number-import` with `errors: 0`. This is
   the one check that proves the schedule itself works; everything above can pass
   on a hand-invoked run while the schedule is misconfigured.

## 5. Smoke test / post-deploy verification

- **Campaigns onboarding**: `aws connectcampaignsv2
  get-instance-onboarding-job-status --connect-instance-id <instance-id>` — expect
  `SUCCEEDED`. Verify this first; the campaign stack depends on it.
- **SSM**: `aws ssm get-parameters-by-path --path /dev/connect-poc --recursive
  --query "Parameters[].{Name:Name,Value:Value}" --output table` — confirm no
  `TBD`/`CHANGE_ME` remain. Until they are set the deploy is still green but no
  campaign exists and OutboundIQ calls are rejected. The campaign stack's
  `SourcePhoneNumberStatus` output reports the same thing, as applied by the
  last deploy.
- **Campaign visible in the UI**: open the campaign in the Connect admin website
  (**Channels and communications** -> **Outbound campaigns**) and confirm its state
  loads. An `Error fetching campaign state` / 403 on
  `connect-campaigns:GetCampaignState` for
  `AWSServiceRoleForAmazonConnect_*` means the campaign lost its `owner` tag (the
  instance ARN), which is what scopes that role's campaign permissions. The
  campaign still dials — only the console is blind. Re-deploy `infra-campaign`, or
  tag it in place:
  ```bash
  aws connectcampaignsv2 tag-resource --arn <campaign-arn> --tags owner=<instance-arn>
  ```
- **ANI lookup**: place an **agent-initiated** outbound call from the CCP, on the
  queue `infra-campaign` attaches the whisper flow to, and confirm the whisper flow
  sets the ANI; check the `ani-lookup` logs and the `AniAssignedSuccess` metric.
  It must be an agent-initiated call: an agentless campaign dial presents the
  campaign's fixed source number, never runs the whisper flow, and so will show no
  ANI assignment. That is the expected result on that path, not a fault — see
  [Integration Findings](integration-findings.md#what-was-invalidated-and-why) and
  cause 1 under **Dial attribution** below.
- **Post-call -> reporting**: after a call disconnects, confirm a message flows
  through the post-call SQS queue and the `reporting` Lambda posts to
  `/dials` (`ItemsProcessed` metric, no DLQ growth). An agent-initiated call
  from the CCP is reported the same way as a campaign dial, so a console test
  call is a valid end-to-end check: expect `DispositionEnqueued` then
  `ItemsProcessed`. Inbound and transferred contacts hit the same EventBridge
  rule and are dropped at debug level by design.

  `/dials` answers `{"message": "dial queued"}`, so `ItemsProcessed` only proves
  OutboundIQ accepted the request, not that it kept the record. Confirm the dial
  actually appears in OutboundIQ — a disposition that was never registered
  (step 4) is the likeliest reason for a dial that reports clean and never lands.
- **Dial attribution**: if `FromNumberFallback` fired, the reported `from_number` did
  not come from the ANI OutboundIQ assigned. The log line names the cause itself —
  read `from_number_source`, `assigned_ani` and `ani_status` on it rather than
  cross-referencing the `ani-lookup` logs. The four causes are:
  1. **The dial came from the agentless campaign.** Its caller ID is fixed at
     campaign-creation time and no flow can change it, so `system-endpoint` is the
     correct `from_number` and this is expected, not a fault.
  2. **The contact never ran the whisper flow**, which is the case for any agent
     whose routing profile points at a queue other than the one `infra-campaign`
     attaches the flow to. Both `assigned_ani` and `ani_status` read `absent`.
  3. **OutboundIQ returned no ANI.** `ani-lookup` only records the attribute on
     success, so nothing is written and the call uses the queue's caller ID.
  4. **The attribute write failed or timed out** — check `AttributeWriteFailed`,
     which alarms. For agent-initiated calls the whisper flow runs before the call is
     placed, so an unanswered dial still records its ANI.

  A `could not read contact attributes` warning from `post-call` means the read
  failed rather than the ANI being missing; the two are otherwise indistinguishable.
  `DispositionSkippedIncomplete` means a dial was dropped because no number or
  campaign could be resolved at all. See the
  [workflow README](../workflow-outbound-campaign/README.md#dial-attribution).

## 6. Monitoring

Alarms (SNS-backed) cover: per-Lambda `Errors`; `ani-lookup` p99 duration
(>6.4s); post-call and contact-event DLQ depth; and custom metric alarms for
`ani-lookup` (`ApiTimeout`, `AuthFailure`, `AttributeWriteFailed`), `post-call`
(`DispositionSkippedIncomplete`, `ContactLookupFailed`), `reporting`
(`AuthFailure`, `MalformedResponse`), and `number-import` (`AuthFailure`).
Logs are structured JSON — query with
CloudWatch Logs Insights on `contactId` / `dial_id`.

## 7. Rollback and recovery

- **Failed deploy**: CloudFormation auto-rolls back a failed stack update. To
  revert an applied change, revert the offending commit on `main` (CI + deploy
  re-run) or `cd <app> && npx cdk deploy` from the previous commit. Re-apply any
  manual SSM/secret values afterward (redeploying a stack resets its seeded
  parameters — see the Operators Manual redeploy caveat).
- **Failed campaigns onboarding**: `StartInstanceOnboardingJob` returns HTTP 200 with
  the outcome in the body, so a failed onboarding leaves `infra-connect` green. Check
  the stack's `CampaignsOnboardingStatus` output after a deploy; `FAILED` there is the
  signal to act. Once failed, the API replays that status for 14 days from the first
  attempt, so the job must be deleted before it can be retried.

  Recovery is manual, and **redeploying is not enough**: CloudFormation does not
  re-invoke a custom resource whose properties have not changed, so a deploy of an
  otherwise-unmodified `infra-connect` never calls `StartInstanceOnboardingJob` again.
  Read the failure code, fix the underlying cause (typically `IAM_ACCESS_DENIED` or
  `EVENT_BRIDGE_ACCESS_DENIED`), then delete and restart the job explicitly:
  ```bash
  aws connectcampaignsv2 get-instance-onboarding-job-status \
    --connect-instance-id <instance-id>
  aws connectcampaignsv2 delete-instance-onboarding-job \
    --connect-instance-id <instance-id>
  aws connectcampaignsv2 start-instance-onboarding-job \
    --connect-instance-id <instance-id> --encryption-config enabled=false
  ```
  Confirm with `get-instance-onboarding-job-status` that it reaches `SUCCEEDED`.
- **Failed source-number lookup**: `infra-campaign` resolves the claimed number's
  ARN with `ListPhoneNumbersV2` to set the queue's outbound caller ID, so a
  `connect/source-phone-number` that is not claimed on this instance **in the
  deploy region** fails the deploy. It surfaces as a `Custom::ConnectLookupPhoneNumber`
  failure rather than a message naming the number, and it fails before the campaign
  resource would reject the same value. Confirm what Connect can actually see:
  ```bash
  aws connect list-phone-numbers-v2 --instance-id <instance-id> \
    --phone-number-prefix "<the E.164 value in SSM>"
  ```
  An empty `ListPhoneNumbersSummaryList` is the cause: either claim the number, or
  correct the parameter. Note the region — the account and region come from the
  credentials running the deploy.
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

### Releasing a phone number

The queue's outbound caller ID now references the claimed number, and the custom
resources that write it declare no `onDelete`, so `cdk destroy` of `infra-campaign`
leaves `dev-connect-poc-queue` (owned by `infra-connect-admin`) still pointing at it.

Clear the queue's outbound caller ID number before releasing a number, using the
Connect console (**Routing** -> **Queues** -> the queue -> **Outbound caller ID
number**). Use the console rather than `aws connect
update-queue-outbound-caller-config`: the console submits the whole
`OutboundCallerConfig` with the field emptied, which clears it either way, whereas a
CLI call that merely omits `OutboundCallerIdNumberId` clears it only if the API
replaces rather than merges. That behaviour is unverified, as noted in the
[Operators Manual](operators-manual.md) and in
[infra-campaign](../infra-campaign/README.md#queue-outbound-caller-config).

Confirm the field is actually empty before releasing:

```bash
aws connect describe-queue --instance-id <instance-id> --queue-id <queue-id> \
  --query "Queue.OutboundCallerConfig"
```

Whether Connect refuses the release outright while the reference exists has not been
confirmed; clearing it first avoids finding out during a teardown.

**Also remove the ANI from OutboundIQ.** The nightly `number-import` only creates and
updates the numbers Connect currently reports; it has no reconciliation or delete pass,
so a released number remains an active ANI in OutboundIQ and can still be assigned to a
dial. Delete it in the OutboundIQ UI (or via its API) as part of the release. See
[Phone Number Import Mapping](phone-import-mapping.md) and open item 7 in the
[Handoff Package](handoff.md#open-items).

### Known onboarding limitations

Two accepted gaps in how `infra-connect` handles outbound-campaigns onboarding. Both
would be closed by replacing the `AwsCustomResource` with a `custom_resources.Provider`
whose `isCompleteHandler` polls `GetInstanceOnboardingJobStatus`.

1. **Recovery is manual.** Nothing deletes a `FAILED` job automatically, so the
   14-day replay window has to be cleared by hand using the commands above. The
   custom resource's IAM policy is kept in step with the onboarding policy AWS
   documents, which is what makes the two preventable failure codes
   (`IAM_ACCESS_DENIED`, `EVENT_BRIDGE_ACCESS_DENIED`) unlikely in the first place —
   but the remaining codes (quota, KMS, internal) can still occur.
2. **Nothing waits for `IN_PROGRESS` to reach `SUCCEEDED`.** The wait comes only from
   `infra-connect-admin` and `infra-lambdas` deploying in between. Because
   `deploy-dev.yml` deploys just the changed components, a change touching only
   `infra-connect/` and `infra-campaign/` skips both middle jobs and lets
   `infra-campaign` race an in-progress onboarding. If that happens, re-run the
   **Deploy (dev)** workflow once onboarding reports `SUCCEEDED`.
