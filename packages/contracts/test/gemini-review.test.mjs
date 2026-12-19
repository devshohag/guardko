import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  validateActionContract,
  validateCharacterSyncContract,
  validateEventContract,
} from "../dist/index.js";

describe("Gemini review regressions: approval_token errors", () => {
  it("reports a single error for CONFIRMED with empty/whitespace token", () => {
    for (const approval_token of ["", " ", 123]) {
      const result = validateActionContract({
        tool_id: "kella.block_ip",
        risk_tier: "CONFIRMED",
        params: { ip: "203.0.113.10" },
        approval_token,
      });
      assert.equal(result.ok, false, String(approval_token));
      assert.deepEqual(result.errors, [
        "approval_token is required for CONFIRMED tool kella.block_ip",
      ]);
    }
  });

  it("rejects empty/whitespace approval_token on a non-CONFIRMED tool", () => {
    for (const approval_token of ["", " "]) {
      const result = validateActionContract({
        tool_id: "vps.metrics",
        risk_tier: "SILENT",
        params: {},
        approval_token,
      });
      assert.equal(result.ok, false, JSON.stringify(approval_token));
      assert.deepEqual(result.errors, [
        "approval_token must be a non-empty string when present",
      ]);
    }
  });
});

describe("Gemini review regressions: unknown tool error accumulation", () => {
  it("reports unknown tool, invalid risk_tier, and bad params in one pass", () => {
    const result = validateActionContract({
      tool_id: "shell.exec",
      risk_tier: "WHATEVER",
      params: "rm -rf /",
      approval_token: " ",
      shell: "rm -rf /",
    });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /unknown field: shell/);
    assert.match(result.errors.join(" "), /unknown tool_id: shell\.exec/);
    assert.match(result.errors.join(" "), /invalid risk_tier: WHATEVER/);
    assert.match(result.errors.join(" "), /params must be an object/);
    assert.match(result.errors.join(" "), /approval_token must be a non-empty string/);
  });

  it("still rejects an unknown tool with otherwise valid fields", () => {
    const result = validateActionContract({
      tool_id: "shell.exec",
      risk_tier: "SILENT",
      params: {},
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, ["unknown tool_id: shell.exec"]);
  });
});

describe("Gemini review regressions: canonical trimmed copy", () => {
  it("trims params and approval_token in the validated action", () => {
    const result = validateActionContract({
      tool_id: "wp.backup_or_update_site",
      risk_tier: "CONFIRMED",
      params: { site_id: "  site-1  ", operation: " backup " },
      approval_token: "  token-123  ",
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.params, { site_id: "site-1", operation: "backup" });
    assert.equal(result.value.approval_token, "token-123");
  });

  it("trims event source, summary, and suggested_params", () => {
    const result = validateEventContract({
      source: "  kella ",
      severity: "critical",
      summary: "  Brute-force burst detected  ",
      suggested_tool_id: "kella.block_ip",
      suggested_params: { ip: " 203.0.113.10 " },
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.source, "kella");
    assert.equal(result.value.summary, "Brute-force burst detected");
    assert.deepEqual(result.value.suggested_params, { ip: "203.0.113.10" });
  });

  it("trims character sync strings", () => {
    const result = validateCharacterSyncContract({
      mood: "asking",
      bubble_text: "  Approve?  ",
      pending_approvals: [
        {
          id: " appr-1 ",
          tool_id: "kella.block_ip",
          summary: " Block 203.0.113.10 ",
          expires_at: "2026-12-20T03:33:00.000Z",
        },
      ],
      offline_brief: [
        {
          severity: "warn",
          summary: " Mail queue growing ",
          created_at: "2026-12-20T03:00:00.000Z",
        },
      ],
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.bubble_text, "Approve?");
    assert.equal(result.value.pending_approvals[0].id, "appr-1");
    assert.equal(result.value.pending_approvals[0].summary, "Block 203.0.113.10");
    assert.equal(result.value.offline_brief[0].summary, "Mail queue growing");
  });
});

describe("Gemini review regressions: event suggested tool", () => {
  it("accepts suggested_tool_id without suggested_params", () => {
    const result = validateEventContract({
      source: "kella",
      severity: "warn",
      summary: "Suspicious login burst",
      suggested_tool_id: "kella.block_ip",
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.suggested_tool_id, "kella.block_ip");
    assert.equal("suggested_params" in result.value, false);
  });
});
