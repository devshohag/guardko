/**
 * VPS daemon polling routes (Phase 1.8 Task 2). Auth is checked by the
 * caller (dedicated VPS_AGENT_TOKEN or the Brain token, vps routes
 * only for the dedicated token). The daemon never opens an inbound
 * port: it polls outbound and posts results back here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendError, sendJson } from "./httpUtil.js";
import type { VpsCommandBus } from "./vpsCommands.js";

const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESULT_MAX_BODY = 256 * 1024;

export function isVpsCommandPath(path: string): boolean {
  return path === "/v1/vps/commands/poll" ||
    /^\/v1\/vps\/commands\/[^/]+\/result$/.test(path);
}

export async function handleVpsHttp(
  bus: VpsCommandBus, req: IncomingMessage, res: ServerResponse,
  path: string, method: string, url: URL,
): Promise<boolean> {
  if (path === "/v1/vps/commands/poll") {
    if (method !== "GET") { sendError(res, 405, "method not allowed"); return true; }
    const agentId = url.searchParams.get("agent_id") ?? "";
    if (!AGENT_ID_RE.test(agentId)) {
      sendError(res, 400, "agent_id query parameter is required (1-64 chars, [A-Za-z0-9._-])");
      return true;
    }
    const outcome = bus.poll(agentId);
    if (!outcome.ok) { sendError(res, outcome.status, outcome.error); return true; }
    sendJson(res, 200, { agent_id: agentId, commands: outcome.commands });
    return true;
  }
  const match = /^\/v1\/vps\/commands\/([^/]+)\/result$/.exec(path);
  if (!match) return false;
  if (method !== "POST") { sendError(res, 405, "method not allowed"); return true; }
  let commandId: string;
  try {
    commandId = decodeURIComponent(match[1] as string);
  } catch {
    sendError(res, 400, "malformed command id");
    return true;
  }
  const body = await readJsonBody(req, RESULT_MAX_BODY);
  if (!body.ok) { sendError(res, body.status, body.error); return true; }
  const value = body.value as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      typeof value.ok !== "boolean") {
    sendError(res, 400, "result body must be an object with boolean ok");
    return true;
  }
  const agentId = typeof value.agent_id === "string" ? value.agent_id : "";
  if (!AGENT_ID_RE.test(agentId)) {
    sendError(res, 400, "agent_id is required in the result body");
    return true;
  }
  if (value.error !== undefined && typeof value.error !== "string") {
    sendError(res, 400, "error must be a string");
    return true;
  }
  if (value.completed_at !== undefined &&
      (typeof value.completed_at !== "string" ||
        Number.isNaN(Date.parse(value.completed_at)))) {
    sendError(res, 400, "completed_at must be an ISO timestamp");
    return true;
  }
  const outcome = bus.complete(commandId, agentId, {
    ok: value.ok,
    ...(value.output !== undefined ? { output: value.output } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.completed_at === "string"
      ? { completed_at: value.completed_at } : {}),
  });
  if (!outcome.ok) { sendError(res, outcome.status, outcome.error); return true; }
  sendJson(res, 200, { accepted: true, command_id: commandId });
  return true;
}

import type { AuditEntry } from "./auditLog.js";
import { hashParams } from "./approvalTokens.js";
import { VpsCommandBus as Bus } from "./vpsCommands.js";
import type { EventBus } from "./eventBus.js";
import type { BrainState } from "./state.js";

/** Default bus with result -> bus/brief/audit wiring (no output/token logged). */
export function createDefaultVpsBus(deps: {
  state: BrainState; bus: EventBus; publishCharacter: () => void;
  now?: () => number; appendAudit?: (entry: AuditEntry) => void | Promise<void>;
}): Bus {
  return new Bus({
    ...(deps.now ? { now: deps.now } : {}),
    onResult: (command, agentId, result) => {
      deps.bus.publish("vps_result", {
        command_id: command.command_id, tool_id: command.tool_id,
        agent_id: agentId, ok: result.ok,
      });
      if (!result.ok || command.tool_id === "vps.restart_allowlisted_service") {
        deps.state.addBriefEntry(result.ok ? "info" : "warn",
          `VPS ${command.tool_id} ${result.ok ? "completed" : `failed: ${result.error ?? "unknown"}`} (agent ${agentId})`);
        deps.publishCharacter();
      }
      void Promise.resolve(deps.appendAudit?.({
        ts: new Date(deps.now?.() ?? Date.now()).toISOString(),
        tool_id: command.tool_id, risk_tier: null, decision: "COMPLETED",
        reason: `vps command ${command.command_id} result ok=${result.ok} agent=${agentId}`,
        params_hash: hashParams(command.params),
        param_keys: Object.keys(command.params).sort(),
      })).catch(() => {
        deps.state.addBriefEntry("warn",
          `VPS ${command.tool_id} result audit write failed (agent ${agentId})`);
      });
    },
  });
}
