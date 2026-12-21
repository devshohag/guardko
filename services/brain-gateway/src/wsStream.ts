/**
 * Minimal zero-dependency WebSocket server stream (Phase 1.3).
 *
 * Default scope: server -> client text frames (character state +
 * events), plus ping/pong and close handling. Client data messages
 * are ignored unless an onMessage handler is supplied (realtime
 * voice /v1/realtime), fragmentation is reassembled for that path,
 * and oversized client frames close
 * the connection. Client framing is strict RFC 6455: unmasked frames,
 * RSV bits, unknown opcodes, fragmented/oversized (>125 byte) control
 * frames, and 1-byte close payloads are protocol errors -> close 1002.
 * That keeps the hand-rolled protocol surface small
 * and auditable; if bidirectional WS messaging is ever needed, swap
 * this module for the `ws` package behind the same interface.
 *
 * Auth is checked by the HTTP layer BEFORE upgrade (Bearer header;
 * no query-string tokens, which leak into logs).
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_CLIENT_FRAME_BYTES = 64 * 1024;
/** Largest legal buffered frame: max payload + 2-byte header + 8-byte
 * extended length + 4-byte mask. Anything beyond that is oversize. */
const MAX_CLIENT_BUFFER_BYTES = MAX_CLIENT_FRAME_BYTES + 14;

export interface WsConnection {
  send(text: string): void;
  close(code?: number): void;
  readonly closed: boolean;
}

export function isWebSocketUpgrade(req: IncomingMessage): boolean {
  const upgrade = req.headers.upgrade;
  const key = req.headers["sec-websocket-key"];
  return (
    typeof upgrade === "string" &&
    upgrade.toLowerCase() === "websocket" &&
    typeof key === "string" &&
    key.length > 0
  );
}

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65_536) {
    header = Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeControlFrame(opcode: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

const VALID_OPCODES: ReadonlySet<number> = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa]);
export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_PROTOCOL_ERROR = 1002;

/** Complete the handshake and return a send/close handle. */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  onClose: () => void,
  options: {
    onMessage?: (text: string) => void;
    /** Subprotocol to echo (realtime auth rides Sec-WebSocket-Protocol). */
    protocol?: string;
  } = {},
): WsConnection {
  const key = req.headers["sec-websocket-key"] as string;
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      (options.protocol
        ? `Sec-WebSocket-Protocol: ${options.protocol}\r\n` : "") +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  let closed = false;
  let buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];

  const connection: WsConnection = {
    get closed() {
      return closed;
    },
    send(text: string) {
      if (closed) return;
      try {
        socket.write(encodeTextFrame(text));
      } catch {
        connection.close();
      }
    },
    close(code = WS_CLOSE_NORMAL) {
      if (closed) return;
      closed = true;
      buffer = Buffer.alloc(0);
      try {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        socket.write(encodeControlFrame(0x8, payload));
        socket.end();
      } catch {
        // Socket already gone.
      }
      onClose();
    },
  };

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    // Cap BEFORE concat so a hostile chunk cannot force a huge alloc;
    // a legal frame never exceeds MAX_CLIENT_BUFFER_BYTES buffered.
    if (buffer.length + chunk.length > MAX_CLIENT_BUFFER_BYTES) {
      buffer = Buffer.alloc(0);
      return connection.close(WS_CLOSE_PROTOCOL_ERROR);
    }
    buffer = Buffer.concat([buffer, chunk]);
    // Parse complete client frames; only ping/close matter to us.
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0] as number;
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = ((buffer[1] as number) & 0x80) !== 0;
      // RFC 6455: clients MUST mask; RSV bits need an extension we
      // never negotiated; unknown opcodes are protocol errors.
      if (!masked || rsv !== 0 || !VALID_OPCODES.has(opcode)) {
        return connection.close(WS_CLOSE_PROTOCOL_ERROR);
      }
      const isControl = opcode >= 0x8;
      if (isControl && !fin) return connection.close(WS_CLOSE_PROTOCOL_ERROR);
      let payloadLen = (buffer[1] as number) & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset);
        if (big > BigInt(MAX_CLIENT_FRAME_BYTES)) return connection.close(WS_CLOSE_PROTOCOL_ERROR);
        payloadLen = Number(big);
        offset += 8;
      }
      if (payloadLen > MAX_CLIENT_FRAME_BYTES) return connection.close(WS_CLOSE_PROTOCOL_ERROR);
      // Control frames carry at most 125 bytes, never extended lengths.
      if (isControl && payloadLen > 125) return connection.close(WS_CLOSE_PROTOCOL_ERROR);
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const raw = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      const payload = mask
        ? Buffer.from(raw.map((byte, i) => byte ^ (mask[i % 4] as number)))
        : Buffer.from(raw);
      buffer = buffer.subarray(offset + maskLen + payloadLen);
      if (opcode === 0x8) {
        // Close payload is empty or starts with a 2-byte code; 1 byte is invalid.
        if (payload.length === 1) return connection.close(WS_CLOSE_PROTOCOL_ERROR);
        return connection.close();
      }
      if (opcode === 0x9) {
        // ping -> pong with same payload (control payloads are <=125).
        try {
          socket.write(encodeControlFrame(0xa, payload.subarray(0, 125)));
        } catch {
          return connection.close();
        }
      }
      if ((opcode === 0x1 || opcode === 0x2 || opcode === 0x0) &&
          options.onMessage) {
        if (!fin) { fragments.push(payload); continue; }
        const full = fragments.length
          ? Buffer.concat([...fragments, payload]) : payload;
        fragments = [];
        if (full.length > MAX_CLIENT_FRAME_BYTES) {
          return connection.close(WS_CLOSE_PROTOCOL_ERROR);
        }
        try { options.onMessage(full.toString("utf8")); }
        catch { /* handler errors must not kill the socket */ }
      }
      // text/binary/pong from client without a handler: ignored.
    }
  });
  socket.on("error", () => connection.close());
  socket.on("close", () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });
  return connection;
}
