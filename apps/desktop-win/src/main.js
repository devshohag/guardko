import { DoubleEscDetector } from "./logic/doubleEsc.mjs";
import { secondsLeft, fractionLeft } from "./logic/countdown.mjs";
import { backoffDelay } from "./logic/backoff.mjs";
import { ChatStore, isNearBottom } from "./logic/chatStore.mjs";
import { SseParser } from "./logic/sseParser.mjs";
import { redact, validateBrainUrl } from "./logic/redact.mjs";
import { OperationTracker, isAbortError } from "./logic/opTracker.mjs";
import { VoiceSession, normalizeVoiceLang, resolveVoiceLang, detectTextLang, pickVoice } from "./logic/voice.mjs";
import { Conversation, SpeakDedupe, withTimeout, isEchoOfReply } from "./logic/conversation.mjs";
import { SpeechSplitter, Resampler16k, PieceBuffer, encodeWav16, hasSpeech, trimSpoken, loudness } from "./logic/micCapture.mjs";
import { TalkingMode, matchWakeWord, classifyDirectedSpeech, isStopPhrase, normalizeAssistantName, TALKING_IDLE_MS } from "./logic/wakeWord.mjs";
import { spokenLang, isBanglaUi, decideQuietSegment, LiveTranscript, phaseLabel, voiceFailure } from "./logic/assistantLoop.mjs";
import { speakButtonView, speakTurnDecision, speakPhaseLabel } from "./logic/speakMode.mjs";
import { pcm16Base64, pcm16Decode, realtimeWsUrl, realtimeProtocols, micGateDecision, nextPlayTime, realtimeEventAction } from "./logic/realtimeClient.mjs";
import { createBrainClient, assertSettingsValid } from "./logic/brainClient.mjs";
import { STREAM_STALL_MS, CHAT_RETRY_ATTEMPTS, isNetworkError, reconnectHint, chatRetryStatus, CHAT_QUEUED_STATUS, newClientMessageId } from "./logic/reconnect.mjs";
import { refreshConfirmRefs, confirmButtonState } from "./logic/confirmState.mjs";
import { resolveMood, MOOD_META, normalizeCharacterState, protectionStatus, mockBanner } from "./logic/stateMachine.mjs";
import { dismissPending } from "./logic/dismissPending.mjs";
import { createFoxView } from "./logic/foxSprite.mjs";
import { attachDrag, clampDrawerSize } from "./logic/drag.mjs";
import { PcSession, normalizePcMode, validatePcCommand, isLocalTypedAction } from "./logic/pcModes.mjs";
import { WIZARD_STEPS, PROVIDERS, MODEL_CHOICES, DEFAULT_MODEL, needsWizard, normalizeProvider, normalizeModelChoice, normalizeCustomModel, validateModel, resolveModel, validateApiKey, validateKellaKey, validateMail, validateCvFile, bytesToBase64Chunked, wizardSettings, classifyBrainVerify, SECRET_STORAGE_NOTE, KELLA_NOTE } from "./logic/wizard.mjs";
const $ = (id) => document.getElementById(id);
const tauri = window.__TAURI__ ?? null;
const invoke = tauri?.core?.invoke ?? null;
const state = { settings: { brainUrl: "http://127.0.0.1:8787", brainToken: "", silent: false, lowPower: false, voiceLang: "auto", pcMode: "isolated", provider: "gemini", modelChoice: DEFAULT_MODEL, customModel: "", wizardDone: false, talkingMode: false, assistantName: "Guardko" },
  settingsValid: false, approvingId: null, dismissingId: null, character: normalizeCharacterState(null),
  chat: ChatStore.fromJSON(localStorage.getItem("guardko-chat") ?? "[]"),
  listening: false, working: false, connected: false, generation: 0,
  abort: null, recognition: null, dismissed: new Set(), ops: new OperationTracker() };
const escDetector = new DoubleEscDetector();
const liveTranscript = new LiveTranscript();
function setLive(view) { renderChat(); const bar = $("live-bar"); if (bar) { bar.hidden = !view.visible; $("live-bar-text").textContent = view.visible ? phaseLabel(view.phase, state.settings.voiceLang, state.settings.assistantName) + (view.text ? ` ${view.text}` : "") : ""; } }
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
  state.settings.modelChoice = normalizeModelChoice(state.settings.modelChoice);
  state.settings.customModel = normalizeCustomModel(state.settings.customModel);
  fillModelControls();
  state.settings.wizardDone = !!state.settings.wizardDone;
  state.settings.talkingMode = !!state.settings.talkingMode;
  state.settings.assistantName = normalizeAssistantName(state.settings.assistantName);
  $("talking-mode").checked = state.settings.talkingMode;
  $("assistant-name").value = state.settings.assistantName;
  applyAssistantName();
  $("pc-mode").value = state.settings.pcMode;
  $("pc-mode-warning").hidden = state.settings.pcMode !== "full_pc";
  $("brain-url").value = state.settings.brainUrl;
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
    // Token is automatic (discovered from the local Brain install);
    // missing means the Brain has not been set up/started on this PC.
    $("settings-error").textContent = "Brain not found on this PC yet — start the Brain window and Guardko connects automatically. No token to paste.";
    return;
  }
  state.settingsValid = true;
}
function applyAssistantName() {
  const name = normalizeAssistantName(state.settings.assistantName);
  $("assistant-name-label").textContent = name;
  $("chat-input").placeholder = `Type or talk to ${name}...`;
  renderSpeakButton();
}
function renderSpeakButton() {
  const view = speakButtonView(speakMode, state.settings.voiceLang);
  const btn = $("mic-btn");
  btn.textContent = view.label;
  btn.title = view.title;
  btn.setAttribute("aria-label", view.ariaLabel);
  btn.classList.toggle("speaking", speakMode);
}
function applyLowPower() { $("app").dataset.lowPower = String(!!state.settings.lowPower); }
function fillModelControls() {
  for (const [providerId, modelId, customWrapId, customId] of [
    ["settings-provider", "settings-model", "settings-custom-model-wrap", "settings-custom-model"],
    ["wiz-provider", "wiz-model", "wiz-custom-model-wrap", "wiz-custom-model"]]) {
    $(providerId).innerHTML = PROVIDERS.map((p) => `<option value="${p.id}">${p.label}</option>`).join("");
    $(providerId).value = normalizeProvider(state.settings.provider);
    $(modelId).innerHTML = MODEL_CHOICES.map((m) => `<option value="${m.id}">${m.label}</option>`).join("");
    $(modelId).value = normalizeModelChoice(state.settings.modelChoice);
    $(customId).value = normalizeCustomModel(state.settings.customModel);
    $(customWrapId).hidden = $(modelId).value !== "custom";
    $(modelId).onchange = () => { $(customWrapId).hidden = $(modelId).value !== "custom"; };
  }
}
const selectedModel = (prefix) => resolveModel($(`${prefix}-model`).value, $(`${prefix}-custom-model`).value);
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
  const banner = mockBanner({ connected: state.connected, connectors: state.character.connectors });
  $("mock-banner").hidden = !banner; $("mock-banner").textContent = banner ?? "";
  $("mock-banner").title = banner ? "Sample data — those connectors are not connected yet, so that data is not real." : "";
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
let lastChatCount = -1;
function scrollChatBottom() {
  const el = $("chat");
  requestAnimationFrame(() => requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; }));
}
function renderChat() {
  const el = $("chat");
  const stick = isNearBottom(el) || state.chat.list().length !== lastChatCount;
  lastChatCount = state.chat.list().length;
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
  const live = liveTranscript.view();
  if (live.visible) {
    const row = document.createElement("div"); row.className = "msg-row user live-row";
    const div = document.createElement("div");
    div.className = `msg user live ${live.phase}`;
    div.textContent = live.text || (live.phase === "listening"
      ? (isBanglaUi(state.settings.voiceLang) ? "শুনছি…" : "Listening…") : "…");
    row.append(div); el.append(row);
  }
  el.scrollTop = el.scrollHeight;
  if (stick) scrollChatBottom(); }
