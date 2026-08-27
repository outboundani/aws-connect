# Production Integration Roadmap

What it would take to turn the POC into a production integration that
OutboundIQ can deploy for customers, and how the follow-on Marketplace work
sequences behind it.

The POC is validated in code and against console exports of the flows; live
end-to-end calls have not been recorded yet, and the results in [Integration Test
Plan](integration-test-plan.md) are still to be captured. The findings this roadmap
builds on are about what Amazon Connect does and does not allow, which is not
contingent on those measurements — but the latency and error-path expectations are.

Grounded in what the POC actually established — see [Integration
Findings](integration-findings.md) for the verdict, [Post-Call
Architecture](post-call-architecture.md) for the reporting design, and
[Orchestrated Dialing](orchestrated-dialing.md) for the detailed design of the
dialing path this roadmap recommends.

> **Effort estimates and calendar dates are deliberately blank.** They need the
> delivery team's input and should not be inferred from this document. Everything
> else here is derived from the POC as built. The work items are sequenced, which
> is the part the repository can legitimately determine.

## What the POC established

Three findings shape the production design more than anything else:

1. **The pattern works before call placement, and only there.** A flow that runs
   ahead of placement can set caller ID per contact; one that runs after answer
   cannot.
2. **Agentless Connect campaigns cannot carry a per-prospect ANI.** Caller ID is
   bound at campaign-creation time. This is the single largest architectural
   consequence: the campaign path as used in the POC cannot deliver the product's
   core value.
3. **Reporting is sound but enrichment-heavy.** Two Connect API calls per dial is
   comfortable at POC volume and is the first thing to strain at production
   volume.

## Production architecture

The deployment model follows from where the integration has to run: the Lambda
must be invocable by the customer's Connect instance, so the integration
infrastructure lives in the customer's AWS account, parameterised per customer.

```mermaid
flowchart TD
  subgraph oiq [OutboundIQ platform]
    api["JSON API: /assignment, /dials, /custom/*"]
  end

  subgraph customer [Customer AWS account]
    subgraph connect [Amazon Connect instance]
      dial["Outbound dial path"]
      events["Contact events"]
      numbers["Claimed phone numbers"]
    end
    orchestrator["Dialing orchestrator (StartOutboundVoiceContact)"]
    ani["ani-lookup Lambda"]
    postcall["post-call Lambda"]
    queue["SQS + DLQ"]
    reporting["reporting Lambda"]
    importer["number-import (scheduled)"]
    secret["Secrets Manager: customer API key"]
  end

  orchestrator -->|"per-call SourcePhoneNumber"| dial
  orchestrator --> ani
  ani -->|"POST /assignment"| api
  dial --> events
  events --> postcall
  postcall --> queue
  queue --> reporting
  reporting -->|"POST /dials"| api
  importer -->|"ListPhoneNumbersV2"| numbers
  importer -->|"POST/PUT /custom/*"| api
  secret -.-> ani
  secret -.-> reporting
  secret -.-> importer
```

Changes from the POC, and why:

- **A dialing orchestrator replaces the agentless campaign** on any path that
  needs per-prospect ANI. `StartOutboundVoiceContact` accepts a
  `SourcePhoneNumber` per call, which is the control the campaign path lacks.
  This is the decision with the most scope attached, because Connect Campaigns
  currently supplies pacing, attempt scheduling and compliance controls that
  would have to be provided by the orchestrator instead. Answering-machine
  detection is the exception and carries over on the API request. Designed in
  [Orchestrated Dialing](orchestrated-dialing.md).
- **The inventory import becomes reconciling.** It is already scheduled in the
  POC (nightly), but it only ever creates and updates, so released numbers still
  linger in OutboundIQ and UI edits are overwritten each night.
- **Everything is parameterised per customer** — API endpoint, API key, Connect
  instance — so one artifact serves every deployment.
- **The reporting path stays as designed**, with a reconciliation backstop added
  for best-effort event delivery.

### Decision required before build

Whether to keep Connect Campaigns for pacing and accept a fixed ANI on campaign
dials, or move to orchestrated dialing and rebuild pacing. It is a product
decision as much as a technical one, and it gates a meaningful share of the work
below. Confirm the Campaigns V2 limitation with AWS first — it is the one POC
finding that rests on a service limitation rather than observed behaviour.

## Work items

Sequenced. Dependencies are noted where one item blocks another.

### Phase 1 — Resolve the dialing path

| ID | Work item | Depends on | Estimate |
|----|-----------|-----------|----------|
| P1.1 | Confirm the Campaigns V2 per-contact source-number limitation with AWS | — | |
| P1.2 | Decide orchestrated dialing versus fixed-ANI campaigns, and record the decision | P1.1 | |
| P1.3 | Prototype `StartOutboundVoiceContact` with per-call `SourcePhoneNumber` | P1.2 | |
| P1.4 | Design pacing, attempt scheduling and retry for the orchestrator | P1.3 | |
| P1.5 | Confirm how answering-machine detection is obtained on the orchestrated path | P1.3 | |

