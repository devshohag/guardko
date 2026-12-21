/**
 * Phase 2 job finder. LinkedIn has no public job-search API and its
 * terms forbid scraping/login automation, so Guardko NEVER logs into
 * or scrapes LinkedIn. It searches public job APIs (Remotive,
 * Arbeitnow — fixed https hosts only) and includes a LinkedIn search
 * URL in the note for the owner to open himself.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FetchImpl } from "./httpClient.js";

export interface JobListing {
  readonly title: string; readonly company: string; readonly location: string;
  readonly url: string; readonly source: string; readonly relevance: number;
}
export interface JobSearchResult {
  readonly query: string; readonly jobs: JobListing[];
  readonly linkedin_search_url: string; readonly google_jobs_url: string;
  readonly note_markdown: string;
  readonly note_path?: string; readonly limits: string;
}

const LIMITS = "Public listings only (Remotive/Arbeitnow/RemoteOK/Himalayas; Google Jobs = search URL, no scraping). LinkedIn has no public " +
  "API: no login, no scraping — open the LinkedIn search URL yourself. " +
  "Listings may be stale; verify on the source page before applying.";

export function googleJobsUrl(query: string, location?: string): string {
  const u = new URL("https://www.google.com/search");
  u.searchParams.set("q", `${query} jobs${location ? ` in ${location}` : " remote"}`);
  u.searchParams.set("ibp", "htl;jobs");
  return u.toString();
}
export function linkedinSearchUrl(query: string, location?: string): string {
  const u = new URL("https://www.linkedin.com/jobs/search/");
  u.searchParams.set("keywords", query.slice(0, 120));
  if (location) u.searchParams.set("location", location.slice(0, 80));
  return u.toString();
}

function score(job: { title: string; company: string }, keywords: string[]): number {
  const hay = `${job.title} ${job.company}`.toLowerCase();
  return keywords.reduce((n, k) => n + (hay.includes(k) ? 1 : 0), 0);
}
/** Tech gate: a .NET/C# query must match .NET/C# in title/tags/
 *  description — "developer" alone pulled irrelevant listings live. */
