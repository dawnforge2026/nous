import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactStore,
  cleanSessionPreviewText,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  deriveAutoSessionTitle,
  GuardrailError,
  IdempotencyConflictError,
  OutboxWorker,
} from "./index.js";

function setupEngine() {
  const db = new CoreDatabase(":memory:");
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(db, bus);

  orch.upsertNode({
    id: "node-1",
    name: "Linux Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_ed25519_test",
    capabilities: {
      acpProviders: ["codex-acp", "claude-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "bwrap",
      cow: "reflink",
    },
    allowedRoots: ["/workspace"],
  });

  const bot = orch.createBot({
    id: "bot-dev",
    name: "dev-bot",
    defaultNodeId: "node-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5-codex",
    maxDelegationDepth: 2,
    tokenBudgetPerRoot: 100_000,
    homeDir: "/home/test/.nous/bots/dev",
  });

  return { db, bus, orch, bot };
}

describe("@nous/core-engine", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("enforces idempotency via mutation_receipts and rejects payload mismatch", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });

    const r1 = orch.submitTurn({
      callerId: "feishu",
      requestId: "om_dup_1",
      sessionId: sess.id,
      userPrompt: "Implement feature A",
      cwd: "/workspace/repo",
    });
    const r2 = orch.submitTurn({
      callerId: "feishu",
      requestId: "om_dup_1",
      sessionId: sess.id,
      userPrompt: "Implement feature A",
      cwd: "/workspace/repo",
    });

    expect(r1.deduplicated).toBe(false);
    expect(r2.deduplicated).toBe(true);
    expect(r2.runId).toBe(r1.runId);

    expect(() =>
      orch.submitTurn({
        callerId: "feishu",
        requestId: "om_dup_1",
        sessionId: sess.id,
        userPrompt: "DIFFERENT PAYLOAD",
        cwd: "/workspace/repo",
      }),
    ).toThrow(IdempotencyConflictError);

    db.close();
  });

  it("keeps ephemeral text_delta off SQLite while enforcing generation fencing", () => {
    const { db, bus, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });
    const deltas: string[] = [];
    bus.onDelta((d) => deltas.push(d.delta.text));

    const { runId, generation } = orch.submitTurn({
      callerId: "cli",
      requestId: "req-1",
      sessionId: sess.id,
      userPrompt: "Fix 飞书卡片 按钮截断",
      cwd: "/workspace/repo",
    });

    // Stream 50 deltas: must hit EventBus, NOT SQLite session_events
    for (let i = 0; i < 50; i++) {
      const res = orch.ingestTurnEvent({
        sessionId: sess.id,
        runId,
        generation,
        event: { type: "text_delta", text: `chunk-${i}` },
      });
      expect(res.accepted).toBe(true);
    }
    expect(deltas).toHaveLength(50);

    const dbEventsBeforeDone = orch.listSessionEvents(sess.id);
    expect(dbEventsBeforeDone).toHaveLength(1); // Only user_msg persisted!

    // Cancel bumps generation -> stale events from old generation MUST be dropped!
    orch.cancelSessionTree(sess.id, "stop_now");
    const stale = orch.ingestTurnEvent({
      sessionId: sess.id,
      runId,
      generation,
      event: { type: "done", finalText: "zombie output" },
    });
    expect(stale.accepted).toBe(false);
    expect(stale.reason).toBe("stale_generation");

    db.close();
  });

  it("reconciles node reconnects without blindly replaying missing in-flight turns", () => {
    const { db, orch, bot } = setupEngine();
    const sAlive = orch.createSession({ botId: bot.id });
    const sDead = orch.createSession({ botId: bot.id });

    const tAlive = orch.submitTurn({
      callerId: "cli",
      requestId: "r-alive",
      sessionId: sAlive.id,
      userPrompt: "Long build",
      cwd: "/workspace/a",
    });
    const tDead = orch.submitTurn({
      callerId: "cli",
      requestId: "r-dead",
      sessionId: sDead.id,
      userPrompt: "Crashed run",
      cwd: "/workspace/b",
    });

    // Claim both as inflight and mark jobs running
    orch.claimPendingOutbox("turn", 10);
    orch.ingestTurnEvent({
      sessionId: sAlive.id,
      runId: tAlive.runId,
      generation: tAlive.generation,
      event: { type: "text_delta", text: "running..." },
    });
    orch.ingestTurnEvent({
      sessionId: sDead.id,
      runId: tDead.runId,
      generation: tDead.generation,
      event: { type: "text_delta", text: "about to die..." },
    });

    // Node reconnects reporting ONLY sAlive's runId still running
    const summary = orch.reconcileNodeRuns("node-1", [
      { runId: tAlive.runId, sessionId: sAlive.id, generation: tAlive.generation, lastEventSeq: 3 },
    ]);

    expect(summary.reattachedRunIds).toEqual([tAlive.runId]);
    expect(summary.retiredRunIds).toEqual([tDead.runId]);
    expect(orch.getSession(sAlive.id)?.status).toBe("running");
    expect(orch.getSession(sDead.id)?.status).toBe("interrupted_unknown");

    // Verify dead turn outbox effect is retired, NOT pending for blind replay
    expect(orch.claimPendingOutbox("turn", 10)).toHaveLength(0);

    db.close();
  });

  it("isolates control lane from hung turn lane in multi-lane OutboxWorker", async () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });
    const worker = new OutboxWorker(orch);

    let releaseHungTurn!: () => void;
    const hungPromise = new Promise<void>((r) => {
      releaseHungTurn = r;
    });
    const executed: string[] = [];

    worker.register("node.run_turn", async () => {
      executed.push("turn_started");
      await hungPromise;
      return { keepInflight: true };
    });
    worker.register("node.cancel", async () => {
      executed.push("control_cancel_delivered");
      return {};
    });

    orch.submitTurn({
      callerId: "cli",
      requestId: "req-hung",
      sessionId: sess.id,
      userPrompt: "Hang forever",
      cwd: "/workspace",
    });

    // Start draining turn lane (it will hang)
    const turnDrain = worker.drainLane("turn");
    await new Promise((r) => setTimeout(r, 15));
    expect(executed).toEqual(["turn_started"]);

    // Issue cancel -> goes to 'control' lane and MUST drain immediately even while 'turn' is hung!
    orch.cancelSessionTree(sess.id);
    const controlCount = await worker.drainLane("control");
    expect(controlCount).toBe(1);
    expect(executed).toEqual(["turn_started", "control_cancel_delivered"]);

    releaseHungTurn();
    await turnDrain;
    db.close();
  });

  it("enforces delegation depth, cycle detection, and root token budget circuit breakers", () => {
    const { db, orch, bot } = setupEngine();
    const root = orch.createSession({ botId: bot.id, entityKey: "PR-42" });

    // Cycle detection on same (botId, entityKey)
    expect(() =>
      orch.createSession({ botId: bot.id, parentSessionId: root.id, entityKey: "PR-42" }),
    ).toThrow(GuardrailError);

    // Depth limit (bot.maxDelegationDepth = 2)
    const child1 = orch.createSession({ botId: bot.id, parentSessionId: root.id, entityKey: "SUB-1" });
    const child2 = orch.createSession({ botId: bot.id, parentSessionId: child1.id, entityKey: "SUB-2" });
    expect(child2.delegationDepth).toBe(2);
    expect(() =>
      orch.createSession({ botId: bot.id, parentSessionId: child2.id, entityKey: "SUB-3" }),
    ).toThrow(GuardrailError);

    // Token budget circuit breaker (budget = 100_000)
    const t = orch.submitTurn({
      callerId: "cli",
      requestId: "tok-1",
      sessionId: child1.id,
      userPrompt: "Burn tokens",
      cwd: "/workspace",
    });
    orch.ingestTurnEvent({
      sessionId: child1.id,
      runId: t.runId,
      generation: t.generation,
      event: { type: "usage", inputTokens: 85_000, cachedTokens: 0, outputTokens: 20_000 },
    });

    // Context window assessment on 200k window -> 85k is ok; bump to 170k -> hard_rollover
    expect(orch.assessRollover(child1.id).level).toBe("ok");
    orch.ingestTurnEvent({
      sessionId: child1.id,
      runId: t.runId,
      generation: t.generation,
      event: { type: "usage", inputTokens: 170_000, cachedTokens: 0, outputTokens: 1000 },
    });
    expect(orch.assessRollover(child1.id).level).toBe("hard_rollover");

    // Root tree now > 100_000 budget -> further submits blocked!
    expect(() =>
      orch.submitTurn({
        callerId: "cli",
        requestId: "tok-2",
        sessionId: root.id,
        userPrompt: "Should trip budget",
        cwd: "/workspace",
      }),
    ).toThrow(GuardrailError);

    db.close();
  });

  it("clears nativeSessionRef on rollback when provider lacks native rollback, and supports Chinese FTS5 + ArtifactStore", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });
    const t = orch.submitTurn({
      callerId: "cli",
      requestId: "fts-1",
      sessionId: sess.id,
      userPrompt: "修复飞书卡片按钮截断问题",
      cwd: "/workspace",
    });

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t.runId,
      generation: t.generation,
      event: {
        type: "done",
        finalText: "已在 EventSink 中修复多泳道调度并解决飞书卡片渲染问题。",
        nativeSessionRef: "native-sess-xyz",
      },
    });

    expect(orch.getSession(sess.id)?.nativeSessionRef).toBe("native-sess-xyz");

    // Bilingual FTS5 trigram + 2-char fallback (deduplicated to 1 best match per session with <mark> snippet)
    const ftsCn = orch.searchHistory("飞书卡片");
    expect(ftsCn).toHaveLength(1);
    expect(ftsCn[0]?.snippet).toContain("<mark>");
    expect(orch.searchHistory("EventSink")).toHaveLength(1);
    const fts2Char = orch.searchHistory("飞书");
    expect(fts2Char).toHaveLength(1);
    expect(fts2Char[0]?.snippet).toContain("<mark>飞书</mark>");

    // Non-native rollback MUST clear nativeSessionRef to prevent split-brain
    const rolled = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 0,
      supportsNativeRollback: false,
    });
    expect(rolled.nativeSessionRef).toBeNull();
    expect(rolled.turnCount).toBe(0);

    // ArtifactStore HMAC signing & reading
    const blobDir = join(tmpdir(), `nous-art-${Date.now()}`);
    tempDirs.push(blobDir);
    const store = new ArtifactStore(db, blobDir, "test-secret-key");
    const art = store.put({ data: Buffer.from("png-bytes"), mimeType: "image/png", sessionId: sess.id });
    const token = store.signToken(art.id, 60_000);
    expect(store.verifyToken(art.id, token)).toBe(true);
    expect(store.verifyToken(art.id, `${token}tampered`)).toBe(false);
    expect(store.readBytes(art.id)?.data.toString()).toBe("png-bytes");

    db.close();
  });

  it("P1-1 & P1-2: rejects invalid bot slugs in createBot and binds active job permission_level to block group-chat L0 concurrent escalation", () => {
    const { db, orch, bot } = setupEngine();

    // P1-1: createBot strictly rejects path-traversal or slash slugs
    for (const badSlug of ["../evil", "a/b", "Bot_Upper", "-dash"]) {
      expect(() =>
        orch.createBot({
          name: `Bad ${badSlug}`,
          slug: badSlug,
          defaultNodeId: "node-1",
          defaultProvider: "agy-acp",
          defaultModel: "mock-v1",
          homeDir: "/tmp/bot",
        }),
      ).toThrow(/Invalid bot slug/);
    }

    // P1-2: Non-owner L0 turn is active/in-flight on a shared group session while owner queues L1 turn
    const groupSess = orch.createSession({ botId: bot.id, entityKey: "group-chat-1" });
    const l0Turn = orch.submitTurn({
      callerId: "feishu",
      requestId: "msg-guest-l0",
      sessionId: groupSess.id,
      userPrompt: "Guest read-only request",
      cwd: "/workspace",
      permissionLevel: "L0",
    });

    // Claim L0 turn in outbox -> marks job running
    const claimedL0 = orch.claimPendingOutbox("turn", 5);
    expect(claimedL0).toHaveLength(1);
    expect(claimedL0[0]?.runId).toBe(l0Turn.runId);
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L0");

    // Owner sends L1 message to the SAME group session while L0 turn is still running!
    const l1Turn = orch.submitTurn({
      callerId: "feishu",
      requestId: "msg-owner-l1",
      sessionId: groupSess.id,
      userPrompt: "Owner privileged request",
      cwd: "/workspace",
      permissionLevel: "L1",
    });

    // Latest user_msg event is now L1, but the actively executing job is STILL L0 -> MUST stay L0!
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L0");

    // Once L0 job completes, the queued L1 job becomes next -> effective permission transitions to L1
    orch.ingestTurnEvent({
      sessionId: groupSess.id,
      runId: l0Turn.runId,
      generation: l0Turn.generation,
      event: { type: "done", finalText: "L0 done" },
    });
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L1");

    // Claim and finish L1 job cleanly
    const claimedL1 = orch.claimPendingOutbox("turn", 5);
    expect(claimedL1).toHaveLength(1);
    expect(claimedL1[0]?.runId).toBe(l1Turn.runId);
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L1");

    db.close();
  });

  it("PR #15 P1-1/P2-1/P2-3: supports afterSeq/tail event pagination, tail-based rollover brief, updateBot, session titles, and pre-v0.5.4 DB migration", () => {
    const { db, orch, bot } = setupEngine();

    // 1. updateBot updates model, effort, policy, acpPermissionPolicy, skills, and mcpServers
    const updatedBot = orch.updateBot(bot.name, {
      defaultModel: "gemini-2.5-pro",
      defaultEffort: "high",
      permissionPolicy: "L2",
      acpPermissionPolicy: "bypass",
      enabledSkills: ["skill-a", "skill-b"],
      mcpServers: [{ type: "http", name: "custom-mcp", url: "http://127.0.0.1:9999/mcp", headers: [] }],
    });
    expect(updatedBot?.defaultModel).toBe("gemini-2.5-pro");
    expect(updatedBot?.defaultEffort).toBe("high");
    expect(updatedBot?.permissionPolicy).toBe("L2");
    expect(updatedBot?.acpPermissionPolicy).toBe("bypass");
    expect(updatedBot?.enabledSkills).toEqual(["skill-a", "skill-b"]);
    expect(updatedBot?.mcpServers).toHaveLength(1);
    expect(orch.updateBot("non-existent-bot", { defaultModel: "x" })).toBeNull();

    // 2. Session title creation, update, and >100-event pagination (afterSeq & tail)
    const sess = orch.createSession({
      botId: bot.id,
      title: "Initial Migration Run",
      contextWindowTokens: 1000,
    });
    expect(sess.title).toBe("Initial Migration Run");
    expect(orch.updateSessionTitle(sess.id, "Updated Migration Run")?.title).toBe("Updated Migration Run");

    // Emit 120 turns (240+ events) to test tail & afterSeq pagination and rollover continuity brief
    for (let i = 1; i <= 60; i++) {
      const t = orch.submitTurn({
        callerId: "test",
        requestId: `page-${i}`,
        sessionId: sess.id,
        cwd: "/workspace",
        userPrompt: `Step prompt #${i}`,
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: t.runId,
        generation: t.generation,
        event: { type: "done", finalText: `Step answer #${i}` },
      });
    }

    const tail5 = orch.listSessionEvents(sess.id, { tail: 5 });
    expect(tail5).toHaveLength(5);
    // Chronological order (seq ASC)
    for (let i = 1; i < tail5.length; i++) {
      expect(tail5[i]!.seq).toBeGreaterThan(tail5[i - 1]!.seq);
    }
    expect(JSON.stringify(tail5)).toContain("Step answer #60");

    // Incremental afterSeq cursor pagination
    const cursor = tail5[1]!.seq;
    const afterCursor = orch.listSessionEvents(sess.id, { afterSeq: cursor, limit: 10 });
    expect(afterCursor.map((e) => e.seq)).toEqual(tail5.slice(2).map((e) => e.seq));

    // 3. Hard rollover on >100-event session MUST include latest turn #60 in continuityBrief and preserve title
    db.db.prepare("UPDATE sessions SET last_turn_input_tokens = 900 WHERE id = ?").run(sess.id);
    const rolled = orch.submitTurn({
      callerId: "test",
      requestId: "rollover-latest",
      sessionId: sess.id,
      cwd: "/workspace",
      userPrompt: "Continue after rollover",
    });
    expect(rolled.rolledOverFrom).toBe(sess.id);
    const successor = orch.getSession(rolled.sessionId)!;
    expect(successor.title).toBe("Updated Migration Run");
    expect(successor.continuityBrief).toContain("Step answer #60");
    db.close();

    // 4. Pre-v0.5.4 SQLite DB migration test (tables lacking sessions.title & cron_jobs.timezone)
    const legacyDbPath = join(tmpdir(), `nous-legacy-v053-${Date.now()}.sqlite`);
    tempDirs.push(legacyDbPath, `${legacyDbPath}-wal`, `${legacyDbPath}-shm`);
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3');
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, worktree_id TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT 'medium', context_window_tokens INTEGER NOT NULL DEFAULT 200000,
        last_turn_input_tokens INTEGER NOT NULL DEFAULT 0, native_session_ref TEXT,
        generation INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle',
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE cron_jobs (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cron_expression TEXT NOT NULL,
        kind TEXT NOT NULL, bot_id TEXT, session_id TEXT, cwd TEXT, prompt TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, last_run_at INTEGER, created_at INTEGER NOT NULL
      );
    `);
    rawDb.close();

    const migratedDb = new CoreDatabase(legacyDbPath);
    const sessCols = (
      migratedDb.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    const cronCols = (
      migratedDb.db.prepare("PRAGMA table_info(cron_jobs)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(sessCols).toContain("title");
    expect(sessCols).toContain("source");
    expect(sessCols).toContain("project_id");
    expect(sessCols).toContain("worktree_path");
    expect(sessCols).toContain("branch_name");
    expect(cronCols).toContain("timezone");
    migratedDb.close();
  });

  it("PR #16: supports Projects CRUD, auto-derived session titles, worktree metadata, and unified Inbox queries", () => {
    const db = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(db);

    orch.upsertNode({
      id: "node-1",
      name: "Dev Machine",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk-1",
      capabilities: { acpProviders: ["agy-acp"], herdrCore: true, agentBrowser: true, osSandbox: "seatbelt", cow: "apfs" },
      allowedRoots: ["/workspace"],
    });
    const bot = orch.createBot({
      name: "Builder",
      defaultNodeId: "node-1",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      homeDir: "/workspace",
    });

    // Projects CRUD
    const proj = orch.createProject({
      name: "demo-repo",
      nodeId: "node-1",
      repoPath: "/workspace/demo-repo",
      defaultBranch: "dev",
      defaultBotId: bot.id,
    });
    expect(proj.id.startsWith("proj_")).toBe(true);
    expect(orch.listProjects()).toHaveLength(1);

    const updatedProj = orch.updateProject(proj.id, { defaultBranch: "main" });
    expect(updatedProj?.defaultBranch).toBe("main");

    // Session with project & worktree metadata + auto-derived title on first turn
    const sess = orch.createSession({
      botId: bot.id,
      projectId: proj.id,
      worktreeId: "wt_1",
      worktreePath: "/workspace/.nous-worktrees/demo-feat",
      branchName: "feat/cockpit",
      source: "desktop",
    });
    expect(sess.title).toBeNull();
    expect(sess.source).toBe("desktop");
    expect(sess.projectId).toBe(proj.id);
    expect(sess.worktreePath).toBe("/workspace/.nous-worktrees/demo-feat");

    const turn = orch.submitTurn({
      callerId: "cockpit",
      requestId: "auto-title-1",
      sessionId: sess.id,
      userPrompt: "请帮我检查快照上传逻辑并修复回归问题\n附带日志如下",
    });
    const afterTurn = orch.getSession(sess.id)!;
    expect(afterTurn.title).toBe("请帮我检查快照上传逻辑并修复回归问题");

    // Pending approval appears in Needs You inbox and disappears once resolved
    orch.recordApprovalRequest({
      approvalId: "appr_inbox_1",
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "execute",
      summary: "Run git push",
      commandPreview: "git push origin feat/cockpit",
      createdAt: Date.now(),
    });
    expect(orch.listPendingApprovals()).toHaveLength(1);
    expect(orch.listPendingApprovals()[0]?.commandPreview).toBe("git push origin feat/cockpit");

    orch.resolveApproval({
      approvalId: "appr_inbox_1",
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
    });
    expect(orch.listPendingApprovals()).toHaveLength(0);

    // Failed job appears in listRecentFailedJobs
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "error", code: "TEST_FAIL", message: "Simulated error", retryable: false },
    });
    expect(orch.listRecentFailedJobs()).toHaveLength(1);
    expect(orch.listRecentFailedJobs()[0]?.errorText).toBe("Simulated error");

    expect(orch.deleteProject(proj.id)).toBe(true);
    expect(orch.listProjects()).toHaveLength(0);
    db.close();
  });

  it("PR #17: strips protocol wrappers in deriveAutoSessionTitle/previews, backfills untitled sessions, supports archive/pin/delete, child_report, FTS5 snippet dedup, and turn-0/superseded rollback", () => {
    // 1. Wrapper stripping
    expect(
      deriveAutoSessionTitle(
        "[TIER:fast] 【来自主人私聊 · 发送者=Alice】\n## 帮我排查 **CI 构建失败** 原因\n（执行说明：若需外发请附带 <!-- OUTBOUND_DRAFT {\"x\":1} -->）",
      ),
    ).toBe("帮我排查 CI 构建失败 原因");
    expect(deriveAutoSessionTitle("[CHILD_REPORT from worker (session=s1, status=succeeded)]\nDone")).toBeNull();
    expect(
      cleanSessionPreviewText("结果已完成 <!-- OUTBOUND_DRAFT {\"draft\":true} -->"),
    ).toBe("结果已完成");

    const { db, orch, bot } = setupEngine();

    // 2. Startup backfill for legacy untitled sessions
    const legacy = orch.createSession({ botId: bot.id });
    orch.submitTurn({
      callerId: "test",
      requestId: "pr17-leg-1",
      sessionId: legacy.id,
      userPrompt: "【来自群聊】排查内存泄漏问题（执行说明：不要泄露密钥）",
    });
    // Simulate legacy pre-v0.6.1 DB row where title was NULL
    db.db.prepare("UPDATE sessions SET title = NULL WHERE id = ?").run(legacy.id);
    expect(orch.getSession(legacy.id)?.title).toBeNull();
    const backfilled = orch.backfillAutoSessionTitles();
    expect(backfilled).toBe(1);
    expect(orch.getSession(legacy.id)?.title).toBe("排查内存泄漏问题");
    // Idempotent second run
    expect(orch.backfillAutoSessionTitles()).toBe(0);

    // 3. Clean previews + child_report event kind + archive/pin sorting
    const s2 = orch.createSession({ botId: bot.id });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "pr17-s2-1",
      sessionId: s2.id,
      userPrompt: "[TIER:pro] 请优化检索性能并添加去重",
    });
    orch.ingestTurnEvent({
      sessionId: s2.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "done",
        finalText: "检索性能已优化完成 <!-- OUTBOUND_DRAFT {\"channel\":\"demo\"} -->",
      },
    });
    const t2 = orch.submitTurn({
      callerId: "hub:child_wakeup",
      requestId: "pr17-s2-child",
      sessionId: s2.id,
      userPrompt: "[CHILD_REPORT from helper (session=s_child, status=succeeded)]\n子任务检索性能压测通过",
      eventKind: "child_report",
      eventMeta: {
        reports: [{ childSessionId: "s_child", botName: "helper", status: "succeeded", summaryText: "子任务检索性能压测通过" }],
      },
    });
    orch.ingestTurnEvent({
      sessionId: s2.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "已汇总检索性能压测报告" },
    });

    const eventsS2 = orch.listSessionEvents(s2.id);
    expect(eventsS2.some((e) => e.kind === "child_report")).toBe(true);

    // Pin legacy so it sorts first, archive s2
    orch.updateSession(legacy.id, { pinned: true });
    orch.updateSession(s2.id, { archived: true });
    const allSessions = orch.listSessions();
    expect(allSessions[0]?.id).toBe(legacy.id);
    expect(allSessions[0]?.pinned).toBe(true);
    expect(allSessions[0]?.firstUserPreview).toBe("排查内存泄漏问题");
    const s2Listed = allSessions.find((s) => s.id === s2.id)!;
    expect(s2Listed.archived).toBe(true);
    expect(s2Listed.firstUserPreview).toBe("请优化检索性能并添加去重");
    expect(s2Listed.lastMessagePreview).toBe("已汇总检索性能压测报告");
    expect(orch.listSessions({ archived: false }).map((s) => s.id)).toEqual([legacy.id]);
    expect(orch.listSessions({ archived: true }).map((s) => s.id)).toEqual([s2.id]);

    // 4. FTS5 search with snippet() + dedup by sessionId + turnIndex + sessionTitle
    // s2 has 3 indexed messages containing "检索性能" — search MUST deduplicate to 1 hit for s2!
    const hits = orch.searchSessionEvents("检索性能", 20);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sessionId: s2.id,
      sessionTitle: "请优化检索性能并添加去重",
    });
    expect(hits[0]?.snippet).toContain("<mark>");
    expect(hits[0]?.turnIndex).toBeGreaterThanOrEqual(1);

    // 5. Rollback to turn 1 -> superseded events hidden, continuing never collides; rollback to turn 0 (HEAD)
    const rb1 = orch.prepareRollback({
      sessionId: s2.id,
      targetTurn: 1,
      supportsNativeRollback: false,
      refName: "refs/agentos/checkpoints/s2/turn/1",
      restoredFiles: 4,
    });
    expect(rb1.turnCount).toBe(1);
    const afterRb1 = orch.listSessionEvents(s2.id);
    expect(afterRb1.some((e) => e.turnIndex === 2)).toBe(false);
    expect(afterRb1.some((e) => e.kind === "rollback" && e.turnIndex === 1)).toBe(true);

    // Continue from turn 1 -> creates new turn 2 cleanly without colliding with old turn 2!
    const t2New = orch.submitTurn({
      callerId: "test",
      requestId: "pr17-s2-new-t2",
      sessionId: s2.id,
      userPrompt: "全新分支第2轮提问",
    });
    expect(t2New.turnIndex).toBe(2);
    const afterContinue = orch.listSessionEvents(s2.id);
    const turn2Prompts = afterContinue.filter(
      (e) => e.turnIndex === 2 && (e.kind === "user_msg" || e.kind === "child_report"),
    );
    expect(turn2Prompts).toHaveLength(1);
    expect((turn2Prompts[0]?.payload as { text: string }).text).toBe("全新分支第2轮提问");

    // Rollback to turn 0 (HEAD baseline)
    const rb0 = orch.prepareRollback({
      sessionId: s2.id,
      targetTurn: 0,
      supportsNativeRollback: false,
      refName: "HEAD",
    });
    expect(rb0.turnCount).toBe(0);
    const afterRb0 = orch.listSessionEvents(s2.id);
    expect(afterRb0.filter((e) => e.turnIndex > 0)).toHaveLength(0);
    expect(afterRb0.some((e) => e.kind === "rollback" && e.turnIndex === 0)).toBe(true);

    // 6. Delete session cascades child delegation sessions cleanly
    const childSess = orch.createSession({ botId: bot.id, parentSessionId: s2.id });
    const delRes = orch.deleteSession(s2.id);
    expect(delRes.deleted).toBe(true);
    expect(delRes.deletedSessionIds).toContain(s2.id);
    expect(delRes.deletedSessionIds).toContain(childSess.id);
    expect(orch.getSession(s2.id)).toBeNull();
    expect(orch.getSession(childSess.id)).toBeNull();

    // 7. Delete bot cascades cleanly
    const delBot = orch.deleteBot(bot.id);
    expect(delBot.deleted).toBe(true);
    expect(orch.getBot(bot.id)).toBeNull();
    expect(orch.getSession(legacy.id)).toBeNull();

    db.close();
  });
});
