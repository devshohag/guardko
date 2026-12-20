import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import {
  BrainState, EscalationService, InMemoryAuditLog, KellaGate,
  MockWhatsAppDispatcher, createBrainGateway, gatewayFromEnv, whatsappFromEnv,
} from "../dist/index.js";

const API = "test-api-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";
const PWA_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/mobile-pwa");
const blockIp = (ip) => ({ tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip } });

function makeService({ nowRef, whatsapp, dispatch } = {}) {
  const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog(), now: () => nowRef.now });
  const state = new BrainState({ now: () => nowRef.now });
  const service = new EscalationService({
    state, gate, executor: async () => ({ ok: true }), whatsapp,
    linkSecret: SECRET, publicBaseUrl: "https://brain.example.com",
    now: () => nowRef.now, ackTimeoutMs: 20_000,
    ...(dispatch ? { dispatch } : {}),
  });
  return { service, state };
}

describe("dispatch retry queue", () => {
  test("dedupe marked only on success; sweep retries with backoff; exactly one success", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    let attempts = 0; let successes = 0;
    const whatsapp = {
      mock: false,
      async send() {
        attempts++;
        if (attempts < 3) return { ok: false, mock: false, attempts: 1, error: "boom" };
        successes++;
        return { ok: true, mock: false, attempts: 1, messageId: "wamid.1" };
      },
    };
    const { service, state } = makeService({
      nowRef, whatsapp, dispatch: { retryBaseMs: 5_000, maxAttempts: 5 },
    });
    const pending = state.addPendingApproval(blockIp("185.199.108.10")).approval;
    assert.equal((await service.onPendingCreated(pending)).reason, "queued");
    // Concurrent flush/sweep share one processing loop.
    await Promise.all([service.flushDispatches(), service.sweep(), service.flushDispatches()]);
    assert.equal(attempts, 1);
    assert.equal(successes, 0);
    // Still queued (not dedupe-marked): duplicate enqueue is a no-op,
    // and a sweep before backoff elapses does not retry.
    assert.equal((await service.onPendingCreated(pending)).reason, "deduplicated");
    nowRef.now += 4_999;
    assert.equal(await service.sweep(), 0);
    assert.equal(attempts, 1);
    nowRef.now += 1; // first backoff (5s) elapsed
    assert.equal(await service.sweep(), 0);
    assert.equal(attempts, 2);
    nowRef.now += 9_999; // second backoff is 10s
    assert.equal(await service.sweep(), 0);
    assert.equal(attempts, 2);
    nowRef.now += 1;
    assert.equal(await service.sweep(), 1);
    assert.equal(attempts, 3);
    assert.equal(successes, 1);
    // Success marks dedupe: no further sends.
    assert.equal((await service.onPendingCreated(pending)).reason, "deduplicated");
    assert.equal(await service.sweep(), 0);
    assert.equal(successes, 1);
    assert.equal(service.presence().escalations_dispatched, 1);
    assert.equal(service.presence().escalations_queued, 0);
  });

  test("queued pending approved before dispatch is cancelled, never sent", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const whatsapp = new MockWhatsAppDispatcher();
    const { service, state } = makeService({ nowRef, whatsapp });
    const pending = state.addPendingApproval(blockIp("185.199.108.11")).approval;
    await service.onPendingCreated(pending);
    const approved = await service.approveById(pending.id, "api");
    assert.equal(approved.status, 200);
    assert.equal(await service.flushDispatches(), 0);
    assert.equal(whatsapp.sends.length, 0);
  });
});

describe("global escalation budget + coalescing", () => {
  test("distinct critical flood coalesces; pending gets priority over coalesced", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const whatsapp = new MockWhatsAppDispatcher();
    const { service, state } = makeService({
      nowRef, whatsapp,
      dispatch: {
        budgetWindowMs: 600_000, maxDispatchesPerWindow: 6,
        maxEventDispatchesPerWindow: 5, retryBaseMs: 1_000,
      },
    });
    for (let i = 0; i < 20; i++) {
      await service.onCriticalEvent(
        { source: "kella", severity: "critical", summary: `attack ${i}` }, null);
    }
    await service.flushDispatches();
    assert.equal(whatsapp.sends.length, 5); // event sub-budget
    assert.equal(service.presence().escalations_queued, 1); // one coalesced job

    const pending = state.addPendingApproval(blockIp("185.199.108.12")).approval;
    await service.onPendingCreated(pending);
    await service.flushDispatches();
    assert.equal(whatsapp.sends.length, 6); // reserved budget, pending first
    assert.match(whatsapp.sends.at(-1).summary, /Confirm needed/);
    assert.equal(service.presence().escalations_queued, 1); // coalesced still waits

    nowRef.now += 600_001; // budget window resets
    assert.equal(await service.sweep(), 1);
    assert.equal(whatsapp.sends.length, 7);
    assert.match(whatsapp.sends.at(-1).summary, /15 critical alerts coalesced/);
  });
});

