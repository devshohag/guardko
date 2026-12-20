/**
 * Persistent audit log for Kella Policy Gate decisions.
 *
 * Append-only JSONL: one JSON object per line, written synchronously
 * and fsync'd so a decision is durable before any tool executes (and
 * so token consumption and audit append cannot interleave with a
 * concurrent replay in-process).
 *
 * Batch C hardening:
 * - Hash chain: every entry carries prev_hash (hash of the previous
 *   entry, null at genesis) and hash = SHA-256(prev_hash + canonical
 *   entry). Tampering with, deleting, or reordering a historical
 *   entry breaks verification (verifyAuditChain). The chain survives
 *   restarts (seeded from the file tail) and rotation.
 * - Size rotation: at maxBytes (default 10 MiB) the file rotates to
 *   <path>.1 … <path>.5 (older dropped), fsync'ing files and the
 *   directory so a crash cannot resurrect a torn state.
 * - Completion entries: the gate appends a COMPLETED entry after the
 *   executor outcome, so ALLOW (pre-execution) is always paired with
 *   its result.
 *
 * Entries never contain approval tokens or secrets — only a SHA-256 hash of
 * the canonical params plus the param key names.
 *
 * Fail-closed contract (enforced by kellaGate.ts): if append() throws,
 * LOGGED and CONFIRMED actions do NOT execute, and DENY stays DENY.
 * SILENT read-only actions may still run, with the audit failure surfaced
 * in the gate result instead of being silently swallowed.
 */
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, fstatSync, mkdirSync, openSync,
  readSync, renameSync, rmSync, writeSync,
} from "node:fs";
import { dirname } from "node:path";

export type GateDecisionKind =
  | "ALLOW" | "DENY" | "NEEDS_APPROVAL" | "APPROVAL_ISSUED" | "COMPLETED";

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
  /** Hash of the previous entry in the chain; null at genesis. */
  readonly prev_hash?: string | null;
  /** SHA-256 of prev_hash + this entry (see computeAuditHash). */
  readonly hash?: string;
}

/** readRecent never reads more than this many tail bytes of the log. */
export const AUDIT_TAIL_MAX_BYTES = 1024 * 1024;
export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_AUDIT_MAX_FILES = 5;

export interface AuditLog {
  /**
   * Append one entry durably. Throws/rejects on write failure; the gate
   * awaits it before executing, so async sinks (Supabase) fail closed
   * exactly like the synchronous file log.
   */
  append(entry: AuditEntry): void | Promise<void>;
  /** Release underlying resources (file descriptor) on shutdown. */
  close?(): void | Promise<void>;
}

/** Canonical JSON (sorted keys) of the entry fields covered by the hash. */
function canonicalEntry(entry: AuditEntry): string {
  const covered: Record<string, unknown> = {
    ts: entry.ts,
    tool_id: entry.tool_id,
    risk_tier: entry.risk_tier,
    decision: entry.decision,
    reason: entry.reason,
    params_hash: entry.params_hash,
    param_keys: [...entry.param_keys],
    prev_hash: entry.prev_hash ?? null,
  };
  return JSON.stringify(covered, Object.keys(covered).sort());
}

/** Chain hash for an entry whose prev_hash is already set. */
export function computeAuditHash(entry: AuditEntry): string {
  return createHash("sha256")
    .update(`${entry.prev_hash ?? ""}\n${canonicalEntry(entry)}`, "utf8")
    .digest("hex");
}

/**
 * Verify a sequence of entries (oldest first) forms an intact chain:
 * each prev_hash links to the previous entry's hash and each hash
 * recomputes. A leading entry with a non-null prev_hash is accepted
 * as a window into a longer chain (e.g. readRecent after rotation);
 * legacy entries without hash fields fail verification.
 */
export function verifyAuditChain(entries: readonly AuditEntry[]): boolean {
  let previousHash: string | null | undefined;
  for (const entry of entries) {
    if (typeof entry.hash !== "string" || entry.prev_hash === undefined) {
      return false;
    }
    if (previousHash !== undefined && entry.prev_hash !== previousHash) {
      return false;
    }
    if (computeAuditHash(entry) !== entry.hash) return false;
    previousHash = entry.hash;
  }
  return true;
}

/**
 * Hash-chain state shared by the audit sinks. stamp() is pure: the
 * caller advances the chain only after the entry is durably stored
 * somewhere, so a failed append never leaves prev_hash pointing at
 * an entry that does not exist.
 */
