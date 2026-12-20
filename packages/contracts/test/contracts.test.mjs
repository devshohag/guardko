import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  V1_TOOLS,
  getTool,
  validateActionContract,
  validateCharacterSyncContract,
  validateEventContract,
} from "../dist/index.js";

const EXPECTED = [
  ["kella.get_active_threats", "kella", "SILENT", []],
  ["kella.audit_log_summary", "kella", "SILENT", []],
  ["kella.block_ip", "kella", "CONFIRMED", ["ip"]],
  ["wp.site_health_check", "wp", "SILENT", ["site_id"]],
  ["wp.clear_cache", "wp", "LOGGED", ["site_id"]],
  ["wp.backup_or_update_site", "wp", "CONFIRMED", ["site_id", "operation"]],
  ["mailmon.check_blacklist_dns", "mailmon", "SILENT", ["domain"]],
  ["mailmon.mail_queue_status", "mailmon", "SILENT", []],
  ["mailmon.pause_sending", "mailmon", "CONFIRMED", ["domain"]],
  ["vps.metrics", "vps", "SILENT", []],
  ["vps.tail_service_logs", "vps", "SILENT", ["service"]],
  ["vps.restart_allowlisted_service", "vps", "CONFIRMED", ["service"]],
];

describe("V1 tool catalog (spec section 5)", () => {
  it("defines exactly the 12 locked tools with id, source, risk, requiredParams", () => {
    assert.equal(V1_TOOLS.length, 12);
    assert.deepEqual(
      V1_TOOLS.map((t) => [t.id, t.source, t.risk, [...t.requiredParams]]),
      EXPECTED,
    );
  });

  it("has 3 tools per source and unique ids", () => {
    for (const source of ["kella", "wp", "mailmon", "vps"]) {
      assert.equal(V1_TOOLS.filter((t) => t.source === source).length, 3, source);
    }
    assert.equal(new Set(V1_TOOLS.map((t) => t.id)).size, 12);
    assert.equal(getTool("kella.block_ip")?.risk, "CONFIRMED");
    assert.equal(getTool("nope.nope"), undefined);
  });
});

describe("validateActionContract", () => {
  it("accepts a valid SILENT action", () => {
    const result = validateActionContract({
      tool_id: "vps.metrics",
      risk_tier: "SILENT",
      params: {},
    });
    assert.equal(result.ok, true);
  });

  it("accepts a valid CONFIRMED action with approval_token", () => {
    const result = validateActionContract({
      tool_id: "kella.block_ip",
      risk_tier: "CONFIRMED",
      params: { ip: "203.0.113.10" },
      approval_token: "token-123",
    });
    assert.equal(result.ok, true);
  });

  it("rejects CONFIRMED without approval_token", () => {
    const result = validateActionContract({
      tool_id: "kella.block_ip",
      risk_tier: "CONFIRMED",
      params: { ip: "203.0.113.10" },
    });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /approval_token is required/);
  });

  it("rejects risk-tier downgrade (CONFIRMED tool submitted as SILENT)", () => {
    const result = validateActionContract({
      tool_id: "vps.restart_allowlisted_service",
      risk_tier: "SILENT",
      params: { service: "nginx" },
      approval_token: "token-123",
    });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /does not match locked tier CONFIRMED/);
  });

  it("rejects unknown tool, missing required param, and unknown fields", () => {
    assert.equal(
      validateActionContract({ tool_id: "shell.exec", risk_tier: "SILENT", params: {} }).ok,
      false,
    );
    const missing = validateActionContract({
      tool_id: "wp.clear_cache",
      risk_tier: "LOGGED",
      params: {},
    });
    assert.equal(missing.ok, false);
    assert.match(missing.errors.join(" "), /missing required param: site_id/);
    const extra = validateActionContract({
      tool_id: "vps.metrics",
      risk_tier: "SILENT",
      params: {},
      shell: "rm -rf /",
    });
    assert.equal(extra.ok, false);
    assert.match(extra.errors.join(" "), /unknown field: shell/);
  });
});

describe("validateEventContract", () => {
  it("accepts a valid critical event with a suggested tool", () => {
    const result = validateEventContract({
      source: "kella",
      severity: "critical",
      summary: "Brute-force burst detected",
      suggested_tool_id: "kella.block_ip",
      suggested_params: { ip: "203.0.113.10" },
    });
    assert.equal(result.ok, true);
  });

  it("rejects invalid severity and unknown suggested tool", () => {
    assert.equal(
      validateEventContract({ source: "kella", severity: "panic", summary: "x" }).ok,
      false,
    );
    assert.equal(
      validateEventContract({
        source: "kella",
        severity: "warn",
        summary: "x",
        suggested_tool_id: "shell.exec",
      }).ok,
      false,
    );
  });
});

