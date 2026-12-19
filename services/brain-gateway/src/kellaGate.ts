/**
 * Kella Policy Gate (GUARDKO_SPEC.md section 4, ROADMAP Phase 1.2).
 *
 * Every action passes through here before execution:
 * - SILENT    read-only: executes immediately.
 * - LOGGED    safe reversible write: executes, audit-logged (fail-closed:
 *             if the audit append fails, the action does NOT execute).
 * - CONFIRMED high impact: executes only after consuming a valid,
 *             unexpired, single-use approval_token bound to this exact
 *             tool + params. Without a token: NEEDS_APPROVAL, no execution.
 * - BLOCKED   unknown tool, risk-tier downgrade/mismatch, invalid contract,
 *             or dangerous/injection param patterns: hard DENY, no execution.
 *
 * The executor callback is the only way to run a tool through the gate and
 * it is invoked only on ALLOW, after the audit entry is durable and (for
 * CONFIRMED) the token nonce is consumed — so a CONFIRMED tool cannot
 * execute without consuming a token, and a replay cannot execute twice.
 *
 * Audit failure policy: LOGGED/CONFIRMED fail closed (no execution, token
 * not consumed); DENY stays DENY; SILENT may run but the failure is
 * surfaced in the result, never silently swallowed. Approval-token
 * issuance is audited (APPROVAL_ISSUED, never the token itself) and also
 * fails closed: if the issuance audit append fails, no token is issued.
 *
 * Robustness: input is snapshotted exactly once (getters/proxies cannot
 * change values between checks), params hashing is total (non-string
 * params hash to null), and every error/reason string is redacted before
 * it reaches the audit log or a result. The gate never throws on garbage
 * input — malformed actions are DENY + audit entry.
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

export interface GateResult<T> {
  readonly decision: GateDecisionKind;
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

  /**
   * Issue an approval token after a real human confirmation (Phase 1.3/1.6
   * wire the Confirm card to this). Only CONFIRMED tools with a valid
   * contract and sanitized params can be issued a token. Issuance is
   * audit-logged before the token exists; audit failure fails closed.
   */
  requestApproval(input: unknown): ApprovalRequestResult {
    const snapshot = this.#snapshot(input);
    if (snapshot.unreadable) {
      return { ok: false, reason: "blocked: unreadable action input" };
    }
    const prepared = this.#prepare(snapshot, { allowMissingToken: true });
    if (!prepared.ok) {
      return { ok: false, reason: this.#redact(prepared.reason, snapshot.token) };
    }
    const { action, tool } = prepared;
    if (tool.risk !== "CONFIRMED") {
      return { ok: false, reason: `${tool.id} is ${tool.risk}; approval tokens are only for CONFIRMED tools` };
    }
    // Single timestamp for the audit entry and the token itself, so the
    // audited expires_at can never diverge from the token's exp.
    const issuedAtMs = this.#now();
    const expiresAt = new Date(issuedAtMs + this.#tokens.ttlMs).toISOString();
    const auditError = this.#audit(
      tool,
      "APPROVAL_ISSUED",
      `approval token issued; expires_at=${expiresAt}`,
      action.params,
    );
    if (auditError) {
      return {
        ok: false,
        reason: `audit log write failed; approval token not issued (fail-closed): ${auditError}`,
      };
    }
    const issued = this.#tokens.issue(tool.id, action.params, issuedAtMs);
    return { ok: true, reason: "approval token issued", ...issued };
  }

  /**
   * Evaluate an action and, only on ALLOW, run the executor.
   * The executor never runs on DENY or NEEDS_APPROVAL.
   */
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

    if (tool.risk === "CONFIRMED" && !snapshot.hasToken) {
      const reason = `${tool.id} is CONFIRMED and requires human approval`;
      const auditError = this.#audit(tool, "NEEDS_APPROVAL", reason, action.params);
      return {
        decision: "NEEDS_APPROVAL",
        reason,
        tool_id: tool.id,
        risk_tier: tool.risk,
        ...(auditError ? { audit_error: auditError } : {}),
      };
    }

    let verifiedPayload;
    if (tool.risk === "CONFIRMED") {
      const verified = this.#tokens.verify(action.approval_token as string, tool.id, action.params);
      if (!verified.ok) {
        return this.#deny(tool.id, tool.risk, verified.reason, snapshot, action.params);
      }
      verifiedPayload = verified.payload;
    }

    // Audit BEFORE execution. LOGGED/CONFIRMED fail closed on audit error;
    // the token is not consumed yet, so the human can retry after fixing it.
    const auditError = this.#audit(tool, "ALLOW", `${tool.risk} action allowed`, action.params);
    if (auditError && tool.risk !== "SILENT") {
      return {
        decision: "DENY",
        reason: `audit log write failed; ${tool.risk} action not executed (fail-closed)`,
        tool_id: tool.id,
        risk_tier: tool.risk,
        audit_error: auditError,
      };
    }

    // Consume synchronously before any await: a concurrent replay of the
    // same token now hits the consumed-nonce store and is denied.
    if (verifiedPayload && !this.#tokens.consume(verifiedPayload)) {
      return this.#deny(tool.id, tool.risk, "approval_token already used (replay denied)", snapshot, action.params);
    }

    try {
      const result = await executor(action);
      return {
        decision: "ALLOW",
        reason: `${tool.risk} action executed`,
        tool_id: tool.id,
        risk_tier: tool.risk,
        result,
        ...(auditError ? { audit_error: auditError } : {}),
      };
    } catch (error) {
      const message = this.#redact(safeErrorMessage(error), action.approval_token);
      const executionAuditError = this.#audit(
        tool, "ALLOW", `execution error: ${message}`, action.params);
      const surfacedAuditError = executionAuditError ?? auditError;
      return {
        decision: "ALLOW",
        reason: `${tool.risk} action allowed but executor failed`,
        tool_id: tool.id,
        risk_tier: tool.risk,
        execution_error: message,
        ...(surfacedAuditError ? { audit_error: surfacedAuditError } : {}),
      };
    }
  }

  /**
   * Read every input field exactly once into a plain object, so getters
   * or proxies cannot return different values to different checks (the
   * classic string-then-undefined approval_token crash). Any throw while
   * reading marks the input unreadable; the caller DENYs with an audit
   * entry instead of propagating the exception.
   */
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

  /**
   * Contract validation + sanitization on the snapshot. With
   * allowMissingToken, a CONFIRMED action without a token is validated
   * with a placeholder so every other error (unknown tool, downgrade,
   * bad/dangerous params) still surfaces as DENY instead of
   * NEEDS_APPROVAL. Validator exceptions on hostile shapes (e.g. a
   * null-prototype tool_id) become a blocked result, never a throw.
   */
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
    const action: ActionContract =
      options.allowMissingToken && missingToken
        ? { tool_id: validated.value.tool_id, risk_tier: validated.value.risk_tier, params: validated.value.params }
        : validated.value;
    return { ok: true, action, tool };
  }

  #deny<T>(
    toolId: string | null,
    riskTier: string | null,
    reason: string,
    snapshot: InputSnapshot,
    paramsOverride?: Readonly<Record<string, unknown>>,
  ): GateResult<T> {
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
      this.#auditLog.append(entry);
    } catch (error) {
      auditError = this.#redact(safeErrorMessage(error), snapshot.token);
    }
    return {
      decision: "DENY",
      reason: safeReason,
      tool_id: toolId,
      risk_tier: riskTier,
      ...(auditError ? { audit_error: auditError } : {}),
    };
  }

  /** Returns a redacted error message on audit failure, undefined on success. */
  #audit(
    tool: ToolDefinition,
    decision: GateDecisionKind,
    reason: string,
    params: Readonly<Record<string, unknown>>,
  ): string | undefined {
    try {
      this.#auditLog.append({
        ts: this.#timestamp(),
        tool_id: tool.id,
        risk_tier: tool.risk,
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
