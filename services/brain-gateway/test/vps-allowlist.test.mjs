import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ConnectorRegistry,
  InMemoryAuditLog,
  isAllowlistedVpsService,
  KellaGate,
  VPS_SERVICE_ALLOWLIST,
} from "../dist/index.js";

const SECRET = "test-secret-at-least-16-chars";
const ALLOWLIST = ["nginx", "postfix", "dovecot", "docker", "mysql", "mariadb", "php8.3-fpm"];

function makeGate() {
  const auditLog = new InMemoryAuditLog();
  return { gate: new KellaGate({ secret: SECRET, auditLog }), auditLog };
}

describe("Brain-side VPS service allowlist", () => {
  test("allowlist is exactly the 7 daemon services", () => {
    assert.deepEqual([...VPS_SERVICE_ALLOWLIST], ALLOWLIST);
    for (const svc of ALLOWLIST) assert.equal(isAllowlistedVpsService(svc), true);
    for (const svc of ["sshd", "nginx.service", "mysql@x", "NGINX", "", " nginx", null, 42]) {
      assert.equal(isAllowlistedVpsService(svc), false, String(svc));
    }
  });

  test("tail_service_logs non-allowlisted: instant DENY, audited, executor never runs", async () => {
    const { gate, auditLog } = makeGate();
    let calls = 0;
    const r = await gate.execute(
      { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "sshd" } },
      async () => { calls++; return {}; });
    assert.equal(r.decision, "DENY");
    assert.match(r.reason, /not in the VPS allowlist/);
    assert.equal(calls, 0);
    const entry = auditLog.entries().at(-1);
    assert.equal(entry.decision, "DENY");
    assert.equal(entry.tool_id, "vps.tail_service_logs");
    assert.ok(!JSON.stringify(entry).includes("sshd"), "raw param not audited");
  });

  test("restart non-allowlisted: DENY before NEEDS_APPROVAL, no token issued", async () => {
    const { gate, auditLog } = makeGate();
    let calls = 0;
    const action = {
      tool_id: "vps.restart_allowlisted_service",
      risk_tier: "CONFIRMED", params: { service: "sshd" },
    };
    const r = await gate.execute(action, async () => { calls++; return {}; });
    assert.equal(r.decision, "DENY"); // not NEEDS_APPROVAL: no pending, no queue/wait
    assert.equal(calls, 0);
    assert.equal(auditLog.entries().at(-1).decision, "DENY");
    const approval = gate.requestApproval(action);
    assert.equal(approval.ok, false);
    assert.equal(approval.approval_token, undefined);
    assert.match(approval.reason, /not in the VPS allowlist/);
  });

  test("allowlisted services pass the gate (tail ALLOW, restart NEEDS_APPROVAL)", async () => {
    const { gate } = makeGate();
    for (const service of ALLOWLIST) {
      const tail = await gate.execute(
        { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service } },
        async () => ({ service }));
      assert.equal(tail.decision, "ALLOW", service);
      const restart = await gate.execute(
        { tool_id: "vps.restart_allowlisted_service", risk_tier: "CONFIRMED", params: { service } },
        async () => { throw new Error("must not execute without approval"); });
      assert.equal(restart.decision, "NEEDS_APPROVAL", service);
    }
  });

  test("connector defense in depth: no mock fixture, no queue for non-allowlisted", async () => {
    const mock = new ConnectorRegistry({ mockAll: true });
    for (const tool_id of ["vps.tail_service_logs", "vps.restart_allowlisted_service"]) {
      const r = await mock.execute({ tool_id, risk_tier: "SILENT", params: { service: "sshd" } });
      assert.equal(r.ok, false, tool_id);
      assert.equal(r.mock, false, tool_id);
      assert.equal(r.error.code, "vps_service_not_allowlisted", tool_id);
    }
    let enqueued = 0;
    const queued = new ConnectorRegistry({
      vpsQueue: { enqueue: async () => { enqueued++; } },
    });
    const r = await queued.execute(
      { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "cron" } });
    assert.equal(r.ok, false);
    assert.equal(enqueued, 0);
    // Allowlisted still reaches mock fixture.
    const ok = await mock.execute(
      { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "nginx" } });
    assert.equal(ok.ok, true);
    assert.equal(ok.mock, true);
  });
});
