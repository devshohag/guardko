/**
 * Speech repair pipeline (Sajjad/CodeVis pattern, cloud version):
 *
 *   Voice -> cloud transcribe WITH context vocabulary (same API call)
 *         -> raw text preserved verbatim
 *         -> deterministic repair + intent (zero API cost)
 *         -> only if that fails: LLM refinement/intent folded into the
 *            normal chat model call (no extra API call), using recent
 *            chat + allowed tools
 *         -> low confidence: ask, never guess-execute
 *         -> risky actions still go through the KellaGate Confirm card
 *
 * CodeVis runs Whisper Large V3 Turbo locally on a Mac mini M4 and
 * repairs with an LLM afterwards. Guardko targets ordinary Windows
 * PCs, so transcription stays cloud (Gemini audio, BYO key) and the
 * repair layer is this module + the router prompt enrichment.
 */

/** Words the transcriber should expect; fed into the transcribe
 *  prompt so "Sunera/Gmail/Downloads/CV/LinkedIn" survive Bangla/
 *  Banglish speech instead of becoming look-alike words. */
export const SPEECH_CONTEXT_VOCABULARY: readonly string[] = [
  "Sunera", "Guardko", "সুনেরা", "গার্ডকো",
  "Edge", "Chrome", "Firefox", "browser", "ব্রাউজার",
  "Gmail", "জিমেইল", "mail", "inbox", "মেইল",
  "Downloads", "ডাউনলোড", "folder", "ফোল্ডার",
  "CV", "সিভি", "resume", "PDF",
  "LinkedIn", "লিংকডইন", "job", "চাকরি",
  "report", "রিপোর্ট", "Kella", "কেল্লা",
  "open koro", "kholo", "chalu koro", "dekhao", "bolo",
  "খোলো", "চালু করো", "দেখাও", "বলো", "থামো", "চুপ",
];

export function speechContextPrompt(): string {
  return " Context vocabulary the speaker likely uses (prefer these " +
    "exact spellings when the audio is ambiguous): " +
    SPEECH_CONTEXT_VOCABULARY.join(", ") + ".";
}

export interface SpeechRepair {
  /** Transcript exactly as the transcriber returned it. Never mutated. */
  readonly raw_text: string;
  /** Deterministically repaired text used for intent/chat. */
  readonly repaired_text: string;
  /** 0..1. Below LOW_CONFIDENCE the router asks instead of acting. */
  readonly confidence: number;
  readonly changed: boolean;
}

export const SPEECH_LOW_CONFIDENCE = 0.6;

/** Known mishearings -> canonical Guardko vocabulary. Whole-phrase,
 *  case-insensitive; Bangla script forms included. Order matters:
 *  longer phrases first. */
const REPAIRS: readonly { pattern: RegExp; replacement: string | ((m: string) => string) }[] = [
  { pattern: /\b(sun era|shun era|soon era|sonera|shunera|sunaira)\b/gi, replacement: "Sunera" },
  { pattern: /শুনেরা|সুনারা/g, replacement: "সুনেরা" },
  { pattern: /\b(guard co|guard go|gurdko|gardko)\b/gi, replacement: "Guardko" },
  { pattern: /\b(g mail|gee mail|jee mail|jmail)\b/gi, replacement: "Gmail" },
  { pattern: /\b(down load|downlod|downlods|daunload)\b/gi, replacement: "Downloads" },
  { pattern: /\b(see vee|cee vee|sivi|si vi)\b/gi, replacement: "CV" },
  { pattern: /\b(link din|linked in|linkdin|linktin)\b/gi, replacement: "LinkedIn" },
  { pattern: /\b(linked|serrch|serch)\b/gi, replacement: (m: string) => /^l/i.test(m) ? "LinkedIn" : "search" },
  { pattern: /\b(ez browser|age browser|edge browser)\b/gi, replacement: "Edge browser" },
  { pattern: /\b(chrome browser|krom)\b/gi, replacement: "Chrome" },
  { pattern: /\b(open koro|open karo|opon koro)\b/gi, replacement: "open koro" },
  { pattern: /\b(khulo|kolo)\b/gi, replacement: "kholo" },
  { pattern: /\b(chalu karo|chalo koro)\b/gi, replacement: "chalu koro" },
];

