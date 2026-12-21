import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ApiRouter, llmSettingsFromEnv, parseMailDetailIntent } from "../dist/apiRouter.js";
import { fallbackReplyFor, normalizeGeminiModel } from "../dist/llmGemini.js";

const geminiReply = (text) => new Response(JSON.stringify({
  candidates: [{ content: { parts: [{ text }] } }],
}), { status: 200, headers: { "content-type": "application/json" } });
const execOk = async () => ({ decision: "ALLOW", success: true });

describe("model fail + shunchi empty (live screenshot 2026-12-21)", () => {
  test("stale helium model normalized in env + session", () => {
    assert.equal(normalizeGeminiModel("gemini-helium"), "gemini-3.5-flash-lite");
    const s = llmSettingsFromEnv({ GEMINI_API_KEY: "x".repeat(20), GEMINI_MODEL: "gemini-helium" });
    assert.equal(s.smallModel, "gemini-3.5-flash-lite");
    const r = new ApiRouter(s);
    r.configureSession({ provider: "gemini", model: "gemini-helium" });
    assert.equal(r.model, "gemini-3.5-flash-lite");
  });

  test("fallback reply carries exact reason category", () => {
    assert.match(fallbackReplyFor("hello", new Error("Gemini HTTP 429: quota")), /429/);
    assert.match(fallbackReplyFor("তুমি কি ইমেইলের ডিটেইল বলতে পারবে?",
      new Error("Gemini HTTP 404: model not found")), /404/);
  });

  test("transient 503 retried once, then reply succeeds", async () => {
    let calls = 0;
    const router = new ApiRouter(
      llmSettingsFromEnv({ GEMINI_API_KEY: "x".repeat(20) }),
      { fetchImpl: async () => (++calls === 1
        ? new Response("overloaded", { status: 503 })
        : geminiReply("হ্যালো!")) });
    const reply = await router.reply({ history: [], message: "হ্যালো", executeTool: execOk });
    assert.equal(calls, 2);
    assert.equal(reply.text, "হ্যালো!");
    assert.equal(reply.error, undefined);
  });

  test("email detail ask is deterministic, honest when mailbox mock", async () => {
    assert.equal(parseMailDetailIntent("তুমি কি ইমেইলের ডিটেইল আমাকে বলতে পারবে?"), true);
    assert.equal(parseMailDetailIntent("gmail open koro"), false);
    let tool = "";
    const router = new ApiRouter(llmSettingsFromEnv({ GEMINI_API_KEY: "x".repeat(20) }),
      { fetchImpl: async () => { throw new Error("model must not be called"); } });
    const reply = await router.reply({ history: [],
      message: "তুমি কি ইমেইলের ডিটেইল আমাকে বলতে পারবে?",
      executeTool: async (id) => { tool = id; return { decision: "ALLOW",
        mock: true, data: { checked: false, messages: null } }; } });
    assert.equal(tool, "mail.reply_check");
    assert.equal(reply.api_calls, 0);
    assert.match(reply.text, /connect করা নেই/);
    assert.doesNotMatch(reply.text, /model fail/);
  });

  test("empty JSON transcript retries plain prompt, words recovered", async () => {
    let calls = 0;
    const router = new ApiRouter(
      llmSettingsFromEnv({ GEMINI_API_KEY: "x".repeat(20) }),
      { fetchImpl: async () => (++calls === 1
        ? geminiReply('{"text":"","language":"bn-BD","confidence":0}')
        : geminiReply("শুনছি, বলো")) });
    const out = await router.transcribe({
      audioBase64: "AAAA", mimeType: "audio/wav", languageHint: "bn-BD" });
    assert.equal(calls, 2);
    assert.equal(out.text, "শুনছি, বলো");
    assert.equal(out.mock, false);
  });
});
