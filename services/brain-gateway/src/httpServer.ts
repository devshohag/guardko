/**
 * Brain Gateway HTTP/WebSocket API (Phases 1.3-1.8). Routes: /health,
 * /v1/tools|execute|approve/:id|dismiss/:id|events/ingest|
 * character/state|ack|chat|audit|stream|desktop/heartbeat|presence,
 * /v1/vps/commands/poll + /:id/result (daemon outbound polling),
 * /mobile/approve|dismiss|confirm (signed links, GET never executes),
 * /app/* (mobile PWA). Auth: Bearer BRAIN_API_TOKEN on all /v1/*
 * (dedicated VPS_AGENT_TOKEN only on vps command routes), strict
 * format, timing-safe, failed-auth rate-limited; no query tokens.
 * Batch C: secrets pairwise distinct (mobile link secret never
 * defaults to another secret), general per-IP+global rate limits on
 * execute/events/heartbeat/stream (+chat), GUARDKO_TRUST_PROXY
 * X-Forwarded-For first-hop client IP, server header/request
 * timeouts + maxConnections.
 * Execution only via KellaGate + connector executor; chat LLM tool
 * calls use the same gate path, CONFIRMED never auto-approves.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  ALL_TOOLS,
  validateEventContract,
  type ActionContract,
  type ConnectorModeSummary,
} from "@guardko/contracts";
import { connectorModeSummary } from "./connectors.js";
import type { AuditEntry, AuditLog } from "./auditLog.js";
import { AuthFailureRateLimiter, type AuthRateLimitOptions } from "./authRateLimit.js";
import { EventBus } from "./eventBus.js";
import { mockExecutor } from "./executors.js";
import { KellaGate, type GateResult, type ToolExecutor } from "./kellaGate.js";
import { BrainState } from "./state.js";
import { EscalationService } from "./escalation.js";
import { handleMobileHttp } from "./mobileHttp.js";
import { llmRouterFromEnv } from "./apiRouter.js";
import type { LlmRouterLike } from "./llmGemini.js";
import { createChatHandler } from "./chatHttp.js";
import { createExecuteViaGate } from "./gateHttp.js";
import type { WhatsAppDispatcher } from "./whatsapp.js";
import { acceptWebSocket, isWebSocketUpgrade } from "./wsStream.js";
import { RealtimeSession } from "./realtimeSession.js";
import { handleSse, readJsonBody, readRawBody, sendError, sendJson } from "./httpUtil.js";
import { VpsCommandBus } from "./vpsCommands.js";
import { PcCommandBus } from "./pcCommands.js";
import { createCorsPolicy } from "./cors.js";
import { createDefaultVpsBus, handleVpsHttp, isVpsCommandPath } from "./vpsHttp.js";
import { assertDistinctSecrets, ephemeralMobileLinkSecret } from "./secrets.js";
import {
  clientIp, RouteRateLimiters,
  DEFAULT_STREAM_MAX_CONCURRENT_GLOBAL, DEFAULT_STREAM_MAX_CONCURRENT_PER_IP,
  type RateLimitRoute, type RouteRateLimit,
} from "./rateLimit.js";

export interface BrainGatewayOptions {
  /** Bearer token for all /v1/* routes. Injected, never hardcoded. */
  readonly apiToken: string;
  readonly gate: KellaGate;
  readonly state?: BrainState;
  readonly bus?: EventBus;
  /** Recent-audit reader for GET /v1/audit (FileAuditLog.readRecent). */
  readonly readAudit?: (limit: number) => readonly AuditEntry[];
  readonly maxBodyBytes?: number;
  /** Failed-auth rate limit per IP (default 30 failures / 60s). */
  readonly authRateLimit?: AuthRateLimitOptions;
  /** Injectable clock (auth rate limiter; tests). */
  readonly now?: () => number;
  /**
   * Tool executor invoked only on gate ALLOW (Phase 1.5 connector registry
   * in production wiring). Defaults to the labelled mock executor.
   */
  readonly executor?: ToolExecutor<unknown>;
  /**
   * Connector mode summary for character state (client status
   * honesty). Defaults to all-mock — true for the default mock
   * executor, and the safe direction for any unwired executor:
   * clients must never claim live protection unproven.
   */
  readonly connectorModes?: () => ConnectorModeSummary;
  /** Phase 2 CV store for POST /v1/cv upload + GET /v1/cv profile. */
  readonly cvStore?: import("./cvStore.js").CvStore;
  readonly profileStore?: import("./profileStore.js").ProfileStore;
  /** Phase 1.7 escalation; default built from options below. */
  readonly escalation?: EscalationService;
  readonly whatsapp?: WhatsAppDispatcher;
  readonly mobileLinkSecret?: string;
  readonly publicBaseUrl?: string;
  readonly pwaDir?: string;
  readonly desktopOfflineAfterMs?: number;
  readonly ackTimeoutMs?: number;
  /** LLM router for chat; defaults to env-configured ApiRouter (stub w/o key). */
  readonly llm?: LlmRouterLike;
  /** Chat messages per minute per IP (default 30). */
  readonly chatRateLimitPerMinute?: number;
  /** Chat messages per minute across all IPs (default 120). */
  readonly chatGlobalRateLimitPerMinute?: number;
  /** Dedicated daemon token: valid ONLY on /v1/vps/commands/* routes.
   *  Falls back to the Brain token when unset. */
  readonly vpsAgentToken?: string;
  /** Shared command bus (same instance the connector registry uses). */
  readonly vpsCommands?: VpsCommandBus;
  readonly pcCommands?: PcCommandBus;
  /** Extra exact CORS origins (GUARDKO_CORS_ORIGINS); Tauri webview
   *  and loopback dev origins are always allowed. */
  readonly corsOrigins?: readonly string[];
  /** Audit append for daemon results (never logs output/tokens). */
  readonly appendAudit?: (entry: AuditEntry) => void | Promise<void>;
  /** Trust X-Forwarded-For first hop for rate-limit IP
   *  (GUARDKO_TRUST_PROXY=1; only behind a proxy that sets it). */
  readonly trustProxy?: boolean;
  /** Per-route rate-limit overrides (per minute, per-IP + global). */
  readonly rateLimits?: Partial<Record<RateLimitRoute, Partial<RouteRateLimit>>>;
  /** Concurrent SSE/WebSocket stream caps. */
  readonly streamMaxConcurrentPerIp?: number;
  readonly streamMaxConcurrentGlobal?: number;
  /** node:http server limits (headers/request timeout, connections). */
  readonly serverLimits?: {
    readonly headersTimeoutMs?: number;
    readonly requestTimeoutMs?: number;
    readonly maxConnections?: number;
  };
  /** Warning sink (ephemeral mobile-link secret); default console.warn. */
  readonly warn?: (message: string) => void;
}

