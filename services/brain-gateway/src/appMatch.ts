/**
 * Installed-app matching (Mark pattern, clean-room): meaning match
 * across Bangla/Banglish/English names to the typed app allowlist,
 * and against an installed-program list when the desktop provides
 * one. Already-running apps are raised, not duplicated (desktop).
 */
import { PC_APPS } from "./pcCommands.js";

const ALIASES: Record<string, string[]> = {
  edge: ["edge", "microsoft edge", "msedge", "এজ"],
  chrome: ["chrome", "google chrome", "ক্রোম"],
  firefox: ["firefox", "mozilla firefox", "ফায়ারফক্স"],
  notepad: ["notepad", "note pad", "নোটপ্যাড"],
  calculator: ["calculator", "calc", "ক্যালকুলেটর", "হিসাব"],
  explorer: ["explorer", "file explorer", "files", "ফাইল এক্সপ্লোরার", "ফোল্ডার অ্যাপ"],
  vscode: ["vscode", "vs code", "visual studio code", "code editor", "কোড এডিটর"],
  word: ["word", "microsoft word", "ms word", "ওয়ার্ড"],
  excel: ["excel", "microsoft excel", "ms excel", "এক্সেল"],
  powerpoint: ["powerpoint", "power point", "ppt", "পাওয়ারপয়েন্ট"],
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u0980-\u09FF]+/g, " ").trim();

export function matchAppName(query: string): string | null {
  const q = ` ${norm(query)} `;
  let best: { app: string; score: number } | null = null;
  for (const app of PC_APPS) {
    for (const alias of ALIASES[app] ?? [app]) {
      const a = norm(alias);
      const score = q.includes(` ${a} `) ? a.length + 10
        : q.includes(a) ? a.length : 0;
      if (score && (!best || score > best.score)) best = { app, score };
    }
  }
  return best?.app ?? null;
}

/** Match a spoken name against installed program names; returns the
 *  canonical allowlist app only (never an arbitrary exe path). */
export function matchInstalledApp(
  query: string, installed: readonly string[],
): { app: string; installedName: string } | null {
  const app = matchAppName(query);
  if (!app) return null;
  const aliases = (ALIASES[app] ?? [app]).map(norm);
  const hit = installed.find((name) => {
    const n = norm(name);
    return aliases.some((a) => n === a || n.includes(a) || a.includes(n));
  });
  return hit ? { app, installedName: hit } : null;
}

export function parseOpenAppIntent(message: string): { app: string } | null {
  const m = message.trim();
  if (m.length > 120) return null;
  if (!/\b(open|kholo|khol|chalu|launch|start|dekhao)\b|খোল|চালু|দেখাও/i.test(m)) return null;
  if (/\b(gmail|mail|inbox)\b|মেইল|জিমেইল/i.test(m)) return null; // gmail intent owns it
  const app = matchAppName(m);
  return app ? { app } : null;
}
