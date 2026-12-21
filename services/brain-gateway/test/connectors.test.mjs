import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import {
  ConnectorRegistry,
  connectorRegistryFromEnv,
  InMemoryAuditLog,
  KellaGate,
  validateConnectorBaseUrl,
} from "../dist/index.js";

const SECRET = "test-approval-secret-0123456789abcdef";
const TOKEN = "connector-test-token-abcdef";

const PRODUCT_ACTIONS = [
  { tool_id: "kella.get_active_threats", risk_tier: "SILENT", params: {} },
  { tool_id: "kella.audit_log_summary", risk_tier: "SILENT", params: {} },
  { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "1.2.3.4" } },
  { tool_id: "wp.site_health_check", risk_tier: "SILENT", params: { site_id: "shop-1" } },
  { tool_id: "wp.clear_cache", risk_tier: "LOGGED", params: { site_id: "shop-1" } },
  { tool_id: "wp.backup_or_update_site", risk_tier: "CONFIRMED", params: { site_id: "shop-1", operation: "backup" } },
  { tool_id: "mailmon.check_blacklist_dns", risk_tier: "SILENT", params: { domain: "example.com" } },
  { tool_id: "mailmon.mail_queue_status", risk_tier: "SILENT", params: {} },
  { tool_id: "mailmon.pause_sending", risk_tier: "CONFIRMED", params: { domain: "example.com" } },
];

