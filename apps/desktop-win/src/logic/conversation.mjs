// Human-call voice conversation: pure VAD + turn state machine.
// One mic tap starts a call: listen -> (pause) auto-send -> think ->
// speak -> listen again, no further taps. Talking over Guardko
// (barge-in) stops speech and starts a fresh listening turn.

/** RMS of an analyser time-domain frame (Float32 -1..1). */
export function rmsOf(frame) {
  if (!frame?.length) return 0;
  let sum = 0;
  for (const v of frame) sum += v * v;
  return Math.sqrt(sum / frame.length);
}

/**
 * Voice activity detector with adaptive noise floor.
 * push(rms, nowMs) -> "speech-start" | "speech-end" | null
 * speech-end fires after `silenceMs` of quiet following real speech
 * (at least `minSpeechMs`), which is the auto-send trigger.
 * Barge-in mode: higher threshold + sustained speech, so speaker
 * echo of Guardko's own voice does not interrupt itself.
 */
export class VadDetector {
  constructor({ silenceMs = 1600, minSpeechMs = 450, bargeIn = false, sustainedMs, thresholdBase } = {}) {
    this.silenceMs = silenceMs;
    this.minSpeechMs = minSpeechMs;
    this.bargeIn = bargeIn;
    // Barge-in must ignore side-talk + own-voice echo: louder and
    // sustained much longer than a normal turn start.
    this.sustainedMs = sustainedMs ?? (bargeIn ? 500 : 90);
    this.thresholdBase = thresholdBase ?? (bargeIn ? 0.13 : 0.035);
    this.noiseFloor = 0.008;
    this.speaking = false;
    this.speechStartAt = 0;
    this.lastVoiceAt = 0;
    this.loudSince = null;
  }
  threshold() {
    return Math.max(this.thresholdBase, this.noiseFloor * (this.bargeIn ? 8 : 3.5));
  }
  push(rms, now) {
    const loud = rms >= this.threshold();
    if (!loud && !this.speaking) {
      // Track room noise slowly; never learn from speech itself.
      this.noiseFloor = this.noiseFloor * 0.95 + Math.min(rms, 0.05) * 0.05;
    }
    if (loud) {
      if (this.loudSince === null) this.loudSince = now;
      this.lastVoiceAt = now;
      const sustained = now - this.loudSince >= this.sustainedMs;
      if (!this.speaking && sustained) {
        this.speaking = true;
        this.speechStartAt = this.loudSince;
        return "speech-start";
      }
      return null;
    }
    this.loudSince = null;
    if (this.speaking &&
        now - this.lastVoiceAt >= this.silenceMs &&
        this.lastVoiceAt - this.speechStartAt >= this.minSpeechMs) {
      this.speaking = false;
      return "speech-end";
    }
    // Blip shorter than minSpeech: reset so coughs/clicks don't send.
    if (this.speaking && now - this.lastVoiceAt >= this.silenceMs) {
      this.speaking = false;
    }
    return null;
  }
  reset() {
    this.speaking = false;
    this.loudSince = null;
    this.lastVoiceAt = 0;
    this.speechStartAt = 0;
  }
}

/**
 * Turn state machine. States: off, listening, thinking, speaking.
 * next(event) -> new state; invalid transitions stay put.
 *  start: off->listening        stop: any->off
 *  speech-end: listening->thinking
 *  reply: thinking->speaking    spoken: speaking->listening
 *  barge-in: speaking->listening (interrupt, fresh turn)
 *  error: thinking/speaking->listening (call survives a bad turn)
 */
export class Conversation {
  constructor() { this.state = "off"; this.turns = 0; }
  get active() { return this.state !== "off"; }
  next(event) {
    const s = this.state;
    if (event === "stop") this.state = "off";
    else if (event === "start" && s === "off") this.state = "listening";
    else if (event === "speech-end" && s === "listening") {
      this.state = "thinking"; this.turns++;
    } else if (event === "reply" && s === "thinking") this.state = "speaking";
    else if (event === "spoken" && s === "speaking") this.state = "listening";
    else if (event === "barge-in" && s === "speaking") this.state = "listening";
    else if (event === "error" && (s === "thinking" || s === "speaking")) {
      this.state = "listening";
    }
    return this.state;
  }
}

/** Dedupe spoken replies: SSE chat event + /v1/chat response both
 *  carry the same reply; speak each id/text once per window. */
export class SpeakDedupe {
  constructor(windowMs = 15_000) {
    this.windowMs = windowMs;
    this.seen = new Map();
  }
  claim(key, now = Date.now()) {
    const k = String(key ?? "").trim();
    if (!k) return false;
    for (const [old, at] of this.seen) {
      if (now - at > this.windowMs) this.seen.delete(old);
    }
    if (this.seen.has(k)) return false;
    this.seen.set(k, now);
    return true;
  }
}

/** Reject if `promise` does not settle in ms — a hung transcribe/
 *  TTS/recorder must never freeze the call in "thinking" forever. */
export function withTimeout(promise, ms, label = "operation") {
  return Promise.race([promise, new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`${label} timed out`)), ms))]);
}

/** True when a transcript is mostly Guardko's own last reply heard
 *  back through the speakers (echo), not the user. Token overlap
 *  >=70% of the shorter side, min 3 tokens so short "yes/হ্যাঁ"
 *  answers are never swallowed as echo. */
export function isEchoOfReply(transcript, replyText) {
  const tok = (t) => new Set(String(t ?? "").normalize("NFC").toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean));
  const a = tok(transcript), b = tok(replyText);
  if (a.size < 3 || b.size < 3) return false;
  let hit = 0; for (const t of a) if (b.has(t)) hit++;
  return hit / Math.min(a.size, b.size) >= 0.7;
}
