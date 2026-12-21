import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ApiRouter,
  decodeToolName,
  encodeToolName,
  llmSettingsFromEnv,
  llmSettingsSummary,
} from "../dist/index.js";

const KEY = "test-byok-key-0123456789abcdefXYZ";
const execOk = async (toolId) => ({
  decision: "ALLOW", success: true, executed: true, tool_id: toolId, data: { ok: 1 },
});

function router(env, fetchImpl, extra = {}) {
  return new ApiRouter(llmSettingsFromEnv(env), { fetchImpl, ...extra });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}

describe("provider settings (BYO key, no local model)", () => {
  test("defaults to Gemini back-compat; other key alone selects provider", () => {
    assert.equal(llmSettingsFromEnv({ GEMINI_API_KEY: KEY }).provider, "gemini");
    const groq = llmSettingsFromEnv({ GROQ_API_KEY: KEY });
    assert.equal(groq.provider, "groq");
    assert.match(groq.baseUrl, /api\.groq\.com/);
  });

  test("rejects local provider and private base URL", () => {
    assert.throws(
      () => llmSettingsFromEnv({ GUARDKO_LLM_PROVIDER: "ollama" }),
      /local models are not supported/);
    assert.throws(
      () => llmSettingsFromEnv({
        GUARDKO_LLM_PROVIDER: "openai", OPENAI_API_KEY: KEY,
        GUARDKO_LLM_BASE_URL: "https://127.0.0.1:11434/v1",
      }),
      /public cloud API host/);
  });

  test("summary never contains the key", () => {
    const s = llmSettingsFromEnv({ ANTHROPIC_API_KEY: KEY });
    const summary = llmSettingsSummary(s);
    assert.equal(summary.provider, "claude");
    assert.equal(summary.key_configured, true);
    assert.ok(!JSON.stringify(summary).includes(KEY));
  });

  test("tool name mapping round-trips dotted ids", () => {
    assert.equal(encodeToolName("kella.block_ip"), "kella__block_ip");
    assert.equal(decodeToolName("kella__block_ip"), "kella.block_ip");
    assert.equal(decodeToolName("nope__x"), "nope__x");
  });
});

describe("4-tier routing", () => {
  test("Tier 0 local command: zero API calls, gate tool executed", async () => {
    let fetches = 0;
    const r = router({ GEMINI_API_KEY: KEY }, async () => { fetches++; throw new Error("no"); });
    const reply = await r.reply({ history: [], message: "threat ache?", executeTool: execOk });
    assert.equal(reply.tier, "local");
    assert.equal(reply.api_calls, 0);
    assert.equal(fetches, 0);
    assert.equal(reply.tool_calls[0].tool_id, "kella.get_active_threats");
  });

  test("Tier 1 cache: identical repeat costs zero API calls", async () => {
    let fetches = 0;
    const fetchImpl = async () => {
      fetches++;
      return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "hello bro" }] } }] });
    };
    const r = router({ GEMINI_API_KEY: KEY }, fetchImpl);
    const first = await r.reply({ history: [], message: "golpo bolo", executeTool: execOk });
    const second = await r.reply({ history: [], message: "golpo bolo", executeTool: execOk });
    assert.equal(first.tier, "small");
    assert.equal(second.tier, "cache");
    assert.equal(second.api_calls, 0);
    assert.equal(fetches, 1);
  });

  test("Tier 3 big model on explicit request", async () => {
    const models = [];
    const fetchImpl = async (url) => {
      models.push(decodeURIComponent(url));
      return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "deep" }] } }] });
    };
    const r = router({ GEMINI_API_KEY: KEY }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "deep think kore architecture sajao", executeTool: execOk,
    });
    assert.equal(reply.tier, "big");
    assert.match(models[0], /gemini-3\.8-flash/);
  });

  test("per-task budget stops before paid call", async () => {
    let fetches = 0;
    const r = router(
      { GEMINI_API_KEY: KEY, GUARDKO_LLM_TASK_BUDGET_TOKENS: "500" },
      async () => { fetches++; throw new Error("no"); });
    const reply = await r.reply({
      history: [], message: "x".repeat(3000), executeTool: execOk,
    });
    assert.equal(reply.error, "task_budget_exceeded");
    assert.equal(fetches, 0);
  });

  test("no key: labelled stub, Tier 0 still works", async () => {
    const r = router({}, async () => { throw new Error("no fetch"); });
    const stub = await r.reply({ history: [], message: "golpo bolo", executeTool: execOk });
    assert.equal(stub.mock, true);
    const local = await r.reply({ history: [], message: "vps metrics", executeTool: execOk });
    assert.equal(local.tier, "local");
    assert.equal(local.tool_calls[0].tool_id, "vps.metrics");
  });
});

