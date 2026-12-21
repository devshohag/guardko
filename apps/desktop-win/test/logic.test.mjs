import test from "node:test";
import assert from "node:assert/strict";
import { resolveMood, normalizeCharacterState } from "../src/logic/stateMachine.mjs";
import { DoubleEscDetector } from "../src/logic/doubleEsc.mjs";
import { secondsLeft, fractionLeft, isExpired } from "../src/logic/countdown.mjs";
import { backoffDelay } from "../src/logic/backoff.mjs";
import { ChatStore } from "../src/logic/chatStore.mjs";
import { SseParser } from "../src/logic/sseParser.mjs";
import { redact, validateBrainUrl } from "../src/logic/redact.mjs";
import { createBrainClient, assertSettingsValid } from "../src/logic/brainClient.mjs";
import { refreshConfirmRefs, confirmButtonState } from "../src/logic/confirmState.mjs";

test("mood priority: alert > asking > listening > working > idle", () => {
  assert.equal(resolveMood({ serverMood: "alert", pendingCount: 1, listening: true }), "alert");
  assert.equal(resolveMood({ pendingCount: 1, listening: true }), "asking");
  assert.equal(resolveMood({ listening: true, working: true }), "listening");
  assert.equal(resolveMood({ working: true }), "working");
  assert.equal(resolveMood({ serverMood: "bogus" }), "idle");
  assert.equal(resolveMood({ serverMood: "working" }), "working");
});

test("normalizeCharacterState drops hostile shapes", () => {
  const s = normalizeCharacterState({
    mood: "ALERT", bubble_text: "x".repeat(900),
    pending_approvals: [{ id: "a", tool_id: "kella.block_ip", summary: "s", expires_at: "2026-12-20T00:01:00Z" }, { id: 1 }, null],
    offline_brief: [{ severity: "critical", summary: "disk", created_at: "t" }, { severity: "fatal", summary: "x", created_at: "t" }],
  });
  assert.equal(s.mood, "idle");
  assert.equal(s.bubble_text.length, 500);
  assert.equal(s.pending_approvals.length, 1);
  assert.equal(s.offline_brief.length, 1);
  assert.deepEqual(normalizeCharacterState(null).pending_approvals, []);
});

test("double-esc within window, single otherwise, resets after double", () => {
  const d = new DoubleEscDetector(450);
  assert.equal(d.press(1000), "single");
  assert.equal(d.press(1300), "double");
  assert.equal(d.press(1400), "single"); // fresh sequence
  assert.equal(d.press(3000), "single"); // too late
  assert.equal(d.press(3450), "double"); // boundary inclusive
});

test("confirm countdown from expires_at", () => {
  const exp = new Date(100_000).toISOString();
  assert.equal(secondsLeft(exp, 40_000), 60);
  assert.equal(secondsLeft(exp, 99_500), 1);
  assert.equal(secondsLeft(exp, 100_000), 0);
  assert.equal(isExpired(exp, 100_001), true);
  assert.equal(fractionLeft(exp, 70_000), 0.5);
  assert.equal(secondsLeft("garbage", 0), 0);
});

test("backoff exponential, capped, jitter bounded", () => {
  assert.equal(backoffDelay(0, { jitter: () => 0 }), 500);
  assert.equal(backoffDelay(0, { jitter: () => 1 }), 1000);
  assert.ok(backoffDelay(20, { jitter: () => 1 }) <= 30_000);
  assert.ok(backoffDelay(3, { jitter: () => 0.5 }) >= 4000);
});

test("chat store dedupes, validates roles, caps, round-trips", () => {
  const c = new ChatStore([
    { id: "1", role: "user", text: "hi", ts: "t" },
    { id: "1", role: "user", text: "dup", ts: "t" },
    { id: "2", role: "admin", text: "spoof", ts: "t" },
    { id: "3", role: "assistant", text: "hello", ts: "t" },
  ]);
  assert.equal(c.list().length, 2);
  assert.equal(ChatStore.fromJSON(JSON.stringify(c)).list().length, 2);
  assert.equal(ChatStore.fromJSON("{broken").list().length, 0);
});

test("sse parser: split chunks, events, comments, raw data", () => {
  const p = new SseParser();
  assert.deepEqual(p.feed(": ping\n\nevent: character\nda"), []);
  const out = p.feed('ta: {"mood":"alert"}\n\nevent: chat\ndata: plain\n\n');
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { event: "character", data: { mood: "alert" } });
  assert.deepEqual(out[1], { event: "chat", data: "plain" });
});

test("redact token + bearer; brain url validation", () => {
  assert.equal(redact("fail Bearer abc123 token=abc123", "abc123").includes("abc123"), false);
  assert.equal(validateBrainUrl("https://brain.example.com/").ok, true);
  assert.equal(validateBrainUrl("http://127.0.0.1:8787").ok, true);
  assert.equal(validateBrainUrl("http://brain.example.com").ok, false);
  assert.equal(validateBrainUrl("https://user:pass@brain.example.com").ok, false);
  assert.equal(validateBrainUrl("not a url").ok, false);
});

import { OperationTracker, isAbortError } from "../src/logic/opTracker.mjs";
import { VoiceSession, resolveVoiceLang, normalizeVoiceLang, detectTextLang, pickVoice } from "../src/logic/voice.mjs";

test("op tracker: emergency stop aborts approve/chat, generation invalidates", async () => {
  const ops = new OperationTracker();
  const approve = ops.begin("approve");
  const chat = ops.begin("chat");
  assert.equal(ops.has("approve"), true);
  const stopped = ops.abortAll();
  assert.deepEqual(stopped.sort(), ["approve", "chat"]);
  assert.equal(approve.signal.aborted, true);
  assert.equal(chat.signal.aborted, true);
  assert.equal(approve.isCurrent(), false);
  // fetch rejects with AbortError when signal already aborted
  await assert.rejects(fetch("http://127.0.0.1:1/", { signal: approve.signal }),
    (e) => isAbortError(e));
  const next = ops.begin("chat");
  assert.equal(next.isCurrent(), true);
  next.done();
  assert.equal(ops.inFlight, 0);
});

test("brain url: query/fragment rejected, path normalized, loopback strict", () => {
  assert.equal(validateBrainUrl("https://brain.example.com//api/").url, "https://brain.example.com/api");
  assert.equal(validateBrainUrl("https://brain.example.com/?x=1").ok, false);
  assert.equal(validateBrainUrl("https://brain.example.com/#f").ok, false);
  assert.equal(validateBrainUrl("http://127.0.0.1:8787").ok, true);
  assert.equal(validateBrainUrl("http://127.0.0.2:8787").ok, false); // not CSP-reachable
  assert.equal(validateBrainUrl("http://brain.localhost:8787").ok, true);
  assert.equal(validateBrainUrl("http://0.0.0.0:8787").ok, false);
  assert.equal(validateBrainUrl("http://127.999.0.1:8787").ok, false);
  assert.equal(validateBrainUrl("http://[::1]:8787").ok, true);
});

test("sse parser: earliest separator wins, oversized block dropped", () => {
  const p = new SseParser();
  const out = p.feed("event: a\r\ndata: 1\r\n\r\nevent: b\ndata: 2\n\nevent: c\rdata: 3\r\r");
  assert.deepEqual(out.map((e) => e.event), ["a", "b", "c"]);
  const big = new SseParser();
  assert.deepEqual(big.feed(`data: ${"x".repeat(70_000)}\n\ndata: ok\n\n`).map((e) => e.data), ["ok"]);
});

