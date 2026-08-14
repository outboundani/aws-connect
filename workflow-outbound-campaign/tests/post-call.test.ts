import { mockClient } from "aws-sdk-client-mock";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  ConnectClient,
  DescribeContactCommand,
  DescribeInstanceCommand,
  DescribeQueueCommand,
  DescribeUserCommand,
  GetContactAttributesCommand,
  type Contact,
} from "@aws-sdk/client-connect";
import {
  handler,
  isReportableDial,
  mapEventToDial,
  resolveDisposition,
  resolveFromNumber,
  type ContactEvent,
  type ConnectContactEventDetail,
  type DialNames,
} from "../src/handlers/post-call/handler";
import { resetNameCache, type ContactDetails } from "../src/common/connectContact";

const sqsMock = mockClient(SQSClient);
const connectMock = mockClient(ConnectClient);

const INSTANCE_ARN = "arn:aws:connect:us-east-1:111111111111:instance/abc";
const INSTANCE_ALIAS = "acme-dev";
// What number-import registered the campaign as, and so what OutboundIQ matches
// a dial on. Spelled out rather than derived so the test fails if the suffix
// changes on only one side.
const CAMPAIGN_NAME = "acme-dev Outbound";
const QUEUE_ARN = "arn:aws:connect:us-east-1:111:instance/abc/queue/q-1";
const AGENT_ARN = "arn:aws:connect:us-east-1:111:instance/abc/agent/a-1";

function makeEvent(detail: Partial<ConnectContactEventDetail>): ContactEvent {
  return {
    version: "0",
    id: "evt-1",
    "detail-type": "Amazon Connect Contact Event",
    source: "aws.connect",
    account: "111111111111",
    time: "2026-04-10T14:32:15Z",
    region: "us-east-1",
    resources: [],
    detail: {
      eventType: "DISCONNECTED",
      contactId: "contact-123",
      instanceArn: INSTANCE_ARN,
      ...detail,
    },
  } as ContactEvent;
}

function makeDetails(details: Partial<ContactDetails> = {}): ContactDetails {
  return { tags: {}, attributes: {}, ...details };
}

/** Labels as `resolveNames` would hand them to the mapper. */
function makeNames(names: Partial<DialNames> = {}): DialNames {
  return { instanceAlias: INSTANCE_ALIAS, queueName: "", agentName: "", ...names };
}

/** Stubs the two Connect reads the handler performs during enrichment. */
function stubContact(contact: Contact, attributes: Record<string, string> = {}): void {
  connectMock.on(DescribeContactCommand).resolves({ Contact: contact });
  connectMock.on(GetContactAttributesCommand).resolves({ Attributes: attributes });
}

interface EmfLine {
  _aws?: { CloudWatchMetrics: { Metrics: { Name: string }[] }[] };
}

/** Names of the EMF metrics the handler emitted on stdout while `run` ran. */
async function metricsFrom(run: () => Promise<void>): Promise<string[]> {
  const stdout = jest.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await run();
    const names: string[] = [];
    for (const [line] of stdout.mock.calls) {
      const parsed = JSON.parse(String(line)) as EmfLine;
      for (const group of parsed._aws?.CloudWatchMetrics ?? []) {
        names.push(...group.Metrics.map((metric) => metric.Name));
      }
    }
    return names;
  } finally {
    stdout.mockRestore();
  }
}

/** The structured log line carrying `message` that the handler wrote while `run` ran. */
async function logLineFrom(
  run: () => Promise<void>,
  message: string,
): Promise<Record<string, unknown> | undefined> {
  const stdout = jest.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await run();
    return stdout.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find((entry) => entry.message === message);
  } finally {
    stdout.mockRestore();
  }
}

const FALLBACK_MESSAGE = "reported from_number is not the ANI recorded by ani-lookup";

const CAMPAIGN_CONTACT: Contact = {
  CustomerEndpoint: { Address: "+15619876543", Type: "TELEPHONE_NUMBER" },
  SystemEndpoint: { Address: "+15615550000", Type: "TELEPHONE_NUMBER" },
  Campaign: { CampaignId: "connect-campaign-uuid" },
  DisconnectReason: "CUSTOMER_DISCONNECT",
};

