> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 立项与早期架构基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../../README.md) 与 [`AGENTS.md`](../../AGENTS.md)。

# 01 · 行业标杆拆解、全模块开源复用图谱与架构决策（ADR）

在正式编码之前，我们系统复盘了 2026 年多 Agent 控制面生态的四大标杆——**Orca**、**T3 Code**、**OpenClaw** 与 **Herdr**，并对每个子系统筛选出行业内**许可宽松（Apache-2.0 / MIT）、活跃维护、全平台（macOS / Windows / Linux）体验最佳**的可复用开源项目，确立“核心自研、底座复用”的务实工程战略。

---

## 1. 四大标杆架构精华拆解

### 1.1 Orca（`stablyai/orca`）：工业级多进程解耦与防脑裂工程
- **UI / 控制面 / 终端三层解耦**：Electron 仅做壳，控制守护进程（`orcad`）独立常驻，所有 PTY 交给独立 Rust 二进制（`orca-terminal-host`），支持协议级零丢包热交接。
- **「唯证行动（Act only on proof）」**：绝不把静默或超时直接等同于进程已死；显式区分业务结算、会话休眠与进程物理销毁。
- **高价值防脑裂与自省原语**：单调代际围栏（`consumer_generation`）、幂等回执账本（`mutation_receipts`）、版本强绑定自省手册（`cli skills get`）、APFS CoW Worktree 与内联沙箱 HTML 视觉卡片。

### 1.2 T3 Code（`pingdotgg/t3code`）：事件溯源内核与诚实能力抽象
- **Orchestration V2（Event Sourcing + Transactional Outbox）**：纯函数决策零 I/O，`EventSink` 单 SQLite 事务原子提交事件、投影、回执与 Outbox；多泳道 `EffectWorker` 保证高优取消操作永不被慢 Provider 阻塞。
- **Hidden Git Refs 每轮检查点**：快照落隐藏引用，不污染分支，且严格要求「文件回滚与对话回滚一致」，防止状态撕裂。
- **能力驱动（Capability-Driven）与诚实权限**：编排层绝不按 Provider 名称写 `if/else`，只读声明能力位；绝不伪造底层 CLI 无法强制执行的权限模式；支持严格 ACP 协议与同线程热切模型。
- *我们必须补齐的短板*：T3 Code 未对历史流式事件做自动压实，我们在自研方案中直接把高频 `delta` 移出落库路径，并补齐 30 天冷数据归档压实。

### 1.3 OpenClaw（`openclaw/openclaw`）：可插拔 Channel Gateway 范式
- 将「人机沟通渠道」与「Agent 大脑」完全解耦：入站统一为 `InboundEnvelope`，出站统一为 `OutboundResponse` + `ChannelCapabilities` 能力协商与自动降级。
- 飞书出站 WebSocket 长连（零公网暴露）与 Telegram Long Polling 天然适配公司内网与家庭网络。

### 1.4 Herdr（`herdrdev/herdr-core`）：新一代无头 Rust Agent 终端运行时
- **Holder + Core 双进程模型（炉灶与主厨分离）**：极薄 `Holder` 作为所有子进程直接父进程且缓存 1 MB 屏幕输出，负责 `spawn/resize/signal/reap`；`Core` 崩溃或热升级时底层 Agent 进程纹丝不动并自动重建屏幕。
- **开放标准协议**：放弃脆弱的屏幕抓取，统一使用 **OSC 7501** 上报状态、**OSC 7577** 声明进程恢复，且以纯 Rust 单二进制原生覆盖 Linux / macOS / Windows。

---

## 2. 全模块「开源复用 vs 核心自研」选型图谱

为了避免将宝贵精力消耗在跨平台 PTY、浏览器 DOM 自动化、多厂商 CLI 协议逆向等高门槛通用轮子上，v2 确立了清晰的 **Reuse vs. Build** 边界（所有选中项目均已核实为 **Apache-2.0 或 MIT**，可安心用于个人及企业内网）：

