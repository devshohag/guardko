/**
 * Brain <-> VPS daemon command bus (Phase 1.8 Task 2).
 *
 * The daemon is outbound-only: the Brain queues vps.* commands here and
 * the daemon polls GET /v1/vps/commands/poll, executes locally, then
 * POSTs the result back, resolving the waiting connector caller.
 *
 * Restart approval flow: the human Confirm mints a 60s signed token;
 * KellaGate verifies + consumes it in the Brain, then the SAME token
 * travels inside the queued restart command so the daemon can verify
 * signature/expiry/binding and consume it in its own nonce store
 * before restarting (defense in depth — a compromised Brain queue
 * alone cannot restart anything). The token is only ever present on
 * vps.restart_allowlisted_service commands, is never logged/audited,
 * and the queue TTL (<=60s) never outlives it.
 */
import { randomUUID } from "node:crypto";
import { hashParams } from "./approvalTokens.js";
import { redactSensitive } from "./redact.js";

export const VPS_COMMAND_TTL_MS = 60_000;
export const VPS_COMMAND_QUEUE_CAP = 20;
export const VPS_POLL_MAX_COMMANDS = 5;
export const RESTART_TOOL_ID = "vps.restart_allowlisted_service";
export const VPS_WAITER_CAP_PER_ENTRY = 16;
export const VPS_WAITER_CAP_GLOBAL = 64;
export const VPS_AGENT_CAP = 64;
export const VPS_POLL_RATE_PER_MINUTE = 30;
export const VPS_RESULT_OUTPUT_CAP_BYTES = 64 * 1024;
/**
 * Claimed commands keep a result-intake grace window after expiry:
 * the daemon may have executed (e.g. a restart) just before expiry
 * while its result POST lands late. Accepting that result in grace
 * records the truth in brief/audit instead of 404ing it — callers
 * must check brief/audit before re-confirming a timed-out restart,
 * or they may restart twice.
 */
export const VPS_RESULT_GRACE_MS = 60_000;

export interface VpsQueuedCommand {
  readonly command_id: string;
  readonly tool_id: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly queued_at: string;
  readonly expires_at: string;
  /** Restart only: signed approval for daemon-side verification. */
  readonly approval_token?: string;
}

/** Legacy enqueue-only queue (tests / custom transports). */
export interface VpsCommandQueue {
  enqueue(command: VpsQueuedCommand): void | Promise<void>;
}

export interface VpsCommandResult {
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
  readonly completed_at?: string;
}

export type VpsWaitOutcome =
  | { readonly kind: "result"; readonly command: VpsQueuedCommand; readonly result: VpsCommandResult }
  | { readonly kind: "timeout"; readonly command: VpsQueuedCommand }
  | { readonly kind: "queue_full" }
  | { readonly kind: "waiter_limit" };

interface Entry {
  readonly command: VpsQueuedCommand;
  readonly expiresAtMs: number;
  readonly dedupeKey: string | null;
  claimedBy: string | null;
  done: boolean;
  waitersExpired: boolean;
  readonly waiters: Array<(r: VpsCommandResult | null) => void>;
}

export interface VpsCommandBusOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly cap?: number;
  readonly newCommandId?: () => string;
  /** Called once per accepted result (audit/state/bus wiring). */
  readonly onResult?: (command: VpsQueuedCommand, agentId: string, result: VpsCommandResult) => void;
  readonly waiterCapPerEntry?: number;
  readonly waiterCapGlobal?: number;
  readonly agentCap?: number;
  readonly pollRatePerMinute?: number;
  readonly resultGraceMs?: number;
}

export class VpsCommandBus implements VpsCommandQueue {
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #cap: number;
  readonly #newId: () => string;
  readonly #onResult: VpsCommandBusOptions["onResult"];
  readonly #waiterCapPerEntry: number;
  readonly #waiterCapGlobal: number;
  readonly #agentCap: number;
  readonly #pollRatePerMinute: number;
  readonly #resultGraceMs: number;
  readonly #entries = new Map<string, Entry>();
  readonly #pollsByAgent = new Map<string, number[]>();

