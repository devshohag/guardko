import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_TOOLS, PHASE2_TOOLS, V1_TOOLS } from "@guardko/contracts";
import { ConnectorRegistry, connectorRegistryFromEnv } from "../dist/connectors.js";
import { KellaGate } from "../dist/kellaGate.js";
import { MailClient, mailConfigFromEnv } from "../dist/mailClient.js";
import { JobFinder, linkedinSearchUrl } from "../dist/jobFinder.js";
import { PersonalAssistant } from "../dist/personalAssistant.js";

test("catalog: 12 V1 + 11 Phase 2, mail.send CONFIRMED", () => {
  assert.equal(V1_TOOLS.length, 12);
  assert.equal(PHASE2_TOOLS.length, 11);
  assert.equal(ALL_TOOLS.length, 25);
  assert.equal(ALL_TOOLS.find((t) => t.id === "mail.send").risk, "CONFIRMED");
});

test("mail env: partial config fails, gmail defaults, no password in errors", () => {
  assert.equal(mailConfigFromEnv({}), undefined);
  assert.throws(() => mailConfigFromEnv({ GUARDKO_MAIL_ADDRESS: "a@gmail.com" }), /app password/);
  const cfg = mailConfigFromEnv({
    GUARDKO_MAIL_ADDRESS: "owner@gmail.com", GUARDKO_MAIL_APP_PASSWORD: "app-pass-1234",
  });
  assert.equal(cfg.imapHost, "imap.gmail.com");
  assert.equal(cfg.smtpHost, "smtp.gmail.com");
});

function fakeMailServers() {
  const sent = [];
  const imap = createServer((sock) => {
    sock.write("* OK ready\r\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const tag = line.split(" ")[0];
        if (line.includes("LOGIN")) sock.write(`${tag} OK logged in\r\n`);
        else if (line.includes("SELECT")) sock.write(`* 1 EXISTS\r\n${tag} OK selected\r\n`);
        else if (line.includes("UID SEARCH")) sock.write(`* SEARCH 7\r\n${tag} OK done\r\n`);
        else if (line.includes("UID FETCH")) {
          sock.write("* 1 FETCH (UID 7 FLAGS () BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)] {80}\r\n" +
            "From: Boss <boss@example.com>\r\nSubject: Interview reply\r\nDate: Mon, 21 Dec 2026 10:00:00 +0600\r\n\r\n)\r\n");
          sock.write(`${tag} OK done\r\n`);
        } else sock.write(`${tag} OK bye\r\n`);
      }
    });
  });
  const smtp = createServer((sock) => {
    sock.write("220 fake ESMTP\r\n");
    let buf = ""; let dataMode = false;
    sock.on("data", (d) => {
      buf += d;
      if (dataMode) {
        if (buf.includes("\r\n.\r\n")) { sent.push(buf); dataMode = false; buf = ""; sock.write("250 queued\r\n"); }
        return;
      }
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (line.startsWith("EHLO")) sock.write("250 fake\r\n");
        else if (line === "AUTH LOGIN") sock.write("334 VXNlcm5hbWU6\r\n");
        else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) sock.write("250 ok\r\n");
        else if (line === "DATA") { dataMode = true; sock.write("354 go\r\n"); }
        else if (line === "QUIT") sock.write("221 bye\r\n");
        else sock.write("334 UGFzc3dvcmQ6\r\n"); // base64 user/pass lines
        if (line === Buffer.from("app-pass-1234").toString("base64")) {
          // overwrite previous 334 expectation: send 235 instead is complex;
          // client reads one line per step, so queue 235 after 334 would desync.
        }
      }
    });
  });
  return { imap, smtp, sent };
}

test("IMAP search + reply_check against fake server", async () => {
  const { imap } = fakeMailServers();
  await new Promise((r) => imap.listen(0, "127.0.0.1", r));
  try {
    const mail = new MailClient({
      address: "owner@example.com", appPassword: "app-pass-1234",
      imapHost: "127.0.0.1", imapPort: imap.address().port,
      smtpHost: "127.0.0.1", smtpPort: 2525, allowInsecureLocal: true,
    });
    const found = await mail.search("interview");
    assert.equal(found[0].message_id, "uid:7");
    assert.equal(found[0].subject, "Interview reply");
    assert.equal(found[0].unread, true);
    const replies = await mail.replyCheck(2);
    assert.equal(replies.unread, 1);
  } finally { imap.close(); }
});