beforeEach(() => {
  sqsMock.reset();
  connectMock.reset();
  // Resolved names are cached for the lifetime of the execution environment,
  // which in Jest is the whole file, so a stale entry would mask the lookups.
  resetNameCache();
  sqsMock.on(SendMessageCommand).resolves({ MessageId: "m-1" });
  connectMock.on(DescribeInstanceCommand).resolves({ Instance: { InstanceAlias: INSTANCE_ALIAS } });
  connectMock.on(DescribeQueueCommand).resolves({ Queue: { Name: "Sales" } });
  connectMock.on(DescribeUserCommand).resolves({ User: { Username: "jdoe" } });
  stubContact(CAMPAIGN_CONTACT, { outbound_ani: "+15615551234" });
  process.env.POST_CALL_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/111111111111/post-call";
});

describe("isReportableDial", () => {
  it.each(["OUTBOUND", "API", "EXTERNAL_OUTBOUND"])("accepts %s contacts", (initiationMethod) => {
    expect(isReportableDial({ eventType: "DISCONNECTED", contactId: "c", initiationMethod })).toBe(
      true,
    );
  });

  it.each(["INBOUND", "TRANSFER", "QUEUE_TRANSFER", "CALLBACK", "MONITOR"])(
    "rejects %s contacts",
    (initiationMethod) => {
      expect(
        isReportableDial({ eventType: "DISCONNECTED", contactId: "c", initiationMethod }),
      ).toBe(false);
    },
  );

  it("rejects non-voice channels", () => {
    expect(
      isReportableDial({
        eventType: "DISCONNECTED",
        contactId: "c",
        initiationMethod: "OUTBOUND",
        channel: "CHAT",
      }),
    ).toBe(false);
  });

  it("accepts a contact with no initiation method so new Connect values are not dropped", () => {
    expect(isReportableDial({ eventType: "DISCONNECTED", contactId: "c" })).toBe(true);
  });
});

describe("resolveDisposition", () => {
  const detail: ConnectContactEventDetail = {
    eventType: "DISCONNECTED",
    contactId: "c",
    disconnectReason: "CUSTOMER_DISCONNECT",
  };

  it("prefers answering-machine detection over the disconnect reason", () => {
    const details = makeDetails({ answeringMachineDetectionStatus: "VOICEMAIL_BEEP" });
    expect(resolveDisposition(detail, details)).toBe("VOICEMAIL_BEEP");
  });

  it("ignores answering-machine statuses that add nothing", () => {
    const details = makeDetails({ answeringMachineDetectionStatus: "HUMAN_ANSWERED" });
    expect(resolveDisposition(detail, details)).toBe("CUSTOMER_DISCONNECT");
  });

  // The bare legacy ERROR value would otherwise be reported as a disposition
  // literally reading "ERROR"; the disconnect reason is always more useful.
  it("ignores the legacy bare ERROR status but keeps AMD_ERROR", () => {
    expect(
      resolveDisposition(detail, makeDetails({ answeringMachineDetectionStatus: "ERROR" })),
    ).toBe("CUSTOMER_DISCONNECT");
    expect(
      resolveDisposition(detail, makeDetails({ answeringMachineDetectionStatus: "AMD_ERROR" })),
    ).toBe("AMD_ERROR");
  });

  it("prefers an explicit disposition attribute over everything else", () => {
    const details = makeDetails({
      answeringMachineDetectionStatus: "VOICEMAIL_BEEP",
      attributes: { disposition: "DO_NOT_CALL" },
    });
    expect(resolveDisposition(detail, details)).toBe("DO_NOT_CALL");
  });

  it("defaults to COMPLETED when nothing is known", () => {
    expect(resolveDisposition({ eventType: "DISCONNECTED", contactId: "c" }, makeDetails())).toBe(
      "COMPLETED",
    );
  });
});

describe("resolveFromNumber", () => {
  const detail: ConnectContactEventDetail = { eventType: "DISCONNECTED", contactId: "c" };

  it("reports the recorded ANI as the assigned source", () => {
    expect(
      resolveFromNumber(
        detail,
        makeDetails({
          systemNumber: "+15615550000",
          attributes: { outbound_ani: "+15615551234" },
        }),
      ),
    ).toEqual({ number: "+15615551234", source: "assigned-ani" });
  });

  it("reports a contact tag as the tag source when no ANI was recorded", () => {
    expect(
      resolveFromNumber(
        detail,
        makeDetails({ systemNumber: "+15615550000", tags: { from_number: "+15617778888" } }),
      ),
    ).toEqual({ number: "+15617778888", source: "contact-tag" });
  });

  it("falls through a blank recorded ANI to the contact's caller ID", () => {
    expect(
      resolveFromNumber(
        detail,
        makeDetails({ systemNumber: "+15615550000", attributes: { outbound_ani: "  " } }),
      ),
    ).toEqual({ number: "+15615550000", source: "system-endpoint" });
  });

  // Unreachable through the handler, which returns at the required-fields guard
  // before it ever flags a fallback, so it is covered here directly.
  it("reports no source when the contact carries no number at all", () => {
    expect(resolveFromNumber(detail, makeDetails())).toEqual({ number: "", source: "none" });
  });
});

