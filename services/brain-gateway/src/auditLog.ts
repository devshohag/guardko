/**
 * Persistent audit log for Kella Policy Gate decisions.
 *
 * Append-only JSONL: one JSON object per line, written synchronously so a
 * decision is durable before any tool executes (and so token consumption
 * and audit append cannot interleave with a concurrent replay in-process).
 *
 * Entries never contain approval tokens or secrets — only a SHA-256 hash of
 * the canonical params plus the param key names.
 *
 * Fail-closed contract (enforced by kellaGate.ts): if append() throws,
 * LOGGED and CONFIRMED actions do NOT execute, and DENY stays DENY.
 * SILENT read-only actions may still run, with the audit failure surfaced
 * in the gate result instead of being silently swallowed.
 */
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";

export type GateDecisionKind = "ALLOW" | "DENY" | "NEEDS_APPROVAL" | "APPROVAL_ISSUED";

export interface AuditEntry {
  /** ISO-8601 timestamp of the decision. */
  readonly ts: string;
  /** Submitted tool_id (may be an unknown string for blocked attempts). */
  readonly tool_id: string | null;
  /** Locked risk tier when the tool is known, else the submitted tier. */
  readonly risk_tier: string | null;
  readonly decision: GateDecisionKind;
  readonly reason: string;
  /** SHA-256 hex of canonical params JSON, or null when params unusable. */
  readonly params_hash: string | null;
  readonly param_keys: readonly string[];
}

/** readRecent never reads more than this many tail bytes of the log. */
export const AUDIT_TAIL_MAX_BYTES = 1024 * 1024;

export interface AuditLog {
  /**
   * Append one entry durably. Throws/rejects on write failure; the gate
   * awaits it before executing, so async sinks (Supabase) fail closed
   * exactly like the synchronous file log.
   */
  append(entry: AuditEntry): void | Promise<void>;
}

/**
 * Fan-out audit log (Phase 1.8 Task 4): every sink is attempted in
 * order (local JSONL first, then the optional Supabase mirror); if any
 * sink fails, append rejects with the first error so LOGGED/CONFIRMED
 * actions fail closed even when only the remote mirror is down.
 */
export class CompositeAuditLog implements AuditLog {
  readonly #logs: readonly AuditLog[];

  constructor(logs: readonly AuditLog[]) {
    if (logs.length === 0) throw new Error("CompositeAuditLog requires at least one sink");
    this.#logs = [...logs];
  }

  async append(entry: AuditEntry): Promise<void> {
    let firstError: unknown;
    for (const log of this.#logs) {
      try {
        await log.append(entry);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }
}

/** Append-only JSONL file audit log with an injected path. */
export class FileAuditLog implements AuditLog {
  readonly #path: string;

  constructor(path: string) {
    if (!path || path.trim().length === 0) {
      throw new Error("FileAuditLog requires a non-empty path");
    }
    this.#path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  append(entry: AuditEntry): void {
    appendFileSync(this.#path, `${JSON.stringify(entry)}\n`, "utf8");
  }

  /**
   * Most recent entries (oldest first), for GET /v1/audit. Reads only
   * the last `maxTailBytes` (default 1MB) of the file, so a huge log
   * cannot blow up memory/latency; a partial first line from the tail
   * cut is discarded. Corrupt lines are skipped.
   */
  readRecent(limit = 50, maxTailBytes = AUDIT_TAIL_MAX_BYTES): AuditEntry[] {
    let raw: string;
    let fd: number;
    try {
      fd = openSync(this.#path, "r");
    } catch {
      return [];
    }
    try {
      const size = fstatSync(fd).size;
      if (size === 0) return [];
      const tailBytes = Math.max(1, Math.min(Math.floor(maxTailBytes) || AUDIT_TAIL_MAX_BYTES, size));
      const start = size - tailBytes;
      const buffer = Buffer.alloc(tailBytes);
      const read = readSync(fd, buffer, 0, tailBytes, start);
      raw = buffer.subarray(0, read).toString("utf8");
      if (start > 0) {
        const firstNewline = raw.indexOf("\n");
        raw = firstNewline === -1 ? "" : raw.slice(firstNewline + 1);
      }
    } catch {
      return [];
    } finally {
      closeSync(fd);
    }
    const entries: AuditEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        // Skip a torn/corrupt line rather than fail the whole read.
      }
    }
    return entries.slice(-Math.max(1, limit));
  }
}

/** In-memory audit log for tests and ephemeral runs. */
export class InMemoryAuditLog implements AuditLog {
  readonly #entries: AuditEntry[] = [];

  append(entry: AuditEntry): void {
    this.#entries.push(Object.freeze({ ...entry, param_keys: [...entry.param_keys] }));
  }

  entries(): readonly AuditEntry[] {
    return [...this.#entries];
  }
}
