> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 立项与早期架构基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../../README.md) 与 [`AGENTS.md`](../../AGENTS.md)。

# 03 · 核心引擎、数据模型、ACP 适配、RPC 协议与 L2 纵深安全

本篇为可直接指导编码的底层技术规范（v2），已全面合入工程 Review 中的 P0/P1/P2 修复项。

---

## 1. SQLite WAL 核心 Schema（12 张高内聚表）

保留单库 SQLite WAL 的极致简洁，重点修正了 v1 中的 **Outbox 泳道缺失、断连 `run_id` 缺失、中文 FTS5 分词失效、大对象附件表缺失以及防雪崩熔断字段**。

```sql
-- 1. 节点注册表（Linux / macOS / Windows 执行机）
CREATE TABLE nodes (
  id              TEXT PRIMARY KEY,          -- e.g. 'node-linux-hub', 'node-mac-dev', 'node-win-01'
  name            TEXT NOT NULL,
  platform        TEXT NOT NULL CHECK(platform IN ('linux', 'darwin', 'win32')),
  arch            TEXT NOT NULL,             -- 'x64' | 'arm64'
  public_key      TEXT NOT NULL,             -- Ed25519 公钥（每节点独立非对称认证）
  status          TEXT NOT NULL DEFAULT 'offline' CHECK(status IN ('online', 'offline', 'draining')),
  capabilities    TEXT NOT NULL DEFAULT '{}',-- JSON: { acp:[], herdrCore:bool, agentBrowser:bool, osSandbox:'seatbelt'|'bwrap'|'windows-alpha'|'none', cow:'apfs'|'reflink'|'none' }
  allowed_roots   TEXT NOT NULL DEFAULT '[]',-- JSON: 该节点允许操控的根目录白名单
  last_heartbeat  INTEGER NOT NULL,
  meta_json       TEXT NOT NULL DEFAULT '{}'
);

-- 2. 常驻 Bot 注册表（声明式角色配置）
CREATE TABLE bots (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL UNIQUE,
  default_node_id      TEXT NOT NULL REFERENCES nodes(id),
  default_provider     TEXT NOT NULL,           -- 'agy-acp' | 'codex-acp' | 'claude-acp' | 自定义 ACP id
  default_model        TEXT NOT NULL,
  default_effort       TEXT NOT NULL DEFAULT 'medium',
  permission_policy    TEXT NOT NULL DEFAULT 'L1' CHECK(permission_policy IN ('L0', 'L1', 'L2')),
  max_delegation_depth INTEGER NOT NULL DEFAULT 3,
  token_budget_per_root INTEGER NOT NULL DEFAULT 2000000, -- 单根任务 Token 熔断预算
  home_dir             TEXT NOT NULL,           -- SOUL.md / INVARIANTS.md 所在目录（与代码仓物理隔离）
  enabled_skills       TEXT NOT NULL DEFAULT '[]',
  config_json          TEXT NOT NULL DEFAULT '{}',
  updated_at           INTEGER NOT NULL
);

-- 3. 会话主表（父子血缘、熔断深度、窗口占比水位、热切模型、代际围栏）
CREATE TABLE sessions (
  id                      TEXT PRIMARY KEY,
  bot_id                  TEXT NOT NULL REFERENCES bots(id),
  node_id                 TEXT NOT NULL REFERENCES nodes(id),
  parent_session_id       TEXT,
  root_session_id         TEXT NOT NULL,        -- 顶层根会话（全树级联取消与预算熔断）
  delegation_depth        INTEGER NOT NULL DEFAULT 0,
  entity_key              TEXT,                 -- 外部业务实体绑定键（PR/需求/话题，防串台与循环调用）
  worktree_id             TEXT,
  provider                TEXT NOT NULL,
  model                   TEXT NOT NULL,
  effort                  TEXT NOT NULL,
  context_window_tokens   INTEGER NOT NULL DEFAULT 200000, -- 当前模型窗口上限（用于按占比触发滚新）
  last_turn_input_tokens  INTEGER NOT NULL DEFAULT 0,      -- 上一轮活跃上下文大小
  native_session_ref      TEXT,                 -- 底层 ACP session_id（回滚不支持时清空重建）
  generation              INTEGER NOT NULL DEFAULT 1,      -- 单调代际围栏
  status                  TEXT NOT NULL DEFAULT 'idle'
    CHECK(status IN ('idle', 'running', 'awaiting_approval', 'checkpointing', 'paused', 'interrupted_unknown', 'closed')),
  turn_count              INTEGER NOT NULL DEFAULT 0,
  step_count              INTEGER NOT NULL DEFAULT 0,
  total_input_tokens      INTEGER NOT NULL DEFAULT 0,
  total_cached_tokens     INTEGER NOT NULL DEFAULT 0,
  total_output_tokens     INTEGER NOT NULL DEFAULT 0,
  continuity_brief        TEXT,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
);
CREATE INDEX idx_sessions_root ON sessions(root_session_id);

-- 4. 追加式持久化事件日志（注意：高频逐字 text_delta / thinking_delta 不落此表！）
CREATE TABLE session_events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  turn_index      INTEGER NOT NULL,
  generation      INTEGER NOT NULL,
  kind            TEXT NOT NULL,             -- user_msg | assistant_final | thinking_summary | tool_call | tool_result | approval_req | approval_res | model_switch | checkpoint | usage | error | job_state
  payload_json    TEXT NOT NULL,
  duration_ms     INTEGER,
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_events_session_seq ON session_events(session_id, seq);
CREATE INDEX idx_events_created ON session_events(created_at);

-- 5. 多泳道事务型发件箱（按 lane 隔离并发，避免慢 IO 阻塞 cancel）
CREATE TABLE outbox_effects (
  id              TEXT PRIMARY KEY,
  lane            TEXT NOT NULL CHECK(lane IN ('control', 'turn', 'checkpoint', 'channel')),
  session_id      TEXT NOT NULL,
  run_id          TEXT,                      -- 用于 node.run_turn 幂等与重连对账
  generation      INTEGER NOT NULL,
  effect_type     TEXT NOT NULL,             -- 'node.run_turn' | 'node.cancel' | 'channel.send' | 'git.checkpoint'
  target          TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'inflight', 'done', 'retired', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_outbox_lane_status ON outbox_effects(lane, status, next_retry_at);

-- 6. 幂等回执账本（防止渠道重发或网络超时导致重复派单）
CREATE TABLE mutation_receipts (
  caller_id       TEXT NOT NULL,
  request_id      TEXT NOT NULL,
  method          TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  state           TEXT NOT NULL CHECK(state IN ('pending', 'completed')),
  receipt_json    TEXT,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (caller_id, request_id)
);

-- 7. 持久化长任务与活跃度心跳表
CREATE TABLE jobs (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL UNIQUE,
  session_id       TEXT NOT NULL REFERENCES sessions(id),
  parent_job_id    TEXT,
  node_id          TEXT NOT NULL,
  generation       INTEGER NOT NULL,
  state            TEXT NOT NULL CHECK(state IN ('queued', 'running', 'waiting_approval', 'checkpointing', 'succeeded', 'failed', 'cancelled', 'stalled', 'interrupted_unknown')),
  last_activity_at INTEGER NOT NULL,         -- 流式输出/工具事件实时刷新，按活跃度判僵而非墙钟超时
  error_text       TEXT,
  created_at       INTEGER NOT NULL,
  finished_at      INTEGER
);

-- 8. 隔离工作区记录
CREATE TABLE worktrees (
  id              TEXT PRIMARY KEY,
  node_id         TEXT NOT NULL,
  repo_path       TEXT NOT NULL,
  worktree_path   TEXT NOT NULL,
  branch          TEXT NOT NULL,
  base_ref        TEXT NOT NULL,
  cow_strategy    TEXT NOT NULL DEFAULT 'none' CHECK(cow_strategy IN ('apfs', 'reflink', 'none')),
  status          TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived', 'cleaned')),
  last_used_at    INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);

-- 9. 渠道会话绑定
CREATE TABLE channel_bindings (
  channel_id      TEXT NOT NULL,
  external_key    TEXT NOT NULL,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  meta_json       TEXT NOT NULL DEFAULT '{}',
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (channel_id, external_key)
);

-- 10. 二进制附件与截图对象元数据（实际文件存 Hub 本地 Blob 目录，经 HTTP 签名流式传输）
CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,
  session_id      TEXT,
  mime_type       TEXT NOT NULL,
  byte_size       INTEGER NOT NULL,
  sha256          TEXT NOT NULL,
  storage_path    TEXT NOT NULL,
  expires_at      INTEGER,                   -- 可选自动过期清理
  created_at      INTEGER NOT NULL
);

-- 11. Agent 自沉淀 Skill / Invariant / Bot 蓝图提案队列
CREATE TABLE skill_drafts (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
  source_session  TEXT NOT NULL,
  title           TEXT NOT NULL,
  content_md      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
  created_at      INTEGER NOT NULL,
  reviewed_at     INTEGER
);

-- 12. 历史情景全文检索虚拟表（trigram 分词器：零依赖同时支持中文任意≥3字子串、英文与代码符号！）
CREATE VIRTUAL TABLE session_fts USING fts5(
  session_id UNINDEXED,
  bot_id UNINDEXED,
  turn_index UNINDEXED,
  role,
  content,
  tokenize = 'trigram'
);
```

