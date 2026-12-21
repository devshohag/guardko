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

/**
 * Downloads CV consent flow (live-test fix): the LLM found the PDF,
 * asked "upload korte chao?" in chat, the user said yes, and the LLM
 * just asked again — it never called pc.action, so no Confirm card
 * ever appeared and the upload never completed. Consent in chat now
 * deterministically creates the CONFIRMED pending approval through
 * the gate (the card tap is still the human approval; nothing
 * auto-approves), with no LLM call and no extra API cost.
 */
export const CV_CONSENT_TTL_MS = 10 * 60_000;
const CV_NEGATION = /\b(na|no|nope|thak|lagbe na|korbo na|koro na|don't|do not|stop|batil|cancel)\b|না|থাক|লাগবে না/i;
const CV_CONSENT = /^(yes|yeah|yep|ok|okay|ha|hya|hmm|thik ache|upload koro|upload koren|upload korechi|upload kore dau|koro|koren|check koro|dekho|হ্যাঁ|ঠিক আছে|আপলোড করো|করো)[\s!.]*$/i;
const CV_UPLOAD_INTENT =
  /(\b(cv|resume)\b|সিভি)[\s\S]{0,60}\b(upload|check|standard|dekho|dekh|pathao|nau|নাও)\b|\b(upload|check)\b[\s\S]{0,40}(\b(cv|resume)\b|সিভি)|downloads?[\s\S]{0,40}\b(cv|resume|pdf|upload)\b/i;
/** Accept/status asks ("accept korlam", "2 bar confirm korchi",
 *  "folder hoiche?") are deterministic state reads — the model
 *  invented a second security validation / repeat Confirm card and
 *  HTTP 503'd on them live. Zero API, exact pending/outcome truth.
 *  Chat accept is NOT approval: the Confirm card tap still gates. */
const STATUS_ASK = /(folder|confirm|accept|kaj|action)[\s\S]{0,40}(hoiche|hoise|holo|done|status|ki obostha|koto bar|2 bar|duibar)|^(ki obostha|status ki|hoiche\??|done\??)$/i;
export function isAcceptOrStatusAsk(message: string): boolean {
  const m = message.trim();
  if (m.length > 80) return false;
  if (/\b(accept|confirm)\b[\s\S]{0,30}\b(korlam|korchi|korechi|done)\b/i.test(m)) return true;
  if (STATUS_ASK.test(m)) return true;
  return /^(accept korlam|confirm korchi|2 bar confirm korchi|duibar confirm korchi)[\s!.]*$/i.test(m);
}
export function acceptStatusReply(state: BrainState): string {
  const pending = state.listPendingRecords();
  const outcome = state.lastActionOutcome();
  if (pending.length) {
    return `একটা Confirm card-ই আছে: ${pending[0]!.approval.summary}। Card-এ একবার Confirm tap করলেই হবে — chat-এ accept বললে approval হয় না, আর দ্বিতীয় card/security validation নাই।`;
  }
  if (outcome) {
    return outcome.success
      ? `হইছে — ${outcome.summary}। আবার Confirm লাগবে না।`
      : `হয় নাই — ${outcome.summary}। কারণ: ${outcome.detail || "execution failed"}। আবার চাইলে নতুন করে বলো, একটা Confirm card আসবে।`;
  }
  return "এখন কোনো pending Confirm card নাই, আর শেষ action-এর record-ও নাই। কাজটা আবার বললে একটা Confirm card দেব।";
}
export function isCvConsent(message: string): boolean {
  return !CV_NEGATION.test(message) && CV_CONSENT.test(message.trim());
}
export function isCvUploadIntent(message: string): boolean {
  return !CV_NEGATION.test(message) && CV_UPLOAD_INTENT.test(message);
}
/** Exact Downloads PDF filename from a pc.read gate body, or null. */
export function downloadsPdfFilename(body: Record<string, unknown>): string | null {
  const result = body.result as { data?: { first_pdf?: { filename?: unknown } } } | undefined;
  const name = result?.data?.first_pdf?.filename;
  return typeof name === "string" && /^[^\\/:*?"<>|]+\.pdf$/i.test(name) ? name : null;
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
  // Last Downloads PDF the desktop reported (name only), so a chat
  // "yes" can complete the upload without another LLM round-trip.
  let lastDownloadsCv: { filename: string; at: number } | null = null;
  return async (req, res, bodyValue) => {
    const input = bodyValue as {
      message?: unknown; client_message_id?: unknown;
      speech_raw_text?: unknown; speech_confidence?: unknown;
    } | null;
    const speech = typeof input?.speech_raw_text === "string" &&
        input.speech_raw_text.trim() && input.speech_raw_text.length <= 1000
      ? {
          rawText: input.speech_raw_text,
          ...(typeof input.speech_confidence === "number" &&
              Number.isFinite(input.speech_confidence)
            ? { confidence: Math.min(1, Math.max(0, input.speech_confidence)) }
            : {}),
        }
      : undefined;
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
    const nowMs = deps.now?.() ?? Date.now();
    if (isAcceptOrStatusAsk(message)) {
      const text = acceptStatusReply(deps.state);
      const reply = deps.state.addChat("assistant", text);
      deps.bus.publish("chat", { user: userMessage, reply });
      return finish(201, {
        message: userMessage, reply,
        llm: { mock: false, tier: "local", api_calls: 0, tool_calls: [] },
        character: deps.state.characterState(),
        ...deps.persistErrorField(),
      });
    }
    const rememberedCv = lastDownloadsCv &&
      nowMs - lastDownloadsCv.at < CV_CONSENT_TTL_MS ? lastDownloadsCv.filename : null;
    if ((rememberedCv && isCvConsent(message)) || isCvUploadIntent(message)) {
      // Auto-upload after yes: resolve the exact file (remembered, or
      // one deterministic pc.read), then create the Confirm card via
      // the gate. The LLM is not consulted, so it cannot loop asking.
      let filename = rememberedCv;
      let readError: string | null = null;
      if (!filename) {
        const { body } = await deps.executeViaGate({
          tool_id: "pc.read", risk_tier: "SILENT",
          params: { mode: "full_pc", read_query: "downloads_first_pdf" },
        });
        filename = downloadsPdfFilename(body);
        if (filename) lastDownloadsCv = { filename, at: nowMs };
        else readError = String(
          (body.result as { message?: unknown } | undefined)?.message ??
          body.reason ?? "Downloads folder read kora jay nai");
      }
      const bangla = /[ঀ-৿]|\b(koro|ache|tumi|amar|dekho|bolo)\b/i.test(message);
      let text: string;
      let toolCalls: Array<{ tool_id: string; decision: string }> = [];
      if (!filename) {
        text = bangla
          ? `Downloads folder theke CV PDF pawa jay nai (${readError}). Full PC mode on ache kina Settings-e dekho, tarpor abar bolo.`
          : `I could not read a CV PDF from Downloads (${readError}). Check Full PC mode is on in Settings, then ask again.`;
      } else {
        const { body } = await deps.executeViaGate({
          tool_id: "pc.action", risk_tier: "CONFIRMED",
          params: { action: "upload_cv_downloads", mode: "full_pc", element_name: filename },
        });
        toolCalls = [{ tool_id: "pc.action", decision: String(body.decision ?? "") }];
        text = body.needs_approval
          ? (bangla
            ? `ঠিক আছে — ${filename} আপলোডের Confirm card দিয়েছি। Card-এ Confirm চাপলেই CV upload হয়ে যাবে, তারপর আমি check করে বলব।`
            : `Done — I created the Confirm card to upload ${filename}. Tap Confirm and the CV uploads; then I can check it.`)
          : (bangla
            ? `CV upload শুরু করা গেল না (${String(body.reason ?? body.error ?? "unknown")}). Full PC mode on করে আবার বলো।`
            : `Could not start the CV upload (${String(body.reason ?? body.error ?? "unknown")}). Turn on Full PC mode and ask again.`);
      }
      const reply = deps.state.addChat("assistant", text);
      deps.bus.publish("chat", { user: userMessage, reply });
      return finish(201, {
        message: userMessage, reply,
        llm: { mock: false, tier: "local", api_calls: 0, tool_calls: toolCalls },
        character: deps.state.characterState(),
        ...deps.persistErrorField(),
      });
    }
    const llmReply = await deps.llm.reply({
      history,
      message,
      ...(speech ? { speech } : {}),
      executeTool: async (toolId, params) => {
        const tool = ALL_TOOLS.find((t) => t.id === toolId);
        const { body } = await deps.executeViaGate({
          tool_id: toolId,
          risk_tier: tool?.risk,
          params: { ...params },
        });
        if (toolId === "pc.read" && params.read_query === "downloads_first_pdf") {
          const filename = downloadsPdfFilename(body);
          if (filename) lastDownloadsCv = { filename, at: deps.now?.() ?? Date.now() };
        }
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
