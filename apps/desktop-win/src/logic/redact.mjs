// Never surface the Brain token in UI errors/logs.
export function redact(text, token) {
  let out = String(text ?? "");
  if (token) out = out.split(token).join("[redacted]");
  return out.replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]").slice(0, 500);
}

// http loopback hosts must also be reachable under the Tauri CSP
// connect-src, which cannot express 127.0.0.0/8: only 127.0.0.1,
// localhost / *.localhost, and [::1] are allowed (use 127.0.0.1
// instead of other 127.x aliases, which CSP would block anyway).
function isLoopbackHost(hostname) {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h.endsWith(".localhost")
    || h === "::1" || h === "[::1]";
}

/**
 * Validate + normalize a Brain base URL. https everywhere, http only
 * for loopback. Query/fragment/credentials rejected; path normalized
 * (duplicate slashes collapsed, trailing slash dropped, dot segments
 * and encoded separators rejected). Mirrored in Rust save/get settings.
 */
export function validateBrainUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text.length > 512) return { ok: false, error: "Brain URL is not a valid URL" };
  let url;
  try { url = new URL(text); } catch { return { ok: false, error: "Brain URL is not a valid URL" }; }
  if (url.username || url.password) return { ok: false, error: "Brain URL must not contain credentials" };
  if (url.search || url.hash) return { ok: false, error: "Brain URL must not contain a query or fragment" };
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    return { ok: false, error: "Brain URL port is invalid" };
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return { ok: false, error: "Brain URL must be https (http only for loopback)" };
  }
  if (/[\\\u0000-\u001f\u007f]/.test(url.pathname) || /%(2e|2f|5c)/i.test(url.pathname)) {
    return { ok: false, error: "Brain URL path is invalid" };
  }
  const segments = url.pathname.split("/").filter((s) => s && s !== ".");
  if (segments.some((s) => s === "..")) return { ok: false, error: "Brain URL path is invalid" };
  const path = segments.length ? `/${segments.join("/")}` : "";
  return { ok: true, url: url.origin + path };
}
