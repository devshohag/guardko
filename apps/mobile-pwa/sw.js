// Guardko PWA service worker: offline app shell only.
// API (/v1/*, /mobile/*) is NEVER cached — approvals must be live.
const CACHE = "guardko-pwa-v2";
const SHELL = [
  "/app/", "/app/index.html", "/app/styles.css", "/app/app.js",
  "/app/logic.mjs", "/app/manifest.webmanifest",
  "/app/icon.svg", "/app/icon-192.png", "/app/icon-512.png",
  "/app/assets/fox-idle.png", "/app/assets/fox-listening.png",
  "/app/assets/fox-working.png", "/app/assets/fox-asking.png",
  "/app/assets/fox-alert.png",
];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.pathname.startsWith("/v1/") ||
      url.pathname.startsWith("/mobile/")) {
    return; // network only, never cache
  }
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok && url.pathname.startsWith("/app/")) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })
        .then((hit) => hit ?? caches.match("/app/index.html"))),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow("/app/"));
});
