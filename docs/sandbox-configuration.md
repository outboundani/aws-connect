# Connect Sandbox Configuration

What the deployed POC environment actually consists of: the Amazon Connect
instance and its settings, the administration objects, the contact flows, the
Lambdas, and how people and services get access to it.

This is the configuration reference. For the procedure that stands the
environment up, see the [Deployment Runbook](deployment-runbook.md); for the
parameter values that wire the stacks together, see the [Operators
Manual](operators-manual.md).

## Environment and naming

One environment exists: `dev`, defined in `lib/config/environments.ts` in each of
the four runtime apps (`infra-cicd` uses `lib/config/settings.ts` instead).

| Setting | Value | Notes |
|---------|-------|-------|
| Environment name | `dev` | The only configured environment; `getEnvironmentConfig` throws on any other name. |
| Project name | `connect-poc` | |
| Resource prefix | `dev-connect-poc` | Applied by `resourceName()` to every named resource. |
| Account | From credentials | `CDK_DEFAULT_ACCOUNT`; not pinned in code. |
| Region | `us-east-1` unless overridden | `CDK_DEFAULT_REGION` falls back to `us-east-1`. |
| Log retention | 7 days | Applies to the Lambda log groups in `infra-lambdas`. `infra-connect` declares the same value but creates no log groups, so it has no effect there. |
| Lambda memory | 256 MB | `infra-lambdas` only, and the default for all four functions — none overrides it. |
| X-Ray tracing | Enabled | `infra-lambdas` only. |

The last three rows are Lambda settings, not global ones: the Connect and campaign
stacks create no Lambdas or log groups of their own.

Because the account and region resolve from whoever runs the deploy, the
environment is defined by the credentials in use rather than by the code. That is
fine for a POC and is called out in
[Production Roadmap](production-roadmap.md) as something to pin before
production.

Every resource is tagged `aws-apn-id: pc:4clxv3gtkl5hkeppjsamdk6ee` at CDK app
scope for AWS Partner attribution.

## Amazon Connect instance

Created by [connect-stack.ts](../infra-connect/lib/stacks/connect-stack.ts).

| Setting | Value |
|---------|-------|
| Instance alias | `dev-connect-poc-instance` |
| Identity management | `CONNECT_MANAGED` (users and passwords live in Connect) |
| Inbound calls | Enabled |
| Outbound calls | Enabled |
| Contact flow logs | Enabled (flow logs go to CloudWatch automatically) |
| Outbound campaigns | Onboarded via `connectcampaignsv2:StartInstanceOnboardingJob` |

The instance alias must be globally unique and DNS-compatible, which is why it is
lowercase and hyphenated.

Outbound-campaigns onboarding is not optional configuration: without it neither
contact flow nor the campaign resource can be created, so it is done in code
rather than left to an operator. It runs with `encryptionConfig.enabled: false`,
which means Connect uses its own service-owned key — data is still encrypted, but
there is no customer-managed KMS key to set up. Onboarding is asynchronous, so
the stack reports its status at deploy time through the
`CampaignsOnboardingStatus` output; a `FAILED` value has a recovery procedure in
the [Deployment Runbook](deployment-runbook.md).

## Administration objects

Created by
[connect-admin-stack.ts](../infra-connect-admin/lib/stacks/connect-admin-stack.ts).
These exist per the project brief. The campaign is agentless, so the queue and
agent are not used for live routing — the queue matters because it carries the
outbound caller flow and because the campaign references it.

| Object | Name | Configuration |
|--------|------|---------------|
| Hours of operation | `dev-connect-poc-hours` | Mon–Fri, 09:00–17:00, `America/New_York` |
| Queue | `dev-connect-poc-queue` | Outbound campaign queue, attached to the hours above. Its outbound caller flow and caller ID number are set later by `infra-campaign` (see below) |
| Routing profile | `dev-connect-poc-routing` | `VOICE` concurrency 1, default outbound queue as above |
| Security profile | `dev-connect-poc-security` | `BasicAgentAccess`, `OutboundCallAccess` |
| Sample agent | `sample.agent` | Soft phone, auto-accept off, after-contact-work 0. **Only created when a password is supplied.** |

The queue's outbound caller flow and caller ID number are deliberately **not**
set here. Both are written by `infra-campaign` after the whisper flow exists,
which avoids a cross-stack ordering problem where the flow does not yet exist
when the queue is first created. Declaring `OutboundCallerConfig` on the queue
would also make CloudFormation a competing owner of a field `infra-campaign`
writes out of band, so the property is left off this resource entirely.

