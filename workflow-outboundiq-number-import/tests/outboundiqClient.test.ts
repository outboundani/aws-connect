import {
  createAni,
  updateAni,
  upsertAni,
  createCampaign,
  updateCampaign,
  upsertCampaign,
  createDisposition,
  updateDisposition,
  upsertDisposition,
} from "../src/common/outboundiqClient";
import { ApiRequestError, ApiTimeoutError, AuthenticationError } from "../src/common/errors";
import * as config from "../src/common/config";
import * as secrets from "../src/common/secrets";
import type { CampaignRequest, CreateAniRequest, DispositionRequest } from "../src/common/types";

jest.mock("../src/common/config");
jest.mock("../src/common/secrets");

const mockedConfig = config as jest.Mocked<typeof config>;
const mockedSecrets = secrets as jest.Mocked<typeof secrets>;

const ani: CreateAniRequest = {
  country_code: "+1",
  number: "5611234567",
  inbound_group_id: "c123",
};

const campaign: CampaignRequest = {
  id: "inst-1-inbound",
  name: "Acme Inbound",
  type: "Inbound",
};

const disposition: DispositionRequest = {
  id: "connect-customer-disconnect",
  name: "CUSTOMER_DISCONNECT",
  type: "System",
  contact: true,
  success: false,
};

function response(status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify({ success: true }), { status });
}

beforeEach(() => {
  mockedConfig.getApiBaseUrl.mockResolvedValue("https://api.outboundiq.cloud");
  mockedSecrets.getApiKey.mockResolvedValue("test-key");
});

describe("createAni", () => {
  it("POSTs the ANI payload to /custom/anis", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await createAni(ani);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/custom/anis");
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body).toEqual({
      country_code: "+1",
      number: "5611234567",
      inbound_group_id: "c123",
    });
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
  });

  it("maps 401 to AuthenticationError", async () => {
    global.fetch = jest.fn().mockResolvedValue(response(401)) as unknown as typeof fetch;
    await expect(createAni(ani)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("maps a timeout to ApiTimeoutError", async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new DOMException("timed out", "TimeoutError")) as unknown as typeof fetch;
    await expect(createAni(ani)).rejects.toBeInstanceOf(ApiTimeoutError);
  });
});

describe("updateAni", () => {
  it("PUTs the ANI payload to /custom/anis", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await updateAni(ani);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/custom/anis");
    expect((init as RequestInit).method).toBe("PUT");
  });
});

describe("upsertAni", () => {
  it("returns 'created' when the POST succeeds", async () => {
    global.fetch = jest.fn().mockResolvedValue(response(200)) as unknown as typeof fetch;
    await expect(upsertAni(ani)).resolves.toBe("created");
  });

  it("falls back to PUT and returns 'updated' when the POST returns a 4xx conflict", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(response(409))
      .mockResolvedValueOnce(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertAni(ani)).resolves.toBe("updated");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("POST");
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe("PUT");
  });

  it("does not retry and rethrows on a 5xx server error", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(500));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertAni(ani)).rejects.toBeInstanceOf(ApiRequestError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry and rethrows on an auth failure", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(403));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertAni(ani)).rejects.toBeInstanceOf(AuthenticationError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("createCampaign", () => {
  it("POSTs the campaign payload to /custom/campaigns", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await createCampaign({ ...campaign, inbound_pool_id: "inst-1-inbound" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/custom/campaigns");
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body).toEqual({
      id: "inst-1-inbound",
      name: "Acme Inbound",
      type: "Inbound",
      inbound_pool_id: "inst-1-inbound",
    });
  });
});

describe("updateCampaign", () => {
  it("PUTs the campaign payload to /custom/campaigns", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await updateCampaign(campaign);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/custom/campaigns");
    expect((init as RequestInit).method).toBe("PUT");
  });
});

describe("upsertCampaign", () => {
  it("returns 'created' when the POST succeeds", async () => {
    global.fetch = jest.fn().mockResolvedValue(response(200)) as unknown as typeof fetch;
    await expect(upsertCampaign(campaign)).resolves.toBe("created");
  });

  it("falls back to PUT and returns 'updated' on a 4xx conflict", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(response(409))
      .mockResolvedValueOnce(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertCampaign(campaign)).resolves.toBe("updated");
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("POST");
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe("PUT");
  });

  it("does not retry and rethrows on a 5xx server error", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(500));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertCampaign(campaign)).rejects.toBeInstanceOf(ApiRequestError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("createDisposition", () => {
  it("POSTs the disposition payload to /custom/dispos", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await createDisposition(disposition);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/custom/dispos");
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body).toEqual({
      id: "connect-customer-disconnect",
      name: "CUSTOMER_DISCONNECT",
      type: "System",
      contact: true,
      success: false,
    });
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
  });
});

describe("updateDisposition", () => {
  it("PUTs the disposition payload to /custom/dispos", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await updateDisposition(disposition);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.outboundiq.cloud/custom/dispos");
    expect((init as RequestInit).method).toBe("PUT");
  });
});

describe("upsertDisposition", () => {
  it("returns 'created' when the POST succeeds", async () => {
    global.fetch = jest.fn().mockResolvedValue(response(200)) as unknown as typeof fetch;
    await expect(upsertDisposition(disposition)).resolves.toBe("created");
  });

  it("falls back to PUT and returns 'updated' on a 4xx conflict", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(response(409))
      .mockResolvedValueOnce(response(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertDisposition(disposition)).resolves.toBe("updated");
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("POST");
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe("PUT");
  });

  it("does not retry and rethrows on a 5xx server error", async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(500));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(upsertDisposition(disposition)).rejects.toBeInstanceOf(ApiRequestError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
