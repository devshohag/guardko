// Persistent chat bubbles: dedupe by id, cap, role validation. Server is
// source of truth; local store keeps bubbles across reconnects/restarts.
export const MAX_CHAT = 500;
export function normalizeMessage(m) {
  if (!m || typeof m !== "object") return null;
  if (typeof m.id !== "string" || !m.id || m.id.length > 128) return null;
  if (!["user", "assistant"].includes(m.role)) return null;
  if (typeof m.text !== "string" || !m.text || m.text.length > 8000) return null;
  return { id: m.id, role: m.role, text: m.text, ts: typeof m.ts === "string" ? m.ts.slice(0, 64) : "" };
}
export class ChatStore {
  constructor(messages = []) { this.byId = new Map(); this.merge(messages); }
  /**
   * Merge messages. Local duplicates keep the first copy; with
   * {overwrite:true} (server payloads) the server copy wins for the
   * same id — Brain is the source of truth.
   */
  merge(messages, { overwrite = false } = {}) {
    let added = 0;
    for (const raw of (Array.isArray(messages) ? messages : []).slice(0, MAX_CHAT * 2)) {
      const m = normalizeMessage(raw);
      if (!m) continue;
      if (!this.byId.has(m.id)) { this.byId.set(m.id, m); added++; }
      else if (overwrite) this.byId.set(m.id, m);
    }
    while (this.byId.size > MAX_CHAT) this.byId.delete(this.byId.keys().next().value);
    return added;
  }
  list() { return [...this.byId.values()]; }
  toJSON() { return this.list(); }
  static fromJSON(raw) {
    try { return new ChatStore(typeof raw === "string" ? JSON.parse(raw) : raw); }
    catch { return new ChatStore(); }
  }
}

/** True when the chat view is at/near the bottom, so a re-render may
 *  stick to the newest message without yanking a reader of history. */
export function isNearBottom({ scrollTop = 0, scrollHeight = 0, clientHeight = 0 } = {}, threshold = 90) {
  return scrollHeight - clientHeight - scrollTop <= threshold;
}
