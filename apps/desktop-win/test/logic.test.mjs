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
  assert.equal(resolveVoiceLang("auto", "en-GB"), "en-GB"); // universal: OS lang
  assert.equal(resolveVoiceLang("auto", ""), "en-US");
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
  assert.throws(() => assertSettingsValid(false), /invalid/);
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

test("phase 1.8 task3: idle static, low-power/reduced-motion, Ctrl+Alt+Esc", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\[data-mood="idle"\][^{]*\{ animation: none; \}/);
  assert.doesNotMatch(css, /\[data-mood="idle"\][^{]*infinite/);
  assert.match(css, /data-low-power="true"/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  const html = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /Low Power \(Static\)/);
  assert.match(html, /Ctrl\+Alt\+Esc/);
  assert.match(html, /id="fox-fallback"/);
  const rust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /Modifiers::CONTROL \| Modifiers::ALT\), Code::Escape/);
  assert.doesNotMatch(rust, /Shortcut::new\(None, Code::Escape\)/);
  for (const mood of ["idle", "listening", "working", "asking", "alert"]) {
    for (const ext of ["webp", "png"]) {
      assert.equal(existsSync(new URL(`../src/assets/fox/${mood}.${ext}`, import.meta.url)), true, `${mood}.${ext}`);
      assert.equal(existsSync(new URL(`../src/assets/fox/${mood}.${ext}.b64`, import.meta.url)), true, `${mood}.${ext}.b64`);
    }
  }
  assert.equal(existsSync(new URL("../src-tauri/icons/icon.png", import.meta.url)), true);
  assert.equal(existsSync(new URL("../src-tauri/icons/icon.ico", import.meta.url)), true);
});

import { normalizeConnectors, protectionStatus } from "../src/logic/stateMachine.mjs";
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
  // Header is a Tauri drag region and the capability allows it.
  assert.match(html, /id="drawer-head" data-tauri-drag-region/);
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
