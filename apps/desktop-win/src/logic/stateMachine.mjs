// Guardian Fox mood state machine. Server mood is authoritative, but local
// activity (listening/working) and pending approvals (asking) refine it.
export const MOODS = ["idle", "listening", "working", "asking", "alert"];
export function isMood(v) { return MOODS.includes(v); }

/** Priority: alert > asking (pending) > listening > working > server/idle. */
export function resolveMood({ serverMood = "idle", pendingCount = 0, listening = false, working = false } = {}) {
  if (serverMood === "alert") return "alert";
  if (pendingCount > 0) return "asking";
  if (listening) return "listening";
  if (working) return "working";
  return isMood(serverMood) ? serverMood : "idle";
}

export const MOOD_META = Object.freeze({
  idle:      { label: "Idle",      dot: "#22C55E", accent: "#0284C7" },
  listening: { label: "Listening", dot: "#22D3EE", accent: "#22D3EE" },
  working:   { label: "Working",   dot: "#0284C7", accent: "#0284C7" },
  asking:    { label: "Confirm?",  dot: "#F59E0B", accent: "#F59E0B" },
  alert:     { label: "Alert",     dot: "#EF4444", accent: "#EF4444" },
});

export const CONNECTOR_KEYS = ["kella", "wp", "mailmon", "vps"];
const CONNECTOR_MODES = ["live", "mock", "not_configured", "polling", "not_connected"];

/**
 * Normalize the Brain's connector mode summary. Returns null when
 * absent/malformed (older Brain) — unknown modes must never be
 * treated as live. The aggregate is recomputed locally from the
 * per-connector modes, not trusted from the wire.
 */
export function normalizeConnectors(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const modes = {};
  for (const key of CONNECTOR_KEYS) {
    if (!CONNECTOR_MODES.includes(input[key])) return null;
    modes[key] = input[key];
  }
  const values = Object.values(modes);
  modes.aggregate = values.some((v) => v === "not_configured" || v === "not_connected")
    ? "not_configured"
    : values.some((v) => v === "mock") ? "mock" : "live";
  return modes;
}

const connectorDetail = (connectors) =>
  CONNECTOR_KEYS.map((k) => `${k} ${connectors[k].replaceAll("_", " ")}`).join(" • ");

/**
 * Honest idle-card status. "All Systems Protected" ONLY when
 * connected AND every connector is live (VPS polling is its live
 * mode). Mock data, missing setup, unknown modes, and disconnects
 * each say so plainly.
 */
export function protectionStatus({ connected = false, connectors = null } = {}) {
  if (!connected) {
    return { level: "offline", line1: "Brain disconnected", line2: "Offline • Retrying" };
  }
  if (!connectors) {
    return {
      level: "setup", line1: "Setup needed",
      line2: "Brain did not report connector modes — update Brain / check setup",
    };
  }
  if (connectors.aggregate === "live") {
    return { level: "protected", line1: "All Systems Protected", line2: "Online • Ready" };
  }
  if (connectors.aggregate === "mock") {
    return {
      level: "mock", line1: "Connected (mock data)", line2: connectorDetail(connectors),
    };
  }
  return {
    level: "setup", line1: "Setup needed", line2: connectorDetail(connectors),
  };
}

/** Validate/normalize a CharacterSync payload from Brain (untrusted). */
export function normalizeCharacterState(input) {
  const o = input && typeof input === "object" ? input : {};
  // Slice before filtering so a hostile huge array costs bounded work;
  // every server string is length-capped in the normalizers below.
  const pending = Array.isArray(o.pending_approvals)
    ? o.pending_approvals.slice(0, 100).map(normalizePending).filter(Boolean) : [];
  const brief = Array.isArray(o.offline_brief)
    ? o.offline_brief.slice(0, 500).map(normalizeBrief).filter(Boolean) : [];
  return {
    mood: isMood(o.mood) ? o.mood : "idle",
    bubble_text: typeof o.bubble_text === "string" ? o.bubble_text.slice(0, 500) : "",
    pending_approvals: pending.slice(0, 20),
    offline_brief: brief.slice(0, 200),
    connectors: normalizeConnectors(o.connectors),
  };
}
function normalizePending(p) {
  if (!p || typeof p !== "object") return null;
  if (typeof p.id !== "string" || !p.id || p.id.length > 128) return null;
  if (typeof p.tool_id !== "string" || !p.tool_id || p.tool_id.length > 128) return null;
  if (typeof p.summary !== "string") return null;
  if (typeof p.expires_at !== "string" || p.expires_at.length > 64 ||
      !Number.isFinite(Date.parse(p.expires_at))) return null;
  return { id: p.id, tool_id: p.tool_id, summary: p.summary.slice(0, 500), expires_at: p.expires_at };
}
function normalizeBrief(b) {
  if (!b || typeof b !== "object") return null;
  if (!["info", "warn", "critical"].includes(b.severity)) return null;
  if (typeof b.summary !== "string" || typeof b.created_at !== "string" || b.created_at.length > 64) return null;
  return { severity: b.severity, summary: b.summary.slice(0, 500), created_at: b.created_at };
}

/** Persistent MOCK / DEMO banner text, or null when everything live.
 *  Shown whenever connected and any connector is mock/not set up, so
 *  sample data can never pass as real (Gemini STOP-SHIP fix). */
export function mockBanner({ connected = false, connectors = null } = {}) {
  if (!connected || !connectors || connectors.aggregate === "live") return null;
  const fake = CONNECTOR_KEYS.filter((k) => connectors[k] !== "live" && connectors[k] !== "polling");
  if (!fake.length) return null;
  return `⚠ MOCK / DEMO — ${fake.join(", ")} not connected yet, so that data is sample data, not real.`;
}
