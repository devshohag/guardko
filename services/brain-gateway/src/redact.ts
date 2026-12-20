/**
 * Redaction for error/reason text that reaches the audit log or a gate
 * result (Phase 1.2 QA). Executor and audit errors are attacker- or
 * connector-influenced strings: they must never carry the approval token,
 * the HMAC secret, or token-shaped credentials into persistent storage.
 *
 * Layers: exact known sensitive values first, then shape-based patterns
 * (Guardko v1 tokens, Bearer/Authorization headers, key=value secrets).
 * Non-sensitive error context is preserved so failures stay debuggable.
 */

const REDACTED = "[redacted]";

/**
 * Exact-value redaction skips very short values: replacing every "abc" /
 * "ok" in an error message would mangle non-sensitive context, and real
 * secrets here are enforced >= 16 chars. Shape patterns still apply.
 */
export const MIN_REDACT_VALUE_LENGTH = 8;

const SHAPE_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  // Guardko approval tokens: v1.<base64url>.<base64url>
  { pattern: /\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, replacement: REDACTED },
  // Authorization: Bearer <token> / Authorization: <value>
  {
    pattern: /\b(authorization\s*:\s*)(?:bearer\s+)?\S+/gi,
    replacement: `$1${REDACTED}`,
  },
  { pattern: /\bbearer\s+\S+/gi, replacement: `Bearer ${REDACTED}` },
  // secret=..., token: ..., password="...", api_key=...
  {
    pattern:
      /\b(secret|token|password|passwd|api[_-]?key|access[_-]?key)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    replacement: `$1$2${REDACTED}`,
  },
];

/** Total error-message extraction: never throws on hostile error objects. */
export function safeErrorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return String(error.message);
    return String(error);
  } catch {
    return "unknown error";
  }
}

/**
 * Redact known sensitive values and credential-shaped substrings.
 * Total: non-string input is stringified safely, empty values are ignored.
 */
export function redactSensitive(
  text: string,
  sensitiveValues: readonly (string | undefined | null)[] = [],
): string {
  let result = typeof text === "string" ? text : safeErrorMessage(text);
  for (const value of sensitiveValues) {
    if (typeof value === "string" && value.length >= MIN_REDACT_VALUE_LENGTH) {
      result = result.split(value).join(REDACTED);
    }
  }
  for (const { pattern, replacement } of SHAPE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