| 系统模块 | 策略 | 选定开源组件与版本/许可 | 复用收益与自研边界 |
| :--- | :---: | :--- | :--- |
| **Provider 接入层**<br>（`packages/provider-adapters`） | **90% 复用** | **ACP-First 统一协议栈**：<br>• `@agentclientprotocol/sdk`（Apache-2.0）<br>• `@agentclientprotocol/codex-acp`（Apache-2.0）<br>• `@agentclientprotocol/claude-agent-acp`（Apache-2.0）<br>• 原生 `agy acp` | 彻底淘汰 3 套脆弱的 stdout 文本解析器；一套 ACP Client 原生获得同步权限审批、`effort` 档位、`steering`、`session/rewind`、Token 用量与 **MCP-over-ACP**，并自动解锁 40+ 开源 ACP Agent。自研仅做统一归一化层 + 跨 Provider 摘要热切。 |
| **PTY 终端托管层**<br>（`packages/pty-runtime`） | **95% 复用** | **`herdrdev/herdr-core` (`hc`)**<br>（Apache-2.0，纯 Rust 静态二进制） | 省去手写 Unix PTY / Windows ConPTY Job Object 与热升级缓冲的数周深坑，开箱具备 Holder+Core 崩溃自愈、OSC 7501 状态与 JSON Schema API。自研仅在 `node-agent` 写 ~150 行薄桥接封装。 |
| **Browser 引擎层**<br>（`packages/browser-bridge`） | **90% 复用** | **`vercel-labs/agent-browser`**<br>（Apache-2.0，56k+★，Rust 原生核心 + TS API）<br>*可选补充 Skill*：`chrome-devtools-mcp` | 开箱具备真实 Chrome `--cdp`、多 `profiles`、`auth` 凭据库、A11y `@e1` 持久引用 + `--delta` 增量树差、`--observe` 自动报错捕获，以及带 **`ack` 背压与键鼠/触摸透传的 WS `stream` 实时接管**。自研仅做跨节点 WS 代理（端到端透传 `ack`）、单 Profile 多 Tab 租约与 SSO 探活告警。 |
| **OS 级沙箱防线**<br>（`packages/sandbox`） | **90% 复用** | **`@anthropic-ai/sandbox-runtime` (`srt`)**<br>（Apache-2.0，7.6k+★） | 零 Docker 实现 macOS `sandbox-exec` + Linux `bubblewrap` 的 Worktree 写锁定、凭据目录禁读与域名白名单网络限制（Windows Alpha 限非 Session 0 交互会话，详见 `02` 篇平台矩阵）。 |
| **IM 渠道接入层**<br>（`packages/channel-*`） | **范式+SDK 复用** | 借鉴 `openclaw`（MIT）接口契约；底层采用：<br>• 飞书：`@larksuiteoapi/node-sdk`（官方原生 WSClient + Card 2.0）<br>• Telegram：`grammY`（MIT，TS 最强 Telegram 框架） | 不把庞大的 OpenClaw 整体塞进核里引入包袱，而是以极简 `ChannelAdapter` 接口包裹官方/头部成熟 SDK，每个渠道仅 ~200 行薄代码。 |
| **知识与技能规范**<br>（`packages/knowledge`） | **标准复用 + 轻自研** | 技能格式对齐开放标准 **`agentskills.io`**（`SKILL.md`）；检索采用 SQLite 原生 **FTS5 `trigram`** | 直接兼容 Claude Code / Codex / Antigravity / `agent-browser` 及社区海量现成 Skill；自研四层按需加载器与 `skill-distiller` 自沉淀提案流。 |
| **Hub 状态机与控制面**<br>（`packages/core-engine`、`apps/hub`、`apps/node-agent`） | **100% 核心自研** | 底座依赖：`Hono` + `Zod` + `better-sqlite3`（或 Node 22+ `node:sqlite`）+ `ws` | **系统真正不可替代的灵魂**：星型单权威 Hub、反向出站 WS、多泳道 Outbox + 重连对账、自动滚新、L2 凭据隔离受控工具网关、原生观测与 Cron 调度。 |
| **Worktree 与检查点**<br>（`packages/git-workspace`） | **100% 轻自研** | 直接封装原生 `git` + 平台 CoW 能力 | 代码量仅 ~250 行但涉及精细的临时 `GIT_INDEX_FILE` 隔离与原子回滚协议，自研最干净可控。 |
| **前端驾驶舱与轻壳**<br>（`apps/web`、`apps/desktop-tauri`） | **生态组件 + 自研** | `React` + `Vite` + `Tailwind` + `shadcn/ui` + `xterm.js` + `shiki`/Diff 组件 + **`Tauri v2`** | 一份前端代码两步走：先 Web PWA，后套 ~10~20MB Tauri v2 原生三端轻壳。 |

