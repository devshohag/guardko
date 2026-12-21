// Brain HTTP client. Central guard: when settings are invalid (bad URL
// or missing/short token) NOTHING is sent — the token must never go to
// an unvalidated URL, from any caller (chat, stream, approve, ack).
// Redirects are errors: a 3xx must never forward the Bearer token to
// another origin or silently swallow a write.
export function assertSettingsValid(settingsValid) {
  if (!settingsValid) {
    const err = new Error("Brain is not connected yet — start the Brain window on this PC and Guardko connects automatically.");
    err.code = "SETTINGS_INVALID";
    throw err;
  }
}

export function createBrainClient({ getSettings, isSettingsValid, fetchImpl } = {}) {
  const doFetch = fetchImpl ?? ((...args) => fetch(...args));

  async function rawFetch(path, { method = "GET", body, signal, accept } = {}) {
    assertSettingsValid(isSettingsValid());
    const { brainUrl, brainToken } = getSettings();
    return doFetch(brainUrl + path, {
      method,
      signal,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${brainToken}`,
        "Content-Type": "application/json",
        ...(accept ? { Accept: accept } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  return {
    async fetchJson(path, opts = {}) {
      const res = await rawFetch(path, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Brain HTTP ${res.status}`);
      return data;
    },
    fetchStream(signal) {
      return rawFetch("/v1/stream", { signal, accept: "text/event-stream" });
    },
  };
}
