// Realtime voice core (clean-room Mark-LVIII pattern): wake gate,
// echo guard, interrupt, tool dispatch via gate outcomes, model
// ladder, watchdog reconnect, honest fallback. Fake transport —
// live Gemini/Windows proof is separate (never claimed here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  RealtimeSession, buildLiveSetup, realtimeToolDeclarations,
  outcomeFromGateBody, liveModelsFromEnv, DEFAULT_LIVE_MODELS,
} from "../dist/realtimeSession.js";
import { connectWebSocketClient } from "../dist/wsClient.js";
import { acceptWebSocket } from "../dist/wsStream.js";
import {
  pcm16Base64, pcm16Decode, realtimeWsUrl, micGateDecision,
  nextPlayTime, realtimeEventAction,
} from "../../../apps/desktop-win/src/logic/realtimeClient.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeTransport({ setup = true } = {}) {
  const sent = [];
  let onMessage = null, onClose = null;
  return {
    sent,
    send(text) {
      sent.push(JSON.parse(text));
      if (setup && text.includes('"setup"')) {
        queueMicrotask(() => onMessage?.(JSON.stringify({ setupComplete: {} })));
      }
    },
    close() { onClose?.(1000, "closed"); },
    onMessage(cb) { onMessage = cb; },
    onClose(cb) { onClose = cb; },
    emit(obj) { onMessage?.(JSON.stringify(obj)); },
    drop(code = 1006) { onClose?.(code, "dropped"); },
  };
}

function session({ transports, executeTool, config } = {}) {
  const events = [];
  const queue = [...(transports ?? [fakeTransport()])];
  const s = new RealtimeSession({
    config: config ?? { provider: "gemini", apiKey: "test-key-1234567890",
      models: ["model-a", "model-b"], assistantName: "Sunera" },
    executeTool: executeTool ?? (async () => ({ decision: "ALLOW", success: true, executed: true })),
    onEvent: (e) => events.push(e),
    connect: async () => {
      const t = queue.shift();
      if (!t) throw new Error("no transport");
      return t;
    },
    setupTimeoutMs: 300,
    stallMs: 120,
  });
  return { s, events, queue };
}

