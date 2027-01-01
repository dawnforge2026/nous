> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 立项与早期架构基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../../README.md) 与 [`AGENTS.md`](../../AGENTS.md)。

# 04 · 可插拔渠道层、四层知识自进化、Browser Engine（`agent-browser`）与多端客户端

本篇定义系统的四大差异化核心子系统（v2）：**OpenClaw 风格可插拔 Channel Gateway**、**防熵增四层知识自进化体系**、**基于 `vercel-labs/agent-browser` 的一等公民浏览器引擎**，以及 **CLI（含 `doctor` 版本锁）+ Web PWA / Tauri v2 多形态客户端**。

---

## 1. OpenClaw 风格可插拔 Channel 架构（`packages/channel-sdk`）

### 1.1 核心设计原则
- **核心引擎零平台感知**：Hub 仅处理标准 `InboundEnvelope` 与 `OutboundResponse`，核心代码中绝不出现 `if (platform === 'feishu')`。
- **能力协商与优雅降级**：每个 Channel 显式声明 `ChannelCapabilities`，核心层自动决定原地流式刷新、代码块感知无损分卡，或将交互按钮降级为文本确认指令。
- **附件走 Artifact ID，不塞大 Base64**：入站图片/文件由 Channel 插件第一时间上传至 Hub 的 HTTP Artifact Store，信封中仅传 `artifactId`；出站图片由插件按 `artifactId` 拉取转发。
- **硬性 `isOwner` 安全门禁**：入站消息必须由渠道适配器准确识别 `sender.isOwner`；群聊内非 Owner 成员消息在 Hub 内核层默认锁死为 `L0` 只读上下文或直接忽略，绝不可越权触发任何代码修改、工具调用或知识沉淀。

### 1.2 标准插件接口契约（TypeScript）

```ts
export interface ChannelCapabilities {
  streamingEdit: boolean;       // 是否支持原地编辑消息实现流式打字
  richCards: boolean;           // 是否支持结构化卡片
  interactiveButtons: boolean;  // 是否支持按钮回调（用于 L2 审批 / 提案晋升）
  threads: boolean;             // 是否支持话题/线程回复
  attachments: boolean;         // 是否支持图片/文件双向传输
  recall: boolean;              // 是否支持撤回已发消息
  maxMessageBytes: number;      // 单条消息字节上限（核心自动做代码块感知无损分片）
}

export interface InboundEnvelope {
  channelId: string;            // 'feishu' | 'telegram' | 'web' | 'webhook'
  idempotencyKey: string;       // 平台原生 message_id，用于 mutation_receipts 严格去重
  conversationKey: string;      // 平台会话/群/私聊标识
  threadKey?: string;           // 话题或引用根标识
  sender: { id: string; name: string; isOwner: boolean };
  text: string;
  attachments: Array<{ kind: 'image' | 'file' | 'video'; artifactId: string; mime: string; filename?: string }>;
  quotedMessage?: { id: string; senderName?: string; text: string };
  actionCallback?: { actionId: string; payload: Record<string, unknown> };
  timestamp: number;
}

export interface OutboundResponse {
  conversationKey: string;
  threadKey?: string;
  markdown: string;
  artifactIds?: string[];
  actions?: Array<{ id: string; label: string; style?: 'primary' | 'danger' | 'default'; payload: Record<string, unknown> }>;
  editMessageId?: string;
}

export interface ChannelAdapter {
  readonly id: string;
  readonly capabilities: ChannelCapabilities;
  start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  send(res: OutboundResponse): Promise<{ externalMessageId: string }>;
  recall?(externalMessageId: string): Promise<void>;
}
```

### 1.3 首批内置渠道插件（直接基于官方/头部 SDK 构建薄封装）
1. **`packages/channel-feishu`（工作主力，基于 `@larksuiteoapi/node-sdk`）**：
   - 复用官方 SDK 内置的 `WSClient` 出站 WebSocket 长连接（零公网暴露、零内网穿透）；
   - 原生支持 Card 2.0 交互卡片（按钮栏使用自适应多行排布防截断）、合并转发展开、图文微防抖与 **代码块感知无损分卡器**；
   - 外发代发类能力作为 Hub 受控 L2 工具挂载（凭据绝不进 Agent 子进程），大群/外部群强制二次确认且保留 2 分钟撤回窗口。
2. **`packages/channel-telegram`（个人/家用主力，基于 `grammY`）**：
   - 复用 `grammY` 成熟的 Long Polling（家庭无公网 IP 即开即用）、Webhook、限流插件（`@grammyjs/auto-retry` / `transformer-throttler`）；
   - 原生映射 Telegram Forum Topics 到独立 Session、Inline Keyboard 到 L2 审批按钮、流式 `editMessageText` 与 MarkdownV2 容错转义。
3. **`channel-web`（内建驾驶舱）** & **`channel-webhook`**：前者支持全满血体验，后者承接 GitHub / GitLab / CI / 监控告警入站。

---

## 2. 四层极简知识模型与防自毁自进化闭环（`packages/knowledge`）

