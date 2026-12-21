/**
 * Phase 2 personal assistant (owner scope 2026-12-21): mailbox,
 * public job search + note, daily report. Only ever invoked as the
 * executor inside KellaGate.execute(), so mail.send (CONFIRMED)
 * cannot run without the human approval token.
 */
import type { ActionContract } from "@guardko/contracts";
import { JobFinder, jobFinderFromEnv, linkedinSearchUrl } from "./jobFinder.js";
import { MailClient, mailConfigFromEnv } from "./mailClient.js";
import { CvStore } from "./cvStore.js";
import { ProfileStore } from "./profileStore.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface AssistantResult {
  readonly ok: boolean; readonly mock: boolean; readonly data?: unknown;
  readonly error?: { code: string; message: string };
}
export type SecuritySummaryFn = () => Promise<{ mock: boolean; data: unknown }>;

const str = (p: Readonly<Record<string, unknown>>, k: string): string =>
  typeof p[k] === "string" ? (p[k] as string) : "";
const intParam = (p: Readonly<Record<string, unknown>>, k: string, dflt: number): number => {
  const n = Number(str(p, k)); return Number.isInteger(n) && n > 0 ? n : dflt;
};

export class PersonalAssistant {
  readonly #mail: MailClient | undefined;
  readonly #jobs: JobFinder;
  readonly cv: CvStore;
  readonly profile: ProfileStore;
  readonly #noteDir: string;
  readonly #mockAll: boolean; readonly #failClosed: boolean;
  #security: SecuritySummaryFn | undefined;

