# @guardko/contracts

Shared TypeScript contracts for Guardko V1 (Phase 1.1).

- `src/tools.ts` — locked 12 V1 tools (`id`, `source`, `risk`, `requiredParams`)
- `src/contracts.ts` — Action, Event, Character Sync contract types (spec section 6)
- `src/validate.ts` — runtime schema validation (not the Kella Policy Gate; that is Phase 1.2)

Zero runtime dependencies. Build with `npm run build` from the repo root.

Validation is schema-level only, not enforcement: `approval_token`
signing/expiry/single-use lands in Phase 1.2 (Kella Policy Gate) and the VPS
service allowlist in Phase 1.4. Until then any non-empty token string and any
non-empty `service` string pass contract validation.
