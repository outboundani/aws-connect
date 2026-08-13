import {
  FALLBACK_DISPOSITION_NAME,
  SYSTEM_DISPOSITIONS,
  UNINFORMATIVE_AMD_STATUSES,
} from "../src/common/dispositions";
import { DispositionRequestSchema } from "../src/common/types";

describe("SYSTEM_DISPOSITIONS", () => {
  it("every entry is a valid Create Dispo payload", () => {
    for (const disposition of SYSTEM_DISPOSITIONS) {
      const parsed = DispositionRequestSchema.safeParse(disposition);
      expect(parsed.success).toBe(true);
    }
  });

  it("ids are unique", () => {
    const ids = SYSTEM_DISPOSITIONS.map((disposition) => disposition.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("names are unique", () => {
    const names = SYSTEM_DISPOSITIONS.map((disposition) => disposition.name);
    expect(new Set(names).size).toBe(names.length);
  });

  // OutboundIQ matches a dial to a dispo on `disposition_name`, and post-call
  // reports the raw Connect value, so any prettifying here breaks the link.
  it("names are the raw Connect values, not friendly labels", () => {
    for (const { name } of SYSTEM_DISPOSITIONS) {
      expect(name).toMatch(/^[A-Z0-9_]+$/);
    }
  });

  it("ids are derived from the name under the connect- namespace", () => {
    for (const { id, name } of SYSTEM_DISPOSITIONS) {
      expect(id).toBe(`connect-${name.toLowerCase().replace(/_/g, "-")}`);
    }
  });

  // `success` stays reserved for agent dispositions: a machine cannot know
  // whether a call succeeded commercially.
  it("is entirely system-assigned and never a business success", () => {
    for (const disposition of SYSTEM_DISPOSITIONS) {
      expect(disposition.type).toBe("System");
      expect(disposition.success).toBe(false);
    }
  });

  it("registers no name that resolveDisposition filters out as uninformative", () => {
    const names = SYSTEM_DISPOSITIONS.map((disposition) => disposition.name);
    for (const status of UNINFORMATIVE_AMD_STATUSES) {
      expect(names).not.toContain(status);
    }
  });

  it("registers the fallback, which is ours rather than a Connect value", () => {
    const names = SYSTEM_DISPOSITIONS.map((disposition) => disposition.name);
    expect(names).toContain(FALLBACK_DISPOSITION_NAME);
  });

  // Pinned so adding or removing a disposition is a deliberate, reviewed change:
  // an unregistered name is silently rejected by `POST /dials`.
  it("matches the expected registry", () => {
    expect(SYSTEM_DISPOSITIONS.map((disposition) => disposition.name)).toEqual([
      "VOICEMAIL_BEEP",
      "VOICEMAIL_NO_BEEP",
      "AMD_UNANSWERED",
      "AMD_UNRESOLVED_SILENCE",
      "SIT_TONE_BUSY",
      "SIT_TONE_INVALID_NUMBER",
      "SIT_TONE_DETECTED",
      "FAX_MACHINE_DETECTED",
      "AMD_ERROR",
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
      "COMPLETED",
    ]);
  });

  it("marks only the outcomes with a human on the line as contact", () => {
    const contacted = SYSTEM_DISPOSITIONS.filter((disposition) => disposition.contact).map(
      (disposition) => disposition.name,
    );
    expect(contacted).toEqual([
      "CUSTOMER_DISCONNECT",
      "AGENT_DISCONNECT",
      "THIRD_PARTY_DISCONNECT",
      "BARGED",
      "COMPLETED",
    ]);
  });
});