describe("validateCharacterSyncContract", () => {
  it("accepts a valid sync payload with pending approval and offline brief", () => {
    const result = validateCharacterSyncContract({
      mood: "alert",
      bubble_text: "Critical threat needs approval",
      pending_approvals: [
        {
          id: "appr-1",
          tool_id: "kella.block_ip",
          summary: "Block 203.0.113.10",
          expires_at: "2026-12-20T03:33:00.000Z",
        },
      ],
      offline_brief: [
        {
          severity: "warn",
          summary: "Mail queue growing",
          created_at: "2026-12-20T03:00:00.000Z",
        },
      ],
    });
    assert.equal(result.ok, true);
  });

  it("accepts connector mode summary, rejects malformed modes", () => {
    const base = { mood: "idle", bubble_text: "", pending_approvals: [], offline_brief: [] };
    const ok = validateCharacterSyncContract({
      ...base,
      connectors: { kella: "live", wp: "mock", mailmon: "not_configured", vps: "polling", aggregate: "not_configured" },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.value.connectors.wp, "mock");
    // Absent summary stays valid (older Brain); clients treat as unknown.
    assert.equal(validateCharacterSyncContract(base).ok, true);
    assert.equal(validateCharacterSyncContract({
      ...base,
      connectors: { kella: "live", wp: "live", mailmon: "live", vps: "polling", aggregate: "banana" },
    }).ok, false);
    assert.equal(validateCharacterSyncContract({
      ...base,
      connectors: { kella: "live", wp: "live", mailmon: "live", aggregate: "live" },
    }).ok, false);
    const extra = validateCharacterSyncContract({
      ...base,
      connectors: { kella: "live", wp: "live", mailmon: "live", vps: "polling", aggregate: "live", shell: "x" },
    });
    assert.equal(extra.ok, false);
    assert.match(extra.errors.join(" "), /unknown field: connectors\.shell/);
  });

  it("rejects invalid mood and malformed pending approvals", () => {
    assert.equal(
      validateCharacterSyncContract({
        mood: "sleepy",
        bubble_text: "",
        pending_approvals: [],
        offline_brief: [],
      }).ok,
      false,
    );
    assert.equal(
      validateCharacterSyncContract({
        mood: "idle",
        bubble_text: "",
        pending_approvals: [{ id: "a", tool_id: "nope", summary: "x", expires_at: "t" }],
        offline_brief: [],
      }).ok,
      false,
    );
  });
});

describe("QA regressions: locked catalog and strict params", () => {
  it("deep-freezes the catalog so a locked risk tier cannot be mutated", () => {
    assert.equal(Object.isFrozen(V1_TOOLS), true);
    for (const tool of V1_TOOLS) {
      assert.equal(Object.isFrozen(tool), true, tool.id);
      assert.equal(Object.isFrozen(tool.requiredParams), true, tool.id);
    }
    const blockIp = V1_TOOLS.find((t) => t.id === "kella.block_ip");
    assert.throws(() => {
      blockIp.risk = "SILENT";
    }, TypeError);
    assert.throws(() => blockIp.requiredParams.push("shell"), TypeError);
    assert.throws(() => V1_TOOLS.push(blockIp), TypeError);
    assert.equal(getTool("kella.block_ip")?.risk, "CONFIRMED");
    // The original bypass: after attempted mutation, SILENT still rejected.
    const result = validateActionContract({
      tool_id: "kella.block_ip",
      risk_tier: "SILENT",
      params: { ip: "203.0.113.10" },
    });
    assert.equal(result.ok, false);
  });

  it("rejects non-string, blank, and unknown params", () => {
    const base = { tool_id: "kella.block_ip", risk_tier: "CONFIRMED", approval_token: "t" };
    for (const ip of [123, {}, false, " ", null]) {
      assert.equal(validateActionContract({ ...base, params: { ip } }).ok, false, String(ip));
    }
    const extra = validateActionContract({
      ...base,
      params: { ip: "203.0.113.10", shell: "rm -rf /" },
    });
    assert.equal(extra.ok, false);
    assert.match(extra.errors.join(" "), /unknown field: params\.shell/);
    assert.equal(
      validateActionContract({ tool_id: "vps.metrics", risk_tier: "SILENT", params: { x: "y" } })
        .ok,
      false,
    );
  });

  it("enum-checks wp.backup_or_update_site operation", () => {
    const base = {
      tool_id: "wp.backup_or_update_site",
      risk_tier: "CONFIRMED",
      approval_token: "t",
    };
    assert.equal(
      validateActionContract({ ...base, params: { site_id: "s1", operation: "backup" } }).ok,
      true,
    );
    const bad = validateActionContract({
      ...base,
      params: { site_id: "s1", operation: "delete_everything" },
    });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), /operation must be one of: backup, update/);
  });

  it("returns a defensive copy, not the caller's object", () => {
    const action = {
      tool_id: "kella.block_ip",
      risk_tier: "CONFIRMED",
      params: { ip: "203.0.113.10" },
      approval_token: "t",
    };
    const actionResult = validateActionContract(action);
    assert.equal(actionResult.ok, true);
    assert.notEqual(actionResult.value, action);
    assert.notEqual(actionResult.value.params, action.params);
    action.risk_tier = "BLOCKED";
    action.params.ip = "198.51.100.1";
    assert.equal(actionResult.value.risk_tier, "CONFIRMED");
    assert.equal(actionResult.value.params.ip, "203.0.113.10");

    const event = {
      source: "kella",
      severity: "critical",
      summary: "x",
      suggested_tool_id: "kella.block_ip",
      suggested_params: { ip: "203.0.113.10" },
    };
    const eventResult = validateEventContract(event);
    assert.equal(eventResult.ok, true);
    event.suggested_params.ip = "198.51.100.1";
    assert.equal(eventResult.value.suggested_params.ip, "203.0.113.10");

    const sync = {
      mood: "asking",
      bubble_text: "Approve?",
      pending_approvals: [
        {
          id: "a1",
          tool_id: "kella.block_ip",
          summary: "Block ip",
          expires_at: "2026-12-20T03:33:00.000Z",
        },
      ],
      offline_brief: [],
    };
    const syncResult = validateCharacterSyncContract(sync);
    assert.equal(syncResult.ok, true);
    sync.pending_approvals[0].tool_id = "vps.metrics";
    sync.pending_approvals.push({ id: "evil" });
    assert.equal(syncResult.value.pending_approvals.length, 1);
    assert.equal(syncResult.value.pending_approvals[0].tool_id, "kella.block_ip");
  });
});