const setStatus = (text) => { $("status-line").textContent = redact(text, state.settings.brainToken); };
const showError = (err) => setStatus(err?.message ?? String(err));
function brainFetch(path, opts) { return brain.fetchJson(path, opts); }
async function refreshState() {
  if (!state.settingsValid) { render(); return; }
  try {
    await brainFetch("/v1/desktop/heartbeat", { method: "POST", body: {} }).catch(() => {});
    state.character = normalizeCharacterState(await brainFetch("/v1/character/state"));
    if (!state.connected) { state.connected = true; flushQueuedChat(); }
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
      state.connected = true; attempt = 0; render(); flushQueuedChat();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      for (;;) {
        const { done, value } = await Promise.race([reader.read(),
          sleep(STREAM_STALL_MS).then(() => { throw new Error("stream stalled — no heartbeat"); })]);
        if (done || gen !== state.generation) break;
        for (const ev of parser.feed(decoder.decode(value, { stream: true }))) onStreamEvent(ev);
      }
    } catch (err) {
      if (gen !== state.generation) return;
      state.connected = false; render();
      setStatus(`${reconnectHint(attempt, state.settings.brainUrl)} (${redact(err.message, state.settings.brainToken)})`);
    }
    if (gen !== state.generation) return;
    await refreshState(); // polling fallback between reconnects
    await sleep(backoffDelay(attempt++));
  }
}
function onStreamEvent({ event, data }) {
  if (event === "character") { state.character = normalizeCharacterState(data); render(); }
  else if (event === "chat") { state.chat.merge([data?.user, data?.reply], { overwrite: true }); persistChat(); render(); if (!convo.active) speak(data?.reply?.text, data?.reply?.id); }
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
      ? `Confirm done, but NOT executed: ${res?.failure_detail ?? res?.execution_error ?? res?.reason ?? "execution failed"}`
      : "Confirm done — executed. No second Confirm needed.");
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
const queuedChat = [];
let flushingChat = false;
async function flushQueuedChat() {
  if (flushingChat || !queuedChat.length) return;
  flushingChat = true;
  try { while (queuedChat.length) { const q = queuedChat[0];
    const r = await sendChat(q.text, { speakReply: q.speakReply, clientMessageId: q.id, fromQueue: true });
    if (!r) break; queuedChat.shift(); } }
  finally { flushingChat = false; }
}
async function sendChat(text, { speakReply = true, clientMessageId = newClientMessageId(), fromQueue = false, speech = null } = {}) {
  try { assertSettingsValid(state.settingsValid); }
  catch (err) { showError(err); $("settings").hidden = false; openDrawer(); return; }
  const op = state.ops.begin("chat"); state.working = true; render();
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const data = await brainFetch("/v1/chat", { method: "POST",
          body: { message: text, client_message_id: clientMessageId,
            ...(speech ? { speech_raw_text: speech.rawText,
              speech_confidence: speech.confidence } : {}) }, signal: op.signal });
        if (!op.isCurrent()) return;
        state.connected = true;
        state.chat.merge([data.message, data.reply], { overwrite: true }); persistChat();
        if (speakReply) await speak(data.reply?.text, data.reply?.id);
        return data.reply;
      } catch (err) {
        if (isAbortError(err)) throw err;
        if (!isNetworkError(err) || attempt >= CHAT_RETRY_ATTEMPTS) {
          if (isNetworkError(err) && !fromQueue) {
            queuedChat.push({ text, speakReply, id: clientMessageId });
            state.connected = false; setStatus(CHAT_QUEUED_STATUS); return;
          }
          throw err;
        }
        state.connected = false; render();
        const delay = backoffDelay(attempt - 1);
        setStatus(chatRetryStatus(attempt, delay));
        await sleep(delay);
        if (!op.isCurrent()) return;
      }
    }
  } catch (err) {
    if (isAbortError(err)) {
      setStatus("Stop pressed — message may already have reached Brain. Syncing chat…");
      loadChat();
    } else showError(err);
  } finally {
    op.done(); state.working = false; render();
  }
}
// ---- Voice: spoken replies + human-call conversation ----
// Bangla root cause: Windows/WebView2 often has NO bn voice, so local
// speechSynthesis silently says nothing for Bangla script (and
// getVoices() is async-empty at first). Fix: cloud TTS via Brain
// (POST /v1/tts, Gemini speech) for Bangla / missing local voice,
// local voice otherwise, each falling back to the other. Audio is
// unlocked on the first user gesture so replies can autoplay.
const convo = new Conversation();
const speakDedupe = new SpeakDedupe();
let audioCtx = null, ttsAudio = null, ttsUrl = null, speakGen = 0;
let cachedVoices = [];
function refreshVoices() {
  try { cachedVoices = speechSynthesis?.getVoices?.() ?? []; } catch { cachedVoices = []; }
}
if ("speechSynthesis" in window) {
  refreshVoices();
  speechSynthesis.onvoiceschanged = refreshVoices;
}
function unlockAudio() {
  try {
    if (!audioCtx || audioCtx.state === "closed") audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  } catch { /* no audio */ }
  if (!ttsAudio) {
    ttsAudio = new Audio();
    // Silent 0.05s WAV inside the gesture: unlocks later autoplay.
    ttsAudio.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
    ttsAudio.play().then(() => { ttsAudio.pause(); ttsAudio.removeAttribute("src"); })
      .catch(() => {});
  }
  refreshVoices();
}
// Not {once}: a context created without a gesture (talking mode
// auto-start) stays suspended and the mic worklet never runs —
// every later tap/key retries resume() inside the gesture.
document.addEventListener("pointerdown", unlockAudio);
document.addEventListener("keydown", unlockAudio);

