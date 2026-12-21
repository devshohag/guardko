/**
 * Tool-selection bench (Mark pattern, clean-room): measured
 * right-tool rate over Bangla/Banglish/English requests against the
 * deterministic Tier-0 router. Release gate: >=99% right tool.
 * Model-path requests classify as "model" (no deterministic tool).
 */
import {
  parseCreateFolderIntent, parseJobsIntent, parseMailDetailIntent,
  parseOpenBrowserIntent, parseOpenGmailIntent, parseReportIntent,
} from "./apiRouter.js";

export type BenchTool =
  | "pc.open_gmail" | "pc.open_browser" | "pc.create_folder"
  | "jobs.search" | "assistant.daily_report" | "mail.reply_check"
  | "kella.get_active_threats" | "vps.metrics" | "model" | "none";

export function classifyToolIntent(message: string): BenchTool {
  const m = message.trim();
  if (parseMailDetailIntent(m) && /(report|detail|রিপোর্ট|ডিটেইল)/i.test(m)) return "mail.reply_check";
  if (parseOpenGmailIntent(m)) return "pc.open_gmail";
  if (parseCreateFolderIntent(m)) return "pc.create_folder";
  if (parseJobsIntent(m)) return "jobs.search";
  if (parseReportIntent(m)) return "assistant.daily_report";
  if (parseMailDetailIntent(m)) return "mail.reply_check";
  if (parseOpenBrowserIntent(m)) return "pc.open_browser";
  if (/\b(threats?|active threats?)\b|threat ache|হুমকি/i.test(m)) return "kella.get_active_threats";
  if (/\b(vps metrics|server metrics|cpu|ram|disk)\b|vps obostha/i.test(m)) return "vps.metrics";
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|chup|that's all|dhonnobad|হ্যালো|ধন্যবাদ)[\s.!]*$/i.test(m)) return "none";
  return "model";
}

export interface BenchCase { readonly text: string; readonly expect: BenchTool; readonly lang: "bn" | "banglish" | "en" }

const T = (lang: BenchCase["lang"], expect: BenchTool, texts: string[]): BenchCase[] =>
  texts.map((text) => ({ text, expect, lang }));

export const TOOL_BENCH_CASES: readonly BenchCase[] = [
  ...T("banglish", "pc.open_gmail", ["gmail open koro", "mail kholo", "edge e gmail kholo", "inbox open koro", "chrome e mail open koro", "gmail chalu koro", "mail dekhao", "login korai ache gmail open kor"]),
  ...T("bn", "pc.open_gmail", ["জিমেইল খোলো", "মেইল খোলো", "ইনবক্স দেখাও", "জিমেইল চালু করো"]),
  ...T("en", "pc.open_gmail", ["open gmail", "open my inbox", "show my mail", "launch gmail in chrome"]),
  ...T("banglish", "pc.open_browser", ["browser open koro", "edge kholo", "chrome open koro", "firefox chalu koro", "browser dekhao"]),
  ...T("bn", "pc.open_browser", ["ব্রাউজার খোলো", "ব্রাউজার চালু করো"]),
  ...T("en", "pc.open_browser", ["open browser", "launch chrome", "start firefox", "open edge"]),
  ...T("banglish", "pc.create_folder", ["D drive e test folder banau", "notes folder banau", "folder banate paris", "E drive e job folder banao", "D:\\DOTNET_JOB folder create koro", "local e folder banau"]),
  ...T("bn", "pc.create_folder", ["ফোল্ডার বানাও", "টেস্ট ফোল্ডার তৈরি করো"]),
  ...T("en", "pc.create_folder", ["create folder notes", "make a test folder", "create D:\\work folder"]),
  ...T("banglish", "jobs.search", ["linkedin theke asp .net job search koro", "job khujo", "chakri search koro", "linked e job serrch koro", "dotnet job shortlist koro", "job summary note koro"]),
  ...T("bn", "jobs.search", ["চাকরি খুঁজো", "লিংকডইন চাকরি নোট করো"]),
  ...T("en", "jobs.search", ["search linkedin jobs", "find .net jobs", "job search summary", "shortlist developer jobs"]),
  ...T("banglish", "assistant.daily_report", ["report dau", "ajker report dekhao", "daily report dao", "report show koro"]),
  ...T("bn", "assistant.daily_report", ["রিপোর্ট দাও", "আজকের রিপোর্ট দেখাও"]),
  ...T("en", "assistant.daily_report", ["give report", "show daily report", "today report please"]),
  ...T("banglish", "mail.reply_check", ["mail check koro", "mail detail bolo", "inbox e ki ache", "mail reply check koro", "unread mail summary dau"]),
  ...T("bn", "mail.reply_check", ["মেইল চেক করো", "ইমেইলের ডিটেইল বলো", "মেইল রিপোর্ট দেখাও"]),
  ...T("en", "mail.reply_check", ["check mail", "mail details please", "unread inbox summary", "check mail reply"]),
  ...T("banglish", "kella.get_active_threats", ["kella threat ache", "active threats dekhao", "threat check koro"]),
  ...T("bn", "kella.get_active_threats", ["হুমকি আছে", "হুমকি দেখাও"]),
  ...T("en", "kella.get_active_threats", ["active threats", "show threats"]),
  ...T("banglish", "vps.metrics", ["vps obostha bolo", "cpu koto", "ram usage dekhao", "disk full naki"]),
  ...T("en", "vps.metrics", ["vps metrics", "server metrics", "cpu usage"]),
  ...T("banglish", "none", ["hi", "thanks", "chup", "ok"]),
  ...T("bn", "none", ["হ্যালো", "ধন্যবাদ"]),
  ...T("en", "none", ["hello", "thank you", "that's all"]),
  ...T("banglish", "model", ["ekta golpo bolo", "weather kemon", "amar naam ki", "python ki"]),
  ...T("bn", "model", ["একটা গল্প বলো", "তুমি কেমন আছো"]),
  ...T("en", "model", ["tell me a joke", "what is python", "explain recursion"]),
];

export function runToolBench(cases: readonly BenchCase[] = TOOL_BENCH_CASES) {
  const failures = cases
    .map((c) => ({ ...c, got: classifyToolIntent(c.text) }))
    .filter((c) => c.got !== c.expect);
  const total = cases.length;
  const correct = total - failures.length;
  return { total, correct, rate: total ? correct / total : 0, failures };
}
