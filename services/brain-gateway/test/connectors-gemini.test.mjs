import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ConnectorHttpClient,
  ConnectorRegistry,
  connectorRegistryFromEnv,
  gatewayFromEnv,
} from "../dist/index.js";

const TOKEN = "connector-test-token-abcdef";
const THREATS = { tool_id: "kella.get_active_threats", risk_tier: "SILENT", params: {} };
const noSleep = async () => {};
const jsonResponse = (status, body, headers = {}) =>
  new Response(JSON.stringify(body),
    { status, headers: { "content-type": "application/json", ...headers } });

describe("Gemini minors: body-stream timeout", () => {
  test("stalled body stream after headers -> code timeout, not a hang", async () => {
    const registry = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      timeoutMs: 60, maxRetries: 0, sleep: noSleep,
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"threats":'));
          // Never close: headers arrived, body stalls forever.
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const result = await registry.execute(THREATS);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "timeout");
    assert.equal(result.error.status, 200);
    assert.equal(result.error.retryable, true);
    assert.equal(result.attempts, 1);
  });

  test("hanging response.text() fallback -> code timeout", async () => {
    const client = new ConnectorHttpClient({
      baseUrl: "https://kella.example.com", token: TOKEN,
      timeoutMs: 60, maxRetries: 0, sleep: noSleep,
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: null,
        text: () => new Promise(() => {}), // never settles
      }),
    });
    const result = await client.request({
      method: "GET", path: "/threats/active", idempotent: true,
      toolId: "kella.get_active_threats",
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "timeout");
  });
});

describe("Gemini minors: Retry-After trim", () => {
  async function delaysFor(retryAfter) {
    const delays = [];
    let calls = 0;
    const registry = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      baseBackoffMs: 200, maxBackoffMs: 1500, random: () => 0,
      sleep: async (ms) => { delays.push(ms); },
      fetchImpl: async () => (++calls === 1
        ? jsonResponse(429, { error: "slow down" }, { "retry-after": retryAfter })
        : jsonResponse(200, { threats: [] })),
    });
    const result = await registry.execute(THREATS);
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 2);
    return delays;
  }

  test("padded delay-seconds honored and capped", async () => {
    assert.deepEqual(await delaysFor(" 2 "), [1500]); // 2000ms capped at maxBackoff
    assert.deepEqual(await delaysFor("\t1 "), [1000]);
  });

  test("explicit 0 means immediate retry; whitespace-only falls back", async () => {
    assert.deepEqual(await delaysFor(" 0 "), [0]);
    // Whitespace-only must not parse as 0: exponential fallback (200 + 0 jitter).
    assert.deepEqual(await delaysFor("   "), [200]);
    assert.deepEqual(await delaysFor("not-a-date"), [200]);
  });
});

describe("Gemini minors: ok:false mapping", () => {
  test("200 with ok:false -> connector_error, no retry, token redacted", async () => {
    let calls = 0;
    const registry = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      sleep: noSleep,
      fetchImpl: async () => {
        calls++;
        return jsonResponse(200, { ok: false, error: `upstream refused Bearer ${TOKEN}` });
      },
    });
    const result = await registry.execute(THREATS);
    assert.equal(result.ok, false);
    assert.equal(result.mock, false);
    assert.equal(result.error.code, "connector_error");
    assert.equal(result.error.status, 200);
    assert.equal(result.error.retryable, false);
    assert.equal(result.attempts, 1);
    assert.equal(calls, 1, "ok:false read must not retry");
    assert.ok(!JSON.stringify(result).includes(TOKEN), "token leaked in error");
  });

  test("ok:false without detail and nested error message", async () => {
    const bare = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      sleep: noSleep,
      fetchImpl: async () => jsonResponse(200, { ok: false }),
    });
    const bareResult = await bare.execute(THREATS);
    assert.equal(bareResult.error.code, "connector_error");
    assert.match(bareResult.error.message, /ok:false/);

    const nested = new ConnectorRegistry({
      kella: { baseUrl: "https://kella.example.com", token: TOKEN },
      sleep: noSleep,
      fetchImpl: async () =>
        jsonResponse(200, { ok: false, error: { message: "panel offline" } }),
    });
    assert.equal((await nested.execute(THREATS)).error.message, "panel offline");
  });
});