test("character state: server strings capped", () => {
  const s = normalizeCharacterState({
    pending_approvals: [{ id: "a", tool_id: "t".repeat(200), summary: "s", expires_at: "2026-12-20T00:01:00Z" },
      { id: "b", tool_id: "kella.block_ip", summary: "x".repeat(900), expires_at: "2026-12-20T00:01:00Z" }],
    offline_brief: [{ severity: "warn", summary: "y".repeat(900), created_at: "2026-12-20T00:00:00Z" }],
  });
  assert.equal(s.pending_approvals.length, 1);
  assert.equal(s.pending_approvals[0].summary.length, 500);
  assert.equal(s.offline_brief[0].summary.length, 500);
});

test("chat store: server copy overwrites local same id", () => {
  const c = new ChatStore([{ id: "1", role: "assistant", text: "local draft", ts: "t" }]);
  c.merge([{ id: "1", role: "assistant", text: "server truth", ts: "t2" }]);
  assert.equal(c.list()[0].text, "local draft"); // local merge keeps first
  c.merge([{ id: "1", role: "assistant", text: "server truth", ts: "t2" }], { overwrite: true });
  assert.equal(c.list()[0].text, "server truth");
});

test("voice: lang resolution, interim keeps typed text, final dedupe", () => {
  assert.equal(resolveVoiceLang("auto", "bn-BD"), "bn-BD");
  assert.equal(resolveVoiceLang("auto", "en-GB"), "bn-BD"); // Bangla-first auto
  assert.equal(resolveVoiceLang("auto", ""), "bn-BD");
  assert.equal(resolveVoiceLang("bn-BD", "en-US"), "bn-BD");
  assert.equal(normalizeVoiceLang("fr-FR"), "fr-FR");
  assert.equal(normalizeVoiceLang("xx-YY"), "auto");
  assert.equal(detectTextLang("কেমন আছো bro"), "bn-BD");
  assert.equal(detectTextLang("kemon acho bro"), "bn-BD");
  assert.equal(detectTextLang("hello there"), "en-US");
  assert.equal(pickVoice([{lang:"en-US",name:"EN"},{lang:"bn-BD",name:"BN"}], "bn-BD").name, "BN");
  const s = new VoiceSession("typed note");
  let r = s.handle([{ isFinal: false, transcript: "hello" }]);
  assert.equal(r.display, "typed note hello");
  assert.equal(r.submit, null);
  r = s.handle([{ isFinal: true, transcript: "hello world" }]);
  assert.equal(r.submit, "hello world");
  // Re-delivered same final must not submit twice.
  r = s.handle([{ isFinal: true, transcript: "hello world" }]);
  assert.equal(r.submit, null);
  assert.equal(r.display, "typed note hello world");
});

test("brain client: invalid settings throws before sending anything", async () => {
  let calls = 0;
  const client = createBrainClient({
    getSettings: () => ({ brainUrl: "https://evil.example", brainToken: "secret-token-123456" }),
    isSettingsValid: () => false,
    fetchImpl: async () => { calls++; throw new Error("must not be called"); },
  });
  await assert.rejects(() => client.fetchJson("/v1/chat", { method: "POST", body: { message: "hi" } }),
    (e) => e.code === "SETTINGS_INVALID");
  await assert.rejects(() => client.fetchStream(), (e) => e.code === "SETTINGS_INVALID");
  assert.equal(calls, 0);
  assert.throws(() => assertSettingsValid(false), /not connected yet/);
  assert.doesNotThrow(() => assertSettingsValid(true));
});

