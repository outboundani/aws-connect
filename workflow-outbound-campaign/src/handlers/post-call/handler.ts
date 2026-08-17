import type { EventBridgeEvent } from "aws-lambda";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { instanceIdFromArn } from "../../common/arns";
import { outboundCampaignId } from "../../common/campaignIds";
import { FALLBACK_DISPOSITION_NAME, UNINFORMATIVE_AMD_STATUSES } from "../../common/dispositions";
import {
  ASSIGNED_ANI_ATTRIBUTE,
  ASSIGNED_ANI_STATUS_ATTRIBUTE,
  fetchContactDetails,
  type ContactDetails,
} from "../../common/connectContact";
import { Logger } from "../../common/logger";
import { emitMetric, standardDimensions } from "../../common/metrics";
import type { PostDialRequest } from "../../common/types";

const HANDLER = "post-call";
const DIMENSIONS = standardDimensions(HANDLER);

// Fields OutboundIQ needs to attribute a dial. Records missing any of them are
// low-quality and are skipped rather than reported as empty strings.
const REQUIRED_DIAL_FIELDS = ["campaign_id", "from_number", "to_number"] as const;

// Initiation methods that represent a dial OutboundIQ should report: campaign
// dials and agent-initiated calls (including console test calls) both land here.
// Everything else — inbound, transfers, callbacks, monitoring — is not a dial.
// An absent method is treated as outbound so a new Connect value cannot silently
// drop real dials.
const OUTBOUND_INITIATION_METHODS = ["OUTBOUND", "API", "EXTERNAL_OUTBOUND"];

let sqsClient: SQSClient | undefined;
function sqs(): SQSClient {
  sqsClient ??= new SQSClient({});
  return sqsClient;
}

/**
 * Subset of the Amazon Connect Contact Event `detail` we can map. The event
 * carries no phone numbers and only a coarse disconnect reason, so the richer
 * fields come from `DescribeContact` (see `common/connectContact`).
 */
export interface ConnectContactEventDetail {
  eventType: string;
  contactId: string;
  initialContactId?: string;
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
  EXTERNAL_OUTBOUND: "Outbound",
};

function tail(arn?: string | null): string {
  if (!arn) return "";
  const parts = arn.split("/");
  return parts[parts.length - 1] ?? "";
}

/**
 * First value that is actually present. Contact tags and attributes can hold
 * empty strings, which `??` would accept and so defeat the fallback.
 */
function firstNonEmpty(...values: (string | undefined)[]): string {
  return values.find((value) => value !== undefined && value.trim() !== "") ?? "";
}

/**
 * Where the reported `from_number` came from, most to least trustworthy. Only
 * `assigned-ani` is evidence of the number actually presented to the prospect;
 * the rest are approximations, which is what `FromNumberFallback` reports.
 */
export type FromNumberSource = "assigned-ani" | "contact-tag" | "system-endpoint" | "none";

/** Contact tags, with the event's own tags winning. */
function mergeTags(
  detail: ConnectContactEventDetail,
  details: ContactDetails,
): Record<string, string> {
  return { ...details.tags, ...detail.tags };
}

/**
 * Resolves the number to report and where it came from. The recorded ANI wins
 * over the contact's SystemEndpoint: the whisper flow overrides caller ID per
 * contact, so SystemEndpoint is only the queue's configured number and may be
 * stale or unset. The source is returned because it is the only thing that
 * tells an operator why a dial was flagged.
 */
export function resolveFromNumber(
  detail: ConnectContactEventDetail,
  details: ContactDetails,
): { number: string; source: FromNumberSource } {
  const tags = mergeTags(detail, details);
  const candidates: [FromNumberSource, string | undefined][] = [
    ["assigned-ani", details.attributes[ASSIGNED_ANI_ATTRIBUTE]],
    ["contact-tag", tags.from_number],
    ["system-endpoint", details.systemNumber],
  ];
  for (const [source, value] of candidates) {
    if (value !== undefined && value.trim() !== "") {
      return { number: value, source };
    }
  }
  return { number: "", source: "none" };
}

/** True for the contacts that represent a dial OutboundIQ should report. */
export function isReportableDial(detail: ConnectContactEventDetail): boolean {
  const channelIsVoice = !detail.channel || detail.channel === "VOICE";
  const isOutbound =
    !detail.initiationMethod || OUTBOUND_INITIATION_METHODS.includes(detail.initiationMethod);
  return channelIsVoice && isOutbound;
}

/**
 * Picks the most specific disposition available. Answering-machine detection
 * beats the disconnect reason because "VOICEMAIL_BEEP" tells OutboundIQ far more
 * than "CUSTOMER_DISCONNECT" about how the dial ended.
 *
 * Every name this can return must be registered in OutboundIQ, which is why the
 * filter and the fallback come from `common/dispositions` rather than being
 * declared here: `POST /dials` rejects a disposition that does not exist. The
 * one branch not covered by the registry is an explicit `disposition` attribute,
 * which nothing sets today — see the known gaps in docs/phone-import-mapping.md.
 */
export function resolveDisposition(
  detail: ConnectContactEventDetail,
  details: ContactDetails,
): string {
  const explicit = firstNonEmpty(details.attributes.disposition, details.tags.disposition);
  if (explicit) {
    return explicit;
  }
  const amd = details.answeringMachineDetectionStatus;
  if (amd && !UNINFORMATIVE_AMD_STATUSES.includes(amd)) {
    return amd;
  }
  return firstNonEmpty(
    detail.disconnectReason,
    details.disconnectReason,
    FALLBACK_DISPOSITION_NAME,
  );
}

