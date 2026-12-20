/**
 * Brain Gateway (Phase 1.8): Kella Policy Gate + HTTP/WebSocket API,
 * event bus, character state, offline brief queue, synced chat, and
 * product connectors. Every tool execution goes through
 * KellaGate.execute(); the connector registry runs only on gate ALLOW.
 */
import { V1_TOOLS } from "@guardko/contracts";

export const BRAIN_GATEWAY = Object.freeze({
  phase: "1.8",
  status: "brain-gateway-api",
  toolCount: V1_TOOLS.length,
});

export { KellaGate, type ApprovalRequestResult, type GateResult, type ToolExecutor } from "./kellaGate.js";
export {
  AUDIT_TAIL_MAX_BYTES,
  CompositeAuditLog,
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
export { gatewayFromEnv, type EnvBrainGateway } from "./server.js";
export { EventBus, type BusMessage } from "./eventBus.js";
export {
  BrainState,
  MAX_BRIEF_ENTRIES,
  MAX_CHAT_MESSAGES,
  MAX_PENDING_APPROVALS,
  PENDING_APPROVAL_TTL_MS,
  type AddPendingApprovalResult,
  type ChatMessage,
  type StateRemoteSink,
  type PendingApprovalRecord,
} from "./state.js";
export {
  AuthFailureRateLimiter,
  DEFAULT_AUTH_MAX_FAILURES,
  DEFAULT_AUTH_WINDOW_MS,
  type AuthRateLimitOptions,
} from "./authRateLimit.js";
export { mockExecutor, type MockToolResult } from "./executors.js";
export {
  CONNECTOR_ENDPOINTS,
  ConnectorRegistry,
  connectorRegistryFromEnv,
  isPrivateOrNonPublicHost,
  mockFixture,
  validateConnectorBaseUrl,
  type ConnectorRegistryOptions,
  type ConnectorResult,
  type ProductConnectorConfig,
  type VpsCommandQueue,
  type VpsQueuedCommand,
} from "./connectors.js";
export {
  ConnectorHttpClient,
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  type FetchImpl,
  type HttpClientOptions,
  type HttpRequestSpec,
  type HttpResult,
} from "./httpClient.js";
export { MIN_REDACT_VALUE_LENGTH, redactSensitive } from "./redact.js";
export {
  EscalationService,
  DEFAULT_ACK_TIMEOUT_MS,
  DEFAULT_DESKTOP_OFFLINE_AFTER_MS,
  DEFAULT_MOBILE_WINDOW_MS,
  type EscalationOptions,
  type MobileAction,
  type PresenceStatus,
} from "./escalation.js";
export {
  MockWhatsAppDispatcher,
  WhatsAppCloudDispatcher,
  whatsappFromEnv,
  type WhatsAppAlert,
  type WhatsAppConfig,
  type WhatsAppDispatcher,
  type WhatsAppSendResult,
} from "./whatsapp.js";
export {
  ChatRateLimiter,
  DEFAULT_CHAT_GLOBAL_RATE_LIMIT_PER_MINUTE,
  DEFAULT_CHAT_RATE_LIMIT_PER_MINUTE,
  type ChatRateLimitDecision,
  type ChatRateLimiterOptions,
} from "./chatHttp.js";
export {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_GEMINI_DEADLINE_MS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  GeminiLlmRouter,
  LLM_STUB_REPLY,
  MAX_FUNCTION_RESPONSES_PER_ROUND,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_CALLS_TOTAL,
  MAX_TOOL_ROUNDS,
  geminiFunctionDeclarations,
  geminiLlmFromEnv,
  historyToContents,
  type GeminiLlmOptions,
  type LlmReply,
  type LlmToolCallRecord,
  type LlmToolExecutor,
} from "./llmGemini.js";
export {
  RESTART_TOOL_ID, VPS_AGENT_CAP, VPS_COMMAND_QUEUE_CAP, VPS_COMMAND_TTL_MS,
  VPS_POLL_MAX_COMMANDS, VPS_POLL_RATE_PER_MINUTE, VPS_RESULT_GRACE_MS,
  VPS_RESULT_OUTPUT_CAP_BYTES, VPS_WAITER_CAP_GLOBAL, VPS_WAITER_CAP_PER_ENTRY,
  VpsCommandBus,
  type VpsCommandBusOptions, type VpsCommandResult, type VpsWaitOutcome,
} from "./vpsCommands.js";
export {
  DEFAULT_SUPABASE_TIMEOUT_MS,
  SupabaseStore,
  supabaseFromEnv,
  validateSupabaseUrl,
  type SupabaseFetchImpl,
  type SupabaseStoreOptions,
} from "./supabaseStore.js";
export { createCorsPolicy, corsOriginsFromEnv, validateCorsOrigin, type CorsPolicy } from "./cors.js";
export {
  isAllowlistedVpsService, VPS_SERVICE_ALLOWLIST, VPS_SERVICE_TOOLS, vpsServiceDenial,
} from "./vpsAllowlist.js";
