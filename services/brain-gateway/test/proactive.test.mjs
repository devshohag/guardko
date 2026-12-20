import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  BrainState,
  EventBus,
  InMemoryAuditLog,
  KellaGate,
  ProactivePoller,
  connectorModeSummary,
  gatewayFromEnv,
  proactiveConfigFromEnv,
} from "../dist/index.js";

const SECRET = "proactive-approval-secret-0123456789";
const LIVE = connectorModeSummary(
  { kella: "live", wp: "live", mailmon: "live", vps: "polling" });

function harness({ modes = LIVE, data = {}, enabled = true, cap = 200 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "guardko-proactive-"));
  const calls = [];
  const logs = [];
  const events = [];
  const critical = [];
  const state = new BrainState();
  const bus = new EventBus();
  bus.subscribe((m) => { if (m.type === "event") events.push(m.data); });
  const executor = async (action) => {
    calls.push(action.tool_id);
    const fixture = data[action.tool_id] ?? {};
    return {
      ok: true, tool_id: action.tool_id, mock: false,
      source: action.tool_id.split(".")[0],
      data: typeof fixture === "function" ? fixture(action) : fixture,
    };
  };
  const poller = new ProactivePoller({
    enabled,
    intervalMs: 60_000,
    historyPath: join(dir, "data", "proactive-history.json"),
    historyCap: cap,
    wpSiteIds: ["site-1"],
    mailmonDomains: ["example.com"],
    gate: new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() }),
    executor,
    connectorModes: () => modes,
    state,
    bus,
    onCriticalEvent: async (event) => {
      critical.push(event);
      return { dispatched: false, reason: "test" };
    },
    log: (m) => logs.push(m),
  });
  return { dir, calls, logs, events, critical, state, poller,
    cleanup: () => { poller.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

const HEALTHY = {
  "kella.get_active_threats": { threats: [], count: 0 },
  "kella.audit_log_summary": { events_24h: 3, blocked_24h: 1 },
  "wp.site_health_check": { site_id: "site-1", status: "healthy" },
  "mailmon.mail_queue_status": { queued: 0, deferred: 0, oldest_seconds: 0 },
  "mailmon.check_blacklist_dns":
    { domain: "example.com", blacklisted: false, spf: "ok", dkim: "ok", dmarc: "ok" },
};

describe("proactive config (Batch D, corrected scope)", () => {
  test("default OFF, 5m interval, history in data dir", () => {
    const config = proactiveConfigFromEnv({});
    assert.equal(config.enabled, false);
    assert.equal(config.intervalMs, 300_000);
    assert.match(config.historyPath, /data[/\\]proactive-history\.json$/);
    assert.equal(proactiveConfigFromEnv(
      { GUARDKO_PROACTIVE_CHECKS: "1" }).enabled, true);
    assert.equal(proactiveConfigFromEnv(
      { BRAIN_STATE_PATH: "/srv/guardko/state.json" }).historyPath,
      "/srv/guardko/proactive-history.json");
  });

  test("typo flag / out-of-bounds interval / bad targets fail fast", () => {
    assert.throws(() => proactiveConfigFromEnv(
      { GUARDKO_PROACTIVE_CHECKS: "yes" }), /GUARDKO_PROACTIVE_CHECKS/);
    for (const bad of ["0", "59999", "86400001", "1.5", "abc"]) {
      assert.throws(() => proactiveConfigFromEnv(
        { GUARDKO_PROACTIVE_INTERVAL_MS: bad }), /GUARDKO_PROACTIVE_INTERVAL_MS/);
    }
    assert.equal(proactiveConfigFromEnv(
      { GUARDKO_PROACTIVE_INTERVAL_MS: "60000" }).intervalMs, 60_000);
    assert.throws(() => proactiveConfigFromEnv(
      { GUARDKO_PROACTIVE_WP_SITE_IDS: "bad site!" }), /WP_SITE_IDS/);
    assert.throws(() => proactiveConfigFromEnv(
      { GUARDKO_PROACTIVE_MAILMON_DOMAINS: "not a domain" }), /MAILMON_DOMAINS/);
  });
});

describe("proactive poller", () => {
  test("default off: start/pollOnce make zero gate/executor calls", async () => {
    const h = harness({ enabled: false, data: HEALTHY });
    try {
      assert.equal(h.poller.start(), false);
      const result = await h.poller.pollOnce();
      assert.equal(result.reason, "disabled");
      assert.deepEqual(h.calls, []);
      assert.equal(h.poller.status().enabled, false);
    } finally { h.cleanup(); }
  });

  test("enabled polls existing SILENT tools of live connectors via gate", async () => {
    const h = harness({ data: HEALTHY });
    try {
      const result = await h.poller.pollOnce();
      assert.equal(result.polled, 5);
      assert.deepEqual([...h.calls].sort(), [
        "kella.audit_log_summary", "kella.get_active_threats",
        "mailmon.check_blacklist_dns", "mailmon.mail_queue_status",
        "wp.site_health_check",
      ]);
      // Info baseline: history recorded, no brief/event spam on enable.
      assert.equal(result.emitted, 0);
      assert.equal(h.state.characterState().offline_brief.length, 0);
      assert.deepEqual(h.events, []);
      assert.equal(h.poller.history().length, 5);
      const onDisk = JSON.parse(readFileSync(
        join(h.dir, "data", "proactive-history.json"), "utf8"));
      assert.equal(onDisk.length, 5);
    } finally { h.cleanup(); }
  });

  test("critical reported by Kella briefs + escalates once; dedupe on repeat", async () => {
    const data = { ...HEALTHY,
      "kella.get_active_threats": { threats: [{ id: 1 }], count: 1 } };
    const h = harness({ data });
    try {
      const first = await h.poller.pollOnce();
      assert.equal(first.emitted, 1);
      const brief = h.state.characterState().offline_brief;
      assert.equal(brief.length, 1);
      assert.equal(brief[0].severity, "critical");
      assert.match(brief[0].summary, /Kella reports 1 active threat/);
      assert.match(brief[0].summary, /detection source of truth/);
      assert.equal(h.state.characterState().mood, "alert");
      assert.equal(h.critical.length, 1);
      assert.equal(h.events.length, 1);

      const second = await h.poller.pollOnce();
      assert.equal(second.emitted, 0, "identical status must not re-brief");
      assert.equal(h.state.characterState().offline_brief.length, 1);
      assert.equal(h.critical.length, 1);
    } finally { h.cleanup(); }
  });

  test("change emits (incl. recovery); unchanged does not", async () => {
    let threats = { threats: [], count: 0 };
    const h = harness({ data: { ...HEALTHY,
      "kella.get_active_threats": () => threats } });
    try {
      await h.poller.pollOnce(); // info baseline, silent
      threats = { threats: [{ id: 1 }, { id: 2 }], count: 2 };
      assert.equal((await h.poller.pollOnce()).emitted, 1);
      assert.equal((await h.poller.pollOnce()).emitted, 0);
      threats = { threats: [], count: 0 }; // recovery is a change
      assert.equal((await h.poller.pollOnce()).emitted, 1);
      const brief = h.state.characterState().offline_brief;
      assert.deepEqual(brief.map((b) => b.severity), ["critical", "info"]);
      assert.match(brief[1].summary, /no active threats/);
    } finally { h.cleanup(); }
  });

  test("mock / not_configured connectors are skipped, logged once", async () => {
    const modes = connectorModeSummary(
      { kella: "mock", wp: "not_configured", mailmon: "live", vps: "polling" });
    const h = harness({ modes, data: HEALTHY });
    try {
      const first = await h.poller.pollOnce();
      assert.deepEqual([...h.calls].sort(),
        ["mailmon.check_blacklist_dns", "mailmon.mail_queue_status"]);
      assert.deepEqual(first.skipped, ["kella:mock", "wp:not_configured"]);
      await h.poller.pollOnce();
      assert.equal(h.logs.filter((l) => l.includes("skipping kella")).length, 1);
      assert.equal(h.logs.filter((l) => l.includes("skipping wp")).length, 1);
      assert.equal(h.state.characterState().offline_brief.length, 0);
    } finally { h.cleanup(); }
  });

  test("mock-labelled result despite live mode is never briefed", async () => {
    {
      const dir = mkdtempSync(join(tmpdir(), "guardko-proactive-"));
      const state = new BrainState();
      const poller = new ProactivePoller({
        enabled: true, intervalMs: 60_000,
        historyPath: join(dir, "proactive-history.json"), historyCap: 200,
        wpSiteIds: [], mailmonDomains: [],
        gate: new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() }),
        executor: async (action) => ({ ok: true, tool_id: action.tool_id,
          source: "kella", mock: true, data: { threats: [1], count: 9 } }),
        connectorModes: () => LIVE, state, bus: new EventBus(),
        log: () => {},
      });
      const result = await poller.pollOnce();
      assert.equal(result.emitted, 0);
      assert.equal(state.characterState().offline_brief.length, 0);
      poller.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("history ring is capped and dedupe survives restart", async () => {
    const data = { ...HEALTHY,
      "kella.get_active_threats": { threats: [{ id: 1 }], count: 1 } };
    const h = harness({ data, cap: 6 });
    try {
      await h.poller.pollOnce();
      await h.poller.pollOnce();
      await h.poller.pollOnce();
      assert.equal(h.poller.history().length, 6, "ring cap enforced");
      // New poller over the same history file: unchanged critical
      // status must not re-brief just because the process restarted.
      const state2 = new BrainState();
      const poller2 = new ProactivePoller({
        enabled: true, intervalMs: 60_000,
        historyPath: join(h.dir, "data", "proactive-history.json"),
        historyCap: 6, wpSiteIds: ["site-1"], mailmonDomains: ["example.com"],
        gate: new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() }),
        executor: async (action) => ({ ok: true, tool_id: action.tool_id,
          source: action.tool_id.split(".")[0], mock: false,
          data: data[action.tool_id] }),
        connectorModes: () => LIVE, state: state2, bus: new EventBus(),
        log: () => {},
      });
      assert.equal((await poller2.pollOnce()).emitted, 0);
      assert.equal(state2.characterState().offline_brief.length, 0);
      poller2.stop();
    } finally { h.cleanup(); }
  });

  test("connector failure warns once per distinct error (dedupe)", async () => {
    {
      const dir = mkdtempSync(join(tmpdir(), "guardko-proactive-"));
      const state = new BrainState();
      const poller = new ProactivePoller({
        enabled: true, intervalMs: 60_000,
        historyPath: join(dir, "proactive-history.json"), historyCap: 200,
        wpSiteIds: [], mailmonDomains: [],
        gate: new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() }),
        executor: async (action) => action.tool_id === "kella.get_active_threats"
          ? { ok: false, tool_id: action.tool_id, source: "kella", mock: false,
              error: { code: "http_503", message: "down", status: 503, retryable: true } }
          : { ok: true, tool_id: action.tool_id, source: "kella", mock: false,
              data: HEALTHY[action.tool_id] ?? {} },
        connectorModes: () => connectorModeSummary(
          { kella: "live", wp: "mock", mailmon: "mock", vps: "polling" }),
        state, bus: new EventBus(), log: () => {},
      });
      assert.equal((await poller.pollOnce()).emitted, 1);
      assert.equal((await poller.pollOnce()).emitted, 0);
      const brief = state.characterState().offline_brief;
      assert.equal(brief.length, 1);
      assert.equal(brief[0].severity, "warn");
      assert.match(brief[0].summary, /http_503/);
      poller.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gatewayFromEnv proactive wiring", () => {
  const baseEnv = (dir, extra = {}) => ({
    BRAIN_API_TOKEN: "proactive-api-token-0123456789abcdef",
    KELLA_APPROVAL_SECRET: SECRET,
    MOBILE_LINK_SECRET: "proactive-mobile-secret-0123456789ab",
    KELLA_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
    BRAIN_STATE_PATH: join(dir, "state.json"),
    GUARDKO_MOCK_CONNECTORS: "1",
    ...extra,
  });

  test("default off in gateway; no polling on listen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-proactive-"));
    const gateway = gatewayFromEnv(baseEnv(dir));
    try {
      assert.equal(gateway.proactive.enabled, false);
      await gateway.listen(0, "127.0.0.1");
      assert.equal(gateway.proactive.running, false);
      assert.equal(gateway.proactive.status().last_poll_at, null);
    } finally {
      await gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enabled + mock connectors: polls nothing, briefs nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-proactive-"));
    const gateway = gatewayFromEnv(baseEnv(dir,
      { GUARDKO_PROACTIVE_CHECKS: "1" }));
    try {
      assert.equal(gateway.proactive.enabled, true);
      const result = await gateway.proactive.pollOnce();
      assert.equal(result.polled, 0);
      assert.deepEqual(result.skipped,
        ["kella:mock", "wp:mock", "mailmon:mock"]);
      assert.equal(gateway.state.characterState().offline_brief.length, 0);
    } finally {
      await gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enabled + live Kella: immediate poll on listen briefs critical", async () => {
    const hits = [];
    const kella = createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/threats/active"
        ? { threats: [{ id: 1 }], count: 1 }
        : { events_24h: 5, blocked_24h: 2 }));
    });
    await new Promise((resolve) => kella.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "guardko-proactive-"));
    const gateway = gatewayFromEnv(baseEnv(dir, {
      GUARDKO_MOCK_CONNECTORS: "0",
      GUARDKO_PROACTIVE_CHECKS: "1",
      KELLA_API_URL: `http://127.0.0.1:${kella.address().port}`,
      KELLA_API_TOKEN: "proactive-kella-token-0123456789",
    }));
    try {
      await gateway.listen(0, "127.0.0.1");
      assert.equal(gateway.proactive.running, true);
      const deadline = Date.now() + 5_000;
      while ((gateway.state.characterState().offline_brief.length < 2 || hits.length < 2) &&
             Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const brief = gateway.state.characterState().offline_brief;
      // Critical brief + existing offline-escalation (mock WhatsApp) brief.
      assert.equal(brief[0].severity, "critical");
      assert.match(brief[0].summary, /Kella reports 1 active threat/);
      assert.ok(brief.some((b) => /Escalated to WhatsApp/.test(b.summary)));
      assert.deepEqual([...hits].sort(), ["/audit/summary", "/threats/active"]);
      // WP/mailmon unconfigured in production mode: skipped, not polled.
      assert.deepEqual(gateway.proactive.status().sources_skipped,
        ["wp:not_configured", "mailmon:not_configured"]);
    } finally {
      await gateway.close();
      assert.equal(gateway.proactive.running, false);
      await new Promise((resolve) => kella.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
