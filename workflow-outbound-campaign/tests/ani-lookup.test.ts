import type { ConnectContactFlowEvent } from "aws-lambda";
import { handler } from "../src/handlers/ani-lookup/handler";
import * as client from "../src/common/outboundiqClient";
import { ApiTimeoutError } from "../src/common/errors";

jest.mock("../src/common/outboundiqClient");
const mockedClient = client as jest.Mocked<typeof client>;

function makeEvent(
  attributes: Record<string, string> = {},
  parameters: Record<string, string> = {},
  customerAddress?: string,
  instanceArn: string | null = "arn:aws:connect:us-east-1:111111111111:instance/abc",
): ConnectContactFlowEvent {
  return {
    Name: "ContactFlowEvent",
    Details: {
      ContactData: {
        Attributes: attributes,
        Channel: "VOICE",
        ContactId: "contact-123",
        CustomerEndpoint: customerAddress
          ? { Address: customerAddress, Type: "TELEPHONE_NUMBER" }
          : null,
        InitialContactId: "contact-123",
        InitiationMethod: "OUTBOUND",
        InstanceARN: instanceArn,
        MediaStreams: { Customer: { Audio: null } },
        PreviousContactId: "contact-123",
        Queue: null,
        SystemEndpoint: null,
      },
      Parameters: parameters,
    },
  } as unknown as ConnectContactFlowEvent;
}

describe("ani-lookup handler", () => {
  it("returns the assigned ANI with status assigned", async () => {
    mockedClient.assignAni.mockResolvedValue({ success: true, ani: "+12345678901" });

    const result = await handler(
      makeEvent({ prospect_phone: "5559876543", prospect_zip: "90210" }),
    );

    expect(result).toEqual({ outbound_ani: "+12345678901", status: "assigned" });
    expect(mockedClient.assignAni).toHaveBeenCalledWith(
      expect.objectContaining({
        prospectPhone: "5559876543",
        prospectZip: "90210",
        dialerCampaign: "abc-outbound",
        realTime: true,
        e164: true,
      }),
    );
  });

  it("derives the dialer campaign as <instance-id>-outbound from the InstanceARN", async () => {
    mockedClient.assignAni.mockResolvedValue({ success: true, ani: "111" });

    await handler(
      makeEvent(
        { prospect_phone: "5559876543" },
        {},
        undefined,
        "arn:aws:connect:us-east-1:111111111111:instance/inst-999",
      ),
    );

    expect(mockedClient.assignAni).toHaveBeenCalledWith(
      expect.objectContaining({ dialerCampaign: "inst-999-outbound" }),
    );
  });

  it("omits the dialer campaign when the InstanceARN is missing or malformed", async () => {
    mockedClient.assignAni.mockResolvedValue({ success: true, ani: "111" });

    await handler(makeEvent({ prospect_phone: "5559876543" }, {}, undefined, null));

    expect(mockedClient.assignAni).toHaveBeenCalledWith(
      expect.objectContaining({ dialerCampaign: undefined }),
    );
  });

  it("falls back to the customer endpoint when no attribute phone is present", async () => {
    mockedClient.assignAni.mockResolvedValue({ success: true, ani: "111" });

    await handler(makeEvent({}, {}, "5551112222"));

    expect(mockedClient.assignAni).toHaveBeenCalledWith(
      expect.objectContaining({ prospectPhone: "5551112222" }),
    );
  });

  it("returns fallback status when OutboundIQ assigns no ANI", async () => {
    mockedClient.assignAni.mockResolvedValue({ success: false, message: "No available ANI found" });

    const result = await handler(makeEvent({ prospect_phone: "5559876543" }));

    expect(result).toEqual({ outbound_ani: "", status: "fallback" });
  });

  it("returns fallback status on API timeout (so the flow uses the default ANI)", async () => {
    mockedClient.assignAni.mockRejectedValue(new ApiTimeoutError(3000, "/assignment"));

    const result = await handler(makeEvent({ prospect_phone: "5559876543" }));

    expect(result).toEqual({ outbound_ani: "", status: "fallback" });
  });

  it("returns fallback status when no prospect phone is available", async () => {
    const result = await handler(makeEvent());

    expect(result).toEqual({ outbound_ani: "", status: "fallback" });
    expect(mockedClient.assignAni).not.toHaveBeenCalled();
  });
});
