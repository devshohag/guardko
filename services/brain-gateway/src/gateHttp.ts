/**
 * The one execution path: KellaGate + pending-approval registration +
 * escalation. /v1/execute and LLM tool calls both go through here, so a
 * CONFIRMED call from either surface only ever creates a pending
 * approval for the human Confirm card — never auto-approves.
 */
import type { ActionContract } from "@guardko/contracts";
import type { EscalationService } from "./escalation.js";
import type { EventBus } from "./eventBus.js";
import type { GateResult, KellaGate, ToolExecutor } from "./kellaGate.js";
import type { BrainState } from "./state.js";

export interface GateHttpDeps {
  readonly gate: KellaGate;
  readonly executor: ToolExecutor<unknown>;
  readonly state: BrainState;
  readonly bus: EventBus;
  readonly escalation: EscalationService;
  readonly publishCharacter: () => void;
}

export type ExecuteViaGate = (
  action: unknown,
) => Promise<{ status: number; body: Record<string, unknown> }>;

export function createExecuteViaGate(deps: GateHttpDeps): ExecuteViaGate {
  return async (action) => {
    const result: GateResult<unknown> = await deps.gate.execute(action, deps.executor);
    deps.bus.publish("decision", { tool_id: result.tool_id, decision: result.decision });
    if (result.decision === "NEEDS_APPROVAL") {
      const pending = deps.state.addPendingApproval(action as ActionContract);
      deps.publishCharacter();
      if (!pending.ok) {
        return {
          status: 429,
          body: { ...result, error: "too many pending approvals", pending_approval: null },
        };
      }
      const escalationResult = pending.deduplicated
        ? { dispatched: false, reason: "deduplicated" }
        : await deps.escalation.onPendingCreated(pending.approval);
      return {
        status: 202,
        body: {
          ...result,
          needs_approval: true,
          pending_approval: pending.approval,
          pending_deduplicated: pending.deduplicated,
          escalation: escalationResult,
          desktop_online: deps.escalation.desktopOnline(),
        },
      };
    }
    if (result.tool_id === "pc.action" && result.decision === "ALLOW") {
      const a = action as ActionContract;
      const summary = `${a.tool_id} ${Object.entries(a.params)
        .map(([k, v]) => `${k}=${String(v)}`).join(" ")}`;
      deps.state.recordActionOutcome(summary, result.success,
        result.success ? "" : String(result.execution_error ?? result.reason));
    }
    deps.publishCharacter();
    return { status: result.decision === "ALLOW" ? 200 : 403, body: { ...result } };
  };
}
