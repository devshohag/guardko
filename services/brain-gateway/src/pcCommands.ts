/**
 * Step 4 PC/browser command bus. Patterns adapted from Mikuda
 * (ferdousmikdad/Mikuda, MIT): typed action allowlist, isolated
 * browser default, human Confirm for risky actions, secret-field
 * hard block, visible stop. No Mikuda code copied.
 * Brain queues gate-approved pc.* commands; desktop polls outbound,
 * enforces its settings mode locally, executes, posts result.
 */
import { randomUUID } from "node:crypto";

export const PC_ACTIONS = ["navigate", "read", "click", "fill", "type", "key", "scroll", "open_app", "upload_cv_downloads", "git_init", "git_add", "git_commit", "git_push", "create_folder", "open_folder", "write_note", "trash_file", "undo_file"] as const;
export const PC_APPS = ["edge", "chrome", "firefox", "notepad", "calculator", "explorer", "vscode", "word", "excel", "powerpoint"] as const;
const BROWSER_APPS = ["edge", "chrome", "firefox"];
export type PcAction = typeof PC_ACTIONS[number];
export const PC_MODES = ["isolated", "full_pc"] as const;
export type PcMode = typeof PC_MODES[number];

const SECRET_RE = /(password|passwd|pwd|otp|one[- ]?time|cvv|cvc|card[- ]?number|pin\b|secret|token|api[- ]?key|credential)/i;
const RISKY_RE = /\b(submit|send|pay|purchase|delete|remove|post|publish|apply|confirm|approve|transfer|checkout)\b/i;

export interface PcCommand {
  readonly command_id: string; readonly tool_id: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly queued_at: string; readonly expires_at: string;
}
export interface PcResult { readonly ok: boolean; readonly output?: unknown; readonly error?: string }

/** Coords arrive as strings (contract params are strings); accept
 *  numeric strings, reject anything else. */