export class AuditChain {
  #lastHash: string | null;

  constructor(seed: string | null = null) {
    this.#lastHash = seed;
  }

  get lastHash(): string | null {
    return this.#lastHash;
  }

  /** Return a copy of entry with prev_hash/hash filled in. */
  stamp(entry: AuditEntry): AuditEntry {
    if (typeof entry.hash === "string" && entry.prev_hash !== undefined) {
      return entry; // already stamped upstream (composite fan-out)
    }
    const stamped: AuditEntry = { ...entry, prev_hash: this.#lastHash };
    return { ...stamped, hash: computeAuditHash(stamped) };
  }

  /** Record a stamped entry as the chain head (after durable write). */
  advance(entry: AuditEntry): void {
    if (typeof entry.hash === "string") this.#lastHash = entry.hash;
  }
}

/**
 * Fan-out audit log (Phase 1.8 Task 4): every sink is attempted in
 * order (local JSONL first, then the optional Supabase mirror); if any
 * sink fails, append rejects with the first error so LOGGED/CONFIRMED
 * actions fail closed even when only the remote mirror is down.
 * Entries are chain-stamped once here so every sink stores the same
 * prev_hash/hash; seed the chain from the file log's lastHash so the
 * chain continues across restarts.
 */
export class CompositeAuditLog implements AuditLog {
  readonly #logs: readonly AuditLog[];
  readonly #chain: AuditChain;

  constructor(
    logs: readonly AuditLog[],
    options: { readonly chainSeed?: string | null } = {},
  ) {
    if (logs.length === 0) throw new Error("CompositeAuditLog requires at least one sink");
    this.#logs = [...logs];
    this.#chain = new AuditChain(options.chainSeed ?? null);
  }

  async append(entry: AuditEntry): Promise<void> {
    const stamped = this.#chain.stamp(entry);
    let firstError: unknown;
    let stored = false;
    for (const log of this.#logs) {
      try {
        await log.append(stamped);
        stored = true;
      } catch (error) {
        firstError ??= error;
      }
    }
    // Advance if the entry landed anywhere: sinks that stored it form
    // a continuous chain; a sink that missed it shows a detectable gap.
    if (stored) this.#chain.advance(stamped);
    if (firstError !== undefined) throw firstError;
  }

