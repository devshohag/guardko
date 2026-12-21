import { DoubleEscDetector } from "./logic/doubleEsc.mjs";
import { secondsLeft, fractionLeft } from "./logic/countdown.mjs";
import { backoffDelay } from "./logic/backoff.mjs";
import { ChatStore } from "./logic/chatStore.mjs";
import { SseParser } from "./logic/sseParser.mjs";
import { redact, validateBrainUrl } from "./logic/redact.mjs";
import { OperationTracker, isAbortError } from "./logic/opTracker.mjs";
import { VoiceSession, normalizeVoiceLang, resolveVoiceLang, detectTextLang, pickVoice } from "./logic/voice.mjs";
import { createBrainClient, assertSettingsValid } from "./logic/brainClient.mjs";
import { refreshConfirmRefs, confirmButtonState } from "./logic/confirmState.mjs";
import { resolveMood, MOOD_META, normalizeCharacterState, protectionStatus } from "./logic/stateMachine.mjs";
import { dismissPending } from "./logic/dismissPending.mjs";
import { createFoxView } from "./logic/foxSprite.mjs";
import { attachDrag } from "./logic/drag.mjs";
import { PcSession, normalizePcMode, validatePcCommand } from "./logic/pcModes.mjs";
import { WIZARD_STEPS, PROVIDERS, needsWizard, normalizeProvider, validateApiKey, validateKellaKey, validateMail, validateCvFile, bytesToBase64Chunked, wizardSettings, SECRET_STORAGE_NOTE, KELLA_NOTE } from "./logic/wizard.mjs";
const $ = (id) => document.getElementById(id);
const tauri = window.__TAURI__ ?? null;
const invoke = tauri?.core?.invoke ?? null;
const state = { settings: { brainUrl: "http://127.0.0.1:8787", brainToken: "", silent: false, lowPower: false, voiceLang: "auto", pcMode: "isolated", provider: "gemini", wizardDone: false },
  settingsValid: false, approvingId: null, dismissingId: null, character: normalizeCharacterState(null),
  chat: ChatStore.fromJSON(localStorage.getItem("guardko-chat") ?? "[]"),
  listening: false, working: false, connected: false, generation: 0,
  abort: null, recognition: null, recorder: null, discardRecording: false, dismissed: new Set(), ops: new OperationTracker() };
const escDetector = new DoubleEscDetector();
const foxView = createFoxView({ img: $("fox"), fallback: $("fox-fallback") });
for (let i = 0; i < 36; i++) { const b = document.createElement("i");
  b.style.height = `${8 + Math.round(26 * Math.abs(Math.sin(i * 1.7)))}px`;
  b.style.animationDelay = `${(i % 12) * 0.08}s`; $("wave").append(b); }
const brain = createBrainClient({ getSettings: () => state.settings, isSettingsValid: () => state.settingsValid });
async function loadSettings() {
  try {
    if (invoke) Object.assign(state.settings, await invoke("get_settings"));
    else Object.assign(state.settings, JSON.parse(localStorage.getItem("guardko-settings") ?? "{}"));
  } catch { /* defaults */ }
  state.settings.voiceLang = normalizeVoiceLang(state.settings.voiceLang);
  state.settings.pcMode = normalizePcMode(state.settings.pcMode);
  state.settings.provider = normalizeProvider(state.settings.provider);
  state.settings.wizardDone = !!state.settings.wizardDone;
  $("pc-mode").value = state.settings.pcMode;
  $("pc-mode-warning").hidden = state.settings.pcMode !== "full_pc";
  $("brain-url").value = state.settings.brainUrl; $("brain-token").value = state.settings.brainToken;
  $("silent").checked = !!state.settings.silent;
  state.settings.lowPower = !!state.settings.lowPower;
  $("low-power").checked = state.settings.lowPower; applyLowPower();
  $("voice-lang").value = state.settings.voiceLang;
  const check = state.settings.settingsError
    ? { ok: false, error: state.settings.settingsError }
    : validateBrainUrl(state.settings.brainUrl);
  if (!check.ok) { $("settings-error").textContent = `${check.error}. Fix the Brain URL to connect.`; return; }
  state.settings.brainUrl = check.url; $("brain-url").value = check.url;
  if (String(state.settings.brainToken ?? "").trim().length < 16) {
    $("settings-error").textContent = "Set your Brain token (at least 16 characters) to connect."; return;
  }
  state.settingsValid = true;
}
function applyLowPower() { $("app").dataset.lowPower = String(!!state.settings.lowPower); }
async function saveSettings() {
  if (invoke) await invoke("save_settings", { settings: state.settings });
  else localStorage.setItem("guardko-settings", JSON.stringify(state.settings)); }
