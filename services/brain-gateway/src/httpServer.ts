/**
 * Brain Gateway HTTP/WebSocket API (Phases 1.3-1.8). Routes: /health,
 * /v1/tools|execute|approve/:id|dismiss/:id|events/ingest|
 * character/state|ack|chat|audit|stream|desktop/heartbeat|presence,
 * /v1/vps/commands/poll + /:id/result (daemon outbound polling),
 * /mobile/approve|dismiss|confirm (signed links, GET never executes),
 * /app/* (mobile PWA). Auth: Bearer BRAIN_API_TOKEN on all /v1/*
 * (dedicated VPS_AGENT_TOKEN only on vps command routes), strict
 * format, timing-safe, failed-auth rate-limited; no query tokens.
 * Execution only via KellaGate + connector executor; chat LLM tool
 * calls use the same gate path, CONFIRMED never auto-approves.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  V1_TOOLS,
  validateEventContract,
  type ActionContract,
} from "@guardko/contracts";
import type { AuditEntry, AuditLog } from "./auditLog.js";
import { AuthFailureRateLimiter, type AuthRateLimitOptions } from "./authRateLimit.js";
import { EventBus } from "./eventBus.js";
import { mockExecutor } from "./executors.js";
import { KellaGate, type GateResult, type ToolExecutor } from "./kellaGate.js";
import { BrainState } from "./state.js";
import { EscalationService } from "./escalation.js";
import { handleMobileHttp } from "./mobileHttp.js";
import { GeminiLlmRouter } from "./llmGemini.js";
import { createChatHandler } from "./chatHttp.js";
import { createExecuteViaGate } from "./gateHttp.js";
import type { WhatsAppDispatcher } from "./whatsapp.js";
import { acceptWebSocket, isWebSocketUpgrade } from "./wsStream.js";
import { handleSse, readJsonBody, readRawBody, sendError, sendJson } from "./httpUtil.js";
import { VpsCommandBus } from "./vpsCommands.js";
import { createCorsPolicy } from "./cors.js";
import { createDefaultVpsBus, handleVpsHttp, isVpsCommandPath } from "./vpsHttp.js";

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
  /** Phase 1.7 escalation; default built from options below. */
  readonly escalation?: EscalationService;
  readonly whatsapp?: WhatsAppDispatcher;
  readonly mobileLinkSecret?: string;
  readonly publicBaseUrl?: string;
  readonly pwaDir?: string;
  readonly desktopOfflineAfterMs?: number;
  readonly ackTimeoutMs?: number;
  /** Gemini LLM router for chat; defaults to keyless labelled stub. */
  readonly llm?: GeminiLlmRouter;
  /** Chat messages per minute per IP (default 30). */
  readonly chatRateLimitPerMinute?: number;
  /** Chat messages per minute across all IPs (default 120). */
  readonly chatGlobalRateLimitPerMinute?: number;
  /** Dedicated daemon token: valid ONLY on /v1/vps/commands/* routes.
   *  Falls back to the Brain token when unset. */
  readonly vpsAgentToken?: string;
  /** Shared command bus (same instance the connector registry uses). */
  readonly vpsCommands?: VpsCommandBus;
  /** Extra exact CORS origins (GUARDKO_CORS_ORIGINS); Tauri webview
   *  and loopback dev origins are always allowed. */
  readonly corsOrigins?: readonly string[];
  /** Audit append for daemon results (never logs output/tokens). */
  readonly appendAudit?: (entry: AuditEntry) => void | Promise<void>;
}

export interface BrainGateway {
  readonly server: Server;
  readonly state: BrainState;
  readonly bus: EventBus;
  readonly escalation: EscalationService;
  readonly vpsCommands: VpsCommandBus;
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
  const state = options.state ?? new BrainState();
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
    linkSecret: options.mobileLinkSecret ?? options.apiToken,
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
  const llm = options.llm ?? new GeminiLlmRouter();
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
   * Auth gate with failure rate limiting: "limited" (429) once an IP
   * exhausts its failed-auth budget, even for the correct token,
   * until the window expires. Success clears the budget.
   */
  function authCheck(
    req: IncomingMessage, allowVpsToken = false,
  ): "ok" | "unauthorized" | "limited" {
    const ip = req.socket.remoteAddress ?? "unknown";
    if (authLimiter.isLimited(ip)) return "limited";
    if (authorized(req, allowVpsToken)) {
      authLimiter.clear(ip);
      return "ok";
    }
    authLimiter.recordFailure(ip);
    return "unauthorized";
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
      return sendJson(res, 200, { status: "ok", phase: "1.7", tool_count: V1_TOOLS.length });
    }
    if (path.startsWith("/mobile/") || path === "/app" || path.startsWith("/app/")) {
      const handled = await handleMobileHttp(
        { escalation, state, readBody: (r) => readRawBody(r, maxBody),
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

    if (isVpsCommandPath(path)) {
      await handleVpsHttp(vpsCommands, req, res, path, method, url);
      return;
    }
    if (path === "/v1/tools" && method === "GET") {
      return sendJson(res, 200, { tools: V1_TOOLS });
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
    if (path === "/v1/chat" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 100;
      return sendJson(res, 200, { messages: state.chatHistory(safeLimit) });
    }
    if (path === "/v1/stream" && method === "GET") return handleSse(req, res, state, bus, streamClosers);

    const approveMatch = /^\/v1\/approve\/([^/]+)$/.exec(path);
    const dismissMatch = /^\/v1\/dismiss\/([^/]+)$/.exec(path);
    const isPostRoute =
      path === "/v1/execute" || path === "/v1/events/ingest" || path === "/v1/chat" || approveMatch || dismissMatch;
    if (!isPostRoute) {
      const known = ["/v1/tools", "/v1/character/state", "/v1/character/ack", "/v1/audit", "/v1/chat", "/v1/stream", "/v1/execute", "/v1/events/ingest", "/v1/desktop/heartbeat", "/v1/desktop/presence"];
      return sendError(res, known.includes(path) ? 405 : 404, known.includes(path) ? "method not allowed" : "not found");
    }
    if (method !== "POST") return sendError(res, 405, "method not allowed");

    const body = await readJsonBody(req, maxBody);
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
        const tool = V1_TOOLS.find((t) => t.id === event.suggested_tool_id);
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

  server.on("upgrade", (req, socket, head) => {
    void head;
    const url = new URL(req.url ?? "/", "http://localhost");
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
    const connection = acceptWebSocket(req, socket, () => {
      unsubscribe();
      streamClosers.delete(closeConnection);
    });
    const unsubscribe = bus.subscribe((msg) =>
      connection.send(JSON.stringify({ type: msg.type, data: msg.data, ts: msg.ts })),
    );
    const closeConnection = (): void => connection.close();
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
