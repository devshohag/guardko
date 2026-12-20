import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import {
  BrainState,
  createBrainGateway,
  FileAuditLog,
  InMemoryAuditLog,
  KellaGate,
} from "../dist/index.js";

const API_TOKEN = "test-api-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";

async function startGateway({ state, authRateLimit, now } = {}) {
  const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });
  const gateway = createBrainGateway({
    apiToken: API_TOKEN,
    gate,
    ...(state ? { state } : {}),
    ...(authRateLimit ? { authRateLimit } : {}),
    ...(now ? { now } : {}),
  });
  const port = await gateway.listen(0);
  return { gateway, base: `http://127.0.0.1:${port}`, port };
}

async function req(base, path, { method = "GET", token = API_TOKEN, body } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

const blockIp = (ip) => ({ tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip } });

describe("pending approvals: dedupe + cap", () => {
  test("50 identical executes -> 1 pending, same id, original expiry", async () => {
    const { gateway, base } = await startGateway();
    try {
      let first;
      for (let i = 0; i < 50; i++) {
        const r = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.9") });
        assert.equal(r.status, 202);
        if (!first) first = r.json.pending_approval;
        assert.equal(r.json.pending_approval.id, first.id);
        assert.equal(r.json.pending_approval.expires_at, first.expires_at);
        assert.equal(r.json.pending_deduplicated, i > 0);
      }
      const character = await req(base, "/v1/character/state");
      assert.equal(character.json.pending_approvals.length, 1);
      const distinct = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.10") });
      assert.notEqual(distinct.json.pending_approval.id, first.id);
    } finally { await gateway.close(); }
  });

  test("cap enforced: new distinct -> 429, duplicate still dedupes", async () => {
    const state = new BrainState({ maxPendingApprovals: 3 });
    const { gateway, base } = await startGateway({ state });
    try {
      for (const ip of ["185.199.108.21", "185.199.108.22", "185.199.108.23"]) {
        assert.equal((await req(base, "/v1/execute", { method: "POST", body: blockIp(ip) })).status, 202);
      }
      const over = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.24") });
      assert.equal(over.status, 429);
      assert.equal(over.json.pending_approval, null);
      const dup = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.21") });
      assert.equal(dup.status, 202);
      assert.equal(dup.json.pending_deduplicated, true);
      assert.equal((await req(base, "/v1/character/state")).json.pending_approvals.length, 3);
    } finally { await gateway.close(); }
  });
});

describe("persisted state load validation", () => {
  test("hostile state file: capped to newest, invalid entries dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-state-"));
    const path = join(dir, "state.json");
    const ts = "2026-12-20T00:00:00.000Z";
    const brief = [];
    const chat = [];
    for (let i = 0; i < 5000; i++) {
      brief.push({ severity: i % 2 ? "warn" : "critical", summary: `brief-${i}`, created_at: ts, evil: 1 });
      chat.push({ id: `id-${i}`, role: i % 2 ? "assistant" : "user", text: `msg-${i}`, ts, evil: 1 });
    }
    brief.push({ severity: "fatal", summary: "bad-severity", created_at: ts });
    brief.push({ severity: "warn", summary: 42, created_at: ts });
    brief.push({ severity: "warn", summary: "x".repeat(5000), created_at: ts });
    brief.push({ severity: "warn", summary: "bad-date", created_at: "yesterday" });
    chat.push({ id: "admin-1", role: "admin", text: "escalate", ts });
    chat.push({ id: 7, role: "user", text: "bad id type", ts });
    chat.push({ id: "big", role: "user", text: "x".repeat(5000), ts });
    writeFileSync(path, JSON.stringify({ offline_brief: brief, chat }));

    const state = new BrainState({ persistPath: path });
    const character = state.characterState();
    assert.equal(character.offline_brief.length, 200);
    assert.equal(character.offline_brief.at(-1).summary, "brief-4999");
    assert.ok(character.offline_brief.every((e) => ["info", "warn", "critical"].includes(e.severity)));
    assert.ok(character.offline_brief.every((e) => !("evil" in e)));
    const history = state.chatHistory(500);
    assert.equal(history.length, 500);
    assert.equal(history.at(-1).text, "msg-4999");
    assert.ok(history.every((m) => m.role === "user" || m.role === "assistant"));
    assert.ok(history.every((m) => typeof m.id === "string" && !("evil" in m)));
  });
});

