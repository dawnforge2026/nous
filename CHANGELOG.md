# Changelog

All notable changes to Nous Agent OS are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.0] - 2026-12-27

### Added
- **Modular 18-Package Architecture**: Refactored Hub routes/services, CLI commands, and Web cockpit modules into clean layered boundaries alongside `@nous/cloud-relay` (#32).
- **Four-Tier Approval Governance & `readOnlyRoots`**: Added fine-grained L0–L3 permission policy engine with `readOnlyRoots` filesystem write guards and structured approval telemetry (#33).
- **Subagent Isolation & Live Telemetry**: Added isolated subagent swimlanes, accurate live token/timing accounting, and per-turn step metrics (#33).
- **Derived Session States, Scoped Wakeups & Workstream Quick-Upgrade**: Introduced `SessionDerivedState` pills, session-scoped one-shot/recurring wakeups, and one-click session-to-Workstream upgrade (#32, #33).
- **Dynamic Multi-Repo Worktree & Diff Switching**: Added dynamic repository/worktree switching, inline multi-select Diff review comments, and non-destructive session forking with CoW worktree cloning (#32, #33).
- **Rich-Media Images, Universal File Preview & Needs You Dock**: Added inline image gallery with Lightbox zoom, universal node/session file preview (Markdown, code with `#L` line highlights, images, PDFs), and a collapsible Needs You action dock & drawer (#33).
- **Tauri v2 Native Embedded Webpage Preview**: Replaced iframe-only webpage preview in Desktop builds with an embedded native `"web-preview"` child WebView (`Window::add_child`), `ResizeObserver` bounds tracking, `nous://web-preview-nav` URL sync, DOM overlay occlusion guards, and safe `<iframe>` fallback (#35).
- **Cross-Machine Local File Open & Linux Xvfb Guard**: Added desktop-side `open_local_file_in_app` and `save_and_open_remote_preview_file` (25 MiB cap, strict path sanitization, `--goto path:line`) to open remote node files as local copies in VS Code or OS default apps, plus headless Xvfb detection returning `HEADLESS_NODE` (#35).
- **Native Cross-Hub Federation & Durable Outbox Callbacks**: Added peer Hub registration, federated cross-Hub delegation, durable Outbox completion callbacks, and SQLite schema migrations `v14` → `v22` (#33, #34).
- **Desktop Live `followHub` Sync & Local Binary Update Banner**: Added live Web-bundle `followHub` synchronization, local replaced-binary detection banner, and macOS fullscreen close/hide protection (#34).
- **Composer UX & Full-App CJK IME Guard**: Added unified CJK IME composition Enter protection across all inputs, composer rollback-edit backfill, and configurable Enter / Cmd+Enter send-key preference (#32, #33).

### Fixed
- **Hub Cross-Origin CORS on Raw `Response` Routes**: Enforced `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials`, and merged `Vary: Origin` after downstream route execution so `/api/v1/artifacts/:id`, `/api/v1/web-bundle/file`, and `/files/*` work seamlessly from `nous-app://localhost` and `http://tauri.localhost` while keeping untrusted origins blocked (#35).
- **Tauri In-App PDF Preview CSP**: Added `object-src 'self' blob:;` to both `tauri.conf.json` and `NOUS_APP_DEFAULT_CSP` (#35).
- **ConversationHeader Title-Width Protection**: Converted the goal-refresh button to compact icon-only and tuned `@container chat-topbar` breakpoints (`<= 1020px` label collapse, `<= 820px` secondary collapse) so session titles stay readable in 2-pane and 3-pane layouts (#35).
- **Rollover Concurrency & Continuity Scaling**: Hardened rollover concurrency guards, scaled 1M-context rollover step thresholds, and raised `continuityBrief` budget to 4,500 chars without nested prior briefs (#31, #34).
- **3-OS Hardening**: Fixed Windows lifecycle test cleanup and `SessionPlanBar` idle/incomplete labels (#30, #32).

## [0.8.0] - 2026-12-26

- Added native detached self-lifecycle upgrade/rollback with anti-brick watchdog and post-restart resume (#29).
- Added one-shot wakeups, structured Decision Cards (`nous_ask_decision`), and cache-safe MCP `toolGroups` pruning (#28).
- Added pure-Rust Linux Desktop CUA helper (`nous-cua-linux`) and `nous_computer_launch_app` (#26, #27).
