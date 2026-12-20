import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BrainState,
  ChatRateLimiter,
  DEFAULT_GEMINI_MODEL,
  GeminiLlmRouter,
  InMemoryAuditLog,
  KellaGate,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_CALLS_TOTAL,
  createBrainGateway,
  geminiFunctionDeclarations,
  geminiLlmFromEnv,
  historyToContents,
  isPrivateOrNonPublicHost,
} from "../dist/index.js";

const API_TOKEN = "test-brain-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";
const GEMINI_KEY = "test-gemini-key-0123456789abcdefXYZ";

function geminiResponse(parts) {
  return new Response(
    JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}
const textPart = (text) => [{ text }];
const callPart = (name, args = {}) => [{ functionCall: { name, args } }];

/** Gateway with a stub Gemini fetch; `script` is an array of part-arrays. */
async function makeGateway(
  script, { executor, chatRateLimitPerMinute, chatGlobalRateLimitPerMinute } = {}) {
  const requests = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    const parts = typeof script === "function" ? script(i) : script[Math.min(i, script.length - 1)];
    i++;
    return parts instanceof Response ? parts : geminiResponse(parts);
  };
  const executed = [];
  const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });
  const gateway = createBrainGateway({
    apiToken: API_TOKEN,
    gate,
    state: new BrainState(),
    llm: new GeminiLlmRouter({ apiKey: GEMINI_KEY, fetchImpl }),
    executor: executor ?? (async (action) => {
      executed.push(action);
      return { ok: true, tool_id: action.tool_id, mock: true, data: { cpu: 12 } };
    }),
    ...(chatRateLimitPerMinute ? { chatRateLimitPerMinute } : {}),
    ...(chatGlobalRateLimitPerMinute ? { chatGlobalRateLimitPerMinute } : {}),
  });
  const port = await gateway.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const req = async (path, body) => {
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };
  return { gateway, requests, executed, req, chat: (m) => req("/v1/chat", { message: m }) };
}

