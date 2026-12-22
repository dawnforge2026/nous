# Contributing to Nous

Thank you for contributing to Nous! This guide covers local setup, coding conventions, extension points, and the release workflow.

> AI coding agents (Claude Code, Codex, Antigravity, Cursor) should also read [`AGENTS.md`](./AGENTS.md).

## Prerequisites

- **Node.js** `>= 22.12.0` (uses built-in `node:sqlite`)
- **pnpm** `12.21.0` (`corepack enable` or `npm i -g pnpm@12.21.0`)
- **Git** `>= 2.38`
- **Rust** (stable toolchain) — required only when modifying or compiling `apps/desktop-tauri/src-tauri`
  - On Ubuntu/Debian Linux, install WebKitGTK dev headers:
    `sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev libgtk-3-dev libssl-dev librsvg2-dev patchelf`

## Local Development Workflow

```bash
# Install dependencies (respects pnpm-lock.yaml)
pnpm install

# Build all packages and apps (including apps/web production bundle)
pnpm build

# Typecheck all TypeScript workspaces
pnpm typecheck

# Run full unit & end-to-end test suite
pnpm test

# Compile & run Tauri v2 desktop Rust tests
pnpm test:rust
```

For fast iteration on a single package:

```bash
pnpm --filter @nous/core-engine test
pnpm --filter @nous/web dev
```

## Common Extension Points

### Adding a New IM Channel Adapter
1. Create `packages/channel-<name>/` implementing `ChannelAdapter` from `@nous/channel-sdk`.
2. Declare accurate `ChannelCapabilities`, enforce `sender.isOwner`, upload binary attachments through the Hub Artifact Store (never inline huge Base64 payloads), and pass offline contract tests.
3. Never add platform-specific `if (channel === ...)` branches into `@nous/core-engine`.

### Adding or Updating External Binaries
1. Update the pinned version, target URLs, and 64-char SHA-256 digests in `binary-manifest.json`.
2. Verify with `node apps/cli/dist/index.js doctor --sync --dry-run --json`.

### Updating CLI Commands
1. Define request/response Zod schemas in `packages/protocol/src/` first.
2. Add the `--json`-compatible subcommand in `apps/cli/src/index.ts`.
3. Update `apps/cli/src/skills-doc.ts` and the relevant reference in `skills/nous/references/`.

## Pull Request Checklist

- [ ] Conventional Commit message (`feat(...)`, `fix(...)`, `refactor(...)`, `docs(...)`).
- [ ] Zero hardcoded private IPs, company domains, emails, or real tokens/secrets.
- [ ] `pnpm install --frozen-lockfile && pnpm build && pnpm typecheck && pnpm test` passes locally.
- [ ] If touching `apps/desktop-tauri/`, `pnpm test:rust` passes locally.
- [ ] 3-OS GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`) is green.

## Release Process

1. Bump versions consistently across `package.json`, `apps/cli/src/skills-doc.ts`, `apps/desktop-tauri/package.json`, `apps/desktop-tauri/src-tauri/Cargo.toml`, and `apps/desktop-tauri/src-tauri/tauri.conf.json`.
2. Run `cargo test --manifest-path apps/desktop-tauri/src-tauri/Cargo.toml` to keep `Cargo.lock` synced.
3. Merge to `main`, create an annotated tag (`git tag -a vX.Y.Z -m "..."`), and push the tag (`git push origin vX.Y.Z`).
4. `.github/workflows/release.yml` automatically builds and publishes macOS (arm64 + x64), Windows (x64), Linux (x64) desktop installers, the runtime & AI skills tarballs, and `SHA256SUMS.txt` to GitHub Releases.
