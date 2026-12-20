// Reconnect backoff: exponential with cap + jitter (jitter injectable for tests).
export function backoffDelay(attempt, { baseMs = 1000, capMs = 30_000, jitter = Math.random } = {}) {
  const exp = Math.min(capMs, baseMs * 2 ** Math.min(attempt, 10));
  return Math.round(exp / 2 + jitter() * (exp / 2));
}
