// Brain reconnect policy: classify failures, decide retry + hint.
// Network failure (Brain window closed / crash) is retryable; HTTP
// auth/validation errors are not — retrying those only spams cards.
export const STREAM_STALL_MS = 40_000; // server heartbeat is 25s
export const CHAT_RETRY_ATTEMPTS = 4;
export function isNetworkError(err) {
  const m = String(err?.message ?? err ?? "").toLowerCase();
  return err?.name === "TypeError" || /failed to fetch|network|econnrefused|connection refused|load failed|stream stalled|socket|fetch failed/.test(m);
}
export function reconnectHint(attempt, brainUrl = "") {
  if (attempt < 2) return "Brain disconnected, retrying…";
  const local = /127\.0\.0\.1|localhost/.test(brainUrl);
  return local
    ? "Brain cholche na mone hocche — Brain window khule `npm start` chalau (D:\\guardko), ami nijei abar connect korbo."
    : "Brain unreachable — check the Brain server is running, ami nijei abar connect korbo.";
}
export function chatRetryStatus(attempt, delayMs) {
  return `Brain-e connect hocche na, ${Math.max(1, Math.round(delayMs / 1000))}s por abar try korchi (${attempt}/${CHAT_RETRY_ATTEMPTS})…`;
}
export const CHAT_QUEUED_STATUS =
  "Brain off — message queue-te rakhlam, Brain uthlei nijei pathiye dibo. Brain window-e `npm start` chalau.";
export function newClientMessageId(random = Math.random) {
  return `cm-${Date.now().toString(36)}-${Math.floor(random() * 1e9).toString(36)}`;
}
