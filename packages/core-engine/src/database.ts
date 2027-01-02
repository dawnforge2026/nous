import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveDefaultContextWindowTokens } from "./continuity.js";
import { applyMigrationV15 } from "./migrations/v15-session-fork.js";
import { applyMigrationV16 } from "./migrations/v16-agentops-anomalies.js";
import { applyMigrationV17 } from "./migrations/v17-terminal-attention.js";
import { applyMigrationV18 } from "./migrations/v18-hooks-and-relay.js";
import { applyMigrationV19 } from "./migrations/v19-approval-grants.js";
import { applyMigrationV20 } from "./migrations/v20-session-worktrees.js";
import { applyMigrationV21 } from "./migrations/v21-external-delegations.js";
import { applyMigrationV22 } from "./migrations/v22-session-completion-callbacks.js";
import { applyMigrationV23 } from "./migrations/v23-steer-recovery.js";
import { applyMigrationV24 } from "./migrations/v24-mobile-devices-and-sync.js";
import { applyMigrationV25 } from "./migrations/v25-perf-hooks-sync-triggers.js";
import { applyMigrationV26 } from "./migrations/v26-agentops-budgets-and-batch-meta.js";
import { applyMigrationV27 } from "./migrations/v27-push-preferences.js";
import { applyMigrationV28 } from "./migrations/v28-bounded-memory.js";
import { applyMigrationV29 } from "./migrations/v29-anomaly-alerted-at.js";
import { applyMigrationV30 } from "./migrations/v30-subagent-event-index.js";
import { applyMigrationV31 } from "./migrations/v31-sidechat.js";
import { applyMigrationV32 } from "./migrations/v32-wakeup-cancel-audit.js";
import { applyMigrationV33 } from "./migrations/v33-session-races.js";
import { applyMigrationV34 } from "./migrations/v34-session-native-mode-config.js";
import { applyMigrationV35 } from "./migrations/v35-hot-composite-indexes.js";
import { applyMigrationV36 } from "./migrations/v36-session-queue.js";
import { applyMigrationV37 } from "./migrations/v37-tags-and-bookmarks.js";
import { applyMigrationV38 } from "./migrations/v38-workflow-runs.js";
import { applyMigrationV39 } from "./migrations/v39-workflow-v2.js";
import { applyMigrationV40 } from "./migrations/v40-project-worktree-pool.js";
import { applyMigrationV41 } from "./migrations/v41-memory-pack-scope.js";
import { applyMigrationV42 } from "./migrations/v42-knowledge-v2-index-boards-seeds.js";
import { applyMigrationV43 } from "./migrations/v43-knowledge-v2-reflection-attribution.js";
import { applyMigrationV44 } from "./migrations/v44-provider-quota-snapshots.js";
import { applyMigrationV45 } from "./migrations/v45-wakeup-sync-triggers.js";
import { applyMigrationV46 } from "./migrations/v46-permission-mode.js";
import { applyMigrationV47 } from "./migrations/v47-relay-peer-scopes.js";
import { applyMigrationV48 } from "./migrations/v48-browser-takeover-handoff.js";
import { applyMigrationV49 } from "./migrations/v49-workstream-creator.js";
import { applyMigrationV50 } from "./migrations/v50-delegation-parent-wakeup-control.js";
import { applyMigrationV51 } from "./migrations/v51-plugins.js";
import { applyMigrationV52 } from "./migrations/v52-collab-rooms.js";

export const SCHEMA_VERSION = 52;

export const CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 1. 节点注册表（Linux / macOS / Windows 执行机）
CREATE TABLE IF NOT EXISTS nodes (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  platform             TEXT NOT NULL CHECK(platform IN ('linux', 'darwin', 'win32')),
  arch                 TEXT NOT NULL,
  public_key           TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'offline' CHECK(status IN ('online', 'offline', 'draining')),
  capabilities         TEXT NOT NULL DEFAULT '{}',
  allowed_roots        TEXT NOT NULL DEFAULT '[]',
  last_heartbeat       INTEGER NOT NULL,
  cpu_load_pct         REAL,
  memory_used_mb       REAL,
  agent_version        TEXT,
  offline_dismissed_at INTEGER,
  meta_json            TEXT NOT NULL DEFAULT '{}'
);

-- 2. 常驻 Bot 注册表（声明式角色配置）
CREATE TABLE IF NOT EXISTS bots (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL UNIQUE,
  default_node_id       TEXT NOT NULL REFERENCES nodes(id),
  default_provider      TEXT NOT NULL,
  default_model         TEXT NOT NULL,
  default_effort        TEXT NOT NULL DEFAULT 'medium',
  permission_policy     TEXT NOT NULL DEFAULT 'L1' CHECK(permission_policy IN ('L0', 'L1', 'L2')),
  max_delegation_depth  INTEGER NOT NULL DEFAULT 3,
  token_budget_per_root INTEGER NOT NULL DEFAULT 10000000,
  home_dir              TEXT NOT NULL,
  enabled_skills        TEXT NOT NULL DEFAULT '[]',
  config_json           TEXT NOT NULL DEFAULT '{}',
  updated_at            INTEGER NOT NULL
);

