import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BrainState,
  DEFAULT_GEMINI_DEADLINE_MS,
  GeminiLlmRouter,
  InMemoryAuditLog,
  KellaGate,
  MAX_FUNCTION_RESPONSES_PER_ROUND,
  createBrainGateway,
  geminiLlmFromEnv,
} from "../dist/index.js";

const API_TOKEN = "test-brain-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";
const GEMINI_KEY = "test-gemini-key-0123456789abcdefXYZ";

const jsonResponse = (payload) => new Response(JSON.stringify(payload), {
  status: 200, headers: { "content-type": "application/json" },
});
const partsResponse = (parts) =>
  jsonResponse({ candidates: [{ content: { role: "model", parts } }] });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Router with scripted fetch; captures parsed request bodies. */
function scriptedRouter(script, options = {}) {
  const bodies = [];
  let i = 0;
  const router = new GeminiLlmRouter({
    apiKey: GEMINI_KEY,
    ...options,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      const step = script[Math.min(i, script.length - 1)];
      i++;
      return step instanceof Response ? step : partsResponse(step);
    },
  });
  return { router, bodies };
}

describe("gemini llm minors (review fixes)", () => {
  test(">12 functionCalls: echoed model content trimmed to match responses", async () => {
    const stuffed = Array.from({ length: 20 },
      () => ({ functionCall: { name: "vps.metrics", args: {} } }));
    const { router, bodies } = scriptedRouter([stuffed, [{ text: "done" }]]);
    let executed = 0;
    const reply = await router.reply({
      history: [], message: "metrics dau",
      executeTool: async () => { executed++; return { decision: "ALLOW" }; },
    });
    assert.equal(reply.text, "done");
    assert.equal(MAX_FUNCTION_RESPONSES_PER_ROUND, 12);
    assert.equal(executed, 4, "per-round execution cap still applies");
    assert.equal(reply.tool_calls.length, 12);
    const second = bodies[1].contents;
    const echoedCalls = second.at(-2).parts
      .filter((p) => p.functionCall).map((p) => p.functionCall.name);
    const responses = second.at(-1).parts
      .map((p) => p.functionResponse.name);
    assert.equal(echoedCalls.length, 12, "echo must not exceed responses");
    assert.deepEqual(echoedCalls, responses, "calls/responses must match 1:1");
  });

  test("LOGGED wp.clear_cache model call executes via gate and is audited", async () => {
    const script = [
      [{ functionCall: { name: "wp.clear_cache", args: { site_id: "shop-1" } } }],
      [{ text: "Cache clear hoise bro." }],
    ];
    let i = 0;
    const auditLog = new InMemoryAuditLog();
    const executed = [];
    const gateway = createBrainGateway({
      apiToken: API_TOKEN,
      gate: new KellaGate({ secret: SECRET, auditLog }),
      state: new BrainState(),
      llm: new GeminiLlmRouter({
        apiKey: GEMINI_KEY,
        fetchImpl: async () => partsResponse(script[Math.min(i++, script.length - 1)]),
      }),
      executor: async (action) => {
        executed.push(action);
        return { ok: true, tool_id: action.tool_id, mock: true };
      },
    });
    const port = await gateway.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message: "shop-1 cache clear koro" }),
      });
      const json = await res.json();
      assert.equal(res.status, 201);
      assert.equal(json.reply.text, "Cache clear hoise bro.");
      assert.deepEqual(json.llm.tool_calls,
        [{ tool_id: "wp.clear_cache", decision: "ALLOW" }]);
      assert.equal(executed.length, 1, "LOGGED runs without approval card");
      assert.equal(executed[0].tool_id, "wp.clear_cache");
      assert.equal(executed[0].params.site_id, "shop-1");
      assert.equal(json.character.pending_approvals.length, 0);
      const entry = auditLog.entries()
        .find((e) => e.tool_id === "wp.clear_cache");
      assert.ok(entry, "LOGGED call must be audit-logged");
      assert.equal(entry.risk_tier, "LOGGED");
      assert.equal(entry.decision, "ALLOW");
    } finally { await gateway.close(); }
  });

  test("blocked / empty candidates: honest fallback, no tool execution", async () => {
    const cases = [
      [jsonResponse({ promptFeedback: { blockReason: "SAFETY" } }), /SAFETY/],
      [jsonResponse({ candidates: [] }), /no candidates/],
      [jsonResponse({ candidates: [{ finishReason: "SAFETY" }] }),
        /no usable reply/],
      [partsResponse([{ text: "   " }]), /empty reply/],
    ];
    for (const [response, pattern] of cases) {
      const { router } = scriptedRouter([response]);
      let executed = 0;
      const reply = await router.reply({
        history: [], message: "hi",
        executeTool: async () => { executed++; return { decision: "ALLOW" }; },
      });
      assert.match(reply.text, /couldn't connect to the brain/);
      assert.match(reply.error, pattern);
      assert.equal(reply.tool_calls.length, 0);
      assert.equal(executed, 0);
    }
  });

  test("total deadline bounds all rounds; late fetch rejection is swallowed", async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      let call = 0;
      const router = new GeminiLlmRouter({
        apiKey: GEMINI_KEY,
        timeoutMs: 30_000, // per-round limit must not extend the total
        deadlineMs: 400,
        fetchImpl: async () => {
          call++;
          if (call === 1) {
            return partsResponse(
              [{ functionCall: { name: "vps.metrics", args: {} } }]);
          }
          // Hangs past the deadline, then rejects late (ignores abort).
          await sleep(900);
          throw new Error("late network failure");
        },
      });
      const started = Date.now();
      const reply = await router.reply({
        history: [], message: "metrics dau",
        executeTool: async () => ({ decision: "ALLOW" }),
      });
      const elapsed = Date.now() - started;
      assert.match(reply.error, /chat deadline exceeded after 400ms/);
      assert.ok(elapsed < 800, `elapsed ${elapsed}ms must respect total deadline`);
      assert.deepEqual(reply.tool_calls,
        [{ tool_id: "vps.metrics", decision: "ALLOW" }],
        "completed tool calls stay visible on deadline fallback");
      await sleep(800); // let the late rejection land
      assert.deepEqual(unhandled, [], "late rejection must not be unhandled");
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  test("deadline env wiring: default 90s, invalid values fail fast", () => {
    assert.equal(DEFAULT_GEMINI_DEADLINE_MS, 90_000);
    assert.equal(geminiLlmFromEnv({
      GEMINI_API_KEY: GEMINI_KEY, GEMINI_DEADLINE_MS: "90000",
    }).mock, false);
    for (const bad of ["abc", "50", "999999", "NaN", "Infinity"]) {
      assert.throws(
        () => geminiLlmFromEnv({
          GEMINI_API_KEY: GEMINI_KEY, GEMINI_DEADLINE_MS: bad,
        }),
        /GEMINI_DEADLINE_MS/, bad);
    }
    assert.throws(
      () => new GeminiLlmRouter({ apiKey: GEMINI_KEY, deadlineMs: 0 }),
      /GEMINI_DEADLINE_MS/);
  });
});
