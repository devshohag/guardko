/**
 * Labelled mock executor (Phase 1.3), kept as the default when no
 * Phase 1.5 connector registry executor is injected (tests, local dev).
 * Production wiring in server.ts injects the connector registry.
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
  message: "mock result: no connector registry injected",
});
