> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 立项与早期架构基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../../README.md) 与 [`AGENTS.md`](../../AGENTS.md)。

# 02 · 总体系统架构、部署拓扑、三端兼容矩阵与 Monorepo 结构

## 1. 五层总体架构（核心自研 + 复用顶级底座）

系统坚持 **「单一权威控制中枢（Hub）+ 轻执行节点（Node Agent）+ 可插拔渠道与外部开源运行时」** 的星型高内聚架构：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  Layer 1 · 可插拔交互渠道与客户端（Pluggable Channels & Clients）               │
│  [channel-feishu] [channel-telegram] [Web PWA / Tauri v2] [Pure CLI] [Hook]  │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │ InboundEnvelope / OutboundResponse
                                        │ + HTTP Artifact Upload/Download
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  Layer 2 · 核心控制中枢 Hub（TypeScript · 单权威状态机）                        │
│  ┌─────────────────┐ ┌──────────────────┐ ┌────────────────┐ ┌────────────┐  │
│  │ Gateway &       │ │ Session Engine & │ │ Knowledge &    │ │ Native Obs │  │
│  │ Channel Router  │ │ Multi-Lane Outbox│ │ Skill Engine   │ │ & Cron     │  │
│  │ (能力协商/降级)  │ │ (对账/热切/滚新)  │ │ (SOUL/FTS5)    │ │ (哨兵/熔断) │  │
│  └─────────────────┘ └──────────────────┘ └────────────────┘ └────────────┘  │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │ 安全与存储内核：L0/L1/L2 策略裁决 · 凭据隔离受控工具网关 · Ed25519 鉴权  │  │
│  │              · generation 围栏 · HTTP Artifact Store · SQLite WAL      │  │
│  └────────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │ 双向 TLS WS RPC（优先级队列 + 背压）
                                        │ + Artifact HTTP 签名直传（Node 反向主动长连）
          ┌─────────────────────────────┼─────────────────────────────┐
          ▼                             ▼                             ▼