test("brain client: redirect error + bearer on json and stream", async () => {
  const seen = [];
  const client = createBrainClient({
    getSettings: () => ({ brainUrl: "http://127.0.0.1:8787", brainToken: "token-1234567890" }),
    isSettingsValid: () => true,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  assert.deepEqual(await client.fetchJson("/v1/chat", { method: "POST", body: { message: "hi" } }), { ok: true });
  await client.fetchStream();
  assert.equal(seen.length, 2);
  for (const { init } of seen) {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer token-1234567890");
  }
  assert.equal(seen[1].url, "http://127.0.0.1:8787/v1/stream");
  assert.equal(seen[1].init.headers.Accept, "text/event-stream");
});

test("confirm refs expiry refresh; all buttons disabled while approving", () => {
  const refs = { expiresAt: "2026-12-20T00:01:00Z" };
  refreshConfirmRefs(refs, { expires_at: "2026-12-20T00:02:00Z" });
  assert.equal(refs.expiresAt, "2026-12-20T00:02:00Z");
  const now = Date.parse("2026-12-20T00:00:30Z");
  const exp = "2026-12-20T00:01:30Z";
  // Approving a DIFFERENT card still disables this card's buttons.
  let s = confirmButtonState({ approvingId: "other", pendingId: "mine", expiresAt: exp, now });
  assert.equal(s.approveDisabled, true);
  assert.equal(s.dismissDisabled, true);
  assert.equal(s.approveLabel, "Confirm");
  s = confirmButtonState({ approvingId: "mine", pendingId: "mine", expiresAt: exp, now });
  assert.equal(s.approveDisabled, true);
  assert.equal(s.dismissDisabled, true);
  assert.equal(s.approveLabel, "Confirming…");
  s = confirmButtonState({ approvingId: null, pendingId: "mine", expiresAt: exp, now });
  assert.equal(s.approveDisabled, false);
  assert.equal(s.dismissDisabled, false);
  s = confirmButtonState({ approvingId: null, pendingId: "mine", expiresAt: exp, now: now + 120_000 });
  assert.equal(s.approveDisabled, true); // expired
  assert.equal(s.dismissDisabled, false);
});

import { readFileSync, existsSync } from "node:fs";
import { foxSpriteCandidates, createFoxSpriteLoader, createFoxView } from "../src/logic/foxSprite.mjs";

test("fox sprites: spec webp, then spec png, then reference png", async () => {
  assert.deepEqual(foxSpriteCandidates("alert"), [
    "assets/fox/alert.webp", "assets/fox/alert.png", "assets/fox-alert.png",
  ]);
  assert.deepEqual(foxSpriteCandidates("bogus"), foxSpriteCandidates("idle"));
  const seen = [];
  const loader = createFoxSpriteLoader({
    probe: async (src) => { seen.push(src); return src.endsWith("fox-working.png"); },
  });
  assert.equal(await loader.resolve("working"), "assets/fox-working.png");
  assert.equal(seen.length, 3);
  const none = createFoxSpriteLoader({ probe: async () => { throw new Error("missing"); } });
  assert.equal(await none.resolve("idle"), null); // caller shows inline SVG
});

test("fox view: sprite shows img, missing sprite shows SVG fallback", async () => {
  const mk = () => ({ hidden: false, attrs: {}, getAttribute(k) { return this.attrs[k]; },
    set src(v) { this.attrs.src = v; }, get src() { return this.attrs.src; } });
  const img = mk(), fallback = mk();
  const view = createFoxView({ img, fallback,
    loader: createFoxSpriteLoader({ probe: async (src) => src.endsWith(".webp") }) });
  view.set("asking");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(img.hidden, false); assert.equal(fallback.hidden, true);
  assert.equal(img.src, "assets/fox/asking.webp");
  const img2 = mk(), fallback2 = mk();
  const view2 = createFoxView({ img: img2, fallback: fallback2,
    loader: createFoxSpriteLoader({ probe: async () => false }) });
  view2.set("idle");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(img2.hidden, true); assert.equal(fallback2.hidden, false);
});

test("phase 1.8 task3: idle base static + blink/ear frames, low-power/reduced-motion, Ctrl+Alt+Esc", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  // Base idle sprite stays static; only the two opacity-only life
  // frames (blink + ear twitch, 8s cycle) animate, idle mood only.
  assert.match(css, /\[data-mood="idle"\] #fox[^{]*\{ animation: none; \}/);
  assert.match(css, /@keyframes foxBlink/);
  assert.match(css, /@keyframes foxEarTwitch/);
  assert.match(css, /@keyframes foxEarHalf/);
  assert.match(css, /\[data-mood="idle"\] \.fox-blink\{animation:foxBlink 8s/);
  assert.match(css, /\[data-mood="idle"\] \.fox-ear-half\{animation:foxEarHalf 8s/);
  assert.match(css, /\[data-mood="idle"\] \.fox-ear\{animation:foxEarTwitch 8s/);
  assert.doesNotMatch(css, /\[data-mood="(listening|working|asking|alert)"\] \.fox-(blink|ear)/);
  assert.match(css, /data-low-power="true"/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /Low Power \(Static\)/);
  assert.match(html, /Ctrl\+Alt\+Esc/);
  assert.match(html, /id="fox-fallback"/);
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /Modifiers::CONTROL \| Modifiers::ALT\), Code::Escape/);
  assert.doesNotMatch(rust, /Shortcut::new\(None, Code::Escape\)/);
  // Binaries are not committed (text-only push); .b64 mirrors are the source
  // of truth and must decode to real image magic. Decoded file may also exist.
  const magic = { png: [0x89, 0x50, 0x4e, 0x47], webp: [0x52, 0x49, 0x46, 0x46], ico: [0, 0, 1, 0] };
  const checkB64 = (rel, ext) => {
    const b64 = readFileSync(new URL(`${rel}.b64`, import.meta.url), "utf8").replace(/\s/g, "");
    const buf = Buffer.from(b64, "base64");
    assert.ok(buf.length > 100, `${rel}.b64 too small`);
    assert.deepEqual([...buf.subarray(0, 4)], magic[ext], `${rel}.b64 magic`);
  };
  for (const mood of ["idle", "listening", "working", "asking", "alert"]) {
    for (const ext of ["webp", "png"]) checkB64(`../src/assets/fox/${mood}.${ext}`, ext);
  }
  for (const frame of ["idle-blink", "idle-ear-half", "idle-ear"]) {
    for (const ext of ["webp", "png"]) checkB64(`../src/assets/fox/${frame}.${ext}`, ext);
  }
  checkB64("../src-tauri/icons/icon.png", "png");
  checkB64("../src-tauri/icons/icon.ico", "ico");
});

import { normalizeConnectors, protectionStatus, mockBanner } from "../src/logic/stateMachine.mjs";
import { dismissPending } from "../src/logic/dismissPending.mjs";

const LIVE = { kella: "live", wp: "live", mailmon: "live", vps: "polling" };

test("honesty: All Systems Protected only when connected + all connectors live", () => {
  const live = normalizeConnectors({ ...LIVE, aggregate: "live" });
  assert.deepEqual(protectionStatus({ connected: true, connectors: live }), {
    level: "protected", line1: "All Systems Protected", line2: "Online • Ready",
  });
  // Disconnected never claims protection, even with last-known live modes.
  assert.equal(protectionStatus({ connected: false, connectors: live }).line1,
    "Brain disconnected");
  // Unknown modes (older Brain) -> setup needed, never protected.
  const unknown = protectionStatus({ connected: true, connectors: null });
  assert.equal(unknown.level, "setup");
  assert.equal(unknown.line1, "Setup needed");
});

test("honesty: mock and not_configured status text with per-connector detail", () => {
  const mock = protectionStatus({
    connected: true,
    connectors: normalizeConnectors({ kella: "mock", wp: "live", mailmon: "mock", vps: "mock" }),
  });
  assert.equal(mock.level, "mock");
  assert.match(mockBanner({ connected: true, connectors: normalizeConnectors({ kella: "mock", wp: "live", mailmon: "mock", vps: "mock" }) }), /MOCK \/ DEMO/);
  assert.equal(mockBanner({ connected: true, connectors: normalizeConnectors({ kella: "live", wp: "live", mailmon: "live", vps: "polling" }) }), null);
  assert.equal(mockBanner({ connected: false, connectors: null }), null);
  assert.equal(mock.line1, "Connected (mock data)");
  assert.match(mock.line2, /kella mock/);
  assert.match(mock.line2, /wp live/);

  const setup = protectionStatus({
    connected: true,
    connectors: normalizeConnectors(
      { kella: "live", wp: "not_configured", mailmon: "mock", vps: "polling" }),
  });
  assert.equal(setup.level, "setup");
  assert.equal(setup.line1, "Setup needed");
  assert.match(setup.line2, /wp not configured/);
});

test("honesty: normalizeConnectors recomputes aggregate, rejects malformed", () => {
  // Wire aggregate lying "live" beside a mock connector is not trusted.
  assert.equal(normalizeConnectors({ ...LIVE, wp: "mock", aggregate: "live" }).aggregate, "mock");
  assert.equal(normalizeConnectors({ ...LIVE, vps: "not_connected" }).aggregate, "not_configured");
  assert.equal(normalizeConnectors(null), null);
  assert.equal(normalizeConnectors({ kella: "live" }), null);
  assert.equal(normalizeConnectors({ ...LIVE, wp: "banana" }), null);
  const s = normalizeCharacterState({ mood: "idle", connectors: { ...LIVE } });
  assert.equal(s.connectors.aggregate, "live");
  assert.equal(normalizeCharacterState({ mood: "idle" }).connectors, null);
});

test("honesty: Cancel calls Brain dismiss; local hide only on failure", async () => {
  let calls = 0;
  const ok = await dismissPending({
    send: async () => { calls++; },
    isAbortError,
  });
  assert.equal(calls, 1);
  assert.deepEqual(ok, { outcome: "dismissed", localHide: false, message: "Cancelled on Brain." });

  const failed = await dismissPending({
    send: async () => { throw new Error("Brain HTTP 503"); },
    isAbortError,
  });
  assert.equal(failed.outcome, "local-hide");
  assert.equal(failed.localHide, true);
  assert.match(failed.message, /didn't reach Brain \(Brain HTTP 503\)/);
  assert.match(failed.message, /hidden on this PC only/);
  assert.match(failed.message, /still holds it until it expires/);

  const abort = new Error("aborted");
  abort.name = "AbortError";
  const aborted = await dismissPending({
    send: async () => { throw abort; },
    isAbortError,
  });
  assert.equal(aborted.outcome, "aborted");
  assert.equal(aborted.localHide, false);
  assert.match(aborted.message, /may already have cancelled it/);
});

test("honesty: main.js Cancel is wired to POST /v1/dismiss, not local-only", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /brainFetch\(`\/v1\/dismiss\/\$\{encodeURIComponent\(id\)\}`/);
  // Cancel validates settings upfront, exactly like Confirm, so an
  // invalid Brain URL/token fails before any dismiss attempt.
  const cancelBody = main.slice(main.indexOf("async function cancelPending"));
  const validateAt = cancelBody.indexOf("assertSettingsValid(state.settingsValid)");
  const dismissAt = cancelBody.indexOf("dismissPending({");
  assert.ok(validateAt !== -1 && validateAt < dismissAt,
    "cancelPending must assertSettingsValid before dismissing");
  assert.doesNotMatch(main, /local dismiss only/);
  assert.doesNotMatch(main, /Dismissed locally/);
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /All Systems Protected/);
});

test("confirm buttons: dismiss in flight locks both, labels honestly", () => {
  const now = Date.parse("2026-12-20T00:00:30Z");
  const exp = "2026-12-20T00:01:30Z";
  let s = confirmButtonState(
    { approvingId: null, dismissingId: "mine", pendingId: "mine", expiresAt: exp, now });
  assert.equal(s.approveDisabled, true);
  assert.equal(s.dismissDisabled, true);
  assert.equal(s.dismissLabel, "Cancelling…");
  assert.equal(s.approveLabel, "Confirm");
  s = confirmButtonState(
    { approvingId: null, dismissingId: "other", pendingId: "mine", expiresAt: exp, now });
  assert.equal(s.dismissDisabled, true);
  assert.equal(s.dismissLabel, "Cancel");
});

test("drawer: settings scrolls, Save sticky, header drags, window fits screen", () => {
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const cap = JSON.parse(readFileSync(
    new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8"));
  const conf = JSON.parse(readFileSync(
    new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  // Pointer-threshold drag (no drag-region swallowing clicks); the
  // capability allows native startDragging.
  assert.doesNotMatch(html, /data-tauri-drag-region/);
  assert.ok(cap.permissions.includes("core:window:allow-start-dragging"));
  // Save lives in a sticky actions bar inside a scrollable settings form.
  assert.match(html, /class="settings-actions">\s*<button type="submit">Save/);
  assert.match(css, /#settings \{[^}]*overflow-y: auto/);
  assert.match(css, /#settings \{[^}]*max-height:/);
  assert.match(css, /\.settings-actions \{ position: sticky; bottom: 0;/);
  assert.match(css, /#drawer \{[^}]*max-height: calc\(100dvh/);
  // Window resizable with sane bounds; Rust caps drawer to the monitor
  // and anchors resize to the dragged bottom-right corner.
  const win = conf.app.windows[0];
  assert.equal(win.resizable, true);
  assert.ok(win.maxHeight >= 560 && win.maxWidth >= 380);
  assert.match(rust, /h = h\.min\(\(size\.height - 80\.0\)/);
  assert.match(rust, /pos\.x \+ size\.width, pos\.y \+ size\.height/);
});

import { shouldStartDrag, clampPosition, DRAG_THRESHOLD_PX } from "../src/logic/drag.mjs";

test("drag: <=4px is a click, >4px drags; position clamps to work area", () => {
  assert.equal(DRAG_THRESHOLD_PX, 4);
  assert.equal(shouldStartDrag({ x: 0, y: 0 }, { x: 4, y: 0 }), false);
  assert.equal(shouldStartDrag({ x: 0, y: 0 }, { x: 3, y: 3 }), true); // 4.24px
  assert.equal(shouldStartDrag({ x: 10, y: 10 }, { x: 10, y: 15 }), true);
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(clampPosition({ x: -50, y: 2000 }, { width: 380, height: 560 }, area),
    { x: 0, y: 480 });
  assert.deepEqual(clampPosition({ x: 5000, y: -9 }, { width: 96, height: 96 }, area),
    { x: 1824, y: 0 });
});

test("fox: no CSS drop-shadow/filter halo, position persists in Rust", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /filter:\s*drop-shadow/);
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /attachDrag/);
  assert.match(main, /startNativeDrag/);
  assert.match(main, /windowTarget: window/);
  assert.match(main, /attachDrag\(\$\("fox-btn"\)/);
  assert.match(main, /attachDrag\(\$\("drawer-head"\)/);
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /schedule_anchor_persist/);
  assert.match(rust, /WindowEvent::Moved/);
  assert.match(rust, /window_anchor_x/);
  // Gemini Step-1: debounced writes, shared settings mutex, flush on
  // close/quit, anchor only from collapsed non-minimized window.
  assert.match(rust, /POSITION_DEBOUNCE: Duration = Duration::from_millis\(400\)/);
  assert.match(rust, /static SETTINGS_LOCK: Mutex<\(\)>/);
  assert.match(rust, /flush_anchor_persist/);
  assert.match(rust, /CloseRequested/);
  assert.match(rust, /should_persist_anchor\(DRAWER_MODE/);
  assert.match(rust, /is_minimized/);
  assert.doesNotMatch(rust, /persist_window_position/);
  const conf = JSON.parse(readFileSync(
    new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(conf.app.windows[0].transparent, true);
  assert.equal(conf.app.windows[0].shadow, false);
});

import { attachDrag } from "../src/logic/drag.mjs";

function fakeDragSurface() {
  const el = new EventTarget();
  el.captured = [];
  el.setPointerCapture = (id) => { el.captured.push(id); };
  const win = new EventTarget();
  const fire = (target, type, props = {}) => {
    const e = new Event(type);
    Object.assign(e, { button: 0, clientX: 0, clientY: 0, pointerId: 1, detail: 1 }, props);
    target.dispatchEvent(e);
  };
  return { el, win, fire };
}

test("attachDrag: click <=4px toggles, capture requested, window up resets", async () => {
  const { el, win, fire } = fakeDragSurface();
  let clicks = 0, drags = 0;
  attachDrag(el, { onClick: () => clicks++, startDragging: async () => drags++, windowTarget: win });
  fire(el, "pointerdown", { clientX: 10, clientY: 10 });
  assert.deepEqual(el.captured, [1]); // pointer capture on down
  fire(win, "pointermove", { clientX: 12, clientY: 11 }); // within threshold
  fire(win, "pointerup", { clientX: 12, clientY: 11 }); // release outside element
  assert.equal(clicks, 1);
  assert.equal(drags, 0);
  // State was reset: a stray up does not click again.
  fire(win, "pointerup", {});
  assert.equal(clicks, 1);
});

test("attachDrag: >4px drags once, no click after, finally-reset even on throw", async () => {
  const { el, win, fire } = fakeDragSurface();
  let clicks = 0, drags = 0;
  attachDrag(el, {
    onClick: () => clicks++,
    startDragging: async () => { drags++; throw new Error("native drag failed"); },
    windowTarget: win,
  });
  fire(el, "pointerdown", { clientX: 0, clientY: 0 });
  fire(el, "pointermove", { clientX: 20, clientY: 0 });
  fire(win, "pointermove", { clientX: 30, clientY: 0 }); // duplicate via window: ignored
  await new Promise((r) => setTimeout(r, 0)); // let finally reset run
  assert.equal(drags, 1);
  fire(win, "pointerup", { clientX: 30, clientY: 0 }); // drag must not become a click
  assert.equal(clicks, 0);
  // Next press starts clean and can click (no stale dragging state).
  fire(el, "pointerdown", { clientX: 5, clientY: 5 });
  fire(el, "pointerup", { clientX: 5, clientY: 5 });
  assert.equal(clicks, 1);
});

test("attachDrag: pointercancel and keyboard click", async () => {
  const { el, win, fire } = fakeDragSurface();
  let clicks = 0;
  attachDrag(el, { onClick: () => clicks++, startDragging: async () => {}, windowTarget: win });
  fire(el, "pointerdown", { clientX: 0, clientY: 0 });
  fire(win, "pointercancel", {});
  fire(win, "pointerup", {});
  assert.equal(clicks, 0); // cancelled press never clicks
  fire(el, "click", { detail: 0 }); // keyboard activation
  assert.equal(clicks, 1);
  fire(el, "click", { detail: 1 }); // pointer click already handled by pointerup
  assert.equal(clicks, 1);
});

test("Step3 minor: emergencyStop discards recording", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /stopConversation\(false\); stopSpeaking\(\)/); // emergency stop ends call + speech
  assert.match(main, /pieceHandler = null;/);
});

test("Step4 pc modes: isolated default, full opt-in, secret/confirm block, mouse pause", async () => {
  const { PcSession, normalizePcMode, validatePcCommand } =
    await import("../src/logic/pcModes.mjs");
  assert.equal(normalizePcMode(undefined), "isolated");
  assert.equal(validatePcCommand({ tool_id: "pc.action", params: { mode: "full_pc", action: "click", x: 1, y: 2 } }, "isolated").ok, false);
  assert.equal(validatePcCommand({ tool_id: "pc.action", params: { mode: "full_pc", action: "click", x: 1, y: 2 } }, "full_pc").ok, true);
  assert.equal(validatePcCommand({ tool_id: "pc.action", params: { action: "fill", selector: "#otp" } }, "isolated").ok, false);
  assert.equal(validatePcCommand({ tool_id: "pc.action", params: { action: "click", element_name: "Confirm", url: "https://guardko.example" } }, "isolated").ok, false);
  const s = new PcSession(); s.begin("x"); s.noteCursor({ x: 100, y: 100 });
  assert.equal(s.checkMouseTouch({ x: 110, y: 100 }), false);
  assert.equal(s.checkMouseTouch({ x: 200, y: 100 }), true);
  s.resume(); s.stop(); assert.equal(s.blocked, true);
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /id="pc-mode"/); assert.match(html, /Full PC control \(opt-in\)/);
  assert.match(html, /id="pc-stop"/);
  const rust = readFileSync(new URL("../src-tauri/src/pc.rs", import.meta.url), "utf8");
  assert.match(rust, /own Confirm card/); assert.match(rust, /Mikuda/);
});

test("Step6 wizard: steps, BYO key, secrets never persisted", async () => {
  const w = await import("../src/logic/wizard.mjs");
  assert.deepEqual(w.WIZARD_STEPS, ["brain","language","mode","provider","mail_cv","kella","done"]);
  assert.equal(w.needsWizard({}), true);
  assert.equal(w.needsWizard({ wizardDone: true }), false);
  assert.equal(w.needsWizard({ brainToken: "x".repeat(20) }), true); // auto token must not skip setup
  assert.equal(w.validateApiKey("gemini", "AIza" + "x".repeat(20)).ok, true);
  assert.equal(w.validateApiKey("gemini", "sk-" + "x".repeat(20)).ok, false);
  assert.equal(w.validateApiKey("claude", "sk-ant-" + "x".repeat(20)).ok, true);
  assert.equal(w.validateKellaKey("").skipped, true);
  assert.equal(w.validateMail("bad").ok, false);
  assert.equal(w.DEFAULT_MODEL, "gemini-3.5-flash-lite");
  assert.deepEqual(w.MODEL_CHOICES.map((m) => m.id), ["gemini-3.5-flash-lite", "gemini-helium", "custom"]);
  assert.equal(w.resolveModel("gemini-3.5-flash-lite", ""), "gemini-3.5-flash-lite");
  assert.equal(w.resolveModel("custom", " my-model "), "my-model");
  assert.equal(w.validateModel("custom", "bad model!").ok, false);
  assert.equal(w.normalizeModelChoice("unknown"), "gemini-3.5-flash-lite");
  const saved = w.wizardSettings({ voiceLang:"bn-BD", pcMode:"full_pc", provider:"groq", modelChoice:"custom", customModel:" my-model ", apiKey:"SECRET", kellaKey:"SECRET2" });
  assert.deepEqual(saved, { voiceLang:"bn-BD", pcMode:"full_pc", provider:"groq", modelChoice:"custom", customModel:"my-model", wizardDone:true });
  assert.ok(!JSON.stringify(saved).includes("SECRET"));
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /id="wizard"/); assert.match(html, /wiz-test-key/); assert.match(html, /wiz-kella/);
  // No brain token in user UI: automatic local connection only.
  assert.ok(!html.includes("brain-token")); assert.ok(!/Brain token/.test(html));
  assert.match(html, /no token to paste/); assert.match(html, /id="mock-banner"/);
  assert.match(html, /id="wiz-check-brain"/);
  assert.equal(w.classifyBrainVerify({ healthOk: true, authOk: true }).ok, true);
  assert.equal(w.classifyBrainVerify({ healthOk: false, authOk: false }).ok, false);
  assert.match(w.classifyBrainVerify({ healthOk: false }).note, /not running/);
  assert.match(w.classifyBrainVerify({ healthOk: true, authOk: false }).note, /did not accept/);
  assert.match(html, /id="settings-model"/); assert.match(html, /id="settings-custom-model"/); assert.match(html, /id="wiz-model"/);
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.ok(!main.includes("brain-token"));
  assert.match(main, /checkWizardBrain/); assert.match(main, /\/v1\/character\/state/);
  assert.match(main, /mockBanner/);
  assert.match(main, /needsWizard/); assert.ok(!/localStorage\.setItem\([^)]*apiKey/.test(main));
  // Gemini Step6: key wired to Brain session config, Kella honest, CV chunked 5MB.
  assert.match(main, /\/v1\/config\/session/); assert.match(main, /applyWizardKey/);
  assert.match(w.KELLA_NOTE, /does not connect/);
  assert.equal(w.validateCvFile({ name: "cv.pdf", size: w.MAX_CV_BYTES }).ok, true);
  assert.equal(w.validateCvFile({ name: "cv.pdf", size: w.MAX_CV_BYTES + 1 }).ok, false);
  assert.equal(w.validateCvFile({ name: "cv.exe", size: 10 }).ok, false);
  const big = new Uint8Array(5 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
  const b64 = w.bytesToBase64Chunked(big);
  assert.equal(Buffer.from(b64, "base64").length, big.length);
  assert.equal(Buffer.from(b64, "base64")[4096 * 100], big[4096 * 100]);
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /provider: default_provider\(\)/);
  assert.match(rust, /wizard_done: false/);
  assert.match(rust, /normalize_provider/);
  assert.match(rust, /model_choice: default_model_choice\(\)/);
  assert.match(rust, /valid_custom_model/);
});

import { VadDetector, Conversation, SpeakDedupe, rmsOf } from "../src/logic/conversation.mjs";
test("voice call: VAD auto-send on pause, blip ignored, barge-in strict", () => {
  const vad = new VadDetector({ silenceMs: 900 });
  assert.equal(vad.push(0.001, 0), null);
  assert.equal(vad.push(0.2, 100), null); // needs sustained
  assert.equal(vad.push(0.2, 250), "speech-start");
  assert.equal(vad.push(0.2, 900), null);
  assert.equal(vad.push(0.001, 1200), null); // pause not long enough
  assert.equal(vad.push(0.001, 1850), "speech-end"); // auto-send
  const blip = new VadDetector({ silenceMs: 900 });
  blip.push(0.2, 0); blip.push(0.2, 150);
  assert.equal(blip.push(0.001, 1200), null); // cough: no send
  const barge = new VadDetector({ bargeIn: true });
  assert.equal(barge.push(0.05, 0), null); // own-voice echo level
  assert.equal(barge.push(0.05, 500), null);
  barge.push(0.25, 1000);
  assert.equal(barge.push(0.25, 1400), null); // side-talk: needs 500ms sustained
  assert.equal(barge.push(0.25, 1550), "speech-start"); // real interrupt
  const echo = new VadDetector({ bargeIn: true });
  echo.push(0.12, 0); assert.equal(echo.push(0.12, 2000), null); // below barge threshold
  assert.ok(rmsOf(new Float32Array([0.5, -0.5])) > 0.49);
});
test("voice call: turn loop, barge-in, error survives, speak dedupe", () => {
  const c = new Conversation();
  assert.equal(c.next("speech-end"), "off");
  c.next("start"); assert.equal(c.state, "listening");
  c.next("speech-end"); assert.equal(c.state, "thinking");
  c.next("reply"); assert.equal(c.state, "speaking");
  c.next("barge-in"); assert.equal(c.state, "listening"); // interrupt
  c.next("speech-end"); c.next("reply"); c.next("spoken");
  assert.equal(c.state, "listening"); // no tap again
  c.next("speech-end"); c.next("error"); assert.equal(c.state, "listening");
  c.next("stop"); assert.equal(c.active, false);
  const d = new SpeakDedupe();
  assert.equal(d.claim("reply-1", 1000), true);
  assert.equal(d.claim("reply-1", 2000), false); // SSE + response: once
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /\/v1\/tts/); assert.match(main, /echoCancellation: true/);
  assert.match(main, /convo\.next\("barge-in"\)/);
  assert.match(main, /cloudFirst/); // Bangla cloud TTS first
});

import { TalkingMode, matchWakeWord, classifyDirectedSpeech, isStopPhrase,
  normalizeAssistantName, TALKING_IDLE_MS } from "../src/logic/wakeWord.mjs";
test("talking mode: wake name default/custom, command, stop, quiet loop", () => {
  assert.equal(normalizeAssistantName(""), "Guardko");
  assert.equal(normalizeAssistantName("  Milo   Fox "), "Milo Fox");
  // Default name: English, Banglish wobble, Bangla script.
  assert.deepEqual(matchWakeWord("Guardko"), { matched: true, directed: true, command: "" });
  assert.deepEqual(matchWakeWord("guardko mail check koro"),
    { matched: true, directed: true, command: "mail check koro" });
  // Side-talk: name buried in someone else's sentence -> ignore.
  const side = matchWakeWord("kalke guardko niye onek kotha hoiche office e", "Guardko");
  assert.equal(side.matched, true); assert.equal(side.directed, false);
  assert.equal(matchWakeWord("hey Sunera mail check koro", "Sunera").directed, true);
  // Directed classification by phase.
  assert.equal(classifyDirectedSpeech("office e guardko niye kotha hocche", "Guardko",
    { phase: "quiet" }).directed, false);
  assert.equal(classifyDirectedSpeech("Sunera edge open koro", "Sunera",
    { phase: "quiet" }).command, "edge open koro");
  assert.equal(classifyDirectedSpeech("aro bolo", "Sunera",
    { phase: "listening", msSinceReply: 3000 }).directed, true); // follow-up window
  assert.equal(classifyDirectedSpeech("tumi kalke office jaba naki", "Sunera",
    { phase: "listening", msSinceReply: 60_000 }).directed, false); // background
  assert.equal(classifyDirectedSpeech("Sunera tham", "Sunera",
    { phase: "speaking" }).directed, true);
  assert.equal(classifyDirectedSpeech("na na ami oke bolchilam kalke jabo", "Sunera",
    { phase: "speaking" }).directed, false); // side-talk must not cut reply
  assert.equal(matchWakeWord("gardko shuno").matched, true);
  assert.equal(matchWakeWord("গার্ডকো শোনো").matched, true);
  assert.equal(matchWakeWord("ajke weather kemon").matched, false);
  assert.equal(matchWakeWord("guard the gate").matched, false);
  // Custom name replaces default; short names stay exact.
  assert.equal(matchWakeWord("Milo Fox hello", "Milo Fox").command, "hello");
  assert.equal(matchWakeWord("Guardko hello", "Milo Fox").matched, false);
  assert.equal(matchWakeWord("mile hello", "Milo").matched, false);
  assert.equal(matchWakeWord("milo hello", "Milo").matched, true);
  // Stop phrases end chat -> quiet.
  assert.equal(isStopPhrase("Guardko chup"), true);
  assert.equal(isStopPhrase("that's all"), true);
  assert.equal(isStopPhrase("mail check koro"), false);
  assert.ok(TALKING_IDLE_MS >= 10_000);
  const t = new TalkingMode();
  assert.equal(t.next("wake"), "off"); // disabled: no listening
  t.next("enable"); assert.equal(t.state, "quiet");
  t.next("wake"); assert.equal(t.state, "talking");
  t.next("idle"); assert.equal(t.state, "quiet"); // quiet, not dead
  t.next("wake"); t.next("stop-phrase"); assert.equal(t.state, "quiet");
  t.next("disable"); assert.equal(t.state, "off");
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /id="talking-mode"/); assert.match(html, /id="assistant-name"/);
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /startWakeListener/); assert.match(main, /matchWakeWord/);
  assert.match(main, /TALKING_IDLE_MS/); assert.match(main, /syncTalkingMode\(\)/);
  assert.match(main, /classifyDirectedSpeech/); assert.match(main, /hit\.directed/);
  assert.match(html, /id="settings-cv"/); assert.match(main, /settings-cv-upload/);
  assert.match(main, /cv_upload/); // Downloads CV stripped before Brain result
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /talking_mode: false/);
  assert.match(rust, /assistant_name: default_assistant_name\(\)/);
  assert.match(rust, /normalize_assistant_name/);
});

import { isNetworkError, reconnectHint, CHAT_QUEUED_STATUS, STREAM_STALL_MS } from "../src/logic/reconnect.mjs";
test("brain reconnect: network retryable, auth not, hint after repeats", () => {
  assert.ok(isNetworkError(new TypeError("Failed to fetch")));
  assert.ok(isNetworkError(new Error("stream stalled — no heartbeat")));
  assert.equal(isNetworkError(new Error("Brain HTTP 401")), false);
  assert.match(reconnectHint(0, "http://127.0.0.1:8787"), /retrying/);
  assert.match(reconnectHint(3, "http://127.0.0.1:8787"), /npm start/);
  assert.match(CHAT_QUEUED_STATUS, /queue/);
  assert.ok(STREAM_STALL_MS > 25_000);
});

import { spokenLang, isBanglaUi, decideQuietSegment, LiveTranscript, phaseLabel, voiceFailure } from "../src/logic/assistantLoop.mjs";
test("bangla voice loop: wake segment, live transcript, bn-first", () => {
  assert.equal(spokenLang("auto"), "bn-BD");
  assert.equal(spokenLang("en-US"), "en-US");
  assert.equal(isBanglaUi("auto"), true);
  // Quiet: directed wake (Bangla/Banglish/custom Sunera) wakes.
  assert.deepEqual(decideQuietSegment("সুনেরা, মেইল চেক করো", "Sunera").wake, true);
  assert.equal(decideQuietSegment("Sunera mail check koro", "Sunera").command, "mail check koro");
  assert.equal(decideQuietSegment("shunera hello", "Sunera").wake, true);
  // Side-talk / background discarded, never chatted.
  assert.equal(decideQuietSegment("ami kalke Sunera ke bolsilam jete", "Sunera").wake, false);
  assert.equal(decideQuietSegment("bhai cha khabi naki", "Sunera").wake, false);
  // Live draft: interim -> final -> speaking -> clear.
  const live = new LiveTranscript();
  assert.equal(live.view().visible, false);
  live.listening(); assert.equal(live.view().phase, "listening");
  live.interim("আমার মেইল"); assert.equal(live.view().text, "আমার মেইল");
  live.final("আমার মেইল চেক করো"); assert.equal(live.view().phase, "thinking");
  live.speaking(); assert.equal(live.view().text, "");
  live.clear(); assert.equal(live.view().visible, false);
  assert.match(phaseLabel("listening", "auto"), /শুনছি/);
  assert.match(phaseLabel("quiet", "auto", "Sunera"), /Sunera/);
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /decideQuietSegment/); // cloud segment wake, not WebView-only
  assert.match(main, /transcribeSamples/);
  assert.match(main, /liveTranscript\.interim/);
  assert.match(main, /spokenLang\(state\.settings\.voiceLang\)/);
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /id="live-bar"/);
});

import { isNearBottom } from "../src/logic/chatStore.mjs";
import { clampDrawerSize } from "../src/logic/drag.mjs";
test("design: last chat sticks bottom, mock one line, bottom resize grip", () => {
  assert.equal(isNearBottom({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 }), true);
  assert.equal(isNearBottom({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 }), false);
  assert.deepEqual(clampDrawerSize(380, 560), { width: 380, height: 560 });
  assert.deepEqual(clampDrawerSize(100, 5000), { width: 320, height: 920 });
  assert.deepEqual(clampDrawerSize(NaN, NaN), { width: 380, height: 560 });
  const banner = mockBanner({ connected: true, connectors: normalizeConnectors({ kella: "mock", wp: "mock", mailmon: "mock", vps: "mock" }) });
  assert.ok(banner.length <= 48 && !banner.includes("\n"));
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /#app\.drawer #fox-btn\{display:none\}/);
  assert.match(css, /#mock-banner\{[^}]*white-space:nowrap/);
  assert.match(css, /#resize-handle\{[^}]*cursor:nwse-resize/);
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /id="resize-handle"/);
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /scrollChatBottom/); assert.match(main, /isNearBottom/);
  assert.match(main, /resize_drawer/); assert.match(main, /persist: true/);
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /fn resize_drawer/); assert.match(rust, /clamp_drawer_size/);
  assert.match(rust, /drawer_width/);
});

import { foldText } from "../src/logic/wakeWord.mjs";
import { withTimeout, isEchoOfReply } from "../src/logic/conversation.mjs";
test("claude voice: bangla marks, thamo/chup, false stop, echo, bn_BD", async () => {
  // Combining marks survive folding (vowel signs + virama).
  assert.equal(foldText("থামো!"), "থামো");
  assert.equal(foldText("গার্ডকো শোনো"), "গার্ডকো শোনো");
  assert.equal(foldText("সুনেরা, মেইল চেক করো"), "সুনেরা মেইল চেক করো");
  assert.equal(matchWakeWord("সুনেরা মেইল চেক করো", "Sunera").directed, true);
  // thamo/chup in Bangla + Banglish stop; filler ok.
  for (const t of ["থামো", "থাম", "চুপ", "চুপ করো", "Sunera থামো",
    "thamo", "chup koro ekhon", "আর বলো না"]) {
    assert.equal(isStopPhrase(t, "Sunera"), true, t);
  }
  // False stop: stop word inside a real command must not stop.
  for (const t of ["bye the way mail check koro",
    "stop talking about vps mail bolo", "chup kore golpo ta bolo",
    "that's all the mail i got check koro"]) {
    assert.equal(isStopPhrase(t, "Sunera"), false, t);
  }
  // bn_BD stored value normalizes to BCP-47 everywhere.
  assert.equal(spokenLang("bn_BD"), "bn-BD");
  assert.equal(normalizeVoiceLang("bn_BD"), "bn-BD");
  assert.equal(normalizeVoiceLang("BN-bd"), "bn-BD");
  // Echo: own reply heard back is dropped; short yes never is.
  assert.equal(isEchoOfReply("মেইল চেক করে বলছি কোনো নতুন মেইল নেই",
    "মেইল চেক করে বলছি, কোনো নতুন মেইল নেই।"), true);
  assert.equal(isEchoOfReply("হ্যাঁ", "মেইল চেক করে বলছি কোনো নতুন মেইল নেই"), false);
  assert.equal(isEchoOfReply("edge open koro ekhon", "mail check kore bolchi"), false);
  // Hang guard rejects instead of freezing the call.
  await assert.rejects(withTimeout(new Promise(() => {}), 20, "transcribe"), /timed out/);
  assert.equal(await withTimeout(Promise.resolve(7), 1000), 7);
  // Short yes passes VAD min-speech used by the call loop.
  const vad = new VadDetector({ silenceMs: 1400, minSpeechMs: 200 });
  vad.push(0.2, 0); assert.equal(vad.push(0.2, 120), "speech-start");
  vad.push(0.2, 260); vad.push(0.001, 400);
  assert.equal(vad.push(0.001, 1700), "speech-end");
  // WebSpeech final re-delivered after restart submits once.
  const vs = new VoiceSession("");
  assert.equal(vs.handle([{ isFinal: true, transcript: "mail check koro" }]).submit, "mail check koro");
  assert.equal(vs.handle([{ isFinal: true, transcript: "mail check koro" }]).submit, null);
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /voiceTurn/); assert.match(main, /isEchoOfReply/);
  assert.match(main, /withTimeout\(brain\.fetchJson\("\/v1\/transcribe"/);
  assert.match(main, /restarts > 8/); assert.match(main, /e\.resultIndex/);
});

import { SpeechSplitter, Resampler16k, PieceBuffer, encodeWav16,
  hasSpeech, trimSpoken, loudness, quietPart, PIECE_SAMPLES } from "../src/logic/micCapture.mjs";
const hum = (level) => new Float32Array(PIECE_SAMPLES).fill(level);
function feed(splitter, level, count) {
  const steps = [];
  for (let n = 0; n < count; n++) {
    const step = splitter.push(hum(level));
    if (step) steps.push([n, step]);
  }
  return steps;
}
test("mikuda mic: splitter begins/pauses/ends, fan+knock dropped", () => {
  const ears = new SpeechSplitter();
  assert.deepEqual(feed(ears, 0.001, 100), []);
  assert.deepEqual(feed(ears, 0.05, 30), [[1, "began"]]);
  assert.deepEqual(feed(ears, 0.001, 20), [[9, "pause"]]);
  assert.deepEqual(feed(ears, 0.05, 10), [[0, "goes-on"]]);
  assert.deepEqual(feed(ears, 0.001, 40), [[9, "pause"], [39, "end"]]);
  // 200 ms pre-roll kept: 10+30+20+10+40 pieces.
  assert.equal(ears.sound().length, 110 * PIECE_SAMPLES);

  const knock = new SpeechSplitter();
  feed(knock, 0.001, 100); feed(knock, 0.3, 4);
  assert.deepEqual(feed(knock, 0.001, 60), [[39, "nothing"]]);
  // A fan becomes the room, then real speech still begins.
  feed(knock, 0.02, 400);
  assert.equal(knock.talking, false);
  assert.deepEqual(feed(knock, 0.02, 400), []);
  assert.deepEqual(feed(knock, 0.1, 5), [[1, "began"]]);

  // Soft word endings stay (quieter than start, louder than room).
  const soft = new SpeechSplitter();
  feed(soft, 0.001, 100); feed(soft, 0.05, 20);
  assert.deepEqual(feed(soft, 0.0035, 30), []);
  assert.equal(soft.talking, true);

  // Nobody talks forever: 15 s cap ends the sentence.
  const long = new SpeechSplitter();
  feed(long, 0.001, 200);
  let ended = false;
  for (let i = 0; i < 200 && !ended; i++) {
    ended = feed(long, 0.05, 4).some(([, s]) => s === "end") ||
      feed(long, 0.001, 2).some(([, s]) => s === "end");
  }
  assert.equal(ended, true);
});
test("mikuda mic: silence never sent, trim, wav, resample, pieces", () => {
  const silence = new Float32Array(PIECE_SAMPLES * 50).fill(0.001);
  assert.equal(hasSpeech(silence), false);
  assert.equal(hasSpeech(new Float32Array(PIECE_SAMPLES * 50).fill(0.02)), false); // fan
  const spoken = new Float32Array(PIECE_SAMPLES * 90).fill(0.001);
  spoken.fill(0.05, PIECE_SAMPLES * 20, PIECE_SAMPLES * 50);
  assert.equal(hasSpeech(spoken), true);
  assert.equal(trimSpoken(spoken).length, 36 * PIECE_SAMPLES); // 60ms air each side, soft edges survive
  assert.equal(hasSpeech(new Float32Array(0)), false);

  const wav = encodeWav16(new Float32Array([0, 0.5, -1, 2]));
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wav.subarray(8, 12)), "WAVE");
  const view = new DataView(wav.buffer);
  assert.equal(view.getUint32(24, true), 16000); // 16 kHz
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint16(34, true), 16); // 16-bit
  assert.equal(wav.length, 44 + 8);
  assert.equal(view.getInt16(44 + 4, true), -32767);
  assert.equal(view.getInt16(44 + 6, true), 32767); // clamped

  // 48 kHz device -> 16 kHz: 4800 samples in, ~1600 out, carry works.
  const rs = new Resampler16k(48000);
  const out1 = rs.push(new Float32Array(4800).fill(0.1));
  const out2 = rs.push(new Float32Array(4800).fill(0.1));
  assert.ok(Math.abs(out1.length + out2.length - 3200) <= 2);
  assert.ok(Math.abs(out1[100] - 0.1) < 0.001);

  const pb = new PieceBuffer();
  assert.equal(pb.push(new Float32Array(100)).length, 0);
  const pieces = pb.push(new Float32Array(600));
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].length, PIECE_SAMPLES);

  assert.ok(Math.abs(loudness(hum(0.05)) - 0.05) < 1e-6);
  assert.equal(quietPart([]), 0);

  // Main capture path: worklet pieces + splitter + Gemini WAV,
  // no MediaRecorder/analyser polling design left.
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /mic-worklet\.js/);
  assert.match(main, /new SpeechSplitter\(\)/);
  assert.match(main, /encodeWav16\(trimSpoken\(samples\)\)/);
  assert.match(main, /mime_type: "audio\/wav"/);
  assert.doesNotMatch(main, /MediaRecorder|createAnalyser|VadDetector/);
  const worklet = readFileSync(new URL("../src/mic-worklet.js", import.meta.url), "utf8");
  assert.match(worklet, /registerProcessor\("guardko-mic"/);
});
test("mikuda workable: pull graph, single-flight, wake queue, no early call", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  // Worklet must reach destination (muted) or WebView2 may not render it.
  assert.match(main, /node\.connect\(mute\); mute\.connect\(audioCtx\.destination\)/);
  // Mic open is single-flight; permission vs no-device told apart.
  assert.match(main, /micOpening = openMic\(\)/);
  assert.match(main, /NotAllowedError/);
  // Suspended context (talking auto-start) warns + gesture retries.
  assert.match(main, /audioCtx\.state !== "running"/);
  assert.doesNotMatch(main, /unlockAudio, \{ once: true \}/);
  // Wake keeps capturing during transcribe: queued sentences, cap 2.
  assert.match(main, /queue\.push\(samples\)/);
  assert.match(main, /queue\.length > 2/);
  // No early pause transcribe: one Gemini call, whole sentence.
  assert.doesNotMatch(main, /earlyTimer|transcribeSamples\(snapshot\)\.catch/);
  // Wake busy marker set before the mic await (double-start race).
  assert.ok(main.indexOf("busy marker BEFORE await") <
    main.indexOf("await ensureMic()", main.indexOf("busy marker BEFORE await")));
  // Attribution file the micCapture header points at exists.
  const notice = readFileSync(new URL("../../../NOTICE", import.meta.url), "utf8");
  assert.match(notice, /Mikuda/); assert.match(notice, /MIT/);
});

