import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  createBrainGateway, KellaGate, InMemoryAuditLog,
  corsOriginsFromEnv, validateCorsOrigin,
} from "../dist/index.js";

const API_TOKEN = "test-brain-token-0123456789abcdef";
const SECRET = "test-approval-secret-0123456789abcdef";
let gateway;
let base;

before(async () => {
  const gate = new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog() });
  gateway = createBrainGateway({
    apiToken: API_TOKEN, gate,
    corsOrigins: ["https://guardko.example.com"],
  });
  const port = await gateway.listen(0);
  base = `http://127.0.0.1:${port}`;
});
after(async () => { await gateway.close(); });

function preflight(origin, path = "/v1/chat") {
  return fetch(`${base}${path}`, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    },
  });
}

describe("CORS preflight (no auth)", () => {
  for (const origin of [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://127.0.0.1:5173",
    "http://localhost:1420",
    "https://guardko.example.com",
  ]) {
    test(`allows ${origin}`, async () => {
      const res = await preflight(origin);
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), origin);
      assert.match(res.headers.get("access-control-allow-methods"), /GET, POST, OPTIONS/);
      assert.match(res.headers.get("access-control-allow-headers"), /Authorization/);
      assert.match(res.headers.get("access-control-allow-headers"), /Content-Type/);
      assert.ok(Number(res.headers.get("access-control-max-age")) > 0);
      assert.match(res.headers.get("vary") ?? "", /Origin/);
    });
  }

  test("denies non-allowlisted origin without ACAO", async () => {
    const res = await preflight("https://evil.example.com");
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });

  test("lookalike origins are denied", async () => {
    for (const origin of [
      "http://tauri.localhost.evil.com",
      "https://localhost.evil.com",
      "http://127.0.0.1.evil.com",
      "tauri://evil",
    ]) {
      const res = await preflight(origin);
      assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
    }
  });
});

describe("CORS on actual requests", () => {
  test("allowed origin gets ACAO, auth still required", async () => {
    const noAuth = await fetch(`${base}/v1/tools`, {
      headers: { origin: "tauri://localhost" },
    });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers.get("access-control-allow-origin"), "tauri://localhost");

    const ok = await fetch(`${base}/v1/tools`, {
      headers: { origin: "http://tauri.localhost", authorization: `Bearer ${API_TOKEN}` },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "http://tauri.localhost");
    assert.match(ok.headers.get("vary") ?? "", /Origin/);
  });

  test("non-allowlisted origin gets no ACAO (even with valid auth)", async () => {
    const res = await fetch(`${base}/v1/tools`, {
      headers: { origin: "https://evil.example.com", authorization: `Bearer ${API_TOKEN}` },
    });
    assert.equal(res.status, 200); // server-side request works; browser would block reading
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });

  test("health, 404 and mobile routes carry CORS for allowed origin", async () => {
    for (const path of ["/health", "/nope", "/app/"]) {
      const res = await fetch(`${base}${path}`, { headers: { origin: "tauri://localhost" } });
      assert.equal(res.headers.get("access-control-allow-origin"), "tauri://localhost", path);
      await res.text();
    }
  });

  test("SSE stream carries CORS for allowed origin", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/v1/stream`, {
      headers: { origin: "tauri://localhost", authorization: `Bearer ${API_TOKEN}` },
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "tauri://localhost");
    ctrl.abort();
  });

  test("no Origin header: unchanged behavior, no ACAO", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });
});

describe("GUARDKO_CORS_ORIGINS parsing", () => {
  test("parses exact origins, dedupes", () => {
    assert.deepEqual(
      corsOriginsFromEnv({ GUARDKO_CORS_ORIGINS: "https://a.example.com, http://localhost:3000,https://a.example.com" }),
      ["https://a.example.com", "http://localhost:3000"]);
    assert.deepEqual(corsOriginsFromEnv({}), []);
    assert.deepEqual(corsOriginsFromEnv({ GUARDKO_CORS_ORIGINS: "  " }), []);
  });

  test("rejects wildcard, paths, credentials, bad schemes", () => {
    for (const bad of [
      "*", "https://a.example.com/path", "https://user:pass@a.example.com",
      "ftp://a.example.com", "a.example.com", "https://a.example.com?x=1",
    ]) {
      assert.throws(() => validateCorsOrigin(bad), /GUARDKO_CORS_ORIGINS/, bad);
      assert.throws(() => corsOriginsFromEnv({ GUARDKO_CORS_ORIGINS: bad }), /GUARDKO_CORS_ORIGINS/, bad);
    }
  });
});
