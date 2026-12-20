import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  BrainState,
  FileAuditLog,
  GeminiLlmRouter,
  InMemoryAuditLog,
  KellaGate,
  assertDistinctSecrets,
  clientIp,
  createBrainGateway,
  gatewayFromEnv,
  nonPublicIpCategory,
  redactToolResult,
  resolveMobileLinkSecret,
  verifyAuditChain,
} from "../dist/index.js";
import { validateEventContract } from "../../../packages/contracts/dist/index.js";

const API = "batch-c-api-token-0123456789abcdef";
const APPROVAL = "batch-c-approval-secret-0123456789";
const MOBILE = "batch-c-mobile-secret-0123456789ab";
const VPS = "batch-c-vps-token-0123456789abcdef";

function tmpAuditPath() {
  const dir = mkdtempSync(join(tmpdir(), "guardko-batch-c-"));
  return { dir, path: join(dir, "audit.jsonl") };
}

function baseEnv(path, extra = {}) {
  return {
    BRAIN_API_TOKEN: API,
    KELLA_APPROVAL_SECRET: APPROVAL,
    MOBILE_LINK_SECRET: MOBILE,
    VPS_AGENT_TOKEN: VPS,
    KELLA_AUDIT_LOG_PATH: path,
    GUARDKO_MOCK_CONNECTORS: "1",
    GUARDKO_MOCK_WHATSAPP: "1",
    ...extra,
  };
}

async function startGateway(options = {}) {
  const gate = new KellaGate({
    secret: APPROVAL, auditLog: new InMemoryAuditLog(),
  });
  const gateway = createBrainGateway({
    apiToken: API,
    gate,
    mobileLinkSecret: MOBILE,
    warn: () => {},
    ...options,
  });
  const port = await gateway.listen(0, "127.0.0.1");
  return { gateway, base: `http://127.0.0.1:${port}` };
}

async function req(base, path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${API}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE etc. */ }
  return { status: res.status, json, text, headers: res.headers };
}

const silentMetrics = { tool_id: "vps.metrics", risk_tier: "SILENT", params: {} };

