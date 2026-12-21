import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiRouter, llmSettingsFromEnv, parseCreateFolderIntent }
  from "../dist/index.js";
import { validatePcParams, normalizePcParams } from "../dist/pcCommands.js";
import { sanitizeParams } from "../dist/sanitize.js";
import { LLM_SYSTEM_PROMPT } from "../dist/llmGemini.js";

// Mouse live 2026-12-22: "local a fodler banate paris" -> model
// refused ("use Explorer yourself"). No create_folder tool existed.
test("create_folder typed action: full_pc only, path validated", () => {
  assert.equal(validatePcParams("pc.action",
    { action: "create_folder", mode: "full_pc", folder: "D:\\test" }), null);
  // Mode omitted -> inferred full_pc (desktop still enforces opt-in).
  assert.equal(validatePcParams("pc.action",
    { action: "create_folder", folder: "D:\\projects\\new-app" }), null);
  assert.equal(normalizePcParams({ action: "create_folder", folder: "D:\\test" }).mode,
    "full_pc");
  assert.match(validatePcParams("pc.action",
    { action: "create_folder", mode: "isolated", folder: "D:\\test" }), /full_pc/);
  assert.match(validatePcParams("pc.action",
    { action: "create_folder", mode: "full_pc", folder: "C:\\Windows\\evil" }), /folder/);
  assert.match(validatePcParams("pc.action",
    { action: "create_folder", mode: "full_pc", folder: "D:\\x\\..\\y" }), /folder/);
  assert.match(validatePcParams("pc.action",
    { action: "create_folder", mode: "full_pc", folder: "test" }), /folder/);
  assert.equal(sanitizeParams(
    { action: "create_folder", mode: "full_pc", folder: "D:\\test" }).ok, true);
  assert.match(LLM_SYSTEM_PROMPT, /CREATE FOLDER/);
  assert.match(LLM_SYSTEM_PROMPT, /NEVER refuse/);
});

test("folder intent: Banglish/Bangla/English, name+drive, explicit path", () => {
  assert.deepEqual(parseCreateFolderIntent("D drive-e test folder banau"),
    { folder: "D:\\test" });
  assert.deepEqual(parseCreateFolderIntent("local a fodler banate paris"),
    { folder: null });
  assert.deepEqual(parseCreateFolderIntent("D:\\my-project folder banau"),
    { folder: "D:\\my-project" });
  assert.deepEqual(parseCreateFolderIntent("create folder notes on E drive"),
    { folder: "E:\\notes" });
  assert.deepEqual(parseCreateFolderIntent("test name-e ekta folder banau"),
    { folder: "D:\\test" });
  assert.equal(parseCreateFolderIntent("folder ta kholo"), null);
  assert.equal(parseCreateFolderIntent("gmail open koro"), null);
});

test("router: folder banau -> pc.action Confirm, zero API; no name asks", async () => {
  const calls = [];
  const router = new ApiRouter(llmSettingsFromEnv({}));
  const reply = await router.reply({
    history: [], message: "D drive-e test folder banau",
    executeTool: async (toolId, params) => {
      calls.push([toolId, params]);
      return { decision: "NEEDS_APPROVAL", needs_approval: true };
    },
  });
  assert.deepEqual(calls, [["pc.action",
    { action: "create_folder", mode: "full_pc", folder: "D:\\test" }]]);
  assert.equal(reply.api_calls, 0);
  assert.match(reply.text, /Confirm/);
  assert.match(reply.text, /D:\\test/);

  const calls2 = [];
  const ask = await router.reply({
    history: [], message: "vai local a fodler banate paris",
    executeTool: async (toolId, params) => { calls2.push([toolId, params]); return {}; },
  });
  assert.equal(calls2.length, 0);
  assert.equal(ask.api_calls, 0);
  assert.match(ask.text, /নাম/);
});

test("desktop pcModes: create_folder needs full_pc opt-in", async () => {
  const { validatePcCommand } =
    await import("../../../apps/desktop-win/src/logic/pcModes.mjs");
  const cmd = { tool_id: "pc.action",
    params: { action: "create_folder", mode: "full_pc", folder: "D:\\test" } };
  assert.equal(validatePcCommand(cmd, "full_pc").ok, true);
  assert.equal(validatePcCommand(cmd, "isolated").ok, false);
  assert.equal(validatePcCommand({ tool_id: "pc.action",
    params: { action: "create_folder", mode: "isolated", folder: "D:\\test" } },
    "full_pc").ok, false);
  assert.equal(validatePcCommand({ tool_id: "pc.action",
    params: { action: "create_folder", mode: "full_pc", folder: "C:\\Windows\\evil" } },
    "full_pc").ok, false);
});
