// Voice input helpers: language resolution + final-result dedupe that
// never overwrites what the user already typed.
export const VOICE_LANGS = ["auto", "bn-BD", "en-US"];
export const DEFAULT_VOICE_LANG = "bn-BD";
export function normalizeVoiceLang(v) {
  return VOICE_LANGS.includes(v) ? v : DEFAULT_VOICE_LANG;
}
/** Guardko's user speaks Bangla/Banglish: auto always means bn-BD,
 *  never the OS language (Windows en-US silently broke Bangla STT/TTS). */
export function resolveVoiceLang(setting, _navigatorLang = "") {
  const s = normalizeVoiceLang(setting);
  return s === "auto" ? DEFAULT_VOICE_LANG : s;
}
const BANGLISH = /\b(bro|bhai|vai|ami|tumi|kemon|acho|ache|koro|korbo|bolo|bolte|shuno|sunno|dekho|ki|keno|kothay|hobe|hoise|lagbe|chai|parbo|parina|thik|bhalo|vhalo|ekhon|ajke|kalke|dhonnobad)\b/i;
/** Detect reply language for TTS: Bangla script or Banglish -> bn-BD. */
export function detectTextLang(text) {
  const s = String(text ?? "");
  if (/[\u0980-\u09FF]/.test(s) || BANGLISH.test(s)) return "bn-BD";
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
        if (!this.submitted.has(i) && this.finals.get(i).trim()) {
          this.submitted.add(i);
          fresh.push(this.finals.get(i).trim());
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
