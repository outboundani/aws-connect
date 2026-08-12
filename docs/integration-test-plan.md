# Integration Test Plan and Results

The end-to-end validation of the whisper flow + Lambda integration: the calls to
place, the failure modes to induce, how latency is measured, and the criteria
that decide whether the pattern passes.

The plan is complete and ready to execute. **The results tables are empty** —
they need live calls against a configured environment, and filling them in is
what closes out [Integration Findings](integration-findings.md) and the
validation section of [Post-Call Architecture](post-call-architecture.md).

## Prerequisites

Before any test is meaningful:

1. The real OutboundIQ API key is in Secrets Manager (the runtime rejects
   `CHANGE_ME`).
2. A phone number is claimed, `connect/source-phone-number` is set, and
   `infra-campaign` has been redeployed so the campaign exists.
3. `number-import` has run successfully, so campaigns, dispositions and ANIs
   exist in OutboundIQ. Dial reporting fails without the disposition registry.
4. At least two ANIs are available in the OutboundIQ outbound campaign, so
   per-contact selection can be distinguished from a static number.
5. A test destination you control, and — for the voicemail case — one that
   reaches an answering machine.

Steps 1 to 3 are covered by the [Deployment Runbook](deployment-runbook.md).

## Latency measurement

The SOW target is a round trip under 2 seconds. Three independent sources, in
order of usefulness:

1. **`elapsed_ms` in the `ani assigned` log line** from `ani-lookup`. This is the
   primary figure: it is deliberately logged after the contact-attribute write so
   it covers everything the flow waits for, not just the OutboundIQ call.
2. **CloudWatch Lambda `Duration`** for
   `dev-connect-poc-workflow-ani-lookup`, p99 over the test window. The
   `dev-connect-poc-workflow-ani-lookup-duration` alarm already watches this at
   6400ms, which is 80% of Connect's 8s flow-invoke limit.
3. **Connect flow logs**, for the Connect-side view of how long the
   `InvokeLambdaFunction` block took.

Record cold-start invocations separately. The first invoke after a deploy
includes initialisation and is not representative of steady-state latency; a
production judgement should be made on warm figures with the cold-start cost
noted alongside.

## Call test matrix

Minimum five end-to-end calls. Cases 1 to 3 and 5 use the agent-initiated path,
which is the one the whisper flow runs on. Case 4 exercises the agentless
campaign path specifically to confirm the documented constraint.

| # | Case | Setup | Expected |
|---|------|-------|----------|
| 1 | Happy path, agent-initiated | Agent places an outbound call on the campaign queue | `outbound_ani` returned with `status: assigned`; the prospect sees that ANI; `outbound_ani` recorded on the contact |
| 2 | Per-contact selection | Repeat case 1 to a prospect in a different area code or zip | A different ANI is selected, proving per-contact selection rather than a fixed number |
| 3 | No ANI available | Use a prospect for which OutboundIQ returns no ANI (or exhaust the pool) | Empty `outbound_ani` with `status: fallback`; call still places using the queue's caller ID; `NoAniAvailable` metric emitted |
| 4 | Agentless campaign dial | Trigger a campaign dial to a loaded contact | The campaign's fixed `ConnectSourcePhoneNumber` is presented; no `outbound_ani` on the contact; `post-call` emits `FromNumberFallback` with `from_number_source: system-endpoint`. **This is expected behaviour, not a defect** |
| 5 | Answering machine | Dial a destination that reaches voicemail | Disposition resolves from answering-machine detection (for example `VOICEMAIL_BEEP`) rather than the disconnect reason |

## Error scenario tests

The SOW requires three: Lambda timeout beyond 8s, function error, and invalid
response, each falling back to a default ANI. Two further scenarios from the
original brief are included because the handler distinguishes them and they are
cheap to exercise.

Every scenario has the same overall expectation — **the call still places using
the queue's outbound caller ID, and no bad value reaches the customer** — so the
tables below record how the failure surfaced rather than only whether the call
survived.

| # | Scenario | How to induce | Expected |
|---|----------|---------------|----------|
| E1 | Lambda timeout beyond 8s | Requires a scratch deploy: point `outboundiq/api-base-url` at an endpoint that stalls, and temporarily raise `REQUEST_TIMEOUT_MS` above 8s so the handler cannot return first. **Must not be merged.** | The flow's `NoMatchingError` transition routes to `CompleteOutboundCall`; the call places on the queue's caller ID |
| E2 | Function error | Set the `ani-lookup` function's reserved concurrency to 0 to force invocation failure, then restore it | As E1: the flow's error transition carries the call |
| E3 | Invalid response | Point `outboundiq/api-base-url` at an endpoint returning non-JSON, or JSON that fails `AssignAniResponseSchema` | `MalformedResponseError`; empty ANI with `status: fallback`; `MalformedResponse` metric |
| E4 | API timeout beyond 3s | Point `outboundiq/api-base-url` at a stalling endpoint, leaving the client timeout at its default | `ApiTimeoutError` after ~3s; fallback; `ApiTimeout` metric (alarmed) |
| E5 | Authentication failure | Put an invalid key in `dev-connect-poc-outboundiq-api-key` | `AuthenticationError` on 401/403; fallback; `AuthFailure` metric (alarmed) |

E1 and E2 are worth understanding before running them. Every failure path inside
`ani-lookup` is caught and converted into an empty-ANI fallback, so the handler
almost never throws — which means the flow's error transition is hard to reach
through the API at all. That is why both scenarios force a platform-level
failure. E2 (reserved concurrency 0) is the cleaner and fully reversible of the
two and should be preferred; E1 needs a temporary code change and exists to prove
the 8s ceiling behaves as configured.

`outboundiq/api-base-url` is read at runtime with a short cache, so E3 and E4
need no redeploy — change the parameter, wait out the cache, test, and change it
back.

## Pass/fail criteria

The pattern **passes** if all of the following hold:

1. Cases 1 and 2 present the ANI OutboundIQ assigned, and case 2 shows selection
   varying per contact.
2. The `elapsed_ms` figure for warm invocations is under 2000ms, and p99 duration
   stays below the 6400ms alarm threshold.
3. Case 3 and every error scenario place the call on the queue's caller ID, with
   no failed or misdialled call and no invalid caller ID presented.
4. At least three dials reach OutboundIQ with a `disposition_name` the API
   accepts and a `from_number` matching what was presented.
5. No S1 issues remain open, and any S2 has an agreed mitigation.

Case 4 is explicitly **excluded** from the pass criteria. Agentless campaign
dials cannot carry a per-contact ANI, which is a documented Amazon Connect
constraint rather than a defect in this integration — see [Integration
Findings](integration-findings.md#what-was-invalidated-and-why). It is tested to
confirm the constraint behaves as described and that those dials still report
accurately.
