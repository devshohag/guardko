/**
 * Step 6 first-run wizard (1-click, low PC, no .env for users).
 * Pure logic: steps, validation, provider list. Secrets (BYO API key,
 * mail app-password, Kella key) are NEVER persisted by the wizard:
 * plan is Windows Credential Manager (DPAPI/keyring) via a Tauri
 * command; until that lands the fallback is session-only memory and
 * the UI says so honestly. Non-secret choices save to settings.
 */
export const WIZARD_STEPS = ["brain", "language", "mode", "provider", "mail_cv", "kella", "done"];
export const PROVIDERS = [
  { id: "gemini", label: "Gemini (free tier available)", keyHint: "AIza…" },
  { id: "claude", label: "Claude", keyHint: "sk-ant-…" },
  { id: "openai", label: "OpenAI", keyHint: "sk-…" },
  { id: "groq", label: "Groq", keyHint: "gsk_…" },
  { id: "deepseek", label: "DeepSeek", keyHint: "sk-…" },
];
export const normalizeProvider = (v) =>
  PROVIDERS.some((p) => p.id === v) ? v : "gemini";
/** Curated Gemini choices; custom is an Advanced escape hatch for
 *  per-project limits/deprecations. Helium is the standard default;
 *  free quota is per project, not a fixed request count. */
export const FLASH_LITE_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_MODEL = FLASH_LITE_MODEL;
export const MODEL_CHOICES = [
  { id: DEFAULT_MODEL, label: "Gemini Flash-Lite (default)" },
  { id: "gemini-helium", label: "Gemini Helium" },
  { id: "custom", label: "Custom model ID (Advanced)" },
];
export const normalizeModelChoice = (v) => v === "gemini-helium" ? DEFAULT_MODEL : MODEL_CHOICES.some((m) => m.id === v) ? v : DEFAULT_MODEL;
export const normalizeCustomModel = (v) => String(v ?? "").trim().slice(0, 128);
export function validateModel(choice, customModel) {
  const c = normalizeModelChoice(choice);
  if (c !== "custom") return { ok: true, model: c };
  const model = normalizeCustomModel(customModel);
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)
    ? { ok: true, model }
    : { ok: false, error: "Enter a plain custom model ID (letters, digits, . _ : / -)." };
}
export const resolveModel = (choice, customModel) =>
  validateModel(choice, customModel).model ?? DEFAULT_MODEL;
/** First run = wizard never finished. The Brain token is automatic
 *  (discovered locally), so its presence must NOT skip setup. */
export const needsWizard = (s) => !s?.wizardDone;
/** Wizard Brain verify verdict from the two live checks: GET /health
 *  (Brain up) + authenticated GET /v1/character/state (auto token
 *  accepted). Pure so the exact user-facing reason is unit-tested. */
export function classifyBrainVerify({ healthOk = false, authOk = false } = {}) {
  if (healthOk && authOk)
    return { ok: true, note: "Brain connected automatically — you're good. No token needed." };
  if (!healthOk)
    return { ok: false, note: "Brain is not running on this PC yet. Start the Brain window (npm start in the Guardko folder), then Check again — or Skip and finish setup first." };
  return { ok: false, note: "Brain is running but did not accept the automatic connection. Restart the Brain window, then Check again — or Skip and finish setup first." };
}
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
    modelChoice: normalizeModelChoice(input.modelChoice),
    customModel: normalizeCustomModel(input.customModel),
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
