/**
 * General per-IP + global rate limiting (Batch C security) for the
 * authenticated Brain routes that cost work or hold connections:
 * execute (incl. approve/dismiss), events ingest, desktop heartbeat,
 * stream opens. Chat keeps its own limiter in chatHttp.ts (same
 * shape); failed auth keeps authRateLimit.ts.
 *
 * Sliding window, in-memory, single-process (a multi-instance
 * deployment needs the same limits at its edge/proxy). Tracked IPs
 * are capped; the global cap still applies beyond the tracking cap,
 * so spoofed-source floods stay bounded in memory and in total.
 *
 * Client IP: the socket address, unless trustProxy is enabled
 * (GUARDKO_TRUST_PROXY=1), in which case the FIRST X-Forwarded-For
 * hop is used when it parses as an IP. Only enable trustProxy behind
 * a reverse proxy that sets/overwrites X-Forwarded-For itself —
 * otherwise clients can spoof the header to dodge per-IP limits
 * (the global cap still binds).
 */
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

export type RateLimitRoute = "execute" | "events" | "heartbeat" | "stream" | "transcribe" | "pc";

export interface RouteRateLimit {
  /** Requests per window per client IP. */
  readonly perIp: number;
  /** Requests per window across all IPs. */
  readonly global: number;
}

/**
 * Defaults per minute. Sized for the real clients with headroom:
 * desktop heartbeats every 30s (2/min), daemon event ingest is
 * cooldown-bound, execute is human/LLM-paced, stream opens are
 * reconnect-paced. Abuse from one IP or in aggregate still stops.
 */
export const DEFAULT_ROUTE_RATE_LIMITS: Readonly<Record<RateLimitRoute, RouteRateLimit>> =
  Object.freeze({
    execute: Object.freeze({ perIp: 60, global: 300 }),
    events: Object.freeze({ perIp: 120, global: 600 }),
    heartbeat: Object.freeze({ perIp: 120, global: 600 }),
    stream: Object.freeze({ perIp: 30, global: 120 }),
    transcribe: Object.freeze({ perIp: 30, global: 120 }),
    pc: Object.freeze({ perIp: 120, global: 300 }),
  });

export const RATE_LIMIT_WINDOW_MS = 60_000;
/** Concurrent SSE/WebSocket streams (in addition to open-rate). */
export const DEFAULT_STREAM_MAX_CONCURRENT_PER_IP = 10;
export const DEFAULT_STREAM_MAX_CONCURRENT_GLOBAL = 100;
const MAX_TRACKED_IPS = 4_096;

/** Client IP for rate limiting; see trustProxy caveat above. */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (!trustProxy) return remote;
  const header = req.headers["x-forwarded-for"];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return remote;
  const firstHop = raw.split(",")[0]?.trim() ?? "";
  return isIP(firstHop) ? firstHop : remote;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/** Sliding-window limiter for one route (per-IP + global). */
export class RouteRateLimiter {
  readonly #perIpLimit: number;
  readonly #globalLimit: number;
  readonly #windowMs: number;
  readonly #hits = new Map<string, number[]>();
  #globalHits: number[] = [];
  #lastPruneMs = Number.NEGATIVE_INFINITY;

  constructor(limit: RouteRateLimit, windowMs = RATE_LIMIT_WINDOW_MS) {
    this.#perIpLimit = positiveInteger(limit.perIp, "rate limit perIp");
    this.#globalLimit = positiveInteger(limit.global, "rate limit global");
    this.#windowMs = positiveInteger(windowMs, "rate limit windowMs");
  }

  tryAcquire(ip: string, nowMs: number): RateLimitDecision {
    if (nowMs - this.#lastPruneMs >= 1_000 || this.#hits.size >= MAX_TRACKED_IPS) {
      this.#globalHits = this.#globalHits.filter((ts) => nowMs - ts < this.#windowMs);
      for (const [key, timestamps] of this.#hits) {
        const recent = timestamps.filter((ts) => nowMs - ts < this.#windowMs);
        if (recent.length === 0) this.#hits.delete(key);
        else if (recent.length !== timestamps.length) this.#hits.set(key, recent);
      }
      this.#lastPruneMs = nowMs;
    } else {
      this.#globalHits = this.#globalHits.filter((ts) => nowMs - ts < this.#windowMs);
    }
    const recent = (this.#hits.get(ip) ?? [])
      .filter((ts) => nowMs - ts < this.#windowMs);
    const retryAfter = (oldest: number | undefined): number =>
      Math.max(1, Math.ceil(((oldest ?? nowMs) + this.#windowMs - nowMs) / 1_000));
    if (recent.length >= this.#perIpLimit) {
      return { allowed: false, retryAfterSeconds: retryAfter(recent[0]) };
    }
    if (this.#globalHits.length >= this.#globalLimit) {
      return { allowed: false, retryAfterSeconds: retryAfter(this.#globalHits[0]) };
    }
    this.#globalHits.push(nowMs);
    if (this.#hits.has(ip) || this.#hits.size < MAX_TRACKED_IPS) {
      recent.push(nowMs);
      this.#hits.set(ip, recent);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

/** One limiter per route, built from defaults + caller overrides. */
export class RouteRateLimiters {
  readonly #limiters: Readonly<Record<RateLimitRoute, RouteRateLimiter>>;

  constructor(
    overrides: Partial<Record<RateLimitRoute, Partial<RouteRateLimit>>> = {},
    windowMs = RATE_LIMIT_WINDOW_MS,
  ) {
    const build = (route: RateLimitRoute): RouteRateLimiter =>
      new RouteRateLimiter(
        { ...DEFAULT_ROUTE_RATE_LIMITS[route], ...overrides[route] }, windowMs);
    this.#limiters = {
      execute: build("execute"),
      events: build("events"),
      heartbeat: build("heartbeat"),
      stream: build("stream"),
      transcribe: build("transcribe"),
      pc: build("pc"),
    };
  }

  tryAcquire(route: RateLimitRoute, ip: string, nowMs: number): RateLimitDecision {
    return this.#limiters[route].tryAcquire(ip, nowMs);
  }
}
