import { mockClient } from "aws-sdk-client-mock";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { getApiKey, resetSecretCache } from "../src/common/secrets";

const smMock = mockClient(SecretsManagerClient);

beforeEach(() => {
  smMock.reset();
  resetSecretCache();
  process.env.OUTBOUNDIQ_API_KEY_SECRET_ID = "dev-connect-poc-outboundiq-api-key";
});

describe("getApiKey", () => {
  it("returns a raw string secret", async () => {
    smMock.on(GetSecretValueCommand).resolves({ SecretString: "sk-live-123" });
    await expect(getApiKey()).resolves.toBe("sk-live-123");
  });

  it("extracts apiKey from a JSON secret", async () => {
    smMock.on(GetSecretValueCommand).resolves({ SecretString: JSON.stringify({ apiKey: "sk-2" }) });
    await expect(getApiKey()).resolves.toBe("sk-2");
  });

  it("rejects the unpopulated CHANGE_ME placeholder", async () => {
    smMock.on(GetSecretValueCommand).resolves({ SecretString: "CHANGE_ME" });
    await expect(getApiKey()).rejects.toThrow("CHANGE_ME");
  });

  it("caches within the TTL", async () => {
    smMock.on(GetSecretValueCommand).resolves({ SecretString: "sk-cached" });
    const t0 = 1_000_000;
    await getApiKey(t0);
    await getApiKey(t0 + 1000);
    expect(smMock.commandCalls(GetSecretValueCommand)).toHaveLength(1);
  });
});