test("listening loop: failure reason visible, retry once, mock stops", () => {
  // Mock transcribe fails identically forever: stop at once, say why.
  const mock = voiceFailure("mock", 0, "auto");
  assert.equal(mock.retry, false);
  assert.match(mock.message, /Gemini API key/);
  // First real failure retries with reason; second stops the loop.
  assert.equal(voiceFailure("transcribe", 0, "auto").retry, true);
  const second = voiceFailure("reply", 1, "auto");
  assert.equal(second.retry, false);
  assert.match(second.message, /Loop thamiye dilam/);
  assert.equal(voiceFailure("empty", 0, "en-US").retry, true);
  // Wiring: failures go through failVoiceTurn, status not overwritten
  // by the listening label, watchdog submits a stuck sentence.
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /function failVoiceTurn\(kind\)/);
  assert.match(main, /beginListeningTurn\(decision\.message\)/);
  assert.match(main, /err\?\.voiceKind \?\? "transcribe"/);
  assert.match(main, /if \(!reply\?\.text\) return failVoiceTurn\("reply"\)/);
  assert.match(main, /peakLevel > 0\.02.*12_000/s);
  assert.doesNotMatch(main, /Didn't catch that/);
  // Quiet mic in a fan room (2.5x room) now begins a sentence;
  // the steady fan itself still never does.
  const ears = new SpeechSplitter();
  feed(ears, 0.02, 400);
  assert.deepEqual(feed(ears, 0.02, 100), []);
  assert.deepEqual(feed(ears, 0.05, 5), [[1, "began"]]);
});