describe("malformed approve id + persist failure", () => {
  test("malformed percent-encoding -> 400, not 500", async () => {
    const { gateway, base } = await startGateway();
    try {
      const r = await req(base, "/v1/approve/%E0%A4%A", { method: "POST", body: {} });
      assert.equal(r.status, 400);
    } finally { await gateway.close(); }
  });

  test("persist failure: mutation succeeds, persist_error surfaced, no duplicates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-persist-"));
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const state = new BrainState({ persistPath: join(blocker, "state.json") });
    const { gateway, base } = await startGateway({ state });
    try {
      // Phase 1.7: desktop online, so critical ingest adds no escalation brief.
      await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} });
      const ingest = await req(base, "/v1/events/ingest", {
        method: "POST",
        body: { source: "kella", severity: "critical", summary: "persist probe" },
      });
      assert.equal(ingest.status, 201);
      assert.match(ingest.json.persist_error, /persist failed/);
      assert.equal(ingest.json.character.offline_brief.length, 1);

      const ack = await req(base, "/v1/character/ack", { method: "POST", body: {} });
      assert.equal(ack.status, 200);
      assert.equal(ack.json.drained, 1);
      assert.match(ack.json.persist_error, /persist failed/);
      const ackRetry = await req(base, "/v1/character/ack", { method: "POST", body: {} });
      assert.equal(ackRetry.json.drained, 0);

      const chat = await req(base, "/v1/chat", { method: "POST", body: { message: "hello" } });
      assert.equal(chat.status, 201);
      assert.match(chat.json.persist_error, /persist failed/);
      assert.equal((await req(base, "/v1/chat")).json.messages.length, 2);
      assert.match(state.persistError(), /persist failed/);
    } finally { await gateway.close(); }
  });
});

describe("audit tail read", () => {
  test("readRecent on an empty (size 0) file returns []", () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-audit-empty-"));
    const path = join(dir, "audit.jsonl");
    writeFileSync(path, "");
    assert.deepEqual(new FileAuditLog(path).readRecent(), []);
  });

  test("readRecent reads only the tail chunk, newest entries kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-audit-"));
    const path = join(dir, "audit.jsonl");
    const lines = [];
    for (let i = 0; i < 2000; i++) {
      lines.push(JSON.stringify({
        ts: `2026-12-20T00:00:00.000Z`, tool_id: "vps.metrics", risk_tier: "SILENT",
        decision: "ALLOW", reason: `entry-${i}-${"x".repeat(120)}`,
        params_hash: null, param_keys: [],
      }));
    }
    writeFileSync(path, `${lines.join("\n")}\n`);
    const log = new FileAuditLog(path);
    const recent = log.readRecent(5, 4096);
    assert.equal(recent.length, 5);
    assert.match(recent.at(-1).reason, /^entry-1999-/);
    assert.match(recent[0].reason, /^entry-1995-/);
    assert.equal(log.readRecent(3).length, 3);
  });
});

function rawAuthStatus(port, authorization) {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      { host: "127.0.0.1", port, path: "/v1/tools", headers: { authorization } },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); },
    );
    r.on("error", reject);
    r.end();
  });
}

describe("auth rate limit + strict Bearer", () => {
  test("429 after failed-auth threshold incl. correct credential (no oracle); health exempt; window resets", async () => {
    let nowMs = Date.now();
    const { gateway, base } = await startGateway({
      authRateLimit: { maxFailures: 3, windowMs: 60_000 },
      now: () => nowMs,
    });
    try {
      for (let i = 0; i < 3; i++) {
        assert.equal((await req(base, "/v1/tools", { token: "wrong-token-wrong-token" })).status, 401);
      }
      assert.equal((await req(base, "/v1/tools", { token: "wrong-token-wrong-token" })).status, 429);
      // Correct credential from a limited IP also 429s: checking it
      // first would be a brute-force oracle past the failure budget.
      assert.equal((await req(base, "/v1/tools")).status, 429);
      assert.equal((await req(base, "/health", { token: null })).status, 200);
      nowMs += 60_001;
      assert.equal((await req(base, "/v1/tools")).status, 200);
    } finally { await gateway.close(); }
  });

  test("padded / non-canonical Bearer formats are 401", async () => {
    const { gateway, port } = await startGateway();
    try {
      assert.equal(await rawAuthStatus(port, `Bearer  ${API_TOKEN}`), 401);
      assert.equal(await rawAuthStatus(port, `Bearer\t${API_TOKEN}`), 401);
      assert.equal(await rawAuthStatus(port, `bearer ${API_TOKEN}`), 200); // scheme case-insensitive (RFC 7235)
      assert.equal(await rawAuthStatus(port, `Bearer ${API_TOKEN} extra`), 401);
      assert.equal(await rawAuthStatus(port, `Bearer ${API_TOKEN}`), 200);
    } finally { await gateway.close(); }
  });
});

// --- WebSocket framing -------------------------------------------------------

