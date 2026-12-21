/**
 * Runtime validation for the uniform contracts.
 * Schema-level only: this is NOT the Kella Policy Gate (Phase 1.2).
 * It guarantees shape, known tools, strictly-typed required params (unknown
 * param keys rejected), that a caller cannot downgrade a tool's locked risk
 * tier, and that CONFIRMED actions carry an approval_token.
 *
 * Deferred by design (NOT enforcement yet):
 * - approval_token signing/expiry/single-use is Phase 1.2; here any
 *   non-empty string passes.
 * - the VPS service allowlist is Phase 1.4; here `service` is only checked
 *   as a non-empty string.
 *
 * On success a defensive copy is returned, never the caller's object, so
 * mutating the input after validation cannot change the validated value.
 * String values in the copy are trimmed, so the validated value is
 * canonical (no padded params or approval_token reaching Phase 1.2).
 */
import {
  CHARACTER_MOODS,
  CONNECTOR_MODES,
  type ActionContract,
  type CharacterSyncContract,
  type ConnectorMode,
  type ConnectorModeSummary,
  type EventContract,
  type EventSeverity,
  type OfflineBriefEntry,
  type PendingApproval,
} from "./contracts.js";
import { getTool, isToolId, type RiskTier, type ToolDefinition } from "./tools.js";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Event summary cap (Batch C): longer summaries are rejected, not
 *  silently truncated, so ingest callers fix their payload. BrainState
 *  also truncates defensively for direct (non-contract) callers. */
export const MAX_EVENT_SUMMARY_CHARS = 500;

const RISK_TIERS: readonly RiskTier[] = ["SILENT", "LOGGED", "CONFIRMED", "BLOCKED"];
const SEVERITIES: readonly EventSeverity[] = ["info", "warn", "critical"];
const WP_OPERATIONS: readonly string[] = ["backup", "update"];
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Canonical form for validated strings: padding never survives. */
function trimmed(value: unknown): string {
  return (value as string).trim();
}

function trimStringRecord(params: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [key, trimmed(value)]),
  );
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 60) return false;
  // Reject impossible dates (e.g. Feb 30) that Date.parse would roll over.
  const roundTrip = new Date(Date.UTC(y, m - 1, d));
  return (
    roundTrip.getUTCFullYear() === y &&
    roundTrip.getUTCMonth() === m - 1 &&
    roundTrip.getUTCDate() === d &&
    !Number.isNaN(Date.parse(value))
  );
}

function rejectUnknownKeys(
  input: Record<string, unknown>,
  allowed: readonly string[],
  errors: string[],
  prefix = "",
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) errors.push(`unknown field: ${prefix}${key}`);
  }
}

/**
 * Params are exactly the tool's requiredParams: no unknown keys, every
 * required param present as a non-empty (trimmed) string. Phase 1.1 tools
 * take string params only; richer types can be added per tool later.
 */
function validateToolParams(
  tool: ToolDefinition,
  params: Record<string, unknown>,
  errors: string[],
  path: string,
): void {
  rejectUnknownKeys(params, [...tool.requiredParams, ...(tool.optionalParams ?? [])], errors, `${path}.`);
  for (const param of tool.optionalParams ?? []) { const v=params[param]; if (v!==undefined && !isNonEmptyString(v)) errors.push(`${path}.${param} must be a non-empty string`); }
  for (const param of tool.requiredParams) {
    const value = params[param];
    if (value === undefined) {
      errors.push(`missing required param: ${param}`);
    } else if (!isNonEmptyString(value)) {
      errors.push(`${path}.${param} must be a non-empty string`);
    }
  }
  if (
    tool.id === "wp.backup_or_update_site" &&
    isNonEmptyString(params.operation) &&
    !WP_OPERATIONS.includes(params.operation.trim())
  ) {
    errors.push(`${path}.operation must be one of: backup, update`);
  }
}

