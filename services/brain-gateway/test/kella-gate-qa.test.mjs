import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  FileAuditLog,
  InMemoryAuditLog,
  KellaGate,
  sanitizeParams,
} from "../dist/index.js";

const SECRET = "test-secret-at-least-16-chars";

function makeGate(overrides = {}) {
  const auditLog = overrides.auditLog ?? new InMemoryAuditLog();
  const gate = new KellaGate({
    secret: SECRET,
    auditLog,
    now: () => 1_700_000_000_000,
  });
  return { gate, auditLog };
}

const blockIp = (extra = {}) => ({
  tool_id: "kella.block_ip",
  risk_tier: "CONFIRMED",
  params: { ip: "185.199.108.7" },
  ...extra,
});

describe("QA1: malformed input never crashes the gate, always DENY + audit", () => {
  test("circular params denied with audit entry and null params_hash", async () => {
    const { gate, auditLog } = makeGate();
    const params = { ip: "185.199.108.7" };
    params.self = params;
    const r = await gate.execute(
      { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params },
      async () => { throw new Error("must not run"); },
    );
    assert.equal(r.decision, "DENY");
    const entry = auditLog.entries().at(-1);
    assert.equal(entry.decision, "DENY");
    assert.equal(entry.params_hash, null);
  });

  test("BigInt param denied with audit entry", async () => {
    const { gate, auditLog } = makeGate();
    const r = await gate.execute(
      { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip: 123n } },
      async () => { throw new Error("must not run"); },
    );
    assert.equal(r.decision, "DENY");
    assert.equal(auditLog.entries().at(-1).decision, "DENY");
    assert.equal(auditLog.entries().at(-1).params_hash, null);
  });

  test("getter approval_token (string, then undefined) is snapshotted once", async () => {
    const { gate, auditLog } = makeGate();
    const { approval_token } = gate.requestApproval(blockIp());
    let reads = 0;
    const input = {
      tool_id: "kella.block_ip",
      risk_tier: "CONFIRMED",
      params: { ip: "185.199.108.7" },
      get approval_token() {
        reads += 1;
        return reads === 1 ? approval_token : undefined;
      },
    };
    let calls = 0;
    const r = await gate.execute(input, async () => { calls += 1; return "done"; });
    assert.equal(reads, 1);
    assert.equal(r.decision, "ALLOW");
    assert.equal(calls, 1);
    assert.ok(auditLog.entries().length >= 2);
  });

  test("throwing getter and null-prototype tool_id deny, never throw", async () => {
    const { gate, auditLog } = makeGate();
    const hostile = {
      tool_id: "kella.block_ip",
      risk_tier: "CONFIRMED",
      params: { ip: "185.199.108.7" },
      get approval_token() { throw new Error("boom"); },
    };
    const r1 = await gate.execute(hostile, async () => "x");
    assert.equal(r1.decision, "DENY");
    assert.equal(auditLog.entries().at(-1).decision, "DENY");

    const r2 = await gate.execute(
      { tool_id: Object.create(null), risk_tier: "SILENT", params: {} },
      async () => "x",
    );
    assert.equal(r2.decision, "DENY");
    assert.equal(auditLog.entries().at(-1).decision, "DENY");

    const approval = gate.requestApproval(hostile);
    assert.equal(approval.ok, false);
  });
});

