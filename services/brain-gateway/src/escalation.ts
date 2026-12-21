/**
 * Offline escalation engine (Phase 1.7): desktop heartbeat presence,
 * WhatsApp dispatch when the Windows client is offline, and signed
 * one-time mobile approve/dismiss links.
 *
 * Triggers (critical only, never info/warn):
 *  - critical event ingested while desktop offline
 *  - CONFIRMED pending approval created while desktop offline
 *  - pending approval unacknowledged for ackTimeoutMs (sweep), even
 *    if the desktop was online when it was created
 * Dispatch is deduplicated per pending id / event fingerprint.
 *
 * Mobile links: HMAC-signed, expiring, single-use nonce, bound to
 * pending id + action. GET on a link NEVER executes (WhatsApp/link
 * preview bots fetch URLs) — it renders a landing page whose POST
 * confirm consumes the nonce and executes/dismisses exactly once.
 * Escalating a pending extends its confirm window to the mobile
 * window (default 10 min); the KellaGate approval token minted at
 * tap time remains 60s single-use, so the gate is not weakened.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { EventContract, PendingApproval } from "@guardko/contracts";
import type { EventBus } from "./eventBus.js";
import type { GateResult, KellaGate, ToolExecutor } from "./kellaGate.js";
import { redactSensitive } from "./redact.js";
import type { BrainState } from "./state.js";
import { MockWhatsAppDispatcher, type WhatsAppDispatcher } from "./whatsapp.js";
import {
  EscalationDispatchQueue, type DispatchJob, type DispatchOptions,
} from "./escalationDispatch.js";

export const DEFAULT_DESKTOP_OFFLINE_AFTER_MS = 75_000;
export const DEFAULT_ACK_TIMEOUT_MS = 20_000;
export const DEFAULT_MOBILE_WINDOW_MS = 10 * 60_000;

export type MobileAction = "approve" | "dismiss";

export interface EscalationOptions {
  readonly state: BrainState;
  readonly gate: KellaGate;
  readonly executor: ToolExecutor<unknown>;
  readonly bus?: EventBus;
  readonly whatsapp?: WhatsAppDispatcher;
  /** HMAC secret for mobile links (>=16 chars, injected). */
  readonly linkSecret: string;
  /** Absolute public base for links, e.g. https://brain.example.com */
  readonly publicBaseUrl?: string;
  readonly now?: () => number;
  readonly desktopOfflineAfterMs?: number;
  readonly ackTimeoutMs?: number;
  readonly mobileWindowMs?: number;
  readonly dispatch?: DispatchOptions;
}

export interface PresenceStatus {
  readonly desktop_online: boolean;
  readonly last_seen_at: string | null;
  readonly offline_after_ms: number;
  readonly whatsapp_mock: boolean;
  readonly escalations_dispatched: number;
  readonly escalations_queued: number;
}

interface LinkPayload {
  readonly pending_id: string;
  readonly act: MobileAction;
  readonly exp: number;
  readonly nonce: string;
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

export class EscalationService {
  readonly #state: BrainState;
  readonly #gate: KellaGate;
  readonly #executor: ToolExecutor<unknown>;
  readonly #bus: EventBus | undefined;
  readonly whatsapp: WhatsAppDispatcher;
  readonly #linkSecret: string;
  readonly #publicBaseUrl: string;
  readonly #now: () => number;
  readonly #offlineAfterMs: number;
  readonly #ackTimeoutMs: number;
  readonly #mobileWindowMs: number;
  #desktopLastSeenMs: number | null = null;
  readonly #consumedNonces = new Map<string, number>();
  readonly #linkFailures = new Map<string, { count: number; windowStart: number }>();
  readonly #queue: EscalationDispatchQueue;
  // Completed approvals: repeat Confirm returns the same outcome,
  // never re-executes and never re-briefs (one confirm only).
  readonly #completedApprovals = new Map<string, { at: number; status: number; body: Record<string, unknown> }>();

