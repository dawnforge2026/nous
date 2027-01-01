> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 立项与早期架构基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../../README.md) 与 [`AGENTS.md`](../../AGENTS.md)。

# 05 · 瘦身后的 4~6 周务实落地路线图、三端部署规范与启动清单

由于 v2 将 **Provider 协议层（ACP）**、**PTY 保活层（`herdr-core`）**、**浏览器引擎（`vercel-labs/agent-browser`）**、**OS 沙箱（`srt`）** 与 **IM 底层 SDK（飞书官方 SDK / `grammY`）** 全面复用了成熟的 Apache-2.0/MIT 开源项目，原本需要 12~16 周的巨型工程被大幅收敛。

本篇给出**每阶段都能独立产出可验收价值的 4~6 周务实推进节奏**，以及交付给云端 Agent 的硬性编码与安全红线。

---

## 1. 实施节奏总览（4~6 周，先打深再扩宽）

```text
Phase 0 (1~2天)  →  Phase 1 (1.5周)       →  Phase 2 (1~1.5周)     →  Phase 3 (1~1.5周)     →  Phase 4 (1周)
技术风险探针         单主力 ACP + Hub/Node     单主力 IM 渠道 +         Web PWA 驾驶舱 +       次渠道补齐 +
打穿 ACP 审批 /      多泳道 Outbox & 对账      四层知识(trigram) +      agent-browser 接管 +   Tauri v2 三端轻壳 +
hc / stream / 3OS   隔离索引 Git Ref + CLI    L2 凭据隔离受控工具       原生观测看板            三端双实例部署模板
```

---

## 2. 分阶段详细拆解与验收标准（DoD）

### Phase 0 · 跨平台技术风险探针（1~2 天，先验后建）
**目标**：在写业务框架代码前，用最小 PoC 脚本把底层所有外部依赖与协议边界一次性验证透彻。
- **探针 1（ACP 统一驱动与 L2 同步审批实测）**：
  - 用 `@agentclientprotocol/sdk` 分别拉起 `agy acp`、`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`；
  - **一票否决必测项**：实测三者是否均能可靠触发 **`session/request_permission` 同步挂起拦截**（批准才执行、拒绝真拦截）、流式输出、Token 用量、`steering`、`session/rewind` 以及 **MCP-over-ACP** 注入；实录各家的真实 `ProviderCapabilities` 矩阵。
- **探针 2（`herdr-core` 与三端进程树强杀）**：
  - 验证 Node 22 在 macOS / Linux / Windows 上调用本机 `hc` 创建持久终端、重启控制脚本后终端不断连；
  - 验证 `platform/process-tree.ts` 强杀带孙子进程的命令无孤儿残留（Unix 负 PGID / Windows Job Object 或 `taskkill /T /F`）。
- **探针 3（`agent-browser stream` 跨跳 `ack` 透传）**：
  - 验证 `agent-browser` 启动真实 Chrome、执行 `snapshot --delta` 与 `--observe` 报错抓取，并经服务端 WS 转发 `stream` 到简易网页 `<canvas>`，验证端到端真 `ack` 透传、鼠标点击缩放及中文 `insertText` 延迟表现。
- **探针 4（`srt` OS 沙箱能力边界）**：
  - 在 macOS（Seatbelt）/ Linux（Bubblewrap）验证锁定 Worktree 写权限与禁读 `~/.ssh`；在 Windows 记录 `srt` Alpha 行为并确认降级上报路径。
- **DoD**：输出 `docs/phase0-spike-report.md`，锁定 `binary-manifest.json` 初始版本与 `packages/protocol` 最终 Schema。

---

### Phase 1 · 极简坚固内核：Hub + Node Agent + 单主力 ACP + Hidden Git Ref + CLI（1.5 周）
**目标**：先打深不贪宽——跑通单机（`All-in-One`）与跨机（Linux Hub + macOS/Windows Node）的纯命令行生产级闭环。
- **交付模块**：
  - `packages/protocol`：完整 Zod Schemas（WS RPC、优先级帧封装、Artifact 签名、Canonical Events、Capabilities、Policy）；
  - `packages/core-engine`：SQLite WAL 12 表初始化、`EventSink` 原子事务、**四泳道 `Outbox`（`control`/`turn`/`checkpoint`/`channel`）**、**节点重连 `active_runs[]` 状态对账**、`mutation_receipts` 幂等、`generation` 围栏、窗口占比滚新引擎、防递归深度与根预算熔断；
  - `packages/provider-acp`：通用 ACP Client 适配（先打通 1~2 个主力 ACP 后端 + 跨 Provider 摘要热切框架）；
  - `packages/git-workspace`：三端 Worktree（macOS APFS CoW / Linux reflink / Windows `longpaths`）+ **隔离临时 `GIT_INDEX_FILE` Hidden Ref 检查点** + 顺序屏障 + 原子回滚降级；
  - `packages/node-runtimes`：`herdr-core` 薄桥接、`host.exec`、三端进程树强杀、`srt` 沙箱封装；
  - `apps/hub` + `apps/node-agent`（Ed25519 认证 TLS 反向 WS + HTTP Artifact Store）+ `apps/cli`（`--json`、`agentos doctor`、`cli skills get`）。
