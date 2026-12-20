/**
 * Minimal hardened HTTP client for product connectors (Phase 1.5).
 * Zero deps: global fetch (injectable for tests), AbortController timeout,
 * manual redirects (never followed — a redirect could downgrade https or
 * bounce the Bearer token to another host), response size cap, safe JSON
 * parsing, and retry only for idempotent reads on 429/5xx/network errors.
 * Writes are never auto-retried: a timed-out POST may already have taken
 * effect, and repeating it could double-apply (block/backup/pause).
 */
import { redactSensitive, safeErrorMessage } from "./redact.js";

export type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchImpl?: FetchImpl;
  readonly timeoutMs?: number;
  /** Extra attempts for idempotent reads only (default 2). */
  readonly maxRetries?: number;
  readonly maxResponseBytes?: number;
  /** Base retry backoff in ms (default 200, must be finite >= 0). */
  readonly baseBackoffMs?: number;
  /** Retry backoff cap in ms (default 2000, must be finite >= baseBackoffMs). */
  readonly maxBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

export interface HttpRequestSpec {
  readonly method: "GET" | "POST";
  /** Path (+query) relative to the connector base URL, already encoded. */
  readonly path: string;
  readonly body?: Readonly<Record<string, unknown>>;
  /** Only GET reads are retryable; POST writes never are. */
  readonly idempotent: boolean;
  readonly idempotencyKey?: string;
  readonly toolId: string;
}

export type HttpResult =
  | { readonly ok: true; readonly status: number; readonly data: unknown; readonly attempts: number }
  | {
      readonly ok: false;
      readonly status: number | null;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly attempts: number;
      readonly retryAfterMs?: number;
    };

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
export const DEFAULT_MAX_BACKOFF_MS = 2_000;
export const DEFAULT_BASE_BACKOFF_MS = 200;