The caller ID **name** is left unset on purpose, so the number is what the
customer sees. A name set by hand in the console may not survive a deploy.

## Contact flows and campaign

Created by
[campaign-stack.ts](../infra-campaign/lib/stacks/campaign-stack.ts). Flow content
is built in TypeScript by
[whisper-flow.ts](../infra-campaign/lib/flows/whisper-flow.ts) and
[campaign-flow.ts](../infra-campaign/lib/flows/campaign-flow.ts).

| Resource | Type | Role |
|----------|------|------|
| `dev-connect-poc-whisper-flow` | `OUTBOUND_WHISPER` | Invokes the ANI Lambda and sets outbound caller ID from the result. Linked as the queue's outbound caller flow by the `UpdateQueueOutboundCallerConfig` custom resource, which also sets the queue's caller ID number from `connect/source-phone-number`. |
| `dev-connect-poc-campaign-contact-flow` | `CONTACT_FLOW` | Runs after the customer answers a campaign dial. A no-op that enables logging and disconnects. |
| `dev-connect-poc-campaign` | `ConnectCampaignsV2` | Agentless telephony campaign, capacity 1, referencing the queue, the campaign contact flow and the source phone number. Answering-machine detection is **disabled**. Tagged `owner=<instance ARN>`, which is what allows the Connect admin website to read it. **Created only when a real source number is set.** |
| `dev-connect-poc-contact-list` | S3 bucket | KMS-managed encryption, HTTPS enforced, versioned, all public access blocked. Destroyed with the stack in dev. Holds an illustrative `contacts/sample-contacts.csv`. |

The campaign's flow is `CONTACT_FLOW`, Connect's inbound type, because that is
the only type `connectContactFlowId` accepts — it is also the only type the
console's campaign dropdown offers. Two nearby types do not belong there and are
worth distinguishing, since the brief assumed one of them and this stack once
used the other:

- `CAMPAIGN` flows drive dialing itself (`PutDialRequest`, wait, evaluate call
  progress, retry) and are passed as `connectCampaignFlowArn`, a separate
  property this campaign leaves unset. Contacts are pushed in with
  `PutOutboundRequestBatch` rather than drawn from a Customer Profiles segment,
  so there is no attempt cadence for such a flow to manage.
- `OUTBOUND_WHISPER` flows cannot run on the campaign path at all. Connect runs
  them only for calls an agent places from the CCP, which is why the whisper
  flow above is attached to the queue rather than to the campaign.

Two resources authorize the flow-to-Lambda call, and both are required: a
`lambda:Permission` letting `connect.amazonaws.com` invoke the function, and an
`AWS::Connect::IntegrationAssociation` making the function available to the
instance. With the permission alone, `InvokeLambdaFunction` fails at runtime.

The sample contact CSV reaches the bucket through an S3 `BucketDeployment`, which
adds the CDK's own bucket-deployment Lambda and its role to the stack. Those are
CDK-managed and not named by this project.

The campaign resource is gated on a CloudFormation condition. While
`connect/source-phone-number` is `TBD` the campaign is skipped and everything
else still deploys, so the stack stays green before a number is claimed and the
environment is ready the moment it is. The `SourcePhoneNumberStatus` output
reports which case applied.

The same condition selects which of two custom resources writes the queue's
outbound caller config. While the number is `TBD` only the whisper flow is
linked; once it is set, a `ListPhoneNumbersV2` lookup resolves the number's ARN
and a single call sets the flow and the caller ID number together. Sending both
in one call avoids depending on whether the API merges or replaces the omitted
members of `OutboundCallerConfig`, which AWS does not document.

## Lambdas

Created by [lambdas-stack.ts](../infra-lambdas/lib/stacks/lambdas-stack.ts), all
Node.js 24, 256 MB, X-Ray active, bundled from the sibling workflow components.

| Function | Timeout | Trigger |
|----------|---------|---------|
| `dev-connect-poc-workflow-ani-lookup` | 8s | Connect whisper flow (synchronous) |
| `dev-connect-poc-workflow-post-call` | 30s | EventBridge `DISCONNECTED` contact events |
| `dev-connect-poc-workflow-reporting` | 30s | Post-call SQS queue (batch 10) |
| `dev-connect-poc-workflow-number-import` | 900s | Nightly at 02:00 `America/New_York` (EventBridge Scheduler), plus manual invoke |

Supporting resources, by name:

