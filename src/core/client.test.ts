import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type WireVoice } from "./client.js";
import { ApiError, ExitCode, normalizeError } from "./errors.js";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("SPEECHIFY_TIMEOUT_MS", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fetchMock.mockReset();
});

const client = createClient({ bearer: "sk_test", baseUrl: "https://api.example" });

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const apiError = (status: number, code: string, headers?: Record<string, string>): Response =>
  json({ error: { code, message: `${code} message` }, request_id: "req_1" }, status, headers);

interface SentRequest {
  url: string;
  method?: string;
  headers: Headers;
  body: unknown;
}

function sent(call = 0): SentRequest {
  const [url, init] = fetchMock.mock.calls[call] ?? [];
  return {
    url: String(url),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}

async function ids(voices: AsyncIterable<WireVoice>): Promise<string[]> {
  const found: string[] = [];
  for await (const voice of voices) found.push(voice.id);
  return found;
}

/** Settle a request while fake time runs through its retry waits; returns the wait in ms. */
async function settle(request: Promise<unknown>): Promise<{ result: unknown; waitedMs: number }> {
  const startedAt = Date.now();
  let settledAt = startedAt;
  const result = request
    .catch((err: unknown) => err)
    .finally(() => {
      settledAt = Date.now();
    });
  await vi.runAllTimersAsync();
  return { result: await result, waitedMs: settledAt - startedAt };
}

describe("requests", () => {
  it("sends the key, the pinned API version and a CLI user agent", async () => {
    fetchMock.mockResolvedValue(json({ id: "george" }));
    await client.getVoice("george");

    const { url, method, headers } = sent();
    expect(method).toBe("GET");
    expect(url).toBe("https://api.example/v1/voices/george");
    expect(Object.fromEntries(headers)).toEqual({
      authorization: "Bearer sk_test",
      "speechify-version": "2026-09-13",
      "user-agent": "speechify-cli/0.0.0-test",
    });
  });

  it("posts speech as JSON", async () => {
    fetchMock.mockResolvedValue(json({ audio_data: "", audio_format: "mp3", billable_characters_count: 2 }));
    const request = { input: "hi", voice_id: "george", audio_format: "mp3" };
    await client.speech(request);

    const { url, method, headers, body } = sent();
    expect(method).toBe("POST");
    expect(url).toBe("https://api.example/v1/audio/speech");
    expect(headers.get("content-type")).toBe("application/json");
    expect(body).toEqual(request);
  });

  it("sends the container as Accept when streaming and hands the response over unread", async () => {
    fetchMock.mockResolvedValue(new Response("audio", { headers: { "content-type": "audio/ogg" } }));
    const response = await client.stream({ input: "hi", voice_id: "george" }, "audio/ogg");

    expect(sent().url).toBe("https://api.example/v1/audio/stream");
    expect(sent().headers.get("accept")).toBe("audio/ogg");
    expect(response.bodyUsed).toBe(false);
  });

  it("escapes the voice id and keeps a path or query on the base URL", async () => {
    fetchMock.mockImplementation(async () => json({}));
    for (const baseUrl of ["https://host/proxy", "https://host/proxy/", "https://host/proxy?tenant=1"]) {
      await createClient({ bearer: "k", baseUrl }).getVoice("a/b ?");
    }
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://host/proxy/v1/voices/a%2Fb%20%3F",
      "https://host/proxy/v1/voices/a%2Fb%20%3F",
      "https://host/proxy/v1/voices/a%2Fb%20%3F?tenant=1",
    ]);
  });

  it("falls back to production when no base URL is configured", async () => {
    fetchMock.mockImplementation(async () => json({}));
    await createClient({ bearer: "k" }).getVoice("george");
    await createClient({ bearer: "k", baseUrl: "" }).getVoice("george");
    expect(sent(0).url).toBe("https://api.speechify.ai/v1/voices/george");
    expect(sent(1).url).toBe("https://api.speechify.ai/v1/voices/george");
  });
});

describe("listVoices", () => {
  it("follows next_cursor, through an empty page, until the server stops sending one", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ voices: [{ id: "a" }], next_cursor: "p+2=" }))
      .mockResolvedValueOnce(json({ voices: [], next_cursor: "p3" }))
      .mockResolvedValueOnce(json({ voices: [{ id: "b" }], next_cursor: null }));

    expect(await ids(client.listVoices())).toEqual(["a", "b"]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://api.example/v1/voices",
      "https://api.example/v1/voices?cursor=p%2B2%3D",
      "https://api.example/v1/voices?cursor=p3",
    ]);
  });

  it("stops requesting pages when the caller stops iterating", async () => {
    fetchMock.mockImplementation(async () => json({ voices: [{ id: "a" }], next_cursor: "more" }));
    for await (const _voice of client.listVoices()) break;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads a success body that is empty or not JSON as an empty catalog", async () => {
    fetchMock.mockResolvedValueOnce(new Response("")).mockResolvedValueOnce(new Response("<html>"));
    expect(await ids(client.listVoices())).toEqual([]);
    expect(await ids(client.listVoices())).toEqual([]);
  });
});