describe("Batch C: secret distinctness, no default reuse", () => {
  test("gatewayFromEnv fails startup for every colliding pair", () => {
    const { dir, path } = tmpAuditPath();
    try {
      const pairs = [
        ["BRAIN_API_TOKEN", "KELLA_APPROVAL_SECRET"],
        ["BRAIN_API_TOKEN", "MOBILE_LINK_SECRET"],
        ["BRAIN_API_TOKEN", "VPS_AGENT_TOKEN"],
        ["KELLA_APPROVAL_SECRET", "MOBILE_LINK_SECRET"],
        ["KELLA_APPROVAL_SECRET", "VPS_AGENT_TOKEN"],
        ["MOBILE_LINK_SECRET", "VPS_AGENT_TOKEN"],
      ];
      for (const [a, b] of pairs) {
        const env = baseEnv(path);
        env[b] = env[a];
        assert.throws(
          () => gatewayFromEnv(env),
          (error) => error.message.includes(a) &&
            error.message.includes(b) &&
            !error.message.includes(env[a]),
          `${a} == ${b} must fail startup naming the pair, not the value`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("distinct secrets start; unset VPS token keeps documented fallback", async () => {
    const { dir, path } = tmpAuditPath();
    const gateway = gatewayFromEnv(baseEnv(path, { VPS_AGENT_TOKEN: "" }));
    try {
      const port = await gateway.listen(0, "127.0.0.1");
      // Fallback: daemon poll accepts the Brain token when no
      // dedicated VPS_AGENT_TOKEN is configured (documented choice).
      const poll = await req(
        `http://127.0.0.1:${port}`, "/v1/vps/commands/poll?agent_id=vps-1");
      assert.equal(poll.status, 200);
    } finally {
      await gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unset MOBILE_LINK_SECRET: ephemeral + warning, strict prod fails", async () => {
    const warnings = [];
    const resolved = resolveMobileLinkSecret({}, (m) => warnings.push(m));
    assert.equal(resolved.ephemeral, true);
    assert.ok(resolved.secret.length >= 32);
    assert.match(warnings.join("\n"), /ephemeral/);
    assert.throws(
      () => resolveMobileLinkSecret({ GUARDKO_STRICT_PRODUCTION: "1" }, () => {}),
      /MOBILE_LINK_SECRET is required in strict production/);
    assert.throws(
      () => resolveMobileLinkSecret(
        { GUARDKO_REQUIRE_MOBILE_LINK_SECRET: "1" }, () => {}),
      /MOBILE_LINK_SECRET is required/);
    assert.throws(
      () => resolveMobileLinkSecret({ MOBILE_LINK_SECRET: "short" }, () => {}),
      /at least 16/);
    const configured = resolveMobileLinkSecret(
      { MOBILE_LINK_SECRET: MOBILE }, () => {});
    assert.deepEqual(configured, { secret: MOBILE, ephemeral: false });

    const { dir, path } = tmpAuditPath();
    try {
      assert.throws(
        () => gatewayFromEnv(baseEnv(path, {
          MOBILE_LINK_SECRET: "", GUARDKO_STRICT_PRODUCTION: "1",
        })),
        /MOBILE_LINK_SECRET is required/);
      const seen = [];
      const originalWarn = console.warn;
      console.warn = (m) => seen.push(String(m));
      let gateway;
      try {
        gateway = gatewayFromEnv(baseEnv(path, { MOBILE_LINK_SECRET: "" }));
      } finally { console.warn = originalWarn; }
      assert.match(seen.join("\n"), /MOBILE_LINK_SECRET is not set/);
      await gateway.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("createBrainGateway: distinctness + ephemeral mobile secret", async () => {
    const gate = new KellaGate({
      secret: APPROVAL, auditLog: new InMemoryAuditLog(),
    });
    assert.throws(
      () => createBrainGateway({ apiToken: API, gate, mobileLinkSecret: API }),
      /MOBILE_LINK_SECRET must be distinct from BRAIN_API_TOKEN/);
    assert.throws(
      () => createBrainGateway({ apiToken: API, gate, vpsAgentToken: API }),
      /VPS_AGENT_TOKEN must be distinct from BRAIN_API_TOKEN/);
    const warnings = [];
    const gateway = createBrainGateway({
      apiToken: API, gate, warn: (m) => warnings.push(m),
    });
    assert.match(warnings.join("\n"), /ephemeral/);
    await gateway.listen(0, "127.0.0.1");
    await gateway.close();
    assert.throws(
      () => assertDistinctSecrets([
        { name: "A", value: " same-value-0123456789 " },
        { name: "B", value: "same-value-0123456789" },
      ]),
      /B must be distinct from A/);
  });
});

describe("Batch C: general rate limits + trust proxy + server limits", () => {
  test("execute/events/heartbeat/chat per-IP limits return 429", async () => {
    const { gateway, base } = await startGateway({
      rateLimits: {
        execute: { perIp: 2 }, events: { perIp: 2 }, heartbeat: { perIp: 2 },
      },
      chatRateLimitPerMinute: 2,
    });
    try {
      for (let i = 0; i < 2; i++) {
        assert.equal((await req(base, "/v1/execute",
          { method: "POST", body: silentMetrics })).status, 200);
        assert.equal((await req(base, "/v1/events/ingest", {
          method: "POST",
          body: { source: "kella", severity: "info", summary: "ok" },
        })).status, 201);
        assert.equal((await req(base, "/v1/desktop/heartbeat",
          { method: "POST", body: {} })).status, 200);
        assert.equal((await req(base, "/v1/chat",
          { method: "POST", body: { message: "hi" } })).status, 201);
      }
      const limited = [
        await req(base, "/v1/execute", { method: "POST", body: silentMetrics }),
        await req(base, "/v1/events/ingest", {
          method: "POST",
          body: { source: "kella", severity: "info", summary: "ok" },
        }),
        await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} }),
        await req(base, "/v1/chat", { method: "POST", body: { message: "hi" } }),
      ];
      for (const r of limited) {
        assert.equal(r.status, 429);
        assert.ok(Number(r.headers.get("retry-after")) >= 1);
      }
    } finally { await gateway.close(); }
  });

  test("global limit binds across IPs; trust proxy scopes per-IP", async () => {
    const { gateway, base } = await startGateway({
      trustProxy: true,
      rateLimits: { execute: { perIp: 100, global: 2 } },
    });
    try {
      for (const ip of ["198.18.0.1", "198.18.0.2"]) {
        // (TEST-NET-style keys are just rate-limit identities here.)
        const r = await req(base, "/v1/execute", {
          method: "POST", body: silentMetrics,
          headers: { "x-forwarded-for": `${ip}, 10.0.0.1` },
        });
        assert.equal(r.status, 200, ip);
      }
      const third = await req(base, "/v1/execute", {
        method: "POST", body: silentMetrics,
        headers: { "x-forwarded-for": "198.18.0.3" },
      });
      assert.equal(third.status, 429, "global cap binds a fresh IP");
    } finally { await gateway.close(); }

    const perIp = await startGateway({
      trustProxy: true,
      rateLimits: { execute: { perIp: 2, global: 100 } },
    });
    try {
      const as = (ip) => req(perIp.base, "/v1/execute", {
        method: "POST", body: silentMetrics,
        headers: { "x-forwarded-for": ip },
      });
      assert.equal((await as("8.8.8.8")).status, 200);
      assert.equal((await as("8.8.8.8")).status, 200);
      assert.equal((await as("8.8.8.8")).status, 429);
      assert.equal((await as("9.9.9.9")).status, 200,
        "different first hop = different per-IP bucket");
    } finally { await perIp.gateway.close(); }

    const noTrust = await startGateway({
      rateLimits: { execute: { perIp: 2, global: 100 } },
    });
    try {
      const as = (ip) => req(noTrust.base, "/v1/execute", {
        method: "POST", body: silentMetrics,
        headers: { "x-forwarded-for": ip },
      });
      assert.equal((await as("8.8.8.8")).status, 200);
      assert.equal((await as("9.9.9.9")).status, 200);
      assert.equal((await as("1.1.1.1")).status, 429,
        "XFF ignored without GUARDKO_TRUST_PROXY");
    } finally { await noTrust.gateway.close(); }
  });

  test("clientIp: first hop only when trusted and parseable", () => {
    const fake = (xff) => ({
      socket: { remoteAddress: "127.0.0.1" },
      headers: xff === undefined ? {} : { "x-forwarded-for": xff },
    });
    assert.equal(clientIp(fake("8.8.8.8, 10.0.0.1"), true), "8.8.8.8");
    assert.equal(clientIp(fake("8.8.8.8, 10.0.0.1"), false), "127.0.0.1");
    assert.equal(clientIp(fake("not-an-ip"), true), "127.0.0.1");
    assert.equal(clientIp(fake(undefined), true), "127.0.0.1");
    assert.equal(clientIp(fake("2606:4700:4700::1111"), true),
      "2606:4700:4700::1111");
  });

  test("stream open-rate + concurrent cap", async () => {
    const { gateway, base } = await startGateway({
      rateLimits: { stream: { perIp: 100, global: 100 } },
      streamMaxConcurrentPerIp: 1,
    });
    const controllers = [];
    const openStream = async () => {
      const controller = new AbortController();
      controllers.push(controller);
      const res = await fetch(`${base}/v1/stream`, {
        headers: { authorization: `Bearer ${API}` },
        signal: controller.signal,
      });
      return res;
    };
    try {
      const first = await openStream();
      assert.equal(first.status, 200);
      const second = await openStream();
      assert.equal(second.status, 429, "second concurrent stream denied");
      await second.text().catch(() => "");
      controllers[0].abort();
      // Slot frees on close; poll briefly for the server to see it.
      let reopened = null;
      for (let i = 0; i < 50 && reopened?.status !== 200; i++) {
        await new Promise((r) => setTimeout(r, 20));
        reopened = await openStream();
        if (reopened.status !== 200) await reopened.text().catch(() => "");
      }
      assert.equal(reopened.status, 200, "slot released after close");
    } finally {
      for (const c of controllers) c.abort();
      await gateway.close();
    }
  });

  test("server headersTimeout/requestTimeout/maxConnections set", async () => {
    const { gateway } = await startGateway();
    try {
      assert.equal(gateway.server.headersTimeout, 10_000);
      assert.equal(gateway.server.requestTimeout, 120_000);
      assert.equal(gateway.server.maxConnections, 256);
    } finally { await gateway.close(); }
    const custom = await startGateway({
      serverLimits: {
        headersTimeoutMs: 2_000, requestTimeoutMs: 30_000, maxConnections: 8,
      },
    });
    try {
      assert.equal(custom.gateway.server.headersTimeout, 2_000);
      assert.equal(custom.gateway.server.requestTimeout, 30_000);
      assert.equal(custom.gateway.server.maxConnections, 8);
    } finally { await custom.gateway.close(); }
    const gate = new KellaGate({
      secret: APPROVAL, auditLog: new InMemoryAuditLog(),
    });
    assert.throws(
      () => createBrainGateway({
        apiToken: API, gate, mobileLinkSecret: MOBILE,
        serverLimits: { headersTimeoutMs: 5_000, requestTimeoutMs: 5_000 },
      }),
      /serverLimits/);
  });
});

describe("Batch C: event summary cap 500", () => {
  test("contract rejects >500, accepts 500; HTTP ingest 400", async () => {
    const ok = validateEventContract({
      source: "kella", severity: "warn", summary: "x".repeat(500),
    });
    assert.equal(ok.ok, true);
    const bad = validateEventContract({
      source: "kella", severity: "warn", summary: "x".repeat(501),
    });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(";"), /at most 500/);

    const { gateway, base } = await startGateway();
    try {
      const rejected = await req(base, "/v1/events/ingest", {
        method: "POST",
        body: { source: "kella", severity: "warn", summary: "y".repeat(501) },
      });
      assert.equal(rejected.status, 400);
      const accepted = await req(base, "/v1/events/ingest", {
        method: "POST",
        body: { source: "kella", severity: "warn", summary: "y".repeat(500) },
      });
      assert.equal(accepted.status, 201);
    } finally { await gateway.close(); }
  });

  test("BrainState truncates defensively for direct callers", () => {
    const state = new BrainState();
    const brief = state.ingestEvent({
      source: "kella", severity: "critical", summary: "z".repeat(600),
    });
    assert.equal(brief.summary.length, 500);
    assert.equal(state.characterState().bubble_text.length, 500);
  });
});

describe("Batch C: block_ip non-public guardrail", () => {
  test("classification table", () => {
    const cases = [
      ["0.0.0.0", "unspecified"], ["0.1.2.3", "unspecified"],
      ["127.0.0.1", "loopback"], ["127.53.0.1", "loopback"],
      ["10.0.0.5", "private"], ["172.16.0.1", "private"],
      ["172.31.255.1", "private"], ["192.168.1.1", "private"],
      ["100.64.0.1", "private"],
      ["169.254.169.254", "link-local"],
      ["224.0.0.1", "multicast"], ["239.1.1.1", "multicast"],
      ["240.0.0.1", "reserved"], ["255.255.255.255", "reserved"],
      ["192.0.2.1", "reserved"], ["198.51.100.1", "reserved"],
      ["203.0.113.7", "reserved"], ["198.18.0.1", "reserved"],
      ["::", "unspecified"], ["::1", "loopback"],
      ["fe80::1", "link-local"], ["fd00::1", "private"],
      ["fc00::1", "private"], ["ff02::1", "multicast"],
      ["2001:db8::1", "reserved"],
      ["::ffff:127.0.0.1", "loopback"],
      ["::ffff:10.0.0.1", "private"],
      ["64:ff9b::a00:1", "private"], // NAT64 embedding 10.0.0.1
      ["8.8.8.8", null], ["1.2.3.4", null], ["185.199.108.7", null],
      ["172.32.0.1", null], ["::ffff:8.8.8.8", null],
      ["2606:4700:4700::1111", null],
    ];
    for (const [ip, expected] of cases) {
      assert.equal(nonPublicIpCategory(ip), expected, ip);
    }
  });

  test("gate DENY (audited, no approval, executor never runs)", async () => {
    const auditLog = new InMemoryAuditLog();
    const gate = new KellaGate({ secret: APPROVAL, auditLog });
    let calls = 0;
    for (const ip of ["127.0.0.1", "192.168.1.1", "169.254.169.254",
      "224.0.0.1", "0.0.0.0", "::1", "fe80::1", "203.0.113.7"]) {
      const action = {
        tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip },
      };
      const r = await gate.execute(action, async () => { calls++; });
      assert.equal(r.decision, "DENY", ip);
      assert.match(r.reason, /refuses .* IP addresses/);
      assert.equal(gate.requestApproval(action).ok, false, ip);
    }
    assert.equal(calls, 0);
    assert.ok(auditLog.entries().every((e) => e.decision === "DENY"));
    const ok = await gate.execute(
      { tool_id: "kella.block_ip", risk_tier: "CONFIRMED",
        params: { ip: "185.199.108.7" } },
      async () => { calls++; });
    assert.equal(ok.decision, "NEEDS_APPROVAL");
    assert.equal(calls, 0);
  });
});

describe("Batch C: audit fsync/rotation/hash-chain/completion", () => {
  const entry = (reason) => ({
    ts: new Date().toISOString(), tool_id: "vps.metrics",
    risk_tier: "SILENT", decision: "ALLOW", reason,
    params_hash: null, param_keys: [],
  });

  test("chain links, verifies, tamper breaks it, restart continues", () => {
    const { dir, path } = tmpAuditPath();
    try {
      const log = new FileAuditLog(path);
      log.append(entry("one"));
      // Durable synchronously (write + fsync) before append returns.
      assert.match(readFileSync(path, "utf8"), /"one"/);
      log.append(entry("two"));
      const entries = log.readRecent(10);
      assert.equal(entries[0].prev_hash, null);
      assert.equal(entries[1].prev_hash, entries[0].hash);
      assert.equal(verifyAuditChain(entries), true);
      const tampered = entries.map((e, i) =>
        i === 0 ? { ...e, reason: "forged" } : e);
      assert.equal(verifyAuditChain(tampered), false);
      const reopened = new FileAuditLog(path);
      reopened.append(entry("three"));
      const all = reopened.readRecent(10);
      assert.equal(all[2].prev_hash, entries[1].hash);
      assert.equal(verifyAuditChain(all), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("close() is idempotent, append after close throws, chain intact", () => {
    const { dir, path } = tmpAuditPath();
    try {
      const log = new FileAuditLog(path);
      log.append(entry("before-close"));
      log.close();
      log.close(); // second close is a no-op, not an error
      assert.throws(() => log.append(entry("after-close")), /is closed/);
      const reopened = new FileAuditLog(path);
      reopened.append(entry("after-reopen"));
      reopened.close();
      const check = new FileAuditLog(path);
      const entries = check.readRecent(10);
      check.close();
      assert.deepEqual(entries.map((e) => e.reason),
        ["before-close", "after-reopen"]);
      assert.equal(verifyAuditChain(entries), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("gateway close() releases the audit log (shutdown wiring)", async () => {
    const { dir, path } = tmpAuditPath();
    try {
      const gateway = gatewayFromEnv(baseEnv(path));
      const port = await gateway.listen(0, "127.0.0.1");
      const executed = await req(`http://127.0.0.1:${port}`, "/v1/execute",
        { method: "POST", body: silentMetrics });
      assert.equal(executed.status, 200);
      await gateway.close();
      await gateway.close(); // shutdown is idempotent end-to-end
      const check = new FileAuditLog(path);
      const entries = check.readRecent(10);
      check.close();
      assert.ok(entries.length >= 2, "ALLOW + COMPLETED persisted");
      assert.equal(verifyAuditChain(entries), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("size rotation keeps bounded files and an intact chain window", () => {
    const { dir, path } = tmpAuditPath();
    try {
      const log = new FileAuditLog(path, { maxBytes: 700, maxFiles: 2 });
      for (let i = 0; i < 30; i++) log.append(entry(`entry-${i}`));
      assert.equal(existsSync(`${path}.1`), true);
      assert.equal(existsSync(`${path}.3`), false, "rotation is bounded");
      const recent = log.readRecent(100);
      assert.ok(recent.length < 30, "oldest rotated away");
      assert.equal(recent.at(-1).reason, "entry-29");
      assert.equal(verifyAuditChain(recent), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("completion entry after success and failure outcomes", async () => {
    const auditLog = new InMemoryAuditLog();
    const gate = new KellaGate({ secret: APPROVAL, auditLog });
    const ok = await gate.execute(silentMetrics, async () => ({ done: true }));
    assert.equal(ok.decision, "ALLOW");
    assert.deepEqual(auditLog.entries().map((e) => e.decision),
      ["ALLOW", "COMPLETED"]);
    assert.match(auditLog.entries()[1].reason, /execution completed/);
    assert.equal(verifyAuditChain(auditLog.entries()), true);

    const failLog = new InMemoryAuditLog();
    const failGate = new KellaGate({ secret: APPROVAL, auditLog: failLog });
    const failed = await failGate.execute(silentMetrics, async () => {
      throw new Error("connector down password=hunter2");
    });
    assert.equal(failed.decision, "ALLOW");
    assert.ok(failed.execution_error);
    assert.deepEqual(failLog.entries().map((e) => e.decision),
      ["ALLOW", "COMPLETED"]);
    assert.match(failLog.entries()[1].reason, /execution failed/);
    assert.ok(!JSON.stringify(failLog.entries()).includes("hunter2"));

    // Completion-append failure is surfaced, result still returned.
    const flaky = {
      append(e) { if (e.decision === "COMPLETED") throw new Error("disk full"); },
    };
    const flakyGate = new KellaGate({ secret: APPROVAL, auditLog: flaky });
    const surfaced = await flakyGate.execute(
      { tool_id: "wp.clear_cache", risk_tier: "LOGGED",
        params: { site_id: "site-1" } },
      async () => "done");
    assert.equal(surfaced.decision, "ALLOW");
    assert.equal(surfaced.result, "done");
    assert.match(surfaced.audit_error, /disk full/);
  });
});

describe("Batch C: LLM tool-result redaction", () => {
  test("deep redaction: strings, sensitive keys, cycles", () => {
    const cyclic = { note: "Bearer abcdefghijklmnop" };
    cyclic.self = cyclic;
    const redacted = redactToolResult({
      log: "Authorization: Bearer tok123456 password=hunter2 " +
        "api_key=key123456 token: tok999",
      nested: { api_key: "raw-secret-value", count: 3, ok: true },
      list: ["sk-1234567890abcdefghij", "plain"],
      cyclic,
    });
    const text = JSON.stringify(redacted);
    for (const leaked of ["tok123456", "hunter2", "key123456", "tok999",
      "raw-secret-value", "sk-1234567890abcdefghij", "abcdefghijklmnop"]) {
      assert.ok(!text.includes(leaked), `leaked ${leaked}`);
    }
    assert.equal(redacted.nested.count, 3);
    assert.equal(redacted.nested.ok, true);
    assert.ok(text.includes("[redacted]"));
  });

  test("Gemini functionResponse carries no tool-result secrets", async () => {
    const requests = [];
    let round = 0;
    const fetchImpl = async (url, init) => {
      requests.push(JSON.parse(init.body));
      round++;
      const parts = round === 1
        ? [{ functionCall: { name: "vps.metrics", args: {} } }]
        : [{ text: "done" }];
      return new Response(
        JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }),
        { status: 200, headers: { "content-type": "application/json" } });
    };
    const router = new GeminiLlmRouter({
      apiKey: "batch-c-gemini-key-0123456789abcdef",
      fetchImpl,
    });
    const reply = await router.reply({
      history: [],
      message: "metrics?",
      executeTool: async () => ({
        decision: "ALLOW",
        result: {
          log: "Authorization: Bearer daemon-token-123 password=hunter2",
          api_key: "connector-key-456",
          cpu_percent: 12,
        },
      }),
    });
    assert.equal(reply.text, "done");
    const sent = JSON.stringify(requests[1]);
    for (const leaked of ["daemon-token-123", "hunter2", "connector-key-456"]) {
      assert.ok(!sent.includes(leaked), `Gemini request leaked ${leaked}`);
    }
    assert.ok(sent.includes("[redacted]"));
    assert.ok(sent.includes("cpu_percent"));
  });
});
