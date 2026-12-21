import test from "node:test";
import assert from "node:assert/strict";
import { runToolBench, TOOL_BENCH_CASES, classifyToolIntent } from "../dist/toolBench.js";
import { matchAppName, matchInstalledApp, parseOpenAppIntent } from "../dist/appMatch.js";
import { validatePcParams } from "../dist/pcCommands.js";
import { validatePcCommand, isLocalTypedAction } from "../../../apps/desktop-win/src/logic/pcModes.mjs";
import { readFileSync } from "node:fs";

test("mark-methods 1: tool-selection bench >=99% Bangla/Banglish/English", () => {
  const r = runToolBench();
  assert.ok(r.total >= 90, `bench too small: ${r.total}`);
  assert.ok(r.rate >= 0.99, `rate ${r.rate} failures ${JSON.stringify(r.failures)}`);
  for (const lang of ["bn", "banglish", "en"]) {
    assert.ok(TOOL_BENCH_CASES.some((c) => c.lang === lang), lang);
  }
  assert.equal(classifyToolIntent("gmail open koro"), "pc.open_gmail");
  assert.equal(classifyToolIntent("ekta golpo bolo"), "model");
});

test("mark-methods 2: semantic browser click/fill validation", () => {
  assert.equal(validatePcParams("pc.action", { action: "click", mode: "isolated", element_role: "button", element_name: "Search" }), null);
  assert.equal(validatePcParams("pc.action", { action: "fill", mode: "isolated", element_role: "searchbox", placeholder: "Search jobs", text: "asp.net" }), null);
  assert.match(validatePcParams("pc.action", { action: "click", mode: "isolated", element_role: "evil", element_name: "x" }), /element_role/);
  assert.match(validatePcParams("pc.action", { action: "fill", mode: "isolated", placeholder: "Password", text: "x" }), /secret/);
  assert.match(validatePcParams("pc.action", { action: "fill", mode: "isolated", text: "x" }), /fill requires/);
  const rust = readFileSync(new URL("../../../apps/desktop-win/src-tauri/src/pc.rs", import.meta.url), "utf8");
  assert.match(rust, /aria-label/); assert.match(rust, /placeholder/); assert.match(rust, /roleOf/);
});

test("mark-methods 3: installed app-match + raise-dont-duplicate", () => {
  assert.equal(matchAppName("vs code kholo"), "vscode");
  assert.equal(matchAppName("ক্যালকুলেটর চালু করো"), "calculator");
  assert.equal(matchAppName("microsoft word open"), "word");
  assert.equal(matchAppName("unknown app"), null);
  assert.deepEqual(matchInstalledApp("code editor", ["Visual Studio Code", "Spotify"]),
    { app: "vscode", installedName: "Visual Studio Code" });
  assert.equal(matchInstalledApp("vscode", ["Spotify"]), null);
  assert.deepEqual(parseOpenAppIntent("notepad kholo"), { app: "notepad" });
  assert.equal(parseOpenAppIntent("gmail kholo"), null);
  const rust = readFileSync(new URL("../../../apps/desktop-win/src-tauri/src/pc.rs", import.meta.url), "utf8");
  assert.match(rust, /already_running/); assert.match(rust, /tasklist/);
});

test("mark-methods 4: file trash/undo validation, never hard delete", () => {
  assert.equal(validatePcParams("pc.action", { action: "trash_file", mode: "full_pc", folder: "D:\\DOTNET_JOB\\old.md" }), null);
  assert.match(validatePcParams("pc.action", { action: "trash_file", mode: "isolated", folder: "D:\\x.md" }), /full_pc/);
  assert.match(validatePcParams("pc.action", { action: "trash_file", mode: "full_pc", folder: "C:\\Windows\\x" }), /folder/);
  assert.equal(validatePcParams("pc.action", { action: "undo_file", mode: "full_pc", folder: "D:\\DOTNET_JOB" }), null);
  const cmd = { tool_id: "pc.action", params: { action: "undo_file", mode: "full_pc", folder: "D:\\DOTNET_JOB" } };
  assert.equal(validatePcCommand(cmd, "full_pc").ok, true);
  assert.equal(isLocalTypedAction("undo_file"), true);
  const rust = readFileSync(new URL("../../../apps/desktop-win/src-tauri/src/pc.rs", import.meta.url), "utf8");
  assert.match(rust, /\.guardko-trash/); assert.match(rust, /manifest\.jsonl/);
  assert.doesNotMatch(rust, /remove_file|remove_dir_all/);
});