function stopSpeaking() {
  speakGen++;
  try { speechSynthesis?.cancel(); } catch { /* noop */ }
  if (ttsAudio) { ttsAudio.pause(); ttsAudio.removeAttribute("src"); }
  if (ttsUrl) { URL.revokeObjectURL(ttsUrl); ttsUrl = null; }
}
function base64ToBlob(b64, mime) {
  const bin = atob(b64); const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type: mime || "audio/wav" });
}
async function speakCloud(text, lang, gen) {
  const data = await brain.fetchJson("/v1/tts", { method: "POST",
    body: { text: text.slice(0, 600), language: lang } });
  if (data.mock || !data.audio_base64) throw new Error("cloud TTS not configured");
  if (gen !== speakGen || state.settings.silent) return; // interrupted
  unlockAudio();
  ttsUrl = URL.createObjectURL(base64ToBlob(data.audio_base64, data.mime_type));
  ttsAudio.src = ttsUrl;
  await new Promise((resolve, reject) => {
    ttsAudio.onended = resolve;
    ttsAudio.onerror = () => reject(new Error("audio playback failed"));
    ttsAudio.play().catch(reject);
  });
}
function speakLocal(text, lang, voice, gen) {
  return new Promise((resolve, reject) => {
    if (!("speechSynthesis" in window)) return reject(new Error("no local voice"));
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.slice(0, 600));
    u.lang = lang; if (voice) u.voice = voice;
    let started = false;
    const timer = setTimeout(() => started ? resolve() : reject(new Error("local voice did not start")),
      Math.min(30_000, 4_000 + text.length * 90));
    u.onstart = () => { started = true; };
    u.onend = () => { clearTimeout(timer); resolve(); };
    u.onerror = (e) => { clearTimeout(timer);
      if (gen !== speakGen || e.error === "interrupted" || e.error === "canceled") resolve();
      else reject(new Error(`local voice: ${e.error}`)); };
    // Chrome/WebView2 quirk: speak() right after cancel() can drop.
    setTimeout(() => { if (gen === speakGen) speechSynthesis.speak(u); }, 60);
  });
}
/** Speak a reply; resolves when done/interrupted. Silent Mode wins. */
async function speak(text, replyId) {
  const clean = String(text ?? "").trim();
  if (!clean) return;
  if (state.settings.silent) {
    setStatus("Silent Mode on — reply text only. Tap Silent off to hear Guardko.");
    return;
  }
  if (!speakDedupe.claim(replyId || clean)) return;
  stopSpeaking();
  const gen = speakGen;
  const lang = state.settings.voiceLang !== "auto"
    ? spokenLang(state.settings.voiceLang) : detectTextLang(clean);
  refreshVoices();
  const voice = pickVoice(cachedVoices, lang);
  // Bangla (or no matching local voice) -> cloud first; else local.
  const cloudFirst = lang.startsWith("bn") || !voice;
  try {
    if (cloudFirst) await speakCloud(clean, lang, gen);
    else await speakLocal(clean, lang, voice, gen);
  } catch {
    if (gen !== speakGen || state.settings.silent) return;
    try {
      if (cloudFirst) await speakLocal(clean, lang, voice, gen);
      else await speakCloud(clean, lang, gen);
    } catch {
      if (gen === speakGen) setStatus(lang.startsWith("bn")
        ? "Bangla voice unavailable — check Brain Gemini key / Silent Mode."
        : "Voice unavailable — reply shown as text.");
    }
  }
}
function beep(freq) {
  if (state.settings.silent) return;
  try {
    unlockAudio();
    const osc = audioCtx.createOscillator();
    osc.frequency.value = freq; osc.connect(audioCtx.destination);
    osc.onended = () => osc.disconnect();
    osc.start(); osc.stop(audioCtx.currentTime + 0.15);
  } catch { /* no audio */ }
}
// ---- Human-call loop: tap mic once, then just talk ----
// Mic capture is the Mikuda pattern (see logic/micCapture.mjs):
// 16 kHz mono in 20 ms pieces, room-noise speech splitter with
// 200 ms pre-roll, sentence ends after 0.8 s quiet, knocks and
// silence never reach STT. The sentence WAV goes to the Brain,
// which transcribes with the user's Gemini API key (free-tier
// friendly: silence/knocks/side-talk cost nothing; only real
// sentences are sent). Mic opens only while talking mode / a
// call wants it. Tap mic again / Esc x2 ends it.
let micStream = null, micNodes = null, vadTimer = null;
const ears = new SpeechSplitter(); // one pair of ears: room estimate survives turns (Mikuda)
let pieceHandler = null; // current 20 ms piece consumer
let resampler = null, pieceBuffer = null;
// Talking mode: quiet = wake-name spotting only (no recording, no
// Brain call); wake -> human-call loop; idle/stop phrase -> quiet.
const talking = new TalkingMode();
let wakeRec = null, wakeTimer = null, wakeSuppressed = false;
let pendingWakeCommand = "";
let lastReplyAt = null; // null = first turn after wake/manual (directed)
let voiceTurn = 0; // stale async turns must not overwrite a newer turn
let voiceFailures = 0; // consecutive failed turns: retry once, then stop (no শুনছি loop)
let lastReplyText = ""; // echo guard: own TTS heard back != user
let speakMode = false; // explicit Speak tap: every utterance directed, loop until End
let micLevel = 0; // last piece loudness (waveform/status)
const bnUi = () => isBanglaUi(state.settings.voiceLang);
function convoStatus(phase) {
  setStatus(speakMode && phase !== "quiet"
    ? speakPhaseLabel(phase, state.settings.voiceLang)
    : phaseLabel(phase, state.settings.voiceLang, state.settings.assistantName));
  if (phase === "listening") setLive(liveTranscript.listening());
  else if (phase === "speaking") setLive(liveTranscript.speaking());
  else if (phase === "quiet") setLive(liveTranscript.clear());
}
function feedCapture(samples) {
  if (!resampler || !pieceHandler) return;
  for (const piece of pieceBuffer.push(resampler.push(samples))) {
    micLevel = loudness(piece);
    try { pieceHandler?.(piece); } catch { /* one bad piece must not kill capture */ }
  }
}
function clearVad() { if (vadTimer) { clearInterval(vadTimer); vadTimer = null; } }

let interimRec = null;
function stopInterim() {
  if (interimRec) { const r = interimRec; interimRec = null;
    r.onresult = r.onend = r.onerror = null; try { r.stop(); } catch { /* noop */ } }
}
/** Live interim words in chat while speaking (Google-Assistant
 *  style). Best-effort: WebView may lack the engine — the cloud
 *  final transcript still lands in chat either way. */
function startInterim() {
  stopInterim();
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) return;
  try {
    const rec = new Recognition(); interimRec = rec;
    rec.lang = spokenLang(state.settings.voiceLang);
    rec.interimResults = true; rec.continuous = true;
    rec.onresult = (e) => {
      const text = [...e.results].slice(e.resultIndex ?? 0).filter((r) => !r.isFinal).map((r) => r[0].transcript).join("").trim();
      if (text && convo.state === "listening") setLive(liveTranscript.interim(text));
    };
    rec.onerror = () => stopInterim();
    rec.onend = () => { if (interimRec === rec) interimRec = null; };
    rec.start();
  } catch { interimRec = null; }
}
/** Failed voice turn: reason stays visible (never overwritten by
 *  the listening label), retry once, then stop the loop honestly. */
function failVoiceTurn(kind) {
  const decision = voiceFailure(kind, voiceFailures, state.settings.voiceLang);
  voiceFailures++;
  if (decision.retry && convo.active) {
    convo.next("error"); // thinking/speaking -> listening
    return beginListeningTurn(decision.message);
  }
  wakeSuppressed = true; // wake would hit the same failure forever
  stopConversation(false);
  setStatus(decision.message); // after stop: its quiet label must not hide the reason
}
async function beginListeningTurn(statusOverride = "") {
  if (!convo.active || convo.state !== "listening") return;
  state.listening = true; $("mic-btn").classList.add("listening"); render();
  convoStatus("listening"); startInterim();
  if (statusOverride) setStatus(statusOverride);
  const splitter = ears; splitter.forget(); // room kept, sentence fresh
  const turnStart = Date.now();
  let heardSpeech = false, peakLevel = 0, hinted = false;
  pieceHandler = (piece) => {
    if (!convo.active || convo.state !== "listening") return;
    peakLevel = Math.max(peakLevel, loudness(piece));
    const step = splitter.push(piece);
    if (step === "began") heardSpeech = true;
    else if (step === "nothing") heardSpeech = false;
    else if (step === "end") {
      // No Mikuda-style early transcribe at the pause: his STT is
      // local/free, Gemini costs quota and the pause snapshot
      // truncates soft continuations. One call, whole sentence.
      pieceHandler = null; clearVad();
      finishTurn(splitter.sound());
    }
  };
  clearVad();
  vadTimer = setInterval(() => {
    if (!convo.active || convo.state !== "listening") return clearVad();
    // Watchdog: speech heard but sentence-end never fired (room
    // noise keeps the splitter open / pieces stalled), or loud
    // speech never began a sentence at all, must submit what we
    // have — not sit on "শুনছি…" with no transcript forever.
    if ((heardSpeech || peakLevel > 0.02) && Date.now() - turnStart > 12_000) {
      clearVad(); pieceHandler = null;
      return finishTurn(heardSpeech ? splitter.sound() : splitter.recentSound());
    }
    // No speech reaching the splitter: say so with the mic level
    // instead of a bare "শুনছি…" the user cannot act on.
    if (!hinted && !statusOverride && !heardSpeech && Date.now() - turnStart > 4_000) {
      hinted = true;
      if (peakLevel < 0.008) setStatus(bnUi()
        ? "শুনছি… কিন্তু mic-e awaz khub kom asche — mic-er kache giye jore bolo, ba Windows mic level barau."
        : "Listening… but the mic level is very low — speak closer/louder, or raise the Windows mic level.");
    }
    if (!speakMode && state.settings.talkingMode && !heardSpeech && peakLevel <= 0.02 &&
        Date.now() - turnStart > TALKING_IDLE_MS) {
      // Conversation over: go quiet, wake name listens again.
      clearVad(); pieceHandler = null;
      talking.next("idle"); stopConversation(false);
      convoStatus("quiet");
    }
  }, 250);
}
/** Sentence samples -> WAV -> Brain -> Gemini transcription.
 *  Silence/knocks are filtered before this, so no quota is
 *  spent on room noise. */