function render() {
  const pending = state.character.pending_approvals.filter((p) => !state.dismissed.has(p.id));
  const mood = resolveMood({
    serverMood: state.character.mood, pendingCount: pending.length,
    listening: state.listening, working: state.working,
  });
  $("app").dataset.mood = mood;
  $("mood-label").textContent = MOOD_META[mood].label; foxView.set(mood);
  $("status-dot").style.background = state.connected ? MOOD_META[mood].dot : "#EF4444";
  $("wave").hidden = !state.listening;
  const idleCard = $("idle-card"); idleCard.hidden = mood !== "idle" || pending.length > 0;
  $("idle-mood").textContent = MOOD_META[mood].label;
  // Honest status: "All Systems Protected" only when connected AND
  // every Brain connector reports live; mock/setup/offline say so.
  const protection = protectionStatus({
    connected: state.connected, connectors: state.character.connectors,
  });
  const activeEl = $("idle-active");
  activeEl.textContent = protection.level === "protected" ? "• Active"
    : protection.level === "offline" ? "• Offline" : "• Setup needed";
  activeEl.className = `active ${protection.level === "protected" ? "ok"
    : protection.level === "offline" ? "off" : "warn"}`;
  $("conn-dot").className = protection.level === "protected" ? "on"
    : state.connected ? "warn" : "";
  $("idle-line1").textContent = protection.line1;
  $("idle-line2").textContent = protection.line2;
  const rowClass = protection.level === "protected" ? "ok"
    : protection.level === "offline" ? "off" : "warn";
  for (const row of idleCard.querySelectorAll(".status-row")) {
    row.classList.remove("ok", "warn", "off");
    row.classList.add(rowClass);
  }
  idleCard.querySelector(".check").textContent =
    protection.level === "protected" ? "✓" : protection.level === "offline" ? "✕" : "!";
  const badgeCount = pending.length + state.character.offline_brief.length;
  $("badge").hidden = badgeCount === 0; $("badge").textContent = String(badgeCount);
  const bubble = $("bubble");
  bubble.hidden = !$("drawer").hidden || !state.character.bubble_text;
  bubble.textContent = state.character.bubble_text;
  renderBrief(); renderConfirm(pending[0] ?? null); renderChat(); }