describe("retries", () => {
  it.each([408, 429, 500, 503])("retries a %i twice, then surfaces it", async (status) => {
    fetchMock.mockImplementation(async () => apiError(status, "nope"));
    const { result, waitedMs } = await settle(client.getVoice("george"));

    expect(result).toBeInstanceOf(ApiError);
    expect(result).toMatchObject({ statusCode: status });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // 1s then 2s, each with up to 10% of jitter either way.
    expect(waitedMs).toBeGreaterThanOrEqual(2_700);
    expect(waitedMs).toBeLessThanOrEqual(3_300);
  });

  it("sends the same request again and returns the reply that succeeds", async () => {
    fetchMock.mockResolvedValueOnce(apiError(500, "nope")).mockResolvedValueOnce(json({ audio_data: "eA==" }));
    const { result } = await settle(client.speech({ input: "hi", voice_id: "george", audio_format: "mp3" }));

    expect(result).toEqual({ audio_data: "eA==" });
    expect(sent(1)).toEqual(sent(0));
  });

  it.each([
    ["seconds", "7", 7_000],
    ["an HTTP date", "Thu, 01 Jan 2026 00:00:09 GMT", 9_000],
    ["seconds past the ceiling", "3600", 60_000],
  ])("waits for a Retry-After given as %s", async (_form, retryAfter, expectedMs) => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    fetchMock
      .mockResolvedValueOnce(apiError(429, "rate_limited", { "retry-after": retryAfter }))
      .mockResolvedValueOnce(json({ id: "george" }));
    expect((await settle(client.getVoice("george"))).waitedMs).toBe(expectedMs);
  });

  it.each([400, 401, 402, 403, 404, 409, 422])("does not retry a %i", async (status) => {
    fetchMock.mockImplementation(async () => apiError(status, "nope"));
    await expect(client.getVoice("george")).rejects.toMatchObject({ statusCode: status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a connection failure, and lets it through unchanged", async () => {
    const boom = new TypeError("fetch failed");
    fetchMock.mockRejectedValue(boom);
    await expect(client.getVoice("george")).rejects.toBe(boom);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("timeout", () => {
  it("gives up on response headers after $SPEECHIFY_TIMEOUT_MS", async () => {
    vi.stubEnv("SPEECHIFY_TIMEOUT_MS", "5000");
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const { result, waitedMs } = await settle(client.getVoice("george"));

    expect(waitedMs).toBe(5_000);
    expect(normalizeError(result)).toEqual({ message: '"timeout"', exitCode: ExitCode.GENERIC });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops the clock once headers arrive, so a long body is not cut short", async () => {
    fetchMock.mockResolvedValue(new Response("audio"));
    await client.stream({ input: "hi", voice_id: "george" });
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });
});

describe("error replies", () => {
  async function failure(reply: Response) {
    fetchMock.mockResolvedValue(reply);
    return normalizeError(await client.getVoice("george").catch((err: unknown) => err));
  }

  it("keeps the envelope's code, message, fields and request id", async () => {
    const fields = { voice_id: "required" };
    const reply = json({ error: { code: "validation_failed", message: "Bad.", fields }, request_id: "req_9" }, 400);
    expect(await failure(reply)).toEqual({
      code: "validation_failed",
      message: "Bad.",
      fields,
      requestId: "req_9",
      statusCode: 400,
      exitCode: ExitCode.DATA_ERR,
    });
  });

  it("shows the status and raw text when something other than the API answered", async () => {
    const reply = new Response("<h1>blocked</h1>", { status: 401, headers: { "content-type": "text/html" } });
    expect(await failure(reply)).toMatchObject({
      message: 'UnauthorizedError\nStatus code: 401\nBody: "<h1>blocked</h1>"',
      exitCode: ExitCode.NO_PERM,
    });
  });

  it("handles an error with no body", async () => {
    const reply = new Response(null, { status: 409 });
    expect(await failure(reply)).toMatchObject({ message: "Status code: 409", statusCode: 409 });
  });

  it("reads an envelope sent without a content type", async () => {
    const body = new TextEncoder().encode('{"error":{"code":"unauthorized","message":"No."}}');
    expect(await failure(new Response(body, { status: 401 }))).toMatchObject({ code: "unauthorized", message: "No." });
  });
});
