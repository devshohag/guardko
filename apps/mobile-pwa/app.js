// Guardko Mobile PWA (Phase 1.7). Polling + Notification API (Web Push
// VAPID is deferred — see README). All server text via textContent.
import {
  briefCounts, createInFlightGuard, formatCountdown, livePendings,
  moodLabel, notificationFor, protectionStatus, validateSettings,
} from "./logic.mjs";

const $ = (id) => document.getElementById(id);
const store = {
  get brainUrl() { return localStorage.getItem("guardko-brain-url") || location.origin; },
  get token() { return localStorage.getItem("guardko-token") || ""; },
};
let character = null;
let connected = false;
let notifyState = { fingerprints: [] };
let busyId = null;

function setStatus(text) { $("status").textContent = text; }

async function api(path, options = {}) {
  const settings = validateSettings({ brainUrl: store.brainUrl, token: store.token });
  if (!settings.ok) throw new Error(settings.errors.join("; "));
  const res = await fetch(`${settings.brainUrl}${path}`, {
    ...options,
    redirect: "error", // never forward the Bearer token on a 3xx
    headers: {
      authorization: `Bearer ${store.token}`,
      ...(options.body ? { "content-type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Brain HTTP ${res.status}`);
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const FOX_SRC = { idle: "/app/assets/fox-idle.png", listening: "/app/assets/fox-listening.png",
  working: "/app/assets/fox-working.png", asking: "/app/assets/fox-asking.png", alert: "/app/assets/fox-alert.png" };
const MOOD_DOT = { idle: "#22C55E", listening: "#22D3EE", working: "#0284C7", asking: "#F59E0B", alert: "#EF4444" };
for (const src of Object.values(FOX_SRC)) { const i = new Image(); i.src = src; }

function renderProtection() {
  // Honest status even with stale character data: a failed poll
  // flips this to disconnected instead of leaving a protected claim.
  $("protection").textContent = protectionStatus({
    connected, connectors: character?.connectors ?? null,
  }).text;
}

function render() {
  renderProtection();
  if (!character) return;
  const pendings0 = livePendings(character.pending_approvals, Date.now());
  const mood = character.mood === "alert" ? "alert" : pendings0.length ? "asking"
    : (Object.hasOwn(FOX_SRC, character.mood) ? character.mood : "idle");
  $("mood").textContent = `${moodLabel(character.mood)} — ${character.bubble_text ?? ""}`;
  const fox = $("fox");
  if (fox.dataset.mood !== mood) { fox.dataset.mood = mood; fox.src = FOX_SRC[mood]; }
  $("hero").dataset.mood = mood;
  $("status-dot").style.background = MOOD_DOT[mood];
  $("alert-banner").hidden = !(mood === "alert" || pendings0.length > 0);

  const pendingBox = $("pending");
  pendingBox.replaceChildren();
  const pendings = livePendings(character.pending_approvals, Date.now());
  if (pendings.length === 0) pendingBox.append(el("p", "muted", "None."));
  for (const pending of pendings) {
    const critical = mood === "alert" || /block/i.test(pending.summary);
    const card = el("div", critical ? "card critical" : "card");
    card.append(el("div", "shield-icon", "!"));
    card.append(el("p", "summary", pending.summary));
    card.append(el("p", "sub", critical
      ? "Requires your approval to execute." : `Action: ${pending.tool_id}`));
    const countdown = el("p", "countdown", `Expires in ${formatCountdown(pending.expires_at, Date.now())}`);
    card.append(countdown);
    const row = el("div", "row");
    const approve = el("button", "approve",
      /block/i.test(pending.summary) ? "Approve Block" : "Approve");
    const dismiss = el("button", "secondary", "Dismiss");
    approve.disabled = dismiss.disabled = busyId !== null;
    approve.onclick = () => act(pending.id, "approve");
    dismiss.onclick = () => act(pending.id, "dismiss");
    row.append(approve, dismiss);
    card.append(row);
    pendingBox.append(card);
  }

  const brief = Array.isArray(character.offline_brief) ? character.offline_brief : [];
  const counts = briefCounts(brief);
  $("brief-count").textContent = counts.total ? `${counts.total}` : "";
  const briefBox = $("brief");
  briefBox.replaceChildren();
  if (brief.length === 0) briefBox.append(el("p", "muted", "All caught up."));
  for (const entry of [...brief].reverse().slice(0, 50)) {
    const row = el("div", "brief-entry");
    row.append(el("span", `sev-${entry.severity}`, `${entry.severity.toUpperCase()} `));
    row.append(document.createTextNode(entry.summary));
    briefBox.append(row);
  }
}

async function act(id, action) {
  if (busyId) return;
  busyId = id;
  render();
  try {
    const res = await api(`/v1/${action}/${encodeURIComponent(id)}`, { method: "POST", body: {} });
    setStatus(action === "approve"
      ? (res?.success === false
        ? "Approved, but it did NOT execute — connector not configured / failed."
        : "Approved and executed.")
      : "Dismissed.");
  } catch (err) {
    setStatus(err.message);
  } finally {
    busyId = null;
    await refresh();
  }
}

// Poll interval, save/ack/act completions can all call refresh at
// once; coalesce overlaps into a single in-flight run.
const refresh = createInFlightGuard(async () => {
  try {
    character = await api("/v1/character/state");
    connected = true;
    const presence = await api("/v1/desktop/presence").catch(() => null);
    if (presence) {
      $("presence").textContent = presence.desktop_online ? "desktop online" : "desktop OFFLINE";
    }
    const { note, fingerprints } = notificationFor(notifyState, character);
    notifyState = { fingerprints };
    if (note && "Notification" in window && Notification.permission === "granted") {
      new Notification(note.title, { body: note.body, icon: "/app/icon-192.png" });
    }
    const chat = await api("/v1/chat?limit=20").catch(() => ({ messages: [] }));
    const chatBox = $("chat");
    chatBox.replaceChildren();
    if (!chat.messages?.length) chatBox.append(el("p", "muted", "No messages."));
    for (const message of chat.messages ?? []) {
      chatBox.append(el("div", "chat-entry", `${message.role}: ${message.text}`));
    }
    render();
  } catch (err) {
    connected = false;
    renderProtection();
    setStatus(err.message);
  }
});

$("brain-url").value = store.brainUrl;
$("token").value = store.token;
$("save").onclick = () => {
  const settings = validateSettings({ brainUrl: $("brain-url").value, token: $("token").value.trim() });
  if (!settings.ok) { setStatus(settings.errors.join("; ")); return; }
  localStorage.setItem("guardko-brain-url", settings.brainUrl);
  localStorage.setItem("guardko-token", $("token").value.trim());
  setStatus("Saved. Connecting…");
  refresh();
};
$("ack").onclick = async () => {
  try { await api("/v1/character/ack", { method: "POST", body: {} }); } catch (err) { setStatus(err.message); }
  refresh();
};
$("notify").onclick = async () => {
  if (!("Notification" in window)) { setStatus("Notifications not supported here."); return; }
  setStatus(`Notification permission: ${await Notification.requestPermission()}`);
};

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" }).catch(() => {});
}
refresh();
setInterval(refresh, 10_000);
setInterval(render, 1_000); // countdowns
