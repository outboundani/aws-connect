import {
  FALLBACK_DISPOSITION_NAME,
  SYSTEM_DISPOSITIONS,
  UNINFORMATIVE_AMD_STATUSES,
} from "../src/common/dispositions";
import {
  resolveDisposition,
  type ConnectContactEventDetail,
} from "../src/handlers/post-call/handler";
import type { ContactDetails } from "../src/common/connectContact";

/**
 * OutboundIQ rejects a `POST /dials` whose disposition does not already exist,
 * and number-import only registers `SYSTEM_DISPOSITIONS`. So the set of names
 * `resolveDisposition` can emit and the set we register have to be the same set.
 * These tests fail if either side is edited without the other.
 */

/** Every `AnsweringMachineDetectionStatus` Amazon Connect documents, plus the legacy SDK values. */
const ALL_AMD_STATUSES = [
  "HUMAN_ANSWERED",
  "VOICEMAIL_BEEP",
  "VOICEMAIL_NO_BEEP",
  "AMD_UNANSWERED",
  "AMD_UNRESOLVED",
  "AMD_UNRESOLVED_SILENCE",
  "AMD_NOT_APPLICABLE",
  "SIT_TONE_BUSY",
  "SIT_TONE_INVALID_NUMBER",
  "SIT_TONE_DETECTED",
  "FAX_MACHINE_DETECTED",
  "AMD_ERROR",
  "ANSWERED",
  "UNDETECTED",
  "ERROR",
];

/** Every voice and outbound-campaign `DisconnectReason` Amazon Connect documents. */
const ALL_DISCONNECT_REASONS = [
  "CUSTOMER_DISCONNECT",
  "AGENT_DISCONNECT",
  "THIRD_PARTY_DISCONNECT",
  "BARGED",
  "CONTACT_FLOW_DISCONNECT",
  "OTHER",
  "TELECOM_BUSY",
  "TELECOM_NUMBER_INVALID",
  "TELECOM_POTENTIAL_BLOCKING",
  "TELECOM_UNANSWERED",
  "TELECOM_TIMEOUT",
  "TELECOM_ORIGINATOR_CANCEL",
  "TELECOM_PROBLEM",
  "CUSTOMER_NEVER_ARRIVED",
  "EXPIRED",
  "OUTBOUND_DESTINATION_ENDPOINT_ERROR",
  "OUTBOUND_RESOURCE_ERROR",
  "OUTBOUND_ATTEMPT_FAILED",
  "OUTBOUND_PREVIEW_DISCARDED",
  "OUTBUND_PREVIEW_DISCARDED",
];

const REGISTERED_NAMES = SYSTEM_DISPOSITIONS.map((disposition) => disposition.name);

function makeDetails(details: Partial<ContactDetails> = {}): ContactDetails {
  return { tags: {}, attributes: {}, ...details };
}

function disconnected(disconnectReason?: string): ConnectContactEventDetail {
  return { eventType: "DISCONNECTED", contactId: "c", disconnectReason };
}

describe("every disposition post-call can report is registered", () => {
  it.each(ALL_DISCONNECT_REASONS)("disconnect reason %s", (disconnectReason) => {
    const resolved = resolveDisposition(disconnected(disconnectReason), makeDetails());
    expect(REGISTERED_NAMES).toContain(resolved);
  });

  it.each(ALL_AMD_STATUSES)("answering-machine status %s", (answeringMachineDetectionStatus) => {
    const resolved = resolveDisposition(
      // A real contact always carries a disconnect reason alongside the AMD
      // status, and that is what the uninformative statuses fall through to.
      disconnected("CUSTOMER_DISCONNECT"),
      makeDetails({ answeringMachineDetectionStatus }),
    );
    expect(REGISTERED_NAMES).toContain(resolved);
  });

  it("the no-information fallback", () => {
    const resolved = resolveDisposition(disconnected(), makeDetails());
    expect(resolved).toBe(FALLBACK_DISPOSITION_NAME);
    expect(REGISTERED_NAMES).toContain(resolved);
  });
});

describe("every registered disposition is reachable", () => {
  it("no entry is registered that post-call can never emit", () => {
    const reachable = new Set<string>([FALLBACK_DISPOSITION_NAME]);
    for (const disconnectReason of ALL_DISCONNECT_REASONS) {
      reachable.add(resolveDisposition(disconnected(disconnectReason), makeDetails()));
    }
    for (const answeringMachineDetectionStatus of ALL_AMD_STATUSES) {
      reachable.add(
        resolveDisposition(disconnected(), makeDetails({ answeringMachineDetectionStatus })),
      );
    }
    expect(REGISTERED_NAMES.filter((name) => !reachable.has(name))).toEqual([]);
  });
});

describe("uninformative answering-machine statuses", () => {
  it.each(UNINFORMATIVE_AMD_STATUSES)("%s falls through to the disconnect reason", (status) => {
    expect(
      resolveDisposition(
        disconnected("TELECOM_BUSY"),
        makeDetails({ answeringMachineDetectionStatus: status }),
      ),
    ).toBe("TELECOM_BUSY");
  });
});
