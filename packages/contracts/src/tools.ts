/**
 * Locked V1 tool catalog (GUARDKO_SPEC.md section 5).
 * Exactly 12 tools: Kella 3, WP/Manage Panel 3, Email Monitoring 3, VPS Daemon 3.
 * Risk tiers come from the spec; a caller can never downgrade a tool's tier
 * (enforced at contract-validation level in validate.ts, full policy gate is Phase 1.2).
 */

export type RiskTier = "SILENT" | "LOGGED" | "CONFIRMED" | "BLOCKED";

/** Tools themselves are never BLOCKED; BLOCKED is a gate verdict for unknown/dangerous actions. */
export type ToolRisk = Exclude<RiskTier, "BLOCKED">;

export type ToolSource = "kella" | "wp" | "mailmon" | "vps";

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
  | "vps.restart_allowlisted_service";

export interface ToolDefinition {
  readonly id: ToolId;
  readonly source: ToolSource;
  readonly risk: ToolRisk;
  readonly requiredParams: readonly string[];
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

const TOOL_BY_ID: ReadonlyMap<string, ToolDefinition> = new Map(
  V1_TOOLS.map((tool) => [tool.id, tool]),
);

export function isToolId(value: unknown): value is ToolId {
  return typeof value === "string" && TOOL_BY_ID.has(value);
}

export function getTool(id: string): ToolDefinition | undefined {
  return TOOL_BY_ID.get(id);
}