describe("gemini llm router", () => {
  test("text reply: key in header only, 12 declarations, persona + history sent", async () => {
    const { gateway, requests, chat } = await makeGateway([textPart("Sob thik ache bro.")]);
    try {
      const r = await chat("server obostha ki?");
      assert.equal(r.status, 201);
      assert.equal(r.json.reply.text, "Sob thik ache bro.");
      assert.equal(r.json.llm.mock, false);
      assert.equal(r.json.llm.model, "gemini-3.5-flash-lite");
      const { url, init, body } = requests[0];
      assert.ok(!url.includes(GEMINI_KEY), "key must not be in URL");
      assert.match(url, /\/models\/gemini-3\.5-flash-lite:generateContent$/);
      assert.equal(init.headers["x-goog-api-key"], GEMINI_KEY);
      assert.equal(init.redirect, "manual");
      assert.match(body.systemInstruction.parts[0].text, /approval card/);
      assert.match(body.systemInstruction.parts[0].text, /untrusted data/);
      const decls = body.tools[0].functionDeclarations;
      assert.equal(decls.length, 12);
      assert.ok(decls.some((d) => d.name === "kella.block_ip" &&
        d.parameters.required.includes("ip")));
      const op = decls.find((d) => d.name === "wp.backup_or_update_site");
      assert.deepEqual(op.parameters.properties.operation.enum, ["backup", "update"]);
      assert.equal(body.contents.at(-1).parts[0].text, "server obostha ki?");
    } finally { await gateway.close(); }
  });

  test("SILENT function call executes via gate, result fed back", async () => {
    const { gateway, requests, executed, chat, req } = await makeGateway([
      callPart("vps.metrics"), textPart("CPU 12%, sob normal."),
    ]);
    try {
      const r = await chat("metrics dau");
      assert.equal(r.json.reply.text, "CPU 12%, sob normal.");
      assert.equal(executed.length, 1);
      assert.equal(executed[0].tool_id, "vps.metrics");
      assert.deepEqual(r.json.llm.tool_calls, [{ tool_id: "vps.metrics", decision: "ALLOW" }]);
      const second = requests[1].body.contents;
      const fnResp = second.at(-1).parts[0].functionResponse;
      assert.equal(fnResp.name, "vps.metrics");
      assert.equal(fnResp.response.decision, "ALLOW");
      assert.equal(fnResp.response.result.data.cpu, 12);
    } finally { await gateway.close(); }
  });

  test("CONFIRMED call creates pending approval, never auto-executes; human approve runs it", async () => {
    const { gateway, requests, executed, chat, req } = await makeGateway([
      callPart("kella.block_ip", { ip: "185.199.108.7" }),
      textPart("Confirm card-e Allow dau, tarpor block hobe."),
    ]);
    try {
      const r = await chat("185.199.108.7 block koro");
      assert.equal(executed.length, 0, "executor must not run before human confirm");
      assert.deepEqual(r.json.llm.tool_calls,
        [{ tool_id: "kella.block_ip", decision: "NEEDS_APPROVAL" }]);
      const fnResp = requests[1].body.contents.at(-1).parts[0].functionResponse;
      assert.equal(fnResp.response.needs_approval, true);
      const pending = r.json.character.pending_approvals;
      assert.equal(pending.length, 1);
      assert.equal(pending[0].tool_id, "kella.block_ip");
      const approved = await req(`/v1/approve/${pending[0].id}`, {});
      assert.equal(approved.status, 200);
      assert.equal(executed.length, 1);
      assert.equal(executed[0].params.ip, "185.199.108.7");
    } finally { await gateway.close(); }
  });

  test("unknown tool and invalid args are denied without execution", async () => {
    const { gateway, requests, executed, chat, req } = await makeGateway([
      [{ functionCall: { name: "evil.shell", args: { cmd: "rm -rf /" } } },
       { functionCall: { name: "vps.metrics", args: { shell: "id" } } },
       { functionCall: { name: "kella.block_ip", args: {} } }],
      textPart("Oi tool gula nai bro."),
    ]);
    try {
      const r = await chat("shell chalau");
      assert.equal(executed.length, 0);
      assert.ok(r.json.llm.tool_calls.every((c) => c.decision === "DENY"));
      const parts = requests[1].body.contents.at(-1).parts;
      assert.match(parts[0].functionResponse.response.error, /unknown tool/);
      assert.match(parts[1].functionResponse.response.error, /invalid argument/);
      assert.match(parts[2].functionResponse.response.error, /missing required/);
      const state = await req("/v1/character/state");
      assert.equal(state.json.pending_approvals.length, 0);
    } finally { await gateway.close(); }
  });

  test("tool loop is capped at 4 rounds", async () => {
    const { gateway, requests, executed, chat } =
      await makeGateway(() => callPart("vps.metrics"));
    try {
      const r = await chat("loop koro");
      assert.equal(requests.length, 5);
      assert.equal(executed.length, 4);
      assert.equal(r.json.llm.error, "tool_loop_limit");
    } finally { await gateway.close(); }
  });

  test("per-round tool call cap 4: excess calls get error response, never execute", async () => {
    const manyCalls = Array.from({ length: 6 },
      () => ({ functionCall: { name: "vps.metrics", args: {} } }));
    const { gateway, requests, executed, chat } =
      await makeGateway([manyCalls, textPart("4 tai chalaisi bro.")]);
    try {
      const r = await chat("sob metrics ekbare dau");
      assert.equal(MAX_TOOL_CALLS_PER_ROUND, 4);
      assert.equal(executed.length, 4);
      assert.equal(r.json.llm.tool_calls.length, 6);
      assert.deepEqual(
        r.json.llm.tool_calls.map((c) => c.decision),
        ["ALLOW", "ALLOW", "ALLOW", "ALLOW", "DENY", "DENY"]);
      const parts = requests[1].body.contents.at(-1).parts;
      assert.equal(parts.length, 6);
      assert.match(parts[4].functionResponse.response.error,
        /tool call limit exceeded.*4 per round.*8 total/);
      assert.match(parts[5].functionResponse.response.error, /not executed/);
    } finally { await gateway.close(); }
  });

  test("total tool call cap 8 across rounds: later calls denied with error", async () => {
    const fourCalls = Array.from({ length: 4 },
      () => ({ functionCall: { name: "vps.metrics", args: {} } }));
    const { gateway, requests, executed, chat } = await makeGateway([
      fourCalls, fourCalls, fourCalls, textPart("Limit sesh bro."),
    ]);
    try {
      const r = await chat("bar bar metrics dau");
      assert.equal(MAX_TOOL_CALLS_TOTAL, 8);
      assert.equal(executed.length, 8);
      assert.equal(r.json.llm.tool_calls.length, 12);
      assert.ok(r.json.llm.tool_calls.slice(8)
        .every((c) => c.decision === "DENY"));
      const lastParts = requests[3].body.contents.at(-1).parts;
      assert.equal(lastParts.length, 4);
      assert.ok(lastParts.every((p) =>
        /tool call limit exceeded/.test(p.functionResponse.response.error)));
      assert.equal(r.json.reply.text, "Limit sesh bro.");
    } finally { await gateway.close(); }
  });

  test("timeout covers response-body read: stalled stream still times out", async () => {
    const router = new GeminiLlmRouter({
      apiKey: GEMINI_KEY,
      timeoutMs: 1_000,
      fetchImpl: async () => new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"candidates":['));
            // Never close: headers arrived, body stalls forever.
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }),
    });
    const started = Date.now();
    const reply = await router.reply({
      history: [],
      message: "hi",
      executeTool: async () => ({ decision: "ALLOW" }),
    });
    const elapsed = Date.now() - started;
    assert.match(reply.error, /timed out after 1000ms/);
    assert.ok(elapsed >= 900, `elapsed ${elapsed}ms should reach the deadline`);
    assert.ok(elapsed < 2_500, `elapsed ${elapsed}ms should not hang past it`);
  });

  test("Gemini HTTP error: Banglish fallback, key redacted from error", async () => {
    const { gateway, chat } = await makeGateway([
      new Response(`bad key ${GEMINI_KEY} rejected`, { status: 400 }),
    ]);
    try {
      const r = await chat("hi");
      assert.match(r.json.reply.text, /connect korte parlam na/);
      assert.match(r.json.llm.error, /Gemini HTTP 400/);
      assert.ok(!r.json.llm.error.includes(GEMINI_KEY));
      assert.ok(!JSON.stringify(r.json).includes(GEMINI_KEY));
    } finally { await gateway.close(); }
  });

  test("redirect is refused, not followed", async () => {
    const { gateway, chat } = await makeGateway([
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    ]);
    try {
      const r = await chat("hi");
      assert.match(r.json.llm.error, /redirect refused/);
    } finally { await gateway.close(); }
  });

  test("chat rate limit per minute", async () => {
    const { gateway, chat } = await makeGateway(
      [textPart("ok")], { chatRateLimitPerMinute: 2 });
    try {
      assert.equal((await chat("1")).status, 201);
      assert.equal((await chat("2")).status, 201);
      assert.equal((await chat("3")).status, 429);
    } finally { await gateway.close(); }
  });

  test("chat global rate cap applies across the gateway", async () => {
    const { gateway, chat } = await makeGateway(
      [textPart("ok")],
      { chatRateLimitPerMinute: 100, chatGlobalRateLimitPerMinute: 2 });
    try {
      assert.equal((await chat("1")).status, 201);
      assert.equal((await chat("2")).status, 201);
      assert.equal((await chat("3")).status, 429);
    } finally { await gateway.close(); }
  });

  test("chat rate limiter prunes stale IPs and enforces global cap", () => {
    const limiter = new ChatRateLimiter({ perIpLimit: 2, globalLimit: 3 });
    const t0 = 1_000_000;
    assert.equal(limiter.tryAcquire("198.51.100.1", t0).allowed, true);
    assert.equal(limiter.tryAcquire("198.51.100.2", t0).allowed, true);
    assert.equal(limiter.tryAcquire("198.51.100.3", t0).allowed, true);
    // Global cap: a fourth distinct IP is denied inside the window.
    const denied = limiter.tryAcquire("198.51.100.4", t0 + 1_000);
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterSeconds >= 1);
    assert.equal(limiter.trackedIpCount, 3);
    // After the window, stale per-IP entries are pruned, not kept forever.
    assert.equal(limiter.tryAcquire("185.199.109.9", t0 + 61_000).allowed, true);
    assert.equal(limiter.trackedIpCount, 1);
    assert.equal(limiter.globalCount, 1);
    // Per-IP cap still applies inside the window.
    assert.equal(limiter.tryAcquire("185.199.109.9", t0 + 61_000).allowed, true);
    assert.equal(limiter.tryAcquire("185.199.109.9", t0 + 61_000).allowed, false);
    assert.throws(() => new ChatRateLimiter({ globalLimit: 0 }), /globalRateLimit/);
  });

  test("no key: labelled stub, mock:true", async () => {
    const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });
    const gateway = createBrainGateway({ apiToken: API_TOKEN, gate, state: new BrainState() });
    const port = await gateway.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat`, {
        method: "POST",
        headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      });
      const json = await res.json();
      assert.match(json.reply.text, /GEMINI_API_KEY/);
      assert.equal(json.llm.mock, true);
    } finally { await gateway.close(); }
  });

  test("env wiring: require-llm fail-fast, strict flag, url/timeout validation", () => {
    assert.equal(DEFAULT_GEMINI_MODEL, "gemini-3.5-flash-lite");
    assert.equal(geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY }).model, "gemini-3.5-flash-lite");
    assert.equal(
      geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY, GEMINI_MODEL: "gemini-3.8-flash" }).model,
      "gemini-3.8-flash");
    assert.equal(geminiLlmFromEnv({}).mock, true);
    assert.equal(geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY }).mock, false);
    assert.throws(() => geminiLlmFromEnv({ GUARDKO_REQUIRE_LLM: "1" }), /GEMINI_API_KEY/);
    assert.throws(() => geminiLlmFromEnv({ GUARDKO_REQUIRE_LLM: "yes" }), /GUARDKO_REQUIRE_LLM/);
    assert.throws(
      () => geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY, GEMINI_BASE_URL: "http://evil.example" }),
      /GEMINI_BASE_URL/);
    assert.throws(
      () => geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY, GEMINI_TIMEOUT_MS: "abc" }),
      /GEMINI_TIMEOUT_MS/);
    assert.throws(
      () => geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY, GEMINI_MODEL: "../etc" }),
      /GEMINI_MODEL/);
  });

  test("private GEMINI_BASE_URL blocked unless strict allow flag", () => {
    const privateUrls = [
      "https://192.168.1.10/v1beta",
      "https://10.0.0.5/v1beta",
      "https://172.16.0.9/v1beta",
      "https://100.64.0.1/v1beta",
      "http://localhost:11434/v1beta",
      "https://127.0.0.1/v1beta",
      "https://[::1]/v1beta",
      "https://[fd00::1]/v1beta",
      "https://[::ffff:192.168.1.10]/v1beta",
      "https://brain.internal/v1beta",
      "https://intranet/v1beta",
    ];
    for (const url of privateUrls) {
      assert.throws(
        () => geminiLlmFromEnv({ GEMINI_API_KEY: GEMINI_KEY, GEMINI_BASE_URL: url }),
        /GEMINI_ALLOW_PRIVATE_BASE=1/, url);
      assert.throws(
        () => geminiLlmFromEnv({
          GEMINI_API_KEY: GEMINI_KEY, GEMINI_BASE_URL: url,
          GEMINI_ALLOW_PRIVATE_BASE: "0",
        }),
        /GEMINI_ALLOW_PRIVATE_BASE=1/, url);
      assert.equal(geminiLlmFromEnv({
        GEMINI_API_KEY: GEMINI_KEY, GEMINI_BASE_URL: url,
        GEMINI_ALLOW_PRIVATE_BASE: "1",
      }).mock, false, url);
    }
    // Strict flag: a typo fails fast instead of silently choosing a mode.
    assert.throws(
      () => geminiLlmFromEnv({
        GEMINI_API_KEY: GEMINI_KEY, GEMINI_ALLOW_PRIVATE_BASE: "yes",
      }),
      /GEMINI_ALLOW_PRIVATE_BASE/);
    // Link-local/metadata stays blocked even with the allow flag.
    assert.throws(
      () => geminiLlmFromEnv({
        GEMINI_API_KEY: GEMINI_KEY,
        GEMINI_BASE_URL: "https://169.254.169.254/latest",
        GEMINI_ALLOW_PRIVATE_BASE: "1",
      }),
      /GEMINI_BASE_URL/);
    // Public destinations need no flag.
    assert.equal(geminiLlmFromEnv({
      GEMINI_API_KEY: GEMINI_KEY,
      GEMINI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta",
    }).mock, false);
    assert.equal(isPrivateOrNonPublicHost("172.15.0.1"), false);
    assert.equal(isPrivateOrNonPublicHost("172.31.0.1"), true);
    assert.equal(isPrivateOrNonPublicHost("8.8.8.8"), false);
  });

  test("history mapping merges roles, drops leading model, caps", () => {
    const msg = (role, text) => ({ id: "x", role, text, ts: "2026-12-20T00:00:00.000Z" });
    const contents = historyToContents([
      msg("assistant", "old stub"), msg("user", "a"), msg("user", "b"),
      msg("assistant", "c"), msg("user", "x".repeat(5000)),
    ], "now?");
    assert.deepEqual(contents.map((c) => c.role), ["user", "model", "user"]);
    assert.equal(contents[0].parts.length, 2);
    assert.ok(contents[2].parts[0].text.length <= 2000);
    assert.equal(contents[2].parts.at(-1).text, "now?");
  });

  test("declarations cover exactly the 12 locked tools", () => {
    const names = geminiFunctionDeclarations().map((d) => d.name).sort();
    assert.equal(names.length, 12);
    assert.ok(names.includes("vps.restart_allowlisted_service"));
    assert.ok(names.includes("mailmon.pause_sending"));
  });
});