---

## 3. 专题评测：为什么选 `vercel-labs/agent-browser` 作为浏览器引擎核心？

针对“希望采用当前行业内体验最佳、Agent 操控最强浏览器方案”的要求，我们横向对比了 2026 年底主流的 4 个顶级开源浏览器引擎：

| 维度 | **`vercel-labs/agent-browser`**<br>（56k+★，Apache-2.0） | **`ChromeDevTools/chrome-devtools-mcp`**<br>（64k+★，Google 官方） | **`microsoft/playwright-mcp`**<br>（41k+★，微软官方） | **`browser-use/browser-use`**<br>（124k+★） |
| :--- | :--- | :--- | :--- | :--- |
| **核心定位** | **为 Coding Agent 打造的极速浏览器操作底座**（Rust CLI + Daemon + MCP + TS API） | **Chrome 深度调试器**（性能 Trace、Heap 快照、Lighthouse、完整网络包） | **通用跨内核驱动**（Chromium/Firefox/WebKit/Edge A11y 操作） | **自带 LLM Loop 的自主爬虫/隐身浏览器代理** |
| **Token 效率与操控精准度** | **行业最强**：A11y `@e1` 持久 Ref + **`snapshot --delta` 增量树差** + **`--observe` 操作后自动返回树变化与失败 HTTP/JS 报错** + `batch` 批处理 + `flow` 零 LLM 确定性回放 | 中等（偏重调试诊断数据，常规操作 Token 较高） | 良好（A11y 树操作，无自动增量树差与操作后自动聚合报错） | 偏高（自带视觉/DOM 自主推理循环，与外部 Coding Agent 双重推理浪费 Token） |
| **真实 Chrome 与多 Profile** | **原生支持**（`--cdp` / `--auto-connect` / `profiles` / `auth` 凭据库） | 支持连接已有 Chrome | 支持有限（偏干净临时 Context） | 支持（偏反爬隐身会话） |
| **实时人机接管（Screencast）** | **开箱即用**：内置 `agent-browser stream` WS 服务端（**最新帧优先 + `pacing: "ack"` 背压 + 键鼠与手机触摸透传**） | 无内置推流接管 | 无内置推流接管 | 需依赖云端或二次开发 |
| **安全护栏与跨平台** | 内置 `ActionPolicy`（`--confirm-actions`）、`AGENT_BROWSER_ALLOWED_DOMAINS` 域名白名单；**macOS / Linux / Windows 原生二进制全支持** | 全平台（Node） | 全平台（Node） | 全平台（Python） |
| **最终定位** | **主浏览器引擎（第一选择）** | **按需外挂 Skill/MCP**（仅在排查前端内存泄漏/性能火焰图/Lighthouse 时调用） | 仅需测试 Safari/WebKit 兼容性时按需补充 | 不适合作为 Coding Agent 的确定性手脚 |

> **结论**：在“Coding Agent 精准操作 + 极致省 Token + 真实 Chrome SSO 持久化 + 远程实时扫码人机接管 + 三端原生支持”这一综合场景下，**`vercel-labs/agent-browser` 是目前行业内的绝对最优解**；再通过 Skill 保留按需调用 `chrome-devtools-mcp` 的扩展口，即可同时兼得最强操控与最强深度调试。

