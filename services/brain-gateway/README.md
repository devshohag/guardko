# Brain Gateway

24/7 Cloud Brain & MCP hub (TypeScript / Node.js 20+).

Phase 1.2: **Kella Policy Gate** (`src/kellaGate.ts`). Phase 1.3 adds the
HTTP/WebSocket API and event bus (`src/server.ts` entrypoint). Phase 1.5
adds **product connectors** (`src/connectors.ts` + `src/httpClient.ts`).

## Kella Policy Gate

Every action executes only through `KellaGate.execute(action, executor)`;
the executor callback runs only on `ALLOW`.

| Tier | Behavior |
|---|---|
| `SILENT` | Read-only, executes immediately |
| `LOGGED` | Safe reversible write, executes + audit-logged (fail-closed) |
| `CONFIRMED` | Executes only after consuming a valid approval token; without one returns `NEEDS_APPROVAL` |
| `BLOCKED` | Unknown tool, tier downgrade, invalid contract, dangerous/injection params → hard `DENY` |

- **Approval tokens** (`src/approvalTokens.ts`): HMAC-SHA256 signed with an
  injected secret (env `KELLA_APPROVAL_SECRET`, never hardcoded), 60-second
  expiry, single-use nonce, bound to `tool_id` + canonical params hash.
  Issue one via `gate.requestApproval(action)` after a real human confirm.
  In production use a **32-byte / 256-bit random secret** (e.g.
  `openssl rand -hex 32`); the enforced 16-character minimum is only a
  floor, not a recommendation.
- **Sanitization** (`src/sanitize.ts`, OWASP ASI01/ASI05): dangerous-pattern
  denylist (`rm -rf`, pipe-to-shell, `/etc/shadow`, command substitution,
  chaining, traversal, …) plus a strict allowlist format per param
  (IP / domain / site_id / service / operation).
- **Audit log** (`src/auditLog.ts`): append-only JSONL via `FileAuditLog`
  (injected path, env `KELLA_AUDIT_LOG_PATH`), written synchronously and
  **fsync'd** before execution, **hash-chained** (`prev_hash`/`hash` per
  entry; `verifyAuditChain` detects tamper/delete/reorder; chain
  survives restart + rotation) and **size-rotated** (default 10 MiB ×
  5 files, `KELLA_AUDIT_MAX_BYTES`/`KELLA_AUDIT_MAX_FILES`). Every
  `ALLOW` is paired with a `COMPLETED` entry after the executor
  outcome. Entries hold a params hash, never tokens or secrets.
  Fail-closed: audit write failure blocks `LOGGED`/`CONFIRMED` execution
  (token not consumed); `DENY` stays `DENY`; `SILENT` may run with the
  failure surfaced as `audit_error` in the result.
- **`kella.block_ip` guardrail** (`src/ipGuard.ts`): non-public IPs —
  loopback, private (RFC1918/CGNAT/ULA), reserved (incl.
  documentation/TEST-NET, benchmarking, broadcast), link-local (incl.
  cloud metadata), multicast, unspecified, and mapped/NAT64/6to4
  forms of those — are instant audited `DENY`, never
  `NEEDS_APPROVAL`. Only public unicast addresses can be blocked.

## Brain Gateway API (Phase 1.3)

Run: `BRAIN_API_TOKEN=... KELLA_APPROVAL_SECRET=... node services/brain-gateway/dist/server.js`
(fails fast if secrets missing/short; `PORT`/`BRAIN_GATEWAY_PORT`, `BRAIN_HOST`,
`KELLA_AUDIT_LOG_PATH`, `BRAIN_STATE_PATH` optional).

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | no | Liveness only, no data |
| `GET /v1/tools` | Bearer | 12 locked V1 tools |
| `POST /v1/execute` | Bearer | Through KellaGate into the connector registry. CONFIRMED without token → `202` + `pending_approval` |
| `POST /v1/approve/:id` | Bearer | Human confirm: issues gate token, executes once. Unknown id `404`, expired (60s) `410`, replay denied |
| `POST /v1/dismiss/:id` | Bearer | Human cancel: removes pending approval without executing. Unknown id `404`, expired `410` |
| `POST /v1/events/ingest` | Bearer | Critical → mood `alert` + offline brief; warn → brief; info → bubble only. `summary` capped at 500 chars (`400` beyond) |
| `GET /v1/character/state` | Bearer | CharacterSync contract, incl. `connectors` mode summary (`kella`/`wp`/`mailmon`/`vps`: live/mock/not_configured/polling/not_connected + `aggregate`). Clients show "All Systems Protected" only when aggregate is `live` |
| `POST /v1/character/ack` | Bearer | Drain offline brief |
| `GET/POST /v1/chat` | Bearer | Synced chat history; minimal-cost API-router reply (provider/tier/api_calls in `llm`) with gate-checked tool calls (labelled stub without a BYO key) |
| `GET /v1/audit?limit=` | Bearer | Recent audit entries (hashes only, no secrets) |
| `GET /v1/stream` | Bearer | WebSocket upgrade (server→client frames, ping/pong/close) or SSE fallback; header auth only, no query tokens |

