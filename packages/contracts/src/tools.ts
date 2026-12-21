/**
 * Locked V1 tool catalog (GUARDKO_SPEC.md section 5).
 * Exactly 12 tools: Kella 3, WP/Manage Panel 3, Email Monitoring 3, VPS Daemon 3.
 * Risk tiers come from the spec; a caller can never downgrade a tool's tier
 * (enforced at contract-validation level in validate.ts, full policy gate is Phase 1.2).
 */

export type RiskTier = "SILENT" | "LOGGED" | "CONFIRMED" | "BLOCKED";

/** Tools themselves are never BLOCKED; BLOCKED is a gate verdict for unknown/dangerous actions. */
export type ToolRisk = Exclude<RiskTier, "BLOCKED">;

export type ToolSource = "kella" | "wp" | "mailmon" | "vps" | "mail" | "jobs" | "assistant" | "pc";

export type ToolId =
  | "kella.get_active_threats"
  | "kella.audit_log_summary"
  | "kella.block_ip"
  | "wp.site_health_check"
  | "wp.clear_cache"
  | "wp.backup_or_update_site"
  | "mailmon.check_blacklist_dns"
  | "mailmon.mail_queue_status"
  | "mailmon.pause_sending"
  | "vps.metrics"
  | "vps.tail_service_logs"
  | "vps.restart_allowlisted_service"
  | "mail.search" | "mail.read" | "mail.send" | "mail.reply_check"
  | "jobs.search" | "assistant.daily_report" | "cv.profile" | "jobs.apply" | "jobs.applications" | "profile.get" | "jobs.apply_assist"
  | "pc.read" | "pc.action";

export interface ToolDefinition {
  readonly id: ToolId;
  readonly source: ToolSource;
  readonly risk: ToolRisk;
  readonly requiredParams: readonly string[];
  readonly optionalParams?: readonly string[];
  readonly description: string;
}

const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  // Kella (3)
  {
    id: "kella.get_active_threats",
    source: "kella",
    risk: "SILENT",
    requiredParams: [],
    description: "Read active security threats.",
  },
  {
    id: "kella.audit_log_summary",
    source: "kella",
    risk: "SILENT",
    requiredParams: [],
    description: "Read a summary of the Kella audit log.",
  },
  {
    id: "kella.block_ip",
    source: "kella",
    risk: "CONFIRMED",
    requiredParams: ["ip"],
    description: "Block an IP address. High impact: human confirmation required.",
  },
  // WP / Manage Panel (3)
  {
    id: "wp.site_health_check",
    source: "wp",
    risk: "SILENT",
    requiredParams: ["site_id"],
    description: "Read health status for one managed site.",
  },
  {
    id: "wp.clear_cache",
    source: "wp",
    risk: "LOGGED",
    requiredParams: ["site_id"],
    description: "Clear cache for one managed site. Safe reversible write, audit-logged.",
  },
  {
    id: "wp.backup_or_update_site",
    source: "wp",
    risk: "CONFIRMED",
    requiredParams: ["site_id", "operation"],
    description: "Back up or update one managed site (operation: backup | update).",
  },
  // Email Monitoring (3)
  {
    id: "mailmon.check_blacklist_dns",
    source: "mailmon",
    risk: "SILENT",
    requiredParams: ["domain"],
    description: "Check blacklist/DNS status for a sending domain.",
  },
  {
    id: "mailmon.mail_queue_status",
    source: "mailmon",
    risk: "SILENT",
    requiredParams: [],
    description: "Read mail queue status.",
  },
  {
    id: "mailmon.pause_sending",
    source: "mailmon",
    risk: "CONFIRMED",
    requiredParams: ["domain"],
    description: "Pause sending for a domain. High impact: human confirmation required.",
  },
  // Linux VPS Daemon (3)
  {
    id: "vps.metrics",
    source: "vps",
    risk: "SILENT",
    requiredParams: [],
    description: "Read CPU/RAM/disk metrics from the VPS daemon.",
  },
  {
    id: "vps.tail_service_logs",
    source: "vps",
    risk: "SILENT",
    requiredParams: ["service"],
    description: "Tail logs of an allowlisted systemd service (allowlist enforced in Phase 1.4).",
  },
  {
    id: "vps.restart_allowlisted_service",
    source: "vps",
    risk: "CONFIRMED",
    requiredParams: ["service"],
    description: "Restart an allowlisted systemd service. Human confirmation required.",
  },
];

/**
 * Deep-frozen catalog: the array, every tool object, and every requiredParams
 * array are frozen, so in-process code cannot mutate a locked risk tier
 * (e.g. downgrade kella.block_ip to SILENT) or widen requiredParams.
 */
export const V1_TOOLS: readonly ToolDefinition[] = Object.freeze(
  TOOL_DEFINITIONS.map((tool) =>
    Object.freeze({
      ...tool,
      requiredParams: Object.freeze([...tool.requiredParams]),
    }),
  ),
);


