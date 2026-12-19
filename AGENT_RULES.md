# AGENT RULES (Mandatory Instructions for Muse / Coding Agent)

1. **Read First:** Always read `GUARDKO_SPEC.md` and `ROADMAP.md` before writing code.
2. **One Phase at a Time:** Never build ahead into future phases or V2 features. Stop at the end of the requested phase.
3. **Never Weaken Security:**
   - Never bypass `Kella Policy Gate`.
   - Never allow raw shell execution (`bash -c`, `sh -c`, `exec(userInput)`) on the Linux VPS daemon.
   - Never commit real API keys, tokens, passwords, or `.env` files.
4. **Tests Are Mandatory:** Every phase must include automated unit/integration tests that pass locally without touching real production servers.
5. **Keep Code Clean & Small:** Avoid giant God-files (>400 lines per file). Use strict TypeScript types and idiomatic Go error handling (no silent ignores).
6. **Review Handoff:** At the end of each phase, summarize:
   - What was built
   - Exact test commands run and their output
   - Any assumptions or open questions
   Then stop and wait for Tech Lead approval.
