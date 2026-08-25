# Per-Prospect ANI on a MANAGED Campaign

This is a design, not a feature. Nothing here is deployed, no AWS resource is
created by it, and no dial has been placed through it. It describes the one
route by which an Amazon Connect outbound campaign could present a per-prospect
caller ID, and states plainly which parts of that route are still guesses.

It is the campaign-path counterpart to [Orchestrated
Dialing](orchestrated-dialing.md), which solves the same problem by leaving
Connect Campaigns entirely. Read [Integration
Findings](integration-findings.md) first for why the deployed agentless campaign
cannot do this. That verdict is unchanged by this document.

## Why this exists

A `CAMPAIGN` flow is the only hook on the campaign path that runs *before* a
dial is placed, so it is the only candidate for per-prospect ANI.
[`campaign-dial-flow.ts`](../infra-campaign/lib/flows/campaign-dial-flow.ts) is
already deployed and attached to nothing, waiting to test exactly that.

It has a gap that no amount of attaching would fix. The flow never passes the
prospect's number to `ani-lookup`, and a campaign dial has no contact for the
handler to read one from, so every invoke would take the
`no prospect phone number available on the invoke` path and return an empty ANI.

The number has to come from somewhere, and on the campaign path the only
documented source is a Customer Profiles profile. That is what makes this a
`MANAGED` campaign design rather than a change to the existing one: a `MANAGED`
campaign draws each recipient from a Customer Profiles segment, so there is a
profile to read.

The rest follows from that one requirement, including all of its cost.

## What has to exist first

None of this exists today. There is no Customer Profiles domain, segment, or
profile anywhere in this account's CDK, and no CDK app references the service.

| Order | Thing | Why |
|-------|-------|-----|
| 1 | Customer Profiles **domain** on the instance | Everything below hangs off it |
| 2 | A few prospect **profiles**, with phone numbers | The flow reads the prospect number from one |
| 3 | A **segment definition** over those profiles | The campaign's `source`, and named again in the flow's `dialCriteriaRules` |
| 4 | The **segment ARN** | `arn:aws:profile:<region>:<account>:domains/<domain>/segments/<segment>` |

For a first test, create two or three profiles by hand. Ingesting
`contacts/sample-contacts.csv` through an object-type mapping is the
production-shaped version of step 2 and is deliberately out of scope here — it
is a data-engineering task that proves nothing extra about ANI selection.

Confirm the exact CLI shapes against the `aws customer-profiles` reference
before running them; the service's segment APIs are newer than most of this
project's tooling.

## The flow

```mermaid
flowchart TD
  start["MANAGED campaign, one execution per segment profile"] --> profile["CustomerProfiles GetProfile"]
  profile --> invoke["InvokeLambda ani-lookup<br/>prospect_phone from the profile"]
  invoke -->|assigned| dial["Voice send<br/>source endpoint = assigned ANI ARN"]
  invoke -->|"NoMatchingError or fallback"| dial
  dial --> endFlow["EndFlowExecution"]
  dial -.->|"empty source endpoint"| fallback["Campaign's connectSourcePhoneNumber"]
```

Built by
[`campaign-dial-flow-managed.ts`](../infra-campaign/lib/flows/campaign-dial-flow-managed.ts),
which is unit-tested and **wired into nothing**. It is not referenced by
[`campaign-stack.ts`](../infra-campaign/lib/stacks/campaign-stack.ts), so a
deploy neither creates it nor changes the flow that is already deployed.

Every error edge falls through to the dial rather than abandoning it. The
prospect is still called; only the caller ID reverts to the campaign's own
number. `ani-lookup` already returns `outbound_ani_arn: ""` for every failure
mode rather than throwing, so the flow needs no per-error branching to achieve
that.

The Lambda needs no changes at all, which is worth stating because it is the
one part of this that is already proven. It reads `prospect_phone` off the
invoke before it looks for a contact, falls back to the `CONNECT_INSTANCE_ID`
environment variable when there is no contact ARN to derive the instance from,
returns the ANI in both E.164 and phone-number-ARN form, and skips the
contact-attribute write when there is no contact to write to.

### Two candidate send actions, neither confirmed

AWS documents two different blocks that could place the dial, and they cannot
both be what a `MANAGED` voice campaign flow accepts. The builder emits either,
selected by an argument, and marks neither as correct:

| Variant | Documented as | Documented against it |
|---------|---------------|-----------------------|
| `PutDialRequest` | The voice send in a `MANAGED` retry flow, and the action that requires `dialCriteriaRules` | Never shown carrying a source endpoint |
| `SendCommunication` | The flow-language action of the journey **Send communication** block, covering voice; the only place AWS documents choosing "From" from a Lambda result | That is documented as a console field, never as JSON |

The two flows are generated from one shared action list and differ only in that
block's `Type`, which a test asserts. Neither can quietly drift while both are
unverified.

## The campaign

