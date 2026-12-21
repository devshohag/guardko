// Live screenshot bugs: create_folder confirm 2 bar, contradictory
// offline briefs, PC paused blocks typed folder, model 503/lie on
// "accept korlam", irrelevant .NET jobs, note not in D folder.
// Owner policy: create_folder/open_app auto, Confirm only risky.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainState } from "../dist/state.js";
import { KellaGate, effectiveRisk } from "../dist/kellaGate.js";
import { InMemoryAuditLog } from "../dist/auditLog.js";
import { isAcceptOrStatusAsk, acceptStatusReply } from "../dist/chatHttp.js";
import { JobFinder, matchesTechQuery } from "../dist/jobFinder.js";
import { PcSession, isLocalTypedAction } from "../../../apps/desktop-win/src/logic/pcModes.mjs";

const gate = () => new KellaGate({
  secret: "test-secret-at-least-16-chars", auditLog: new InMemoryAuditLog(),
});

test("create_folder/open_app auto-execute LOGGED, no Confirm; git_push/send stay CONFIRMED", async () => {
  const g = gate(); const ran = [];
  for (const params of [
    { action: "create_folder", mode: "full_pc", folder: "D:\\DOTNET_JOB" },
    { action: "open_app", mode: "full_pc", app: "edge", url: "https://mail.google.com/" },
  ]) {
    const r = await g.execute(
      { tool_id: "pc.action", risk_tier: "CONFIRMED", params },
      async (a) => { ran.push(a.params.action); return { ok: true }; });
    assert.equal(r.decision, "ALLOW", params.action);
    assert.equal(r.success, true);
    assert.equal(r.risk_tier, "LOGGED");
  }
  assert.deepEqual(ran, ["create_folder", "open_app"]);
  for (const [tool, params] of [
    ["pc.action", { action: "git_push", mode: "full_pc", folder: "D:\\x" }],
    ["pc.action", { action: "click", element_name: "Submit" }],
    ["mail.send", { to: "a@b.com", subject: "s", body: "b" }],
    ["jobs.apply", { to: "a@b.com", job_title: "t", company: "c", subject: "s", body: "b" }],
  ]) {
    const r = await g.execute(
      { tool_id: tool, risk_tier: "CONFIRMED", params },
      async () => { throw new Error("must not run"); });
    assert.equal(r.decision, "NEEDS_APPROVAL", tool);
  }
  assert.equal(effectiveRisk({ id: "pc.action", risk: "CONFIRMED" },
    { action: "create_folder" }), "LOGGED");
});

test("pending dedupe: D:\\\\DOTNET_JOB vs D:\\DOTNET_JOB vs no-mode = one card", () => {
  const s = new BrainState();
  const a = s.addPendingApproval({ tool_id: "pc.action", risk_tier: "CONFIRMED",
    params: { action: "git_push", mode: "full_pc", folder: "D:\\\\DOTNET_JOB" } });
  const b = s.addPendingApproval({ tool_id: "pc.action", risk_tier: "CONFIRMED",
    params: { action: "git_push", folder: "d:\\dotnet_job" } });
  assert.equal(a.ok && b.ok, true);
  assert.equal(b.deduplicated, true);
  assert.equal(s.listPendingRecords().length, 1);
});

test("brief supersede: executed vs NOT executed same action never both", () => {
  const s = new BrainState();
  s.addBriefEntry("warn", "Approved via api but NOT executed (connector failed): pc.action folder=D:\\\\DOTNET_JOB action=create_folder");
  s.addBriefEntry("info", "Approved via api and executed: pc.action folder=D:\\DOTNET_JOB action=create_folder");
  s.addBriefEntry("info", "Approved via api and executed: pc.action folder=D:\\DOTNET_JOB action=create_folder");
  const brief = s.characterState().offline_brief;
  assert.equal(brief.length, 1);
  assert.match(brief[0].summary, /and executed/);
});

test("accept/status deterministic exact truth, no model", () => {
  for (const m of ["accept korlam", "accept korlam dekh", "2 bar confirm korchi",
    "folder hoiche?", "ki obostha"]) assert.equal(isAcceptOrStatusAsk(m), true, m);
  const s = new BrainState();
  assert.match(acceptStatusReply(s), /pending Confirm card নাই/);
  s.recordActionOutcome("pc.action action=create_folder folder=D:\\DOTNET_JOB", true);
  assert.match(acceptStatusReply(s), /হইছে/);
  s.recordActionOutcome("pc.action action=create_folder folder=D:\\X", false, "PC paused");
  const fail = acceptStatusReply(s);
  assert.match(fail, /হয় নাই/); assert.match(fail, /PC paused/);
});

test("mouse pause does not block typed local actions, stop blocks all", () => {
  const pc = new PcSession(); pc.begin("full_pc create_folder"); pc.paused = true;
  assert.equal(isLocalTypedAction("create_folder"), true);
  assert.equal(pc.blockedFor("create_folder"), false);
  assert.equal(pc.blockedFor("open_app"), false);
  assert.equal(pc.blockedFor("click"), true);
  pc.stop();
  assert.equal(pc.blockedFor("create_folder"), true);
});

test(".NET filter drops developer-only, note numbered in given folder", async () => {
  assert.equal(matchesTechQuery("ASP.NET developer", "Senior Developer Acme"), false);
  assert.equal(matchesTechQuery("ASP.NET developer", "C# Developer Acme"), true);
  const dir = await mkdtemp(join(tmpdir(), "guardko-jobs-"));
  const fetchImpl = async (url) => ({
    ok: true, headers: { get: () => null },
    text: async () => JSON.stringify(String(url).includes("himalayas")
      ? { jobs: [
          { title: "ASP.NET Developer", companyName: "Good", applicationLink: "https://x.example/1" },
          { title: "Marketing Developer", companyName: "Bad", applicationLink: "https://x.example/2" },
          { title: "React Developer", companyName: "Bad2", applicationLink: "https://x.example/3" },
        ] }
      : String(url).includes("remotive") ? { jobs: [] }
      : String(url).includes("arbeitnow") ? { data: [] } : [{}]),
  });
  const r = await new JobFinder({ fetchImpl }).search("ASP.NET developer", undefined, dir);
  assert.deepEqual(r.jobs.map((j) => j.company), ["Good"]);
  assert.equal(r.note_path, join(dir, "job-shortlist.md"));
  const note = await readFile(r.note_path, "utf8");
  assert.match(note, /1\. \*\*ASP\.NET Developer\*\*/);
  assert.doesNotMatch(note, /Marketing|React/);
});
