/**
 * Minimal-cost API router (Step 2): BYO key, cloud only, no local model.
 *
 * 4 tiers, cheapest first:
 *  Tier 0 local  — deterministic commands (threats/metrics/audit/mail
 *                  queue/help) execute via the gate with zero API cost.
 *  Tier 1 cache  — identical repeat chat (same history+message) within
 *                  TTL returns the cached no-tool reply, zero API cost.
 *  Tier 2 small  — default small model for normal chat/tool work.
 *  Tier 3 big    — big model only on explicit request, complex/long
 *                  asks, or small-model failure (and only if configured
 *                  distinct from small).
 * Per-task budget caps API calls + estimated tokens; exceeding it
 * stops before the next paid call. Keys are BYO per provider, sent
 * only in headers by the adapters, redacted from every error/reply.
 */
import { createHash } from "node:crypto";
import { getTool } from "@guardko/contracts";
import {
  isPrivateOrNonPublicHost,
  validateConnectorBaseUrl,
} from "./connectorUrl.js";
import { strictEnvFlag } from "./envFlag.js";
import type { FetchImpl } from "./httpClient.js";
import {
  HttpLlmAdapter,
  LLM_PROVIDERS,
  PROVIDER_DEFAULTS,
  type AdapterRequest,
  type LlmAdapter,
  type LlmProviderId,
} from "./llmAdapters.js";
import {
  GeminiLlmRouter,
  fallbackReplyFor,
  normalizeGeminiModel,
  isBanglaOrBanglish,
  stubReplyFor,
  LLM_SYSTEM_PROMPT,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_CALLS_TOTAL,
  MAX_TOOL_ROUNDS,
  type LlmReply,
  type TtsResult,
  type LlmToolCallRecord,
  type LlmToolExecutor,
} from "./llmGemini.js";
import { redactSensitive, redactToolResult, safeErrorMessage } from "./redact.js";
import { liveModelsFromEnv } from "./realtimeSession.js";
import { parseOpenAppIntent } from "./appMatch.js";
import {
  clarificationQuestion,
  repairSpeechText,
  speechNeedsClarification,
  speechRefinementMessage,
  type SpeechRepair,
} from "./speechRepair.js";
import type { ChatMessage } from "./state.js";

export type { LlmProviderId };
export const DEFAULT_TASK_BUDGET_TOKENS = 20_000;
export const DEFAULT_TASK_MAX_API_CALLS = 6;
export const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 200;
const MAX_REPLY_CHARS = 4_000;
const MAX_TOOL_RESULT_CHARS = 8_000;

export interface LlmSettings {
  readonly provider: LlmProviderId;
  readonly apiKey: string;
  readonly smallModel: string;
  readonly bigModel: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly deadlineMs: number;
  readonly budgetTokens: number;
  readonly maxApiCalls: number;
  readonly cacheTtlMs: number;
  readonly allowPrivateBase: boolean;
  readonly ttsModel?: string;
  readonly ttsVoice?: string;
}

/** Redacted settings summary safe to show/log (never the key). */
export function llmSettingsSummary(s: LlmSettings): Record<string, unknown> {
  return {
    provider: s.provider,
    key_configured: s.apiKey.length > 0,
    small_model: s.smallModel,
    big_model: s.bigModel,
    base_host: new URL(s.baseUrl).hostname,
    budget_tokens: s.budgetTokens,
    max_api_calls: s.maxApiCalls,
    cache_ttl_ms: s.cacheTtlMs,
  };
}

function numEnv(
  env: NodeJS.ProcessEnv, name: string, fallback: number,
  min: number, max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

function modelId(value: string, name: string): string {
  const model = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) {
    throw new Error(`${name} must be a plain model id`);
  }
  return model;
}

