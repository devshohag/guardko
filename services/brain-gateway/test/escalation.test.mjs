import assert from "node:assert/strict";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import {
  BrainState, EscalationService, InMemoryAuditLog, KellaGate,
  MockWhatsAppDispatcher, WhatsAppCloudDispatcher, createBrainGateway,
  whatsappFromEnv,
} from "../dist/index.js";

const API = "test-api-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";
const PWA_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/mobile-pwa");
const blockIp = (ip) => ({ tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip } });

async function startGateway({ nowRef, whatsapp = new MockWhatsAppDispatcher(), executor } = {}) {
  const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog(), now: () => nowRef.now });
  const state = new BrainState({ now: () => nowRef.now });
  const executed = [];
  const gateway = createBrainGateway({
    apiToken: API, gate, state, whatsapp,
    mobileLinkSecret: SECRET,
    publicBaseUrl: "https://brain.example.com",
    pwaDir: PWA_DIR,
    now: () => nowRef.now,
    desktopOfflineAfterMs: 30_000,
    ackTimeoutMs: 20_000,
    executor: executor ?? (async (action) => { executed.push(action.tool_id); return { ok: true }; }),
  });
  const port = await gateway.listen(0);
  return { gateway, base: `http://127.0.0.1:${port}`, executed, state, whatsapp };
}

async function req(base, path, { method = "GET", token = API, body, form, redirect } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  let payload;
  if (form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, { method, headers, body: payload, redirect });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}

describe("desktop heartbeat presence", () => {
  test("offline by default, online after heartbeat, offline after threshold", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base } = await startGateway({ nowRef });
    try {
      assert.equal((await req(base, "/v1/desktop/presence")).json.desktop_online, false);
      assert.equal((await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {}, token: null })).status, 401);
      const beat = await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} });
      assert.equal(beat.json.desktop_online, true);
      nowRef.now += 29_000;
      assert.equal((await req(base, "/v1/desktop/presence")).json.desktop_online, true);
      nowRef.now += 2_000;
      assert.equal((await req(base, "/v1/desktop/presence")).json.desktop_online, false);
    } finally { await gateway.close(); }
  });
});

describe("escalation triggers", () => {
  test("pending while offline dispatches WhatsApp mock with signed links; online does not", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base, whatsapp } = await startGateway({ nowRef });
    try {
      await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} });
      const online = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.1") });
      assert.equal(online.json.escalation.dispatched, false);
      assert.equal(whatsapp.sends.length, 0);

      nowRef.now += 31_000; // desktop offline; first pending also past ack timeout
      const offline = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.2") });
      assert.equal(offline.json.escalation.reason, "queued"); // background dispatch
      await gateway.escalation.flushDispatches();
      assert.equal(whatsapp.sends.length, 1);
      assert.match(whatsapp.sends[0].approveUrl, /^https:\/\/brain\.example\.com\/mobile\/approve\?token=v1\./);
      assert.match(whatsapp.sends[0].dismissUrl, /\/mobile\/dismiss\?token=v1\./);
      // brief records escalation; pending window extended beyond 60s
      const character = (await req(base, "/v1/character/state")).json;
      assert.ok(character.offline_brief.some((e) => e.summary.includes("Escalated to WhatsApp (mock)")));
      const pending = character.pending_approvals.find((p) => p.id === offline.json.pending_approval.id);
      assert.ok(Date.parse(pending.expires_at) - nowRef.now > 60_000);
    } finally { await gateway.close(); }
  });

  test("critical offline dispatches, info/warn and critical online do not; suggested CONFIRMED creates pending", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base, whatsapp, executed } = await startGateway({ nowRef });
    try {
      await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} });
      const onlineCritical = await req(base, "/v1/events/ingest", { method: "POST",
        body: { source: "kella", severity: "critical", summary: "online critical" } });
      assert.equal(onlineCritical.json.escalation.dispatched, false);

      nowRef.now += 31_000;
      for (const severity of ["info", "warn"]) {
        const r = await req(base, "/v1/events/ingest", { method: "POST",
          body: { source: "kella", severity, summary: `${severity} event` } });
        assert.equal(r.json.escalation, null);
      }
      assert.equal(whatsapp.sends.length, 0);

      const critical = await req(base, "/v1/events/ingest", { method: "POST", body: {
        source: "kella", severity: "critical", summary: "SSH brute force",
        suggested_tool_id: "kella.block_ip", suggested_params: { ip: "185.199.109.9" },
      } });
      assert.equal(critical.json.escalation.reason, "queued");
      await gateway.escalation.flushDispatches();
      assert.ok(critical.json.pending_approval.id);
      assert.deepEqual(executed, []); // suggestion never auto-executes
      assert.equal(whatsapp.sends.length, 1);
      // duplicate critical deduped by pending/fingerprint path
      const again = await req(base, "/v1/events/ingest", { method: "POST", body: {
        source: "kella", severity: "critical", summary: "SSH brute force",
        suggested_tool_id: "kella.block_ip", suggested_params: { ip: "185.199.109.9" },
      } });
      assert.equal(again.json.escalation.dispatched, false);
      assert.equal(whatsapp.sends.length, 1);
    } finally { await gateway.close(); }
  });

  test("ack-timeout sweep escalates unacknowledged pending", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base, whatsapp } = await startGateway({ nowRef });
    try {
      await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} });
      await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.3") });
      assert.equal(await gateway.escalation.sweep(), 0); // within ack window, online
      nowRef.now += 21_000;
      await req(base, "/v1/desktop/heartbeat", { method: "POST", body: {} }); // still online
      assert.equal(await gateway.escalation.sweep(), 1); // ack timeout hit
      assert.equal(whatsapp.sends.length, 1);
      assert.equal(await gateway.escalation.sweep(), 0); // deduped
    } finally { await gateway.close(); }
  });
});