test("shunchi loop: immediate speech begins, soft fan speech, ears persist", () => {
  // Live bug: fresh splitter + speaking at once poisoned the room
  // estimate with the speech itself — no sentence ever began,
  // drawer sat on "শুনছি…" with no transcript.
  const cold = new SpeechSplitter();
  const coldSteps = [];
  for (let i = 0; i < 100; i++) { // varied speech, not a fan hum
    const st = cold.push(hum(i % 4 === 3 ? 0.015 : 0.05));
    if (st) coldSteps.push([i, st]);
  }
  assert.deepEqual(coldSteps, [[1, "began"]]);
  assert.deepEqual(feed(cold, 0.002, 60), [[9, "pause"], [39, "end"]]);
  assert.equal(hasSpeech(cold.sound()), true);
  // Immediate soft speech, varied levels: still begins + ends.
  const softCold = new SpeechSplitter();
  assert.deepEqual(feed(softCold, 0.02, 50), [[1, "began"]]); // <1.5s steady ok
  assert.deepEqual(feed(softCold, 0.002, 60), [[9, "pause"], [39, "end"]]);
  // Soft Bangla in a fan room (~1.8x room) begins; fan alone not.
  const fan = new SpeechSplitter();
  feed(fan, 0.01, 200);
  assert.deepEqual(feed(fan, 0.01, 100), []);
  assert.deepEqual(feed(fan, 0.018, 50), [[1, "began"]]);
  assert.deepEqual(feed(fan, 0.01, 60), [[9, "pause"], [39, "end"]]);
  // Cold loud fan: one false begin, dropped as knock, room learned.
  const loudFan = new SpeechSplitter();
  feed(loudFan, 0.02, 200); // cold loud fan: steady-drop, room learned
  assert.equal(loudFan.talking, false);
  assert.deepEqual(feed(loudFan, 0.02, 100), []);
  // Watchdog rescue buffer holds recent sound even unbegun.
  const rescue = new SpeechSplitter();
  feed(rescue, 0.001, 10); feed(rescue, 0.05, 20);
  assert.ok(rescue.recentSound().length >= 20 * PIECE_SAMPLES);
  assert.equal(hasSpeech(rescue.recentSound()), true);
  // Wiring: one persistent ears, raw mic (no NS/AGC fighting the
  // splitter), low-level hint instead of bare শুনছি.
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /const ears = new SpeechSplitter\(\)/);
  assert.equal((main.match(/const splitter = ears/g) ?? []).length, 3);
  assert.match(main, /noiseSuppression: false, autoGainControl: false/);
  assert.match(main, /recentSound\(\)/);
  assert.match(main, /mic-e awaz khub kom/);
});

import { speakButtonView, speakTurnDecision, speakPhaseLabel } from "../src/logic/speakMode.mjs";
test("speak mode: tap directed, no wake name, stop ends, button face", () => {
  // Plain speech is directed in Speak mode (tap was the direction).
  assert.deepEqual(speakTurnDecision("gmail open koro", "Sunera"),
    { action: "respond", text: "gmail open koro" });
  assert.deepEqual(speakTurnDecision("Sunera, gmail open koro", "Sunera"),
    { action: "respond", text: "gmail open koro" });
  assert.equal(speakTurnDecision("chup", "Sunera").action, "end");
  assert.equal(speakTurnDecision("that's all", "Sunera").action, "end");
  assert.equal(speakTurnDecision("", "Sunera").action, "ignore");
  assert.match(speakButtonView(false, "auto").label, /বলো/);
  assert.match(speakButtonView(true, "en-US").label, /End/);
  assert.match(speakPhaseLabel("listening", "auto"), /শুনছি/);
  assert.match(speakPhaseLabel("speaking", "en-US"), /Speaking/);
});
