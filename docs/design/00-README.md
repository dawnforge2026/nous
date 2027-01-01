> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 立项与早期架构基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../../README.md) 与 [`AGENTS.md`](../../AGENTS.md)。

# 自研多机 Agent OS 设计与交接文档（v2）

> **文档定位**：面向云端 Coding Agent 的完整立项背景、架构决策与可执行工程规范（v2 审定版），用于构建一套 **Local-First、BYOS（自带订阅）、多机星型协作、全平台兼容（macOS / Windows / Linux）、可插拔渠道、面向公司与个人双实例通用** 的轻量化 AI Agent 控制平面与工作台。
>
> **脱敏声明**：本文档已完整剥离所有公司内网 IP、域名、内部系统标识、账号凭据与专有业务代码信息；所有平台与垂直生态均抽象为可插拔的 **Channel Plugin** 或 **Domain Skill / MCP Toolpack**，确保核心引擎 100% 通用、干净、可复用。

---

## 1. 一句话愿景

打造一个 **以 TypeScript 为控制面主核 + 深度复用顶级 Apache-2.0/MIT 开源基础设施** 的现代化多机 Agent 控制平面：

- **底座借力而非重造轮子**：
  - **Agent 接入层**：采用 **ACP-First** 架构（`@agentclientprotocol/sdk` + `agy acp` / `codex-acp` / `claude-agent-acp`），一套协议原生驱动主流及 40+ 开源 Coding Agent；
  - **终端保活层**：直接复用纯 Rust 的 **`herdr-core` (`hc`)**（Holder + Core 双进程崩溃自愈 + 跨三端 PTY）；
  - **浏览器引擎层**：直接复用行业最强的 **`vercel-labs/agent-browser`**（Rust 核心、A11y `@e1` 增量树差、错误自观测与原生 WS Screencast 实时人机接管）；
  - **OS 级沙箱防线**：按平台集成 **`@anthropic-ai/sandbox-runtime` (`srt`)** 与 **Hub 凭据隔离受控工具**。
- **把自研精力 100% 聚焦在不可替代的核心灵魂**：
  - **单权威星型 Hub + 反向出站 WS Node Agent**：零入站端口、跨机原生隔离会话、非交互式流式 `host.exec`、全集群单一真相源；
  - **高可靠事件状态机**：`EventSink` + 多泳道 `Outbox` + 节点重连状态对账（Reconciliation）+ `generation` 围栏 + `mutation_receipts` 幂等；
  - **上下文与知识治理**：按窗口占比自动生成 `Continuity Brief` 滚新、四层极简知识模型（`SOUL` / `INVARIANTS` / `agentskills.io` Skills / 中文 `FTS5 trigram`）+ `skill_drafts` 自沉淀闭环；
  - **双层 L0/L1/L2 纵深安全**：ACP 同步审批 + 敏感凭据永不进 Agent 子进程 + OS 沙箱兜底 + 隔离索引 Hidden Git Ref 每轮检查点。
- **全平台与双场景通用**：
  - 完整兼容 **macOS / Windows / Linux**（桌面、工作站、无头服务器）；
  - 同一份代码仓库通过独立 `Profile` 分别部署在 **工作多机环境**（`work`）与 **个人家用环境**（`home`），物理、数据与网络 100% 隔离，且支持单机一键 `All-in-One` 模式。

---

## 2. 为什么决定自建？（核心背景与动机）

在长期使用 Orca 等现有 Agent 工作台驱动多机、多角色（研发总控、多端开发、联调架构、QA 排障、运维巡检、知识研学）协同工作流的过程中，真实运行数据暴露出两个根本矛盾：

1. **重能力大量闲置，却持续承担沉重负担**：
   - 重型 Electron IDE、70+ 表多主联邦协议、西方 SaaS 连接器（Slack / Linear / Jira / Google）、云端 VM Recipes、iframe 插件生态在我们的实际工作流中使用率几乎为 **0**；
   - 每轮对话还要被迫承担约 **3,000+ Token 的无关系统规则税**，以及重客户端内存与多机同步更新的运维成本。
2. **高频刚需缺失，被迫写大量“反客为主”的胶水代码**：
   - 跨机呼叫 Bot 无法原生创建隔离新会话，被迫自建跨机轮询桥接器与虚拟终端邮箱；
   - 缺乏上下文水位 API 与自动接力滚新，被迫偷读宿主私有 SQLite 与底层日志；
   - 缺乏原生非交互式远程 `exec_cmd` RPC，被迫用伪终端塞 Base64 模拟执行（频发截断与终端泄漏）；
   - 等待超时截顶、无法原子强杀下游进程树、无法同会话热切模型/档位、观测数据黑盒分散。

---

## 3. v1 → v2 核心架构修订摘要

相较于初版设计（v1），本版（v2）在深度工程 Review 后完成了 **7 项结构性升级**：

