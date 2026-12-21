/**
 * Kella Policy Gate (GUARDKO_SPEC.md section 4, Phase 1.2; async audit
 * sinks Phase 1.8 Task 4).
 *
 * SILENT executes immediately; LOGGED executes audit-logged; CONFIRMED
 * executes only after consuming a valid single-use approval_token bound
 * to tool + params; unknown tool / downgrade / invalid contract /
 * dangerous params are hard DENY. The executor runs only on ALLOW,
 * after the audit append resolves (async sinks like Supabase are
 * awaited) and the token nonce is consumed synchronously, so a replay
 * cannot execute twice. Audit failure: LOGGED/CONFIRMED and token
 * issuance fail closed (token not consumed/issued); DENY stays DENY;
 * SILENT may run with the failure surfaced, never swallowed. Input is
 * snapshotted once (getters cannot change values between checks),
 * params hashing is total, errors are redacted, and the gate never
 * throws on garbage input.
 */
import {
  getTool,
  validateActionContract,
  type ActionContract,
  type ToolDefinition,
} from "@guardko/contracts";
import { ApprovalTokenService, hashParams } from "./approvalTokens.js";
import type { AuditEntry, AuditLog, GateDecisionKind } from "./auditLog.js";
import { redactSensitive, safeErrorMessage } from "./redact.js";
import { sanitizeParams } from "./sanitize.js";
import { vpsServiceDenial } from "./vpsAllowlist.js";
import { blockIpDenial } from "./ipGuard.js";

export interface GateResult<T> {
  readonly decision: GateDecisionKind;
  /** True only when the executor ran AND reported success (result.ok !== false). */
  readonly executed: boolean;
  /** Clear success flag: false for DENY/NEEDS_APPROVAL/executor failure/ok:false results. */
  readonly success: boolean;
  readonly reason: string;
  readonly tool_id: string | null;
  readonly risk_tier: string | null;
  /** Present only when decision is ALLOW and the executor succeeded. */
  readonly result?: T;
  /** Redacted executor error message when ALLOW but execution threw. */
  readonly execution_error?: string;
  /** Set when a SILENT action ran despite an audit append failure. */
  readonly audit_error?: string;
}

export interface ApprovalRequestResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly approval_token?: string;
  readonly expires_at?: string;
}

export type ToolExecutor<T> = (action: ActionContract) => Promise<T> | T;

/** Owner policy: safe typed local actions auto-execute (LOGGED,
 *  audited) — create_folder / open_app need NO Confirm card.
 *  Confirm stays for send/apply/git_push/delete/payment and every
 *  other CONFIRMED tool/action (click/type/fill/upload/git_*). */
