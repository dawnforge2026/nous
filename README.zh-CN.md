# Nous

[English](./README.md) | 简体中文

> 轻量、Local-First、BYOS（自带订阅）、原生支持 **macOS · Windows · Linux** 的多机 AI Agent OS 控制平面与工作台。

Nous 将你的多台个人电脑、工作站与无头 Linux 服务器纳管为一个统一的多机 AI 研发控制平面：由单一权威 **Hub** 通过出站 Ed25519 加密反向 WebSocket 调度各台机器上的轻量 **Node Agent**——无需暴露入站端口、支持可选自托管 E2EE 盲中继，并内建规范四态 `SessionPermissionMode` 纵深安全防线。

---

## 核心能力

- **星型多机单权威控制面与 E2EE 盲中继**：单一 Hub（Node 22 内置 `node:sqlite` WAL `SCHEMA_VERSION = 46`，53 张数据表 + 4 张 FTS5 `trigram` 索引 + 四泳道 Outbox + 节点重连 `active_runs[]` 对账 + `generation` 代际围栏）跨 Linux / macOS / Windows 统一调度任务，天然穿透 NAT；可选自托管 E2EE 盲中继（`@nous/cloud-relay`）支持远程移动端与跨 Hub 联邦通信。
- **ACP-First 统一模型驱动（4 大一等公民 Provider）**：基于 `@agentclientprotocol/sdk` 统一驱动 **Antigravity**（`agy-acp`）、**Codex**（`codex-acp`）、**Claude Code**（`claude-acp`）与可选内置 **Pi**（`pi-acp`，由 `@nous/provider-pi-acp` 提供），支持温进程池（`AcpWarmPool`）、原生斜杠命令/模式/配置项、中途热切模型与推理档位、多模态附件及跨 Provider 摘要续接。
- **一等公民多 Bot 协同工作流（Workstreams）**：通过 **8 个 Hub MCP 工具（`nous_workstream_*`）**、CLI 与驾驶舱统一编排复杂事项——内置单写者共享 Brief（`<= 8 KiB`）、按需文档（`<= 64 KiB`）、分阶段多 Bot 会话（支持 `standard` 与独立视角审查 `minimal` 上下文模式）、跨仓 Worktree 追踪、两跳 FTS5 `trigram` 检索、结项摘要生成与带 Git 洁净度/合入校验的冷归档。
- **结构化决策卡片与一次性延迟自唤醒**：
  - **`nous_ask_decision`**：支持自由单选/多选（含自定义输入）的决策卡片，通过 `async_handoff` 挂起会话且不空转轮次，在聊天流、统一 **Needs You** 收件箱与绑定 IM 渠道同步呈现，回答后原子恢复会话。
  - **`nous_schedule_{wakeup,list,cancel}` 与 `nous cron add --once --in/--at`**：除周期 Cron 外，支持精确一次性延迟自唤醒（`10s–7d` 或 ISO-8601 `runAt`），告别轮询空耗 Token。
- **规范四态 `SessionPermissionMode` 与缓存友好的 MCP `toolGroups` 裁剪**：
  - **四态权限模型（`SessionPermissionMode`）**：会话统一使用与 `/plan` 严格正交的四态模式——`full_access`（Owner 默认）、`auto_edit`、`ask`、`read_only`；多 Bot 委派与 SideChat 旁聊遵循权限单调收窄；非 Owner IM 访客会话不可逆锁定为 `read_only`；三条不可绕过 Hub 红线（IM 外发 `nous_channel_send`、个人 `protectedDevices` 及凭据/2FA/Keychain/上传黑名单、显式 MCP 生命周期护栏 Hook）永不缓存跳过；默认启用缓存加权根会话 Token 预算（命中缓存按 `0.1x` 计费，超限可 `--allow-new-root` 平滑轮转）。
  - **缓存安全 `toolGroups` 裁剪**：支持按 Bot 配置 **10 个默认工具组**（`core`、`delegation`、`workstream`、`git`、`browser`、`computer`、`mobile`、`channel`、`scheduling`、`decisions`）及特权按需开启的 **`lifecycle`**（`--allow-lifecycle`），或一键套用角色预设（`all`、`coordinator`、`coder`、`ops-cua`、`readonly`）；工具按确定性 ASCII 顺序暴露（`listChanged: false`），最大化保障 LLM KV Prefix Cache 命中率。
  - **子进程隔离**：Agent 子进程执行前强制清洗敏感环境变量，并在支持的平台启用 OS 内核沙箱（`@anthropic-ai/sandbox-runtime`：macOS Seatbelt / Linux Bubblewrap）。
