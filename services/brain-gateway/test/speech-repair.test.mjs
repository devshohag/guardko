import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ApiRouter,
  SPEECH_CONTEXT_VOCABULARY,
  llmSettingsFromEnv,
  repairSpeechText,
  speechContextPrompt,
  speechNeedsClarification,
  speechRefinementMessage,
} from "../dist/index.js";

const KEY = "test-byok-key-0123456789abcdefXYZ";
const execOk = async (toolId) => ({
  decision: "NEEDS_APPROVAL", needs_approval: true, success: false,
  executed: false, tool_id: toolId,
});

describe("speech repair (CodeVis pattern, cloud)", () => {
  test("context vocabulary covers Guardko commands", () => {
    for (const word of ["Sunera", "Edge", "Gmail", "Downloads", "CV", "LinkedIn"]) {
      assert.ok(SPEECH_CONTEXT_VOCABULARY.includes(word), word);
      assert.match(speechContextPrompt(), new RegExp(word));
    }
  });

  test("raw preserved, mishearings repaired", () => {
    const r = repairSpeechText("sun era, g mail open koro");
    assert.equal(r.raw_text, "sun era, g mail open koro");
    assert.equal(r.repaired_text, "Sunera, Gmail open koro");
    assert.equal(r.changed, true);
    assert.ok(r.confidence >= 0.9);
    const cv = repairSpeechText("down load folder theke see vee dekhao");
    assert.match(cv.repaired_text, /Downloads folder/);
    assert.match(cv.repaired_text, /CV/);
    const job = repairSpeechText("link din theke job search koro");
    assert.match(job.repaired_text, /LinkedIn/);
  });

  test("low confidence command asks, chat does not", () => {
    const low = repairSpeechText("gmail open koro", 0.3);
    assert.ok(low.confidence < 0.6);
    assert.equal(speechNeedsClarification(low), true);
    const chat = repairSpeechText("kemon acho", 0.3);
    assert.equal(speechNeedsClarification(chat), false);
  });

  test("refinement message carries raw + repaired", () => {
    const msg = speechRefinementMessage(repairSpeechText("g mail dekhao", 0.7));
    assert.match(msg, /raw: "g mail dekhao"/);
    assert.match(msg, /repaired: "Gmail dekhao"/);
    assert.match(msg, /allowed tools only/);
  });

  test("deterministic intent after repair: zero API, Confirm gate", async () => {
    let fetches = 0;
    const router = new ApiRouter(llmSettingsFromEnv({ GEMINI_API_KEY: KEY }), {
      fetchImpl: async () => { fetches++; throw new Error("must not fetch"); },
    });
    const calls = [];
    const reply = await router.reply({
      history: [],
      message: "Gmail open koro",
      speech: { rawText: "g mail open koro", confidence: 0.85 },
      executeTool: async (id, params) => { calls.push([id, params]); return execOk(id); },
    });
    assert.equal(fetches, 0);
    assert.equal(reply.api_calls, 0);
    assert.equal(calls[0][0], "pc.action");
    assert.equal(calls[0][1].url, "https://mail.google.com/");
    assert.match(reply.text, /Confirm/);
  });

  test("low confidence voice: asks, no tool, no API", async () => {
    let fetches = 0;
    const router = new ApiRouter(llmSettingsFromEnv({ GEMINI_API_KEY: KEY }), {
      fetchImpl: async () => { fetches++; throw new Error("must not fetch"); },
    });
    let tools = 0;
    const reply = await router.reply({
      history: [],
      message: "Gmail open koro",
      speech: { rawText: "g mail open koro", confidence: 0.3 },
      executeTool: async () => { tools++; return execOk("pc.action"); },
    });
    assert.equal(fetches, 0);
    assert.equal(tools, 0);
    assert.equal(reply.api_calls, 0);
    assert.match(reply.text, /did you say|বললে/);
  });

  test("deterministic fail: one model call carries refinement", async () => {
    const bodies = [];
    const router = new ApiRouter(llmSettingsFromEnv({ GEMINI_API_KEY: KEY }), {
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Bujhlam bro." }] } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const reply = await router.reply({
      history: [{ role: "user", text: "amar cv niye kotha hocchilo" }],
      message: "see vee ta standard hoiche kina bolo",
      speech: { rawText: "see vee ta standard hoiche kina bolo", confidence: 0.75 },
      executeTool: execOk,
    });
    assert.equal(bodies.length, 1, "exactly one API call, no extra repair call");
    const sent = JSON.stringify(bodies[0]);
    assert.match(sent, /Voice transcript/);
    assert.match(sent, /see vee/);
    assert.match(sent, /CV ta standard/);
    assert.equal(reply.text, "Bujhlam bro.");
  });

  test("transcribe prompt has vocabulary, raw preserved", async () => {
    const bodies = [];
    const router = new ApiRouter(llmSettingsFromEnv({ GEMINI_API_KEY: KEY }), {
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text:
            '{"text":"g mail open koro","language":"bn-BD","confidence":0.8}' }] } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const result = await router.transcribe({
      audioBase64: "AAAA", mimeType: "audio/wav", languageHint: "bn-BD",
    });
    assert.match(JSON.stringify(bodies[0]), /Sunera/);
    assert.match(JSON.stringify(bodies[0]), /LinkedIn/);
    assert.equal(result.raw_text, "g mail open koro");
    assert.equal(result.repaired_text, "Gmail open koro");
    assert.equal(result.text, "Gmail open koro");
    assert.ok(result.confidence >= 0.8);
    assert.equal(result.mock, false);
  });
});
