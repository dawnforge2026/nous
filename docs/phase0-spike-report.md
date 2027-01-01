> [!NOTE]
> **历史基线文档（Historical Phase-0 Baseline）**：本文档记录项目 Phase-0 技术探针实测基线，部分数据库 Schema 版本、权限模型与 CLI 命名已演进。当前最新规范与实现请参见 [`README.md`](../README.md) 与 [`AGENTS.md`](../AGENTS.md)。

# Phase 0 技术风险探针实测报告（Spike Report）

> **测试时间**：2026-12-22  
> **测试环境**：Ubuntu 24.04 Linux x86_64 · Node `v22.23.5` · pnpm `12.21.0` · Git `2.56.1` · Google Chrome（`/usr/bin/google-chrome`）· `bubblewrap 0.9.0`  
> **复现命令**：`pnpm run spike:all`（源码位于 [`spikes/src/`](../spikes/src/)）

---

## 1. 总览结论：全部 4 项探针 100% 实测通过

| 探针 | 验证目标 | 实测组件与版本 | 结果 | 关键量化结论 |
| :--- | :--- | :--- | :---: | :--- |
| **Spike 1** | ACP 协议握手 + 同步 L2 审批挂起 + 取消语义 | `@agentclientprotocol/sdk@2.15.0`<br>`@agentclientprotocol/codex-acp@2.16.1`<br>`@agentclientprotocol/claude-agent-acp@0.119.0` | **PASS** | `codex-acp` 与 `claude-agent-acp` 均原生声明 **`mcpCapabilities.acp: true`** 与 **`_meta.steering.supported: true`**；L2 同步审批成功挂起等待（~200ms）并精确区分放行/拒绝；`session/cancel` 准确返回 `cancelled` |
| **Spike 2** | 独立 PTY 保活、Core 重启存活、OSC 7501、无孤儿强杀 | `herdr-core@0.1.23` (`hc`)<br>自研 `killProcessTree` | **PASS** | `hc server restart` 后，Holder PID (`34782`) 与内部进程 PID (`34789`) **纹丝不动**，输出缓冲与 OSC 7501 `status: "blocked"` 完整保留；进程树强杀同时清除父进程与孙子 `sleep` 进程，**0 孤儿** |
| **Spike 3** | 真实 Chrome 操控、中文输入、`--observe` 错误抓包、`stream` 真 `ack` 背压 | `vercel-labs/agent-browser@0.45.1`（Linux x64 Rust 原生二进制）+ 系统 Chrome | **PASS** | `@eN` 持久引用、中文填充 `你好Nous中文测试`、`--observe` 自动捕获 `GET /api/missing-404 404` + 未捕获 JS Error；服务端无 `Origin` 头 WS 直连 `stream/?pacing=ack&maxFps=10`，首帧 19.3 KB JPEG（`1280×633`），注入点击 + 端到端 `ack` 正常 |
| **Spike 4** | 内核级沙箱 + 隔离索引 Git Ref + Node 22 原生 SQLite 中文 FTS5 | `@anthropic-ai/sandbox-runtime@0.0.84`<br>Git `2.56.1`<br>Node 22 内置 `node:sqlite` | **PASS** | `srt` + `bwrap` 成功锁定 Worktree 写入、宿主机越界写报 `Read-only file system`、`denyRead` 凭据目录彻底不可见；隔离 `GIT_INDEX_FILE` 捕获未跟踪新文件且 0 污染真实 `.git/index`；`node:sqlite` WAL + `FTS5 trigram` 100% 命中中英文与代码标识符 |

---

## 2. 真实 `codex-acp` 与 `claude-agent-acp` 握手能力实录

> 注：本次在无付费账号登录的沙箱 VM 中执行 `initialize` 协议握手（零 Token 消耗）；待接入已登录工作站后，补充真模型 `session/prompt` 与 `agy acp` 端到端冒烟测试。

| 能力位 | `codex-acp@2.16.1` | `claude-agent-acp@0.119.0` | 对 Phase 1 架构的直接意义 |
| :--- | :---: | :---: | :--- |
| `protocolVersion` | `1` | `1` | 统一基于 `@agentclientprotocol/sdk@2.15.0` v1 stable 接入，平滑兼容 v2 |
| `mcpCapabilities.acp`（MCP-over-ACP） | **`true`** | **`true`** | **重大利好**：Hub 侧 L2 凭据隔离受控工具可直接经既有 ACP 通道注入，无需各节点起独立 MCP Server |
| `_meta.steering.supported` | **`true`** | **`true`** | 两家均支持运行中 `steer` 转向注入 |
| `_meta.sessionRead.supported` | **`true`** | **`true`** | 支持无锁只读会话历史回放 |
| `loadSession` / `resume` / `fork` / `options` | 全支持 | 全支持 | 支持断点续跑、会话分叉与同会话动态切模型/档位 |
| `quota` | 支持 | 支持 | 原生可采集账号配额信息写入观测看板 |
| `systemPrompt` | 支持 | 支持（`mode.override`） | 可精确按四层知识模型注入精简提示词，彻底消灭 3,000+ Token 无关税 |

