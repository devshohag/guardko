// Voice input helpers: language resolution + final-result dedupe that
// never overwrites what the user already typed.
export const VOICE_LANGS = ["auto", "en-US", "en-GB", "bn-BD", "hi-IN", "ur-PK",
  "ar-SA", "es-ES", "fr-FR", "de-DE", "pt-BR", "ja-JP", "ko-KR", "zh-CN"];
/** Universal shell: auto-detect by default (cloud transcription);
 *  English is first-class, Bangla/others equally supported. */
export const DEFAULT_VOICE_LANG = "auto";
export function normalizeVoiceLang(v) {
  // Stored/OS values arrive as "bn_BD"/"BN-bd": SpeechRecognition
  // and Brain transcription need BCP-47 "bn-BD", else they error
  // or silently fall back to en-US and mangle Bangla.
  const raw = String(v ?? "").trim().replace(/_/g, "-");
  const hit = VOICE_LANGS.find((l) => l.toLowerCase() === raw.toLowerCase());
  return hit ?? DEFAULT_VOICE_LANG;
}
/** Web Speech fallback language: explicit setting wins; auto uses the
 *  OS/browser language (international users), else en-US. Cloud
 *  transcription auto-detects regardless of this. */
export function resolveVoiceLang(setting, navigatorLang = "") {
  const s = normalizeVoiceLang(setting);
  if (s !== "auto") return s;
  // Bangla-first auto: en-US recognizers mangle Bangla speech and
  // the wake name (live-test root cause). Cloud transcription
  // still auto-detects English; bn-BD is only the bias hint.
  void navigatorLang;
  return "bn-BD";
}
const BANGLISH = /\b(bro|bhai|vai|ami|tumi|kemon|acho|ache|koro|korbo|bolo|bolte|shuno|sunno|dekho|ki|keno|kothay|hobe|hoise|lagbe|chai|parbo|parina|thik|bhalo|vhalo|ekhon|ajke|kalke|dhonnobad)\b/i;
/** Detect reply language for TTS: Bangla script or Banglish -> bn-BD. */
export function detectTextLang(text) {
  const s = String(text ?? "");
  if (/[\u0980-\u09FF]/.test(s) || BANGLISH.test(s)) return "bn-BD";
  if (/[\u0900-\u097F]/.test(s)) return "hi-IN";
  if (/[\u0600-\u06FF]/.test(s)) return "ar-SA";
  if (/[\u3040-\u30FF]/.test(s)) return "ja-JP";
  if (/[\uAC00-\uD7AF]/.test(s)) return "ko-KR";
  if (/[\u4E00-\u9FFF]/.test(s)) return "zh-CN";
  if (/[\u0400-\u04FF]/.test(s)) return "ru-RU";
  return "en-US";
}
/** Pick a matching TTS voice: exact lang, then language prefix, else null. */
export function pickVoice(voices, lang) {
  const list = Array.from(voices ?? []);
  const want = String(lang).toLowerCase();
  return list.find((v) => String(v?.lang ?? "").toLowerCase() === want)
    ?? list.find((v) => String(v?.lang ?? "").toLowerCase().startsWith(want.split("-")[0] + "-"))
    ?? list.find((v) => /bangla|bengali/i.test(String(v?.name ?? "")) && want.startsWith("bn"))
    ?? null;
}

/**
 * One recognition session. Capture the typed baseline at start; interim
 * and final transcripts are appended after it, never replacing it.
 * Final segments are keyed by result index so a re-delivered final
 * (some WebViews fire onresult twice) is submitted only once.
 */
export class VoiceSession {
  constructor(typedBaseline = "") {
    this.baseline = String(typedBaseline ?? "");
    this.finals = new Map(); // result index -> text
    this.submitted = new Set(); // result indices already submitted
    this.interim = "";
    this.lastFinalText = ""; this.lastFinalAt = 0;
  }
  /**
   * results: array-like of {isFinal, transcript} (full list from the
   * recognition event, like SpeechRecognitionEvent.results).
   * Returns {display, submit} — display for the input box, submit is
   * newly-final text to send (null when nothing new finalized).
   */
  handle(results) {
    const list = Array.from(results ?? []);
    let interim = "";
    const fresh = [];
    list.forEach((r, i) => {
      const text = String(r?.transcript ?? "");
      if (r?.isFinal) {
        if (!this.finals.has(i)) this.finals.set(i, text);
        const finalText = this.finals.get(i).trim();
        // Session restart resets result indices, so the same final
        // can re-arrive at index 0: drop an identical re-delivery
        // within 3s instead of submitting the command twice.
        const redelivered = finalText && finalText === this.lastFinalText &&
          Date.now() - this.lastFinalAt < 3000;
        if (!this.submitted.has(i) && finalText && !redelivered) {
          this.submitted.add(i);
          this.lastFinalText = finalText; this.lastFinalAt = Date.now();
          fresh.push(finalText);
        }
      } else {
        interim += text;
      }
    });
    this.interim = interim;
    const spoken = [...this.finals.values()].join("") + interim;
    const sep = this.baseline && spoken && !/\s$/.test(this.baseline) ? " " : "";
    return {
      display: this.baseline + sep + spoken,
      submit: fresh.length ? fresh.join(" ") : null,
    };
  }
}