async function transcribeSamples(samples) {
  const wav = encodeWav16(trimSpoken(samples));
  return withTimeout(brain.fetchJson("/v1/transcribe", { method: "POST", body: {
    audio_base64: bytesToBase64Chunked(wav),
    mime_type: "audio/wav", language: spokenLang(state.settings.voiceLang),
  } }), 25_000, "transcribe");
}
async function finishTurn(samples) {
  if (convo.state !== "listening") return;
  const turn = ++voiceTurn;
  convo.next("speech-end"); // -> thinking
  stopInterim();
  state.listening = false; render(); convoStatus("thinking");
  let text = "";
  let speech = null;
  try {
    // Splitter "end" already gated real sound (>=160ms loud);
    // hasSpeech() here re-rejected soft Bangla before transcription
    // ever ran -> "lekha pai nai" with no API call (live screenshot).
    // Only a truly silent/empty buffer is dropped locally.
    let peak = 0;
    for (const v of samples ?? []) peak = Math.max(peak, Math.abs(v));
    if (!samples?.length || peak < 0.002) {
      const e = new Error("no speech"); e.voiceKind = "empty"; throw e;
    }
    const data = await transcribeSamples(samples);
    // Speech repair: repaired text drives intent, raw is preserved
    // and sent with confidence so Brain can ask/refine honestly.
    text = String(data.repaired_text ?? data.text ?? "").trim();
    speech = { rawText: String(data.raw_text ?? data.text ?? ""),
      confidence: typeof data.confidence === "number" ? data.confidence : undefined };
    if (data.mock) { const e = new Error("transcribe mock"); e.voiceKind = "mock"; throw e; }
    if (!text) { const e = new Error("empty transcript"); e.voiceKind = "empty"; throw e; }
  } catch (err) {
    if (!convo.active || turn !== voiceTurn) return;
    return failVoiceTurn(err?.voiceKind ?? "transcribe");
  }
  if (turn !== voiceTurn) return;
  if (isEchoOfReply(text, lastReplyText)) { // own voice via speakers
    return failVoiceTurn("echo");
  }
  setLive(liveTranscript.final(text));
  return respondToText(text, speech);
}
/** One spoken turn: chat -> spoken reply -> listen again.
 *  Stop phrase ("chup" / "that's all") -> quiet wake listening. */
async function respondToText(text, speech = null) {
  if (speakMode) {
    // Explicit Speak tap = directed: no wake name, no side-talk
    // drop, no idle timeout. Stop phrase ends the mode.
    const decision = speakTurnDecision(text, state.settings.assistantName);
    if (decision.action === "ignore") return beginListeningTurn();
    if (decision.action === "end") {
      convo.next("reply"); convoStatus("speaking");
      await speak(bnUi() ? "ঠিক আছে, speak mode শেষ করলাম।"
        : "Okay, ending speak mode.");
      stopConversation(false);
      setStatus(speakPhaseLabel("ended", state.settings.voiceLang));
      return;
    }
    text = decision.text;
  } else if (state.settings.talkingMode) {
    // Side-talk / background chatter is not a command: drop it
    // silently and go back to quiet wake listening.
    const cls = classifyDirectedSpeech(text, state.settings.assistantName, {
      phase: "listening",
      msSinceReply: lastReplyAt === null ? null : Date.now() - lastReplyAt, followupMs: 30_000,
    });
    if (!cls.directed && !isStopPhrase(text, state.settings.assistantName)) {
      talking.next("idle"); stopConversation(false); convoStatus("quiet");
      return;
    }
    if (cls.reason === "wake-name" && cls.command) text = cls.command;
  }
  if (state.settings.talkingMode &&
      isStopPhrase(text, state.settings.assistantName)) {
    talking.next("stop-phrase");
    convo.next("reply"); convoStatus("speaking");
    await speak(bnUi() ? "ঠিক আছে, চুপ থাকলাম। ডাকলেই শুনব।"
      : "Okay, going quiet. Say my name when you need me.");
    stopConversation(false); convoStatus("quiet");
    return;
  }
  openDrawer();
  const turn = ++voiceTurn;
  const reply = await sendChat(text, { speakReply: false, speech });
  if (!convo.active || turn !== voiceTurn) return;
  lastReplyText = reply?.text ?? "";
  if (!reply?.text) return failVoiceTurn("reply");
  voiceFailures = 0; // full turn worked: transcript + brain reply
  convo.next("reply"); // -> speaking
  convoStatus("speaking"); render();
  // Barge-in, Mikuda style: while speaking, pieces still feed a
  // splitter; a loud sentence over the reply is transcribed and
  // only a stop word / wake name / directed command interrupts.
  // Own-voice echo is dropped (echo check + loudness gate, so
  // speaker bleed does not spend Gemini quota every sentence).
  let barged = false;
  if (micStream) {
    const splitter = ears; splitter.forget();
    let loudPieces = 0, checking = false;
    pieceHandler = (piece) => {
      if (!convo.active || convo.state !== "speaking" || barged) return;
      if (loudness(piece) >= 0.09) loudPieces++;
      const step = splitter.push(piece);
      if ((step !== "pause" && step !== "end") || checking) return;
      if (loudPieces < 8 || !hasSpeech(splitter.sound())) {
        if (step === "end") { splitter.forget(); loudPieces = 0; }
        return;
      }
      checking = true;
      const snapshot = splitter.sound();
      transcribeSamples(snapshot).then((data) => {
        checking = false;
        if (barged || !convo.active || convo.state !== "speaking") return;
        const heard = String(data?.text ?? "").trim();
        splitter.forget(); loudPieces = 0;
        if (!heard || data.mock || isEchoOfReply(heard, lastReplyText)) return;
        const name = state.settings.assistantName;
        const cls = classifyDirectedSpeech(heard, name, { phase: "speaking" });
        if (!isStopPhrase(heard, name) && !cls.directed) return;
        barged = true; pieceHandler = null;
        voiceTurn++; // stale speak() completion must not resume
        stopSpeaking();
        convo.next("barge-in"); // -> listening, fresh turn
        if (cls.reason === "wake-name" && cls.command &&
            !isStopPhrase(heard, name)) {
          convo.next("speech-end"); convoStatus("thinking");
          setLive(liveTranscript.final(heard)); respondToText(cls.command);
        } else beginListeningTurn(); // stop/name only: listen fresh
      }).catch(() => { checking = false; splitter.forget(); loudPieces = 0; });
    };
  }
  await withTimeout(speak(reply.text, reply.id), 60_000, "speak").catch(() => {});
  if (turn !== voiceTurn) return;
  lastReplyAt = Date.now();
  pieceHandler = null;
  if (barged || !convo.active || convo.state !== "speaking") return;
  convo.next("spoken"); // -> listening again, no tap needed
  if (micStream) beginListeningTurn();
  else if (state.settings.talkingMode) {
    talking.next("call-ended"); stopConversation(false); convoStatus("quiet");
  } else beginListeningTurn();
}
let micOpening = null; // single-flight: wake+manual races leak streams
async function ensureMic() {
  if (micStream && micNodes) return true;
  if (micOpening) return micOpening;
  micOpening = openMic().finally(() => { micOpening = null; });
  return micOpening;
}
async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) return false;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: {
      // Raw like Mikuda's capture: noiseSuppression gates soft
      // Bangla and autoGainControl pumps room noise up during
      // silence, both fight the room-noise splitter. Echo
      // cancellation stays (own TTS must not wake/barge itself).
      echoCancellation: true, noiseSuppression: false, autoGainControl: false,
      channelCount: 1,
    } });
  } catch (err) {
    // Say which failure: permission vs no device need different fixes.
    setStatus(err?.name === "NotAllowedError"
      ? (bnUi() ? "Mic permission nai — Windows Settings > Privacy > Microphone on kore mic tap koro."
        : "Mic permission denied — allow it in Windows Settings > Privacy > Microphone, then tap mic.")
      : (bnUi() ? "Mic paowa jacche na — mic lagiye mic tap koro."
        : "No microphone found — plug one in, then tap mic."));
    return false;
  }
  unlockAudio();
  await audioCtx.resume().catch(() => {});
  resampler = new Resampler16k(audioCtx.sampleRate);
  pieceBuffer = new PieceBuffer();
  const source = audioCtx.createMediaStreamSource(micStream);
  let node = null;
  try {
    // Continuous piece capture off the main thread (Mikuda:
    // never block the sound device).
    await audioCtx.audioWorklet.addModule(new URL("./mic-worklet.js", import.meta.url));
    node = new AudioWorkletNode(audioCtx, "guardko-mic");
    node.port.onmessage = (e) => feedCapture(e.data);
    source.connect(node);
    // Pull graph: a worklet with no path to destination may never
    // be rendered in WebView2/Chromium (silent deaf mic). Muted
    // gain to destination keeps process() running, hears nothing.
    const mute = audioCtx.createGain(); mute.gain.value = 0;
    node.connect(mute); mute.connect(audioCtx.destination);
    node._mute = mute;
  } catch {
    // WebView without AudioWorklet: ScriptProcessor fallback,
    // same pieces/splitter downstream.
    try {
      node = audioCtx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (e) =>
        feedCapture(Float32Array.from(e.inputBuffer.getChannelData(0)));
      const mute = audioCtx.createGain(); mute.gain.value = 0;
      source.connect(node); node.connect(mute); mute.connect(audioCtx.destination);
      node._mute = mute;
    } catch { releaseMic(); return false; }
  }
  micNodes = { source, node };
  if (audioCtx.state !== "running") {
    // Autoplay policy: no gesture yet, worklet is frozen. The
    // pointerdown/keydown unlock retries resume on first tap.
    setStatus(bnUi() ? "Shunte fox-e ekbar tap koro (mic ready hocche)…"
      : "Tap the fox once so the mic can start…");
  }
  // Device unplugged/gone: say so instead of silent deafness.
  micStream.getAudioTracks()[0]?.addEventListener("ended", () => {
    releaseMic();
    setStatus(bnUi() ? "Mic paowa jacche na — mic check kore abar tap koro."
      : "Microphone gone — check the mic, then tap mic again.");
    if (state.settings.talkingMode && !wakeSuppressed && !convo.active) {
      wakeTimer = setTimeout(startWakeListener, 2_000);
    }
  });
  return true;
}
function releaseMic() {
  pieceHandler = null;
  try { micNodes?.source.disconnect(); micNodes?.node.disconnect();
    micNodes?.node._mute?.disconnect(); } catch { /* already gone */ }
  micNodes = null;
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null; resampler = null; pieceBuffer = null;
}

