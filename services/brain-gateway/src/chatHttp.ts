/**
 * POST /v1/chat handler: per-IP + global rate limit, synced history,
 * Gemini LLM reply. Model tool calls execute only through the injected
 * gate path (same as /v1/execute), so CONFIRMED calls register a pending
 * approval for the human Confirm card and never auto-approve.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ALL_TOOLS } from "@guardko/contracts";
import type { EventBus } from "./eventBus.js";
import { sendError, sendJson } from "./httpUtil.js";
import type { LlmRouterLike } from "./llmGemini.js";
import type { BrainState } from "./state.js";

export const DEFAULT_CHAT_RATE_LIMIT_PER_MINUTE = 30;
export const DEFAULT_CHAT_GLOBAL_RATE_LIMIT_PER_MINUTE = 120;
const CHAT_RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_CHAT_IPS = 4_096;

export interface ChatRateLimiterOptions {
  readonly perIpLimit?: number;
  readonly globalLimit?: number;
  readonly windowMs?: number;
  readonly maxTrackedIps?: number;
}

export interface ChatRateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Sliding-window chat limiter. The global cap bounds Gemini cost even if
 * requests arrive from many IPs; stale per-IP entries are pruned on every
 * decision so the hits map cannot grow without bound over time, and the
 * tracked-IP map itself is capped (the global cap still applies to IPs
 * beyond the tracking cap).
 */
export class ChatRateLimiter {
  readonly #perIpLimit: number;
  readonly #globalLimit: number;
  readonly #windowMs: number;
  readonly #maxTrackedIps: number;
  readonly #hits = new Map<string, number[]>();
  #globalHits: number[] = [];
  #lastPruneMs = Number.NEGATIVE_INFINITY;