### 存储性能与冷数据压实铁律
1. **热流不逐片落 SQLite**：`text_delta` / `thinking_delta` 仅走内存 `EventBus` 实时推送给 Web / Channel（如需防长回合断电丢字，仅每 5 秒在内存缓存最新草稿）；仅在**工具调用边界与 Turn 结束**时将完整 `assistant_final` 写入 `session_events`，彻底杜绝 `SQLITE_BUSY` 写放大。
2. **中文两字词检索兜底**：`trigram` 原生完美支持 ≥3 字符的中文/英文/标识符检索；查询引擎对 1~2 字符短中文关键词自动退化为限范围 `LIKE` 查询。
3. **30 天冷数据自动归档**：每日低峰将超过 30 天的已关闭 Session 的冗长 `tool_result` 正文归档为 gzip JSONL，仅留摘要与 `session_fts` 索引，保持在线库常年处于百 MB 级。

---

## 2. 状态机不变式、多泳道 Outbox 与「断连对账」协议

1. **EventSink 单事务原子提交**：决策函数严格为纯函数 `(state, command) -> { events[], effects[], receipt }`，绝不执行网络或子进程 I/O；`EventSink` 在单次 SQLite WAL 事务中提交全部表变更，提交后再广播内存事件。
2. **四泳道并发隔离（`lane`）**：
   - `control`（最高优：`node.cancel` / `policy.resolve`）：独立高优 Worker，永不被慢任务阻塞；
   - `turn`（`node.run_turn`）与 `checkpoint`（`git.checkpoint`）：同 `session_id` 上严格串行（保证下一轮 Turn 永远排在上一轮 Checkpoint 落盘之后），不同 Session 间高并发；
   - `channel`（`channel.send`）：独立限流与指数退避重试，IM 平台抖动绝不影响内核状态推进。
