/**
 * Brain Gateway (Phase 1.3): Kella Policy Gate + HTTP/WebSocket API,
 * event bus, character state, offline brief queue, synced chat.
 * Every tool execution still goes through KellaGate.execute() with the
 * labelled mock executor until real connectors land in Phase 1.5.
 */
import { V1_TOOLS } from "@guardko/contracts";

export const BRAIN_GATEWAY = Object.freeze({
  phase: "1.3",
  status: "brain-gateway-api",
  toolCount: V1_TOOLS.length,
});

export { KellaGate, type ApprovalRequestResult, type GateResult, type ToolExecutor } from "./kellaGate.js";
export {
  AUDIT_TAIL_MAX_BYTES,
  FileAuditLog,
  InMemoryAuditLog,
  type AuditEntry,
  type AuditLog,
  type GateDecisionKind,
} from "./auditLog.js";
export { APPROVAL_TOKEN_TTL_MS } from "./approvalTokens.js";
export { sanitizeParams, type SanitizeResult } from "./sanitize.js";
export {
  createBrainGateway,
  type BrainGateway,
  type BrainGatewayOptions,
} from "./httpServer.js";
export { gatewayFromEnv } from "./server.js";
export { EventBus, type BusMessage } from "./eventBus.js";
export {
  BrainState,
  MAX_BRIEF_ENTRIES,
  MAX_CHAT_MESSAGES,
  MAX_PENDING_APPROVALS,
  PENDING_APPROVAL_TTL_MS,
  type AddPendingApprovalResult,
  type ChatMessage,
  type PendingApprovalRecord,
} from "./state.js";
export {
  AuthFailureRateLimiter,
  DEFAULT_AUTH_MAX_FAILURES,
  DEFAULT_AUTH_WINDOW_MS,
  type AuthRateLimitOptions,
} from "./authRateLimit.js";
export { mockExecutor, type MockToolResult } from "./executors.js";
