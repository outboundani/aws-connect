# Campaign Call Testing — Results & Findings

**Environment:** `dev-connect-poc`
**Campaign ID:** `bff5f61b-9bbc-43bc-bb42-2e99fa74cfe3`
**Source Number:** `+15615378970`
**Test Numbers Used:** `+14079316087`, `+14079730833`
**Date Range:** August 14 – August 26, 2026

---

## Observed Symptom

Every `put-outbound-request-batch` request was accepted (`successfulRequests`) but no call was ever placed. The contact sat in the queue for exactly **14 minutes** (the configured expiry window) then timed out with `DisconnectReason: OUTBOUND_ATTEMPT_FAILED`. The post-call Lambda fired at expiry, always showing `assigned_ani: absent`.

---

## Test Attempts & Results

### Test 1 — Answer Machine Detection (AMD) disabled

**Hypothesis:** ConnectCampaignsV2 was silently enabling `answerMachineDetectionConfig.enableAnswerMachineDetection: true` (with `awaitAnswerMachinePrompt: true`) on the campaign by default, overriding per-request settings and causing calls to time out.

**Change made:** Added explicit `answerMachineDetectionConfig: { enableAnswerMachineDetection: false }` to the CDK campaign `defaultOutboundConfig` (PR #14).

**Verified via `describe-campaign`:**
```json
"answerMachineDetectionConfig": {
  "enableAnswerMachineDetection": false,
  "awaitAnswerMachinePrompt": false
}
```

**Result:** ❌ No improvement. Calls still timed out after 14 minutes.

---

### Test 2 — Hours of operation check

**Hypothesis:** The queue's hours of operation (Mon–Fri 09:00–17:00 ET) were blocking calls because early tests were submitted at approximately 1:47 AM ET.

**Evidence checked:**
- `describe-hours-of-operation` confirmed Mon–Fri 9am–5pm ET (`dev-connect-poc-hours`)
- Subsequent tests submitted at 10:27 AM and 10:48 AM ET (clearly within business hours)

**Result:** ❌ No improvement. Calls submitted during business hours still timed out after 14 minutes.

---

### Test 3 — Communication limits

**Hypothesis:** `+14079316087` had been submitted many times over several days and may have hit ConnectCampaignsV2's rolling per-number contact limit.

**Evidence checked:**
- `get-instance-communication-limits` returned empty (no limits configured)
- Test submitted with a brand-new number (`+14079730833`) never used before

**Result:** ❌ No improvement. Fresh number also timed out after 14 minutes with identical behavior.

---

### Test 4 — Campaign state, instance config, and contact flows

**Hypothesis:** Some misconfiguration in the Connect Campaigns instance integration or contact flows was preventing dialing.

**Evidence checked:**

| Check | Result |
|---|---|
| `get-campaign-state` | `RUNNING` ✓ |
| `get-connect-instance-config` | Service-linked role present ✓ |
| Whisper flow (`0ccb79bd-...`) | `PUBLISHED`, `OUTBOUND_WHISPER` ✓ |
| Campaign flow (`516a4b97-...`) | `PUBLISHED`, `CAMPAIGN` ✓ |
| `describe-instance OutboundCallsEnabled` | `true` ✓ |
| Queue `OutboundCallerConfig` | `OutboundFlowId` set, no `OutboundCallerIdNumberId` |
| `list-connect-instance-integrations` | Customer Profiles + Q Connect present ✓ |

**Result:** ❌ No actionable misconfiguration found. Calls still not placed.

---

### Test 5 — CCP outbound call via `StartOutboundVoiceContact` (sanity check)

**Hypothesis:** Verify outbound calling itself works, independent of ConnectCampaigns.

**Evidence:** Previous CCP agent calls placed via the Connect Control Panel successfully reached `+14079316087`. Outbound calling confirmed working at the Connect level.

**Result:** ✅ CCP calls work. Problem isolated to the ConnectCampaigns dialer specifically.

---

### Test 6 — CloudTrail investigation of `StartOutboundVoiceContact`

**Hypothesis:** Check whether the ConnectCampaigns dialer was even attempting to place calls, and if so, what error it was receiving.

**Command run:**
```bash
aws cloudtrail lookup-events \
  --lookup-attributes AttributeKey=EventName,AttributeValue=StartOutboundVoiceContact \
  --start-time 2026-08-18T14:00:00Z \
  --end-time 2026-08-18T15:30:00Z \
  --profile outboundiq --region us-east-1
```

**Finding:** CloudTrail showed entries from `userAgent: connect-campaigns.amazonaws.com` (the campaign dialer itself):

```json
{
  "userIdentity": { "userName": "AWSServiceRoleForConnectCampaigns_coajSZrnGJ6nMoot28vI" },
  "eventName": "StartOutboundVoiceContact",
  "errorCode": "InvalidParameterException",
  "requestParameters": {
    "ContactFlowId": "516a4b97-9031-46fd-bcdf-b0be6d8f55d3",
    "TrafficType": "CAMPAIGN"
  },
  "responseElements": { "Message": "ContactFlow type is invalid" }
}
```

**Root Cause Identified:** The ConnectCampaigns dialer was attempting to place calls, but every attempt failed immediately with `ContactFlow type is invalid`. The campaign's `defaultOutboundConfig.connectContactFlowId` was set to a `CAMPAIGN`-type flow (`516a4b97-...`), which `StartOutboundVoiceContact` rejects outright. The contact sat in the queue until the 14-minute expiry, then was marked `OUTBOUND_ATTEMPT_FAILED`.

---

### Test 7 — Intermediate fix: point campaign to OUTBOUND_WHISPER flow

**Hypothesis:** Based on the CloudTrail error, the fix was to replace the `CAMPAIGN` flow with the existing `OUTBOUND_WHISPER` flow (`0ccb79bd-...`) in `connectContactFlowId`. AWS documentation implies an outbound whisper flow is the expected type.

**Change made:** Updated `connectContactFlowId` in `campaign-stack.ts` to reference `whisperFlow.attrContactFlowArn` instead of `campaignFlow.attrContactFlowArn`.

**Result:** ❌ Rejected. Further investigation and PR #16 research clarified this was also wrong — `connectContactFlowId` does not accept `OUTBOUND_WHISPER` type flows either. The parameter only accepts `CONTACT_FLOW` (Connect's standard inbound type). Outbound whisper flows run exclusively for agent-initiated CCP calls and cannot run on campaign dials at all.

---

## Root Cause Summary

The CDK campaign stack had `connectContactFlowId` set to a `CAMPAIGN`-type flow. Amazon Connect's internal `StartOutboundVoiceContact` call (made by the ConnectCampaigns dialer) rejects any flow type that is not `CONTACT_FLOW` — Connect's standard inbound type. This caused every dial attempt to fail immediately at the AWS layer before a call was ever placed.

There are three distinct flow types involved in this project, and the confusion between them was the root of the issue:

| Flow type | Purpose | Where it is used |
|---|---|---|
| `CONTACT_FLOW` | Standard customer-facing flow; runs after answer | `connectContactFlowId` on the campaign — the only accepted type |
| `CAMPAIGN` | Orchestrates dialing pacing and retries | `connectCampaignFlowArn` — left unset; contacts are pushed via `PutOutboundRequestBatch` |
| `OUTBOUND_WHISPER` | Sets ANI and caller ID for an agent | Queue outbound caller config — agent CCP calls only |

---

## Fix Applied (PR #16 — merged August 24, 2026)

**What changed:** PR #16 replaced the incorrectly typed `CAMPAIGN` flow with a new dedicated `CONTACT_FLOW` named `dev-connect-poc-campaign-contact-flow`. This flow enables CloudWatch logging and immediately disconnects — it is intentionally a no-op, because the campaign has already placed the call by the time this flow runs and nothing in the flow can affect the number the prospect saw.

**CDK change (`infra-campaign/lib/flows/campaign-flow.ts`):**

```typescript
// Before (broken — CAMPAIGN type rejected by StartOutboundVoiceContact)
type: "CAMPAIGN"
// terminal action: EndFlowExecution

// After (correct — CONTACT_FLOW is the only accepted type)
type: "CONTACT_FLOW"
// terminal action: DisconnectParticipant (hangs up the live call)
```

**CDK change (`infra-campaign/lib/stacks/campaign-stack.ts`):**

```typescript
// Before (broken)
connectContactFlowId: idFromArn(campaignFlow.attrContactFlowArn, "/contact-flow/"),

// After (correct)
connectContactFlowId: idFromArn(campaignContactFlow.attrContactFlowArn, "/contact-flow/"),
```

**Deployed automatically** via the `Deploy (dev)` GitHub Actions workflow on August 24, 2026 at 4:43 PM UTC (run ID `32752434614`).

---

## Validation — August 25, 2026

**Step 1 — Confirmed live campaign is using the correct flow:**

```powershell
aws connectcampaignsv2 describe-campaign `
  --id bff5f61b-9bbc-43bc-bb42-2e99fa74cfe3 `
  --profile outboundiq --region us-east-1 `
  --query "campaign.channelSubtypeConfig.telephony.defaultOutboundConfig.connectContactFlowId"
# Output: "18e06e39-22f4-42dc-b97b-a61cca1ea19d"

aws connect describe-contact-flow `
  --instance-id <instance-id> `
  --contact-flow-id 18e06e39-22f4-42dc-b97b-a61cca1ea19d `
  --profile outboundiq --region us-east-1 `
  --query "ContactFlow.{Name:Name,Type:Type}"
# Output: { "Name": "dev-connect-poc-campaign-contact-flow", "Type": "CONTACT_FLOW" }
```

✅ Campaign confirmed pointing to `dev-connect-poc-campaign-contact-flow` (`CONTACT_FLOW` type).

**Step 2 — End-to-end campaign call test:**

- [ ] Run `test-campaign-call.sh` and confirm call is received on destination number
- [ ] Confirm `DispositionEnqueued` appears in post-call Lambda logs
- [ ] Confirm dial record accepted by OutboundIQ (`/dials`) in reporting Lambda logs
- [ ] Confirm disposition appears in OutboundIQ UI under System Dispositions

---

## Notes on Campaign ANI Behavior

Per-contact ANI assignment works only for agent-initiated calls via the Connect CCP. For agentless campaign dials, Amazon Connect fixes the caller ID at campaign-creation time via `ConnectSourcePhoneNumber`. No flow or Lambda can change what the prospect sees on a campaign call. The post-call Lambda will report `FromNumberFallback` with `from_number_source: system-endpoint` on every campaign call — this is expected and documented behavior, not an error.