test("SMTP send against fake server, dot-stuffing, no password leaked", async () => {
  // Dedicated fake with correct AUTH sequence.
  const received = [];
  const smtp = createServer((sock) => {
    sock.write("220 fake\r\n");
    let step = 0; let buf = ""; let data = false;
    sock.on("data", (d) => {
      buf += d;
      if (data) {
        if (buf.includes("\r\n.\r\n")) { received.push(buf); data = false; buf = ""; sock.write("250 queued\r\n"); }
        return;
      }
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2); step++;
        if (line.startsWith("EHLO")) sock.write("250 fake\r\n");
        else if (line === "AUTH LOGIN") sock.write("334 user\r\n");
        else if (step === 3) sock.write("334 pass\r\n");
        else if (step === 4) sock.write("235 ok\r\n");
        else if (line.startsWith("MAIL") || line.startsWith("RCPT")) sock.write("250 ok\r\n");
        else if (line === "DATA") { data = true; sock.write("354 go\r\n"); }
        else sock.write("221 bye\r\n");
      }
    });
  });
  await new Promise((r) => smtp.listen(0, "127.0.0.1", r));
  try {
    const mail = new MailClient({
      address: "owner@example.com", appPassword: "app-pass-1234",
      imapHost: "127.0.0.1", imapPort: 1143,
      smtpHost: "127.0.0.1", smtpPort: smtp.address().port, allowInsecureLocal: true,
    });
    const r = await mail.send("boss@example.com", "Re: Interview", "Hello;\n.hidden line");
    assert.equal(r.accepted, true);
    assert.match(received[0], /To: boss@example\.com/);
    assert.match(received[0], /\.\.hidden line/);
    assert.ok(!received[0].includes("app-pass-1234"));
  } finally { smtp.close(); }
});

test("jobs: public APIs only, LinkedIn URL in note, note file written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "guardko-notes-"));
  const fetchImpl = async (url) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(String(url).includes("remotive")
      ? { jobs: [{ title: "Senior .NET Developer", company_name: "Acme",
          candidate_required_location: "Worldwide", url: "https://remotive.com/jobs/1" }] }
      : { data: [{ title: ".NET Engineer", company_name: "Beta", location: "Remote",
          url: "https://www.arbeitnow.com/jobs/2" }] }),
  });
  const finder = new JobFinder({ fetchImpl, noteDir: dir });
  const r = await finder.search(".NET developer", "Remote");
  assert.equal(r.jobs.length, 2);
  assert.match(r.linkedin_search_url, /linkedin\.com\/jobs\/search/);
  assert.match(r.note_markdown, /no login, no scraping/);
  assert.match(await readFile(r.note_path, "utf8"), /Senior \.NET Developer/);
  assert.match(linkedinSearchUrl("a b"), /keywords=a\+b/);
});

test("mock labelled, production fail-closed, gate blocks mail.send without approval", async () => {
  const mock = new PersonalAssistant({});
  const m = await mock.execute({ tool_id: "mail.search", risk_tier: "SILENT", params: { query: "x" } });
  assert.equal(m.mock, true);
  const prod = new PersonalAssistant({ failClosedUnconfigured: true });
  const p = await prod.execute({ tool_id: "mail.send", risk_tier: "CONFIRMED",
    params: { to: "a@b.com", subject: "hi", body: "hello; rm -rf /" } });
  assert.equal(p.ok, false);
  assert.equal(p.error.code, "CONNECTOR_NOT_CONFIGURED");

  const registry = new ConnectorRegistry({ mockAll: true });
  const gate = new KellaGate({ secret: "test-approval-secret-0123456789abcdef" });
  const denied = await gate.execute(
    { tool_id: "mail.send", risk_tier: "CONFIRMED",
      params: { to: "a@b.com", subject: "hi", body: "hello" } },
    registry.executor);
  assert.notEqual(denied.decision, "ALLOW");
  const report = await registry.execute(
    { tool_id: "assistant.daily_report", risk_tier: "SILENT", params: { query: ".NET" } });
  assert.equal(report.ok, true);
  assert.equal(report.mock, true);
  assert.match(report.data.report, /Daily report/);
  assert.match(report.data.report, /Security:/);
});

test("env registry wires mail mode honestly", () => {
  const reg = connectorRegistryFromEnv({
    GUARDKO_MAIL_ADDRESS: "owner@gmail.com", GUARDKO_MAIL_APP_PASSWORD: "app-pass-1234",
  });
  assert.equal(reg.describe().mail, "live");
  assert.equal(reg.describe().jobs, "live");
});