3. **代际围栏（Generation Fencing）**：任何 `cancel`、`steer`、热切模型、回滚都会令 `sessions.generation + 1`；Hub 丢弃一切 `event.generation < session.generation` 的迟到回报。
4. **「唯证行动」断连/重启对账协议（禁止盲目重放有副作用的 Turn！）**：
   - Hub 重启或 Node WS 闪断重连时，Node 在 `node.register` 中必须上报当前本机仍存活的在途列表：
     `active_runs: Array<{ runId, sessionId, generation, lastEventSeq }>`；
   - Hub 逐条与数据库中 `status = 'inflight'` 的 `outbox_effects` / `jobs` 对账：
     - **Node 仍在运行该 `run_id`** → 立即重新挂接流式推送，零重复启动；
     - **Node 已无该 `run_id` 且未收到终态** → 将旧 `outbox_effects` 标记为 `retired`，将 Session/Job 标记为 `interrupted_unknown` 并通知主人决定是否续跑（**绝不自动盲目重放 `node.run_turn`，防止双 Agent 同时撕裂同一个 Worktree**）；
     - 仅纯幂等/无外部写破坏的 Effect（如 `node.cancel`、`channel.send`）允许自动重试。
5. **防递归死循环与防雪崩熔断**：
   - 跨 Bot 派单时强制校验：`child.delegation_depth <= bot.max_delegation_depth`（默认 3）；
   - 校验调用链上不得出现重复 `(bot_id, entity_key)` 循环调用；
   - 累计同 `root_session_id` 下所有子会话 Token，触达 `token_budget_per_root` 自动暂停并推卡片请求主人授权扩容。