- **Web CUA（7 个 MCP 工具）与非阻塞人机接管中心**：
  - 基于 `vercel-labs/agent-browser` 与本地回环 CDP 热通道，提供单 Profile 多 Tab 租约池（避免 Chrome `SingletonLock` 冲突）、中文 IME `insert_text`、沙箱 Code-Mode `script` 与只读 `extract`、0-LLM 编译流程与单点自愈（`nous_browser_flow`）及 SSO 探活；通过 **7 个 Hub 受控 MCP 工具**（`nous_browser_open`、`nous_browser_act`、`nous_browser_inspect`、`nous_browser_sso_probe`、`nous_browser_close`、`nous_browser_request_takeover`、`nous_browser_flow`）暴露 **25 种结构化动作**，强制执行凭据文件上传黑名单，并支持 `nous nodes doctor-sync` 远程对齐节点浏览器依赖。
  - 非阻塞 `async_handoff` **人机接管中心**区分 `spectate` 旁观与 `interactive` 独占 Profile 锁模式，坚持严格端到端真 `ack` 背压 WebSocket 推流，接管完成后基于 CAS + 代际围栏自动唤醒续跑。
- **三端原生桌面 CUA（14 个按需开启的 MCP 工具）**：
  - 默认关闭、按需开启原生 OS GUI 控制：覆盖 **macOS**（`macos-ax`，经 `NousCuaHelper.app`）、**Windows**（`windows-uia`，经 `nous-cua-win.exe`）与纯 Rust **Linux**（`linux-atspi`，经 `nous-cua-linux`），提供 **14 个 Hub 受控 MCP 工具**（`nous_computer_*`，含沙箱 Code-Mode `nous_computer_script` 与 0-LLM 编译流程 `nous_computer_flow`）及 `nous computer` CLI。
  - 开启后本地 0ms 评估 Default-Allow 策略（`read_only` 硬阻断），具备节点侧不可篡改密码/提权/Keychain 硬黑名单（`APP_DENYLISTED`）、密码框文本脱敏（`[REDACTED_PASSWORD]`）与位图遮罩、15 分钟 TTL `ArtifactRef` 截图（零 raw base64 刷爆上下文）以及非本机明文 `ws://` TLS 阻断保护（`INSECURE_TRANSPORT_BLOCKED`）。
- **移动端 CUA（7 个按需开启的 MCP 工具 · Android / iOS / 鸿蒙）**：
  - 默认关闭、按需开启跨端移动端自动化：支持 **Android**（零子进程 ADB 协议直连 + 本机回环 Scrcpy 热驱动）、**iOS**（回环 WDA 热驱动 + `simctl`/`devicectl`/`idb` 模拟器降级）与 **HarmonyOS**（`hdc`/`uitest` + 本机 `:8012` 热驱动），提供 **7 个 Hub 受控 MCP 工具**（`nous_mobile_*`，含沙箱 `nous_mobile_script` 与 0-LLM `nous_mobile_flow`）及 `nous mobile` CLI。
  - 统一 `@mN` 密码脱敏无障碍树、全集群设备自动路由、个人 `protectedDevices` 不可缓存单次确认与密码管理器/2FA 硬黑名单，以及严格端到端真 `ack` 实时投屏 `/ws/mobile/:nodeId/:deviceId`。