  constructor(options: EscalationOptions) {
    if (!options.linkSecret || options.linkSecret.length < 16) {
      throw new Error("mobile link secret must be at least 16 characters");
    }
    this.#state = options.state;
    this.#gate = options.gate;
    this.#executor = options.executor;
    this.#bus = options.bus;
    this.whatsapp = options.whatsapp ?? new MockWhatsAppDispatcher();
    this.#linkSecret = options.linkSecret;
    this.#publicBaseUrl = (options.publicBaseUrl ?? "").replace(/\/+$/, "");
    this.#now = options.now ?? Date.now;
    this.#offlineAfterMs = options.desktopOfflineAfterMs ?? DEFAULT_DESKTOP_OFFLINE_AFTER_MS;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.#mobileWindowMs = options.mobileWindowMs ?? DEFAULT_MOBILE_WINDOW_MS;
    for (const [name, value] of [
      ["desktopOfflineAfterMs", this.#offlineAfterMs],
      ["ackTimeoutMs", this.#ackTimeoutMs],
      ["mobileWindowMs", this.#mobileWindowMs],
    ] as const) {
      if (!Number.isFinite(value) || value < 1_000) {
        throw new Error(`${name} must be a finite number >= 1000`);
      }
    }
    // Initial pending confirm window is 60s: an ack timeout at/after
    // that can never escalate before the pending expires.
    if (this.#ackTimeoutMs >= 60_000) {
      throw new Error("ackTimeoutMs must be < 60000 (initial pending window)");
    }
    this.#queue = new EscalationDispatchQueue(this.whatsapp, this.#now, {
      prepare: (job) => this.#prepareDispatch(job),
      onAttempt: (job, result, final) => this.#dispatchAttempted(job, result, final),
      onExpired: (job) => {
        this.#state.addBriefEntry("critical",
          `WhatsApp escalation expired before delivery: ${job.summary}`);
        this.#bus?.publish("character", this.#state.characterState());
      },
    }, options.dispatch);
  }