export function validateActionContract(input: unknown): ValidationResult<ActionContract> {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["action must be an object"] };
  rejectUnknownKeys(input, ["tool_id", "risk_tier", "params", "approval_token"], errors);

  // Snapshot fields once; accumulate every independent error in one pass,
  // even when tool_id is unknown (tier-match/param checks need a known tool).
  const toolId = input.tool_id;
  const riskTier = input.risk_tier;
  const params = input.params;
  const approvalToken = input.approval_token;

  const tool = isToolId(toolId) ? getTool(toolId) : undefined;
  if (!tool) errors.push(`unknown tool_id: ${String(toolId)}`);

  if (typeof riskTier !== "string" || !RISK_TIERS.includes(riskTier as RiskTier)) {
    errors.push(`invalid risk_tier: ${String(riskTier)}`);
  } else if (tool && riskTier !== tool.risk) {
    // Locked tier: e.g. kella.block_ip can never be submitted as SILENT.
    errors.push(
      `risk_tier ${riskTier} does not match locked tier ${tool.risk} for ${tool.id}`,
    );
  }

  if (!isRecord(params)) {
    errors.push("params must be an object");
  } else if (tool) {
    validateToolParams(tool, params, errors, "params");
  }

  if (tool?.risk === "CONFIRMED" && !isNonEmptyString(approvalToken)) {
    errors.push(`approval_token is required for CONFIRMED tool ${tool.id}`);
  } else if (approvalToken !== undefined && !isNonEmptyString(approvalToken)) {
    errors.push("approval_token must be a non-empty string when present");
  }

  if (errors.length > 0 || !tool) return { ok: false, errors };
  return {
    ok: true,
    value: {
      tool_id: tool.id,
      risk_tier: tool.risk,
      params: trimStringRecord(params as Record<string, unknown>),
      ...(approvalToken !== undefined ? { approval_token: trimmed(approvalToken) } : {}),
    },
  };
}

export function validateEventContract(input: unknown): ValidationResult<EventContract> {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["event must be an object"] };
  rejectUnknownKeys(
    input,
    ["source", "severity", "summary", "suggested_tool_id", "suggested_params"],
    errors,
  );

  if (!isNonEmptyString(input.source)) errors.push("source must be a non-empty string");
  if (!isNonEmptyString(input.summary)) {
    errors.push("summary must be a non-empty string");
  } else if (input.summary.trim().length > MAX_EVENT_SUMMARY_CHARS) {
    errors.push(`summary must be at most ${MAX_EVENT_SUMMARY_CHARS} characters`);
  }
  if (
    typeof input.severity !== "string" ||
    !SEVERITIES.includes(input.severity as EventSeverity)
  ) {
    errors.push(`invalid severity: ${String(input.severity)}`);
  }

  let suggestedTool: ToolDefinition | undefined;
  if (input.suggested_tool_id !== undefined) {
    if (!isToolId(input.suggested_tool_id)) {
      errors.push(`unknown suggested_tool_id: ${String(input.suggested_tool_id)}`);
    } else {
      suggestedTool = getTool(input.suggested_tool_id);
    }
  }
  if (input.suggested_params !== undefined) {
    if (input.suggested_tool_id === undefined) {
      errors.push("suggested_params requires suggested_tool_id");
    } else if (!isRecord(input.suggested_params)) {
      errors.push("suggested_params must be an object when present");
    } else if (suggestedTool) {
      validateToolParams(suggestedTool, input.suggested_params, errors, "suggested_params");
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      source: trimmed(input.source),
      severity: input.severity as EventSeverity,
      summary: trimmed(input.summary),
      ...(suggestedTool ? { suggested_tool_id: suggestedTool.id } : {}),
      ...(input.suggested_params !== undefined
        ? { suggested_params: trimStringRecord(input.suggested_params as Record<string, unknown>) }
        : {}),
    },
  };
}

