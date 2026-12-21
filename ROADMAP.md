# GUARDKO — Phase-by-Phase Roadmap & Acceptance Criteria

Work **one phase at a time**. A phase is only marked `[x]` after the Reviewer (Tech Lead) approves `review_pack.txt`.

---

## [x] Phase 1.1 — Monorepo Skeleton & Shared Contracts
**Goal:** Initialize clean repo structure (`services/brain-gateway`, `apps/vps-agent`, `apps/desktop-win`, `packages/contracts`) and TypeScript schemas for Action, Event, Character Sync, and the 12 V1 tools.
**Acceptance Criteria:**
- Clean folder structure with `.gitignore`, `.env.example`, and strict `tsconfig.json`.
- Exact 12 V1 tools defined with `id`, `source`, `risk`, and `requiredParams`.
- `npm run build` and `npm test` pass with zero errors.

## [x] Phase 1.2 — Kella 4-Tier Policy Gate & Audit Log
**Goal:** Build `kellaGate.ts` enforcing `SILENT`, `LOGGED`, `CONFIRMED`, `BLOCKED`, OWASP ASI01/ASI05 parameter sanitization, 60-second single-use approval tokens, and persistent audit logging.
**Acceptance Criteria:**
- Unknown tools and dangerous patterns (`rm -rf`, `| bash`, `/etc/shadow`, etc.) return `DENY`.
- `CONFIRMED` tools cannot execute without consuming a valid, unexpired `approval_token`.
- Unit tests cover all 4 tiers, expired tokens, replay attempts, and injection payloads.

## [x] Phase 1.3 — 24/7 Cloud Brain Gateway API & Event Bus
**Goal:** HTTP/WebSocket gateway exposing `/health`, `/v1/tools`, `/v1/execute`, `/v1/approve/:id`, `/v1/events/ingest`, `/v1/character/state`, `/v1/chat`, and `/v1/audit`, plus offline catch-up brief queue.
**Acceptance Criteria:**
- API authentication via Bearer secret (no unauthenticated write endpoints).
- Ingesting a `critical` event switches character mood to `alert` and queues an offline brief entry.
- Full integration tests pass.

## [x] Phase 1.4 — Linux VPS Headless Daemon (Go)
**Goal:** Lightweight Go daemon (`apps/vps-agent`) reading CPU/RAM/Disk metrics, tailing allowlisted `systemd` logs, restarting allowlisted services only with signed approval, and pushing critical alerts to Cloud Brain.
**Acceptance Criteria:**
- Hardcoded allowlist of services only (`nginx`, `postfix`, `dovecot`, `docker`, `mysql`, `mariadb`, `php8.3-fpm`).
- Zero raw shell execution (`sh -c` forbidden).
- Hardened `guardko-agent.service` included; `go test ./...` and Linux `amd64` build pass.

## [x] Phase 1.5 — V1 Product Connectors (Kella, WP/Manage Panel, Email Monitor)
**Goal:** Wire real/adapter HTTP clients for the 9 product tools with timeout, retry, and mock mode for safe local testing.
**Acceptance Criteria:**
- All 9 product tools route through Kella Policy Gate before calling external APIs.
- Mock mode works offline for automated tests.

## [x] Phase 1.6 — Windows Corner Companion (Tauri v2)
**Goal:** Transparent, always-on-top Tauri v2 desktop app docked at bottom-right with the 5-state Guardian Fox, floating Voice & Chat Drawer, inline 60s Confirm Card, and Double-`Esc` emergency stop.
**Acceptance Criteria:**
- Live syncs with Cloud Brain WebSocket/polling.
- Spoken/typed input stays in persistent chat bubbles; Silent Mode toggle works.
- Double-`Esc` immediately cancels active work.

## [x] Phase 1.7 — Mobile PWA & WhatsApp Offline Escalation
**Goal:** Installable mobile PWA screen + WhatsApp webhook dispatcher when Windows client is offline, with 1-tap `Approve / Dismiss`.
**Acceptance Criteria:**
- When desktop heartbeat is offline, critical alerts dispatch to WhatsApp/PWA.
- Approving from mobile executes the pending action and updates Catch-up Brief.

## [x] Phase 2 — Personal Assistant Basics (2026-12-21, Gemini roadmap order)
- [x] 2.1 Cloud voice (Gemini audio transcription, auto language) + English-first universal shell; Web Speech fallback; no local Whisper.
- [x] 2.2 Mail OAuth (XOAUTH2) / IMAP app-password; send CONFIRMED only.
- [x] 2.3 CV + job digest from compliant public sources only; no LinkedIn scraping.
- [x] 2.4 Assisted apply pack (per-apply CONFIRMED, owner submits); no auto-apply bot, no PC browser takeover.
- [ ] 2.5 Optional browser extension later (only if owner asks; still no CAPTCHA bypass/auto-submit).
**Goal:** Owner scope expansion: security + basic personal assistant.
- [x] Mail IMAP/SMTP connector (app password env): `mail.search`/`mail.read`/`mail.reply_check` SILENT, `mail.send` CONFIRMED, labelled mock / fail-closed.
- [x] Public job finder + dated note file; LinkedIn search URL only (no login/scraping — no public API).
- [x] `assistant.daily_report`: mail replies + jobs + security summary.
- [x] Job aggregate (public APIs + LinkedIn/Google URLs), CV upload/parse, preset profile, per-job CONFIRMED apply (email+CV) / apply-assist pack (no login/CAPTCHA/auto-submit), reply tracking, daily once digest.
- [ ] Live mailbox verification (needs owner's app password in `.env`).

---

## Copy-Paste Starter Prompt for Muse (Phase 1.1)
> Read `GUARDKO_SPEC.md`, `ROADMAP.md`, and `AGENT_RULES.md` completely first.
> Implement **ONLY Phase 1.1 (Monorepo Skeleton & Shared Contracts)**—do not start Phase 1.2 yet.
> Make sure TypeScript compiles cleanly and unit tests pass for the 12 V1 tool definitions and schemas. When done, stop and list every file you created so I can run `review.bat` for Tech Lead review.

## [ ] Step 4 — Mikuda 2 Modes (isolated browser + full PC)
**Goal:** Typed PC/browser actions through Kella gate. Isolated browser
default; full PC explicit settings opt-in. Secret fields and Guardko's
own Confirm card hard-blocked; mouse-touch pause; Ctrl+Alt+Esc stop.
Patterns adapted from Mikuda (ferdousmikdad/Mikuda, MIT), no code copied.
**Acceptance:** pc.read SILENT / pc.action CONFIRMED, desktop polls Brain
command bus, mode enforced locally, tests pass. Windows PC live test pending.