export const AUTO_PC_ACTIONS: ReadonlySet<string> = new Set(["create_folder", "open_app", "open_folder", "write_note", "undo_file"]);
export function effectiveRisk(tool: ToolDefinition, params: Readonly<Record<string, unknown>>): string {
  if (tool.id === "pc.action" && AUTO_PC_ACTIONS.has(String(params.action ?? ""))) return "LOGGED";
  return tool.risk;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface InputSnapshot {
  /** Plain-object copy of the input (getters read once), or the raw garbage. */
  readonly candidate: unknown;
  readonly toolId: string | null;
  readonly riskTier: string | null;
  readonly token: string | null;
  readonly hasToken: boolean;
  readonly paramsForHash: Record<string, unknown> | null;
  /** Set when reading the input threw (hostile getter/proxy). */
  readonly unreadable: boolean;
}

export class KellaGate {
  readonly #tokens: ApprovalTokenService;
  readonly #auditLog: AuditLog;
  readonly #now: () => number;
  readonly #secret: string;

  constructor(options: {
    /** Injected HMAC secret (>=16 chars). Never hardcode a real secret. */
    readonly secret: string;
    readonly auditLog: AuditLog;
    readonly now?: () => number;
    readonly tokenTtlMs?: number;
  }) {
    this.#now = options.now ?? Date.now;
    this.#secret = options.secret;
    this.#tokens = new ApprovalTokenService({
      secret: options.secret,
      now: this.#now,
      ...(options.tokenTtlMs !== undefined ? { ttlMs: options.tokenTtlMs } : {}),
    });
    this.#auditLog = options.auditLog;
  }

  /** Issue a token after human confirmation; audited first, fail-closed. */
  requestApproval(input: unknown): ApprovalRequestResult {
    const prepared = this.#prepareApproval(input);
    if (!prepared.ok) return prepared.result;
    const { tool, action, issuedAtMs, expiresAt } = prepared;
    let appended: void | Promise<void>;
    try {
      appended = this.#auditLog.append(this.#approvalEntry(tool, expiresAt, action.params));
    } catch (error) {
      return this.#approvalAuditFailed(error);
    }
    if (appended instanceof Promise) {
      // Async audit sink (Supabase): issuance must wait for durability,
      // so the sync path fails closed instead of issuing unaudited.
      appended.catch(() => undefined);
      return { ok: false, reason: "audit sink is async; use requestApprovalAsync (fail-closed)" };
    }
    return this.#issueApproval(tool, action, issuedAtMs);
  }

  /** requestApproval for async audit sinks; same fail-closed contract. */
  async requestApprovalAsync(input: unknown): Promise<ApprovalRequestResult> {
    const prepared = this.#prepareApproval(input);
    if (!prepared.ok) return prepared.result;
    const { tool, action, issuedAtMs, expiresAt } = prepared;
    try {
      await this.#auditLog.append(this.#approvalEntry(tool, expiresAt, action.params));
    } catch (error) {
      return this.#approvalAuditFailed(error);
    }
    return this.#issueApproval(tool, action, issuedAtMs);
  }

  #prepareApproval(input: unknown):
    | { ok: false; result: ApprovalRequestResult }
    | { ok: true; tool: ToolDefinition; action: ActionContract;
        issuedAtMs: number; expiresAt: string } {
    const snapshot = this.#snapshot(input);
    if (snapshot.unreadable) {
      return { ok: false, result: { ok: false, reason: "blocked: unreadable action input" } };
    }
    const prepared = this.#prepare(snapshot, { allowMissingToken: true });
    if (!prepared.ok) {
      return { ok: false, result: { ok: false, reason: this.#redact(prepared.reason, snapshot.token) } };
    }
    const { action, tool } = prepared;
    if (tool.risk !== "CONFIRMED") {
      return { ok: false, result: { ok: false, reason: `${tool.id} is ${tool.risk}; approval tokens are only for CONFIRMED tools` } };
    }
    // Single timestamp for audit entry and token: audited expires_at can
    // never diverge from the token's exp.
    const issuedAtMs = this.#now();
    const expiresAt = new Date(issuedAtMs + this.#tokens.ttlMs).toISOString();
    return { ok: true, tool, action, issuedAtMs, expiresAt };
  }

  #approvalEntry(
    tool: ToolDefinition, expiresAt: string,
    params: Readonly<Record<string, unknown>>,
  ): AuditEntry {
    return {
      ts: this.#timestamp(), tool_id: tool.id, risk_tier: tool.risk,
      decision: "APPROVAL_ISSUED",
      reason: `approval token issued; expires_at=${expiresAt}`,
      params_hash: hashParams(params), param_keys: Object.keys(params).sort(),
    };
  }

  #approvalAuditFailed(error: unknown): ApprovalRequestResult {
    return {
      ok: false,
      reason: "audit log write failed; approval token not issued (fail-closed): " +
        this.#redact(safeErrorMessage(error)),
    };
  }

  #issueApproval(
    tool: ToolDefinition, action: ActionContract, issuedAtMs: number,
  ): ApprovalRequestResult {
    const issued = this.#tokens.issue(tool.id, action.params, issuedAtMs);
    return { ok: true, reason: "approval token issued", ...issued };
  }

  /** Evaluate; executor runs only on ALLOW. */
  async execute<T>(input: unknown, executor: ToolExecutor<T>): Promise<GateResult<T>> {
    const snapshot = this.#snapshot(input);
    if (snapshot.unreadable) {
      return this.#deny(snapshot.toolId, snapshot.riskTier, "blocked: unreadable action input", snapshot);
    }

    const prepared = this.#prepare(snapshot, { allowMissingToken: !snapshot.hasToken });
    if (!prepared.ok) {
      return this.#deny(snapshot.toolId, snapshot.riskTier, prepared.reason, snapshot);
    }
    const { action, tool } = prepared;
    const risk = effectiveRisk(tool, action.params);

    if (risk === "CONFIRMED" && !snapshot.hasToken) {
      const reason = `${tool.id} is CONFIRMED and requires human approval`;
      const auditError = await this.#audit(tool, "NEEDS_APPROVAL", reason, action.params);
      return {
        decision: "NEEDS_APPROVAL", executed: false, success: false,
        reason,
        tool_id: tool.id,
        risk_tier: risk,
        ...(auditError ? { audit_error: auditError } : {}),
      };
    }

    let verifiedPayload;
    if (risk === "CONFIRMED") {
      const verified = this.#tokens.verify(action.approval_token as string, tool.id, action.params);
      if (!verified.ok) {
        return this.#deny(tool.id, tool.risk, verified.reason, snapshot, action.params);
      }
      verifiedPayload = verified.payload;
      // Reserve the nonce synchronously BEFORE the async audit await:
      // a concurrent replay is denied here and never writes a second
      // ALLOW audit entry while the first audit is still in flight.
      if (!this.#tokens.reserve(verifiedPayload)) {
        return this.#deny(tool.id, tool.risk, "approval_token already used (replay denied)", snapshot, action.params);
      }
    }

    // Audit BEFORE execution; LOGGED/CONFIRMED fail closed, token intact.
    const auditError = await this.#audit(tool, "ALLOW", `${risk} action allowed`, action.params, risk);
    if (auditError && risk !== "SILENT") {
      if (verifiedPayload) this.#tokens.release(verifiedPayload);
      return {
        decision: "DENY", executed: false, success: false,
        reason: `audit log write failed; ${risk} action not executed (fail-closed)`,
        tool_id: tool.id,
        risk_tier: risk,
        audit_error: auditError,
      };
    }

    // Consume before executor await: concurrent replay is denied.
    if (verifiedPayload && !this.#tokens.consume(verifiedPayload)) {
      return this.#deny(tool.id, tool.risk, "approval_token already used or expired during audit (replay denied)", snapshot, action.params);
    }

    // Completion entry after the outcome (Batch C): every ALLOW is
    // paired with a COMPLETED entry recording success/failure, so
    // the audit chain proves not just permission but result. A
    // completion-append failure cannot un-run the action; it is
    // surfaced as audit_error, never swallowed.
    const startedAtMs = this.#now();
    try {
      const result = await executor(action);
      const completionError = await this.#audit(
        tool, "COMPLETED",
        `execution completed in ${Math.max(0, this.#now() - startedAtMs)}ms`,
        action.params, risk);
      const surfacedAuditError = completionError ?? auditError;
      const ok = !(isRecord(result) && result.ok === false);
      return {
        decision: "ALLOW", executed: ok, success: ok,
        reason: ok ? `${risk} action executed`
          : `${risk} action allowed but connector reported failure (not executed)`,
        tool_id: tool.id,
        risk_tier: risk,
        result,
        ...(surfacedAuditError ? { audit_error: surfacedAuditError } : {}),
      };
    } catch (error) {
      const message = this.#redact(safeErrorMessage(error), action.approval_token);
      const executionAuditError = await this.#audit(
        tool, "COMPLETED",
        `execution failed after ${Math.max(0, this.#now() - startedAtMs)}ms: ${message}`,
        action.params, risk);
      const surfacedAuditError = executionAuditError ?? auditError;
      return {
        decision: "ALLOW", executed: false, success: false,
        reason: `${risk} action allowed but executor failed`,
        tool_id: tool.id,
        risk_tier: risk,
        execution_error: message,
        ...(surfacedAuditError ? { audit_error: surfacedAuditError } : {}),
      };
    }
  }

  /** Snapshot input once so getters cannot change values between checks. */
  #snapshot(input: unknown): InputSnapshot {
    const base: InputSnapshot = {
      candidate: input,
      toolId: null,
      riskTier: null,
      token: null,
      hasToken: false,
      paramsForHash: null,
      unreadable: false,
    };
    if (!isRecord(input)) return base;
    let toolId: string | null = null;
    let riskTier: string | null = null;
    let token: string | null = null;
    try {
      const candidate: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(input)) {
        candidate[key] = input[key]; // each getter runs exactly once
      }
      if (typeof candidate.tool_id === "string") toolId = candidate.tool_id;
      if (typeof candidate.risk_tier === "string") riskTier = candidate.risk_tier;
      if (typeof candidate.approval_token === "string") token = candidate.approval_token;
      let paramsForHash: Record<string, unknown> | null = null;
      if (isRecord(candidate.params)) {
        const paramsCopy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const key of Object.keys(candidate.params)) {
          paramsCopy[key] = candidate.params[key];
        }
        candidate.params = paramsCopy;
        paramsForHash = paramsCopy;
      }
      return {
        candidate,
        toolId,
        riskTier,
        token,
        hasToken: token !== null && token.trim().length > 0,
        paramsForHash,
        unreadable: false,
      };
    } catch {
      return { ...base, toolId, riskTier, token, unreadable: true };
    }
  }

  /** Contract validation + sanitization on the snapshot. */
  #prepare(
    snapshot: InputSnapshot,
    options: { readonly allowMissingToken: boolean },
  ):
    | { readonly ok: true; readonly action: ActionContract; readonly tool: ToolDefinition }
    | { readonly ok: false; readonly reason: string } {
    const input = snapshot.candidate;
    const missingToken = isRecord(input) && input.approval_token === undefined;
    const candidate =
      options.allowMissingToken && missingToken
        ? { ...(input as Record<string, unknown>), approval_token: "pending-human-approval" }
        : input;
    let validated;
    try {
      validated = validateActionContract(candidate);
    } catch {
      return { ok: false, reason: "blocked: invalid action contract" };
    }
    if (!validated.ok) {
      return { ok: false, reason: `blocked: ${validated.errors.join("; ")}` };
    }
    const tool = getTool(validated.value.tool_id) as ToolDefinition;
    const sanitized = sanitizeParams(validated.value.params);
    if (!sanitized.ok) {
      return { ok: false, reason: `blocked: ${sanitized.errors.join("; ")}` };
    }
    // Brain-side VPS service allowlist: instant DENY (audited by the
    // caller) before NEEDS_APPROVAL, token issuance, queueing, or any
    // daemon wait. The Go daemon re-checks as defense in depth.
    const vpsDenial = vpsServiceDenial(tool.id, validated.value.params);
    if (vpsDenial) {
      return { ok: false, reason: `blocked: ${vpsDenial}` };
    }
    // kella.block_ip guardrail: non-public addresses (loopback,
    // private, reserved, link-local, multicast, unspecified) are
    // instant DENY — never NEEDS_APPROVAL, never token-issued.
    const ipDenial = blockIpDenial(tool.id, validated.value.params);
    if (ipDenial) {
      return { ok: false, reason: `blocked: ${ipDenial}` };
    }
    const action: ActionContract =
      options.allowMissingToken && missingToken
        ? { tool_id: validated.value.tool_id, risk_tier: validated.value.risk_tier, params: validated.value.params }
        : validated.value;
    return { ok: true, action, tool };
  }

  async #deny<T>(
    toolId: string | null,
    riskTier: string | null,
    reason: string,
    snapshot: InputSnapshot,
    paramsOverride?: Readonly<Record<string, unknown>>,
  ): Promise<GateResult<T>> {
    const params = paramsOverride ?? snapshot.paramsForHash;
    const safeReason = this.#redact(reason, snapshot.token);
    const entry: AuditEntry = {
      ts: this.#timestamp(),
      tool_id: toolId,
      risk_tier: riskTier,
      decision: "DENY",
      reason: safeReason,
      // hashParams is total: garbage params (circular/BigInt) hash to null.
      params_hash: params ? hashParams(params) : null,
      param_keys: params ? Object.keys(params).sort() : [],
    };
    let auditError: string | undefined;
    try {
      await this.#auditLog.append(entry);
    } catch (error) {
      auditError = this.#redact(safeErrorMessage(error), snapshot.token);
    }
    return {
      decision: "DENY", executed: false, success: false,
      reason: safeReason,
      tool_id: toolId,
      risk_tier: riskTier,
      ...(auditError ? { audit_error: auditError } : {}),
    };
  }

  /** Returns a redacted error message on audit failure, undefined on success. */
  async #audit(
    tool: ToolDefinition,
    decision: GateDecisionKind,
    reason: string,
    params: Readonly<Record<string, unknown>>,
    risk: string = tool.risk,
  ): Promise<string | undefined> {
    try {
      await this.#auditLog.append({
        ts: this.#timestamp(),
        tool_id: tool.id,
        risk_tier: risk,
        decision,
        reason: this.#redact(reason),
        params_hash: hashParams(params),
        param_keys: Object.keys(params).sort(),
      });
      return undefined;
    } catch (error) {
      return this.#redact(safeErrorMessage(error));
    }
  }

  #redact(text: string, token?: string | null): string {
    return redactSensitive(text, [this.#secret, token]);
  }

  #timestamp(): string {
    try {
      return new Date(this.#now()).toISOString();
    } catch {
      return new Date(0).toISOString();
    }
  }
}
