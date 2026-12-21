import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  BrainState,
  ConnectorRegistry,
  InMemoryAuditLog,
  KellaGate,
  connectorModeSummary,
  connectorRegistryFromEnv,
  createBrainGateway,
  gatewayFromEnv,
} from "../dist/index.js";

const API_TOKEN = "honesty-test-token-0123456789abcdef";
const SECRET = "honesty-approval-secret-0123456789";
const CONNECTOR_TOKEN = "connector-test-token-abcdef";

describe("connector mode summary aggregate", () => {
  test("live only when every connector live (vps polling counts)", () => {
    assert.deepEqual(
      connectorModeSummary({ kella: "live", wp: "live", mailmon: "live", vps: "polling" }),
      { kella: "live", wp: "live", mailmon: "live", vps: "polling", aggregate: "live" });
  });

  test("any mock makes aggregate mock, even beside live", () => {
    assert.equal(connectorModeSummary(
      { kella: "live", wp: "mock", mailmon: "live", vps: "polling" }).aggregate, "mock");
    assert.equal(connectorModeSummary(
      { kella: "mock", wp: "mock", mailmon: "mock", vps: "mock" }).aggregate, "mock");
  });

  test("not_configured / not_connected wins over mock (setup needed)", () => {
    assert.equal(connectorModeSummary(
      { kella: "mock", wp: "not_configured", mailmon: "live", vps: "polling" }).aggregate,
      "not_configured");
    assert.equal(connectorModeSummary(
      { kella: "live", wp: "live", mailmon: "live", vps: "not_connected" }).aggregate,
      "not_configured");
  });

  test("missing/unknown modes count as not_configured, never live", () => {
    assert.equal(connectorModeSummary({}).aggregate, "not_configured");
    assert.equal(connectorModeSummary(null).aggregate, "not_configured");
    const bogus = connectorModeSummary(
      { kella: "live", wp: "live", mailmon: "live", vps: "banana" });
    assert.equal(bogus.vps, "not_configured");
    assert.equal(bogus.aggregate, "not_configured");
  });

  test("registry modeSummary reflects mock / fail-closed / live config", () => {
    assert.equal(new ConnectorRegistry({ mockAll: true }).modeSummary().aggregate, "mock");
    const failClosed = connectorRegistryFromEnv({ GUARDKO_MOCK_CONNECTORS: "0" });
    assert.deepEqual(failClosed.modeSummary(), {
      kella: "not_configured", wp: "not_configured", mailmon: "not_configured",
      vps: "not_connected", aggregate: "not_configured",
    });
    const live = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: CONNECTOR_TOKEN },
      wp: { baseUrl: "https://wp.example.com", token: CONNECTOR_TOKEN },
      mailmon: { baseUrl: "https://mail.example.com", token: CONNECTOR_TOKEN },
      vpsQueue: { enqueue: async () => {} },
    });
    assert.equal(live.modeSummary().aggregate, "live");
  });

  test("throwing mode provider omits summary instead of breaking character", () => {
    const state = new BrainState({
      connectorModes: () => { throw new Error("boom"); },
    });
    assert.equal("connectors" in state.characterState(), false);
  });
});

async function withGateway(options, fn) {
  const gateway = createBrainGateway({
    apiToken: API_TOKEN,
    gate: new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() }),
    ...options,
  });
  const port = await gateway.listen(0, "127.0.0.1");
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await gateway.close();
  }
}