  /** Await background dispatch processing (tests / graceful drain). */
  flushDispatches(): Promise<number> { return this.#queue.processDue(); }

  #prepareDispatch(job: DispatchJob): DispatchJob | null {
    if (job.kind !== "pending" || !job.pendingId) return job;
    const record = this.#state.pendingRecord(job.pendingId);
    if (!record) return null; // approved/dismissed while queued: cancel
    // Refresh the mobile window/links if a retry runs near expiry.
    if (job.expiresAtMs - this.#now() < 120_000) {
      const expiresAtMs = this.#now() + this.#mobileWindowMs;
      if (!this.#state.extendPendingApproval(job.pendingId, expiresAtMs)) return null;
      job.expiresAtMs = expiresAtMs;
      job.approveUrl = this.#linkUrl(job.pendingId, "approve", expiresAtMs);
      job.dismissUrl = this.#linkUrl(job.pendingId, "dismiss", expiresAtMs);
    }
    return job;
  }

  #dispatchAttempted(
    job: DispatchJob,
    result: { ok: boolean; mock: boolean; error?: string },
    final: boolean,
  ): void {
    if (result.ok) {
      this.#state.addBriefEntry("warn",
        `Escalated to WhatsApp${result.mock ? " (mock)" : ""}: ${job.summary}`);
    } else if (final) {
      this.#state.addBriefEntry("critical",
        `WhatsApp escalation FAILED after retries: ${job.summary} (${result.error ?? "unknown"})`);
    } else {
      return; // retry queued; brief only on success/final failure
    }
    this.#bus?.publish("character", this.#state.characterState());
  }

  #pruneMaps(): void {
    const now = this.#now();
    for (const [nonce, exp] of this.#consumedNonces) {
      if (now >= exp) this.#consumedNonces.delete(nonce);
    }
    for (const [ip, entry] of this.#linkFailures) {
      if (now - entry.windowStart > 60_000) this.#linkFailures.delete(ip);
    }
    this.#queue.prune();
  }

  heartbeat(): PresenceStatus {
    this.#desktopLastSeenMs = this.#now();
    return this.presence();
  }

  desktopOnline(): boolean {
    return this.#desktopLastSeenMs !== null &&
      this.#now() - this.#desktopLastSeenMs < this.#offlineAfterMs;
  }

  presence(): PresenceStatus {
    return {
      desktop_online: this.desktopOnline(),
      last_seen_at: this.#desktopLastSeenMs === null
        ? null : new Date(this.#desktopLastSeenMs).toISOString(),
      offline_after_ms: this.#offlineAfterMs,
      whatsapp_mock: this.whatsapp.mock,
      escalations_dispatched: this.#queue.successCount,
      escalations_queued: this.#queue.queuedCount,
    };
  }

  /**
   * Critical event while desktop offline -> enqueue WhatsApp/PWA alert.
   * Non-blocking: returns queued/coalesced/deduplicated immediately;
   * the background queue sends, retries with backoff, and only marks
   * dedupe after a successful send.
   */
  async onCriticalEvent(
    event: EventContract,
    pending: PendingApproval | null,
  ): Promise<{ dispatched: boolean; reason: string }> {
    if (event.severity !== "critical") return { dispatched: false, reason: "not_critical" };
    if (this.desktopOnline()) return { dispatched: false, reason: "desktop_online" };
    if (pending) return this.#dispatchPending(pending, event.summary);
    const fingerprint = createHash("sha256")
      .update(`${event.source}\n${event.summary}`).digest("hex").slice(0, 16);
    const key = `event:${fingerprint}`;
    const pwaUrl = `${this.#publicBaseUrl}/app/`;
    return this.#queue.enqueue({
      key, kind: "event", dedupeId: key,
      summary: `CRITICAL: ${event.summary}`,
      approveUrl: pwaUrl, dismissUrl: pwaUrl,
      expiresAtMs: this.#now() + 5 * 60_000,
    });
  }

  /** Pending approval created: enqueue escalation if desktop offline. */
  async onPendingCreated(
    pending: PendingApproval,
  ): Promise<{ dispatched: boolean; reason: string }> {
    if (this.desktopOnline()) return { dispatched: false, reason: "desktop_online" };
    return this.#dispatchPending(pending, `Confirm needed: ${pending.summary}`);
  }

  /**
   * Ack-timeout + retry sweep: enqueue unacknowledged pendings, then
   * process due dispatch retries. Returns successful dispatches.
   */
  async sweep(): Promise<number> {
    this.#pruneMaps();
    for (const record of this.#state.listPendingRecords()) {
      const age = this.#now() - record.createdAtMs;
      if (age < this.#ackTimeoutMs && this.desktopOnline()) continue;
      if (this.#queue.has(`pending:${record.approval.id}`)) continue;
      this.#dispatchPending(
        record.approval, `Confirm needed: ${record.approval.summary}`);
    }
    return this.#queue.processDue();
  }

  #dispatchPending(
    pending: PendingApproval,
    summary: string,
  ): { dispatched: boolean; reason: string } {
    const key = `pending:${pending.id}`;
    if (this.#queue.has(key)) return { dispatched: false, reason: "deduplicated" };
    const expiresAtMs = this.#now() + this.#mobileWindowMs;
    const extended = this.#state.extendPendingApproval(pending.id, expiresAtMs);
    if (!extended) return { dispatched: false, reason: "pending_gone" };
    return this.#queue.enqueue({
      key, kind: "pending", pendingId: pending.id, dedupeId: key, summary,
      approveUrl: this.#linkUrl(pending.id, "approve", expiresAtMs),
      dismissUrl: this.#linkUrl(pending.id, "dismiss", expiresAtMs),
      expiresAtMs,
    });
  }

  #linkUrl(pendingId: string, act: MobileAction, expiresAtMs: number): string {
    const payload: LinkPayload = {
      pending_id: pendingId, act, exp: expiresAtMs,
      nonce: randomBytes(16).toString("base64url"),
    };
    const body = b64url(JSON.stringify(payload));
    const sig = b64url(createHmac("sha256", this.#linkSecret)
      .update(`guardko-mobile-link.v1.${body}`).digest());
    return `${this.#publicBaseUrl}/mobile/${act}?token=v1.${body}.${sig}`;
  }

  /**
   * Verify a mobile link token. With consume=false (landing GET) the
   * nonce is NOT burned; with consume=true (POST confirm) it is
   * single-use. Only malformed / bad-signature attempts count toward
   * the per-IP rate limit; expired or already-used legitimate links
   * never lock the owner out.
   */
  verifyLink(
    token: string, expectedAct: MobileAction, consume: boolean, ip = "unknown",
  ): { ok: true; pendingId: string } | { ok: false; status: number; error: string } {
    const fail = (status: number, error: string, countTowardLimit = false) => {
      if (countTowardLimit) this.#recordLinkFailure(ip);
      return { ok: false as const, status, error };
    };
    this.#pruneMaps();
    if (this.#linkLimited(ip)) return { ok: false, status: 429, error: "too many attempts" };
    const parts = token.split(".");
    if (token.length > 2048 || parts.length !== 3 || parts[0] !== "v1") return fail(400, "malformed link", true);
    const expectedSig = createHmac("sha256", this.#linkSecret)
      .update(`guardko-mobile-link.v1.${parts[1]}`).digest();
    let actualSig: Buffer;
    let payload: LinkPayload;
    try {
      actualSig = Buffer.from(parts[2] as string, "base64url");
      payload = JSON.parse(Buffer.from(parts[1] as string, "base64url").toString("utf8")) as LinkPayload;
    } catch {
      return fail(400, "malformed link", true);
    }
    if (actualSig.length !== expectedSig.length ||
        !timingSafeEqual(actualSig, expectedSig)) return fail(403, "invalid link signature", true);
    if (payload.act !== expectedAct || typeof payload.pending_id !== "string" ||
        typeof payload.nonce !== "string" || !Number.isFinite(payload.exp)) {
      return fail(400, "malformed link payload");
    }
    if (this.#now() >= payload.exp) return fail(410, "link expired");
    if (this.#consumedNonces.has(payload.nonce)) return fail(410, "link already used");
    if (consume) this.#consumedNonces.set(payload.nonce, payload.exp);
    return { ok: true, pendingId: payload.pending_id };
  }

  #linkLimited(ip: string): boolean {
    const entry = this.#linkFailures.get(ip);
    if (!entry) return false;
    if (this.#now() - entry.windowStart > 60_000) {
      this.#linkFailures.delete(ip);
      return false;
    }
    return entry.count >= 20;
  }

  #recordLinkFailure(ip: string): void {
    if (this.#linkFailures.size > 10_000) this.#linkFailures.clear();
    const entry = this.#linkFailures.get(ip);
    if (!entry || this.#now() - entry.windowStart > 60_000) {
      this.#linkFailures.set(ip, { count: 1, windowStart: this.#now() });
    } else entry.count++;
  }

  /** Approve a pending by id (desktop, PWA Bearer, or mobile link POST). */
  async approveById(
    id: string, via: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const taken = this.#state.takePendingApproval(id);
    if (!taken.ok) {
      return {
        status: taken.reason === "expired" ? 410 : 404,
        body: { error: `pending approval ${taken.reason}` },
      };
    }
    const issued = await this.#gate.requestApprovalAsync(taken.record.action);
    if (!issued.ok || !issued.approval_token) {
      return { status: 409, body: { error: "approval could not be issued" } };
    }
    const result: GateResult<unknown> = await this.#gate.execute(
      { ...taken.record.action, approval_token: issued.approval_token }, this.#executor);
    const summary = taken.record.approval.summary;
    const failDetail = result.success ? "" :
      String(result.execution_error ?? result.reason ?? "execution failed").slice(0, 300);
    this.#state.recordActionOutcome(summary, result.success, failDetail);
    this.#state.addBriefEntry(
      result.success ? "info" : "warn",
      result.success
        ? `Approved via ${via} and executed: ${summary}`
        : result.decision === "ALLOW"
          ? `Approved via ${via} but NOT executed (connector failed or not configured): ${summary}`
          : `Approved via ${via} but gate returned ${result.decision}: ${summary}`);
    this.#bus?.publish("decision", { tool_id: result.tool_id, decision: result.decision });
    this.#bus?.publish("character", this.#state.characterState());
    const outcome = {
      status: result.decision === "ALLOW" ? 200 : 403,
      body: { ...(result as unknown as Record<string, unknown>), via,
        ...(failDetail ? { failure_detail: failDetail } : {}) },
    };
    if (this.#completedApprovals.size >= 100) {
      this.#completedApprovals.delete(this.#completedApprovals.keys().next().value!);
    }
    this.#completedApprovals.set(id, { at: this.#now(), ...outcome });
    return outcome;
  }

  /** Dismiss a pending by id without executing; brief records it. */
  dismissById(
    id: string, via: string,
  ): { status: number; body: Record<string, unknown> } {
    const taken = this.#state.dismissPendingApproval(id);
    if (!taken.ok) {
      return {
        status: taken.reason === "expired" ? 410 : 404,
        body: { error: `pending approval ${taken.reason}` },
      };
    }
    this.#state.addBriefEntry(
      "info", `Dismissed via ${via}: ${taken.record.approval.summary}`);
    this.#bus?.publish("character", this.#state.characterState());
    return {
      status: 200,
      body: { dismissed: true, pending_id: id, via, character: this.#state.characterState() },
    };
  }

  /** Redact helper for dispatch errors surfaced to clients. */
  clean(text: string): string {
    return redactSensitive(text, [this.#linkSecret]);
  }
}
