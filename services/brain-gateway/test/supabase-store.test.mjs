import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BrainState,
  CompositeAuditLog,
  InMemoryAuditLog,
  KellaGate,
  SupabaseStore,
  gatewayFromEnv,
  supabaseFromEnv,
  validateSupabaseUrl,
} from "../dist/index.js";

const KEY = "service-role-key-0123456789abcdef";
const URL_OK = "https://abcdefgh.supabase.co";
const SECRET = "approval-secret-0123456789abcdef";

function jsonResponse(body, status = 201) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Recording fetch stub; handler(url, init) returns a Response. */
function stubFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, fetchImpl };
}

function makeStore(handler) {
  const { calls, fetchImpl } = stubFetch(handler);
  return { calls, store: new SupabaseStore({ url: URL_OK, serviceRoleKey: KEY, fetchImpl }) };
}

const auditEntry = {
  ts: "2026-12-20T00:00:00.000Z",
  tool_id: "kella.block_ip",
  risk_tier: "CONFIRMED",
  decision: "ALLOW",
  reason: "CONFIRMED action allowed",
  params_hash: "a".repeat(64),
  param_keys: ["ip"],
};

test("supabase inserts audit/brief/chat with key headers only, no secrets in rows", async () => {
  const { calls, store } = makeStore(() => jsonResponse(undefined));
  await store.append({ ...auditEntry, reason: `leak ${KEY} bearer abcdefghijklmnop` });
  await store.insertBrief(
    { severity: "critical", summary: "disk full", created_at: auditEntry.ts }, "vps-agent");
  await store.insertChat({
    id: "11111111-1111-4111-8111-111111111111", role: "user",
    text: "server obostha ki?", ts: auditEntry.ts,
  });
  await store.markBriefRead();
  assert.equal(calls.length, 4);
  assert.match(calls[0].url, /\/rest\/v1\/guardko_audit_logs$/);
  assert.match(calls[1].url, /guardko_catchup_brief$/);
  assert.match(calls[2].url, /guardko_chat_messages$/);
  assert.match(calls[3].url, /guardko_catchup_brief\?read=eq\.false$/);
  assert.equal(calls[3].init.method, "PATCH");
  for (const call of calls) {
    assert.equal(call.init.headers.apikey, KEY);
    assert.equal(call.init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(call.init.redirect, "error");
    assert.ok(!call.url.includes(KEY), "key never in URL");
  }
  const auditRow = JSON.parse(calls[0].init.body);
  assert.equal(auditRow.params_hash, "a".repeat(64));
  assert.deepEqual(auditRow.param_keys, ["ip"]);
  assert.ok(!auditRow.reason.includes(KEY), "service key redacted from reason");
  assert.ok(!("params" in auditRow) && !("approval_token" in auditRow));
  const briefRow = JSON.parse(calls[1].init.body);
  assert.deepEqual(
    { severity: briefRow.severity, source: briefRow.source, read: briefRow.read },
    { severity: "critical", source: "vps-agent", read: false });
});

test("supabase reads map rows oldest-first and drop invalid rows", async () => {
  const { store } = makeStore((url) => {
    if (url.includes("guardko_audit_logs")) {
      return jsonResponse([
        { ...auditEntry, ts: "2026-12-20T01:00:00.000Z" },
        { ts: "x", decision: "MAYBE", reason: "bad" },
        auditEntry,
      ], 200);
    }
    if (url.includes("guardko_catchup_brief")) {
      return jsonResponse([
        { ts: "2026-12-20T01:00:00.000Z", severity: "warn", summary: "newer" },
        { ts: auditEntry.ts, severity: "critical", summary: "older" },
      ], 200);
    }
    return jsonResponse([
      { id: "b", ts: "2026-12-20T01:00:00.000Z", role: "assistant", text: "reply" },
      { id: "a", ts: auditEntry.ts, role: "user", text: "hi" },
      { id: "c", ts: auditEntry.ts, role: "system", text: "spoof" },
    ], 200);
  });
  const audit = await store.readAudit(50);
  assert.equal(audit.length, 2);
  assert.equal(audit[0].ts, auditEntry.ts);
  const brief = await store.readBrief();
  assert.deepEqual(brief.map((e) => e.summary), ["older", "newer"]);
  const chat = await store.readChat();
  assert.deepEqual(chat.map((m) => m.id), ["a", "b"]);
});

test("supabase URL validation: https public host only", () => {
  assert.equal(validateSupabaseUrl(URL_OK), URL_OK);
  for (const bad of [
    "http://abcdefgh.supabase.co",
    "https://127.0.0.1:54321",
    "https://10.0.0.5",
    "https://192.168.1.10",
    "https://169.254.169.254",
    "https://localhost:54321",
    "https://db.internal",
    "https://user:pass@abcdefgh.supabase.co",
    "https://abcdefgh.supabase.co/rest/v1",
    "not-a-url",
  ]) {
    assert.throws(() => validateSupabaseUrl(bad), undefined, bad);
  }
  assert.throws(
    () => new SupabaseStore({ url: URL_OK, serviceRoleKey: "short" }), /at least 20/);
});

test("supabaseFromEnv: unset = local only, partial fails fast", () => {
  assert.equal(supabaseFromEnv({}), undefined);
  assert.equal(supabaseFromEnv({ SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" }), undefined);
  assert.throws(() => supabaseFromEnv({ SUPABASE_URL: URL_OK }), /must be set together/);
  assert.throws(() => supabaseFromEnv({ SUPABASE_SERVICE_ROLE_KEY: KEY }), /must be set together/);
  assert.ok(supabaseFromEnv({ SUPABASE_URL: URL_OK, SUPABASE_SERVICE_ROLE_KEY: KEY }));
});

test("supabase HTTP failure is redacted and rejects", async () => {
  const { store } = makeStore(() =>
    jsonResponse({ message: `bad key ${KEY}` }, 401));
  await assert.rejects(
    () => store.append(auditEntry),
    (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
});

test("gate fails closed when Supabase audit write fails (LOGGED + CONFIRMED)", async () => {
  const failing = makeStore(() => jsonResponse({ message: "down" }, 503)).store;
  const local = new InMemoryAuditLog();
  const gate = new KellaGate({
    secret: SECRET,
    auditLog: new CompositeAuditLog([local, failing]),
  });
  let executed = 0;
  const logged = await gate.execute(
    { tool_id: "wp.clear_cache", risk_tier: "LOGGED", params: { site_id: "site-1" } },
    () => { executed++; return "ok"; });
  assert.equal(logged.decision, "DENY");
  assert.match(logged.reason, /fail-closed/);
  assert.equal(executed, 0);
  // Token issuance also fails closed via the async path; sync path refuses.
  const blockIp = { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.9" } };
  const issued = await gate.requestApprovalAsync(blockIp);
  assert.equal(issued.ok, false);
  assert.equal(issued.approval_token, undefined);
  assert.equal(gate.requestApproval(blockIp).ok, false);
  // Local sink still received the entries (attempted first, in order).
  assert.ok(local.entries().length >= 2);
});

test("gate executes through composite audit when Supabase write succeeds", async () => {
  const { calls, store } = makeStore(() => jsonResponse(undefined));
  const gate = new KellaGate({
    secret: SECRET,
    auditLog: new CompositeAuditLog([new InMemoryAuditLog(), store]),
  });
  const blockIp = { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.9" } };
  const issued = await gate.requestApprovalAsync(blockIp);
  assert.equal(issued.ok, true);
  let executed = 0;
  const result = await gate.execute(
    { ...blockIp, approval_token: issued.approval_token },
    () => { executed++; return "blocked"; });
  assert.equal(result.decision, "ALLOW");
  assert.equal(executed, 1);
  assert.ok(calls.length >= 2); // APPROVAL_ISSUED + ALLOW mirrored
});

test("BrainState mirrors brief/chat to remote sink and hydrates merged", async () => {
  const inserted = [];
  const sink = {
    insertBrief: async (entry, source) => inserted.push(["brief", entry.summary, source]),
    insertChat: async (message) => inserted.push(["chat", message.text]),
    markBriefRead: async () => inserted.push(["read"]),
  };
  const state = new BrainState({ remote: sink });
  state.addBriefEntry("warn", "queue growing", "mailmon");
  state.addChat("user", "hello");
  state.ackBrief();
  await state.flushRemote();
  assert.deepEqual(inserted, [
    ["brief", "queue growing", "mailmon"],
    ["chat", "hello"],
    ["read"],
  ]);
  state.hydrateRemote({
    brief: [{ severity: "critical", summary: "disk full", created_at: "2026-12-20T02:00:00.000Z" }],
    chat: [{ id: "remote-1", role: "assistant", text: "hi", ts: "2026-12-20T02:00:00.000Z" }],
  });
  assert.equal(state.characterState().mood, "alert");
  assert.ok(state.chatHistory().some((m) => m.id === "remote-1"),
    "remote chat hydrated (merged by ts, local message may be newer)");
});

test("remote mirror failure surfaces persistError without throwing", async () => {
  const state = new BrainState({
    remote: {
      insertBrief: async () => { throw new Error("supabase down"); },
      insertChat: async () => {},
      markBriefRead: async () => {},
    },
  });
  state.addBriefEntry("info", "note");
  await state.flushRemote();
  assert.match(state.persistError(), /remote persist failed: supabase down/);
});

test("gatewayFromEnv stays local-only without Supabase env", async () => {
  const gateway = gatewayFromEnv({
    BRAIN_API_TOKEN: "brain-token-0123456789abcdef",
    KELLA_APPROVAL_SECRET: SECRET,
    KELLA_AUDIT_LOG_PATH: "/tmp/guardko-task4-audit.jsonl",
    GUARDKO_MOCK_CONNECTORS: "1",
  });
  assert.equal(gateway.supabaseHydration, undefined);
  await gateway.close();
});

test("concurrent same-token execute: in-flight nonce guard, one ALLOW audit", async () => {
  const entries = [];
  const slowAudit = {
    append: async (entry) => {
      await new Promise((r) => setTimeout(r, 30));
      entries.push(entry);
    },
  };
  const gate = new KellaGate({ secret: SECRET, auditLog: slowAudit });
  const blockIp = { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.9" } };
  const issued = await gate.requestApprovalAsync(blockIp);
  assert.equal(issued.ok, true);
  entries.length = 0;
  let executed = 0;
  const action = { ...blockIp, approval_token: issued.approval_token };
  const [a, b] = await Promise.all([
    gate.execute(action, () => { executed++; return "blocked"; }),
    gate.execute(action, () => { executed++; return "blocked"; }),
  ]);
  assert.equal(executed, 1);
  assert.deepEqual([a.decision, b.decision].sort(), ["ALLOW", "DENY"]);
  assert.equal(entries.filter((e) => e.decision === "ALLOW").length, 1,
    "replay denied before writing a second ALLOW audit entry");
});

test("audit failure releases nonce reservation; same token retries ok", async () => {
  let failAudit = false;
  const entries = [];
  const audit = {
    append: async (entry) => {
      if (failAudit && entry.decision === "ALLOW") throw new Error("supabase down");
      entries.push(entry);
    },
  };
  const gate = new KellaGate({ secret: SECRET, auditLog: audit });
  const blockIp = { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: "185.199.108.10" } };
  const issued = await gate.requestApprovalAsync(blockIp);
  assert.equal(issued.ok, true);
  const action = { ...blockIp, approval_token: issued.approval_token };
  failAudit = true;
  let executed = 0;
  const denied = await gate.execute(action, () => { executed++; });
  assert.equal(denied.decision, "DENY");
  assert.equal(executed, 0);
  failAudit = false;
  const allowed = await gate.execute(action, () => { executed++; return "blocked"; });
  assert.equal(allowed.decision, "ALLOW");
  assert.equal(executed, 1);
});

test("local and remote persist errors are tracked separately", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "guardko-persist-"));
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "file, not a directory");
  let remoteFails = true;
  const state = new BrainState({
    persistPath: join(blocker, "state.json"), // local persist always fails
    remote: {
      insertBrief: async () => { if (remoteFails) throw new Error("supabase down"); },
      insertChat: async () => {},
      markBriefRead: async () => {},
    },
  });
  state.addBriefEntry("info", "note");
  await state.flushRemote();
  assert.match(state.localPersistError(), /state persist failed/);
  assert.match(state.remotePersistError(), /remote persist failed/);
  assert.match(state.persistError(), /state persist failed/);
  assert.match(state.persistError(), /remote persist failed/);
  // Remote success clears only the remote error, local stays surfaced.
  remoteFails = false;
  state.addBriefEntry("info", "note 2");
  await state.flushRemote();
  assert.equal(state.remotePersistError(), null);
  assert.match(state.localPersistError(), /state persist failed/);
  assert.match(state.persistError(), /state persist failed/);
});

test("supabase timeout races a fetch that ignores the abort signal", async () => {
  const hanging = new SupabaseStore({
    url: URL_OK, serviceRoleKey: KEY, timeoutMs: 100,
    fetchImpl: () => new Promise(() => {}), // never settles, ignores signal
  });
  const started = Date.now();
  await assert.rejects(() => hanging.append(auditEntry), /timed out after 100ms/);
  assert.ok(Date.now() - started < 2_000, "deadline race bounds the hang");
});

test("supabase timeout races a stalled response body", async () => {
  const stalled = new SupabaseStore({
    url: URL_OK, serviceRoleKey: KEY, timeoutMs: 100,
    fetchImpl: async () => new Response(new ReadableStream({ start() {} }), { status: 201 }),
  });
  const started = Date.now();
  await assert.rejects(() => stalled.append(auditEntry), /timed out after 100ms/);
  assert.ok(Date.now() - started < 2_000, "body-read deadline bounds the stall");
});