function stubServer(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const record = {
        method: req.method, url: req.url, headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(record);
      handler(record, res, requests.length);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const noSleep = async () => {};

describe("mock mode (offline)", () => {
  test("all 9 product tools return labelled deterministic fixtures, zero fetch", async () => {
    let fetches = 0;
    const registry = new ConnectorRegistry({
      mockAll: true,
      fetchImpl: async () => { fetches++; throw new Error("must not fetch in mock mode"); },
    });
    for (const action of PRODUCT_ACTIONS) {
      const result = await registry.execute(action);
      assert.equal(result.ok, true, action.tool_id);
      assert.equal(result.mock, true, action.tool_id);
      assert.equal(result.tool_id, action.tool_id);
      assert.equal(typeof result.data, "object");
    }
    assert.equal(fetches, 0);
    assert.deepEqual(registry.describe(),
      { kella: "mock", wp: "mock", mailmon: "mock", vps: "mock", pc: "not_connected", mail: "mock", jobs: "live" }); // public job APIs: never mocked
  });

  test("unconfigured connector falls back to labelled mock per source", async () => {
    const registry = connectorRegistryFromEnv({});
    const result = await registry.execute(PRODUCT_ACTIONS[0]);
    assert.equal(result.mock, true);
    assert.equal(registry.describe().kella, "mock");
  });

  test("GUARDKO_MOCK_CONNECTORS=1 forces mock even when configured", async () => {
    const registry = connectorRegistryFromEnv({
      GUARDKO_MOCK_CONNECTORS: "1",
      KELLA_API_URL: "https://kella.example.com", KELLA_API_TOKEN: TOKEN,
    });
    assert.equal(registry.describe().kella, "mock");
    assert.equal((await registry.execute(PRODUCT_ACTIONS[0])).mock, true);
  });
});

describe("config validation", () => {
  test("https required except loopback; creds/query/fragment rejected", () => {
    assert.equal(validateConnectorBaseUrl("x", "https://api.example.com/base"),
      "https://api.example.com/base");
    assert.equal(validateConnectorBaseUrl("x", "http://127.0.0.1:9000"), "http://127.0.0.1:9000");
    assert.equal(validateConnectorBaseUrl("x", "http://localhost:9000"), "http://localhost:9000");
    for (const bad of [
      "http://api.example.com", "ftp://api.example.com",
      "https://user:pass@api.example.com", "https://api.example.com?x=1",
      "https://api.example.com#frag", "not a url", "https://api.example.com/%2e%2e/admin",
    ]) {
      assert.throws(() => validateConnectorBaseUrl("x", bad), /https/, bad);
    }
  });

  test("partial env config fails fast; legacy env names accepted", () => {
    assert.throws(() => connectorRegistryFromEnv({ KELLA_API_URL: "https://k.example.com" }),
      /partially configured/);
    assert.throws(() => connectorRegistryFromEnv({ WP_PANEL_API_TOKEN: TOKEN }),
      /partially configured/);
    assert.throws(() => connectorRegistryFromEnv({
      MAILMON_API_URL: "http://mail.example.com", MAILMON_API_TOKEN: TOKEN,
    }), /https/);
    const legacy = connectorRegistryFromEnv({
      KELLA_API_BASE_URL: "https://k.example.com", KELLA_API_KEY: TOKEN,
    });
    assert.equal(legacy.describe().kella, "live");
    assert.equal(legacy.describe().wp, "mock");
  });
});

describe("real mode against local stub server", () => {
  test("auth header, endpoint paths, bodies, idempotency key on writes", async () => {
    const { server, requests, baseUrl } = await stubServer((req, res) =>
      json(res, 200, { ok: true, echoed: req.url }));
    try {
      const registry = new ConnectorRegistry({
        kella: { baseUrl, token: TOKEN },
        wp: { baseUrl, token: TOKEN },
        mailmon: { baseUrl, token: TOKEN },
        sleep: noSleep,
      });
      for (const action of PRODUCT_ACTIONS) {
        const result = await registry.execute(action);
        assert.equal(result.ok, true, `${action.tool_id}: ${JSON.stringify(result)}`);
        assert.equal(result.mock, false);
      }
      assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), [
        "GET /threats/active",
        "GET /audit/summary",
        "POST /block-ip",
        "GET /sites/shop-1/health",
        "POST /sites/shop-1/clear-cache",
        "POST /sites/shop-1/backup-or-update",
        "GET /blacklist-dns?domain=example.com",
        "GET /mail-queue/status",
        "POST /pause-sending",
      ]);
      for (const req of requests) {
        assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
        if (req.method === "POST") assert.ok(req.headers["idempotency-key"]);
        else assert.equal(req.headers["idempotency-key"], undefined);
      }
      assert.deepEqual(JSON.parse(requests[2].body), { ip: "1.2.3.4" });
      assert.deepEqual(JSON.parse(requests[5].body), { operation: "backup" });
      assert.deepEqual(JSON.parse(requests[8].body), { domain: "example.com" });
    } finally { server.close(); }
  });

  test("read retries on 500/429 then succeeds; write never retries", async () => {
    let readCalls = 0;
    const { server, requests, baseUrl } = await stubServer((req, res) => {
      if (req.url === "/threats/active") {
        readCalls++;
        if (readCalls === 1) return json(res, 500, { error: "boom" });
        if (readCalls === 2) return json(res, 429, { error: "slow down" }, { "retry-after": "0" });
        return json(res, 200, { threats: [] });
      }
      return json(res, 500, { error: "write failed" });
    });
    try {
      const registry = new ConnectorRegistry({
        kella: { baseUrl, token: TOKEN }, sleep: noSleep, random: () => 0,
      });
      const read = await registry.execute(PRODUCT_ACTIONS[0]);
      assert.equal(read.ok, true);
      assert.equal(read.attempts, 3);
      const write = await registry.execute(PRODUCT_ACTIONS[2]);
      assert.equal(write.ok, false);
      assert.equal(write.error.code, "http_500");
      assert.equal(write.attempts, 1);
      assert.equal(requests.filter((r) => r.url === "/block-ip").length, 1);
    } finally { server.close(); }
  });

  test("timeout, redirect, oversized, invalid JSON, 4xx mapping; token never leaks", async () => {
    const { server, baseUrl } = await stubServer((req, res) => {
      if (req.url === "/threats/active") return; // hang -> timeout
      if (req.url === "/audit/summary") {
        res.writeHead(302, { location: "http://127.0.0.1/elsewhere" }); return res.end();
      }
      if (req.url === "/mail-queue/status") return json(res, 200, { blob: "x".repeat(5000) });
      if (req.url.startsWith("/blacklist-dns")) return json(res, 200, "not json{");
      if (req.url === "/block-ip") {
        return json(res, 403, { error: `denied for Bearer ${TOKEN} token=${TOKEN}` });
      }
      return json(res, 404, { error: "nope" });
    });
    try {
      const registry = new ConnectorRegistry({
        kella: { baseUrl, token: TOKEN },
        mailmon: { baseUrl, token: TOKEN },
        timeoutMs: 150, maxRetries: 0, maxResponseBytes: 1024, sleep: noSleep,
      });
      const timeout = await registry.execute(PRODUCT_ACTIONS[0]);
      assert.equal(timeout.error.code, "timeout");
      const redirect = await registry.execute(PRODUCT_ACTIONS[1]);
      assert.equal(redirect.error.code, "redirect_not_followed");
      const big = await registry.execute(PRODUCT_ACTIONS[7]);
      assert.equal(big.error.code, "response_too_large");
      const badJson = await registry.execute(PRODUCT_ACTIONS[6]);
      assert.equal(badJson.error.code, "invalid_json");
      const denied = await registry.execute(PRODUCT_ACTIONS[2]);
      assert.equal(denied.error.code, "http_403");
      assert.equal(denied.error.retryable, false);
      assert.ok(!JSON.stringify(denied).includes(TOKEN), "token leaked in error");
    } finally { server.closeAllConnections?.(); server.close(); }
  });

  test("network error on read retries, then structured failure", async () => {
    let calls = 0;
    const registry = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      fetchImpl: async () => { calls++; throw new Error(`dial failed ${TOKEN}`); },
      sleep: noSleep, random: () => 0,
    });
    const result = await registry.execute(PRODUCT_ACTIONS[0]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "network_error");
    assert.equal(calls, 3);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  });
});