- **可选 System 1 视觉定位兜底（Visual Grounding）**：
  - 默认关闭、按需开启的只读 `nous_cua_ground_visual`（`nous cua ground-visual`），面向 `<canvas>`、WebGL 与低无障碍节点界面：优先零成本本地 OCR（macOS Apple Vision + 跨端 Tesseract），再可选两阶段裁剪放大 VLM 精定位，Hub 侧凭据隔离并强制标记 `untrustedVisualHint: true`。
- **持久终端与 Git 时光机**：
  - 融合 `herdr-core`（`hc`）长驻终端（Unix PTY / Windows ConPTY）与内置零依赖交互式 PTY 自动降级，通过 `/ws/pty/:nodeId/:name` 与 `nous pty` CLI 实时交互。
  - 每轮任务通过独立临时 `GIT_INDEX_FILE` 写入 Hidden Git Refs（`refs/agentos/checkpoints/...`，零污染暂存区），支持 `working_tree` / `staged` / `vs_base` 实时 Diff、按轮 Diff 以及一键 `Edit from here` 原子回滚（同时支持非 worktree 会话与 `--chat-only` 仅回滚对话）。
- **跨平台脱离式自生命周期运维（防变砖升级与重启）**：
  - `nous lifecycle upgrade|restart|status --detached` 及特权按需开启的 `nous_lifecycle_manage` 工具支持 Linux（`systemd-run --user`）、macOS 与 Windows 脱离主进程树安全升级/重启：内置在线 SQLite `.backup()`、严格 `SHA256SUMS.txt` 校验、30 秒健康看门狗自动防变砖回滚，以及基于 `pending_lifecycle_reports` 的重启后会话自动续接汇报。
- **可插拔 IM 渠道与四层防熵增知识**：
  - 平台无关 `ChannelGateway`（硬性 `isOwner` 门禁），内置 **飞书**（出站 `WSClient` + Card 2.0）、**Telegram**（`grammY` + Forum Topics + Inline Keyboard）、**Webhook**（HMAC-SHA256）、**Web PWA / Tauri v2** 与 **原生 iOS App**。
  - 四层知识与 Memory OS v2（`SOUL.md`、`INVARIANTS.md` ≤30 条/≤2 KB、`agentskills.io` 按需技能、有界状态记忆卡、混合 RRF + SQLite FTS5 `trigram` 中英代码混合检索），独立私有知识 Git 仓沉淀。
- **Web PWA、~3 MB Tauri v2 三端桌面轻壳与原生 Swift 6 iOS App**：
  - 共享同一套 React 19 + Vite 驾驶舱，内置会话（支持无缝连续 Rollover 滚动流、SideChat 旁聊、多路 Race 竞技场与严格零外网沙箱 Inline Visuals）、统一 **Needs You** 收件箱、Workstreams 视图、跨机多 Bot 协作拓扑图 + 三层 Token FinOps 桑基图、只读仓库文件浏览器、时光机、浏览器/桌面/移动端 CUA 控制台与直读 SQLite 原生观测。
  - Tauri v2 ~3 MB 轻壳支持 **~4 秒 SHA-256 校验的 Hub Web-Bundle 热更新**（自定义 `nous-app://` 协议、10 秒启动确认自动回滚看门狗、托盘安全模式一键回退内置包）、OS 原生凭据库（Keychain / Credential Manager / Secret Service）、系统托盘状态灯、双实例切换与拖拽获取本地真实绝对路径。
  - 配套纯原生 Swift 6 / SwiftUI iPhone & iPad 客户端（`apps/ios`），支持扫码配对、E2EE 云中继穿透、锁屏交互推送与离线加密发件箱、Diff/检查点查看、Race 竞技场与 SideChat 完整同步。
- **双实例 100% 物理隔离（`work` / `home`）**：数据目录、SQLite 数据库、Artifact、知识 Git 仓、Ed25519 密钥、Chrome Profile、`0600` 凭据文件、CUA 策略与 Hub 端口完全物理隔离并提供自动校验。

---