- **Minimal-cost API router** (`src/apiRouter.ts`, Step 2): BYO key,
  cloud only, **no local model**. `GUARDKO_LLM_PROVIDER` =
  `gemini` (default) | `claude` | `openai` | `groq` | `deepseek`;
  3 adapters (Gemini, Claude, OpenAI-compatible for OpenAI/Groq/
  DeepSeek), dotted tool ids mapped to `kella__block_ip` at the edge.
  4 tiers: Tier 0 deterministic local commands (threats/metrics/audit/
  mail queue, zero API cost) → Tier 1 identical-repeat cache → Tier 2
  small model (`GUARDKO_LLM_SMALL_MODEL`) → Tier 3 big model
  (`GUARDKO_LLM_BIG_MODEL`, explicit/complex/failure only). Per-task
  budget: `GUARDKO_LLM_TASK_BUDGET_TOKENS` (default 20000) +
  `GUARDKO_LLM_TASK_MAX_API_CALLS` (default 6). Keys travel only in
  headers and are redacted from errors/replies; private/local base
  URLs are rejected.
- **Gemini LLM router** (`src/llmGemini.ts`): set `GEMINI_API_KEY`
  (Google AI Studio → Get API key; key goes only in the `x-goog-api-key`
  header, never URL/logs), optional `GEMINI_MODEL` (default
  `gemini-3.5-flash-lite`, the standard default; free limits are per project,
  not a fixed request count — desktop Settings offers Flash-Lite
  (`gemini-3.5-flash-lite`) or a custom model ID), `GEMINI_BASE_URL`, `GEMINI_TIMEOUT_MS` (per round, 30s),
  `GEMINI_DEADLINE_MS` (total per reply, 90s).
  `GUARDKO_REQUIRE_LLM=1` fails startup without a key. A
  private/non-public `GEMINI_BASE_URL` (loopback/RFC1918/ULA/internal
  host) is rejected unless `GEMINI_ALLOW_PRIVATE_BASE=1` (strict flag,
  local proxy only; link-local/metadata stays blocked). The model gets
  function declarations for exactly the 12 locked tools; every
  functionCall is validated against the catalog and executed through
  the same KellaGate path as `/v1/execute` — CONFIRMED calls only
  register a pending approval for the human Confirm card, never
  auto-approve. Tool loop capped at 4 rounds, 4 tool calls per round
  and 8 total per reply (excess calls get an error functionResponse and
  never execute); the Gemini timeout covers the response-body read;
  chat rate-limited (30/min/IP and 120/min global, stale hits pruned),
  replies match the user's Bangla/Banglish/English.
- Zero runtime dependencies: `node:http` + a narrow hand-rolled WebSocket
  stream (`src/wsStream.ts`, server→client only). Swap for `ws` behind the
  same interface if bidirectional messaging is ever needed.
- Offline brief + chat persist to `BRAIN_STATE_PATH` JSON when set;
  pending approvals/mood are runtime-only (restart drops unconfirmed
  approvals — fail-safe).
- **Optional Supabase persistence** (Phase 1.8 Task 4): set both
  `SUPABASE_URL` (https public host only) and
  `SUPABASE_SERVICE_ROLE_KEY` (server-side only) after applying
  `supabase/migrations/001_guardko_init.sql` **and**
  `002_guardko_audit_chain.sql` (COMPLETED decisions + chain columns;
  without 002 audit inserts fail closed); audit/brief/chat then
  mirror to Postgres and unread brief + recent chat hydrate on
  startup. Local JSONL/JSON stays the default; partial config fails
  startup; audit remains fail-closed — a failed Supabase audit write
  blocks LOGGED/CONFIRMED execution. Rows carry only the SHA-256
  `params_hash` + param key names, never raw params or tokens.
- Body limit 64KB (`413`), malformed JSON `400`, JSON errors only, no
  stack traces or token echo, security headers on JSON/SSE responses.

### Phase 1.3 hardening limits (QA fixes)

