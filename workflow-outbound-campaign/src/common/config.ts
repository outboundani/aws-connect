import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { Logger } from "./logger";

/**
 * Runtime configuration resolver backed by SSM Parameter Store.
 *
 * Values (e.g. the OutboundIQ API base URL) are read at invocation time and
 * cached in memory for a short TTL, so operators can repoint the Lambdas at a
 * different endpoint by editing the SSM parameter WITHOUT a redeploy. Only the
 * parameter path prefix is supplied via the SSM_PARAM_PREFIX environment
 * variable.
 */

const DEFAULT_API_BASE_URL = "https://api.outboundiq.cloud";
const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  value: string | undefined;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
let client: SSMClient | undefined;

function ssm(): SSMClient {
  client ??= new SSMClient({});
  return client;
}

function prefix(): string {
  const value = process.env.SSM_PARAM_PREFIX;
  if (!value) {
    throw new Error("SSM_PARAM_PREFIX environment variable is not set");
  }
  return value.replace(/\/$/, "");
}

/** Clears the in-memory cache. Intended for tests. */
export function resetConfigCache(): void {
  cache.clear();
}

/**
 * Reads a single SSM parameter under the configured prefix, with TTL caching.
 * Returns `undefined` when the parameter is missing or empty.
 *
 * A genuinely-absent parameter (ParameterNotFound) is cached briefly so callers
 * apply their default without hammering SSM. A thrown transient/permission
 * error is logged and NOT cached, so a blip cannot silently pin traffic to the
 * default endpoint for a full TTL; the next invocation retries SSM.
 */
async function readParam(name: string, now: number = Date.now()): Promise<string | undefined> {
  const fullName = `${prefix()}/${name}`;
  const cached = cache.get(fullName);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  let value: string | undefined;
  try {
    const result = await ssm().send(new GetParameterCommand({ Name: fullName }));
    const raw = result.Parameter?.Value?.trim();
    value = raw ? raw : undefined;
  } catch (error) {
    if (error instanceof Error && error.name === "ParameterNotFound") {
      cache.set(fullName, { value: undefined, expiresAt: now + CACHE_TTL_MS });
      return undefined;
    }
    new Logger({ handler: "config" }).error("failed to read SSM parameter", {
      parameter: fullName,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }

  cache.set(fullName, { value, expiresAt: now + CACHE_TTL_MS });
  return value;
}

/** Resolves the OutboundIQ API base URL (defaulting to the production domain). */
export async function getApiBaseUrl(now?: number): Promise<string> {
  const value = await readParam("outboundiq/api-base-url", now);
  return (value ?? DEFAULT_API_BASE_URL).replace(/\/$/, "");
}