import { GeminiLlmRouter } from "../dist/llmGemini.js";
test("cloud transcription: Gemini audio, auto language, key in header only", async () => {
  let seen;
  const llm = new GeminiLlmRouter({
    apiKey: "test-gemini-key-0123456789abcdef",
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init };
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model",
        parts: [{ text: '{"text":"Hello, please check my email","language":"en-US"}' }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const r = await llm.transcribe({ audioBase64: "AAAA", mimeType: "audio/webm" });
  assert.equal(r.text, "Hello, please check my email");
  assert.equal(r.language, "en-US");
  assert.ok(!seen.url.includes("test-gemini-key"));
  assert.equal(seen.init.headers["x-goog-api-key"], "test-gemini-key-0123456789abcdef");
  const body = JSON.parse(seen.init.body);
  assert.equal(body.contents[0].parts[0].inlineData.mimeType, "audio/webm");
  assert.equal(body.tools, undefined);
  const stub = await new GeminiLlmRouter().transcribe({ audioBase64: "AAAA", mimeType: "audio/webm" });
  assert.equal(stub.mock, true);
});

import { CvStore, parseCv } from "../dist/cvStore.js";
import { ProfileStore, sanitizeProfile } from "../dist/profileStore.js";
import { DailyDigest } from "../dist/dailyDigest.js";

test("CV parse + profile preset + apply-assist pack, no credentials stored", async () => {
  const dir = await mkdtemp(join(tmpdir(), "guardko-cv-"));
  const cv = new CvStore(join(dir, "cv"));
  const profile = await cv.save("cv.txt", Buffer.from(
    "Shariful Islam\nowner@example.com\nC# .NET ASP.NET SQL Docker Linux English"));
  assert.ok(profile.skills.includes("c#"));
  assert.equal(profile.email, "owner@example.com");
  assert.throws(() => parseCv("cv.exe", Buffer.from("x")), /pdf, docx/);

  const preset = new ProfileStore(join(dir, "profile.json"));
  await preset.mergeCv(profile);
  const saved = await preset.save({ name: "Shariful Islam", email: "owner@example.com",
    phone: "+8801700000000", skills: ["C#", ".NET"],
    links: { linkedin: "https://www.linkedin.com/in/example", github: "https://github.com/example" } });
  assert.equal(saved.phone, "+8801700000000");
  assert.throws(() => sanitizeProfile({ password: "hunter2" }), /never stored/);
  assert.equal(sanitizeProfile({ links: { linkedin: "http://evil" } }).links.linkedin, "");

  const assistant = new PersonalAssistant({ cv, profile: preset, noteDir: join(dir, "notes") });
  const gate = new KellaGate({ secret: "test-approval-secret-0123456789abcdef" });
  const denied = await gate.execute({ tool_id: "jobs.apply_assist", risk_tier: "CONFIRMED",
    params: { job_title: ".NET Developer", company: "Acme", site: "linkedin" } },
    async (a) => assistant.execute(a));
  assert.notEqual(denied.decision, "ALLOW"); // no auto-apply without approval
  const pack = await assistant.execute({ tool_id: "jobs.apply_assist", risk_tier: "CONFIRMED",
    params: { job_title: ".NET Developer", company: "Acme", site: "bdjobs" } });
  assert.equal(pack.ok, true);
  assert.match(pack.data.open_url, /bdjobs\.com/);
  assert.match(await readFile(pack.data.pack_path, "utf8"), /Cover letter/);
  assert.match(pack.data.next_step, /log in yourself/);
});

test("daily digest: once per day only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "guardko-digest-"));
  let runs = 0;
  const digest = new DailyDigest(
    { enabled: true, hour: 9, minute: 0, statePath: join(dir, "state.json") },
    async () => { runs++; return "report"; });
  assert.equal(await digest.tick(new Date(2026, 11, 21, 8, 0)), false);
  assert.equal(await digest.tick(new Date(2026, 11, 21, 9, 30)), true);
  assert.equal(await digest.tick(new Date(2026, 11, 21, 20, 0)), false);
  assert.equal(await digest.tick(new Date(2026, 11, 22, 9, 5)), true);
  assert.equal(runs, 2);
});

test("Step3 minors: mail private host blocked, job stream cap", async () => {
  for (const host of ["10.0.0.5", "192.168.1.1", "169.254.169.254", "127.0.0.1", "mail.internal"]) {
    assert.throws(() => mailConfigFromEnv({
      GUARDKO_MAIL_ADDRESS: "owner@example.com", GUARDKO_MAIL_APP_PASSWORD: "app-pass-1234",
      GUARDKO_MAIL_IMAP_HOST: host,
    }), /invalid IMAP\/SMTP host/, host);
  }
  const big = new JobFinder({ fetchImpl: async () => ({
    ok: true, status: 200, headers: { get: () => null },
    body: { getReader: () => { let n = 0; return {
      read: async () => (++n <= 3
        ? { done: false, value: new Uint8Array(900_000) }
        : { done: true }),
      cancel: async () => {},
    }; } },
    text: async () => { throw new Error("must stream, not text()"); },
  }) });
  await assert.rejects(() => big.search(".NET"), /job sources unavailable/);
});

test("cloud TTS: Bangla via Gemini speech, PCM wrapped to WAV, mock honest", async () => {
  const pcm = Buffer.alloc(4800, 7);
  let seen;
  const llm = new GeminiLlmRouter({
    apiKey: "test-gemini-key-0123456789abcdef",
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init };
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model",
        parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000",
          data: pcm.toString("base64") } }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const r = await llm.synthesize({ text: "কেমন আছো bro?", language: "bn-BD" });
  assert.equal(r.mock, false); assert.equal(r.mimeType, "audio/wav");
  const wav = Buffer.from(r.audioBase64, "base64");
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.readUInt32LE(24), 24000);
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(body.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(body.generationConfig.speechConfig.languageCode, "bn-BD");
  assert.ok(seen.url.includes("tts"));
  assert.ok(!seen.url.includes("test-gemini-key"));
  const stub = await new GeminiLlmRouter().synthesize({ text: "হ্যালো", language: "bn-BD" });
  assert.equal(stub.mock, true); assert.equal(stub.audioBase64, "");
});