function renderBrief() {
  const brief = state.character.offline_brief;
  const el = $("brief");
  el.hidden = brief.length === 0;
  el.textContent = "";
  if (!brief.length) return;
  const latest = brief[brief.length - 1];
  el.append(document.createTextNode(`⚠ ${brief.length} offline update(s). Latest: ${latest.summary}`));
  const ack = document.createElement("button");
  ack.textContent = "Ack";
  ack.onclick = async () => {
    const op = state.ops.begin("ack");
    try { await brainFetch("/v1/character/ack", { method: "POST", body: {}, signal: op.signal }); }
    catch (err) { if (!isAbortError(err)) showError(err); }
    finally { op.done(); }
    refreshState();
  };
  el.append(ack);
}
let confirmTimer = null, confirmRenderedId = null, confirmRefs = null;
function renderConfirm(pending) {
  const el = $("confirm");
  if (!pending) {
    clearInterval(confirmTimer);
    confirmRenderedId = null; confirmRefs = null;
    el.hidden = true; el.textContent = "";
    return;
  }
  if (confirmRenderedId === pending.id && confirmRefs) {
    refreshConfirmRefs(confirmRefs, pending); // expiry may have moved
    confirmRefs.title.textContent = pending.summary;
    updateConfirmButtons();
    return;
  }
  clearInterval(confirmTimer);
  confirmRenderedId = pending.id;
  el.hidden = false;
  el.textContent = "";
  const icon = document.createElement("div"); icon.className = "shield-icon"; icon.textContent = "!";
  const title = document.createElement("div"); title.className = "title";
  title.textContent = pending.summary;
  const reason = document.createElement("div"); reason.className = "reason";
  reason.textContent = `Action: ${pending.tool_id}. Confirm within the countdown or it expires.`;
  const bar = document.createElement("div"); bar.className = "bar";
  const fill = document.createElement("div"); bar.append(fill);
  const label = document.createElement("div"); label.className = "count";
  const approve = document.createElement("button");
  approve.className = "approve"; approve.textContent = "Confirm";
  approve.onclick = () => approvePending(pending.id);
  const dismiss = document.createElement("button");
  dismiss.className = "dismiss"; dismiss.textContent = "Cancel";
  dismiss.onclick = () => cancelPending(pending.id);
  const actions = document.createElement("div"); actions.className = "actions";
  actions.append(approve, dismiss);
  el.append(icon, title, reason, bar, label, actions);
  confirmRefs = { title, fill, label, approve, dismiss, expiresAt: pending.expires_at };
  const tick = () => {
    if (confirmRenderedId !== pending.id || !confirmRefs) return;
    const left = secondsLeft(confirmRefs.expiresAt, Date.now());
    confirmRefs.label.textContent = `${left}s left`;
    confirmRefs.fill.style.width = `${Math.round(fractionLeft(confirmRefs.expiresAt, Date.now()) * 100)}%`;
    updateConfirmButtons();
    if (left <= 0 && state.approvingId !== pending.id && state.dismissingId !== pending.id) {
      clearInterval(confirmTimer); refreshState();
    }
  };
  tick(); confirmTimer = setInterval(tick, 250);
  if ($("drawer").hidden) openDrawer(); // a Confirm Card must be seen
}
function updateConfirmButtons() {
  if (!confirmRefs) return;
  const s = confirmButtonState({
    approvingId: state.approvingId, dismissingId: state.dismissingId,
    pendingId: confirmRenderedId,
    expiresAt: confirmRefs.expiresAt, now: Date.now(),
  });
  confirmRefs.approve.disabled = s.approveDisabled;
  confirmRefs.dismiss.disabled = s.dismissDisabled;
  confirmRefs.approve.textContent = s.approveLabel;
  confirmRefs.dismiss.textContent = s.dismissLabel;
}
function renderChat() {
  const el = $("chat");
  el.textContent = "";
  for (const m of state.chat.list()) {
    const row = document.createElement("div"); row.className = `msg-row ${m.role}`;
    if (m.role === "assistant") {
      const av = document.createElement("span"); av.className = "msg-avatar"; av.textContent = "🛡️"; row.append(av);
    }
    const div = document.createElement("div");
    div.className = `msg ${m.role}`;
    div.textContent = m.text;
    row.append(div);
    el.append(row);
  }
  el.scrollTop = el.scrollHeight; }