describe("QA regressions: nested contract fields", () => {
  it("rejects suggested_params without a tool or with invalid params", () => {
    const base = { source: "kella", severity: "warn", summary: "x" };
    assert.equal(
      validateEventContract({ ...base, suggested_params: { ip: "203.0.113.10" } }).ok,
      false,
    );
    // Suggested CONFIRMED tool with missing/invalid required params.
    assert.equal(
      validateEventContract({ ...base, suggested_tool_id: "kella.block_ip", suggested_params: {} })
        .ok,
      false,
    );
    assert.equal(
      validateEventContract({
        ...base,
        suggested_tool_id: "kella.block_ip",
        suggested_params: { ip: 123 },
      }).ok,
      false,
    );
    assert.equal(
      validateEventContract({
        ...base,
        suggested_tool_id: "kella.block_ip",
        suggested_params: { ip: "203.0.113.10", shell: "rm -rf /" },
      }).ok,
      false,
    );
  });

  it("rejects pending approvals for non-CONFIRMED tools and bad timestamps", () => {
    const sync = (pending, brief = []) => ({
      mood: "asking",
      bubble_text: "",
      pending_approvals: pending,
      offline_brief: brief,
    });
    const approval = {
      id: "a1",
      summary: "x",
      expires_at: "2026-12-20T03:33:00.000Z",
    };
    assert.equal(
      validateCharacterSyncContract(sync([{ ...approval, tool_id: "vps.metrics" }])).ok,
      false,
    );
    assert.equal(
      validateCharacterSyncContract(sync([{ ...approval, tool_id: "wp.clear_cache" }])).ok,
      false,
    );
    assert.equal(
      validateCharacterSyncContract(
        sync([{ ...approval, tool_id: "kella.block_ip", expires_at: "not-a-date" }]),
      ).ok,
      false,
    );
    assert.equal(
      validateCharacterSyncContract(
        sync([{ ...approval, tool_id: "kella.block_ip", expires_at: "2026-02-30T00:00:00Z" }]),
      ).ok,
      false,
    );
    assert.equal(
      validateCharacterSyncContract(
        sync([], [{ severity: "warn", summary: "x", created_at: "yesterday" }]),
      ).ok,
      false,
    );
  });

  it("rejects unknown nested fields in pending approvals and offline brief", () => {
    const result = validateCharacterSyncContract({
      mood: "idle",
      bubble_text: "",
      pending_approvals: [
        {
          id: "a1",
          tool_id: "kella.block_ip",
          summary: "x",
          expires_at: "2026-12-20T03:33:00.000Z",
          shell: "rm -rf /",
        },
      ],
      offline_brief: [
        {
          severity: "info",
          summary: "x",
          created_at: "2026-12-20T03:00:00.000Z",
          extra: true,
        },
      ],
    });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /unknown field: pending_approvals\[0\]\.shell/);
    assert.match(result.errors.join(" "), /unknown field: offline_brief\[0\]\.extra/);
  });
});