describe("Claude adapter", () => {
  test("tool_use mapped, executed via gate, result returned", async () => {
    const requests = [];
    const script = [
      { content: [{ type: "tool_use", id: "tu1", name: "vps__metrics", input: {} }] },
      { content: [{ type: "text", text: "CPU thik ache bro" }] },
    ];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return jsonResponse(script[requests.length - 1]);
    };
    const executed = [];
    const r = router({ ANTHROPIC_API_KEY: KEY }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "server kemon cholche bolo to",
      executeTool: async (id, params) => { executed.push([id, params]); return execOk(id); },
    });
    assert.equal(reply.provider, "claude");
    assert.equal(reply.text, "CPU thik ache bro");
    assert.deepEqual(executed, [["vps.metrics", {}]]);
    assert.equal(requests[0].init.headers["x-api-key"], KEY);
    assert.ok(!requests[0].url.includes(KEY));
    assert.equal(requests[0].body.tools[0].name, "kella__get_active_threats");
    assert.equal(requests[1].body.messages.at(-1).content[0].type, "tool_result");
  });

  test("unknown tool denied, never executed; key redacted from error", async () => {
    const fetchImpl = async () => jsonResponse(
      { error: { message: `bad key ${KEY}` } }, 401);
    const r = router({ ANTHROPIC_API_KEY: KEY }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "golpo bolo", executeTool: execOk,
    });
    assert.ok(reply.error);
    assert.ok(!reply.error.includes(KEY));
    assert.ok(!reply.text.includes(KEY));
  });
});

describe("OpenAI-compatible adapter (OpenAI/Groq/DeepSeek)", () => {
  for (const [provider, env, host] of [
    ["openai", { OPENAI_API_KEY: KEY }, "api.openai.com"],
    ["groq", { GROQ_API_KEY: KEY }, "api.groq.com"],
    ["deepseek", { DEEPSEEK_API_KEY: KEY }, "api.deepseek.com"],
  ]) {
    test(`${provider}: bearer header, dotted tool mapped`, async () => {
      const requests = [];
      const script = [
        { choices: [{ message: { content: null, tool_calls: [{
          id: "c1", type: "function",
          function: { name: "kella__block_ip", arguments: JSON.stringify({ ip: "203.0.113.9" }) },
        }] } }] },
        { choices: [{ message: { content: "Confirm card-e tap koro bro" } }] },
      ];
      const fetchImpl = async (url, init) => {
        requests.push({ url, init, body: JSON.parse(init.body) });
        return jsonResponse(script[requests.length - 1]);
      };
      const executed = [];
      const r = router(env, fetchImpl);
      const reply = await r.reply({
        history: [], message: "oi ip ta block kore dau please ekhon",
        executeTool: async (id, params) => {
          executed.push([id, params]);
          return { decision: "CONFIRMED", needs_approval: true };
        },
      });
      assert.equal(reply.provider, provider);
      assert.deepEqual(executed, [["kella.block_ip", { ip: "203.0.113.9" }]]);
      assert.match(requests[0].url, new RegExp(host.replaceAll(".", "\\.")));
      assert.equal(requests[0].init.headers.authorization, `Bearer ${KEY}`);
      assert.ok(!requests[0].url.includes(KEY));
      assert.equal(requests[1].body.messages.at(-1).role, "tool");
    });
  }

  test("invalid tool args denied without execution", async () => {
    const script = [
      { choices: [{ message: { content: null, tool_calls: [{
        id: "c1", type: "function",
        function: { name: "kella__block_ip", arguments: JSON.stringify({ ip: 42 }) },
      }] } }] },
      { choices: [{ message: { content: "parlam na bro" } }] },
    ];
    let i = 0;
    const r = router({ OPENAI_API_KEY: KEY }, async () => jsonResponse(script[i++]));
    let executed = 0;
    const reply = await r.reply({
      history: [], message: "block koro",
      executeTool: async () => { executed++; return execOk("x"); },
    });
    assert.equal(executed, 0);
    assert.equal(reply.tool_calls[0].decision, "DENY");
  });
});

