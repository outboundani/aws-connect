import { mockClient } from "aws-sdk-client-mock";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  handler,
  mapEventToDial,
  type ContactEvent,
  type ConnectContactEventDetail,
} from "../src/handlers/post-call/handler";

const sqsMock = mockClient(SQSClient);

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
    detail: { eventType: "DISCONNECTED", contactId: "contact-123", ...detail },
  } as ContactEvent;
}

beforeEach(() => {
  sqsMock.reset();
  process.env.POST_CALL_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/111111111111/post-call";
});

describe("mapEventToDial", () => {
  it("maps available contact-event fields onto the Dials schema", () => {
    const dial = mapEventToDial({
      eventType: "DISCONNECTED",
      contactId: "contact-123",
      initiationMethod: "OUTBOUND",
      disconnectReason: "CUSTOMER_DISCONNECT",
      initiationTimestamp: "2026-04-10T14:30:00Z",
      disconnectTimestamp: "2026-04-10T14:32:15Z",
      queueInfo: { queueArn: "arn:aws:connect:us-east-1:111:instance/abc/queue/q-1" },
      agentInfo: { agentArn: "arn:aws:connect:us-east-1:111:instance/abc/agent/a-1" },
      campaign: { campaignId: "camp-9" },
    });

    expect(dial).toMatchObject({
      campaign_id: "camp-9",
      call_direction: "Outbound",
      disposition_name: "CUSTOMER_DISCONNECT",
      datetime: "2026-04-10T14:32:15Z",
      sys_created_date_original: "2026-04-10",
      skill_name: "q-1",
      agent_name: "a-1",
      dial_id: "contact-123",
    });
  });

  it("defaults missing fields", () => {
    const dial = mapEventToDial({ eventType: "DISCONNECTED", contactId: "c-1" });
    expect(dial.disposition_name).toBe("COMPLETED");
    expect(dial.call_direction).toBe("Outbound");
    expect(dial.from_number).toBe("");
  });
});

describe("post-call handler", () => {
  const completeTags = {
    campaign_id: "camp-9",
    from_number: "+15615551234",
    to_number: "+15619876543",
  };

  it("enqueues a Dials record on DISCONNECTED", async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: "m-1" });

    await handler(makeEvent({ initiationMethod: "OUTBOUND", tags: completeTags }));

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].args[0].input.MessageBody as string);
    expect(body.dial_id).toBe("contact-123");
  });

  it("skips and does not enqueue when required fields are missing", async () => {
    await handler(makeEvent({ initiationMethod: "OUTBOUND" }));
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("ignores non-disconnect events", async () => {
    await handler(makeEvent({ eventType: "CONNECTED_TO_AGENT" }));
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it("throws when the queue URL is not configured", async () => {
    delete process.env.POST_CALL_QUEUE_URL;
    await expect(handler(makeEvent({}))).rejects.toThrow("POST_CALL_QUEUE_URL");
  });
});