async function req(base, path, { method = "GET", token = API_TOKEN, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

describe("character state exposes connector modes", () => {
  test("unwired gateway defaults to all-mock summary, never live", async () => {
    await withGateway({}, async (base) => {
      const state = await req(base, "/v1/character/state");
      assert.equal(state.status, 200);
      assert.deepEqual(state.json.connectors, {
        kella: "mock", wp: "mock", mailmon: "mock", vps: "mock", aggregate: "mock",
      });
      const ack = await req(base, "/v1/character/ack", { method: "POST", body: {} });
      assert.equal(ack.json.character.connectors.aggregate, "mock");
    });
  });

  test("injected live summary is exposed per connector", async () => {
    await withGateway({
      connectorModes: () => connectorModeSummary(
        { kella: "live", wp: "live", mailmon: "live", vps: "polling" }),
    }, async (base) => {
      const state = await req(base, "/v1/character/state");
      assert.equal(state.json.connectors.aggregate, "live");
      assert.equal(state.json.connectors.vps, "polling");
    });
  });

  test("env wiring: mock=1 reports mock, mock=0 unconfigured reports setup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-honesty-"));
    try {
      for (const [flag, aggregate, kella] of [
        ["1", "mock", "mock"],
        ["0", "not_configured", "not_configured"],
      ]) {
        const gateway = gatewayFromEnv({
          BRAIN_API_TOKEN: API_TOKEN,
          KELLA_APPROVAL_SECRET: SECRET,
          KELLA_AUDIT_LOG_PATH: join(dir, `audit-${flag}.jsonl`),
          GUARDKO_MOCK_CONNECTORS: flag,
        });
        const port = await gateway.listen(0, "127.0.0.1");
        try {
          const state = await req(`http://127.0.0.1:${port}`, "/v1/character/state");
          assert.equal(state.json.connectors.aggregate, aggregate, `flag=${flag}`);
          assert.equal(state.json.connectors.kella, kella, `flag=${flag}`);
          // Production wiring always provides the VPS command bus.
          assert.equal(state.json.connectors.vps, flag === "1" ? "mock" : "polling");
        } finally {
          await gateway.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dismiss endpoint auth (desktop Cancel)", () => {
  test("unauthenticated dismiss is 401 and pending survives; Bearer dismiss removes it", async () => {
    await withGateway({}, async (base) => {
      const pending = await req(base, "/v1/execute", {
        method: "POST",
        body: { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.9" } },
      });
      assert.equal(pending.status, 202);
      const id = pending.json.pending_approval.id;

      const unauth = await req(base, `/v1/dismiss/${id}`, {
        method: "POST", token: null, body: {},
      });
      assert.equal(unauth.status, 401);
      const wrong = await req(base, `/v1/dismiss/${id}`, {
        method: "POST", token: "wrong-token-0123456789abcdef", body: {},
      });
      assert.equal(wrong.status, 401);
      let state = await req(base, "/v1/character/state");
      assert.ok(state.json.pending_approvals.some((p) => p.id === id),
        "pending must survive unauthenticated dismiss");

      const dismissed = await req(base, `/v1/dismiss/${id}`, { method: "POST", body: {} });
      assert.equal(dismissed.status, 200);
      assert.equal(dismissed.json.dismissed, true);
      state = await req(base, "/v1/character/state");
      assert.equal(state.json.pending_approvals.some((p) => p.id === id), false);
    });
  });
});

describe("decision semantics: executed/success", () => {
  test("connector ok:false (not_configured) => ALLOW compat but executed/success false", async () => {
    const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });
    const registry = connectorRegistryFromEnv({ GUARDKO_MOCK_CONNECTORS: "0" });
    const result = await gate.execute(
      { tool_id: "kella.get_active_threats", risk_tier: "SILENT", params: {} },
      (action) => registry.execute(action));
    assert.equal(result.decision, "ALLOW");
    assert.equal(result.executed, false);
    assert.equal(result.success, false);
    assert.equal(result.result.ok, false);
    assert.equal(result.result.error.code, "CONNECTOR_NOT_CONFIGURED");
  });

  test("ok:true => executed/success true; DENY and NEEDS_APPROVAL => false", async () => {
    const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });
    const ok = await gate.execute(
      { tool_id: "vps.metrics", risk_tier: "SILENT", params: {} },
      async () => ({ ok: true }));
    assert.deepEqual([ok.executed, ok.success], [true, true]);
    const deny = await gate.execute(
      { tool_id: "evil.shell", risk_tier: "SILENT", params: {} },
      async () => ({ ok: true }));
    assert.deepEqual([deny.decision, deny.executed, deny.success], ["DENY", false, false]);
    const needs = await gate.execute(
      { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "45.33.12.9" } },
      async () => ({ ok: true }));
    assert.deepEqual([needs.decision, needs.executed, needs.success],
      ["NEEDS_APPROVAL", false, false]);
  });
});

describe("escalation brief honesty on approve", () => {
  test("ALLOW + success:false brief says NOT executed, never 'and executed'", async () => {
    await withGateway({
      executor: async () => ({
        ok: false,
        error: { code: "CONNECTOR_NOT_CONFIGURED", message: "not configured" },
      }),
    }, async (base) => {
      const pending = await req(base, "/v1/execute", {
        method: "POST",
        body: { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.9" } },
      });
      assert.equal(pending.status, 202);
      const approved = await req(base, `/v1/approve/${pending.json.pending_approval.id}`,
        { method: "POST", body: {} });
      assert.equal(approved.status, 200);
      assert.equal(approved.json.decision, "ALLOW");
      assert.equal(approved.json.success, false);
      assert.equal(approved.json.executed, false);

      const state = await req(base, "/v1/character/state");
      const brief = state.json.offline_brief.map((e) => e.summary);
      assert.ok(brief.some((s) => s.includes("but NOT executed")),
        `brief must say NOT executed, got: ${JSON.stringify(brief)}`);
      assert.ok(!brief.some((s) => s.includes("and executed")),
        `brief must never claim executed, got: ${JSON.stringify(brief)}`);
      const entry = state.json.offline_brief
        .find((e) => e.summary.includes("but NOT executed"));
      assert.equal(entry.severity, "warn");
    });
  });

  test("ALLOW + success:true brief says approved and executed (info)", async () => {
    await withGateway({ executor: async () => ({ ok: true }) }, async (base) => {
      const pending = await req(base, "/v1/execute", {
        method: "POST",
        body: { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.10" } },
      });
      const approved = await req(base, `/v1/approve/${pending.json.pending_approval.id}`,
        { method: "POST", body: {} });
      assert.equal(approved.json.success, true);
      const state = await req(base, "/v1/character/state");
      const entry = state.json.offline_brief
        .find((e) => e.summary.includes("and executed"));
      assert.ok(entry, JSON.stringify(state.json.offline_brief));
      assert.equal(entry.severity, "info");
    });
  });
});

describe("mock fixtures never read as clear (live test)", () => {
  test("mock mail/kella: checked:false, null counts, warning", async () => {
    const reg = new ConnectorRegistry({ mockAll: true });
    const threats = await reg.execute({ tool_id: "kella.get_active_threats", risk_tier: "SILENT", params: {} });
    assert.equal(threats.mock, true);
    assert.equal(threats.data.checked, false);
    assert.equal(threats.data.count, null);
    assert.match(threats.data.warning, /Do NOT report clear/);
    const mail = await reg.execute({ tool_id: "mail.reply_check", risk_tier: "SILENT", params: {} });
    assert.equal(mail.mock, true);
    assert.equal(mail.data.checked, false);
    assert.equal(mail.data.unread, null);
    assert.match(mail.data.warning, /MAILBOX NOT CONNECTED/);
  });
});