export function validateCharacterSyncContract(
  input: unknown,
): ValidationResult<CharacterSyncContract> {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["character sync must be an object"] };
  rejectUnknownKeys(
    input,
    ["mood", "bubble_text", "pending_approvals", "offline_brief", "connectors"],
    errors,
  );

  if (
    typeof input.mood !== "string" ||
    !CHARACTER_MOODS.includes(input.mood as (typeof CHARACTER_MOODS)[number])
  ) {
    errors.push(`invalid mood: ${String(input.mood)}`);
  }
  if (typeof input.bubble_text !== "string") errors.push("bubble_text must be a string");

  const pendingApprovals: PendingApproval[] = [];
  if (!Array.isArray(input.pending_approvals)) {
    errors.push("pending_approvals must be an array");
  } else {
    input.pending_approvals.forEach((item, index) => {
      const at = `pending_approvals[${index}]`;
      if (!isRecord(item)) {
        errors.push(`${at} must be an object`);
        return;
      }
      rejectUnknownKeys(item, ["id", "tool_id", "summary", "expires_at"], errors, `${at}.`);
      if (!isNonEmptyString(item.id)) errors.push(`${at}.id is required`);
      if (!isToolId(item.tool_id)) {
        errors.push(`${at}.tool_id is unknown: ${String(item.tool_id)}`);
      } else if (getTool(item.tool_id)?.risk !== "CONFIRMED") {
        // Only CONFIRMED tools ever wait for human approval.
        errors.push(`${at}.tool_id must be a CONFIRMED tool: ${item.tool_id}`);
      }
      if (!isNonEmptyString(item.summary)) errors.push(`${at}.summary is required`);
      if (!isIsoTimestamp(item.expires_at)) {
        errors.push(`${at}.expires_at must be a valid ISO-8601 timestamp`);
      }
      pendingApprovals.push({
        id: isNonEmptyString(item.id) ? item.id.trim() : (item.id as string),
        tool_id: item.tool_id as PendingApproval["tool_id"],
        summary: isNonEmptyString(item.summary) ? item.summary.trim() : (item.summary as string),
        expires_at: item.expires_at as string,
      });
    });
  }

  const offlineBrief: OfflineBriefEntry[] = [];
  if (!Array.isArray(input.offline_brief)) {
    errors.push("offline_brief must be an array");
  } else {
    input.offline_brief.forEach((item, index) => {
      const at = `offline_brief[${index}]`;
      if (!isRecord(item)) {
        errors.push(`${at} must be an object`);
        return;
      }
      rejectUnknownKeys(item, ["severity", "summary", "created_at"], errors, `${at}.`);
      if (
        typeof item.severity !== "string" ||
        !SEVERITIES.includes(item.severity as EventSeverity)
      ) {
        errors.push(`${at}.severity is invalid: ${String(item.severity)}`);
      }
      if (!isNonEmptyString(item.summary)) errors.push(`${at}.summary is required`);
      if (!isIsoTimestamp(item.created_at)) {
        errors.push(`${at}.created_at must be a valid ISO-8601 timestamp`);
      }
      offlineBrief.push({
        severity: item.severity as EventSeverity,
        summary: isNonEmptyString(item.summary) ? item.summary.trim() : (item.summary as string),
        created_at: item.created_at as string,
      });
    });
  }

  let connectors: ConnectorModeSummary | undefined;
  if (input.connectors !== undefined) {
    if (!isRecord(input.connectors)) {
      errors.push("connectors must be an object");
    } else {
      rejectUnknownKeys(
        input.connectors,
        ["kella", "wp", "mailmon", "vps", "aggregate"],
        errors,
        "connectors.",
      );
      const mode = (key: string): ConnectorMode => {
        const value = (input.connectors as Record<string, unknown>)[key];
        if (typeof value !== "string" ||
            !CONNECTOR_MODES.includes(value as ConnectorMode)) {
          errors.push(`connectors.${key} is invalid: ${String(value)}`);
          return "not_configured";
        }
        return value as ConnectorMode;
      };
      const aggregate = input.connectors.aggregate;
      if (aggregate !== "live" && aggregate !== "mock" &&
          aggregate !== "not_configured") {
        errors.push(`connectors.aggregate is invalid: ${String(aggregate)}`);
      }
      connectors = {
        kella: mode("kella"),
        wp: mode("wp"),
        mailmon: mode("mailmon"),
        vps: mode("vps"),
        aggregate: aggregate as ConnectorModeSummary["aggregate"],
      };
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      mood: input.mood as CharacterSyncContract["mood"],
      bubble_text: trimmed(input.bubble_text),
      pending_approvals: pendingApprovals,
      offline_brief: offlineBrief,
      ...(connectors ? { connectors } : {}),
    },
  };
}