| Resource | Name |
|----------|------|
| Nightly import schedule (EventBridge Scheduler) | `dev-connect-poc-number-import-nightly` |
| Contact-disconnect rule (EventBridge Rule) | `dev-connect-poc-connect-contact-disconnected` |
| Post-call queue and DLQ | `dev-connect-poc-post-call`, `dev-connect-poc-post-call-dlq` |
| Contact-event delivery DLQ | `dev-connect-poc-connect-contact-event-dlq` |
| API key secret | `dev-connect-poc-outboundiq-api-key` |
| Alarm topic | `dev-connect-poc-lambda-alarms` |

Plus the API base URL SSM parameter and 15 CloudWatch alarms. Note the two
EventBridge constructs are different services: the nightly import uses EventBridge
Scheduler, while contact events use an EventBridge Rule on the account default bus.
See [Post-Call Architecture](post-call-architecture.md) for how these fit together.

Each stack also publishes its identifiers to SSM Parameter Store for the stacks
downstream of it — 11 parameters in total, inventoried with their writers and
readers in the [Operators Manual](operators-manual.md#parameter-inventory).

## Other stacks

[`infra-cicd`](../infra-cicd/) is deployed once by hand and is never touched by the
pipeline. It creates the GitHub OIDC identity provider and the
`dev-connect-poc-github-actions` deploy role. It is not part of the four-stack
deploy order and has no dependency on the Connect instance.

## Access and credentials

There are no shared human credentials and no credentials in the repository. Four
distinct access paths exist, and this table is the inventory of where each one
lives — never of its value.

| Access | Mechanism | Where it lives |
|--------|-----------|----------------|
| Deploy (CI) | GitHub OIDC, no long-lived keys | Role `dev-connect-poc-github-actions`, created by [cicd-stack.ts](../infra-cicd/lib/stacks/cicd-stack.ts). Its ARN is the `AWS_ROLE_ARN` repository variable. |
| Deploy (local) | Your own AWS credentials | Standard CDK credential resolution; the account and region come from them. |
| AWS console / API for humans | The AWS account's own IAM or SSO | **Not provisioned by this repo.** Both teams' access is granted in the account, outside this code. |
| Connect agent login | `CONNECT_MANAGED` user | `sample.agent`, password supplied at deploy time via `-c agentPassword=` or `SAMPLE_AGENT_PASSWORD`. Never stored in the repo; the user is skipped entirely when no password is given. |
| OutboundIQ API | Bearer token | Secrets Manager secret `dev-connect-poc-outboundiq-api-key`, seeded `CHANGE_ME` and replaced out of band. The runtime rejects the placeholder. |

The deploy role is deliberately narrow in what it grants directly: it can assume
the account's `cdk-*` bootstrap roles, which hold the real deploy permissions, and
read CloudFormation stack outputs. Its effective power is therefore whatever those
bootstrap roles hold — the GitHub role is a narrow entry point rather than a narrow
set of capabilities. It trusts both the legacy and the immutable GitHub OIDC subject
formats so deploys survive GitHub's transition to owner/repo IDs in the `sub`
claim, and both patterns are repository-scoped rather than branch-scoped, so any
ref in this repository can assume it (open item 15 in the
[Handoff Package](handoff.md#open-items)).

## Manual configuration

Two things cannot be done in code and are required before the integration works
end to end. Both are covered step by step in the [Deployment
Runbook](deployment-runbook.md):

1. **Replace the API key placeholder** in Secrets Manager.
2. **Claim an outbound phone number** in the Connect console, then set
   `connect/source-phone-number` and re-run the deploy so the campaign is
   created and the queue's caller ID number is set. The number must be claimed on
   this instance in the deploy region, because the deploy resolves its ARN with
   `ListPhoneNumbersV2`.

`number-import` then registers campaigns, dispositions and ANIs in OutboundIQ on
its nightly schedule; invoke it by hand only to avoid waiting for the next run.
Load contacts into the campaign. Mind the redeploy caveat in the
[Operators Manual](operators-manual.md): redeploying `infra-connect` resets the
phone number parameter to `TBD`.

## Deliberately not configured

Consistent with the SOW's out-of-scope list, and worth stating so the boundary of
this environment is unambiguous:

- Telephony setup — number claiming is manual, and there is no SIP trunking or
  carrier configuration.
- Contact routing strategies, agent management, or workforce management.
- Contact list loading (the S3 sample is illustrative; contacts are loaded by
  hand).
- Any environment other than `dev`.
- A customer-managed KMS key for Connect or the campaign.
- Human IAM or SSO access, which is granted in the AWS account rather than here.
