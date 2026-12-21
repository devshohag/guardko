// ChatGPT-style Speak mode decisions (pure, tested).
// Mouse 2026-12-21: "chat gpt er moto speak mode kor, speak dile
// hobe nahole na" — one explicit Speak tap starts a voice
// conversation: listening -> spoken answer -> listening again,
// until End tap / stop phrase. Unlike wake-word talking mode,
// EVERY utterance in Speak mode is directed at Guardko (the tap
// was the direction): no wake name needed, no side-talk drop,
// no idle go-quiet while the user still wants to talk.
import { isStopPhrase } from "./wakeWord.mjs";
import { isBanglaUi } from "./assistantLoop.mjs";

/** Button face for the composer Speak pill. */
export function speakButtonView(active, setting = "auto") {
  const bn = isBanglaUi(setting);
  return active
    ? { label: bn ? "■ শেষ" : "■ End", className: "speaking",
        title: bn ? "Speak mode চলছে — শেষ করতে tap করো (Ctrl+Space)"
          : "Speak mode on — tap to end (Ctrl+Space)",
        ariaLabel: "End speak mode" }
    : { label: bn ? "🎙 বলো" : "🎙 Speak", className: "",
        title: bn ? "Speak mode: tap করে শুধু বলো — থামলেই voice-এ উত্তর, তারপর আবার শুনবে (Ctrl+Space)"
          : "Speak mode: tap and just talk — pause for a voice answer, then it listens again (Ctrl+Space)",
        ariaLabel: "Start speak mode" };
}

/** One transcribed utterance inside Speak mode.
 *  Returns { action: "end" } for a stop phrase, else
 *  { action: "respond", text } — always directed, wake name
 *  prefix stripped when present so "Sunera, gmail open koro"
 *  and plain "gmail open koro" both work. */
export function speakTurnDecision(text, name = "Guardko") {
  const raw = String(text ?? "").trim();
  if (!raw) return { action: "ignore", text: "" };
  if (isStopPhrase(raw, name)) return { action: "end", text: raw };
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = raw
    .replace(new RegExp(`^(hey|hi|hello|ওই|এই)?\\s*${escaped}\\s*[,।:]?\\s*`, "i"), "")
    .trim();
  return { action: "respond", text: stripped || raw };
}

/** Speak-mode phase line (live bar / status). */
export function speakPhaseLabel(phase, setting = "auto") {
  const bn = isBanglaUi(setting);
  return {
    listening: bn ? "🎙 শুনছি… বলো, থামলেই উত্তর দেব।"
      : "🎙 Listening… talk, pause and I'll reply.",
    thinking: bn ? "ভাবছি…" : "Thinking…",
    speaking: bn ? "বলছি… মাঝখানে বললেই থামব।"
      : "Speaking… talk to interrupt me.",
    ended: bn ? "Speak mode শেষ। আবার কথা বলতে Speak tap করো।"
      : "Speak mode ended. Tap Speak to talk again.",
  }[phase] ?? phase;
}