describe("gate before external API", () => {
  test("DENY and NEEDS_APPROVAL never fetch; approved CONFIRMED fetches once", async () => {
    let fetches = 0;
    const registry = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      fetchImpl: async () => {
        fetches++;
        return new Response(JSON.stringify({ blocked: true }),
          { status: 200, headers: { "content-type": "application/json" } });
      },
      sleep: noSleep,
    });
    const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });

    const dangerous = await gate.execute(
      { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "1.2.3.4; rm -rf /" } },
      registry.executor);
    assert.equal(dangerous.decision, "DENY");

    const downgrade = await gate.execute(
      { tool_id: "kella.block_ip", risk_tier: "SILENT", params: { ip: "1.2.3.4" } },
      registry.executor);
    assert.equal(downgrade.decision, "DENY");

    const needsApproval = await gate.execute(PRODUCT_ACTIONS[2], registry.executor);
    assert.equal(needsApproval.decision, "NEEDS_APPROVAL");
    assert.equal(fetches, 0, "external API called before gate ALLOW");

    const { approval_token } = gate.requestApproval(PRODUCT_ACTIONS[2]);
    const approved = await gate.execute(
      { ...PRODUCT_ACTIONS[2], approval_token }, registry.executor);
    assert.equal(approved.decision, "ALLOW");
    assert.equal(approved.result.ok, true);
    assert.equal(approved.result.mock, false);
    assert.equal(fetches, 1);
  });
});

describe("vps dispatch (legacy queue + not connected)", () => {
  const metrics = { tool_id: "vps.metrics", risk_tier: "SILENT", params: {} };
  test("not connected -> structured error, never fake success", async () => {
    const result = await new ConnectorRegistry({}).execute(metrics);
    assert.equal(result.ok, false);
    assert.equal(result.mock, false);
    assert.equal(result.error.code, "vps_daemon_not_connected");
  });
  test("queue configured -> queued command without approval token", async () => {
    const queued = [];
    const registry = new ConnectorRegistry({
      vpsQueue: { enqueue: (cmd) => queued.push(cmd) },
      now: () => new Date("2026-12-20T00:00:00Z"),
    });
    const result = await registry.execute(
      { tool_id: "vps.restart_allowlisted_service", risk_tier: "CONFIRMED", params: { service: "nginx" } });
    assert.equal(result.ok, true);
    assert.equal(result.data.queued, true);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].tool_id, "vps.restart_allowlisted_service");
    assert.ok(!JSON.stringify(queued[0]).includes("approval_token"));
    assert.equal(registry.describe().vps, "polling");
  });
});

