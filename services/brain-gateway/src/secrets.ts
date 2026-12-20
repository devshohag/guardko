/**
 * Secret distinctness + no-default-reuse (Batch C security).
 *
 * The four Brain secrets — BRAIN_API_TOKEN, KELLA_APPROVAL_SECRET,
 * MOBILE_LINK_SECRET, VPS_AGENT_TOKEN — must be pairwise distinct
 * whenever set: reusing one value across roles means a leak of the
 * least-protected role (e.g. a mobile link secret, or the daemon
 * token on a VPS) silently compromises the others. Startup fails
 * naming the colliding pair, never the value.
 *
 * Defaults never reuse another secret:
 * - MOBILE_LINK_SECRET unset -> a fresh ephemeral random secret for
 *   this process only, with a loud warning (mobile links signed
 *   before a restart stop verifying). Strict production mode
 *   (GUARDKO_STRICT_PRODUCTION=1 or
 *   GUARDKO_REQUIRE_MOBILE_LINK_SECRET=1) fails startup instead.
 * - VPS_AGENT_TOKEN unset keeps its documented fallback: the daemon
 *   poll/result routes accept BRAIN_API_TOKEN. That is reuse by
 *   explicit operator choice (no dedicated token configured), not a
 *   silent default; when VPS_AGENT_TOKEN *is* set it must differ
 *   from every other secret. Set it in production so a compromised
 *   VPS cannot call the operator API.
 */
import { randomBytes } from "node:crypto";
import { strictEnvFlag } from "./envFlag.js";

export interface NamedSecret {
  /** Env/option name shown in errors, e.g. "BRAIN_API_TOKEN". */
  readonly name: string;
  readonly value?: string | null | undefined;
}

/**
 * Throw when any two set (non-empty after trim) secrets share a value.
 * Comparison is on trimmed values so " secret " cannot dodge the check
 * against "secret".
 */
export function assertDistinctSecrets(secrets: readonly NamedSecret[]): void {
  const seen = new Map<string, string>();
  for (const { name, value } of secrets) {
    const trimmed = value?.trim() ?? "";
    if (!trimmed) continue;
    const other = seen.get(trimmed);
    if (other !== undefined) {
      throw new Error(
        `${name} must be distinct from ${other}: ` +
          "each Guardko secret must be its own random value " +
          "(generate separate values, e.g. `openssl rand -hex 32` each)");
    }
    seen.set(trimmed, name);
  }
}

/** Strict production: missing optional secrets fail startup. */
export function strictProduction(env: NodeJS.ProcessEnv): boolean {
  return strictEnvFlag(env, "GUARDKO_STRICT_PRODUCTION") === true;
}

export interface ResolvedMobileLinkSecret {
  readonly secret: string;
  /** True when generated for this process only (not configured). */
  readonly ephemeral: boolean;
}

/**
 * Resolve MOBILE_LINK_SECRET from env: configured value (validated),
 * else ephemeral + warning, else startup failure in strict mode.
 * Never falls back to the approval secret or the API token.
 */
export function resolveMobileLinkSecret(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void = (message) => console.warn(message),
): ResolvedMobileLinkSecret {
  const configured = env.MOBILE_LINK_SECRET?.trim() ?? "";
  if (configured) {
    if (configured.length < 16 || /\s/.test(configured)) {
      throw new Error(
        "MOBILE_LINK_SECRET must be at least 16 characters without whitespace");
    }
    return { secret: configured, ephemeral: false };
  }
  if (strictProduction(env) ||
      strictEnvFlag(env, "GUARDKO_REQUIRE_MOBILE_LINK_SECRET") === true) {
    throw new Error(
      "MOBILE_LINK_SECRET is required in strict production mode " +
        "(GUARDKO_STRICT_PRODUCTION=1 / GUARDKO_REQUIRE_MOBILE_LINK_SECRET=1): " +
        "set a distinct random value (openssl rand -hex 32)");
  }
  warn(
    "WARNING: MOBILE_LINK_SECRET is not set; generated an ephemeral " +
      "mobile-link secret for this process only. Mobile approval links " +
      "will stop verifying after a restart. Set MOBILE_LINK_SECRET to a " +
      "distinct random value (openssl rand -hex 32), or set " +
      "GUARDKO_STRICT_PRODUCTION=1 to fail startup instead.");
  return { secret: randomBytes(32).toString("hex"), ephemeral: true };
}

/** Ephemeral mobile-link secret for direct createBrainGateway callers. */
export function ephemeralMobileLinkSecret(
  warn: (message: string) => void = (message) => console.warn(message),
): string {
  warn(
    "WARNING: mobileLinkSecret not provided; generated an ephemeral " +
      "mobile-link secret for this process only (never reusing the API " +
      "token). Mobile approval links will stop verifying after a restart.");
  return randomBytes(32).toString("hex");
}
