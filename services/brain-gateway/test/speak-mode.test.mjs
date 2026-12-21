import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ApiRouter, llmSettingsFromEnv, parseJobsIntent, repairSpeechText }
  from "../dist/index.js";
import { JobFinder } from "../dist/jobFinder.js";
import { PersonalAssistant } from "../dist/personalAssistant.js";
import { ConnectorRegistry } from "../dist/connectors.js";

// Mouse live 2026-12-21: ASP.NET job search answered "mock mode,
// no job found" + LinkedIn link only, and "koro" follow-up asked
// again. Jobs are public APIs with no key/config, so product
// mock mode must never fake them (same rule as local PC).
test("jobs.search stays live public API even in mockAll", async () => {
  const fetchImpl = async (url) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(String(url).includes("remotive")
      ? { jobs: [{ title: "ASP.NET Developer", company_name: "Acme",
          candidate_required_location: "Worldwide",
          url: "https://remotive.com/jobs/9" }] }
      : String(url).includes("arbeitnow") ? { data: [] }
      : String(url).includes("remoteok") ? [{}]
      : { jobs: [] }),
  });
  const assistant = new PersonalAssistant({
    mockAll: true, jobs: new JobFinder({ fetchImpl }),
  });
  assert.equal(assistant.describe().jobs, "live");
  const r = await assistant.execute({ tool_id: "jobs.search",
    risk_tier: "SILENT", params: { query: "ASP.NET developer" } });
  assert.equal(r.ok, true);
  assert.equal(r.mock, false);
  assert.equal(r.data.jobs.length, 1);
  assert.match(r.data.jobs[0].title, /ASP\.NET/);
  assert.match(r.data.linkedin_search_url, /linkedin\.com\/jobs\/search/);
  // Registry describe agrees: jobs live while kella mock.
  const reg = new ConnectorRegistry({ mockAll: true, personalAssistant: assistant });
  assert.equal(reg.describe().jobs, "live");
  assert.equal(reg.describe().kella, "mock");
});

test("jobs intent: linked/serrch mishearing + koro follow-up", async () => {
  const heard = parseJobsIntent(
    "edges theke linked open ache tui job serrch korte pari asp .net er ?");
  assert.ok(heard);
  assert.match(heard.query, /asp/i);
  assert.match(heard.query, /\.net/i);
  const follow = parseJobsIntent("koro", [
    { role: "user", text: "linkedin theke asp .net er job search korte parba?" },
    { role: "assistant", text: "ASP.NET developer job search korbo?" },
  ]);
  assert.ok(follow);
  assert.match(follow.query, /asp\.net developer/i);
  assert.equal(parseJobsIntent("koro", []), null);
  assert.equal(repairSpeechText("linked serrch koro").repaired_text,
    "LinkedIn search koro");

  // Router: follow-up executes jobs.search, zero API, live wording.
  const calls = [];
  const router = new ApiRouter(llmSettingsFromEnv({}),
    { fetchImpl: async () => { throw new Error("no API"); } });
  const reply = await router.reply({
    history: [{ role: "assistant", text: "LinkedIn-e ASP.NET job search korbo?" }],
    message: "koro",
    executeTool: async (toolId, args) => { calls.push([toolId, args]);
      return { decision: "ALLOW", mock: false, data: {
        jobs: [{ title: "ASP.NET Dev", company: "X", url: "https://x.example/1" }],
        linkedin_search_url: "https://www.linkedin.com/jobs/search/?keywords=ASP.NET",
        note_path: "data/notes/jobs.md" } }; },
  });
  assert.equal(reply.api_calls, 0);
  assert.equal(reply.mock, false);
  assert.match(reply.text, /Live public remote jobs/);
  assert.doesNotMatch(reply.text, /MOCK/);
  assert.deepEqual(calls.map((c) => c[0]), ["jobs.search"]);
});

test("speak mode wiring: explicit tap directed, loop, End", () => {
  const main = readFileSync(
    new URL("../../../apps/desktop-win/src/main.js", import.meta.url), "utf8");
  assert.match(main, /speakTurnDecision/);
  assert.match(main, /startConversation\(true\)/);
  assert.match(main, /!speakMode && state\.settings\.talkingMode/);
  const html = readFileSync(
    new URL("../../../apps/desktop-win/src/index.html", import.meta.url), "utf8");
  assert.match(html, /🎙 Speak/);
});