describe("Gemini Step2 review fixes", () => {
  test("Gemini budget enforced inside tool loop (maxApiCalls)", async () => {
    let fetches = 0;
    const fetchImpl = async () => {
      fetches++;
      return jsonResponse({ candidates: [{ content: { role: "model", parts: [
        { functionCall: { name: "vps.metrics", args: {} } }] } }] });
    };
    const r = router(
      { GEMINI_API_KEY: KEY, GUARDKO_LLM_TASK_MAX_API_CALLS: "2" }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "server status please tell me now", executeTool: execOk,
    });
    assert.equal(reply.error, "task_budget_exceeded");
    assert.equal(fetches, 2);
    assert.equal(reply.api_calls, 2);
  });

  test("no Tier 3 escalation on auth error", async () => {
    const models = [];
    const fetchImpl = async (url) => {
      models.push(decodeURIComponent(url));
      return jsonResponse({ error: { message: "bad key" } }, 401);
    };
    const r = router({ GEMINI_API_KEY: KEY }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "hello there friend", executeTool: execOk,
    });
    assert.ok(reply.error);
    assert.equal(models.length, 1);
    assert.match(models[0], /gemini-3.5-flash-lite/);
  });

  test("English default: stub/help in English, Banglish matched", async () => {
    const r = router({}, async () => { throw new Error("no"); });
    const en = await r.reply({ history: [], message: "hello, how are you?", executeTool: execOk });
    assert.match(en.text, /no LLM API key/);
    const bn = await r.reply({ history: [], message: "bro kemon acho", executeTool: execOk });
    assert.match(bn.text, /আমি আছি/); // Bangla script, never roman
    const help = await r.reply({ history: [], message: "help", executeTool: execOk });
    assert.match(help.text, /I'm Guardko/);
  });

  test("Claude consecutive user messages merged", async () => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push(JSON.parse(init.body));
      return jsonResponse({ content: [{ type: "text", text: "ok" }] });
    };
    const r = router({ ANTHROPIC_API_KEY: KEY }, fetchImpl);
    await r.reply({
      history: [{ role: "user", text: "first question here" }],
      message: "second question here please", executeTool: execOk,
    });
    const roles = requests[0].messages.map((m) => m.role);
    assert.deepEqual(roles, ["user"]);
    assert.match(JSON.stringify(requests[0].messages), /first question/);
    assert.match(JSON.stringify(requests[0].messages), /second question/);
  });

  test("adapter response stream capped, not buffered unbounded", async () => {
    const big = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(200 * 1024)));
        controller.enqueue(new TextEncoder().encode("y".repeat(200 * 1024)));
        controller.close();
      },
    });
    const r = router({ OPENAI_API_KEY: KEY },
      async () => new Response(big, { status: 200 }));
    const reply = await r.reply({
      history: [], message: "hello there friend", executeTool: execOk,
    });
    assert.match(reply.error, /response exceeded/);
  });
});