// ---- Realtime voice core (Mark-LVIII pattern, clean-room) ----
// One Brain-held Gemini Live session hears/speaks/interrupts;
// desktop streams 16 kHz PCM up, plays 24 kHz PCM down. Wake
// gate: asleep sends nothing. Fallback event -> classic pipeline.
let realtime = null; // { ws, awake, speaking, queuedUntil, sources:Set, ready }
function stopRealtime() {
  if (!realtime) return;
  const rt = realtime; realtime = null;
  for (const src of rt.sources) { try { src.stop(); } catch { /* done */ } }
  try { rt.ws.send(JSON.stringify({ type: "sleep" })); } catch { /* gone */ }
  try { rt.ws.close(); } catch { /* gone */ }
}
function drainRealtimePlayback() {
  if (!realtime) return;
  for (const src of realtime.sources) { try { src.stop(); } catch { /* done */ } }
  realtime.sources.clear();
  realtime.queuedUntil = 0;
  realtime.speaking = false;
}
function playRealtimeChunk(base64) {
  if (!realtime || !audioCtx || state.settings.silent) return;
  const samples = pcm16Decode(base64);
  if (!samples.length) return;
  const buffer = audioCtx.createBuffer(1, samples.length, 24_000);
  buffer.copyToChannel(samples, 0);
  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(audioCtx.destination);
  const { start, queuedUntil } = nextPlayTime(
    audioCtx.currentTime, realtime.queuedUntil, buffer.duration);
  realtime.queuedUntil = queuedUntil;
  realtime.speaking = true;
  realtime.sources.add(source);
  source.onended = () => {
    realtime?.sources.delete(source);
    if (realtime && realtime.sources.size === 0) realtime.speaking = false;
  };
  source.start(start);
}
function startRealtime() {
  stopRealtime();
  let ws;
  try {
    ws = new WebSocket(realtimeWsUrl(state.settings.brainUrl),
      realtimeProtocols(state.settings.brainToken));
  } catch { return false; }
  const rt = { ws, awake: true, speaking: false, queuedUntil: 0,
    sources: new Set(), ready: false };
  realtime = rt;
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: "wake",
      name: state.settings.assistantName,
      language: state.settings.voiceLang }));
  };
  ws.onmessage = (event) => {
    if (realtime !== rt) return;
    let parsed; try { parsed = JSON.parse(event.data); } catch { return; }
    const action = realtimeEventAction(parsed);
    if (action.kind === "ready") {
      rt.ready = true; voiceFailures = 0;
      convoStatus("listening");
      setStatus(bnUi() ? "শুনছি… বলো।" : "Listening… speak.");
    } else if (action.kind === "phase") {
      if (action.phase !== "quiet") convoStatus(action.phase);
      state.listening = action.phase === "listening"; render();
    } else if (action.kind === "play") playRealtimeChunk(action.data);
    else if (action.kind === "drain") drainRealtimePlayback();
    else if (action.kind === "user-text" && action.text) {
      setLive(liveTranscript.interim(action.text));
    } else if (action.kind === "assistant-text" && action.text) {
      lastReplyText = action.text;
      setLive(liveTranscript.interim(action.text));
    } else if (action.kind === "tool") {
      setStatus(action.outcome === "ask"
        ? (bnUi() ? "Confirm card দিয়েছি — Confirm চাপো।" : "Confirm card created — tap Confirm.")
        : action.outcome === "done"
          ? (bnUi() ? "হয়ে গেছে।" : "Done.")
          : (bnUi() ? "কাজটা হয়নি।" : "That did not happen."));
    } else if (action.kind === "fallback" || action.kind === "error") {
      // Honest fallback: classic transcribe->chat->TTS pipeline.
      const wasReady = rt.ready;
      stopRealtime();
      if (convo.active && !wasReady) {
        setStatus(bnUi()
          ? "Realtime voice চালু হয়নি — আগের voice mode-এ যাচ্ছি।"
          : "Realtime voice unavailable — using classic voice mode.");
        beginListeningTurn();
      }
    }
  };
  ws.onclose = () => {
    if (realtime !== rt) return;
    const wasReady = rt.ready;
    realtime = null;
    if (convo.active && !wasReady) beginListeningTurn();
  };
  ws.onerror = () => { try { ws.close(); } catch { /* gone */ } };
  // Mic pieces stream straight to the Live session (wake/echo gate).
  pieceHandler = (piece) => {
    if (realtime !== rt || !rt.ready) return;
    const decision = micGateDecision({
      awake: rt.awake, speaking: rt.speaking, loudness: loudness(piece) });
    if (decision === "drop") return;
    if (decision === "interrupt-send") {
      drainRealtimePlayback();
      try { ws.send(JSON.stringify({ type: "interrupt" })); } catch { /* gone */ }
    }
    try {
      ws.send(JSON.stringify({ type: "audio", data: pcm16Base64(piece) }));
    } catch { /* socket closing */ }
  };
  return true;
}
async function startConversation(explicitSpeak = false) {
  if (explicitSpeak) { speakMode = true; renderSpeakButton(); }
  unlockAudio(); stopWakeListener(); lastReplyAt = null;
  if (talking.quiet) talking.next("manual");
  if (!(await ensureMic())) return startWebSpeechCall();
  convo.next("start");
  openDrawer();
  const cmd = pendingWakeCommand; pendingWakeCommand = "";
  if (cmd) { convo.next("speech-end"); convoStatus("thinking"); respondToText(cmd); }
  else if (!startRealtime()) beginListeningTurn();
}
function stopConversation(note = true) {
  stopRealtime();
  const wasSpeak = speakMode; speakMode = false; renderSpeakButton();
  if (!convo.active && !micStream) {
    if (state.settings.talkingMode && !wakeSuppressed) startWakeListener();
    return;
  }
  voiceTurn++;
  convo.next("stop");
  clearVad(); stopSpeaking();
  pieceHandler = null;
  state.recognition?.stop(); state.recognition = null;
  stopInterim();
  if (!state.settings.talkingMode || wakeSuppressed) releaseMic();
  setLive(liveTranscript.clear());
  state.listening = false; $("mic-btn").classList.remove("listening"); render();
  if (talking.talking) talking.next("call-ended");
  if (note && wasSpeak)
    setStatus(speakPhaseLabel("ended", state.settings.voiceLang));
  else if (note && !state.settings.talkingMode)
    setStatus(bnUi() ? "Call শেষ। আবার কথা বলতে Speak tap করো।"
      : "Call ended. Tap Speak to talk again.");
  if (state.settings.talkingMode && !wakeSuppressed) {
    if (talking.state === "off") talking.next("enable");
    startWakeListener();
    if (note) convoStatus("quiet");
  }
}
async function toggleListening() {
  unlockAudio(); wakeSuppressed = false;
  if (convo.active) return stopConversation();
  if (state.settings.silent) {
    setStatus("Silent Mode on — turning it off for the call so you can hear replies.");
    state.settings.silent = false; $("silent").checked = false;
    await saveSettings().catch(() => {});
  }
  return startConversation(true);
}
/** Fallback call loop when mic capture unavailable:
 *  Web Speech final result auto-sends, reply speaks, then listens
 *  again. No barge-in here (recognition pauses while speaking). */
