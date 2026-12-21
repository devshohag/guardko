/**
 * Brain state (Phase 1.3): mood/bubble, pending approvals, offline
 * catch-up brief, synced chat. Optional JSON persistence reloads
 * brief + chat; pending/mood are runtime-only, capped + deduplicated.
 * Persisted state is untrusted on load; persistence is best-effort
 * with persist_error surfaced. Phase 1.8 Task 4: optional remote sink
 * (Supabase) mirrors brief/chat via a serialized queue.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  MAX_EVENT_SUMMARY_CHARS,
  type ActionContract,
  type CharacterMood,
  type CharacterSyncContract,
  type ConnectorModeSummary,
  type EventContract,
  type OfflineBriefEntry,
  type PendingApproval,
} from "@guardko/contracts";

export const PENDING_APPROVAL_TTL_MS = 60_000;
export const MAX_PENDING_APPROVALS = 20;
export const MAX_BRIEF_ENTRIES = 200;
export const MAX_CHAT_MESSAGES = 500;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_CHAT_CHARS = 4_000;
const MAX_ID_CHARS = 128;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_STATE_FILE_BYTES = 8 * 1024 * 1024;
const SEVERITIES: ReadonlySet<string> = new Set(["info", "warn", "critical"]);
const CHAT_ROLES: ReadonlySet<string> = new Set(["user", "assistant"]);

export interface PendingApprovalRecord {
  readonly approval: PendingApproval;
  readonly action: ActionContract;
  readonly createdAtMs: number;
  expiresAtMs: number;
  readonly dedupeKey: string; // tool_id + canonical params
}

export type AddPendingApprovalResult =
  | { readonly ok: true; readonly approval: PendingApproval; readonly deduplicated: boolean }
  | { readonly ok: false; readonly reason: "capacity" };

/** Remote brief/chat mirror (Supabase adapter); all methods may reject. */
export interface StateRemoteSink {
  insertBrief(entry: OfflineBriefEntry, source: string): Promise<void>;
  insertChat(message: ChatMessage): Promise<void>;
  markBriefRead(): Promise<void>;
}

export interface ChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly ts: string;
}

interface PersistedState {
  readonly offline_brief: OfflineBriefEntry[];
  readonly chat: ChatMessage[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxChars ? trimmed : null;
}

function validTimestamp(value: unknown): string | null {
  const text = boundedString(value, MAX_TIMESTAMP_CHARS);
  if (!text || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    return null;
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return null;
  const [y, mo, d, h, mi, s] = text.split(/[-T:.Z+]/).map(Number);
  const check = new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!));
  const ok = check.getUTCFullYear() === y && check.getUTCMonth() === mo! - 1 &&
    check.getUTCDate() === d && check.getUTCHours() === h &&
    check.getUTCMinutes() === mi && check.getUTCSeconds() === s;
  return ok ? text : null; // rollover dates rejected
}

function parseBriefEntry(value: unknown): OfflineBriefEntry | null {
  if (!isRecord(value)) return null;
  const summary = boundedString(value.summary, MAX_SUMMARY_CHARS);
  const createdAt = validTimestamp(value.created_at);
  if (typeof value.severity !== "string" || !SEVERITIES.has(value.severity)) return null;
  if (!summary || !createdAt) return null;
  return { severity: value.severity as OfflineBriefEntry["severity"], summary, created_at: createdAt };
}

function parseChatMessage(value: unknown): ChatMessage | null {
  if (!isRecord(value)) return null;
  const id = boundedString(value.id, MAX_ID_CHARS);
  const text = boundedString(value.text, MAX_CHAT_CHARS);
  const ts = validTimestamp(value.ts);
  if (typeof value.role !== "string" || !CHAT_ROLES.has(value.role)) return null;
  if (!id || !text || !ts) return null;
  return { id, role: value.role as ChatMessage["role"], text, ts };
}