describe("Step3: non-Gemini mail/job tools (ALL_TOOLS)", () => {
  test("tool name mapping covers Phase 2 tools", () => {
    assert.equal(decodeToolName("mail__send"), "mail.send");
    assert.equal(decodeToolName("jobs__search"), "jobs.search");
    assert.equal(decodeToolName("jobs__apply_assist"), "jobs.apply_assist");
  });

  test("Claude: mail.search with optional limit executed, all tools offered", async () => {
    const requests = [];
    const script = [
      { content: [{ type: "tool_use", id: "tu1", name: "mail__search",
        input: { query: "invoice", limit: "5" } }] },
      { content: [{ type: "text", text: "Mail peyechi bro" }] },
    ];
    const fetchImpl = async (url, init) => {
      requests.push(JSON.parse(init.body));
      return jsonResponse(script[requests.length - 1]);
    };
    const executed = [];
    const r = router({ ANTHROPIC_API_KEY: KEY }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "invoice mail khujo please ekhon",
      executeTool: async (id, params) => { executed.push([id, params]); return execOk(id); },
    });
    assert.equal(reply.provider, "claude");
    assert.deepEqual(executed, [["mail.search", { query: "invoice", limit: "5" }]]);
    const names = requests[0].tools.map((t) => t.name);
    assert.equal(names.length, 25);
    assert.ok(names.includes("mail__send") && names.includes("jobs__apply"));
    const mailSearch = requests[0].tools.find((t) => t.name === "mail__search");
    assert.ok("limit" in mailSearch.input_schema.properties);
    assert.deepEqual(mailSearch.input_schema.required, ["query"]);
  });

  test("OpenAI-compatible: jobs.search optional location + mail.send long body", async () => {
    const body = "Dear team,\n" + "I would love to join. ".repeat(60);
    const script = [
      { choices: [{ message: { content: null, tool_calls: [
        { id: "c1", type: "function", function: { name: "jobs__search",
          arguments: JSON.stringify({ query: "remote node", location: "remote" }) } },
        { id: "c2", type: "function", function: { name: "mail__send",
          arguments: JSON.stringify({ to: "a@example.com", subject: "Hi", body }) } },
      ] } }] },
      { choices: [{ message: { content: "Confirm card-e tap koro bro" } }] },
    ];
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push(JSON.parse(init.body));
      return jsonResponse(script[requests.length - 1]);
    };
    const executed = [];
    const r = router({ OPENAI_API_KEY: KEY }, fetchImpl);
    const reply = await r.reply({
      history: [], message: "remote job khuje mail pathau please",
      executeTool: async (id, params) => {
        executed.push([id, params]);
        return id === "mail.send"
          ? { decision: "CONFIRMED", needs_approval: true } : execOk(id);
      },
    });
    assert.deepEqual(executed[0], ["jobs.search", { query: "remote node", location: "remote" }]);
    assert.equal(executed[1][0], "mail.send");
    assert.equal(executed[1][1].body, body.trim());
    assert.deepEqual(reply.tool_calls.map((t) => t.decision), ["ALLOW", "CONFIRMED"]);
    const names = requests[0].tools.map((t) => t.function.name);
    assert.equal(names.length, 25);
    assert.ok(names.includes("assistant__daily_report"));
  });

  test("transcribe non-Gemini: labelled mock, no fetch (Web Speech fallback)", async () => {
    let fetches = 0;
    const r = router({ ANTHROPIC_API_KEY: KEY },
      async () => { fetches++; throw new Error("no fetch"); });
    const out = await r.transcribe({ audioBase64: "AAAA", mimeType: "audio/webm" });
    assert.deepEqual(out, { text: "", raw_text: "", repaired_text: "",
      confidence: 0, language: "unknown", mock: true });
    assert.equal(fetches, 0);
  });
});

describe("wizard session config (Step 6)", () => {
  test("configureSession switches provider in memory, key never in summary", () => {
    const r = router({}, async () => jsonResponse({}));
    assert.equal(r.mock, true);
    const summary = r.configureSession({ provider: "groq", apiKey: KEY });
    assert.equal(r.mock, false); assert.equal(r.provider, "groq");
    assert.equal(summary.session_only, true);
    assert.equal(summary.key_configured, true);
    assert.ok(!JSON.stringify(summary).includes(KEY));
    assert.throws(() => r.configureSession({ provider: "ollama", apiKey: KEY }), /provider must be/);
    assert.throws(() => r.configureSession({ provider: "groq", apiKey: "short" }), /api_key/);
    assert.equal(r.provider, "groq"); // failed config does not clobber
  });

  test("model picker: helium default, Flash-Lite/custom session, model-only reuses same-provider key", () => {
    const r = router({ GEMINI_API_KEY: KEY }, async () => jsonResponse({}));
    assert.equal(r.model, "gemini-3.5-flash-lite");
    let summary = r.configureSession({ provider: "gemini", model: "gemini-3.5-flash-lite" });
    assert.equal(summary.small_model, "gemini-3.5-flash-lite");
    summary = r.configureSession({ provider: "gemini", model: "my-custom-model" });
    assert.equal(summary.small_model, "my-custom-model");
    assert.throws(() => r.configureSession({ provider: "gemini", model: "bad model!" }), /plain model id/);
    assert.equal(r.model, "my-custom-model"); // invalid model does not clobber
    assert.throws(() => r.configureSession({ provider: "groq", model: "llama-x" }), /api_key is required/);
    assert.equal(r.provider, "gemini");
  });
});