/** Provider settings from env; BYO key per provider, no local model. */
export function llmSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): LlmSettings {
  const rawProvider = env.GUARDKO_LLM_PROVIDER?.trim().toLowerCase();
  let provider: LlmProviderId;
  if (rawProvider) {
    if (!(LLM_PROVIDERS as readonly string[]).includes(rawProvider)) {
      throw new Error(
        `GUARDKO_LLM_PROVIDER must be one of ${LLM_PROVIDERS.join(", ")} ` +
        "(local models are not supported)");
    }
    provider = rawProvider as LlmProviderId;
  } else {
    // Back-compat: Gemini default; another provider's key alone selects it.
    provider = "gemini";
    if (!env.GEMINI_API_KEY?.trim() && !env.GUARDKO_LLM_API_KEY?.trim()) {
      for (const candidate of LLM_PROVIDERS.slice(1)) {
        if (PROVIDER_DEFAULTS[candidate].keyEnv.some((n) => env[n]?.trim())) {
          provider = candidate;
          break;
        }
      }
    }
  }
  const defaults = PROVIDER_DEFAULTS[provider];
  const apiKey = env.GUARDKO_LLM_API_KEY?.trim() ||
    defaults.keyEnv.map((n) => env[n]?.trim()).find(Boolean) || "";
  if (apiKey && (/\s/.test(apiKey) || apiKey.length < 16)) {
    throw new Error(`${defaults.keyEnv[0]} looks invalid (whitespace or too short)`);
  }
  if (strictEnvFlag(env, "GUARDKO_REQUIRE_LLM") === true && !apiKey) {
    throw new Error(
      `GUARDKO_REQUIRE_LLM=1 but no API key is set for provider ${provider} ` +
      `(set ${defaults.keyEnv[0]} or GUARDKO_LLM_API_KEY)`);
  }
  const allowPrivateBase =
    provider === "gemini" &&
    strictEnvFlag(env, "GEMINI_ALLOW_PRIVATE_BASE") === true;
  const baseUrl = validateConnectorBaseUrl(
    "GUARDKO_LLM_BASE_URL",
    env.GUARDKO_LLM_BASE_URL?.trim() ||
      (provider === "gemini" ? env.GEMINI_BASE_URL?.trim() : "") ||
      defaults.baseUrl);
  if (!allowPrivateBase && isPrivateOrNonPublicHost(new URL(baseUrl).hostname)) {
    throw new Error(
      "GUARDKO_LLM_BASE_URL must be a public cloud API host " +
      "(local model endpoints are not supported)");
  }
  const smallModel = modelId(
    provider === "gemini"
      ? normalizeGeminiModel(env.GUARDKO_LLM_SMALL_MODEL?.trim() ||
          env.GEMINI_MODEL?.trim() || defaults.smallModel)
      : env.GUARDKO_LLM_SMALL_MODEL?.trim() || defaults.smallModel,
    "GUARDKO_LLM_SMALL_MODEL");
  const bigModel = modelId(
    provider === "gemini"
      ? normalizeGeminiModel(env.GUARDKO_LLM_BIG_MODEL?.trim() || defaults.bigModel)
      : env.GUARDKO_LLM_BIG_MODEL?.trim() || defaults.bigModel,
    "GUARDKO_LLM_BIG_MODEL");
  return {
    provider,
    apiKey,
    smallModel,
    bigModel,
    baseUrl,
    timeoutMs: numEnv(env,
      provider === "gemini" ? "GEMINI_TIMEOUT_MS" : "GUARDKO_LLM_TIMEOUT_MS",
      30_000, 1_000, 120_000),
    deadlineMs: numEnv(env,
      provider === "gemini" ? "GEMINI_DEADLINE_MS" : "GUARDKO_LLM_DEADLINE_MS",
      90_000, 100, 300_000),
    budgetTokens: Math.floor(numEnv(env, "GUARDKO_LLM_TASK_BUDGET_TOKENS",
      DEFAULT_TASK_BUDGET_TOKENS, 500, 1_000_000)),
    maxApiCalls: Math.floor(numEnv(env, "GUARDKO_LLM_TASK_MAX_API_CALLS",
      DEFAULT_TASK_MAX_API_CALLS, 1, 20)),
    cacheTtlMs: Math.floor(numEnv(env, "GUARDKO_LLM_CACHE_TTL_MS",
      DEFAULT_CACHE_TTL_MS, 0, 3_600_000)),
    allowPrivateBase,
    ...(env.GEMINI_TTS_MODEL?.trim()
      ? { ttsModel: modelId(env.GEMINI_TTS_MODEL, "GEMINI_TTS_MODEL") } : {}),
    ...(env.GEMINI_TTS_VOICE?.trim() ? { ttsVoice: env.GEMINI_TTS_VOICE.trim() } : {}),
  };
}

/** Tier 0 deterministic commands: phrase -> zero-param SILENT tool. */
const LOCAL_COMMANDS: readonly { pattern: RegExp; toolId: string; label: string }[] = [
  { pattern: /\b(threats?|active threats?)\b|threat ache|হুমকি/i,
    toolId: "kella.get_active_threats", label: "Active threats" },
  { pattern: /\baudit (log )?summary\b|audit dekhao/i,
    toolId: "kella.audit_log_summary", label: "Audit summary" },
  { pattern: /\b(vps metrics|server metrics|cpu|ram|disk)\b|vps obostha/i,
    toolId: "vps.metrics", label: "VPS metrics" },
  { pattern: /\bmail queue\b|mail queue status/i,
    toolId: "mailmon.mail_queue_status", label: "Mail queue" },
];
const HELP_PATTERN = /^(help|ki korte paro|what can you do)\??$/i;

/** Open-Gmail intent (live-test fix): "mail/Gmail open koro",
 *  "Edge-e Gmail kholo", "login korai ache open kor" must call the
 *  pc.action open_app tool — the model kept refusing ("I cannot log
 *  in, do it yourself") instead of opening the already-logged-in
 *  inbox. Deterministic Tier 0, zero API cost; Confirm card still
 *  gates execution. Password/OTP are never typed by Guardko. */
const MAIL_WORD = /\b(gmail|g-?mail|mail|inbox|e-?mail)\b|মেইল|জিমেইল|ইনবক্স/i;
const OPEN_WORD =
  /\b(open|kholo|khol|khule|chalu|login|dekhao|show|launch|start)\b|খোল|খুল|চালু|দেখাও|লগইন/i;
const BROWSER_WORD = /\b(edge|chrome|firefox|browser)\b|ব্রাউজার/i;
export function parseOpenGmailIntent(
  message: string,
  history: readonly { text: string }[] = [],
): { app: string; url: string } | null {
  const m = message.trim();
  if (m.length > 160) return null;
  const app = /\bchrome\b/i.test(m) ? "chrome"
    : /\bfirefox\b/i.test(m) ? "firefox" : "edge";
  if (MAIL_WORD.test(m) && (OPEN_WORD.test(m) || BROWSER_WORD.test(m))) {
    return { app, url: "https://mail.google.com/" };
  }
  // Follow-up "open kor, login korai ache" after mail/browser talk.
  if (OPEN_WORD.test(m) && /\blogin\b|লগইন/i.test(m) &&
      history.slice(-6).some((h) => MAIL_WORD.test(h.text) || BROWSER_WORD.test(h.text))) {
    return { app, url: "https://mail.google.com/" };
  }
  return null;
}
export function parseOpenBrowserIntent(message: string): { app: string } | null {
  const m = message.trim();
  if (m.length > 120 || MAIL_WORD.test(m)) return null;
  if (!BROWSER_WORD.test(m) || !OPEN_WORD.test(m)) return null;
  return { app: /\bchrome\b/i.test(m) ? "chrome" : /\bfirefox\b/i.test(m) ? "firefox" : "edge" };
}
/** Mail detail/report ask ("ইমেইলের ডিটেইল বলতে পারবে?") must not
 *  depend on the model tool loop — that path failed live with a
 *  generic model error. Deterministic mail.reply_check, honest
 *  mock/not-connected wording, zero API cost. Open/send excluded. */