**P1.3 is designed but not built.** [Orchestrated
Dialing](orchestrated-dialing.md) specifies the state machine, the resolver
Lambda, the inbound flow, and the IAM and SSM inventory in enough detail to
implement directly. Two things it settles that change the items around it:

- **P1.4 has a starting point.** Section 8 of that document establishes that
  pacing is bound by the concurrent-active-calls quota rather than by the
  `StartOutboundVoiceContact` rate limit, gives the arithmetic, and sketches the
  attempt ledger and retry policy. It also flags calling-window and time-zone
  compliance, which the original framing of this phase did not name and which is
  the least visible thing lost by leaving Connect Campaigns.
- **P1.5 is largely answered.** Answering-machine detection survives the move
  via `AnswerMachineDetectionConfig` with `TrafficType: "CAMPAIGN"`, confirmed
  against an AWS sample. What remains is verifying it end to end on this
  instance.

One correction to carry forward: the design cannot reuse the validated whisper
flow, because outbound whisper flows run only for agent-initiated calls. It
reuses the OutboundIQ contract instead. See [Integration
Findings](integration-findings.md#startoutboundvoicecontact-the-recommended-path).

A second lever exists and is unused. `AWS::ConnectCampaignsV2::Campaign` takes an
optional `connectCampaignFlowArn` — a `CAMPAIGN`-type flow that orchestrates
dialing itself (`PutDialRequest`, wait, evaluate call progress, retry) and is the
in-Connect answer to some of what P1.4 rebuilds. The POC never set it, and never
weighed whether to — it is an open option, not a rejected one. Two things bear on
that evaluation: contacts are pushed in with
`PutOutboundRequestBatch` rather than drawn from a Customer Profiles segment, so
there is no attempt cadence for such a flow to manage today; and adopting it
would mean writing real dial logic plus a `CfnContactFlowVersion`, since the
property takes a versioned ARN. It would still not deliver per-prospect ANI,
which is the constraint driving the move to `StartOutboundVoiceContact`.

### Phase 2 — Harden the integration

| ID | Work item | Depends on | Estimate |
|----|-----------|-----------|----------|
| P2.1 | Export and commit the campaign contact flow JSON (`dev-connect-poc-campaign-contact-flow`, the only other flow the POC builds), and validate its generated flow language against a fresh console export — **the whisper flow is done** ([export](exported-flow/dev-connect-poc-whisper-flow.json)). The orchestrated dialer flow is not built, so it has nothing to export yet | — | |
| P2.2 | Add explicit per-error branches in the flow if the customer requires them visible in the designer | P2.1 | |
| P2.3 | Extend E.164 parsing beyond `+1` and `+44` to the regions OutboundIQ sells into | — | |
| P2.4 | Add reconciliation and delete to the inventory import | — | |
| P2.5 | Put the inventory import on a schedule, with a manual-invoke path retained — **the schedule is delivered in the POC** (nightly, 02:00 `America/New_York`, manual invoke retained); what remains is reviewing the window and frequency per customer | — | |
| P2.6 | Tighten upsert conflict detection to specific status codes, confirmed against the live API | — | |
| P2.7 | Register agent dispositions and wire the explicit `disposition` attribute | — | |
| P2.8 | Reduce reporting batch exposure — smaller batches, concurrent posts, or a bulk endpoint | — | |
| P2.9 | Add CTR-based reconciliation to backstop best-effort event delivery | — | |

### Phase 3 — Make it deployable per customer

| ID | Work item | Depends on | Estimate |
|----|-----------|-----------|----------|
| P3.1 | Parameterise the stacks for customer-supplied endpoint, key and instance | — | |
| P3.2 | Add environments beyond `dev` and pin account and region explicitly | — | |
| P3.3 | Define the customer onboarding sequence, replacing today's manual steps | P3.1 | |
| P3.4 | Decide how the customer's OutboundIQ API key is delivered into their account | P3.1 | |
| P3.5 | Confirm campaign-id derivation is collision-free across tenants | — | |
| P3.6 | Package as a versioned, parameterised distributable template with a documented upgrade path (see [Deployment approach](#deployment-approach)) | P3.1, P3.3 | |

### Phase 4 — Operate it

| ID | Work item | Depends on | Estimate |
|----|-----------|-----------|----------|
| P4.1 | Build a CloudWatch dashboard: dial throughput, fallback rate, DLQ depth, latency | — | |
| P4.2 | Review alarm thresholds for production volume and route them per customer | P4.1 | |
| P4.3 | Add API key rotation | — | |
| P4.4 | Least-privilege review of every IAM policy, narrowing remaining wildcards | — | |
| P4.5 | Offer customer-managed KMS keys where a customer requires them | — | |
| P4.6 | Load-test against Connect API quotas and request increases where needed | P1.4 | |

## Testing strategy

The POC's approach scales up with three additions.

**Keep:** per-component typecheck, lint, format and unit tests, plus `cdk synth`
for the infra apps, run per changed component in CI. The drift-guard tests that
keep the duplicated `common/` copies identical and the disposition reachability
test that proves every Connect disconnect reason maps to a registered disposition
are both load-bearing and should stay.

**Add:**

1. **Contract tests against OutboundIQ.** The POC validates request shape with
   zod but never proves the live API accepts what is sent. A test environment
   pinned to a non-production OutboundIQ endpoint would close this — the runtime
   already supports repointing via `outboundiq/api-base-url` without a redeploy.
2. **Flow-language validation.** Flow content is hand-modeled on console exports.
   A test that compares generated JSON against a known-good export would catch
   schema drift before a deploy does.
3. **Load testing.** Specifically the enrichment path, since `DescribeContact`
   and `GetContactAttributes` per dial is the first expected bottleneck.

Manual end-to-end call testing stays necessary — the [Integration Test
Plan](integration-test-plan.md) matrix is the template, and should be re-run per
supported dialing path.

## Deployment approach

The POC's GitHub OIDC pipeline deploying CDK apps in dependency order works and
should carry forward, with three changes:

- **Promote through environments.** Add staging, then production, with the same
  path-filtered CI and ordered deploys. Pin account and region rather than
  resolving them from ambient credentials.
- **Separate the customer-deployed artifact from the internally-deployed one.**
  Customer-account infrastructure needs a versioned, parameterised template with
  a documented upgrade path, not a `cdk deploy` from a developer's checkout.
- **Eliminate the manual steps as prerequisites.** Claiming a number and
  populating the API key are acceptable POC gates but not an acceptable customer
  onboarding experience. Both should become part of a guided onboarding flow.

The condition-gating pattern the POC uses — deploy green with a placeholder, fail
at call time rather than deploy time — is right for a pipeline that runs on every
merge and should be kept.

## Dependencies

- AWS confirmation on the Campaigns V2 source-number limitation (blocks P1.2).
- OutboundIQ API behaviour on `/custom/*` conflict responses (blocks P2.6) and a
  decision on whether a bulk dial endpoint is available (informs P2.8).
- OutboundIQ product decision on pacing ownership (blocks P1.4).
- The regions OutboundIQ sells into, to scope E.164 coverage (P2.3).
- Customer AWS account access for any per-customer deployment work.

## Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Per-prospect ANI is unavailable on the campaign path | The core product value is absent on that path | Orchestrated dialing (P1.3); until then, do not represent campaign dials as ANI-optimised |
| Rebuilding pacing and retry is larger than expected | Phase 1 slips and carries the rest with it | Prototype early (P1.3), and keep fixed-ANI campaigns as a documented fallback |
| Connect API throttling under load | Dispositions stop reaching OutboundIQ | Load test (P4.6), CTR reconciliation (P2.9), request quota increases |
| Best-effort event delivery loses dials silently | Under-reported dials with no signal | CTR reconciliation (P2.9) |
| Slow OutboundIQ responses exhaust the reporting Lambda | Dials retry then dead-letter | Reduce batch exposure (P2.8); DLQ alarm already exists |
| Flow language drifts from the console schema | A deploy publishes a flow Connect rejects or mis-executes | Flow-language validation test; validate against a fresh export before production |
| Import overwrites customer edits in the OutboundIQ UI | Customer-visible data loss | Reconciliation design (P2.4) must define which side wins |
| Per-customer API key handling | Credential exposure across tenants | Decide delivery mechanism deliberately (P3.4); rotation (P4.3) |

## Security, monitoring and scaling recommendations

**Security.** No role carries `AdministratorAccess` and contact-scoped Connect
permissions are already narrowed to `instance/<id>/contact/*`, which is a good
baseline. Before production: narrow the remaining wildcards (the campaigns
onboarding custom resource, the `updateQueueOutboundCallerConfig` and
`ListPhoneNumbersV2` custom resources in `infra-campaign`, and the
`number-import` Lambda's `ListPhoneNumbersV2`), add key rotation, and offer
customer-managed KMS keys. The POC deliberately uses service-owned encryption for
campaigns onboarding to avoid KMS setup — revisit that per customer.

**Monitoring.** Alarms exist but there is no dashboard, which is the main gap for
an operator. Note that `FromNumberFallback` cannot be alarmed while agentless
campaign dials exist, since it fires on every one of them by design; if
orchestrated dialing is adopted, it becomes a genuinely alarmable signal and
should be alarmed then. Log retention is 7 days, which is dev-shaped.

**Scaling.** In expected order of binding: Connect API quotas on the enrichment
path, OutboundIQ API latency and throughput on `/dials`, then Lambda concurrency.
The SQS buffer between `post-call` and `reporting` already absorbs bursts, which
is the right shape — extend it rather than replace it.