function startWebSpeechCall() {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) {
    setStatus("Voice input not available in this WebView — type instead. Talking mode needs the speech engine.");
    if (talking.talking) talking.next("call-ended");
    openDrawer(); return;
  }
  convo.next("start"); openDrawer();
  const cmd = pendingWakeCommand; pendingWakeCommand = "";
  if (cmd) { convo.next("speech-end"); convoStatus("thinking");
    respondToText(cmd); return; }
  let idleTimer = null, restarts = 0;
  const armIdle = () => {
    clearTimeout(idleTimer);
    if (speakMode || !state.settings.talkingMode) return;
    idleTimer = setTimeout(() => {
      if (convo.active && convo.state === "listening") {
        talking.next("idle"); stopConversation(false); convoStatus("quiet");
      }
    }, TALKING_IDLE_MS);
  };
  const listen = () => {
    if (!convo.active || convo.state !== "listening") return;
    const rec = new Recognition();
    rec.lang = resolveVoiceLang(state.settings.voiceLang, navigator.language);
    rec.interimResults = true; rec.continuous = false;
    const session = new VoiceSession("");
    state.recognition = rec; state.listening = true;
    $("mic-btn").classList.add("listening"); render(); convoStatus("listening");
    rec.onresult = async (e) => {
      restarts = 0;
      const results = [...e.results].map((r) => ({ isFinal: r.isFinal, transcript: r[0].transcript }));
      const { submit } = session.handle(results);
      if (!submit || convo.state !== "listening") return;
      clearTimeout(idleTimer);
      if (state.settings.talkingMode) {
        const cls = classifyDirectedSpeech(submit, state.settings.assistantName, {
          phase: "listening",
          msSinceReply: lastReplyAt === null ? null : Date.now() - lastReplyAt,
        });
        if (!cls.directed && !isStopPhrase(submit, state.settings.assistantName)) {
          talking.next("idle"); stopConversation(false); convoStatus("quiet"); return;
        }
      }
      convo.next("speech-end"); state.listening = false; convoStatus("thinking");
      if (state.settings.talkingMode &&
          isStopPhrase(submit, state.settings.assistantName)) {
        talking.next("stop-phrase"); convo.next("reply");
        await speak(bnUi() ? "ঠিক আছে, চুপ থাকলাম।" : "Okay, going quiet.");
        stopConversation(false); convoStatus("quiet"); return;
      }
      if (isEchoOfReply(submit, lastReplyText)) {
        const d = voiceFailure("echo", voiceFailures++, state.settings.voiceLang);
        if (!d.retry) { wakeSuppressed = true; stopConversation(false); setStatus(d.message); return; }
        convo.next("error"); armIdle(); listen(); setStatus(d.message); return;
      }
      const turn = ++voiceTurn;
      const reply = await sendChat(submit, { speakReply: false });
      if (!convo.active || turn !== voiceTurn) return;
      lastReplyText = reply?.text ?? "";
      if (!reply?.text) {
        const d = voiceFailure("reply", voiceFailures++, state.settings.voiceLang);
        if (!d.retry) { wakeSuppressed = true; stopConversation(false); setStatus(d.message); return; }
        convo.next("error"); armIdle(); listen(); setStatus(d.message); return;
      }
      voiceFailures = 0;
      convo.next("reply"); convoStatus("speaking");
      await withTimeout(speak(reply.text, reply.id), 60_000, "speak").catch(() => {});
      if (!convo.active || convo.state !== "speaking" || turn !== voiceTurn) return;
      lastReplyAt = Date.now();
      convo.next("spoken"); armIdle(); listen();
    };
    rec.onend = () => {
      // Restart with backoff + cap: an erroring engine restarting
      // every 300ms forever hangs the drawer and burns CPU.
      if (!convo.active || convo.state !== "listening") return;
      if (++restarts > 8) { setStatus("Mic speech engine keeps stopping — tap mic to retry."); return; }
      setTimeout(listen, Math.min(300 * restarts, 3000)); };
    rec.onerror = (e) => { if (e.error !== "aborted" && e.error !== "no-speech") setStatus(`Mic: ${e.error}`); };
    try { rec.start(); } catch { setTimeout(listen, 500); }
  };
  armIdle(); listen();
}
// ---- Wake-word listener (talking mode quiet state) ----
let quietGen = 0;
function stopWakeListener() {
  quietGen++;
  clearTimeout(wakeTimer); wakeTimer = null;
  if (wakeRec?.quiet) pieceHandler = null;
  if (wakeRec) { const r = wakeRec; wakeRec = null;
    r.onresult = r.onend = r.onerror = null; try { r.stop?.(); } catch { /* noop */ } }
}
/** Quiet wake listening, Mikuda capture pattern + Gemini API:
 *  pieces feed the room-noise splitter locally; only a finished
 *  sentence (never silence, never a knock) is sent to the Brain
 *  for Gemini transcription, and only a directed wake name
 *  starts the conversation — side-talk is discarded. Honest
 *  cost/privacy: finished sentences while talking mode is on go
 *  to your Brain; silence and knocks send nothing. */
