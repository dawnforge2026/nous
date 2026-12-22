# CLAUDE.md

@AGENTS.md

## Claude Code Quick Notes
- Read [`AGENTS.md`](./AGENTS.md) above for the complete architecture map, security invariants, cross-platform pitfalls, and verification commands.
- Prefer running targeted workspace tests first (e.g. `pnpm --filter @nous/core-engine test`, `pnpm --filter @nous/cli test`), then run `pnpm build && pnpm typecheck && pnpm test` before finishing.
- If modifying `apps/desktop-tauri/src-tauri/`, also run `pnpm test:rust`.
- When adding or changing CLI commands, keep `apps/cli/src/skills-doc.ts` and `skills/nous/` in sync.