function maskedFrame(firstByte, payload) {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  let header;
  if (payload.length < 126) header = Buffer.from([firstByte, 0x80 | payload.length]);
  else header = Buffer.from([firstByte, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  return Buffer.concat([header, mask, masked]);
}

async function wsConnect(port) {
  const key = randomBytes(16).toString("base64");
  const socket = connect(port, "127.0.0.1");
  let data = Buffer.alloc(0);
  const waiters = [];
  socket.on("data", (chunk) => {
    data = Buffer.concat([data, chunk]);
    for (const w of [...waiters]) if (w.pred(data)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(data); }
  });
  const waitFor = (pred) => new Promise((resolve, reject) => {
    if (pred(data)) return resolve(data);
    const timer = setTimeout(() => reject(new Error(`ws wait timeout: ${data.toString("latin1")}`)), 5000);
    waiters.push({ pred, resolve: (d) => { clearTimeout(timer); resolve(d); } });
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(
    "GET /v1/stream HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
      `Authorization: Bearer ${API_TOKEN}\r\n\r\n`,
  );
  await waitFor((d) => d.includes("101 Switching Protocols") && d.includes('"type":"character"'));
  const closeCode = async () => {
    const buf = await waitFor((d) => {
      for (let i = 0; i + 3 < d.length; i++) if (d[i] === 0x88 && d[i + 1] === 0x02) return true;
      return false;
    });
    for (let i = 0; i + 3 < buf.length; i++) {
      if (buf[i] === 0x88 && buf[i + 1] === 0x02) return buf.readUInt16BE(i + 2);
    }
    throw new Error("no close frame");
  };
  return { socket, waitFor, closeCode };
}

describe("websocket strict framing", () => {
  test("masked ping -> pong; protocol violations -> close 1002", async () => {
    const { gateway, port } = await startGateway();
    try {
      // Masked ping is answered with pong (opcode 0xa).
      {
        const { socket, waitFor } = await wsConnect(port);
        socket.write(maskedFrame(0x89, Buffer.from("hi")));
        await waitFor((d) => d.includes(0x8a));
        socket.destroy();
      }
      const violations = [
        ["unmasked ping", Buffer.from([0x89, 0x02, 0x68, 0x69])],
        ["RSV1 set", maskedFrame(0xc1, Buffer.from("hi"))],
        ["invalid opcode 0x3", maskedFrame(0x83, Buffer.from("hi"))],
        ["control payload >125", maskedFrame(0x89, Buffer.alloc(126, 0x61))],
        ["fragmented control", maskedFrame(0x09, Buffer.from("hi"))],
        ["1-byte close payload", maskedFrame(0x88, Buffer.from([0x03]))],
      ];
      for (const [name, frame] of violations) {
        const { socket, closeCode } = await wsConnect(port);
        socket.write(frame);
        assert.equal(await closeCode(), 1002, name);
        socket.destroy();
      }
    } finally { await gateway.close(); }
  });
});

describe("concurrent approve + WS upgrade rate limit (Gemini minors)", () => {
  test("concurrent approve of same pending id -> one 200, one 404", async () => {
    const { gateway, base } = await startGateway();
    try {
      const pending = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.77") });
      assert.equal(pending.status, 202);
      const id = pending.json.pending_approval.id;
      const results = await Promise.all([
        req(base, `/v1/approve/${id}`, { method: "POST", body: {} }),
        req(base, `/v1/approve/${id}`, { method: "POST", body: {} }),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
      assert.equal(results.find((r) => r.status === 200).json.decision, "ALLOW");
    } finally { await gateway.close(); }
  });

  test("WS upgrade -> 429 after auth-failure limit, even with correct credential", async () => {
    const { gateway, base, port } = await startGateway({
      authRateLimit: { maxFailures: 2, windowMs: 60_000 },
    });
    try {
      for (let i = 0; i < 2; i++) {
        assert.equal((await req(base, "/v1/tools", { token: "wrong-token-wrong-token" })).status, 401);
      }
      const statusLine = await new Promise((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        let data = "";
        const timer = setTimeout(() => { socket.destroy(); reject(new Error(`ws upgrade timeout: ${data}`)); }, 5000);
        socket.on("data", (chunk) => {
          data += chunk.toString("latin1");
          if (data.includes("\r\n")) {
            clearTimeout(timer);
            socket.destroy();
            resolve(data.split("\r\n")[0]);
          }
        });
        socket.on("error", (err) => { clearTimeout(timer); reject(err); });
        socket.once("connect", () => {
          socket.write(
            "GET /v1/stream HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n` +
              `Authorization: Bearer ${API_TOKEN}\r\n\r\n`,
          );
        });
      });
      assert.match(statusLine, /^HTTP\/1\.1 429 /);
    } finally { await gateway.close(); }
  });
});
