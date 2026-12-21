// Mic capture, Mikuda pattern (ferdousmikdad/Mikuda, MIT — pattern
// and splitter constants adapted, see NOTICE in repo root):
//   16,000 samples/sec, one channel, pieces of 20 ms.
//   Learn the room loudness slowly (a fan is not speech), start
//   after ~40 ms clearly louder than the room, keep the 200 ms
//   before the start (soft "h" survives), accept quieter sound
//   once started (soft word endings), pause at 0.2 s quiet,
//   end after 0.8 s quiet, drop knocks (<160 ms real sound),
//   never more than 15 s at once. Silence is never sent to STT
//   (it invents words for silence). Sound becomes a plain WAV
//   (16-bit, mono) in memory; Guardko sends it to the Brain,
//   which transcribes with the user's Gemini API key — no local
//   Whisper model, zero PC load, no browser-login decision path.

export const MIC_SAMPLE_RATE = 16_000;
export const PIECE_MS = 20;
export const PIECE_SAMPLES = (MIC_SAMPLE_RATE * PIECE_MS) / 1000; // 320

// Splitter constants, counted in 20 ms pieces (Mikuda split.rs).
const START = 2; // 40 ms clearly louder than the room
const BEFORE = 10; // 200 ms kept from before the start
const PAUSE = 10; // 0.2 s quiet: sentence may be over
const END = 40; // 0.8 s quiet: it is over (0.5 s cuts breaths)
const KNOCK = 8; // <160 ms real sound is a knock, drop it
const LONGEST = 750; // 15 s at once, nobody talks forever
const ROOM = 250; // 5 s of past loudness says how loud the room is

/** How loud a piece is, 0..1 (RMS). */
export function loudness(piece) {
  if (!piece?.length) return 0;
  let sum = 0;
  for (const s of piece) sum += s * s;
  return Math.sqrt(sum / piece.length);
}

/** The quiet part of some loudness values: speech has gaps,
 *  a fan has none — so the room level is a low percentile,
 *  not the average. */
export function quietPart(levels) {
  const list = [...levels];
  if (!list.length) return 0;
  list.sort((a, b) => a - b);
  return list[Math.floor(list.length / 7)];
}

/**
 * Speech splitter judged by loudness alone.
 * push(piece20ms) -> "began" | "pause" | "goes-on" | "end" |
 * "nothing" | null. On "end", sound() holds the sentence
 * (with 200 ms pre-roll) until the next one begins.
 */
export class SpeechSplitter {
  constructor() {
    this.levels = Array(25).fill(0.0015); // room estimate, seeded quiet-room
    this.before = []; // pre-roll pieces
    this._sound = [];
    this._recent = []; // last LONGEST pieces, whatever happened
    this.talking = false;
    this.rising = 0;
    this.count = 0; this.loud = 0; this.quiet = 0;
  }
  sound() { return Float32Array.from(this._sound); }
  /** Everything heard lately (watchdog rescue: speech that never
   *  began a sentence must still reach transcription, not vanish
   *  behind "শুনছি…"). */
  recentSound() { return Float32Array.from(this._recent.flatMap((p) => [...p])); }
  /** Forget what is being said, but not the room. */
  forget() {
    this.talking = false; this.rising = 0; this._steady = 0; this._lastLevel = 0;
    this.before = []; this._sound = []; this._recent = [];
  }
  push(piece) {
    const level = loudness(piece);
    this._recent.push(piece);
    if (this._recent.length > LONGEST) this._recent.shift();
    const room = quietPart(this.levels);
    if (!this.talking) {
      this.before.push(piece);
      if (this.before.length > BEFORE + START) this.before.shift();
      // 1.7x room (Mikuda 3.0x raw mic; WebView dynamics are
      // compressed, soft Bangla in a fan room is ~1.8x room) with
      // an absolute floor so a cold splitter still begins.
      // Live bug (Mouse 2026-12-21): a fresh splitter per turn +
      // speaking immediately poisoned the room estimate with the
      // speech itself (room = percentile of speech), the 2.2x
      // threshold was never reached, no sentence ever began and
      // the drawer sat on "শুনছি…" with no transcript. So clear
      // pieces are never learned as room, and one splitter (one
      // pair of ears, Mikuda-style) is reused across turns.
      const clear = level > Math.max(room * 1.7, room + 0.004, 0.011);
      if (!clear) {
        this.levels.push(level);
        if (this.levels.length > ROOM) this.levels.shift();
      }
      this.rising = clear ? this.rising + 1 : 0;
      if (this.rising < START) return null;
      this.talking = true;
      this.roomAtBegin = room; // heard threshold frozen for this sentence
      this._sound = this.before.flatMap((p) => [...p]);
      this.before = [];
      this.count = START; this.loud = START; this.quiet = 0;
      this.rising = 0;
      return "began";
    }
    this._sound.push(...piece);
    this.count += 1;
    // Perfectly steady sound for 1.5 s is a fan/hum, not speech
    // (speech has syllable gaps): drop it and learn it as room,
    // else a cold loud fan becomes a 15 s "sentence" every start.
    this._steady = this._lastLevel && level > this._lastLevel * 0.8 &&
      level < this._lastLevel * 1.25 ? (this._steady ?? 0) + 1 : 0;
    this._lastLevel = level;
    if (this._steady >= 75) {
      this.talking = false; this._steady = 0;
      this.levels = Array(50).fill(level);
      this.before = [];
      return "nothing";
    }
    // Once started, softer sound counts too: soft ends of words.
    // Threshold uses the room at begin: learning room from the
    // speech itself would raise it until the sentence "ends" as
    // a knock mid-word (cold-start bug). Levels still learn for
    // the next sentence (a cold loud fan becomes the room).
    const heardRoom = this.roomAtBegin ?? room;
    const heard = level > Math.max(heardRoom * 1.4, heardRoom + 0.002);
    this.levels.push(level);
    if (this.levels.length > ROOM) this.levels.shift();
    const paused = this.quiet >= PAUSE;
    if (heard) { this.loud += 1; this.quiet = 0; }
    else this.quiet += 1;
    if (this.count >= LONGEST || this.quiet >= END) {
      this.talking = false;
      return this.loud < KNOCK ? "nothing" : "end";
    }
    if (this.loud < KNOCK) return null;
    if (heard && paused) return "goes-on";
    if (this.quiet === PAUSE) return "pause";
    return null;
  }
}