  constructor(options: ChatRateLimiterOptions = {}) {
    this.#perIpLimit = positiveInteger(
      options.perIpLimit ?? DEFAULT_CHAT_RATE_LIMIT_PER_MINUTE,
      "chat rateLimitPerMinute");
    this.#globalLimit = positiveInteger(
      options.globalLimit ?? DEFAULT_CHAT_GLOBAL_RATE_LIMIT_PER_MINUTE,
      "chat globalRateLimitPerMinute");
    this.#windowMs = positiveInteger(
      options.windowMs ?? CHAT_RATE_WINDOW_MS, "chat rate windowMs");
    this.#maxTrackedIps = positiveInteger(
      options.maxTrackedIps ?? MAX_TRACKED_CHAT_IPS, "chat maxTrackedIps");
  }

  /** Drop timestamps outside the window; delete IPs left with none. */
  prune(nowMs: number): void {
    this.#globalHits = this.#globalHits.filter(
      (ts) => nowMs - ts < this.#windowMs);
    for (const [ip, timestamps] of this.#hits) {
      const recent = timestamps.filter((ts) => nowMs - ts < this.#windowMs);
      if (recent.length === 0) this.#hits.delete(ip);
      else if (recent.length !== timestamps.length) this.#hits.set(ip, recent);
    }
  }

  get trackedIpCount(): number {
    return this.#hits.size;
  }

  get globalCount(): number {
    return this.#globalHits.length;
  }

  tryAcquire(ip: string, nowMs: number): ChatRateLimitDecision {
    // Full-map prune at most once a second (or when the tracking cap is
    // hit); the global list and this IP's hits are filtered every time,
    // so decisions stay exact between full prunes.
    if (nowMs - this.#lastPruneMs >= 1_000 ||
        this.#hits.size >= this.#maxTrackedIps) {
      this.prune(nowMs);
      this.#lastPruneMs = nowMs;
    } else {
      this.#globalHits = this.#globalHits.filter(
        (ts) => nowMs - ts < this.#windowMs);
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
    if (this.#hits.has(ip) || this.#hits.size < this.#maxTrackedIps) {
      recent.push(nowMs);
      this.#hits.set(ip, recent);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export interface ChatHttpDeps {
  readonly state: BrainState;
  readonly bus: EventBus;
  readonly llm: LlmRouterLike;
  readonly executeViaGate: (
    action: unknown,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  readonly persistErrorField: () => { persist_error?: string };
  /** Rate-limit client IP (trust-proxy aware; default socket address). */
  readonly clientIp?: (req: IncomingMessage) => string;
  readonly now?: () => number;
  /** Chat messages per minute per IP (default 30). */
  readonly rateLimitPerMinute?: number;
  /** Chat messages per minute across all IPs (default 120). */
  readonly globalRateLimitPerMinute?: number;
}

export function createChatHandler(
  deps: ChatHttpDeps,
): (req: IncomingMessage, res: ServerResponse, bodyValue: unknown) => Promise<void> {
  const limiter = new ChatRateLimiter({
    ...(deps.rateLimitPerMinute !== undefined
      ? { perIpLimit: deps.rateLimitPerMinute } : {}),
    ...(deps.globalRateLimitPerMinute !== undefined
      ? { globalLimit: deps.globalRateLimitPerMinute } : {}),
  });
  const seenClientIds = new Map<string, Promise<{ status: number; payload: unknown }>>();
  return async (req, res, bodyValue) => {
    const input = bodyValue as { message?: unknown; client_message_id?: unknown } | null;
    const clientId = typeof input?.client_message_id === "string" &&
      /^[A-Za-z0-9-]{4,80}$/.test(input.client_message_id) ? input.client_message_id : null;
    if (clientId && seenClientIds.has(clientId)) {
      const prev = await seenClientIds.get(clientId)!;
      return sendJson(res, prev.status, prev.payload);
    }
    let settle: ((v: { status: number; payload: unknown }) => void) | null = null;
    if (clientId) {
      if (seenClientIds.size >= 200) seenClientIds.delete(seenClientIds.keys().next().value!);
      seenClientIds.set(clientId, new Promise((r) => { settle = r; }));
    }
    const finish = (status: number, payload: unknown, headers?: Record<string, string>) => {
      settle?.({ status, payload });
      return sendJson(res, status, payload, headers);
    };
    const message = typeof input?.message === "string" ? input.message.trim() : "";
    if (!message || message.length > 4000) {
      if (clientId) seenClientIds.delete(clientId);
      return sendError(res, 400, "message must be a non-empty string up to 4000 chars");
    }
    const ip = deps.clientIp?.(req) ?? req.socket.remoteAddress ?? "unknown";
    const decision = limiter.tryAcquire(ip, deps.now?.() ?? Date.now());
    if (!decision.allowed) {
      return finish(429, { error: "chat rate limit exceeded" },
        { "retry-after": String(decision.retryAfterSeconds) });
    }
    const history = deps.state.chatHistory(50);
    const userMessage = deps.state.addChat("user", message);
    const llmReply = await deps.llm.reply({
      history,
      message,
      executeTool: async (toolId, params) => {
        const tool = ALL_TOOLS.find((t) => t.id === toolId);
        const { body } = await deps.executeViaGate({
          tool_id: toolId,
          risk_tier: tool?.risk,
          params: { ...params },
        });
        return body;
      },
    });
    const reply = deps.state.addChat("assistant", llmReply.text.slice(0, 4000));
    deps.bus.publish("chat", { user: userMessage, reply });
    return finish(201, {
      message: userMessage,
      reply,
      llm: {
        mock: llmReply.mock,
        ...(llmReply.model ? { model: llmReply.model } : {}),
        ...(llmReply.provider ? { provider: llmReply.provider } : {}),
        ...(llmReply.tier ? { tier: llmReply.tier } : {}),
        ...(llmReply.api_calls !== undefined
          ? { api_calls: llmReply.api_calls } : {}),
        ...(llmReply.estimated_tokens !== undefined
          ? { estimated_tokens: llmReply.estimated_tokens } : {}),
        tool_calls: llmReply.tool_calls,
        ...(llmReply.error ? { error: llmReply.error } : {}),
      },
      character: deps.state.characterState(),
      ...deps.persistErrorField(),
    });
  };
}
