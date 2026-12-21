# Changelog

All notable changes to Guardko are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
- Step 4 PC/browser modes: isolated browser (default) + full-PC opt-in,
  typed actions via Kella gate (pc.read SILENT, pc.action CONFIRMED),
  secret-field/own-Confirm blocks, mouse-touch pause, instant stop,
  settings switch. Patterns adapted from Mikuda (MIT); no code copied.
  25 tools total. Windows live verification pending.
- Step 3 minors: emergency stop discards recording, mail private-host
  block, job-finder streaming response cap.
- Phase 2 personal assistant: mail IMAP/SMTP tools (send CONFIRMED), public job search + note (LinkedIn URL only, no scraping), daily report. 23 tools total.

### Added (Step 2 — minimal-cost API router, BYO key)

- 4-tier router (local command → cache → small model → big model),
  3 adapters (Gemini / Claude / OpenAI-compatible for OpenAI, Groq,
  DeepSeek), provider settings via env, per-task token/call budget,
  dotted tool-name mapping, key redaction. Cloud only, no local model.

### Added (Batch D — proactive, corrected scope)

- Optional proactive status polling, **default OFF**
  (`GUARDKO_PROACTIVE_CHECKS=1`, `GUARDKO_PROACTIVE_INTERVAL_MS`
  default 300000, bounds 60000–86400000). Kella remains the source of
  truth for threat detection; Guardko adds no detection logic and no
  new tools — it only polls existing SILENT Kella/WP/mailmon status
  tools of configured/live connectors through the Kella gate and
  briefs/alerts (critical via existing offline escalation). Mock /
  `not_configured` connectors are skipped and logged once; results
  are fingerprint-deduplicated (brief/event on change or first
  warn/critical; info baseline silent) with a capped (200) persisted
  history ring (`proactive-history.json` beside `BRAIN_STATE_PATH`),
  so restarts do not re-brief unchanged status. WP site ids / mailmon
  domains via `GUARDKO_PROACTIVE_WP_SITE_IDS` /
  `GUARDKO_PROACTIVE_MAILMON_DOMAINS`.

### Security (Batch C)

- Secret distinctness: `BRAIN_API_TOKEN`, `KELLA_APPROVAL_SECRET`,
  `MOBILE_LINK_SECRET`, and `VPS_AGENT_TOKEN` must be pairwise
  distinct when set (Brain + Go daemon startup fails otherwise). No
  default secret reuse: unset `MOBILE_LINK_SECRET` is an ephemeral
  per-process secret with a warning (`GUARDKO_STRICT_PRODUCTION=1`
  fails startup); unset `VPS_AGENT_TOKEN` keeps its documented
  `BRAIN_API_TOKEN` fallback for daemon poll/result.
- General per-IP + global rate limits on execute/approve/dismiss,
  events ingest, desktop heartbeat, stream opens (+ concurrent
  stream caps), and chat; `GUARDKO_TRUST_PROXY=1` opt-in
  `X-Forwarded-For` first-hop rate-limit IP. Server
  `headersTimeout`/`requestTimeout`/`maxConnections` set.
- Event `summary` capped at 500 chars (contract rejects, state
  truncates defensively).
- `kella.block_ip` refuses loopback/private/reserved/link-local/
  multicast/unspecified IPs (instant audited `DENY`).
- Audit log: fsync per entry, size rotation, `prev_hash` hash chain,
  and a `COMPLETED` entry after every execution outcome (Supabase
  users: apply `supabase/migrations/002_guardko_audit_chain.sql`).
- LLM tool results are deep-redacted (Bearer/api-key/`password=`-style
  secrets) before being sent to Gemini; mobile PWA uses
  `Object.hasOwn` whitelists for severity/mood lookups.

### Fixed

- Desktop Cancel now calls the authenticated `POST /v1/dismiss/:id`
  instead of hiding the card locally; local hide remains only as a
  failure fallback with an explicit message that Brain still holds
  the pending approval until it expires.
- Honest protection status: character state carries a per-connector
  mode summary (live/mock/not_configured/polling/not_connected +
  aggregate), and desktop + mobile PWA show "All Systems Protected"
  only when connected with every connector live — otherwise
  "Connected (mock data)", "Setup needed", or disconnected.

## [0.2.0] - 2026-12-20

Runnability release: the Brain can now be started, containerised, and
installed as a service without hand-wiring.

### Added

- Zero-dependency `.env` loader for the Brain process entry: reads
  `$GUARDKO_ENV_FILE`, else `./.env`, else the repo-root `.env`;
  supports comments, `export ` prefix, single/double quotes with
  escapes, and CRLF/BOM. It never overrides variables already set in
  the real environment and never logs values.
- `npm start` at the repo root: builds, then runs the Brain Gateway.
- `Dockerfile` (multi-stage, non-root `guardko` user, `/health`
  healthcheck, `/app/data` volume for state + audit) and
  `docker-compose.yml` (loopback-only port, `env_file` secrets,
  read-only rootfs, dropped capabilities, named data volume).
- `deploy/guardko-brain.service`: hardened systemd unit example
  (dedicated user, `EnvironmentFile`, `StateDirectory`, sandboxing).
- MIT `LICENSE` and this changelog.

### Changed

- Version bumped to 0.2.0 across the monorepo packages, the Tauri
  desktop app config, and its Cargo manifest.

## [0.1.0] - 2026-12-20

Phases 1.1–1.8 complete and merged:

- Shared contracts with the exact 12 V1 tools (1.1).
- Kella 4-tier policy gate with signed approvals and audit log (1.2).
- Brain Gateway HTTP/WebSocket/SSE API (1.3).
- Go VPS daemon: 7-service allowlist only, never raw shell (1.4).
- Product connectors: Kella / WP panel / mailmon adapters (1.5).
- Tauri v2 Windows corner companion (1.6).
- Mobile PWA + WhatsApp offline escalation (1.7).
- Polish: Gemini LLM router (tool calls only via the Kella gate),
  Brain↔VPS command polling, optional Supabase persistence,
  production fail-closed connector mode, smoke test, and the Brain
  CORS allowlist for Tauri webview origins (1.8).

- Step 6 wizard: language/mode/provider BYO key/mail+CV/Kella, secret session-only fallback.