---

## 4. 精准取舍清单：果断丢弃的 5 类重包袱

1. **重型 Electron IDE 桌面壳**：不自研代码编辑器、文件树与重型 Chromium 内壳（用 Web PWA + Tauri v2 替代）。
2. **耦合在核心的西方 SaaS 连接器**：不内置 Slack / Linear / Jira / Google，一切外部平台走 Channel Plugin 或 Skill。
3. **70+ 表多主对等联邦协议**：单主人/极小团队的多机矩阵，星型单权威 Hub 的一致性与维护成本完胜多主联邦。
4. **通用 iframe 应用商店与 Per-Workspace 云 VM 编排**：保持内核极简。
5. **在核心强耦合移动模拟器与系统级 GUI Computer Use**：垂直设备操控统一作为外部 Skill 按需挂载。

---

## 5. 架构决策记录（ADR-01 ~ ADR-08）

| 编号 | 决策项 | 最终结论 | 核心依据 |
| :--- | :--- | :--- | :--- |
| **ADR-01** | **主技术栈** | **TypeScript Monorepo（Node 22+）+ 成熟 Rust 外部二进制（`hc`、`agent-browser`）+ Tauri v2** | 控制面/ACP/Channel/Web 全生态在 TS 共享 Zod 强类型；高难度系统边界（PTY、Browser Core、桌面轻壳）直接复用顶级 Rust 开源成果，兼得开发效率与底层性能。 |
| **ADR-02** | **Provider 接入范式** | **ACP-First 统一适配 + 诚实能力声明** | 用 `@agentclientprotocol/sdk` 统一驱动 `agy acp`、`codex-acp`、`claude-agent-acp`，一次打通同步审批、effort、steering、rewind 与 MCP-over-ACP；绝不伪造底层不支持的权限或回滚能力。 |
| **ADR-03** | **安全模型** | **L0/L1/L2 双层纵深防御（协议审批 + 凭据留 Hub 受控工具 + OS 沙箱）** | 协议层审批保体验，凭据物理不进子进程 + `srt` OS 沙箱保底线；多人群聊非 Owner 消息硬限制为 L0 只读，杜绝 Prompt Injection 越权。 |
| **ADR-04** | **终端与命令执行边界** | **结构化对话走 ACP；交互式项目终端走 `herdr-core`；非交互式命令走原生 `host.exec`** | 彻底消除“无头 Agent 进程强切 TUI”的巨坑，同时通过 `hc` 获得跨三端崩溃自愈的持久化交互终端。 |
| **ADR-05** | **浏览器引擎** | **复用 `vercel-labs/agent-browser` + 薄代理层（端到端透传 `ack`）** | 90% 能力开箱即用，避免从零踩 Chrome CDP 僵死、A11y 漂移与 Screencast 积压的坑；按需通过 Skill 辅以 `chrome-devtools-mcp`。 |
| **ADR-06** | **知识与检索模型** | **四层模型（`SOUL` + `INVARIANTS ≤30条` + `agentskills.io` Skills + FTS5 `trigram`）** | 彻底告别臃肿 `MEMORY.md`；将 FTS5 分词器从 `unicode61` 升级为 `trigram`，零外部依赖解决中文与代码符号混合检索失效问题。 |
| **ADR-07** | **跨平台策略** | **macOS / Windows / Linux 三端一等公民，平台能力显式抽象与诚实上报** | 所有 OS 差异（IPC、进程树强杀、CoW、沙箱、服务托管）隔离在 `platform/`；Windows 显式处理 ConPTY、Job Object、`longpaths` 及非 Session 0 启动约束。 |
| **ADR-08** | **双场景部署隔离** | **同码异构，Profile 级物理隔离（`work` vs `home`）+ 单机 `All-in-One` 模式** | 公司与个人实例严禁共享数据库、凭据或中继；个人单机支持 Hub 与 Node Agent 同进程零配置一键拉起。 |
