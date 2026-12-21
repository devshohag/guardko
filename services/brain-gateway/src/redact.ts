/**
 * Redaction for error/reason text that reaches the audit log or a gate
 * result (Phase 1.2 QA). Executor and audit errors are attacker- or
 * connector-influenced strings: they must never carry the approval token,
 * the HMAC secret, or token-shaped credentials into persistent storage.
 *
 * Layers: exact known sensitive values first, then shape-based patterns
 * (Guardko v1 tokens, Bearer/Authorization headers, key=value secrets,
 * known API-key shapes, JWTs, PEM blocks, URL credentials).
 * Non-sensitive error context is preserved so failures stay debuggable.
 *
 * Batch C: redactToolResult deep-redacts structured tool output before
 * it is sent to the LLM (Gemini functionResponse), so a connector or
 * daemon result echoing a credential cannot leak it to a third party.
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
  // PEM private-key blocks (whole block, not just the header).
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: REDACTED,
  },
  // URL credentials: scheme://user:password@host
  {
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+(@)/gi,
    replacement: `$1${REDACTED}$2`,
  },
  // Known API-key shapes: Google AIza…, OpenAI-style sk-…, GitHub
  // ghp_/github_pat_…, Slack xox…-, AWS access key ids AKIA….
  {
    pattern:
      /\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{16,}|gsk_[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    replacement: REDACTED,
  },
  // JWTs (three base64url segments, header starts eyJ).
  {
    pattern: /\beyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+/g,
    replacement: REDACTED,
  },
  // secret=..., token: ..., password="...", api_key=..., "api key: ...",
  // access_token=..., cookie=..., session=..., client_secret=...
  {
    pattern:
      /\b(secret|token|password|passwd|pwd|api[ _-]?key|access[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|private[ _-]?key|cookie|session(?:id)?|authorization)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    replacement: `$1$2${REDACTED}`,
  },
];

/** Object keys whose values are always redacted in structured results. */
const SENSITIVE_KEY =
  /(?:^|[_-])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|session|credential)s?(?:$|[_-])/i;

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

const MAX_REDACT_DEPTH = 8;
const MAX_REDACT_ITEMS = 200;

/**
 * Deep-redact a structured tool result before it leaves the Brain
 * (LLM functionResponse): every string passes redactSensitive, values
 * under sensitive-looking keys are replaced wholesale, cycles and
 * over-deep/over-wide structures are bounded. Numbers/booleans/null
 * pass through; other types (bigint/function/symbol) are stringified
 * through the same redaction. Never throws on hostile getters.
 */
export function redactToolResult<T>(
  value: T,
  sensitiveValues: readonly (string | undefined | null)[] = [],
): T {
  const seen = new WeakSet<object>();
  const walk = (input: unknown, depth: number): unknown => {
    if (typeof input === "string") return redactSensitive(input, sensitiveValues);
    if (input === null || typeof input === "number" || typeof input === "boolean") {
      return input;
    }
    if (typeof input !== "object") {
      return redactSensitive(safeErrorMessage(input), sensitiveValues);
    }
    if (depth >= MAX_REDACT_DEPTH) return REDACTED;
    if (seen.has(input)) return REDACTED;
    seen.add(input);
    try {
      if (Array.isArray(input)) {
        return input.slice(0, MAX_REDACT_ITEMS).map((item) => walk(item, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input).slice(0, MAX_REDACT_ITEMS)) {
        let child: unknown;
        try {
          child = (input as Record<string, unknown>)[key];
        } catch {
          out[key] = REDACTED;
          continue;
        }
        out[key] = SENSITIVE_KEY.test(key) && child !== null && child !== undefined
          ? REDACTED
          : walk(child, depth + 1);
      }
      return out;
    } finally {
      seen.delete(input);
    }
  };
  return walk(value, 0) as T;
}
