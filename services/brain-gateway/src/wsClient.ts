/**
 * Minimal zero-dependency WebSocket client (RFC 6455) for the
 * Brain -> Gemini Live session. Exists because the API key must
 * travel in a header (x-goog-api-key), never in the URL/logs, and
 * Node's global WebSocket cannot set headers. Scope: text frames,
 * fragmentation reassembly, ping/pong, close; masked client
 * frames as the RFC requires. Server frames are capped.
 */
import { randomBytes, createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import type { Duplex } from "node:stream";

export interface WsClient {
  send(text: string): void;
  close(): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
}

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.from(payload.map((byte, i) => byte ^ (mask[i % 4] as number)));
  return Buffer.concat([header, mask, masked]);
}

export function connectWebSocketClient(
  urlText: string,
  options: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<WsClient> {
  const url = new URL(urlText);
  const secure = url.protocol === "wss:" || url.protocol === "https:";
  const key = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(key + WS_GUID).digest("base64");
  return new Promise((resolve, reject) => {
    const req = (secure ? httpsRequest : httpRequest)({
      protocol: secure ? "https:" : "http:",
      hostname: url.hostname,
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...options.headers,
      },
      timeout: options.timeoutMs ?? 15_000,
    });
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };
    req.on("timeout", () => fail(new Error("websocket connect timed out")));
    req.on("error", (error) => fail(error instanceof Error ? error : new Error("websocket connect failed")));
    req.on("response", (res) => {
      res.resume();
      fail(new Error(`websocket upgrade refused (HTTP ${res.statusCode ?? "?"})`));
    });
    req.on("upgrade", (res, socket: Duplex, head: Buffer) => {
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        return fail(new Error("websocket accept key mismatch"));
      }
      settled = true;
      resolve(wrapSocket(socket, head));
    });
    req.end();
  });
}

function wrapSocket(socket: Duplex, head: Buffer): WsClient {
  let closed = false;
  let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentOpcode = 0;
  const messageCbs: ((text: string) => void)[] = [];
  const closeCbs: ((code: number, reason: string) => void)[] = [];

  const emitClose = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    for (const cb of closeCbs) { try { cb(code, reason); } catch { /* noop */ } }
  };
  const client: WsClient = {
    send(text) {
      if (closed) return;
      try { socket.write(encodeClientFrame(0x1, Buffer.from(text, "utf8"))); }
      catch { client.close(); }
    },
    close() {
      if (closed) return;
      try {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(1000, 0);
        socket.write(encodeClientFrame(0x8, payload));
        socket.end();
      } catch { /* gone */ }
      emitClose(1000, "client close");
    },
    onMessage(cb) { messageCbs.push(cb); },
    onClose(cb) { closeCbs.push(cb); },
  };

  const deliver = (opcode: number, payload: Buffer): void => {
    if (opcode === 0x9) { // ping -> pong
      try { socket.write(encodeClientFrame(0xa, payload.subarray(0, 125))); }
      catch { client.close(); }
      return;
    }
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      try { socket.end(); } catch { /* gone */ }
      emitClose(code, reason.slice(0, 200));
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      const text = payload.toString("utf8");
      for (const cb of messageCbs) { try { cb(text); } catch { /* noop */ } }
    }
  };

  const parse = (): void => {
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0] as number;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = ((buffer[1] as number) & 0x80) !== 0;
      let payloadLen = (buffer[1] as number) & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset); offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset);
        if (big > BigInt(MAX_FRAME_BYTES)) return client.close();
        payloadLen = Number(big); offset += 8;
      }
      if (payloadLen > MAX_FRAME_BYTES) return client.close();
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const raw = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      const payload = mask
        ? Buffer.from(raw.map((byte, i) => byte ^ (mask[i % 4] as number)))
        : Buffer.from(raw);
      buffer = buffer.subarray(offset + maskLen + payloadLen);
      if (opcode === 0x0) { // continuation
        fragments.push(payload);
        if (fin) {
          deliver(fragmentOpcode, Buffer.concat(fragments));
          fragments = [];
        }
      } else if (!fin && (opcode === 0x1 || opcode === 0x2)) {
        fragmentOpcode = opcode;
        fragments = [payload];
      } else {
        deliver(opcode, payload);
      }
      if (closed) return;
    }
  };
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    if (buffer.length + chunk.length > MAX_FRAME_BYTES + 14) return client.close();
    buffer = Buffer.concat([buffer, chunk]);
    parse();
  });
  socket.on("error", () => emitClose(1006, "socket error"));
  socket.on("close", () => emitClose(1006, "socket closed"));
  if (buffer.length) parse();
  return client;
}