async function startWakeListener() {
  if (!state.settings.talkingMode || wakeSuppressed || convo.active ||
      state.settings.silent || wakeRec) return;
  wakeRec = { quiet: true }; // busy marker BEFORE await: no double-start race
  const gen = ++quietGen;
  if (!(await ensureMic())) { if (gen === quietGen) wakeRec = null; return startWakeWebSpeech(); }
  if (gen !== quietGen || convo.active || !state.settings.talkingMode) {
    if (gen === quietGen) wakeRec = null;
    return;
  }
  convoStatus("quiet");
  const splitter = ears; splitter.forget();
  // Keep capturing while a sentence transcribes (Mikuda queues
  // pieces): "Sunera" + command spoken during the Gemini call
  // must not fall on the floor. Ended sentences queue (max 2,
  // oldest side-talk dropped) and are checked in order.
  const queue = [];
  let checking = false;
  const pump = async () => {
    if (checking) return;
    checking = true;
    while (queue.length) {
      const samples = queue.shift();
      let text = "";
      try {
        const data = await transcribeSamples(samples);
        if (!data.mock) text = String(data.text ?? "").trim();
      } catch { /* stay quiet, keep listening */ }
      if (gen !== quietGen || convo.active || !state.settings.talkingMode) break;
      const decision = decideQuietSegment(text, state.settings.assistantName);
      if (!decision.wake) continue; // side-talk: discard, next queued
      wakeRec = null; pieceHandler = null;
      talking.next("wake");
      pendingWakeCommand = decision.command;
      beep(880); openDrawer();
      setStatus(bnUi() ? "শুনছি… বলো।" : "Yes? I'm listening…");
      startConversation();
      break;
    }
    checking = false;
  };
  pieceHandler = (piece) => {
    if (gen !== quietGen || convo.active || !state.settings.talkingMode) return;
    const step = splitter.push(piece);
    if (step !== "end") return; // knock/silence: no API call
    const samples = splitter.sound();
    splitter.forget();
    if (!hasSpeech(samples)) return;
    queue.push(samples);
    if (queue.length > 2) queue.shift();
    pump();
  };
}
/** Fallback when mic capture unavailable. */
function startWakeWebSpeech() {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) {
    setStatus(bnUi()
      ? "Mic paowa jacche na — mic permission diye mic tap koro."
      : "Mic unavailable — allow the mic, then tap mic to talk.");
    return;
  }
  const rec = new Recognition();
  wakeRec = rec;
  rec.lang = spokenLang(state.settings.voiceLang);
  rec.interimResults = true; rec.continuous = true;
  rec.onresult = (e) => {
    for (const r of e.results) {
      const hit = matchWakeWord(r[0].transcript, state.settings.assistantName);
      if (!hit.matched || !hit.directed) continue;
      if (!r.isFinal && hit.command) continue;
      talking.next("wake");
      pendingWakeCommand = hit.command;
      stopWakeListener(); beep(880); openDrawer();
      setStatus(bnUi() ? "শুনছি… বলো।" : "Yes? I'm listening…");
      startConversation();
      return;
    }
  };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      wakeSuppressed = true; stopWakeListener();
      setStatus("Talking mode: mic permission denied — allow the mic, then tap the fox/mic once.");
    }
  };
  rec.onend = () => {
    if (wakeRec === rec) wakeRec = null;
    if (state.settings.talkingMode && !wakeSuppressed && !convo.active)
      wakeTimer = setTimeout(startWakeListener, 400);
  };
  try { rec.start(); convoStatus("quiet"); }
  catch { wakeRec = null; wakeTimer = setTimeout(startWakeListener, 1_000); }
}
/** Apply talking-mode setting: on -> quiet wake listening. */
function syncTalkingMode() {
  applyAssistantName();
  if (!state.settings.talkingMode) {
    talking.next("disable"); stopWakeListener();
    if (!convo.active) releaseMic();
    return;
  }
  if (state.settings.silent) {
    setStatus("Talking mode is on but Silent Mode blocks voice — turn Silent off to talk.");
    return;
  }
  if (talking.state === "off") talking.next("enable");
  startWakeListener();
}
async function setMode(drawer) {
  $("drawer").hidden = !drawer; $("app").className = drawer ? "drawer" : "collapsed";
  if (invoke) await invoke("set_window_mode", { drawer }).catch(() => {});
  render();
  if (drawer) scrollChatBottom();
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
  if (pcPolling || !state.settingsValid) return;
  pcPolling = true;
  try {
    const { commands } = await brainFetch("/v1/pc/commands/poll");
    for (const command of commands ?? []) {
      const check = validatePcCommand(command, state.settings.pcMode);
      let result;
      if (pcSession.blockedFor(check.action)) {
        result = { ok: false, error: pcSession.stopped
          ? "PC stopped on desktop — tap Resume, then ask again"
          : "PC paused (mouse touched) — tap Resume, then ask again" };
      } else if (!check.ok) {
        result = { ok: false, error: check.error };
      } else if (!invoke) {
        result = { ok: false, error: "PC actions need the desktop app" };
      } else {
        pcSession.begin(`${check.mode} ${check.action}`); renderPcBar(); if (check.mode !== "full_pc") openDrawer(); // full_pc: no focus steal
        try {
          if (!isLocalTypedAction(check.action)) {
            const cursor = await invoke("pc_cursor").catch(() => null);
            if (pcSession.checkMouseTouch(cursor)) throw new Error("paused: user touched mouse");
          }
          const outcome = await invoke("pc_execute", {
            action: { mode: check.mode, action: check.action,
              url: command.params.url ?? null, selector: command.params.selector ?? null,
              elementName: command.params.element_name ?? null, text: command.params.text ?? null,
              key: command.params.key ?? null, app: command.params.app ?? null,
              readQuery: command.params.read_query ?? null, folder: command.params.folder ?? null,
              commitMessage: command.params.commit_message ?? null, remoteUrl: command.params.remote_url ?? null,
              branch: command.params.branch ?? null,
              x: command.params.x == null ? null : Number(command.params.x),
              y: command.params.y == null ? null : Number(command.params.y), deltaY: command.params.delta_y == null ? null : Number(command.params.delta_y) },
            settingsMode: state.settings.pcMode,
          });
          pcSession.noteCursor(await invoke("pc_cursor").catch(() => null));
          let output = outcome.output;
          // Downloads CV: upload straight to Brain, strip content so
          // it never goes back through the Brain/LLM result channel.
          if (output?.cv_upload?.content_base64) {
            const { filename, content_base64 } = output.cv_upload;
            await brain.fetchJson("/v1/cv", { method: "POST",
              body: { filename, content_base64 } });
            output = { mode: "full_pc", action: "upload_cv_downloads",
              cv_uploaded: true, filename };
            setStatus(`CV uploaded: ${filename}`);
          }
          result = { ok: true, output };
        } catch (err) {
          result = { ok: false, error: String(err?.message ?? err).slice(0, 500) };
        } finally { if (!pcSession.paused) pcSession.finish(); renderPcBar(); }
      }
      await brainFetch(`/v1/pc/commands/${encodeURIComponent(command.command_id)}/result`,
        { method: "POST", body: result }).catch(() => {});
    }
    if (!state.connected) { state.connected = true; render(); }
  } catch {
    if (state.connected) { state.connected = false; render();
      setStatus(reconnectHint(2, state.settings.brainUrl)); }
  } finally { pcPolling = false; }
}
setInterval(pollPcCommands, 2000);
function emergencyStop() {
  pcSession.stop(); renderPcBar(); invoke?.("pc_stop").catch(() => {});
  state.generation++; state.abort?.abort(); // cancel stream loop
  const stopped = state.ops.abortAll(); // abort approve/chat/ack fetches now
  wakeSuppressed = true; stopWakeListener();
  stopConversation(false); stopSpeaking();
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
// Bottom grip: drag down/right grows the drawer window (bottom-right
// anchored Rust-side, size persisted). Browser dev: no-op resize.
(() => {
  const handle = $("resize-handle"); if (!handle) return;
  let start = null, queued = false, lastSize = null;
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY, w: window.innerWidth, h: window.innerHeight };
    handle.classList.add("dragging");
    try { handle.setPointerCapture(e.pointerId); } catch { /* window listeners */ }
    e.preventDefault();
  });
  const move = (e) => {
    if (!start || queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false; if (!start) return;
      const size = clampDrawerSize(start.w + (e.clientX - start.x), start.h + (e.clientY - start.y));
      lastSize = size; invoke?.("resize_drawer", { ...size, persist: false }).catch(() => {});
    });
  };
  const end = () => { if (start && lastSize) invoke?.("resize_drawer", { ...lastSize, persist: true }).catch(() => {}); start = null; lastSize = null; handle.classList.remove("dragging"); scrollChatBottom(); };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
})();
window.addEventListener("resize", () => { if (!$("drawer").hidden) scrollChatBottom(); });
$("low-power").onchange = async (e) => {
  state.settings.lowPower = e.target.checked; applyLowPower();
  await saveSettings().catch(showError);
  setStatus(state.settings.lowPower ? "Low Power (Static) on — animations off." : "Low Power off.");
};
$("settings-btn").onclick = () => { $("settings").hidden = !$("settings").hidden; };
$("mic-btn").onclick = toggleListening;
$("silent").onchange = async (e) => {
  state.settings.silent = e.target.checked;
  if (state.settings.silent) { stopSpeaking(); stopWakeListener(); }
  else { wakeSuppressed = false; syncTalkingMode(); }
  await saveSettings().catch(showError);
  setStatus(state.settings.silent ? "Silent Mode on." : "Silent Mode off.");
};
$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("chat-input").value.trim(); if (!text) return; $("chat-input").value = "";
  sendChat(text);
};
$("settings-cv-upload").onclick = async () => {
  const note = $("settings-cv-note");
  const f = $("settings-cv").files?.[0];
  const cv = validateCvFile(f);
  if (!cv.ok) { note.textContent = cv.error; return; }
  if (!f) { note.textContent = "Choose a CV file first (PDF/DOCX/TXT, max 5MB)."; return; }
  if (!state.settingsValid) { note.textContent = "Connect your Brain first (Save & reconnect), then upload the CV."; return; }
  try {
    const buf = new Uint8Array(await f.arrayBuffer());
    const r = await brain.fetchJson("/v1/cv", { method: "POST",
      body: { filename: f.name, content_base64: bytesToBase64Chunked(buf) } });
    const skills = r.profile?.skills?.length ?? r.skills?.length ?? 0;
    note.textContent = `CV uploaded: ${f.name}${skills ? ` (${skills} skills found)` : ""}.`;
    setStatus(note.textContent);
  } catch (e) { note.textContent = `CV upload failed: ${e.message}`; }
};
$("settings").onsubmit = async (e) => {
  e.preventDefault();
  const check = validateBrainUrl($("brain-url").value);
  if (!check.ok) { $("settings-error").textContent = check.error; return; }
  const modelCheck = validateModel($("settings-model").value, $("settings-custom-model").value);
  if (!modelCheck.ok) { $("settings-error").textContent = modelCheck.error; return; }
  $("settings-error").textContent = "";
  state.settings.provider = normalizeProvider($("settings-provider").value);
  state.settings.modelChoice = normalizeModelChoice($("settings-model").value);
  state.settings.customModel = normalizeCustomModel($("settings-custom-model").value);
  state.settings.brainUrl = check.url; // token stays automatic/internal, never user-entered
  state.settings.voiceLang = normalizeVoiceLang($("voice-lang").value);
  state.settings.pcMode = normalizePcMode($("pc-mode").value);
  state.settings.lowPower = $("low-power").checked; applyLowPower();
  state.settings.talkingMode = $("talking-mode").checked;
  state.settings.assistantName = normalizeAssistantName($("assistant-name").value);
  $("assistant-name").value = state.settings.assistantName;
  if (state.settings.talkingMode && state.settings.silent) {
    state.settings.silent = false; $("silent").checked = false;
  }
  wakeSuppressed = false;
  await saveSettings().catch(showError);
  if (invoke) { try { const fresh = await invoke("get_settings");
    if (fresh?.brainToken) state.settings.brainToken = fresh.brainToken; } catch { /* keep current */ } }
  state.settingsValid = String(state.settings.brainToken ?? "").trim().length >= 16;
  if (!state.settingsValid) $("settings-error").textContent =
    "Brain not found on this PC yet — start the Brain window and Guardko connects automatically. No token to paste.";
  state.generation++; state.abort?.abort(); await refreshState(); await loadChat();
  streamLoop(state.generation);
  const applied = await applyWizardKey(true);
  setStatus(applied.note);
  syncTalkingMode();
  if (state.settings.talkingMode) convoStatus("quiet");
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
async function applyWizardKey(fromSettings = false) {
  if (!state.settingsValid) return { ok: false,
    note: wizSecrets.apiKey
      ? "Key kept for this session only — start the Brain window and it will be applied when Guardko connects automatically."
      : "Settings saved — start the Brain window to apply the model (connection is automatic)." };
  try {
    const provider = fromSettings ? state.settings.provider
      : (wizSecrets.provider ?? state.settings.provider);
    const model = fromSettings ? selectedModel("settings")
      : (wizSecrets.model ?? selectedModel("settings"));
    const apiKey = wizSecrets.apiKey &&
      (wizSecrets.provider ?? provider) === provider ? wizSecrets.apiKey : "";
    const r = await brain.fetchJson("/v1/config/session", { method: "POST",
      body: { provider, model, ...(apiKey ? { api_key: apiKey } : {}) } });
    return { ok: true, note: `Brain model set to ${r.small_model} (${r.provider}, session only — Brain restart returns to its env/default).` };
  } catch (e) { return { ok: false, note: `Settings saved, but Brain did not apply model/key: ${e.message}` }; }
}
let wizBrainVerified = false;
async function checkWizardBrain() {
  const note = $("wiz-brain-note");
  note.textContent = "Checking Brain on this PC…";
  let healthOk = false, authOk = false;
  try {
    const r = await fetch(state.settings.brainUrl + "/health", { redirect: "error" });
    healthOk = r.ok;
  } catch { /* Brain window not running */ }
  if (healthOk && state.settingsValid) {
    try { await brain.fetchJson("/v1/character/state"); authOk = true; } catch { /* auto token rejected */ }
  }
  const verdict = classifyBrainVerify({ healthOk, authOk });
  wizBrainVerified = verdict.ok;
  note.textContent = verdict.note;
  return verdict;
}
function showWizard() {
  $("wizard").hidden = false; openDrawer();
  checkWizardBrain();
  fillModelControls();
  $("wiz-key-note").textContent = SECRET_STORAGE_NOTE;
  const kellaHint = document.querySelector('[data-step="kella"] .hint');
  if (kellaHint) kellaHint.textContent = KELLA_NOTE;
  renderWizard();
}
function renderWizard() {
  document.querySelectorAll(".wizard-pane").forEach((el) =>
    el.hidden = el.dataset.step !== WIZARD_STEPS[wizStep]);
  $("wizard-step-label").textContent = `Step ${wizStep + 1} of ${WIZARD_STEPS.length}`;
  $("wiz-next").textContent = WIZARD_STEPS[wizStep] === "done" ? "Finish" : "Next";
  $("wiz-skip").hidden = !["brain", "provider", "mail_cv", "kella"].includes(WIZARD_STEPS[wizStep]);
  $("wizard-error").textContent = "";
}
async function finishWizard() {
  Object.assign(state.settings, wizardSettings({
    voiceLang: $("wiz-lang").value, pcMode: $("wiz-mode").value, provider: $("wiz-provider").value,
    modelChoice: $("wiz-model").value, customModel: $("wiz-custom-model").value }));
  wizSecrets.provider = state.settings.provider;
  wizSecrets.model = selectedModel("wiz");
  $("voice-lang").value = state.settings.voiceLang; $("pc-mode").value = state.settings.pcMode;
  fillModelControls();
  await saveSettings().catch(showError);
  $("wizard").hidden = true;
  const applied = await applyWizardKey();
  if (!state.settingsValid) { $("settings").hidden = false;
    setStatus(applied.note); }
  else setStatus(applied.ok ? `Setup complete. ${applied.note}` : applied.note);
  syncTalkingMode();
}
$("wiz-back").onclick = () => { wizStep = Math.max(0, wizStep - 1); renderWizard(); };
$("wiz-skip").onclick = () => { wizStep++; renderWizard(); };
$("wiz-test-key").onclick = async () => {
  const v = validateApiKey($("wiz-provider").value, $("wiz-key").value);
  if (!v.ok) { $("wizard-error").textContent = v.error; return; }
  const mv = validateModel($("wiz-model").value, $("wiz-custom-model").value);
  if (!mv.ok) { $("wizard-error").textContent = mv.error; return; }
  wizSecrets.apiKey = $("wiz-key").value.trim();
  wizSecrets.provider = $("wiz-provider").value;
  wizSecrets.model = mv.model;
  const applied = await applyWizardKey();
  $("wiz-key-note").textContent = applied.ok
    ? applied.note + " Live provider test runs on first chat."
    : "Key format OK. " + applied.note;
};
$("wiz-check-brain").onclick = () => checkWizardBrain();
$("wiz-next").onclick = async () => {
  const step = WIZARD_STEPS[wizStep];
  if (step === "brain" && !wizBrainVerified) {
    const verdict = await checkWizardBrain();
    if (!verdict.ok) { $("wizard-error").textContent = verdict.note; return; }
  }
  if (step === "provider") {
    const mv = validateModel($("wiz-model").value, $("wiz-custom-model").value);
    if (!mv.ok) { $("wizard-error").textContent = mv.error; return; }
    wizSecrets.provider = $("wiz-provider").value;
    wizSecrets.model = mv.model;
    if ($("wiz-key").value.trim()) {
      const v = validateApiKey($("wiz-provider").value, $("wiz-key").value);
      if (!v.ok) { $("wizard-error").textContent = v.error; return; }
      wizSecrets.apiKey = $("wiz-key").value.trim();
    }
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
syncTalkingMode();