export function parseMailDetailIntent(message: string): boolean {
  const m = message.trim();
  if (m.length > 160 || !MAIL_WORD.test(m)) return false;
  if (/\b(open|kholo|send|pathao|login)\b|খোল|পাঠাও|লগইন/i.test(m)) return false;
  return /(detail|details|report|check|summary|unread|inbox|reply)/i.test(m) ||
    /ডিটেইল|রিপোর্ট|চেক|দেখাও|বলতে পার|বলো|কী আছে|কি আছে/.test(m);
}
export function parseReportIntent(message: string): boolean {
  const m = message.trim();
  return m.length <= 120 && /(\breport\b|রিপোর্ট)/i.test(m) &&
    /(\b(dau|dao|de|dekhao|show|give|daily|ajker|today)\b|দাও|দেখাও|আজকের)/i.test(m);
}
export function parseJobsIntent(
  message: string,
  history: readonly { role?: string; text?: string }[] = [],
): { query: string } | null {
  const m = message.trim();
  if (m.length > 200) return null;
  // Voice/Banglish mishearings from live use: "linked", "serrch",
  // "edges theke linked open ache tui job serrch korte pari asp
  // .net er?" must still be a job search, not a model question.
  const jobWord = /(\b(linkedin|linked|linkdin|jobs?|chakri)\b|লিংকডইন|চাকরি)/i;
  const actWord = /(\b(search|serrch|serch|find|khujo|koro|kore|note|summary|shortlist)\b|খুঁজ|নোট)/i;
  if (jobWord.test(m) && actWord.test(m)) {
    const query = m
      .replace(/linkedin|linked|linkdin|jobs?|search|serrch|serch|find|summary|note|shortlist|koro|kore|khujo|theke|ekta|amar|jonno|please|dau|dao|edges?|open|ache|tui|korte|pari|parba|er|ki/gi, " ")
      .replace(/[^\w#+.\s-]/g, " ").replace(/\s+/g, " ").trim();
    return { query };
  }
  // Follow-up "koro / ha koro" right after a job-search question:
  // the model asked "search korbo?", user said do it — execute,
  // do not ask again. Query comes from that history turn.
  if (/^(ha|hmm|ok|okay|koro|kor|yes|হ্যাঁ|করো|কর)[\s.!]*$/i.test(m)) {
    const prev = [...history].reverse().find((h) =>
      jobWord.test(h.text ?? "") && /(asp|\.net|c#|developer|engineer|job|chakri|চাকরি)/i.test(h.text ?? ""));
    if (prev) {
      const tech = (prev.text ?? "").match(/asp\s*\.?\s*net|c#|\.net|node|react|angular|python|java/i);
      return { query: tech ? `${tech[0].replace(/\s+/g, "")} developer` : "" };
    }
  }
  return null;
}
/** Create-folder intent (live-test fix): "local-e folder banate
 *  paris?", "D drive-e test folder banau" must call pc.action
 *  create_folder — the model refused ("use Explorer yourself").
 *  Deterministic Tier 0, zero API; Confirm card gates execution.
 *  No name/path -> folder:null, handler asks only for the name. */
export function parseCreateFolderIntent(message: string): { folder: string | null } | null {
  const m = message.trim();
  if (m.length > 200) return null;
  if (!/(\bfolder\b|\bfodler\b|ফোল্ডার)/i.test(m)) return null;
  if (!/(banau|banao|banate|banabi|baniye|create|make|bana|বানাও|বানাতে|বানিয়ে|তৈরি)/i.test(m)) return null;
  const explicit = m.match(/[A-Za-z]:\\[^\s"']+/);
  if (explicit) {
    return { folder: explicit[0].replace(/[.,;!?]+$/, "") };
  }
  const stop = new Set(["folder", "fodler", "banau", "banao", "banate", "create", "make",
    "local", "drive", "paris", "parba", "koro", "kor", "ekta", "amar", "name", "nam",
    "a", "vai", "bhai", "tui", "tumi", "ki", "please", "on", "in", "the", "e", "te"]);
  const quoted = m.match(/["']([A-Za-z0-9][A-Za-z0-9._-]{0,60})["']/);
  const before = m.match(/([A-Za-z0-9][A-Za-z0-9._-]{0,60})\s+(?:folder|fodler)\b/i);
  const after = m.match(/(?:folder|fodler)\s+(?:name\s+|nam\s+)?([A-Za-z0-9][A-Za-z0-9._-]{0,60})/i);
  const named = m.match(/([A-Za-z0-9][A-Za-z0-9._-]{0,60})\s+(?:name-e|nam-e|name|nam)\b/i);
  const name = [quoted?.[1], named?.[1], before?.[1], after?.[1]]
    .find((n) => n && !stop.has(n.toLowerCase()));
  if (!name) return { folder: null };
  const drive = (m.match(/\b([A-Za-z])\s*drive\b/i)?.[1] ?? "D").toUpperCase();
  return { folder: `${drive}:\\${name}` };
}
const BIG_PATTERN =
  /\b(big model|deep think|boro model|complex|architecture|debug|analy[sz]e|compare|plan koro)\b/i;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface CacheEntry { readonly reply: LlmReply; readonly expiresAt: number }

export class ApiRouter {
  mock: boolean;
  model: string;
  provider: LlmProviderId;
  settings: LlmSettings;
  readonly #fetchImpl: FetchImpl | undefined;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheEntry>();
  #geminiSmall: GeminiLlmRouter | undefined;
  #geminiBig: GeminiLlmRouter | undefined;
  #adapter: LlmAdapter | undefined;

  constructor(
    settings: LlmSettings,
    options: { fetchImpl?: FetchImpl; now?: () => number } = {},
  ) {
    this.settings = settings;
    this.provider = settings.provider;
    this.model = settings.smallModel;
    this.mock = settings.apiKey.length === 0;
    this.#fetchImpl = options.fetchImpl;
    this.#now = options.now ?? Date.now;
  }

  summary(): Record<string, unknown> {
    return llmSettingsSummary(this.settings);
  }

  /** Gemini Live realtime core config; key never leaves Brain. */
  realtimeConfig(): { provider: string; apiKey: string; models: string[] } {
    return {
      provider: this.settings.provider,
      apiKey: this.settings.provider === "gemini" ? this.settings.apiKey : "",
      models: liveModelsFromEnv(process.env),
    };
  }

  /** Wizard BYO key (Step 6): reconfigure in memory for this Brain
   *  session only. Never persisted, never logged; Brain restart
   *  returns to env config. Provider defaults replace models/base
   *  URL; timeout/budget/cache settings are preserved. */
  configureSession(input: { provider: string; apiKey?: string; model?: string }):
    Record<string, unknown> {
    const provider = String(input.provider ?? "").trim().toLowerCase();
    if (!(LLM_PROVIDERS as readonly string[]).includes(provider)) {
      throw new Error(`provider must be one of ${LLM_PROVIDERS.join(", ")}`);
    }
    const suppliedKey = String(input.apiKey ?? "").trim();
    if (suppliedKey && (suppliedKey.length < 16 || suppliedKey.length > 512 || /\s/.test(suppliedKey))) {
      throw new Error("api_key looks invalid (16-512 chars, no spaces)");
    }
    // Model-only change may reuse the current key only for the same
    // provider; switching provider always needs that provider's key.
    const apiKey = suppliedKey ||
      (provider === this.settings.provider ? this.settings.apiKey : "");
    if (!apiKey) {
      throw new Error("api_key is required when switching provider or no key is configured");
    }
    const defaults = PROVIDER_DEFAULTS[provider as LlmProviderId];
    const smallModel = input.model?.trim()
      ? modelId(provider === "gemini"
          ? normalizeGeminiModel(input.model) : input.model, "model")
      : defaults.smallModel;
    this.settings = { ...this.settings, provider: provider as LlmProviderId,
      apiKey, smallModel, bigModel: defaults.bigModel,
      baseUrl: defaults.baseUrl, allowPrivateBase: false };
    this.provider = this.settings.provider;
    this.model = this.settings.smallModel;
    this.mock = false;
    this.#geminiSmall = undefined; this.#geminiBig = undefined;
    this.#adapter = undefined; this.#cache.clear();
    return { ...this.summary(), session_only: true };
  }

  /** Cloud voice: Gemini audio transcription (small model, BYO key).
   *  Non-Gemini providers have no audio path yet: honest mock, desktop
   *  falls back to Web Speech. */
  async transcribe(input: {
    readonly audioBase64: string; readonly mimeType: string;
    readonly languageHint?: string;
  }) {
    if (this.mock || this.provider !== "gemini") {
      return { text: "", raw_text: "", repaired_text: "", confidence: 0,
        language: "unknown", mock: true };
    }
    return this.#gemini(false).transcribe(input);
  }

  /** Cloud TTS (Gemini speech): Bangla replies speak even when the
   *  PC has no Bangla voice. Non-Gemini/mock -> honest mock, desktop
   *  falls back to local speechSynthesis. */
  async synthesize(input: {
    readonly text: string; readonly language?: string;
  }): Promise<TtsResult> {
    if (this.mock || this.provider !== "gemini") {
      return { audioBase64: "", mimeType: "", mock: true,
        language: input.language ?? "en-US" };
    }
    return this.#gemini(false).synthesize(input);
  }

  async reply(input: {
    readonly history: readonly ChatMessage[];
    readonly message: string;
    readonly executeTool: LlmToolExecutor;
    /** Voice turns: raw transcript + confidence from /v1/transcribe. */
    readonly speech?: { readonly rawText: string; readonly confidence?: number };
  }): Promise<LlmReply> {
    const message = input.message.trim();
    const repair: SpeechRepair | null = input.speech
      ? repairSpeechText(input.speech.rawText, input.speech.confidence)
      : null;
    // Speech repair gate: low-confidence command-like voice asks
    // first — no deterministic execution, no model guess.
    if (repair && speechNeedsClarification(repair)) {
      return {
        text: clarificationQuestion(repair, isBanglaOrBanglish(message)),
        mock: false, tool_calls: [], provider: this.provider,
        tier: "local", api_calls: 0, estimated_tokens: 0,
      };
    }
    // Tier 0 open-Gmail: deterministic tool call, never a refusal.
    if (parseMailDetailIntent(message) && /(report|detail|রিপোর্ট|ডিটেইল)/i.test(message)) {
      return this.#mailDetail(message, input.executeTool);
    }
    const gmail = parseOpenGmailIntent(message, input.history);
    if (gmail) return this.#openGmail(message, gmail, input.executeTool);
    if (parseMailDetailIntent(message)) {
      return this.#mailDetail(message, input.executeTool);
    }
    const browser = parseOpenBrowserIntent(message);
    if (browser) return this.#openBrowser(message, browser.app, input.executeTool);
    const openApp = parseOpenAppIntent(message);
    if (openApp) return this.#openBrowser(message, openApp.app, input.executeTool);
    if (parseReportIntent(message)) return this.#report(message, input.executeTool);
    const folder = parseCreateFolderIntent(message);
    if (folder) return this.#createFolder(message, folder.folder, input.executeTool);
    const jobs = parseJobsIntent(message, input.history);
    if (jobs) {
      const folderText = [message, ...input.history.slice(-8).map((h) => h.text)].join(" ");
      const noteFolder = folderText.match(/[A-Za-z]:\\[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]+)*/)?.[0]
        ?.replace(/\\+/g, "\\");
      return this.#jobs(message, jobs.query, input.executeTool, noteFolder);
    }
    // Tier 0: deterministic local commands, zero API cost, gate-executed.
    const local = await this.#localCommand(message, input.executeTool);
    if (local) return local;
    if (this.mock) {
      return { text: stubReplyFor(message), mock: true, tool_calls: [],
        provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0 };
    }
    const wantBig = BIG_PATTERN.test(message) || message.length > 1_500;
    const tier = wantBig && this.settings.bigModel !== this.settings.smallModel
      ? "big" : "small";
    // Tier 1: cache identical repeat (no-tool replies only, see store).
    const cacheKey = this.#cacheKey(input.history, message, tier);
    const cached = this.#cacheGet(cacheKey);
    if (cached) return { ...cached, tier: "cache", api_calls: 0, estimated_tokens: 0 };
    // Per-task budget: estimate input cost before any paid call.
    const inputTokens = estimateTokens(
      LLM_SYSTEM_PROMPT + message +
      input.history.slice(-12).map((h) => h.text).join(" "));
    if (inputTokens > this.settings.budgetTokens) {
      return this.#budgetReply(tier, 0, inputTokens, message);
    }
    // Deterministic intent failed: LLM refinement/intent folds into
    // this same model call (raw + repaired + history + allowed
    // tools) — no extra API call for repair.
    const modelInput = repair
      ? { ...input, message: speechRefinementMessage(repair) }
      : input;
    let reply = await this.#callModel(tier, modelInput, inputTokens);
    // Tier 3 escalation: small failed -> one big attempt, budget permitting.
    const noEscalate = reply.error === "task_budget_exceeded" ||
      /HTTP (401|403)\b|api key|unauthorized|authentication/i.test(reply.error ?? "");
    if (tier === "small" && reply.error && !noEscalate && !reply.tool_calls.length &&
        this.settings.bigModel !== this.settings.smallModel &&
        (reply.api_calls ?? 0) < this.settings.maxApiCalls) {
      const big = await this.#callModel("big", modelInput, inputTokens);
      if (!big.error) reply = big;
    }
    if (!reply.error && reply.tool_calls.length === 0 && this.settings.cacheTtlMs > 0) {
      this.#cacheSet(cacheKey, reply);
    }
    return reply;
  }

  async #openGmail(
    message: string,
    gmail: { app: string; url: string },
    executeTool: LlmToolExecutor,
  ): Promise<LlmReply> {
    const response = await executeTool("pc.action", {
      action: "open_app", mode: "full_pc", app: gmail.app, url: gmail.url,
    });
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const bangla = isBanglaOrBanglish(message);
    const needsApproval = response.needs_approval === true ||
      decision === "NEEDS_APPROVAL";
    const failed = !needsApproval &&
      (response.success === false || response.executed === false);
    const detail = JSON.stringify(
      redactToolResult({ ...response }, [this.settings.apiKey])).slice(0, 300);
    const appName = gmail.app === "edge" ? "Edge"
      : gmail.app === "chrome" ? "Chrome" : "Firefox";
    const text = needsApproval
      ? (bangla
        ? `Confirm card-e tap koro, ${appName}-e Gmail khulbe। Login kora thakle inbox-i asbe; login page asle tumi nije login korba, password ami dibo na।`
        : `Tap Confirm and Gmail will open in ${appName}. If you're already signed in you'll see your inbox; if a sign-in page appears, you sign in yourself — I never type passwords.`)
      : failed
        ? (bangla
          ? `${appName}-e Gmail khulte parlam na — ${detail}`
          : `I couldn't open Gmail in ${appName} — ${detail}`)
        : (bangla
          ? `${appName}-e Gmail khule diyechi। Login kora thakle inbox dekhba।`
          : `Opened Gmail in ${appName}. If you're signed in, you'll see your inbox.`);
    return {
      text, mock: false,
      tool_calls: [{ tool_id: "pc.action", decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0,
    };
  }

  async #mailDetail(message: string, executeTool: LlmToolExecutor): Promise<LlmReply> {
    const response = await executeTool("mail.reply_check", {});
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const data = (response.data ?? response.result ?? {}) as Record<string, any>;
    const inner = (data.data ?? data) as Record<string, any>;
    const bangla = isBanglaOrBanglish(message);
    const mock = response.mock === true || data.mock === true ||
      inner.checked === false;
    let text: string;
    if (mock) {
      text = bangla
        ? "ইমেইল এখনো connect করা নেই, তাই detail check করতে পারিনি — inbox clear বলা যাবে না। Gmail open করে দেখতে পারো, অথবা mailbox app password setup করলে আমি report দেব।"
        : "Email isn't connected yet, so I couldn't check the details — I won't claim the inbox is clear. Open Gmail to look, or set up the mailbox app password and I'll report.";
    } else if (response.success === false || response.executed === false) {
      text = bangla ? "ইমেইল check করতে পারলাম না — mailbox setup/app password check করো।"
        : "I couldn't check email — check the mailbox setup/app password.";
    } else {
      const messages = Array.isArray(inner.messages) ? inner.messages : [];
      const lines = messages.slice(0, 5).map((m: any, i: number) =>
        `${i + 1}. ${String(m.subject ?? "(no subject)").slice(0, 120)} — ${String(m.from ?? "").slice(0, 80)}`);
      text = [bangla
        ? `ইমেইল detail: unread ${inner.unread ?? messages.length}টা।`
        : `Email details: ${inner.unread ?? messages.length} unread.`,
        ...lines].join("\n");
    }
    return { text, mock, tool_calls: [{ tool_id: "mail.reply_check", decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0 };
  }

  async #openBrowser(message: string, app: string, executeTool: LlmToolExecutor): Promise<LlmReply> {
    const response = await executeTool("pc.action", { action: "open_app", mode: "full_pc", app });
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const needs = response.needs_approval === true || decision === "NEEDS_APPROVAL";
    const failed = !needs && (response.success === false || response.executed === false);
    const name = ({edge:"Edge",chrome:"Chrome",firefox:"Firefox",notepad:"Notepad",calculator:"Calculator",explorer:"Explorer",vscode:"VS Code",word:"Word",excel:"Excel",powerpoint:"PowerPoint"} as Record<string,string>)[app] ?? app;
    return { text: needs ? `Confirm card-e tap koro, ${name} khulbe।`
      : failed ? `${name} khulte parlam na — Full PC mode on ache kina dekho।`
      : `${name} khule diyechi।`,
      mock: false, tool_calls: [{ tool_id: "pc.action", decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0 };
  }
  async #createFolder(
    message: string, folder: string | null, executeTool: LlmToolExecutor,
  ): Promise<LlmReply> {
    const bangla = isBanglaOrBanglish(message);
    if (!folder) {
      return { text: bangla
        ? "পারব — ফোল্ডারের নামটা বলো, যেমন: D drive-এ test folder বানাও। Confirm card-এ tap করলেই বানিয়ে দেব।"
        : "Yes — tell me the folder name, e.g. 'create test folder on D drive'. Tap Confirm and I'll create it.",
        mock: false, tool_calls: [], provider: this.provider,
        tier: "local", api_calls: 0, estimated_tokens: 0 };
    }
    const response = await executeTool("pc.action", {
      action: "create_folder", mode: "full_pc", folder,
    });
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const needs = response.needs_approval === true || decision === "NEEDS_APPROVAL";
    const failed = !needs && (response.success === false || response.executed === false);
    const detail = JSON.stringify(
      redactToolResult({ ...response }, [this.settings.apiKey])).slice(0, 300);
    return { text: needs
      ? (bangla ? `Confirm card-এ tap করো, ${folder} ফোল্ডার বানাব।`
        : `Tap Confirm and I'll create the folder ${folder}.`)
      : failed
        ? (bangla ? `${folder} ফোল্ডার বানাতে পারলাম না — ${detail}`
          : `I couldn't create ${folder} — ${detail}`)
        : (bangla ? `${folder} ফোল্ডার বানিয়ে দিয়েছি।`
          : `Created the folder ${folder}.`),
      mock: false, tool_calls: [{ tool_id: "pc.action", decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0 };
  }
  async #report(message: string, executeTool: LlmToolExecutor): Promise<LlmReply> {
    const response = await executeTool("assistant.daily_report", {});
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const data = (response.data ?? response.result ?? {}) as Record<string, unknown>;
    const inner = (data.data ?? data) as Record<string, unknown>;
    const report = typeof inner.report === "string" ? inner.report : "";
    const mock = response.mock === true || data.mock === true;
    return { text: report ? (mock ? `MOCK/DEMO report — live data na:\n${report}` : report)
      : "Report banate parlam na — Brain/connector check koro।",
      mock, tool_calls: [{ tool_id: "assistant.daily_report", decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0 };
  }
  async #jobs(message: string, queryIn: string, executeTool: LlmToolExecutor, noteFolder?: string): Promise<LlmReply> {
    let query = queryIn;
    if (!query) {
      const cv = await executeTool("cv.profile", {});
      const data = (cv.data ?? cv.result ?? {}) as Record<string, any>;
      const skills = data.data?.profile?.skills ?? data.profile?.skills ?? [];
      query = Array.isArray(skills) && skills.length ? skills.slice(0, 2).join(" ") : "software developer";
    }
    const response = await executeTool("jobs.search",
      { query, ...(noteFolder ? { note_folder: noteFolder } : {}) });
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const data = (response.data ?? response.result ?? {}) as Record<string, any>;
    const inner = data.data ?? data;
    const jobs = Array.isArray(inner.jobs) ? inner.jobs : [];
    const mock = response.mock === true || data.mock === true;
    const lines = jobs.slice(0, 5).map((j: any, i: number) => `${i + 1}. ${j.title} — ${j.company} ${j.url}`);
    return { text: [mock ? "MOCK/DEMO — live job fetch hoy nai।" :
      jobs.length ? `Live public remote jobs + LinkedIn search link (no LinkedIn login, no scraping) — ${query}:`
        : `Live public job APIs check korlam, ${query}-er matching listing ekhon pai nai। LinkedIn link theke nije dekho:`,
      ...lines, inner.linkedin_search_url ? `LinkedIn: ${inner.linkedin_search_url}` : "",
      inner.note_path ? `Note: ${inner.note_path} (1, 2, 3 sajano save hoiche)` : "Note save hoy nai।"].filter(Boolean).join("\n"),
      mock, tool_calls: [{ tool_id: "jobs.search", decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0 };
  }
  async #localCommand(
    message: string, executeTool: LlmToolExecutor,
  ): Promise<LlmReply | null> {
    if (HELP_PATTERN.test(message)) {
      return {
        text: isBanglaOrBanglish(message)
          ? "আমি Guardko। Threat check, VPS metrics, audit summary, mail queue — " +
            "এগুলো বললেই সাথে সাথে দেখব। এমনি কথাবার্তাও হবে।"
          : "I'm Guardko. Ask me for a threat check, VPS metrics, audit " +
            "summary or mail queue and I'll check right away. General chat works too.",
        mock: false, tool_calls: [], provider: this.provider,
        tier: "local", api_calls: 0, estimated_tokens: 0,
      };
    }
    // Only short command-like asks stay local; long/complex go to model.
    if (message.length > 80) return null;
    const command = LOCAL_COMMANDS.find((c) => c.pattern.test(message));
    if (!command) return null;
    const response = await executeTool(command.toolId, {});
    const decision = typeof response.decision === "string" ? response.decision : "ALLOW";
    const safe = redactToolResult({ ...response }, [this.settings.apiKey]);
    const detail = JSON.stringify(safe).slice(0, 600);
    const failed = response.success === false || response.executed === false;
    return {
      text: failed
        ? (isBanglaOrBanglish(message)
          ? `${command.label} check করতে পারলাম না — ${detail}`
          : `I couldn't check ${command.label} — ${detail}`)
        : `${command.label}: ${detail}`,
      mock: false,
      tool_calls: [{ tool_id: command.toolId, decision }],
      provider: this.provider, tier: "local", api_calls: 0, estimated_tokens: 0,
    };
  }

  #budgetReply(tier: "small" | "big", apiCalls: number, tokens: number, message = ""): LlmReply {
    return {
      text: isBanglaOrBanglish(message)
        ? "এই কাজের API budget শেষ — ছোট করে বলো, না হলে budget বাড়াও।"
        : "This task's API budget is used up — please ask more briefly or raise the budget.",
      mock: false, model: tier === "big"
        ? this.settings.bigModel : this.settings.smallModel,
      tool_calls: [], error: "task_budget_exceeded",
      provider: this.provider, tier, api_calls: apiCalls,
      estimated_tokens: tokens,
    };
  }

  async #callModel(
    tier: "small" | "big",
    input: {
      readonly history: readonly ChatMessage[];
      readonly message: string;
      readonly executeTool: LlmToolExecutor;
    },
    inputTokens: number,
  ): Promise<LlmReply> {
    const model = tier === "big" ? this.settings.bigModel : this.settings.smallModel;
    if (this.provider === "gemini") {
      const router = tier === "big" ? this.#gemini(true) : this.#gemini(false);
      const reply = await router.reply(input);
      return {
        ...reply, provider: this.provider, tier,
        api_calls: reply.api_calls ?? 0,
        estimated_tokens: reply.estimated_tokens ??
          inputTokens + estimateTokens(reply.text),
      };
    }
    return this.#adapterLoop(tier, model, input, inputTokens);
  }

  #gemini(big: boolean): GeminiLlmRouter {
    const existing = big ? this.#geminiBig : this.#geminiSmall;
    if (existing) return existing;
    const router = new GeminiLlmRouter({
      apiKey: this.settings.apiKey,
      model: big ? this.settings.bigModel : this.settings.smallModel,
      baseUrl: this.settings.baseUrl,
      timeoutMs: this.settings.timeoutMs,
      deadlineMs: this.settings.deadlineMs,
      maxApiCalls: this.settings.maxApiCalls,
      budgetTokens: this.settings.budgetTokens,
      ...(this.settings.allowPrivateBase ? { allowPrivateBase: true } : {}),
      ...(this.settings.ttsModel ? { ttsModel: this.settings.ttsModel } : {}),
      ...(this.settings.ttsVoice ? { ttsVoice: this.settings.ttsVoice } : {}),
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    });
    if (big) this.#geminiBig = router; else this.#geminiSmall = router;
    return router;
  }

  #getAdapter(): LlmAdapter {
    this.#adapter ??= new HttpLlmAdapter({
      provider: this.provider as Exclude<LlmProviderId, "gemini">,
      apiKey: this.settings.apiKey,
      baseUrl: this.settings.baseUrl,
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    });
    return this.#adapter;
  }

  /** Claude/OpenAI-compatible tool loop; same caps/gate as Gemini. */
  async #adapterLoop(
    tier: "small" | "big",
    model: string,
    input: {
      readonly history: readonly ChatMessage[];
      readonly message: string;
      readonly executeTool: LlmToolExecutor;
    },
    inputTokens: number,
  ): Promise<LlmReply> {
    const toolCalls: LlmToolCallRecord[] = [];
    const rounds: AdapterRequest["rounds"][number][] = [];
    let apiCalls = 0;
    let tokens = inputTokens;
    const deadlineAt = this.#now() + this.settings.deadlineMs;
    try {
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        if (apiCalls >= this.settings.maxApiCalls || tokens > this.settings.budgetTokens) {
          return { ...this.#budgetReply(tier, apiCalls, tokens, input.message), tool_calls: toolCalls };
        }
        const remaining = deadlineAt - this.#now();
        if (remaining <= 0) throw new Error("LLM chat deadline exceeded");
        apiCalls++;
        const turn = await this.#getAdapter().generate(model, {
          systemPrompt: LLM_SYSTEM_PROMPT,
          history: input.history,
          message: input.message,
          rounds,
        }, Math.min(this.settings.timeoutMs, remaining));
        tokens += estimateTokens(turn.text) + 200;
        if (turn.toolCalls.length === 0) {
          const text = redactSensitive(turn.text, [this.settings.apiKey])
            .slice(0, MAX_REPLY_CHARS);
          if (!text) throw new Error("LLM returned an empty reply");
          return {
            text, mock: false, model, tool_calls: toolCalls,
            provider: this.provider, tier, api_calls: apiCalls,
            estimated_tokens: tokens,
          };
        }
        if (round === MAX_TOOL_ROUNDS) {
          return {
            text: isBanglaOrBanglish(input.message)
              ? "টুলের সীমায় পৌঁছে গেছি — কাজটা ভাগ করে আবার বলো।"
              : "I hit the tool loop limit — please split the task and ask again.",
            mock: false, model, tool_calls: toolCalls, error: "tool_loop_limit",
            provider: this.provider, tier, api_calls: apiCalls,
            estimated_tokens: tokens,
          };
        }
        const results: AdapterRequest["rounds"][number]["results"][number][] = [];
        for (const [index, call] of turn.toolCalls.entries()) {
          const overLimit = index >= MAX_TOOL_CALLS_PER_ROUND ||
            toolCalls.length >= MAX_TOOL_CALLS_TOTAL;
          const outcome = overLimit
            ? { decision: "DENY", response: { error: "tool call limit exceeded; not executed" } }
            : await runToolCall(call.name, call.args, input.executeTool);
          toolCalls.push({
            tool_id: (call.name || "(unknown)").slice(0, 80),
            decision: outcome.decision,
          });
          results.push({
            id: call.id || `call_${round}_${index}`,
            name: call.name,
            result: capResult(outcome.response, this.settings.apiKey),
          });
        }
        rounds.push({ echo: turn.echo, results });
      }
      throw new Error("unreachable");
    } catch (error) {
      return {
        text: fallbackReplyFor(input.message, error),
        mock: false, model, tool_calls: toolCalls,
        error: redactSensitive(safeErrorMessage(error), [this.settings.apiKey]).slice(0, 300),
        provider: this.provider, tier, api_calls: apiCalls,
        estimated_tokens: tokens,
      };
    }
  }

  #cacheKey(
    history: readonly ChatMessage[], message: string, tier: string,
  ): string {
    const material = [
      this.provider, tier,
      tier === "big" ? this.settings.bigModel : this.settings.smallModel,
      ...history.slice(-12).map((h) => `${h.role}:${h.text}`),
      `user:${message}`,
    ].join("\n");
    return createHash("sha256").update(material).digest("hex");
  }

  #cacheGet(key: string): LlmReply | null {
    const entry = this.#cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.#now()) {
      this.#cache.delete(key);
      return null;
    }
    return entry.reply;
  }

  #cacheSet(key: string, reply: LlmReply): void {
    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest) this.#cache.delete(oldest);
    }
    this.#cache.set(key, {
      reply, expiresAt: this.#now() + this.settings.cacheTtlMs,
    });
  }
}