function pendingDedupeKey(action: ActionContract): string {
  const params: Record<string, string> = {};
  for (const key of Object.keys(action.params).sort()) {
    const value = action.params[key];
    let v = typeof value === "string" ? value.trim() : String(value);
    // Windows path variants are ONE action: D:\\DOTNET_JOB (model),
    // D:\DOTNET_JOB (deterministic) and d:\dotnet_job must dedupe
    // to a single Confirm card, never two.
    if (key === "folder") v = v.replace(/\\+/g, "\\").replace(/\\$/, "").toLowerCase();
    if (key === "app" || key === "action" || key === "mode") v = v.toLowerCase();
    params[key] = v;
  }
  // Mode omitted vs explicit full_pc for full-PC-only typed actions
  // is the same action (desktop still enforces opt-in).
  if (action.tool_id === "pc.action" && !params.mode &&
      ["create_folder", "open_app", "open_folder", "write_note", "trash_file", "undo_file", "upload_cv_downloads", "git_init", "git_add", "git_commit", "git_push"].includes(params.action ?? "")) {
    params.mode = "full_pc";
  }
  return `${action.tool_id}\n${JSON.stringify(params)}`;
}
export interface ActionOutcome {
  readonly summary: string; readonly success: boolean;
  readonly detail: string; readonly at: string;
}
function briefActionKey(summary: string): string | null {
  const m = summary.match(/:\s*([a-z]+\.[a-z_]+\b[\s\S]*)$/);
  return m ? m[1]!.replace(/\\+/g, "\\").toLowerCase() : null;
}

export class BrainState {
  #mood: CharacterMood = "idle";
  #bubbleText = "Guardko is watching.";
  readonly #pending = new Map<string, PendingApprovalRecord>();
  #brief: OfflineBriefEntry[] = [];
  #lastOutcome: ActionOutcome | null = null;
  #chat: ChatMessage[] = [];
  readonly #now: () => number;
  readonly #persistPath: string | undefined;
  readonly #maxPendingApprovals: number;
  readonly #remote: StateRemoteSink | undefined;
  #connectorModes: (() => ConnectorModeSummary) | undefined;
  #remoteQueue: Promise<void> = Promise.resolve();
  // Local and remote failures tracked separately: a local success must
  // never clear a remote mirror error (or vice versa).
  #localPersistError: string | null = null;
  #remotePersistError: string | null = null;

