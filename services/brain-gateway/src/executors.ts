/**
 * Mock tool executors (Phase 1.3). Real connectors (Kella / WP panel /
 * mailmon / VPS daemon) arrive in Phases 1.4-1.5. Until then every tool
 * executes as an explicitly labelled mock so the full gate + approval
 * flow can be exercised end to end without touching production.
 */
import type { ActionContract } from "@guardko/contracts";
import type { ToolExecutor } from "./kellaGate.js";

export interface MockToolResult {
  readonly mock: true;
  readonly tool_id: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly message: string;
}

export const mockExecutor: ToolExecutor<MockToolResult> = (action: ActionContract) => ({
  mock: true,
  tool_id: action.tool_id,
  params: { ...action.params },
  message: "mock result: real connector not implemented until Phase 1.5",
});
