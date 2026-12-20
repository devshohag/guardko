// Double-Esc detector: two presses within windowMs = emergency stop.
// A single press is reported separately (close drawer).
export class DoubleEscDetector {
  constructor(windowMs = 450) { this.windowMs = windowMs; this.last = -Infinity; }
  /** Returns "double" | "single". now = monotonic ms. */
  press(now) {
    const isDouble = now - this.last <= this.windowMs;
    this.last = isDouble ? -Infinity : now;
    return isDouble ? "double" : "single";
  }
  reset() { this.last = -Infinity; }
}
