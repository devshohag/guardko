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
 */
import {
  CHARACTER_MOODS,
  type ActionContract,
  type CharacterSyncContract,
  type EventContract,
  type EventSeverity,
  type OfflineBriefEntry,
  type PendingApproval,
} from "./contracts.js";
import { getTool, isToolId, type RiskTier, type ToolDefinition } from "./tools.js";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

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
  rejectUnknownKeys(params, tool.requiredParams, errors, `${path}.`);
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
    !WP_OPERATIONS.includes(params.operation)
  ) {
    errors.push(`${path}.operation must be one of: backup, update`);
  }
}

export function validateActionContract(input: unknown): ValidationResult<ActionContract> {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["action must be an object"] };
  rejectUnknownKeys(input, ["tool_id", "risk_tier", "params", "approval_token"], errors);

  if (!isToolId(input.tool_id)) {
    errors.push(`unknown tool_id: ${String(input.tool_id)}`);
    return { ok: false, errors };
  }
  const tool = getTool(input.tool_id);
  if (!tool) return { ok: false, errors: [`unknown tool_id: ${input.tool_id}`] };

  if (
    typeof input.risk_tier !== "string" ||
    !RISK_TIERS.includes(input.risk_tier as RiskTier)
  ) {
    errors.push(`invalid risk_tier: ${String(input.risk_tier)}`);
  } else if (input.risk_tier !== tool.risk) {
    // Locked tier: e.g. kella.block_ip can never be submitted as SILENT.
    errors.push(
      `risk_tier ${input.risk_tier} does not match locked tier ${tool.risk} for ${tool.id}`,
    );
  }

  if (!isRecord(input.params)) {
    errors.push("params must be an object");
  } else {
    validateToolParams(tool, input.params, errors, "params");
  }

  if (tool.risk === "CONFIRMED" && !isNonEmptyString(input.approval_token)) {
    errors.push(`approval_token is required for CONFIRMED tool ${tool.id}`);
  }
  if (input.approval_token !== undefined && !isNonEmptyString(input.approval_token)) {
    errors.push("approval_token must be a non-empty string when present");
  }

  if (errors.length > 0) return { ok: false, errors };
  const params = input.params as Record<string, string>;
  return {
    ok: true,
    value: {
      tool_id: tool.id,
      risk_tier: tool.risk,
      params: { ...params },
      ...(input.approval_token !== undefined
        ? { approval_token: input.approval_token as string }
        : {}),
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
  if (!isNonEmptyString(input.summary)) errors.push("summary must be a non-empty string");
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
      source: input.source as string,
      severity: input.severity as EventSeverity,
      summary: input.summary as string,
      ...(suggestedTool ? { suggested_tool_id: suggestedTool.id } : {}),
      ...(input.suggested_params !== undefined
        ? { suggested_params: { ...(input.suggested_params as Record<string, string>) } }
        : {}),
    },
  };
}

export function validateCharacterSyncContract(
  input: unknown,
): ValidationResult<CharacterSyncContract> {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["character sync must be an object"] };
  rejectUnknownKeys(input, ["mood", "bubble_text", "pending_approvals", "offline_brief"], errors);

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
        id: item.id as string,
        tool_id: item.tool_id as PendingApproval["tool_id"],
        summary: item.summary as string,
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
        summary: item.summary as string,
        created_at: item.created_at as string,
      });
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      mood: input.mood as CharacterSyncContract["mood"],
      bubble_text: input.bubble_text as string,
      pending_approvals: pendingApprovals,
      offline_brief: offlineBrief,
    },
  };
}
