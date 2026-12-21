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
    this.levels = []; // recent piece loudness (room estimate)
    this.before = []; // pre-roll pieces
    this._sound = [];
    this.talking = false;
    this.rising = 0;
    this.count = 0; this.loud = 0; this.quiet = 0;
  }
  sound() { return Float32Array.from(this._sound); }
  /** Forget what is being said, but not the room. */
  forget() {
    this.talking = false; this.rising = 0;
    this.before = []; this._sound = [];
  }
  push(piece) {
    const level = loudness(piece);
    this.levels.push(level);
    if (this.levels.length > ROOM) this.levels.shift();
    const room = quietPart(this.levels);
    if (!this.talking) {
      this.before.push(piece);
      if (this.before.length > BEFORE + START) this.before.shift();
      // 2.2x room (Mikuda 3.0x): a far/quiet mic in a fan room
      // never reached 3x, so listening sat on "শুনছি…" and no
      // sentence ever began. A steady fan is still == room.
      const clear = level > Math.max(room * 2.2, room + 0.004);
      this.rising = clear ? this.rising + 1 : 0;
      if (this.rising < START) return null;
      this.talking = true;
      this._sound = this.before.flatMap((p) => [...p]);
      this.before = [];
      this.count = START; this.loud = START; this.quiet = 0;
      this.rising = 0;
      return "began";
    }
    this._sound.push(...piece);
    this.count += 1;
    // Once started, softer sound counts too: soft ends of words.
    const heard = level > Math.max(room * 1.5, room + 0.002);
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
  const needed = Math.max(room * 2.0, 0.004);
  return levels.filter((l) => l > needed).length >= KNOCK;
}

/** The part where somebody speaks, without quiet before/after.
 *  Trims the 200 ms pre-roll + 0.8 s tail before upload, so the
 *  Gemini call carries words, not room silence. */
export function trimSpoken(samples) {
  const levels = [];
  for (let i = 0; i < samples.length; i += PIECE_SAMPLES) {
    levels.push(loudness(samples.subarray(i, i + PIECE_SAMPLES)));
  }
  const needed = Math.max(quietPart(levels) * 1.8, 0.003);
  const first = levels.findIndex((l) => l > needed);
  if (first < 0) return samples;
  let last = levels.length - 1;
  while (last > first && levels[last] <= needed) last--;
  // Keep one piece of air each side so soft edges survive.
  const from = Math.max(0, first - 1) * PIECE_SAMPLES;
  const to = Math.min(samples.length, (last + 2) * PIECE_SAMPLES);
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
