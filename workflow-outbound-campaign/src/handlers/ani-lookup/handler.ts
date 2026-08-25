import { assignAni } from "../../common/outboundiqClient";
import { instanceIdFromArn } from "../../common/arns";
import { outboundCampaignId } from "../../common/campaignIds";
import { recordAssignedAni } from "../../common/connectContact";
import { resolvePhoneNumberArn } from "../../common/connectPhoneNumbers";
import { ApiTimeoutError, AuthenticationError, MalformedResponseError } from "../../common/errors";
import { Logger } from "../../common/logger";
import { emitMetric, standardDimensions } from "../../common/metrics";

const HANDLER = "ani-lookup";
const DIMENSIONS = standardDimensions(HANDLER);

/**
 * The part of a flow invoke this handler reads.
 *
 * The whisper flow delivers a full `ConnectContactFlowEvent`. A campaign flow
 * invokes this same Lambda to choose the number for a dial that has not been
 * placed yet, so there may be no contact at all: every field below is optional
 * and the prospect number is taken from the invoke's `Parameters` first.
 */
export interface AniLookupEvent {
  Details?: {
    Parameters?: Record<string, string> | null;
    ContactData?: {
      Attributes?: Record<string, string> | null;
      ContactId?: string;
      InitialContactId?: string | null;
      CustomerEndpoint?: { Address?: string | null } | null;
      InstanceARN?: string | null;
    };
  };
}

/**
 * Response returned to the Amazon Connect flow. Connect requires a flat map of
 * string values.
 *
 * The whisper flow reads `outbound_ani` to set the outbound caller ID. A
 * campaign flow's dial request cannot use E.164 — its `SourceEndpoint` takes a
 * `CONNECT_PHONENUMBER_ARN` — so `outbound_ani_arn` carries the same number in
 * that form. An empty value on either makes Connect place the call with the
 * number configured on the queue or campaign, which is the fallback. `status`
 * is carried for flow logs and future branching; neither flow reads it today.
 */
export interface AniLookupResult {
  outbound_ani: string;
  outbound_ani_arn: string;
  status: "assigned" | "fallback";
}

/** Empty values: Connect places the call with its configured number. */
function fallback(): AniLookupResult {
  return { outbound_ani: "", outbound_ani_arn: "", status: "fallback" };
}

function readAttribute(event: AniLookupEvent, key: string): string | undefined {
  const params = event.Details?.Parameters ?? {};
  const attrs = event.Details?.ContactData?.Attributes ?? {};
  const value = params[key] ?? attrs[key];
  return value ? String(value) : undefined;
}

/**
 * The instance id, from the contact's ARN when there is a contact and from the
 * environment otherwise. This drives more than the ARN lookup:
 * `outboundCampaignId` derives the OutboundIQ campaign name from it, which is
 * how an assignment is attributed.
 */
function resolveInstanceId(instanceArn: string | null | undefined): string | undefined {
  const fromArn = instanceIdFromArn(instanceArn ?? undefined);
  if (fromArn) {
    return fromArn;
  }
  return process.env.CONNECT_INSTANCE_ID?.trim() || undefined;
}

/**
 * Amazon Connect flow-invoke handler. Looks up the preferred outbound ANI for
 * the prospect via OutboundIQ and returns it, in both E.164 and ARN form, to
 * whichever flow asked: the whisper flow for an agent-initiated call, or a
 * campaign flow for a campaign dial. On any API failure it returns empty values
 * with a `fallback` status, which makes Connect place the call with the number
 * configured on the queue or campaign.
 */
export async function handler(event: AniLookupEvent): Promise<AniLookupResult> {
  const contactData = event.Details?.ContactData;
  const contactId = contactData?.ContactId;
  const log = new Logger({ handler: HANDLER, request_id: contactId });
  const started = Date.now();
  log.info("ani-lookup invoked");

  const prospectPhone =
    readAttribute(event, "prospect_phone") ?? contactData?.CustomerEndpoint?.Address ?? "";
  const prospectZip = readAttribute(event, "prospect_zip");

  if (!prospectPhone) {
    log.error("no prospect phone number available on the invoke");
    emitMetric("MalformedResponse", 1, "Count", DIMENSIONS);
    return fallback();
  }

  const instanceId = resolveInstanceId(contactData?.InstanceARN);
  if (!instanceId) {
    log.warning("no Connect instance id available; using API key default campaign");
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
      const outboundAniArn = instanceId
        ? await resolvePhoneNumberArn(instanceId, result.ani, log)
        : "";
      const initialContactId = contactData?.InitialContactId ?? contactId;
      if (instanceId && initialContactId) {
        await persistAssignedAni(instanceId, initialContactId, result.ani, log);
      }
      // Logged after the attribute write so elapsed_ms covers everything the
      // flow waits for, which is what the duration alarm measures.
      log.info("ani assigned", { elapsed_ms: Date.now() - started });
      return { outbound_ani: result.ani, outbound_ani_arn: outboundAniArn, status: "assigned" };
    }

    log.warning("no ani assigned by outboundiq", { message: result.message });
    emitMetric("NoAniAvailable", 1, "Count", DIMENSIONS);
    return fallback();
  } catch (error) {
    recordFailure(error, log);
    return fallback();
  }
}

/**
 * Stores the assigned ANI on the contact so the post-call handler can report the
 * number that was actually presented — Connect contact events carry no phone
 * numbers, and the contact's `SystemEndpoint` is only the queue's configured
 * caller ID, which this flow overrides per contact.
 *
 * Only called when there is a contact to write to. A campaign flow chooses the
 * number before the dial exists, so there is nothing to attach the attribute
 * to and post-call reports that dial from its `SystemEndpoint` instead.
 *
 * Best-effort by design: this handler runs inside Connect's 8s flow-invoke
 * limit, so a slow or failing write must cost the call nothing. Losing the
 * attribute costs post-call one fallback, not a dropped dial.
 */
async function persistAssignedAni(
  instanceId: string,
  initialContactId: string,
  ani: string,
  log: Logger,
): Promise<void> {
  try {
    await recordAssignedAni(instanceId, initialContactId, ani, "assigned");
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
