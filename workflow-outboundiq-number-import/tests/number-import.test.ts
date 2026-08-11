import { mockClient } from "aws-sdk-client-mock";
import {
  ConnectClient,
  DescribeInstanceCommand,
  ListPhoneNumbersV2Command,
} from "@aws-sdk/client-connect";
import { handler, parseE164 } from "../src/handlers/number-import/handler";
import * as client from "../src/common/outboundiqClient";
import { SYSTEM_DISPOSITIONS } from "../src/common/dispositions";

jest.mock("../src/common/outboundiqClient");

const connectMock = mockClient(ConnectClient);
const mockedClient = client as jest.Mocked<typeof client>;

beforeEach(() => {
  connectMock.reset();
  connectMock.on(DescribeInstanceCommand).resolves({ Instance: { InstanceAlias: "acme" } });
  mockedClient.upsertCampaign.mockResolvedValue("created");
  mockedClient.upsertAni.mockResolvedValue("created");
  mockedClient.upsertDisposition.mockResolvedValue("created");
  process.env.CONNECT_INSTANCE_ID = "instance-abc";
});

describe("parseE164", () => {
  it("splits a US number into +1 and the subscriber digits", () => {
    expect(parseE164("+15611234567")).toEqual({ country_code: "+1", number: "5611234567" });
  });

  it("splits a UK number into +44 and the subscriber digits", () => {
    expect(parseE164("+441234567890")).toEqual({ country_code: "+44", number: "1234567890" });
  });

  it("returns undefined for unsupported regions", () => {
    expect(parseE164("+61412345678")).toBeUndefined();
  });
});

