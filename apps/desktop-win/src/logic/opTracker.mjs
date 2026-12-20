// Per-operation AbortController + generation tracking for emergency stop.
// Every in-flight Brain request (approve/dismiss/chat/ack) registers here so
// double-Esc can abort it immediately; generation checks stop late
// completions from mutating UI after a stop.
export class OperationTracker {
  constructor() {
    this.generation = 0;
    this.controllers = new Set();
    this.kinds = new Map(); // controller -> kind ("approve" | "chat" | ...)
  }
  /** Begin an operation. Returns {signal, generation, kind, done, isCurrent}. */
  begin(kind = "op") {
    const ctrl = new AbortController();
    const generation = this.generation;
    this.controllers.add(ctrl);
    this.kinds.set(ctrl, kind);
    return {
      kind,
      signal: ctrl.signal,
      generation,
      isCurrent: () => generation === this.generation && !ctrl.signal.aborted,
      done: () => { this.controllers.delete(ctrl); this.kinds.delete(ctrl); },
    };
  }
  get inFlight() { return this.controllers.size; }
  inFlightKinds() { return [...this.kinds.values()]; }
  has(kind) { return this.inFlightKinds().includes(kind); }
  /** Emergency stop: bump generation and abort everything in flight.
   *  Returns the kinds that were in flight (already-sent requests may
   *  still have reached the Brain — callers must say so honestly). */
  abortAll() {
    const kinds = this.inFlightKinds();
    this.generation++;
    for (const ctrl of this.controllers) ctrl.abort();
    this.controllers.clear();
    this.kinds.clear();
    return kinds;
  }
}
export function isAbortError(err) {
  return err?.name === "AbortError" || err?.code === 20;
}