/** Maps a Connect contact event plus its enrichment onto the Dials schema. */
export function mapEventToDial(
  detail: ConnectContactEventDetail,
  details: ContactDetails,
): PostDialRequest {
  const datetime =
    detail.disconnectTimestamp ?? detail.initiationTimestamp ?? new Date().toISOString();
  const createdDate = (detail.initiationTimestamp ?? datetime).slice(0, 10);
  const instanceId = instanceIdFromArn(detail.instanceArn);
  const attributes = details.attributes;
  const tags = mergeTags(detail, details);

  return {
    // OutboundIQ knows this instance's campaign as `<instance-id>-outbound` —
    // number-import creates it and ani-lookup assigns against it — so dials must
    // report the same id rather than Connect's own campaign UUID. Console test
    // calls have no Connect campaign at all and still belong to it.
    campaign_id: firstNonEmpty(
      tags.campaign_id,
      instanceId ? outboundCampaignId(instanceId) : undefined,
    ),
    campaign_name: firstNonEmpty(attributes.campaign_name, tags.campaign_name),
    agent_name: tail(detail.agentInfo?.agentArn),
    from_number: resolveFromNumber(detail, details).number,
    disposition_name: resolveDisposition(detail, details),
    to_number: firstNonEmpty(details.customerNumber, tags.to_number),
    datetime,
    call_direction: DIRECTION_MAP[detail.initiationMethod ?? ""] ?? "Outbound",
    zip: firstNonEmpty(attributes.prospect_zip, tags.zip),
    sys_created_date_original: createdDate,
    total_dial_attempts: firstNonEmpty(attributes.total_dial_attempts, tags.total_dial_attempts),
    skill_name: tail(detail.queueInfo?.queueArn),
    lead_source: firstNonEmpty(attributes.lead_source, tags.lead_source),
    dial_id: detail.contactId,
  };
}

/**
 * EventBridge handler for Amazon Connect Contact Events. On a DISCONNECTED
 * event it enriches the contact via the Connect API, maps it to a Dials record
 * and enqueues it on the post-call SQS queue for the reporting Lambda.
 */
export async function handler(event: ContactEvent): Promise<void> {
  const detail = event.detail;
  const log = new Logger({ handler: HANDLER, request_id: detail?.contactId });

  if (detail?.eventType !== "DISCONNECTED") {
    log.debug("ignoring non-disconnect contact event", { eventType: detail?.eventType });
    return;
  }

  // The EventBridge rule matches every disconnect on the instance, so inbound
  // and transferred contacts arrive here too. They are not dials; drop them
  // quietly rather than reporting or warning about them.
  if (!isReportableDial(detail)) {
    log.debug("ignoring contact that is not an outbound dial", {
      initiation_method: detail.initiationMethod,
      channel: detail.channel,
    });
    return;
  }

  const queueUrl = process.env.POST_CALL_QUEUE_URL;
  if (!queueUrl) {
    throw new Error("POST_CALL_QUEUE_URL environment variable is not set");
  }

  const instanceId = instanceIdFromArn(detail.instanceArn);
  if (!instanceId) {
    emitMetric("DispositionSkippedIncomplete", 1, "Count", DIMENSIONS);
    log.warning("skipping disposition with no resolvable Connect instance", {
      dial_id: detail.contactId,
      instance_arn: detail.instanceArn,
    });
    return;
  }

  const details = await enrich(instanceId, detail, log);
  const dial = mapEventToDial(detail, details);

  const missingFields = REQUIRED_DIAL_FIELDS.filter((field) => !dial[field]);
  if (missingFields.length > 0) {
    emitMetric("DispositionSkippedIncomplete", 1, "Count", DIMENSIONS);
    log.warning("skipping disposition with missing required fields", {
      dial_id: dial.dial_id,
      missing_fields: missingFields.join(","),
    });
    return;
  }

  const fromNumber = resolveFromNumber(detail, details);
  if (fromNumber.source !== "assigned-ani") {
    emitMetric("FromNumberFallback", 1, "Count", DIMENSIONS);
    // The three extra fields are what make this line diagnosable on its own:
    // together they separate a contact that never ran the whisper flow from one
    // whose ani-lookup ran and found nothing, without a second log query.
    log.info("reported from_number is not the ANI recorded by ani-lookup", {
      dial_id: dial.dial_id,
      from_number: dial.from_number,
      from_number_source: fromNumber.source,
      assigned_ani: details.attributes[ASSIGNED_ANI_ATTRIBUTE] ?? "absent",
      ani_status: details.attributes[ASSIGNED_ANI_STATUS_ATTRIBUTE] ?? "absent",
    });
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

/**
 * Enrichment is the only source of phone numbers, so a failure must not be
 * swallowed: rethrowing lets the EventBridge target retry and then dead-letter
 * the event instead of silently dropping a dial. It also covers the brief
 * window where a just-disconnected contact is not yet readable.
 */
async function enrich(
  instanceId: string,
  detail: ConnectContactEventDetail,
  log: Logger,
): Promise<ContactDetails> {
  try {
    return await fetchContactDetails(
      {
        instanceId,
        contactId: detail.contactId,
        initialContactId: detail.initialContactId ?? detail.contactId,
      },
      log,
    );
  } catch (error) {
    emitMetric("ContactLookupFailed", 1, "Count", DIMENSIONS);
    log.error("failed to describe contact", {
      dial_id: detail.contactId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
