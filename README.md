# Guardko

Security, Linux VPS & Meghly product-ops agent with a Windows corner
companion and mobile offline escalation.
Single source of truth: `GUARDKO_SPEC.md`. Build order: `ROADMAP.md`.
Agent rules: `AGENT_RULES.md`.

## Current state

Phases **1.1–1.8 are complete and merged**, plus the Brain CORS
allowlist for Tauri webview origins. That covers: shared contracts and
the exact 12 V1 tools, the Kella 4-tier policy gate with audit log,
the Brain Gateway HTTP/WebSocket/SSE API, the Go VPS daemon
(allowlist only, never raw shell), product connectors
(Kella / WP panel / mailmon adapters), the Tauri v2 Windows companion,
mobile PWA + WhatsApp offline escalation, the Gemini LLM router
(tool calls only ever execute through the Kella gate), Brain↔VPS
command polling, optional Supabase persistence, and production
fail-closed connector mode with a smoke test.

Still external/live gates, not code: real Kella/WP/mailmon API
contracts and tokens, a live `GEMINI_API_KEY`, Meta WhatsApp template
approval, a TLS Brain host, Windows CI/PC verification of the Tauri
app, and code signing.

## Monorepo layout

| Path | What | Phase |
| --- | --- | --- |
| `packages/contracts` | Shared TypeScript contracts: Action, Event, Character Sync, exact 12 V1 tools | 1.1 |
| `services/brain-gateway` | 24/7 Cloud Brain & MCP hub (TypeScript/Node 20+): Kella gate, API, event bus, LLM router, connectors, escalation, CORS allowlist | 1.2–1.3, 1.5, 1.7–1.8 |
| `apps/vps-agent` | Linux VPS headless daemon (Go, 7-service allowlist only, never raw shell; polls Brain outbound) | 1.4, 1.8 |
| `apps/desktop-win` | Windows corner companion (Tauri v2, Guardian Fox, voice/chat drawer, Confirm cards) | 1.6, 1.8 |
| `apps/mobile-pwa` | Installable mobile PWA served by the Brain at `/app/*` (pending approvals, catch-up brief) | 1.7 |
| `supabase/migrations` | Optional Supabase schema (audit log, catch-up brief, chat) for `SUPABASE_URL` + service-role persistence | 1.8 |
| `scripts/smoke.mjs` | Local end-to-end smoke test (`npm run smoke`) | 1.8 |

## Approval countdowns

Two different windows, by design:

- **Normal pending approval: 60 seconds.** A `CONFIRMED` action waits
  for a human click for 60s, and the signed single-use
  `approval_token` minted on approval also lives 60s. The desktop
  Confirm card countdown shows this window.
- **Escalated (desktop offline) pending: 10 minutes.** When the
  desktop heartbeat is offline and the pending is escalated to
  WhatsApp/mobile, the pending-approval window extends to 10 minutes
  so the operator can act from the phone; the countdown then shows
  up to ~600s. The gate token itself is still minted at tap time and
  still expires in 60s — only the window to tap Approve/Dismiss is
  longer.

## VPS service allowlist

`vps.tail_service_logs` and `vps.restart_allowlisted_service` accept
exactly 7 services — `nginx`, `postfix`, `dovecot`, `docker`,
`mysql`, `mariadb`, `php8.3-fpm`. The Brain denies anything else
instantly at the Kella gate (audited `DENY`, before any pending
approval, queueing, or daemon wait); the Go daemon re-checks the same
allowlist before any `systemctl`/`journalctl` call.

## Develop

```sh
npm install
npm run build
npm test
npm run smoke
```

Node.js 20+ required. Copy `.env.example` to `.env` locally; never
commit real secrets. `GET /health` reports `phase: "1.8"`.
