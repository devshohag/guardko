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

/**
 * Per-connector operating mode, as reported by the Brain so clients
 * never claim protection they do not have. Product connectors are
 * live / mock (labelled fixtures) / not_configured (fail-closed);
 * the VPS daemon bus is polling (wired, daemon polls outbound),
 * mock, or not_connected (no bus wired).
 */
export type ConnectorMode =
  | "live"
  | "mock"
  | "not_configured"
  | "polling"
  | "not_connected";

export const CONNECTOR_MODES: readonly ConnectorMode[] = Object.freeze([
  "live",
  "mock",
  "not_configured",
  "polling",
  "not_connected",
]);

/**
 * Connector mode summary carried on character state. `aggregate` is
 * "live" only when every connector is live (VPS polling counts as
 * its live mode); any not_configured/not_connected makes it
 * "not_configured" (setup needed), otherwise any mock makes it
 * "mock". Clients must not show an all-protected status unless the
 * aggregate is "live".
 */
export interface ConnectorModeSummary {
  readonly kella: ConnectorMode;
  readonly wp: ConnectorMode;
  readonly mailmon: ConnectorMode;
  readonly vps: ConnectorMode;
  readonly aggregate: "live" | "mock" | "not_configured";
}

/** Character Sync Contract: { mood, bubble_text, pending_approvals[], offline_brief[], connectors? } */
export interface CharacterSyncContract {
  readonly mood: CharacterMood;
  readonly bubble_text: string;
  readonly pending_approvals: readonly PendingApproval[];
  readonly offline_brief: readonly OfflineBriefEntry[];
  /** Optional for older Brains; absence means modes unknown (never assume live). */
  readonly connectors?: ConnectorModeSummary;
}
