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

## Proactive status polling (optional, default OFF)

**Kella is the source of truth for threat detection.** Guardko does
not detect threats and adds no detection logic. With
`GUARDKO_PROACTIVE_CHECKS=1` the Brain only polls the *existing*
SILENT status tools of configured/live connectors through the Kella
policy gate (`kella.get_active_threats`, `kella.audit_log_summary`,
`wp.site_health_check` for `GUARDKO_PROACTIVE_WP_SITE_IDS`,
`mailmon.mail_queue_status`, `mailmon.check_blacklist_dns` for
`GUARDKO_PROACTIVE_MAILMON_DOMAINS`) and briefs/alerts on what those
systems report. Mock or `not_configured` connectors are skipped
(logged once), never briefed as real status. Interval:
`GUARDKO_PROACTIVE_INTERVAL_MS` (default 300000, bounds
60000–86400000). Results are deduplicated by fingerprint — a
brief/event fires only on a status change (or first warn/critical
observation; an info baseline is silent) — and a capped history ring
(200 entries) persists at `proactive-history.json` beside
`BRAIN_STATE_PATH` (override `GUARDKO_PROACTIVE_HISTORY_PATH`), so a
restart does not re-brief unchanged status. Critical findings also
go through the existing offline escalation. No new tools: the locked
12-tool catalog is unchanged.

## Personal assistant + voice (Phase 2)
Mail (`mail.search/read/reply_check` SILENT, `mail.send` CONFIRMED via
IMAP/SMTP app password), public job search + dated note (LinkedIn
search URL only — no login/scraping), `assistant.daily_report`.
Voice call: tap mic once and just talk — VAD auto-sends on a pause,
Guardko speaks the reply (Bangla via cloud TTS `POST /v1/tts`,
Gemini speech, even when the PC has no Bangla voice; local voice
otherwise), then listens again with no tap. Talking over Guardko
interrupts it (barge-in, echo-cancelled mic). Tap mic again to end.
Talking mode (Settings, default off): mic stays on and Guardko quietly
listens for its name (default "Guardko", renameable in Settings — say
"Guardko, mail check koro" in one breath or just the name, then talk).
While quiet Guardko records/uploads nothing and makes no Brain/API
call; the WebView speech engine spots the name (lightweight transcript
keyword spotting, not a neural wake-word model — if the WebView has no
speech engine, it says so). After the chat, 20s of silence or "chup" /
"that's all" returns it to quiet wake listening.
Transcription: cloud primary (`POST /v1/transcribe`, Gemini audio,
auto language — English/Bangla/any), Web Speech fallback.
Note: transcription is Gemini-only for now — with a non-Gemini chat
provider (Claude/OpenAI/Groq/DeepSeek) `/v1/transcribe` returns a
labelled mock and the desktop falls back to Web Speech; chat tools
(mail/jobs/etc.) still work on every provider.
See `.env.example` Phase 2 section.

## PC / browser modes (Step 4)

Settings → PC/browser mode: **Isolated browser** (default, dedicated
window, no main-browser profile) or **Full PC control** (explicit
opt-in, click/type in any app). Every `pc.action` needs human Confirm;
password/payment fields and Guardko's own Confirm card are blocked;
touching the mouse pauses, Ctrl+Alt+Esc stops. Patterns adapted from
[Mikuda](https://github.com/ferdousmikdad/Mikuda) (MIT). Mic capture
follows Mikuda's pattern (16 kHz mono, 20 ms pieces, room-noise
speech splitter, WAV in memory); the sentence goes to the Brain for
Gemini API transcription — no local Whisper model, no browser-login
decision path.
Honest limit: isolated read returns title/URL only, actions are
dispatched (verify visually); full-PC read returns foreground title only.

## Run the Brain

```sh
cp .env.example .env   # fill in BRAIN_API_TOKEN, KELLA_APPROVAL_SECRET, ...
npm install
npm start              # builds, then runs the Brain Gateway
curl http://127.0.0.1:8787/health
```

The Brain loads `.env` from the working directory (else the repo
root; `$GUARDKO_ENV_FILE` overrides the path) but never overrides
variables already set in the real environment. Alternatives:
`docker compose up -d --build` (see `docker-compose.yml`; loopback
port, state/audit in a named volume) or the hardened systemd unit
example in `deploy/guardko-brain.service`. Front either with a TLS
reverse proxy for public access. See `CHANGELOG.md` for releases;
licensed under MIT (`LICENSE`).

## Develop

```sh
npm install
npm run build
npm test
npm run smoke
```

Node.js 20+ required. Copy `.env.example` to `.env` locally; never
commit real secrets. `GET /health` reports `phase: "1.8"`.

Step 6: first-run 1-click wizard (language, mode, BYO provider key test, optional mail/CV, optional Kella key). No .env for users, low-PC/no-GPU. Secrets: Windows Credential Manager plan, session-only fallback — never plain text.
