# Changelog

All notable changes to Nous Agent OS are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Canonical 4-Mode `SessionPermissionMode` & Simplified Governance**: Replaced legacy multi-layer policy rules with 4 harness-aligned modes (`full_access` default, `auto_edit`, `ask`, `read_only`, strictly orthogonal to `/plan`), monotonic delegation & SideChat inheritance, 3 immutable Hub redlines, Default-Allow opt-in Desktop/Mobile CUA, cache-safe MCP unfreezing, and retirement of legacy approval-grants/rules/policy-simulator shims (#209, #210, #211).
- **Embedded Pi ACP Provider (`@nous/provider-pi-acp`) & 4 First-Class Providers**: Standardized on 4 first-class ACP providers (`agy-acp`, `codex-acp`, `claude-acp`, `pi-acp`), adding first-party embedded Pi 1.12 SDK ACP support, zero-token capability probing, unified native ACP slash commands/modes/configOptions/compact-rollover synergy, `AcpWarmPool` pre-warming, and cancel-and-redirect mid-turn steering (#118, #139, #142, #154, #208).
- **Native Swift 6 / SwiftUI iOS App (`apps/ios`)**: Shipped iPhone & iPad companion app with QR pairing, E2EE Cloud Relay transport, lock-screen interactive push actions & encrypted offline outbox, diff/checkpoint viewer, Race Arena, Observatory, SideChat parity, Voice FAB, and UIKit-backed conversation `List` (#42, #73, #101, #107, #111, #113, #155, #156, #192).
- **Mobile CUA (Android, iOS & HarmonyOS)**: Added zero-spawn ADB wire, loopback WDA/Scrcpy/HarmonyOS `:8012` hot drivers, iOS Simulator `idb` fallback, HarmonyOS `hdc`/`uitest` driver, unified `@mN` accessibility tree, sandboxed Code-Mode `nous_mobile_script`, 0-LLM compiled flows (`nous_mobile_flow`), fleet routing, and real-`ack` live screen streaming (#131, #134, #187, #194, #197, #199, #204, #207).
- **Optional System 1 Visual Grounding Fallback (`nous_cua_ground_visual`)**: Added read-only `<canvas>` / WebGL / low-A11y grounding combining zero-cost local OCR (macOS Apple Vision + cross-OS Tesseract) with optional 2-stage crop-zoom VLM refinement (#198, #200, #203).
- **10x→100x Browser & Desktop CUA Acceleration**: Added loopback CDP hot channel, direct screenshot/crop/`<= 512 KiB` inline compaction, sandboxed Code-Mode scripts (`action: "script"`, `nous_computer_script`), read-only `extract`, and 0-LLM compiled flows with single-point self-healing (`nous_browser_flow`, `nous_computer_flow`) (#127, #129, #193, #195).
- **Multi-Lane Race / Compare Arena & Workflow Engine v2**: Added `nous races` / `nous session fork-race` isolated worktree arena and Git-versioned polymorphic Workflow Recipes v2 (`bot|shell|cua_flow|federation|race` stages, typed JSON outputs, shared worktree, bounded `loopBack`, `run_recipe` hooks) (#110, #136).
- **Knowledge & Memory OS v2**: Added four-layer bounded state memory (`nous memory`), hybrid RRF + BM25 search, volatile TTL state boards, JIT recall & pitfall interceptor, nightly sleep reflection, and 6-gate skill crystallization (#69, #143, #147, #151).
- **E2EE Blind Relay Federation & Power-User Ergonomics**: Added E2EE Blind Relay transport (`@nous/cloud-relay`, `nous relay`), non-interrupting follow-up prompt queue (`nous session queue`), pre-warmed Git worktree pools (`nous worktree pool`), custom quota providers, Git Ship Studio, Session Deliverables Canvas, Global Spotlight HUD, and CLI Power-User Pack (`tail`, `watch`, `logs`, `doctor --fix`, `tags`, `bookmarks`, `bulk`) (#68, #85, #100, #103, #104, #105, #108, #109, #140, #196).

### Fixed
- **Defense-in-Depth Security Hardening**: Hardened subprocess env/sandbox isolation, ACP/Plan policy, macOS CUA token handoff, Web preview sandbox, Hub proxy/CUA/SSRF/RBAC, Desktop Tauri IPC, IM channel redaction, and cloud-relay cryptography (#92, #94, #95, #96, #97, #116, #117, #216, #217, #218).
- **Core State Machine & SQLite Schema (`v22` → `v46`)**: Expanded schema to 53 tables + 4 FTS5 indexes with gated migrations, wakeup sync triggers, sidechat/fork cancel isolation, and reconcile partial-text preservation (#130, #184, #185, #218).
- **Incremental CI & Performance**: Wired `verify-affected` incremental PR CI, Ubuntu sharding, `verify-macos-swift`, cross-OS CI fixes, Web cold-boot bundle reduction (-70%), and happy-dom Web DOM test coverage (#141, #152, #202, #219, #220).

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
