// Voice input helpers: language resolution + final-result dedupe that
// never overwrites what the user already typed.
export const VOICE_LANGS = ["auto", "bn-BD", "en-US"];
export function normalizeVoiceLang(v) {
  return VOICE_LANGS.includes(v) ? v : "auto";
}
/** auto -> bn-BD when the browser/OS language is Bangla, else en-US. */
export function resolveVoiceLang(setting, navigatorLang = "") {
  const s = normalizeVoiceLang(setting);
  if (s !== "auto") return s;
  return String(navigatorLang).toLowerCase().startsWith("bn") ? "bn-BD" : "en-US";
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