- **DoD 验收**：
  1. 从 A 机 CLI 一条命令在 B 机（跨 macOS/Linux/Windows 任意组合）创建隔离新会话、流式输出、中途热切模型、点击取消秒级杀净远端进程树且无迟到回写污染；
  2. 人工 `kill -9` 重启 Hub 或断网重连后，在途 `run_id` 精确完成对账（**绝不双开重复写同一 Worktree**），`herdr-core` 中托管的项目服务进程零中断；
  3. 每轮代码改动自动写 Hidden Git Ref，完整包含新建文件且**零污染用户暂存区**，支持一键 `Edit from here` 原子回滚；
  4. 核心引擎与状态机单测/集成测试覆盖率 ≥ 80%，CI 覆盖 Linux + macOS + Windows 三端跑通核心测试。

---

### Phase 2 · 主力 IM 渠道 + 四层知识（中文 `trigram`）+ L2 纵深安全闭环（1~1.5 周）
**目标**：先通过 `channel-sdk` 打通 **1 个最高频主力渠道（飞书或 Telegram）**，把多 Bot 协作、知识自沉淀与双层 L2 安全真正跑进日常工作流。
- **交付模块**：
  - `packages/channel-sdk`（含 `isOwner` 硬门禁、Artifact 附件转换、代码块感知分片器、离线契约测试套件）；
  - 首发主力渠道（`channel-feishu` 基于 `@larksuiteoapi/node-sdk` 或 `channel-telegram` 基于 `grammY`）+ `channel-webhook` + Hub Cron；
  - `packages/knowledge`：`SOUL.md`、`INVARIANTS.md`（≤30 条/2KB 强校验）、`agentskills.io` 渐进技能加载、`session_fts`（`trigram` 中文+代码混合检索）、独立知识 Git 仓与 `skill-distiller` 提案流；
  - **L2 双层防线落地**：ACP 同步审批卡片 + **Hub 侧凭据隔离受控 MCP 工具（经 MCP-over-ACP 注入）** + OS 沙箱护栏。
- **DoD 验收**：
  1. 在主力 IM 渠道稳定跑通多话题隔离、图片经 Artifact Store 跨机传给远端节点、重发同一 `message_id` 100% 幂等拦截；
  2. 验证群聊非 Owner 发言被硬锁在 L0，验证 Agent 子进程 `env` 中零敏感凭据且 L2 高危动作必须点卡片确认方可执行；
  3. 实测中文关键词（2 字/3 字/长词）与代码标识符经 `session_fts` 准确召回；
  4. 任务结束后自动生成 1 条 `skill_draft`，经卡片点击批准后自动落盘并生成独立知识仓 Commit。

---

### Phase 3 · Web PWA 驾驶舱 + `agent-browser` 远程接管 + 原生观测看板（1~1.5 周）
**目标**：补齐可视化操作台、浏览器远程人机扫码接管与零爬虫原生观测。
- **交付模块**：
  - `packages/node-runtimes/browser-bridge`：封装 `vercel-labs/agent-browser`，实现 **1 Profile 多 Tab 租约池**、`stream` 跨机 WS 代理（端到端真 `ack` 透传）、SSO 探活告警；
  - `apps/web`（React + Vite + Tailwind + `shadcn/ui` + `xterm.js` + PWA 清单）：
    - Sessions 实时对话台（流式输出、模型热切、L2 审批条）；
    - Turn Diff & `Edit from here` 可视化时光机；
    - Live Terminal（挂载各节点 `herdr-core` 终端）；
    - Browser Takeover 视图（实时 `<canvas>` 接管 + 中文 IME `insertText` + 一键粘贴栏）；
    - Native Observatory 看板（直读 SQLite 事件表：耗时分解、Token/缓存率、三端节点能力矩阵、`skill_drafts` 审批队列）+ 30 天冷数据自动压实任务。