  /** Close every sink that holds resources; first error surfaces. */
  async close(): Promise<void> {
    let firstError: unknown;
    for (const log of this.#logs) {
      try { await log.close?.(); } catch (error) { firstError ??= error; }
    }
    if (firstError !== undefined) throw firstError;
  }
}

export interface FileAuditLogOptions {
  /** Rotate when the next entry would exceed this size (default 10 MiB). */
  readonly maxBytes?: number;
  /** Rotated files kept: <path>.1 … <path>.N (default 5, 0 = drop). */
  readonly maxFiles?: number;
}

/** Last parseable line's hash (or raw-line hash for legacy entries). */
function tailChainSeed(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return null;
    const tailBytes = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(tailBytes);
    const read = readSync(fd, buffer, 0, tailBytes, size - tailBytes);
    const lines = buffer.subarray(0, read).toString("utf8").split("\n")
      .filter((line) => line.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] as string;
      try {
        const parsed = JSON.parse(line) as AuditEntry;
        if (typeof parsed.hash === "string") return parsed.hash;
        // Legacy pre-chain entry: bind the new chain to its exact bytes.
        return createHash("sha256").update(line, "utf8").digest("hex");
      } catch {
        // Torn final line: keep scanning backwards for an intact entry.
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Append-only JSONL file audit log: fsync per entry, rotation, chain. */
export class FileAuditLog implements AuditLog {
  readonly #path: string;
  readonly #maxBytes: number;
  readonly #maxFiles: number;
  readonly #chain: AuditChain;
  #fd: number;
  #size: number;
  #closed = false;

  constructor(path: string, options: FileAuditLogOptions = {}) {
    if (!path || path.trim().length === 0) {
      throw new Error("FileAuditLog requires a non-empty path");
    }
    this.#path = path;
    this.#maxBytes = options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES;
    this.#maxFiles = options.maxFiles ?? DEFAULT_AUDIT_MAX_FILES;
    if (!Number.isInteger(this.#maxBytes) || this.#maxBytes < 1) {
      throw new Error("audit maxBytes must be a positive integer");
    }
    if (!Number.isInteger(this.#maxFiles) || this.#maxFiles < 0 || this.#maxFiles > 100) {
      throw new Error("audit maxFiles must be an integer within 0..100");
    }
    mkdirSync(dirname(path), { recursive: true });
    // Seed from the current file, else the newest rotated file (the
    // current file may have been rotated away and recreated empty).
    let seed = tailChainSeed(path);
    for (let i = 1; seed === null && i <= this.#maxFiles; i++) {
      seed = tailChainSeed(`${path}.${i}`);
    }
    this.#chain = new AuditChain(seed);
    this.#fd = openSync(path, "a");
    this.#size = fstatSync(this.#fd).size;
    this.#fsyncDir();
  }

  /** Chain head, for seeding a CompositeAuditLog around this sink. */
  get lastHash(): string | null {
    return this.#chain.lastHash;
  }

  append(entry: AuditEntry): void {
    if (this.#closed) throw new Error("FileAuditLog is closed");
    const stamped = this.#chain.stamp(entry);
    const line = `${JSON.stringify(stamped)}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    if (this.#size > 0 && this.#size + bytes > this.#maxBytes) {
      this.#rotate();
    }
    writeSync(this.#fd, line, null, "utf8");
    fsyncSync(this.#fd);
    this.#size += bytes;
    this.#chain.advance(stamped);
  }

  /** Flush (fsync) and close the descriptor. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { fsyncSync(this.#fd); } finally { closeSync(this.#fd); }
  }

  #rotate(): void {
    closeSync(this.#fd);
    try {
      if (this.#maxFiles === 0) {
        rmSync(this.#path, { force: true });
      } else {
        rmSync(`${this.#path}.${this.#maxFiles}`, { force: true });
        for (let i = this.#maxFiles - 1; i >= 1; i--) {
          if (existsSync(`${this.#path}.${i}`)) {
            renameSync(`${this.#path}.${i}`, `${this.#path}.${i + 1}`);
          }
        }
        renameSync(this.#path, `${this.#path}.1`);
      }
    } finally {
      this.#fd = openSync(this.#path, "a");
      this.#size = fstatSync(this.#fd).size;
      this.#fsyncDir();
    }
  }

  /** Best-effort directory fsync (unsupported on some platforms). */
  #fsyncDir(): void {
    let dirFd: number | undefined;
    try {
      dirFd = openSync(dirname(this.#path), "r");
      fsyncSync(dirFd);
    } catch {
      // Directory fsync is a durability bonus, never a failure mode.
    } finally {
      if (dirFd !== undefined) {
        try { closeSync(dirFd); } catch { /* already closed */ }
      }
    }
  }

  /**
   * Most recent entries (oldest first), for GET /v1/audit. Reads only
   * the last `maxTailBytes` (default 1MB) of the current file — plus
   * rotated files, newest first, when the current file holds fewer
   * than `limit` entries — so a huge log cannot blow up
   * memory/latency; a partial first line from the tail cut is
   * discarded. Corrupt lines are skipped.
   */
  readRecent(limit = 50, maxTailBytes = AUDIT_TAIL_MAX_BYTES): AuditEntry[] {
    const wanted = Math.max(1, limit);
    let entries = this.#readTail(this.#path, maxTailBytes);
    for (let i = 1; entries.length < wanted && i <= this.#maxFiles; i++) {
      const older = this.#readTail(`${this.#path}.${i}`, maxTailBytes);
      if (older.length === 0) break;
      entries = [...older, ...entries];
    }
    return entries.slice(-wanted);
  }

  #readTail(path: string, maxTailBytes: number): AuditEntry[] {
    let raw: string;
    let fd: number;
    try {
      fd = openSync(path, "r");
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
    return entries;
  }
}

/** In-memory audit log for tests and ephemeral runs (chain-stamped). */
export class InMemoryAuditLog implements AuditLog {
  readonly #entries: AuditEntry[] = [];
  readonly #chain = new AuditChain();

  append(entry: AuditEntry): void {
    const stamped = this.#chain.stamp(entry);
    this.#entries.push(Object.freeze({
      ...stamped, param_keys: [...stamped.param_keys],
    }));
    this.#chain.advance(stamped);
  }

  entries(): readonly AuditEntry[] {
    return [...this.#entries];
  }
}
