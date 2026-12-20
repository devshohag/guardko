import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ConnectorRegistry, createBrainGateway, InMemoryAuditLog, KellaGate,
  VpsCommandBus,
} from "../dist/index.js";

const BRAIN_TOKEN = "brain-test-token-0123456789";
const VPS_TOKEN = "vps-agent-token-0123456789ab";
const SECRET = "test-approval-secret-0123456789abcdef";

async function setup(t, options = {}) {
  const auditLog = new InMemoryAuditLog();
  const gate = new KellaGate({ secret: SECRET, auditLog });
  const bus = new VpsCommandBus(options.busOptions ?? {});
  const registry = new ConnectorRegistry({
    vpsQueue: bus, vpsWaitMs: options.waitMs ?? 5_000,
  });
  const gateway = createBrainGateway({
    apiToken: BRAIN_TOKEN, gate, executor: registry.executor,
    vpsCommands: bus, vpsAgentToken: VPS_TOKEN,
    appendAudit: (entry) => auditLog.append(entry),
    readAudit: (limit) => auditLog.readRecent(limit),
  });
  const port = await gateway.listen(0);
  t.after(() => gateway.close());
  const call = async (path, { method = "GET", token = BRAIN_TOKEN, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };
  return { gateway, bus, registry, gate, auditLog, call };
}

const tick = () => new Promise((r) => setTimeout(r, 25));

describe("vps command polling e2e", () => {
  test("metrics: execute queues, daemon polls, result resolves caller", async (t) => {
    const { call } = await setup(t);
    const pending = call("/v1/execute", {
      method: "POST",
      body: { tool_id: "vps.metrics", risk_tier: "SILENT", params: {} },
    });
    await tick();
    const poll = await call("/v1/vps/commands/poll?agent_id=vps-1", { token: VPS_TOKEN });
    assert.equal(poll.status, 200);
    assert.equal(poll.json.commands.length, 1);
    const cmd = poll.json.commands[0];
    assert.equal(cmd.tool_id, "vps.metrics");
    assert.ok(!("approval_token" in cmd), "read-only command must not carry a token");
    assert.ok(Date.parse(cmd.expires_at) - Date.parse(cmd.queued_at) <= 60_000);
    const posted = await call(`/v1/vps/commands/${cmd.command_id}/result`, {
      method: "POST", token: VPS_TOKEN,
      body: { agent_id: "vps-1", ok: true, output: { cpu_percent: 12.5 } },
    });
    assert.equal(posted.status, 200);
    const done = await pending;
    assert.equal(done.status, 200);
    assert.equal(done.json.decision, "ALLOW");
    assert.equal(done.json.result.ok, true);
    assert.equal(done.json.result.mock, false);
    assert.equal(done.json.result.data.output.cpu_percent, 12.5);
    // Result is single-accept.
    const again = await call(`/v1/vps/commands/${cmd.command_id}/result`, {
      method: "POST", token: VPS_TOKEN,
      body: { agent_id: "vps-1", ok: true, output: {} },
    });
    assert.equal(again.status, 409);
  });

  test("logs + failure result surfaces structured error", async (t) => {
    const { call } = await setup(t);
    const pending = call("/v1/execute", {
      method: "POST",
      body: { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "nginx" } },
    });
    await tick();
    const poll = await call("/v1/vps/commands/poll?agent_id=vps-1", { token: VPS_TOKEN });
    const cmd = poll.json.commands[0];
    await call(`/v1/vps/commands/${cmd.command_id}/result`, {
      method: "POST", token: VPS_TOKEN,
      body: { agent_id: "vps-1", ok: false, error: "journal unavailable" },
    });
    const done = await pending;
    assert.equal(done.json.result.ok, false);
    assert.equal(done.json.result.error.code, "vps_command_failed");
    assert.match(done.json.result.error.message, /journal unavailable/);
  });

  test("restart: confirm mints token, token travels only in restart command", async (t) => {
    const { call, auditLog } = await setup(t);
    const action = {
      tool_id: "vps.restart_allowlisted_service",
      risk_tier: "CONFIRMED", params: { service: "nginx" },
    };
    const needs = await call("/v1/execute", { method: "POST", body: action });
    assert.equal(needs.status, 202);
    const pendingId = needs.json.pending_approval.id;
    const approvePromise = call(`/v1/approve/${pendingId}`, { method: "POST", body: {} });
    await tick();
    const poll = await call("/v1/vps/commands/poll?agent_id=vps-1", { token: VPS_TOKEN });
    assert.equal(poll.json.commands.length, 1);
    const cmd = poll.json.commands[0];
    assert.equal(cmd.tool_id, "vps.restart_allowlisted_service");
    assert.match(cmd.approval_token, /^v1\./, "daemon needs the signed token to verify");
    await call(`/v1/vps/commands/${cmd.command_id}/result`, {
      method: "POST", token: VPS_TOKEN,
      body: { agent_id: "vps-1", ok: true, output: { service: "nginx", restarted: true } },
    });
    const done = await approvePromise;
    assert.equal(done.status, 200);
    assert.equal(done.json.result.data.output.restarted, true);
    assert.ok(!JSON.stringify(done.json).includes(cmd.approval_token),
      "approval token must not echo to the caller");
    assert.ok(!JSON.stringify(auditLog.entries()).includes(cmd.approval_token),
      "approval token must never reach the audit log");
  });

  test("dedicated VPS token is scoped to vps routes only", async (t) => {
    const { call } = await setup(t);
    assert.equal((await call("/v1/tools", { token: VPS_TOKEN })).status, 401);
    assert.equal((await call("/v1/vps/commands/poll?agent_id=vps-1")).status, 200,
      "brain token fallback works on vps routes");
    assert.equal((await call("/v1/vps/commands/poll", { token: VPS_TOKEN })).status, 400,
      "agent_id required");
    assert.equal((await call("/v1/vps/commands/poll?agent_id=bad%20id", { token: VPS_TOKEN })).status, 400);
    assert.equal((await call("/v1/vps/commands/nope/result", {
      method: "POST", token: VPS_TOKEN, body: { agent_id: "vps-1", ok: true },
    })).status, 404);
  });

  test("claim ownership: other agent cannot complete; dedupe + cap + timeout", async (t) => {
    const { call, bus, registry } = await setup(t, { waitMs: 300 });
    // Two identical metrics calls dedupe to one command.
    const a = registry.execute({ tool_id: "vps.metrics", risk_tier: "SILENT", params: {} });
    const b = registry.execute({ tool_id: "vps.metrics", risk_tier: "SILENT", params: {} });
    await tick();
    assert.equal(bus.pendingCount, 1);
    const poll = await call("/v1/vps/commands/poll?agent_id=vps-1", { token: VPS_TOKEN });
    const cmd = poll.json.commands[0];
    const wrong = await call(`/v1/vps/commands/${cmd.command_id}/result`, {
      method: "POST", token: VPS_TOKEN, body: { agent_id: "vps-2", ok: true, output: {} },
    });
    assert.equal(wrong.status, 403);
    await call(`/v1/vps/commands/${cmd.command_id}/result`, {
      method: "POST", token: VPS_TOKEN,
      body: { agent_id: "vps-1", ok: true, output: { cpu_percent: 1 } },
    });
    assert.equal((await a).data.output.cpu_percent, 1);
    assert.equal((await b).data.output.cpu_percent, 1);
    // No daemon result -> structured timeout, never fake success.
    const timed = await registry.execute(
      { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "docker" } });
    assert.equal(timed.ok, false);
    assert.equal(timed.error.code, "vps_daemon_timeout");
  });

  test("queue cap rejects beyond limit", async () => {
    const bus = new VpsCommandBus({ cap: 2 });
    const registry = new ConnectorRegistry({ vpsQueue: bus, vpsWaitMs: 200 });
    const p1 = registry.execute({ tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "nginx" } });
    const p2 = registry.execute({ tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "docker" } });
    const third = await registry.execute(
      { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "mysql" } });
    assert.equal(third.error.code, "vps_queue_full");
    await Promise.all([p1, p2]);
  });
});

