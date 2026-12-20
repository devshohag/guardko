/**
 * Brain Gateway HTTP/WebSocket API (ROADMAP Phase 1.3).
 *
 * Routes:
 *   GET  /health              unauthenticated liveness only, no data
 *   GET  /v1/tools            12 locked V1 tools
 *   POST /v1/execute          action through KellaGate (connector executor)
 *   POST /v1/approve/:id      human confirm: issue token + execute once
 *   POST /v1/events/ingest    validate + ingest an Event contract
 *   GET  /v1/character/state  CharacterSync contract
 *   POST /v1/character/ack    drain offline brief
 *   GET  /v1/chat             synced chat history
 *   POST /v1/chat             append message, stub assistant reply
 *   GET  /v1/audit            recent audit entries
 *   GET  /v1/stream           WebSocket upgrade or SSE (bus stream)
 *
 * Auth: every /v1/* route (reads included) requires exactly
 * `Authorization: Bearer <BRAIN_API_TOKEN>` (single space, no padded
 * token), timing-safe compared. Failed auth is rate-limited per IP
 * (default 30 failures / 60s -> 429, see authRateLimit.ts); /health
 * is exempt. Pending CONFIRMED approvals are capped + deduplicated
 * in BrainState (new distinct approval beyond cap -> 429).
 * No query-string tokens (they leak into logs). Errors are JSON,
 * never stack traces, never echo tokens/secrets. Execution uses the
 * injected Phase 1.5 connector registry executor (labelled mock executor
 * only when none is injected).
 * The LLM router is out of scope: chat replies are an explicit stub.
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
import { acceptWebSocket, isWebSocketUpgrade } from "./wsStream.js";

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
}

export interface BrainGateway {
  readonly server: Server;
  readonly state: BrainState;
  readonly bus: EventBus;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY = 64 * 1024;

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, error: string): void {
  sendJson(res, status, { error });
}

export function createBrainGateway(options: BrainGatewayOptions): BrainGateway {
  if (!options.apiToken || options.apiToken.length < 16) {
    throw new Error("BRAIN_API_TOKEN must be at least 16 characters");
  }
  const tokenHash = sha256(options.apiToken);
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

  function authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    // Strict format: "Bearer" (scheme case-insensitive, RFC 7235) + single space + exact token, no padding.
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    if (!match) return false;
    return timingSafeEqual(sha256(match[1] as string), tokenHash);
  }

  /**
   * Auth gate with failure rate limiting: "limited" (429) once an IP
   * exhausts its failed-auth budget, even for the correct token,
   * until the window expires. Success clears the budget.
   */
  function authCheck(req: IncomingMessage): "ok" | "unauthorized" | "limited" {
    const ip = req.socket.remoteAddress ?? "unknown";
    if (authLimiter.isLimited(ip)) return "limited";
    if (authorized(req)) {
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

  async function readJsonBody(
    req: IncomingMessage,
  ): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > maxBody) return { ok: false, status: 413, error: "request body too large" };
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (raw.trim().length === 0) return { ok: true, value: {} };
    try {
      return { ok: true, value: JSON.parse(raw) as unknown };
    } catch {
      return { ok: false, status: 400, error: "invalid JSON body" };
    }
  }

  function gateResponse(res: ServerResponse, result: GateResult<unknown>, action: unknown): void {
    bus.publish("decision", { tool_id: result.tool_id, decision: result.decision });
    if (result.decision === "NEEDS_APPROVAL") {
      const pending = state.addPendingApproval(action as ActionContract);
      publishCharacter();
      if (!pending.ok) {
        sendJson(
          res,
          429,
          { ...result, error: "too many pending approvals", pending_approval: null },
          { "retry-after": "60" },
        );
        return;
      }
      sendJson(res, 202, {
        ...result,
        pending_approval: pending.approval,
        pending_deduplicated: pending.deduplicated,
      });
      return;
    }
    publishCharacter();
    sendJson(res, result.decision === "ALLOW" ? 200 : 403, result);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/health") {
      if (method !== "GET") return sendError(res, 405, "method not allowed");
      return sendJson(res, 200, { status: "ok", phase: "1.3", tool_count: V1_TOOLS.length });
    }
    if (!path.startsWith("/v1/")) return sendError(res, 404, "not found");
    const auth = authCheck(req);
    if (auth === "limited") {
      return sendJson(res, 429, { error: "too many failed auth attempts" }, { "retry-after": "60" });
    }
    if (auth !== "ok") return sendError(res, 401, "unauthorized");

    if (path === "/v1/tools" && method === "GET") {
      return sendJson(res, 200, { tools: V1_TOOLS });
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
    if (path === "/v1/stream" && method === "GET") return handleSse(req, res);

    const approveMatch = /^\/v1\/approve\/([^/]+)$/.exec(path);
    const isPostRoute =
      path === "/v1/execute" || path === "/v1/events/ingest" || path === "/v1/chat" || approveMatch;
    if (!isPostRoute) {
      const known = ["/v1/tools", "/v1/character/state", "/v1/character/ack", "/v1/audit", "/v1/chat", "/v1/stream", "/v1/execute", "/v1/events/ingest"];
      return sendError(res, known.includes(path) ? 405 : 404, known.includes(path) ? "method not allowed" : "not found");
    }
    if (method !== "POST") return sendError(res, 405, "method not allowed");

    const body = await readJsonBody(req);
    if (!body.ok) return sendError(res, body.status, body.error);

    if (path === "/v1/execute") {
      const result = await options.gate.execute(body.value, options.executor ?? mockExecutor);
      return gateResponse(res, result, body.value);
    }
    if (approveMatch) {
      let id: string;
      try {
        id = decodeURIComponent(approveMatch[1] as string);
      } catch {
        return sendError(res, 400, "malformed approval id");
      }
      const taken = state.takePendingApproval(id);
      if (!taken.ok) {
        publishCharacter();
        return sendError(res, taken.reason === "expired" ? 410 : 404, `pending approval ${taken.reason}`);
      }
      const issued = options.gate.requestApproval(taken.record.action);
      if (!issued.ok || !issued.approval_token) {
        publishCharacter();
        return sendError(res, 409, "approval could not be issued");
      }
      const result = await options.gate.execute(
        { ...taken.record.action, approval_token: issued.approval_token },
        options.executor ?? mockExecutor,
      );
      return gateResponse(res, result, taken.record.action);
    }
    if (path === "/v1/events/ingest") {
      const validated = validateEventContract(body.value);
      if (!validated.ok) return sendJson(res, 400, { error: "invalid event", details: validated.errors });
      const brief = state.ingestEvent(validated.value);
      bus.publish("event", validated.value);
      publishCharacter();
      return sendJson(res, 201, {
        ingested: true,
        severity: validated.value.severity,
        brief_queued: brief !== null,
        character: state.characterState(),
        ...persistErrorField(),
      });
    }
    // POST /v1/chat
    const input = body.value as { message?: unknown } | null;
    const message = typeof input?.message === "string" ? input.message.trim() : "";
    if (!message || message.length > 4000) {
      return sendError(res, 400, "message must be a non-empty string up to 4000 chars");
    }
    const userMessage = state.addChat("user", message);
    const reply = state.addChat(
      "assistant",
      "Guardko Brain received your message. (LLM router stub — Phase 1.3)",
    );
    bus.publish("chat", { user: userMessage, reply });
    return sendJson(res, 201, { message: userMessage, reply, ...persistErrorField() });
  }

  function handleSse(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    const send = (type: string, data: unknown): void => {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("character", state.characterState());
    const unsubscribe = bus.subscribe((msg) => send(msg.type, msg.data));
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 25_000);
    heartbeat.unref();
    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
      streamClosers.delete(cleanup);
    };
    streamClosers.add(cleanup);
    req.on("close", cleanup);
  }

  const server = createServer((req, res) => {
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
      for (const closeStream of [...streamClosers]) closeStream();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}


export type { AuditLog };
