/**
 * Brain state (Phase 1.3): character mood/bubble, pending approvals,
 * offline catch-up brief queue, and synced chat history.
 *
 * Persistence is optional: with `persistPath` set, brief + chat are
 * written to a JSON file (atomic-ish tmp+rename, synchronous like the
 * audit log) and reloaded on start, so a Brain restart keeps the
 * catch-up brief. Pending approvals and mood are runtime-only: a
 * restart drops unconfirmed approvals (fail-safe, 60s window anyway)
 * and mood returns to idle. Without persistPath everything is
 * in-memory (tests, ephemeral runs).
 *
 * Pending approvals are capped (default 20) and deduplicated by
 * tool_id + canonical params: repeating an identical CONFIRMED
 * execute returns the existing pending approval with its ORIGINAL
 * expiry (never refreshed, so spam cannot keep a confirm window
 * alive); a new distinct approval beyond the cap is rejected
 * (HTTP 429) instead of growing state unboundedly.
 *
 * Persisted state is untrusted on load: entries are re-validated
 * (severity/role enums, string types/lengths, ISO timestamps,
 * unknown fields stripped) and sliced to the newest
 * MAX_BRIEF_ENTRIES / MAX_CHAT_MESSAGES. Persistence is
 * best-effort: a write failure never fails the mutation (no 500
 * after state already changed, so client retries cannot duplicate
 * brief/chat entries); the error is captured in `persistError()`
 * and surfaced by the HTTP layer as `persist_error`.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  ActionContract,
  CharacterMood,
  CharacterSyncContract,
  EventContract,
  OfflineBriefEntry,
  PendingApproval,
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
  /** tool_id + canonical params; identical executes dedupe to one pending. */
  readonly dedupeKey: string;
}

export type AddPendingApprovalResult =
  | { readonly ok: true; readonly approval: PendingApproval; readonly deduplicated: boolean }
  | { readonly ok: false; readonly reason: "capacity" };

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
  // Reject rollover dates (2026-02-30) that Date.parse silently normalizes.
  const [y, mo, d, h, mi, s] = text.split(/[-T:.Z+]/).map(Number);
  const check = new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!));
  const ok = check.getUTCFullYear() === y && check.getUTCMonth() === mo! - 1 &&
    check.getUTCDate() === d && check.getUTCHours() === h &&
    check.getUTCMinutes() === mi && check.getUTCSeconds() === s;
  return ok ? text : null;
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

/** Canonical dedupe key: sorted param keys, trimmed string values. */
function pendingDedupeKey(action: ActionContract): string {
  const params: Record<string, string> = {};
  for (const key of Object.keys(action.params).sort()) {
    const value = action.params[key];
    params[key] = typeof value === "string" ? value.trim() : String(value);
  }
  return `${action.tool_id}\n${JSON.stringify(params)}`;
}

export class BrainState {
  #mood: CharacterMood = "idle";
  #bubbleText = "Guardko is watching.";
  readonly #pending = new Map<string, PendingApprovalRecord>();
  #brief: OfflineBriefEntry[] = [];
  #chat: ChatMessage[] = [];
  readonly #now: () => number;
  readonly #persistPath: string | undefined;
  readonly #maxPendingApprovals: number;
  #persistError: string | null = null;

