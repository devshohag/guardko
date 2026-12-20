import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { after, before, describe, test } from "node:test";
import {
  createBrainGateway,
  FileAuditLog,
  KellaGate,
  BrainState,
} from "../dist/index.js";

const API_TOKEN = "test-api-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";

let gateway;
let base;
let auditPath;
let nowMs;

before(async () => {
  nowMs = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "guardko-brain-"));
  auditPath = join(dir, "audit.jsonl");
  const auditLog = new FileAuditLog(auditPath);
  const gate = new KellaGate({ secret: SECRET, auditLog, now: () => nowMs });
  gateway = createBrainGateway({
    apiToken: API_TOKEN,
    gate,
    state: new BrainState({ now: () => nowMs, persistPath: join(dir, "state.json") }),
    readAudit: (limit) => auditLog.readRecent(limit),
  });
  const port = await gateway.listen(0);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await gateway.close();
});

async function req(path, { method = "GET", token = API_TOKEN, body, raw } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE etc. */ }
  return { status: res.status, json, text, headers: res.headers };
}

describe("auth + health", () => {
  test("health is public liveness only", async () => {
    const r = await req("/health", { token: null });
    assert.equal(r.status, 200);
    assert.equal(r.json.status, "ok");
    assert.equal(r.json.phase, "1.8");
    assert.equal(r.json.tool_count, 12);
  });

  test("every /v1 route rejects missing and wrong tokens", async () => {
    const routes = [
      ["GET", "/v1/tools"], ["POST", "/v1/execute"], ["POST", "/v1/approve/x"],
      ["POST", "/v1/events/ingest"], ["GET", "/v1/character/state"],
      ["POST", "/v1/character/ack"], ["GET", "/v1/chat"], ["POST", "/v1/chat"],
      ["GET", "/v1/audit"], ["GET", "/v1/stream"],
    ];
    for (const [method, path] of routes) {
      for (const token of [null, "wrong-token-wrong-token-wrong"]) {
        const r = await req(path, { method, token, body: method === "POST" ? {} : undefined });
        assert.equal(r.status, 401, `${method} ${path} token=${token}`);
        assert.ok(!r.text.includes(API_TOKEN));
      }
    }
  });

  test("unknown route 404, wrong method 405, security headers", async () => {
    assert.equal((await req("/v1/nope")).status, 404);
    assert.equal((await req("/v1/tools", { method: "DELETE" })).status, 405);
    const r = await req("/v1/tools");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.json.tools.length, 12);
  });
});

describe("execute + approve flow", () => {
  test("SILENT and LOGGED execute via mock", async () => {
    const silent = await req("/v1/execute", {
      method: "POST",
      body: { tool_id: "vps.metrics", risk_tier: "SILENT", params: {} },
    });
    assert.equal(silent.status, 200);
    assert.equal(silent.json.decision, "ALLOW");
    assert.equal(silent.json.result.mock, true);

    const logged = await req("/v1/execute", {
      method: "POST",
      body: { tool_id: "wp.clear_cache", risk_tier: "LOGGED", params: { site_id: "shop1" } },
    });
    assert.equal(logged.status, 200);
    assert.equal(logged.json.decision, "ALLOW");
  });

  test("dangerous and downgraded actions are DENY 403", async () => {
    const dangerous = await req("/v1/execute", {
      method: "POST",
      body: { tool_id: "vps.tail_service_logs", risk_tier: "SILENT", params: { service: "nginx; rm -rf /" } },
    });
    assert.equal(dangerous.status, 403);
    assert.equal(dangerous.json.decision, "DENY");

    const downgrade = await req("/v1/execute", {
      method: "POST",
      body: { tool_id: "kella.block_ip", risk_tier: "SILENT", params: { ip: "1.2.3.4" } },
    });
    assert.equal(downgrade.status, 403);
  });

  test("CONFIRMED -> 202 pending -> approve executes once -> replay denied", async () => {
    const pending = await req("/v1/execute", {
      method: "POST",
      body: { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.7" } },
    });
    assert.equal(pending.status, 202);
    assert.equal(pending.json.decision, "NEEDS_APPROVAL");
    const id = pending.json.pending_approval.id;
    assert.ok(id);

    const character = await req("/v1/character/state");
    assert.equal(character.json.mood, "asking");
    assert.ok(character.json.pending_approvals.some((p) => p.id === id));

    const approved = await req(`/v1/approve/${id}`, { method: "POST", body: {} });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.decision, "ALLOW");
    assert.equal(approved.json.result.mock, true);
    assert.ok(!approved.text.includes("approval_token"));

    const replay = await req(`/v1/approve/${id}`, { method: "POST", body: {} });
    assert.equal(replay.status, 404);

    const unknown = await req("/v1/approve/does-not-exist", { method: "POST", body: {} });
    assert.equal(unknown.status, 404);
  });

  test("expired pending approval is 410 and does not execute", async () => {
    // Phase 1.7: desktop online, so no mobile escalation/extension.
    await req("/v1/desktop/heartbeat", { method: "POST", body: {} });
    const pending = await req("/v1/execute", {
      method: "POST",
      body: { tool_id: "mailmon.pause_sending", risk_tier: "CONFIRMED", params: { domain: "example.com" } },
    });
    assert.equal(pending.status, 202);
    const id = pending.json.pending_approval.id;
    nowMs += 61_000;
    try {
      const expired = await req(`/v1/approve/${id}`, { method: "POST", body: {} });
      assert.equal(expired.status, 410);
    } finally {
      nowMs -= 61_000;
    }
  });
});

