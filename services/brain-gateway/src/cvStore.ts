/**
 * CV upload/parse + skill profile + application tracking.
 * Supports txt/md, docx (zip+xml), pdf (crude FlateDecode text
 * extraction — enough for skill keywords, not layout-perfect).
 * Original file kept under data dir for email attachment.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";

export interface CvProfile {
  readonly filename: string; readonly uploaded_at: string;
  readonly name: string; readonly email: string;
  readonly skills: string[]; readonly summary: string;
  readonly text_chars: number;
}
export interface ApplicationRecord {
  readonly job_title: string; readonly company: string; readonly to: string;
  readonly job_url: string; readonly sent_at: string; readonly subject: string;
  readonly status: "sent" | "replied";
}

const SKILL_WORDS = [
  "c#", ".net", "asp.net", "dotnet", "javascript", "typescript", "node.js", "react",
  "angular", "vue", "python", "java", "php", "laravel", "wordpress", "sql", "mysql",
  "postgresql", "mongodb", "redis", "docker", "kubernetes", "aws", "azure", "gcp",
  "linux", "vps", "nginx", "git", "rest api", "graphql", "html", "css", "tailwind",
  "flutter", "android", "ios", "machine learning", "ai", "data analysis", "excel",
  "seo", "marketing", "sales", "support", "security", "devops", "ci/cd", "testing",
  "project management", "communication", "english", "bangla", "customer service",
  "accounting", "design", "figma", "photoshop", "video editing", "content writing",
];

export function extractSkills(text: string): string[] {
  const hay = text.toLowerCase();
  return SKILL_WORDS.filter((s) => new RegExp(
    `(^|[^a-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(hay));
}

function docxText(buf: Buffer): string {
  // Minimal zip reader: find word/document.xml local header, inflate.
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString();
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    if (name === "word/document.xml") {
      const xml = (method === 8 ? inflateRawSync(data, { maxOutputLength: 2_000_000 }) : data).toString("utf8");
      return xml.replace(/<w:p[ >]/g, "\n<w:p ").replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ").trim();
    }
    offset = dataStart + compSize;
  }
  throw new Error("could not read docx (word/document.xml not found)");
}

function pdfText(buf: Buffer): string {
  const chunks: string[] = [];
  const raw = buf.toString("latin1");
  let idx = 0;
  while ((idx = raw.indexOf("stream", idx)) >= 0) {
    const start = idx + 6 + (raw[idx + 6] === "\r" ? 2 : 1);
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    idx = end + 9;
    try {
      const inflated = inflateSync(buf.subarray(start, end), { maxOutputLength: 2_000_000 }).toString("latin1");
      for (const m of inflated.matchAll(/\((?:\\.|[^()\\])*\)\s*Tj/g)) {
        chunks.push(m[0].slice(1, m[0].lastIndexOf(")"))
          .replace(/\\([()\\])/g, "$1"));
      }
      for (const m of inflated.matchAll(/\[((?:\((?:\\.|[^()\\])*\)|[^\]])*)\]\s*TJ/g)) {
        for (const t of m[1]!.matchAll(/\((?:\\.|[^()\\])*\)/g)) {
          chunks.push(t[0].slice(1, -1).replace(/\\([()\\])/g, "$1"));
        }
      }
    } catch { /* uncompressed or image stream: skip */ }
  }
  const text = chunks.join(" ").replace(/\s+/g, " ").trim();
  if (text.length < 40) {
    throw new Error("could not extract text from this PDF (scanned/image PDF?) — upload txt/docx or a text PDF");
  }
  return text;
}

export function parseCv(filename: string, buf: Buffer): { text: string } {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (ext === "txt" || ext === "md") return { text: buf.toString("utf8") };
  if (ext === "docx") return { text: docxText(buf) };
  if (ext === "pdf") return { text: pdfText(buf) };
  throw new Error("CV must be pdf, docx, txt, or md");
}

export class CvStore {
  readonly #dir: string;
  constructor(dir = "./data/cv") { this.#dir = dir; }

  async save(filename: string, buf: Buffer): Promise<CvProfile> {
    if (buf.length === 0 || buf.length > 5 * 1024 * 1024) {
      throw new Error("CV file must be 1 byte to 5MB");
    }
    const safe = basename(filename).replace(/[^\w.\- ]/g, "_").slice(0, 100) || "cv.pdf";
    if (["cv-profile.json", "applications.json"].includes(safe.toLowerCase())) {
      throw new Error("reserved CV filename");
    }
    const { text } = parseCv(safe, buf);
    const email = text.match(/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/)?.[0] ?? "";
    const firstLine = text.split(/\n/).map((l) => l.trim())
      .find((l) => l.length > 2 && !/curriculum vitae|^cv$|^resume$/i.test(l)) ?? "";
    const profile: CvProfile = {
      filename: safe, uploaded_at: new Date().toISOString(),
      name: firstLine.slice(0, 80), email,
      skills: extractSkills(text),
      summary: text.replace(/\s+/g, " ").slice(0, 500),
      text_chars: text.length,
    };
    await mkdir(this.#dir, { recursive: true });
    await writeFile(join(this.#dir, safe), buf);
    await writeFile(join(this.#dir, "cv-profile.json"),
      JSON.stringify(profile, null, 2), "utf8");
    return profile;
  }

  async profile(): Promise<CvProfile | null> {
    try {
      return JSON.parse(await readFile(join(this.#dir, "cv-profile.json"), "utf8")) as CvProfile;
    } catch { return null; }
  }

  async attachment(): Promise<{ filename: string; contentBase64: string; mimeType: string } | null> {
    const profile = await this.profile();
    if (!profile) return null;
    try {
      const buf = await readFile(join(this.#dir, basename(profile.filename)));
      const ext = profile.filename.toLowerCase().split(".").pop();
      const mimeType = ext === "pdf" ? "application/pdf"
        : ext === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "text/plain";
      return { filename: profile.filename, contentBase64: buf.toString("base64"), mimeType };
    } catch { return null; }
  }

  async applications(): Promise<ApplicationRecord[]> {
    try {
      const parsed = JSON.parse(
        await readFile(join(this.#dir, "applications.json"), "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed as ApplicationRecord[] : [];
    } catch { return []; }
  }

  async recordApplication(rec: ApplicationRecord): Promise<void> {
    const list = await this.applications();
    list.unshift(rec);
    await mkdir(this.#dir, { recursive: true });
    await writeFile(join(this.#dir, "applications.json"),
      JSON.stringify(list.slice(0, 200), null, 2), "utf8");
  }

  async markReplied(tos: string[]): Promise<ApplicationRecord[]> {
    const list = await this.applications();
    let changed = false;
    const updated = list.map((a) => {
      const senderEmail = (t: string): string =>
        (t.match(/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/)?.[0] ?? "").toLowerCase();
      if (a.status === "sent" && tos.some((t) =>
        senderEmail(t) === a.to.toLowerCase())) {
        changed = true; return { ...a, status: "replied" as const };
      }
      return a;
    });
    if (changed) {
      await writeFile(join(this.#dir, "applications.json"),
        JSON.stringify(updated, null, 2), "utf8");
    }
    return updated;
  }
}