-- 3. 会话主表
CREATE TABLE IF NOT EXISTS sessions (
  id                       TEXT PRIMARY KEY,
  bot_id                   TEXT NOT NULL REFERENCES bots(id),
  node_id                  TEXT NOT NULL REFERENCES nodes(id),
  parent_session_id        TEXT,
  root_session_id          TEXT NOT NULL,
  edge_kind                TEXT NOT NULL DEFAULT 'root' CHECK(edge_kind IN ('root', 'delegation', 'rollover', 'fork', 'sidechat', 'room_lane')),
  logical_lane_id          TEXT,
  delegation_depth         INTEGER NOT NULL DEFAULT 0,
  entity_key               TEXT,
  title                    TEXT,
  source                   TEXT,
  project_id               TEXT,
  workstream_id            TEXT,
  stage_tag                TEXT,
  context_mode             TEXT NOT NULL DEFAULT 'standard' CHECK(context_mode IN ('standard', 'minimal')),
  parent_wakeup_mode       TEXT NOT NULL DEFAULT 'delegated_only' CHECK(parent_wakeup_mode IN ('delegated_only', 'always', 'muted')),
  worktree_id              TEXT,
  worktree_path            TEXT,
  branch_name              TEXT,
  provider                 TEXT NOT NULL,
  model                    TEXT NOT NULL,
  effort                   TEXT NOT NULL,
  context_window_tokens    INTEGER NOT NULL DEFAULT 200000,
  last_turn_input_tokens   INTEGER NOT NULL DEFAULT 0,
  last_turn_context_tokens INTEGER,
  peak_context_tokens      INTEGER NOT NULL DEFAULT 0,
  native_session_ref       TEXT,
  generation               INTEGER NOT NULL DEFAULT 1,
  status                   TEXT NOT NULL DEFAULT 'idle'
    CHECK(status IN ('idle', 'running', 'awaiting_approval', 'checkpointing', 'paused', 'interrupted_unknown', 'closed')),
  turn_count               INTEGER NOT NULL DEFAULT 0,
  step_count               INTEGER NOT NULL DEFAULT 0,
  total_input_tokens       INTEGER NOT NULL DEFAULT 0,
  total_cached_tokens      INTEGER NOT NULL DEFAULT 0,
  total_output_tokens      INTEGER NOT NULL DEFAULT 0,
  continuity_brief         TEXT,
  rolled_over_to           TEXT,
  latest_plan_json         TEXT,
  effective_tool_groups_json TEXT,
  current_mode_id          TEXT,
  extra_config_options_json TEXT,
  permission_mode          TEXT,
  owner_locked_readonly    INTEGER NOT NULL DEFAULT 0,
  forked_from_session_id   TEXT,
  forked_at_turn           INTEGER,
  archived                 INTEGER NOT NULL DEFAULT 0,
  pinned                   INTEGER NOT NULL DEFAULT 0,
  sidechat_can_run         INTEGER NOT NULL DEFAULT 0,
  sidechat_closed          INTEGER NOT NULL DEFAULT 0,
  queue_paused             INTEGER NOT NULL DEFAULT 0,
  queue_pause_reason       TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);

