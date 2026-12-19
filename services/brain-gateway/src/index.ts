/**
 * Brain Gateway (Phase 1.2): Kella Policy Gate + audit log.
 * The HTTP/WebSocket API and event bus arrive in Phase 1.3; no server
 * runs yet and no tool executes except through KellaGate.execute().
 */
import { V1_TOOLS } from "@guardko/contracts";

export const BRAIN_GATEWAY = Object.freeze({
  phase: "1.2",
  status: "kella-policy-gate",
  toolCount: V1_TOOLS.length,
});

export { KellaGate, type ApprovalRequestResult, type GateResult, type ToolExecutor } from "./kellaGate.js";
export {
  FileAuditLog,
  InMemoryAuditLog,
  type AuditEntry,
  type AuditLog,
  type GateDecisionKind,
} from "./auditLog.js";
export { APPROVAL_TOKEN_TTL_MS } from "./approvalTokens.js";
export { sanitizeParams, type SanitizeResult } from "./sanitize.js";