- **DoD 验收**：
  1. 在手机或桌面浏览器中实时操控远端节点（含 Linux 无头节点与 Windows/Mac 节点）上的 Chrome 完成登录/表单操作后交回 Agent，画面零积压卡顿、中文输入与粘贴正常；
  2. 观测看板完全直读 Hub 原生事件表，零外部爬虫，冷数据压缩任务单测通过。

---

### Phase 4 · 次渠道补齐 + Inline Visuals + Tauri v2 三端轻壳 + 双实例生产部署（1 周）
**目标**：补全第二个 IM 渠道、进阶视觉体验与三端标准化生产运维模板。
- **交付模块**：
  - 补齐第二个 IM 渠道插件（确认 `core-engine` 零改动即插即用）；
  - Web 对话台新增 **内联沙箱 HTML 视觉卡片**（严格 `iframe sandbox="allow-scripts"` 无 `allow-same-origin` + 零外网 CSP）；
  - `apps/desktop-tauri`：Tauri v2 轻壳（~10~20 MB），输出 macOS `.app/.dmg`、Windows MSI/NSIS、Linux AppImage/deb，补齐不抢热键、托盘状态灯、拖拽真实绝对路径；
  - **三端双实例标准化部署模板**（`Profile: work` & `Profile: home`）：
    - Linux：`systemd --user`（或专用非 root 系统服务）+ 健康探活；
    - macOS：`LaunchAgent`（交互登录域，确保 Keychain / Chrome / 权限稳定）；
    - Windows：**用户交互登录态计划任务（Task Scheduler Interactive Logon）**——**严禁将 `node-agent` 注册为非交互 Session 0 Windows Service**，以保证本地 Chrome、用户凭据管理器与 `srt`（如启用）正常工作。
- **DoD 验收**：
  1. macOS / Windows / Linux 三端桌面轻壳与 `agentos doctor --sync` 全部验证通过；
  2. `work` 与 `home` 双实例配置一键拉起，数据目录、凭据与网络 100% 物理隔离。

---

## 3. 给云端 Agent 的工程纪律与绝对红线

### 3.1 编码与架构纪律
1. **端到端强类型**：所有跨进程/跨网络消息（WS RPC、Channel Envelope、ACP 归一化事件、SQLite JSON 列）先在 `packages/protocol` 定义 Zod Schema，严禁 `any` 裸传。
2. **复用边界清晰**：不重写 `herdr-core`、`agent-browser`、`@agentclientprotocol/sdk`、`srt` 的内部能力；所有外部二进制均通过 `binary-manifest.json` 锁版本并由 `agentos doctor` 校验。
3. **跨平台隔离铁律**：核心包严禁直接写 `#[unix]` 式路径假设、`/` 拼接、裸 `child.kill()` 或假设 `/tmp`；全部 OS 差异收口至 `platform/` 模块并在 CI 覆盖三端。
4. **热流不写库，状态必对账**：严禁将高频 `text_delta` 逐片写入 SQLite；严禁对 `inflight` 的 `node.run_turn` 执行未经节点对账的无脑重试。
5. **契约测试先行**：`channel-sdk`、`provider-acp`、`git-workspace` 必须具备离线可跑的自动化契约测试套件。

### 3.2 绝对安全与合规红线（Non-Negotiables）
1. **绝不硬编码任何私有环境信息**：代码库严禁出现内网 IP、公司域名、个人邮箱、Token、Cookie、业务专有仓库名或内部系统 ID；一律通过外部配置与环境变量注入。
2. **敏感凭据物理不进 Agent 子进程**：IM Secret、Git 写 Token、外部系统写密钥仅存于 Hub 受控侧（`0600` 文件或系统钥匙串），绝不写入子进程 `env`、`session_events`、日志、`INVARIANTS.md` 或 `skill_drafts`。
3. **诚实能力声明与零绕过**：绝不为不支持真挂起的外部 CLI 伪造 L2 保护状态；绝不在自动化脚本中使用 `git push --force` 或 `--no-verify` 绕过安全检查；Inline Visuals 严禁放开 `allow-same-origin`。
4. **双实例 100% 物理隔离**：严禁设计任何跨“工作实例（`work`）”与“个人实例（`home`）”的共享数据库、共享中继或同步通道。