┌─────────────────────┐       ┌─────────────────────┐       ┌─────────────────────┐
│ Layer 3 · Node A    │       │ Layer 3 · Node B    │       │ Layer 3 · Node C    │
│ (Linux 服务器/算力)  │       │ (macOS 工作站)       │       │ (Windows 工作站)     │
│ • ACP Client Runner │       │ • ACP Client Runner │       │ • ACP Client Runner │
│   (agy/codex/claude)│       │   (agy/codex/claude)│       │   (agy/codex/claude)│
│ • herdr-core (PTY)  │       │ • herdr-core (PTY)  │       │ • herdr-core (ConPTY│
│ • agent-browser     │       │ • agent-browser     │       │ • agent-browser     │
│ • srt (bwrap 沙箱)  │       │ • srt (Seatbelt)    │       │ • JobObj + 凭据隔离  │
│ • Git/Hidden Ref    │       │ • APFS CoW + Ref    │       │ • Git(longpaths)    │
└─────────────────────┘       └─────────────────────┘       └─────────────────────┘
```

### 各层核心职责边界
- **Layer 1（接入层）**：负责多平台消息收发、富交互渲染与本地命令行控制，**绝不持有业务状态权威**。
- **Layer 2（Hub 控制面）**：全集群唯一状态权威（Single Source of Truth）。负责渠道路由、Bot 注册表、Session 生命周期、EventSink + 多泳道 Outbox、节点重连对账、上下文水位治理、L0/L1/L2 裁决、**敏感凭据保管与受控工具执行**、Artifact 存储与原生观测调度。
- **Layer 3（Node Agent 执行层）**：部署在每台 Linux / macOS / Windows 执行机上的轻量常驻进程，通过 **出站反向加密 WebSocket** 注册到 Hub（无需暴露入站端口，无需 SSH/Kerberos 凭据）。负责编排本地四大能力：ACP Agent 会话、`herdr-core` 持久终端、`agent-browser` 浏览器实例、原生非交互式 `host.exec` 与 Git Worktree/Hidden Ref。

---

## 2. 星型多机拓扑与双实例部署隔离

### 2.1 为什么选「星型单权威」而非「多主对等联邦」？
1. **消灭一切跨机胶水**：Hub 直接向任意在线 Node 下发 `session.create(new)`、`session.steer`、`session.cancel`、`host.exec`，毫秒直达。
2. **NAT 友好 & 零入站端口**：笔记本切 Wi-Fi 或休眠唤醒后，Node Agent 自动反向重连 Hub 并执行 `active_runs[]` 在途状态对账。
3. **单一真相源**：全集群所有会话、事件、耗时、Token、审批状态汇聚在 Hub 单一 SQLite WAL 中，零爬虫全局实时观测。

### 2.2 双实例物理隔离（公司域 vs 个人域）与单机模式

| 维度 | 工作实例（`Profile: work`） | 个人实例（`Profile: home`） |
| :--- | :--- | :--- |
| **Hub 位置** | 公司内网 Linux 服务器（7×24 常驻） | 家里主力机（macOS / Windows / Linux 均可） |
| **挂载节点** | Linux + macOS + Windows 办公节点 | 本机（`All-in-One` 单机模式）+ 其他个人设备 |
| **启用渠道** | `channel-feishu` + `channel-web` + CLI | `channel-telegram` + `channel-web` / Tauri + CLI |
| **加载工具包** | 企业内部 Skills（需求/CI/设计稿/真机验收） | 个人 Skills（GitHub/独立项目/研究/写作） |
| **网络与安全边界** | **严格限定公司内网**，零外网中继、零个人数据混入 | 独立目录、独立凭据库、独立配置 |

> **单机极简模式（All-in-One）**：个人单台电脑（macOS / Windows / Linux）启动时，Hub 与本地 Node Agent 支持 **同进程内存传输（In-Process Transport）**，一条命令即刻跑通完整能力，零网络配置成本。

---

## 3. 全平台（macOS / Windows / Linux）兼容矩阵与抽象边界

本系统从第一天即按 **macOS / Windows / Linux 三端一等公民** 设计。核心引擎严禁出现硬编码 `/`、POSIX 信号假设或系统专属命令；所有 OS 差异必须封装在 `platform/` 目录中，且由 Node Agent 在握手时**诚实上报本机能力位**。

| 能力维度 | macOS（Apple Silicon / Intel） | Linux（x64 / arm64） | Windows（x64） | 统一跨平台工程规范 |
| :--- | :--- | :--- | :--- | :--- |
| **主运行时（Hub / Node / CLI）** | Node 22+ 原生 | Node 22+ 原生 | Node 22+ 原生 | 严禁手拼路径，统一 `node:path`；文件路径进 DB 前归一化 |
| **ACP Providers**（`agy` / `codex-acp` / `claude-agent-acp`） | 原生支持 | 原生支持 | 原生支持（正确解析 `.exe`/`.cmd` 与 `PATHEXT`） | 统一经 `@agentclientprotocol/sdk` stdio JSON-RPC 驱动 |
| **PTY 终端托管（`herdr-core`）** | 原生（Unix PTY + `0700` UDS） | 原生（Unix PTY + `0700` UDS） | 原生（ConPTY + 当前用户 SID Named Pipe；模板命令需 Git Bash `sh`） | 由 `Node Agent` 统一调用本机 `hc`，零手写跨平台 PTY |
| **Browser Engine（`agent-browser`）** | 原生二进制（ARM64/x64），自动发现 Chrome | 原生二进制（glibc/musl），无头环境支持 headless / Xvfb | 原生二进制（x64），支持 `USERPROFILE` 与本地 Chrome | Node Agent 统一托管并通过 WS 代理透传 `stream` 与 `ack` |
| **OS 级进程沙箱（`srt`）** | **成熟**（原生 `sandbox-exec` Seatbelt + 网络代理） | **成熟**（原生 `bubblewrap` + seccomp + 网络代理） | **Alpha**（需一次性 `srt windows-install` 创建受限本地账号；**不支持 Session 0 服务进程**） | 节点诚实上报 `osSandbox: 'seatbelt' \| 'bwrap' \| 'windows-alpha' \| 'none'`；Windows 始终强制启用 **Hub 凭据隔离 + ACP 审批** 作为主防线，`srt` 仅在用户交互桌面会话按需开启 |
| **Worktree 与 Hidden Git Refs** | APFS 自动探测 `cp -c` CoW 秒级克隆 + 临时 `GIT_INDEX_FILE` | 自动探测 `cp --reflink=auto`（Btrfs/XFS）回退标准 `git worktree add` | 标准 `git worktree add`；强制设 `core.longpaths=true`；临时 `GIT_INDEX_FILE` 用 `os.tmpdir()` | `packages/git-workspace` 按平台自动选择最优策略，CI 覆盖三端 |
| **进程树原子强杀（`cancel` / `host.exec`）** | 独立进程组 `kill(-pgid, SIGTERM → 5s → SIGKILL)` | 独立进程组 `kill(-pgid, SIGTERM → 5s → SIGKILL)` | **Windows Job Object（Kill-on-Close）** 或 `taskkill /PID <pid> /T /F` | 严禁裸调 `child.kill()`；全部收口于 `platform/process-tree.ts` |
| **本地敏感凭据存储** | macOS Keychain 或 `0600` 加密凭据文件 | Secret Service 或 `0600` 加密凭据文件 | Windows DPAPI / 凭据管理器（或 ACL 限当前用户文件） | 凭据绝不进入 Agent 子进程 `env` |
| **桌面轻壳与后台常驻** | Tauri v2（`.app`）+ `LaunchAgent` | Tauri v2（AppImage/deb）+ `systemd --user` | Tauri v2（MSI/NSIS + WebView2）+ **用户登录态计划任务（严禁注册为 Session 0 系统服务）** | 规避 Windows Session 0 导致浏览器、钥匙串和 `srt` 失效的问题 |

---

## 4. 瘦身后的 Monorepo 目录结构

复用 `ACP`、`herdr-core`、`agent-browser`、`srt` 后，原计划 11 个重包精简为 **9 个高内聚轻量包 + 5 个 App**，代码体量与维护负担砍半以上：

```text
nous/
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.base.json
├── binary-manifest.json          # 锁定外部二进制精确版本与校验和（hc / agent-browser / acp / srt）
│
├── packages/
│   ├── protocol/                 # 端到端共享契约：Zod Schemas、WS RPC、Canonical Events、Envelope、Policy
│   ├── core-engine/              # Hub 内核：SQLite WAL、EventSink、多泳道 Outbox、对账、滚新、L0/L1/L2、熔断
│   ├── knowledge/                # 四层知识引擎：SOUL / INVARIANTS(≤30条校验) / agentskills.io Skills / FTS5 trigram / 自沉淀
│   ├── provider-acp/             # ACP-First 统一驱动（@agentclientprotocol/sdk + MCP-over-ACP + 跨 Provider 摘要热切）
│   ├── git-workspace/            # 跨平台 Worktree（APFS CoW / reflink / Windows longpaths）+ 隔离索引 Hidden Git Ref
│   ├── node-runtimes/            # 薄桥接集合：herdr-core(PTY) + agent-browser(CDP/Stream) + srt(Sandbox) + platform/process-tree
│   ├── channel-sdk/              # OpenClaw 风格 ChannelAdapter 契约、Capabilities 矩阵、isOwner 防护、离线契约测试
│   ├── channel-feishu/           # 飞书插件（@larksuiteoapi/node-sdk 原生 WSClient + Card 2.0 + 代码块感知分卡）
│   └── channel-telegram/         # Telegram 插件（grammY：Long Polling/Webhook + Inline Keyboard + Forum Topics）
│
├── apps/
│   ├── hub/                      # Hub 服务端（Hono + WS Gateway + HTTP Artifact Store + 受控工具网关 + Cron + 观测 API）
│   ├── node-agent/               # 每机轻执行代理（反向 TLS WS 长连 Hub + 能力上报 + 断连对账 + 本机四引擎编排）
│   ├── cli/                      # 一等公民 CLI（--json + agentos doctor 依赖体检/拉齐 + 版本绑定 cli skills get）
│   ├── web/                      # 统一 Web PWA 驾驶舱（React + Vite + Tailwind + xterm.js + Screencast + Turn Diff）
│   └── desktop-tauri/            # [Phase 4] Tauri v2 三端轻壳（~10~20MB，包裹 apps/web，热键/托盘/拖拽真路径）
│
├── skills/                       # 内置通用元技能（skill-distiller、bot-architect、browser-core、devtools-debug）
└── docs/design/                  # 本套 v2 架构设计规范与 Phase 0 探针报告
```

---

## 5. 核心端到端数据流（一轮任务的完整生命周期）

以「用户通过飞书 / Telegram / Web 发送带截图的研发任务，在远端节点执行并触发 L2 审批」为例：

1. **Ingress & Artifact 剥离**：Channel Plugin 收到消息，先把大图片/附件存入 Hub 的 **HTTP Artifact Store** 得到 `artifact_id`，仅将轻量 `InboundEnvelope`（含 `idempotencyKey`、`sender.isOwner`）投递给 Hub Gateway。
2. **Idempotency & Owner Guard**：
   - Hub 查 `mutation_receipts` 防止渠道重试导致重复派单；
   - 校验 `sender.isOwner`：若为群内非 Owner 成员，默认硬降级为 `L0` 只读或忽略，绝不触发任何写操作或工具链。
3. **Routing & 上下文水位检查**：
   - 路由到目标 `Bot` 与 `Session`；检查上轮上下文窗口占比（`last_turn_input_tokens / context_window`）与嵌套深度 `depth <= max_delegation_depth`；若超过硬阈值（80%）或为新独立实体任务，自动在 Turn 边界生成 `Continuity Brief` 并开启隔离新 Session。
4. **Atomic Commit（单事务原子落盘）**：
   - 决策纯函数输出事件与副作用；`EventSink` 在单次 SQLite WAL 事务内原子写入 `session_events`（不含高频逐字 delta）、更新 `sessions`/`jobs`、写带 `lane` 标签的 `outbox_effects` 与 `mutation_receipts`。
5. **Dispatch to Node Agent**：
   - `turn` 泳道 Worker 消费 Outbox，经加密 WS 向目标 Node Agent 发送 `session.run_turn`（携带 `run_id`、`generation`、`artifact_id` 签名下载链接、Policy 配置与 Hub 受控 MCP 工具清单）。
6. **Sandboxed ACP Execution & 双层 L2 防护**：
   - Node Agent 在**清除了所有敏感凭据的环境变量 + `srt` OS 沙箱（如平台支持）**下驱动目标 ACP Agent；
   - 流式 `text_delta` / `thinking_delta` 仅经内存 EventBus + WS 低延迟推送给前端与渠道，**不逐片落 SQLite**；
   - 遇到两类 L2 高危动作之一——（a）ACP 发出 `session/request_permission` 回调，或（b）Agent 调用 Hub 侧受控 MCP 工具（如 `git push` / 对外发飞书）——执行立即挂起，Hub 通过渠道渲染确认卡片，经主人批准后由受控侧放行执行；
   - 主人随时可发 `steer`、热切模型/档位，或点击取消（走高优 `control` 泳道，`generation + 1` + 跨平台进程树原子强杀）。
7. **Ordered Checkpoint & Self-Evolution**：
   - Turn 完成后，Session 进入短暂 `checkpointing` 顺序屏障，Node Agent 用隔离临时 `GIT_INDEX_FILE` 写入 `refs/agentos/checkpoints/<session_id>/turn/<n>`；完成后释放屏障；
   - 合并后的 `assistant_final`、工具摘要与精确 Token 用量落盘并更新 `session_fts`（`trigram` 中文全文索引）；后台按需蒸馏新经验到 `skill_drafts` 待主人一键批准晋升。