describe("mapEventToDial", () => {
  it("maps event and contact fields onto the Dials schema", () => {
    const dial = mapEventToDial(
      {
        eventType: "DISCONNECTED",
        contactId: "contact-123",
        instanceArn: INSTANCE_ARN,
        initiationMethod: "OUTBOUND",
        disconnectReason: "CUSTOMER_DISCONNECT",
        initiationTimestamp: "2026-04-10T14:30:00Z",
        disconnectTimestamp: "2026-04-10T14:32:15Z",
        queueInfo: { queueArn: QUEUE_ARN },
        agentInfo: { agentArn: AGENT_ARN },
      },
      makeDetails({
        customerNumber: "+15619876543",
        systemNumber: "+15615550000",
        attributes: { outbound_ani: "+15615551234", prospect_zip: "90210" },
      }),
      makeNames({ queueName: "Sales", agentName: "jdoe" }),
    );

    expect(dial).toMatchObject({
      campaign_id: "abc-outbound",
      campaign_name: CAMPAIGN_NAME,
      from_number: "+15615551234",
      to_number: "+15619876543",
      call_direction: "Outbound",
      disposition_name: "CUSTOMER_DISCONNECT",
      datetime: "2026-04-10T14:32:15Z",
      sys_created_date_original: "2026-04-10",
      zip: "90210",
      skill_name: "Sales",
      agent_name: "jdoe",
      dial_id: "contact-123",
    });
  });

  // The bug this guards: OutboundIQ accepts a dial whose campaign_name matches
  // no campaign and then never shows it in the dashboard.
  it("never emits an empty campaign_name, even with no attributes or tags", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1", instanceArn: INSTANCE_ARN },
      makeDetails(),
      makeNames(),
    );
    expect(dial.campaign_name).toBe(CAMPAIGN_NAME);
  });

  it("prefers a campaign_name attribute over the derived name", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1", instanceArn: INSTANCE_ARN },
      makeDetails({ attributes: { campaign_name: "Spring Push" } }),
      makeNames(),
    );
    expect(dial.campaign_name).toBe("Spring Push");
  });

  it("derives campaign_id from the instance even when Connect reports no campaign", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1", instanceArn: INSTANCE_ARN },
      makeDetails(),
      makeNames(),
    );
    expect(dial.campaign_id).toBe("abc-outbound");
  });

  it("prefers the recorded ANI over the contact's caller ID", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1", instanceArn: INSTANCE_ARN },
      makeDetails({
        systemNumber: "+15615550000",
        attributes: { outbound_ani: "+15615551234" },
      }),
      makeNames(),
    );
    expect(dial.from_number).toBe("+15615551234");
  });

  it("treats a blank recorded ANI as absent rather than reporting an empty number", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1", instanceArn: INSTANCE_ARN },
      makeDetails({ systemNumber: "+15615550000", attributes: { outbound_ani: "  " } }),
      makeNames(),
    );
    expect(dial.from_number).toBe("+15615550000");
  });

  it("falls back to the contact's caller ID when no ANI was recorded", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1", instanceArn: INSTANCE_ARN },
      makeDetails({ systemNumber: "+15615550000" }),
      makeNames(),
    );
    expect(dial.from_number).toBe("+15615550000");
  });

  it("defaults missing fields", () => {
    const dial = mapEventToDial(
      { eventType: "DISCONNECTED", contactId: "c-1" },
      makeDetails(),
      makeNames(),
    );
    expect(dial.disposition_name).toBe("COMPLETED");
    expect(dial.call_direction).toBe("Outbound");
    expect(dial.from_number).toBe("");
    expect(dial.campaign_id).toBe("");
  });
});

