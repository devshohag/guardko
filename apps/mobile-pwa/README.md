# Guardko Mobile PWA (Phase 1.7)

Installable mobile interface for approvals, critical alerts and the
catch-up brief. Served by the Brain Gateway at `/app/` (whitelist
static files + strict CSP); can also be hosted standalone — set the
Brain URL in Settings.

- Pending approvals with countdown, 1-tap Approve / Dismiss
  (`POST /v1/approve/:id`, `POST /v1/dismiss/:id`, operator Bearer)
- Catch-up brief + ack, recent chat (read), desktop presence pill
- Honest protection status in the header: "All Systems Protected"
  only when connected AND every Brain connector reports live;
  otherwise mock-data / setup-needed / disconnected, with modes
- Polls every 10s; Notification API alerts for new critical brief
  entries / pending approvals (permission button in Settings)
- Service worker caches only the app shell; `/v1/*` and `/mobile/*`
  are never cached, approvals are always live

## Security notes

- The operator token is stored in `localStorage` on this device.
  Anyone holding the unlocked phone + token can approve CONFIRMED
  actions — use a screen lock, and treat token rotation as the
  revocation path (single shared operator token, Phase 1.3 model).
- Brain URL must be https (http loopback only); fetches use
  `redirect: "error"` so the token is never forwarded on a 3xx.
- All server text is rendered with `textContent` (no innerHTML).

## Deferred

Web Push with VAPID (needs subscription storage + key management)
is deferred; WhatsApp escalation + polling notifications cover V1.
Native Android/iOS apps are V2 per spec.

Fox avatar assets: `assets/fox-*.png` are stored base64 in git; run `./decode-icons.sh` before serving if the PNGs are missing.
