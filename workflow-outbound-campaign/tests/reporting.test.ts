import type { SQSEvent, SQSRecord } from "aws-lambda";
import { handler } from "../src/handlers/reporting/handler";
import * as client from "../src/common/outboundiqClient";
import { ApiRequestError } from "../src/common/errors";
import type { PostDialRequest } from "../src/common/types";

jest.mock("../src/common/outboundiqClient");
const mockedClient = client as jest.Mocked<typeof client>;

const validDial: PostDialRequest = {
  campaign_id: "abc-123",
  campaign_name: "Q2",
  agent_name: "Jane",
  from_number: "5551234567",
  disposition_name: "Sale",
  to_number: "5559876543",
  datetime: "2026-04-10 14:32:15",
  call_direction: "Outbound",
  zip: "90210",
  sys_created_date_original: "2026-04-01",
  total_dial_attempts: 3,
  skill_name: "Sales",
  lead_source: "facebook-ads",
  dial_id: "550e8400",
};

function record(id: string, body: unknown): SQSRecord {
  return {
    messageId: id,
    receiptHandle: "rh",
    body: typeof body === "string" ? body : JSON.stringify(body),
    attributes: {} as SQSRecord["attributes"],
    messageAttributes: {},
    md5OfBody: "",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:us-east-1:111:post-call",
    awsRegion: "us-east-1",
  };
}

function event(records: SQSRecord[]): SQSEvent {
  return { Records: records };
}

describe("reporting handler", () => {
  it("reports all records and returns no failures", async () => {
    mockedClient.postDial.mockResolvedValue({ message: "dial queued" });

    const result = await handler(event([record("1", validDial), record("2", validDial)]));

    expect(mockedClient.postDial).toHaveBeenCalledTimes(2);
    expect(result.batchItemFailures).toHaveLength(0);
  });

  it("returns only the failed record in batchItemFailures for retry", async () => {
    mockedClient.postDial
      .mockResolvedValueOnce({ message: "dial queued" })
      .mockRejectedValueOnce(new ApiRequestError(500, "/dials"));

    const result = await handler(event([record("ok", validDial), record("bad", validDial)]));

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "bad" }]);
  });

  it("drops schema-invalid records without failing the batch", async () => {
    const result = await handler(event([record("malformed", { not: "a dial" })]));

    expect(mockedClient.postDial).not.toHaveBeenCalled();
    expect(result.batchItemFailures).toHaveLength(0);
  });

  it("drops records with unparseable JSON bodies instead of retrying them", async () => {
    const result = await handler(event([record("bad-json", "{ not valid json")]));

    expect(mockedClient.postDial).not.toHaveBeenCalled();
    expect(result.batchItemFailures).toHaveLength(0);
  });
});