---

## 3. Phase 0 实测踩出的 8 个关键工程坑（必须在 Phase 1 编码中规避）

1. **`codex-acp` 首次冷启动耗时 10~13 秒**
   - 原因：`codex-acp` 首次启动需加载 ~160 MB 原生 `@openai/codex` app-server 二进制。
   - 规范：`packages/provider-acp` 的 `initialize` 超时**必须 ≥ 30 秒**，并在启动阶段向前端上报 `starting` 态；Node Agent 应对常用 ACP Server 保持进程复用或预热池。
2. **pnpm 12 强制构建脚本审批（`ERR_PNPM_IGNORED_BUILDS`）与 `minimumReleaseAgeExclude`**
   - 实测 pnpm 12 默认拦截 `esbuild` 与 `agent-browser` 的 `postinstall` 脚本（而 `agent-browser` 需靠 `postinstall` 链接原生 Rust 二进制）。
   - 规范：文档与仓库 `pnpm-workspace.yaml` 必须显式配置 `allowBuilds: { esbuild: true, "agent-browser": true }`（或初始化时运行 `pnpm approve-builds -y esbuild agent-browser`）。
3. **Windows 禁止无 Shell 直接 `spawn("npx.cmd", ...)`**
   - `@agentclientprotocol/sdk` 官方源码明确提示：Windows 上 Node 直接 spawn `.cmd` 会报 `EINVAL`。
   - 规范：Node Agent 统一通过 `createRequire(import.meta.url).resolve(...)` 解析目标 JS 入口由 `process.execPath` 启动，或直接 spawn 原生 `.exe` 二进制，严禁拼装 `npx`。
4. **Linux 无 `systemd --user` 环境下 `herdr-core` 的生命周期提示**
   - 实测在无 user systemd manager 的容器/精简 Linux 中，`hc` 提示 `no systemd user manager here: the core ends with whatever started it`。
   - 规范：在 Linux 生产服务器部署 Node Agent 时，必须由 `systemd --user`（并执行 `loginctl enable-linger <user>`）或独立常驻进程管理器托管，确保退出 SSH 后 `hc` Holder 长期存活。
5. **`agent-browser --json` 响应信封与 `--observe` 范围细节**
   - `agent-browser stream status --json` 实际返回 `{ success: true, data: { enabled, port, ... } }` 包装信封，解析器必须先解包 `data`。
   - `--observe` 默认只输出交互控件与语义标题（极大节省 Token），读取普通 `<div>` 文本需配合 `get text <selector>`；同时实测 `stream` 首帧 `metadata.deviceHeight`（`633`）小于默认视口高度（`720`），前端 `<canvas>` 鼠标坐标换算**必须以帧内 `metadata.deviceWidth / deviceHeight` 为准**。
6. **`srt` 命令传参必须显式加 `-c`，且不要把受测写目录放在 `/tmp`**
   - 直接传 `srt --settings cfg "cmd arg"` 会被当成可执行文件名报 exit 127，必须传 `srt --settings cfg -c "cmd arg"`（或使用数组参数 `srt --settings cfg -- bin arg1`）。
   - Linux `bubblewrap` 默认对 `/tmp` 挂载独立内存 tmpfs；因此真实 Worktree 必须位于宿主机持久化目录（如 `~/.nous/worktrees`），且任何 `denyRead` 目录在沙箱内会被挂载为空 tmpfs 彻底隐藏。
7. **Node 22.23 内置 `node:sqlite` 可零 C++ 编译跑通 WAL + FTS5 `trigram`**
   - 实测无需编译 `better-sqlite3` 原生 C++ 扩展即可在三端开箱运行 `DatabaseSync` + `WAL` + `FTS5 trigram`（中英文及代码标识符 100% 命中，1~2 字中文词用 `LIKE` 回退）。
   - 规范：Phase 1 优先使用 `node:sqlite`（配合薄 repository 封装层以便未来必要时切换 `better-sqlite3`），直接消除 Windows/macOS 安装 `node-gyp` + C++ 编译工具链的门槛！
8. **ACP 子进程退出清理必须显式销毁 stdio 管道**
   - 仅调用 `child.kill("SIGTERM")` 在部分二进制退出较慢时会拖住 Node 事件循环；必须配合 `stdin/stdout/stderr.destroy()` + `killProcessTree` 保证零挂起退出。

---

## 4. 下一步：正式进入 Phase 1

- `binary-manifest.json` 已锁定全部 6 项外部组件精确版本与 `herdr-core` 五平台 SHA256；
- `packages/protocol` 已基于本次实测结果建立完整的 Zod v4 强类型共享契约并通过单元测试；
- 下一步即可直接按 [`docs/design/05-roadmap-and-handoff-checklist.md`](./design/05-roadmap-and-handoff-checklist.md) 启动 **Phase 1（`packages/core-engine`、`packages/provider-acp`、`packages/git-workspace`、`apps/hub`、`apps/node-agent`、`apps/cli`）**。