  constructor(
    options: {
      readonly now?: () => number;
      readonly persistPath?: string;
      readonly maxPendingApprovals?: number;
      readonly remote?: StateRemoteSink;
      /** Connector mode summary provider, surfaced on character state. */
      readonly connectorModes?: () => ConnectorModeSummary;
    } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#persistPath = options.persistPath;
    this.#maxPendingApprovals = options.maxPendingApprovals ?? MAX_PENDING_APPROVALS;
    this.#remote = options.remote;
    this.#connectorModes = options.connectorModes;
    if (!Number.isInteger(this.#maxPendingApprovals) || this.#maxPendingApprovals < 1) {
      throw new Error("maxPendingApprovals must be a positive integer");
    }
    if (this.#persistPath) this.#load();
  }

  /** Combined local+remote persistence failure, or null when both ok. */
  persistError(): string | null {
    const parts = [this.#localPersistError, this.#remotePersistError]
      .filter((e): e is string => e !== null);
    return parts.length > 0 ? parts.join("; ") : null;
  }

  localPersistError(): string | null {
    return this.#localPersistError;
  }

  remotePersistError(): string | null {
    return this.#remotePersistError;
  }

  /**
   * Wire the connector mode provider after construction (server
   * wiring builds state before the connector registry exists).
   */
  setConnectorModeProvider(provider: () => ConnectorModeSummary): void {
    this.#connectorModes = provider;
  }

  hasConnectorModeProvider(): boolean {
    return this.#connectorModes !== undefined;
  }

  characterState(): CharacterSyncContract {
    this.#prunePending();
    // A throwing provider must never break character sync; omitting
    // the summary makes clients report setup-needed, never live.
    let connectors: ConnectorModeSummary | undefined;
    try {
      connectors = this.#connectorModes?.();
    } catch {
      connectors = undefined;
    }
    return {
      mood: this.#mood,
      bubble_text: this.#bubbleText,
      pending_approvals: [...this.#pending.values()].map((r) => r.approval),
      offline_brief: [...this.#brief],
      ...(connectors ? { connectors } : {}),
    };
  }

  /** Register a CONFIRMED action awaiting the human Confirm click. */
  addPendingApproval(action: ActionContract): AddPendingApprovalResult {
    this.#prunePending();
    const dedupeKey = pendingDedupeKey(action);
    for (const record of this.#pending.values()) {
      if (record.dedupeKey === dedupeKey) {
        return { ok: true, approval: record.approval, deduplicated: true };
      }
    }
    if (this.#pending.size >= this.#maxPendingApprovals) {
      return { ok: false, reason: "capacity" };
    }
    const id = randomUUID();
    const expiresAtMs = this.#now() + PENDING_APPROVAL_TTL_MS;
    // Body params never enter summary/bubble/brief/WhatsApp (privacy);
    // owner reviews the full draft in chat before confirming.
    const summary = `${action.tool_id} ${Object.entries(action.params)
      .map(([k, v]) => k === "body"
        ? `body=<${String(v).length} chars, review draft in chat>`
        : `${k}=${String(v).trim()}`)
      .join(" ")}`.trim().slice(0, MAX_SUMMARY_CHARS);
    const approval: PendingApproval = {
      id,
      tool_id: action.tool_id,
      summary,
      expires_at: new Date(expiresAtMs).toISOString(),
    };
    this.#pending.set(id, { approval, action, createdAtMs: this.#now(), expiresAtMs, dedupeKey });
    if (this.#mood !== "alert") {
      this.#mood = "asking";
      this.#bubbleText = `Confirm: ${summary}?`;
    }
    return { ok: true, approval, deduplicated: false };
  }

  /** Take (consume) a pending approval for the approve endpoint. */
  takePendingApproval(
    id: string,
  ): { readonly ok: true; readonly record: PendingApprovalRecord } | { readonly ok: false; readonly reason: "unknown" | "expired" } {
    const record = this.#pending.get(id);
    if (!record) return { ok: false, reason: "unknown" };
    this.#pending.delete(id);
    if (this.#now() >= record.expiresAtMs) {
      this.#refreshMoodAfterPending();
      return { ok: false, reason: "expired" };
    }
    this.#refreshMoodAfterPending();
    return { ok: true, record };
  }

  /** Peek a live pending record without consuming it (mobile landing). */
  pendingRecord(id: string): PendingApprovalRecord | null {
    this.#prunePending();
    return this.#pending.get(id) ?? null;
  }

  listPendingRecords(): readonly PendingApprovalRecord[] {
    this.#prunePending();
    return [...this.#pending.values()];
  }

  /** Extend a pending approval window (Phase 1.7 mobile escalation: the */
  extendPendingApproval(id: string, expiresAtMs: number): PendingApproval | null {
    const record = this.#pending.get(id);
    if (!record || this.#now() >= record.expiresAtMs) return null;
    if (expiresAtMs > record.expiresAtMs) {
      record.expiresAtMs = expiresAtMs;
      (record.approval as { expires_at: string }).expires_at =
        new Date(expiresAtMs).toISOString();
    }
    return record.approval;
  }

  /** Dismiss (cancel) a pending approval without executing it. */
  dismissPendingApproval(
    id: string,
  ): { readonly ok: true; readonly record: PendingApprovalRecord } | { readonly ok: false; readonly reason: "unknown" | "expired" } {
    return this.takePendingApproval(id);
  }

  recordActionOutcome(summary: string, success: boolean, detail = ""): void {
    this.#lastOutcome = { summary, success, detail: detail.slice(0, 500),
      at: new Date(this.#now()).toISOString() };
  }
  lastActionOutcome(): ActionOutcome | null { return this.#lastOutcome; }

  /** Append a catch-up brief entry. Same action supersedes its
   *  earlier entry — executed vs NOT executed for one action must
   *  never both sit in the brief contradicting each other. */
  addBriefEntry(
    severity: OfflineBriefEntry["severity"], summary: string, source = "brain",
  ): OfflineBriefEntry {
    const clean = summary.slice(0, MAX_SUMMARY_CHARS);
    const dup = this.#brief.find((e) => e.summary === clean);
    if (dup) return dup;
    const key = briefActionKey(clean);
    if (key) this.#brief = this.#brief.filter((e) => briefActionKey(e.summary) !== key);
    const entry: OfflineBriefEntry = {
      severity, summary: clean,
      created_at: new Date(this.#now()).toISOString(),
    };
    this.#brief = [...this.#brief, entry].slice(-MAX_BRIEF_ENTRIES);
    this.#persist();
    this.#mirror((sink) => sink.insertBrief(entry, source));
    return entry;
  }

  /** Ingest a validated event. critical -> mood alert + brief entry; */
  ingestEvent(event: EventContract): OfflineBriefEntry | null {
    // Contract rejects summaries over 500 chars; truncate here too so
    // a direct caller bypassing validation cannot bloat bubble/brief.
    const summary = event.summary.slice(0, MAX_EVENT_SUMMARY_CHARS);
    this.#bubbleText = summary;
    if (event.severity === "info") return null;
    const entry: OfflineBriefEntry = {
      severity: event.severity,
      summary,
      created_at: new Date(this.#now()).toISOString(),
    };
    this.#brief = [...this.#brief, entry].slice(-MAX_BRIEF_ENTRIES);
    if (event.severity === "critical") this.#mood = "alert";
    this.#persist();
    this.#mirror((sink) => sink.insertBrief(entry, event.source));
    return entry;
  }

  /** Acknowledge/drain the offline brief; mood settles back. */
  ackBrief(): number {
    const drained = this.#brief.length;
    this.#brief = [];
    if (this.#mood === "alert") this.#refreshMoodAfterPending(true);
    this.#bubbleText = "All caught up.";
    this.#persist();
    if (drained > 0) this.#mirror((sink) => sink.markBriefRead());
    return drained;
  }

  addChat(role: ChatMessage["role"], text: string): ChatMessage {
    const message: ChatMessage = {
      id: randomUUID(),
      role,
      text,
      ts: new Date(this.#now()).toISOString(),
    };
    this.#chat = [...this.#chat, message].slice(-MAX_CHAT_MESSAGES);
    this.#persist();
    this.#mirror((sink) => sink.insertChat(message));
    return message;
  }

  chatHistory(limit = 100): readonly ChatMessage[] {
    return this.#chat.slice(-Math.max(1, Math.min(limit, MAX_CHAT_MESSAGES)));
  }

  /** Merge remote brief/chat (Supabase startup hydration) into local */
  hydrateRemote(remote: {
    readonly brief?: readonly unknown[];
    readonly chat?: readonly unknown[];
  }): void {
    if (remote.brief) {
      const seen = new Set(this.#brief.map((e) => `${e.created_at}\n${e.summary}`));
      const fresh = remote.brief.map(parseBriefEntry)
        .filter((e): e is OfflineBriefEntry => e !== null)
        .filter((e) => !seen.has(`${e.created_at}\n${e.summary}`));
      this.#brief = [...this.#brief, ...fresh]
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(-MAX_BRIEF_ENTRIES);
      if (this.#brief.some((e) => e.severity === "critical")) this.#mood = "alert";
    }
    if (remote.chat) {
      const seen = new Set(this.#chat.map((m) => m.id));
      const fresh = remote.chat.map(parseChatMessage)
        .filter((m): m is ChatMessage => m !== null && !seen.has(m.id));
      this.#chat = [...this.#chat, ...fresh]
        .sort((a, b) => a.ts.localeCompare(b.ts))
        .slice(-MAX_CHAT_MESSAGES);
    }
    this.#persist();
  }

  #mirror(operation: (sink: StateRemoteSink) => Promise<void>): void {
    if (!this.#remote) return;
    const sink = this.#remote;
    this.#remoteQueue = this.#remoteQueue
      .then(() => operation(sink))
      .then(() => { this.#remotePersistError = null; })
      .catch((error: unknown) => {
        this.#remotePersistError = error instanceof Error
          ? `remote persist failed: ${error.message}` : "remote persist failed";
      });
  }

  async flushRemote(): Promise<void> {
    await this.#remoteQueue;
  }

  #refreshMoodAfterPending(force = false): void {
    this.#prunePending();
    if (this.#pending.size > 0) {
      if (this.#mood !== "alert" || force) this.#mood = "asking";
    } else if (this.#mood === "asking" || force) {
      this.#mood = "idle";
      this.#bubbleText = "Guardko is watching.";
    }
  }

  #prunePending(): void {
    const now = this.#now();
    for (const [id, record] of this.#pending) {
      if (now >= record.expiresAtMs) this.#pending.delete(id);
    }
  }

  #load(): void {
    try {
      const path = this.#persistPath as string;
      if (statSync(path).size > MAX_STATE_FILE_BYTES) {
        throw new Error("persisted state file too large");
      }
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isRecord(parsed)) throw new Error("persisted state is not an object");
      if (Array.isArray(parsed.offline_brief)) {
        this.#brief = parsed.offline_brief
          .map(parseBriefEntry)
          .filter((e): e is OfflineBriefEntry => e !== null)
          .slice(-MAX_BRIEF_ENTRIES);
      }
      if (Array.isArray(parsed.chat)) {
        this.#chat = parsed.chat
          .map(parseChatMessage)
          .filter((m): m is ChatMessage => m !== null)
          .slice(-MAX_CHAT_MESSAGES);
      }
      if (this.#brief.some((e) => e.severity === "critical")) this.#mood = "alert";
    } catch { // missing/corrupt state file: start empty, never crash
      this.#brief = [];
      this.#chat = [];
    }
  }

  /** Best-effort persist: failures captured in #localPersistError and */
  #persist(): void {
    if (!this.#persistPath) return;
    try {
      const data: PersistedState = { offline_brief: this.#brief, chat: this.#chat };
      mkdirSync(dirname(this.#persistPath), { recursive: true });
      const tmp = `${this.#persistPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(data), "utf8");
      renameSync(tmp, this.#persistPath);
      this.#localPersistError = null;
    } catch (error) {
      this.#localPersistError =
        error instanceof Error ? `state persist failed: ${error.message}` : "state persist failed";
    }
  }
}