| 演进领域 | v1 初版设计 | v2 审定升级 | 核心收益 |
| :--- | :--- | :--- | :--- |
| **Provider 接入** | 手写 3 套迥异 CLI 解析器（含单向 `claude -p stream-json`） | **ACP-First 统一驱动**（`@agentclientprotocol/sdk` + `agy acp` / `codex-acp` / `claude-agent-acp`） | 砍掉易碎解析代码；原生获得同步审批、effort、steering、rewind 与 **MCP-over-ACP** |
| **PTY 守护** | Phase 1 写 TS `node-pty`，Phase 4 重写 Rust | **直接复用 `herdr-core` (`hc`)**（Apache-2.0 纯 Rust Holder+Core） | 省去 2~3 周跨平台 PTY/ConPTY 深坑，一步到位崩溃自愈 |
| **Browser Engine** | 从零手写 CDP + A11y + Screencast 推流 | **核心 90% 复用 `vercel-labs/agent-browser`**（Apache-2.0 Rust 核心） | 开箱拥有 `--delta`/`--observe`/多 Profile/带真 `ack` 背压的 WS `stream` 接管 |
| **L2 权限安全** | 仅靠适配器拦截工具调用 | **双层纵深防御**：ACP 同步审批 + **凭据留 Hub 的 Split-Authority 受控工具** + `srt` OS 沙箱 + 诚实能力降级 | 从物理结构上杜绝绕过 L2 与凭据泄漏，解决黑盒 CLI 拦截断层 |
| **状态机与存储** | 单表 Outbox、逐 `assistant_delta` 写库、FTS5 `unicode61` | **多泳道 Outbox + 节点重连对账**、热流不逐片落库、FTS5 改为 **`trigram`**（支持中文）、防递归雪崩熔断 | 根治 SQLite 写放大、重启双写竞态、中文不可搜与 Bot 递归烧额度 |
| **Hidden Git Ref** | 直接 `git write-tree` | **隔离临时 `GIT_INDEX_FILE`** + 大文件跳过 + Per-Session 屏障 + 不支持原生回滚时自动摘要重建会话 | 不污染用户暂存区、不漏拍新文件、彻底杜绝“文件回滚但对话脑裂” |
| **跨平台与工期** | 偏向 Unix 假设；6~8 周全量目标偏紧 | **全量补齐 macOS / Windows / Linux 兼容矩阵**（含 Windows Job Object/Named Pipe/非 Session 0 调度）；聚焦瘦身后 **4~6 周务实落地** | 三端真正一等公民，研发风险与交付周期大幅收敛 |

---

## 4. 文档导航（建议按顺序阅读）

| 文档 | 核心内容 | 阅读目标 |
| :--- | :--- | :--- |
| [01-background-and-benchmarking.md](./01-background-and-benchmarking.md) | **标杆拆解、全模块开源复用图谱、浏览器横评与 ADR** | 明确“复用什么、自研什么、丢弃什么”及 8 大核心架构决策依据 |
| [02-system-architecture.md](./02-system-architecture.md) | **五层架构、星型拓扑、Monorepo 与三端兼容矩阵** | 掌握 Hub/Node 边界、双实例隔离、精简后的代码布局与 macOS/Windows/Linux 平台差异 |
| [03-core-runtime-and-protocol.md](./03-core-runtime-and-protocol.md) | **内核 Schema、状态机、ACP 适配、RPC 与 L2 纵深防御** | 直接指导编码：12 表 SQLite WAL、多泳道 Outbox、断连对账、隔离索引 Git Ref、Artifact 传输与安全护栏 |
| [04-channels-knowledge-and-browser.md](./04-channels-knowledge-and-browser.md) | **Channel Gateway、四层知识体系、`agent-browser` 与多端形态** | 掌握飞书/Telegram 适配、四层自进化闭环、Screencast 端到端真 `ack` 代理、`doctor` 版本锁与 Web/Tauri 壳 |
| [05-roadmap-and-handoff-checklist.md](./05-roadmap-and-handoff-checklist.md) | **4~6 周务实路线图、三端部署规范与绝对红线** | Phase 0 ~ Phase 4 交付节奏、每阶段 DoD、跨平台验收标准与编码安全红线 |

---

## 5. 给云端 Agent 的接手指令

如果你是接手本项目的研发 Agent，请严格遵守以下启动纪律：

1. **先通读全部 6 篇 v2 文档再写第一行代码**，严格遵守 `02`、`03`、`04` 中的契约与复用边界，严禁引入未规划的重型基础设施（Electron、PostgreSQL、Redis、Kafka、Kubernetes）。
2. **坚持「复用基础设施 + 精雕核心控制面」原则**：不要重复造 PTY 守护进程、浏览器 A11y/Screencast 引擎或三套脆弱的 CLI 文本解析器；按 `01` 篇的选型图谱站在 `ACP`、`herdr-core`、`agent-browser`、`srt` 等成熟 Apache-2.0/MIT 组件之上构建薄而稳固的集成层。
3. **三端兼容（macOS / Windows / Linux）从第一天写进代码**：严禁在核心逻辑中硬编码 Unix 路径分隔符、POSIX 信号或 `kill -PGID`；所有 OS 差异必须隔离在 `platform/` 抽象层并通过 CI 跨平台测试。
4. **先打穿 Phase 0 探针**：在搭建完整框架前，用 1~2 天验证 ACP 同步审批拦截、`herdr-core` 本地驱动、`agent-browser stream` 端到端 `ack` 透传以及三端沙箱/进程树强杀，产出 `docs/phase0-spike-report.md` 锁定协议。
5. **保持 100% 业务无关性**：任何特定 IM 平台仅存在于 `packages/channel-*`；任何企业/个人垂直工具一律作为外部 `agentskills.io` 规范的 Skill 或 MCP Toolpack 挂载，绝不硬编码进 `core-engine`。
