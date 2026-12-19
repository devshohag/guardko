# Brain Gateway

24/7 Cloud Brain & MCP hub (TypeScript / Node.js 20+).

Phase 1.2: **Kella Policy Gate** (`src/kellaGate.ts`). Phase 1.3 adds the
HTTP/WebSocket API and event bus (`src/server.ts` entrypoint).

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
  (injected path, env `KELLA_AUDIT_LOG_PATH`), written synchronously before
  execution. Entries hold a params hash, never tokens or secrets.
  Fail-closed: audit write failure blocks `LOGGED`/`CONFIRMED` execution
  (token not consumed); `DENY` stays `DENY`; `SILENT` may run with the
  failure surfaced as `audit_error` in the result.

## Brain Gateway API (Phase 1.3)

Run: `BRAIN_API_TOKEN=... KELLA_APPROVAL_SECRET=... node services/brain-gateway/dist/server.js`
(fails fast if secrets missing/short; `PORT`/`BRAIN_GATEWAY_PORT`, `BRAIN_HOST`,
`KELLA_AUDIT_LOG_PATH`, `BRAIN_STATE_PATH` optional).

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | no | Liveness only, no data |
| `GET /v1/tools` | Bearer | 12 locked V1 tools |
| `POST /v1/execute` | Bearer | Through KellaGate; mock executor (connectors = Phase 1.5). CONFIRMED without token → `202` + `pending_approval` |
| `POST /v1/approve/:id` | Bearer | Human confirm: issues gate token, executes once. Unknown id `404`, expired (60s) `410`, replay denied |
| `POST /v1/events/ingest` | Bearer | Critical → mood `alert` + offline brief; warn → brief; info → bubble only |
| `GET /v1/character/state` | Bearer | CharacterSync contract |
| `POST /v1/character/ack` | Bearer | Drain offline brief |
| `GET/POST /v1/chat` | Bearer | Synced chat history; assistant reply is an explicit LLM-router stub |
| `GET /v1/audit?limit=` | Bearer | Recent audit entries (hashes only, no secrets) |
| `GET /v1/stream` | Bearer | WebSocket upgrade (server→client frames, ping/pong/close) or SSE fallback; header auth only, no query tokens |

- Zero runtime dependencies: `node:http` + a narrow hand-rolled WebSocket
  stream (`src/wsStream.ts`, server→client only). Swap for `ws` behind the
  same interface if bidirectional messaging is ever needed.
- Offline brief + chat persist to `BRAIN_STATE_PATH` JSON when set;
  pending approvals/mood are runtime-only (restart drops unconfirmed
  approvals — fail-safe).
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
  configurable via `authRateLimit` gateway options).

### Deployment note (reverse proxy)

The failed-auth limiter keys on the socket's remote address, so behind
a reverse proxy every client appears to come from the proxy's IP and
shares one failure budget (one attacker could lock out everyone, and
per-client limiting is lost). When deploying behind a proxy, enforce
rate limiting at the edge / trusted proxy layer (per real client IP)
in addition to this in-process limiter, and do not expose the gateway
port directly. `X-Forwarded-For` is deliberately not trusted here —
only honor it if the proxy is trusted to overwrite it, which would be
a deliberate code change, not a config toggle.