  constructor(options: {
    mail?: MailClient; jobs?: JobFinder; cv?: CvStore;
    profile?: ProfileStore; noteDir?: string;
    mockAll?: boolean; failClosedUnconfigured?: boolean;
  } = {}) {
    this.#mail = options.mail;
    this.#jobs = options.jobs ?? new JobFinder();
    this.cv = options.cv ?? new CvStore();
    this.profile = options.profile ?? new ProfileStore();
    this.#noteDir = options.noteDir ?? "./data/notes";
    this.#mockAll = options.mockAll ?? false;
    this.#failClosed = options.failClosedUnconfigured ?? false;
  }
  setSecuritySummary(fn: SecuritySummaryFn): void { this.#security = fn; }
  get mailConfigured(): boolean { return this.#mail !== undefined; }
  describe(): Record<string, string> {
    return {
      mail: this.#mockAll ? "mock" : this.#mail ? "live"
        : this.#failClosed ? "not_configured" : "mock",
      jobs: this.#mockAll ? "mock" : "live",
    };
  }

  #mockMail(action: ActionContract): AssistantResult | null {
    if (this.#mail && !this.#mockAll) return null;
    if (!this.#mail && this.#failClosed && !this.#mockAll) {
      return { ok: false, mock: false, error: {
        code: "CONNECTOR_NOT_CONFIGURED",
        message: "mailbox is not configured and mock connectors are disabled " +
          "(GUARDKO_MOCK_CONNECTORS=0): set GUARDKO_MAIL_ADDRESS + " +
          "GUARDKO_MAIL_APP_PASSWORD in .env (app password, never your main password)",
      } };
    }
    const p = action.params;
    const notChecked = {
      checked: false, configured: false,
      warning: "MAILBOX NOT CONNECTED: no mail was checked. Do NOT say inbox is clear/empty. Tell the user to set GUARDKO_MAIL_ADDRESS + GUARDKO_MAIL_APP_PASSWORD (app password) first.",
    };
    const fixtures: Record<string, unknown> = {
      "mail.search": { ...notChecked, messages: null },
      "mail.read": { ...notChecked, message: null },
      "mail.send": { ...notChecked, accepted: false, sent: false },
      "mail.reply_check": { ...notChecked, unread: null, messages: null },
    };
    return { ok: true, mock: true, data: fixtures[action.tool_id] ?? {} };
  }

  async execute(action: ActionContract): Promise<AssistantResult> {
    const p = action.params;
    try {
      switch (action.tool_id) {
        case "mail.search": case "mail.read": case "mail.send": case "mail.reply_check": {
          const mock = this.#mockMail(action); if (mock) return mock;
          const mail = this.#mail!;
          if (action.tool_id === "mail.search") {
            const messages = await mail.search(str(p, "query"), intParam(p, "limit", 10));
            return { ok: true, mock: false, data: { messages, count: messages.length } };
          }
          if (action.tool_id === "mail.read") {
            const message = await mail.read(str(p, "message_id"));
            return { ok: true, mock: false, data: { message } };
          }
          if (action.tool_id === "mail.send") {
            const r = await mail.send(str(p, "to"), str(p, "subject"), str(p, "body"));
            return { ok: true, mock: false,
              data: { sent: r.accepted, to: str(p, "to"), subject: str(p, "subject") } };
          }
          const r = await mail.replyCheck(intParam(p, "since_days", 2));
          const applications = await this.cv.markReplied(r.messages.map((m) => m.from));
          return { ok: true, mock: false, data: { ...r,
            applications_replied: applications.filter((a) => a.status === "replied").length } };
        }
        case "jobs.search": {
          if (this.#mockAll) {
            const q = str(p, "query");
            return { ok: true, mock: true, data: {
              query: q, jobs: [], linkedin_search_url: linkedinSearchUrl(q, str(p, "location") || undefined),
              note_markdown: `# Job note — ${q}\nMock mode: no listings fetched.`,
              limits: "mock mode",
            } };
          }
          const profile = await this.cv.profile();
          const r = await this.#jobs.search(str(p, "query"), str(p, "location") || undefined);
          if (profile?.skills.length) {
            const skills = profile.skills.map((x) => x.toLowerCase());
            r.jobs.sort((a, b) =>
              skills.filter((k) => b.title.toLowerCase().includes(k)).length -
              skills.filter((k) => a.title.toLowerCase().includes(k)).length);
          }
          return { ok: true, mock: false, data: r };
        }
        case "cv.profile": {
          const profile = await this.cv.profile();
          return { ok: true, mock: false, data: profile
            ? { profile }
            : { profile: null, note: "No CV uploaded yet. POST /v1/cv {filename, content_base64} or ask owner to upload." } };
        }
        case "jobs.applications": {
          const applications = await this.cv.applications();
          return { ok: true, mock: false, data: { applications,
            replied: applications.filter((a) => a.status === "replied").length } };
        }
        case "jobs.apply": {
          const mock = this.#mockMail({ ...action, tool_id: "mail.send" });
          if (mock) return mock;
          const profile = await this.cv.profile();
          const attachment = await this.cv.attachment();
          const title = str(p, "job_title"), company = str(p, "company");
          const subject = str(p, "subject") || `Application for ${title} — ${profile?.name || "Candidate"}`;
          const body = str(p, "body") || [
            `Dear ${company} Hiring Team,`, "",
            `I am applying for the ${title} position${str(p, "job_url") ? ` (${str(p, "job_url")})` : ""}.`,
            profile?.skills.length
              ? `My relevant skills include ${profile.skills.slice(0, 10).join(", ")}.`
              : "Please find my CV attached.",
            profile?.summary ? `\n${profile.summary.slice(0, 400)}` : "",
            "", "I would welcome the opportunity to discuss how I can contribute.",
            "", "Best regards,", profile?.name || "", profile?.email || "",
          ].join("\n");
          const r = await this.#mail!.send(str(p, "to"), subject, body,
            attachment ?? undefined);
          await this.cv.recordApplication({
            job_title: title, company, to: str(p, "to"),
            job_url: str(p, "job_url"), subject,
            sent_at: new Date().toISOString(), status: "sent",
          }).catch(() => undefined); // sent already; never invite duplicate retry
          return { ok: true, mock: false, data: {
            applied: r.accepted, to: str(p, "to"), job_title: title, company,
            cv_attached: attachment !== null, subject,
            note: attachment ? "CV attached" : "No CV uploaded — sent without attachment",
          } };
        }
        case "profile.get": {
          return { ok: true, mock: false, data: { profile: await this.profile.get() } };
        }
        case "jobs.apply_assist": {
          // CONFIRMED by gate = owner approved THIS application.
          // No site login, no CAPTCHA bypass, no auto-submit: pack only.
          const preset = await this.profile.get();
          const cv = await this.cv.profile();
          const title = str(p, "job_title"), company = str(p, "company");
          const site = str(p, "site").toLowerCase();
          const givenUrl = str(p, "job_url");
          if (givenUrl && !/^https:\/\/[^\s]+$/.test(givenUrl)) {
            throw new Error("job_url must be an https:// URL");
          }
          const url = givenUrl ||
            (site.includes("linkedin")
              ? `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(title)}`
              : site.includes("bdjobs")
                ? `https://jobs.bdjobs.com/jobsearch.asp?txtsearch=${encodeURIComponent(title)}`
                : "");
          const name = preset.name || cv?.name || "";
          const email = preset.email || cv?.email || "";
          const skills = preset.skills.length ? preset.skills : cv?.skills ?? [];
          const cover = [
            `Dear ${company} Hiring Team,`, "",
            `I am applying for the ${title} position. ` +
            (preset.headline ? `I am ${preset.headline}. ` : "") +
            (skills.length ? `My relevant skills include ${skills.slice(0, 10).join(", ")}.` : ""),
            "", "Please find my CV attached / uploaded with this application.",
            "I would welcome an interview to discuss my fit for the role.",
            "", "Best regards,", name, email, preset.phone,
            preset.links.linkedin, preset.links.github, preset.links.portfolio,
          ].filter((l) => l !== "").join("\n");
          const pack = [
            `# Application pack — ${title} @ ${company} (${site})`,
            `Prepared ${new Date().toISOString()} after owner confirmation.`,
            `Open and submit yourself: ${url || "(no URL given)"}`,
            "Guardko does not log in, bypass CAPTCHA, or auto-submit.", "",
            "## Fields to paste",
            `Name: ${name}`, `Email: ${email}`, `Phone: ${preset.phone}`,
            `Headline: ${preset.headline}`, `Location: ${preset.location}`,
            `Skills: ${skills.join(", ")}`,
            `LinkedIn: ${preset.links.linkedin}`,
            `GitHub: ${preset.links.github}`,
            `Portfolio: ${preset.links.portfolio}`,
            `CV file: ${cv?.filename ?? "(none uploaded — upload via POST /v1/cv)"}`,
            "", "## Cover letter", cover,
          ].join("\n");
          await mkdir(this.#noteDir, { recursive: true });
          const packPath = join(this.#noteDir,
            `apply-${company.replace(/[^\w]+/g, "-").slice(0, 40)}-${Date.now()}.md`);
          await writeFile(packPath, pack, "utf8");
          return { ok: true, mock: false, data: {
            pack_path: packPath, open_url: url, cover_letter: cover,
            fields: { name, email, phone: preset.phone, skills,
              links: preset.links, cv_filename: cv?.filename ?? null },
            next_step: "Open the link, log in yourself, paste fields, attach CV, submit. " +
              "Tell Guardko after submitting so reply tracking starts.",
          } };
        }
        case "assistant.daily_report": return this.#dailyReport(action);
        default:
          return { ok: false, mock: false,
            error: { code: "unknown_tool", message: `unknown tool ${action.tool_id}` } };
      }
    } catch (e) {
      return { ok: false, mock: false, error: {
        code: "assistant_error",
        message: e instanceof Error ? e.message : "assistant tool failed",
      } };
    }
  }

  async #dailyReport(action: ActionContract): Promise<AssistantResult> {
    const query = str(action.params, "query");
    const mail = await this.execute({
      tool_id: "mail.reply_check", risk_tier: "SILENT", params: { since_days: "1" },
    });
    const jobs = query
      ? await this.execute({ tool_id: "jobs.search", risk_tier: "SILENT", params: { query } })
      : null;
    const security = this.#security
      ? await this.#security().catch(() => ({ mock: true, data: { note: "security summary unavailable" } }))
      : { mock: true, data: { note: "security summary not wired" } };
    const mailData = (mail.data ?? {}) as { unread?: number; messages?: { from: string; subject: string }[] };
    const jobData = (jobs?.data ?? {}) as { jobs?: { title: string; company: string; url: string }[] };
    const lines = [
      `Daily report ${new Date().toISOString().slice(0, 10)}`,
      `Mail: ${mail.mock ? "NOT CHECKED — mailbox not connected (mock), do not report as clear" : mail.ok ? `${mailData.unread ?? 0} unread, ${mailData.messages?.length ?? 0} recent` : `unavailable (${mail.error?.message ?? "error"})`}`,
      ...(mailData.messages ?? []).slice(0, 5).map((m) => `- ${m.from}: ${m.subject}`),
      query
        ? `Jobs (${query}): ${jobs?.ok ? `${jobData.jobs?.length ?? 0} relevant public listings` : "unavailable"}`
        : "Jobs: no query set (GUARDKO_JOB_KEYWORDS or pass query)",
      ...(jobData.jobs ?? []).slice(0, 5).map((j) => `- ${j.title} @ ${j.company} ${j.url}`),
      `Applications: ${(await this.cv.applications()).length} sent, ${(await this.cv.applications()).filter((a) => a.status === "replied").length} replied`,
      `Security: ${JSON.stringify(security.data).slice(0, 300)}`,
    ];
    return {
      ok: true, mock: mail.mock || (jobs?.mock ?? false) || security.mock,
      data: {
        report: lines.join("\n"), mail: mail.data ?? null,
        jobs: jobs?.data ?? null, security: security.data,
      },
    };
  }
}

export function personalAssistantFromEnv(
  env: NodeJS.ProcessEnv,
  options: { mockAll?: boolean; failClosedUnconfigured?: boolean } = {},
): PersonalAssistant {
  const mailCfg = mailConfigFromEnv(env);
  return new PersonalAssistant({
    ...(mailCfg ? { mail: new MailClient(mailCfg) } : {}),
    jobs: jobFinderFromEnv(env),
    cv: new CvStore(env.GUARDKO_CV_DIR?.trim() || "./data/cv"),
    profile: new ProfileStore(env.GUARDKO_PROFILE_PATH?.trim() || "./data/profile.json"),
    noteDir: env.GUARDKO_NOTE_DIR?.trim() || "./data/notes",
    ...options,
  });
}
