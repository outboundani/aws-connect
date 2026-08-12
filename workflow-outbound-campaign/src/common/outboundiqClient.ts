import { getApiBaseUrl } from "./config";
import { getApiKey } from "./secrets";
import {
  ApiRequestError,
  ApiTimeoutError,
  AuthenticationError,
  MalformedResponseError,
} from "./errors";
import {
  AssignAniResponseSchema,
  PostDialResponseSchema,
  type AssignAniResponse,
  type PostDialRequest,
  type PostDialResponse,
} from "./types";

const REQUEST_TIMEOUT_MS = 3_000;

export interface AssignAniInput {
  prospectPhone: string;
  prospectZip?: string;
  /** Dialer campaign id; when omitted the API key's default campaign is used. */
  dialerCampaign?: string;
  realTime?: boolean;
  e164?: boolean;
}

async function authHeaders(): Promise<Record<string, string>> {
  const apiKey = await getApiKey();
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

/**
 * Executes a POST against OutboundIQ with a hard 3s timeout. Maps transport and
 * HTTP-status failures onto typed errors so callers can react (e.g. return an
 * empty ANI so the call falls back to the queue's caller ID).
 */
async function post(path: string, body: unknown): Promise<unknown> {
  const baseUrl = await getApiBaseUrl();
  const endpoint = `${baseUrl}${path}`;
  const headers = await authHeaders();

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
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

  try {
    return await response.json();
  } catch {
    throw new MalformedResponseError(endpoint, "response body was not valid JSON");
  }
}

/**
 * Requests the next outbound ANI for a prospect. The dialer_campaign is passed
 * by the caller (derived from the Connect instance); omitted when absent so the
 * API key's default campaign applies. Throws typed errors on failure.
 */
export async function assignAni(input: AssignAniInput): Promise<AssignAniResponse> {
  const payload = {
    prospect_phone: input.prospectPhone,
    ...(input.prospectZip ? { prospect_zip: input.prospectZip } : {}),
    ...(input.dialerCampaign ? { dialer_campaign: input.dialerCampaign } : {}),
    real_time: input.realTime ?? true,
    e164: input.e164 ?? true,
  };

  const raw = await post("/assignment", payload);
  const parsed = AssignAniResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MalformedResponseError("/assignment", parsed.error.message);
  }
  return parsed.data;
}

/** Posts a single dial record to the OutboundIQ Dials API. */
export async function postDial(dial: PostDialRequest): Promise<PostDialResponse> {
  const raw = await post("/dials", dial);
  const parsed = PostDialResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MalformedResponseError("/dials", parsed.error.message);
  }
  return parsed.data;
}