function capResult(
  result: Record<string, unknown>, apiKey: string,
): Record<string, unknown> {
  const redacted = redactToolResult({ ...result }, [apiKey]);
  const json = JSON.stringify(redacted) ?? "{}";
  return json.length <= MAX_TOOL_RESULT_CHARS
    ? redacted
    : { truncated: true, preview: json.slice(0, MAX_TOOL_RESULT_CHARS) };
}

/** Catalog validation identical to the Gemini path: deny, never execute. */
async function runToolCall(
  name: string, rawArgs: unknown, executeTool: LlmToolExecutor,
): Promise<{ decision: string; response: Record<string, unknown> }> {
  const tool = getTool(name);
  if (!tool) {
    return { decision: "DENY", response: { error: `unknown tool: ${name.slice(0, 80)}` } };
  }
  const args = rawArgs === undefined ? {} : rawArgs;
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { decision: "DENY", response: { error: "tool args must be an object" } };
  }
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (![...tool.requiredParams, ...(tool.optionalParams ?? [])].includes(key) ||
        typeof value !== "string" || !value.trim() ||
        value.length > (key === "body" ? 20_000 : 500)) {
      return { decision: "DENY",
        response: { error: `invalid argument ${key.slice(0, 40)} for ${tool.id}` } };
    }
    params[key] = value.trim();
  }
  for (const required of tool.requiredParams) {
    if (!(required in params)) {
      return { decision: "DENY",
        response: { error: `missing required argument ${required} for ${tool.id}` } };
    }
  }
  if (params.operation && params.operation !== "backup" && params.operation !== "update") {
    return { decision: "DENY", response: { error: "operation must be backup or update" } };
  }
  const response = await executeTool(tool.id, params);
  return {
    decision: typeof response.decision === "string" ? response.decision : "ALLOW",
    response: { ...response },
  };
}

/** Env wiring used by the Brain server. */
export function llmRouterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: FetchImpl,
): ApiRouter {
  return new ApiRouter(llmSettingsFromEnv(env),
    fetchImpl ? { fetchImpl } : {});
}
