// 60s Confirm Card countdown derived from server expires_at (never local TTL).
export function secondsLeft(expiresAtIso, nowMs) {
  const exp = Date.parse(expiresAtIso);
  if (!Number.isFinite(exp)) return 0;
  return Math.max(0, Math.ceil((exp - nowMs) / 1000));
}
export function isExpired(expiresAtIso, nowMs) { return secondsLeft(expiresAtIso, nowMs) <= 0; }
/** Fraction 0..1 of the 60s window remaining, for the progress bar. */
export function fractionLeft(expiresAtIso, nowMs, windowMs = 60_000) {
  const exp = Date.parse(expiresAtIso);
  if (!Number.isFinite(exp)) return 0;
  return Math.min(1, Math.max(0, (exp - nowMs) / windowMs));
}
