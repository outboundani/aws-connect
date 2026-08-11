/**
 * Canonical OutboundIQ disposition registry shared across the workflow handlers.
 * OutboundIQ requires a dispo to exist before `POST /dials` will accept it, and
 * the Dials API matches on `disposition_name` (unlike campaigns, which match on
 * `campaign_id`). So `name` here MUST be exactly what the post-call handler's
 * `resolveDisposition` emits, and this file is the single place both sides agree
 * on it: number-import upserts these, post-call resolves against these.
 *
 * This file is duplicated verbatim in each self-contained workflow component; a
 * drift-guard test fails if the copies ever differ.
 *
 * Amazon Connect has no API that enumerates dispositions — AWS documents them as
 * "a pre-defined list that you provide" — so the system-assigned half is
 * hardcoded from the Contact Trace Record data model:
 * https://docs.aws.amazon.com/connect/latest/adminguide/ctr-data-model.html
 */

/** An OutboundIQ dispo (`POST`/`PUT /custom/dispos`). */
export interface ConnectDisposition {
  /** Our internal identifier. Free-form: OutboundIQ matches dials by `name`. */
  id: string;
  /** MUST match what `resolveDisposition` emits, i.e. the raw Connect value. */
  name: string;
  /** Whether the disposition is assigned by the system or entered by an agent. */
  type: "System" | "Agent";
  /** Whether the disposition represents contact with the prospect. */
  contact: boolean;
  /** Whether the disposition represents a (partial) business success. */
  success: boolean;
}

/**
 * `AnsweringMachineDetectionStatus` values that say nothing the disconnect reason
 * does not already tell us, so `resolveDisposition` falls through past them.
 * Anything NOT listed here is a more precise disposition than the disconnect
 * reason (voicemail, fax, SIT tones, unanswered) and so must be registered below.
 *
 * `ERROR` is a legacy value present in the SDK enum but absent from current AWS
 * docs. It is filtered rather than registered because "ERROR" is a meaningless
 * label in a dialer report — the disconnect reason is always more useful. Note
 * this is distinct from `AMD_ERROR`, which is informative and registered.
 */
export const UNINFORMATIVE_AMD_STATUSES = [
  "ANSWERED",
  "HUMAN_ANSWERED",
  "UNDETECTED",
  "AMD_NOT_APPLICABLE",
  "AMD_UNRESOLVED",
  "ERROR",
];

/**
 * Reported when Connect gives us no disconnect reason at all. Not a Connect
 * value — it is ours — but it still has to be registered or those dials arrive
 * with a `disposition_name` OutboundIQ has no record of.
 */
export const FALLBACK_DISPOSITION_NAME = "COMPLETED";

function systemDisposition(name: string, contact: boolean): ConnectDisposition {
  return {
    id: `connect-${name.toLowerCase().replace(/_/g, "-")}`,
    name,
    type: "System",
    // Every system disposition is `success: false`: a machine cannot know whether
    // a call succeeded commercially, so `success` stays reserved for the agent
    // dispositions we do not register yet.
    success: false,
    contact,
  };
}

/**
 * Every `disposition_name` the post-call handler can report, and nothing else.
 * `contact: true` only where a human was demonstrably on the line — a voicemail
 * we reached is not contact with the prospect.
 */
export const SYSTEM_DISPOSITIONS: readonly ConnectDisposition[] = [
  // Answering-machine detection, informative values only.
  systemDisposition("VOICEMAIL_BEEP", false),
  systemDisposition("VOICEMAIL_NO_BEEP", false),
  systemDisposition("AMD_UNANSWERED", false),
  systemDisposition("AMD_UNRESOLVED_SILENCE", false),
  systemDisposition("SIT_TONE_BUSY", false),
  systemDisposition("SIT_TONE_INVALID_NUMBER", false),
  systemDisposition("SIT_TONE_DETECTED", false),
  systemDisposition("FAX_MACHINE_DETECTED", false),
  systemDisposition("AMD_ERROR", false),

  // Voice DisconnectReason. Only voice contacts are reportable dials, so the
  // chat/task/email reasons are unreachable and deliberately absent.
  systemDisposition("CUSTOMER_DISCONNECT", true),
  systemDisposition("AGENT_DISCONNECT", true),
  systemDisposition("THIRD_PARTY_DISCONNECT", true),
  systemDisposition("BARGED", true),
  systemDisposition("CONTACT_FLOW_DISCONNECT", false),
  systemDisposition("OTHER", false),
  systemDisposition("TELECOM_BUSY", false),
  systemDisposition("TELECOM_NUMBER_INVALID", false),
  systemDisposition("TELECOM_POTENTIAL_BLOCKING", false),
  systemDisposition("TELECOM_UNANSWERED", false),
  systemDisposition("TELECOM_TIMEOUT", false),
  systemDisposition("TELECOM_ORIGINATOR_CANCEL", false),
  systemDisposition("TELECOM_PROBLEM", false),
  systemDisposition("CUSTOMER_NEVER_ARRIVED", false),

  // Outbound-campaign DisconnectReason.
  systemDisposition("EXPIRED", false),
  systemDisposition("OUTBOUND_DESTINATION_ENDPOINT_ERROR", false),
  systemDisposition("OUTBOUND_RESOURCE_ERROR", false),
  systemDisposition("OUTBOUND_ATTEMPT_FAILED", false),
  systemDisposition("OUTBOUND_PREVIEW_DISCARDED", false),
  // AWS spells this without the "O" on the contact-events page and with it in
  // the CTR data model. Both are registered so neither can arrive unmatched.
  systemDisposition("OUTBUND_PREVIEW_DISCARDED", false),

  // A voice contact that reached DISCONNECTED with no failure reason had media
  // established, so this counts as contact.
  systemDisposition(FALLBACK_DISPOSITION_NAME, true),
];