describe("events, character, brief", () => {
  test("critical event -> mood alert + brief queued; ack drains", async () => {
    const r = await req("/v1/events/ingest", {
      method: "POST",
      body: { source: "kella", severity: "critical", summary: "SSH brute force spike" },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.brief_queued, true);
    assert.equal(r.json.character.mood, "alert");
    assert.ok(r.json.character.offline_brief.some((e) => e.summary.includes("brute force")));

    const ack = await req("/v1/character/ack", { method: "POST", body: {} });
    assert.equal(ack.status, 200);
    assert.ok(ack.json.drained >= 1);
    assert.equal(ack.json.character.offline_brief.length, 0);
    assert.notEqual(ack.json.character.mood, "alert");
  });

  test("warn queues brief, info does not; invalid event 400", async () => {
    const warn = await req("/v1/events/ingest", {
      method: "POST",
      body: { source: "mailmon", severity: "warn", summary: "Queue growing" },
    });
    assert.equal(warn.json.brief_queued, true);
    const info = await req("/v1/events/ingest", {
      method: "POST",
      body: { source: "vps", severity: "info", summary: "Metrics nominal" },
    });
    assert.equal(info.json.brief_queued, false);
    const bad = await req("/v1/events/ingest", {
      method: "POST",
      body: { source: "x", severity: "fatal", summary: "nope" },
    });
    assert.equal(bad.status, 400);
    await req("/v1/character/ack", { method: "POST", body: {} });
  });
});

describe("chat + audit + body guards", () => {
  test("chat roundtrip and history", async () => {
    const r = await req("/v1/chat", { method: "POST", body: { message: "status?" } });
    assert.equal(r.status, 201);
    assert.equal(r.json.message.text, "status?");
    assert.match(r.json.reply.text, /GEMINI_API_KEY/);
    const history = await req("/v1/chat");
    assert.ok(history.json.messages.length >= 2);
    assert.equal((await req("/v1/chat", { method: "POST", body: { message: "  " } })).status, 400);
  });

  test("audit endpoint returns redacted entries, no secrets", async () => {
    const r = await req("/v1/audit?limit=50");
    assert.equal(r.status, 200);
    assert.ok(r.json.entries.length > 0);
    assert.ok(!r.text.includes(SECRET));
    assert.ok(!r.text.includes(API_TOKEN));
    const file = readFileSync(auditPath, "utf8");
    assert.ok(!file.includes(SECRET));
  });

  test("malformed JSON 400, oversized body 413", async () => {
    const bad = await req("/v1/execute", { method: "POST", raw: "{not json" });
    assert.equal(bad.status, 400);
    const big = await req("/v1/chat", { method: "POST", raw: JSON.stringify({ message: "x".repeat(100_000) }) });
    assert.equal(big.status, 413);
  });
});

describe("stream", () => {
  test("SSE stream receives character + event", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/v1/stream`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const readUntil = async (needle) => {
      const deadline = Date.now() + 5000;
      while (!received.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      assert.ok(received.includes(needle), `stream missing ${needle}: ${received}`);
    };
    await readUntil("event: character");
    await req("/v1/events/ingest", {
      method: "POST",
      body: { source: "vps", severity: "info", summary: "stream-probe-event" },
    });
    await readUntil("stream-probe-event");
    controller.abort();
  });

  test("WebSocket upgrade streams frames; unauthenticated upgrade rejected", async () => {
    const port = Number(new URL(base).port);
    const handshake = (token) =>
      new Promise((resolve, reject) => {
        const key = randomBytes(16).toString("base64");
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(
            "GET /v1/stream HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
              (token ? `Authorization: Bearer ${token}\r\n` : "") +
              "\r\n",
          );
        });
        let data = Buffer.alloc(0);
        socket.on("data", (chunk) => {
          data = Buffer.concat([data, chunk]);
          if (data.includes("\r\n\r\n") && (data.includes("character") || data.includes("401"))) {
            resolve({ socket, data: data.toString("utf8"), key });
          }
        });
        socket.on("error", reject);
        setTimeout(() => reject(new Error(`ws timeout: ${data.toString("utf8")}`)), 5000);
      });

    const unauth = await handshake(null);
    assert.match(unauth.data, /401/);
    unauth.socket.destroy();

    const { socket, data, key } = await handshake(API_TOKEN);
    assert.match(data, /101 Switching Protocols/);
    const expectedAccept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    assert.ok(data.includes(expectedAccept));
    assert.ok(data.includes('"type":"character"'));
    socket.destroy();
  });
});