describe("signed mobile links", () => {
  test("GET landing never executes; POST confirm executes once; replay/tamper rejected; brief updated", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base, whatsapp, executed } = await startGateway({ nowRef });
    try {
      await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.4") });
      await gateway.escalation.flushDispatches();
      const approveUrl = new URL(whatsapp.sends[0].approveUrl);
      const token = approveUrl.searchParams.get("token");

      const landing = await req(base, `/mobile/approve?token=${encodeURIComponent(token)}`, { token: null });
      assert.equal(landing.status, 200);
      assert.match(landing.text, /Nothing happens until you tap/);
      assert.deepEqual(executed, []); // preview-bot GET must not execute

      const tampered = await req(base, "/mobile/confirm", { method: "POST", token: null,
        form: { token: `${token}x`, act: "approve" } });
      assert.equal(tampered.status, 403);
      assert.deepEqual(executed, []);

      const confirmed = await req(base, "/mobile/confirm", { method: "POST", token: null,
        form: { token, act: "approve" } });
      assert.equal(confirmed.status, 200);
      assert.match(confirmed.text, /Approved and executed/);
      assert.deepEqual(executed, ["kella.block_ip"]);

      const replay = await req(base, "/mobile/confirm", { method: "POST", token: null,
        form: { token, act: "approve" } });
      assert.equal(replay.status, 410);
      assert.deepEqual(executed, ["kella.block_ip"]); // still once

      const character = (await req(base, "/v1/character/state")).json;
      assert.ok(character.offline_brief.some((e) => e.summary.includes("Approved via whatsapp-link")));
      assert.equal(character.pending_approvals.length, 0);
    } finally { await gateway.close(); }
  });

  test("dismiss link + Bearer dismiss remove pending without executing; expired link 410", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base, whatsapp, executed } = await startGateway({ nowRef });
    try {
      const first = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.5") });
      await gateway.escalation.flushDispatches();
      const dismissToken = new URL(whatsapp.sends[0].dismissUrl).searchParams.get("token");
      const dismissed = await req(base, "/mobile/confirm", { method: "POST", token: null,
        form: { token: dismissToken, act: "dismiss" } });
      assert.equal(dismissed.status, 200);
      assert.deepEqual(executed, []);
      assert.equal((await req(base, `/v1/approve/${first.json.pending_approval.id}`,
        { method: "POST", body: {} })).status, 404);

      const second = await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.6") });
      const bearerDismiss = await req(base, `/v1/dismiss/${second.json.pending_approval.id}`,
        { method: "POST", body: {} });
      assert.equal(bearerDismiss.status, 200);
      assert.equal(bearerDismiss.json.dismissed, true);

      await req(base, "/v1/execute", { method: "POST", body: blockIp("185.199.108.7") });
      await gateway.escalation.flushDispatches();
      const expiring = new URL(whatsapp.sends.at(-1).approveUrl).searchParams.get("token");
      nowRef.now += 11 * 60_000; // beyond mobile window
      const expired = await req(base, `/mobile/approve?token=${encodeURIComponent(expiring)}`, { token: null });
      assert.equal(expired.status, 410);
      assert.deepEqual(executed, []);
    } finally { await gateway.close(); }
  });
});

