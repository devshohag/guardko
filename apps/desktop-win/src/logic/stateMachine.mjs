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
