import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatHandler, isCvConsent, isCvUploadIntent, downloadsPdfFilename } from "../dist/chatHttp.js";
import { BrainState } from "../dist/state.js";
import { EventBus } from "../dist/eventBus.js";

test("cv consent/intent detection, negation excluded", () => {
  for (const m of ["yes", "ok", "upload koro", "upload korechi", "হ্যাঁ", "check koro"])
    assert.equal(isCvConsent(m), true, m);
  for (const m of ["na", "lagbe na", "hello", "kemon acho"])
    assert.equal(isCvConsent(m), false, m);
  assert.equal(isCvUploadIntent("amar cv upload koro"), true);
  assert.equal(isCvUploadIntent("check kore dekho to amar cv ta standard hoiche kina"), true);
  assert.equal(isCvUploadIntent("downloads theke cv upload koro"), true);
  assert.equal(isCvUploadIntent("cv upload koro na"), false);
  assert.equal(isCvUploadIntent("mail check koro"), false);
  assert.equal(downloadsPdfFilename({ result: { data: { first_pdf: { filename: "Resume_of_Shariful_Shohag.pdf" } } } }),
    "Resume_of_Shariful_Shohag.pdf");
  assert.equal(downloadsPdfFilename({ result: { data: { first_pdf: { filename: "../x.pdf" } } } }), null);
});

function harness() {
  const calls = [];
  let llmCalls = 0;
  const handler = createChatHandler({
    state: new BrainState(), bus: new EventBus(),
    llm: { mock: false, model: "x", reply: async ({ executeTool }) => {
      llmCalls++;
      // Simulate the live LLM: finds the PDF, asks in chat, never uploads.
      await executeTool("pc.read", { mode: "full_pc", read_query: "downloads_first_pdf" });
      return { text: "Resume.pdf peyechi. Upload korte chao?", mock: false, tool_calls: [] };
    }, transcribe: async () => ({ text: "", language: "en", mock: true }) },
    executeViaGate: async (action) => {
      calls.push(action);
      if (action.tool_id === "pc.read") return { status: 200, body: {
        decision: "ALLOW", result: { ok: true, data: { first_pdf: { filename: "Resume.pdf", size_bytes: 220000 } } } } };
      return { status: 202, body: { decision: "NEEDS_APPROVAL", needs_approval: true,
        pending_approval: { id: "p1" } } };
    },
    persistErrorField: () => ({}),
  });
  const send = async (message) => {
    let payload;
    const res = { writeHead() {}, end(body) { payload = JSON.parse(body); } };
    await handler({ socket: { remoteAddress: "127.0.0.1" } }, res, { message });
    return payload;
  };
  return { calls, send, llmCalls: () => llmCalls };
}

test("yes after PDF found auto-creates Confirm card, no LLM loop", async () => {
  const h = harness();
  await h.send("amar download folder e ki ache dekho"); // LLM finds PDF, asks
  const before = h.llmCalls();
  const r = await h.send("yes");
  assert.equal(h.llmCalls(), before); // consent handled deterministically
  const upload = h.calls.at(-1);
  assert.equal(upload.tool_id, "pc.action");
  assert.equal(upload.risk_tier, "CONFIRMED");
  assert.deepEqual(upload.params, { action: "upload_cv_downloads", mode: "full_pc", element_name: "Resume.pdf" });
  assert.match(r.reply.text, /Confirm/);
  assert.equal(r.llm.api_calls, 0);
});

test("direct upload intent reads Downloads then creates Confirm card", async () => {
  const h = harness();
  const r = await h.send("amar cv upload koro");
  assert.equal(h.llmCalls(), 0);
  assert.deepEqual(h.calls.map((c) => c.tool_id), ["pc.read", "pc.action"]);
  assert.match(r.reply.text, /Resume\.pdf/);
});
