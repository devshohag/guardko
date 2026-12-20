/**
 * Guardko local smoke test (Phase 1.8 Task 5): `npm run smoke`.
 * Boots the Brain Gateway in-process on an ephemeral loopback port with
 * throwaway secrets + labelled mock connectors, then verifies:
 *   /health -> /v1/tools (12) -> CONFIRMED execute = NEEDS_APPROVAL
 *   -> approve executes once -> audit log holds the ALLOW entry.
 * Prints only step results (never secrets/tokens). Exit 0 = pass.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayFromEnv } from "../services/brain-gateway/dist/server.js";

const apiToken = randomBytes(32).toString("hex");
const approvalSecret = randomBytes(32).toString("hex");
const mobileLinkSecret = randomBytes(32).toString("hex");
const dir = mkdtempSync(join(tmpdir(), "guardko-smoke-"));
let gateway;
let failures = 0;

function check(name, condition, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures++;
}

async function req(base, path, { method = "GET", body, auth = true } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${apiToken}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* reported by checks */ }
  return { status: res.status, json, text };
}

try {
  gateway = gatewayFromEnv({
    BRAIN_API_TOKEN: apiToken,
    KELLA_APPROVAL_SECRET: approvalSecret,
    MOBILE_LINK_SECRET: mobileLinkSecret,
    KELLA_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
    BRAIN_STATE_PATH: join(dir, "state.json"),
    GUARDKO_MOCK_CONNECTORS: "1",
  });
  const port = await gateway.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;

  const health = await req(base, "/health", { auth: false });
  check("GET /health", health.status === 200 && health.json?.status === "ok",
    `status ${health.status}`);

  const tools = await req(base, "/v1/tools");
  const toolList = tools.json?.tools ?? tools.json;
  check("GET /v1/tools lists 23 catalog tools",
    tools.status === 200 && Array.isArray(toolList) && toolList.length === 23,
    `status ${tools.status}, count ${Array.isArray(toolList) ? toolList.length : "n/a"}`);

  const pending = await req(base, "/v1/execute", {
    method: "POST",
    body: {
      tool_id: "kella.block_ip", risk_tier: "CONFIRMED",
      params: { ip: "185.199.108.7" },
    },
  });
  check("CONFIRMED execute returns NEEDS_APPROVAL",
    pending.status === 202 && pending.json?.decision === "NEEDS_APPROVAL" &&
      typeof pending.json?.pending_approval?.id === "string",
    `status ${pending.status}, decision ${pending.json?.decision ?? "n/a"}`);

  const id = pending.json?.pending_approval?.id;
  const approved = id
    ? await req(base, `/v1/approve/${encodeURIComponent(id)}`,
        { method: "POST", body: {} })
    : { status: 0, json: null, text: "" };
  check("POST /v1/approve/:id executes (labelled mock)",
    approved.status === 200 && approved.json?.decision === "ALLOW" &&
      approved.json?.result?.ok === true && approved.json?.result?.mock === true,
    `status ${approved.status}, decision ${approved.json?.decision ?? "n/a"}`);

  const character = await req(base, "/v1/character/state");
  check("character state reports connector modes (mock, never live)",
    character.status === 200 &&
      character.json?.connectors?.aggregate === "mock" &&
      character.json?.connectors?.kella === "mock",
    `aggregate ${character.json?.connectors?.aggregate ?? "n/a"}`);

  const pending2 = await req(base, "/v1/execute", {
    method: "POST",
    body: {
      tool_id: "kella.block_ip", risk_tier: "CONFIRMED",
      params: { ip: "185.199.108.8" },
    },
  });
  const id2 = pending2.json?.pending_approval?.id;
  const unauthDismiss = id2
    ? await req(base, `/v1/dismiss/${encodeURIComponent(id2)}`,
        { method: "POST", body: {}, auth: false })
    : { status: 0, json: null, text: "" };
  const dismissed = id2
    ? await req(base, `/v1/dismiss/${encodeURIComponent(id2)}`,
        { method: "POST", body: {} })
    : { status: 0, json: null, text: "" };
  check("POST /v1/dismiss/:id requires auth and cancels pending",
    unauthDismiss.status === 401 && dismissed.status === 200 &&
      dismissed.json?.dismissed === true,
    `unauth ${unauthDismiss.status}, dismiss ${dismissed.status}`);

  const audit = await req(base, "/v1/audit?limit=50");
  const entries = audit.json?.entries ?? [];
  check("audit log holds ALLOW entry for kella.block_ip",
    audit.status === 200 && entries.some(
      (e) => e.tool_id === "kella.block_ip" && e.decision === "ALLOW"),
    `status ${audit.status}, entries ${entries.length}`);

  check("proactive polling default OFF (Kella detects; Guardko briefs only when enabled)",
    gateway.proactive.enabled === false && gateway.proactive.running === false);

  const leaked = [health, tools, pending, approved, character, pending2, dismissed, audit]
    .some((r) => r.text.includes(apiToken) || r.text.includes(approvalSecret) ||
      r.text.includes(mobileLinkSecret));
  check("no secrets in any response", !leaked);
} catch (error) {
  failures++;
  console.log(`FAIL smoke crashed — ${error instanceof Error ? error.message : "unknown"}`);
} finally {
  await gateway?.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? "SMOKE OK" : `SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
