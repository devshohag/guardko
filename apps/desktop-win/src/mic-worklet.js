// Mic capture worklet (Mikuda pattern: continuous pieces, never
// block the sound device — if the main thread is slow, pieces
// queue briefly in the port, they never stall the device).
// Accumulates render quanta into ~1024-frame chunks and posts
// copies to the main thread, which resamples to 16 kHz mono and
// cuts exact 20 ms pieces for the speech splitter.
class GuardkoMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = [];
    this.len = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch?.length) {
      this.buf.push(Float32Array.from(ch));
      this.len += ch.length;
      if (this.len >= 1024) {
        const out = new Float32Array(this.len);
        let at = 0;
        for (const part of this.buf) { out.set(part, at); at += part.length; }
        this.buf = []; this.len = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("guardko-mic", GuardkoMic);
