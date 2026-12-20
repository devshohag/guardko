/**
 * Optional Supabase persistence adapter (Phase 1.8 Task 4).
 *
 * Activated only when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are both
 * set; otherwise the Brain keeps its zero-config local JSONL/JSON
 * persistence and this module is never constructed. When active, audit
 * entries, catch-up brief entries, and chat messages are mirrored to
 * Postgres via the Supabase REST (PostgREST) API — see
 * supabase/migrations/001_guardko_init.sql for the schema.
 *
 * Security: SUPABASE_URL must be https with a public host (private /
 * loopback / link-local / metadata destinations are rejected, so a
 * typo cannot turn the service-role key into an SSRF credential).
 * The key travels only in apikey/Authorization headers, never in the
 * URL, and every error string is redacted before it can surface.
 * Audit rows carry only the SHA-256 params_hash + param key names —
 * never raw params, approval tokens, or secrets. Requests use a
 * timeout, refuse redirects, and cap the response body.
 */
import type { OfflineBriefEntry } from "@guardko/contracts";
import type { AuditEntry, AuditLog } from "./auditLog.js";
import { isPrivateOrNonPublicHost, validateConnectorBaseUrl } from "./connectorUrl.js";
import { redactSensitive, safeErrorMessage } from "./redact.js";
import type { ChatMessage, StateRemoteSink } from "./state.js";

export const DEFAULT_SUPABASE_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_READ_ROWS = 500;

export type SupabaseFetchImpl = typeof fetch;

export interface SupabaseStoreOptions {
  readonly url: string;
  readonly serviceRoleKey: string;
  readonly fetchImpl?: SupabaseFetchImpl;
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max
    ? value
    : null;
}

/** https-only, public-host Supabase project URL, normalized (no path). */
export function validateSupabaseUrl(raw: string): string {
  const clean = validateConnectorBaseUrl("SUPABASE_URL", raw);
  const url = new URL(clean);
  if (url.protocol !== "https:") {
    throw new Error("SUPABASE_URL must be https (plain http is never allowed)");
  }
  if (isPrivateOrNonPublicHost(url.hostname)) {
    throw new Error("SUPABASE_URL host must be a public host (private/loopback rejected)");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error("SUPABASE_URL must be the project origin, without a path");
  }
  return url.origin;
}

export class SupabaseStore implements AuditLog, StateRemoteSink {
  readonly #origin: string;
  readonly #key: string;
  readonly #fetchImpl: SupabaseFetchImpl;
  readonly #timeoutMs: number;

