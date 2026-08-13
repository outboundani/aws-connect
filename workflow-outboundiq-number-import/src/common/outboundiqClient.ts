import { getApiBaseUrl } from "./config";
import { getApiKey } from "./secrets";
import {
  ApiRequestError,
  ApiTimeoutError,
  AuthenticationError,
  MalformedResponseError,
} from "./errors";
import {
  CampaignRequestSchema,
  CreateAniRequestSchema,
  DispositionRequestSchema,
  type CampaignRequest,
  type CreateAniRequest,
  type DispositionRequest,
} from "./types";

// Batch import is not latency-sensitive (unlike the real-time /assignment call),
// so we allow a more generous per-request timeout.
const REQUEST_TIMEOUT_MS = 10_000;

// The Create/Update endpoints live under the OutboundIQ `/custom` base path.
const ANIS_PATH = "/custom/anis";
const CAMPAIGNS_PATH = "/custom/campaigns";
const DISPOS_PATH = "/custom/dispos";

type HttpMethod = "POST" | "PUT";

/** Result of an upsert: whether the resource was created or updated. */
export type UpsertOutcome = "created" | "updated";

async function authHeaders(): Promise<Record<string, string>> {
  const apiKey = await getApiKey();
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

/**
 * Executes a JSON request against OutboundIQ with a hard timeout. Maps transport
 * and HTTP-status failures onto typed errors. Any 2xx is treated as success; the
 * response body is intentionally not strictly validated (the success body shapes
 * are not documented). Tighten this once the live contract is known.
 */
async function request(method: HttpMethod, path: string, body: unknown): Promise<void> {
  const baseUrl = await getApiBaseUrl();
  const endpoint = `${baseUrl}${path}`;
  const headers = await authHeaders();

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method,
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new ApiTimeoutError(REQUEST_TIMEOUT_MS, endpoint);
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new ApiTimeoutError(REQUEST_TIMEOUT_MS, endpoint);
    }
    throw new ApiRequestError(
      0,
      endpoint,
      error instanceof Error ? error.message : "network error",
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new AuthenticationError(response.status, endpoint);
  }
  if (!response.ok) {
    throw new ApiRequestError(response.status, endpoint);
  }
}

/**
 * Idempotent create-or-update against a `/custom` collection. Attempts a create
 * (POST) first; if OutboundIQ rejects it with a non-auth client error (any 4xx,
 * which we treat as "already exists"), falls back to an update (PUT). Server
 * errors, timeouts, and auth failures propagate.
 *
 * NOTE: the exact status returned for an existing resource is not documented, so
 * conflict detection is intentionally lenient (any 4xx). Narrow this once the
 * live status code is confirmed.
 */
async function upsert(path: string, payload: unknown): Promise<UpsertOutcome> {
  try {
    await request("POST", path, payload);
    return "created";
  } catch (error) {
    if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) {
      await request("PUT", path, payload);
      return "updated";
    }
    throw error;
  }
}

function validatedAni(input: CreateAniRequest): CreateAniRequest {
  const parsed = CreateAniRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new MalformedResponseError(ANIS_PATH, parsed.error.message);
  }
  return parsed.data;
}

function validatedCampaign(input: CampaignRequest): CampaignRequest {
  const parsed = CampaignRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new MalformedResponseError(CAMPAIGNS_PATH, parsed.error.message);
  }
  return parsed.data;
}

function validatedDisposition(input: DispositionRequest): DispositionRequest {
  const parsed = DispositionRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new MalformedResponseError(DISPOS_PATH, parsed.error.message);
  }
  return parsed.data;
}

/** Creates an ANI in OutboundIQ (`POST /custom/anis`). */
export async function createAni(input: CreateAniRequest): Promise<void> {
  await request("POST", ANIS_PATH, validatedAni(input));
}

/** Updates an existing ANI in OutboundIQ (`PUT /custom/anis`). */
export async function updateAni(input: CreateAniRequest): Promise<void> {
  await request("PUT", ANIS_PATH, validatedAni(input));
}

/** Idempotent create-or-update of an ANI. */
export async function upsertAni(input: CreateAniRequest): Promise<UpsertOutcome> {
  return upsert(ANIS_PATH, validatedAni(input));
}

/** Creates a Campaign in OutboundIQ (`POST /custom/campaigns`). */
export async function createCampaign(input: CampaignRequest): Promise<void> {
  await request("POST", CAMPAIGNS_PATH, validatedCampaign(input));
}

/** Updates an existing Campaign in OutboundIQ (`PUT /custom/campaigns`). */
export async function updateCampaign(input: CampaignRequest): Promise<void> {
  await request("PUT", CAMPAIGNS_PATH, validatedCampaign(input));
}

/** Idempotent create-or-update of a Campaign. */
export async function upsertCampaign(input: CampaignRequest): Promise<UpsertOutcome> {
  return upsert(CAMPAIGNS_PATH, validatedCampaign(input));
}

/** Creates a Dispo in OutboundIQ (`POST /custom/dispos`). */
export async function createDisposition(input: DispositionRequest): Promise<void> {
  await request("POST", DISPOS_PATH, validatedDisposition(input));
}

/** Updates an existing Dispo in OutboundIQ (`PUT /custom/dispos`). */
export async function updateDisposition(input: DispositionRequest): Promise<void> {
  await request("PUT", DISPOS_PATH, validatedDisposition(input));
}

/** Idempotent create-or-update of a Dispo. */
export async function upsertDisposition(input: DispositionRequest): Promise<UpsertOutcome> {
  return upsert(DISPOS_PATH, validatedDisposition(input));
}
