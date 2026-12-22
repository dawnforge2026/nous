# Nous · 自研多机 Agent OS（Design Spec v2）

> 轻量、Local-First、BYOS（自带订阅）、支持 **macOS / Windows / Linux** 三端协同的多机 AI Agent 控制平面与工作台。

## 设计文档导航（v2）

完整架构设计与云端 Agent 研发交接文档位于 [`docs/design/`](./docs/design/)：

1. [00-README.md](./docs/design/00-README.md) — 愿景、v1 → v2 核心演进总览与接手指令
2. [01-background-and-benchmarking.md](./docs/design/01-background-and-benchmarking.md) — 行业标杆拆解、**全模块开源复用图谱**、浏览器方案评测与 ADR 决策记录
3. [02-system-architecture.md](./docs/design/02-system-architecture.md) — 五层架构、星型拓扑、双实例隔离、Monorepo 结构与 **macOS / Windows / Linux 跨平台矩阵**
4. [03-core-runtime-and-protocol.md](./docs/design/03-core-runtime-and-protocol.md) — SQLite WAL Schema、EventSink + 多泳道 Outbox + 断连对账、ACP-First 适配、`herdr-core` PTY、Hidden Git Refs 与 **L0/L1/L2 双层纵深防御**
5. [04-channels-knowledge-and-browser.md](./docs/design/04-channels-knowledge-and-browser.md) — Channel Gateway、四层知识自进化、基于 `vercel-labs/agent-browser` 的浏览器引擎、CLI/`doctor` 与 Web PWA / Tauri v2
6. [05-roadmap-and-handoff-checklist.md](./docs/design/05-roadmap-and-handoff-checklist.md) — 瘦身后的 4~6 周分阶段落地路线图、三端部署规范、DoD 验收标准与绝对红线

## 工程交付总览（Phase 0 ~ Phase 4 全部完成）

- **Phase 0 实测报告**：[docs/phase0-spike-report.md](./docs/phase0-spike-report.md)（4/4 技术探针实测通过）
- **外部组件版本锁**：[binary-manifest.json](./binary-manifest.json)（配合 `nous doctor --sync` 执行 SHA-256 严格校验拉齐）
- **核心包（`packages/`）**：
  - [`packages/protocol`](./packages/protocol) — 端到端 Zod v4 共享契约（RPC / 事件 / Channel / Policy / Knowledge / MCP-over-ACP / Cron / Browser / Observatory / Dual-Instance Isolation）
  - [`packages/core-engine`](./packages/core-engine) — 13 表 SQLite WAL（Node 22 内置 `node:sqlite`）、EventSink、四泳道 Outbox、重连对账、代际围栏、递归/预算熔断、中文 `FTS5 trigram`、HMAC ArtifactStore、`HubCronScheduler` 与零爬虫原生观测聚合
  - [`packages/git-workspace`](./packages/git-workspace) — 跨平台 Worktree（APFS CoW / Linux reflink / Windows `longpaths`）+ 隔离临时 `GIT_INDEX_FILE`（保留 `mtime` 防 racy-git）Hidden Git Ref 检查点与原子回滚
  - [`packages/node-runtimes`](./packages/node-runtimes) — 跨平台进程树强杀、`hostExec`、`herdr-core` 薄桥接、`@anthropic-ai/sandbox-runtime` 内核沙箱（Linux 实测 `bwrap`+`socat`+unshare 探针）、[`BrowserBridge`](./packages/node-runtimes/src/browser-bridge.ts)（`vercel-labs/agent-browser` 1 Profile 多 Tab 租约池 + 真 `ack` 流代理 + 中文 `insertText` + SSO 探活）与 `doctor` / `doctor --sync` SHA-256 体检拉齐引擎
  - [`packages/provider-acp`](./packages/provider-acp) — ACP-First 统一驱动（`@agentclientprotocol/sdk@2.15.0`）、凭据环境清洗、同步 L2 审批回调、MCP-over-ACP 注入与跨 Provider 摘要交接
  - [`packages/knowledge`](./packages/knowledge) — 四层防熵增知识体系（`SOUL.md`、`INVARIANTS.md` ≤30条/2KB/强校验 `verified_at`、`agentskills.io` 渐进技能加载、`## Friction` 蒸馏器、防密钥泄露守卫与独立知识 Git 仓 Commit/Revert）
  - [`packages/channel-sdk`](./packages/channel-sdk) — OpenClaw 风格零平台耦合 `ChannelGateway`（硬性 `isOwner` 门禁、代码块感知 UTF-8 无损分片、按钮降级、Artifact 附件桥接与离线契约测试套件）
  - [`packages/channel-feishu`](./packages/channel-feishu) — 飞书渠道插件（`@larksuiteoapi/node-sdk@1.78.0` 出站 `WSClient`、Card 2.0 自适应多行卡片、图文 Artifact 桥接与撤回）
  - [`packages/channel-telegram`](./packages/channel-telegram) — Telegram 渠道插件（`grammy@1.48.0` Long Polling、Forum Topics 会话隔离、64B 安全 Inline Keyboard 回调压缩与撤回）
  - [`packages/channel-webhook`](./packages/channel-webhook) — HMAC-SHA256 验签 Webhook 入站插件（GitHub / GitLab / CI / 告警）
