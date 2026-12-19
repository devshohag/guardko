# Guardko

Security, Linux VPS & Meghly product-ops agent with a Windows corner companion.
Single source of truth: `GUARDKO_SPEC.md`. Build order: `ROADMAP.md`.
Agent rules: `AGENT_RULES.md`.

## Monorepo layout (Phase 1.1)

| Path | What | Phase |
| --- | --- | --- |
| `packages/contracts` | Shared TypeScript contracts: Action, Event, Character Sync, exact 12 V1 tools | 1.1 |
| `services/brain-gateway` | 24/7 Cloud Brain & MCP hub (TypeScript/Node 20+) | skeleton 1.1, API 1.3 |
| `apps/vps-agent` | Linux VPS headless daemon (Go, allowlist only, never raw shell) | 1.4 |
| `apps/desktop-win` | Windows corner companion (Tauri v2, Guardian Fox) | 1.6 |

## Develop

```sh
npm install
npm run build
npm test
```

Node.js 20+ required. Copy `.env.example` to `.env` locally; never commit real secrets.