/** Whether somebody spoke in this recording. Silence must not
 *  go to STT, which makes up words for it. */
export function hasSpeech(samples) {
  const levels = [];
  for (let i = 0; i < samples.length; i += PIECE_SAMPLES) {
    levels.push(loudness(samples.subarray(i, i + PIECE_SAMPLES)));
  }
  const room = quietPart(levels);
  const needed = Math.max(room * 1.8, 0.003);
  return levels.filter((l) => l > needed).length >= 6;
}

/** The part where somebody speaks, without quiet before/after.
 *  Trims the 200 ms pre-roll + 0.8 s tail before upload, so the
 *  Gemini call carries words, not room silence. */
export function trimSpoken(samples) {
  const levels = [];
  for (let i = 0; i < samples.length; i += PIECE_SAMPLES) {
    levels.push(loudness(samples.subarray(i, i + PIECE_SAMPLES)));
  }
  const needed = Math.max(quietPart(levels) * 1.6, 0.0025);
  const first = levels.findIndex((l) => l > needed);
  if (first < 0) return samples;
  let last = levels.length - 1;
  while (last > first && levels[last] <= needed) last--;
  // Keep 60ms of air each side so soft Bangla edges survive trim.
  const from = Math.max(0, first - 3) * PIECE_SAMPLES;
  const to = Math.min(samples.length, (last + 4) * PIECE_SAMPLES);
  return samples.subarray(from, to);
}

/** Stateful resampler: device rate (44.1/48 kHz…) -> 16 kHz mono,
 *  linear interpolation with carry across chunks. */
export class Resampler16k {
  constructor(fromRate) {
    this.fromRate = fromRate || MIC_SAMPLE_RATE;
    this.carry = []; // un-consumed input samples
    this.pos = 0; // fractional read position into carry
  }
  push(samples) {
    if (this.fromRate === MIC_SAMPLE_RATE) return Float32Array.from(samples);
    const input = [...this.carry, ...samples];
    const step = this.fromRate / MIC_SAMPLE_RATE;
    const out = [];
    let p = this.pos;
    while (p + 1 < input.length) {
      const i = Math.floor(p), frac = p - i;
      out.push(input[i] * (1 - frac) + input[i + 1] * frac);
      p += step;
    }
    const consumed = Math.floor(p);
    this.carry = input.slice(consumed);
    this.pos = p - consumed;
    return Float32Array.from(out);
  }
}

/** Accumulate 16 kHz samples, emit exact 20 ms pieces. */
export class PieceBuffer {
  constructor() { this.pending = []; }
  push(samples) {
    const pieces = [];
    let all = [...this.pending, ...samples];
    while (all.length >= PIECE_SAMPLES) {
      pieces.push(Float32Array.from(all.slice(0, PIECE_SAMPLES)));
      all = all.slice(PIECE_SAMPLES);
    }
    this.pending = all;
    return pieces;
  }
}

/** Plain WAV in memory: 16-bit, one channel (Mikuda -> Whisper;
 *  Guardko -> Brain/Gemini). Returns Uint8Array. */
export function encodeWav16(samples, sampleRate = MIC_SAMPLE_RATE) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  ascii(0, "RIFF"); view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVEfmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, "data"); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return bytes;
}
