/**
 * Uniform contracts (GUARDKO_SPEC.md section 6).
 * Field names are snake_case on the wire exactly as locked in the spec.
 */
import type { RiskTier, ToolId } from "./tools.js";

/** Action Contract: { tool_id, risk_tier, params, approval_token? } */
export interface ActionContract {
  readonly tool_id: ToolId;
  readonly risk_tier: RiskTier;
  readonly params: Readonly<Record<string, unknown>>;
  /** Required for CONFIRMED tools; single-use, 60-second token issued by the gate (Phase 1.2). */
  readonly approval_token?: string;
}

export type EventSeverity = "info" | "warn" | "critical";

/** Event Contract: { source, severity, summary, suggested_tool_id?, suggested_params? } */
export interface EventContract {
  readonly source: string;
  readonly severity: EventSeverity;
  readonly summary: string;
  readonly suggested_tool_id?: ToolId;
  readonly suggested_params?: Readonly<Record<string, unknown>>;
}

/** The 5 locked Guardian Fox states (spec section 2), lowercase on the wire. */
export type CharacterMood = "idle" | "listening" | "working" | "asking" | "alert";

export const CHARACTER_MOODS: readonly CharacterMood[] = Object.freeze([
  "idle",
  "listening",
  "working",
  "asking",
  "alert",
]);

export interface PendingApproval {
  readonly id: string;
  readonly tool_id: ToolId;
  readonly summary: string;
  /** ISO-8601 expiry of the 60-second confirmation window. */
  readonly expires_at: string;
}

export interface OfflineBriefEntry {
  readonly severity: EventSeverity;
  readonly summary: string;
  /** ISO-8601 timestamp of when the event happened while the client was offline. */
  readonly created_at: string;
}

/** Character Sync Contract: { mood, bubble_text, pending_approvals[], offline_brief[] } */
export interface CharacterSyncContract {
  readonly mood: CharacterMood;
  readonly bubble_text: string;
  readonly pending_approvals: readonly PendingApproval[];
  readonly offline_brief: readonly OfflineBriefEntry[];
}
