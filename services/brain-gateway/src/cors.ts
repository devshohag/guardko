/**
 * CORS for the Brain Gateway. The Tauri desktop webview runs on a
 * different origin (tauri://localhost on macOS/Linux,
 * http(s)://tauri.localhost on Windows) than the Brain, so without
 * CORS every fetch from the real app fails cross-origin. Only an
 * allowlist of origins is reflected back; anything else gets no
 * Access-Control-Allow-Origin header and the browser blocks it.
 * CORS is not auth: actual requests still need the Bearer token.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** Origins always allowed: Tauri webview + loopback dev servers. */
const TAURI_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
]);

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])$/;

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      LOOPBACK_HOST.test(url.hostname === "::1" ? "[::1]" : url.hostname) &&
      url.pathname === "/" && !url.search && !url.hash &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Validate one configured extra origin: exact scheme://host[:port],
 * http/https/tauri only, no path/query/fragment/credentials/wildcard.
 * Returns the normalized origin or throws (fail fast at startup).
 */
export function validateCorsOrigin(raw: string): string {
  const value = raw.trim();
  if (!value || value === "*" || /\s/.test(value)) {
    throw new Error(`GUARDKO_CORS_ORIGINS: invalid origin ${JSON.stringify(raw)}`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`GUARDKO_CORS_ORIGINS: invalid origin ${JSON.stringify(raw)}`);
  }
  if (!["http:", "https:", "tauri:"].includes(url.protocol) ||
      !url.hostname || url.username || url.password ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.search || url.hash) {
    throw new Error(
      `GUARDKO_CORS_ORIGINS: origin must be exact scheme://host[:port], got ${JSON.stringify(raw)}`);
  }
  // URL.origin is "null" for non-special schemes like tauri:; rebuild.
  return url.protocol === "tauri:"
    ? `tauri://${url.host}`
    : url.origin;
}

/** Parse GUARDKO_CORS_ORIGINS (comma-separated exact origins). */
export function corsOriginsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const raw = env.GUARDKO_CORS_ORIGINS;
  if (raw === undefined || raw.trim() === "") return [];
  const origins = raw.split(",").map((part) => validateCorsOrigin(part));
  return [...new Set(origins)];
}

export interface CorsPolicy {
  isAllowed(origin: string | undefined): origin is string;
  /** Stamp CORS headers for an actual (non-preflight) response. */
  apply(req: IncomingMessage, res: ServerResponse): void;
  /**
   * Handle a CORS preflight. Returns true when the request was a
   * preflight and has been answered (204 allowed / 403 denied,
   * never with auth: preflights carry no credentials by design).
   */
  handlePreflight(req: IncomingMessage, res: ServerResponse): boolean;
}

export function createCorsPolicy(extraOrigins: readonly string[] = []): CorsPolicy {
  const extra = new Set(extraOrigins.map(validateCorsOrigin));

  function isAllowed(origin: string | undefined): origin is string {
    if (!origin) return false;
    return TAURI_ORIGINS.has(origin) || extra.has(origin) ||
      isLoopbackOrigin(origin);
  }

  function apply(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || origin === "") return;
    res.setHeader("vary", "Origin");
    if (isAllowed(origin)) {
      res.setHeader("access-control-allow-origin", origin);
    }
  }

  function handlePreflight(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.method !== "OPTIONS") return false;
    const origin = req.headers.origin;
    const requested = req.headers["access-control-request-method"];
    if (typeof origin !== "string" || typeof requested !== "string") {
      return false; // not a CORS preflight; let routing answer (405)
    }
    res.setHeader("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    if (!isAllowed(origin)) {
      res.writeHead(403, { "content-length": "0", "cache-control": "no-store" });
      res.end();
      return true;
    }
    res.writeHead(204, {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-max-age": "86400",
      "content-length": "0",
      "cache-control": "no-store",
    });
    res.end();
    return true;
  }

  return { isAllowed, apply, handlePreflight };
}