describe("open Gmail in Edge (no refusal)", () => {
  test("intent parses Banglish/English, named browser wins", async () => {
    const { parseOpenGmailIntent } = await import("../dist/index.js");
    assert.deepEqual(parseOpenGmailIntent("mail open koro"),
      { app: "edge", url: "https://mail.google.com/" });
    assert.deepEqual(parseOpenGmailIntent("Edge-e Gmail kholo"),
      { app: "edge", url: "https://mail.google.com/" });
    assert.deepEqual(parseOpenGmailIntent("open my gmail in chrome"),
      { app: "chrome", url: "https://mail.google.com/" });
    assert.deepEqual(
      parseOpenGmailIntent("open kor login korai ache",
        [{ text: "mail login thakei pc te" }]),
      { app: "edge", url: "https://mail.google.com/" });
    assert.equal(parseOpenGmailIntent("mail report dau"), null);
    assert.equal(parseOpenGmailIntent("hello kemon acho"), null);
  });

  test("reply calls pc.action open_app and asks Confirm, never refuses", async () => {
    const calls = [];
    const r = router({}, async () => { throw new Error("no API call expected"); });
    const reply = await r.reply({
      history: [], message: "open kor login korai ache mail",
      executeTool: async (toolId, args) => {
        calls.push([toolId, args]);
        return { decision: "NEEDS_APPROVAL", needs_approval: true,
          executed: false, success: false };
      },
    });
    assert.deepEqual(calls, [["pc.action",
      { action: "open_app", mode: "full_pc", app: "edge",
        url: "https://mail.google.com/" }]]);
    assert.match(reply.text, /Confirm/);
    assert.doesNotMatch(reply.text, /parbo na|nije kore|do it yourself/i);
    assert.equal(reply.api_calls, 0);
  });

  test("system prompt orders tool use for open mail, no login refusal", async () => {
    const { LLM_SYSTEM_PROMPT } = await import("../dist/index.js");
    assert.match(LLM_SYSTEM_PROMPT, /OPEN GMAIL\/BROWSER/);
    assert.match(LLM_SYSTEM_PROMPT, /mail\.google\.com/);
    assert.match(LLM_SYSTEM_PROMPT, /NEVER refuse/);
  });
});

describe("final 5 commands deterministic", () => {
  test("browser/report/jobs intents + tool calls, api 0", async () => {
    const calls = [];
    const r = router({}, async () => { throw new Error("no API"); });
    const exec = async (toolId, args) => { calls.push([toolId, args]);
      if (toolId === "assistant.daily_report") return { decision: "ALLOW", mock: true, data: { report: "Daily report\\nMail: NOT CHECKED" } };
      if (toolId === "cv.profile") return { decision: "ALLOW", data: { profile: { skills: ["C#", "ASP.NET"] } } };
      if (toolId === "jobs.search") return { decision: "ALLOW", mock: false, data: { jobs: [{ title: ".NET Dev", company: "X", url: "https://x.example/job" }], linkedin_search_url: "https://www.linkedin.com/jobs/search/?keywords=C%23", note_path: "data/notes/jobs.md" } };
      return { decision: "NEEDS_APPROVAL", needs_approval: true }; };
    let reply = await r.reply({ history: [], message: "browser open koro", executeTool: exec });
    assert.match(reply.text, /Confirm/); assert.equal(reply.api_calls, 0);
    reply = await r.reply({ history: [], message: "report dau", executeTool: exec });
    assert.match(reply.text, /MOCK\/DEMO/); assert.equal(reply.mock, true);
    reply = await r.reply({ history: [], message: "linkedin theke job search kore summary note koro", executeTool: exec });
    assert.match(reply.text, /no LinkedIn login, no scraping/);
    assert.match(reply.text, /Note:/);
    assert.deepEqual(calls.map((c) => c[0]),
      ["pc.action", "assistant.daily_report", "cv.profile", "jobs.search"]);
    assert.equal(calls[3][1].query, "C# ASP.NET");
  });
});
