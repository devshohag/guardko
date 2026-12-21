/**
 * Preset applicant profile (name/email/phone/skills/links) used to
 * prepare job applications. This is NOT a credential store: site
 * passwords are never accepted or stored, in plaintext or otherwise.
 * The owner logs into LinkedIn/BDJobs himself; Guardko only prepares
 * a ready-to-submit pack (no CAPTCHA bypass, no login automation).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface PresetProfile {
  readonly name: string; readonly email: string; readonly phone: string;
  readonly headline: string; readonly location: string;
  readonly skills: string[];
  readonly links: { linkedin: string; github: string; portfolio: string };
  readonly updated_at: string;
}
const EMPTY: PresetProfile = {
  name: "", email: "", phone: "", headline: "", location: "",
  skills: [], links: { linkedin: "", github: "", portfolio: "" },
  updated_at: "",
};
const clean = (v: unknown, cap: number): string =>
  typeof v === "string" ? v.replace(/[\r\n\0]/g, " ").trim().slice(0, cap) : "";
const cleanUrl = (v: unknown): string => {
  const s = clean(v, 300);
  return /^https:\/\/[^\s]+$/.test(s) ? s : "";
};

export function sanitizeProfile(input: Record<string, unknown>): PresetProfile {
  for (const key of Object.keys(input)) {
    if (/pass|secret|token|credential/i.test(key)) {
      throw new Error("credentials are never stored in the preset profile");
    }
  }
  const links = (input.links ?? {}) as Record<string, unknown>;
  const email = clean(input.email, 254);
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    throw new Error("profile email is invalid");
  }
  const skillsRaw = Array.isArray(input.skills)
    ? input.skills : typeof input.skills === "string"
      ? input.skills.split(",") : [];
  return {
    name: clean(input.name, 120), email,
    phone: clean(input.phone, 40).replace(/[^\d+()\- ]/g, ""),
    headline: clean(input.headline, 160), location: clean(input.location, 120),
    skills: skillsRaw.map((s) => clean(s, 60)).filter(Boolean).slice(0, 50),
    links: {
      linkedin: cleanUrl(links.linkedin ?? input.linkedin),
      github: cleanUrl(links.github ?? input.github),
      portfolio: cleanUrl(links.portfolio ?? input.portfolio),
    },
    updated_at: new Date().toISOString(),
  };
}

export class ProfileStore {
  readonly #path: string;
  constructor(path = "./data/profile.json") { this.#path = path; }
  async get(): Promise<PresetProfile> {
    try {
      const parsed = JSON.parse(await readFile(this.#path, "utf8")) as
        Record<string, unknown>;
      return { ...EMPTY, ...sanitizeProfile(parsed),
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "" };
    } catch { return EMPTY; }
  }
  async save(input: Record<string, unknown>): Promise<PresetProfile> {
    const profile = sanitizeProfile(input);
    await mkdir(dirname(this.#path), { recursive: true });
    await writeFile(this.#path, JSON.stringify(profile, null, 2), "utf8");
    return profile;
  }
  /** Merge CV-derived fields into empty preset fields only. */
  async mergeCv(cv: { name: string; email: string; skills: string[] }): Promise<PresetProfile> {
    const current = await this.get();
    return this.save({
      ...current,
      name: current.name || cv.name, email: current.email || cv.email,
      skills: current.skills.length ? current.skills : cv.skills,
    });
  }
}