test("setup: Bangla prompt, self-describing tools, audio modalities", () => {
  const setup = buildLiveSetup({ model: "m1", assistantName: "Sunera" });
  assert.equal(setup.setup.model, "models/m1");
  assert.deepEqual(setup.setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.match(setup.setup.systemInstruction.parts[0].text, /Bangla/);
  assert.match(setup.setup.systemInstruction.parts[0].text, /never ask permission/);
  const decls = realtimeToolDeclarations();
  assert.equal(decls.length, 25);
  const pc = decls.find((d) => d.name === "pc__action");
  assert.match(pc.description, /create_folder\/open_app auto-execute/);
  assert.ok(liveModelsFromEnv({}).length >= 2);
  assert.equal(liveModelsFromEnv({ GUARDKO_LIVE_MODEL: "custom" })[0], "custom");
  assert.ok(DEFAULT_LIVE_MODELS.length >= 2);
});

test("wake gate: asleep sends zero audio; awake streams PCM", async () => {
  const t = fakeTransport();
  const { s, events } = session({ transports: [t] });
  assert.equal(s.sendAudio("AAAA"), false); // asleep: nothing leaves
  await s.wake();
  assert.equal(s.state, "listening");
  assert.ok(events.some((e) => e.type === "ready" && e.model === "model-a"));
  assert.equal(s.sendAudio(Buffer.alloc(640).toString("base64")), true);
  const audio = t.sent.find((m) => m.realtimeInput?.audio);
  assert.equal(audio.realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
  s.sleep();
  assert.equal(s.state, "asleep");
  assert.equal(s.sendAudio("AAAA"), false);
});

test("echo guard + interrupt: speaking drops mic, barge-in reopens", async () => {
  const t = fakeTransport();
  const { s, events } = session({ transports: [t] });
  await s.wake();
  t.emit({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } });
  assert.equal(s.state, "speaking");
  assert.ok(events.some((e) => e.type === "audio"));
  assert.equal(s.sendAudio("AAAA"), false); // own voice tail dropped
  s.interrupt();
  assert.equal(s.state, "listening");
  assert.ok(events.some((e) => e.type === "interrupt"));
  assert.equal(s.sendAudio("AAAA"), true);
  t.emit({ serverContent: { interrupted: true } }); // native VAD interrupt
  assert.equal(s.state, "listening");
});

test("tool dispatch: safe auto done, risky ask, unknown failed", async () => {
  const t = fakeTransport();
  const calls = [];
  const { s, events } = session({
    transports: [t],
    executeTool: async (toolId, params) => {
      calls.push([toolId, params]);
      if (params.action === "create_folder") {
        return { decision: "ALLOW", success: true, executed: true };
      }
      return { decision: "NEEDS_APPROVAL", needs_approval: true };
    },
  });
  await s.wake();
  t.emit({ toolCall: { functionCalls: [
    { id: "1", name: "pc__action", args: { action: "create_folder", folder: "D:\\JOB" } },
    { id: "2", name: "mail__send", args: { to: "a@b.c", subject: "hi", body: "x" } },
    { id: "3", name: "nope__tool", args: {} },
  ] } });
  await sleep(30);
  assert.deepEqual(calls.map((c) => c[0]), ["pc.action", "mail.send"]);
  const responses = t.sent.filter((m) => m.toolResponse)
    .map((m) => m.toolResponse.functionResponses[0].response.outcome);
  assert.deepEqual(responses, ["done", "ask", "failed"]);
  assert.ok(events.some((e) => e.type === "tool" && e.outcome === "ask"));
  assert.equal(outcomeFromGateBody({ decision: "ALLOW" }), "unverified");
  assert.equal(outcomeFromGateBody({ decision: "DENY" }), "failed");
});

test("model ladder: setup failure falls to next model", async () => {
  const bad = fakeTransport({ setup: false });
  const good = fakeTransport();
  const { s, events } = session({ transports: [bad, good] });
  await s.wake();
  assert.equal(s.model, "model-b");
  assert.ok(events.some((e) => e.type === "ready" && e.model === "model-b"));
  s.close();
});

test("fallback honest: no key / non-Gemini never fakes realtime", async () => {
  for (const config of [
    { provider: "gemini", apiKey: "", models: ["m"] },
    { provider: "claude", apiKey: "k".repeat(20), models: ["m"] },
  ]) {
    const { s, events } = session({ config });
    await s.wake();
    assert.equal(s.state, "asleep");
    assert.ok(events.some((e) => e.type === "fallback"));
  }
});

test("reconnect keeps context: drop -> resumption handle reused", async () => {
  const first = fakeTransport();
  const second = fakeTransport();
  const { s } = session({ transports: [first, second] });
  await s.wake();
  first.emit({ sessionResumptionUpdate: { newHandle: "handle-1", resumable: true } });
  first.drop();
  await sleep(50);
  assert.equal(s.state, "listening");
  const setup = second.sent.find((m) => m.setup);
  assert.equal(setup.setup.sessionResumption.handle, "handle-1");
  s.close();
});

test("transcripts + turn complete return to listening", async () => {
  const t = fakeTransport();
  const { s, events } = session({ transports: [t] });
  await s.wake();
  t.emit({ serverContent: { inputTranscription: { text: "Gmail খোলো", finished: true } } });
  assert.equal(s.state, "thinking");
  t.emit({ serverContent: {
    outputTranscription: { text: "খুলছি", finished: true }, turnComplete: true } });
  assert.equal(s.state, "listening");
  assert.ok(events.some((e) => e.type === "transcript_in" && e.final));
  assert.ok(events.some((e) => e.type === "transcript_out" && e.final));
  s.close();
});

test("ws client <-> server roundtrip with header auth shape", async () => {
  const server = createServer();
  let serverConn = null;
  server.on("upgrade", (req, socket) => {
    assert.equal(req.headers["x-goog-api-key"], "secret-key");
    serverConn = acceptWebSocket(req, socket, () => {}, {
      onMessage: (text) => serverConn.send(`echo:${text}`),
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const client = await connectWebSocketClient(`ws://127.0.0.1:${port}/live`, {
    headers: { "x-goog-api-key": "secret-key" },
  });
  const got = new Promise((r) => client.onMessage(r));
  client.send("hello-live");
  assert.equal(await got, "echo:hello-live");
  client.close();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
});

test("desktop logic: PCM roundtrip, gate, queue, events", () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const back = pcm16Decode(pcm16Base64(samples));
  assert.ok(Math.abs(back[1] - 0.5) < 0.001);
  assert.ok(Math.abs(back[3] - 1) < 0.001);
  assert.equal(realtimeWsUrl("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/v1/realtime");
  assert.equal(micGateDecision({ awake: false, speaking: false, loudness: 1 }), "drop");
  assert.equal(micGateDecision({ awake: true, speaking: true, loudness: 0.01 }), "drop");
  assert.equal(micGateDecision({ awake: true, speaking: true, loudness: 0.2 }), "interrupt-send");
  assert.equal(micGateDecision({ awake: true, speaking: false, loudness: 0 }), "send");
  assert.deepEqual(nextPlayTime(10, 9, 0.5), { start: 10, queuedUntil: 10.5 });
  assert.equal(realtimeEventAction({ type: "fallback", reason: "x" }).kind, "fallback");
  assert.equal(realtimeEventAction({ type: "state", state: "speaking" }).phase, "speaking");
});
