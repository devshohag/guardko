/**
 * Step 4 PC/browser modes. Patterns adapted from Mikuda
 * (ferdousmikdad/Mikuda, MIT): isolated browser default, full-PC
 * explicit opt-in, typed actions only, secret-field hard block,
 * pre-click element verification, mouse-touch pause, instant stop.
 * No Mikuda code copied. Desktop enforces mode locally: Brain/LLM
 * can never upgrade isolated -> full_pc.
 */
export const PC_MODES = ["isolated", "full_pc"];
export const normalizePcMode = (v) => (v === "full_pc" ? "full_pc" : "isolated");
const SECRET_RE = /(password|passwd|pwd|otp|one[- ]?time|cvv|cvc|card[- ]?number|pin\b|secret|token|api[- ]?key|credential)/i;
const ACTIONS = ["navigate", "read", "click", "fill", "type", "key", "scroll", "open_app", "upload_cv_downloads", "git_init", "git_add", "git_commit", "git_push", "create_folder", "open_folder", "write_note", "trash_file", "undo_file"];
export const PC_APPS = ["edge", "chrome", "firefox", "notepad", "calculator", "explorer", "vscode", "word", "excel", "powerpoint"];

/** Returns {ok, mode, action} or {ok:false, error}. */
export function validatePcCommand(command, settingsMode) {
  const p = command?.params ?? {};
  const requested = normalizePcMode(p.mode);
  const allowed = normalizePcMode(settingsMode);
  if (requested === "full_pc" && allowed !== "full_pc") {
    return { ok: false, error: "full PC mode is off in desktop settings (isolated browser is default)" };
  }
  const action = command?.tool_id === "pc.read" ? "read" : p.action;
  if (!ACTIONS.includes(action)) return { ok: false, error: "typed action not in allowlist" };
  if ((action === "open_app" || action === "upload_cv_downloads" || action.startsWith("git_") || action === "create_folder" || action === "open_folder" || action === "write_note" || action === "trash_file" || action === "undo_file" || p.read_query) && requested !== "full_pc") {
    return { ok: false, error: "this action needs full PC mode (opt-in in desktop settings)" };
  }
  if (action === "open_app" && !PC_APPS.includes(p.app)) {
    return { ok: false, error: "app not in allowlist" };
  }
  if (action === "upload_cv_downloads" && !/^[^\\/:*?"<>|]+\.pdf$/i.test(String(p.element_name ?? ""))) {
    return { ok: false, error: "CV filename must be a plain Downloads PDF name" };
  }
  if (action.startsWith("git_") || action === "create_folder" || action === "open_folder" || action === "write_note" || action === "trash_file" || p.read_query === "git_status") {
    const folder = String(p.folder ?? "");
    if (!/^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/.test(folder) || folder.includes("..") ||
        /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i.test(folder)) {
      return { ok: false, error: "folder must be an absolute Windows project path (not system, no ..)" };
    }
  }
  if (action === "write_note" && !/^[^\\/:*?"<>|]{1,80}\.(md|txt)$/i.test(String(p.filename ?? ""))) {
    return { ok: false, error: "filename must be a plain .md/.txt name" };
  }
  const target = `${p.selector ?? ""} ${p.element_name ?? ""} ${p.placeholder ?? ""}`;
  if (["fill", "type", "read"].includes(action) && SECRET_RE.test(target)) {
    return { ok: false, error: "secret field blocked" };
  }
  if (p.url !== undefined) {
    let u; try { u = new URL(p.url); } catch { return { ok: false, error: "url invalid" }; }
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) {
      return { ok: false, error: "url must be http/https without credentials" };
    }
    if (/(settings\.json|\.env\b|credentials)/i.test(u.pathname)) {
      return { ok: false, error: "secret path blocked" };
    }
  }
  // Never click Guardko's own Confirm/Cancel, never read its secrets.
  if (action === "click" && /^(confirm|cancel|approve|dismiss)$/i.test(String(p.element_name ?? "").trim()) &&
      /guardko/i.test(String(p.url ?? ""))) {
    return { ok: false, error: "Guardko Confirm card click blocked" };
  }
  return { ok: true, mode: requested, action };
}

/** Typed local actions (no cursor/keyboard driving): mouse-touch
 *  pause must NOT block them — live, create_folder Confirm was
 *  approved then failed "PC paused" because the user touched the
 *  mouse to tap Confirm. Emergency stop still blocks everything. */
export const LOCAL_TYPED_ACTIONS = ["create_folder", "open_app", "open_folder", "write_note", "trash_file", "undo_file", "upload_cv_downloads",
  "git_init", "git_add", "git_commit", "git_push"];
export const isLocalTypedAction = (action) => LOCAL_TYPED_ACTIONS.includes(action);

/** Session: mouse-touch pause + stop. Cursor positions are {x,y}. */
export class PcSession {
  constructor() { this.active = false; this.paused = false; this.stopped = false; this.lastCursor = null; this.current = ""; }
  begin(label) { this.active = true; this.paused = false; this.stopped = false; this.current = label; }
  /** Record cursor after Guardko's own action. */
  noteCursor(pos) { if (pos) this.lastCursor = { x: pos.x, y: pos.y }; }
  /** True if user moved mouse since Guardko last placed it -> pause. */
  checkMouseTouch(pos, threshold = 24) {
    if (!this.active || this.paused || !pos || !this.lastCursor) return this.paused;
    const moved = Math.hypot(pos.x - this.lastCursor.x, pos.y - this.lastCursor.y);
    if (moved > threshold) this.paused = true;
    return this.paused;
  }
  resume() { this.paused = false; this.lastCursor = null; }
  stop() { this.stopped = true; this.active = false; this.paused = false; this.current = ""; }
  finish() { this.active = false; this.current = ""; }
  get blocked() { return this.stopped || this.paused; }
  /** Blocked for THIS action: paused blocks cursor-driving only. */
  blockedFor(action) {
    if (this.stopped) return true;
    return this.paused && !isLocalTypedAction(action);
  }
}
