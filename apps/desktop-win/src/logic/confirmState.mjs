import { secondsLeft } from "./countdown.mjs";

// Same pending re-rendered: refresh the stored expiry so the countdown
// tick never runs against a stale expires_at from first render.
export function refreshConfirmRefs(refs, pending) {
  if (refs && pending) refs.expiresAt = pending.expires_at;
  return refs;
}

// While ANY approval is in flight, every Confirm/Dismiss button is
// disabled — not just the card being approved — so a second card can
// never be confirmed/dismissed mid-flight.
export function confirmButtonState({ approvingId, pendingId, expiresAt, now }) {
  const busy = approvingId !== null && approvingId !== undefined;
  const left = secondsLeft(expiresAt, now);
  return {
    approveDisabled: busy || left <= 0,
    dismissDisabled: busy,
    approveLabel: approvingId === pendingId ? "Confirming…" : "Confirm",
    left,
  };
}
