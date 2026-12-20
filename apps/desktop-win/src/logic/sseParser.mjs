// Minimal SSE parser for Brain /v1/stream (fetch ReadableStream, Bearer header).
// Feed decoded text chunks; returns [{event, data}] with data JSON-parsed when possible.
export const MAX_SSE_BUFFER = 262_144; // 256KB runaway guard
export const MAX_SSE_DATA = 65_536;
const SEPARATORS = [["\r\n\r\n", 4], ["\n\n", 2], ["\r\r", 2]];
export class SseParser {
  constructor() { this.buf = ""; }
  feed(chunk) {
    this.buf += String(chunk ?? "");
    const out = [];
    for (;;) {
      // Earliest block separator wins, whatever its flavour.
      let idx = -1, sepLen = 0;
      for (const [sep, len] of SEPARATORS) {
        const i = this.buf.indexOf(sep);
        if (i >= 0 && (idx < 0 || i < idx)) { idx = i; sepLen = len; }
      }
      if (idx < 0) break;
      const block = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + sepLen);
      if (block.length > MAX_SSE_DATA) continue; // oversized block dropped
      const ev = parseBlock(block);
      if (ev) out.push(ev);
    }
    if (this.buf.length > MAX_SSE_BUFFER) this.buf = ""; // runaway guard
    return out;
  }
}
function parseBlock(block) {
  let event = "message"; const dataLines = [];
  let dataLen = 0;
  for (const line of block.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    const value = colon >= 0 ? line.slice(colon + 1).replace(/^ /, "") : "";
    if (field === "event") event = value.slice(0, 64);
    else if (field === "data") {
      dataLen += value.length;
      if (dataLen > MAX_SSE_DATA) return null;
      dataLines.push(value);
    }
  }
  if (!dataLines.length) return null;
  const raw = dataLines.join("\n");
  let data = raw;
  try { data = JSON.parse(raw); } catch { /* keep raw string */ }
  return { event, data };
}