---

## 3. ACP-First 统一 Provider 适配层（`packages/provider-acp`）

放弃 v1 中手写三套易碎 CLI 文本解析器的方案，全面转向 **ACP（Agent Client Protocol）一等公民架构**，直接复用官方 Apache-2.0 组件：
- 客户端 SDK：**`@agentclientprotocol/sdk`**
- 首批开箱即用的 ACP 后端：
  1. **`agy acp`**（原生 ACP）
  2. **`@agentclientprotocol/codex-acp`**（Apache-2.0，封装 Codex App Server，原生支持 `effort`、同步审批、`session/rewind`、`_session/steering`、Token 用量与 **MCP-over-ACP**）
  3. **`@agentclientprotocol/claude-agent-acp`**（Apache-2.0，封装官方 Claude Agent SDK，原生支持 `canUseTool` 审批回调、MCP 注入与会话恢复）
  4. **天然扩展**：任何符合 ACP 规范的 Agent（Gemini CLI、OpenCode、Kiro、Pi 等 40+ 工具）零代码即可通过配置接入。

```ts
export interface ProviderCapabilities {
  supportsSteer: boolean;             // 运行中转向注入
  supportsEffort: boolean;            // 思考档位切换
  supportsNativeResume: boolean;      // 原生 session resume
  supportsToolInterception: boolean;  // 【诚实能力位】是否真能同步挂起等待 L2 审批
  supportsNativeRollback: boolean;    // 【诚实能力位】是否支持原生 session/rewind 回退对话
  supportsMcpOverAcp: boolean;        // 是否支持通过既有 ACP 连接复用 Hub 受控 MCP 工具
}

export interface ProviderAdapter {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  startOrResume(opts: StartTurnOptions): Promise<ProviderTurnHandle>;
  steer?(handleId: string, text: string): Promise<void>;
  rewind?(sessionRef: string, turnCursor: string): Promise<void>;
  cancel(handleId: string): Promise<void>; // 走 platform/process-tree 原子强杀整棵进程树
}
```

### 同会话热切模型 / 跨 Provider 接力
- **同 Provider 换模型/思考档位**：通过 ACP `session/set_config_option`（或下轮 `startOrResume` 传新参数）原地切换，零上下文损失；
- **跨 Provider 热切（如 `agy` → `codex` / `claude`）**：Hub 从 `session_events` 抽取当前会话的 **Canonical 精华对话 + 最近工具调用摘要 + 当前 Worktree Git Diff 摘要**，作为新 Provider 的首轮上下文无缝接力，对上层渠道完全透明。

---

## 4. 明确边界：结构化对话（ACP） vs 持久终端（`herdr-core`） vs `host.exec`

v2 严格划清三类执行边界，彻底消除“强行在无头 JSON-RPC Agent 进程和交互式 TUI 之间热互切”的复杂泥潭：

1. **Agent 对话与编排**：一律走 **ACP Provider Adapter**（人类通过 Web/IM/CLI 的结构化对话 + `steer` + 审批卡片介入）。
2. **项目持久交互终端（Dev Server / 调试 Shell / 交互式构建）**：直接复用 **`herdr-core` (`hc`)**（Apache-2.0 纯 Rust Holder+Core，跨 macOS / Linux / Windows）。
   - `node-agent` 崩溃或热升级时，跑在 `hc` 里的服务与长编译进程**零中断**，且 `Holder` 保留 1 MB 缓冲用于重建画面；
   - 人类随时可在 Web/Tauri 的 `xterm.js` 中附着接管任意终端，敲完命令脱离后 Agent 继续通过 `hc read/send` 观察结果。
3. **非交互式远程命令（`host.exec`）**：`node-agent` 原生 `spawn` 执行（不经过 PTY，零 ANSI 污染与行宽截断），流式回传 `stdout`/`stderr`、精确退出码，取消时走 `platform/process-tree.ts` 跨平台强杀整棵进程树（Unix 负 PGID / Windows Job Object 或 `taskkill /T /F`）。

---

## 5. 上下文水位治理与自动接力引擎