describe("QA2: strict IP validation", () => {
  const valid = [
    "1.2.3.4", "0.0.0.0", "255.255.255.255", "185.199.108.7",
    "::", "::1", "fe80::1", "2001:db8::1", "::ffff:1.2.3.4",
    "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:1.2.3.4", "fe80:0:0:0:0:0:0:1",
  ];
  const invalid = [
    "1.2.3", "1.2.3.4.5", ":", ":::", "1:2:3:4:5:6:7:1.2.3.4",
    "01.2.3.4", "256.1.1.1", "1.2.3.04", "1::2::3", "12345::",
    "fe80::1%eth0", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7", "gggg::1",
    "::ffff:1.2.3", "1.2.3.4::", "", " 1.2.3.4",
  ];
  test("valid IPv4/IPv6 pass", () => {
    for (const ip of valid) {
      assert.equal(sanitizeParams({ ip }).ok, true, ip);
    }
  });
  test("invalid IPs rejected", () => {
    for (const ip of invalid) {
      assert.equal(sanitizeParams({ ip }).ok, false, JSON.stringify(ip));
    }
  });
  test("gate denies QA invalid IPs end-to-end", async () => {
    const { gate } = makeGate();
    for (const ip of ["1.2.3", ":", "1:2:3:4:5:6:7:1.2.3.4"]) {
      const r = await gate.execute(
        { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", params: { ip } },
        async () => "x",
      );
      assert.equal(r.decision, "DENY", ip);
    }
  });
});

describe("QA3: executor errors are redacted in audit and result", () => {
  test("token and secret never reach audit file or execution_error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardko-redact-"));
    try {
      const path = join(dir, "audit.jsonl");
      const { gate } = makeGate({ auditLog: new FileAuditLog(path) });
      const { approval_token } = gate.requestApproval(blockIp());
      const failing = async () => {
        throw new Error(
          `connector failed token=${approval_token} secret=${SECRET} ` +
          `Authorization: Bearer abc123 password=hunter2 v1.aaa.bbb`,
        );
      };
      const r = await gate.execute(blockIp({ approval_token }), failing);
      assert.equal(r.decision, "ALLOW");
      assert.match(r.execution_error, /connector failed/);
      const auditText = readFileSync(path, "utf8");
      for (const leaked of [approval_token, SECRET, "abc123", "hunter2", "v1.aaa.bbb"]) {
        assert.ok(!auditText.includes(leaked), `audit leaked ${leaked}`);
        assert.ok(!r.execution_error.includes(leaked), `result leaked ${leaked}`);
      }
      assert.ok(auditText.includes("[redacted]"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("QA4: approval issuance is audited, fail-closed", () => {
  test("issuance writes APPROVAL_ISSUED with hash and expiry, never token", () => {
    const { gate, auditLog } = makeGate();
    const { ok, approval_token, expires_at } = gate.requestApproval(blockIp());
    assert.equal(ok, true);
    const entry = auditLog.entries().at(-1);
    assert.equal(entry.decision, "APPROVAL_ISSUED");
    assert.equal(entry.tool_id, "kella.block_ip");
    assert.match(entry.params_hash, /^[0-9a-f]{64}$/);
    assert.ok(entry.reason.includes(expires_at));
    assert.ok(!JSON.stringify(entry).includes(approval_token));
    assert.ok(!JSON.stringify(entry).includes(SECRET));
  });

  test("audit failure on issuance: no token issued", () => {
    const broken = { append() { throw new Error("disk full"); } };
    const { gate } = makeGate({ auditLog: broken });
    const r = gate.requestApproval(blockIp());
    assert.equal(r.ok, false);
    assert.equal(r.approval_token, undefined);
    assert.match(r.reason, /fail-closed/);
  });
});

describe("QA5: denylist false positives and format tightening", () => {
  test("legitimate domains and site ids pass sanitization", () => {
    for (const params of [
      { domain: "credentials.example.com" },
      { domain: "credentials.com" },
      { domain: "sudo.example.com" },
      { domain: "private-key.example.com" },
      { domain: "private-key.com" },
      { site_id: "my-credentials-site" },
      { site_id: "shop_01.example" },
      { service: "php8.3-fpm" },
      { service: "mysql@instance" },
      { service: "nginx" },
    ]) {
      assert.equal(sanitizeParams(params).ok, true, JSON.stringify(params));
    }
  });

  test("credential paths still blocked", () => {
    for (const params of [
      { site_id: "~/.ssh/id_rsa" },
      { site_id: "/etc/shadow" },
      { site_id: ".env" },
      { site_id: "config/.env" },
      { site_id: "credentials.json" },
      { site_id: "/home/user/credentials" },
      { site_id: "private_key.pem" },
      { service: "sudo rm -rf /" },
    ]) {
      assert.equal(sanitizeParams(params).ok, false, JSON.stringify(params));
    }
  });

  test("service and site_id formats tightened", () => {
    assert.equal(sanitizeParams({ service: "a@b@c" }).ok, false);
    assert.equal(sanitizeParams({ service: "mysql@" }).ok, false);
    assert.equal(sanitizeParams({ service: "@instance" }).ok, false);
    assert.equal(sanitizeParams({ site_id: "site.." }).ok, false);
    assert.equal(sanitizeParams({ site_id: "site." }).ok, false);
    assert.equal(sanitizeParams({ site_id: ".." }).ok, false);
  });

  test("gate allows credentials.example.com end-to-end", async () => {
    const { gate } = makeGate();
    const r = await gate.execute(
      {
        tool_id: "mailmon.check_blacklist_dns",
        risk_tier: "SILENT",
        params: { domain: "credentials.example.com" },
      },
      async () => "checked",
    );
    assert.equal(r.decision, "ALLOW");
  });
});

describe("Gemini review minors: token/audit polish", () => {
  test("whitespace/empty approval_token on CONFIRMED tool is DENY, not NEEDS_APPROVAL", async () => {
    const { gate } = makeGate();
    let calls = 0;
    for (const approval_token of ["", "   ", "\t\n"]) {
      const r = await gate.execute(blockIp({ approval_token }), async () => { calls += 1; });
      assert.equal(r.decision, "DENY", JSON.stringify(approval_token));
    }
    assert.equal(calls, 0);
  });

  test("concurrent double-execute with same valid token: one ALLOW, executor once", async () => {
    const { gate } = makeGate();
    const { approval_token } = gate.requestApproval(blockIp());
    let calls = 0;
    const executor = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return "blocked";
    };
    const results = await Promise.all([
      gate.execute(blockIp({ approval_token }), executor),
      gate.execute(blockIp({ approval_token }), executor),
    ]);
    assert.deepEqual(results.map((r) => r.decision).sort(), ["ALLOW", "DENY"]);
    assert.equal(calls, 1);
  });

  test("requestApproval uses one timestamp for audit expires_at and token exp", () => {
    const auditLog = new InMemoryAuditLog();
    let tick = 1_700_000_000_000;
    const gate = new KellaGate({
      secret: SECRET,
      auditLog,
      now: () => { const value = tick; tick += 1; return value; },
    });
    const issued = gate.requestApproval(blockIp());
    assert.equal(issued.ok, true);
    const entry = auditLog.entries().at(-1);
    assert.ok(entry.reason.includes(`expires_at=${issued.expires_at}`), entry.reason);
    const payload = JSON.parse(
      Buffer.from(issued.approval_token.split(".")[1], "base64url").toString("utf8"));
    assert.equal(payload.exp, Date.parse(issued.expires_at));
  });

  test("non-finite token TTL is rejected", () => {
    for (const tokenTtlMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(
        () => new KellaGate({ secret: SECRET, auditLog: new InMemoryAuditLog(), tokenTtlMs }),
        /TTL/,
        String(tokenTtlMs),
      );
    }
  });

  test("executor-error audit failure is surfaced, with pre-execution fallback", async () => {
    const failingOn = (failCalls) => {
      let appends = 0;
      return {
        append() {
          appends += 1;
          if (failCalls.includes(appends)) throw new Error(`audit down #${appends}`);
        },
      };
    };
    const silent = { tool_id: "vps.metrics", risk_tier: "SILENT", params: {} };
    const boom = async () => { throw new Error("executor boom"); };

    // Pre-execution audit ok, execution-error audit fails -> surface the latter.
    const gateA = new KellaGate({ secret: SECRET, auditLog: failingOn([2]) });
    const rA = await gateA.execute(silent, boom);
    assert.equal(rA.execution_error, "executor boom");
    assert.match(rA.audit_error, /audit down #2/);

    // Pre-execution audit fails, execution-error audit ok -> keep the former.
    const gateB = new KellaGate({ secret: SECRET, auditLog: failingOn([1]) });
    const rB = await gateB.execute(silent, boom);
    assert.equal(rB.execution_error, "executor boom");
    assert.match(rB.audit_error, /audit down #1/);
  });
});