const KNOWN_WORD = new RegExp(
  "\\b(" + SPEECH_CONTEXT_VOCABULARY
    .filter((w) => /^[A-Za-z ]+$/.test(w))
    .map((w) => w.replace(/ /g, "\\s+")).join("|") + ")\\b", "i");

/**
 * Deterministic repair: canonicalise known mishearings, keep the raw
 * text untouched alongside. Confidence: a transcriber-supplied score
 * wins when present; otherwise known-vocabulary/command text scores
 * high, repaired text medium-high, anything else neutral (chat can
 * still go to the model, which refines in the same call).
 */
export function repairSpeechText(
  rawText: string,
  transcriberConfidence?: number,
): SpeechRepair {
  const raw = String(rawText ?? "");
  let repaired = raw.trim();
  for (const { pattern, replacement } of REPAIRS) {
    repaired = repaired.replace(pattern, replacement as string);
  }
  repaired = repaired.replace(/\s+/g, " ").trim();
  const changed = repaired !== raw.trim();
  let confidence: number;
  if (typeof transcriberConfidence === "number" &&
      Number.isFinite(transcriberConfidence)) {
    confidence = Math.min(1, Math.max(0, transcriberConfidence));
    // A canonical repair of a known mishearing raises trust a little,
    // but never above the ask-threshold on its own from very low.
    if (changed) confidence = Math.min(0.85, confidence + 0.1);
  } else if (KNOWN_WORD.test(repaired) ||
      /সুনেরা|গার্ডকো|জিমেইল|ডাউনলোড|সিভি|লিংকডইন|ব্রাউজার/.test(repaired)) {
    confidence = 0.9;
  } else if (changed) {
    confidence = 0.8;
  } else {
    confidence = 0.7;
  }
  return { raw_text: raw, repaired_text: repaired, confidence, changed };
}

/** Command-like enough that acting on a mishearing would matter. */
const COMMAND_LIKE =
  /\b(open|kholo|chalu|launch|start|send|mail|download|upload|delete|block|restart|apply|search|report)\b|খোল|চালু|পাঠাও|আপলোড/i;

/** Low confidence + command-like -> ask, do not execute or guess. */
export function speechNeedsClarification(repair: SpeechRepair): boolean {
  return repair.confidence < SPEECH_LOW_CONFIDENCE &&
    COMMAND_LIKE.test(repair.repaired_text);
}

export function clarificationQuestion(repair: SpeechRepair, bangla: boolean): string {
  return bangla
    ? `ঠিকমতো শুনতে পাইনি — তুমি কি বললে: “${repair.repaired_text}”? আবার একটু স্পষ্ট করে বলো।`
    : `I didn't catch that clearly — did you say: "${repair.repaired_text}"? Please say it again.`;
}

/**
 * Fold LLM refinement into the normal chat call (no extra API):
 * the model sees raw + repaired + recent-chat context (history is
 * already in the call) and must refine intent against allowed tools
 * only. Risky tools still create a Confirm card via the gate.
 */
export function speechRefinementMessage(repair: SpeechRepair): string {
  if (!repair.changed && repair.confidence >= 0.9) {
    return repair.repaired_text;
  }
  return "[Voice transcript — raw: \"" + repair.raw_text.trim().slice(0, 500) +
    "\" | repaired: \"" + repair.repaired_text.slice(0, 500) +
    "\" | confidence: " + repair.confidence.toFixed(2) +
    ". Refine the intent using recent chat context and allowed tools only; " +
    "if still ambiguous, ask instead of acting.]\n" + repair.repaired_text;
}