-- 4. 追加式持久化事件日志（高频逐字 delta 不落此表！）
CREATE TABLE IF NOT EXISTS session_events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  turn_index      INTEGER NOT NULL,
  generation      INTEGER NOT NULL,
  kind            TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  duration_ms     INTEGER,
  superseded      INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session_seq ON session_events(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_created ON session_events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_kind_created ON session_events(kind, created_at);

-- 5. 多泳道事务型发件箱
CREATE TABLE IF NOT EXISTS outbox_effects (
  id              TEXT PRIMARY KEY,
  lane            TEXT NOT NULL CHECK(lane IN ('control', 'turn', 'checkpoint', 'channel')),
  session_id      TEXT NOT NULL,
  run_id          TEXT,
  generation      INTEGER NOT NULL,
  effect_type     TEXT NOT NULL,
  target          TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'inflight', 'done', 'retired', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_lane_status ON outbox_effects(lane, status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_outbox_session ON outbox_effects(session_id, status);

-- 6. 幂等回执账本
CREATE TABLE IF NOT EXISTS mutation_receipts (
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
CREATE TABLE IF NOT EXISTS jobs (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL UNIQUE,
  session_id       TEXT NOT NULL REFERENCES sessions(id),
  parent_job_id    TEXT,
  cron_job_id      TEXT,
  node_id          TEXT NOT NULL,
  generation       INTEGER NOT NULL,
  permission_level TEXT NOT NULL DEFAULT 'L1' CHECK(permission_level IN ('L0', 'L1', 'L2')),
  caller_id        TEXT,
  wake_parent      INTEGER CHECK(wake_parent IS NULL OR wake_parent IN (0, 1)),
  state            TEXT NOT NULL CHECK(state IN ('queued', 'running', 'waiting_approval', 'checkpointing', 'succeeded', 'failed', 'cancelled', 'stalled', 'interrupted_unknown')),
  last_activity_at INTEGER NOT NULL,
  error_text       TEXT,
  dismissed_at     INTEGER,
  created_at       INTEGER NOT NULL,
  finished_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jobs_session ON jobs(session_id, state);

-- 8. 隔离工作区记录
CREATE TABLE IF NOT EXISTS worktrees (
  id              TEXT PRIMARY KEY,
  node_id         TEXT NOT NULL,
  workstream_id   TEXT,
  project_id      TEXT,
  repo_path       TEXT NOT NULL,
  worktree_path   TEXT NOT NULL,
  branch          TEXT NOT NULL,
  base_ref        TEXT NOT NULL,
  cow_strategy            TEXT NOT NULL DEFAULT 'none' CHECK(cow_strategy IN ('apfs', 'reflink', 'none')),
  cloned_from_worktree_id TEXT,
  worktree_pool_slot      TEXT,
  status                  TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived', 'cleaned')),
  last_used_at    INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);

-- 9. 渠道会话绑定
CREATE TABLE IF NOT EXISTS channel_bindings (
  channel_id      TEXT NOT NULL,
  external_key    TEXT NOT NULL,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  meta_json       TEXT NOT NULL DEFAULT '{}',
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (channel_id, external_key)
);

-- 10. 二进制附件与截图对象元数据
CREATE TABLE IF NOT EXISTS artifacts (
  id              TEXT PRIMARY KEY,
  session_id      TEXT,
  mime_type       TEXT NOT NULL,
  byte_size       INTEGER NOT NULL,
  sha256          TEXT NOT NULL,
  storage_path    TEXT NOT NULL,
  expires_at      INTEGER,
  created_at      INTEGER NOT NULL
);

-- 11. Agent 自沉淀提案队列
CREATE TABLE IF NOT EXISTS skill_drafts (
  id                  TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
  source_session      TEXT NOT NULL,
  title               TEXT NOT NULL,
  content_md          TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
  source_kind         TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote', 'sleep_reflection')),
  anomaly_id          TEXT,
  draft_mode          TEXT NOT NULL DEFAULT 'new',
  target_skill_name   TEXT,
  quality_report_json TEXT,
  created_at          INTEGER NOT NULL,
  reviewed_at         INTEGER
);

-- 12. 历史情景全文检索虚拟表（trigram 分词器支持中文、英文与代码符号）
CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(
  session_id UNINDEXED,
  bot_id UNINDEXED,
  turn_index UNINDEXED,
  role,
  content,
  tokenize = 'trigram'
);

-- 13. Hub 定时任务调度表（支持周期 recurring 与一次性 once 延迟自唤醒）
CREATE TABLE IF NOT EXISTS cron_jobs (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  schedule_mode    TEXT NOT NULL DEFAULT 'recurring' CHECK(schedule_mode IN ('recurring', 'once')),
  cron_expression  TEXT NOT NULL,
  timezone         TEXT,
  run_at           INTEGER,
  auto_delete      INTEGER NOT NULL DEFAULT 0,
  fired_at         INTEGER,
  cancelled_at     INTEGER,
  cancelled_by_session_id TEXT,
  cancel_reason    TEXT,
  kind             TEXT NOT NULL CHECK(kind IN ('turn', 'compaction', 'webhook_ping')),
  bot_id           TEXT,
  session_id       TEXT,
  cwd              TEXT,
  prompt           TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  last_run_at      INTEGER,
  created_at       INTEGER NOT NULL
);

-- 14. 父子 Bot 异步回调待合并报告队列
CREATE TABLE IF NOT EXISTS pending_child_reports (
  id                TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL,
  child_session_id  TEXT NOT NULL,
  bot_name          TEXT NOT NULL,
  status            TEXT NOT NULL,
  summary_text      TEXT NOT NULL,
  batch_id          TEXT,
  meta_json         TEXT,
  created_at        INTEGER NOT NULL,
  consumed_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pending_child_reports_parent ON pending_child_reports(parent_session_id, consumed_at);

-- 15. 项目 / Git 仓库注册表（Projects & Worktrees 一等公民）
CREATE TABLE IF NOT EXISTS projects (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  node_id         TEXT NOT NULL REFERENCES nodes(id),
  repo_path       TEXT NOT NULL,
  default_branch  TEXT NOT NULL DEFAULT 'main',
  default_bot_id  TEXT,
  worktree_pool_root TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_node ON projects(node_id);

-- 16. 事项级工作流容器（Workstreams；coordinator_bot_id 不设阻塞外键以确保 deleteBot 幂等安全）
CREATE TABLE IF NOT EXISTS workstreams (
  id                 TEXT PRIMARY KEY,
  title              TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
  phase              TEXT NOT NULL DEFAULT 'in_progress' CHECK(phase IN ('planning', 'in_progress', 'verifying', 'ready_to_archive')),
  coordinator_bot_id TEXT,
  creator_session_id TEXT,
  creator_bot_id     TEXT,
  brief_md           TEXT NOT NULL DEFAULT '',
  closure_summary    TEXT,
  tags_json          TEXT NOT NULL DEFAULT '[]',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  archived_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workstreams_status ON workstreams(status, updated_at DESC);

-- 17. Workstream 按需文档（PRD / 接口契约 / 设计方案）
CREATE TABLE IF NOT EXISTS workstream_docs (
  id            TEXT PRIMARY KEY,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
  slug          TEXT NOT NULL,
  title         TEXT NOT NULL,
  content_md    TEXT NOT NULL DEFAULT '',
  author_bot_id TEXT,
  updated_at    INTEGER NOT NULL,
  UNIQUE(workstream_id, slug)
);

-- 18. Workstream 全文检索虚拟表（trigram 支持中英文冷检索）
CREATE VIRTUAL TABLE IF NOT EXISTS workstream_fts USING fts5(
  workstream_id UNINDEXED,
  title,
  brief_md,
  closure_summary,
  tokenize = 'trigram'
);

-- 19. 多 Bot 委派扇出批次汇聚表
CREATE TABLE IF NOT EXISTS delegation_batches (
  id                 TEXT PRIMARY KEY,
  parent_session_id  TEXT NOT NULL,
  workstream_id      TEXT,
  wake_policy        TEXT NOT NULL DEFAULT 'immediate' CHECK(wake_policy IN ('immediate', 'wait_all', 'wait_all_or_error')),
  expected_sessions  TEXT NOT NULL DEFAULT '[]',
  completed_sessions TEXT NOT NULL DEFAULT '[]',
  status             TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'flushed', 'cancelled')),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_batches_parent ON delegation_batches(parent_session_id, status);

-- 20. Workstream 按需文档全文检索虚拟表（trigram 支持中英文与代码标识符检索）
CREATE VIRTUAL TABLE IF NOT EXISTS workstream_docs_fts USING fts5(
  doc_id UNINDEXED,
  workstream_id UNINDEXED,
  slug,
  title,
  content_md,
  tokenize = 'trigram'
);

-- 21. 浏览器人工接管状态机表（持久化异步接管，复用 sessions.status='paused'，不修改 CHECK 约束）
CREATE TABLE IF NOT EXISTS browser_takeovers (
  id                     TEXT PRIMARY KEY,
  session_id             TEXT NOT NULL,
  bot_id                 TEXT,
  node_id                TEXT NOT NULL,
  profile_id             TEXT NOT NULL,
  lease_id               TEXT,
  tab_label              TEXT,
  origin                 TEXT NOT NULL CHECK(origin IN ('bot_request', 'human_interrupt')),
  status                 TEXT NOT NULL CHECK(status IN ('waiting_human', 'in_progress', 'completed', 'cancelled', 'expired', 'superseded')),
  reason                 TEXT NOT NULL,
  hint_url               TEXT,
  check_url              TEXT,
  login_url_pattern      TEXT,
  screenshot_artifact_id TEXT,
  requested_generation   INTEGER NOT NULL,
  turn_index             INTEGER,
  resolved_by            TEXT,
  resolution_note        TEXT,
  resolved_url           TEXT,
  sso_status             TEXT,
  resume_dispatched_at   INTEGER,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  expires_at             INTEGER,
  handoff_kind           TEXT NOT NULL DEFAULT 'canvas_stream',
  launch_mode            TEXT,
  auto_resume_on_clear   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_browser_takeovers_status_created ON browser_takeovers(status, created_at);
CREATE INDEX IF NOT EXISTS idx_browser_takeovers_session_status ON browser_takeovers(session_id, status);

-- 22. 浏览器档案健康元数据（跨重启持久化 check_url / login_url_pattern / 最近 SSO 检查结果）
CREATE TABLE IF NOT EXISTS browser_profiles_meta (
  node_id           TEXT NOT NULL,
  profile_id        TEXT NOT NULL,
  check_url         TEXT,
  login_url_pattern TEXT,
  last_sso_status   TEXT,
  last_sso_url      TEXT,
  last_sso_detail   TEXT,
  last_checked_at   INTEGER,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (node_id, profile_id)
);

-- 23. 结构化决策卡片状态机表（nous_ask_decision 异步暂停/回答自动恢复）
CREATE TABLE IF NOT EXISTS decision_requests (
  id                       TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL,
  bot_id                   TEXT NOT NULL,
  title                    TEXT NOT NULL,
  context_md               TEXT,
  question                 TEXT NOT NULL,
  options_json             TEXT NOT NULL,
  multi_select             INTEGER NOT NULL DEFAULT 0,
  allow_custom_text        INTEGER NOT NULL DEFAULT 1,
  status                   TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'answered', 'dismissed', 'superseded')),
  selected_option_ids_json TEXT,
  custom_text              TEXT,
  answered_by              TEXT,
  requested_generation     INTEGER NOT NULL DEFAULT 1,
  turn_index               INTEGER,
  resume_dispatched_at     INTEGER,
  created_at               INTEGER NOT NULL,
  answered_at              INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decision_requests_status_created ON decision_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_decision_requests_session_status ON decision_requests(session_id, status);

-- 24. 自生命周期维护报告表（跨重启持久状态机 + 恢复会话自动回报）
CREATE TABLE IF NOT EXISTS pending_lifecycle_reports (
  id                TEXT PRIMARY KEY,
  action            TEXT NOT NULL CHECK(action IN ('upgrade', 'restart')),
  profile           TEXT NOT NULL,
  source_kind       TEXT NOT NULL CHECK(source_kind IN ('release', 'local_dist', 'restart_only')),
  from_version      TEXT NOT NULL,
  target_ref        TEXT NOT NULL,
  origin_session_id TEXT,
  origin_bot_id     TEXT,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'succeeded', 'rolled_back', 'failed', 'consumed')),
  summary_md        TEXT,
  log_path          TEXT,
  created_at        INTEGER NOT NULL,
  completed_at      INTEGER,
  consumed_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pending_lifecycle_reports_status_consumed ON pending_lifecycle_reports(status, consumed_at, created_at);
`;

export class CoreDatabase {
  public readonly db: DatabaseSync;
  private transactionDepth = 0;
  private savepointSeq = 0;

  constructor(public readonly dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec(CORE_SCHEMA_SQL);
    // Idempotent schema migrations for pre-v0.7.2 databases
    const nodeCols = this.db.prepare("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
    if (!nodeCols.some((c) => c.name === "cpu_load_pct")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN cpu_load_pct REAL;");
    }
    if (!nodeCols.some((c) => c.name === "memory_used_mb")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN memory_used_mb REAL;");
    }
    if (!nodeCols.some((c) => c.name === "agent_version")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN agent_version TEXT;");
    }
    if (!nodeCols.some((c) => c.name === "offline_dismissed_at")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN offline_dismissed_at INTEGER;");
    }
    const jobCols = this.db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
    if (!jobCols.some((c) => c.name === "permission_level")) {
      this.db.exec(
        "ALTER TABLE jobs ADD COLUMN permission_level TEXT NOT NULL DEFAULT 'L1' CHECK(permission_level IN ('L0', 'L1', 'L2'));",
      );
    }
    if (!jobCols.some((c) => c.name === "dismissed_at")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN dismissed_at INTEGER;");
    }
    if (!jobCols.some((c) => c.name === "cron_job_id")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN cron_job_id TEXT;");
    }
    const sessionCols = this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    if (!sessionCols.some((c) => c.name === "title")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN title TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "source")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN source TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "project_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN project_id TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "workstream_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN workstream_id TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "stage_tag")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN stage_tag TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "context_mode")) {
      this.db.exec(
        "ALTER TABLE sessions ADD COLUMN context_mode TEXT NOT NULL DEFAULT 'standard' CHECK(context_mode IN ('standard', 'minimal'));",
      );
    }
    if (!sessionCols.some((c) => c.name === "worktree_path")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN worktree_path TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "branch_name")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN branch_name TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "last_turn_context_tokens")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN last_turn_context_tokens INTEGER;");
    }
    if (!sessionCols.some((c) => c.name === "rolled_over_to")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN rolled_over_to TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "latest_plan_json")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN latest_plan_json TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "archived")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;");
    }
    if (!sessionCols.some((c) => c.name === "pinned")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
    }
    if (!sessionCols.some((c) => c.name === "edge_kind")) {
      this.db.exec(
        "ALTER TABLE sessions ADD COLUMN edge_kind TEXT NOT NULL DEFAULT 'root' CHECK(edge_kind IN ('root', 'delegation', 'rollover'));",
      );
    }
    if (!sessionCols.some((c) => c.name === "logical_lane_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN logical_lane_id TEXT;");
    }
    if (!sessionCols.some((c) => c.name === "peak_context_tokens")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN peak_context_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!sessionCols.some((c) => c.name === "effective_tool_groups_json")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN effective_tool_groups_json TEXT;");
    }
    const worktreeCols = this.db.prepare("PRAGMA table_info(worktrees)").all() as Array<{ name: string }>;
    if (!worktreeCols.some((c) => c.name === "workstream_id")) {
      this.db.exec("ALTER TABLE worktrees ADD COLUMN workstream_id TEXT;");
    }
    if (!worktreeCols.some((c) => c.name === "project_id")) {
      this.db.exec("ALTER TABLE worktrees ADD COLUMN project_id TEXT;");
    }
    const reportCols = this.db.prepare("PRAGMA table_info(pending_child_reports)").all() as Array<{ name: string }>;
    if (!reportCols.some((c) => c.name === "batch_id")) {
      this.db.exec("ALTER TABLE pending_child_reports ADD COLUMN batch_id TEXT;");
    }
    const eventCols = this.db.prepare("PRAGMA table_info(session_events)").all() as Array<{ name: string }>;
    if (!eventCols.some((c) => c.name === "superseded")) {
      this.db.exec("ALTER TABLE session_events ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;");
    }
    const cronCols = this.db.prepare("PRAGMA table_info(cron_jobs)").all() as Array<{ name: string }>;
    if (!cronCols.some((c) => c.name === "timezone")) {
      this.db.exec("ALTER TABLE cron_jobs ADD COLUMN timezone TEXT;");
    }
    if (!cronCols.some((c) => c.name === "schedule_mode")) {
      this.db.exec(
        "ALTER TABLE cron_jobs ADD COLUMN schedule_mode TEXT NOT NULL DEFAULT 'recurring' CHECK(schedule_mode IN ('recurring', 'once'));",
      );
    }
    if (!cronCols.some((c) => c.name === "run_at")) {
      this.db.exec("ALTER TABLE cron_jobs ADD COLUMN run_at INTEGER;");
    }
    if (!cronCols.some((c) => c.name === "auto_delete")) {
      this.db.exec("ALTER TABLE cron_jobs ADD COLUMN auto_delete INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cronCols.some((c) => c.name === "fired_at")) {
      this.db.exec("ALTER TABLE cron_jobs ADD COLUMN fired_at INTEGER;");
    }
    const workstreamCols = this.db.prepare("PRAGMA table_info(workstreams)").all() as Array<{ name: string }>;
    if (!workstreamCols.some((c) => c.name === "phase")) {
      this.db.exec(
        "ALTER TABLE workstreams ADD COLUMN phase TEXT NOT NULL DEFAULT 'in_progress' CHECK(phase IN ('planning', 'in_progress', 'verifying', 'ready_to_archive'));",
      );
    }
    const wsDocCols = this.db.prepare("PRAGMA table_info(workstream_docs)").all() as Array<{ name: string }>;
    if (!wsDocCols.some((c) => c.name === "author_bot_id")) {
      this.db.exec("ALTER TABLE workstream_docs ADD COLUMN author_bot_id TEXT;");
    }
    // Create indexes on migrated columns AFTER ALTER TABLE checks so pre-v8/v9 DBs upgrade cleanly
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_workstream ON sessions(workstream_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_rolled_over_to ON sessions(rolled_over_to);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_logical_lane_id ON sessions(logical_lane_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_worktrees_workstream ON worktrees(workstream_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_pending_child_reports_batch ON pending_child_reports(batch_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_state_dismissed ON jobs(state, dismissed_at);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_cron_state_dismissed ON jobs(cron_job_id, state, dismissed_at);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_cron_jobs_mode_enabled_run_at ON cron_jobs(schedule_mode, enabled, run_at);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_cron_jobs_session_mode ON cron_jobs(session_id, schedule_mode, enabled);");

    const prevVersionRow = this.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    const prevSchemaVersion = prevVersionRow ? Number.parseInt(prevVersionRow.value, 10) || 0 : 0;

    // Idempotent v8 backfill #1: populate sessions.rolled_over_to from historical session_rolled_over events
    if (prevSchemaVersion < 8) {
      const rolloverEvents = this.db
        .prepare(
          `SELECT e.session_id, e.payload_json
           FROM session_events e
           JOIN sessions s ON s.id = e.session_id
           WHERE e.kind = 'session_rolled_over' AND e.superseded = 0 AND s.rolled_over_to IS NULL
           ORDER BY e.seq ASC`,
        )
        .all() as Array<{ session_id: string; payload_json: string }>;
      if (rolloverEvents.length > 0) {
        const successorBySession = new Map<string, string>();
        for (const ev of rolloverEvents) {
          try {
            const parsed = JSON.parse(ev.payload_json) as { successorSessionId?: unknown };
            const successorId =
              typeof parsed.successorSessionId === "string" ? parsed.successorSessionId.trim() : "";
            if (successorId.length > 0 && successorId !== ev.session_id) {
              successorBySession.set(ev.session_id, successorId);
            }
          } catch {
            // skip malformed legacy payload
          }
        }
        if (successorBySession.size > 0) {
          this.transaction(() => {
            const stmt = this.db.prepare(
              `UPDATE sessions
               SET rolled_over_to = ?
               WHERE id = ?
                 AND rolled_over_to IS NULL
                 AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)`,
            );
            for (const [sessionId, successorId] of successorBySession) {
              stmt.run(successorId, sessionId, successorId);
            }
          });
        }
      }
    }

    // Idempotent v8 backfill #2: index existing workstream_docs into workstream_docs_fts
    const unindexedDocs = this.db
      .prepare(
        `SELECT d.id, d.workstream_id, d.slug, d.title, d.content_md
         FROM workstream_docs d
         WHERE NOT EXISTS (
           SELECT 1 FROM workstream_docs_fts f WHERE f.doc_id = d.id
         )`,
      )
      .all() as Array<{
      id: string;
      workstream_id: string;
      slug: string;
      title: string;
      content_md: string;
    }>;
    if (unindexedDocs.length > 0) {
      this.transaction(() => {
        const insDocFts = this.db.prepare(
          "INSERT INTO workstream_docs_fts (doc_id, workstream_id, slug, title, content_md) VALUES (?, ?, ?, ?, ?)",
        );
        for (const doc of unindexedDocs) {
          insDocFts.run(doc.id, doc.workstream_id, doc.slug, doc.title, doc.content_md);
        }
      });
    }

    // Defensive guard: if sync_changelog was dropped (e.g. partial legacy restore/test fixture)
    // while v25 triggers still reference it, drop orphaned trg_sync_* triggers before running
    // pre-v24 backfills; applyMigrationV24 + applyMigrationV25 recreate both cleanly below.
    const hasSyncChangelog = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_changelog' LIMIT 1")
        .get(),
    );
    if (!hasSyncChangelog) {
      const orphanedTriggers = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_sync_%'")
        .all() as Array<{ name: string }>;
      for (const trg of orphanedTriggers) {
        this.db.exec(`DROP TRIGGER IF EXISTS "${trg.name.replaceAll('"', '""')}";`);
      }
    }

    // Idempotent v9 backfill #1: peak_context_tokens = COALESCE(last_turn_context_tokens, 0)
    this.db.exec(
      `UPDATE sessions
       SET peak_context_tokens = COALESCE(last_turn_context_tokens, 0)
       WHERE peak_context_tokens = 0
         AND last_turn_context_tokens IS NOT NULL
         AND last_turn_context_tokens > 0;`,
    );

    // Idempotent v9 backfill #2: edge_kind ('root' | 'delegation' | 'rollover') & cycle-safe logical_lane_id
    const hasUnbackfilledLane = Boolean(
      this.db.prepare("SELECT 1 FROM sessions WHERE logical_lane_id IS NULL LIMIT 1").get(),
    );
    if (prevSchemaVersion < 9 || hasUnbackfilledLane) {
      const allSessions = this.db
        .prepare(
          `SELECT id, parent_session_id, rolled_over_to, edge_kind, logical_lane_id, created_at
           FROM sessions
           ORDER BY created_at ASC, id ASC`,
        )
        .all() as Array<{
        id: string;
        parent_session_id: string | null;
        rolled_over_to: string | null;
        edge_kind: string;
        logical_lane_id: string | null;
        created_at: number;
      }>;

      if (allSessions.length > 0) {
        const sessionById = new Map(allSessions.map((s) => [s.id, s]));
        const rolloverTargets = new Set<string>();
        const rolloverPrevByNext = new Map<string, string>();
        const rolloverTargetBySource = new Map<string, string>();

        for (const s of allSessions) {
          const target = s.rolled_over_to?.trim();
          if (target && target !== s.id && sessionById.has(target)) {
            rolloverTargets.add(target);
            if (!rolloverPrevByNext.has(target)) {
              rolloverPrevByNext.set(target, s.id);
            }
          }
        }

        // Also inspect historical session_rolled_over events in case a successor pointer was only recorded in events
        const allRolloverEvts = this.db
          .prepare(
            `SELECT session_id, payload_json
             FROM session_events
             WHERE kind = 'session_rolled_over' AND superseded = 0
             ORDER BY seq ASC`,
          )
          .all() as Array<{ session_id: string; payload_json: string }>;
        for (const ev of allRolloverEvts) {
          try {
            const parsed = JSON.parse(ev.payload_json) as { successorSessionId?: unknown };
            const target =
              typeof parsed.successorSessionId === "string" ? parsed.successorSessionId.trim() : "";
            if (target && target !== ev.session_id && sessionById.has(target)) {
              rolloverTargets.add(target);
              if (sessionById.has(ev.session_id)) {
                rolloverTargetBySource.set(ev.session_id, target);
                if (!rolloverPrevByNext.has(target)) {
                  rolloverPrevByNext.set(target, ev.session_id);
                }
              }
            }
          } catch {
            // skip malformed legacy payload
          }
        }

        const resolveLogicalLaneId = (startId: string): string => {
          let cur = startId;
          const visited = new Set<string>([cur]);
          while (true) {
            const prev = rolloverPrevByNext.get(cur);
            if (!prev || !sessionById.has(prev) || visited.has(prev)) {
              break;
            }
            visited.add(prev);
            cur = prev;
          }
          // Cycle-safe deterministic tie-breaker if corrupted rollover pointers form a loop
          const cycleBack = rolloverPrevByNext.get(cur);
          if (cycleBack && visited.has(cycleBack)) {
            let best = cur;
            for (const cid of visited) {
              const a = sessionById.get(cid)!;
              const b = sessionById.get(best)!;
              if (a.created_at < b.created_at || (a.created_at === b.created_at && cid < best)) {
                best = cid;
              }
            }
            return best;
          }
          return cur;
        };

        this.transaction(() => {
          const updSession = this.db.prepare(
            "UPDATE sessions SET edge_kind = ?, logical_lane_id = ?, rolled_over_to = ? WHERE id = ?",
          );
          for (const s of allSessions) {
            const expectedEdgeKind:
              | "root"
              | "delegation"
              | "rollover"
              | "fork"
              | "sidechat"
              | "room_lane" =
              s.edge_kind === "room_lane"
                ? "room_lane"
                : s.edge_kind === "sidechat"
                  ? "sidechat"
                  : s.edge_kind === "fork"
                    ? "fork"
                    : rolloverTargets.has(s.id)
                      ? "rollover"
                      : s.parent_session_id && s.parent_session_id.trim().length > 0
                        ? "delegation"
                        : "root";
            const expectedLaneId =
              s.edge_kind === "fork" || s.edge_kind === "sidechat" || s.edge_kind === "room_lane"
                ? (s.logical_lane_id?.trim() || s.id)
                : resolveLogicalLaneId(s.id);
            const expectedRolledOverTo = s.rolled_over_to ?? rolloverTargetBySource.get(s.id) ?? null;
            if (
              s.edge_kind !== expectedEdgeKind ||
              s.logical_lane_id !== expectedLaneId ||
              s.rolled_over_to !== expectedRolledOverTo
            ) {
              updSession.run(expectedEdgeKind, expectedLaneId, expectedRolledOverTo, s.id);
            }
          }
        });
      }
    }

    // Idempotent v11 backfill: upgrade active legacy sessions still pinned to default 200,000
    // whose provider/model resolves to Gemini (1,000,000) or Codex/GPT-5 (272,000).
    if (prevSchemaVersion < 11) {
      const legacyWindowRows = this.db
        .prepare(
          `SELECT s.id, s.provider, s.model, b.default_provider, b.default_model
           FROM sessions s
           LEFT JOIN bots b ON b.id = s.bot_id
           WHERE s.archived = 0
             AND s.context_window_tokens = 200000`,
        )
        .all() as Array<{
        id: string;
        provider: string;
        model: string;
        default_provider: string | null;
        default_model: string | null;
      }>;
      if (legacyWindowRows.length > 0) {
        const updates: Array<{ id: string; windowTokens: number }> = [];
        for (const row of legacyWindowRows) {
          const rawProvider = row.provider.trim();
          const rawModel = row.model.trim();
          const effectiveProvider = rawProvider || row.default_provider?.trim() || "";
          const effectiveModel =
            rawModel && rawModel.toLowerCase() !== "default"
              ? rawModel
              : (row.default_model?.trim() || rawModel);
          const resolvedWindow = resolveDefaultContextWindowTokens(effectiveProvider, effectiveModel);
          if (resolvedWindow !== 200_000) {
            updates.push({ id: row.id, windowTokens: resolvedWindow });
          }
        }
        if (updates.length > 0) {
          this.transaction(() => {
            const updWindow = this.db.prepare(
              "UPDATE sessions SET context_window_tokens = ? WHERE id = ? AND archived = 0 AND context_window_tokens = 200000",
            );
            for (const item of updates) {
              updWindow.run(item.windowTokens, item.id);
            }
          });
        }
      }
    }

    // Idempotent v15 migration: transactional sessions rebuild for edge_kind='fork' + lineage columns + worktrees.cloned_from_worktree_id
    if (prevSchemaVersion < 15) applyMigrationV15(this.db);
    // Idempotent v16 migration: agent_anomalies + skill_drafts.{source_kind,anomaly_id}
    if (prevSchemaVersion < 16) applyMigrationV16(this.db);
    // Idempotent v17 migration: terminal_attention for herdr-core terminal agent inbox
    if (prevSchemaVersion < 17) applyMigrationV17(this.db);
    // Idempotent v18 migration: hub_hook_runs + relay_peers
    if (prevSchemaVersion < 18) applyMigrationV18(this.db);
    // Idempotent v19 migration: approval_grants for scoped Soft L2 session/tree/bot grants
    if (prevSchemaVersion < 19) applyMigrationV19(this.db);
    // Idempotent v20 migration: session_worktrees for dynamic multi-repo diff/worktree binding
    if (prevSchemaVersion < 20) applyMigrationV20(this.db);
    // Idempotent v21 migration: external_delegations for cross-profile / cross-hub federation tracking
    if (prevSchemaVersion < 21) applyMigrationV21(this.db);
    // Idempotent v22 migration: session_completion_callbacks for native target-Hub outbound callbacks
    if (prevSchemaVersion < 22) applyMigrationV22(this.db);
    // Idempotent v23 migration: pending_steer_recoveries for exact-once recovery of unconsumed prompt_followup steers
    // Gate at `< 24` to handle historical v23 databases from the mobile branch that shared schema_version=23 before v24 unified them.
    if (prevSchemaVersion < 24) applyMigrationV23(this.db);
    // Idempotent v24 migration: client_devices, sync_changelog, device_push_channels for mobile clients
    if (prevSchemaVersion < 24) applyMigrationV24(this.db);
    // Idempotent v25 migration: inline previews, approval_requests index, event dedup, hub_hooks & sync triggers
    if (prevSchemaVersion < 25) applyMigrationV25(this.db);
    // Idempotent v26 migration: cost_budgets & pending_child_reports.meta_json
    if (prevSchemaVersion < 26) applyMigrationV26(this.db);
    // Idempotent v27 migration: device_push_channels.preferences_json for quiet hours & muted sessions
    if (prevSchemaVersion < 27) applyMigrationV27(this.db);
    // Idempotent v28 migration: memory_card_stats, memory_consolidation_runs & skill_drafts 'memory_promote'
    if (prevSchemaVersion < 28) applyMigrationV28(this.db);
    // Idempotent v29 migration: agent_anomalies.alerted_at for durable cross-restart alert deduplication
    if (prevSchemaVersion < 29) applyMigrationV29(this.db);
    // Idempotent v30 migration: session_events.subagent_id column, composite index & legacy backfill
    if (prevSchemaVersion < 30) applyMigrationV30(this.db, { prevSchemaVersion });
    // Idempotent v31 migration: edge_kind='sidechat' + sidechat_can_run & sidechat_closed columns
    if (prevSchemaVersion < 31) applyMigrationV31(this.db);
    // Idempotent v32 migration: cron_jobs cancellation audit columns (cancelled_at, cancelled_by_session_id, cancel_reason)
    if (prevSchemaVersion < 32) applyMigrationV32(this.db);
    // Idempotent v33 migration: session_races, session_race_lanes, and sessions.{race_id,race_lane_id}
    if (prevSchemaVersion < 33) applyMigrationV33(this.db);
    // Idempotent v34 migration: sessions.{current_mode_id,extra_config_options_json}
    if (prevSchemaVersion < 34) applyMigrationV34(this.db);
    // Idempotent v35 migration: 6 hot composite indexes + external_delegations.remote_lane_session_ids_json
    if (prevSchemaVersion < 35) applyMigrationV35(this.db);
    // Idempotent v36 migration: session_queued_turns + sessions.{queue_paused,queue_pause_reason}
    if (prevSchemaVersion < 36) applyMigrationV36(this.db);
    // Idempotent v37 migration: sessions.tags_json + turn_bookmarks table
    if (prevSchemaVersion < 37) applyMigrationV37(this.db);
    // Idempotent v38 migration: workflow_runs, workflow_stage_runs, and workflow_hook_cooldowns
    if (prevSchemaVersion < 38) applyMigrationV38(this.db);
    // Idempotent v39 migration: Workflow Engine v2 polymorphic stage kinds, outputs, shared worktree, parent wakeup & loopBack iteration_count
    if (prevSchemaVersion < 39) applyMigrationV39(this.db);
    // Idempotent v40 migration: projects.worktree_pool_root & worktrees.worktree_pool_slot for pooled worktree lifecycle
    if (prevSchemaVersion < 40) applyMigrationV40(this.db);
    // Idempotent v41 migration: Knowledge & Memory OS v2 pack scope support in memory_card_stats
    if (prevSchemaVersion < 41) applyMigrationV41(this.db);
    // Idempotent v42 migration: Knowledge & Memory OS v2 Phase 2 (hybrid index, embeddings, live state boards, skill seeds, decision category)
    if (prevSchemaVersion < 42) applyMigrationV42(this.db);
    // Idempotent v43 migration: Knowledge & Memory OS v2 Phase 3 (sleep reflection runs, utility attribution events, draft quality metadata)
    if (prevSchemaVersion < 43) applyMigrationV43(this.db);
    // Idempotent v44 migration: provider_quota_snapshots for instant <50ms SWR quota snapshots across Hub restarts
    if (prevSchemaVersion < 44) applyMigrationV44(this.db);
    // Idempotent v45 migration: sync_changelog triggers for one-shot wakeups (cron_jobs) and delegation wait tables
    if (prevSchemaVersion < 45) applyMigrationV45(this.db);
    // Idempotent v46 migration: sessions.{permission_mode,owner_locked_readonly} zero-downtime ALTER TABLE columns
    if (prevSchemaVersion < 46) applyMigrationV46(this.db);
    // Idempotent v47 migration: relay_peers.scopes_json for opt-in E2EE relay peer scopes
    if (prevSchemaVersion < 47) applyMigrationV47(this.db);
    // Idempotent v48 migration: browser_takeovers.{handoff_kind,launch_mode,auto_resume_on_clear}
    if (prevSchemaVersion < 48) applyMigrationV48(this.db);
    // Idempotent v49 migration: workstreams.{creator_session_id,creator_bot_id}
    if (prevSchemaVersion < 49) applyMigrationV49(this.db);
    // Idempotent v50 migration: sessions.parent_wakeup_mode & jobs.{caller_id,wake_parent}
    if (prevSchemaVersion < 50) applyMigrationV50(this.db);
    // Idempotent v51 migration: generic plugin_states, plugin_snapshots, plugin_kv
    if (prevSchemaVersion < 51) applyMigrationV51(this.db);
    // Idempotent v52 migration: unified CollabRoom persistence + sessions edge_kind='room_lane'
    if (prevSchemaVersion < 52) applyMigrationV52(this.db);

    if (prevSchemaVersion < SCHEMA_VERSION) {
      this.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)")
        .run(String(SCHEMA_VERSION));
    }
  }

  public transaction<T>(fn: () => T): T {
    if (this.transactionDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE;");
      this.transactionDepth = 1;
      try {
        const result = fn();
        this.db.exec("COMMIT;");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // Ignore secondary rollback errors if SQLite already aborted the transaction
        }
        throw err;
      } finally {
        this.transactionDepth = 0;
      }
    }

    const spName = `sp_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${spName};`);
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName};`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
        this.db.exec(`RELEASE SAVEPOINT ${spName};`);
      } catch {
        // Ignore secondary savepoint rollback errors if the enclosing transaction aborted
      }
      throw err;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  public close(): void {
    this.db.close();
  }
}