彻底摒弃极易膨胀腐烂的传统 `MEMORY.md`，确立**按访问频率与 Token 成本严格分层**的四层架构，并将整个知识目录托管在**独立于业务代码仓的专用 Git 仓库**中（且受 OS 沙箱保护，Agent 无权绕过审批直接修改）：

| 层级 | 存储载体与格式标准 | 加载策略 | 职责与强约束边界 |
| :--- | :--- | :--- | :--- |
| **L1 · 灵魂层** | `SOUL.md`（~1 KB） | 每轮必载 | 定义 Bot 身份、职责边界、协作分工与行为红线。 |
| **L2 · 铁律层** | `INVARIANTS.md`（**硬上限 ≤ 30 条 / ≤ 2 KB**） | 每轮必载 | 仅存“Agent 不知道踩过坑就不会去搜”的 1% 隐式防呆铁律；每条强制带 `verified_at`；**超过 30 条或 2 KB 时审批校验器直接拒收，强制先淘汰旧条目再新增**，防止退化为新流水账。 |
| **L3 · 技能层（主战场）** | `skills/<name>/SKILL.md` + 配套脚本（**对齐 `agentskills.io` 开放标准**） | **按需渐进加载（0 常驻开销）** | 沉淀全部可复用工作流、SOP、排障配方与领域脚本；平时仅暴露一句话索引，命中时按需读入正文。完全兼容 Claude Code / Codex / Antigravity / `agent-browser` 生态技能。 |
| **L4 · 情景层** | `session_fts`（SQLite **FTS5 `trigram`** + 2 字词回退） | **按需工具检索（0 常驻开销）** | 历史所有 Session 对话与交付结论自动建中英代码混合全文索引（后期可平滑叠加 `sqlite-vec` 本地向量混合检索）。 |

### Agent 自沉淀（Meta-Evolution）安全闭环
1. **摩擦捕获**：任务收尾（或连续报错后最终解决）时，Agent 产出精简 `## Friction`（`症状 → 根因 → 确定性解法`）。
2. **后台蒸馏（`skill-distiller`）**：Hub 异步分析摩擦记录与高频重复动作，向 `skill_drafts` 写入三类提案：新建/更新 `SKILL.md`、增删 `INVARIANTS.md`（自动做旧条目冲突与 30 条上限预检）、新 `bot_blueprint`。
3. **人在回路审批落盘**：提案推送至 Web 或飞书/Telegram 卡片，主人点 **「批准合入」** 后由 **Hub 侧受控写入**知识库独立 Git 仓并自动生成 Commit（支持一键 `git revert` 回滚）。

---

## 3. 基于 `vercel-labs/agent-browser` 的一等公民 Browser Engine

为兼顾**行业最强 Agent 操控精度、最低 Token 消耗、三端原生兼容（macOS / Windows / Linux）与丝滑的远程实时扫码接管**，v2 不再从零手写 CDP 底层与 A11y 解析器，而是将 **`vercel-labs/agent-browser`（Apache-2.0，Rust 原生核心 + TS API）** 作为一等公民底座集成到 `packages/node-runtimes` 中：

```text
Web / Tauri / Mobile 驾驶舱 (<canvas> + 键鼠/IME/触摸/粘贴栏)
        │  WS (仅透传帧与最终前端生成的真 ack!)
        ▼
Hub Gateway (鉴权 + 跨节点路由 + 并发 Tab 租约调度)
        │  Node 反向加密 WS（流媒体独立背压轨）
        ▼
Node Agent (packages/node-runtimes/browser-bridge)
  ├── 1 Profile = 1 托管 Chrome 实例 + 多 Tab 租约池 (防止 SingletonLock 冲突)
  ├── SSO Cookie 健康探活 & 过期前主动推送提醒
  ├── 本地 WS Client (无 Origin 头) 直连本机 agent-browser stream (127.0.0.1:<port>)
  └── 包装执行: vercel-labs/agent-browser (Rust Native Binary, macOS/Win/Linux)
        ├── 真实 Chrome --cdp / --auto-connect & 多持久 profiles / auth 凭据库
        ├── A11y Tree (@e1 持久 Ref) + snapshot --delta + --observe (自动聚合并上报失败 HTTP & JS Error)
        ├── ActionPolicy (--confirm-actions) + AGENT_BROWSER_ALLOWED_DOMAINS 域名白名单
        └── 原生 stream 服务 (JPEG 最新帧优先 + pacing:"ack" + input_mouse/keyboard/touch)
```

