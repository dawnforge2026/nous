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

## 当前工程进度（Phase 0 已完成）

- **Phase 0 实测报告**：[docs/phase0-spike-report.md](./docs/phase0-spike-report.md)（全部 4 项技术探针实测通过）
- **外部组件版本锁**：[binary-manifest.json](./binary-manifest.json)
- **端到端共享协议包**：[`packages/protocol`](./packages/protocol)（Zod v4 强类型契约 + Vitest 单元测试）
- **探针源码**：[`spikes/`](./spikes)

### 本地校验命令

```bash
pnpm install
pnpm typecheck && pnpm build && pnpm test
pnpm run spike:all
```