  constructor(
    options: {
      readonly now?: () => number;
      readonly persistPath?: string;
      readonly maxPendingApprovals?: number;
    } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#persistPath = options.persistPath;
    this.#maxPendingApprovals = options.maxPendingApprovals ?? MAX_PENDING_APPROVALS;
    if (!Number.isInteger(this.#maxPendingApprovals) || this.#maxPendingApprovals < 1) {
      throw new Error("maxPendingApprovals must be a positive integer");
    }
    if (this.#persistPath) this.#load();
  }

  /**
   * Last persistence failure, or null when the last write succeeded
   * (or persistence is disabled). Mutations succeed in memory even
   * when this is set; the HTTP layer surfaces it as `persist_error`.
   */
  persistError(): string | null {
    return this.#persistError;
  }

  characterState(): CharacterSyncContract {
    this.#prunePending();
    return {
      mood: this.#mood,
      bubble_text: this.#bubbleText,
      pending_approvals: [...this.#pending.values()].map((r) => r.approval),
      offline_brief: [...this.#brief],
    };
  }

  /**
   * Register a CONFIRMED action awaiting the human Confirm click.
   * Identical tool+params dedupe to the existing pending approval
   * (original expiry kept, never refreshed); beyond the cap a new
   * distinct approval is rejected with reason "capacity".
   */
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
    const summary = `${action.tool_id} ${Object.entries(action.params)
      .map(([k, v]) => `${k}=${String(v).trim()}`)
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

  /**
   * Take (consume) a pending approval for the approve endpoint.
   * Single-use: the record is removed whether or not it expired, so a
   * replayed approve id can never execute twice.
   */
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

  /**
   * Extend a pending approval window (Phase 1.7 mobile escalation: the
   * human is away from the desktop, so the 60s desktop confirm window
   * becomes the mobile window once escalated). Only ever extends, and
   * the gate approval token minted at tap time stays 60s single-use.
   */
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

  /** Append a catch-up brief entry (escalation / mobile approve/dismiss). */
  addBriefEntry(severity: OfflineBriefEntry["severity"], summary: string): OfflineBriefEntry {
    const entry: OfflineBriefEntry = {
      severity,
      summary: summary.slice(0, MAX_SUMMARY_CHARS),
      created_at: new Date(this.#now()).toISOString(),
    };
    this.#brief = [...this.#brief, entry].slice(-MAX_BRIEF_ENTRIES);
    this.#persist();
    return entry;
  }

  /**
   * Ingest a validated event. critical -> mood alert + brief entry;
   * warn -> brief entry + bubble (mood unchanged unless idle -> asking
   * is reserved for approvals, so warn keeps current mood); info ->
   * bubble only. Returns the brief entry when one was queued.
   */
  ingestEvent(event: EventContract): OfflineBriefEntry | null {
    this.#bubbleText = event.summary;
    if (event.severity === "info") return null;
    const entry: OfflineBriefEntry = {
      severity: event.severity,
      summary: event.summary,
      created_at: new Date(this.#now()).toISOString(),
    };
    this.#brief = [...this.#brief, entry].slice(-MAX_BRIEF_ENTRIES);
    if (event.severity === "critical") this.#mood = "alert";
    this.#persist();
    return entry;
  }

  /** Acknowledge/drain the offline brief; mood settles back. */
  ackBrief(): number {
    const drained = this.#brief.length;
    this.#brief = [];
    if (this.#mood === "alert") this.#refreshMoodAfterPending(true);
    this.#bubbleText = "All caught up.";
    this.#persist();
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
    return message;
  }

  chatHistory(limit = 100): readonly ChatMessage[] {
    return this.#chat.slice(-Math.max(1, Math.min(limit, MAX_CHAT_MESSAGES)));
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
    } catch {
      // Missing/corrupt/hostile state file: start empty, never crash.
      this.#brief = [];
      this.#chat = [];
    }
  }

  /**
   * Best-effort persist: failures are captured in #persistError and
   * surfaced to callers, never thrown after the in-memory mutation
   * already succeeded (a 500 there invites duplicate retries).
   */
  #persist(): void {
    if (!this.#persistPath) return;
    try {
      const data: PersistedState = { offline_brief: this.#brief, chat: this.#chat };
      mkdirSync(dirname(this.#persistPath), { recursive: true });
      const tmp = `${this.#persistPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(data), "utf8");
      renameSync(tmp, this.#persistPath);
      this.#persistError = null;
    } catch (error) {
      this.#persistError =
        error instanceof Error ? `state persist failed: ${error.message}` : "state persist failed";
    }
  }
}
