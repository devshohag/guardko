# Brain Gateway

24/7 Cloud Brain & MCP hub (TypeScript / Node.js 20+).

Phase 1.2: **Kella Policy Gate** (`src/kellaGate.ts`). Phase 1.3 adds the
HTTP/WebSocket API and event bus. No server runs yet.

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
