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
import { appendFileSync, mkdirSync } from "node:fs";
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

export interface AuditLog {
  /** Append one entry durably. Throws on write failure (fail-closed). */
  append(entry: AuditEntry): void;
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