- **Pending approvals**: capped at 20 (`MAX_PENDING_APPROVALS`);
  identical tool+params executes dedupe to the existing pending
  approval with its original 60s expiry (never refreshed); a new
  distinct approval beyond the cap gets `429` + `Retry-After: 60`.
- **Persisted state** is re-validated on load (severity/role enums,
  bounded string lengths, ISO timestamps, unknown fields stripped)
  and sliced to the newest 200 brief / 500 chat entries; oversized
  (>8MB) or corrupt state files start empty.
- **Persist failures are best-effort**: the in-memory mutation still
  succeeds (no 500-after-mutation, so retries cannot duplicate) and
  the failure is surfaced as `persist_error` in ingest/ack/chat
  responses and via `BrainState.persistError()`.
- **Audit reads** (`FileAuditLog.readRecent`) read only the last
  1MB tail of the JSONL file, however large it grows.
- **WebSocket framing is strict RFC 6455**: unmasked client frames,
  RSV bits, unknown opcodes, fragmented or >125-byte control frames
  are protocol errors → close `1002`.
- **Auth**: exactly `Authorization: Bearer <token>` (single space, no
  padding); failed auth is rate-limited per IP (default 30 failures
  / 60s → `429` until the window expires, `/health` exempt,
  configurable via `authRateLimit` gateway options). The limit is
  checked **before** the credential, so a limited IP gets `429`
  even with the correct one — checking it first would make the
  limiter a brute-force oracle (correct guess = `200`, wrong =
  `429`) and guessing could continue past the budget. Behind a
  shared NAT/proxy this can lock out the operator together with an
  attacker; mitigate by keying limiters on the real client IP
  (`GUARDKO_TRUST_PROXY=1`, see deployment note below) and edge
  rate limiting at the proxy.

### Batch C security hardening

- **Secret distinctness**: `BRAIN_API_TOKEN`, `KELLA_APPROVAL_SECRET`,
  `MOBILE_LINK_SECRET`, `VPS_AGENT_TOKEN` must be pairwise distinct
  when set — startup fails naming the colliding pair (never the
  value). The Go daemon enforces the same for its three secrets.
- **No default secret reuse**: unset `MOBILE_LINK_SECRET` generates an
  ephemeral per-process secret with a loud warning (mobile links die
  on restart); `GUARDKO_STRICT_PRODUCTION=1` (or
  `GUARDKO_REQUIRE_MOBILE_LINK_SECRET=1`) fails startup instead.
  Unset `VPS_AGENT_TOKEN` keeps its documented fallback — daemon
  poll/result accepts `BRAIN_API_TOKEN` — an explicit operator
  choice; set a distinct dedicated token in production.
- **General rate limits** (per-IP + global, per minute): execute
  (incl. approve/dismiss) 60/300, events ingest 120/600, desktop
  heartbeat 120/600, stream opens 30/120 plus concurrent stream caps
  (10/IP, 100 global); chat stays 30/120. `429` + `Retry-After`.
- **Server limits**: `headersTimeout` 10s, `requestTimeout` 120s
  (above the 90s chat deadline), `maxConnections` 256.
- **LLM tool-result redaction**: structured tool output is
  deep-redacted (Bearer/api-key shapes, `password=`/`token=`-style
  pairs, sensitive object keys, JWTs, PEM blocks, URL credentials)
  before it is sent to Gemini as a functionResponse.

### Deployment note (reverse proxy)

By default every limiter keys on the socket's remote address, so
behind a reverse proxy every client appears to come from the proxy's
IP and shares one budget. Set `GUARDKO_TRUST_PROXY=1` **only** when
the proxy sets/overwrites `X-Forwarded-For` itself: the first hop
then becomes the rate-limit IP for auth, route, chat, and mobile-link
limiters. Never enable it on a directly exposed gateway — clients
could spoof the header to dodge per-IP limits (global limits still
bind). Edge rate limiting at the proxy remains recommended, and the
gateway port should not be exposed directly.

## Product connectors (Phase 1.5)

The connector registry (`src/connectors.ts`) is the executor inside
`KellaGate.execute()`, so **all 9 product tools pass the Policy Gate before
any external API call** — `DENY` / `NEEDS_APPROVAL` never reach `fetch`
(proven by test). Results are structured:
`{ ok, tool_id, source, mock, data | error{code,message,status,retryable}, attempts }`.

Config (env; legacy `*_API_BASE_URL` / `*_API_KEY` names also accepted):

