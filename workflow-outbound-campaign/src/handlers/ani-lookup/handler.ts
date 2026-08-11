import type { ConnectContactFlowEvent } from "aws-lambda";
import { assignAni } from "../../common/outboundiqClient";
import { instanceIdFromArn } from "../../common/arns";
import { outboundCampaignId } from "../../common/campaignIds";
import { recordAssignedAni } from "../../common/connectContact";
import { ApiTimeoutError, AuthenticationError, MalformedResponseError } from "../../common/errors";
import { Logger } from "../../common/logger";
import { emitMetric, standardDimensions } from "../../common/metrics";

const HANDLER = "ani-lookup";
const DIMENSIONS = standardDimensions(HANDLER);

/**
 * Response returned to the Amazon Connect contact flow. Connect requires a flat
 * map of string values. The flow reads `outbound_ani` to set the outbound
 * caller ID; an empty value makes Connect use the queue's configured caller ID,
 * which is the fallback. `status` is carried for flow logs and future branching
 * — the whisper flow does not read it today.
 */
export interface AniLookupResult {
  outbound_ani: string;
  status: "assigned" | "fallback";
}

function readAttribute(event: ConnectContactFlowEvent, key: string): string | undefined {
  const params = event.Details.Parameters ?? {};
  const attrs = event.Details.ContactData.Attributes ?? {};
  const value = params[key] ?? attrs[key];
  return value ? String(value) : undefined;
}

/**
 * Amazon Connect flow-invoke handler. Looks up the preferred outbound ANI for
 * the prospect via OutboundIQ and returns it to the whisper flow. On any API
 * failure it returns an empty ANI with a `fallback` status, which makes Connect
 * place the call with the queue's configured outbound caller ID.
 */
export async function handler(event: ConnectContactFlowEvent): Promise<AniLookupResult> {
  const contactId = event.Details.ContactData.ContactId;
  const log = new Logger({ handler: HANDLER, request_id: contactId });
  const started = Date.now();
  log.info("ani-lookup invoked");

  const prospectPhone =
    readAttribute(event, "prospect_phone") ??
    event.Details.ContactData.CustomerEndpoint?.Address ??
    "";
  const prospectZip = readAttribute(event, "prospect_zip");

  if (!prospectPhone) {
    log.error("no prospect phone number available on contact");
    emitMetric("MalformedResponse", 1, "Count", DIMENSIONS);
    return { outbound_ani: "", status: "fallback" };
  }

  const instanceId = instanceIdFromArn(event.Details.ContactData.InstanceARN);
  if (!instanceId) {
    log.warning("no Connect instance id on contact; using API key default campaign");
  }
  const dialerCampaign = instanceId ? outboundCampaignId(instanceId) : undefined;

  try {
    const result = await assignAni({
      prospectPhone,
      prospectZip,
      dialerCampaign,
      realTime: true,
      e164: true,
    });

    if (result.success && result.ani) {
      emitMetric("AniAssignedSuccess", 1, "Count", DIMENSIONS);
      if (instanceId) {
        await persistAssignedAni(instanceId, event, result.ani, log);
      }
      // Logged after the attribute write so elapsed_ms covers everything the
      // flow waits for, which is what the duration alarm measures.
      log.info("ani assigned", { elapsed_ms: Date.now() - started });
      return { outbound_ani: result.ani, status: "assigned" };
    }

    log.warning("no ani assigned by outboundiq", { message: result.message });
    emitMetric("NoAniAvailable", 1, "Count", DIMENSIONS);
    return { outbound_ani: "", status: "fallback" };
  } catch (error) {
    recordFailure(error, log);
    return { outbound_ani: "", status: "fallback" };
  }
}

/**
 * Stores the assigned ANI on the contact so the post-call handler can report the
 * number that was actually presented — Connect contact events carry no phone
 * numbers, and the contact's `SystemEndpoint` is only the queue's configured
 * caller ID, which this flow overrides per contact.
 *
 * Best-effort by design: this handler runs inside Connect's 8s flow-invoke
 * limit, so a slow or failing write must cost the call nothing. Losing the
 * attribute costs post-call one fallback, not a dropped dial.
 */
async function persistAssignedAni(
  instanceId: string,
  event: ConnectContactFlowEvent,
  ani: string,
  log: Logger,
): Promise<void> {
  const contactData = event.Details.ContactData;
  try {
    await recordAssignedAni(
      instanceId,
      contactData.InitialContactId ?? contactData.ContactId,
      ani,
      "assigned",
    );
  } catch (error) {
    emitMetric("AttributeWriteFailed", 1, "Count", DIMENSIONS);
    log.warning("could not record assigned ani on the contact", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function recordFailure(error: unknown, log: Logger): void {
  if (error instanceof ApiTimeoutError) {
    log.error("outboundiq timeout", { error: error.message });
    emitMetric("ApiTimeout", 1, "Count", DIMENSIONS);
  } else if (error instanceof AuthenticationError) {
    log.error("outboundiq auth failure", { error: error.message });
    emitMetric("AuthFailure", 1, "Count", DIMENSIONS);
  } else if (error instanceof MalformedResponseError) {
    log.error("outboundiq malformed response", { error: error.message });
    emitMetric("MalformedResponse", 1, "Count", DIMENSIONS);
  } else {
    log.error("outboundiq request failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    emitMetric("ApiError", 1, "Count", DIMENSIONS);
  }
}
