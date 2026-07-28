import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { getApiBaseUrl, resetConfigCache } from "../src/common/config";

const ssmMock = mockClient(SSMClient);

beforeEach(() => {
  ssmMock.reset();
  resetConfigCache();
  process.env.SSM_PARAM_PREFIX = "/dev/connect-poc";
});

describe("getApiBaseUrl", () => {
  it("returns the SSM value when present, stripping a trailing slash", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: "/dev/connect-poc/outboundiq/api-base-url" })
      .resolves({ Parameter: { Value: "https://dev.api.outboundiq.cloud/" } });

    await expect(getApiBaseUrl()).resolves.toBe("https://dev.api.outboundiq.cloud");
  });

  it("falls back to the production default when the parameter is missing", async () => {
    const notFound = new Error("parameter not found");
    notFound.name = "ParameterNotFound";
    ssmMock.on(GetParameterCommand).rejects(notFound);
    await expect(getApiBaseUrl()).resolves.toBe("https://api.outboundiq.cloud");
  });

  it("does not cache a transient SSM failure (retries on the next call)", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));

    const t0 = 1_000_000;
    // Both calls fall back to the default, but neither is served from cache.
    await expect(getApiBaseUrl(t0)).resolves.toBe("https://api.outboundiq.cloud");
    await expect(getApiBaseUrl(t0 + 1_000)).resolves.toBe("https://api.outboundiq.cloud");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  it("caches within the TTL and refreshes after it expires (no redeploy needed)", async () => {
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: "https://one.example.com" } })
      .resolvesOnce({ Parameter: { Value: "https://two.example.com" } });

    const t0 = 1_000_000;
    await expect(getApiBaseUrl(t0)).resolves.toBe("https://one.example.com");
    // Within TTL: served from cache, SSM not called again.
    await expect(getApiBaseUrl(t0 + 30_000)).resolves.toBe("https://one.example.com");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);

    // After TTL: SSM re-read picks up the new endpoint.
    await expect(getApiBaseUrl(t0 + 61_000)).resolves.toBe("https://two.example.com");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });
});
