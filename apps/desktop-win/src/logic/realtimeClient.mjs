/**
 * Realtime voice client logic (clean-room Mark-LVIII pattern):
 * desktop is a thin mic/speaker — 16 kHz PCM up, 24 kHz PCM down,
 * one Brain-held Gemini Live session hears/speaks/interrupts.
 * Pure helpers here; main.js owns the socket + AudioContext.
 */

/** Float32 samples [-1,1] -> base64 PCM16LE (Live input format). */
export function pcm16Base64(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, Math.round(clamped * 32767), true);
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

/** base64 PCM16LE -> Float32 samples (Live 24 kHz output). */
export function pcm16Decode(base64) {
  const binary = atob(base64);
  const out = new Float32Array(Math.floor(binary.length / 2));
  for (let i = 0; i < out.length; i++) {
    const lo = binary.charCodeAt(i * 2);
    const hi = binary.charCodeAt(i * 2 + 1);
    const value = (hi << 8) | lo;
    out[i] = (value >= 0x8000 ? value - 0x10000 : value) / 32768;
  }
  return out;
}

/** Brain HTTP URL -> realtime WS URL (token rides subprotocol). */
export function realtimeWsUrl(brainUrl) {
  const url = new URL(brainUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/v1/realtime";
  url.search = "";
  return url.toString();
}

export function realtimeProtocols(token) {
  return ["guardko-realtime", `bearer.${token}`];
}

/**
 * Wake/echo gate for mic pieces: asleep sends nothing (quota +
 * privacy); while the assistant speaks, pieces are held unless
 * loud enough to be a real barge-in (then interrupt + send).
 */
export function micGateDecision({ awake, speaking, loudness }) {
  if (!awake) return "drop";
  if (!speaking) return "send";
  return loudness >= 0.13 ? "interrupt-send" : "drop";
}

/** Playback queue: schedule 24 kHz chunks back-to-back; interrupt
 *  drains everything not yet played. Returns next start time. */
export function nextPlayTime(now, queuedUntil, chunkSeconds) {
  const start = Math.max(now, queuedUntil);
  return { start, queuedUntil: start + chunkSeconds };
}

export const REALTIME_PHASES = Object.freeze({
  asleep: "quiet", listening: "listening",
  thinking: "thinking", speaking: "speaking",
});

/** Server event -> UI action (pure reducer for tests). */
export function realtimeEventAction(event) {
  switch (event?.type) {
    case "ready": return { kind: "ready", model: event.model ?? "" };
    case "state": return { kind: "phase",
      phase: REALTIME_PHASES[event.state] ?? "listening" };
    case "audio": return { kind: "play", data: event.data ?? "" };
    case "transcript_in": return { kind: "user-text",
      text: event.text ?? "", final: event.final === true };
    case "transcript_out": return { kind: "assistant-text",
      text: event.text ?? "", final: event.final === true };
    case "interrupt": return { kind: "drain" };
    case "tool": return { kind: "tool",
      toolId: event.tool_id ?? "", outcome: event.outcome ?? "" };
    case "fallback": return { kind: "fallback", reason: event.reason ?? "" };
    case "error": return { kind: "error", reason: event.reason ?? "" };
    default: return { kind: "ignore" };
  }
}