/** Phase 2 personal-assistant tools (owner scope expansion 2026-12-21). */
const PHASE2_DEFINITIONS: readonly ToolDefinition[] = [
  { id:"mail.search", source:"mail", risk:"SILENT", requiredParams:["query"], optionalParams:["limit"], description:"Search the owner's mailbox (IMAP) for messages matching a query." },
  { id:"mail.read", source:"mail", risk:"SILENT", requiredParams:["message_id"], description:"Read one mailbox message by id from mail.search." },
  { id:"mail.send", source:"mail", risk:"CONFIRMED", requiredParams:["to","subject","body"], description:"Send an email on the owner's behalf. Human confirmation required." },
  { id:"mail.reply_check", source:"mail", risk:"SILENT", requiredParams:[], optionalParams:["since_days"], description:"Check recent inbox replies/unread mail and summarize." },
  { id:"jobs.search", source:"jobs", risk:"SILENT", requiredParams:["query"], optionalParams:["location","note_folder"], description:"Find relevant public job listings (tech-filtered, e.g. .NET only for .NET query), numbered shortlist note saved to note_folder if given (no LinkedIn login/scraping) and make a note." },
  { id:"assistant.daily_report", source:"assistant", risk:"SILENT", requiredParams:[], optionalParams:["query"], description:"Daily report: mail replies + relevant jobs + security summary." },
  { id:"cv.profile", source:"assistant", risk:"SILENT", requiredParams:[], description:"Read the owner's parsed CV skill profile (upload via POST /v1/cv)." },
  { id:"jobs.apply", source:"jobs", risk:"CONFIRMED", requiredParams:["to","job_title","company","subject","body"], optionalParams:["job_url"], description:"Apply to ONE job the owner approved: send the explicit subject/body draft (shown to owner before Confirm) with CV attached. Human confirmation required; never auto-apply." },
  { id:"jobs.applications", source:"jobs", risk:"SILENT", requiredParams:[], description:"List sent job applications and reply status." },
  { id:"profile.get", source:"assistant", risk:"SILENT", requiredParams:[], description:"Read preset applicant profile (name/email/phone/skills/links; never credentials)." },
  { id:"jobs.apply_assist", source:"jobs", risk:"CONFIRMED", requiredParams:["job_title","company","site"], optionalParams:["job_url"], description:"Prepare a ready-to-submit application pack from preset profile + CV for LinkedIn/BDJobs-like sites. Owner confirms per apply; owner submits himself (no login automation, no CAPTCHA bypass)." },
];
export const PHASE2_TOOLS: readonly ToolDefinition[] = Object.freeze(
  PHASE2_DEFINITIONS.map((t)=>Object.freeze({...t,requiredParams:Object.freeze([...t.requiredParams]),optionalParams:Object.freeze([...(t.optionalParams??[])])})),
);
/** Step 4 PC/browser tools (Mikuda-pattern typed actions). */
const PC_DEFINITIONS: readonly ToolDefinition[] = [
  { id:"pc.read", source:"pc", risk:"SILENT", requiredParams:[], optionalParams:["mode","url","selector","read_query","folder"], description:"Read current isolated-browser page (or full-PC foreground title when mode=full_pc and user opted in). read_query=downloads_first_pdf (full_pc) returns only the newest Downloads PDF name/size — no file content. read_query=git_status (full_pc, folder=D:\\path) returns git branch + changed file names only. Secret fields never read." },
  { id:"pc.action", source:"pc", risk:"CONFIRMED", requiredParams:["action"], optionalParams:["mode","url","selector","element_name","element_role","placeholder","text","key","x","y","delta_y","app","folder","filename","commit_message","remote_url","branch"], description:"ONE typed PC/browser action (navigate/click/fill/type/key/scroll/open_app/upload_cv_downloads/git_init/git_add/git_commit/git_push/create_folder/open_folder/write_note/trash_file/undo_file) in isolated browser (default) or full-PC mode (user opt-in in desktop settings). open_app (full_pc only, app=edge|chrome|firefox|notepad|calculator|explorer|vscode|word|excel|powerpoint, optional url for browsers) opens that app on the user's PC. upload_cv_downloads (full_pc only, element_name=exact PDF filename from pc.read downloads_first_pdf) uploads that Downloads PDF as the CV after Confirm. git_* (full_pc only, folder=absolute Windows path): git_init, git_add (all, refuses .env/secret files), git_commit (commit_message), git_push (optional remote_url https, branch; credentials only via the user git credential manager, never tokens). create_folder (full_pc only, folder=absolute Windows path to create, e.g. D:\\test) creates that folder automatically (no Confirm); existing folder reported, never overwrites a file. No shell/arbitrary git args. open_folder (folder) opens Explorer there; write_note (folder+filename .md/.txt+text) saves a new note file, never overwrites, readback-verified. Semantic click/fill: element_role+element_name (accessible name) or placeholder before selector/coordinates. trash_file moves to .guardko-trash (never hard delete, Confirm); undo_file restores latest trash. create_folder/open_app/open_folder/write_note/undo_file auto-execute (LOGGED); confirmation required for other actions (send/apply/push/delete/payment class); secret fields blocked." },
];
export const PC_TOOLS: readonly ToolDefinition[] = Object.freeze(
  PC_DEFINITIONS.map((t)=>Object.freeze({...t,requiredParams:Object.freeze([...t.requiredParams]),optionalParams:Object.freeze([...(t.optionalParams??[])])})),
);
export const ALL_TOOLS: readonly ToolDefinition[] = Object.freeze([...V1_TOOLS, ...PHASE2_TOOLS, ...PC_TOOLS]);

const TOOL_BY_ID: ReadonlyMap<string, ToolDefinition> = new Map(
  ALL_TOOLS.map((tool) => [tool.id, tool]),
);

export function isToolId(value: unknown): value is ToolId {
  return typeof value === "string" && TOOL_BY_ID.has(value);
}

export function getTool(id: string): ToolDefinition | undefined {
  return TOOL_BY_ID.get(id);
}
