/**
 * Background WhatsApp dispatch queue (Phase 1.7 QA hardening).
 *
 * - HTTP handlers only enqueue; sending happens off the request path.
 * - Dedupe is marked ONLY after a successful send. Failures stay
 *   queued and retry from the sweep with exponential backoff.
 * - Single-flight processing + per-key in-flight state gives exactly
 *   one successful dispatch per dedupe key.
 * - Global attempt budget per window caps escalation floods; distinct
 *   critical-event alerts have a smaller sub-budget and excess events
 *   coalesce into one summary dispatch. Pending approvals are always
 *   processed first and may use the reserved remainder of the budget.
 */
import type { WhatsAppAlert, WhatsAppDispatcher, WhatsAppSendResult } from "./whatsapp.js";

export type DispatchKind = "pending" | "event" | "coalesced";

export interface DispatchJob extends WhatsAppAlert {
  readonly key: string;
  readonly kind: DispatchKind;
  readonly pendingId?: string;
  expiresAtMs: number;
  summary: string;
  approveUrl: string;
  dismissUrl: string;
}

export interface DispatchOptions {
  readonly maxAttempts?: number;
  readonly retryBaseMs?: number;
  readonly budgetWindowMs?: number;
  readonly maxDispatchesPerWindow?: number;
  readonly maxEventDispatchesPerWindow?: number;
}

export interface DispatchHooks {
  /** Return refreshed job, or null to cancel (e.g. pending handled). */
  prepare(job: DispatchJob): DispatchJob | null;
  onAttempt(job: DispatchJob, result: WhatsAppSendResult, final: boolean): void;
  onExpired(job: DispatchJob): void;
}

interface Entry {
  job: DispatchJob;
  attempts: number;
  nextAtMs: number;
  createdAtMs: number;
  coalescedCount: number;
  latestSummary: string;
}

const PRIORITY: Record<DispatchKind, number> = { pending: 0, coalesced: 1, event: 2 };

export class EscalationDispatchQueue {
  readonly #whatsapp: WhatsAppDispatcher;
  readonly #now: () => number;
  readonly #hooks: DispatchHooks;
  readonly #maxAttempts: number;
  readonly #retryBaseMs: number;
  readonly #budgetWindowMs: number;
  readonly #maxDispatches: number;
  readonly #maxEventDispatches: number;
  readonly #queue = new Map<string, Entry>();
  readonly #done = new Map<string, number>(); // key -> dedupe expiry, success only
  readonly #coalescedKeys = new Map<string, number>();
  #attemptsAt: { at: number; kind: DispatchKind }[] = [];
  #processing: Promise<number> | null = null;
  #successCount = 0;

  constructor(
    whatsapp: WhatsAppDispatcher, now: () => number,
    hooks: DispatchHooks, options: DispatchOptions = {},
  ) {
    this.#whatsapp = whatsapp;
    this.#now = now;
    this.#hooks = hooks;
    this.#maxAttempts = options.maxAttempts ?? 8;
    this.#retryBaseMs = options.retryBaseMs ?? 5_000;
    this.#budgetWindowMs = options.budgetWindowMs ?? 10 * 60_000;
    this.#maxDispatches = options.maxDispatchesPerWindow ?? 20;
    this.#maxEventDispatches = options.maxEventDispatchesPerWindow ?? 5;
    for (const [name, value] of Object.entries({
      maxAttempts: this.#maxAttempts, retryBaseMs: this.#retryBaseMs,
      budgetWindowMs: this.#budgetWindowMs,
      maxDispatchesPerWindow: this.#maxDispatches,
      maxEventDispatchesPerWindow: this.#maxEventDispatches,
    })) {
      if (!Number.isFinite(value) || value < 1) {
        throw new Error(`dispatch ${name} must be a finite number >= 1`);
      }
    }
    if (this.#maxEventDispatches > this.#maxDispatches) {
      throw new Error("dispatch maxEventDispatchesPerWindow must be <= maxDispatchesPerWindow");
    }
  }

  get successCount(): number { return this.#successCount; }
  get queuedCount(): number { return this.#queue.size; }
  has(key: string): boolean { return this.#queue.has(key) || this.#isDone(key); }

  enqueue(job: DispatchJob): { dispatched: boolean; reason: string } {
    this.prune();
    if (this.#isDone(job.key) || this.#queue.has(job.key) ||
        this.#coalescedKeys.has(job.key)) {
      return { dispatched: false, reason: "deduplicated" };
    }
    if (job.kind === "event" && this.#shouldCoalesce()) {
      this.#coalesce(job);
      this.#kick();
      return { dispatched: false, reason: "coalesced" };
    }
    this.#queue.set(job.key, {
      job, attempts: 0, nextAtMs: this.#now(), createdAtMs: this.#now(),
      coalescedCount: 0, latestSummary: job.summary,
    });
    this.#kick();
    return { dispatched: false, reason: "queued" };
  }

  /** Process every due job once (sweep entry point); returns successes. */
  processDue(): Promise<number> {
    if (this.#processing) return this.#processing;
    this.#processing = this.#process().finally(() => { this.#processing = null; });
    return this.#processing;
  }

  prune(): void {
    const now = this.#now();
    for (const [key, exp] of this.#done) if (now >= exp) this.#done.delete(key);
    for (const [key, exp] of this.#coalescedKeys) {
      if (now >= exp) this.#coalescedKeys.delete(key);
    }
    this.#attemptsAt = this.#attemptsAt.filter((a) => now - a.at < this.#budgetWindowMs);
  }

  #isDone(key: string): boolean {
    const exp = this.#done.get(key);
    if (exp === undefined) return false;
    if (this.#now() >= exp) { this.#done.delete(key); return false; }
    return true;
  }

  #kick(): void {
    const timer = setTimeout(() => { void this.processDue().catch(() => {}); }, 0);
    timer.unref?.();
  }

  #budgetUsed(kind?: DispatchKind): number {
    this.prune();
    return kind
      ? this.#attemptsAt.filter((a) => a.kind !== "pending").length
      : this.#attemptsAt.length;
  }

  #budgetResetAt(): number {
    const oldest = this.#attemptsAt[0]?.at ?? this.#now();
    return oldest + this.#budgetWindowMs;
  }