describe("require-live WhatsApp + ack timeout validation", () => {
  test("require-live fails first on mock/missing/partial", () => {
    assert.throws(
      () => whatsappFromEnv({ GUARDKO_REQUIRE_LIVE_WHATSAPP: "1" }),
      /REQUIRE_LIVE_WHATSAPP=1 but WhatsApp config is missing/);
    assert.throws(
      () => whatsappFromEnv({
        GUARDKO_REQUIRE_LIVE_WHATSAPP: "1", GUARDKO_MOCK_WHATSAPP: "1",
        WHATSAPP_TOKEN: "t".repeat(20), WHATSAPP_PHONE_NUMBER_ID: "12345",
        WHATSAPP_RECIPIENT: "8801700000000",
      }), /forces mock/);
    assert.throws(
      () => whatsappFromEnv({
        GUARDKO_REQUIRE_LIVE_WHATSAPP: "true", WHATSAPP_TOKEN: "t".repeat(20),
      }), /missing\/partial/);
    // Gateway startup: require-live error wins even with no other env.
    assert.throws(
      () => gatewayFromEnv({ GUARDKO_REQUIRE_LIVE_WHATSAPP: "1" }),
      /REQUIRE_LIVE_WHATSAPP/);
  });

  test("WhatsApp env flags are strict (shared strictEnvFlag)", () => {
    const live = {
      WHATSAPP_TOKEN: "t".repeat(20), WHATSAPP_PHONE_NUMBER_ID: "12345",
      WHATSAPP_RECIPIENT: "8801700000000",
    };
    // Typos fail fast on both flags instead of silently flipping mode:
    // require-live typo must not degrade to mock, mock typo must not go live.
    for (const bad of ["yes", "on", "2", "mock", "TRUEE"]) {
      assert.throws(
        () => whatsappFromEnv({ GUARDKO_REQUIRE_LIVE_WHATSAPP: bad }),
        /GUARDKO_REQUIRE_LIVE_WHATSAPP must be 1\/true\/0\/false/, bad);
      assert.throws(
        () => whatsappFromEnv({ ...live, GUARDKO_MOCK_WHATSAPP: bad }),
        /GUARDKO_MOCK_WHATSAPP must be 1\/true\/0\/false/, bad);
    }
    for (const on of ["1", "true", " TRUE "]) {
      assert.equal(whatsappFromEnv({ ...live, GUARDKO_MOCK_WHATSAPP: on }).mock, true, on);
      assert.throws(
        () => whatsappFromEnv({ GUARDKO_REQUIRE_LIVE_WHATSAPP: on }),
        /REQUIRE_LIVE_WHATSAPP=1 but WhatsApp config is missing/, on);
    }
    for (const off of ["0", "false", " FALSE "]) {
      assert.equal(whatsappFromEnv({ ...live, GUARDKO_MOCK_WHATSAPP: off }).mock, false, off);
      assert.equal(whatsappFromEnv({ GUARDKO_REQUIRE_LIVE_WHATSAPP: off }).mock, true, off);
    }
    // Unset/empty stays unset: no config -> labelled mock.
    assert.equal(whatsappFromEnv({ GUARDKO_MOCK_WHATSAPP: "" }).mock, true);
    assert.equal(whatsappFromEnv({}).mock, true);
  });

  test("ack timeout must be <60s in constructor and env (fail-fast)", () => {
    const nowRef = { now: 1_700_000_000_000 };
    assert.throws(
      () => makeService({ nowRef, whatsapp: new MockWhatsAppDispatcher() }) &&
        new EscalationService({
          state: new BrainState(), gate: new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() }),
          executor: async () => ({}), linkSecret: SECRET, ackTimeoutMs: 60_000,
        }), /ackTimeoutMs must be < 60000/);
    const baseEnv = {
      BRAIN_API_TOKEN: API, KELLA_APPROVAL_SECRET: SECRET,
      GUARDKO_MOCK_CONNECTORS: "1", GUARDKO_MOCK_WHATSAPP: "1",
    };
    for (const bad of ["60000", "120000", "abc", "500", "NaN", "Infinity"]) {
      assert.throws(
        () => gatewayFromEnv({ ...baseEnv, ESCALATION_ACK_TIMEOUT_MS: bad }),
        /ESCALATION_ACK_TIMEOUT_MS/, bad);
    }
  });

  test("DESKTOP_OFFLINE_AFTER_MS invalid fails fast, valid/empty accepted", () => {
    const baseEnv = {
      BRAIN_API_TOKEN: API, KELLA_APPROVAL_SECRET: SECRET,
      GUARDKO_MOCK_CONNECTORS: "1", GUARDKO_MOCK_WHATSAPP: "1",
    };
    for (const bad of ["abc", "500", "0", "-1", "NaN", "Infinity"]) {
      assert.throws(
        () => gatewayFromEnv({ ...baseEnv, DESKTOP_OFFLINE_AFTER_MS: bad }),
        /DESKTOP_OFFLINE_AFTER_MS/, bad);
    }
    assert.ok(gatewayFromEnv({ ...baseEnv, DESKTOP_OFFLINE_AFTER_MS: "90000" }));
    assert.ok(gatewayFromEnv({ ...baseEnv, DESKTOP_OFFLINE_AFTER_MS: "" }));
    assert.ok(gatewayFromEnv(baseEnv));
  });
});