  constructor(options: SupabaseStoreOptions) {
    this.#origin = validateSupabaseUrl(options.url);
    const key = options.serviceRoleKey.trim();
    if (key.length < 20 || /\s/.test(key)) {
      throw new Error("SUPABASE_SERVICE_ROLE_KEY must be at least 20 characters without whitespace");
    }
    this.#key = key;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_SUPABASE_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
      throw new Error("Supabase timeoutMs must be within 100..60000");
    }
    this.#timeoutMs = timeoutMs;
  }

  /** AuditLog.append: rejects on any write failure (gate fails closed). */
  async append(entry: AuditEntry): Promise<void> {
    await this.#insert("guardko_audit_logs", {
      ts: entry.ts,
      tool_id: entry.tool_id,
      risk_tier: entry.risk_tier,
      decision: entry.decision,
      // Reason is already gate-redacted; redact again with our key so a
      // reason echoing the service-role key can never reach Postgres.
      reason: redactSensitive(entry.reason, [this.#key]).slice(0, 2_000),
      params_hash: entry.params_hash,
      param_keys: [...entry.param_keys],
      // Hash chain (Batch C; requires migration 002).
      prev_hash: entry.prev_hash ?? null,
      hash: entry.hash ?? null,
    });
  }

  async insertBrief(entry: OfflineBriefEntry, source: string): Promise<void> {
    await this.#insert("guardko_catchup_brief", {
      ts: entry.created_at,
      severity: entry.severity,
      source: source.slice(0, 128) || "brain",
      summary: redactSensitive(entry.summary, [this.#key]).slice(0, 2_000),
      read: false,
    });
  }

  async insertChat(message: ChatMessage): Promise<void> {
    await this.#insert("guardko_chat_messages", {
      id: message.id,
      ts: message.ts,
      role: message.role,
      text: redactSensitive(message.text, [this.#key]).slice(0, 4_000),
    });
  }

  async markBriefRead(): Promise<void> {
    await this.#request(
      "PATCH",
      "/rest/v1/guardko_catchup_brief?read=eq.false",
      { read: true },
    );
  }

  async readAudit(limit = 50): Promise<AuditEntry[]> {
    const rows = await this.#select(
      "guardko_audit_logs",
      "ts,tool_id,risk_tier,decision,reason,params_hash,param_keys,prev_hash,hash",
      limit,
    );
    const entries: AuditEntry[] = [];
    for (const row of rows) {
      const ts = boundedText(row.ts, 64);
      const decision = boundedText(row.decision, 32);
      const reason = boundedText(row.reason, 2_000);
      if (!ts || !decision || reason === null) continue;
      if (!["ALLOW", "DENY", "NEEDS_APPROVAL", "APPROVAL_ISSUED", "COMPLETED"].includes(decision)) continue;
      entries.push({
        ts,
        tool_id: boundedText(row.tool_id, 128),
        risk_tier: boundedText(row.risk_tier, 32),
        decision: decision as AuditEntry["decision"],
        reason,
        params_hash: boundedText(row.params_hash, 128),
        param_keys: Array.isArray(row.param_keys)
          ? row.param_keys.filter((k): k is string => typeof k === "string").slice(0, 32)
          : [],
        prev_hash: boundedText(row.prev_hash, 128),
        ...(typeof row.hash === "string" && row.hash.length <= 128
          ? { hash: row.hash } : {}),
      });
    }
    return entries.reverse(); // queried newest-first, returned oldest-first
  }

  async readBrief(limit = 200): Promise<OfflineBriefEntry[]> {
    const rows = await this.#select(
      "guardko_catchup_brief", "ts,severity,summary", limit, "&read=eq.false",
    );
    const entries: OfflineBriefEntry[] = [];
    for (const row of rows) {
      const ts = boundedText(row.ts, 64);
      const summary = boundedText(row.summary, 2_000);
      if (!ts || !summary) continue;
      if (row.severity !== "info" && row.severity !== "warn" && row.severity !== "critical") continue;
      entries.push({ severity: row.severity, summary, created_at: ts });
    }
    return entries.reverse();
  }

  async readChat(limit = 500): Promise<ChatMessage[]> {
    const rows = await this.#select("guardko_chat_messages", "id,ts,role,text", limit);
    const messages: ChatMessage[] = [];
    for (const row of rows) {
      const id = boundedText(row.id, 128);
      const ts = boundedText(row.ts, 64);
      const text = boundedText(row.text, 4_000);
      if (!id || !ts || !text) continue;
      if (row.role !== "user" && row.role !== "assistant") continue;
      messages.push({ id, ts, role: row.role, text });
    }
    return messages.reverse();
  }

  async #insert(table: string, row: Record<string, unknown>): Promise<void> {
    await this.#request("POST", `/rest/v1/${table}`, row);
  }

  async #select(
    table: string, columns: string, limit: number, extra = "",
  ): Promise<Record<string, unknown>[]> {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit) || 1, MAX_READ_ROWS));
    const body = await this.#request(
      "GET",
      `/rest/v1/${table}?select=${columns}&order=ts.desc&limit=${safeLimit}${extra}`,
    );
    if (!Array.isArray(body)) throw new Error(`Supabase ${table} read returned a non-array body`);
    return body.filter(isRecord);
  }

  async #request(method: string, path: string, payload?: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    // Race the deadline against fetch AND body read: a fetch impl or
    // stream that ignores the abort signal cannot hang the gate.
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(
        new Error(`Supabase request timed out after ${this.#timeoutMs}ms`));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => undefined); // late-rejection guard
    try {
      const fetchPromise = (async () => this.#fetchImpl(`${this.#origin}${path}`, {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          apikey: this.#key,
          authorization: `Bearer ${this.#key}`,
          "content-type": "application/json",
          prefer: "return=minimal",
        },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      }))();
      fetchPromise.catch(() => undefined); // late-rejection guard
      const response = await Promise.race([fetchPromise, aborted]);
      const text = await this.#readCapped(response, aborted);
      if (!response.ok) {
        throw new Error(
          `Supabase ${method} ${path.split("?")[0]} failed with HTTP ${response.status}: ` +
          redactSensitive(text.slice(0, 300), [this.#key]),
        );
      }
      if (!text.trim()) return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error(`Supabase ${method} ${path.split("?")[0]} returned invalid JSON`);
      }
    } catch (error) {
      if (controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError")) {
        throw new Error(`Supabase request timed out after ${this.#timeoutMs}ms`);
      }
      throw new Error(redactSensitive(safeErrorMessage(error), [this.#key]));
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  async #readCapped(response: Response, aborted: Promise<never>): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const readPromise = reader.read();
        readPromise.catch(() => undefined); // late-rejection guard
        const { done, value } = await Promise.race([readPromise, aborted]);
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          throw new Error("Supabase response exceeded the size cap");
        }
        chunks.push(value);
      }
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      try { reader.releaseLock(); } catch { /* already released/cancelled */ }
    }
    return Buffer.concat(chunks).toString("utf8");
  }
}

/**
 * Build the adapter from env: both vars empty/unset -> undefined (local
 * persistence only); exactly one set -> fail fast (partial config would
 * silently lose the mirror the operator asked for).
 */
export function supabaseFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: SupabaseFetchImpl,
): SupabaseStore | undefined {
  const url = env.SUPABASE_URL?.trim() ?? "";
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "";
  if (!url && !key) return undefined;
  if (!url || !key) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set together (partial Supabase config)",
    );
  }
  let timeoutMs: number | undefined;
  if (env.SUPABASE_TIMEOUT_MS !== undefined && env.SUPABASE_TIMEOUT_MS.trim() !== "") {
    timeoutMs = Number(env.SUPABASE_TIMEOUT_MS);
    if (!Number.isFinite(timeoutMs)) throw new Error("SUPABASE_TIMEOUT_MS must be a number");
  }
  return new SupabaseStore({
    url,
    serviceRoleKey: key,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}