export function matchesTechQuery(query: string, haystack: string): boolean {
  const q = query.toLowerCase(); const hay = haystack.toLowerCase();
  if (/(asp\.?net|\.net|dotnet|c#)/.test(q)) {
    return /(asp\.?net|\.net\b|dotnet|c#|csharp)/.test(hay);
  }
  const keywords = q.split(/[^a-z0-9+#.]+/).filter((k) => k.length > 2 &&
    !["developer", "engineer", "remote", "job", "jobs"].includes(k));
  if (!keywords.length) return true;
  return keywords.some((k) => hay.includes(k));
}

export class JobFinder {
  readonly #fetch: FetchImpl; readonly #noteDir: string | undefined;
  readonly #defaultKeywords: string; readonly #defaultLocation: string | undefined;
  constructor(options: {
    fetchImpl?: FetchImpl; noteDir?: string;
    defaultKeywords?: string; defaultLocation?: string;
  } = {}) {
    this.#fetch = options.fetchImpl ?? fetch;
    this.#noteDir = options.noteDir;
    this.#defaultKeywords = options.defaultKeywords ?? "";
    this.#defaultLocation = options.defaultLocation;
  }

  async #getJson(url: string): Promise<unknown> {
    const res = await this.#fetch(url, {
      headers: { accept: "application/json", "user-agent": "Guardko/0.3 (+personal job search)" },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`job source returned ${res.status}`);
    // Stream with a hard byte cap: never buffer an unbounded body.
    const CAP = 2_000_000;
    const declared = Number(res.headers?.get?.("content-length") ?? 0);
    if (declared > CAP) throw new Error("job source response too large");
    let text = "";
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > CAP) { await reader.cancel().catch(() => {}); throw new Error("job source response too large"); }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await res.text();
      if (text.length > CAP) throw new Error("job source response too large");
    }
    return JSON.parse(text) as unknown;
  }

  async search(queryRaw: string, locationRaw?: string, noteFolder?: string): Promise<JobSearchResult> {
    const query = (queryRaw.trim() || this.#defaultKeywords).slice(0, 120);
    if (!query) throw new Error("query (or GUARDKO_JOB_KEYWORDS) is required");
    const location = (locationRaw?.trim() || this.#defaultLocation || "").slice(0, 80) || undefined;
    const keywords = query.toLowerCase().split(/[^a-z0-9+#.]+/).filter((k) => k.length > 1);
    const jobs: JobListing[] = []; const errors: string[] = [];

    try {
      const data = await this.#getJson(
        `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(query)}&limit=20`) as
        { jobs?: Record<string, unknown>[] };
      for (const j of data.jobs ?? []) {
        jobs.push({
          title: String(j.title ?? ""), company: String(j.company_name ?? ""),
          location: String(j.candidate_required_location ?? "Remote"),
          url: String(j.url ?? ""), source: "Remotive",
          relevance: score({ title: `${String(j.title ?? "")} ${Array.isArray(j.tags) ? j.tags.join(" ") : ""} ${String(j.description ?? "").slice(0, 500)}`, company: String(j.company_name ?? "") }, keywords),
        });
      }
    } catch { errors.push("Remotive unavailable"); }

    try {
      const data = await this.#getJson("https://www.arbeitnow.com/api/job-board-api") as
        { data?: Record<string, unknown>[] };
      for (const j of data.data ?? []) {
        const title = String(j.title ?? ""); const company = String(j.company_name ?? "");
        const hay = `${title} ${Array.isArray(j.tags) ? j.tags.join(" ") : ""} ${String(j.description ?? "").slice(0, 500)}`;
        const rel = score({ title: hay, company }, keywords);
        if (rel === 0 || !matchesTechQuery(query, `${hay} ${company}`)) continue;
        jobs.push({
          title, company, location: String(j.location ?? ""),
          url: String(j.url ?? ""), source: "Arbeitnow", relevance: rel,
        });
      }
    } catch { errors.push("Arbeitnow unavailable"); }

    try {
      const data = await this.#getJson("https://remoteok.com/api") as Record<string, unknown>[];
      for (const j of Array.isArray(data) ? data.slice(1) : []) {
        const title = String(j.position ?? ""); const company = String(j.company ?? "");
        const tags = Array.isArray(j.tags) ? j.tags.join(" ") : "";
        const rel = score({ title: `${title} ${tags}`, company }, keywords);
        if (rel === 0) continue;
        jobs.push({ title, company, location: String(j.location ?? "Remote"),
          url: String(j.url ?? ""), source: "RemoteOK", relevance: rel });
      }
    } catch { errors.push("RemoteOK unavailable"); }

    try {
      const data = await this.#getJson(
        `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(query)}&limit=20`) as
        { jobs?: Record<string, unknown>[] };
      for (const j of data.jobs ?? []) {
        const title = String(j.title ?? ""); const company = String(j.companyName ?? "");
        jobs.push({ title, company,
          location: Array.isArray(j.locationRestrictions)
            ? j.locationRestrictions.join(", ") : "Remote",
          url: String(j.applicationLink ?? j.guid ?? ""), source: "Himalayas",
          relevance: score({ title: `${title} ${String(j.description ?? j.excerpt ?? "").slice(0, 500)} ${Array.isArray(j.categories) ? j.categories.join(" ") : ""}`, company }, keywords) });
      }
    } catch { errors.push("Himalayas unavailable"); }

    if (!jobs.length && errors.length >= 4) {
      throw new Error("job sources unavailable right now; try again later");
    }
    const seen = new Set<string>();
    const ranked = jobs
      // Relevance>0 for every source; .NET query additionally needs
      // .NET/C# in title/company OR relevance>=2 (tech in tags/
      // description + role word) — developer-only listings drop.
      .filter((j) => j.title && /^https:\/\//.test(j.url) && j.relevance > 0 &&
        (!/(asp\.?net|\.net|dotnet|c#)/i.test(query) ||
          matchesTechQuery(query, `${j.title} ${j.company}`) || j.relevance >= 2))
      .filter((j) => !location || /remote|worldwide|anywhere/i.test(j.location) ||
        j.location.toLowerCase().includes(location.toLowerCase()))
      .filter((j) => { const k = `${j.title}|${j.company}`.toLowerCase();
        if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => b.relevance - a.relevance).slice(0, 15);

    const linkedin = linkedinSearchUrl(query, location);
    const google = googleJobsUrl(query, location);
    const note = [
      `# Job note — ${query}${location ? ` (${location})` : ""}`,
      `Generated ${new Date().toISOString()} by Guardko. ${LIMITS}`, "",
      `LinkedIn (open yourself): ${linkedin}`,
      `Google Jobs (open yourself): ${google}`, "",
      ...(ranked.length
        ? ranked.map((j, i) => `${i + 1}. **${j.title}** — ${j.company} · ${j.location} · ${j.source}\n   ${j.url}`)
        : ["No matching public listings found this time."]),
      ...(errors.length ? ["", `Note: ${errors.join("; ")}.`] : []),
    ].join("\n");

    let notePath: string | undefined;
    const targetDir = noteFolder?.trim() || this.#noteDir;
    if (targetDir) {
      // Numbered shortlist (1. 2. 3. ...) saved into the owner's
      // folder (e.g. D:\\DOTNET_JOB) when given; exact path returned.
      await mkdir(targetDir, { recursive: true });
      notePath = join(targetDir, noteFolder?.trim()
        ? "job-shortlist.md"
        : `jobs-${new Date().toISOString().slice(0, 10)}.md`);
      await writeFile(notePath, note, "utf8");
    }
    return {
      query, jobs: ranked, linkedin_search_url: linkedin, google_jobs_url: google,
      note_markdown: note, ...(notePath ? { note_path: notePath } : {}),
      limits: LIMITS,
    };
  }
}

export function jobFinderFromEnv(env: NodeJS.ProcessEnv): JobFinder {
  return new JobFinder({
    noteDir: env.GUARDKO_NOTE_DIR?.trim() || "./data/notes",
    ...(env.GUARDKO_JOB_KEYWORDS?.trim()
      ? { defaultKeywords: env.GUARDKO_JOB_KEYWORDS.trim() } : {}),
    ...(env.GUARDKO_JOB_LOCATION?.trim()
      ? { defaultLocation: env.GUARDKO_JOB_LOCATION.trim() } : {}),
  });
}
