import type { EventBridgeEvent } from "aws-lambda";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { Logger } from "../../common/logger";
import { emitMetric, standardDimensions } from "../../common/metrics";
import type { PostDialRequest } from "../../common/types";

const HANDLER = "post-call";
const DIMENSIONS = standardDimensions(HANDLER);

// Fields OutboundIQ needs to attribute a dial. Connect contact events do not
// carry these natively, so they must be supplied via contact tags / flow
// wiring (see component README). Records missing any of them are low-quality
// and are skipped rather than reported as empty strings.
const REQUIRED_DIAL_FIELDS = ["campaign_id", "from_number", "to_number"] as const;

let sqsClient: SQSClient | undefined;
function sqs(): SQSClient {
  sqsClient ??= new SQSClient({});
  return sqsClient;
}

/**
 * Subset of the Amazon Connect Contact Event `detail` we can map. Connect does
 * not surface phone numbers or a rich disposition on the event, so absent
 * fields are defaulted and documented (see component README).
 */
export interface ConnectContactEventDetail {
  eventType: string;
  contactId: string;
  channel?: string;
  instanceArn?: string;
  initiationMethod?: string;
  disconnectReason?: string;
  initiationTimestamp?: string;
  disconnectTimestamp?: string;
  queueInfo?: { queueArn?: string } | null;
  agentInfo?: { agentArn?: string } | null;
  campaign?: { campaignId?: string } | null;
  tags?: Record<string, string>;
}

export type ContactEvent = EventBridgeEvent<
  "Amazon Connect Contact Event",
  ConnectContactEventDetail
>;

const DIRECTION_MAP: Record<string, string> = {
  OUTBOUND: "Outbound",
  INBOUND: "Inbound",
  API: "Outbound",
  DISCONNECT: "Outbound",
};

function tail(arn?: string | null): string {
  if (!arn) return "";
  const parts = arn.split("/");
  return parts[parts.length - 1] ?? "";
}

/** Maps a Connect contact event onto the OutboundIQ Dials schema (best-effort). */
export function mapEventToDial(detail: ConnectContactEventDetail): PostDialRequest {
  const datetime =
    detail.disconnectTimestamp ?? detail.initiationTimestamp ?? new Date().toISOString();
  const createdDate = (detail.initiationTimestamp ?? datetime).slice(0, 10);
  return {
    campaign_id: detail.campaign?.campaignId ?? detail.tags?.campaign_id ?? "",
    campaign_name: detail.tags?.campaign_name ?? "",
    agent_name: tail(detail.agentInfo?.agentArn),
    from_number: detail.tags?.from_number ?? "",
    disposition_name: detail.disconnectReason ?? detail.tags?.disposition ?? "COMPLETED",
    to_number: detail.tags?.to_number ?? "",
    datetime,
    call_direction: DIRECTION_MAP[detail.initiationMethod ?? ""] ?? "Outbound",
    zip: detail.tags?.zip ?? "",
    sys_created_date_original: createdDate,
    total_dial_attempts: detail.tags?.total_dial_attempts ?? "",
    skill_name: tail(detail.queueInfo?.queueArn),
    lead_source: detail.tags?.lead_source ?? "",
    dial_id: detail.contactId,
  };
}

/**
 * EventBridge handler for Amazon Connect Contact Events. On a DISCONNECTED
 * event it maps the contact to a Dials record and enqueues it on the post-call
 * SQS queue for the reporting Lambda to deliver.
 */
export async function handler(event: ContactEvent): Promise<void> {
  const detail = event.detail;
  const log = new Logger({ handler: HANDLER, request_id: detail?.contactId });

  if (detail?.eventType !== "DISCONNECTED") {
    log.debug("ignoring non-disconnect contact event", { eventType: detail?.eventType });
    return;
  }

  const queueUrl = process.env.POST_CALL_QUEUE_URL;
  if (!queueUrl) {
    throw new Error("POST_CALL_QUEUE_URL environment variable is not set");
  }

  const dial = mapEventToDial(detail);

  const missingFields = REQUIRED_DIAL_FIELDS.filter((field) => !dial[field]);
  if (missingFields.length > 0) {
    emitMetric("DispositionSkippedIncomplete", 1, "Count", DIMENSIONS);
    log.warning("skipping disposition with missing required fields", {
      dial_id: dial.dial_id,
      missing_fields: missingFields.join(","),
    });
    return;
  }

  try {
    await sqs().send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(dial),
      }),
    );
    emitMetric("DispositionEnqueued", 1, "Count", DIMENSIONS);
    log.info("disposition enqueued", { dial_id: dial.dial_id });
  } catch (error) {
    emitMetric("DispositionEnqueueFailed", 1, "Count", DIMENSIONS);
    log.error("failed to enqueue disposition", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