describe("number-import handler", () => {
  it("ensures the inbound and outbound campaigns before importing", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({ ListPhoneNumbersSummaryList: [] });

    const result = await handler({});

    expect(result.campaignsEnsured).toBe(2);
    expect(mockedClient.upsertCampaign).toHaveBeenNthCalledWith(1, {
      id: "instance-abc-inbound",
      name: "acme Inbound",
      type: "Inbound",
    });
    expect(mockedClient.upsertCampaign).toHaveBeenNthCalledWith(2, {
      id: "instance-abc-outbound",
      name: "acme Outbound",
      type: "Outbound",
      inbound_pool_id: "instance-abc-inbound",
    });
  });

  it("falls back to the instance id for the campaign name when there is no alias", async () => {
    connectMock.on(DescribeInstanceCommand).resolves({ Instance: {} });
    connectMock.on(ListPhoneNumbersV2Command).resolves({ ListPhoneNumbersSummaryList: [] });

    await handler({});

    expect(mockedClient.upsertCampaign).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "instance-abc Inbound" }),
    );
  });

  // OutboundIQ rejects a dial whose disposition does not already exist, so a
  // clean run has to register every one of them.
  it("registers the whole disposition registry", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({ ListPhoneNumbersSummaryList: [] });

    const result = await handler({});

    expect(mockedClient.upsertDisposition).toHaveBeenCalledTimes(SYSTEM_DISPOSITIONS.length);
    expect(result.dispositionsCreated + result.dispositionsUpdated).toBe(
      SYSTEM_DISPOSITIONS.length,
    );
    expect(mockedClient.upsertDisposition).toHaveBeenCalledWith({
      id: "connect-customer-disconnect",
      name: "CUSTOMER_DISCONNECT",
      type: "System",
      contact: true,
      success: false,
    });
  });

  it("counts created vs updated dispositions separately", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({ ListPhoneNumbersSummaryList: [] });
    mockedClient.upsertDisposition.mockResolvedValue("updated");
    mockedClient.upsertDisposition.mockResolvedValueOnce("created");

    const result = await handler({});

    expect(result.dispositionsCreated).toBe(1);
    expect(result.dispositionsUpdated).toBe(SYSTEM_DISPOSITIONS.length - 1);
  });

  it("keeps importing numbers when a disposition upsert fails, then throws", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({
      ListPhoneNumbersSummaryList: [{ PhoneNumber: "+15611234567" }],
    });
    mockedClient.upsertDisposition.mockRejectedValueOnce(new Error("dispo boom"));

    await expect(handler({})).rejects.toThrow(/completed with 1 error/i);
    // A missing dispo only breaks the dials that resolve to it, so the rest of
    // the registry and the ANI import still run.
    expect(mockedClient.upsertDisposition).toHaveBeenCalledTimes(SYSTEM_DISPOSITIONS.length);
    expect(mockedClient.upsertAni).toHaveBeenCalledTimes(1);
  });

  it("upserts each supported number against the inbound campaign id and paginates", async () => {
    connectMock
      .on(ListPhoneNumbersV2Command)
      .resolvesOnce({
        ListPhoneNumbersSummaryList: [{ PhoneNumber: "+15611234567" }],
        NextToken: "page2",
      })
      .resolvesOnce({
        ListPhoneNumbersSummaryList: [{ PhoneNumber: "+441234567890" }],
      });

    const result = await handler({});

    expect(result).toMatchObject({ fetched: 2, created: 2, updated: 0, skipped: 0, errors: 0 });
    expect(mockedClient.upsertAni).toHaveBeenCalledWith({
      country_code: "+1",
      number: "5611234567",
      inbound_group_id: "instance-abc-inbound",
    });
    expect(connectMock.commandCalls(ListPhoneNumbersV2Command)).toHaveLength(2);
  });

  it("counts created vs updated based on the upsert outcome", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({
      ListPhoneNumbersSummaryList: [
        { PhoneNumber: "+15611111111" },
        { PhoneNumber: "+15612222222" },
      ],
    });
    mockedClient.upsertAni.mockResolvedValueOnce("created").mockResolvedValueOnce("updated");

    const result = await handler({});

    expect(result).toMatchObject({ fetched: 2, created: 1, updated: 1, errors: 0 });
  });

  it("skips numbers in unsupported regions without calling the API", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({
      ListPhoneNumbersSummaryList: [
        { PhoneNumber: "+61412345678" },
        { PhoneNumber: "+15611234567" },
      ],
    });

    const result = await handler({});

    expect(result).toMatchObject({ fetched: 2, created: 1, skipped: 1 });
    expect(mockedClient.upsertAni).toHaveBeenCalledTimes(1);
  });

  it("does not write to OutboundIQ on a dry run", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({
      ListPhoneNumbersSummaryList: [{ PhoneNumber: "+15611234567" }],
    });

    const result = await handler({ dryRun: true });

    expect(result).toMatchObject({
      fetched: 1,
      created: 0,
      campaignsEnsured: 0,
      dispositionsCreated: 0,
      dispositionsUpdated: 0,
      dryRun: true,
    });
    expect(mockedClient.upsertCampaign).not.toHaveBeenCalled();
    expect(mockedClient.upsertAni).not.toHaveBeenCalled();
    expect(mockedClient.upsertDisposition).not.toHaveBeenCalled();
  });

  it("throws before listing when no instance id is available", async () => {
    delete process.env.CONNECT_INSTANCE_ID;

    await expect(handler({})).rejects.toThrow(/no Connect instance id/i);
    expect(connectMock.commandCalls(DescribeInstanceCommand)).toHaveLength(0);
    expect(connectMock.commandCalls(ListPhoneNumbersV2Command)).toHaveLength(0);
    expect(mockedClient.upsertCampaign).not.toHaveBeenCalled();
    expect(mockedClient.upsertAni).not.toHaveBeenCalled();
  });

  it("throws without importing ANIs when campaign upsert fails", async () => {
    mockedClient.upsertCampaign.mockRejectedValueOnce(new Error("campaign boom"));

    await expect(handler({})).rejects.toThrow("campaign boom");
    expect(connectMock.commandCalls(ListPhoneNumbersV2Command)).toHaveLength(0);
    expect(mockedClient.upsertAni).not.toHaveBeenCalled();
  });

  it("throws after the batch when an upsert fails but still processes every record", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({
      ListPhoneNumbersSummaryList: [
        { PhoneNumber: "+15611111111" },
        { PhoneNumber: "+15612222222" },
      ],
    });
    mockedClient.upsertAni
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("created");

    await expect(handler({})).rejects.toThrow(/completed with 1 error/i);
    // The batch continued past the failure: both numbers were attempted.
    expect(mockedClient.upsertAni).toHaveBeenCalledTimes(2);
  });

  it("throws when Connect ListPhoneNumbersV2 fails after campaigns are ensured", async () => {
    connectMock.on(ListPhoneNumbersV2Command).rejects(new Error("throttled"));

    await expect(handler({})).rejects.toThrow("throttled");
    expect(mockedClient.upsertCampaign).toHaveBeenCalledTimes(2);
  });

  it("uses an instanceId from the event over the env var", async () => {
    connectMock.on(ListPhoneNumbersV2Command).resolves({ ListPhoneNumbersSummaryList: [] });

    await handler({ instanceId: "override-instance" });

    const call = connectMock.commandCalls(ListPhoneNumbersV2Command)[0];
    expect(call.args[0].input).toMatchObject({ InstanceId: "override-instance" });
    expect(mockedClient.upsertCampaign).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "override-instance-inbound" }),
    );
  });
});