function finiteOption(name: string, value: number, min: number, integer = false): number {
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new Error(
      `connector http option ${name} must be a finite ${integer ? "integer " : ""}>= ${min}`,
    );
  }
  return value;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class ConnectorHttpClient {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetchImpl: FetchImpl;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #maxResponseBytes: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;

  constructor(options: HttpClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#token = options.token;
    this.#fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    // Finite guards: NaN comparisons are always false, so a bare `> 0`
    // check lets NaN/Infinity through (infinite timeout/retry loop/cap).
    this.#timeoutMs = finiteOption("timeoutMs", options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1);
    this.#maxRetries = finiteOption("maxRetries", options.maxRetries ?? DEFAULT_MAX_RETRIES, 0, true);
    this.#maxResponseBytes = finiteOption(
      "maxResponseBytes", options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES, 1, true);
    this.#baseBackoffMs = finiteOption(
      "baseBackoffMs", options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS, 0);
    this.#maxBackoffMs = finiteOption(
      "maxBackoffMs", options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS, 0);
    if (this.#maxBackoffMs < this.#baseBackoffMs) {
      throw new Error("connector http option maxBackoffMs must be >= baseBackoffMs");
    }
    if (!options.token || options.token.length < 16 || /\s/.test(options.token)) {
      throw new Error("connector token must be at least 16 characters without whitespace");
    }
    this.#sleep = options.sleep ?? defaultSleep;
    this.#random = options.random ?? Math.random;
  }

  async request(spec: HttpRequestSpec): Promise<HttpResult> {
    const maxAttempts = spec.idempotent ? this.#maxRetries + 1 : 1;
    let last: HttpResult | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      last = await this.#attempt(spec, attempt);
      if (last.ok || !last.retryable || attempt === maxAttempts) return last;
      await this.#sleep(this.#backoffMs(attempt, last));
    }
    return last as HttpResult;
  }

  #backoffMs(attempt: number, result: HttpResult): number {
    const retryAfter = !result.ok ? result.retryAfterMs : undefined;
    if (retryAfter !== undefined && retryAfter >= 0) {
      return Math.min(retryAfter, this.#maxBackoffMs);
    }
    const exponential = this.#baseBackoffMs * 2 ** (attempt - 1);
    const jitter = Math.floor(this.#random() * this.#baseBackoffMs);
    const delay = exponential + jitter;
    return Number.isFinite(delay) ? Math.min(delay, this.#maxBackoffMs) : this.#maxBackoffMs;
  }

  async #attempt(spec: HttpRequestSpec, attempt: number): Promise<HttpResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${this.#token}`,
        accept: "application/json",
        "user-agent": "Guardko-Brain/1.5",
        "x-guardko-tool": spec.toolId,
      };
      if (spec.body !== undefined) headers["content-type"] = "application/json";
      if (spec.idempotencyKey) headers["idempotency-key"] = spec.idempotencyKey;
      const response = await this.#fetchWithTimeout(
        `${this.#baseUrl}${spec.path}`,
        {
          method: spec.method,
          headers,
          redirect: "manual",
          signal: controller.signal,
          ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
        },
        controller,
      );
      return await this.#readResponse(response, attempt, controller);
    } catch (error) {
      const timedOut =
        controller.signal.aborted ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
      return {
        ok: false,
        status: null,
        code: timedOut ? "timeout" : "network_error",
        message: this.#clean(
          timedOut
            ? `request timed out after ${this.#timeoutMs}ms`
            : `network error: ${safeErrorMessage(error)}`,
        ),
        retryable: true,
        attempts: attempt,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Race the fetch against the abort so a fetch impl ignoring the signal still times out. */
  #fetchWithTimeout(
    url: string,
    init: RequestInit,
    controller: AbortController,
  ): Promise<Response> {
    return this.#raceAbort(
      Promise.resolve().then(() => this.#fetchImpl(url, init)), controller);
  }

  /**
   * Race any async step (fetch, body-stream read, response.text()) against
   * the attempt timeout. A body stream that stalls after headers — or an
   * injected fetch whose stream ignores the AbortSignal — must surface as
   * code "timeout", never hang the attempt forever.
   */
  #raceAbort<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
    // If the timeout wins, a late rejection must not go unhandled.
    promise.catch(() => undefined);
    return Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        const onAbort = (): void =>
          reject(Object.assign(new Error("request timed out"), { name: "AbortError" }));
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  }

  async #readResponse(
    response: Response, attempt: number, controller: AbortController,
  ): Promise<HttpResult> {
    const status = response.status;
    if (status >= 300 && status < 400) {
      return this.#fail(attempt, status, "redirect_not_followed",
        `connector returned redirect ${status}; redirects are never followed`, false);
    }
    let text: string;
    try {
      text = await this.#readCapped(response, controller);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "response_too_large";
      const timedOut = controller.signal.aborted ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
      if (timedOut && !tooLarge) {
        return this.#fail(attempt, status, "timeout",
          `request timed out after ${this.#timeoutMs}ms`, true);
      }
      return this.#fail(attempt, status,
        tooLarge ? "response_too_large" : "network_error",
        tooLarge
          ? `connector response exceeded ${this.#maxResponseBytes} bytes`
          : `failed reading connector response: ${this.#clean(safeErrorMessage(error))}`,
        !tooLarge);
    }
    let data: unknown = null;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        return this.#fail(attempt, status, "invalid_json",
          "connector returned a non-JSON response body", false);
      }
    }
    if (status < 200 || status >= 300) {
      const retryable = status === 429 || status >= 500;
      const detail = this.#errorDetail(data);
      const failure = this.#fail(attempt, status, `http_${status}`,
        detail ?? `connector returned HTTP ${status}`, retryable);
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      return retryAfterMs === null || failure.ok ? failure : { ...failure, retryAfterMs };
    }
    if (data !== null && typeof data !== "object") {
      return this.#fail(attempt, status, "invalid_response",
        "connector JSON response must be an object or array", false);
    }
    if (
      data !== null && !Array.isArray(data) &&
      (data as Record<string, unknown>).ok === false
    ) {
      const detail = this.#errorDetail(data);
      return this.#fail(attempt, status, "connector_error",
        detail ?? "connector reported ok:false", false);
    }
    return { ok: true, status, data, attempts: attempt };
  }

  async #readCapped(response: Response, controller: AbortController): Promise<string> {
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > this.#maxResponseBytes) {
      throw new Error("response_too_large");
    }
    const body = response.body;
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await this.#raceAbort(reader.read(), controller);
          if (done) break;
          total += value.byteLength;
          if (total > this.#maxResponseBytes) {
            throw new Error("response_too_large");
          }
          chunks.push(value);
        }
      } catch (error) {
        // Stop a stalled/oversized stream so the socket is not held open.
        // Fire-and-forget: awaiting cancel() on a stalled stream could
        // itself hang and defeat the timeout that brought us here.
        void reader.cancel().catch(() => undefined);
        throw error;
      } finally {
        try { reader.releaseLock(); } catch { /* read still pending after cancel */ }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(merged);
    }
    const text = await this.#raceAbort(response.text(), controller);
    if (new TextEncoder().encode(text).byteLength > this.#maxResponseBytes) {
      throw new Error("response_too_large");
    }
    return text;
  }

  #errorDetail(data: unknown): string | null {
    if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    for (const key of ["error", "message", "detail"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return this.#clean(value.trim().slice(0, 300));
      }
      if (value !== null && typeof value === "object") {
        const nested = (value as Record<string, unknown>).message;
        if (typeof nested === "string" && nested.trim().length > 0) {
          return this.#clean(nested.trim().slice(0, 300));
        }
      }
    }
    return null;
  }

  #fail(
    attempts: number, status: number | null, code: string, message: string, retryable: boolean,
  ): HttpResult {
    return { ok: false, status, code, message: this.#clean(message), retryable, attempts };
  }

  #clean(text: string): string {
    return redactSensitive(text, [this.#token]);
  }
}

function parseRetryAfter(header: string | null): number | null {
  // Trim first: " 2 " is a valid delay-seconds, but a whitespace-only
  // header must not parse as Number(" ") === 0 (immediate retry).
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}
