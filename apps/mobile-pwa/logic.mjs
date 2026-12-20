// Pure PWA logic (Phase 1.7) — unit-tested, no DOM, no storage.

/** Seconds left on a pending approval, clamped at 0. */
export function secondsLeft(expiresAt, nowMs) {
  const exp = Date.parse(expiresAt);
  if (!Number.isFinite(exp)) return 0;
  return Math.max(0, Math.ceil((exp - nowMs) / 1000));
}

export function formatCountdown(expiresAt, nowMs) {
  const left = secondsLeft(expiresAt, nowMs);
  const m = Math.floor(left / 60);
  const s = left % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** Live pendings first (soonest expiry), expired dropped. */
export function livePendings(pending, nowMs) {
  if (!Array.isArray(pending)) return [];
  return pending
    .filter((p) => p && typeof p.id === "string" && secondsLeft(p.expires_at, nowMs) > 0)
    .slice()
    .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
}

export function briefCounts(brief) {
  const counts = { critical: 0, warn: 0, info: 0, total: 0 };
  if (!Array.isArray(brief)) return counts;
  for (const entry of brief) {
    // Object.hasOwn whitelist: a hostile severity like "__proto__" or
    // "constructor" must not read/write through the prototype chain.
    if (entry && typeof entry.severity === "string" &&
        entry.severity !== "total" && Object.hasOwn(counts, entry.severity)) {
      counts[entry.severity]++;
    }
    counts.total++;
  }
  return counts;
}

/**
 * Decide a local Notification: only for NEW critical brief entries or
 * NEW pending approvals since the last poll (never re-notify the same
 * fingerprint). Returns {title, body, fingerprint} or null.
 */
export function notificationFor(prev, next) {
  const seen = new Set(prev?.fingerprints ?? []);
  const fingerprints = [];
  let note = null;
  for (const p of next?.pending_approvals ?? []) {
    const fp = `pending:${p.id}`;
    fingerprints.push(fp);
    if (!seen.has(fp) && !note) {
      note = { title: "Guardko approval needed", body: String(p.summary ?? p.tool_id ?? ""), fingerprint: fp };
    }
  }
  for (const e of next?.offline_brief ?? []) {
    if (e?.severity !== "critical") continue;
    const fp = `brief:${e.created_at}:${e.summary}`;
    fingerprints.push(fp);
    if (!seen.has(fp) && !note) {
      note = { title: "Guardko critical alert", body: String(e.summary ?? ""), fingerprint: fp };
    }
  }
  return { note, fingerprints };
}

/**
 * In-flight guard: concurrent calls share one run of fn instead of
 * overlapping (poll interval + manual refresh). After settle, the
 * next call runs fn again. Rejections propagate to every waiter.
 */
export function createInFlightGuard(fn) {
  let inFlight = null;
  return function guarded(...args) {
    if (inFlight) return inFlight;
    inFlight = (async () => fn(...args))().finally(() => { inFlight = null; });
    return inFlight;
  };
}

/** Settings validation: https Brain URL (http loopback), token >= 16. */
export function validateSettings({ brainUrl, token } = {}) {
  const errors = [];
  let url = null;
  try {
    url = new URL(String(brainUrl ?? ""));
  } catch {
    errors.push("Brain URL is not a valid URL");
  }
  if (url) {
    // URL.hostname keeps IPv6 brackets ("[::1]") in some engines.
    const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
    const loopback = host === "localhost" || host.endsWith(".localhost") ||
      host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      errors.push("Brain URL must be https (http only for loopback)");
    }
    if (url.username || url.password) errors.push("Brain URL must not contain credentials");
    if (url.search || url.hash) errors.push("Brain URL must not contain query or fragment");
  }
  if (typeof token !== "string" || token.trim().length < 16 || /\s/.test(token.trim())) {
    errors.push("Operator token must be at least 16 characters without spaces");
  }
  // Preserve a reverse-proxy base path (https://host/guardko) — API
  // calls append /v1/... to it. Trailing slash dropped.
  const basePath = url ? url.pathname.replace(/\/+$/, "") : "";
  return { ok: errors.length === 0, errors, brainUrl: url ? url.origin + basePath : "" };
}

const CONNECTOR_KEYS = ["kella", "wp", "mailmon", "vps"];
const CONNECTOR_MODES = ["live", "mock", "not_configured", "polling", "not_connected"];

/**
 * Honest protection status from the Brain's connector mode summary.
 * "All Systems Protected" ONLY when connected AND every connector is
 * live (VPS polling is its live mode); mock data, missing setup,
 * unknown modes (older Brain), and disconnects each say so. The
 * aggregate is recomputed from per-connector modes, not trusted.
 */
export function protectionStatus({ connected = false, connectors = null } = {}) {
  if (!connected) return { level: "offline", text: "Brain disconnected" };
  const valid = connectors && typeof connectors === "object" &&
    CONNECTOR_KEYS.every((k) => CONNECTOR_MODES.includes(connectors[k]));
  if (!valid) {
    return { level: "setup", text: "Setup needed — Brain did not report connector modes" };
  }
  const values = CONNECTOR_KEYS.map((k) => connectors[k]);
  const detail = CONNECTOR_KEYS
    .map((k) => `${k} ${connectors[k].replaceAll("_", " ")}`).join(" • ");
  if (values.every((v) => v === "live" || v === "polling")) {
    return { level: "protected", text: "All Systems Protected" };
  }
  if (values.some((v) => v === "not_configured" || v === "not_connected")) {
    return { level: "setup", text: `Setup needed — ${detail}` };
  }
  return { level: "mock", text: `Connected (mock data) — ${detail}` };
}

export const MOOD_LABELS = Object.freeze({
  idle: "Idle — watching",
  listening: "Listening",
  working: "Working",
  asking: "Approval needed",
  alert: "ALERT",
});

/** Mood label via own-key whitelist; unknown/hostile moods are safe. */
export function moodLabel(mood) {
  return typeof mood === "string" && Object.hasOwn(MOOD_LABELS, mood)
    ? MOOD_LABELS[mood]
    : "Unknown";
}
