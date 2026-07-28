import { assignAni, postDial } from "../src/common/outboundiqClient";
import { ApiTimeoutError, AuthenticationError, MalformedResponseError } from "../src/common/errors";
import * as config from "../src/common/config";
import * as secrets from "../src/common/secrets";
import type { PostDialRequest } from "../src/common/types";

jest.mock("../src/common/config");
jest.mock("../src/common/secrets");

const mockedConfig = config as jest.Mocked<typeof config>;
const mockedSecrets = secrets as jest.Mocked<typeof secrets>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  mockedConfig.getApiBaseUrl.mockResolvedValue("https://api.outboundiq.cloud");
  mockedSecrets.getApiKey.mockResolvedValue("test-key");
});

describe("assignAni", () => {
  it("sends real_time and e164 true and returns the assigned ANI", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(jsonResponse({ success: true, ani: "+12345678901", message: "ok" }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await assignAni({ prospectPhone: "5559876543", prospectZip: "90210" });

    expect(result.ani).toBe("+12345678901");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/assignment");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body).toMatchObject({
      prospect_phone: "5559876543",
      prospect_zip: "90210",
      real_time: true,
      e164: true,
    });
    expect(body.dialer_campaign).toBeUndefined();
  });

  it("includes the dialer_campaign when provided by the caller", async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ success: true, ani: "111" }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await assignAni({ prospectPhone: "5559876543", dialerCampaign: "9001" });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.dialer_campaign).toBe("9001");
  });

  it("maps a timeout to ApiTimeoutError", async () => {
    const fetchMock = jest.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(assignAni({ prospectPhone: "5559876543" })).rejects.toBeInstanceOf(
      ApiTimeoutError,
    );
  });

  it("maps 401 to AuthenticationError", async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ success: false }, 401));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(assignAni({ prospectPhone: "5559876543" })).rejects.toBeInstanceOf(
      AuthenticationError,
    );
  });

  it("raises MalformedResponseError on non-JSON body", async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response("not json", { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(assignAni({ prospectPhone: "5559876543" })).rejects.toBeInstanceOf(
      MalformedResponseError,
    );
  });
});

describe("postDial", () => {
  const dial: PostDialRequest = {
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

  it("posts to /dials and returns the message", async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ message: "dial queued" }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await postDial(dial);

    expect(result.message).toBe("dial queued");
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.outboundiq.cloud/dials");
  });
});
