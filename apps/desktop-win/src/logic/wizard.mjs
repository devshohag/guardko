/**
 * Step 6 first-run wizard (1-click, low PC, no .env for users).
 * Pure logic: steps, validation, provider list. Secrets (BYO API key,
 * mail app-password, Kella key) are NEVER persisted by the wizard:
 * plan is Windows Credential Manager (DPAPI/keyring) via a Tauri
 * command; until that lands the fallback is session-only memory and
 * the UI says so honestly. Non-secret choices save to settings.
 */
export const WIZARD_STEPS = ["language", "mode", "provider", "mail_cv", "kella", "done"];
export const PROVIDERS = [
  { id: "gemini", label: "Gemini (free tier available)", keyHint: "AIza…" },
  { id: "claude", label: "Claude", keyHint: "sk-ant-…" },
  { id: "openai", label: "OpenAI", keyHint: "sk-…" },
  { id: "groq", label: "Groq", keyHint: "gsk_…" },
  { id: "deepseek", label: "DeepSeek", keyHint: "sk-…" },
];
export const normalizeProvider = (v) =>
  PROVIDERS.some((p) => p.id === v) ? v : "gemini";
/** First run = wizard never finished. Existing configured users skip. */
export const needsWizard = (s) => !s?.wizardDone && !(String(s?.brainToken ?? "").trim().length >= 16);
/** Format-only key check (live test = Brain /health + provider ping note). */
export function validateApiKey(provider, key) {
  const k = String(key ?? "").trim();
  if (!k) return { ok: false, error: "Paste your API key, or Skip for local commands only." };
  if (k.length < 16 || /\s/.test(k)) return { ok: false, error: "That key looks too short or contains spaces." };
  const p = normalizeProvider(provider);
  if (p === "gemini" && !/^(AIza|AQ\.)/.test(k)) return { ok: false, error: "Gemini keys usually start with AIza or AQ." };
  if (p === "claude" && !k.startsWith("sk-ant-")) return { ok: false, error: "Claude keys start with sk-ant-." };
  if (p === "groq" && !k.startsWith("gsk_")) return { ok: false, error: "Groq keys start with gsk_." };
  if ((p === "openai" || p === "deepseek") && !k.startsWith("sk-")) return { ok: false, error: "This key should start with sk-." };
  return { ok: true };
}
export const validateKellaKey = (key) => {
  const k = String(key ?? "").trim();
  if (!k) return { ok: true, skipped: true };
  return k.length >= 16 && !/\s/.test(k) ? { ok: true }
    : { ok: false, error: "Kella key looks invalid (16+ chars, no spaces), or Skip." };
};
export const validateMail = (addr) => {
  const a = String(addr ?? "").trim();
  if (!a) return { ok: true, skipped: true };
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a) ? { ok: true }
    : { ok: false, error: "Enter a valid email, or Skip." };
};
/** Strip every secret before persisting wizard choices. */
export function wizardSettings(input) {
  return {
    voiceLang: String(input.voiceLang || "auto"),
    pcMode: input.pcMode === "full_pc" ? "full_pc" : "isolated",
    provider: normalizeProvider(input.provider),
    wizardDone: true,
  };
}
export const SECRET_STORAGE_NOTE =
  "Your key is sent to your Brain for this session only (never saved as plain text, never in .env). Brain restart = enter it again, until Windows Credential Manager storage lands.";
export const KELLA_NOTE =
  "A Kella key alone does not connect Kella: your Brain also needs KELLA_API_URL + KELLA_API_TOKEN set by its admin. This wizard does not store or send the Kella key yet.";
export const MAX_CV_BYTES = 5 * 1024 * 1024;
export function validateCvFile(file) {
  if (!file) return { ok: true, skipped: true };
  if (!/\.(pdf|docx|txt|md)$/i.test(String(file.name ?? "")))
    return { ok: false, error: "CV must be PDF, DOCX, TXT, or MD." };
  if (!(file.size > 0)) return { ok: false, error: "CV file is empty." };
  if (file.size > MAX_CV_BYTES)
    return { ok: false, error: "CV is over 5MB — upload a smaller file." };
  return { ok: true };
}
/** Chunked base64: String.fromCharCode on a whole 5MB array blows the
 *  call stack / crawls; 32KB slices keep it fast and safe. */
export function bytesToBase64Chunked(bytes, chunkSize = 0x8000) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunkSize)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  return btoa(bin);
}
