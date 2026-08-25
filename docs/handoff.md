# Handoff Package

Everything needed to take ownership of the OutboundIQ x Amazon Connect POC: how to get access, and what is knowingly
unfinished.

Read this first, then [Sandbox Configuration](sandbox-configuration.md) for what
is deployed and [Deployment Runbook](deployment-runbook.md) for how to operate it.

## Repository map

| Path | What it is |
|------|-----------|
| [`infra-cicd`](../infra-cicd/) | GitHub OIDC provider and deploy role (one-time bootstrap, outside the pipeline) |
| [`infra-connect`](../infra-connect/) | Connect instance and outbound-campaigns onboarding |
| [`infra-connect-admin`](../infra-connect-admin/) | Hours, queue, routing profile, security profile, optional sample agent |
| [`infra-lambdas`](../infra-lambdas/) | Lambdas, SQS and DLQs, secret, EventBridge rule, alarms |
| [`infra-campaign`](../infra-campaign/) | Contact flows, contact-list bucket, agentless campaign |
| [`workflow-outbound-campaign`](../workflow-outbound-campaign/) | Runtime code: `ani-lookup`, `post-call`, `reporting` |
| [`workflow-outboundiq-number-import`](../workflow-outboundiq-number-import/) | Runtime code: `number-import` |
| `docs/` | The documents indexed below, including [Orchestrated Dialing](orchestrated-dialing.md) — a design for work not yet built |

Deploy order is `infra-cicd` (once) then `infra-connect`,
`infra-connect-admin`, `infra-lambdas`, `infra-campaign`. Each component has its
own README with component-level detail.

## Access inventory

Locations only — no secret values are recorded in this repository. Full detail in
[Sandbox Configuration](sandbox-configuration.md#access-and-credentials).

| What | Where to get it |
|------|-----------------|
| CI deploy role | `dev-connect-poc-github-actions`, ARN published as the `DeployRoleArn` output of `infra-cicd` and set as the `AWS_ROLE_ARN` repository variable |
| Local deploy | Your own AWS credentials; account and region resolve from them |
| Human console access | Granted in the AWS account via IAM or SSO, **not** by this repository |
| Connect agent login | `sample.agent`; password supplied at deploy time, only created when one is given |
| OutboundIQ API key | Secrets Manager `dev-connect-poc-outboundiq-api-key` |
| Alarm notifications | SNS topic `dev-connect-poc-lambda-alarms`; subscribe via the `ALARM_SNS_EMAIL` repository variable or `aws sns subscribe` |

Reference documents for operations: [Operators
Manual](operators-manual.md) for every SSM parameter and who writes it, and the
[Deployment Runbook](deployment-runbook.md) for the stand-up and recovery
procedures.

## Verifying the code locally

Per component, matching CI:

```bash
cd <component>
npm ci
npm run typecheck
npm run lint -- --max-warnings 0
npm run format:check
npm test
npx cdk synth --quiet --context environment=dev   # infra-* apps only
```

`infra-lambdas` bundles both workflow components' handlers at synth, so install
their dependencies first. CI runs these per changed component; changes confined
to `docs/` trigger no build jobs.

## Open items

Known and accepted as of handoff. Grouped by what a reader would do about them.

### Product and integration constraints

1. **Per-contact ANI does not work on agentless campaign dials.** Caller ID is
   fixed at campaign creation and the campaign flow runs after answer. This is
   the POC's most consequential finding; the recommended production path is
   `StartOutboundVoiceContact`, now designed in [Orchestrated
   Dialing](orchestrated-dialing.md) but **not built**. Note that the design
   cannot reuse the validated whisper flow — outbound whisper flows are
   agent-only — so it reuses the OutboundIQ contract instead. See [Integration
   Findings](integration-findings.md).
2. **The campaign's contact flow is a no-op.** It disconnects immediately,
   because anything it did would happen after the number was presented. It is a
   `CONTACT_FLOW`, the only type `connectContactFlowId` accepts — the whisper
   flow cannot be selected there, whatever the brief assumed. See [Integration
   Findings](integration-findings.md#attaching-the-whisper-flow-to-the-campaign).
3. **Agent dispositions are not registered.** The explicit `disposition`
   attribute branch in `resolveDisposition` would produce a name OutboundIQ
   rejects, so nothing sets it today.

### Things to confirm before relying on them

4. **Upsert conflict detection is lenient.** Any 4xx on a `POST` to a
   `/custom/*` endpoint triggers a `PUT` retry, which needs confirming against
   the live API.
5. **Flow language is modeled on console exports.** The whisper flow is now
   validated against a real one ([export](exported-flow/dev-connect-poc-whisper-flow.json));
   do the same for the campaign and campaign-dial flows before any production
   deploy.
6. **The Campaigns V2 limitation should be confirmed with AWS.** It is the one
   finding that rests on a service limitation rather than observed behaviour.

### Operational and scaling gaps

7. **No reconciliation or delete.** The nightly `number-import` only creates and
   updates, so a number released in Connect stays in OutboundIQ, and any edit
   made in the OutboundIQ UI to an imported campaign, disposition or ANI is
   overwritten the following night. Connect is the effective source of truth for
   every field the import writes.
8. **Only `+1` and `+44` numbers are parsed**; others are skipped and counted.
9. **A slow OutboundIQ API can exhaust the reporting Lambda.** Ten records at
   up to 3s each equals the 30s timeout.
10. **Contact-event delivery is best effort with no reconciliation backstop.**
11. **Only the `dev` environment exists**, and its account and region resolve
    from whoever deploys.
12. **No CloudWatch dashboard** — alarms only.
13. **Placeholders must be replaced after deploy**: the `CHANGE_ME` API key and
    the `TBD` source phone number. Redeploying `infra-connect` resets the phone
    number to `TBD`. Until the API key is replaced, the nightly `number-import`
    fails and alarms every night.
