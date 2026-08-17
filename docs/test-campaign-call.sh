#!/usr/bin/env bash
# =============================================================================
# test-campaign-call.sh — Manual Campaign Call Test
# =============================================================================
#
# OVERVIEW
# --------
# This script submits a single outbound test dial through the Amazon Connect
# agentless campaign and verifies the full AWS → OutboundIQ reporting pipeline.
# Use it to confirm that:
#   1. The campaign accepts and places the call.
#   2. The post-call Lambda captures the DISCONNECTED event and enqueues a
#      disposition record.
#   3. The reporting Lambda forwards the record to OutboundIQ (/dials).
#   4. The disposition appears in the OutboundIQ UI under System Dispositions.
#
# PREREQUISITES
# -------------
# Before running this script the following must already be in place:
#   1. AWS CLI installed and configured with the "outboundiq" profile
#      (or set the AWS_PROFILE environment variable to your profile name).
#   2. python3 available on your PATH (used to compute the expiry timestamp).
#   3. The number-import Lambda has been run at least once successfully so that
#      campaigns, dispositions, and ANIs are registered in OutboundIQ:
#
#        aws lambda invoke \
#          --function-name dev-connect-poc-workflow-number-import \
#          --payload '{}' \
#          --cli-binary-format raw-in-base64-out \
#          --profile outboundiq \
#          response.json && cat response.json
#
#      A clean run returns dispositionsCreated >= 30 on the first run
#      (or dispositionsUpdated >= 30 on subsequent runs) with errors: 0.
#   4. The campaign is in a Running state. If calls are not coming through,
#      check the state with:
#
#        aws connectcampaignsv2 get-campaign-state \
#          --id bff5f61b-9bbc-43bc-bb42-2e99fa74cfe3 \
#          --profile outboundiq --region us-east-1
#
# USAGE
# -----
#   # Submit a dial only:
#   bash docs/test-campaign-call.sh +1XXXXXXXXXX
#
#   # Submit a dial and tail the post-call Lambda logs in real time:
#   bash docs/test-campaign-call.sh +1XXXXXXXXXX --logs
#
#   # Override the AWS profile:
#   AWS_PROFILE=myprofile bash docs/test-campaign-call.sh +1XXXXXXXXXX
#
# WHAT TO EXPECT
# --------------
#   - The call will arrive on the destination phone within 1-2 minutes.
#   - Answer the call (or let it ring) and wait for it to disconnect.
#   - In the post-call Lambda logs you will see "DispositionEnqueued".
#   - In the reporting Lambda logs you will see "dial queued" (OutboundIQ
#     accepted the record).
#   - In the OutboundIQ UI (System Dispositions) the count for the matching
#     disposition name will increment:
#       COMPLETED          — call connected and disconnected normally
#       TELECOM_UNANSWERED — call rang but was not answered
#       VOICEMAIL_BEEP     — call reached voicemail (requires AMD enabled)
#
# NOTE: Campaign dials use a fixed caller ID set at campaign creation time.
# The FromNumberFallback metric will fire on every campaign call — this is
# expected and documented behaviour, not an error. Per-contact ANI assignment
# only works on agent-initiated calls via the Connect CCP.
#
# =============================================================================

set -euo pipefail

# ── Configuration ─────────────────────────────────────────────────────────────
CAMPAIGN_ID="bff5f61b-9bbc-43bc-bb42-2e99fa74cfe3"
REGION="us-east-1"
PROFILE="${AWS_PROFILE:-outboundiq}"
EXPIRY_MINUTES=14
POST_CALL_LOG_GROUP="/aws/lambda/dev-connect-poc-workflow-post-call"
REPORTING_LOG_GROUP="/aws/lambda/dev-connect-poc-workflow-reporting"

# ── Args ──────────────────────────────────────────────────────────────────────
DESTINATION_PHONE="${1:-}"
TAIL_LOGS=false

if [[ -z "$DESTINATION_PHONE" ]]; then
  echo "Usage: bash docs/test-campaign-call.sh <E.164-phone> [--logs]"
  echo "  e.g: bash docs/test-campaign-call.sh +1XXXXXXXXXX --logs"
  exit 1
fi

if [[ "${2:-}" == "--logs" ]]; then
  TAIL_LOGS=true
fi

# ── Compute expiry timestamp ───────────────────────────────────────────────────
EXPIRY=$(python3 -c "
from datetime import datetime, timezone, timedelta
print((datetime.now(timezone.utc) + timedelta(minutes=${EXPIRY_MINUTES})).strftime('%Y-%m-%dT%H:%M:%SZ'))
")

CLIENT_TOKEN="test-dispo-$(date +%s)"

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  Campaign test dial"
echo "  Destination : $DESTINATION_PHONE"
echo "  Campaign ID : $CAMPAIGN_ID"
echo "  Client token: $CLIENT_TOKEN"
echo "  Expires at  : $EXPIRY UTC"
echo "  Profile     : $PROFILE"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# ── Submit the dial ────────────────────────────────────────────────────────────
RESPONSE=$(MSYS_NO_PATHCONV=1 aws connectcampaignsv2 put-outbound-request-batch \
  --id "$CAMPAIGN_ID" \
  --outbound-requests "[{
    \"clientToken\": \"$CLIENT_TOKEN\",
    \"expirationTime\": \"$EXPIRY\",
    \"channelSubtypeParameters\": {
      \"telephony\": {
        \"destinationPhoneNumber\": \"$DESTINATION_PHONE\",
        \"attributes\": {},
        \"answerMachineDetectionConfig\": {
          \"enableAnswerMachineDetection\": false
        }
      }
    }
  }]" \
  --profile "$PROFILE" \
  --region "$REGION")

echo ""
echo "Response:"
echo "$RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$RESPONSE"

FAILED=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d.get('failedRequests',[])))" 2>/dev/null || echo "?")

if [[ "$FAILED" != "0" ]]; then
  echo ""
  echo "ERROR: Request failed — see failedRequests above."
  exit 1
fi

echo ""
echo "✓ Dial queued successfully. The call should arrive within 1-2 minutes."
echo ""

# ── Optionally tail logs ───────────────────────────────────────────────────────
if [[ "$TAIL_LOGS" == true ]]; then
  echo "Tailing post-call Lambda logs (Ctrl+C to stop)..."
  echo "Watch for: DispositionEnqueued → then check OutboundIQ UI for the record."
  echo ""
  MSYS_NO_PATHCONV=1 aws logs tail "$POST_CALL_LOG_GROUP" \
    --follow \
    --profile "$PROFILE" \
    --region "$REGION"
fi

echo "To watch logs manually run:"
echo "  MSYS_NO_PATHCONV=1 aws logs tail $POST_CALL_LOG_GROUP --follow --profile $PROFILE"
echo ""
echo "To watch reporting logs run:"
echo "  MSYS_NO_PATHCONV=1 aws logs tail $REPORTING_LOG_GROUP --follow --profile $PROFILE"