## 架构总览

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ 客户端与渠道                                                                      │
│ Web PWA · Tauri v2（~4s 热更新）· iOS App · CLI · 飞书 · Telegram · Webhook       │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                                          │ REST / WS (/ws/ui, /ws/pty, /ws/browser, /ws/mobile)
                                          │ + 可选自托管 E2EE 盲中继 (@nous/cloud-relay)
                                          ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Hub 单权威控制平面（Node 22 SQLite WAL Schema v46）                               │
│ Orchestrator · Workstreams · Decisions · 四泳道 Outbox · Reconciler · 4x FTS5     │
│ 受控 MCP (toolGroups) · Visual Grounding · ChannelGateway · 知识 Git 仓           │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                                          │ 出站 Ed25519 反向 WebSocket
            ┌─────────────────────────────┼─────────────────────────────┐
            ▼                             ▼                             ▼
┌─────────────────────────┐ ┌─────────────────────────┐ ┌─────────────────────────┐
│ Linux Node Agent        │ │ macOS Node Agent        │ │ Windows Node Agent      │
│ 4 大 ACP Provider · PTY │ │ 4 大 ACP Provider · PTY │ │ 4 大 ACP Provider · PTY │
│ Web/Mobile/linux-atspi  │ │ Web/Mobile/macos-ax     │ │ Web/Mobile/windows-uia  │
│ bwrap · Git Refs        │ │ Seatbelt · APFS         │ │ ConPTY · longpaths      │
└─────────────────────────┘ └─────────────────────────┘ └─────────────────────────┘
```

---

## 快速开始

### 1. 直接下载三端桌面安装包（推荐）

前往 [GitHub Releases](https://github.com/dawnforge2026/nous/releases) 下载带 `SHA256SUMS.txt` 校验的安装包：
- **macOS**：`Nous_*_aarch64.dmg`（Apple Silicon）/ `Nous_*_x64.dmg`（Intel）
- **Windows**：`Nous_*_x64-setup.exe`（NSIS）/ `Nous_*_x64_en-US.msi`（WiX）
- **Linux**：`Nous_*_amd64.deb` / `Nous_*_amd64.AppImage`

连接 Hub 后，Tauri v2 桌面端可直接从 Hub 秒级热更新最新前端包（`nous-app://`）而无需重装桌面二进制；运行中的 Hub / Node 可通过 `nous lifecycle upgrade --from-release <vX.Y.Z> --detached` 安全自升级。

### 2. 从源码运行 Hub、Node Agent 与 CLI

**前置依赖**：Node.js `>= 22.12.0`、`pnpm` `12.x`、Git（仅编译 Tauri 桌面壳或原生桌面 CUA Helper 时需要 Rust / Swift 工具链）。

```bash
git clone https://github.com/dawnforge2026/nous.git
cd nous
pnpm install
pnpm build

# 体检并预览外部二进制 SHA-256 同步计划（binary-manifest.json）
node apps/cli/dist/index.js doctor --json
node apps/cli/dist/index.js doctor --sync --dry-run --json

# 初始化并校验 100% 物理隔离的 work / home 双实例
node apps/cli/dist/index.js profile init --profile work --json
node apps/cli/dist/index.js profile init --profile home --json
node apps/cli/dist/index.js profile validate --profiles work,home --json

# 单机一键拉起 Hub + 本地 Node Agent + Web PWA 驾驶舱
node apps/cli/dist/index.js all-in-one --profile home --web-dist apps/web/dist
```

Linux（`systemd --user`）、macOS（`LaunchAgent Aqua`）与 Windows（Task Scheduler `InteractiveToken` 与一键引导脚本 `bootstrap-nous-node.ps1`）常驻守护及自生命周期运维详见 [deploy/README.md](./deploy/README.md)。

### 3. 接入外部 AI 编程工具（Claude Code · Codex · Antigravity · Cursor）

Nous 遵循 `agentskills.io` 主流渐进披露标准，对外仅暴露 **1 个单入口 Skill**（[`skills/nous/SKILL.md`](./skills/nous/SKILL.md)，常驻仅 ~50 Tokens）+ **7 份**零常驻按需子文档（`references/{browser,computer,mobile,cua-visual,pty,timemachine,ops}.md`）：