describe("post-call handler", () => {
  it("enqueues a Dials record for a campaign dial", async () => {
    await handler(makeEvent({ initiationMethod: "OUTBOUND", campaign: { campaignId: "camp-9" } }));

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].args[0].input.MessageBody as string);
    expect(body).toMatchObject({
      dial_id: "contact-123",
      campaign_id: "abc-outbound",
      campaign_name: CAMPAIGN_NAME,
      from_number: "+15615551234",
      to_number: "+15619876543",
    });
  });

  it("reports queue and agent names rather than the ids in their ARNs", async () => {
    await handler(
      makeEvent({
        initiationMethod: "OUTBOUND",
        queueInfo: { queueArn: QUEUE_ARN },
        agentInfo: { agentArn: AGENT_ARN },
      }),
    );

    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody as string,
    ) as { skill_name: string; agent_name: string };
    expect(body).toMatchObject({ skill_name: "Sales", agent_name: "jdoe" });
  });

  // Agentless campaign dials carry no agentInfo, so there is nothing to resolve
  // and the lookup must not be attempted.
  it("leaves agent_name empty and skips the user lookup for an agentless dial", async () => {
    await handler(makeEvent({ initiationMethod: "OUTBOUND" }));

    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody as string,
    ) as { agent_name: string };
    expect(body.agent_name).toBe("");
    expect(connectMock.commandCalls(DescribeUserCommand)).toHaveLength(0);
  });

  it("falls back to the instance id when the instance has no alias", async () => {
    connectMock.on(DescribeInstanceCommand).resolves({ Instance: {} });

    await handler(makeEvent({ initiationMethod: "OUTBOUND" }));

    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody as string,
    ) as { campaign_name: string };
    expect(body.campaign_name).toBe("abc Outbound");
  });

  // A wrong campaign name is indistinguishable from a lost dial once OutboundIQ
  // has accepted it, so this failure has to reach the EventBridge retry.
  it("rethrows when the instance alias cannot be resolved", async () => {
    connectMock.on(DescribeInstanceCommand).rejects(new Error("ThrottlingException"));

    await expect(handler(makeEvent({ initiationMethod: "OUTBOUND" }))).rejects.toThrow(
      "ThrottlingException",
    );
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  // Nothing matches on skill_name, so a denied lookup is cosmetic and must not
  // cost the dial.
  it("still reports the dial with the queue id when the queue cannot be described", async () => {
    connectMock.on(DescribeQueueCommand).rejects(new Error("AccessDeniedException"));

    await handler(makeEvent({ initiationMethod: "OUTBOUND", queueInfo: { queueArn: QUEUE_ARN } }));

    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody as string,
    ) as { skill_name: string };
    expect(body.skill_name).toBe("q-1");
  });

  it("resolves each name once and reuses it across dials", async () => {
    await handler(makeEvent({ initiationMethod: "OUTBOUND", queueInfo: { queueArn: QUEUE_ARN } }));
    await handler(makeEvent({ initiationMethod: "OUTBOUND", queueInfo: { queueArn: QUEUE_ARN } }));

    expect(connectMock.commandCalls(DescribeInstanceCommand)).toHaveLength(1);
    expect(connectMock.commandCalls(DescribeQueueCommand)).toHaveLength(1);
  });

  // A denied lookup would otherwise cost a rejected API call on every dial.
  it("caches the fallback so a failing queue lookup is not retried per dial", async () => {
    connectMock.on(DescribeQueueCommand).rejects(new Error("AccessDeniedException"));

    await handler(makeEvent({ initiationMethod: "OUTBOUND", queueInfo: { queueArn: QUEUE_ARN } }));
    await handler(makeEvent({ initiationMethod: "OUTBOUND", queueInfo: { queueArn: QUEUE_ARN } }));

    expect(connectMock.commandCalls(DescribeQueueCommand)).toHaveLength(1);
  });

  it("enqueues a Dials record for an agent-initiated console test call", async () => {
    // A CCP call has no campaign and no contact-list attributes; the derived
    // campaign id and the endpoints on the contact are what make it reportable.
    stubContact(
      {
        CustomerEndpoint: { Address: "+15613334444", Type: "TELEPHONE_NUMBER" },
        SystemEndpoint: { Address: "+15615550000", Type: "TELEPHONE_NUMBER" },
        DisconnectReason: "AGENT_DISCONNECT",
      },
      {},
    );

    await handler(makeEvent({ initiationMethod: "OUTBOUND" }));

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].args[0].input.MessageBody as string);
    expect(body).toMatchObject({
      campaign_id: "abc-outbound",
      from_number: "+15615550000",
      to_number: "+15613334444",
      disposition_name: "AGENT_DISCONNECT",
    });
  });

  it("does not flag a dial whose from_number is the ANI ani-lookup recorded", async () => {
    const metrics = await metricsFrom(() => handler(makeEvent({ initiationMethod: "OUTBOUND" })));

    expect(metrics).toContain("DispositionEnqueued");
    expect(metrics).not.toContain("FromNumberFallback");
  });

  it("flags a dial that falls back to the contact's caller ID", async () => {
    stubContact(CAMPAIGN_CONTACT, {});

    const metrics = await metricsFrom(() => handler(makeEvent({ initiationMethod: "OUTBOUND" })));

    expect(metrics).toContain("FromNumberFallback");
  });

  it("flags a dial numbered from a contact tag, which is not evidence of the ANI presented", async () => {
    stubContact({ ...CAMPAIGN_CONTACT, Tags: { from_number: "+15617778888" } }, {});

    const metrics = await metricsFrom(() => handler(makeEvent({ initiationMethod: "OUTBOUND" })));

    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody as string,
    ) as { from_number: string };
    expect(body.from_number).toBe("+15617778888");
    expect(metrics).toContain("FromNumberFallback");
  });

  it("records why a dial fell back so the line needs no follow-up query", async () => {
    stubContact(CAMPAIGN_CONTACT, {});

    const line = await logLineFrom(
      () => handler(makeEvent({ initiationMethod: "OUTBOUND" })),
      FALLBACK_MESSAGE,
    );

    expect(line).toMatchObject({
      from_number: "+15615550000",
      from_number_source: "system-endpoint",
      assigned_ani: "absent",
      ani_status: "absent",
    });
  });

  it("distinguishes a failed ani-lookup from one that never ran", async () => {
    stubContact(CAMPAIGN_CONTACT, { outbound_ani_status: "fallback" });

    const line = await logLineFrom(
      () => handler(makeEvent({ initiationMethod: "OUTBOUND" })),
      FALLBACK_MESSAGE,
    );

    expect(line).toMatchObject({ from_number_source: "system-endpoint", ani_status: "fallback" });
  });

  it("names the contact tag as the source when a tag supplied the number", async () => {
    stubContact({ ...CAMPAIGN_CONTACT, Tags: { from_number: "+15617778888" } }, {});

    const line = await logLineFrom(
      () => handler(makeEvent({ initiationMethod: "OUTBOUND" })),
      FALLBACK_MESSAGE,
    );

    expect(line).toMatchObject({ from_number_source: "contact-tag" });
  });

  it("reads contact attributes against the initial contact id", async () => {
    await handler(
      makeEvent({
        initiationMethod: "OUTBOUND",
        contactId: "seg-2",
        initialContactId: "contact-1",
      }),
    );

    const describe = connectMock.commandCalls(DescribeContactCommand)[0].args[0].input;
    const attributes = connectMock.commandCalls(GetContactAttributesCommand)[0].args[0].input;
    expect(describe.ContactId).toBe("seg-2");
    expect(attributes.InitialContactId).toBe("contact-1");
  });

  it("skips and does not enqueue when no number can be resolved", async () => {
    stubContact({ DisconnectReason: "CUSTOMER_DISCONNECT" }, {});

    await handler(makeEvent({ initiationMethod: "OUTBOUND" }));

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("skips when the instance cannot be resolved from the event", async () => {
    await handler(makeEvent({ initiationMethod: "OUTBOUND", instanceArn: undefined }));

    expect(connectMock.commandCalls(DescribeContactCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("ignores inbound contacts without enriching them", async () => {
    await handler(makeEvent({ initiationMethod: "INBOUND" }));

    expect(connectMock.commandCalls(DescribeContactCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("ignores non-disconnect events", async () => {
    await handler(makeEvent({ eventType: "CONNECTED_TO_AGENT" }));
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("rethrows when the contact cannot be described so EventBridge retries", async () => {
    connectMock.on(DescribeContactCommand).rejects(new Error("ThrottlingException"));

    await expect(handler(makeEvent({ initiationMethod: "OUTBOUND" }))).rejects.toThrow(
      "ThrottlingException",
    );
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("still reports the dial when contact attributes cannot be read", async () => {
    connectMock.on(DescribeContactCommand).resolves({ Contact: CAMPAIGN_CONTACT });
    connectMock.on(GetContactAttributesCommand).rejects(new Error("AccessDeniedException"));

    await handler(makeEvent({ initiationMethod: "OUTBOUND" }));

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].args[0].input.MessageBody as string);
    expect(body.from_number).toBe("+15615550000");
  });

  it("throws when the queue URL is not configured", async () => {
    delete process.env.POST_CALL_QUEUE_URL;
    await expect(handler(makeEvent({ initiationMethod: "OUTBOUND" }))).rejects.toThrow(
      "POST_CALL_QUEUE_URL",
    );
  });
});