| Connector | URL | Token |
|---|---|---|
| Kella | `KELLA_API_URL` | `KELLA_API_TOKEN` |
| WP Manage Panel | `WP_PANEL_API_URL` | `WP_PANEL_API_TOKEN` |
| Email Monitor | `MAILMON_API_URL` | `MAILMON_API_TOKEN` |

- Mock semantics (strict flag values; a typo **fails fast**):
  - `GUARDKO_MOCK_CONNECTORS` **unset** → unconfigured connector runs
    deterministic **mock fixtures labelled `mock:true`** (dev/offline).
  - `=1`/`true` → forces mock fixtures for every connector.
  - `=0`/`false` → **production mode**: configured connectors run live;
    an unconfigured connector **fails closed per call** with structured
    `CONNECTOR_NOT_CONFIGURED` (`ok:false`, `mock:false`), never mock
    data. `describe()` reports it as `not_configured`.
  - `GUARDKO_REQUIRE_LIVE_CONNECTORS=1`/`true` is stricter: **startup
    fails** if any connector is unconfigured or mock mode is on.
    Recommended production: `GUARDKO_MOCK_CONNECTORS=0` +
    `GUARDKO_REQUIRE_LIVE_CONNECTORS=1`.
  - Partial config (URL without token or vice versa) **fails fast**.
- Base URLs must be **https** (plain http only to loopback), no credentials,
  query, or fragment, port 1-65535, no `.`/`..` path segments, and never
  link-local/metadata hosts (`169.254.0.0/16`, `fe80::/10`,
  `fd00:ec2::254`) even over https. Connector tokens must be **>= 16 chars**. Bearer token auth; redirects are **never followed**
  (a redirect could downgrade https or bounce the token to another host).
- Timeout 10s per attempt (`AbortController`), response cap 256KB, safe
  JSON parsing, error messages redacted (tokens never appear in results).
- **Retry only for idempotent reads** (GET) on 429/5xx/network errors,
  capped exponential backoff + jitter, `Retry-After` honored (capped).
  Writes (`block_ip`, `clear_cache`, `backup_or_update_site`,
  `pause_sending`) are **never auto-retried** — a timed-out write may
  already have taken effect. Writes send an `Idempotency-Key` header
  (fresh UUID per execution) for APIs that support deduplication.

### Adapter endpoint contract

Real product API shapes are not known yet; these paths are the adapter
contract to adjust in `CONNECTOR_ENDPOINTS` when the real APIs land:

| Tool | Request |
|---|---|
| `kella.get_active_threats` | `GET /threats/active` |
| `kella.audit_log_summary` | `GET /audit/summary` |
| `kella.block_ip` | `POST /block-ip {ip}` |
| `wp.site_health_check` | `GET /sites/{site_id}/health` |
| `wp.clear_cache` | `POST /sites/{site_id}/clear-cache {}` |
| `wp.backup_or_update_site` | `POST /sites/{site_id}/backup-or-update {operation}` |
| `mailmon.check_blacklist_dns` | `GET /blacklist-dns?domain={domain}` |
| `mailmon.mail_queue_status` | `GET /mail-queue/status` |
| `mailmon.pause_sending` | `POST /pause-sending {domain}` |

Response handling is tolerant: unknown fields are kept, JSON must be an
object/array, and a 2xx body with `ok:false` maps to a structured error.

### VPS tools

The daemon is outbound-only, so the brain cannot call into it: `vps.*`
commands are queued on the command bus (`src/vpsCommands.ts`, 60s TTL,
cap 20, read-only dedupe) and the daemon polls
`GET /v1/vps/commands/poll?agent_id=<id>`, executes locally, and posts
`POST /v1/vps/commands/:command_id/result` (`{agent_id, ok, output?,
error?, completed_at?}`), resolving the waiting caller with the real
output. No result in time -> structured `vps_daemon_timeout`, never
fake success. Poll/result auth accepts the dedicated `VPS_AGENT_TOKEN`
(scoped to those routes only) or the Brain token. A CONFIRMED restart
approval is verified + consumed by the gate, then the same signed
token travels inside the restart command so the daemon verifies and
consumes it in its own nonce store before restarting; the token is
never logged, audited, or echoed to the caller. Results update the
catch-up brief (restart/failure), the event bus (`vps_result`), and
the audit log (command id + ok only, no output).

## Mobile PWA + WhatsApp escalation (Phase 1.7)

Desktop companion posts `POST /v1/desktop/heartbeat` on each state
refresh; `GET /v1/desktop/presence` reports online/offline
(`DESKTOP_OFFLINE_AFTER_MS`, default 75s). Escalation triggers —
critical events only, never info/warn:

- critical event ingested while desktop offline (a suggested
  CONFIRMED tool first registers a pending approval through the
  gate; suggestions never auto-execute)