```bash
# 一键安装到 Claude Code / Codex / Antigravity / Cursor / .agents/skills
node apps/cli/dist/index.js skills install --target all --json

# 查看当前二进制完整命令契约与 Skill 手册
node apps/cli/dist/index.js schema
node apps/cli/dist/index.js skills get nous
```

---

## 仓库结构

| 路径 | 模块与职责 |
| :--- | :--- |
| [`packages/protocol`](./packages/protocol) | 共享 Zod v4 契约（WS RPC、规范事件、`SessionPermissionMode` 与 `toolGroups`、Workstreams、Decisions、Web/桌面/移动 CUA、Visual Grounding、Recipes、自生命周期、云中继、渠道、知识、观测与隔离配置） |
| [`packages/core-engine`](./packages/core-engine) | 平台无关 Hub 核心：SQLite WAL（`SCHEMA_VERSION = 46`，53 张数据表 + 4 张 FTS5 `trigram` 索引，涵盖会话、Bot、项目、Workstreams 与文档、多路 Race、工作流执行、委派批次、浏览器接管/档案、决策请求、唤醒、记忆/状态板、Hooks、中继节点及自生命周期报告）、EventSink、四泳道 Outbox、Reconciler、ArtifactStore、Observatory |
| [`packages/provider-acp`](./packages/provider-acp) | 统一 ACP 客户端（`@agentclientprotocol/sdk`），支持 Antigravity（`agy-acp`）、Codex（`codex-acp`）、Claude Code（`claude-acp`）与 Pi（`pi-acp`），内置 `AcpWarmPool`、环境变量脱敏、权限桥接与 MCP-over-ACP |
| [`packages/provider-pi-acp`](./packages/provider-pi-acp) | 官方内置可选 Pi 1.12 SDK ACP 服务端（`nous-pi-acp`），支持隔离模型发现与多种 MCP 暴露模式 |
| [`packages/cloud-relay`](./packages/cloud-relay) | 自托管 E2EE 盲中继服务端、隧道客户端与本机代理，服务于移动端远程连接与跨 Hub 联邦通信 |
| [`packages/git-workspace`](./packages/git-workspace) | 跨平台 Git Worktree（APFS CoW / Linux reflink / Windows `longpaths`）、预热 Worktree 池、`working_tree`/`staged`/`vs_base` 实时 Diff 与隔离索引 Hidden Git Refs |
| [`packages/node-runtimes`](./packages/node-runtimes) | 跨平台进程树终止、`hostExec`、`herdr-core` + 内置交互式 PTY 降级、`agent-browser` CDP 热通道桥接、桌面与移动端 CUA 执行器、本地 OCR（Apple Vision / Tesseract）、`srt` 沙箱、`doctor --sync` 与脱离式自生命周期监督器 |
| [`packages/knowledge`](./packages/knowledge) | 四层知识与 Memory OS v2（`SOUL.md`、`INVARIANTS.md`、`agentskills.io` 技能、有界认知记忆卡、混合 RRF/BM25 检索、夜间反思沉淀、Git 提交/回退） |
| [`packages/channel-sdk`](./packages/channel-sdk) | 平台无关 `ChannelGateway`、`isOwner` 门禁、代码块感知分片器与离线契约测试辅助 |
| [`packages/channel-feishu`](./packages/channel-feishu) | 飞书/Lark 适配器（`@larksuiteoapi/node-sdk` 出站 `WSClient` + Card 2.0） |
| [`packages/channel-telegram`](./packages/channel-telegram) | Telegram 适配器（`grammY` Long Polling + Forum Topics + Inline Keyboard） |
| [`packages/channel-webhook`](./packages/channel-webhook) | HMAC-SHA256 验签 Webhook 接入适配器 |
| [`native/`](./native) | 按需开启的三端原生桌面 CUA Helper：macOS Swift `NousCuaHelper.app`（`native/nous-cua-macos`）、Windows UIA `nous-cua-win`（`native/nous-cua-win`）、纯 Rust Linux AT-SPI `nous-cua-linux`（`native/nous-cua-linux`） |
| [`apps/hub`](./apps/hub) | 中心 Hub 服务（Hono REST + Ed25519 WS 网关 + `/ws/ui` + `/ws/pty` + `/ws/browser` 与 `/ws/mobile` 真 `ack` 代理 + `toolGroups` 裁剪受控 MCP 网关 + 视觉定位 + Web-Bundle 分发 + PWA 托管） |
| [`apps/node-agent`](./apps/node-agent) | 执行节点守护进程（出站 Ed25519 WS、能力探测、ACP/PTY/浏览器/桌面与移动 CUA/Worktree/文件浏览 RPC、远程 `doctor-sync`） |
| [`apps/cli`](./apps/cli) | 机器可读 `--json` CLI，100% 覆盖 Hub API（`workstreams`、`races`、`recipes`、`decisions`、`inbox`、`browser`、`computer`、`mobile`、`cua`、`memory`、`relay`、`lifecycle`、`timemachine`、`cron`、`doctor --sync`、双实例隔离、部署渲染与 Skill 安装） |
| [`apps/web`](./apps/web) | 响应式 React 19 + Vite 驾驶舱（会话 + 无缝 Rollover 流 + SideChat 旁聊 + Race 竞技场 + Inline Visuals、Needs You 收件箱、Workstreams、跨机协作图与三层 Token FinOps 桑基图、只读仓库文件浏览器、时光机、浏览器/桌面/移动端 CUA 控制台与观测台） |
| [`apps/desktop-tauri`](./apps/desktop-tauri) | ~3 MB Tauri v2 桌面轻壳（`nous-app://` SHA-256 校验 Hub 前端热更新与 10s 启动看门狗、OS 原生凭据库、托盘状态灯与安全模式重置、Global Spotlight 快捷启动、双实例切换与本地绝对路径拖拽） |
| [`apps/ios`](./apps/ios) | 纯原生 Swift 6 / SwiftUI iPhone & iPad 客户端（扫码配对、E2EE 云中继穿透、锁屏交互推送与离线发件箱、Diff/时光机、Race 竞技场、SideChat 与观测台） |
| [`e2e/`](./e2e) | 真实环境黑盒 E2E 验证套件（CLI、Web、SideChat、Desktop） |
| [`skills/`](./skills) | 通用平台技能（`skills/nous/` 单入口外部 CLI Skill + 7 份按需 `references/*.md` + 内置 `bot-architect` 与 `skill-distiller` 元技能） |
| [`deploy/`](./deploy) | `work`/`home` 物理隔离配置示例、三端生产守护模板与 Windows 一键引导脚本（`bootstrap-nous-node.ps1`） |
| [`docs/external-client-integration.md`](./docs/external-client-integration.md) | 外部服务与多渠道路由的 REST + `/ws/ui` Bearer Token 接入指南 |
| [`docs/design/`](./docs/design) | 系统架构规范、对标分析与设计决策记录（ADR） |

---

## 开发验证与协作文档

```bash
# 编译、类型检查并运行全部 TypeScript 单测与 E2E 测试
pnpm build && pnpm typecheck && pnpm test

# 编译并运行 Tauri v2 Rust 单元测试
pnpm test:rust

# 开发迭代期间运行定向单包测试
pnpm --filter @nous/core-engine test
pnpm --filter @nous/cli test
```

- **AI Agent 开发规范（Codex / Antigravity / Claude Code / Cursor）**：[`AGENTS.md`](./AGENTS.md) 与 [`CLAUDE.md`](./CLAUDE.md)
- **贡献者指南**：[`CONTRIBUTING.md`](./CONTRIBUTING.md)
- **外部客户端接入指南**：[`docs/external-client-integration.md`](./docs/external-client-integration.md)
- **系统架构与设计决策记录（ADR）**：[`docs/design/`](./docs/design)

---

## 开源协议

基于 [Apache License, Version 2.0](./LICENSE) 开源。
