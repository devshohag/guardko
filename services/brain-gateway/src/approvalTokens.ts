/**
 * Approval tokens for CONFIRMED tools (spec section 4): 60-second,
 * single-use, HMAC-SHA256 signed, bound to tool_id + canonical params hash.
 *
 * Token format: v1.<base64url(payload JSON)>.<base64url(HMAC)>
 * Payload: { tool_id, params_hash, exp (ms epoch), nonce }
 *
 * The signing secret is injected by the caller (env/config in production,
 * a test secret in tests) — never hardcoded. A token issued for one
 * tool/params pair cannot authorize any other action, a tampered token
 * fails signature verification, and a consumed nonce can never replay,
 * even inside the 60-second window.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const APPROVAL_TOKEN_TTL_MS = 60_000;

export interface ApprovalTokenPayload {
  readonly tool_id: string;
  readonly params_hash: string;
  readonly exp: number;
  readonly nonce: string;
}

export type TokenVerifyResult =
  | { readonly ok: true; readonly payload: ApprovalTokenPayload }
  | { readonly ok: false; readonly reason: string };

/**
 * Canonical params JSON: sorted keys, string values only (post-validation).
 * Total function: returns null for non-string values (circular objects,
 * BigInt, nested objects) instead of throwing in JSON.stringify, so the
 * gate's DENY/audit path can hash-or-null any garbage params safely.
 */
export function canonicalParamsJson(
  params: Readonly<Record<string, unknown>>,
): string | null {
  try {
    const sorted: Record<string, string> = {};
    for (const key of Object.keys(params).sort()) {
      const value = params[key];
      if (typeof value !== "string") return null;
      sorted[key] = value;
    }
    return JSON.stringify(sorted);
  } catch {
    return null;
  }
}

/** SHA-256 of canonical params, or null when params are not string-valued. */
export function hashParams(params: Readonly<Record<string, unknown>>): string | null {
  const canonical = canonicalParamsJson(params);
  if (canonical === null) return null;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export class ApprovalTokenService {
  readonly #secret: string;
  readonly #now: () => number;
  readonly #ttlMs: number;
  /** Consumed nonce -> expiry ms. Pruned once expired. */
  readonly #consumedNonces = new Map<string, number>();
  /**
   * In-flight nonce -> expiry ms: reserved synchronously before the
   * gate awaits an async audit sink, so a concurrent replay of the
   * same token is denied before it can write a second ALLOW audit
   * entry. Released if the audit write fails (token stays usable);
   * converted to consumed once the audit is durable.
   */
  readonly #inFlightNonces = new Map<string, number>();

  constructor(options: {
    readonly secret: string;
    readonly now?: () => number;
    readonly ttlMs?: number;
  }) {
    if (!options.secret || options.secret.length < 16) {
      throw new Error("approval token secret must be at least 16 characters");
    }
    this.#secret = options.secret;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? APPROVAL_TOKEN_TTL_MS;
    if (!Number.isFinite(this.#ttlMs) || this.#ttlMs <= 0 || this.#ttlMs > APPROVAL_TOKEN_TTL_MS) {
      throw new Error("approval token TTL must be within 1..60000 ms (spec: 60 seconds)");
    }
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  issue(
    toolId: string,
    params: Readonly<Record<string, unknown>>,
    issuedAtMs: number = this.#now(),
  ): {
    readonly approval_token: string;
    readonly expires_at: string;
  } {
    const paramsHash = hashParams(params);
    if (paramsHash === null) {
      // Internal invariant: issue() is only called with validated params.
      throw new Error("approval token params must be string values");
    }
    const payload: ApprovalTokenPayload = {
      tool_id: toolId,
      params_hash: paramsHash,
      exp: issuedAtMs + this.#ttlMs,
      nonce: randomBytes(16).toString("hex"),
    };
    const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signature = this.#sign(body);
    return {
      approval_token: `v1.${body}.${signature}`,
      expires_at: new Date(payload.exp).toISOString(),
    };
  }

  /**
   * Verify signature, expiry, and tool/params binding WITHOUT consuming.
   * Call consume() exactly once, synchronously, before executing.
   */
  verify(
    token: string,
    toolId: string,
    params: Readonly<Record<string, unknown>>,
  ): TokenVerifyResult {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
      return { ok: false, reason: "malformed approval_token" };
    }
    const [, body, signature] = parts as [string, string, string];
    const expected = Buffer.from(this.#sign(body), "utf8");
    const presented = Buffer.from(signature, "utf8");
    if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
      return { ok: false, reason: "approval_token signature mismatch" };
    }
    let payload: ApprovalTokenPayload;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ApprovalTokenPayload;
    } catch {
      return { ok: false, reason: "malformed approval_token payload" };
    }
    if (
      typeof payload.tool_id !== "string" ||
      typeof payload.params_hash !== "string" ||
      typeof payload.exp !== "number" ||
      typeof payload.nonce !== "string"
    ) {
      return { ok: false, reason: "malformed approval_token payload" };
    }
    if (this.#now() >= payload.exp) {
      return { ok: false, reason: "approval_token expired" };
    }
    if (payload.tool_id !== toolId) {
      return { ok: false, reason: "approval_token was issued for a different tool" };
    }
    if (payload.params_hash !== hashParams(params)) {
      return { ok: false, reason: "approval_token was issued for different params" };
    }
    this.#prune();
    if (this.#consumedNonces.has(payload.nonce) || this.#inFlightNonces.has(payload.nonce)) {
      return { ok: false, reason: "approval_token already used (replay denied)" };
    }
    return { ok: true, payload };
  }

  /**
   * Reserve a verified token's nonce synchronously, before any await
   * (async audit). Returns false if already consumed or in flight, so
   * a concurrent replay never reaches the audit ALLOW write.
   */
  reserve(payload: ApprovalTokenPayload): boolean {
    this.#prune();
    if (this.#consumedNonces.has(payload.nonce) || this.#inFlightNonces.has(payload.nonce)) {
      return false;
    }
    this.#inFlightNonces.set(payload.nonce, payload.exp);
    return true;
  }

  /** Release a reservation (audit write failed; token stays usable). */
  release(payload: ApprovalTokenPayload): void {
    this.#inFlightNonces.delete(payload.nonce);
  }

  /**
   * Consume a verified token's nonce. Returns false if it was already
   * consumed (replay), so the caller must not execute. A nonce this
   * caller reserved is converted from in-flight to consumed.
   */
  consume(payload: ApprovalTokenPayload): boolean {
    this.#prune();
    if (this.#now() >= payload.exp) return false; // expired during audit await
    if (this.#consumedNonces.has(payload.nonce)) return false;
    this.#inFlightNonces.delete(payload.nonce);
    this.#consumedNonces.set(payload.nonce, payload.exp);
    return true;
  }

  #sign(body: string): string {
    return createHmac("sha256", this.#secret).update(`v1.${body}`, "utf8").digest("base64url");
  }

  #prune(): void {
    const now = this.#now();
    for (const [nonce, exp] of this.#consumedNonces) {
      if (now >= exp) this.#consumedNonces.delete(nonce);
    }
    for (const [nonce, exp] of this.#inFlightNonces) {
      if (now >= exp) this.#inFlightNonces.delete(nonce);
    }
  }
}