- CONFIRMED pending approval created while desktop offline
- pending approval unacknowledged for `ESCALATION_ACK_TIMEOUT_MS`
  (default 20s, must be >=1s and <60s — the initial pending window —
  invalid values fail startup), via a 5s sweep

Dispatch goes to WhatsApp (Cloud API template message, see
`src/whatsapp.ts`) through a background queue: HTTP handlers return
`escalation: {reason: "queued"}` without waiting for WhatsApp.
Dedupe is marked only after a successful send; failures retry from
the sweep with exponential backoff (5s doubling, 60s cap, 8 attempts)
and exactly one success per pending/event. A global budget caps
dispatch attempts (20/10min; distinct critical-event alerts 5/10min,
excess coalesced into one summary dispatch) and pending approvals
always dispatch before event/coalesced alerts. Successful/finally
failed dispatches are recorded in the catch-up brief.
`GUARDKO_REQUIRE_LIVE_WHATSAPP=1` is checked first at startup and
fails on mock/missing/partial WhatsApp config. Live mode
needs `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID` +
`WHATSAPP_RECIPIENT` + `GUARDKO_PUBLIC_BASE_URL`; no config (or
`GUARDKO_MOCK_WHATSAPP=1`) is a labelled mock that records sends in
memory, partial config fails fast. The Meta template
(`WHATSAPP_TEMPLATE_NAME`, default `guardko_critical_alert`) must be
created/approved by the operator with three body parameters:
`{{1}}` summary, `{{2}}` approve URL, `{{3}}` dismiss URL.

Mobile links are HMAC-signed, expiring, single-use, bound to pending
id + action. `GET /mobile/approve|dismiss?token=…` only renders a
landing page (preview bots cannot execute); the form `POST
/mobile/confirm` consumes the nonce and approves/dismisses exactly
once. Escalation extends the pending confirm window to 10 minutes
(the human is away from the desktop); the KellaGate token minted at
tap time stays 60s single-use. `POST /v1/dismiss/:id` (Bearer) is
the PWA/desktop dismiss path. Mobile approve/dismiss and escalation
all append catch-up brief entries.

The installable PWA (`apps/mobile-pwa`) is served at `GET /app/*`
from a file whitelist with strict CSP. It polls character state,
shows pending approvals with countdown, brief and chat, and uses
the Notification API for new critical/pending items. Web Push
(VAPID) is deferred: it needs a push subscription store + VAPID key
management; polling + notifications + WhatsApp cover V1.


> Timed-out VPS restart: a claimed command may still report its result within the 60s grace window after expiry. Check the catch-up brief/audit before re-confirming, or the service may be restarted twice.

## Production wiring checklist + smoke test (Phase 1.8 Task 5)

| Area | Env vars |
|---|---|
| Brain auth/gate | `BRAIN_API_TOKEN`, `KELLA_APPROVAL_SECRET` (32-byte random each, required) |
| Gemini chat | `GEMINI_API_KEY`, `GEMINI_MODEL` (default `gemini-3.5-flash-lite`), `GUARDKO_REQUIRE_LLM=1` |
| Kella connector | `KELLA_API_URL`, `KELLA_API_TOKEN` |
| WP panel connector | `WP_PANEL_API_URL`, `WP_PANEL_API_TOKEN` |
| Mail monitor connector | `MAILMON_API_URL`, `MAILMON_API_TOKEN` |
| Connector mode | `GUARDKO_MOCK_CONNECTORS=0`, `GUARDKO_REQUIRE_LIVE_CONNECTORS=1` |
| Supabase (optional) | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| WhatsApp escalation | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_RECIPIENT`, `GUARDKO_PUBLIC_BASE_URL`, `GUARDKO_REQUIRE_LIVE_WHATSAPP=1` |

`WHATSAPP_WEBHOOK_URL` is **not used** by the current adapter: escalation
is outbound-only WhatsApp Cloud API template send, there is no inbound
webhook route. It is listed in `.env.example` only so nobody wires a
webhook expecting it to be consumed.

One-command local verification (ephemeral loopback Brain, throwaway
secrets, labelled mock connectors; prints step results only, exit code
0/1):

```sh
npm run smoke
# PASS GET /health
# PASS GET /v1/tools lists 12 locked tools
# PASS CONFIRMED execute returns NEEDS_APPROVAL
# PASS POST /v1/approve/:id executes (labelled mock)
# PASS audit log holds ALLOW entry for kella.block_ip
# PASS no secrets in any response
# SMOKE OK
```
