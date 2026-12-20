/**
 * In-process event bus (Phase 1.3). Publishers: event ingest, gate
 * decisions, character state changes, chat. Subscribers: WebSocket/SSE
 * stream clients. A throwing subscriber never breaks a publisher or
 * other subscribers.
 */
export interface BusMessage {
  readonly type: "event" | "character" | "chat" | "decision" | "vps_result";
  readonly data: unknown;
  readonly ts: string;
}

type Listener = (message: BusMessage) => void;

export class EventBus {
  readonly #listeners = new Set<Listener>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  publish(type: BusMessage["type"], data: unknown): void {
    const message: BusMessage = { type, data, ts: new Date(this.#now()).toISOString() };
    for (const listener of [...this.#listeners]) {
      try {
        listener(message);
      } catch {
        // Subscriber errors are isolated by design.
      }
    }
  }

  get subscriberCount(): number {
    return this.#listeners.size;
  }
}