describe("Gemini minors: GUARDKO_REQUIRE_LIVE_CONNECTORS", () => {
  const kellaOnly = { KELLA_API_URL: "https://k.example.com", KELLA_API_TOKEN: TOKEN };
  const allLive = {
    ...kellaOnly,
    WP_PANEL_API_URL: "https://wp.example.com", WP_PANEL_API_TOKEN: TOKEN,
    MAILMON_API_URL: "https://mail.example.com", MAILMON_API_TOKEN: TOKEN,
  };

  test("strict values like the mock flag", () => {
    for (const bad of ["yes", "on", "2", "live"]) {
      assert.throws(() => connectorRegistryFromEnv(
        { ...allLive, GUARDKO_REQUIRE_LIVE_CONNECTORS: bad }),
        /GUARDKO_REQUIRE_LIVE_CONNECTORS/, bad);
    }
    for (const on of ["1", "true", " TRUE "]) {
      assert.deepEqual(connectorRegistryFromEnv(
        { ...allLive, GUARDKO_REQUIRE_LIVE_CONNECTORS: on }).describe(),
        { kella: "live", wp: "live", mailmon: "live", vps: "not_connected", pc: "not_connected", mail: "mock", jobs: "live" }, on);
    }
    for (const off of ["0", "false"]) {
      assert.equal(connectorRegistryFromEnv(
        { GUARDKO_REQUIRE_LIVE_CONNECTORS: off }).describe().kella, "mock", off);
    }
  });

  test("unconfigured connector fails construction, naming the missing sources", () => {
    assert.throws(() => connectorRegistryFromEnv(
      { ...kellaOnly, GUARDKO_REQUIRE_LIVE_CONNECTORS: "1" }),
      /REQUIRE_LIVE_CONNECTORS=1 but connector\(s\) unconfigured.*wp, mailmon/);
    assert.throws(() => connectorRegistryFromEnv(
      { GUARDKO_REQUIRE_LIVE_CONNECTORS: "1" }), /kella, wp, mailmon/);
    // Programmatic option behaves the same.
    assert.throws(() => new ConnectorRegistry({ requireLiveConnectors: true }),
      /unconfigured/);
  });

  test("mock mode conflicts with require-live", () => {
    assert.throws(() => connectorRegistryFromEnv({
      ...allLive,
      GUARDKO_REQUIRE_LIVE_CONNECTORS: "1",
      GUARDKO_MOCK_CONNECTORS: "1",
    }), /conflicts with mock/);
  });
});

describe("Gemini minors: gatewayFromEnv execute through registry", () => {
  test("env-wired gateway executes live connector via /v1/execute", async () => {
    const requests = [];
    const stub = createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threats: [{ id: "t-1" }], count: 1 }));
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${stub.address().port}`;
    const dir = await mkdtemp(join(tmpdir(), "guardko-gemini-"));
    const apiToken = "brain-api-token-0123456789abcdef";
    const gateway = gatewayFromEnv({
      BRAIN_API_TOKEN: apiToken,
      KELLA_APPROVAL_SECRET: "test-approval-secret-0123456789abcdef",
      KELLA_AUDIT_LOG_PATH: join(dir, "audit.jsonl"),
      KELLA_API_URL: baseUrl, KELLA_API_TOKEN: TOKEN,
      WP_PANEL_API_URL: baseUrl, WP_PANEL_API_TOKEN: TOKEN,
      MAILMON_API_URL: baseUrl, MAILMON_API_TOKEN: TOKEN,
      GUARDKO_REQUIRE_LIVE_CONNECTORS: "1",
    });
    try {
      const port = await gateway.listen(0, "127.0.0.1");
      const response = await fetch(`http://127.0.0.1:${port}/v1/execute`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(THREATS),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.decision, "ALLOW");
      assert.equal(body.result.ok, true);
      assert.equal(body.result.mock, false, "env gateway must run the live registry");
      assert.deepEqual(body.result.data, { threats: [{ id: "t-1" }], count: 1 });
      assert.equal(requests.length, 1);
      assert.equal(`${requests[0].method} ${requests[0].url}`, "GET /threats/active");
      assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
    } finally {
      await gateway.close();
      stub.closeAllConnections?.();
      stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("require-live with missing connector fails gateway startup", () => {
    assert.throws(() => gatewayFromEnv({
      BRAIN_API_TOKEN: "brain-api-token-0123456789abcdef",
      KELLA_APPROVAL_SECRET: "test-approval-secret-0123456789abcdef",
      GUARDKO_REQUIRE_LIVE_CONNECTORS: "1",
    }), /REQUIRE_LIVE_CONNECTORS=1 but connector\(s\) unconfigured/);
  });
});
