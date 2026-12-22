# Nous

[English](./README.md) | 简体中文

> 轻量、Local-First、BYOS（自带订阅）、原生支持 **macOS · Windows · Linux** 的多机 AI Agent OS 控制平面与工作台。

Nous 将你的多台个人电脑、工作站与无头 Linux 服务器纳管为一个统一的多机 AI 研发控制平面：由单一权威 **Hub** 通过出站 Ed25519 加密反向 WebSocket 调度各台机器上的轻量 **Node Agent**——无需暴露入站端口、无云端中继绑定，并内建 L0/L1/L2 纵深安全防线。

---

## 核心能力

- **星型多机单权威控制面**：单一 Hub（Node 22 内置 `node:sqlite` WAL + 四泳道 Outbox + 节点重连 `active_runs[]` 对账 + `generation` 代际围栏）跨 Linux / macOS / Windows 统一调度任务，天然穿透 NAT。
- **ACP-First 统一模型驱动**：基于 `@agentclientprotocol/sdk` 统一驱动 `agy acp`、`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`，支持中途热切模型/推理档位与跨 Provider 摘要续接。
- **L0 / L1 / L2 纵深安全**：
  - Agent 子进程执行前强制清洗敏感环境变量，并在支持的平台启用 OS 内核沙箱（`@anthropic-ai/sandbox-runtime`：macOS Seatbelt / Linux Bubblewrap）。
  - 高危写操作通过 ACP 同步 `session/request_permission` 或 Hub 侧凭据隔离的 MCP-over-ACP 受控工具挂起，经主人审批方可执行。
- **远程浏览器引擎与实时人机接管**：封装 `vercel-labs/agent-browser`，提供单 Profile 多 Tab 租约池（避免 Chrome `SingletonLock` 冲突）、严格端到端真 `ack` 背压实时画布、中文 IME / 验证码一键注入（`insert_text`）及 SSO 登录态探活。
- **持久终端与 Git 时光机**：
  - 集成 `herdr-core`（`hc`），在 Unix PTY 与 Windows ConPTY 上托管长驻服务进程，Hub 重启不断连。
  - 每轮任务通过独立临时 `GIT_INDEX_FILE` 写入 Hidden Git Refs（零污染用户暂存区），支持按轮 Diff 与一键 `Edit from here` 原子回滚。
- **可插拔 IM 渠道与四层防熵增知识**：
  - 平台无关 `ChannelGateway`（硬性 `isOwner` 门禁），内置 **飞书**（出站 `WSClient` + Card 2.0）、**Telegram**（`grammY` + Forum Topics + Inline Keyboard）、**Webhook**（HMAC-SHA256）与 **Web PWA / Tauri v2**。
  - 四层知识架构（`SOUL.md`、`INVARIANTS.md` ≤30 条/≤2 KB、`agentskills.io` 按需技能、SQLite FTS5 `trigram` 中英代码混合检索），独立私有知识 Git 仓沉淀。
- **Web PWA & ~3 MB Tauri v2 三端桌面轻壳**：共享同一套 React 19 + Vite 前端，提供会话（含严格零外网沙箱 Inline Visuals）、时光机、`xterm.js` 实时终端、浏览器接管与直读 SQLite 原生观测；Tauri v2 桌面轻壳补齐系统托盘状态灯、双实例切换与拖拽获取本地真实绝对路径。
- **双实例 100% 物理隔离（`work` / `home`）**：数据目录、SQLite 数据库、Artifact、知识 Git 仓、Ed25519 密钥、Chrome Profile、`0600` 凭据文件与 Hub 端口完全物理隔离并提供自动校验。

---

## 快速开始

### 1. 直接下载三端桌面安装包

前往 [GitHub Releases](https://github.com/dawnforge2026/nous/releases) 下载带 `SHA256SUMS.txt` 校验的安装包：
- **macOS**：`Nous_*_aarch64.dmg`（Apple Silicon）/ `Nous_*_x64.dmg`（Intel）
- **Windows**：`Nous_*_x64-setup.exe`（NSIS）/ `Nous_*_x64_en-US.msi`（WiX）
- **Linux**：`Nous_*_amd64.deb` / `Nous_*_amd64.AppImage`

### 2. 从源码运行 Hub、Node Agent 与 CLI

**前置依赖**：Node.js `>= 22.12.0`、`pnpm` `12.x`、Git（仅编译 Tauri 桌面壳时需要 Rust 工具链）。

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

Linux（`systemd --user`）、macOS（`LaunchAgent Aqua`）与 Windows（Task Scheduler `InteractiveToken`）常驻守护配置详见 [deploy/README.md](./deploy/README.md)。

### 3. 接入外部 AI 编程工具（Claude Code · Codex · Antigravity · Cursor）

Nous 遵循 `agentskills.io` 主流渐进披露标准，对外仅暴露 **1 个单入口 Skill**（[`skills/nous/SKILL.md`](./skills/nous/SKILL.md)，常驻仅 ~50 Tokens）+ 零常驻按需子文档（`references/{browser,pty,timemachine,ops}.md`）：

```bash
# 一键安装到 Claude Code / Codex / Antigravity / Cursor / .agents/skills
node apps/cli/dist/index.js skills install --target all --json

# 查看当前二进制完整命令契约
node apps/cli/dist/index.js schema
```

---

## 研发协作与文档

- **AI Agent 开发规范（Codex / Antigravity / Claude Code / Cursor）**：[`AGENTS.md`](./AGENTS.md) 与 [`CLAUDE.md`](./CLAUDE.md)
- **贡献者指南**：[`CONTRIBUTING.md`](./CONTRIBUTING.md)
- **系统架构与设计决策记录（ADR）**：[`docs/design/`](./docs/design)
- **开源协议**：[Apache License 2.0](./LICENSE)