  #shouldCoalesce(): boolean {
    if (this.#budgetUsed("event") >= this.#maxEventDispatches) return true;
    const queuedEvents = [...this.#queue.values()]
      .filter((e) => e.job.kind === "event").length;
    return queuedEvents >= this.#maxEventDispatches;
  }

  #coalesce(job: DispatchJob): void {
    const key = "event:coalesced";
    this.#coalescedKeys.set(job.key, job.expiresAtMs);
    const existing = this.#queue.get(key);
    if (existing) {
      existing.coalescedCount++;
      existing.latestSummary = job.summary;
      existing.job.expiresAtMs = Math.max(
        existing.job.expiresAtMs, job.expiresAtMs, existing.nextAtMs + 5 * 60_000);
      existing.job.summary = this.#coalescedSummary(existing);
      return;
    }
    const entry: Entry = {
      job: { ...job, key, kind: "coalesced", dedupeId: key },
      attempts: 0,
      nextAtMs: Math.max(this.#now(), this.#budgetResetAt()),
      createdAtMs: this.#now(), coalescedCount: 1, latestSummary: job.summary,
    };
    entry.job.expiresAtMs = Math.max(entry.job.expiresAtMs, entry.nextAtMs + 5 * 60_000);
    entry.job.summary = this.#coalescedSummary(entry);
    this.#queue.set(key, entry);
  }

  #coalescedSummary(entry: Entry): string {
    return `${entry.coalescedCount} critical alerts coalesced. Latest: ${entry.latestSummary}`;
  }

  async #process(): Promise<number> {
    let successes = 0;
    for (;;) {
      this.prune();
      const now = this.#now();
      const due = [...this.#queue.values()]
        .filter((e) => e.nextAtMs <= now)
        .sort((a, b) => PRIORITY[a.job.kind] - PRIORITY[b.job.kind] ||
          a.createdAtMs - b.createdAtMs);
      const entry = due[0];
      if (!entry) return successes;
      const { job } = entry;

      if (now >= job.expiresAtMs) {
        this.#queue.delete(job.key);
        this.#hooks.onExpired(job);
        continue;
      }
      // Event sub-budget exhausted: fold due distinct events into one
      // coalesced dispatch at window reset; pendings still go first.
      if (job.kind === "event" && this.#budgetUsed("event") >= this.#maxEventDispatches) {
        for (const e of due.filter((d) => d.job.kind === "event")) {
          this.#queue.delete(e.job.key);
          this.#coalesce(e.job);
        }
        continue;
      }
      if (this.#budgetUsed() >= this.#maxDispatches) {
        entry.nextAtMs = this.#budgetResetAt();
        // A later pending cannot jump a globally exhausted budget;
        // it is already sorted first, so nothing else can send either.
        return successes;
      }
      const prepared = this.#hooks.prepare(job);
      if (!prepared) { this.#queue.delete(job.key); continue; }
      entry.job = prepared;

      this.#attemptsAt.push({ at: this.#now(), kind: prepared.kind });
      let result: WhatsAppSendResult;
      try {
        result = await this.#whatsapp.send(prepared);
      } catch (error) {
        result = {
          ok: false, mock: this.#whatsapp.mock, attempts: 1,
          error: error instanceof Error ? error.message : "dispatch failed",
        };
      }
      if (result.ok) {
        this.#queue.delete(job.key);
        this.#done.set(job.key, Math.max(prepared.expiresAtMs, this.#now() + 60_000));
        this.#successCount++;
        successes++;
        this.#hooks.onAttempt(prepared, result, true);
        continue;
      }
      entry.attempts++;
      const final = entry.attempts >= this.#maxAttempts;
      this.#hooks.onAttempt(prepared, result, final);
      if (final) {
        this.#queue.delete(job.key);
        // Not marked done: a later sweep may re-enqueue if still relevant,
        // but only after the job's own expiry/cooldown has passed.
        this.#coalescedKeys.set(job.key, this.#now() + this.#budgetWindowMs);
      } else {
        const backoff = Math.min(
          60_000, this.#retryBaseMs * 2 ** (entry.attempts - 1));
        entry.nextAtMs = this.#now() + backoff;
      }
    }
  }
}