const setStatus = (text) => { $("status-line").textContent = redact(text, state.settings.brainToken); };
const showError = (err) => setStatus(err?.message ?? String(err));
function brainFetch(path, opts) { return brain.fetchJson(path, opts); }
async function refreshState() {
  if (!state.settingsValid) { render(); return; }
  try {
    await brainFetch("/v1/desktop/heartbeat", { method: "POST", body: {} }).catch(() => {});
    state.character = normalizeCharacterState(await brainFetch("/v1/character/state"));
    state.connected = true;
  } catch { state.connected = false; }
  render();
}
async function loadChat() {
  if (!state.settingsValid) { render(); return; }
  try {
    const { messages } = await brainFetch("/v1/chat?limit=200");
    state.chat.merge(messages, { overwrite: true });
    localStorage.setItem("guardko-chat", JSON.stringify(state.chat));
  } catch { /* keep local bubbles */ }
  render();
}
async function streamLoop(gen) {
  if (!state.settingsValid) return; // never connect with invalid settings
  let attempt = 0;
  while (gen === state.generation && state.settingsValid) {
    try {
      const ctrl = new AbortController();
      state.abort = ctrl;
      const res = await brain.fetchStream(ctrl.signal);
      if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`);
      state.connected = true; attempt = 0; render();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || gen !== state.generation) break;
        for (const ev of parser.feed(decoder.decode(value, { stream: true }))) onStreamEvent(ev);
      }
    } catch (err) {
      if (gen !== state.generation) return;
      state.connected = false; render();
      setStatus(`Brain disconnected, retrying… (${redact(err.message, state.settings.brainToken)})`);
    }
    if (gen !== state.generation) return;
    await refreshState(); // polling fallback between reconnects
    await sleep(backoffDelay(attempt++));
  }
}
function onStreamEvent({ event, data }) {
  if (event === "character") { state.character = normalizeCharacterState(data); render(); }
  else if (event === "chat") { state.chat.merge([data?.user, data?.reply], { overwrite: true }); persistChat(); render(); speak(data?.reply?.text); }
  else if (event === "event" && data?.severity === "critical") { refreshState(); beep(880); }
}
function persistChat() { localStorage.setItem("guardko-chat", JSON.stringify(state.chat)); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function approvePending(id) {
  if (state.approvingId || state.dismissingId) return; // one Confirm/Cancel at a time
  try { assertSettingsValid(state.settingsValid); } catch (err) { showError(err); return; }
  state.approvingId = id; state.working = true; render();
  const op = state.ops.begin("approve");
  try {
    const res = await brainFetch(`/v1/approve/${encodeURIComponent(id)}`, { method: "POST", body: {}, signal: op.signal });
    if (op.isCurrent()) setStatus(res?.success === false
      ? "Approved, but it did NOT execute — connector not configured / failed. Check setup."
      : "Approved and executed.");
  } catch (err) {
    if (isAbortError(err)) {
      setStatus("Stop pressed after Confirm was sent — Brain may already have executed it. Checking…");
    } else showError(err);
  } finally {
    op.done(); state.approvingId = null; state.working = false;
  }
  await refreshState();
}
async function cancelPending(id) {
  if (state.approvingId || state.dismissingId) return; // in-flight locks all cards
  try { assertSettingsValid(state.settingsValid); } catch (err) { showError(err); return; }
  state.dismissingId = id; render();
  const op = state.ops.begin("dismiss");
  // Authenticated POST /v1/dismiss/:id via the brain client (Bearer
  // token, settings guard, redirect=error). Local hide is only the
  // failure fallback, with the honest message from dismissPending.
  const result = await dismissPending({
    send: () => brainFetch(`/v1/dismiss/${encodeURIComponent(id)}`,
      { method: "POST", body: {}, signal: op.signal }),
    isAbortError,
  });
  op.done(); state.dismissingId = null;
  if (result.outcome === "dismissed" || result.localHide) state.dismissed.add(id);
  if (op.isCurrent() || result.localHide) setStatus(result.message);
  render();
  await refreshState();
}
async function sendChat(text) {
  try { assertSettingsValid(state.settingsValid); }
  catch (err) { showError(err); $("settings").hidden = false; openDrawer(); return; }
  const op = state.ops.begin("chat"); state.working = true; render();
  try {
    const data = await brainFetch("/v1/chat", { method: "POST", body: { message: text }, signal: op.signal });
    if (!op.isCurrent()) return;
    state.chat.merge([data.message, data.reply], { overwrite: true }); persistChat();
    speak(data.reply?.text);
  } catch (err) {
    if (isAbortError(err)) {
      setStatus("Stop pressed — message may already have reached Brain. Syncing chat…");
      loadChat();
    } else showError(err);
  } finally {
    op.done(); state.working = false; render();
  }
}
function speak(text) {
  if (state.settings.silent || !text || !("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(String(text).slice(0, 300));
  utterance.lang = detectTextLang(text);
  const voice = pickVoice(speechSynthesis.getVoices?.() ?? [], utterance.lang);
  if (voice) utterance.voice = voice;
  speechSynthesis.speak(utterance);
}
let audioCtx = null; // reuse one context; creating one per beep leaks contexts
function beep(freq) {
  if (state.settings.silent) return;
  try {
    if (!audioCtx || audioCtx.state === "closed") audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    const osc = audioCtx.createOscillator();
    osc.frequency.value = freq; osc.connect(audioCtx.destination);
    osc.onended = () => osc.disconnect();
    osc.start(); osc.stop(audioCtx.currentTime + 0.15);
  } catch { /* no audio */ }
}
async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
/** Primary: record -> Brain cloud transcription (Gemini audio,
 *  Whisper-style, auto language, zero PC load). Fallback: Web Speech. */
async function toggleCloudListening() {
  if (state.recorder) { state.recorder.stop(); return true; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return false;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { return false; }
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg", "audio/mp4"]
    .find((m) => MediaRecorder.isTypeSupported?.(m));
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    state.recorder = null; state.listening = false;
    stream.getTracks().forEach((t) => t.stop());
    $("mic-btn").classList.remove("listening"); render();
    // Emergency stop discards the recording: never transcribe/send it.
    if (state.discardRecording) { state.discardRecording = false; chunks.length = 0; return; }
    const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
    if (blob.size < 1000) { setStatus("Didn't catch that — try again."); return; }
    setStatus("Transcribing…");
    try {
      const data = await brain.fetchJson("/v1/transcribe", { method: "POST", body: {
        audio_base64: await blobToBase64(blob),
        mime_type: blob.type, language: state.settings.voiceLang,
      } });
      const text = String(data.text ?? "").trim();
      if (!text) throw new Error("empty transcript");
      openDrawer(); sendChat(text);
    } catch {
      setStatus("Cloud transcription unavailable — using browser voice.");
      startWebSpeech();
    }
  };
  state.recorder = rec; state.listening = true;
  $("mic-btn").classList.add("listening"); render();
  setStatus("Listening… tap mic again to send.");
  rec.start();
  setTimeout(() => { if (state.recorder === rec) rec.stop(); }, 60_000);
  return true;
}
async function toggleListening() {
  if (state.listening && state.recorder) { state.recorder.stop(); return; }
  if (state.listening) { state.recognition?.stop(); return; }
  if (await toggleCloudListening()) return;
  startWebSpeech();
}
function startWebSpeech() {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) { setStatus("Voice input not available in this WebView — type instead."); openDrawer(); return; }
  const rec = new Recognition();
  rec.lang = resolveVoiceLang(state.settings.voiceLang, navigator.language);
  rec.interimResults = true; rec.continuous = false;
  const session = new VoiceSession($("chat-input").value);
  rec.onresult = (e) => {
    const results = [...e.results].map((r) => ({ isFinal: r.isFinal, transcript: r[0].transcript }));
    const { display, submit } = session.handle(results);
    $("chat-input").value = display;
    if (submit) { openDrawer(); sendChat(submit); $("chat-input").value = session.baseline; }
  };
  rec.onend = () => { state.listening = false; $("mic-btn").classList.remove("listening"); render(); };
  rec.onerror = (e) => { setStatus(`Mic: ${e.error}`); rec.onend(); };
  state.recognition = rec;
  try { rec.start(); state.listening = true; $("mic-btn").classList.add("listening"); render(); }
  catch (err) { showError(err); }
}
async function setMode(drawer) {
  $("drawer").hidden = !drawer; $("app").className = drawer ? "drawer" : "collapsed";
  if (invoke) await invoke("set_window_mode", { drawer }).catch(() => {});
  render();
}
const openDrawer = () => setMode(true);
const pcSession = new PcSession();
function renderPcBar() {
  $("pc-bar").hidden = !pcSession.active && !pcSession.paused && !pcSession.stopped;
  $("pc-bar-text").textContent = pcSession.stopped ? "PC stopped."
    : pcSession.paused ? "PC paused — you touched the mouse."
    : `PC ${state.settings.pcMode}: ${pcSession.current}`;
  $("pc-resume").hidden = !(pcSession.paused || pcSession.stopped);
}
$("pc-stop").onclick = () => emergencyStop();
$("pc-resume").onclick = async () => { pcSession.stopped = false; pcSession.resume(); await invoke?.("pc_resume").catch(() => {}); renderPcBar(); };
$("pc-mode").onchange = (e) => { $("pc-mode-warning").hidden = e.target.value !== "full_pc"; };
let pcPolling = false;
async function pollPcCommands() {
  if (pcPolling || !state.settingsValid || pcSession.blocked) return;
  pcPolling = true;
  try {
    const { commands } = await brainFetch("/v1/pc/commands/poll");
    for (const command of commands ?? []) {
      const check = validatePcCommand(command, state.settings.pcMode);
      let result;
      if (!check.ok) {
        result = { ok: false, error: check.error };
      } else if (!invoke) {
        result = { ok: false, error: "PC actions need the desktop app" };
      } else {
        pcSession.begin(`${check.mode} ${check.action}`); renderPcBar(); if (check.mode !== "full_pc") openDrawer(); // full_pc: no focus steal
        try {
          const cursor = await invoke("pc_cursor").catch(() => null);
          if (pcSession.checkMouseTouch(cursor)) throw new Error("paused: user touched mouse");
          const outcome = await invoke("pc_execute", {
            action: { mode: check.mode, action: check.action,
              url: command.params.url ?? null, selector: command.params.selector ?? null,
              elementName: command.params.element_name ?? null, text: command.params.text ?? null,
              key: command.params.key ?? null, x: command.params.x == null ? null : Number(command.params.x),
              y: command.params.y == null ? null : Number(command.params.y), deltaY: command.params.delta_y == null ? null : Number(command.params.delta_y) },
            settingsMode: state.settings.pcMode,
          });
          pcSession.noteCursor(await invoke("pc_cursor").catch(() => null));
          result = { ok: true, output: outcome.output };
        } catch (err) {
          result = { ok: false, error: String(err?.message ?? err).slice(0, 500) };
        } finally { if (!pcSession.paused) pcSession.finish(); renderPcBar(); }
      }
      await brainFetch(`/v1/pc/commands/${encodeURIComponent(command.command_id)}/result`,
        { method: "POST", body: result }).catch(() => {});
    }
  } catch { /* Brain offline; next poll retries */ }
  finally { pcPolling = false; }
}
setInterval(pollPcCommands, 2000);
function emergencyStop() {
  pcSession.stop(); renderPcBar(); invoke?.("pc_stop").catch(() => {});
  state.generation++; state.abort?.abort(); // cancel stream loop
  const stopped = state.ops.abortAll(); // abort approve/chat/ack fetches now
  state.recognition?.stop(); if (state.recorder) { state.discardRecording = true; state.recorder.stop(); }
  speechSynthesis?.cancel();
  state.listening = false; state.working = false;
  state.character = { ...state.character, mood: "idle", bubble_text: "Stopped." };
  setStatus(stopped.includes("approve")
    ? "Emergency stop. Confirm was already sent — Brain may have executed it; verifying state."
    : stopped.length ? "Emergency stop. In-flight request aborted (it may already have reached Brain)."
    : "Emergency stop. Active work cancelled.");
  render();
  if (state.settingsValid) { streamLoop(state.generation); refreshState(); }
}
// Drag vs click: <=4px movement toggles the drawer, >4px starts a
// native window drag (fox + drawer header). attachDrag (logic/drag.mjs)
// uses pointer capture + window move/up listeners and resets in a
// finally, so a release outside the element or a native drag eating
// pointerup never leaves stale state. Position persists Rust-side
// (debounced, collapsed bottom-right anchor only); dock() clamps it
// inside the monitor work area.
const startNativeDrag = () => tauri?.window?.getCurrentWindow?.()?.startDragging?.();
attachDrag($("fox-btn"), {
  onClick: () => setMode($("drawer").hidden),
  startDragging: startNativeDrag, windowTarget: window,
});
attachDrag($("drawer-head"), { startDragging: startNativeDrag, windowTarget: window });
$("collapse-btn").onclick = () => setMode(false);
$("low-power").onchange = async (e) => {
  state.settings.lowPower = e.target.checked; applyLowPower();
  await saveSettings().catch(showError);
  setStatus(state.settings.lowPower ? "Low Power (Static) on — animations off." : "Low Power off.");
};
$("settings-btn").onclick = () => { $("settings").hidden = !$("settings").hidden; };
$("mic-btn").onclick = toggleListening;
$("silent").onchange = async (e) => {
  state.settings.silent = e.target.checked;
  if (state.settings.silent) speechSynthesis?.cancel();
  await saveSettings().catch(showError);
  setStatus(state.settings.silent ? "Silent Mode on." : "Silent Mode off.");
};
$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("chat-input").value.trim(); if (!text) return; $("chat-input").value = "";
  sendChat(text);
};
$("settings").onsubmit = async (e) => {
  e.preventDefault();
  const check = validateBrainUrl($("brain-url").value);
  if (!check.ok) { $("settings-error").textContent = check.error; return; }
  if ($("brain-token").value.trim().length < 16) {
    $("settings-error").textContent = "Brain token must be at least 16 characters.";
    return;
  }
  $("settings-error").textContent = "";
  state.settings.brainUrl = check.url; state.settings.brainToken = $("brain-token").value.trim();
  state.settings.voiceLang = normalizeVoiceLang($("voice-lang").value);
  state.settings.pcMode = normalizePcMode($("pc-mode").value);
  state.settings.lowPower = $("low-power").checked; applyLowPower();
  state.settingsValid = true;
  await saveSettings().catch(showError);
  state.generation++; state.abort?.abort(); await refreshState(); await loadChat();
  streamLoop(state.generation);
  if (typeof wizSecrets !== "undefined" && wizSecrets.apiKey) {
    const applied = await applyWizardKey(); setStatus(applied.note);
  } else setStatus("Settings saved.");
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (escDetector.press(performance.now()) === "double") emergencyStop();
    else if (!$("drawer").hidden) setMode(false);
  }
  if (e.ctrlKey && e.code === "Space") { e.preventDefault(); toggleListening(); }
});
if (tauri?.event?.listen) {
  tauri.event.listen("guardko://toggle-listening", () => { openDrawer(); toggleListening(); });
  tauri.event.listen("guardko://emergency-stop", emergencyStop);
  tauri.event.listen("guardko://toggle-silent", () => { $("silent").checked = !$("silent").checked; $("silent").onchange({ target: $("silent") }); });
  tauri.event.listen("guardko://show", openDrawer);
}

// Step 6 wizard: secrets session-only (Credential Manager plan), never persisted.
let wizStep = 0; const wizSecrets = {};
/** Send BYO key to Brain session config; honest result, never persisted. */
async function applyWizardKey() {
  if (!wizSecrets.apiKey) return { ok: false, note: "No key entered." };
  if (!state.settingsValid) return { ok: false,
    note: "Key kept for this session only — connect your Brain in Settings and it will be applied then." };
  try {
    const r = await brain.fetchJson("/v1/config/session", { method: "POST",
      body: { provider: wizSecrets.provider ?? state.settings.provider, api_key: wizSecrets.apiKey } });
    return { ok: true, note: `Key applied to your Brain (${r.provider}, session only — re-enter after a Brain restart).` };
  } catch (e) { return { ok: false, note: `Brain did not accept the key: ${e.message}` }; }
}
function showWizard() {
  $("wizard").hidden = false; openDrawer();
  $("wiz-provider").innerHTML = PROVIDERS.map((p) => `<option value="${p.id}">${p.label}</option>`).join("");
  $("wiz-key-note").textContent = SECRET_STORAGE_NOTE;
  $("wiz-provider").value = normalizeProvider(state.settings.provider);
  const kellaHint = document.querySelector('[data-step="kella"] .hint');
  if (kellaHint) kellaHint.textContent = KELLA_NOTE;
  renderWizard();
}
function renderWizard() {
  document.querySelectorAll(".wizard-pane").forEach((el) =>
    el.hidden = el.dataset.step !== WIZARD_STEPS[wizStep]);
  $("wizard-step-label").textContent = `Step ${wizStep + 1} of ${WIZARD_STEPS.length}`;
  $("wiz-next").textContent = WIZARD_STEPS[wizStep] === "done" ? "Finish" : "Next";
  $("wiz-skip").hidden = !["provider", "mail_cv", "kella"].includes(WIZARD_STEPS[wizStep]);
  $("wizard-error").textContent = "";
}
async function finishWizard() {
  Object.assign(state.settings, wizardSettings({
    voiceLang: $("wiz-lang").value, pcMode: $("wiz-mode").value, provider: $("wiz-provider").value }));
  $("voice-lang").value = state.settings.voiceLang; $("pc-mode").value = state.settings.pcMode;
  await saveSettings().catch(showError);
  $("wizard").hidden = true;
  const applied = await applyWizardKey();
  if (!state.settingsValid) { $("settings").hidden = false;
    setStatus(wizSecrets.apiKey ? applied.note : "Connect your Brain to finish."); }
  else setStatus(wizSecrets.apiKey ? applied.note : "Setup complete.");
}
$("wiz-back").onclick = () => { wizStep = Math.max(0, wizStep - 1); renderWizard(); };
$("wiz-skip").onclick = () => { wizStep++; renderWizard(); };
$("wiz-test-key").onclick = async () => {
  const v = validateApiKey($("wiz-provider").value, $("wiz-key").value);
  if (!v.ok) { $("wizard-error").textContent = v.error; return; }
  wizSecrets.apiKey = $("wiz-key").value.trim();
  wizSecrets.provider = $("wiz-provider").value;
  const applied = await applyWizardKey();
  $("wiz-key-note").textContent = applied.ok
    ? applied.note + " Live provider test runs on first chat."
    : "Key format OK. " + applied.note;
};
$("wiz-next").onclick = async () => {
  const step = WIZARD_STEPS[wizStep];
  if (step === "provider" && $("wiz-key").value.trim()) {
    const v = validateApiKey($("wiz-provider").value, $("wiz-key").value);
    if (!v.ok) { $("wizard-error").textContent = v.error; return; }
    wizSecrets.apiKey = $("wiz-key").value.trim();
    wizSecrets.provider = $("wiz-provider").value;
  }
  if (step === "mail_cv") {
    const v = validateMail($("wiz-mail").value);
    if (!v.ok) { $("wizard-error").textContent = v.error; return; }
    const f = $("wiz-cv").files?.[0];
    const cv = validateCvFile(f);
    if (!cv.ok) { $("wizard-error").textContent = cv.error; return; }
    if (f && !state.settingsValid) {
      $("wizard-error").textContent = "CV not uploaded yet — connect your Brain first, then upload from Settings/chat. Skip to continue without it.";
      return;
    }
    if (f) {
      try {
        const buf = new Uint8Array(await f.arrayBuffer());
        await brain.fetchJson("/v1/cv", { method: "POST",
          body: { filename: f.name, content_base64: bytesToBase64Chunked(buf) } });
      } catch (e) { $("wizard-error").textContent = `CV upload failed: ${e.message}`; return; }
    }
  }
  if (step === "kella") {
    const v = validateKellaKey($("wiz-kella").value);
    if (!v.ok) { $("wizard-error").textContent = v.error; return; }
    // Honest: not stored/sent — Kella connects via Brain env (KELLA_NOTE).
  }
  if (step === "done") return finishWizard();
  wizStep++; renderWizard();
};
await loadSettings(); render();
if (needsWizard(state.settings)) showWizard();
if (invoke) {
  try {
    const errors = await invoke("shortcut_errors");
    if (Array.isArray(errors) && errors.length) {
      setStatus(`Shortcut unavailable: ${errors.join("; ")}. Tray/mouse controls still work.`);
      openDrawer();
    }
  } catch { /* older build without the command */ }
}
setInterval(refreshState, 30_000);
if (state.settingsValid) { await refreshState(); await loadChat();
  streamLoop(state.generation);
} else {
  $("settings").hidden = false;
  openDrawer();
  setStatus("Brain settings need attention before connecting.");
}
