/** Shared HTTP helpers for the Brain Gateway (extracted Phase 1.7). */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EventBus } from "./eventBus.js";
import type { BrainState } from "./state.js";

export function sendJson(
  res: ServerResponse, status: number, body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendError(res: ServerResponse, status: number, error: string): void {
  sendJson(res, status, { error });
}

export async function readRawBody(req: IncomingMessage, maxBody: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBody) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJsonBody(
  req: IncomingMessage, maxBody: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  let raw: string;
  try {
    raw = await readRawBody(req, maxBody);
  } catch {
    return { ok: false, status: 413, error: "request body too large" };
  }
  if (raw.trim().length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }
}

/** SSE fallback for GET /v1/stream (auth already checked by caller). */
export function handleSse(
  req: IncomingMessage, res: ServerResponse,
  state: BrainState, bus: EventBus, streamClosers: Set<() => void>,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
    "x-content-type-options": "nosniff",
  });
  const send = (type: string, data: unknown): void => {
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send("character", state.characterState());
  const unsubscribe = bus.subscribe((msg) => send(msg.type, msg.data));
  const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 25_000);
  heartbeat.unref();
  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
    streamClosers.delete(cleanup);
  };
  streamClosers.add(cleanup);
  req.on("close", cleanup);
}