describe("background dispatch + landing CSP + link rate limit", () => {
  async function startGateway(nowRef, whatsapp) {
    const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog(), now: () => nowRef.now });
    const gateway = createBrainGateway({
      apiToken: API, gate, state: new BrainState({ now: () => nowRef.now }),
      whatsapp, mobileLinkSecret: SECRET,
      publicBaseUrl: "https://brain.example.com", pwaDir: PWA_DIR,
      now: () => nowRef.now, executor: async () => ({ ok: true }),
    });
    const port = await gateway.listen(0);
    return { gateway, base: `http://127.0.0.1:${port}` };
  }

  test("execute returns queued without waiting for a hanging WhatsApp send", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    let release;
    const hanging = {
      mock: false,
      send: () => new Promise((resolve) => {
        release = () => resolve({ ok: true, mock: false, attempts: 1 });
      }),
    };
    const { gateway, base } = await startGateway(nowRef, hanging);
    try {
      const res = await fetch(`${base}/v1/execute`, {
        method: "POST",
        headers: { authorization: `Bearer ${API}`, "content-type": "application/json" },
        body: JSON.stringify(blockIp("185.199.108.13")),
        signal: AbortSignal.timeout(2_000),
      });
      const json = await res.json();
      assert.equal(res.status, 202);
      assert.equal(json.escalation.reason, "queued");
      release();
      assert.equal(await gateway.escalation.flushDispatches(), 1);
    } finally { await gateway.close(); }
  });

  test("landing CSS authorized by CSP nonce, no unsafe-inline", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const whatsapp = new MockWhatsAppDispatcher();
    const { gateway, base } = await startGateway(nowRef, whatsapp);
    try {
      await fetch(`${base}/v1/execute`, {
        method: "POST",
        headers: { authorization: `Bearer ${API}`, "content-type": "application/json" },
        body: JSON.stringify(blockIp("185.199.108.14")),
      });
      await gateway.escalation.flushDispatches();
      const token = new URL(whatsapp.sends[0].approveUrl).searchParams.get("token");
      const landing = await fetch(`${base}/mobile/approve?token=${encodeURIComponent(token)}`);
      const html = await landing.text();
      const csp = landing.headers.get("content-security-policy");
      const nonce = /<style nonce="([^"]+)">/.exec(html)?.[1];
      assert.ok(nonce, "style tag carries nonce");
      assert.ok(csp.includes(`style-src 'self' 'nonce-${nonce}'`), csp);
      assert.ok(!csp.includes("unsafe-inline"));
    } finally { await gateway.close(); }
  });

  test("rate limit counts only malformed/bad-signature, not expired/replayed", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const whatsapp = new MockWhatsAppDispatcher();
    const { service, state } = makeService({ nowRef, whatsapp });
    const pending = state.addPendingApproval(blockIp("185.199.108.15")).approval;
    await service.onPendingCreated(pending);
    await service.flushDispatches();
    const token = new URL(whatsapp.sends[0].approveUrl).searchParams.get("token");

    // Replay: consume once, then many replays stay 410, never 429.
    assert.equal(service.verifyLink(token, "approve", true, "1.2.3.4").ok, true);
    for (let i = 0; i < 25; i++) {
      assert.equal(service.verifyLink(token, "approve", true, "1.2.3.4").status, 410);
    }
    // Expired legitimate link: many attempts stay 410, never 429.
    const pending2 = state.addPendingApproval(blockIp("185.199.108.16")).approval;
    await service.onPendingCreated(pending2);
    await service.flushDispatches();
    const token2 = new URL(whatsapp.sends.at(-1).approveUrl).searchParams.get("token");
    nowRef.now += 11 * 60_000;
    for (let i = 0; i < 25; i++) {
      assert.equal(service.verifyLink(token2, "approve", false, "1.2.3.4").status, 410);
    }
    // Bad signature / malformed do count and eventually limit.
    for (let i = 0; i < 20; i++) {
      assert.equal(service.verifyLink(`${token2}x`, "approve", false, "5.6.7.8").status, 403);
    }
    assert.equal(service.verifyLink("garbage", "approve", false, "5.6.7.8").status, 429);
  });

  test("mobile confirm oversized body is 413 page, not 500", async () => {
    const nowRef = { now: 1_700_000_000_000 };
    const { gateway, base } = await startGateway(nowRef, new MockWhatsAppDispatcher());
    try {
      const res = await fetch(`${base}/mobile/confirm`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `token=${"x".repeat(70_000)}&act=approve`,
      });
      assert.equal(res.status, 413);
      assert.match(await res.text(), /too large/i);
    } finally { await gateway.close(); }
  });
});
