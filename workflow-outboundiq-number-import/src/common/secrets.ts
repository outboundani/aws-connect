import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

/**
 * Retrieves and caches the OutboundIQ API key from Secrets Manager. The secret
 * ARN/name is provided via the OUTBOUNDIQ_API_KEY_SECRET_ID environment
 * variable. The key is cached for the lifetime of the execution environment
 * with a TTL so rotation is picked up without a redeploy.
 */

const CACHE_TTL_MS = 5 * 60_000;

let client: SecretsManagerClient | undefined;
let cachedValue: string | undefined;
let cachedExpiresAt = 0;

function secretsManager(): SecretsManagerClient {
  client ??= new SecretsManagerClient({});
  return client;
}

/** Clears the cached secret. Intended for tests. */
export function resetSecretCache(): void {
  cachedValue = undefined;
  cachedExpiresAt = 0;
}

/**
 * Returns the OutboundIQ API key. The stored secret may be a raw string or a
 * JSON object of the form `{ "apiKey": "..." }`.
 */
export async function getApiKey(now: number = Date.now()): Promise<string> {
  if (cachedValue && cachedExpiresAt > now) {
    return cachedValue;
  }

  const secretId = process.env.OUTBOUNDIQ_API_KEY_SECRET_ID;
  if (!secretId) {
    throw new Error("OUTBOUNDIQ_API_KEY_SECRET_ID environment variable is not set");
  }

  const result = await secretsManager().send(new GetSecretValueCommand({ SecretId: secretId }));
  const raw = result.SecretString;
  if (!raw) {
    throw new Error("OutboundIQ API key secret has no string value");
  }

  const key = extractKey(raw);
  if (!key || key === "CHANGE_ME") {
    throw new Error("OutboundIQ API key secret is not populated (still CHANGE_ME)");
  }

  cachedValue = key;
  cachedExpiresAt = now + CACHE_TTL_MS;
  return key;
}

function extractKey(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "apiKey" in parsed) {
      return String((parsed as { apiKey: unknown }).apiKey);
    }
  } catch {
    // Not JSON; treat as a raw key string.
  }
  return raw.trim();
}