export function coord(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}
/** Normalize coord params to numbers for the desktop (Rust f64). */
const FULL_PC_ONLY = new Set(["open_app", "upload_cv_downloads", "create_folder", "open_folder", "write_note", "trash_file", "undo_file"]);
export const SEMANTIC_ROLES = ["button","link","textbox","searchbox","checkbox","radio","combobox","tab","menuitem"] as const;
export function effectivePcMode(toolId: string, p: Record<string, unknown>): string {
  if (p.mode !== undefined) return String(p.mode);
  const action = toolId === "pc.read" ? "read" : String(p.action ?? "");
  // LLM often omits mode for Downloads/git/open-app; infer full_pc.
  // Desktop still enforces the user's opt-in locally, so no upgrade.
  return (FULL_PC_ONLY.has(action) || action.startsWith("git_") || p.read_query)
    ? "full_pc" : "isolated";
}
export function normalizePcParams(p: Record<string, unknown>, toolId = ""): Record<string, unknown> {
  const out: Record<string, unknown> = { ...p, mode: effectivePcMode(toolId, p) };
  for (const k of ["x", "y", "delta_y"]) if (out[k] !== undefined) out[k] = coord(out[k]);
  return out;
}
/** Validate typed pc params. Returns error string or null. */
export function validatePcParams(toolId: string, p: Record<string, unknown>): string | null {
  const mode = effectivePcMode(toolId, p);
  if (!PC_MODES.includes(mode as PcMode)) return "mode must be isolated or full_pc";
  const action = toolId === "pc.read" ? "read" : p.action;
  if (!PC_ACTIONS.includes(action as PcAction)) return `action must be one of ${PC_ACTIONS.join("/")}`;
  if (toolId === "pc.read" && action !== "read") return "pc.read is read-only";
  if (p.url !== undefined) {
    if (typeof p.url !== "string" || p.url.length > 2048) return "url invalid";
    let u: URL; try { u = new URL(p.url); } catch { return "url invalid"; }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "url must be http/https";
    if (u.username || u.password) return "url must not contain credentials";
    if (/(settings\.json|\.env\b|credentials)/i.test(u.pathname)) return "secret path blocked";
  }
  for (const k of ["selector", "element_name", "element_role", "placeholder", "text", "key"]) {
    if (p[k] !== undefined && (typeof p[k] !== "string" || (p[k] as string).length > 2000)) return `${k} invalid`;
  }
  // Secret-field hard block: never fill/type into secret fields, never
  // type secret-looking values, never read secret fields.
  const target = `${String(p.selector ?? "")} ${String(p.element_name ?? "")} ${String(p.placeholder ?? "")}`;
  if (["fill", "type", "read"].includes(action as string) && SECRET_RE.test(target)) {
    return "secret field blocked";
  }
  if (["fill", "type"].includes(action as string) && SECRET_RE.test(String(p.text ?? "")) &&
      /(password|otp|cvv|card|pin|secret|token)\s*[:=]/i.test(String(p.text ?? ""))) {
    return "secret value blocked";
  }
  if (action === "navigate" && !p.url) return "navigate requires url";
  if (action === "open_app") {
    if (mode !== "full_pc") return "open_app requires full_pc mode (user opt-in in desktop settings)";
    if (!PC_APPS.includes(p.app as typeof PC_APPS[number])) return `app must be one of ${PC_APPS.join("/")}`;
    if (p.url && !BROWSER_APPS.includes(p.app as string)) return "url only allowed for browser apps";
  }
  if (action === "upload_cv_downloads") {
    if (mode !== "full_pc") return "upload_cv_downloads requires full_pc mode (user opt-in in desktop settings)";
    const name = String(p.element_name ?? "");
    if (!/^[^\\/:*?"<>|]+\.pdf$/i.test(name)) return "element_name must be the exact Downloads PDF filename (from pc.read read_query=downloads_first_pdf)";
  }
  if (action === "create_folder") {
    if (mode !== "full_pc") return "create_folder requires full_pc mode (user opt-in in desktop settings)";
    const folder = String(p.folder ?? "");
    if (!/^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/.test(folder) || folder.includes("..") ||
        /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i.test(folder) ||
        /[\\. ]$/.test(folder)) {
      return "folder must be an absolute Windows path to create (not a system folder, no ..)";
    }
  }
  if (action === "open_folder" || action === "write_note") {
    if (mode !== "full_pc") return `${action} requires full_pc mode (user opt-in in desktop settings)`;
    const folder = String(p.folder ?? "");
    if (!/^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/.test(folder) || folder.includes("..") ||
        /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i.test(folder)) {
      return "folder must be an absolute Windows path (not a system folder, no ..)";
    }
    if (action === "write_note") {
      if (!/^[^\\/:*?"<>|]{1,80}\.(md|txt)$/i.test(String(p.filename ?? ""))) return "filename must be a plain .md/.txt name";
      if (typeof p.text !== "string" || !p.text.trim() || p.text.length > 20000) return "write_note requires text (<=20000 chars)";
    }
  }
  const gitAction = typeof action === "string" && action.startsWith("git_");
  if (gitAction || p.read_query === "git_status") {
    if (mode !== "full_pc") return "git tools require full_pc mode (user opt-in in desktop settings)";
    const folder = String(p.folder ?? "");
    if (!/^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/.test(folder) || folder.includes("..") ||
        /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i.test(folder)) {
      return "folder must be an absolute Windows project path (not a system folder, no ..)";
    }
    if (action === "git_commit" && !/^[^\r\n\0]{1,200}$/.test(String(p.commit_message ?? ""))) {
      return "git_commit requires commit_message (single line, <=200 chars)";
    }
    if (p.remote_url !== undefined &&
        !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._~%\/-]+$/.test(String(p.remote_url))) {
      return "remote_url must be https without credentials (git credential manager handles login)";
    }
    if (p.branch !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/.test(String(p.branch))) {
      return "branch invalid";
    }
  }
  if (p.read_query !== undefined) {
    if (toolId !== "pc.read" || !["downloads_first_pdf", "git_status"].includes(String(p.read_query))) return "read_query must be downloads_first_pdf or git_status on pc.read";
    if (mode !== "full_pc") return "read_query requires full_pc mode (user opt-in in desktop settings)";
  }
  if (action === "click" && mode === "isolated" && !p.selector && !p.element_name) {
    return "isolated click requires selector or element_name (pre-click verification)";
  }
  if (action === "click" && mode === "full_pc" &&
      !(coord(p.x) !== null && coord(p.y) !== null) && !p.element_name) {
    return "full_pc click requires x/y or element_name";
  }
  if (p.element_role !== undefined && !SEMANTIC_ROLES.includes(p.element_role as typeof SEMANTIC_ROLES[number])) return "element_role not in allowlist";
  if ((action === "trash_file" || action === "undo_file")) {
    if (mode !== "full_pc") return `${action} requires full_pc mode (user opt-in in desktop settings)`;
    if (action === "trash_file") {
      const folder = String(p.folder ?? "");
      if (!/^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/.test(folder) || folder.includes("..") ||
          /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i.test(folder) ||
          /^[A-Za-z]:\\$/.test(folder)) return "folder must be an absolute non-system file/folder path to trash (no ..)";
    }
  }
  if (action === "fill" && ((!p.selector && !p.element_name && !p.placeholder) || typeof p.text !== "string")) return "fill requires selector/element_name/placeholder + text";
  if (action === "type" && typeof p.text !== "string") return "type requires text";
  if (action === "key" && !/^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|ctrl\+[a-z]|alt\+Tab)$/.test(String(p.key ?? ""))) {
    return "key not in allowlist";
  }
  for (const k of ["x", "y", "delta_y"]) {
    if (p[k] !== undefined && (coord(p[k]) === null || Math.abs(coord(p[k]) as number) > 100_000)) return `${k} invalid`;
  }
  return null;
}
export const isRiskyPcAction = (p: Record<string, unknown>): boolean =>
  RISKY_RE.test(`${String(p.element_name ?? "")} ${String(p.selector ?? "")}`);

/** Mark-pattern outcome honesty (clean-room): done only when the
 *  desktop read the result back from the OS (verified:true);
 *  dispatched-but-unread = unverified, never spoken as success. */
export type PcOutcomeKind = "done" | "unverified" | "failed";
export function classifyPcOutcome(result: PcResult): PcOutcomeKind {
  if (!result.ok) return "failed";
  const o = result.output as Record<string, unknown> | undefined;
  return o?.verified === true ? "done" : "unverified";
}
/** Truncation-safe: slicing JSON mid-string must never throw. */
export function truncateOutput(output: unknown): unknown {
  let text: string;
  try { text = JSON.stringify(output) ?? "null"; } catch { return { truncated: true, preview: "[unserializable output]" }; }
  if (text.length <= 32_768) { try { return JSON.parse(text); } catch { return { truncated: true, preview: text.slice(0, 500) }; } }
  return { truncated: true, preview: text.slice(0, 32_768) };
}
interface Entry { command: PcCommand; expires: number; claimed: boolean; done: boolean;
  waiters: Array<(r: PcResult | null) => void> }

export class PcCommandBus {
  #entries = new Map<string, Entry>(); #now: () => number; #lastPoll = 0;
  constructor(now: () => number = Date.now) { this.#now = now; }
  get desktopSeenRecently(): boolean { return this.#now() - this.#lastPoll < 15_000; }
  async enqueueAndWait(toolId: string, params: Record<string, unknown>, waitMs = 45_000):
    Promise<{ kind: "result"; result: PcResult } | { kind: "timeout" } | { kind: "queue_full" }> {
    this.#prune();
    if (this.#entries.size >= 20) return { kind: "queue_full" };
    const now = this.#now();
    const command: PcCommand = { command_id: randomUUID(), tool_id: toolId,
      params: normalizePcParams(params, toolId),
      queued_at: new Date(now).toISOString(), expires_at: new Date(now + 60_000).toISOString() };
    const entry: Entry = { command, expires: now + 60_000, claimed: false, done: false, waiters: [] };
    this.#entries.set(command.command_id, entry);
    const result = await new Promise<PcResult | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), waitMs); timer.unref?.();
      entry.waiters.push((r) => { clearTimeout(timer); resolve(r); });
    });
    return result ? { kind: "result", result } : { kind: "timeout" };
  }
  poll(): PcCommand[] {
    this.#lastPoll = this.#now(); this.#prune();
    const out: PcCommand[] = [];
    for (const e of this.#entries.values()) {
      if (!e.claimed && !e.done && out.length < 1) { e.claimed = true; out.push(e.command); }
    }
    return out;
  }
  submitResult(id: string, result: PcResult): boolean {
    const e = this.#entries.get(id);
    if (!e || e.done || !e.claimed) return false;
    e.done = true;
    const safe: PcResult = { ok: !!result.ok,
      ...(result.output !== undefined ? { output: truncateOutput(result.output) } : {}),
      ...(result.error ? { error: String(result.error).slice(0, 500) } : {}) };
    for (const w of e.waiters.splice(0)) w(safe);
    this.#entries.delete(id);
    return true;
  }
  #prune(): void {
    const now = this.#now();
    for (const [id, e] of this.#entries) {
      if (!e.done && e.expires < now) {
        e.done = true;
        for (const w of e.waiters.splice(0)) w(null);
        this.#entries.delete(id);
      }
    }
  }
}
