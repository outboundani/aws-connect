/** Base error for all OutboundIQ client failures. */
export class OutboundIqError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundIqError";
  }
}

/** Raised when an OutboundIQ API call exceeds its timeout budget. */
export class ApiTimeoutError extends OutboundIqError {
  constructor(
    public readonly timeoutMs: number,
    public readonly endpoint: string,
  ) {
    super(`OutboundIQ request to ${endpoint} timed out after ${timeoutMs}ms`);
    this.name = "ApiTimeoutError";
  }
}

/** Raised when OutboundIQ returns 401/403. */
export class AuthenticationError extends OutboundIqError {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
  ) {
    super(`OutboundIQ authentication failed (${status}) for ${endpoint}`);
    this.name = "AuthenticationError";
  }
}

/** Raised when a response body does not match the expected schema. */
export class MalformedResponseError extends OutboundIqError {
  constructor(
    public readonly endpoint: string,
    public readonly detail: string,
  ) {
    super(`Malformed OutboundIQ response from ${endpoint}: ${detail}`);
    this.name = "MalformedResponseError";
  }
}

/** Raised for non-2xx responses that are not auth failures. */
export class ApiRequestError extends OutboundIqError {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
    detail?: string,
  ) {
    super(
      `OutboundIQ request to ${endpoint} failed with status ${status}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "ApiRequestError";
  }
}
