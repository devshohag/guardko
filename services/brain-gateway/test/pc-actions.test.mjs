import test from "node:test";
import assert from "node:assert/strict";
import { classifyPcOutcome, validatePcParams } from "../dist/pcCommands.js";
import { outcomeFromGateBody } from "../dist/realtimeSession.js";
import { validatePcCommand, isLocalTypedAction } from "../../../apps/desktop-win/src/logic/pcModes.mjs";

test("pc-actions: outcome done only with OS readback verified", () => {
  assert.equal(classifyPcOutcome({ ok: true, output: { verified: true } }), "done");
  assert.equal(classifyPcOutcome({ ok: true, output: { dispatched: true } }), "unverified");
  assert.equal(classifyPcOutcome({ ok: true, output: { verified: false } }), "unverified");
  assert.equal(classifyPcOutcome({ ok: false, error: "x" }), "failed");
  assert.equal(outcomeFromGateBody({ decision: "ALLOW", success: true, data: { outcome: "unverified" } }), "unverified");
  assert.equal(outcomeFromGateBody({ decision: "ALLOW", success: true, data: { outcome: "done" } }), "done");
});

test("pc-actions: open_folder/write_note validation", () => {
  assert.equal(validatePcParams("pc.action", { action: "open_folder", mode: "full_pc", folder: "D:\\DOTNET_JOB" }), null);
  assert.match(validatePcParams("pc.action", { action: "open_folder", mode: "isolated", folder: "D:\\x" }), /full_pc/);
  assert.equal(validatePcParams("pc.action", { action: "write_note", mode: "full_pc", folder: "D:\\DOTNET_JOB", filename: "job-shortlist.md", text: "1. job" }), null);
  assert.match(validatePcParams("pc.action", { action: "write_note", mode: "full_pc", folder: "D:\\x", filename: "..\\evil.md", text: "x" }), /filename/);
  assert.match(validatePcParams("pc.action", { action: "write_note", mode: "full_pc", folder: "C:\\Windows", filename: "a.md", text: "x" }), /folder/);
  assert.match(validatePcParams("pc.action", { action: "write_note", mode: "full_pc", folder: "D:\\x", filename: "a.exe", text: "x" }), /filename/);
});

test("pc-actions: desktop mirror + local typed (no mouse-pause block)", () => {
  const cmd = { tool_id: "pc.action", params: { action: "write_note", mode: "full_pc", folder: "D:\\DOTNET_JOB", filename: "note.md", text: "hi" } };
  assert.equal(validatePcCommand(cmd, "full_pc").ok, true);
  assert.equal(validatePcCommand(cmd, "isolated").ok, false);
  assert.equal(isLocalTypedAction("write_note"), true);
  assert.equal(isLocalTypedAction("open_folder"), true);
});