describe("vps command bus QA hardening", () => {
  test("complete requires claimedBy === agent (unclaimed rejected)", async () => {
    let now = 1_000_000;
    const bus = new VpsCommandBus({ now: () => now });
    const waiting = bus.enqueueAndWait({ tool_id: "vps.metrics", params: {} }, 5_000);
    const cmdId = bus.poll("vps-1").commands[0].command_id;
    // Fresh bus entry never claimed:
    const bus2 = new VpsCommandBus({ now: () => now });
    const w2 = bus2.enqueueAndWait({ tool_id: "vps.metrics", params: {} }, 100);
    assert.equal(bus2.complete("nope", "vps-1", { ok: true }).status, 404);
    bus2.enqueue({ command_id: "unclaimed-1", tool_id: "vps.metrics", params: {},
      queued_at: new Date(now).toISOString(),
      expires_at: new Date(now + 60_000).toISOString() });
    assert.equal(bus2.complete("unclaimed-1", "vps-1", { ok: true }).status, 403,
      "never-claimed command cannot be completed by anyone");
    const entries = bus2.poll("other").commands;
    assert.equal(bus2.complete(entries[0].command_id, "vps-1", { ok: true }).status, 403);
    bus2.complete(entries[0].command_id, "other", { ok: true, output: {} });
    await w2;
    bus.complete(cmdId, "vps-1", { ok: true, output: {} });
    await waiting;
  });

  test("waiter caps per-entry and global return structured waiter_limit", async () => {
    const bus = new VpsCommandBus({ waiterCapPerEntry: 2, waiterCapGlobal: 3 });
    const p1 = bus.enqueueAndWait({ tool_id: "vps.metrics", params: {} }, 150);
    const p2 = bus.enqueueAndWait({ tool_id: "vps.metrics", params: {} }, 150);
    assert.equal((await bus.enqueueAndWait(
      { tool_id: "vps.metrics", params: {} }, 150)).kind, "waiter_limit");
    const p3 = bus.enqueueAndWait(
      { tool_id: "vps.tail_service_logs", params: { service: "nginx" } }, 150);
    assert.equal((await bus.enqueueAndWait(
      { tool_id: "vps.tail_service_logs", params: { service: "docker" } }, 150)).kind,
      "waiter_limit", "global cap");
    await Promise.all([p1, p2, p3]);
    const registry = new ConnectorRegistry({
      vpsQueue: new VpsCommandBus({ waiterCapPerEntry: 0 + 1, waiterCapGlobal: 1 }),
      vpsWaitMs: 150,
    });
    const first = registry.execute({ tool_id: "vps.metrics", risk_tier: "SILENT", params: {} });
    const limited = await registry.execute(
      { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "nginx" } });
    assert.equal(limited.error.code, "vps_waiter_limit");
    await first;
  });

  test("waiter timeout removes its callback (caps freed)", async () => {
    const bus = new VpsCommandBus({ waiterCapPerEntry: 1, waiterCapGlobal: 1 });
    const first = await bus.enqueueAndWait(
      { tool_id: "vps.metrics", params: {} }, 20);
    assert.equal(first.kind, "timeout");
    // Same deduped entry: if the timed-out callback lingered, this
    // would hit waiter_limit instead of waiting.
    const second = bus.enqueueAndWait({ tool_id: "vps.metrics", params: {} }, 5_000);
    const cmd = bus.poll("vps-1").commands[0];
    assert.equal(bus.complete(cmd.command_id, "vps-1",
      { ok: true, output: { cpu: 1 } }).ok, true);
    const outcome = await second;
    assert.equal(outcome.kind, "result");
    assert.equal(outcome.result.output.cpu, 1);
  });

  test("agent map cap and per-agent poll rate limit", () => {
    let now = 2_000_000;
    const bus = new VpsCommandBus({ now: () => now, agentCap: 2, pollRatePerMinute: 3 });
    assert.equal(bus.poll("a1").ok, true);
    assert.equal(bus.poll("a2").ok, true);
    const capped = bus.poll("a3");
    assert.equal(capped.ok, false); assert.equal(capped.status, 429);
    assert.equal(bus.poll("a1").ok, true);
    assert.equal(bus.poll("a1").ok, true);
    assert.equal(bus.poll("a1").ok, false, "4th poll in a minute rate-limited");
    now += 61_000;
    assert.equal(bus.poll("a1").ok, true, "window slides");
  });

  test("completed_at is server-stamped and output is capped in bus", async () => {
    const now = Date.parse("2026-12-20T00:00:00.000Z");
    let seen;
    const bus = new VpsCommandBus({ now: () => now, onResult: (c, a, r) => { seen = r; } });
    const waiting = bus.enqueueAndWait({ tool_id: "vps.metrics", params: {} }, 5_000);
    const cmd = bus.poll("vps-1").commands[0];
    bus.complete(cmd.command_id, "vps-1", {
      ok: true, completed_at: "1999-01-01T00:00:00.000Z",
      output: { blob: "x".repeat(200_000) },
    });
    const outcome = await waiting;
    assert.equal(outcome.result.completed_at, "2026-12-20T00:00:00.000Z");
    assert.equal(seen.completed_at, "2026-12-20T00:00:00.000Z");
    assert.equal(outcome.result.output.truncated, true);
    assert.ok(outcome.result.output.preview.length <= 64 * 1024);
  });

  test("grace: claimed result accepted after expiry, unclaimed dropped, no re-poll", async () => {
    let now = 3_000_000;
    const results = [];
    const bus = new VpsCommandBus({
      now: () => now, ttlMs: 1_000, resultGraceMs: 60_000,
      onResult: (c, a, r) => results.push(r),
    });
    const waiting = bus.enqueueAndWait(
      { tool_id: "vps.restart_allowlisted_service", params: { service: "nginx" },
        approval_token: "v1.x.y" }, 60_000);
    const cmd = bus.poll("vps-1").commands[0];
    now += 2_000; // past expiry, inside grace
    assert.equal(bus.poll("vps-1").commands.length, 0, "expired never re-offered");
    assert.equal((await waiting).kind, "timeout", "waiter already timed out at expiry");
    const late = bus.complete(cmd.command_id, "vps-1",
      { ok: true, output: { restarted: true } });
    assert.equal(late.ok, true, "grace result accepted for brief/audit truth");
    assert.equal(results.length, 1);
    now += 61_000; // past grace
    assert.equal(bus.complete(cmd.command_id, "vps-1", { ok: true }).status, 404);
  });
});
