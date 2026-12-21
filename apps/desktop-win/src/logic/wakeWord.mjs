// Talking mode wake word: lightweight keyword spotting over the
// Web Speech transcript stream. No audio is recorded or uploaded by
// Guardko while quiet and no Brain/API call happens until the name
// is heard; only then does the human-call conversation start.
// Honest limit: this is transcript keyword spotting, not a neural
// on-device wake-word model (that needs a trained model per name).

export const DEFAULT_ASSISTANT_NAME = "Guardko";
export const TALKING_IDLE_MS = 20_000;

/** Display name: trimmed, single-spaced, capped; empty -> default. */
export function normalizeAssistantName(raw) {
  const name = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 32);
  return name || DEFAULT_ASSISTANT_NAME;
}

/** Lowercase, strip punctuation/diacritics, collapse spaces.
 *  Bangla script is kept (only Latin diacritics fold). */
export function foldText(raw) {
  // NFC (not NFKD): NFKD + stripping \p{M} destroyed Bangla vowel
  // signs/virama (থামো -> থম, গার্ডকো -> গরডক), so Bangla stop/wake
  // words only matched by accident. Keep combining marks + ZWJ;
  // strip only Latin combining diacritics (U+0300-036F).
  return String(raw ?? "")
    .normalize("NFC")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\u200d\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// How speech recognizers commonly hear the default name, in English,
// Banglish and Bangla script. A custom name matches itself (folded).
const DEFAULT_ALIASES = [
  "guardko", "guard ko", "gardko", "garko", "guardco", "guard co",
  "গার্ডকো", "গার্ড কো", "গার্ডক", "গার্ডকো শোনো",
];

// Recognizer wobble for common custom names (Bangla + Banglish).
const NAME_ALIASES = {
  sunera: ["sunera", "shunera", "sunerah", "soonera", "সুনেরা", "সুনেরা শোনো", "সুনারা"],
};
export function wakeAliases(name) {
  const clean = normalizeAssistantName(name);
  const folded = foldText(clean);
  const set = new Set([folded]);
  if (folded === foldText(DEFAULT_ASSISTANT_NAME)) {
    for (const a of DEFAULT_ALIASES) set.add(foldText(a));
  }
  for (const a of NAME_ALIASES[folded] ?? []) set.add(foldText(a));
  return [...set].filter(Boolean);
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

/** One token close enough to a single-word name (recognizer wobble).
 *  Short names stay exact so "Milo" never fires on "mile". */
function tokenMatches(token, alias) {
  if (token === alias) return true;
  if (alias.length < 5 || token.length < 4) return false;
  return editDistance(token, alias) <= (alias.length >= 9 ? 2 : 1);
}

const GREETING_PREFIX = new Set(["hey", "hello", "hi", "oi", "ei", "acha", "accha", "হ্যালো", "এই", "আচ্ছা"]);

/**
 * Spot the wake name and decide whether the speech is DIRECTED at
 * the assistant or side-talk/background chatter (Mouse live test:
 * people talking nearby must not wake/interrupt it).
 * Directed = name at the start (optionally after a greeting), or a
 * short utterance that is basically just calling the name.
 * Name buried mid-sentence in a longer sentence = side-talk:
 * matched stays true (we heard it) but directed=false -> ignore.
 * Returns { matched, directed, command }.
 */
export function matchWakeWord(transcript, name = DEFAULT_ASSISTANT_NAME) {
  const folded = foldText(transcript);
  if (!folded) return { matched: false, directed: false, command: "" };
  const tokens = folded.split(" ");
  for (const alias of wakeAliases(name)) {
    const parts = alias.split(" ");
    for (let i = 0; i + parts.length <= tokens.length; i++) {
      const hit = parts.every((p, j) =>
        parts.length === 1 ? tokenMatches(tokens[i + j], p)
          : tokens[i + j] === p);
      if (hit) {
        const before = tokens.slice(0, i);
        const directed = i === 0 ||
          (i <= 2 && before.every((t) => GREETING_PREFIX.has(t))) ||
          tokens.length <= parts.length + 2;
        return { matched: true, directed,
          command: tokens.slice(i + parts.length).join(" ") };
      }
    }
  }
  return { matched: false, directed: false, command: "" };
}

const STOP_PHRASES = [
  "chup", "chup koro", "chup thako", "tham", "thamo", "thamen",
  "ghumao", "ghumiye poro", "stop", "stop talking", "be quiet",
  "go to sleep", "that's all", "thats all", "bye", "goodbye",
  "allah hafez", "চুপ", "চুপ করো", "চুপ থাকো", "থাম", "থামো",
  "থামেন", "ঘুমাও", "আর বলো না",
];
// Filler allowed after a stop phrase ("chup koro ekhon please").
// Anything longer is a real command, not a stop: "bye the way mail
// bolo" / "stop talking about vps, mail check koro" must NOT stop.
const STOP_FILLER = new Set(["ekhon", "please", "now", "na", "to",
  "এখন", "প্লিজ", "না", "তো"]);

/** "Guardko chup" / "that's all" ends the conversation -> quiet. */
export function isStopPhrase(transcript, name = DEFAULT_ASSISTANT_NAME) {
  const folded = foldText(transcript);
  if (!folded) return false;
  const { matched, command } = matchWakeWord(folded, name);
  const body = matched ? command : folded;
  return STOP_PHRASES.some((p) => {
    const f = foldText(p);
    if (body === f) return true;
    if (!body.startsWith(f + " ")) return false;
    const rest = body.slice(f.length + 1).split(" ");
    return rest.length <= 2 && rest.every((t) => STOP_FILLER.has(t));
  });
}

/**
 * Talking-mode state machine. States: off (no listening),
 * quiet (wake-word spotting only), talking (human-call loop).
 * Quiet is the resting state: conversation ends -> back to quiet,
 * never to a dead mic, until the user turns talking mode off.
 */
export class TalkingMode {
  constructor() { this.state = "off"; this.wakes = 0; }
  get quiet() { return this.state === "quiet"; }
  get talking() { return this.state === "talking"; }
  next(event) {
    const s = this.state;
    if (event === "disable") this.state = "off";
    else if (event === "enable" && s === "off") this.state = "quiet";
    else if (event === "wake" && s === "quiet") {
      this.state = "talking"; this.wakes++;
    } else if (event === "manual" && s === "quiet") this.state = "talking";
    else if ((event === "idle" || event === "stop-phrase" ||
              event === "call-ended") && s === "talking") {
      this.state = "quiet";
    }
    return this.state;
  }
}

export const FOLLOWUP_WINDOW_MS = 12_000;
const INTERRUPT_WORDS = new Set(["stop", "wait", "tham", "thamo", "chup", "থাম", "থামো", "চুপ", "দাঁড়াও", "শোনো"]);

/**
 * Directed vs background speech, by phase:
 * - quiet: only a directed wake name counts; side-talk ignored.
 * - listening: name-directed always counts; a plain follow-up counts
 *   only inside the follow-up window after Guardko's last reply
 *   (msSinceReply null = first turn after wake/manual tap). After
 *   the window, nearby conversation is background until the name.
 * - speaking (barge-in candidate): only name-directed speech or a
 *   short interrupt word counts; side-talk must not cut the reply.
 * Returns { directed, command, reason } — command has the wake name
 * stripped when present.
 */
export function classifyDirectedSpeech(transcript, name = DEFAULT_ASSISTANT_NAME,
  { phase = "listening", msSinceReply = null, followupMs = FOLLOWUP_WINDOW_MS } = {}) {
  const hit = matchWakeWord(transcript, name);
  const folded = foldText(transcript);
  if (hit.directed) {
    return { directed: true, command: hit.command || folded, reason: "wake-name" };
  }
  if (phase === "quiet") {
    return { directed: false, command: "", reason: hit.matched ? "side-talk-name" : "background" };
  }
  if (phase === "speaking") {
    const tokens = folded.split(" ").filter(Boolean);
    if (tokens.length <= 3 && tokens.some((t) => INTERRUPT_WORDS.has(t))) {
      return { directed: true, command: folded, reason: "interrupt" };
    }
    return { directed: false, command: "", reason: "side-talk-speaking" };
  }
  if (msSinceReply === null || msSinceReply <= followupMs) {
    return { directed: true, command: folded, reason: "followup" };
  }
  return { directed: false, command: "", reason: "background-after-window" };
}
