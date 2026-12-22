// The Speechify API over plain HTTP: the four endpoints the typed commands call,
// with wire types limited to the fields the CLI sends and reads.
import { DEFAULT_BASE_URL } from "../auth/session.js";
import { ApiError } from "./errors.js";
import { resolveTimeoutSeconds } from "./fetchWithTimeout.js";

// The version the wire types below describe. An older pin reshapes responses (GET
// /v1/voices becomes a bare array), so --api-version reaches only `speechify api`.
const API_VERSION = "2026-09-13";

const MAX_RETRIES = 2;
const FIRST_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

export interface ClientConfig {
  /** API key (sk_…), sent as `Authorization: Bearer`. */
  bearer: string;
  baseUrl?: string;
}

interface SynthesisRequest {
  input: string;
  voice_id: string;
  model?: string;
  language?: string;
  options?: { loudness_normalization?: boolean; text_normalization?: boolean };
}

export interface SpeechRequest extends SynthesisRequest {
  audio_format: string;
}

export interface StreamRequest extends SynthesisRequest {
  output_format?: string;
}

export interface SpeechResponse {
  /** Base64. */
  audio_data: string;
  audio_format: string;
  billable_characters_count: number;
}

export interface WireVoice {
  id: string;
  display_name: string;
  gender: string;
  locale: string;
  type: string;
  models?: Array<{
    name: string;
    languages?: Array<{ locale: string; preview_audio?: string | null }> | null;
  }> | null;
  tags?: string[] | null;
  preview_audio?: string | null;
  avatar_image?: string | null;
}

interface VoicesPage {
  voices?: WireVoice[] | null;
  next_cursor?: string | null;
}

/** Every method throws {@link ApiError} when the API answers with an error status. */
export interface SpeechifyClient {
  /** POST /v1/audio/speech */
  speech(request: SpeechRequest): Promise<SpeechResponse>;
  /** POST /v1/audio/stream. Resolves at the response headers; the body is still arriving. */
  stream(request: StreamRequest, accept?: string): Promise<Response>;
  /** GET /v1/voices, following `next_cursor` for as long as the caller keeps iterating. */
  listVoices(): AsyncIterable<WireVoice>;
  /** GET /v1/voices/{voice_id} */
  getVoice(voiceId: string): Promise<WireVoice>;
}

interface Endpoint {
  method: "GET" | "POST";
  path: string;
  /** Error replies this endpoint names when the body has no message of its own. */
  errors: Record<number, string>;
  query?: string;
  accept?: string;
  body?: unknown;
}

const COMMON_ERRORS = {
  400: "BadRequestError",
  401: "UnauthorizedError",
  429: "TooManyRequestsError",
  500: "InternalServerError",
};
const GATEWAY_ERRORS = { 502: "BadGatewayError", 503: "ServiceUnavailableError" };
const LIST_ERRORS = { ...COMMON_ERRORS, 403: "ForbiddenError" };
const GET_ERRORS = { ...COMMON_ERRORS, ...GATEWAY_ERRORS, 404: "NotFoundError" };
const SYNTHESIS_ERRORS = {
  ...GET_ERRORS,
  402: "PaymentRequiredError",
  403: "ForbiddenError",
  413: "ContentTooLargeError",
};

function endpointUrl(baseUrl: string, path: string): string {
  const append = (left: string): string => (left.endsWith("/") ? `${left}${path}` : `${left}/${path}`);
  try {
    const url = new URL(baseUrl);
    url.pathname = append(url.pathname);
    return url.toString();
  } catch {
    return append(baseUrl);
  }
}

/** One attempt. The timer stops at the response headers, so a long body is never cut short. */
async function attempt(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  // The quotes are part of the message this failure has always printed.
  const timer = setTimeout(() => controller.abort(new Error('"timeout"')), resolveTimeoutSeconds() * 1000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Retry-After (seconds or an HTTP date) when the server sent one, else exponential backoff. */
function retryDelayMs(response: Response, retry: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number.parseInt(retryAfter, 10);
    const requested = seconds > 0 ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (requested > 0) return Math.min(requested, MAX_RETRY_AFTER_MS);
  }
  const jitter = 0.9 + Math.random() * 0.2;
  return FIRST_RETRY_DELAY_MS * 2 ** retry * jitter;
}

/** The API's JSON envelope, or the raw text when something in front of the API answered. */
async function readErrorBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type");
  const text = await response.text();
  if (contentType && !/\bjson\b/i.test(contentType)) return text;
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch (err) {
    if (contentType) throw err;
    return text;
  }
}

/** A success body that is not JSON reads as `{}`, so `voices list` reports an empty catalog. */
async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return {} as T;
  }
}

export function createClient(config: ClientConfig): SpeechifyClient {
  const send = async (endpoint: Endpoint): Promise<Response> => {
    const headers = new Headers();
    headers.set("Authorization", `Bearer ${config.bearer}`);
    headers.set("Speechify-Version", API_VERSION);
    headers.set("User-Agent", `speechify-cli/${__CLI_VERSION__}`);
    if (endpoint.accept) headers.set("Accept", endpoint.accept);
    if (endpoint.body !== undefined) headers.set("Content-Type", "application/json");

    const url = `${endpointUrl(config.baseUrl || DEFAULT_BASE_URL, endpoint.path)}${endpoint.query ?? ""}`;
    const init = { method: endpoint.method, headers, body: JSON.stringify(endpoint.body) };

    let response = await attempt(url, init);
    for (let retry = 0; retry < MAX_RETRIES && isRetryable(response.status); retry++) {
      const delay = retryDelayMs(response, retry);
      await new Promise((resolve) => setTimeout(resolve, delay));
      response = await attempt(url, init);
    }

    if (response.status >= 400) {
      throw new ApiError({
        statusCode: response.status,
        body: await readErrorBody(response),
        title: endpoint.errors[response.status],
      });
    }
    return response;
  };

  return {
    async speech(request) {
      return readJson<SpeechResponse>(
        await send({ method: "POST", path: "v1/audio/speech", errors: SYNTHESIS_ERRORS, body: request }),
      );
    },

    stream(request, accept) {
      return send({ method: "POST", path: "v1/audio/stream", errors: SYNTHESIS_ERRORS, accept, body: request });
    },

    async *listVoices() {
      let cursor: string | null | undefined;
      do {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const response = await send({ method: "GET", path: "v1/voices", errors: LIST_ERRORS, query });
        const page = await readJson<VoicesPage | undefined>(response);
        yield* page?.voices ?? [];
        cursor = page?.next_cursor;
      } while (cursor);
    },

    async getVoice(voiceId) {
      const path = `v1/voices/${encodeURIComponent(voiceId)}`;
      return readJson<WireVoice>(await send({ method: "GET", path, errors: GET_ERRORS }));
    },
  };
}
