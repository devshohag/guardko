// Cancel a pending approval on the Brain (POST /v1/dismiss/:id via
// the authenticated brain client). Local hide is ONLY a fallback
// when that call fails, and the returned message says so plainly:
// the pending still exists on Brain until it expires and could
// still be approved from another client. An aborted call (emergency
// stop) may already have reached Brain, so it neither claims
// success nor hides the card — caller re-checks state instead.
export async function dismissPending({ send, isAbortError }) {
  try {
    await send();
    return { outcome: "dismissed", localHide: false, message: "Cancelled on Brain." };
  } catch (err) {
    if (isAbortError?.(err)) {
      return {
        outcome: "aborted",
        localHide: false,
        message:
          "Stop pressed after Cancel was sent — Brain may already have cancelled it. Checking…",
      };
    }
    const reason = err?.message ?? String(err);
    return {
      outcome: "local-hide",
      localHide: true,
      message:
        `Cancel didn't reach Brain (${reason}) — hidden on this PC only. ` +
        "Brain still holds it until it expires; it could still be approved elsewhere.",
    };
  }
}