以 **上下文窗口真实占比** 为主指标、**步数** 为辅助指标：
- **软预警**：`last_turn_input_tokens / context_window_tokens >= 0.65`（或 `step_count >= 180`）→ 在 UI/渠道展示水位条，并在系统提示末尾轻提醒“尽快完成当前原子子任务以便接力”；
- **硬滚新**：`>= 0.80`（或 `step_count >= 250`，或检测到新独立 `entity_key`）→ **严格等到当前完整 Turn 结束（含 Checkpoint 落盘）后**自动触发：
  1. 调 Fast Tier 模型压缩生成 ≤1,500 字结构化 **`Continuity Brief`**（目标、已完成 Commit/文件、未决风险与下一步）；
  2. 新建关联 `parent_session_id` 的新 Session 注入简报并无缝切换 `channel_bindings`。

---

## 6. Worktree 隔离与修正后的 Hidden Git Refs 检查点算法

### 6.1 三端 Worktree 策略（`packages/git-workspace`）
- **macOS**：探测 APFS 后使用 `cp -c` CoW 克隆（秒级、零额外磁盘拷贝）+ `git worktree` 绑定；
- **Linux**：探测 Btrfs/XFS 使用 `cp --reflink=auto`，否则回退标准 `git worktree add`；
- **Windows**：使用标准 `git worktree add`，自动设置 `git config core.longpaths true` 防路径超长失败；
- 支持 `.worktreeinclude` / 仓库初始化脚本 / Monorepo `sparse-checkout` 及结单自动清理回收。

### 6.2 隔离索引 Hidden Git Ref 快照（修正 v1 暂存区污染与漏拍 Bug）
严禁直接对仓库默认 `.git/index` 执行 `git write-tree` 或 `git add -A`！标准实现必须使用**临时隔离索引 `GIT_INDEX_FILE`**：

```bash
# 伪代码示意（实际在 TS 中用 os.tmpdir() 与 cross-platform execFile 实现，严禁 shell 拼接）
1. TMP_IDX = path.join(os.tmpdir(), `agentos-idx-${sessionId}-${turn}-${uuid}`)
2. 若当前 worktree 存在未跟踪的超大文件（单文件 > 10MB 且不在 .gitignore），写入临时 exclude 列表并记录 warning 事件，防止 .git/objects 爆涨
3. 将 HEAD（或现有 index）载入 TMP_IDX，仅在环境变量 { GIT_INDEX_FILE: TMP_IDX } 下执行：
   git add -A -- .     # 自动遵守 .gitignore，完整捕获新建未跟踪文件与工作区改动，且 100% 不碰用户真实暂存区！
4. TREE_OID = git write-tree (with GIT_INDEX_FILE=TMP_IDX)
5. 若 TREE_OID 与上一轮快照相同则跳过（零冗余对象）；否则：
   COMMIT_OID = git commit-tree TREE_OID [-p PREV_CHECKPOINT_OID] -m "agentos turn <n>"
   git update-ref refs/agentos/checkpoints/<session_id>/turn/<n> COMMIT_OID
6. finally: 删除 TMP_IDX
```

### 6.3 原子回滚铁律（`Edit from here` 杜绝状态撕裂）
- **顺序屏障**：Turn 结束后 Session 处于 `checkpointing` 状态，后续 `run_turn` / `steer` / `restore` 自动排队在快照落盘之后；
- **对话 + 文件一致回退**：执行 `Edit from here(turn N)` 时：
  1. 若当前 Provider `capabilities.supportsNativeRollback === true`（如 `codex-acp` 的 `session/rewind`），先执行对话回退，成功后再恢复工作区文件到 `turn N` 的 Hidden Ref；
  2. 若底层 Provider 不支持原生回退，**强制清空 `sessions.native_session_ref`**，在恢复文件到 `turn N` 的同时，利用 `session_events` 中 `turn <= N` 的 Canonical 摘要在下轮重建全新底层会话，**绝不允许出现“磁盘回到 Turn 3、Agent 脑子还在 Turn 8”的脑裂状态**；
- 过期 Checkpoint Ref 随 Worktree 清理或超过 30 天定期 `update-ref -d` 配合后台低峰 `git gc --auto` 回收。

---

## 7. `Hub ↔ Node Agent` 双向安全协议、Artifact 传输与背压