### 我们需要在 `agent-browser` 之上补齐的 5 项高价值薄胶水
1. **单 Profile 多 Tab 租约池（解决并发冲突）**：Chrome 单个 `--user-data-dir` 存在独占文件锁（`SingletonLock`）。当多个并发 Bot 同时需要已登录 `work-sso` Profile 时，`browser-bridge` 自动复用同一个已启动的托管 Chrome 实例，为每个 Session 分配并锁定独立 Tab（Tab Lease），任务结束自动释放 Tab 而不关闭宿主浏览器。
2. **端到端真 `ack` 透传（防止远程接管帧积压）**：
   - `agent-browser stream` 强制校验浏览器的同源 loopback `Origin/Host`，而 Node Agent 作为服务端 WS Client 直连 `127.0.0.1:<port>/?pacing=ack&maxFps=15` 天然免受跨域限制且不暴露端口；
   - **严格遵守官方背压原则**：`{ type: "ack", seq }` 必须由最终 Web 前端把 JPEG 画到 `<canvas>` 后发出，经 `Web → Hub → Node → agent-browser` 端到端透传，**严禁在 Hub 或 Node 层提前代发假 Ack**；同时前端鼠标坐标按帧内 `metadata.deviceWidth` / `deviceHeight` 精确缩放。
3. **中文输入法（IME）与验证码粘贴体验打磨**：
   - 前端 `<canvas>` 接管区额外挂载隐藏输入框捕获中文 IME `compositionend`，通过文本注入接口透传中文字符（绕开纯 `keyDown/keyUp` 无法输中文的通病）；
   - 提供显式「一键发送剪贴板文本」按钮，方便在手机或桌面浏览器里瞬间填入远程密码与短信验证码。
4. **SSO 探活与主动唤醒**：定时对 `work-sso` 等核心 Profile 做轻量无害探活，检测到登录态即将过期时主动在飞书/Telegram 推一张「点我接管浏览器续签」卡片。
5. **深度调试按需外挂 `chrome-devtools-mcp`**：常规交互/验收 100% 走 `agent-browser`（最快最省 Token）；仅当排查复杂前端内存泄漏、性能火焰图或 Lighthouse 审计时，通过独立 Skill 按需挂载 Google 官方 `chrome-devtools-mcp` 连入同一 Chrome CDP 端口。

---

## 4. 一等公民 CLI（含 `doctor` 版本锁）与 Web PWA → Tauri v2 轻壳

### 4.1 一等公民纯 CLI（`apps/cli`）
- **100% 能力覆盖 + `--json` 机器可读输出**：涵盖会话、跨机派单、热切模型、Worktree/检查点回滚、`host.exec`、`hc` 终端管理、`agent-browser` 操控、Bot/Skill 与审批管理。
- **版本强绑定自省手册**：内置 `agentos skills get` 与 `agentos schema`，直接输出与当前二进制 100% 匹配的指令规范，消除 Agent 读过期文档产生幻觉。
- **`agentos doctor` 与外部二进制版本锁（`binary-manifest.json`）**：
  - 由于多机节点依赖 `herdr-core` (`hc`)、`agent-browser`、`codex-acp`、`claude-agent-acp`、`srt` 等成熟开源二进制，仓库根目录维护 `binary-manifest.json` 锁定各平台精确版本与 SHA256；
  - `agentos doctor` 一键检查当前节点（macOS / Windows / Linux）所有依赖版本、权限状态、沙箱可用性与 Chrome 路径，`agentos doctor --sync` 一键拉齐多机版本，杜绝“Mac 和 Linux 行为飘移”。

### 4.2 一份前端代码两步走（Web PWA → Tauri v2 三端轻壳）
前端统一采用 **React + TypeScript + Vite + Tailwind + `shadcn/ui` + `xterm.js` + `shiki`/Diff 视图**，包含 5 大视图：
1. **Sessions 实时对话台**：流式 Markdown + 工具调用折叠时间轴 + 一键热切模型/档位 + L2 审批条 + **内联沙箱 HTML 视觉卡片（Inline Visuals）**；
   - **Inline Visuals 强制安全规范**：渲染卡片的 `<iframe>` **仅允许 `sandbox="allow-scripts"`（严禁同时添加 `allow-same-origin`！）**，并强制附加严格 CSP（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:`），彻底隔离父页面 Hub 凭据与外网外泄通道。
2. **Turn Diff & 时光机**：基于 Hidden Git Refs 按轮对比 Diff、一键 `Edit from here`（自动协调对话与工作区原子回滚）。
3. **Live Terminal**：经 Hub/Node 挂载到各节点 `herdr-core` 的多标签 `xterm.js`，支持随时手动接管项目构建与调试终端。
4. **Browser Takeover 视图**：多 Profile 状态管理 + `agent-browser stream` 实时远程接管画布（带 FPS/延迟指示、中文输入与一键粘贴栏）。
5. **Observatory & Knowledge 视图**：直读 Hub SQLite 事件表的实时耗时分解、Token/缓存命中率、多机节点能力与心跳矩阵、`skill_drafts` 一键审批晋升队列。

- **阶段一（Web PWA）**：直接通过浏览器或手机主屏幕使用，零安装打包摩擦；
- **阶段二（`apps/desktop-tauri`，Tauri v2 ~10~20 MB 三端轻壳）**：零重写包裹同一套 `apps/web`，原生支持 **macOS（`.app`）/ Windows（WebView2）/ Linux（AppImage/deb）**，一次性拿回不抢 `Cmd/Ctrl+W/T/R` 热键、全局唤起、菜单栏/托盘状态灯、拖拽文件获取真实本地绝对路径与稳定系统权限身份。