/** Slow-loris guard: headers must arrive within 10s. */
export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
/** Whole-request budget; above the 90s chat deadline + VPS waits. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_CONNECTIONS = 256;

export interface BrainGateway {
  readonly server: Server;
  readonly state: BrainState;
  readonly bus: EventBus;
  readonly escalation: EscalationService;
  readonly vpsCommands: VpsCommandBus;
  readonly pcCommands: PcCommandBus;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY = 64 * 1024;

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}


export function createBrainGateway(options: BrainGatewayOptions): BrainGateway {
  if (!options.apiToken || options.apiToken.length < 16) {
    throw new Error("BRAIN_API_TOKEN must be at least 16 characters");
  }
  const tokenHash = sha256(options.apiToken);
  if (options.vpsAgentToken !== undefined &&
      (options.vpsAgentToken.length < 16 || /\s/.test(options.vpsAgentToken))) {
    throw new Error("VPS_AGENT_TOKEN must be at least 16 characters without whitespace");
  }
  const vpsTokenHash = options.vpsAgentToken ? sha256(options.vpsAgentToken) : null;
  if (options.mobileLinkSecret !== undefined &&
      (options.mobileLinkSecret.trim().length < 16 ||
        /\s/.test(options.mobileLinkSecret.trim()))) {
    throw new Error("MOBILE_LINK_SECRET must be at least 16 characters without whitespace");
  }
  // Pairwise distinct whenever set (approval secret is checked in
  // gatewayFromEnv, the only place all four are known together).
  assertDistinctSecrets([
    { name: "BRAIN_API_TOKEN", value: options.apiToken },
    { name: "MOBILE_LINK_SECRET", value: options.mobileLinkSecret },
    { name: "VPS_AGENT_TOKEN", value: options.vpsAgentToken },
  ]);
  const trustProxy = options.trustProxy ?? false;
  const rateLimiters = new RouteRateLimiters(options.rateLimits ?? {});
  const streamMaxPerIp = options.streamMaxConcurrentPerIp ??
    DEFAULT_STREAM_MAX_CONCURRENT_PER_IP;
  const streamMaxGlobal = options.streamMaxConcurrentGlobal ??
    DEFAULT_STREAM_MAX_CONCURRENT_GLOBAL;
  for (const [name, value] of [
    ["streamMaxConcurrentPerIp", streamMaxPerIp],
    ["streamMaxConcurrentGlobal", streamMaxGlobal],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${name} must be a positive integer`);
    }
  }
  const headersTimeoutMs = options.serverLimits?.headersTimeoutMs ??
    DEFAULT_HEADERS_TIMEOUT_MS;
  const requestTimeoutMs = options.serverLimits?.requestTimeoutMs ??
    DEFAULT_REQUEST_TIMEOUT_MS;
  const maxConnections = options.serverLimits?.maxConnections ??
    DEFAULT_MAX_CONNECTIONS;
  if (!Number.isInteger(headersTimeoutMs) || headersTimeoutMs < 1_000 ||
      !Number.isInteger(requestTimeoutMs) ||
      requestTimeoutMs <= headersTimeoutMs ||
      !Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new Error(
      "serverLimits require integer headersTimeoutMs >= 1000, " +
        "requestTimeoutMs > headersTimeoutMs, maxConnections >= 1");
  }
  const state = options.state ?? new BrainState();
  if (options.connectorModes) {
    state.setConnectorModeProvider(options.connectorModes);
  } else if (!state.hasConnectorModeProvider()) {
    state.setConnectorModeProvider(() => connectorModeSummary({
      kella: "mock", wp: "mock", mailmon: "mock", vps: "mock",
    }));
  }
  const bus = options.bus ?? new EventBus();
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const streamClosers = new Set<() => void>();
  const authLimiter = new AuthFailureRateLimiter({
    ...options.authRateLimit,
    ...((options.authRateLimit?.now ?? options.now)
      ? { now: options.authRateLimit?.now ?? options.now }
      : {}),
  });

  const escalation = options.escalation ?? new EscalationService({
    state, gate: options.gate, executor: options.executor ?? mockExecutor, bus,
    // Never reuse the API token: unset means ephemeral + warning.
    linkSecret: options.mobileLinkSecret?.trim() ??
      ephemeralMobileLinkSecret(options.warn),
    ...(options.whatsapp ? { whatsapp: options.whatsapp } : {}),
    ...(options.publicBaseUrl ? { publicBaseUrl: options.publicBaseUrl } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.desktopOfflineAfterMs !== undefined
      ? { desktopOfflineAfterMs: options.desktopOfflineAfterMs } : {}),
    ...(options.ackTimeoutMs !== undefined ? { ackTimeoutMs: options.ackTimeoutMs } : {}),
  });
  const vpsCommands = options.vpsCommands ?? createDefaultVpsBus({
    state, bus, publishCharacter,
    ...(options.now ? { now: options.now } : {}),
    ...(options.appendAudit ? { appendAudit: options.appendAudit } : {}),
  });
  const pcCommands = options.pcCommands ?? new PcCommandBus();
  const llm = options.llm ?? llmRouterFromEnv({});
  const cors = createCorsPolicy(options.corsOrigins ?? []);
  const sweepTimer = setInterval(() => { void escalation.sweep(); }, 5_000);
  sweepTimer.unref();

  function authorized(req: IncomingMessage, allowVpsToken = false): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    // Strict format: "Bearer" (scheme case-insensitive, RFC 7235) + single space + exact token, no padding.
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    if (!match) return false;
    const presented = sha256(match[1] as string);
    if (timingSafeEqual(presented, tokenHash)) return true;
    // Dedicated daemon token is scoped to vps command routes only.
    return allowVpsToken && vpsTokenHash !== null &&
      timingSafeEqual(presented, vpsTokenHash);
  }

  /**
   * Auth gate with failure rate limiting. The limiter is checked
   * BEFORE the token: once an IP exhausts its failed-auth budget,
   * every /v1/* request from it gets "limited" (429) until the
   * window expires — including one with the correct token.
   * Checking the token first would turn the limiter into a
   * brute-force oracle (correct guess = 200, wrong = 429) and let
   * guessing continue past the budget. Shared-NAT/proxy lockout is
   * mitigated by keying on the real client IP behind a proxy
   * (GUARDKO_TRUST_PROXY=1, only when the proxy overwrites
   * X-Forwarded-For) plus edge rate limiting — see README
   * "Deployment note (reverse proxy)". Success (while not limited)
   * clears the budget.
   */
  function authCheck(
    req: IncomingMessage, allowVpsToken = false,
  ): "ok" | "unauthorized" | "limited" {
    const ip = clientIp(req, trustProxy);
    if (authLimiter.isLimited(ip)) return "limited";
    if (authorized(req, allowVpsToken)) {
      authLimiter.clear(ip);
      return "ok";
    }
    authLimiter.recordFailure(ip);
    return "unauthorized";
  }

  /** General route rate limit; sends 429 and returns false when exceeded. */
  function rateLimitOk(
    req: IncomingMessage, res: ServerResponse, route: RateLimitRoute,
  ): boolean {
    const decision = rateLimiters.tryAcquire(
      route, clientIp(req, trustProxy), options.now?.() ?? Date.now());
    if (decision.allowed) return true;
    sendJson(res, 429, { error: "rate limit exceeded" },
      { "retry-after": String(decision.retryAfterSeconds) });
    return false;
  }

  // Concurrent stream slots (SSE + WebSocket share the budget).
  const streamCounts = new Map<string, number>();
  let streamTotal = 0;
  /** Acquire a stream slot; returns an idempotent release, or null. */
  function acquireStreamSlot(ip: string): (() => void) | null {
    const current = streamCounts.get(ip) ?? 0;
    if (current >= streamMaxPerIp || streamTotal >= streamMaxGlobal) {
      return null;
    }
    streamCounts.set(ip, current + 1);
    streamTotal++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (streamCounts.get(ip) ?? 1) - 1;
      if (next <= 0) streamCounts.delete(ip);
      else streamCounts.set(ip, next);
      streamTotal = Math.max(0, streamTotal - 1);
    };
  }

  /** Surface a best-effort state-persist failure without failing the mutation. */
  function persistErrorField(): { persist_error?: string } {
    const persistError = state.persistError();
    return persistError ? { persist_error: persistError } : {};
  }

  function publishCharacter(): void {
    bus.publish("character", state.characterState());
  }

  const executeViaGate = createExecuteViaGate({
    gate: options.gate,
    executor: options.executor ?? mockExecutor,
    state, bus, escalation, publishCharacter,
  });

  async function gateResponse(res: ServerResponse, action: unknown): Promise<void> {
    const { status, body } = await executeViaGate(action);
    sendJson(res, status, body, status === 429 ? { "retry-after": "60" } : {});
  }

  const handleChat = createChatHandler({
    state, bus, llm, executeViaGate, persistErrorField,
    clientIp: (req) => clientIp(req, trustProxy),
    ...(options.now ? { now: options.now } : {}),
    ...(options.chatRateLimitPerMinute !== undefined
      ? { rateLimitPerMinute: options.chatRateLimitPerMinute } : {}),
    ...(options.chatGlobalRateLimitPerMinute !== undefined
      ? { globalRateLimitPerMinute: options.chatGlobalRateLimitPerMinute } : {}),
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/health") {
      if (method !== "GET") return sendError(res, 405, "method not allowed");
      return sendJson(res, 200, { status: "ok", phase: "1.8", tool_count: ALL_TOOLS.length });
    }
    if (path.startsWith("/mobile/") || path === "/app" || path.startsWith("/app/")) {
      const handled = await handleMobileHttp(
        { escalation, state, readBody: (r) => readRawBody(r, maxBody),
          clientIp: (r) => clientIp(r, trustProxy),
          ...(options.pwaDir ? { pwaDir: options.pwaDir } : {}) },
        req, res, path, method, url);
      if (handled) return;
    }
    if (!path.startsWith("/v1/")) return sendError(res, 404, "not found");
    const auth = authCheck(req, isVpsCommandPath(path));
    if (auth === "limited") {
      return sendJson(res, 429, { error: "too many failed auth attempts" }, { "retry-after": "60" });
    }
    if (auth !== "ok") return sendError(res, 401, "unauthorized");

    // General rate limits (authenticated abuse / cost / connections).
    // Chat has its own per-IP+global limiter in chatHttp.ts.
    const rateRoute: RateLimitRoute | null =
      method === "POST" && (path === "/v1/execute" ||
        /^\/v1\/(approve|dismiss)\/[^/]+$/.test(path))
        ? "execute"
        : method === "POST" && path === "/v1/events/ingest"
          ? "events"
          : method === "POST" && path === "/v1/desktop/heartbeat"
            ? "heartbeat"
            : method === "GET" && path === "/v1/stream"
              ? "stream"
              : (method === "POST" || method === "PUT") &&
                  ["/v1/transcribe", "/v1/tts", "/v1/cv", "/v1/profile", "/v1/config/session"].includes(path)
                ? "transcribe"
                : path.startsWith("/v1/pc/commands/")
                  ? "pc"
                  : null;
    if (rateRoute && !rateLimitOk(req, res, rateRoute)) return;

    if (isVpsCommandPath(path)) {
      await handleVpsHttp(vpsCommands, req, res, path, method, url);
      return;
    }
    if (path === "/v1/pc/commands/poll" && method === "GET") {
      return sendJson(res, 200, { commands: pcCommands.poll() });
    }
    const pcResult = /^\/v1\/pc\/commands\/([^/]+)\/result$/.exec(path);
    if (pcResult && method === "POST") {
      const body = await readJsonBody(req, maxBody);
      if (!body.ok) return sendError(res, body.status, body.error);
      const b = (body.value ?? {}) as Record<string, unknown>;
      let pcId: string;
      try { pcId = decodeURIComponent(pcResult[1] as string); }
      catch { return sendError(res, 400, "invalid command id encoding"); }
      const accepted = pcCommands.submitResult(pcId,
        { ok: b.ok === true, ...(b.output !== undefined ? { output: b.output } : {}), ...(typeof b.error === "string" ? { error: b.error } : {}) });
      return sendJson(res, accepted ? 200 : 404, { accepted });
    }
    if (path === "/v1/tools" && method === "GET") {
      return sendJson(res, 200, { tools: ALL_TOOLS });
    }
    if (path === "/v1/desktop/heartbeat" && method === "POST") {
      return sendJson(res, 200, escalation.heartbeat());
    }
    if (path === "/v1/desktop/presence" && method === "GET") {
      return sendJson(res, 200, escalation.presence());
    }
    if (path === "/v1/character/state" && method === "GET") {
      return sendJson(res, 200, state.characterState());
    }
    if (path === "/v1/character/ack" && method === "POST") {
      const drained = state.ackBrief();
      publishCharacter();
      return sendJson(res, 200, {
        drained,
        character: state.characterState(),
        ...persistErrorField(),
      });
    }
    if (path === "/v1/audit" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50;
      return sendJson(res, 200, { entries: options.readAudit ? options.readAudit(safeLimit) : [] });
    }
    if (path === "/v1/profile" && method === "GET") {
      if (!options.profileStore) return sendError(res, 404, "profile store not wired");
      return sendJson(res, 200, { profile: await options.profileStore.get() });
    }
    if (path === "/v1/cv" && method === "GET") {
      if (!options.cvStore) return sendError(res, 404, "CV store not wired");
      return sendJson(res, 200, { profile: await options.cvStore.profile() });
    }
    if (path === "/v1/chat" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 100;
      return sendJson(res, 200, { messages: state.chatHistory(safeLimit) });
    }
    if (path === "/v1/stream" && method === "GET") {
      const release = acquireStreamSlot(clientIp(req, trustProxy));
      if (!release) {
        return sendJson(res, 429, { error: "too many concurrent streams" },
          { "retry-after": "60" });
      }
      streamClosers.add(release);
      req.on("close", () => { streamClosers.delete(release); release(); });
      return handleSse(req, res, state, bus, streamClosers);
    }

    const approveMatch = /^\/v1\/approve\/([^/]+)$/.exec(path);
    const dismissMatch = /^\/v1\/dismiss\/([^/]+)$/.exec(path);
    const isPostRoute =
      path === "/v1/execute" || path === "/v1/events/ingest" || path === "/v1/chat" || path === "/v1/transcribe" || path === "/v1/tts" || path === "/v1/cv" || path === "/v1/profile" || path === "/v1/config/session" || approveMatch || dismissMatch;
    if (!isPostRoute) {
      const known = ["/v1/tools", "/v1/character/state", "/v1/character/ack", "/v1/audit", "/v1/chat", "/v1/stream", "/v1/execute", "/v1/events/ingest", "/v1/desktop/heartbeat", "/v1/desktop/presence", "/v1/transcribe", "/v1/tts", "/v1/cv", "/v1/profile", "/v1/config/session"];
      return sendError(res, known.includes(path) ? 405 : 404, known.includes(path) ? "method not allowed" : "not found");
    }
    if (method !== "POST" && !(path === "/v1/profile" && method === "PUT")) {
      return sendError(res, 405, "method not allowed");
    }

    const body = await readJsonBody(req,
      path === "/v1/transcribe" || path === "/v1/cv"
        ? Math.max(maxBody, 12 * 1024 * 1024) : maxBody);
    if (!body.ok) return sendError(res, body.status, body.error);

    if (path === "/v1/execute") {
      return gateResponse(res, body.value);
    }
    if (approveMatch || dismissMatch) {
      let id: string;
      try {
        id = decodeURIComponent(((approveMatch ?? dismissMatch) as RegExpExecArray)[1] as string);
      } catch {
        return sendError(res, 400, "malformed approval id");
      }
      const outcome = approveMatch
        ? await escalation.approveById(id, "api")
        : escalation.dismissById(id, "api");
      publishCharacter();
      return sendJson(res, outcome.status, outcome.body);
    }
    if (path === "/v1/events/ingest") {
      const validated = validateEventContract(body.value);
      if (!validated.ok) return sendJson(res, 400, { error: "invalid event", details: validated.errors });
      const brief = state.ingestEvent(validated.value);
      bus.publish("event", validated.value);
      // Critical + suggested CONFIRMED tool: register pending via the
      // gate (NEEDS_APPROVAL, never executes), then escalate if offline.
      let pendingApproval = null;
      let escalationResult: { dispatched: boolean; reason: string } | null = null;
      const event = validated.value;
      if (event.severity === "critical" && event.suggested_tool_id) {
        const tool = ALL_TOOLS.find((t) => t.id === event.suggested_tool_id);
        if (tool?.risk === "CONFIRMED") {
          const action = { tool_id: tool.id, risk_tier: tool.risk,
            params: event.suggested_params ?? {} };
          const gateResult = await options.gate.execute(action, options.executor ?? mockExecutor);
          if (gateResult.decision === "NEEDS_APPROVAL") {
            const added = state.addPendingApproval(action as ActionContract);
            if (added.ok) pendingApproval = added.approval;
          }
        }
      }
      if (event.severity === "critical") {
        escalationResult = await escalation.onCriticalEvent(event, pendingApproval);
      }
      publishCharacter();
      return sendJson(res, 201, {
        ingested: true,
        severity: event.severity,
        brief_queued: brief !== null,
        pending_approval: pendingApproval,
        escalation: escalationResult,
        desktop_online: escalation.desktopOnline(),
        character: state.characterState(),
        ...persistErrorField(),
      });
    }
    if (path === "/v1/profile") {
      if (!options.profileStore) return sendError(res, 404, "profile store not wired");
      try {
        const profile = await options.profileStore.save(
          (body.value ?? {}) as Record<string, unknown>);
        return sendJson(res, 200, { profile });
      } catch (e) {
        return sendError(res, 400, e instanceof Error ? e.message : "invalid profile");
      }
    }
    if (path === "/v1/cv") {
      if (!options.cvStore) return sendError(res, 404, "CV store not wired");
      const b = (body.value ?? {}) as Record<string, unknown>;
      const filename = typeof b.filename === "string" ? b.filename : "";
      const content = typeof b.content_base64 === "string" ? b.content_base64 : "";
      if (!filename || !content || content.length > 7 * 1024 * 1024) {
        return sendError(res, 400, "filename + content_base64 required (CV max 5MB)");
      }
      try {
        const profile = await options.cvStore.save(
          filename, Buffer.from(content.replace(/\s/g, ""), "base64"));
        const preset = options.profileStore
          ? await options.profileStore.mergeCv(profile) : undefined;
        return sendJson(res, 201, { profile, ...(preset ? { preset } : {}) });
      } catch (e) {
        return sendError(res, 400, e instanceof Error ? e.message : "CV parse failed");
      }
    }
    if (path === "/v1/config/session") {
      // Wizard BYO key: authenticated, rate-limited above, held in
      // Brain memory for this session only — never persisted/logged.
      if (!llm.configureSession) {
        return sendError(res, 501, "session key config not supported by this Brain");
      }
      const b = (body.value ?? {}) as Record<string, unknown>;
      try {
        const summary = llm.configureSession({
          provider: typeof b.provider === "string" ? b.provider : "",
          apiKey: typeof b.api_key === "string" ? b.api_key : "",
          model: typeof b.model === "string" ? b.model : "",
        });
        return sendJson(res, 200, { configured: true, ...summary });
      } catch (e) {
        return sendError(res, 400, e instanceof Error ? e.message : "invalid config");
      }
    }
    if (path === "/v1/transcribe") {
      const b = (body.value ?? {}) as Record<string, unknown>;
      const audio = typeof b.audio_base64 === "string" ? b.audio_base64 : "";
      const mime = typeof b.mime_type === "string" ? b.mime_type.split(";")[0]!.trim() : "";
      const allowed = ["audio/webm", "audio/ogg", "audio/wav", "audio/x-wav",
        "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a", "audio/aac", "audio/flac"];
      if (!audio || audio.length > 11 * 1024 * 1024 || !/^[A-Za-z0-9+/=\s]+$/.test(audio)) {
        return sendError(res, 400, "audio_base64 required (max ~8MB audio)");
      }
      if (!allowed.includes(mime)) return sendError(res, 400, "unsupported mime_type");
      try {
        const result = await llm.transcribe({
          audioBase64: audio.replace(/\s/g, ""), mimeType: mime,
          ...(typeof b.language === "string" && b.language !== "auto"
            ? { languageHint: b.language } : {}),
        });
        return sendJson(res, 200, { ...result, engine: result.mock ? "none" : "gemini-audio" });
      } catch {
        return sendError(res, 502, "transcription unavailable; client may fall back to Web Speech");
      }
    }
    if (path === "/v1/tts") {
      // Cloud TTS for replies (Bangla when PC has no bn voice).
      // Authenticated + rate-limited above; text capped; mock is
      // labelled so desktop falls back to local speechSynthesis.
      const b = (body.value ?? {}) as Record<string, unknown>;
      const text = typeof b.text === "string" ? b.text.trim() : "";
      if (!text || text.length > 600) {
        return sendError(res, 400, "text required (max 600 chars)");
      }
      if (!llm.synthesize) {
        return sendJson(res, 200, { audio_base64: "", mime_type: "",
          language: "unknown", mock: true, engine: "none" });
      }
      try {
        const result = await llm.synthesize({
          text,
          ...(typeof b.language === "string" ? { language: b.language } : {}),
        });
        return sendJson(res, 200, {
          audio_base64: result.audioBase64, mime_type: result.mimeType,
          language: result.language, mock: result.mock,
          ...(result.model ? { model: result.model } : {}),
          engine: result.mock ? "none" : "gemini-tts",
        });
      } catch {
        return sendError(res, 502, "cloud TTS unavailable; client may fall back to local voice");
      }
    }
    // POST /v1/chat
    return handleChat(req, res, body.value);
  }

  const server = createServer((req, res) => {
    // CORS on every route (incl. errors, SSE stream, mobile/PWA):
    // headers stamped before routing survive writeHead in handlers.
    cors.apply(req, res);
    if (cors.handlePreflight(req, res)) return;
    handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, "internal error");
      else res.end();
    });
  });

  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = requestTimeoutMs;
  server.maxConnections = maxConnections;

  server.on("upgrade", (req, socket, head) => {
    void head;
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/v1/realtime" && isWebSocketUpgrade(req)) {
      // Browser WebSocket cannot set Authorization: token rides
      // Sec-WebSocket-Protocol ("bearer.<token>"), never the URL.
      const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
        .split(",").map((v) => v.trim());
      const bearer = protocols.find((v) => v.startsWith("bearer."))?.slice(7);
      const presented = bearer ? sha256(bearer) : null;
      const ip = clientIp(req, trustProxy);
      if (authLimiter.isLimited(ip) ||
          !(presented && timingSafeEqual(presented, tokenHash)) &&
          !authorized(req)) {
        if (!authLimiter.isLimited(ip)) authLimiter.recordFailure(ip);
        const status = authLimiter.isLimited(ip)
          ? "429 Too Many Requests" : "401 Unauthorized";
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      authLimiter.clear(ip);
      const releaseStream = acquireStreamSlot(ip);
      if (!releaseStream) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      let session: RealtimeSession | null = null;
      const connection = acceptWebSocket(req, socket, () => {
        session?.close();
        streamClosers.delete(closeConnection);
        releaseStream();
      }, {
        protocol: "guardko-realtime",
        onMessage: (text) => {
          let msg: { type?: string; data?: string; text?: string;
            name?: string; language?: string };
          try { msg = JSON.parse(text) as typeof msg; } catch { return; }
          if (!session) {
            const config = llm.realtimeConfig?.() ??
              { provider: "none", apiKey: "", models: [] };
            session = new RealtimeSession({
              config: { ...config,
                ...(typeof msg.name === "string" && msg.name.trim()
                  ? { assistantName: msg.name.trim().slice(0, 40) } : {}),
                ...(typeof msg.language === "string"
                  ? { language: msg.language.slice(0, 16) } : {}) },
              executeTool: async (toolId, params) => {
                const tool = ALL_TOOLS.find((t) => t.id === toolId);
                const { body } = await executeViaGate({
                  tool_id: toolId, risk_tier: tool?.risk, params: { ...params },
                });
                return body;
              },
              onEvent: (event) => {
                connection.send(JSON.stringify(event));
                if (event.type === "transcript_in" && event.final && event.text) {
                  const user = state.addChat("user", event.text.slice(0, 4000));
                  bus.publish("chat", { user });
                }
                if (event.type === "transcript_out" && event.final && event.text) {
                  const reply = state.addChat("assistant", event.text.slice(0, 4000));
                  bus.publish("chat", { reply });
                }
              },
            });
          }
          if (msg.type === "wake") void session.wake();
          else if (msg.type === "sleep") session.sleep();
          else if (msg.type === "audio" && typeof msg.data === "string") {
            session.sendAudio(msg.data);
          } else if (msg.type === "text" && typeof msg.text === "string") {
            session.sendText(msg.text);
          } else if (msg.type === "interrupt") session.interrupt();
        },
      });
      const closeConnection = (): void => {
        session?.close(); releaseStream(); connection.close();
      };
      streamClosers.add(closeConnection);
      connection.send(JSON.stringify({ type: "state", state: "asleep" }));
      return;
    }
    if (url.pathname !== "/v1/stream" || !isWebSocketUpgrade(req)) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const auth = authCheck(req);
    if (auth !== "ok") {
      const status = auth === "limited" ? "429 Too Many Requests" : "401 Unauthorized";
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const streamDecision = rateLimiters.tryAcquire(
      "stream", clientIp(req, trustProxy), options.now?.() ?? Date.now());
    const releaseStream = streamDecision.allowed
      ? acquireStreamSlot(clientIp(req, trustProxy))
      : null;
    if (!releaseStream) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const connection = acceptWebSocket(req, socket, () => {
      unsubscribe();
      streamClosers.delete(closeConnection);
      releaseStream();
    });
    const unsubscribe = bus.subscribe((msg) =>
      connection.send(JSON.stringify({ type: msg.type, data: msg.data, ts: msg.ts })),
    );
    const closeConnection = (): void => { releaseStream(); connection.close(); };
    streamClosers.add(closeConnection);
    connection.send(
      JSON.stringify({ type: "character", data: state.characterState(), ts: new Date(options.now?.() ?? Date.now()).toISOString() }),
    );
  });

  return {
    server,
    state,
    bus,
    escalation,
    vpsCommands,
    pcCommands,
    listen(port: number, host = "127.0.0.1"): Promise<number> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const address = server.address();
          resolve(typeof address === "object" && address ? address.port : port);
        });
      });
    },
    close(): Promise<void> {
      clearInterval(sweepTimer);
      for (const closeStream of [...streamClosers]) closeStream();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}


export type { AuditLog };