  constructor(options: VpsCommandBusOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? VPS_COMMAND_TTL_MS;
    if (!Number.isFinite(this.#ttlMs) || this.#ttlMs < 1_000 || this.#ttlMs > VPS_COMMAND_TTL_MS) {
      throw new Error("VPS command TTL must be within 1000..60000 ms (approval token lifetime)");
    }
    this.#cap = options.cap ?? VPS_COMMAND_QUEUE_CAP;
    if (!Number.isInteger(this.#cap) || this.#cap < 1 || this.#cap > 200) {
      throw new Error("VPS command queue cap must be an integer in 1..200");
    }
    this.#newId = options.newCommandId ?? (() => randomUUID());
    this.#onResult = options.onResult;
    this.#waiterCapPerEntry = options.waiterCapPerEntry ?? VPS_WAITER_CAP_PER_ENTRY;
    this.#waiterCapGlobal = options.waiterCapGlobal ?? VPS_WAITER_CAP_GLOBAL;
    this.#agentCap = options.agentCap ?? VPS_AGENT_CAP;
    this.#pollRatePerMinute = options.pollRatePerMinute ?? VPS_POLL_RATE_PER_MINUTE;
    this.#resultGraceMs = options.resultGraceMs ?? VPS_RESULT_GRACE_MS;
    for (const [name, v] of [["waiterCapPerEntry", this.#waiterCapPerEntry],
      ["waiterCapGlobal", this.#waiterCapGlobal], ["agentCap", this.#agentCap],
      ["pollRatePerMinute", this.#pollRatePerMinute]] as const) {
      if (!Number.isInteger(v) || v < 1 || v > 10_000) throw new Error(`${name} must be an integer in 1..10000`);
    }
    if (!Number.isFinite(this.#resultGraceMs) || this.#resultGraceMs < 0 || this.#resultGraceMs > 600_000) {
      throw new Error("resultGraceMs must be within 0..600000");
    }
  }

  /** Legacy fire-and-forget enqueue (no waiter). */
  enqueue(command: VpsQueuedCommand): void {
    this.#add(command, null);
  }

  /**
   * Queue a command and wait for the daemon result. Identical pending
   * read-only commands deduplicate onto one queue entry (all waiters
   * resolve with the same result); restarts are never deduplicated
   * because each carries its own single-use approval token.
   */
  async enqueueAndWait(
    input: { tool_id: string; params: Readonly<Record<string, unknown>>; approval_token?: string },
    waitMs: number,
  ): Promise<VpsWaitOutcome> {
    this.#prune();
    const dedupeKey = input.tool_id === RESTART_TOOL_ID
      ? null
      : `${input.tool_id}:${hashParams(input.params) ?? ""}`;
    let entry = dedupeKey
      ? [...this.#entries.values()].find((e) => !e.done && e.dedupeKey === dedupeKey)
      : undefined;
    if (!entry) {
      const now = this.#now();
      const command: VpsQueuedCommand = {
        command_id: this.#newId(),
        tool_id: input.tool_id,
        params: { ...input.params },
        queued_at: new Date(now).toISOString(),
        expires_at: new Date(now + this.#ttlMs).toISOString(),
        ...(input.tool_id === RESTART_TOOL_ID && input.approval_token
          ? { approval_token: input.approval_token } : {}),
      };
      entry = this.#add(command, dedupeKey) ?? undefined;
      if (!entry) return { kind: "queue_full" };
    }
    const totalWaiters = [...this.#entries.values()]
      .reduce((n, e) => n + e.waiters.length, 0);
    if (entry.waiters.length >= this.#waiterCapPerEntry ||
        totalWaiters >= this.#waiterCapGlobal) {
      return { kind: "waiter_limit" };
    }
    const result = await new Promise<VpsCommandResult | null>((resolve) => {
      let settled = false;
      const waiter = (r: VpsCommandResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        // Remove the callback on timeout so stale waiters neither
        // count against the waiter caps nor accumulate until the
        // entry completes/prunes.
        const idx = entry.waiters.indexOf(waiter);
        if (idx >= 0) entry.waiters.splice(idx, 1);
        waiter(null);
      }, Math.max(1, waitMs));
      timer.unref?.();
      entry.waiters.push(waiter);
    });
    return result
      ? { kind: "result", command: entry.command, result }
      : { kind: "timeout", command: entry.command };
  }

  #add(command: VpsQueuedCommand, dedupeKey: string | null): Entry | null {
    this.#prune();
    const pending = [...this.#entries.values()].filter((e) => !e.done).length;
    if (pending >= this.#cap) return null;
    const entry: Entry = {
      command,
      expiresAtMs: Date.parse(command.expires_at) || this.#now() + this.#ttlMs,
      dedupeKey, claimedBy: null, done: false, waitersExpired: false, waiters: [],
    };
    this.#entries.set(command.command_id, entry);
    return entry;
  }

  /**
   * Claim up to VPS_POLL_MAX_COMMANDS unexpired commands for an agent.
   * A command claimed by one agent is only re-offered to that same
   * agent (lost-response retry; the daemon dedupes by command_id and
   * the restart nonce prevents double execution).
   */
  poll(agentId: string):
    | { ok: true; commands: VpsQueuedCommand[] }
    | { ok: false; status: number; error: string } {
    this.#prune();
    const now = this.#now();
    let hits = this.#pollsByAgent.get(agentId);
    if (!hits) {
      if (this.#pollsByAgent.size >= this.#agentCap) {
        return { ok: false, status: 429, error: "too many distinct VPS agents" };
      }
      hits = [];
      this.#pollsByAgent.set(agentId, hits);
    }
    while (hits.length && now - (hits[0] as number) >= 60_000) hits.shift();
    if (hits.length >= this.#pollRatePerMinute) {
      return { ok: false, status: 429, error: "VPS poll rate limit exceeded" };
    }
    hits.push(now);
    const out: VpsQueuedCommand[] = [];
    for (const entry of this.#entries.values()) {
      if (out.length >= VPS_POLL_MAX_COMMANDS) break;
      if (entry.done || now >= entry.expiresAtMs) continue;
      if (entry.claimedBy !== null && entry.claimedBy !== agentId) continue;
      entry.claimedBy = agentId;
      out.push(entry.command);
    }
    return { ok: true, commands: out };
  }

  /**
   * Accept a daemon result exactly once. Unknown/expired/already-done
   * commands and results from a different agent than the claimer are
   * rejected. Error text is redacted + capped before it can reach a
   * caller, brief, or audit entry.
   */
  complete(
    commandId: string, agentId: string, raw: VpsCommandResult,
  ): { ok: true } | { ok: false; status: number; error: string } {
    this.#prune();
    const entry = this.#entries.get(commandId);
    if (!entry) return { ok: false, status: 404, error: "unknown or expired command" };
    if (entry.done) return { ok: false, status: 409, error: "command already completed" };
    if (entry.claimedBy !== agentId) {
      return { ok: false, status: 403,
        error: entry.claimedBy === null
          ? "command was never claimed by this agent (poll first)"
          : "command was claimed by a different agent" };
    }
    entry.done = true;
    let output = raw.output;
    if (output !== undefined) {
      let serialized = "";
      try { serialized = JSON.stringify(output) ?? ""; } catch { serialized = ""; }
      if (serialized.length > VPS_RESULT_OUTPUT_CAP_BYTES) {
        output = { truncated: true,
          preview: serialized.slice(0, VPS_RESULT_OUTPUT_CAP_BYTES) };
      }
    }
    const result: VpsCommandResult = {
      ok: raw.ok === true,
      ...(output !== undefined ? { output } : {}),
      ...(raw.error
        ? { error: redactSensitive(String(raw.error), [entry.command.approval_token]).slice(0, 500) }
        : {}),
      completed_at: new Date(this.#now()).toISOString(), // server-stamped; daemon clock untrusted
    };
    for (const resolve of entry.waiters.splice(0)) resolve(result);
    try {
      this.#onResult?.(entry.command, agentId, result);
    } catch { /* audit/state callback must not fail result intake */ }
    return { ok: true };
  }

  /** True when any daemon polled within the window (presence hint). */
  agentSeenWithin(windowMs: number): boolean {
    const cutoff = this.#now() - windowMs;
    return [...this.#pollsByAgent.values()]
      .some((hits) => hits.some((t) => t >= cutoff));
  }

  get pendingCount(): number {
    this.#prune();
    const now = this.#now();
    return [...this.#entries.values()]
      .filter((e) => !e.done && now < e.expiresAtMs).length;
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, entry] of this.#entries) {
      if (now >= entry.expiresAtMs && !entry.waitersExpired) {
        // Expiry wakes waiters with null (timeout). Unclaimed entries
        // drop immediately; claimed entries stay for the result-intake
        // grace window (see VPS_RESULT_GRACE_MS) but are never
        // re-offered by poll().
        entry.waitersExpired = true;
        for (const resolve of entry.waiters.splice(0)) resolve(null);
        if (entry.claimedBy === null && !entry.done) this.#entries.delete(id);
      }
      if (now >= entry.expiresAtMs + this.#resultGraceMs) {
        this.#entries.delete(id);
      }
    }
    for (const [agent, hits] of this.#pollsByAgent) {
      const last = hits[hits.length - 1] ?? 0;
      if (now - last > 10 * 60_000) this.#pollsByAgent.delete(agent);
    }
  }
}

export function isVpsCommandBus(queue: VpsCommandQueue | undefined): queue is VpsCommandBus {
  return queue instanceof VpsCommandBus;
}