- **核心应用（`apps/`）**：
  - [`apps/hub`](./apps/hub) — 单权威星型中枢（Hono REST + Ed25519 反向 WS + `/ws/ui` 实时推送 + `/ws/browser/:nodeId/:profileId` 端到端真 `ack` 代理 + 凭据隔离 L2 MCP-over-ACP + `ChannelGateway` + `KnowledgeRepository` + `HubCronScheduler` + Native Observatory + 静态 PWA 托管）
  - [`apps/node-agent`](./apps/node-agent) — 轻量常驻执行节点（Ed25519 身份、自动重连 `activeRuns[]` 对账、本地 ACP / MCP-over-ACP / `host.exec` / Hidden Ref / `herdr-core` PTY / `agent-browser` 执行）
  - [`apps/web`](./apps/web) — React 19 + Vite + PWA 五视图驾驶舱（Sessions 实时对话 / **Inline Visuals 严格 `sandbox="allow-scripts"` 零外网沙箱卡片** / L2 审批、Turn Diff 时光机、`xterm.js` 实时终端、Browser Takeover 真 `ack` 画布与中文 IME/粘贴栏、直读 SQLite 原生观测与知识审批看板）
  - [`apps/desktop-tauri`](./apps/desktop-tauri) — **Tauri v2 三端桌面轻壳**（零重写包裹 `apps/web/dist`，内置系统托盘状态灯、`work`/`home` 托盘切换、不抢热键、拖拽本地文件获取真实绝对路径，由 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 自动产出 macOS `.dmg`/`.app`、Windows `.msi`/`-setup.exe`、Linux `.deb`/`.AppImage` 与 `SHA256SUMS.txt`）
  - [`apps/cli`](./apps/cli) — 一等公民 `--json` CLI（100% 覆盖 Hub API：`doctor --sync`、`profile`、`deploy`、`skills list/get/install`、`schema`、`all-in-one`、`hub`、`node`、`session`、`approve`、`exec`、`browser`、`pty`、`timemachine`、`observatory`、`search`、`knowledge`、`drafts`、`cron`）
- **内置 AI 配套技能包与三端部署模板**：
  - [`skills/`](./skills) — 主流单入口 `agentskills.io` 渐进技能设计：面向外部 AI 仅暴露 **1 个入口技能** [`skills/nous/SKILL.md`](./skills/nous/SKILL.md)（常驻仅 ~55 Tokens）+ `references/{browser,pty,timemachine,ops}.md`（0 常驻开销按需读取），另含 2 个平台内部元技能（`bot-architect`、`skill-distiller`）；一键执行 `nous skills install --target all` 即可接入 Claude Code / Codex / Antigravity / Cursor / `.agents/skills`
  - [`deploy/`](./deploy) — `work` / `home` 100% 物理隔离双实例配置与三端生产守护模板（Linux `systemd --user` + `UMask=0077`、macOS `LaunchAgent Aqua`、Windows Task Scheduler `InteractiveToken` 严禁 Session 0 服务）

### 本地校验、AI 技能安装与双实例快速起步

```bash
# 1. 全量构建、类型检查与测试（Node + Tauri v2 Rust）
pnpm install
pnpm build && pnpm typecheck && pnpm test
cargo test --manifest-path apps/desktop-tauri/src-tauri/Cargo.toml

# 2. 让其他 AI（Claude Code / Codex / Antigravity / Cursor）一键学会使用 nous CLI
node apps/cli/dist/index.js skills install --target all --json

# 3. 初始化并校验 100% 物理隔离的 work / home 双实例
node apps/cli/dist/index.js profile init --profile work --json
node apps/cli/dist/index.js profile init --profile home --json
node apps/cli/dist/index.js profile validate --profiles work,home --json

# 4. 检查并预览外部二进制 SHA-256 同步计划
node apps/cli/dist/index.js doctor --sync --dry-run --json
```