Target mode is **progressive** (agent-driven): the campaign dials the next
prospect as an agent frees up. The campaign flow is identical for agentless and
preview, so the mode is a one-field change — with one caveat under
[Reporting](#reporting-consequence).

```bash
aws connectcampaignsv2 create-campaign \
  --name "dev-connect-poc-campaign-managed" \
  --connect-instance-id "<instance-id>" \
  --type MANAGED \
  --connect-campaign-flow-arn "<versioned CAMPAIGN flow ARN>" \
  --source '{"customerProfilesSegmentArn": "<segment ARN>"}' \
  --channel-subtype-config '{
    "telephony": {
      "capacity": 1,
      "connectQueueId": "<queue-id>",
      "outboundMode": { "progressive": { "bandwidthAllocation": 1.0 } },
      "defaultOutboundConfig": {
        "connectContactFlowId": "<campaign contact flow id>",
        "connectSourcePhoneNumber": "<claimed E.164 number>",
        "answerMachineDetectionConfig": { "enableAnswerMachineDetection": false }
      }
    }
  }' \
  --schedule '{"startTime": "...", "endTime": "...", "refreshFrequency": "PT30M"}' \
  --tags '{"owner": "<instance ARN>"}'
```

Four details that are not obvious:

- **`connectSourcePhoneNumber` is still required, and still matters.** It is no
  longer the number every prospect sees, it is the fallback the flow lands on
  whenever the lookup returns empty.
- **`connectCampaignFlowArn` takes a versioned ARN.** The stack already
  publishes one and exports it to
  `/dev/connect-poc/campaign/dial-flow-version-arn`. Editing a flow does not
  publish a new version, and a campaign stays pinned to the version it was
  associated with.
- **`connectContactFlowId` is still required** and still runs post-answer, so it
  still cannot affect the number presented. The existing no-op campaign contact
  flow serves.
- **The `owner` tag is load-bearing.** Without the instance ARN in it the
  Connect admin website 403s on the campaign, because it reads campaign state
  through a service-linked role scoped by that tag.

## How dialing starts

A `MANAGED` segment-sourced campaign draws recipients from its segment on the
schedule's `refreshFrequency`. It is not fed contacts.

**This means [`test-campaign-call.sh`](test-campaign-call.sh) does not apply.**
That script submits a `PutOutboundRequestBatch` request against a specific
campaign id, which is how the deployed agentless campaign is tested. There is no
equivalent one-shot push here.

To provoke a single test dial: build a segment that matches exactly one profile,
whose phone number is a handset you hold, and set a short `refreshFrequency`.
Start the campaign, then stop it once the dial lands.

## Reporting consequence

Dials placed this way carry **no `outbound_ani` contact attribute**. The number
is chosen before a contact exists, so there is nothing to attach it to. As with
the agentless campaign, `post-call` falls back to the contact's `SystemEndpoint`
and emits `FromNumberFallback` with `from_number_source: system-endpoint` — see
[Post-Call Architecture](post-call-architecture.md#from_number-precedence).

The reported `from_number` will therefore be correct only if `SystemEndpoint`
reflects the ANI the flow selected rather than the campaign's configured number.
Which of the two it holds is unknown and is one of the things a first live dial
would settle.

**Preview mode would break reporting outright.** Preview dials arrive with
initiation method `CAMPAIGN_PREVIEW`, and `isReportableDial` in
[post-call/handler.ts](../workflow-outbound-campaign/src/handlers/post-call/handler.ts)
accepts only `OUTBOUND`, `API`, and `EXTERNAL_OUTBOUND`. Preview dials would be
dropped silently at debug level. Progressive is expected to be fine, but which
initiation method it actually reports is worth confirming rather than assuming.

## What is unverified

Everything in this table fails closed — a wrong guess either fails the deploy on
the flow resource with `InvalidContactFlowException`, or dials on the campaign's
own number. None of it can present an unclaimed number.

| Unknown | How it surfaces |
|---------|-----------------|
| Which send action a `MANAGED` voice flow accepts | Deploy fails, or the dial ignores the source endpoint |
| Whether the send action takes a source endpoint at all | Dials go out on the campaign's number |
| Whether `SourceEndpoint` accepts a JSONPath rather than a literal ARN | Same |
| Whether the `CustomerProfiles` block is needed, or `$.Customer.*` is already populated | Deploy fails, or `prospect_phone` arrives empty |
| Whether `LambdaInvocationAttributes` is the right carrier for invoke parameters | `no prospect phone number available on the invoke` in the logs |
| Which profile field the prospect number lives in, and whether engagement preference dials a different one | The ANI is optimized against a number the prospect was not called on |
| Whether campaigns Custom actions need a Lambda registration separate from the existing `CfnIntegrationAssociation` | Nothing from `ani-lookup` in the logs at all |

### How to settle them

One console-generated flow answers most of the table at once:

```bash
# Create a MANAGED voice campaign with a flow in the console, then:
aws connectcampaignsv2 describe-campaign --id <campaign-id>   # -> connectCampaignFlowArn
aws connect describe-contact-flow \
  --instance-id <instance-id> --contact-flow-id <flow-id>     # -> the content AWS generates
```

Correct the builder from that content. This is the same "modeled on console
exports" discipline the other three flows in this stack already follow — the
whisper flow was confirmed that way, and it is the reason that one works.

## The CDK diff, not yet applied

When the flow shape is settled, this is the change to
[`campaign-stack.ts`](../infra-campaign/lib/stacks/campaign-stack.ts). It adds a
second campaign **alongside** the existing agentless one, which keeps the
validated post-call reporting path and `test-campaign-call.sh` working:

1. Read a segment ARN from SSM at `campaign/segment-arn`, seeded `TBD`, and add
   a `SegmentArnSet` condition — exactly mirroring how `connect/source-phone-number`
   and `SourcePhoneNumberSet` already gate the current campaign, so the stack
   stays green before anyone creates a segment.
2. Build a second `CAMPAIGN` flow from
   `buildManagedCampaignDialFlowContent(...)` plus its own
   `CfnContactFlowVersion`, both gated on that condition.
3. Add a second `CfnCampaign` gated on the same condition, with
   `type: "MANAGED"`, `source: { customerProfilesSegmentArn: segmentArn }`,
   `connectCampaignFlowArn` pointing at the new version, and
   `outboundMode: { progressiveConfig: { bandwidthAllocation: 1 } }`.
4. Export the new campaign's ARN to `campaign/managed-campaign-arn`.

The Customer Profiles domain and segment stay manual, like claiming the phone
number. They are console prerequisites, and gating on the ARN means the stack
does not need to own them to deploy cleanly.