describe("WhatsApp dispatcher", () => {
  test("live adapter posts template with auth, no redirect follow, redacts token", async () => {
    const seen = [];
    const stub = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
        if (seen.length === 1) { // redirect attempt must not be followed
          res.writeHead(302, { location: "http://127.0.0.1:9/steal" }); res.end("{}");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ messages: [{ id: "wamid.1" }] }));
        }
      });
    });
    await new Promise((r) => stub.listen(0, "127.0.0.1", r));
    try {
      const dispatcher = new WhatsAppCloudDispatcher({
        token: "whatsapp-test-token-0123456789",
        phoneNumberId: "1234567890", recipient: "+8801700000000",
        graphBaseUrl: `http://127.0.0.1:${stub.address().port}/v21.0`,
        sleep: async () => {},
      });
      const alert = { summary: "critical thing", approveUrl: "https://x/a", dismissUrl: "https://x/d", dedupeId: "pending:1" };
      const redirected = await dispatcher.send(alert);
      assert.equal(redirected.ok, false);
      assert.match(redirected.error, /redirect/);
      assert.ok(!redirected.error.includes("whatsapp-test-token"));
      const sent = await dispatcher.send(alert);
      assert.equal(sent.ok, true);
      assert.equal(sent.messageId, "wamid.1");
      const last = seen.at(-1);
      assert.equal(last.url, "/v21.0/1234567890/messages");
      assert.equal(last.auth, "Bearer whatsapp-test-token-0123456789");
      assert.equal(last.body.to, "8801700000000");
      assert.equal(last.body.template.components[0].parameters.length, 3);
    } finally { stub.close(); }
  });

  test("env: none -> mock, partial -> fail fast, bad recipient rejected", () => {
    assert.equal(whatsappFromEnv({}).mock, true);
    assert.throws(() => whatsappFromEnv({ WHATSAPP_TOKEN: "x".repeat(20) }), /partial/);
    assert.throws(() => new WhatsAppCloudDispatcher({
      token: "t".repeat(20), phoneNumberId: "12345", recipient: "not-a-number",
    }), /WHATSAPP_RECIPIENT/);
  });
});

describe("PWA serving", () => {
  test("shell, manifest, sw served with CSP; traversal and unknown 404", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base } = await startGateway({ nowRef });
    try {
      const shell = await req(base, "/app/", { token: null });
      assert.equal(shell.status, 200);
      assert.match(shell.text, /Guardko Mobile/);
      assert.match(shell.headers.get("content-security-policy"), /default-src 'self'/);
      const manifest = await req(base, "/app/manifest.webmanifest", { token: null });
      assert.equal(manifest.json.display, "standalone");
      assert.equal(manifest.json.icons.length, 3);
      const sw = await req(base, "/app/sw.js", { token: null });
      assert.match(sw.text, /never cache|NEVER cached/i);
      assert.equal((await req(base, "/app/../package.json", { token: null })).status, 404);
      assert.equal((await req(base, "/app/evil.js", { token: null })).status, 404);
    } finally { await gateway.close(); }
  });
});
