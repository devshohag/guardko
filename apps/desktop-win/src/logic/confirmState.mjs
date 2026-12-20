import { secondsLeft } from "./countdown.mjs";

// Same pending re-rendered: refresh the stored expiry so the countdown
// tick never runs against a stale expires_at from first render.
export function refreshConfirmRefs(refs, pending) {
  if (refs && pending) refs.expiresAt = pending.expires_at;
  return refs;
}

// While ANY approve/dismiss is in flight, every Confirm/Cancel button
// is disabled — not just the card being acted on — so a second card
// can never be confirmed/dismissed mid-flight.
export function confirmButtonState({ approvingId, dismissingId, pendingId, expiresAt, now }) {
  const busy = (approvingId !== null && approvingId !== undefined) ||
    (dismissingId !== null && dismissingId !== undefined);
  const left = secondsLeft(expiresAt, now);
  return {
    approveDisabled: busy || left <= 0,
    dismissDisabled: busy,
    approveLabel: approvingId === pendingId ? "Confirming…" : "Confirm",
    dismissLabel: dismissingId === pendingId ? "Cancelling…" : "Cancel",
    left,
  };
}