1. **认证与加密**：
   - 默认全链路 **TLS（`wss://` + `https://`）**（内网可使用自签 CA 证书，严禁明文传输执行指令）；
   - 废弃单静态共享密码，改用 **每节点独立 Ed25519 密钥对（Challenge-Response 签名握手）** + Hub 侧配置每节点 `allowed_roots`（工作目录白名单）与能力授权。
2. **双通道数据分离（避免大文件与刷屏饿死心跳）**：
   - **WS 优先级队列**：
     - **高优控制轨**（永不排队、永不丢弃）：`node.heartbeat`、`policy.approval_*`、`session.cancel`、`session.steer`、`node.register`；
     - **常规事件轨**（有序）：`session.event`、`worktree.*`、`host.exec`；
     - **流媒体/终端轨**（有界背压）：`pty.output`（满载合并/降频）、`browser.screencast`（严格由最终前端 `ack` 驱动背压，绝不中转层堆帧）。
   - **HTTP Artifact Store**：所有图片、日志包、PDF、截图一律走 Hub 的短期 HMAC 签名 HTTP 端点流式上传/下载，WS JSON 帧中**只传 `artifact_id` 与元数据**（严禁把 MB 级 Base64 塞进 WS 控制通道）。

---

## 8. 引擎级 L0 / L1 / L2 双层纵深安全防御架构

本系统绝不把安全寄托在 Prompt 里的“请不要干坏事”，也不把身家性命单押在 CLI 协议层字符串匹配上，而是建立 **「物理拆权 + OS 沙箱 + 协议审批」双层纵深防线**：

### 8.1 三级权限定义
- **L0（只读观测）**：读代码、搜索、查询状态、检索 FTS5 → 自动放行；**群聊中非 Owner（`isOwner === false`）消息硬锁定在 L0（或默认忽略），绝不可越权触发 L1/L2**。
- **L1（受控本地写入）**：在当前隔离 Worktree 内读写代码、跑本地测试、写 `skill_drafts` 提案 → 按 Bot 策略自动放行并全量审计。
- **L2（高危 / 外部副作用）**：`git push` / `git reset --hard` / 跨出 Worktree 写文件 / 修改系统或 Bot 配置 / 对外发送飞书或 Telegram 消息 / 修改生产或外部系统资源 → **强制人工交互审批**。

### 8.2 双层防线如何协同工作（彻底堵死绕过漏洞）

| 防线层级 | 实现机制 | 防什么？ | 跨平台支持 |
| :--- | :--- | :--- | :--- |
| **第一层（体验层）：ACP 同步审批拦截** | 利用 ACP `session/request_permission` 回调，命中 L2 规则时挂起工具执行，经 Hub 向活跃渠道推交互审批卡（允许一次 / 本会话允许 / 拒绝）。 | 拦住常规流程中模型发起的高危本地命令，提供丝滑的飞书/Telegram/Web 一键放行体验。 | macOS / Linux / Windows 全支持（依赖能力位诚实声明 `supportsToolInterception`） |
| **第二层 A（物理防线）：凭据留 Hub + 受控工具（Split-Authority）** | 启动 Agent 子进程时**彻底清空所有敏感凭据环境变量**（飞书 Secret、GitHub Token、企业 API Key、生产密码**只存 Hub**）。所有外发与外部系统写操作封装为 **Hub 受控 MCP 工具（经 MCP-over-ACP 注入）**。 | 即使模型被 Prompt Injection 诱导或试图在 Bash 里 `curl` / 写 Python 绕过字符串规则，**子进程手里根本没有钥匙**，唯一通道必经 Hub 的 L2 审批卡！ | **macOS / Linux / Windows 100% 物理级强制生效** |
| **第二层 B（内核防线）：OS 级轻量沙箱（`@anthropic-ai/sandbox-runtime`）** | 零 Docker 限制子进程文件系统写权限**锁死在当前 Worktree 目录内**、禁读 `~/.ssh` / 凭据库、限制出站网络域名白名单。 | 拦住 `rm -rf ~`、越界篡改 `SOUL.md` / `~/.bashrc` 或私自外传代码。 | macOS（Seatbelt 成熟）、Linux（Bubblewrap 成熟）、Windows（Alpha，仅限交互登录会话，非 Session 0；未启用时节点显式上报 `osSandbox: 'none'` 并在 UI 提示） |