describe("QA minors hardening", () => {
  test("http client options reject NaN/Infinity/negative/non-integer", async () => {
    const { ConnectorHttpClient } = await import("../dist/index.js");
    const base = { baseUrl: "https://api.example.com", token: TOKEN };
    for (const bad of [
      { timeoutMs: NaN }, { timeoutMs: Infinity }, { timeoutMs: 0 }, { timeoutMs: -5 },
      { maxRetries: NaN }, { maxRetries: Infinity }, { maxRetries: -1 }, { maxRetries: 1.5 },
      { maxResponseBytes: NaN }, { maxResponseBytes: Infinity }, { maxResponseBytes: 0 },
      { baseBackoffMs: NaN }, { baseBackoffMs: Infinity }, { baseBackoffMs: -1 },
      { maxBackoffMs: NaN }, { maxBackoffMs: Infinity }, { maxBackoffMs: -1 },
      { baseBackoffMs: 500, maxBackoffMs: 100 },
    ]) {
      assert.throws(() => new ConnectorHttpClient({ ...base, ...bad }),
        /finite|maxBackoffMs/, JSON.stringify(bad));
    }
    assert.ok(new ConnectorHttpClient({ ...base, timeoutMs: 1, maxRetries: 0,
      maxResponseBytes: 1, baseBackoffMs: 0, maxBackoffMs: 0 }));
    // Registry passes the guards through.
    assert.throws(() => new ConnectorRegistry({
      kella: { baseUrl: "https://k.example.com", token: TOKEN }, maxRetries: NaN,
    }), /finite/);
  });

  test("GUARDKO_MOCK_CONNECTORS strict values", () => {
    const cfg = { KELLA_API_URL: "https://k.example.com", KELLA_API_TOKEN: TOKEN };
    for (const bad of ["yes", "on", "2", "mock", "TRUEE"]) {
      assert.throws(() => connectorRegistryFromEnv(
        { ...cfg, GUARDKO_MOCK_CONNECTORS: bad }), /GUARDKO_MOCK_CONNECTORS/, bad);
    }
    for (const on of ["1", "true", " TRUE "]) {
      assert.equal(connectorRegistryFromEnv(
        { ...cfg, GUARDKO_MOCK_CONNECTORS: on }).describe().kella, "mock", on);
    }
    for (const off of ["0", "false"]) {
      assert.equal(connectorRegistryFromEnv(
        { ...cfg, GUARDKO_MOCK_CONNECTORS: off }).describe().kella, "live", off);
    }
    assert.equal(connectorRegistryFromEnv(cfg).describe().kella, "live");
  });

  test("connector token minimum 16 chars; redaction skips short values", async () => {
    const { redactSensitive } = await import("../dist/index.js");
    assert.throws(() => new ConnectorRegistry({
      kella: { baseUrl: "https://k.example.com", token: "short-token" },
    }), /at least 16/);
    assert.throws(() => connectorRegistryFromEnv({
      KELLA_API_URL: "https://k.example.com", KELLA_API_TOKEN: "123456789012345",
    }), /at least 16/);
    assert.ok(new ConnectorRegistry({
      kella: { baseUrl: "https://k.example.com", token: "1234567890123456" },
    }));
    // Short values are not exact-redacted (would mangle normal text)...
    assert.equal(redactSensitive("error abc happened, ok", ["abc", "ok"]),
      "error abc happened, ok");
    // ...but real-length secrets and credential shapes still are.
    assert.ok(!redactSensitive(`failed ${TOKEN}`, [TOKEN]).includes(TOKEN));
    assert.ok(!redactSensitive("Authorization: Bearer abc", []).includes("abc"));
  });

  test("base URL port, dot segments, link-local/metadata rejected", () => {
    for (const bad of [
      "https://api.example.com:0", "https://api.example.com:65536",
      "https://api.example.com:99999",
      "https://api.example.com/a/../admin", "https://api.example.com/./admin",
      "https://api.example.com/%2e%2e/admin", "https://api.example.com/a/%2E/b",
      "https://169.254.169.254/latest/meta-data", "https://169.254.1.1",
      "http://169.254.169.254", "https://[fd00:ec2::254]",
      "https://[fd00:0ec2:0:0:0:0:0:254]", "https://[fe80::1]",
      "https://[febf::1]", "https://[::ffff:169.254.169.254]",
    ]) {
      assert.throws(() => validateConnectorBaseUrl("x", bad), /https|valid/, bad);
    }
    // Legitimate URLs still pass and normalize cleanly.
    assert.equal(validateConnectorBaseUrl("x", "https://api.example.com:8443/base/"),
      "https://api.example.com:8443/base");
    assert.equal(validateConnectorBaseUrl("x", "https://api.example.com//base//v1"),
      "https://api.example.com/base/v1");
    assert.equal(validateConnectorBaseUrl("x", "https://[2606:4700::1]/base"),
      "https://[2606:4700::1]/base");
    assert.equal(validateConnectorBaseUrl("x", "http://127.0.0.1:9000/base"),
      "http://127.0.0.1:9000/base");
  });
});
