import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_TOOLS, PC_TOOLS } from "@guardko/contracts";
import { PcCommandBus, validatePcParams } from "../dist/pcCommands.js";
import { ConnectorRegistry } from "../dist/connectors.js";
import { KellaGate } from "../dist/kellaGate.js";

test("catalog: pc.read SILENT, pc.action CONFIRMED, 25 tools", () => {
  assert.equal(PC_TOOLS.length, 2); assert.equal(ALL_TOOLS.length, 25);
  assert.equal(ALL_TOOLS.find((t) => t.id === "pc.action").risk, "CONFIRMED");
});
test("typed actions + secret block + url guard", () => {
  assert.equal(validatePcParams("pc.action", { action: "navigate", url: "https://example.com" }), null);
  assert.match(validatePcParams("pc.action", { action: "eval" }), /action must be/);
  assert.match(validatePcParams("pc.action", { action: "fill", selector: "#password", text: "x" }), /secret/);
  assert.match(validatePcParams("pc.action", { action: "navigate", url: "file:///etc/passwd" }), /http/);
  assert.match(validatePcParams("pc.action", { action: "key", key: "ctrl+alt+Delete" }), /allowlist/);
  assert.match(validatePcParams("pc.action", { action: "click", mode: "isolated" }), /selector/);
  // Live test: Edge / open_app + Downloads CV, full_pc only.
  assert.equal(validatePcParams("pc.action", { action: "open_app", mode: "full_pc", app: "edge" }), null);
  assert.match(validatePcParams("pc.action", { action: "open_app", mode: "isolated", app: "edge" }), /full_pc/);
  assert.match(validatePcParams("pc.action", { action: "open_app", mode: "full_pc", app: "cmd" }), /app must be/);
  assert.match(validatePcParams("pc.action", { action: "open_app", mode: "full_pc", app: "notepad", url: "https://x.com" }), /browser/);
  assert.equal(validatePcParams("pc.read", { mode: "full_pc", read_query: "downloads_first_pdf" }), null);
  assert.match(validatePcParams("pc.read", { mode: "isolated", read_query: "downloads_first_pdf" }), /full_pc/);
  assert.equal(validatePcParams("pc.action", { action: "upload_cv_downloads", mode: "full_pc", element_name: "CV.pdf" }), null);
  assert.match(validatePcParams("pc.action", { action: "upload_cv_downloads", mode: "full_pc", element_name: "../secret.pdf" }), /filename/);
});
test("bus: poll claim once, result resolves, desktop presence", async () => {
  const bus = new PcCommandBus();
  assert.equal(bus.desktopSeenRecently, false);
  bus.poll(); assert.equal(bus.desktopSeenRecently, true);
  const waiting = bus.enqueueAndWait("pc.read", {}, 5000);
  const [cmd] = bus.poll();
  assert.equal(cmd.params.mode, "isolated");
  assert.equal(bus.poll().length, 0);
  assert.equal(bus.submitResult(cmd.command_id, { ok: true, output: { title: "x" } }), true);
  assert.equal(bus.submitResult(cmd.command_id, { ok: true }), false);
  assert.equal((await waiting).result.output.title, "x");
});
test("gate: pc.action needs approval; executor honest when desktop offline", async () => {
  const registry = new ConnectorRegistry({});
  const gate = new KellaGate({ secret: "test-approval-secret-0123456789abcdef" });
  const r = await gate.execute({ tool_id: "pc.action", risk_tier: "CONFIRMED",
    params: { action: "click", selector: "#go", element_name: "Go" } }, registry.executor);
  assert.notEqual(r.decision, "ALLOW");
  const offline = await registry.execute({ tool_id: "pc.read", risk_tier: "SILENT", params: {} });
  assert.equal(offline.ok, false); assert.equal(offline.error.code, "desktop_not_connected");
});
import { PcCommandBus as Bus2, coord, normalizePcParams, truncateOutput } from "../dist/pcCommands.js";
import { sanitizeParams } from "../dist/sanitize.js";
test("numeric string coords accepted + normalized; junk rejected", () => {
  assert.equal(coord("120"), 120); assert.equal(coord("-3.5"), -3.5);
  assert.equal(coord("12px"), null); assert.equal(coord(""), null);
  assert.equal(validatePcParams("pc.action", { action: "click", mode: "full_pc", x: "100", y: "200" }), null);
  assert.deepEqual(normalizePcParams({ x: "100", y: "2" }), { x: 100, y: 2, mode: "isolated" });
  assert.match(validatePcParams("pc.action", { action: "click", mode: "full_pc", x: "a", y: "2" }), /requires x\/y/);
});
test("sanitize allowlist covers pc params, blocks junk", () => {
  assert.equal(sanitizeParams({ mode: "full_pc", action: "click", x: "100", y: "200", element_name: "Go" }).ok, true);
  assert.equal(sanitizeParams({ action: "navigate", url: "https://example.com/a?b=1" }).ok, true);
  assert.equal(sanitizeParams({ mode: "root", action: "click" }).ok, false);
  assert.equal(sanitizeParams({ x: "1;rm" }).ok, false);
});
test("submitResult truncation never throws", async () => {
  const bus = new Bus2(); bus.poll();
  const waiting = bus.enqueueAndWait("pc.read", {}, 5000);
  const [cmd] = bus.poll();
  const big = { text: "x".repeat(60000) };
  assert.equal(bus.submitResult(cmd.command_id, { ok: true, output: big }), true);
  const r = await waiting; assert.equal(r.result.output.truncated, true);
  assert.equal(truncateOutput({ a: 1 }).a, 1);
});
test("E2E gate: pc.action approval -> bus -> desktop result", async () => {
  const bus = new Bus2(); bus.poll();
  const registry = new ConnectorRegistry({ pcCommands: bus });
  const { InMemoryAuditLog } = await import("../dist/index.js");
  const gate = new KellaGate({ secret: "test-approval-secret-0123456789abcdef", auditLog: new InMemoryAuditLog() });
  const action = { tool_id: "pc.action", risk_tier: "CONFIRMED",
    params: { action: "click", mode: "full_pc", x: "100", y: "200", element_name: "Go" } };
  const noToken = await gate.execute(action, registry.executor);
  assert.equal(noToken.decision, "NEEDS_APPROVAL");
  const issued = await gate.requestApprovalAsync(action);
  assert.equal(issued.ok, true);
  const execP = gate.execute({ ...action, approval_token: issued.approval_token }, registry.executor);
  await new Promise((r) => setTimeout(r, 20));
  const [cmd] = bus.poll();
  assert.equal(cmd.params.x, 100); assert.equal(typeof cmd.params.y, "number");
  bus.submitResult(cmd.command_id, { ok: true, output: { executed: true } });
  const done = await execP;
  assert.equal(done.decision, "ALLOW"); assert.equal(done.success, true);
});
test("git tool: typed allowlist, folder validate, Confirm gate", async () => {
  assert.equal(validatePcParams("pc.action", { action: "git_init", mode: "full_pc", folder: "D:\\my-project" }), null);
  assert.match(validatePcParams("pc.action", { action: "git_init", mode: "isolated", folder: "D:\\x" }), /full_pc/);
  assert.match(validatePcParams("pc.action", { action: "git_push", mode: "full_pc", folder: "C:\\Windows\\System32" }), /folder/);
  assert.match(validatePcParams("pc.action", { action: "git_push", mode: "full_pc", folder: "D:\\x\\..\\y" }), /folder/);
  assert.match(validatePcParams("pc.action", { action: "git_commit", mode: "full_pc", folder: "D:\\x" }), /commit_message/);
  assert.equal(validatePcParams("pc.action", { action: "git_commit", mode: "full_pc", folder: "D:\\x", commit_message: "feat: first" }), null);
  assert.match(validatePcParams("pc.action", { action: "git_push", mode: "full_pc", folder: "D:\\x", remote_url: "https://user:tok@github.com/a/b.git" }), /remote_url/);
  assert.equal(validatePcParams("pc.action", { action: "git_push", mode: "full_pc", folder: "D:\\x", remote_url: "https://github.com/devshohag/x.git", branch: "main" }), null);
  assert.equal(validatePcParams("pc.read", { mode: "full_pc", read_query: "git_status", folder: "D:\\x" }), null);
  assert.equal(sanitizeParams({ action: "git_push", mode: "full_pc", folder: "D:\\my-project", branch: "main", remote_url: "https://github.com/a/b.git", commit_message: "feat: x" }).ok, true);
  assert.equal(sanitizeParams({ folder: "D:\\x; rm -rf" }).ok, false);
  const gate = new KellaGate({ secret: "test-approval-secret-0123456789abcdef" });
  const r = await gate.execute({ tool_id: "pc.action", risk_tier: "CONFIRMED",
    params: { action: "git_push", mode: "full_pc", folder: "D:\\x" } }, async () => ({ ok: true }));
  assert.notEqual(r.decision, "ALLOW");
});

test("Downloads: mode omitted inferred full_pc; product mock never fakes PC", async () => {
  assert.equal(validatePcParams("pc.read", { read_query: "downloads_first_pdf" }), null);
  assert.equal(normalizePcParams({ read_query: "downloads_first_pdf" }, "pc.read").mode, "full_pc");
  const bus = new Bus2(); bus.poll();
  const registry = new ConnectorRegistry({ mockAll: true, pcCommands: bus });
  assert.equal(registry.describe().pc, "live");
  const waiting = registry.execute({ tool_id: "pc.read", risk_tier: "SILENT",
    params: { read_query: "downloads_first_pdf" } });
  const [cmd] = bus.poll();
  assert.equal(cmd.params.mode, "full_pc");
  bus.submitResult(cmd.command_id, { ok: true, output: { first_pdf: { filename: "CV.pdf" } } });
  const r = await waiting;
  assert.equal(r.ok, true); assert.equal(r.mock, false);
  assert.equal(r.data.first_pdf.filename, "CV.pdf");
});
