// Google-Assistant-style voice loop decisions (pure, tested).
// Mikuda reference pattern: wake name -> speech-to-text -> chat ->
// spoken reply -> listen again. Mikuda transcribes locally with
// Whisper (+ Sarvam cloud for Bangla); Guardko's locked plan is
// cloud transcription (zero PC load), so a quiet VAD segment is
// transcribed by the Brain and only a directed wake name starts
// the conversation. Side-talk segments are discarded, never chatted.
import { matchWakeWord, isStopPhrase } from "./wakeWord.mjs";

/** Spoken-language hint for transcription/recognition. "auto" is
 *  Bangla-first (bn-BD): recognizers defaulting to en-US mangle
 *  Bangla + the wake name. Cloud transcription still auto-detects
 *  English/other speech; the hint only biases it correctly. */
export function spokenLang(setting) {
  if (!setting || setting === "auto") return "bn-BD";
  // "bn_BD" (OS/Rust style) is invalid for SpeechRecognition/Brain.
  const [lang, region] = String(setting).replace(/_/g, "-").split("-");
  return region ? `${lang.toLowerCase()}-${region.toUpperCase()}` : lang.toLowerCase();
}
export const isBanglaUi = (setting) => spokenLang(setting).startsWith("bn");

/** Quiet segment transcript -> wake decision. */
export function decideQuietSegment(transcript, name) {
  const hit = matchWakeWord(transcript, name);
  if (!hit.matched || !hit.directed) {
    return { wake: false, command: "", reason: hit.matched ? "side-talk" : "background" };
  }
  return { wake: true, command: hit.command, reason: "wake-name" };
}

/** Live draft bubble shown in chat while the user speaks: interim
 *  words appear as heard, final replaces them, then the real user
 *  bubble (from Brain) takes over. Never persisted. */
export class LiveTranscript {
  constructor() { this.phase = "off"; this.text = ""; }
  listening() { this.phase = "listening"; this.text = ""; return this.view(); }
  interim(text) {
    if (this.phase === "listening") this.text = String(text ?? "").trim();
    return this.view();
  }
  final(text) { this.phase = "thinking"; this.text = String(text ?? "").trim(); return this.view(); }
  speaking() { this.phase = "speaking"; this.text = ""; return this.view(); }
  clear() { this.phase = "off"; this.text = ""; return this.view(); }
  view() {
    if (this.phase === "off") return { visible: false, phase: "off", text: "" };
    return { visible: true, phase: this.phase, text: this.text };
  }
}

export function phaseLabel(phase, setting, name = "Guardko") {
  const bn = isBanglaUi(setting);
  return {
    quiet: bn ? `👂 চুপ আছি — “${name}” বলে ডাকলেই শুনব।`
      : `👂 Quiet — say “${name}” and I'll listen.`,
    listening: bn ? "🎙 শুনছি… বলো, থামলেই উত্তর দেব।"
      : "🎙 Listening… talk, pause and I'll reply.",
    thinking: bn ? "ভাবছি…" : "Thinking…",
    speaking: bn ? "বলছি… মাঝখানে বললেই থামব।"
      : "Speaking… talk to interrupt me.",
  }[phase] ?? phase;
}

export { isStopPhrase };

/** Voice-turn failure policy. Live bug (Mouse 2026-12-21): a failed
 *  transcribe/chat silently restarted listening, so the drawer only
 *  ever showed "শুনছি…" and never an answer or a reason. Now: mock /
 *  not-configured stops the loop at once with the exact fix; other
 *  failures retry ONCE with the reason visible, then stop. */
export function voiceFailure(kind, consecutive = 0, setting = "auto") {
  const bn = isBanglaUi(setting);
  const messages = {
    mock: bn ? "Voice transcription off ache (mock) — Brain-e Gemini API key nai. Settings-e key boshao, naile type koro."
      : "Voice transcription is off (mock) — no Gemini API key in the Brain. Add the key in Settings, or type instead.",
    empty: bn ? "Kotha shunechi kintu lekha pai nai — abar ektu jore bolo."
      : "Heard you but got no words — say it again a bit louder.",
    transcribe: bn ? "Transcribe fail holo — Brain/API check kore abar bolo."
      : "Transcription failed — check the Brain/API, then say it again.",
    reply: bn ? "Brain reply pai nai — Brain cholche kina dekho, abar bolo."
      : "No reply from the Brain — check it is running, then say it again.",
    echo: bn ? "Nijer voice shunechi mone holo, tai bad dilam — abar bolo."
      : "That sounded like my own voice, so I dropped it — say it again.",
  };
  const message = messages[kind] ?? messages.transcribe;
  // Mock will fail identically forever: never loop on it.
  const retry = kind !== "mock" && consecutive < 1;
  return { retry, message: retry ? message
    : `${message} ${bn ? "Loop thamiye dilam, mic tap kore abar try koro." : "Stopped the loop — tap mic to try again."}` };
}
