import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BrowserProfileMetaSchema,
  BrowserTakeoverRecordSchema,
  RolloverChainResponseSchema,
  TaskTraceResponseSchema,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
} from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactStore,
  buildDeterministicContinuityBrief,
  cleanSessionPreviewText,
  CONTROL_OUTBOX_MAX_ATTEMPTS,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  DEFAULT_CONTINUITY_BRIEF_MAX_CHARS,
  DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
  deriveAutoSessionTitle,
  GuardrailError,
  IdempotencyConflictError,
  MAX_CONTINUITY_BRIEF_MAX_CHARS,
  MIN_CONTINUITY_BRIEF_MAX_CHARS,
  OUTBOX_MAX_BACKOFF_MS,
  OutboxWorker,
  redactContinuitySecrets,
  resolveContinuityBrief,
  resolveContinuityBriefMaxChars,
  resolveDefaultContextWindowTokens,
  resolveRolloverStepThresholds,
  sanitizeSessionTitle,
  SCHEMA_VERSION,
  stripPriorBriefMarkers,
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
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ensure remaining temp dirs still get cleaned up
      }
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
    bus.onDelta((d) => {
      if (d.delta.type === "text_delta" || d.delta.type === "thinking_delta") {
        deltas.push(d.delta.text);
      }
    });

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
    const child1 = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      entityKey: "SUB-1",
      contextWindowTokens: 200_000,
    });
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

    // ArtifactStore HMAC signing & reading (default 24h TTL + custom ttlMs override)
    const blobDir = join(tmpdir(), `nous-art-${Date.now()}`);
    tempDirs.push(blobDir);
    const store = new ArtifactStore(db, blobDir, "test-secret-key");
    const art = store.put({ data: Buffer.from("png-bytes"), mimeType: "image/png", sessionId: sess.id });
    const defaultToken = store.signToken(art.id);
    const defaultExp = Number(defaultToken.split(".")[0]);
    expect(defaultExp - Date.now()).toBeGreaterThan(23 * 60 * 60_000);
    expect(store.verifyToken(art.id, defaultToken)).toBe(true);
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
  }, 20_000);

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

  it("v0.7.0: idempotently migrates pre-v7 SQLite DB to schema v7 with workstreams, docs, FTS5, batches, and indexes", () => {
    const legacyV6Path = join(tmpdir(), `nous-legacy-v6-${Date.now()}.sqlite`);
    tempDirs.push(legacyV6Path, `${legacyV6Path}-wal`, `${legacyV6Path}-shm`);
    const rawDb = new DatabaseSync(legacyV6Path);
    rawDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '6');
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT,
        worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'medium',
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle',
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT,
        archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY, node_id TEXT NOT NULL, repo_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL, branch TEXT NOT NULL, base_ref TEXT NOT NULL,
        cow_strategy TEXT NOT NULL DEFAULT 'none', status TEXT NOT NULL DEFAULT 'active',
        last_used_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE pending_child_reports (
        id TEXT PRIMARY KEY, parent_session_id TEXT NOT NULL, child_session_id TEXT NOT NULL,
        bot_name TEXT NOT NULL, status TEXT NOT NULL, summary_text TEXT NOT NULL,
        created_at INTEGER NOT NULL, consumed_at INTEGER
      );
    `);
    rawDb.close();

    const migrated = new CoreDatabase(legacyV6Path);
    const meta = migrated.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7);

    const sessionCols = (
      migrated.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(sessionCols).toContain("workstream_id");
    expect(sessionCols).toContain("stage_tag");
    expect(sessionCols).toContain("context_mode");

    const worktreeCols = (
      migrated.db.prepare("PRAGMA table_info(worktrees)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(worktreeCols).toContain("workstream_id");
    expect(worktreeCols).toContain("project_id");

    const reportCols = (
      migrated.db.prepare("PRAGMA table_info(pending_child_reports)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(reportCols).toContain("batch_id");

    const tables = (
      migrated.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((t) => t.name);
    expect(tables).toContain("workstreams");
    expect(tables).toContain("workstream_docs");
    expect(tables).toContain("workstream_fts");
    expect(tables).toContain("delegation_batches");

    const indexes = (
      migrated.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
    ).map((i) => i.name);
    expect(indexes).toContain("idx_workstreams_status");
    expect(indexes).toContain("idx_sessions_workstream");
    expect(indexes).toContain("idx_worktrees_workstream");
    expect(indexes).toContain("idx_delegation_batches_parent");
    migrated.close();

    // Opening a second time must be completely idempotent
    const reopened = new CoreDatabase(legacyV6Path);
    const meta2 = reopened.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(meta2.value).toBe(String(SCHEMA_VERSION));
    reopened.close();
  }, 20_000);

  it("v0.7.0: supports Workstream CRUD, 8KiB brief cap, Docs CRUD + 64KiB cap, bilingual FTS5 search, archive/reopen, and deleteBot coordinator cleanup", () => {
    const { db, orch, bot } = setupEngine();

    // Bot description & defaultProjectId persistence in config_json
    const coordBot = orch.createBot({
      id: "bot-coord",
      name: "coordinator-bot",
      description: "负责跨端需求拆解与验收",
      defaultProjectId: "proj_future_1",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/home/test/.nous/bots/coord",
    });
    expect(coordBot.description).toBe("负责跨端需求拆解与验收");
    expect(coordBot.defaultProjectId).toBe("proj_future_1");

    const updatedCoord = orch.updateBot(coordBot.id, {
      description: "主控协调者",
      defaultProjectId: null,
    });
    expect(updatedCoord?.description).toBe("主控协调者");
    expect(updatedCoord?.defaultProjectId).toBeNull();

    // Reject unknown coordinatorBotId and oversized briefMd (> 8 KiB UTF-8)
    expect(() =>
      orch.createWorkstream({ title: "Invalid Coord", coordinatorBotId: "bot-missing" }),
    ).toThrow(GuardrailError);
    // 2800 Chinese chars = 8400 UTF-8 bytes > 8192 bytes even though .length < 8192!
    expect(() =>
      orch.createWorkstream({ title: "Too Large Brief", briefMd: "中".repeat(2800) }),
    ).toThrow(/8192/);

    // Create two workstreams
    const ws1 = orch.createWorkstream({
      title: "支付网关重构 PaymentGateway",
      coordinatorBotId: coordBot.id,
      briefMd: "## 目标\n统一 iOS / Android / Web 的 CheckoutFlow 契约。",
      tags: ["payment", "cross-platform", "payment"],
    });
    expect(ws1.id.startsWith("ws_")).toBe(true);
    expect(ws1.status).toBe("active");
    expect(ws1.coordinatorBotId).toBe(coordBot.id);
    expect(ws1.tags).toEqual(["payment", "cross-platform"]);
    expect(ws1.archivedAt).toBeNull();

    const ws2 = orch.createWorkstream({
      title: "冷启动性能优化",
      briefMd: "将首屏 TTI 压低至 300ms 以内。",
      tags: ["perf"],
    });

    // Update workstream + 8KiB brief cap enforcement
    expect(() =>
      orch.updateWorkstream(ws1.id, { briefMd: "a".repeat(WORKSTREAM_BRIEF_MAX_BYTES + 1) }),
    ).toThrow(/8192/);
    const ws1Updated = orch.updateWorkstream(ws1.id, {
      briefMd: "## 目标\n统一 iOS / Android / Web 的 CheckoutFlow 契约与回调验签。",
    })!;
    expect(ws1Updated.briefMd).toContain("回调验签");

    // Docs CRUD + 64KiB cap + invalid slug + UTF-8 byteSize
    expect(() =>
      orch.upsertWorkstreamDoc(ws1.id, "Bad Slug!", { title: "Bad", contentMd: "hello" }),
    ).toThrow();
    expect(() =>
      orch.upsertWorkstreamDoc(ws1.id, "api-spec", {
        title: "Huge Doc",
        contentMd: "x".repeat(WORKSTREAM_DOC_MAX_BYTES + 1),
      }),
    ).toThrow(/65536/);

    const doc1 = orch.upsertWorkstreamDoc(ws1.id, "api-contract", {
      title: "后端支付接口契约",
      contentMd: "POST /v2/checkout — 返回签名票据",
      authorBotId: coordBot.id,
    });
    expect(doc1.slug).toBe("api-contract");
    expect(doc1.byteSize).toBe(Buffer.byteLength(doc1.contentMd, "utf8"));

    // Upsert preserves doc id and updates content
    const doc1v2 = orch.upsertWorkstreamDoc(ws1.id, "api-contract", {
      title: "后端支付接口契约 v2",
      contentMd: "POST /v2/checkout — 返回签名票据与幂等键",
      authorBotId: coordBot.id,
    });
    expect(doc1v2.id).toBe(doc1.id);
    expect(doc1v2.title).toBe("后端支付接口契约 v2");

    const docSummaries = orch.listWorkstreamDocs(ws1.id);
    expect(docSummaries).toHaveLength(1);
    expect(docSummaries[0]?.byteSize).toBe(Buffer.byteLength(doc1v2.contentMd, "utf8"));
    expect(orch.getWorkstreamDoc(ws1.id, "api-contract")?.contentMd).toBe(doc1v2.contentMd);

    // Attach sessions (one idle, one running) and active worktree to ws1
    const sIdle = orch.createSession({ botId: bot.id, workstreamId: ws1.id, stageTag: "impl" });
    const sRunning = orch.createSession({ botId: bot.id, workstreamId: ws1.id, stageTag: "review", contextMode: "minimal" });
    orch.submitTurn({
      callerId: "test",
      requestId: "ws-running-1",
      sessionId: sRunning.id,
      userPrompt: "Review checkout diff",
    });
    const wt = orch.recordWorktree({
      nodeId: "node-1",
      workstreamId: ws1.id,
      repoPath: "/workspace/payment-repo",
      worktreePath: "/workspace/.nous-worktrees/ws1-pay",
      branch: "feat/pay-v2",
      baseRef: "main",
      cowStrategy: "reflink",
    });

    // listWorkstreams counts
    const listedBefore = orch.listWorkstreams();
    const ws1Summary = listedBefore.find((w) => w.id === ws1.id)!;
    expect(ws1Summary.activeSessionCount).toBe(2);
    expect(ws1Summary.totalSessionCount).toBe(2);
    expect(ws1Summary.activeWorktreeCount).toBe(1);
    expect(ws1Summary.docCount).toBe(1);

    // Archive ws1: closureSummary cap check, sets archived=1 & closes idle (keeps running running!)
    expect(() =>
      orch.archiveWorkstream(ws1.id, { closureSummary: "z".repeat(WORKSTREAM_CLOSURE_MAX_BYTES + 1) }),
    ).toThrow(GuardrailError);

    const archivedRes = orch.archiveWorkstream(ws1.id, {
      closureSummary: "已完成支付网关迁移，Webhook 验签灰度上线 100%。",
      closeSessions: true,
    })!;
    expect(archivedRes.workstream.status).toBe("archived");
    expect(archivedRes.workstream.archivedAt).not.toBeNull();
    expect(archivedRes.archivedSessionIds.sort()).toEqual([sIdle.id, sRunning.id].sort());
    expect(orch.getSession(sIdle.id)?.archived).toBe(true);
    expect(orch.getSession(sIdle.id)?.status).toBe("closed");
    expect(orch.getSession(sRunning.id)?.archived).toBe(true);
    expect(orch.getSession(sRunning.id)?.status).toBe("running");

    // listWorkstreams orders active first, then archived; supports status filter
    const allAfterArchive = orch.listWorkstreams();
    expect(allAfterArchive[0]?.id).toBe(ws2.id);
    expect(allAfterArchive[1]?.id).toBe(ws1.id);
    expect(orch.listWorkstreams({ status: "active" }).map((w) => w.id)).toEqual([ws2.id]);
    expect(orch.listWorkstreams({ status: "archived" }).map((w) => w.id)).toEqual([ws1.id]);

    // workstream_fts bilingual search (>=3 chars trigram + 1-2 chars LIKE + status filter + closure_summary cold search)
    expect(orch.searchWorkstreams("PaymentGateway")).toHaveLength(1);
    expect(orch.searchWorkstreams("灰度上线")).toHaveLength(1);
    expect(orch.searchWorkstreams("灰度上线", { status: "archived" })[0]?.workstreamId).toBe(ws1.id);
    expect(orch.searchWorkstreams("灰度上线", { status: "active" })).toHaveLength(0);
    // 2-char Chinese LIKE fallback
    expect(orch.searchWorkstreams("支付", { status: "archived" })[0]?.workstreamId).toBe(ws1.id);
    expect(orch.searchWorkstreams("冷启", { status: "active" })[0]?.workstreamId).toBe(ws2.id);

    // Reopen ws1 with restoreSessions: true
    const reopenedRes = orch.reopenWorkstream(ws1.id, { restoreSessions: true })!;
    expect(reopenedRes.workstream.status).toBe("active");
    expect(reopenedRes.workstream.archivedAt).toBeNull();
    expect(reopenedRes.restoredSessionIds.sort()).toEqual([sIdle.id, sRunning.id].sort());
    expect(orch.getSession(sIdle.id)?.archived).toBe(false);
    expect(orch.getSession(sIdle.id)?.status).toBe("idle");

    // deleteBot MUST NOT fail on FK and MUST null workstreams.coordinator_bot_id
    const delCoord = orch.deleteBot(coordBot.id);
    expect(delCoord.deleted).toBe(true);
    expect(orch.getWorkstream(ws1.id)?.coordinatorBotId).toBeNull();

    // deleteWorkstream detaches sessions & worktrees, removes FTS entry, cascades workstream_docs
    expect(orch.deleteWorkstream(ws1.id)).toBe(true);
    expect(orch.getWorkstream(ws1.id)).toBeNull();
    expect(orch.getWorkstreamDoc(ws1.id, "api-contract")).toBeNull();
    expect(orch.listWorkstreamDocs(ws1.id)).toHaveLength(0);
    expect(orch.getSession(sIdle.id)?.workstreamId).toBeNull();
    expect(orch.getWorktree(wt.id)?.workstreamId).toBeNull();
    expect(orch.searchWorkstreams("PaymentGateway")).toHaveLength(0);

    // deleteWorkstreamDoc standalone check
    orch.upsertWorkstreamDoc(ws2.id, "plan", { title: "Perf Plan", contentMd: "Step 1" });
    expect(orch.deleteWorkstreamDoc(ws2.id, "plan")).toBe(true);
    expect(orch.deleteWorkstreamDoc(ws2.id, "plan")).toBe(false);

    db.close();
  });

  it("v0.7.0: binds sessions to workstreams, preserves metadata across Auto-Rollover, manages worktrees ledger, and scopes searchHistory", () => {
    const { db, orch, bot } = setupEngine();

    const bot2 = orch.createBot({
      id: "bot-ios",
      name: "ios-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/home/test/.nous/bots/ios",
    });

    const wsA = orch.createWorkstream({ title: "Workstream Alpha" });
    const wsB = orch.createWorkstream({ title: "Workstream Beta" });

    // Unknown workstream rejected on createSession & updateSession
    expect(() => orch.createSession({ botId: bot.id, workstreamId: "ws_missing" })).toThrow(GuardrailError);

    const sA = orch.createSession({
      botId: bot.id,
      workstreamId: wsA.id,
      stageTag: "design",
      contextMode: "minimal",
      contextWindowTokens: 1000,
      title: "Alpha Design",
    });
    expect(sA.workstreamId).toBe(wsA.id);
    expect(sA.stageTag).toBe("design");
    expect(sA.contextMode).toBe("minimal");

    // Free session attached/detached via updateSession
    const sFree = orch.createSession({ botId: bot2.id, title: "iOS Beta Session" });
    expect(sFree.workstreamId).toBeNull();
    expect(sFree.contextMode).toBe("standard");
    expect(() => orch.updateSession(sFree.id, { workstreamId: "ws_missing" })).toThrow(GuardrailError);

    const attached = orch.updateSession(sFree.id, {
      workstreamId: wsB.id,
      stageTag: "ios-impl",
      contextMode: "standard",
    })!;
    expect(attached.workstreamId).toBe(wsB.id);
    expect(attached.stageTag).toBe("ios-impl");

    expect(orch.listSessions({ workstreamId: wsA.id }).map((s) => s.id)).toEqual([sA.id]);
    expect(orch.listSessions({ botId: bot2.id }).map((s) => s.id)).toEqual([sFree.id]);
    expect(orch.listSessionsByWorkstream(wsB.id).map((s) => s.id)).toEqual([sFree.id]);

    // Auto-Rollover MUST inherit workstreamId, stageTag, and contextMode!
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "roll-ws-1",
      sessionId: sA.id,
      userPrompt: "排查 SharedTokenKeyword 在 Alpha 事项的异常",
    });
    orch.ingestTurnEvent({
      sessionId: sA.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "已定位 SharedTokenKeyword 根因" },
    });
    db.db.prepare("UPDATE sessions SET last_turn_input_tokens = 900 WHERE id = ?").run(sA.id);
    const rolled = orch.submitTurn({
      callerId: "test",
      requestId: "roll-ws-2",
      sessionId: sA.id,
      userPrompt: "继续实施修复",
    });
    expect(rolled.rolledOverFrom).toBe(sA.id);
    const successor = orch.getSession(rolled.sessionId)!;
    expect(successor.workstreamId).toBe(wsA.id);
    expect(successor.stageTag).toBe("design");
    expect(successor.contextMode).toBe("minimal");

    // Index matching keyword in bot2 / wsB session as well
    const tB = orch.submitTurn({
      callerId: "test",
      requestId: "wsb-turn-1",
      sessionId: sFree.id,
      userPrompt: "同步检查 SharedTokenKeyword 与 验签 逻辑",
    });
    orch.ingestTurnEvent({
      sessionId: sFree.id,
      runId: tB.runId,
      generation: tB.generation,
      event: { type: "done", finalText: "iOS 端 验签 完成" },
    });

    // Archive sA so we can verify includeArchived filtering
    orch.updateSession(sA.id, { archived: true });

    // Unscoped search finds both sessions (default includeArchived: true)
    expect(orch.searchHistory("SharedTokenKeyword").map((h) => h.sessionId).sort()).toEqual(
      [sA.id, sFree.id].sort(),
    );
    // Scoped by botId
    expect(orch.searchHistory("SharedTokenKeyword", 20, { botId: bot.id }).map((h) => h.sessionId)).toEqual([sA.id]);
    expect(orch.searchHistory("SharedTokenKeyword", 20, { botId: bot2.id }).map((h) => h.sessionId)).toEqual([
      sFree.id,
    ]);
    // Scoped by workstreamId
    expect(orch.searchHistory("SharedTokenKeyword", 20, { workstreamId: wsA.id }).map((h) => h.sessionId)).toEqual([
      sA.id,
    ]);
    expect(orch.searchHistory("SharedTokenKeyword", 20, { workstreamId: wsB.id }).map((h) => h.sessionId)).toEqual([
      sFree.id,
    ]);
    // includeArchived: false hides archived sA
    expect(orch.searchHistory("SharedTokenKeyword", 20, { includeArchived: false }).map((h) => h.sessionId)).toEqual([
      sFree.id,
    ]);
    // 2-char LIKE fallback respects scope filters too
    expect(orch.searchHistory("验签", 20, { botId: bot2.id }).map((h) => h.sessionId)).toEqual([sFree.id]);
    expect(orch.searchHistory("验签", 20, { botId: bot.id })).toHaveLength(0);

    // Worktrees ledger upsert (by active (node_id, worktree_path) and by id) + filtering + markWorktreeStatus
    const proj = orch.createProject({
      name: "app-repo",
      nodeId: "node-1",
      repoPath: "/workspace/app-repo",
      defaultBranch: "main",
    });
    const wt1 = orch.recordWorktree({
      nodeId: "node-1",
      projectId: proj.id,
      workstreamId: wsA.id,
      repoPath: "/workspace/app-repo",
      worktreePath: "/workspace/.nous-worktrees/feat-a",
      branch: "feat/a",
      baseRef: "main",
      cowStrategy: "reflink",
    });
    // Re-attaching the same active (node_id, worktree_path) updates existing row rather than duplicating
    const wt1Reattached = orch.recordWorktree({
      nodeId: "node-1",
      workstreamId: wsB.id,
      repoPath: "/workspace/app-repo",
      worktreePath: "/workspace/.nous-worktrees/feat-a",
      branch: "feat/a-v2",
      baseRef: "main",
    });
    expect(wt1Reattached.id).toBe(wt1.id);
    expect(wt1Reattached.workstreamId).toBe(wsB.id);
    expect(wt1Reattached.projectId).toBe(proj.id);
    expect(wt1Reattached.branch).toBe("feat/a-v2");
    expect(wt1Reattached.cowStrategy).toBe("reflink");
    expect(orch.listWorktrees()).toHaveLength(1);

    const wt2 = orch.recordWorktree({
      nodeId: "node-1",
      workstreamId: wsA.id,
      repoPath: "/workspace/api-repo",
      worktreePath: "/workspace/.nous-worktrees/feat-api",
      branch: "feat/api",
      baseRef: "main",
    });
    expect(orch.listWorktrees({ workstreamId: wsA.id }).map((w) => w.id)).toEqual([wt2.id]);
    expect(orch.listWorktrees({ projectId: proj.id }).map((w) => w.id)).toEqual([wt1.id]);

    const cleaned = orch.markWorktreeStatus(wt2.id, "cleaned")!;
    expect(cleaned.status).toBe("cleaned");
    expect(orch.listWorktrees({ status: "active" }).map((w) => w.id)).toEqual([wt1.id]);
    expect(orch.listWorktrees({ status: "cleaned" }).map((w) => w.id)).toEqual([wt2.id]);
    expect(orch.listWorktrees({ status: "all" })).toHaveLength(2);

    db.close();
  });

  it("v0.7.0: runs delegation_batches wake policies (wait_all, wait_all_or_error, immediate), readyOnly report draining, and cancelSessionTree cancellation", () => {
    const { db, orch, bot } = setupEngine();

    const parent = orch.createSession({ botId: bot.id, title: "Coordinator" });
    const child1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c1" });
    const child2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c2" });
    const childSolo = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "solo" });

    // 1. wait_all policy: waits until ALL expected sessions finish; non-batch reports are NEVER blocked!
    const batchAll = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [child1.id, child2.id],
    });
    expect(batchAll.status).toBe("open");
    expect(orch.hasPendingUnreadyBatch(parent.id)).toBe(true);
    expect(orch.findOpenBatchForChild(child1.id)?.id).toBe(batchAll.id);

    // Child 1 completes + queues batch report
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: child1.id,
      botName: "worker-1",
      status: "succeeded",
      summaryText: "Child 1 done",
      batchId: batchAll.id,
    });
    const r1 = orch.recordBatchChildCompletion(batchAll.id, child1.id, "succeeded");
    expect(r1.shouldWakeParent).toBe(false);
    expect(r1.batch.status).toBe("open");
    expect(r1.batch.completedSessions).toEqual([child1.id]);

    // Unrelated solo child queues a non-batch report -> readyOnly drain MUST deliver solo report while keeping open batch report!
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: childSolo.id,
      botName: "solo-bot",
      status: "succeeded",
      summaryText: "Solo done",
    });
    const drainedEarly = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(drainedEarly).toHaveLength(1);
    expect(drainedEarly[0]?.childSessionId).toBe(childSolo.id);
    expect(drainedEarly[0]?.batchId).toBeNull();

    // Child 2 completes -> batch flushes and wakes parent; readyOnly drain now delivers BOTH child1 & child2 reports!
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: child2.id,
      botName: "worker-2",
      status: "succeeded",
      summaryText: "Child 2 done",
      batchId: batchAll.id,
    });
    const r2 = orch.recordBatchChildCompletion(batchAll.id, child2.id, "succeeded");
    expect(r2.shouldWakeParent).toBe(true);
    expect(r2.batch.status).toBe("flushed");
    expect(r2.batch.completedSessions).toEqual([child1.id, child2.id]);
    expect(orch.hasPendingUnreadyBatch(parent.id)).toBe(false);
    expect(orch.findOpenBatchForChild(child1.id)).toBeNull();

    const drainedFlushed = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(drainedFlushed.map((r) => r.childSessionId)).toEqual([child1.id, child2.id]);
    expect(drainedFlushed.every((r) => r.batchId === batchAll.id)).toBe(true);

    // 2. wait_all_or_error policy: wakes immediately on first failure
    const batchOrErr = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all_or_error",
      expectedSessions: [child1.id, child2.id],
    });
    const errRes = orch.recordBatchChildCompletion(batchOrErr.id, child1.id, "failed");
    expect(errRes.shouldWakeParent).toBe(true);
    expect(errRes.batch.status).toBe("flushed");

    // 3. immediate policy: wakes on first completion
    const batchImm = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "immediate",
      expectedSessions: [child1.id, child2.id],
    });
    const immRes = orch.recordBatchChildCompletion(batchImm.id, child1.id, "succeeded");
    expect(immRes.shouldWakeParent).toBe(true);
    expect(immRes.batch.status).toBe("flushed");

    // 4. cancelSessionTree cancels open delegation_batches on cancelled parents, and readyOnly ignores cancelled batch reports
    const batchOpen = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [child1.id, child2.id],
    });
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: child1.id,
      botName: "worker-1",
      status: "succeeded",
      summaryText: "Stale before cancel",
      batchId: batchOpen.id,
    });
    expect(orch.hasPendingUnreadyBatch(parent.id)).toBe(true);

    orch.cancelSessionTree(parent.id, "abort_all");
    expect(orch.getDelegationBatch(batchOpen.id)?.status).toBe("cancelled");
    expect(orch.hasPendingUnreadyBatch(parent.id)).toBe(false);
    expect(orch.findOpenBatchForChild(child1.id)).toBeNull();
    expect(orch.recordBatchChildCompletion(batchOpen.id, child2.id, "succeeded").shouldWakeParent).toBe(false);
    expect(orch.drainPendingChildReports(parent.id, { readyOnly: true })).toHaveLength(0);

    db.close();
  });

  it("v0.7.0 hardening: blocks mutations/bindings on archived workstreams and migrates pending reports & open delegation batches across parent and child Auto-Rollover", () => {
    const { db, orch, bot } = setupEngine();

    // 1. Archived workstream immutability guards
    const ws = orch.createWorkstream({ title: "Frozen Spec", briefMd: "v1" });
    orch.upsertWorkstreamDoc(ws.id, "spec", { title: "Spec", contentMd: "Initial" });
    const boundSess = orch.createSession({ botId: bot.id, workstreamId: ws.id, title: "Bound" });
    const otherSess = orch.createSession({ botId: bot.id, title: "Other" });

    orch.archiveWorkstream(ws.id, { closureSummary: "Shipped" });

    const expectArchivedErr = (fn: () => unknown) => {
      try {
        fn();
        expect.unreachable("Expected WORKSTREAM_ARCHIVED GuardrailError");
      } catch (err) {
        expect(err).toBeInstanceOf(GuardrailError);
        expect((err as GuardrailError).code).toBe("WORKSTREAM_ARCHIVED");
      }
    };

    expectArchivedErr(() => orch.updateWorkstream(ws.id, { title: "Mutated" }));
    expectArchivedErr(() => orch.upsertWorkstreamDoc(ws.id, "spec", { title: "Spec v2", contentMd: "Edit" }));
    expectArchivedErr(() => orch.deleteWorkstreamDoc(ws.id, "spec"));
    expectArchivedErr(() => orch.createSession({ botId: bot.id, workstreamId: ws.id }));
    expectArchivedErr(() => orch.updateSession(otherSess.id, { workstreamId: ws.id }));

    // Existing bound session can still update title or detach cleanly
    expect(orch.updateSession(boundSess.id, { title: "Bound Renamed" })?.title).toBe("Bound Renamed");
    expect(orch.updateSession(boundSess.id, { workstreamId: null })?.workstreamId).toBeNull();

    // Reopening restores mutability
    orch.reopenWorkstream(ws.id);
    expect(orch.updateWorkstream(ws.id, { title: "Reopened Spec" })?.title).toBe("Reopened Spec");
    expect(orch.deleteWorkstreamDoc(ws.id, "spec")).toBe(true);

    // 2. Delegation batch + Auto-Rollover race protection (both parent rollover & child rollover)
    const p1 = orch.createSession({ botId: bot.id, contextWindowTokens: 1000, title: "Parent" });
    const c1 = orch.createSession({ botId: bot.id, parentSessionId: p1.id, entityKey: "c1", contextWindowTokens: 1000 });
    const c2 = orch.createSession({ botId: bot.id, parentSessionId: p1.id, entityKey: "c2", contextWindowTokens: 1000 });

    const batch = orch.createDelegationBatch({
      parentSessionId: p1.id,
      wakePolicy: "wait_all",
      expectedSessions: [c1.id, c2.id],
    });

    // C1 finishes and queues a report on P1 while batch is still waiting for C2
    orch.enqueuePendingChildReport({
      parentSessionId: p1.id,
      childSessionId: c1.id,
      botName: "worker-1",
      status: "succeeded",
      summaryText: "C1 finished before parent rollover",
      batchId: batch.id,
    });
    const rC1 = orch.recordBatchChildCompletion(batch.id, c1.id, "succeeded");
    expect(rC1.shouldWakeParent).toBe(false);

    // Parent P1 hits hard_rollover -> P2 while batch is open and C1's report is unconsumed
    db.db.prepare("UPDATE sessions SET last_turn_input_tokens = 900 WHERE id = ?").run(p1.id);
    const parentRolled = orch.submitTurn({
      callerId: "test",
      requestId: "parent-rollover-batch",
      sessionId: p1.id,
      userPrompt: "Continue parent work while children run",
    });
    expect(parentRolled.rolledOverFrom).toBe(p1.id);
    const p2Id = parentRolled.sessionId;

    expect(orch.getDelegationBatch(batch.id)?.parentSessionId).toBe(p2Id);
    expect(orch.hasPendingUnreadyBatch(p2Id)).toBe(true);
    expect(orch.hasPendingUnreadyBatch(p1.id)).toBe(false);
    // C1's report is still held behind open batch (not prematurely drained, not left on P1)
    expect(orch.drainPendingChildReports(p1.id)).toHaveLength(0);
    expect(orch.drainPendingChildReports(p2Id, { readyOnly: true })).toHaveLength(0);

    // Child C2 hits hard_rollover -> C2_next before finishing
    db.db.prepare("UPDATE sessions SET last_turn_input_tokens = 900 WHERE id = ?").run(c2.id);
    const childRolled = orch.submitTurn({
      callerId: "test",
      requestId: "child-rollover-batch",
      sessionId: c2.id,
      userPrompt: "Continue C2 task",
    });
    expect(childRolled.rolledOverFrom).toBe(c2.id);
    const c2NextId = childRolled.sessionId;

    // Open batch expectedSessions MUST have rewritten C2 -> C2_next
    expect(orch.findOpenBatchForChild(c2.id)).toBeNull();
    const openForNext = orch.findOpenBatchForChild(c2NextId);
    expect(openForNext?.id).toBe(batch.id);
    expect(openForNext?.expectedSessions).toEqual([c1.id, c2NextId]);

    // C2_next finishes -> queues report on P2 and completes batch -> P2 drains BOTH C1 and C2_next reports!
    orch.enqueuePendingChildReport({
      parentSessionId: p2Id,
      childSessionId: c2NextId,
      botName: "worker-2",
      status: "succeeded",
      summaryText: "C2_next finished after child rollover",
      batchId: batch.id,
    });
    const rC2 = orch.recordBatchChildCompletion(batch.id, c2NextId, "succeeded");
    expect(rC2.shouldWakeParent).toBe(true);
    expect(rC2.batch.status).toBe("flushed");

    const drained = orch.drainPendingChildReports(p2Id, { readyOnly: true });
    expect(drained.map((r) => r.childSessionId)).toEqual([c1.id, c2NextId]);
    expect(drained[0]?.summaryText).toBe("C1 finished before parent rollover");
    expect(drained[1]?.summaryText).toBe("C2_next finished after child rollover");

    db.close();
  });

  it("v0.7.1 [BE-P0-1]: computes cache-weighted root token cost, supports 10M default & unlimited (0), budget_new_root rollover, systemContextUpdate, peek/consume reports, and recordSessionErrorEvent", () => {
    const { db, bus, orch } = setupEngine();

    // 1. Default tokenBudgetPerRoot is 10_000_000; 0 disables budget; negative rejected
    const defaultBot = orch.createBot({
      id: "bot-default-budget",
      name: "default-budget-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/home/test/.nous/bots/default",
    });
    expect(defaultBot.tokenBudgetPerRoot).toBe(10_000_000);

    expect(() =>
      orch.createBot({
        name: "bad-budget-bot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5-codex",
        tokenBudgetPerRoot: -1,
        homeDir: "/home/test/.nous/bots/bad",
      }),
    ).toThrow(GuardrailError);

    const unlimitedBot = orch.createBot({
      id: "bot-unlimited",
      name: "unlimited-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      tokenBudgetPerRoot: 0,
      homeDir: "/home/test/.nous/bots/unlimited",
    });
    expect(unlimitedBot.tokenBudgetPerRoot).toBe(0);

    const updatedUnlimited = orch.updateBot(defaultBot.id, { tokenBudgetPerRoot: 0 })!;
    expect(updatedUnlimited.tokenBudgetPerRoot).toBe(0);
    expect(() => orch.updateBot(defaultBot.id, { tokenBudgetPerRoot: -10 })).toThrow(GuardrailError);

    // 2. Cache-weighted effective cost across a 3-layer tree:
    //    raw input = 2_600_000, cached = 2_350_000, output = 65_300
    //    effective = (2_600_000 - 2_350_000) + floor(2_350_000 * 0.1) + 65_300 = 550_300
    const strictBot = orch.createBot({
      id: "bot-strict",
      name: "strict-budget-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      tokenBudgetPerRoot: 600_000,
      homeDir: "/home/test/.nous/bots/strict",
    });
    const ws = orch.createWorkstream({ title: "Budget Rollover Stream", briefMd: "Initial brief" });
    const proj = orch.createProject({
      name: "budget-repo",
      nodeId: "node-1",
      repoPath: "/workspace/budget-repo",
      defaultBranch: "main",
    });
    const rootSess = orch.createSession({
      botId: strictBot.id,
      entityKey: "TASK-101",
      title: "Root Coordinator",
      source: "web",
      projectId: proj.id,
      workstreamId: ws.id,
      stageTag: "plan",
      contextMode: "minimal",
      worktreeId: "wt_budget",
      worktreePath: "/workspace/.nous-worktrees/budget",
      branchName: "feat/budget",
      contextWindowTokens: 128_000,
    });
    const childA = orch.createSession({ botId: strictBot.id, parentSessionId: rootSess.id, entityKey: "SUB-A" });
    const childB = orch.createSession({ botId: strictBot.id, parentSessionId: childA.id, entityKey: "SUB-B" });

    const rTurn = orch.submitTurn({
      callerId: "test",
      requestId: "b-t1",
      sessionId: rootSess.id,
      userPrompt: "Plan release steps",
      systemContextUpdate: "Workstream brief v2: prioritize cache metrics.",
    });
    // Verify systemContextUpdate forwarded into node.run_turn outbox payload
    const turnEffects = orch.claimPendingOutbox("turn", 10);
    expect(turnEffects).toHaveLength(1);
    expect((turnEffects[0]?.payload as { systemContextUpdate?: string }).systemContextUpdate).toBe(
      "Workstream brief v2: prioritize cache metrics.",
    );

    orch.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rTurn.runId,
      generation: rTurn.generation,
      event: { type: "usage", inputTokens: 1_000_000, cachedTokens: 900_000, outputTokens: 20_000 },
    });
    orch.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rTurn.runId,
      generation: rTurn.generation,
      event: { type: "done", finalText: "Planned release steps" },
    });
    orch.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rTurn.runId,
      generation: rTurn.generation,
      event: {
        type: "checkpoint",
        turnIndex: rTurn.turnIndex,
        refName: "refs/nous/checkpoints/b-t1",
        commitOid: "abcdef1234567",
      },
    });
    const cTurn = orch.submitTurn({
      callerId: "test",
      requestId: "b-t2",
      sessionId: childB.id,
      userPrompt: "Run build",
    });
    orch.ingestTurnEvent({
      sessionId: childB.id,
      runId: cTurn.runId,
      generation: cTurn.generation,
      event: { type: "usage", inputTokens: 1_600_000, cachedTokens: 1_450_000, outputTokens: 45_300 },
    });
    orch.ingestTurnEvent({
      sessionId: childB.id,
      runId: cTurn.runId,
      generation: cTurn.generation,
      event: { type: "done", finalText: "Build green" },
    });

    // Effective usage is 550_300 (< 600_000 budget!), while raw tokens remain intact for Observatory
    expect(orch.getRootTreeTokenUsage(rootSess.id)).toBe(550_300);
    const obs = orch.getObservatoryOverview();
    expect(obs.tokens.totalInput).toBe(2_600_000);
    expect(obs.tokens.totalCached).toBe(2_350_000);
    expect(obs.tokens.totalOutput).toBe(65_300);

    // Child creation still allowed while effective usage (550_300) < 600_000
    const childC = orch.createSession({ botId: strictBot.id, parentSessionId: rootSess.id, entityKey: "SUB-C" });
    expect(childC.rootSessionId).toBe(rootSess.id);

    // Push effective usage past 600_000 (+60_000 uncached -> 610_300)
    const cTurn2 = orch.submitTurn({
      callerId: "test",
      requestId: "b-t3",
      sessionId: childC.id,
      userPrompt: "Finalize audit",
    });
    orch.ingestTurnEvent({
      sessionId: childC.id,
      runId: cTurn2.runId,
      generation: cTurn2.generation,
      event: { type: "usage", inputTokens: 60_000, cachedTokens: 0, outputTokens: 0 },
    });
    expect(orch.getRootTreeTokenUsage(rootSess.id)).toBe(610_300);

    // Without allowNewRootOnBudgetExceeded, both createSession and submitTurn throw ROOT_TOKEN_BUDGET_EXCEEDED
    expect(() =>
      orch.createSession({ botId: strictBot.id, parentSessionId: rootSess.id, entityKey: "SUB-OVER" }),
    ).toThrow(GuardrailError);
    expect(() =>
      orch.submitTurn({
        callerId: "test",
        requestId: "b-over-1",
        sessionId: rootSess.id,
        userPrompt: "Blocked turn",
      }),
    ).toThrow(GuardrailError);

    // Unlimited bot (tokenBudgetPerRoot = 0) never trips budget even with huge usage
    const unlimSess = orch.createSession({ botId: unlimitedBot.id });
    db.db
      .prepare("UPDATE sessions SET total_input_tokens = 50000000, total_output_tokens = 5000000 WHERE id = ?")
      .run(unlimSess.id);
    const unlimChild = orch.createSession({ botId: unlimitedBot.id, parentSessionId: unlimSess.id, entityKey: "U1" });
    expect(unlimChild.rootSessionId).toBe(unlimSess.id);
    const unlimTurn = orch.submitTurn({
      callerId: "test",
      requestId: "unlim-1",
      sessionId: unlimSess.id,
      userPrompt: "Unlimited turn works",
    });
    expect(unlimTurn.sessionId).toBe(unlimSess.id);

    // 3. allowNewRootOnBudgetExceeded: true rolls over to a fresh root with full state migration
    orch.upsertChannelBinding("channel-a", "conv_budget_1", rootSess.id, { conversationKey: "conv_budget_1" });
    const openBatch = orch.createDelegationBatch({
      parentSessionId: rootSess.id,
      workstreamId: ws.id,
      wakePolicy: "wait_all",
      expectedSessions: [childA.id, childC.id],
    });
    const queuedRep = orch.enqueuePendingChildReport({
      parentSessionId: rootSess.id,
      childSessionId: childA.id,
      botName: "strict-budget-bot",
      status: "succeeded",
      summaryText: "Child A report pending migration",
      batchId: openBatch.id,
    });

    const rolledEvents: Array<{ kind: string; sessionId: string; payload: unknown }> = [];
    const unsubRoll = bus.onDurable((evt) => {
      if (evt.kind === "session_rolled_over" || evt.kind === "error") {
        rolledEvents.push({ kind: evt.kind, sessionId: evt.sessionId, payload: evt.payload });
      }
    });

    const newRootTurn = orch.submitTurn({
      callerId: "test",
      requestId: "b-new-root-1",
      sessionId: rootSess.id,
      userPrompt: "Continue in fresh root",
      allowNewRootOnBudgetExceeded: true,
    });
    expect(newRootTurn.rolledOverFrom).toBe(rootSess.id);
    expect(newRootTurn.newRootSessionId).toBe(newRootTurn.sessionId);
    expect(newRootTurn.handoffInjected).toBe(true);
    expect(newRootTurn.sessionId).not.toBe(rootSess.id);

    const oldAfter = orch.getSession(rootSess.id)!;
    expect(oldAfter.status).toBe("closed");

    const nextSess = orch.getSession(newRootTurn.sessionId)!;
    expect(nextSess.rootSessionId).toBe(nextSess.id);
    expect(nextSess.parentSessionId).toBeNull();
    expect(nextSess.delegationDepth).toBe(0);
    expect(nextSess.botId).toBe(rootSess.botId);
    expect(nextSess.entityKey).toBe(rootSess.entityKey);
    expect(nextSess.title).toBe(rootSess.title);
    expect(nextSess.source).toBe(rootSess.source);
    expect(nextSess.projectId).toBe(rootSess.projectId);
    expect(nextSess.workstreamId).toBe(rootSess.workstreamId);
    expect(nextSess.stageTag).toBe(rootSess.stageTag);
    expect(nextSess.contextMode).toBe(rootSess.contextMode);
    expect(nextSess.worktreeId).toBe(rootSess.worktreeId);
    expect(nextSess.worktreePath).toBe(rootSess.worktreePath);
    expect(nextSess.branchName).toBe(rootSess.branchName);
    expect(nextSess.contextWindowTokens).toBe(rootSess.contextWindowTokens);
    expect(orch.getRootTreeTokenUsage(nextSess.id)).toBe(0);

    // Channel binding, open batch, and unconsumed child report migrated to successor
    expect(orch.getChannelBinding("channel-a", "conv_budget_1")?.sessionId).toBe(nextSess.id);
    expect(orch.getDelegationBatch(openBatch.id)?.parentSessionId).toBe(nextSess.id);

    const rollEvt = rolledEvents.find((e) => e.kind === "session_rolled_over" && e.sessionId === rootSess.id);
    expect(rollEvt?.payload).toMatchObject({
      reason: "budget_new_root",
      successorSessionId: nextSess.id,
      newRootSessionId: nextSess.id,
    });

    // 4. peekPendingChildReports does NOT consume; markPendingChildReportsConsumed consumes only targeted IDs
    const extraRep = orch.enqueuePendingChildReport({
      parentSessionId: nextSess.id,
      childSessionId: childB.id,
      botName: "worker-b",
      status: "succeeded",
      summaryText: "Standalone ready report",
    });
    // Ready-only peek returns standalone report while keeping open-batch report held back
    const readyPeek1 = orch.peekPendingChildReports(nextSess.id, { readyOnly: true });
    expect(readyPeek1.map((r) => r.id)).toEqual([extraRep.id]);
    // Peeking again returns the exact same unconsumed report!
    const readyPeek2 = orch.peekPendingChildReports(nextSess.id, { readyOnly: true });
    expect(readyPeek2.map((r) => r.id)).toEqual([extraRep.id]);
    // Unfiltered peek returns both migrated batch report and standalone report
    expect(orch.peekPendingChildReports(nextSess.id).map((r) => r.id)).toEqual([queuedRep.id, extraRep.id]);

    expect(orch.markPendingChildReportsConsumed([extraRep.id])).toBe(1);
    expect(orch.markPendingChildReportsConsumed([extraRep.id])).toBe(0); // idempotent
    expect(orch.peekPendingChildReports(nextSess.id, { readyOnly: true })).toHaveLength(0);
    expect(orch.peekPendingChildReports(nextSess.id).map((r) => r.id)).toEqual([queuedRep.id]);

    // 5. recordSessionErrorEvent persists durable error event and emits on eventBus
    const errBroadcast = orch.recordSessionErrorEvent(nextSess.id, {
      code: "ROOT_TOKEN_BUDGET_EXCEEDED",
      message: "Child wakeup blocked by budget",
    });
    expect(errBroadcast).not.toBeNull();
    expect(errBroadcast?.kind).toBe("error");
    expect(errBroadcast?.payload).toMatchObject({
      type: "error",
      code: "ROOT_TOKEN_BUDGET_EXCEEDED",
      message: "Child wakeup blocked by budget",
    });
    expect(
      rolledEvents.some((e) => e.kind === "error" && e.sessionId === nextSess.id),
    ).toBe(true);
    expect(
      orch.listSessionEvents(nextSess.id).some((e) => e.kind === "error"),
    ).toBe(true);
    expect(orch.recordSessionErrorEvent("sess_missing", { code: "X", message: "Y" })).toBeNull();

    unsubRoll();
    db.close();
  });

  it("v0.7.1 [BE-P1-1]: hardens batch delegation with findBatchForChild, wait_all_or_error coalescing, and cancel/delete/reconcile child disruption advancement", () => {
    const { db, orch, bot } = setupEngine();

    const parent = orch.createSession({ botId: bot.id, title: "Batch Parent" });
    const c1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c1" });
    const c2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c2" });
    const c3 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c3" });

    // 1. wait_all_or_error: c1 fails (immediate flush), c2 succeeds (recorded, NO rogue wakeup), c3 succeeds (single coalesced wakeup)
    const batchErr = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all_or_error",
      expectedSessions: [c1.id, c2.id, c3.id],
    });
    expect(orch.findBatchForChild(c2.id)?.id).toBe(batchErr.id);

    const step1 = orch.recordBatchChildCompletion(batchErr.id, c1.id, "failed");
    expect(step1.batch.status).toBe("flushed");
    expect(step1.shouldWakeParent).toBe(true);
    expect(step1.batch.completedSessions).toEqual([c1.id]);

    // findOpenBatchForChild no longer matches flushed batch, but findBatchForChild DOES!
    expect(orch.findOpenBatchForChild(c2.id)).toBeNull();
    expect(orch.findBatchForChild(c2.id)?.id).toBe(batchErr.id);

    const step2 = orch.recordBatchChildCompletion(batchErr.id, c2.id, "succeeded");
    expect(step2.batch.completedSessions).toEqual([c1.id, c2.id]);
    expect(step2.shouldWakeParent).toBe(false); // coalesced while c3 still running

    const step3 = orch.recordBatchChildCompletion(batchErr.id, c3.id, "succeeded");
    expect(step3.batch.completedSessions).toEqual([c1.id, c2.id, c3.id]);
    expect(step3.shouldWakeParent).toBe(true); // final summary wakeup once all siblings done

    // Duplicate completion never wakes again
    expect(orch.recordBatchChildCompletion(batchErr.id, c3.id, "succeeded").shouldWakeParent).toBe(false);

    // 2. immediate policy still wakes for every newly completed child even after flushed
    const batchImm = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "immediate",
      expectedSessions: [c1.id, c2.id],
    });
    expect(orch.recordBatchChildCompletion(batchImm.id, c1.id, "succeeded").shouldWakeParent).toBe(true);
    expect(orch.recordBatchChildCompletion(batchImm.id, c2.id, "succeeded").shouldWakeParent).toBe(true);
    expect(orch.recordBatchChildCompletion(batchImm.id, c2.id, "succeeded").shouldWakeParent).toBe(false);

    // 3. Child cancelled via cancelSessionTree advances surviving parent's open batch
    const d1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "d1" });
    const d2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "d2" });
    const batchCancel = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [d1.id, d2.id],
    });
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: d1.id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "d1 succeeded",
      batchId: batchCancel.id,
    });
    expect(orch.recordBatchChildCompletion(batchCancel.id, d1.id, "succeeded").shouldWakeParent).toBe(false);

    const cancelRes = orch.cancelSessionTree(d2.id, "user_aborted");
    expect(cancelRes.affectedBatchParents).toEqual([
      { parentSessionId: parent.id, batchId: batchCancel.id, shouldWakeParent: true },
    ]);
    expect(orch.getDelegationBatch(batchCancel.id)?.status).toBe("flushed");
    const cancelReports = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(cancelReports.map((r) => r.childSessionId)).toEqual([d1.id, d2.id]);
    expect(cancelReports[1]?.status).toBe("failed");
    expect(cancelReports[1]?.summaryText).toContain("cancelled");

    // 4. Child deleted via deleteSession advances surviving parent's open batch without losing sibling reports
    const e1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "e1" });
    const e2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "e2" });
    const batchDel = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [e1.id, e2.id],
    });
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: e1.id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "e1 succeeded",
      batchId: batchDel.id,
    });
    orch.recordBatchChildCompletion(batchDel.id, e1.id, "succeeded");

    const delRes = orch.deleteSession(e2.id);
    expect(delRes.deleted).toBe(true);
    expect(delRes.affectedBatchParents).toEqual([
      { parentSessionId: parent.id, batchId: batchDel.id, shouldWakeParent: true },
    ]);
    const delReports = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(delReports.map((r) => r.childSessionId)).toEqual([e1.id, e2.id]);
    expect(delReports[1]?.status).toBe("failed");
    expect(delReports[1]?.summaryText).toContain("deleted");

    // 5. Child marked interrupted_unknown via reconcileNodeRuns advances surviving parent's open batch
    const f1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "f1" });
    const f2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "f2" });
    const batchRec = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [f1.id, f2.id],
    });
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: f1.id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "f1 succeeded",
      batchId: batchRec.id,
    });
    orch.recordBatchChildCompletion(batchRec.id, f1.id, "succeeded");

    const f2Turn = orch.submitTurn({
      callerId: "test",
      requestId: "f2-run",
      sessionId: f2.id,
      userPrompt: "Do child work",
    });
    orch.claimPendingOutbox("turn", 10);
    const recRes = orch.reconcileNodeRuns("node-1", []);
    expect(recRes.retiredRunIds).toContain(f2Turn.runId);
    expect(recRes.affectedBatchParents).toEqual([
      { parentSessionId: parent.id, batchId: batchRec.id, shouldWakeParent: true },
    ]);
    const recReports = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(recReports.map((r) => r.childSessionId)).toEqual([f1.id, f2.id]);
    expect(recReports[1]?.status).toBe("failed");
    expect(recReports[1]?.summaryText).toContain("interrupted_unknown");

    // 6. Cancelling or deleting parent itself does NOT report parent in affectedBatchParents
    const g1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "g1" });
    orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [g1.id],
    });
    expect(orch.cancelSessionTree(parent.id, "stop_parent").affectedBatchParents).toEqual([]);
    expect(orch.deleteSession(parent.id).affectedBatchParents).toEqual([]);

    db.close();
  });

  it("v0.7.1 [BE-P1-2]: flags cancelled, closed, unknown, and stale-generation activeRuns in reconcileNodeRuns.staleRunsToCancel", () => {
    const { db, orch, bot } = setupEngine();

    const sAlive = orch.createSession({ botId: bot.id, title: "Healthy" });
    const sCancelled = orch.createSession({ botId: bot.id, title: "Cancelled" });
    const sClosed = orch.createSession({ botId: bot.id, title: "Closed" });

    const tAlive = orch.submitTurn({
      callerId: "test",
      requestId: "rec-alive",
      sessionId: sAlive.id,
      userPrompt: "Keep running",
    });
    const tCancelled = orch.submitTurn({
      callerId: "test",
      requestId: "rec-cancel",
      sessionId: sCancelled.id,
      userPrompt: "Will be cancelled offline",
    });
    const tClosed = orch.submitTurn({
      callerId: "test",
      requestId: "rec-closed",
      sessionId: sClosed.id,
      userPrompt: "Will be closed offline",
    });

    orch.claimPendingOutbox("turn", 10);
    orch.cancelSessionTree(sCancelled.id, "offline_cancel");
    db.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sClosed.id);

    const summary = orch.reconcileNodeRuns("node-1", [
      { runId: tAlive.runId, sessionId: sAlive.id, generation: tAlive.generation, lastEventSeq: 1 },
      { runId: tCancelled.runId, sessionId: sCancelled.id, generation: tCancelled.generation, lastEventSeq: 2 },
      { runId: tClosed.runId, sessionId: sClosed.id, generation: tClosed.generation, lastEventSeq: 3 },
      { runId: "run_ghost_99", sessionId: "sess_ghost_99", generation: 1, lastEventSeq: 0 },
    ]);

    expect(summary.reattachedRunIds).toEqual([tAlive.runId]);
    expect(summary.staleRunsToCancel).toHaveLength(3);

    const cancelEntry = summary.staleRunsToCancel.find((r) => r.runId === tCancelled.runId);
    expect(cancelEntry).toEqual({
      sessionId: sCancelled.id,
      runId: tCancelled.runId,
      generation: 2,
    });

    const closedEntry = summary.staleRunsToCancel.find((r) => r.runId === tClosed.runId);
    expect(closedEntry?.sessionId).toBe(sClosed.id);
    expect(closedEntry!.generation).toBeGreaterThan(tClosed.generation);

    const ghostEntry = summary.staleRunsToCancel.find((r) => r.runId === "run_ghost_99");
    expect(ghostEntry).toEqual({
      sessionId: "sess_ghost_99",
      runId: "run_ghost_99",
      generation: 2,
    });

    db.close();
  });

  it("v0.7.1 [FE-P1-5]: searchWorkstreams supports multi-term FTS5 AND tokenization, multi-term LIKE fallback, and highlighted snippets", () => {
    const { db, orch } = setupEngine();

    const ws1 = orch.createWorkstream({
      title: "支付网关重构 PaymentGateway v2",
      briefMd: "统一移动端与 Web 端的 CheckoutFlow 接口契约。",
    });
    orch.archiveWorkstream(ws1.id, {
      closureSummary: "灰度上线 100% 完成，零回滚。",
      closeSessions: false,
    });

    const ws2 = orch.createWorkstream({
      title: "PaymentGateway 监控告警",
      briefMd: "仅配置 Prometheus 指标与告警通道。",
    });

    // Multi-term FTS5 (>=3 chars per token): matches across title + closureSummary and excludes ws2!
    const ftsMulti = orch.searchWorkstreams("PaymentGateway 灰度上线");
    expect(ftsMulti).toHaveLength(1);
    expect(ftsMulti[0]?.workstreamId).toBe(ws1.id);
    expect(ftsMulti[0]?.snippet).toContain("<mark>");

    // Multi-term LIKE fallback (contains <3 char token "支付" or "v2"): requires ALL tokens!
    const likeMulti = orch.searchWorkstreams("支付 灰度上线");
    expect(likeMulti).toHaveLength(1);
    expect(likeMulti[0]?.workstreamId).toBe(ws1.id);
    expect(likeMulti[0]?.snippet).toContain("<mark>");

    expect(orch.searchWorkstreams("v2 Prometheus")).toHaveLength(0);

    // Special characters / quotes in query must not throw FTS5 syntax errors
    expect(() => orch.searchWorkstreams('foo"bar OR baz:qux')).not.toThrow();

    db.close();
  });

  it("v0.7.1 [P2]: unlocks checkpointing sessions on dead git.checkpoint in markOutboxFailed and recoverOrphanedInflightEffects with durable job_state events", async () => {
    const { db, bus, orch, bot } = setupEngine();

    const sess = orch.createSession({
      botId: bot.id,
      worktreeId: "wt_cp",
      worktreePath: "/workspace/.nous-worktrees/cp-test",
      branchName: "feat/cp",
    });

    const durableEvents: Array<{ kind: string; sessionId: string; payload: unknown }> = [];
    const unsub = bus.onDurable((evt) => {
      durableEvents.push({ kind: evt.kind, sessionId: evt.sessionId, payload: evt.payload });
    });

    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "cp-unlock-1",
      sessionId: sess.id,
      userPrompt: "Edit code",
    });
    orch.claimPendingOutbox("turn", 10);
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "Done editing" },
    });
    expect(orch.getSession(sess.id)?.status).toBe("checkpointing");

    const unlockedCallbacks: string[] = [];
    const worker = new OutboxWorker(orch, {
      onCheckpointUnlocked: (sid) => unlockedCallbacks.push(sid),
    });
    worker.register("git.checkpoint", async () => {
      const err = new Error("git checkpoint failed permanently") as Error & { outboxRetryable?: boolean };
      err.outboxRetryable = false;
      throw err;
    });

    await worker.drainLane("checkpoint");
    expect(orch.getSession(sess.id)?.status).toBe("idle");
    expect(unlockedCallbacks).toEqual([sess.id]);
    expect(
      durableEvents.some(
        (e) =>
          e.kind === "job_state" &&
          e.sessionId === sess.id &&
          (e.payload as { reason?: string }).reason === "checkpoint_failed_unlocked",
      ),
    ).toBe(true);

    // Part B: recoverOrphanedInflightEffects dead-lettering an orphaned git.checkpoint also unlocks & emits job_state
    const turn2 = orch.submitTurn({
      callerId: "test",
      requestId: "cp-unlock-2",
      sessionId: sess.id,
      userPrompt: "Edit again",
    });
    orch.claimPendingOutbox("turn", 10);
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "done", finalText: "Done editing 2" },
    });
    expect(orch.getSession(sess.id)?.status).toBe("checkpointing");

    const claimedCp = orch.claimPendingOutbox("checkpoint", 10);
    expect(claimedCp).toHaveLength(1);
    // Simulate maxAttempts exhausted across crash
    db.db.prepare("UPDATE outbox_effects SET attempts = 5 WHERE id = ?").run(claimedCp[0]!.id);

    const rec = orch.recoverOrphanedInflightEffects({ maxAttempts: 5 });
    expect(rec.deadLettered).toBe(1);
    expect(rec.unlockedCheckpointSessionIds).toEqual([sess.id]);
    expect(orch.getSession(sess.id)?.status).toBe("idle");

    unsub();
    db.close();
  });

  it("PR #19 [BE-NEW-P0-1]: searchHistory strictly isolates results by rootSessionId and workstreamId across FTS5 and LIKE paths", () => {
    const { db, orch, bot } = setupEngine();

    const ws1 = orch.createWorkstream({ title: "WS Alpha", briefMd: "Alpha" });
    const ws2 = orch.createWorkstream({ title: "WS Beta", briefMd: "Beta" });

    // Same bot, two independent root trees (Owner DM root A + child A1 vs Non-owner L0 root B)
    const ownerRoot = orch.createSession({ botId: bot.id, title: "Owner Private DM" });
    const ownerChild = orch.createSession({
      botId: bot.id,
      parentSessionId: ownerRoot.id,
      title: "Owner Delegated Child",
    });
    const l0Root = orch.createSession({ botId: bot.id, title: "Guest L0 Group Chat" });
    const ws1Sess = orch.createSession({ botId: bot.id, workstreamId: ws1.id, title: "WS1 Session" });
    const ws2Sess = orch.createSession({ botId: bot.id, workstreamId: ws2.id, title: "WS2 Session" });

    const seedTurn = (sessionId: string, reqId: string, text: string) => {
      const turn = orch.submitTurn({
        callerId: "test",
        requestId: reqId,
        sessionId,
        userPrompt: text,
      });
      orch.claimPendingOutbox("turn", 10);
      orch.ingestTurnEvent({
        sessionId,
        runId: turn.runId,
        generation: turn.generation,
        event: { type: "done", finalText: `Ack: ${text}` },
      });
    };

    seedTurn(ownerRoot.id, "p0-1-a", "TopSecretVaultKey 机密报告");
    seedTurn(ownerChild.id, "p0-1-a1", "TopSecretVaultKey child 机密");
    seedTurn(l0Root.id, "p0-1-b", "TopSecretVaultKey public 机密");
    seedTurn(ws1Sess.id, "p0-1-w1", "TopSecretVaultKey ws1 机密");
    seedTurn(ws2Sess.id, "p0-1-w2", "TopSecretVaultKey ws2 机密");

    // Archive ownerRoot to also test includeArchived: false
    orch.updateSession(ownerRoot.id, { archived: true });

    // 1. FTS5 (>= 3 chars) scoped to l0Root.rootSessionId returns ONLY l0Root
    const l0FtsHits = orch.searchHistory("TopSecretVaultKey", 20, {
      botId: bot.id,
      rootSessionId: l0Root.rootSessionId,
      includeArchived: false,
    });
    expect(l0FtsHits.map((h) => h.sessionId)).toEqual([l0Root.id]);

    // 2. LIKE fallback (2 chars) scoped to l0Root.rootSessionId returns ONLY l0Root
    const l0LikeHits = orch.searchHistory("机密", 20, {
      botId: bot.id,
      rootSessionId: l0Root.rootSessionId,
      includeArchived: false,
    });
    expect(l0LikeHits.map((h) => h.sessionId)).toEqual([l0Root.id]);

    // 3. Owner root tree includes ownerRoot + ownerChild (when includeArchived omitted), never l0Root/ws1/ws2
    const ownerTreeHits = orch.searchHistory("TopSecretVaultKey", 20, {
      rootSessionId: ownerRoot.rootSessionId,
    });
    expect(ownerTreeHits.map((h) => h.sessionId).sort()).toEqual([ownerRoot.id, ownerChild.id].sort());

    // 4. Owner root tree with includeArchived: false excludes archived ownerRoot while keeping ownerChild
    const ownerActiveHits = orch.searchHistory("TopSecretVaultKey", 20, {
      rootSessionId: ownerRoot.rootSessionId,
      includeArchived: false,
    });
    expect(ownerActiveHits.map((h) => h.sessionId)).toEqual([ownerChild.id]);

    // 5. workstreamId filter strictly enforces s.workstream_id = ? across both FTS5 and LIKE
    expect(
      orch.searchHistory("TopSecretVaultKey", 20, { botId: bot.id, workstreamId: ws1.id }).map((h) => h.sessionId),
    ).toEqual([ws1Sess.id]);
    expect(
      orch.searchHistory("机密", 20, { botId: bot.id, workstreamId: ws1.id }).map((h) => h.sessionId),
    ).toEqual([ws1Sess.id]);

    // 6. searchSessionEvents forwards rootSessionId identically
    expect(
      orch.searchSessionEvents("TopSecretVaultKey", 20, { rootSessionId: l0Root.rootSessionId }).map((h) => h.sessionId),
    ).toEqual([l0Root.id]);

    db.close();
  });

  it("PR #19 [BE-NEW-P1-4]: caps control-lane outbox backoff at 30s over >=300s (16 attempts) and revives recent dead control effects on reconnect", async () => {
    const { db, orch, bot } = setupEngine();
    expect(CONTROL_OUTBOX_MAX_ATTEMPTS).toBeGreaterThanOrEqual(16);
    expect(OUTBOX_MAX_BACKOFF_MS).toBe(30_000);

    const sess = orch.createSession({ botId: bot.id, title: "Approval Retry Session" });
    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "p1-4-t1",
      sessionId: sess.id,
      userPrompt: "Wait for L2 approval",
    });
    orch.claimPendingOutbox("turn", 10);
    orch.recordApprovalRequest({
      approvalId: "appr_retry_300s",
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "deploy",
      summary: "Deploy release",
      createdAt: Date.now(),
    });
    orch.resolveApproval({
      approvalId: "appr_retry_300s",
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: true,
    });

    // 1. Walk 16 control-lane failures through OutboxWorker (default control maxAttempts=16, cap=30_000ms)
    const worker = new OutboxWorker(orch, { baseRetryDelayMs: 500 });
    worker.register("policy.approval_resolve", async () => {
      const err = new Error("Node node-1 is not connected") as Error & { outboxRetryable?: boolean };
      err.outboxRetryable = true;
      throw err;
    });

    const perAttemptDelays: number[] = [];
    for (let attempt = 1; attempt <= CONTROL_OUTBOX_MAX_ATTEMPTS; attempt++) {
      // Fast-forward next_retry_at to 0 so drainLane claims immediately
      db.db.prepare("UPDATE outbox_effects SET next_retry_at = 0 WHERE lane = 'control' AND status = 'pending'").run();
      const before = Date.now();
      const processed = await worker.drainLane("control");
      expect(processed).toBe(1);

      const row = db.db
        .prepare("SELECT status, attempts, next_retry_at, updated_at FROM outbox_effects WHERE effect_type = 'policy.approval_resolve'")
        .get() as { status: string; attempts: number; next_retry_at: number; updated_at: number };
      expect(row.attempts).toBe(attempt);

      if (attempt < CONTROL_OUTBOX_MAX_ATTEMPTS) {
        expect(row.status).toBe("pending");
        const delayMs = row.next_retry_at - row.updated_at;
        expect(row.updated_at).toBeGreaterThanOrEqual(before);
        expect(delayMs).toBeLessThanOrEqual(30_000);
        perAttemptDelays.push(delayMs);
      } else {
        expect(row.status).toBe("dead");
      }
    }

    // Verify exact capped exponential schedule: 500, 1000, 2000, 4000, 8000, 16000, 30000 x 9 => 301,500ms >= 300s!
    expect(perAttemptDelays.slice(0, 7)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000]);
    expect(Math.max(...perAttemptDelays)).toBe(30_000);
    const totalWindowMs = perAttemptDelays.reduce((sum, d) => sum + d, 0);
    expect(totalWindowMs).toBeGreaterThanOrEqual(300_000);

    // 2. Test reviveRecentDeadControlEffects: revives recent dead policy.approval_resolve & node.cancel,
    //    but NEVER revives old dead effects (> withinMs), other nodes, or non-control lanes!
    const now = Date.now();
    const insertDead = db.db.prepare(
      `INSERT INTO outbox_effects
         (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 1, ?, ?, '{}', 'dead', 16, 0, ?, ?)`,
    );
    insertDead.run("eff_recent_cancel", "control", sess.id, "node.cancel", "node-1", now - 60_000, now - 5_000);
    insertDead.run("eff_old_approval", "control", sess.id, "policy.approval_resolve", "node-1", now - 400_000, now - 350_000);
    insertDead.run("eff_other_node", "control", sess.id, "policy.approval_resolve", "node-2", now - 10_000, now - 5_000);
    insertDead.run("eff_turn_dead", "turn", sess.id, "node.run_turn", "node-1", now - 10_000, now - 5_000);

    const revivedCount = orch.reviveRecentDeadControlEffects("node-1", 300_000, now);
    // Revives both the just-dead `appr_retry_300s` effect AND `eff_recent_cancel`
    expect(revivedCount).toBe(2);

    const statuses = db.db
      .prepare("SELECT id, effect_type, status, attempts, next_retry_at FROM outbox_effects WHERE lane IN ('control', 'turn')")
      .all() as Array<{ id: string; effect_type: string; status: string; attempts: number; next_retry_at: number }>;
    const byId = new Map(statuses.map((r) => [r.id, r]));

    const revivedApproval = statuses.find((r) => r.effect_type === "policy.approval_resolve" && r.id !== "eff_old_approval" && r.id !== "eff_other_node");
    expect(revivedApproval?.status).toBe("pending");
    expect(revivedApproval?.attempts).toBe(0);
    expect(revivedApproval?.next_retry_at).toBeLessThanOrEqual(now);

    expect(byId.get("eff_recent_cancel")?.status).toBe("pending");
    expect(byId.get("eff_recent_cancel")?.attempts).toBe(0);

    // Old dead effect, other-node effect, and turn-lane effect MUST stay dead!
    expect(byId.get("eff_old_approval")?.status).toBe("dead");
    expect(byId.get("eff_other_node")?.status).toBe("dead");
    expect(byId.get("eff_turn_dead")?.status).toBe("dead");

    // Claiming control lane immediately delivers the 2 revived effects
    const claimedNow = orch.claimPendingOutbox("control", 10, now);
    expect(claimedNow).toHaveLength(2);

    db.close();
  });

  it("suppresses post-stop DB writes and database-not-open rejections when OutboxWorker stops mid-drain", async () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });

    let rejectInflight!: (err: Error) => void;
    let handlerStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });

    const worker = new OutboxWorker(orch, { pollIntervalMs: 10 });
    worker.register("node.cancel", () => {
      handlerStarted();
      return new Promise((_, reject) => {
        rejectInflight = reject;
      });
    });

    orch.cancelSessionTree(sess.id);
    worker.start();
    await startedPromise;

    // Begin stopping while handler is still in flight; reject handler right after DB closes
    const stopPromise = worker.stop();
    db.close();
    rejectInflight(new Error("socket closed during teardown"));

    await expect(stopPromise).resolves.toBeUndefined();
    await expect(worker.drainLane("control")).resolves.toBe(0);
  });

  it("PR #19 [BE-NEW-P1-6]: holds intermediate post-flush wait_all_or_error success reports in peekPendingChildReports({ readyOnly: true }) until all children complete", () => {
    const { db, orch, bot } = setupEngine();

    const parent = orch.createSession({ botId: bot.id, title: "Batch Coordinator" });
    const c1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c1" });
    const c2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c2" });
    const c3 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "c3" });

    // Scenario A: 3-child wait_all_or_error -> c1 fails (wakes parent) -> c2 succeeds (MUST be held!) -> c3 succeeds (c2 & c3 released together!)
    const batchA = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all_or_error",
      expectedSessions: [c1.id, c2.id, c3.id],
    });

    // Step 1: Child 1 fails -> flushes batch & wakes parent
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: c1.id,
      botName: "worker-1",
      status: "failed",
      summaryText: "Child 1 failed with compile error",
      batchId: batchA.id,
    });
    const res1 = orch.recordBatchChildCompletion(batchA.id, c1.id, "failed");
    expect(res1.batch.status).toBe("flushed");
    expect(res1.shouldWakeParent).toBe(true);

    const readyAfterFail = orch.peekPendingChildReports(parent.id, { readyOnly: true });
    expect(readyAfterFail.map((r) => r.childSessionId)).toEqual([c1.id]);
    orch.markPendingChildReportsConsumed(readyAfterFail.map((r) => r.id));

    // Step 2: Child 2 succeeds while Child 3 is still running -> MUST NOT be returned by readyOnly!
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: c2.id,
      botName: "worker-2",
      status: "succeeded",
      summaryText: "Child 2 finished cleanly",
      batchId: batchA.id,
    });
    const res2 = orch.recordBatchChildCompletion(batchA.id, c2.id, "succeeded");
    expect(res2.shouldWakeParent).toBe(false);
    expect(orch.peekPendingChildReports(parent.id, { readyOnly: true })).toHaveLength(0);
    // Unfiltered peek still sees c2 queued
    expect(orch.peekPendingChildReports(parent.id).map((r) => r.childSessionId)).toEqual([c2.id]);

    // Step 3: Child 3 succeeds -> ALL children done; c2 and c3 released TOGETHER in one wakeup!
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: c3.id,
      botName: "worker-3",
      status: "succeeded",
      summaryText: "Child 3 finished cleanly",
      batchId: batchA.id,
    });
    const res3 = orch.recordBatchChildCompletion(batchA.id, c3.id, "succeeded");
    expect(res3.shouldWakeParent).toBe(true);

    const readyFinal = orch.peekPendingChildReports(parent.id, { readyOnly: true });
    expect(readyFinal.map((r) => r.childSessionId)).toEqual([c2.id, c3.id]);
    orch.markPendingChildReportsConsumed(readyFinal.map((r) => r.id));

    // Scenario B: d1 succeeds first (open), d2 fails (flushes while d3 still running) -> readyOnly releases ONLY d2 first, then d1+d3 together once d3 finishes!
    const d1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "d1" });
    const d2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "d2" });
    const d3 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "d3" });
    const batchB = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all_or_error",
      expectedSessions: [d1.id, d2.id, d3.id],
    });

    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: d1.id,
      botName: "w1",
      status: "succeeded",
      summaryText: "d1 ok",
      batchId: batchB.id,
    });
    expect(orch.recordBatchChildCompletion(batchB.id, d1.id, "succeeded").shouldWakeParent).toBe(false);

    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: d2.id,
      botName: "w2",
      status: "failed",
      summaryText: "d2 failed",
      batchId: batchB.id,
    });
    expect(orch.recordBatchChildCompletion(batchB.id, d2.id, "failed").shouldWakeParent).toBe(true);

    const readyErrOnly = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(readyErrOnly.map((r) => r.childSessionId)).toEqual([d2.id]);
    expect(orch.peekPendingChildReports(parent.id, { readyOnly: true })).toHaveLength(0);

    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: d3.id,
      botName: "w3",
      status: "succeeded",
      summaryText: "d3 ok",
      batchId: batchB.id,
    });
    expect(orch.recordBatchChildCompletion(batchB.id, d3.id, "succeeded").shouldWakeParent).toBe(true);
    expect(orch.drainPendingChildReports(parent.id, { readyOnly: true }).map((r) => r.childSessionId)).toEqual([
      d1.id,
      d3.id,
    ]);

    db.close();
  });

  it("PR #19 [P2 Core Polish]: cancelSessionTree cancels flushed batches & stalled jobs, and reconcileNodeRuns handles stalled runs", () => {
    const { db, orch, bot } = setupEngine();

    // Part 1: cancelSessionTree cancels BOTH 'open' and 'flushed' batches and suppresses flushed batch reports
    const parent = orch.createSession({ botId: bot.id, title: "Cancel Parent" });
    const c1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "cf1" });
    const c2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "cf2" });
    const flushedBatch = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all_or_error",
      expectedSessions: [c1.id, c2.id],
    });
    orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: c1.id,
      botName: "w1",
      status: "failed",
      summaryText: "c1 failed",
      batchId: flushedBatch.id,
    });
    expect(orch.recordBatchChildCompletion(flushedBatch.id, c1.id, "failed").batch.status).toBe("flushed");

    // Put a stalled job on parent to also verify cancelSessionTree cancels stalled jobs
    const parentTurn = orch.submitTurn({
      callerId: "test",
      requestId: "p2-cancel-stalled",
      sessionId: parent.id,
      userPrompt: "Parent stalled task",
    });
    orch.claimPendingOutbox("turn", 10);
    db.db.prepare("UPDATE jobs SET state = 'stalled' WHERE run_id = ?").run(parentTurn.runId);

    orch.cancelSessionTree(parent.id, "owner_cancelled_tree");
    expect(orch.getDelegationBatch(flushedBatch.id)?.status).toBe("cancelled");
    expect(orch.peekPendingChildReports(parent.id, { readyOnly: true })).toHaveLength(0);
    const parentJobRow = db.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(parentTurn.runId) as { state: string };
    expect(parentJobRow.state).toBe("cancelled");

    // Part 2: reconcileNodeRuns includes 'stalled' runs:
    //  (a) stalled run still present in activeRuns -> reattached & restored to 'running'
    //  (b) stalled run absent from activeRuns -> retired to 'interrupted_unknown' & advances parent batch
    //  (c) stalled run reported for a closed session -> retired & flagged in staleRunsToCancel
    const sReattach = orch.createSession({ botId: bot.id, title: "Stalled Alive" });
    const sParentBatch = orch.createSession({ botId: bot.id, title: "Parent Awaiting Stalled Child" });
    const sMissingChild = orch.createSession({
      botId: bot.id,
      parentSessionId: sParentBatch.id,
      title: "Stalled Missing Child",
    });
    const sClosedStalled = orch.createSession({ botId: bot.id, title: "Stalled Closed" });

    const waitingBatch = orch.createDelegationBatch({
      parentSessionId: sParentBatch.id,
      wakePolicy: "wait_all",
      expectedSessions: [sMissingChild.id],
    });

    const tReattach = orch.submitTurn({
      callerId: "test",
      requestId: "p2-stalled-alive",
      sessionId: sReattach.id,
      userPrompt: "Slow but alive",
    });
    const tMissing = orch.submitTurn({
      callerId: "test",
      requestId: "p2-stalled-missing",
      sessionId: sMissingChild.id,
      userPrompt: "Died while disconnected",
    });
    const tClosed = orch.submitTurn({
      callerId: "test",
      requestId: "p2-stalled-closed",
      sessionId: sClosedStalled.id,
      userPrompt: "Closed while stalled",
    });
    orch.claimPendingOutbox("turn", 10);

    // Transition all 3 running jobs to 'stalled' via detectStalledJobs
    const oldActivity = Date.now() - 300_000;
    db.db
      .prepare("UPDATE jobs SET last_activity_at = ? WHERE run_id IN (?, ?, ?)")
      .run(oldActivity, tReattach.runId, tMissing.runId, tClosed.runId);
    const stalledIds = orch.detectStalledJobs(180_000);
    expect(stalledIds).toHaveLength(3);

    db.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sClosedStalled.id);

    const reconcile = orch.reconcileNodeRuns("node-1", [
      { runId: tReattach.runId, sessionId: sReattach.id, generation: tReattach.generation, lastEventSeq: 5 },
      { runId: tClosed.runId, sessionId: sClosedStalled.id, generation: tClosed.generation, lastEventSeq: 2 },
    ]);

    expect(reconcile.reattachedRunIds).toEqual([tReattach.runId]);
    expect(reconcile.retiredRunIds.sort()).toEqual([tMissing.runId, tClosed.runId].sort());
    expect(reconcile.staleRunsToCancel.map((r) => r.runId)).toEqual([tClosed.runId]);
    expect(reconcile.affectedBatchParents).toEqual([
      { parentSessionId: sParentBatch.id, batchId: waitingBatch.id, shouldWakeParent: true },
    ]);

    const jobStates = db.db
      .prepare("SELECT run_id, state FROM jobs WHERE run_id IN (?, ?, ?)")
      .all(tReattach.runId, tMissing.runId, tClosed.runId) as Array<{ run_id: string; state: string }>;
    const stateByRun = new Map(jobStates.map((j) => [j.run_id, j.state]));
    expect(stateByRun.get(tReattach.runId)).toBe("running");
    expect(stateByRun.get(tMissing.runId)).toBe("interrupted_unknown");
    expect(stateByRun.get(tClosed.runId)).toBe("interrupted_unknown");
    expect(orch.getSession(sMissingChild.id)?.status).toBe("interrupted_unknown");

    db.close();
  });

  it("v0.7.2 [DB v8]: migrates pre-v8 DB idempotently and backfills sessions.rolled_over_to & workstream_docs_fts", () => {
    const legacyV7Path = join(tmpdir(), `nous-legacy-v7-${Date.now()}.sqlite`);
    tempDirs.push(legacyV7Path, `${legacyV7Path}-wal`, `${legacyV7Path}-shm`);
    const now = Date.now();
    const rawDb = new DatabaseSync(legacyV7Path);
    rawDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '7');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offline', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard', worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'medium',
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle',
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT,
        archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL,
        payload_json TEXT NOT NULL, duration_ms INTEGER, superseded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, parent_job_id TEXT,
        node_id TEXT NOT NULL, generation INTEGER NOT NULL, permission_level TEXT NOT NULL DEFAULT 'L1',
        state TEXT NOT NULL, last_activity_at INTEGER NOT NULL, error_text TEXT,
        created_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE workstreams (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
        coordinator_bot_id TEXT, brief_md TEXT NOT NULL DEFAULT '', closure_summary TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
      );
      CREATE TABLE workstream_docs (
        id TEXT PRIMARY KEY, workstream_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
        content_md TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL, UNIQUE(workstream_id, slug)
      );
    `);
    rawDb
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n1', 'Node1', 'linux', 'x64', 'pk', 'offline', ?)")
      .run(now);
    rawDb
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b1', 'Bot1', 'n1', 'codex-acp', 'gpt-5', '/tmp', ?)")
      .run(now);
    rawDb
      .prepare("INSERT INTO sessions (id, bot_id, node_id, root_session_id, provider, model, status, created_at, updated_at) VALUES ('s_old', 'b1', 'n1', 's_old', 'codex-acp', 'gpt-5', 'closed', ?, ?)")
      .run(now, now);
    rawDb
      .prepare("INSERT INTO sessions (id, bot_id, node_id, parent_session_id, root_session_id, provider, model, status, created_at, updated_at) VALUES ('s_new', 'b1', 'n1', 's_old', 's_old', 'codex-acp', 'gpt-5', 'idle', ?, ?)")
      .run(now, now);
    rawDb
      .prepare("INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at) VALUES ('evt_ro_1', 's_old', 3, 1, 'session_rolled_over', ?, ?)")
      .run(JSON.stringify({ successorSessionId: "s_new", reason: "window" }), now);
    rawDb
      .prepare("INSERT INTO workstreams (id, title, status, brief_md, created_at, updated_at) VALUES ('ws_legacy', 'Legacy Initiative', 'active', 'Initial brief', ?, ?)")
      .run(now, now);
    rawDb
      .prepare("INSERT INTO workstream_docs (id, workstream_id, slug, title, content_md, updated_at) VALUES ('doc_legacy_1', 'ws_legacy', 'architecture-rfc', 'Architecture RFC', 'Uses QuantumCacheCoordinator for deduplication.', ?)")
      .run(now);
    rawDb.close();

    // First migration from v7 upgrades cleanly through v8 and v9
    const migrated = new CoreDatabase(legacyV7Path);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    const meta = migrated.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    const orch = new CoreOrchestrator(migrated, new CoreEventBus());
    expect(orch.getSession("s_old")?.rolledOverTo).toBe("s_new");
    expect(orch.getSession("s_new")?.rolledOverTo).toBeNull();
    expect(orch.getWorkstream("ws_legacy")?.phase).toBe("in_progress");

    // Backfilled workstream_docs_fts is immediately searchable!
    const hits = orch.searchWorkstreams("QuantumCacheCoordinator");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.workstreamId).toBe("ws_legacy");
    expect(hits[0]?.matchSource).toBe("doc");
    expect(hits[0]?.matchDocSlug).toBe("architecture-rfc");
    migrated.close();

    // Second open must be 100% idempotent (no duplicate workstream_docs_fts entries)
    const reopened = new CoreDatabase(legacyV7Path);
    const ftsCount = (
      reopened.db.prepare("SELECT COUNT(*) AS cnt FROM workstream_docs_fts WHERE doc_id = 'doc_legacy_1'").get() as {
        cnt: number;
      }
    ).cnt;
    expect(ftsCount).toBe(1);
    reopened.close();
  }, 20_000);

  it("v0.7.2 [PR-A-P0-3]: assesses rollover using peakContextTokens or conservative uncached fallback (never 526% cached gross input) and chains rolled_over_to", () => {
    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 10_000_000 });
    const s1 = orch.createSession({ botId: bot.id, title: "Multi-tool session", contextWindowTokens: 200_000 });

    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "ro-acc-1",
      sessionId: s1.id,
      userPrompt: "Run multi-tool analysis",
    });

    // Cumulative multi-tool gross input = 1,052,000 (980,000 cached + 72,000 uncached), output = 12,000, NO peakContextTokens
    // Conservative fallback = (1_052_000 - 980_000) + 12_000 = 84_000 / 200_000 = 42% -> MUST be "ok" (NOT 526% hard_rollover!)
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 1_052_000, cachedTokens: 980_000, outputTokens: 12_000 },
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Step 1 complete" },
    });

    const a1 = orch.assessRollover(s1.id);
    expect(a1.level).toBe("ok");
    expect(a1.windowRatio).toBeCloseTo(84_000 / 200_000, 4);

    // Billing/budget accounting remains completely intact
    const s1After = orch.getSession(s1.id)!;
    expect(s1After.totalInputTokens).toBe(1_052_000);
    expect(s1After.totalCachedTokens).toBe(980_000);
    expect(s1After.totalOutputTokens).toBe(12_000);
    expect(s1After.lastTurnContextTokens).toBe(84_000);

    // Provider supplies explicit peakContextTokens = 90_000 despite high gross input -> 45% -> ok
    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "ro-acc-2",
      sessionId: s1.id,
      userPrompt: "Step 2",
    });
    expect(t2.rolledOverFrom).toBeUndefined();
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "usage",
        inputTokens: 1_400_000,
        cachedTokens: 900_000,
        outputTokens: 10_000,
        peakContextTokens: 90_000,
      },
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Step 2 complete" },
    });
    expect(orch.assessRollover(s1.id).level).toBe("ok");
    expect(orch.assessRollover(s1.id).windowRatio).toBeCloseTo(0.45, 4);

    // Provider supplies peakContextTokens = 166_000 (83% >= 80%) -> triggers hard_rollover and links rolled_over_to!
    const t3 = orch.submitTurn({
      callerId: "test",
      requestId: "ro-acc-3",
      sessionId: s1.id,
      userPrompt: "Step 3",
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t3.runId,
      generation: t3.generation,
      event: {
        type: "usage",
        inputTokens: 300_000,
        cachedTokens: 250_000,
        outputTokens: 5_000,
        peakContextTokens: 166_000,
      },
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t3.runId,
      generation: t3.generation,
      event: { type: "done", finalText: "Step 3 complete" },
    });
    expect(orch.assessRollover(s1.id).level).toBe("hard_rollover");

    const t4 = orch.submitTurn({
      callerId: "test",
      requestId: "ro-acc-4",
      sessionId: s1.id,
      userPrompt: "Step 4 rolls over",
    });
    expect(t4.rolledOverFrom).toBe(s1.id);
    const s1Closed = orch.getSession(s1.id)!;
    const s2 = orch.getSession(t4.sessionId)!;
    expect(s1Closed.status).toBe("closed");
    expect(s1Closed.rolledOverTo).toBe(s2.id);
    expect(s2.rolledOverTo).toBeNull();

    db.close();
  });

  it("v0.7.2 [PR-A-P0-9 & PR-A-P2]: persists structured L2 matchedRule/matchedSnippet and aligns control revival window to 315s", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id, title: "Approval & Revival" });
    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "appr-struct-1",
      sessionId: sess.id,
      userPrompt: "Clean cache dir",
    });

    const accepted = orch.recordApprovalRequest({
      approvalId: "appr_struct_1",
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Delete directory outside /tmp",
      commandPreview: "echo start\nrm -rf /var/app/cache\necho end",
      matchedRule: "rm -rf",
      matchedSnippet: "rm -rf /var/app/cache",
      createdAt: Date.now(),
    });
    expect(accepted).toBe(true);

    const pending = orch.listPendingApprovals(10);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      approvalId: "appr_struct_1",
      matchedRule: "rm -rf",
      matchedSnippet: "rm -rf /var/app/cache",
    });

    // Control revival default window is 315_000ms (strictly covers NodeAgent 310_000ms timeout)
    expect(DEFAULT_CONTROL_REVIVAL_WINDOW_MS).toBe(315_000);
    const now = Date.now();
    const insDead = db.db.prepare(
      `INSERT INTO outbox_effects (id, lane, session_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, last_error, created_at, updated_at)
       VALUES (?, 'control', ?, 1, 'policy.approval_resolve', 'node-1', '{}', 'dead', 16, 0, 'offline', ?, ?)`,
    );
    insDead.run("eff_310s", sess.id, now - 310_000, now - 305_000);
    insDead.run("eff_320s", sess.id, now - 320_000, now - 318_000);

    const revived = orch.reviveRecentDeadControlEffects("node-1", undefined, now);
    expect(revived).toBe(1);
    const rows = db.db
      .prepare("SELECT id, status FROM outbox_effects WHERE id IN ('eff_310s', 'eff_320s')")
      .all() as Array<{ id: string; status: string }>;
    const byId = new Map(rows.map((r) => [r.id, r.status]));
    expect(byId.get("eff_310s")).toBe("pending");
    expect(byId.get("eff_320s")).toBe("dead");

    db.close();
  });

  it("v0.7.2 [PR-B-1]: persists durable plan_update events, inherits unfinished entries across rollover, and restores plan snapshot on rollback", () => {
    const { db, bus, orch, bot } = setupEngine();
    const durableKinds: string[] = [];
    bus.onDurable((evt) => durableKinds.push(evt.kind));

    const sess = orch.createSession({ botId: bot.id, title: "Plan Bar Session", contextWindowTokens: 1000 });

    // Turn 1: emit plan_update with 3 steps
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "plan-t1",
      sessionId: sess.id,
      userPrompt: "Build feature X",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        planId: "p-main",
        source: "acp",
        entries: [
          { content: "Design schema", status: "completed", priority: "high" },
          { content: "Implement handler", status: "in_progress", priority: "high", activeForm: "Implementing handler" },
          { content: "Write regression tests", status: "pending", priority: "medium" },
        ],
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Handler in progress" },
    });

    expect(durableKinds).toContain("plan_update");
    const afterT1 = orch.getSession(sess.id)!;
    expect(afterT1.latestPlan?.planId).toBe("p-main");
    expect(afterT1.latestPlan?.turnIndex).toBe(1);
    expect(afterT1.latestPlan?.entries).toHaveLength(3);

    // Turn 2: update plan to mark step 2 completed, then rollback to turn 1 -> restores Turn 1's snapshot!
    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "plan-t2",
      sessionId: sess.id,
      userPrompt: "Finish handler",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "plan_update",
        planId: "p-main",
        source: "acp",
        entries: [
          { content: "Design schema", status: "completed", priority: "high" },
          { content: "Implement handler", status: "completed", priority: "high" },
          { content: "Write regression tests", status: "in_progress", priority: "medium" },
        ],
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Now testing" },
    });
    expect(orch.getSession(sess.id)?.latestPlan?.entries[1]?.status).toBe("completed");

    // Rollback to turn 1 -> latestPlan restores Turn 1's plan (step 2 back to in_progress)
    const rolledBackT1 = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 1,
      supportsNativeRollback: false,
    });
    expect(rolledBackT1.latestPlan?.turnIndex).toBe(1);
    expect(rolledBackT1.latestPlan?.entries[1]?.status).toBe("in_progress");

    // Trigger hard rollover -> successor inherits ONLY unfinished entries (2 of 3) with turnIndex = 0 and summary in continuityBrief!
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: rolledBackT1.generation,
      event: { type: "usage", inputTokens: 900, cachedTokens: 0, outputTokens: 10, peakContextTokens: 900 },
    });
    const rolled = orch.submitTurn({
      callerId: "test",
      requestId: "plan-rollover",
      sessionId: sess.id,
      userPrompt: "Continue in fresh segment",
    });
    expect(rolled.rolledOverFrom).toBe(sess.id);
    const successor = orch.getSession(rolled.sessionId)!;
    expect(successor.latestPlan?.turnIndex).toBe(0);
    expect(successor.latestPlan?.entries.map((e) => e.content)).toEqual([
      "Implement handler",
      "Write regression tests",
    ]);
    expect(successor.continuityBrief).toContain("Unfinished Plan Steps:");
    expect(successor.continuityBrief).toContain("Implement handler");

    // Emitting plan_update with removed: true clears latestPlan to null
    orch.ingestTurnEvent({
      sessionId: successor.id,
      runId: rolled.runId,
      generation: rolled.generation,
      event: { type: "plan_update", planId: "p-main", entries: [], removed: true },
    });
    expect(orch.getSession(successor.id)?.latestPlan).toBeNull();

    // Rollback to turn 0 clears latestPlan to null
    const fresh = orch.createSession({ botId: bot.id });
    const ft = orch.submitTurn({ callerId: "test", requestId: "plan-t0", sessionId: fresh.id, userPrompt: "Go" });
    orch.ingestTurnEvent({
      sessionId: fresh.id,
      runId: ft.runId,
      generation: ft.generation,
      event: { type: "plan_update", entries: [{ content: "One", status: "pending", priority: "low" }] },
    });
    expect(orch.getSession(fresh.id)?.latestPlan?.entries).toHaveLength(1);
    const rb0 = orch.prepareRollback({ sessionId: fresh.id, targetTurn: 0, supportsNativeRollback: false });
    expect(rb0.latestPlan).toBeNull();

    db.close();
  });

  it("v0.7.2 [PR-B-2 & PR-B-3 #7]: supports Workstream phase, workstream_docs_fts sync & boundary snippets, subtree binding, and beforeSeq pagination", () => {
    const { db, orch, bot } = setupEngine();

    // 1. Workstream phase CRUD
    const ws = orch.createWorkstream({
      title: "Unified Auth Platform",
      phase: "planning",
      briefMd: "Consolidate session tokens and rate limiters across services.",
    });
    expect(ws.phase).toBe("planning");
    const wsUpdated = orch.updateWorkstream(ws.id, { phase: "verifying" })!;
    expect(wsUpdated.phase).toBe("verifying");

    // 2. workstream_docs FTS5 sync (insert, ON CONFLICT update, delete) + English/CJK boundary-aware snippets
    const doc = orch.upsertWorkstreamDoc(ws.id, "token-spec", {
      title: "Token Specification",
      authorBotId: bot.id,
      contentMd:
        "The authentication middleware validates refreshable credentials automatically across distributed gateways. " +
        "在多端联调阶段，所有客户端必须校验签发时间，并且严格遵循幂等契约约定。",
    });
    expect(doc.authorBotId).toBe(bot.id);

    // Search hits doc via FTS5 (>=3 chars) and does NOT slice English words mid-word
    const enHits = orch.searchWorkstreams("validates");
    expect(enHits).toHaveLength(1);
    expect(enHits[0]?.workstreamId).toBe(ws.id);
    expect(enHits[0]?.matchSource).toBe("doc");
    expect(enHits[0]?.matchDocSlug).toBe("token-spec");
    expect(enHits[0]?.matchDocTitle).toBe("Token Specification");
    expect(enHits[0]?.phase).toBe("verifying");
    expect(enHits[0]?.snippet).toContain("<mark>validates</mark>");
    expect(enHits[0]?.snippet).toContain("authentication");
    expect(enHits[0]?.snippet).toContain("middleware");

    // 2-char CJK LIKE fallback hits workstream_docs as well!
    const cjkLikeHits = orch.searchWorkstreams("契约");
    expect(cjkLikeHits).toHaveLength(1);
    expect(cjkLikeHits[0]?.matchSource).toBe("doc");
    expect(cjkLikeHits[0]?.snippet).toContain("<mark>契约</mark>");

    // Updating the same slug replaces FTS5 entry cleanly (old unique token no longer hits!)
    orch.upsertWorkstreamDoc(ws.id, "token-spec", {
      title: "Token Specification v2",
      authorBotId: bot.id,
      contentMd: "Replaced content with EphemeralNonceVerifier protocol.",
    });
    expect(orch.searchWorkstreams("validates")).toHaveLength(0);
    const updatedHits = orch.searchWorkstreams("EphemeralNonceVerifier");
    expect(updatedHits).toHaveLength(1);
    expect(updatedHits[0]?.matchDocTitle).toBe("Token Specification v2");

    // Deleting doc removes it from workstream_docs_fts
    expect(orch.deleteWorkstreamDoc(ws.id, "token-spec")).toBe(true);
    expect(orch.searchWorkstreams("EphemeralNonceVerifier")).toHaveLength(0);

    // 3. bindSessionToWorkstream (single & full root_session_id subtree)
    const rootSess = orch.createSession({ botId: bot.id, title: "Root Coordinator" });
    const childSess = orch.createSession({ botId: bot.id, parentSessionId: rootSess.id, title: "Child Worker" });
    const grandChild = orch.createSession({ botId: bot.id, parentSessionId: childSess.id, title: "Leaf Worker" });
    const batch = orch.createDelegationBatch({
      parentSessionId: rootSess.id,
      wakePolicy: "wait_all",
      expectedSessions: [childSess.id],
    });

    // Single-session bind only updates target
    const singleBind = orch.bindSessionToWorkstream(rootSess.id, ws.id, { includeSubtree: false });
    expect(singleBind.updatedSessionIds).toEqual([rootSess.id]);
    expect(orch.getSession(childSess.id)?.workstreamId).toBeNull();

    // Subtree bind updates root + child + grandchild + open batch!
    const treeBind = orch.bindSessionToWorkstream(rootSess.id, ws.id, { includeSubtree: true });
    expect(treeBind.updatedSessionIds).toEqual([rootSess.id, childSess.id, grandChild.id]);
    expect(orch.getSession(childSess.id)?.workstreamId).toBe(ws.id);
    expect(orch.getSession(grandChild.id)?.workstreamId).toBe(ws.id);
    expect(orch.getDelegationBatch(batch.id)?.workstreamId).toBe(ws.id);

    // Unbind full subtree with null
    const unbind = orch.bindSessionToWorkstream(rootSess.id, null, { includeSubtree: true });
    expect(unbind.updatedSessionIds).toHaveLength(3);
    expect(orch.getSession(grandChild.id)?.workstreamId).toBeNull();

    // 4. beforeSeq cursor pagination + countSessionEventsBefore
    const pageSess = orch.createSession({ botId: bot.id, title: "Long History" });
    for (let i = 1; i <= 6; i++) {
      const t = orch.submitTurn({
        callerId: "test",
        requestId: `pg-${i}`,
        sessionId: pageSess.id,
        userPrompt: `Turn ${i}`,
      });
      orch.ingestTurnEvent({
        sessionId: pageSess.id,
        runId: t.runId,
        generation: t.generation,
        event: { type: "done", finalText: `Reply ${i}`, nativeSessionRef: "nat-page-1" },
      });
    }
    const allEvts = orch.listSessionEvents(pageSess.id, 100);
    expect(allEvts).toHaveLength(12);

    const latestPage = orch.listSessionEvents(pageSess.id, { tail: 4 });
    expect(latestPage.map((e) => e.seq)).toEqual(allEvts.slice(8, 12).map((e) => e.seq));
    expect(orch.countSessionEventsBefore(pageSess.id, latestPage[0]!.seq)).toBe(8);

    const prevPage1 = orch.listSessionEvents(pageSess.id, { beforeSeq: latestPage[0]!.seq, limit: 5 });
    expect(prevPage1.map((e) => e.seq)).toEqual(allEvts.slice(3, 8).map((e) => e.seq));
    expect(orch.countSessionEventsBefore(pageSess.id, prevPage1[0]!.seq)).toBe(3);

    // Positional 3-arg overload works identically
    const prevPage2 = orch.listSessionEvents(pageSess.id, 5, prevPage1[0]!.seq);
    expect(prevPage2.map((e) => e.seq)).toEqual(allEvts.slice(0, 3).map((e) => e.seq));
    expect(orch.countSessionEventsBefore(pageSess.id, prevPage2[0]!.seq)).toBe(0);

    db.close();
  });

  it("v0.7.2 [PR-C-3 & PR-C-6]: sanitizes machine-wrapped session titles, persists node telemetry, enforces safe deleteNode, and supports job dismissal", () => {
    // 1. sanitizeSessionTitle strips <card title="...">, [TIER:*], [turn:...], 【来自...】
    expect(
      sanitizeSessionTitle('<card title="Build Alert">[TIER:fast] [turn:3] 【来自外部通道】修复接口超时问题</card>'),
    ).toBe("修复接口超时问题");
    expect(sanitizeSessionTitle('<card title="发布通知"></card>')).toBe("发布通知");
    expect(sanitizeSessionTitle("[turn:12] [TIER:L1] ## Investigate flaky **CI** test")).toBe(
      "Investigate flaky CI test",
    );
    expect(
      deriveAutoSessionTitle('<card title="Task">[turn:1] 【来自群聊】排查构建缓存命中率下降问题</card>'),
    ).toBe("排查构建缓存命中率下降问题");

    const { db, orch, bot } = setupEngine();

    // 2. Node telemetry persisted on upsertNode & recordNodeHeartbeat / touchNodeHeartbeat
    const n2 = orch.upsertNode({
      id: "node-edge-2",
      name: "Edge Node",
      platform: "linux",
      arch: "arm64",
      publicKey: "pk-edge",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "online",
      agentVersion: "0.7.2",
    });
    expect(n2.agentVersion).toBe("0.7.2");
    expect(n2.cpuLoadPct).toBeNull();

    orch.recordNodeHeartbeat("node-edge-2", { cpuLoadPct: 42.5, memoryUsedMb: 3072, agentVersion: "0.7.2" });
    const n2After = orch.getNode("node-edge-2")!;
    expect(n2After.cpuLoadPct).toBeCloseTo(42.5, 2);
    expect(n2After.memoryUsedMb).toBe(3072);
    expect(n2After.agentVersion).toBe("0.7.2");

    // 3. deleteNode rejects online nodes with NODE_ONLINE, deletes clean offline nodes
    expect(() => orch.deleteNode("node-edge-2")).toThrow(GuardrailError);
    try {
      orch.deleteNode("node-edge-2");
    } catch (err) {
      expect((err as GuardrailError).code).toBe("NODE_ONLINE");
    }

    orch.markNodeOffline("node-edge-2");
    const delRes = orch.deleteNode("node-edge-2");
    expect(delRes.deleted).toBe(true);
    expect(orch.getNode("node-edge-2")).toBeNull();

    // Node still referenced by a bot throws NODE_IN_USE even when offline
    orch.markNodeOffline("node-1");
    expect(() => orch.deleteNode("node-1")).toThrow(GuardrailError);
    try {
      orch.deleteNode("node-1");
    } catch (err) {
      expect((err as GuardrailError).code).toBe("NODE_IN_USE");
    }

    // 4. Job dismiss excludes dismissed jobs from NeedsYou / listActiveFailedJobs while preserving history
    const sess = orch.createSession({ botId: bot.id, title: "Job Dismiss Test" });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "jd-1", sessionId: sess.id, userPrompt: "Fail 1" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "error", code: "E1", message: "Timeout 1", retryable: false },
    });
    const t2 = orch.submitTurn({ callerId: "test", requestId: "jd-2", sessionId: sess.id, userPrompt: "Fail 2" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "error", code: "E2", message: "Timeout 2", retryable: false },
    });

    expect(orch.listActiveFailedJobs(20)).toHaveLength(2);
    expect(orch.dismissJob(t1.jobId)).toBe(true);
    expect(orch.listActiveFailedJobs(20).map((j) => j.jobId)).toEqual([t2.jobId]);
    // Full history remains queryable!
    const allFailed = orch.listRecentFailedJobs(20, { includeDismissed: true });
    expect(allFailed).toHaveLength(2);
    expect(allFailed.find((j) => j.jobId === t1.jobId)?.dismissedAt).not.toBeNull();

    // Bulk dismiss remaining failed jobs
    expect(orch.dismissFailedJobs()).toBe(1);
    expect(orch.listActiveFailedJobs(20)).toHaveLength(0);
    expect(orch.listRecentFailedJobs(20, { includeDismissed: true })).toHaveLength(2);

    db.close();
  });

  it("v0.7.2b [DB v9]: idempotently migrates v8 DB, backfills edge_kind, cycle-safe logical_lane_id, and peak_context_tokens", () => {
    const legacyV8Path = join(tmpdir(), `nous-legacy-v8-${Date.now()}.sqlite`);
    tempDirs.push(legacyV8Path, `${legacyV8Path}-wal`, `${legacyV8Path}-shm`);
    const now = Date.now();
    const rawDb = new DatabaseSync(legacyV8Path);
    rawDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '8');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offline', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL,
        cpu_load_pct REAL, memory_used_mb REAL, agent_version TEXT, meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard', worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'medium',
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_turn_context_tokens INTEGER, native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle', turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT, rolled_over_to TEXT,
        latest_plan_json TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL,
        payload_json TEXT NOT NULL, duration_ms INTEGER, superseded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
    `);

    rawDb
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n1', 'Primary', 'linux', 'x64', 'pk', 'online', ?)")
      .run(now);
    rawDb
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b_coord', 'coordinator', 'n1', 'codex-acp', 'gpt-5.4', '/tmp', ?)")
      .run(now);
    rawDb
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b_work', 'worker', 'n1', 'claude-acp', 'claude-sonnet-4-6', '/tmp', ?)")
      .run(now);

    const insSess = rawDb.prepare(
      `INSERT INTO sessions (id, bot_id, node_id, parent_session_id, root_session_id, provider, model, status, last_turn_context_tokens, rolled_over_to, created_at, updated_at)
       VALUES (?, ?, 'n1', ?, ?, 'codex-acp', 'gpt-5.4', ?, ?, ?, ?, ?)`,
    );
    // 3-gen rollover chain: s_g1 -> s_g2 (via rolled_over_to) -> s_g3 (via session_rolled_over event only!)
    insSess.run("s_g1", "b_coord", null, "s_g1", "closed", 180_000, "s_g2", now - 3000, now - 2500);
    insSess.run("s_g2", "b_coord", "s_g1", "s_g1", "closed", 165_000, null, now - 2000, now - 1500);
    insSess.run("s_g3", "b_coord", "s_g2", "s_g1", "idle", 42_000, null, now - 1000, now - 500);
    // Delegated child + its rollover
    insSess.run("s_del1", "b_work", "s_g1", "s_g1", "closed", 170_000, "s_del2", now - 2400, now - 1800);
    insSess.run("s_del2", "b_work", "s_del1", "s_g1", "idle", 31_000, null, now - 1700, now - 900);
    // Standalone root
    insSess.run("s_solo", "b_coord", null, "s_solo", "idle", null, null, now - 500, now - 100);
    // Corrupted rollover cycle: s_cyc1 <-> s_cyc2 (must not infinite loop!)
    insSess.run("s_cyc1", "b_coord", null, "s_cyc1", "closed", 50_000, "s_cyc2", now - 4000, now - 3900);
    insSess.run("s_cyc2", "b_coord", "s_cyc1", "s_cyc1", "closed", 55_000, "s_cyc1", now - 3800, now - 3700);

    rawDb
      .prepare(
        "INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at) VALUES ('ev_ro_g2', 's_g2', 2, 1, 'session_rolled_over', ?, ?)",
      )
      .run(JSON.stringify({ successorSessionId: "s_g3", reason: "window >= 80%" }), now - 1500);
    rawDb.close();

    // First open migrates v8 -> v9+
    const migrated = new CoreDatabase(legacyV8Path);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
    const meta = migrated.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    // Verify idx_sessions_logical_lane_id exists
    const idxRow = migrated.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_logical_lane_id'")
      .get() as { name?: string } | undefined;
    expect(idxRow?.name).toBe("idx_sessions_logical_lane_id");

    const orch = new CoreOrchestrator(migrated, new CoreEventBus());
    expect(orch.getSession("s_g1")).toMatchObject({
      edgeKind: "root",
      logicalLaneId: "s_g1",
      peakContextTokens: 180_000,
    });
    expect(orch.getSession("s_g2")).toMatchObject({
      edgeKind: "rollover",
      logicalLaneId: "s_g1",
      peakContextTokens: 165_000,
      rolledOverTo: "s_g3",
    });
    expect(orch.getSession("s_g3")).toMatchObject({
      edgeKind: "rollover",
      logicalLaneId: "s_g1",
      peakContextTokens: 42_000,
    });
    expect(orch.getSession("s_del1")).toMatchObject({
      edgeKind: "delegation",
      logicalLaneId: "s_del1",
      peakContextTokens: 170_000,
    });
    expect(orch.getSession("s_del2")).toMatchObject({
      edgeKind: "rollover",
      logicalLaneId: "s_del1",
      peakContextTokens: 31_000,
    });
    expect(orch.getSession("s_solo")).toMatchObject({
      edgeKind: "root",
      logicalLaneId: "s_solo",
      peakContextTokens: 0,
    });
    // Cycle-safe convergence on earliest node s_cyc1
    expect(orch.getSession("s_cyc1")?.logicalLaneId).toBe("s_cyc1");
    expect(orch.getSession("s_cyc2")?.logicalLaneId).toBe("s_cyc1");
    migrated.close();

    // Second open is 100% idempotent
    const reopened = new CoreDatabase(legacyV8Path);
    const orch2 = new CoreOrchestrator(reopened, new CoreEventBus());
    expect(orch2.getSession("s_g3")?.logicalLaneId).toBe("s_g1");
    expect(orch2.getSession("s_del2")?.edgeKind).toBe("rollover");
    reopened.close();
  }, 20_000);

  it("v0.7.2b [Rollover Engine]: resolves provider-aware context windows, tracks peak_context_tokens, and returns continuityBrief + rolloverReason on receipt", () => {
    // 1. Provider/model default context windows
    expect(resolveDefaultContextWindowTokens("gemini-acp", "gemini-2.5-pro")).toBe(1_000_000);
    expect(resolveDefaultContextWindowTokens("agy-acp", "gemini-2.5-flash")).toBe(1_000_000);
    expect(resolveDefaultContextWindowTokens("agy-acp", "custom-alias")).toBe(1_000_000);
    expect(resolveDefaultContextWindowTokens("agy-acp", "claude-sonnet-4-6")).toBe(200_000);
    expect(resolveDefaultContextWindowTokens("claude-acp", "claude-opus-4-6")).toBe(200_000);
    expect(resolveDefaultContextWindowTokens("codex-acp", "gpt-5.4")).toBe(272_000);
    expect(resolveDefaultContextWindowTokens("codex-acp", "o3")).toBe(272_000);
    expect(resolveDefaultContextWindowTokens("codex-acp", "o4-mini")).toBe(272_000);
    expect(resolveDefaultContextWindowTokens("custom-acp", "unknown-model")).toBe(200_000);

    const { db, bus, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    // Gemini session automatically gets 1,000,000 context window; explicit override still wins
    const gemSess = orch.createSession({
      botId: bot.id,
      provider: "gemini-acp",
      model: "gemini-2.5-pro",
      title: "Large context task",
    });
    expect(gemSess.contextWindowTokens).toBe(1_000_000);
    expect(gemSess.edgeKind).toBe("root");
    expect(gemSess.logicalLaneId).toBe(gemSess.id);

    const overrideSess = orch.createSession({
      botId: bot.id,
      provider: "gemini-acp",
      model: "gemini-2.5-pro",
      contextWindowTokens: 120_000,
    });
    expect(overrideSess.contextWindowTokens).toBe(120_000);

    // 250k peak context on 1M Gemini window = 25% -> ok (NOT false rollover!)
    const t1 = orch.submitTurn({
      callerId: "web",
      requestId: "gem-t1",
      sessionId: gemSess.id,
      userPrompt: "Inspect packages/core-engine/src/orchestrator.ts for PR #77",
    });
    orch.ingestTurnEvent({
      sessionId: gemSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "usage",
        inputTokens: 4_500_000,
        cachedTokens: 4_100_000,
        outputTokens: 15_000,
        peakContextTokens: 250_000,
      },
    });
    orch.ingestTurnEvent({
      sessionId: gemSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Inspected orchestrator.ts cleanly." },
    });
    expect(orch.getSession(gemSess.id)?.peakContextTokens).toBe(250_000);
    expect(orch.assessRollover(gemSess.id).level).toBe("ok");
    expect(orch.assessRollover(gemSess.id).windowRatio).toBeCloseTo(0.25, 4);

    // Bump peak context to 820k (82% >= 80%) -> triggers hard_rollover on next submitTurn
    const t2 = orch.submitTurn({
      callerId: "web",
      requestId: "gem-t2",
      sessionId: gemSess.id,
      userPrompt: "Deep audit across modules",
    });
    orch.ingestTurnEvent({
      sessionId: gemSess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "usage",
        inputTokens: 900_000,
        cachedTokens: 600_000,
        outputTokens: 8_000,
        peakContextTokens: 820_000,
      },
    });
    orch.ingestTurnEvent({
      sessionId: gemSess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Completed audit of packages/core-engine/src/database.ts." },
    });

    const rolloverBroadcasts: Array<{ kind: string; payload: unknown }> = [];
    const unsub = bus.onDurable((evt) => {
      if (evt.kind === "session_rolled_over") rolloverBroadcasts.push(evt);
    });

    const t3 = orch.submitTurn({
      callerId: "web",
      requestId: "gem-t3",
      sessionId: gemSess.id,
      userPrompt: "Apply fixes now",
    });
    unsub();

    expect(t3.rolledOverFrom).toBe(gemSess.id);
    expect(t3.sessionId).not.toBe(gemSess.id);
    expect(t3.rolloverReason).toContain("82.0%");
    expect(t3.continuityBrief).toContain("## 当前目标");
    expect(t3.continuityBrief).toContain("## 已完成改动与产物");
    expect(t3.continuityBrief).toContain("## 阻塞与未决风险");
    expect(t3.continuityBrief).toContain("## 下一步动作");

    // Idempotent retry returns the exact same receipt including continuityBrief & rolloverReason
    const t3Retry = orch.submitTurn({
      callerId: "web",
      requestId: "gem-t3",
      sessionId: gemSess.id,
      userPrompt: "Apply fixes now",
    });
    expect(t3Retry.deduplicated).toBe(true);
    expect(t3Retry.sessionId).toBe(t3.sessionId);
    expect(t3Retry.rolloverReason).toBe(t3.rolloverReason);
    expect(t3Retry.continuityBrief).toBe(t3.continuityBrief);

    // Successor session metadata and durable broadcast verified
    const successor = orch.getSession(t3.sessionId)!;
    expect(successor.edgeKind).toBe("rollover");
    expect(successor.logicalLaneId).toBe(gemSess.id);
    expect(successor.peakContextTokens).toBe(0);
    expect(rolloverBroadcasts).toHaveLength(1);
    expect(rolloverBroadcasts[0]?.payload).toMatchObject({
      successorSessionId: successor.id,
      rolloverReason: t3.rolloverReason,
      continuityBrief: t3.continuityBrief,
    });

    db.close();
  });

  it("v0.7.2b [Continuity Brief]: produces structured 4-section brief with Workstream briefMd, full paths, errors, unfinished plan, and supports async Fast-Tier hook with fallback", async () => {
    // 1. Direct deterministic brief quality check (preserves full paths, PR IDs, last 2 conclusions, errors, unfinished plan, <= 1500 chars)
    const longConclusion1 =
      "Updated packages/core-engine/src/database.ts to bump schema version to v9 and backfill logical_lane_id cleanly for PR #108 and ISSUE-404 without dropping historical rows. Verified idempotent reopening across legacy fixtures.";
    const longConclusion2 =
      "Implemented packages/core-engine/src/orchestrator.ts trace aggregation and validated weighted cost accounting across multi-bot delegations; remaining test verification pending on apps/web/src/components/RightInspector.tsx.";
    const brief = buildDeterministicContinuityBrief({
      title: "Delegation & Rollover Upgrade",
      workstreamTitle: "Platform Telemetry v0.7.2",
      workstreamBriefMd: "Deliver objective delegation graph, continuous rollover stream, and generic Observatory metrics.",
      rolloverReason: "Context window ratio 83.5% >= 80%",
      latestPlan: {
        entries: [
          { content: "Migrate SQLite to v9", status: "completed", priority: "high" },
          { content: "Wire TaskCollaborationGraph in RightInspector", status: "in_progress", priority: "high" },
          { content: "Add E2E rollover verification", status: "pending", priority: "medium" },
        ],
        source: "acp",
        turnIndex: 2,
        updatedAt: Date.now(),
      },
      events: [
        { turnIndex: 1, kind: "user_msg", payload: { text: "Upgrade schema and rollover brief for PR #108" } },
        {
          turnIndex: 1,
          kind: "tool_call",
          payload: { name: "replace_file_content", input: { TargetFile: "packages/core-engine/src/database.ts" } },
        },
        { turnIndex: 1, kind: "assistant_final", payload: { finalText: longConclusion1 } },
        {
          turnIndex: 2,
          kind: "tool_result",
          payload: { isError: true, output: "TypeError: Cannot read properties of undefined in packages/protocol/src/trace.ts:42" },
        },
        { turnIndex: 2, kind: "assistant_final", payload: { finalText: longConclusion2 } },
      ],
    });

    expect(brief.length).toBeLessThanOrEqual(1500);
    expect(brief).toContain("## 当前目标");
    expect(brief).toContain("## 已完成改动与产物");
    expect(brief).toContain("## 阻塞与未决风险");
    expect(brief).toContain("## 下一步动作");
    expect(brief).toContain("Platform Telemetry v0.7.2");
    expect(brief).toContain("packages/core-engine/src/database.ts");
    expect(brief).toContain("packages/core-engine/src/orchestrator.ts");
    expect(brief).toContain("PR #108");
    expect(brief).toContain("ISSUE-404");
    expect(brief).toContain("TypeError: Cannot read properties of undefined");
    expect(brief).toContain("Unfinished Plan Steps:");
    expect(brief).toContain("Wire TaskCollaborationGraph in RightInspector");
    expect(brief).not.toContain("Migrate SQLite to v9"); // completed step omitted from unfinished list

    // 2. Async Fast-Tier generator hook on CoreOrchestratorOptions + clean fallback when hook fails
    const db = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    let hookMode: "succeed" | "fail" = "succeed";
    let hookCalls = 0;
    const orch = new CoreOrchestrator(db, bus, {
      generateContinuityBrief: async (ctx) => {
        hookCalls += 1;
        if (hookMode === "fail") throw new Error("fast_tier_unavailable");
        return `## 当前目标\nFast-Tier Summary for ${ctx.workstreamTitle ?? "session"}\n\n## 已完成改动与产物\n- Preserved ${ctx.events.length} events\n\n## 阻塞与未决风险\n- None\n\n## 下一步动作\n- Continue`;
      },
    });
    orch.upsertNode({
      id: "n-fast",
      name: "Fast Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot = orch.createBot({
      id: "bot-fast",
      name: "fast-bot",
      defaultNodeId: "n-fast",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });
    const ws = orch.createWorkstream({
      title: "Workstream Handoff",
      briefMd: "Keep shared workstream context crisp across rollovers.",
    });

    const s1 = orch.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      contextWindowTokens: 100_000,
    });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "ft-1", sessionId: s1.id, userPrompt: "First step" });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 120_000, cachedTokens: 30_000, outputTokens: 2_000, peakContextTokens: 85_000 },
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "First step done." },
    });

    // Fast-Tier hook succeeds
    const t2 = await orch.submitTurnAsync({
      callerId: "test",
      requestId: "ft-2",
      sessionId: s1.id,
      userPrompt: "Second step",
    });
    expect(hookCalls).toBe(1);
    expect(t2.rolledOverFrom).toBe(s1.id);
    expect(t2.continuityBrief).toContain("Fast-Tier Summary for Workstream Handoff");

    // Trigger another rollover while Fast-Tier hook throws -> falls back cleanly to deterministic 4-section brief
    orch.ingestTurnEvent({
      sessionId: t2.sessionId,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "usage", inputTokens: 95_000, cachedTokens: 10_000, outputTokens: 1_000, peakContextTokens: 88_000 },
    });
    orch.ingestTurnEvent({
      sessionId: t2.sessionId,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Second step completed cleanly." },
    });

    hookMode = "fail";
    const t3 = await orch.submitTurnAsync({
      callerId: "test",
      requestId: "ft-3",
      sessionId: t2.sessionId,
      userPrompt: "Third step",
    });
    expect(hookCalls).toBe(2);
    expect(t3.rolledOverFrom).toBe(t2.sessionId);
    expect(t3.continuityBrief).toContain("## 当前目标");
    expect(t3.continuityBrief).toContain("Workstream Handoff");
    expect(t3.continuityBrief).toContain("Second step completed cleanly.");

    db.close();
  });

  it("v0.7.2b [Live Step Usage]: tracks step_usage strictly in-memory with zero SQLite writes, merges into live trace, and clears on completion/cancel/delete", () => {
    const { db, bus, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });
    const sess = orch.createSession({ botId: bot.id, title: "Live telemetry test" });
    const receivedStepDeltas: Array<{ sessionId: string; rootSessionId?: string; currentContextTokens: number }> = [];
    const unsub = bus.onDelta((msg) => {
      if (msg.delta.type === "step_usage") {
        receivedStepDeltas.push({
          sessionId: msg.sessionId,
          rootSessionId: msg.rootSessionId,
          currentContextTokens: msg.delta.currentContextTokens,
        });
      }
    });

    const turn = orch.submitTurn({
      callerId: "web",
      requestId: "live-1",
      sessionId: sess.id,
      userPrompt: "Run multi-step build",
    });

    // Stream live step_usage via ingestTurnEvent
    const res1 = orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "step_usage",
        inputTokens: 45_000,
        cachedTokens: 35_000,
        uncachedInputTokens: 10_000,
        outputTokens: 600,
        currentContextTokens: 45_600,
        stepIndex: 1,
      },
    });
    expect(res1.accepted).toBe(true);
    expect(receivedStepDeltas).toHaveLength(1);
    expect(receivedStepDeltas[0]).toMatchObject({
      sessionId: sess.id,
      rootSessionId: sess.id,
      currentContextTokens: 45_600,
    });

    // Zero step_usage rows persisted to SQLite session_events!
    const stepRows = db.db
      .prepare("SELECT COUNT(*) AS cnt FROM session_events WHERE session_id = ? AND kind = 'step_usage'")
      .get(sess.id) as { cnt: number };
    expect(stepRows.cnt).toBe(0);

    // Live query returns current step usage AND getTaskTrace merges it live
    const live = orch.getLiveStepUsage(sess.id);
    expect(live).toMatchObject({
      sessionId: sess.id,
      inputTokens: 45_000,
      cachedTokens: 35_000,
      uncachedInputTokens: 10_000,
      outputTokens: 600,
      currentContextTokens: 45_600,
    });
    const liveTrace = orch.getTaskTrace(sess.id);
    expect(liveTrace.summary.tokens.grossInput).toBe(45_000);
    expect(liveTrace.summary.tokens.uncachedInput).toBe(10_000);
    expect(liveTrace.bots[0]?.sessions[0]?.hasLiveUsage).toBe(true);
    expect(liveTrace.bots[0]?.sessions[0]?.peakContextTokens).toBe(45_600);

    // Durable usage event adopts live peakContextTokens fallback & clears live entry to prevent double-counting
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "usage", inputTokens: 60_000, cachedTokens: 45_000, outputTokens: 1_200 },
    });
    expect(orch.getLiveStepUsage(sess.id)).toBeNull();
    expect(orch.getSession(sess.id)?.peakContextTokens).toBe(45_600);
    expect(orch.getTaskTrace(sess.id).summary.tokens.grossInput).toBe(60_000);

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "Done" },
    });

    // recordLiveStepUsage also clears on cancelSessionTree & deleteSession
    const turn2 = orch.submitTurn({ callerId: "web", requestId: "live-2", sessionId: sess.id, userPrompt: "Cancel me" });
    orch.recordLiveStepUsage(sess.id, {
      runId: turn2.runId,
      generation: turn2.generation,
      inputTokens: 12_000,
      cachedTokens: 8_000,
      uncachedInputTokens: 4_000,
      outputTokens: 200,
      currentContextTokens: 12_200,
    });
    expect(orch.getLiveStepUsage(sess.id)).not.toBeNull();
    orch.cancelSessionTree(sess.id, "user_cancelled");
    expect(orch.getLiveStepUsage(sess.id)).toBeNull();

    // Stale generation step_usage is ignored
    const stale = orch.recordLiveStepUsage(sess.id, {
      runId: turn2.runId,
      generation: turn2.generation,
      inputTokens: 5_000,
      cachedTokens: 0,
      uncachedInputTokens: 5_000,
      outputTokens: 100,
      currentContextTokens: 5_100,
    });
    expect(stale).toBeNull();

    // deleteSession clears live usage
    const sessDel = orch.createSession({ botId: bot.id });
    orch.recordLiveStepUsage(sessDel.id, {
      inputTokens: 1_000,
      cachedTokens: 0,
      uncachedInputTokens: 1_000,
      outputTokens: 50,
      currentContextTokens: 1_050,
    });
    expect(orch.getLiveStepUsage(sessDel.id)).not.toBeNull();
    orch.deleteSession(sessDel.id);
    expect(orch.getLiveStepUsage(sessDel.id)).toBeNull();

    unsub();
    db.close();
  });

  it("v0.7.2b [TaskTrace, WorkstreamTrace & RolloverChain]: aggregates cross-node bots, delegation continuations, duration breakdown, anomalies, and rollover generations", () => {
    const { db, orch } = setupEngine();
    orch.upsertNode({
      id: "node-2",
      name: "Secondary Worker Node",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk-node-2",
      capabilities: { acpProviders: ["claude-acp", "codex-acp"], herdrCore: true, agentBrowser: false, osSandbox: "seatbelt", cow: "apfs" },
    });

    const botCoord = orch.createBot({
      id: "bot-coord",
      name: "coordinator-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });
    const botWorkerA = orch.createBot({
      id: "bot-worker-a",
      name: "backend-worker",
      defaultNodeId: "node-2",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });
    const botWorkerB = orch.createBot({
      id: "bot-worker-b",
      name: "frontend-worker",
      defaultNodeId: "node-2",
      defaultProvider: "gemini-acp",
      defaultModel: "gemini-2.5-pro",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });

    const ws = orch.createWorkstream({
      title: "Cross-Machine Feature Delivery",
      briefMd: "Coordinate backend and frontend workers.",
    });

    // Coordinator root session with 2 rollovers (Gen#1 -> Gen#2 -> Gen#3 => HIGH_ROLLOVER anomaly!)
    const root1 = orch.createSession({
      botId: botCoord.id,
      workstreamId: ws.id,
      title: "Ship telemetry feature",
      contextWindowTokens: 100_000,
    });
    const rt1 = orch.submitTurn({ callerId: "cli", requestId: "tr-r1", sessionId: root1.id, userPrompt: "Plan work" });
    orch.ingestTurnEvent({
      sessionId: root1.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: { type: "usage", inputTokens: 200_000, cachedTokens: 150_000, outputTokens: 4_000, peakContextTokens: 85_000 },
    });
    orch.ingestTurnEvent({
      sessionId: root1.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: { type: "done", finalText: "Plan ready." },
    });

    // Rollover #1 -> Gen#2
    const rt2 = orch.submitTurn({ callerId: "cli", requestId: "tr-r2", sessionId: root1.id, userPrompt: "Coordinate phase 2" });
    const root2Id = rt2.sessionId;
    orch.ingestTurnEvent({
      sessionId: root2Id,
      runId: rt2.runId,
      generation: rt2.generation,
      event: { type: "usage", inputTokens: 150_000, cachedTokens: 100_000, outputTokens: 3_000, peakContextTokens: 86_000 },
    });
    orch.ingestTurnEvent({
      sessionId: root2Id,
      runId: rt2.runId,
      generation: rt2.generation,
      event: { type: "done", finalText: "Phase 2 ready." },
    });

    // Rollover #2 -> Gen#3
    const rt3 = orch.submitTurn({ callerId: "cli", requestId: "tr-r3", sessionId: root2Id, userPrompt: "Coordinate phase 3" });
    const root3Id = rt3.sessionId;
    orch.ingestTurnEvent({
      sessionId: root3Id,
      runId: rt3.runId,
      generation: rt3.generation,
      event: { type: "usage", inputTokens: 50_000, cachedTokens: 40_000, outputTokens: 1_000, peakContextTokens: 30_000 },
    });
    orch.ingestTurnEvent({
      sessionId: root3Id,
      runId: rt3.runId,
      generation: rt3.generation,
      event: { type: "done", finalText: "All done." },
    });

    // Delegation 1 -> botWorkerA (2 turns on same session = round 1 + continuation round 2; + L2 approval wait 45s + long tool 130s)
    const childA1 = orch.createSession({
      botId: botWorkerA.id,
      parentSessionId: root1.id,
      workstreamId: ws.id,
      title: "Backend API implementation",
    });
    const ca1t1 = orch.submitTurn({
      callerId: "hub",
      requestId: "tr-ca1-t1",
      sessionId: childA1.id,
      userPrompt: "Implement trace endpoint",
    });
    // Simulate L2 approval wait of 45,000 ms
    const apprStart = Date.now() - 45_000;
    orch.recordApprovalRequest({
      approvalId: "appr_trace_1",
      sessionId: childA1.id,
      runId: ca1t1.runId,
      generation: ca1t1.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Run migration script",
      createdAt: apprStart,
    });
    orch.resolveApproval({
      approvalId: "appr_trace_1",
      sessionId: childA1.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    orch.ingestTurnEvent({
      sessionId: childA1.id,
      runId: ca1t1.runId,
      generation: ca1t1.generation,
      event: { type: "tool_start", callId: "long_sh", name: "bash -lc 'cargo test'", input: {} },
    });
    orch.ingestTurnEvent({
      sessionId: childA1.id,
      runId: ca1t1.runId,
      generation: ca1t1.generation,
      event: { type: "tool_end", callId: "long_sh", output: "ok", isError: false, durationMs: 130_000 },
    });
    orch.ingestTurnEvent({
      sessionId: childA1.id,
      runId: ca1t1.runId,
      generation: ca1t1.generation,
      event: { type: "usage", inputTokens: 300_000, cachedTokens: 270_000, outputTokens: 5_000, peakContextTokens: 60_000 },
    });
    orch.ingestTurnEvent({
      sessionId: childA1.id,
      runId: ca1t1.runId,
      generation: ca1t1.generation,
      event: { type: "done", finalText: "API implemented." },
    });
    orch.enqueuePendingChildReport({
      parentSessionId: root3Id,
      childSessionId: childA1.id,
      botName: botWorkerA.name,
      status: "completed",
      summaryText: "API ready",
    });

    // Continuation turn 2 on same childA1 session
    const ca1t2 = orch.submitTurn({
      callerId: "hub",
      requestId: "tr-ca1-t2",
      sessionId: childA1.id,
      userPrompt: "Add pagination to trace endpoint",
    });
    orch.ingestTurnEvent({
      sessionId: childA1.id,
      runId: ca1t2.runId,
      generation: ca1t2.generation,
      event: { type: "done", finalText: "Pagination added." },
    });
    orch.enqueuePendingChildReport({
      parentSessionId: root3Id,
      childSessionId: childA1.id,
      botName: botWorkerA.name,
      status: "completed",
      summaryText: "Pagination ready",
    });

    // Delegation 2 -> botWorkerB (currently running with live step_usage!)
    const childB1 = orch.createSession({
      botId: botWorkerB.id,
      parentSessionId: root2Id,
      workstreamId: ws.id,
      title: "Frontend visualization",
    });
    const cb1t1 = orch.submitTurn({
      callerId: "hub",
      requestId: "tr-cb1-t1",
      sessionId: childB1.id,
      userPrompt: "Build collaboration graph",
    });
    orch.ingestTurnEvent({
      sessionId: childB1.id,
      runId: cb1t1.runId,
      generation: cb1t1.generation,
      event: {
        type: "step_usage",
        inputTokens: 20_000,
        cachedTokens: 15_000,
        uncachedInputTokens: 5_000,
        outputTokens: 500,
        currentContextTokens: 20_500,
      },
    });

    // Calling getTaskTrace with ANY child or rollover session ID resolves root1!
    const trace = TaskTraceResponseSchema.parse(orch.getTaskTrace(childA1.id));
    expect(trace.rootSessionId).toBe(root1.id);
    expect(trace.workstreamId).toBe(ws.id);
    expect(trace.summary.botCount).toBe(3);
    expect(trace.summary.sessionCount).toBe(5); // root1 + root2 + root3 + childA1 + childB1
    expect(trace.summary.rolloverCount).toBe(2); // ONLY root2 & root3!
    expect(trace.summary.delegationCount).toBe(3); // 2 rounds to workerA + 1 round to workerB (rollovers NOT counted!)
    // Total gross input: 200k + 150k + 50k + 300k + 20k(live) = 720k
    expect(trace.summary.tokens.grossInput).toBe(720_000);
    expect(trace.summary.tokens.cachedInput).toBe(575_000);
    expect(trace.summary.tokens.uncachedInput).toBe(145_000);
    expect(trace.summary.tokens.output).toBe(13_500);
    expect(trace.summary.toolMs).toBe(130_000);
    expect(trace.summary.approvalWaitMs).toBeGreaterThanOrEqual(44_000);

    // Edges: rollovers excluded; workerA edge has 2 rounds (round 1 isContinuation=false, round 2 isContinuation=true) & 2 reports
    expect(trace.edges).toHaveLength(2);
    const edgeA = trace.edges.find((e) => e.toBotId === botWorkerA.id)!;
    expect(edgeA.fromBotId).toBe(botCoord.id);
    expect(edgeA.roundCount).toBe(2);
    expect(edgeA.reportCount).toBe(2);
    expect(edgeA.rounds[0]?.isContinuation).toBe(false);
    expect(edgeA.rounds[1]?.isContinuation).toBe(true);

    // Objective anomalies detected: L2_APPROVAL_WAIT, LONG_TOOL_RUN, HIGH_ROLLOVER
    const codes = new Set(trace.anomalies.map((a) => a.code));
    expect(codes.has("L2_APPROVAL_WAIT")).toBe(true);
    expect(codes.has("LONG_TOOL_RUN")).toBe(true);
    expect(codes.has("HIGH_ROLLOVER")).toBe(true);

    // Rollover chain query from middle generation returns [Gen#1, Gen#2, Gen#3] in exact order
    const chain = RolloverChainResponseSchema.parse(orch.getSessionRolloverChain(root2Id));
    expect(chain.logicalLaneId).toBe(root1.id);
    expect(chain.currentSessionId).toBe(root2Id);
    expect(chain.latestSessionId).toBe(root3Id);
    expect(chain.rolloverCount).toBe(2);
    expect(chain.generations.map((g) => g.sessionId)).toEqual([root1.id, root2Id, root3Id]);
    expect(chain.generations.map((g) => g.generationIndex)).toEqual([1, 2, 3]);
    expect(chain.generations[0]?.rolloverReason).toContain("85.0%");
    expect(chain.generations[0]?.continuityBrief).toContain("## 当前目标");

    // Workstream trace aggregates across multiple distinct root task trees!
    const rootOther = orch.createSession({
      botId: botCoord.id,
      workstreamId: ws.id,
      title: "Second root task in same workstream",
    });
    const wsTrace = TaskTraceResponseSchema.parse(orch.getWorkstreamTrace(ws.id));
    expect(wsTrace.workstreamId).toBe(ws.id);
    expect(wsTrace.summary.sessionCount).toBe(6);
    expect(wsTrace.rootSessionIds).toContain(root1.id);
    expect(wsTrace.rootSessionIds).toContain(rootOther.id);

    db.close();
  });

  it("v0.7.2 [BE-P0-5]: strips NUL/control chars, falls back smoothly from FTS5 errors to LIKE, and generates boundary-aware snippets", () => {
    const { db, orch, bot } = setupEngine();

    const ws = orch.createWorkstream({
      title: "Telemetry Pipeline Refactor",
      briefMd: "Investigate foobar metrics and authentication_controller_service throughput cleanly.",
    });
    orch.upsertWorkstreamDoc(ws.id, "design", {
      title: "Design Notes",
      contentMd: "Ensure foobar and quoted \"alpha\" syntax never crashes search.",
    });

    const sess = orch.createSession({ botId: bot.id, workstreamId: ws.id, title: "Search hardening" });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "bep05-1",
      sessionId: sess.id,
      userPrompt:
        "Please inspect supercalifragilistic_identifier_token around foobar and verify boundary_safe_context_window slicing behavior.",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "done",
        finalText:
          "Verified supercalifragilistic_identifier_token alongside foobar and quoted \"alpha\" handling cleanly.",
      },
    });

    // 1. NUL bytes and C0 control chars NEVER throw across searchWorkstreams, searchHistory, searchSessionEvents
    const wsNul = orch.searchWorkstreams("foo\0bar");
    expect(wsNul).toHaveLength(1);
    expect(wsNul[0]?.workstreamId).toBe(ws.id);

    const histNul = orch.searchHistory("foo\0bar");
    expect(histNul).toHaveLength(1);
    expect(histNul[0]?.sessionId).toBe(sess.id);
    expect(histNul[0]?.snippet).toContain("<mark>foobar</mark>");

    const evtNul = orch.searchSessionEvents("foo\x00\x01\x07\x1fbar");
    expect(evtNul).toHaveLength(1);
    expect(evtNul[0]?.sessionId).toBe(sess.id);

    // Pure control-char queries return empty arrays cleanly
    expect(orch.searchWorkstreams("\0\x01\x08\x1f")).toEqual([]);
    expect(orch.searchHistory("\0\x02\x0b\x0c")).toEqual([]);
    expect(orch.searchSessionEvents("\0")).toEqual([]);

    // 2. Malformed FTS5 syntax / unbalanced quotes NEVER throw
    expect(() => orch.searchWorkstreams('""" OR NOT (')).not.toThrow();
    expect(() => orch.searchHistory('""" OR NOT (')).not.toThrow();
    expect(() => orch.searchSessionEvents('foo"bar AND NEAR/')).not.toThrow();
    expect(orch.searchHistory('"alpha"')).toHaveLength(1);
    expect(orch.searchWorkstreams('"alpha"')).toHaveLength(1);

    // 3. Boundary-aware snippet generation in searchHistory avoids mid-word slicing
    const boundaryHits = orch.searchHistory("foobar");
    expect(boundaryHits).toHaveLength(1);
    const snippet = boundaryHits[0]!.snippet;
    // Must not slice supercalifragilistic_identifier_token in half if included
    if (snippet.includes("identifier_token")) {
      expect(snippet).toContain("supercalifragilistic_identifier_token");
    }

    db.close();
  });

  it("v0.7.2 [BE-P1-4]: cleanSessionPreviewText strips closed/unclosed visual blocks and preserves underscores & path tildes", () => {
    // 1. Closed nous-visual and html-visual blocks become [可视化卡片] without leaking HTML
    const withClosedVisual = [
      "构建指标汇总：",
      "```nous-visual",
      "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body><div>Chart</div></body></html>",
      "```",
      "请查看详情。",
    ].join("\n");
    const cleanedClosed = cleanSessionPreviewText(withClosedVisual);
    expect(cleanedClosed).toContain("[可视化卡片]");
    expect(cleanedClosed).not.toContain("DOCTYPE");
    expect(cleanedClosed).not.toContain("<html>");
    expect(cleanedClosed).toContain("构建指标汇总");

    // 2. Unclosed trailing html-visual / nous-visual blocks are stripped too
    const withUnclosedVisual = "分析完成：\n```html-visual\n<!DOCTYPE html><html><body><div>Streaming...";
    const cleanedUnclosed = cleanSessionPreviewText(withUnclosedVisual);
    expect(cleanedUnclosed).toContain("[可视化卡片]");
    expect(cleanedUnclosed).not.toContain("DOCTYPE");
    expect(cleanedUnclosed).not.toContain("Streaming");

    // 3. Intra-word underscores and path tildes are strictly preserved while markdown formatting is stripped
    const cleanedIdentifiers = cleanSessionPreviewText(
      "已更新 `feature_build_1a2b3c` 与 **nous_bot_delegate**，二进制位于 `~/.local/bin/nous`，_斜体_ 和 ~~旧方案~~ 已清理。",
    );
    expect(cleanedIdentifiers).toContain("feature_build_1a2b3c");
    expect(cleanedIdentifiers).toContain("nous_bot_delegate");
    expect(cleanedIdentifiers).toContain("~/.local/bin/nous");
    expect(cleanedIdentifiers).toContain("斜体");
    expect(cleanedIdentifiers).toContain("旧方案");
    expect(cleanedIdentifiers).not.toContain("**");
    expect(cleanedIdentifiers).not.toContain("~~");
    expect(cleanedIdentifiers).not.toContain("`");
  });

  it("v0.7.2 [BE-P0-3]: bindSessionToWorkstream with includeSubtree on non-root binds ONLY target + descendants, leaving parent & siblings untouched", () => {
    const { db, orch, bot } = setupEngine();
    const wsOriginal = orch.createWorkstream({ title: "Original Workstream" });
    const wsTarget = orch.createWorkstream({ title: "Target Workstream" });

    // Tree: root -> childA -> grandChildA1, and root -> siblingB
    const root = orch.createSession({ botId: bot.id, workstreamId: wsOriginal.id, title: "Root" });
    const childA = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      workstreamId: wsOriginal.id,
      title: "Child A",
    });
    const grandChildA1 = orch.createSession({
      botId: bot.id,
      parentSessionId: childA.id,
      workstreamId: wsOriginal.id,
      title: "Grandchild A1",
    });
    const siblingB = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      workstreamId: wsOriginal.id,
      title: "Sibling B",
    });

    // 1. Non-root includeSubtree: true binds ONLY childA + grandChildA1, NEVER touching root or siblingB!
    const nonRootRes = orch.bindSessionToWorkstream(childA.id, wsTarget.id, { includeSubtree: true });
    expect(nonRootRes.updatedSessionIds.sort()).toEqual([childA.id, grandChildA1.id].sort());
    expect(orch.getSession(childA.id)?.workstreamId).toBe(wsTarget.id);
    expect(orch.getSession(grandChildA1.id)?.workstreamId).toBe(wsTarget.id);
    expect(orch.getSession(root.id)?.workstreamId).toBe(wsOriginal.id);
    expect(orch.getSession(siblingB.id)?.workstreamId).toBe(wsOriginal.id);

    // 2. Root includeSubtree: true covers unbound and same-workstream descendants of root,
    //    while NOT silently overwriting childA / grandChildA1 already moved to wsTarget (R3-P1-3).
    const siblingUnbound = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      title: "Unbound Sibling C",
    });
    const wsThird = orch.createWorkstream({ title: "Third Workstream" });
    const rootRes = orch.bindSessionToWorkstream(root.id, wsThird.id, { includeSubtree: true });
    expect(rootRes.updatedSessionIds.sort()).toEqual([root.id, siblingB.id, siblingUnbound.id].sort());
    expect(orch.getSession(root.id)?.workstreamId).toBe(wsThird.id);
    expect(orch.getSession(siblingB.id)?.workstreamId).toBe(wsThird.id);
    expect(orch.getSession(siblingUnbound.id)?.workstreamId).toBe(wsThird.id);
    expect(orch.getSession(childA.id)?.workstreamId).toBe(wsTarget.id);
    expect(orch.getSession(grandChildA1.id)?.workstreamId).toBe(wsTarget.id);

    db.close();
  });

  it("v0.7.2 [BE-P1-1]: prepareRollback restores usage tokens (preventing 600% Turn 0 false rollover) and rollover persists turn 0 carriedPlan", () => {
    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    // Part A: prepareRollback resets/restores last_turn_input_tokens, last_turn_context_tokens, peak_context_tokens
    const sess = orch.createSession({ botId: bot.id, contextWindowTokens: 200_000 });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "p11-t1", sessionId: sess.id, userPrompt: "Turn 1" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 120_000, cachedTokens: 90_000, outputTokens: 2_000, peakContextTokens: 45_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 complete" },
    });

    const t2 = orch.submitTurn({ callerId: "test", requestId: "p11-t2", sessionId: sess.id, userPrompt: "Turn 2" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "usage",
        inputTokens: 1_200_000,
        cachedTokens: 1_100_000,
        outputTokens: 5_000,
        peakContextTokens: 140_000,
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Turn 2 complete" },
    });

    // Roll back to Turn 1 -> restores Turn 1's usage (120k input, 45k context)
    const atTurn1 = orch.prepareRollback({ sessionId: sess.id, targetTurn: 1, supportsNativeRollback: false });
    expect(atTurn1.lastTurnInputTokens).toBe(120_000);
    expect(atTurn1.lastTurnContextTokens).toBe(45_000);
    expect(atTurn1.peakContextTokens).toBe(45_000);
    expect(orch.assessRollover(sess.id).level).toBe("ok");
    expect(orch.assessRollover(sess.id).windowRatio).toBeCloseTo(45_000 / 200_000, 4);

    // Roll back to Turn 0 -> resets ALL usage token fields to 0 (NEVER 600% rollover!)
    const atTurn0 = orch.prepareRollback({ sessionId: sess.id, targetTurn: 0, supportsNativeRollback: false });
    expect(atTurn0.lastTurnInputTokens).toBe(0);
    expect(atTurn0.lastTurnContextTokens).toBe(0);
    expect(atTurn0.peakContextTokens).toBe(0);
    expect(orch.assessRollover(sess.id)).toMatchObject({ level: "ok", windowRatio: 0 });

    // Part B: rolloverSessionInTx writes turn_index = 0 plan_update for carriedPlan so Turn 0 rollback restores it
    const sRoll = orch.createSession({ botId: bot.id, contextWindowTokens: 100_000 });
    const rt1 = orch.submitTurn({ callerId: "test", requestId: "p11-ro1", sessionId: sRoll.id, userPrompt: "Start plan" });
    orch.ingestTurnEvent({
      sessionId: sRoll.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: {
        type: "plan_update",
        planId: "plan-carry",
        entries: [
          { content: "Done item", status: "completed", priority: "low" },
          { content: "Carried unfinished step", status: "in_progress", priority: "high" },
        ],
        source: "acp",
      },
    });
    orch.ingestTurnEvent({
      sessionId: sRoll.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: { type: "usage", inputTokens: 90_000, cachedTokens: 10_000, outputTokens: 2_000, peakContextTokens: 85_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sRoll.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: { type: "done", finalText: "Triggered rollover next turn" },
    });

    // Next turn triggers hard_rollover into successor session
    const rt2 = orch.submitTurn({ callerId: "test", requestId: "p11-ro2", sessionId: sRoll.id, userPrompt: "Continue" });
    expect(rt2.rolledOverFrom).toBe(sRoll.id);
    const succId = rt2.sessionId;
    expect(orch.getSession(succId)?.latestPlan?.entries.map((e) => e.content)).toEqual(["Carried unfinished step"]);

    // Turn 1 of successor overwrites/clears the plan
    orch.ingestTurnEvent({
      sessionId: succId,
      runId: rt2.runId,
      generation: rt2.generation,
      event: { type: "plan_update", entries: [], removed: true },
    });
    orch.ingestTurnEvent({
      sessionId: succId,
      runId: rt2.runId,
      generation: rt2.generation,
      event: { type: "done", finalText: "Cleared plan on turn 1" },
    });
    expect(orch.getSession(succId)?.latestPlan).toBeNull();

    // Rolling successor back to Turn 0 MUST restore the carried plan (NOT null!)
    const rolledSucc = orch.prepareRollback({ sessionId: succId, targetTurn: 0, supportsNativeRollback: false });
    expect(rolledSucc.latestPlan).not.toBeNull();
    expect(rolledSucc.latestPlan?.planId).toBe("plan-carry");
    expect(rolledSucc.latestPlan?.entries.map((e) => e.content)).toEqual(["Carried unfinished step"]);

    db.close();
  });

  it("v0.7.2 [BE-P1-5 #1]: closes archived session on turn done (and after checkpoint) instead of reverting to idle", () => {
    const { db, orch, bot } = setupEngine();
    const ws = orch.createWorkstream({ title: "Closing Workstream" });

    // 1. Non-worktree session archived while running -> done closes it directly
    const s1 = orch.createSession({ botId: bot.id, workstreamId: ws.id, title: "Coordinator turn" });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "p15-1", sessionId: s1.id, userPrompt: "Archive workstream" });
    expect(orch.getSession(s1.id)?.status).toBe("running");

    orch.archiveWorkstream(ws.id, { closeSessions: true });
    expect(orch.getSession(s1.id)?.archived).toBe(true);
    expect(orch.getSession(s1.id)?.status).toBe("running");

    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Archived cleanly." },
    });
    expect(orch.getSession(s1.id)?.status).toBe("closed");

    // 2. Worktree session archived while running -> done enters checkpointing, checkpoint finishes to closed
    const s2 = orch.createSession({
      botId: bot.id,
      worktreePath: "/tmp/wt-archived",
      title: "Worktree turn",
    });
    const t2 = orch.submitTurn({ callerId: "test", requestId: "p15-2", sessionId: s2.id, userPrompt: "Finish work" });
    orch.updateSession(s2.id, { archived: true });
    orch.ingestTurnEvent({
      sessionId: s2.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Work done." },
    });
    expect(orch.getSession(s2.id)?.status).toBe("checkpointing");
    orch.ingestTurnEvent({
      sessionId: s2.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "checkpoint",
        turnIndex: t2.turnIndex,
        refName: `refs/agentos/checkpoints/${s2.id}/turn/1`,
        commitOid: "abcdef1234567",
      },
    });
    expect(orch.getSession(s2.id)?.status).toBe("closed");

    db.close();
  });

  it("v0.7.2 [FE-P1-6 #3 & P2]: migrates v9->v10 offline_dismissed_at, supports dismissOfflineNode lifecycle, and keeps rolled_over_to clean", () => {
    // 1. v9 -> v10 migration + rolled_over_to backfill hygiene (superseded = 1 and self-loops ignored!)
    const dbPath = join(tmpdir(), `nous-v10-mig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`);
    tempDirs.push(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);
    const now = Date.now();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '7');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offline', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL,
        cpu_load_pct REAL, memory_used_mb REAL, agent_version TEXT, meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, edge_kind TEXT NOT NULL DEFAULT 'root',
        logical_lane_id TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard', worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'medium',
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_turn_context_tokens INTEGER, peak_context_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle',
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT, rolled_over_to TEXT,
        latest_plan_json TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL,
        payload_json TEXT NOT NULL, duration_ms INTEGER, superseded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n-off', 'Backup Node', 'linux', 'x64', 'pk', 'offline', ?)")
      .run(now - 60_000);
    raw
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b1', 'Bot1', 'n-off', 'codex-acp', 'gpt-5', '/tmp', ?)")
      .run(now);
    const insSess = raw.prepare(
      "INSERT INTO sessions (id, bot_id, node_id, parent_session_id, root_session_id, logical_lane_id, provider, model, status, created_at, updated_at) VALUES (?, 'b1', 'n-off', ?, ?, ?, 'codex-acp', 'gpt-5', 'closed', ?, ?)",
    );
    insSess.run("s_superseded", null, "s_superseded", "s_superseded", now - 3000, now - 3000);
    insSess.run("s_selfloop", null, "s_selfloop", "s_selfloop", now - 2000, now - 2000);
    insSess.run("s_valid_prev", null, "s_valid_prev", "s_valid_prev", now - 1000, now - 1000);
    insSess.run("s_valid_next", "s_valid_prev", "s_valid_prev", "s_valid_prev", now - 500, now - 500);

    const insEvt = raw.prepare(
      "INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at) VALUES (?, ?, 1, 1, 'session_rolled_over', ?, ?, ?)",
    );
    // Superseded rollover event MUST NOT backfill rolled_over_to
    insEvt.run("ev_sup", "s_superseded", JSON.stringify({ successorSessionId: "s_valid_next" }), 1, now - 2900);
    // Self-loop rollover event MUST NOT backfill rolled_over_to
    insEvt.run("ev_self", "s_selfloop", JSON.stringify({ successorSessionId: "s_selfloop" }), 0, now - 1900);
    // Valid rollover event DOES backfill
    insEvt.run("ev_ok", "s_valid_prev", JSON.stringify({ successorSessionId: "s_valid_next" }), 0, now - 900);
    raw.close();

    const migrated = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
    const meta = migrated.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(meta.value).toBe(String(SCHEMA_VERSION));
    const orch = new CoreOrchestrator(migrated, new CoreEventBus());

    // Verify rolled_over_to backfill hygiene
    expect(orch.getSession("s_superseded")?.rolledOverTo).toBeNull();
    expect(orch.getSession("s_selfloop")?.rolledOverTo).toBeNull();
    expect(orch.getSession("s_valid_prev")?.rolledOverTo).toBe("s_valid_next");

    // Deleting rollover successor clears dangling rolled_over_to on predecessor
    const delRes = orch.deleteSession("s_valid_next");
    expect(delRes.deleted).toBe(true);
    expect(orch.getSession("s_valid_prev")?.rolledOverTo).toBeNull();

    // 2. Offline node dismiss lifecycle
    // Offline node initially appears in listOfflineNodesForInbox
    expect(orch.listOfflineNodesForInbox().map((n) => n.id)).toEqual(["n-off"]);

    // Unknown node throws NODE_NOT_FOUND
    expect(() => orch.dismissOfflineNode("missing-node")).toThrow(GuardrailError);
    try {
      orch.dismissOfflineNode("missing-node");
    } catch (err) {
      expect((err as GuardrailError).code).toBe("NODE_NOT_FOUND");
    }

    // Dismissing offline node hides it from inbox while keeping it in listNodes() with offlineDismissedAt
    const dismissed = orch.dismissOfflineNode("n-off", now + 100);
    expect(dismissed).toEqual({ nodeId: "n-off", dismissedAt: now + 100 });
    expect(orch.getNode("n-off")?.offlineDismissedAt).toBe(now + 100);
    expect(orch.listOfflineNodesForInbox()).toEqual([]);
    expect(orch.listNodes().map((n) => n.id)).toEqual(["n-off"]);

    // Reconnecting online via upsertNode clears offlineDismissedAt automatically; dismissing online node throws NODE_ONLINE
    const backOnline = orch.upsertNode({
      id: "n-off",
      name: "Backup Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "online",
    });
    expect(backOnline.status).toBe("online");
    expect(backOnline.offlineDismissedAt).toBeNull();
    try {
      orch.dismissOfflineNode("n-off");
      expect.unreachable("should have thrown NODE_ONLINE");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      expect((err as GuardrailError).code).toBe("NODE_ONLINE");
    }

    // Going offline again re-surfaces it in listOfflineNodesForInbox
    orch.markNodeOffline("n-off");
    expect(orch.listOfflineNodesForInbox().map((n) => n.id)).toEqual(["n-off"]);

    // Dismiss again and verify touchNodeHeartbeat ALSO clears offlineDismissedAt when coming online
    orch.dismissOfflineNode("n-off", now + 200);
    expect(orch.listOfflineNodesForInbox()).toEqual([]);
    orch.touchNodeHeartbeat("n-off", now + 300);
    expect(orch.getNode("n-off")?.offlineDismissedAt).toBeNull();
    orch.markNodeOffline("n-off");
    expect(orch.listOfflineNodesForInbox().map((n) => n.id)).toEqual(["n-off"]);

    migrated.close();

    // Reopening DB preserves cleared rolled_over_to (does NOT re-populate dangling pointer to deleted s_valid_next!)
    const reopened = new CoreDatabase(dbPath);
    const orch2 = new CoreOrchestrator(reopened, new CoreEventBus());
    expect(orch2.getSession("s_valid_prev")?.rolledOverTo).toBeNull();
    reopened.close();
  }, 20_000);

  it("v0.7.2 [R2-P0-1]: deletes fallbackFlushed in findBatchForChild and preserves completed batch slots on rollover so re-dispatched/retried children always wake parent", () => {
    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    const parent = orch.createSession({ botId: bot.id, title: "Batch Coordinator" });

    // (a) Batch completes ('flushed') -> re-dispatch c1 completes new turn -> findBatchForChild(c1) returns null & parent wakes up
    const c1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "r2-c1", contextWindowTokens: 100_000 });
    const c2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "r2-c2" });
    const batchDone = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [c1.id, c2.id],
    });
    expect(orch.findBatchForChild(c1.id)?.id).toBe(batchDone.id);
    expect(orch.recordBatchChildCompletion(batchDone.id, c1.id, "succeeded").shouldWakeParent).toBe(false);
    // Even while batch is still 'open' waiting on c2, c1 already completed its slot -> findBatchForChild(c1) returns null!
    expect(orch.findBatchForChild(c1.id)).toBeNull();
    expect(orch.findBatchForChild(c2.id)?.id).toBe(batchDone.id);

    expect(orch.recordBatchChildCompletion(batchDone.id, c2.id, "succeeded").shouldWakeParent).toBe(true);
    expect(orch.getDelegationBatch(batchDone.id)?.status).toBe("flushed");

    // Re-dispatch c1 after batch completes: findBatchForChild MUST return null, report enqueues with batchId: null and wakes parent immediately
    const batchForRedispatchedC1 = orch.findBatchForChild(c1.id);
    expect(batchForRedispatchedC1).toBeNull();
    const followUpRep = orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: c1.id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "Follow-up task completed",
      batchId: batchForRedispatchedC1?.id ?? null,
    });
    expect(followUpRep.batchId).toBeNull();
    const readyFollowUp = orch.drainPendingChildReports(parent.id, { readyOnly: true });
    expect(readyFollowUp.map((r) => r.id)).toEqual([followUpRep.id]);

    // (b) c1 rolls over to c1_gen2 AFTER batch completes -> historical batch slots are NOT mutated and c1_gen2 wakes parent
    const c1Turn1 = orch.submitTurn({
      callerId: "hub",
      requestId: "r2p01-c1-t1",
      sessionId: c1.id,
      userPrompt: "Fill context",
    });
    orch.ingestTurnEvent({
      sessionId: c1.id,
      runId: c1Turn1.runId,
      generation: c1Turn1.generation,
      event: { type: "usage", inputTokens: 90_000, cachedTokens: 5_000, outputTokens: 2_000, peakContextTokens: 88_000 },
    });
    orch.ingestTurnEvent({
      sessionId: c1.id,
      runId: c1Turn1.runId,
      generation: c1Turn1.generation,
      event: { type: "done", finalText: "Context near limit" },
    });
    const c1Rollover = orch.submitTurn({
      callerId: "hub",
      requestId: "r2p01-c1-t2",
      sessionId: c1.id,
      userPrompt: "Continue after rollover",
    });
    expect(c1Rollover.rolledOverFrom).toBe(c1.id);
    const c1Gen2Id = c1Rollover.sessionId;
    expect(c1Gen2Id).not.toBe(c1.id);

    // Completed batch MUST still reference c1.id (NOT mutated to c1Gen2Id)
    const historicBatch = orch.getDelegationBatch(batchDone.id)!;
    expect(historicBatch.expectedSessions).toEqual([c1.id, c2.id]);
    expect(historicBatch.completedSessions).toEqual([c1.id, c2.id]);
    expect(orch.findBatchForChild(c1Gen2Id)).toBeNull();

    // Enqueue report from c1_gen2 -> wakes parent immediately
    const gen2Rep = orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: c1Gen2Id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "Gen2 follow-up complete",
      batchId: orch.findBatchForChild(c1Gen2Id)?.id ?? null,
    });
    expect(gen2Rep.batchId).toBeNull();
    expect(orch.drainPendingChildReports(parent.id, { readyOnly: true }).map((r) => r.id)).toEqual([gen2Rep.id]);

    // Positive companion: an UNCOMPLETED child rolling over inside an active batch STILL migrates its expected slot
    const u1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "r2-u1", contextWindowTokens: 100_000 });
    const u2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "r2-u2" });
    const openBatch = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all",
      expectedSessions: [u1.id, u2.id],
    });
    const u1t1 = orch.submitTurn({ callerId: "hub", requestId: "r2p01-u1-t1", sessionId: u1.id, userPrompt: "Work" });
    orch.ingestTurnEvent({
      sessionId: u1.id,
      runId: u1t1.runId,
      generation: u1t1.generation,
      event: { type: "usage", inputTokens: 90_000, cachedTokens: 5_000, outputTokens: 1_000, peakContextTokens: 86_000 },
    });
    orch.ingestTurnEvent({
      sessionId: u1.id,
      runId: u1t1.runId,
      generation: u1t1.generation,
      event: { type: "done", finalText: "Rolling over mid-batch" },
    });
    const u1Roll = orch.submitTurn({ callerId: "hub", requestId: "r2p01-u1-t2", sessionId: u1.id, userPrompt: "Finish" });
    expect(u1Roll.rolledOverFrom).toBe(u1.id);
    expect(orch.getDelegationBatch(openBatch.id)?.expectedSessions).toEqual([u1Roll.sessionId, u2.id]);
    expect(orch.findBatchForChild(u1Roll.sessionId)?.id).toBe(openBatch.id);

    // (c) wait_all_or_error: r1 fails (early wakeup), r1 retried and succeeds while r2 still pending -> wakes parent immediately without being held by old batch!
    const r1 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "r2-r1" });
    const r2 = orch.createSession({ botId: bot.id, parentSessionId: parent.id, entityKey: "r2-r2" });
    const batchErr = orch.createDelegationBatch({
      parentSessionId: parent.id,
      wakePolicy: "wait_all_or_error",
      expectedSessions: [r1.id, r2.id],
    });

    // r1 fails -> early flush wakes parent
    const r1FailRep = orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: r1.id,
      botName: bot.name,
      status: "failed",
      summaryText: "r1 failed first attempt",
      batchId: batchErr.id,
    });
    const failStep = orch.recordBatchChildCompletion(batchErr.id, r1.id, "failed");
    expect(failStep.shouldWakeParent).toBe(true);
    expect(failStep.batch.status).toBe("flushed");
    expect(orch.drainPendingChildReports(parent.id, { readyOnly: true }).map((r) => r.id)).toEqual([r1FailRep.id]);

    // r1 retried and succeeds while r2 is still pending -> findBatchForChild(r1) MUST be null so retry is NOT held by batchErr!
    const batchForRetriedR1 = orch.findBatchForChild(r1.id);
    expect(batchForRetriedR1).toBeNull();
    const r1RetryRep = orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: r1.id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "r1 retry succeeded",
      batchId: batchForRetriedR1?.id ?? null,
    });
    expect(r1RetryRep.batchId).toBeNull();
    expect(orch.peekPendingChildReports(parent.id, { readyOnly: true }).map((r) => r.id)).toEqual([r1RetryRep.id]);
    orch.drainPendingChildReports(parent.id, { readyOnly: true });

    // Meanwhile r2 (still uncompleted in batchErr) STILL matches batchErr and wakes parent when it completes
    expect(orch.findBatchForChild(r2.id)?.id).toBe(batchErr.id);
    const r2Rep = orch.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId: r2.id,
      botName: bot.name,
      status: "succeeded",
      summaryText: "r2 completed",
      batchId: batchErr.id,
    });
    const r2Step = orch.recordBatchChildCompletion(batchErr.id, r2.id, "succeeded");
    expect(r2Step.shouldWakeParent).toBe(true);
    expect(orch.drainPendingChildReports(parent.id, { readyOnly: true }).map((r) => r.id)).toEqual([r2Rep.id]);

    db.close();
  });

  it("v0.7.2 [R2-P0-2 #2]: bindSessionToWorkstream with includeSubtree excludes L0 read-only descendants while still binding L1 descendants and explicit target", () => {
    const { db, orch, bot } = setupEngine();
    const botL0 = orch.createBot({
      id: "bot-readonly-l0",
      name: "readonly-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      permissionPolicy: "L0",
      homeDir: "/home/test/.nous/bots/ro",
    });
    const ws = orch.createWorkstream({ title: "Sensitive Workstream" });

    const root = orch.createSession({ botId: bot.id, title: "Owner Root" });
    const childL1 = orch.createSession({ botId: bot.id, parentSessionId: root.id, title: "L1 Child" });
    const childL0NonOwner = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      title: "Non-owner L0 Turn",
      ownerLockedReadonly: true,
    });
    const childL0Bot = orch.createSession({ botId: botL0.id, parentSessionId: childL1.id, title: "L0 Policy Grandchild" });
    const childL0ReadOnly = orch.createSession({
      botId: bot.id,
      parentSessionId: childL1.id,
      title: "ReadOnly Mode Child",
      permissionMode: "read_only",
    });

    // Turn on childL0NonOwner runs at L0 (e.g. non-owner IM message)
    const l0Turn = orch.submitTurn({
      callerId: "im-guest",
      requestId: "r2p02-l0-1",
      sessionId: childL0NonOwner.id,
      userPrompt: "Guest question",
      permissionLevel: "L0",
    });
    orch.ingestTurnEvent({
      sessionId: childL0NonOwner.id,
      runId: l0Turn.runId,
      generation: l0Turn.generation,
      event: { type: "done", finalText: "Read-only reply" },
    });

    // Read-only session running child_report stays excluded while in read_only mode
    const l0JobTurn = orch.submitTurn({
      callerId: "hub",
      requestId: "r2p02-l0-2",
      sessionId: childL0ReadOnly.id,
      userPrompt: "[CHILD_REPORT] read-only",
      permissionLevel: "L0",
      eventKind: "child_report",
    });
    orch.ingestTurnEvent({
      sessionId: childL0ReadOnly.id,
      runId: l0JobTurn.runId,
      generation: l0JobTurn.generation,
      event: { type: "done", finalText: "Done" },
    });

    // 1. Root subtree bind MUST include root & childL1, and EXCLUDE all 3 L0/read_only descendants!
    const rootRes = orch.bindSessionToWorkstream(root.id, ws.id, { includeSubtree: true });
    expect(rootRes.updatedSessionIds.sort()).toEqual([root.id, childL1.id].sort());
    expect(orch.getSession(root.id)?.workstreamId).toBe(ws.id);
    expect(orch.getSession(childL1.id)?.workstreamId).toBe(ws.id);
    expect(orch.getSession(childL0NonOwner.id)?.workstreamId).toBeNull();
    expect(orch.getSession(childL0Bot.id)?.workstreamId).toBeNull();
    expect(orch.getSession(childL0ReadOnly.id)?.workstreamId).toBeNull();

    // 2. Non-root subtree bind on childL1 ALSO excludes L0/read_only descendants
    const ws2 = orch.createWorkstream({ title: "Second Sensitive Workstream" });
    const subRes = orch.bindSessionToWorkstream(childL1.id, ws2.id, { includeSubtree: true });
    expect(subRes.updatedSessionIds).toEqual([childL1.id]);
    expect(orch.getSession(childL0Bot.id)?.workstreamId).toBeNull();
    expect(orch.getSession(childL0ReadOnly.id)?.workstreamId).toBeNull();

    // 3. Explicit target session itself IS allowed even when L0, while its own L0 descendants remain excluded
    const grandL0 = orch.createSession({ botId: botL0.id, parentSessionId: childL0NonOwner.id, title: "Nested L0" });
    const explicitRes = orch.bindSessionToWorkstream(childL0NonOwner.id, ws2.id, { includeSubtree: true });
    expect(explicitRes.updatedSessionIds).toEqual([childL0NonOwner.id]);
    expect(orch.getSession(childL0NonOwner.id)?.workstreamId).toBe(ws2.id);
    expect(orch.getSession(grandL0.id)?.workstreamId).toBeNull();

    db.close();
  });

  it("v0.7.2 [R2-P0-3 & BE-R2-P1-6]: redacts secrets in Continuity Brief (deterministic + async + rollover event) and enforces timeout circuit breaker", async () => {
    const db = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const customRedactedTokens: string[] = [];
    const orch = new CoreOrchestrator(db, bus, {
      redactSecrets: (text) => {
        if (text.includes("CUSTOM_CORP_SECRET_999")) {
          customRedactedTokens.push("matched");
        }
        return text.replaceAll("CUSTOM_CORP_SECRET_999", "[REDACTED_CUSTOM]");
      },
    });
    orch.upsertNode({
      id: "node-1",
      name: "Linux Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_ed25519_test",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: ["/workspace"],
    });
    const bot = orch.createBot({
      id: "bot-sec",
      name: "sec-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      tokenBudgetPerRoot: 0,
      homeDir: "/tmp",
    });

    const ghToken = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456";
    const ghPat = "github_pat_11ABCDEFG1234567890_secretTokenVal";
    const bearerSecret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.superSecretPayload";
    const skKey = "sk-ant-api03-secretValue1234567890abcdef";
    const tgToken = "123456789:AAH_abcdefghijklmnopqrstuvwxyz12345";
    const urlPass = "s3cr3tGitPass99";
    const nousTok = "nous_0123456789abcdef0123456789abcdef";
    const pemLine = "MIIEowIBAAKCAQEAtokenSecretBodyLine12345";

    // Unit check on redactContinuitySecrets directly (including truncated PEM & non-secret URL port/email preservation)
    const directRedacted = redactContinuitySecrets(
      [
        `Header: Authorization: Bearer ${bearerSecret}`,
        `GitHub: ${ghToken} and ${ghPat}`,
        `Telegram: https://api.telegram.org/bot${tgToken}/getMe`,
        `GitURL: https://git:${urlPass}@github.com/org/repo.git`,
        `SafeURL: https://example.com:8443/user?email=dev@example.com`,
        `Nous: ${nousTok} / ${skKey}`,
        `PEM:\n-----BEGIN RSA PRIVATE KEY-----\n${pemLine}\n\n## 下一步动作\n- keep this section`,
      ].join("\n"),
    );
    for (const secret of [bearerSecret, ghToken, ghPat, tgToken, urlPass, nousTok, skKey, pemLine]) {
      expect(directRedacted).not.toContain(secret);
    }
    expect(directRedacted).toContain("https://api.telegram.org/bot[REDACTED_SECRET]/getMe");
    expect(directRedacted).toContain("https://git:[REDACTED_SECRET]@github.com/org/repo.git");
    expect(directRedacted).toContain("https://example.com:8443/user?email=dev@example.com");
    expect(directRedacted).toContain("## 下一步动作\n- keep this section");

    // (a) Full rollover path with secrets in tool_end(isError) and error events
    const sess = orch.createSession({ botId: bot.id, title: "Deploy check", contextWindowTokens: 100_000 });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "r2p03-t1",
      sessionId: sess.id,
      userPrompt: "Inspect webhook failure",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "tool_end",
        callId: "c-err",
        isError: true,
        durationMs: 120,
        output: `curl failed: Authorization: Bearer ${bearerSecret} token=${ghToken} url=https://api.telegram.org/bot${tgToken}/getMe repo=https://user:${urlPass}@github.com/org/repo.git custom=CUSTOM_CORP_SECRET_999`,
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "usage",
        inputTokens: 90_000,
        cachedTokens: 5_000,
        outputTokens: 1_000,
        peakContextTokens: 86_000,
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: `Checked failure with ${skKey}` },
    });

    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "r2p03-t2",
      sessionId: sess.id,
      userPrompt: "Continue debugging",
    });
    expect(t2.rolledOverFrom).toBe(sess.id);
    const succSess = orch.getSession(t2.sessionId)!;
    const oldSess = orch.getSession(sess.id)!;
    const rolloverEv = orch.listSessionEvents(sess.id).find((e) => e.kind === "session_rolled_over")!;
    const rolloverEvBrief = String((rolloverEv.payload as { continuityBrief?: string }).continuityBrief ?? "");

    for (const surface of [t2.continuityBrief ?? "", succSess.continuityBrief ?? "", oldSess.continuityBrief ?? "", rolloverEvBrief]) {
      expect(surface).toContain("## 阻塞与未决风险");
      expect(surface).toContain("[REDACTED_SECRET]");
      expect(surface).toContain("[REDACTED_CUSTOM]");
      for (const secret of [bearerSecret, ghToken, tgToken, urlPass, skKey, "CUSTOM_CORP_SECRET_999"]) {
        expect(surface).not.toContain(secret);
      }
    }
    expect(customRedactedTokens.length).toBeGreaterThan(0);

    // Async generator output is ALSO redacted before returning / persisting
    const asyncRedactedBrief = await resolveContinuityBrief(
      {
        sessionId: sess.id,
        events: [],
      },
      async () => `## 当前目标\n- Leak check Bearer ${bearerSecret} ${ghToken} https://user:${urlPass}@host/repo`,
    );
    expect(asyncRedactedBrief).toContain("[REDACTED_SECRET]");
    expect(asyncRedactedBrief).not.toContain(bearerSecret);
    expect(asyncRedactedBrief).not.toContain(ghToken);
    expect(asyncRedactedBrief).not.toContain(urlPass);

    // (b) Hanging generator times out cleanly (50ms) and falls back to deterministic 4-section brief
    let resolveHanging: ((v: string | null) => void) | undefined;
    const hangingGenerator = () =>
      new Promise<string | null>((resolve) => {
        resolveHanging = resolve;
      });
    const t0 = Date.now();
    const timedOutBrief = await resolveContinuityBrief(
      {
        sessionId: "sess_hang_test",
        title: "Timeout resilience test",
        events: [{ turnIndex: 1, kind: "user_msg", payload: { text: "Verify timeout fallback" } }],
      },
      hangingGenerator,
      { timeoutMs: 50 },
    );
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(1500);
    expect(timedOutBrief).toContain("## 当前目标");
    expect(timedOutBrief).toContain("Verify timeout fallback");
    expect(timedOutBrief).toContain("## 下一步动作");
    // Resolve dangling promise cleanly so Vitest exits without leaks
    resolveHanging?.(null);

    // Also verify CoreOrchestrator honors continuityBriefTimeoutMs via prepareContinuityBrief
    const orchTimed = new CoreOrchestrator(db, bus, {
      continuityBriefTimeoutMs: 50,
      generateContinuityBrief: () => new Promise<string | null>(() => {}),
    });
    const preparedFallback = await orchTimed.prepareContinuityBrief(sess.id, { reason: "timeout_test" });
    expect(preparedFallback).toContain("## 当前目标");
    expect(preparedFallback).not.toContain(ghToken);

    db.close();
  });

  it("v0.7.2 [BE-R2-P1-4 & BE-R2-P1-3]: DB v11 migrates active legacy Gemini/Codex context_window_tokens, creates idx_events_kind_created, and gates v8 rolled_over_to backfill", () => {
    const dbPath = join(tmpdir(), `nous-v11-mig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`);
    tempDirs.push(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);
    const now = Date.now();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '10');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'online', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL,
        cpu_load_pct REAL, memory_used_mb REAL, agent_version TEXT, offline_dismissed_at INTEGER,
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, edge_kind TEXT NOT NULL DEFAULT 'root',
        logical_lane_id TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard', worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'medium',
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_turn_context_tokens INTEGER, peak_context_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle',
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT, rolled_over_to TEXT,
        latest_plan_json TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL,
        payload_json TEXT NOT NULL, duration_ms INTEGER, superseded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n1', 'Node1', 'linux', 'x64', 'pk', 'online', ?)")
      .run(now);
    const insBot = raw.prepare(
      "INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES (?, ?, 'n1', ?, ?, '/tmp', ?)",
    );
    insBot.run("b_gem", "GemBot", "gemini-acp", "gemini-2.5-pro", now);
    insBot.run("b_codex", "CodexBot", "codex-acp", "gpt-5.4", now);
    insBot.run("b_claude", "ClaudeBot", "claude-acp", "claude-sonnet-4-6", now);

    const insSess = raw.prepare(
      `INSERT INTO sessions (id, bot_id, node_id, root_session_id, logical_lane_id, provider, model, context_window_tokens, archived, created_at, updated_at)
       VALUES (?, ?, 'n1', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insSess.run("s_gem_active", "b_gem", "s_gem_active", "s_gem_active", "gemini-acp", "gemini-2.5-pro", 200_000, 0, now, now);
    insSess.run("s_agy_gem", "b_gem", "s_agy_gem", "s_agy_gem", "agy-acp", "gemini-2.5-flash", 200_000, 0, now, now);
    insSess.run("s_agy_claude", "b_claude", "s_agy_claude", "s_agy_claude", "agy-acp", "claude-sonnet-4-6", 200_000, 0, now, now);
    insSess.run("s_codex_active", "b_codex", "s_codex_active", "s_codex_active", "codex-acp", "gpt-5.4", 200_000, 0, now, now);
    insSess.run("s_default_model", "b_gem", "s_default_model", "s_default_model", "opencode-acp", "default", 200_000, 0, now, now);
    insSess.run("s_claude_active", "b_claude", "s_claude_active", "s_claude_active", "claude-acp", "claude-sonnet-4-6", 200_000, 0, now, now);
    insSess.run("s_gem_archived", "b_gem", "s_gem_archived", "s_gem_archived", "gemini-acp", "gemini-2.5-pro", 200_000, 1, now, now);
    insSess.run("s_gem_custom", "b_gem", "s_gem_custom", "s_gem_custom", "gemini-acp", "gemini-2.5-pro", 128_000, 0, now, now);

    // Insert a session_rolled_over event on v10 DB with rolled_over_to = NULL: v8 backfill is gated on prevSchemaVersion < 8 so it MUST NOT scan/backfill!
    raw
      .prepare(
        "INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at) VALUES ('ev_v10_ro', 's_claude_active', 1, 1, 'session_rolled_over', ?, 0, ?)",
      )
      .run(JSON.stringify({ successorSessionId: "s_gem_active" }), now);
    raw.close();

    const migrated = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(11);
    const meta = migrated.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    // idx_events_kind_created exists
    const idx = migrated.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_kind_created'")
      .get() as { name?: string } | undefined;
    expect(idx?.name).toBe("idx_events_kind_created");

    const orch = new CoreOrchestrator(migrated, new CoreEventBus());
    expect(orch.getSession("s_gem_active")?.contextWindowTokens).toBe(1_000_000);
    expect(orch.getSession("s_agy_gem")?.contextWindowTokens).toBe(1_000_000);
    expect(orch.getSession("s_agy_claude")?.contextWindowTokens).toBe(200_000);
    expect(orch.getSession("s_codex_active")?.contextWindowTokens).toBe(272_000);
    expect(orch.getSession("s_default_model")?.contextWindowTokens).toBe(1_000_000);
    expect(orch.getSession("s_claude_active")?.contextWindowTokens).toBe(200_000);
    expect(orch.getSession("s_gem_archived")?.contextWindowTokens).toBe(200_000);
    expect(orch.getSession("s_gem_custom")?.contextWindowTokens).toBe(128_000);

    // v8 backfill did NOT run on v10 -> v11 upgrade
    expect(orch.getSession("s_claude_active")?.rolledOverTo).toBeNull();

    // Post-v11 explicit override to 200,000 survives subsequent restart (v11 migration runs only when prevSchemaVersion < 11)
    migrated.db.prepare("UPDATE sessions SET context_window_tokens = 200000 WHERE id = 's_codex_active'").run();
    migrated.close();

    const reopened = new CoreDatabase(dbPath);
    const orch2 = new CoreOrchestrator(reopened, new CoreEventBus());
    expect(orch2.getSession("s_codex_active")?.contextWindowTokens).toBe(200_000);
    reopened.close();
  }, 20_000);

  it("v0.7.2 [BE-R2-P1-5 & P2 Core Polish]: separates persistedTokens/liveTokens on trace, avoids approval/tool double-subtraction in llmMs, strips [OPTIONS: ...] in previews, and cleans liveStepUsage on deleteBot", () => {
    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    // 1. cleanSessionPreviewText strips standalone [OPTIONS: ...] lines (ASCII & fullwidth) without leaving truncated [OPTI...
    const withOptions = [
      "已完成重构并验证所有回归测试。",
      "",
      "[OPTIONS: 立即合并 PR | 先看完整 Diff | 暂缓]",
      "  [OPTIONS：继续优化 | 结束]  ",
    ].join("\n");
    const cleanedOpt = cleanSessionPreviewText(withOptions);
    expect(cleanedOpt).toBe("已完成重构并验证所有回归测试。");
    expect(cleanedOpt).not.toContain("OPTIONS");
    expect(cleanedOpt).not.toContain("[OPTI");

    // 2. TaskTraceSession separates persistedTokens and liveTokens while keeping tokens = persisted + live
    const sess = orch.createSession({ botId: bot.id, title: "Turn 2 Live Trace" });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "r2p15-t1", sessionId: sess.id, userPrompt: "Turn 1" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 100_000, cachedTokens: 80_000, outputTokens: 2_000, peakContextTokens: 40_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 done" },
    });

    // While idle: persistedTokens matches tokens, liveTokens is undefined
    const idleTrace = TaskTraceResponseSchema.parse(orch.getTaskTrace(sess.id));
    const idleSessTrace = idleTrace.bots[0]!.sessions[0]!;
    expect(idleSessTrace.persistedTokens).toEqual(idleSessTrace.tokens);
    expect(idleSessTrace.liveTokens).toBeUndefined();
    expect(idleSessTrace.hasLiveUsage).toBeUndefined();

    // During Turn 2 running with live step_usage: persistedTokens stays Turn 1, liveTokens holds Turn 2, tokens = sum
    const t2 = orch.submitTurn({ callerId: "test", requestId: "r2p15-t2", sessionId: sess.id, userPrompt: "Turn 2" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "step_usage",
        inputTokens: 30_000,
        cachedTokens: 20_000,
        uncachedInputTokens: 10_000,
        outputTokens: 600,
        currentContextTokens: 30_600,
      },
    });
    const liveTrace = TaskTraceResponseSchema.parse(orch.getTaskTrace(sess.id));
    const liveSessTrace = liveTrace.bots[0]!.sessions[0]!;
    expect(liveSessTrace.hasLiveUsage).toBe(true);
    expect(liveSessTrace.persistedTokens).toMatchObject({
      grossInput: 100_000,
      cachedInput: 80_000,
      uncachedInput: 20_000,
      output: 2_000,
    });
    expect(liveSessTrace.liveTokens).toMatchObject({
      grossInput: 30_000,
      cachedInput: 20_000,
      uncachedInput: 10_000,
      output: 600,
    });
    expect(liveSessTrace.tokens).toMatchObject({
      grossInput: 130_000,
      cachedInput: 100_000,
      uncachedInput: 30_000,
      output: 2_600,
    });

    // 3. buildTraceForSessions llmMs avoids double-subtracting approvalWaitMs contained inside tool_result,
    //    still subtracts standalone approvalWaitMs outside tools, and skips JSON.parse on assistant_final!
    const baseTs = 1_700_000_000_000;
    const sessContained = orch.createSession({ botId: bot.id, title: "Contained Approval Trace" });
    const tc1 = orch.submitTurn({ callerId: "test", requestId: "r2p2-c1", sessionId: sessContained.id, userPrompt: "Run gated tool" });
    orch.ingestTurnEvent({
      sessionId: sessContained.id,
      runId: tc1.runId,
      generation: tc1.generation,
      event: { type: "tool_start", callId: "gated_sh", name: "bash", input: {} },
    });
    orch.recordApprovalRequest({
      approvalId: "apr_inside",
      sessionId: sessContained.id,
      runId: tc1.runId,
      generation: tc1.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Run command",
      createdAt: baseTs + 5_000,
    });
    orch.resolveApproval({
      approvalId: "apr_inside",
      sessionId: sessContained.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    orch.ingestTurnEvent({
      sessionId: sessContained.id,
      runId: tc1.runId,
      generation: tc1.generation,
      event: { type: "tool_end", callId: "gated_sh", output: "ok", isError: false, durationMs: 35_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sessContained.id,
      runId: tc1.runId,
      generation: tc1.generation,
      event: { type: "done", finalText: "Done" },
    });
    // Pin exact timestamps: job [0, 50_000], tool [4_000, 39_000] (dur=35_000), approval [5_000, 35_000] (wait=30_000)
    db.db
      .prepare("UPDATE jobs SET created_at = ?, finished_at = ?, last_activity_at = ? WHERE session_id = ?")
      .run(baseTs, baseTs + 50_000, baseTs + 50_000, sessContained.id);
    db.db
      .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind = 'tool_call'")
      .run(baseTs + 4_000, sessContained.id);
    db.db
      .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind = 'approval_req'")
      .run(baseTs + 5_000, sessContained.id);
    db.db
      .prepare(
        "UPDATE session_events SET created_at = ?, payload_json = json_set(payload_json, '$.resolvedAt', ?) WHERE session_id = ? AND kind = 'approval_res'",
      )
      .run(baseTs + 35_000, baseTs + 35_000, sessContained.id);
    db.db
      .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind = 'tool_result'")
      .run(baseTs + 39_000, sessContained.id);
    // Corrupt assistant_final payload_json to invalid JSON to prove buildTraceForSessions skips JSON.parse on it!
    db.db
      .prepare("UPDATE session_events SET payload_json = '{not-valid-json' WHERE session_id = ? AND kind = 'assistant_final'")
      .run(sessContained.id);

    const containedTrace = TaskTraceResponseSchema.parse(orch.getTaskTrace(sessContained.id));
    const containedStats = containedTrace.bots[0]!.sessions[0]!;
    expect(containedStats.toolMs).toBe(35_000);
    expect(containedStats.approvalWaitMs).toBe(30_000);
    // 50,000 - 35,000 (tool already includes 30,000 approval wait) = 15,000 (NOT 0!)
    expect(containedStats.llmMs).toBe(15_000);

    // Standalone approval outside tool duration IS still subtracted from llmMs
    const sessStandalone = orch.createSession({ botId: bot.id, title: "Standalone Approval Trace" });
    const ts1 = orch.submitTurn({ callerId: "test", requestId: "r2p2-s1", sessionId: sessStandalone.id, userPrompt: "Pre-tool approval" });
    orch.recordApprovalRequest({
      approvalId: "apr_outside",
      sessionId: sessStandalone.id,
      runId: ts1.runId,
      generation: ts1.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Pre-approve",
      createdAt: baseTs + 2_000,
    });
    orch.resolveApproval({
      approvalId: "apr_outside",
      sessionId: sessStandalone.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    orch.ingestTurnEvent({
      sessionId: sessStandalone.id,
      runId: ts1.runId,
      generation: ts1.generation,
      event: { type: "tool_start", callId: "after_sh", name: "bash", input: {} },
    });
    orch.ingestTurnEvent({
      sessionId: sessStandalone.id,
      runId: ts1.runId,
      generation: ts1.generation,
      event: { type: "tool_end", callId: "after_sh", output: "ok", isError: false, durationMs: 5_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sessStandalone.id,
      runId: ts1.runId,
      generation: ts1.generation,
      event: { type: "done", finalText: "Done" },
    });
    db.db
      .prepare("UPDATE jobs SET created_at = ?, finished_at = ?, last_activity_at = ? WHERE session_id = ?")
      .run(baseTs, baseTs + 50_000, baseTs + 50_000, sessStandalone.id);
    db.db
      .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind = 'approval_req'")
      .run(baseTs + 2_000, sessStandalone.id);
    db.db
      .prepare(
        "UPDATE session_events SET created_at = ?, payload_json = json_set(payload_json, '$.resolvedAt', ?) WHERE session_id = ? AND kind = 'approval_res'",
      )
      .run(baseTs + 32_000, baseTs + 32_000, sessStandalone.id);
    db.db
      .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind = 'tool_call'")
      .run(baseTs + 33_000, sessStandalone.id);
    db.db
      .prepare("UPDATE session_events SET created_at = ? WHERE session_id = ? AND kind = 'tool_result'")
      .run(baseTs + 38_000, sessStandalone.id);

    const standaloneTrace = TaskTraceResponseSchema.parse(orch.getTaskTrace(sessStandalone.id));
    const standaloneStats = standaloneTrace.bots[0]!.sessions[0]!;
    expect(standaloneStats.toolMs).toBe(5_000);
    expect(standaloneStats.approvalWaitMs).toBe(30_000);
    // 50,000 - 5,000 - 30,000 = 15,000
    expect(standaloneStats.llmMs).toBe(15_000);

    // 4. deleteBot deletes sessions via deleteSessionIdsInTx and purges liveStepUsageBySession
    const liveMap = (orch as unknown as { liveStepUsageBySession: Map<string, unknown> }).liveStepUsageBySession;
    expect(liveMap.has(sess.id)).toBe(true);
    orch.deleteBot(bot.id);
    expect(liveMap.has(sess.id)).toBe(false);

    db.close();
  });

  it("v0.7.2 [R3-P1-3]: bindSessionToWorkstream(includeSubtree) skips guest-source & non-owner-traffic descendants and never overwrites other workstreams", () => {
    const { db, orch, bot } = setupEngine();

    const wsTarget = orch.createWorkstream({ title: "Sensitive Target Workstream" });
    const wsOther = orch.createWorkstream({ title: "Other Existing Workstream" });

    const root = orch.createSession({ botId: bot.id, title: "Root Owner Session", source: "web" });
    const childOk = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      title: "Normal Unbound Child",
      source: "web",
    });
    const childGuestSource = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      title: "Guest Source Child (no jobs yet)",
      source: "channel:guest",
    });
    const childNonOwnerTraffic = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      title: "Group Child with Non-Owner Traffic",
      source: "channel:group",
    });
    orch.upsertChannelBinding("webhook:acc-1", "conv-group-1", childNonOwnerTraffic.id, {
      hasNonOwnerTraffic: true,
    });
    const childOtherWs = orch.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      workstreamId: wsOther.id,
      title: "Already Bound To Other Workstream",
      source: "web",
    });

    expect(orch.isReadOnlyOrNonOwnerSession(childGuestSource.id)).toBe(true);
    expect(orch.isReadOnlyOrNonOwnerSession(childNonOwnerTraffic.id)).toBe(true);
    expect(orch.isReadOnlyOrNonOwnerSession(childOk.id)).toBe(false);

    const bound = orch.bindSessionToWorkstream(root.id, wsTarget.id, { includeSubtree: true });
    expect(bound.updatedSessionIds.sort()).toEqual([root.id, childOk.id].sort());

    expect(orch.getSession(root.id)?.workstreamId).toBe(wsTarget.id);
    expect(orch.getSession(childOk.id)?.workstreamId).toBe(wsTarget.id);
    expect(orch.getSession(childGuestSource.id)?.workstreamId).toBeNull();
    expect(orch.getSession(childNonOwnerTraffic.id)?.workstreamId).toBeNull();
    expect(orch.getSession(childOtherWs.id)?.workstreamId).toBe(wsOther.id);

    db.close();
  });

  it("v0.7.3: assertCanRollback enforces SESSION_NOT_FOUND/SESSION_CLOSED/CHECKPOINT_IN_PROGRESS/INVALID_ROLLBACK_TARGET while allowing targetTurn === turnCount", () => {
    const { db, orch, bot } = setupEngine();

    const expectGuardrail = (fn: () => unknown, expectedCode: string): void => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GuardrailError);
      expect((caught as GuardrailError).code).toBe(expectedCode);
    };

    // 1. Missing session -> SESSION_NOT_FOUND
    expectGuardrail(() => orch.assertCanRollback("sess_missing", 0), "SESSION_NOT_FOUND");
    expectGuardrail(
      () => orch.prepareRollback({ sessionId: "sess_missing", targetTurn: 0, supportsNativeRollback: false }),
      "SESSION_NOT_FOUND",
    );

    // 2. Active session with 2 turns: valid targets [0, 1, 2], invalid [-1, 1.5, NaN, 3]
    const sess = orch.createSession({ botId: bot.id, worktreePath: "/tmp/wt-assert-rb" });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "v073-rb-t1", sessionId: sess.id, userPrompt: "Turn 1" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done 1" },
    });
    // Session is now in 'checkpointing' because it has worktreePath
    expect(orch.getSession(sess.id)?.status).toBe("checkpointing");
    expectGuardrail(() => orch.assertCanRollback(sess.id, 0), "CHECKPOINT_IN_PROGRESS");
    expectGuardrail(
      () => orch.prepareRollback({ sessionId: sess.id, targetTurn: 0, supportsNativeRollback: false }),
      "CHECKPOINT_IN_PROGRESS",
    );

    // Complete checkpoint -> session returns to idle
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "checkpoint",
        turnIndex: 1,
        refName: "refs/agentos/checkpoints/test/turn/1",
        commitOid: "1111111aaaaaaa",
      },
    });
    expect(orch.getSession(sess.id)?.status).toBe("idle");

    // targetTurn === turnCount (1) and 0 are BOTH allowed
    expect(orch.assertCanRollback(sess.id, 1).id).toBe(sess.id);
    expect(orch.assertCanRollback(sess.id, 0).id).toBe(sess.id);

    // Invalid targetTurn values rejected
    for (const badTarget of [-1, 1.5, Number.NaN, 2, 99]) {
      expectGuardrail(() => orch.assertCanRollback(sess.id, badTarget), "INVALID_ROLLBACK_TARGET");
      expectGuardrail(
        () => orch.prepareRollback({ sessionId: sess.id, targetTurn: badTarget, supportsNativeRollback: false }),
        "INVALID_ROLLBACK_TARGET",
      );
    }

    // 3. Closed session -> SESSION_CLOSED
    const ws = orch.createWorkstream({ title: "Close Test Workstream" });
    orch.bindSessionToWorkstream(sess.id, ws.id);
    orch.archiveWorkstream(ws.id, { closeSessions: true });
    expect(orch.getSession(sess.id)?.status).toBe("closed");
    expectGuardrail(() => orch.assertCanRollback(sess.id, 0), "SESSION_CLOSED");
    expectGuardrail(
      () => orch.prepareRollback({ sessionId: sess.id, targetTurn: 0, supportsNativeRollback: false }),
      "SESSION_CLOSED",
    );

    // 4. Rolled-over session -> SESSION_CLOSED (even if status were not closed, rolledOverTo !== null blocks it)
    const sRoll = orch.createSession({ botId: bot.id, contextWindowTokens: 100_000 });
    const rt1 = orch.submitTurn({ callerId: "test", requestId: "v073-ro-1", sessionId: sRoll.id, userPrompt: "Fill ctx" });
    orch.ingestTurnEvent({
      sessionId: sRoll.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: { type: "usage", inputTokens: 90_000, cachedTokens: 0, outputTokens: 1_000, peakContextTokens: 90_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sRoll.id,
      runId: rt1.runId,
      generation: rt1.generation,
      event: { type: "done", finalText: "Almost full" },
    });
    const rt2 = orch.submitTurn({ callerId: "test", requestId: "v073-ro-2", sessionId: sRoll.id, userPrompt: "Trigger rollover" });
    expect(rt2.rolledOverFrom).toBe(sRoll.id);
    expect(orch.getSession(sRoll.id)?.rolledOverTo).toBe(rt2.sessionId);
    expectGuardrail(() => orch.assertCanRollback(sRoll.id, 0), "SESSION_CLOSED");

    // Verify rolledOverTo check holds independently of status
    db.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(sRoll.id);
    expectGuardrail(() => orch.assertCanRollback(sRoll.id, 0), "SESSION_CLOSED");

    db.close();
  });

  it("v0.7.3: getLatestCheckpointForTurn returns latest non-superseded checkpoint and ignores superseded ones after rollback", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id, worktreePath: "/tmp/wt-cp-lookup" });

    expect(orch.getLatestCheckpointForTurn(sess.id, 0)).toBeNull();
    expect(orch.getLatestCheckpointForTurn(sess.id, 1)).toBeNull();
    expect(orch.getLatestCheckpointForTurn(sess.id, -1)).toBeNull();

    const t1 = orch.submitTurn({ callerId: "test", requestId: "v073-cp-1", sessionId: sess.id, userPrompt: "Turn 1" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done 1" },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "checkpoint",
        turnIndex: 1,
        refName: "refs/agentos/checkpoints/s/turn/1-first",
        commitOid: "aaaaaaa1111111",
      },
    });
    // A second checkpoint recorded for turn 1 supersedes the first by seq DESC
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "checkpoint",
        turnIndex: 1,
        refName: "refs/agentos/checkpoints/s/turn/1-latest",
        commitOid: "bbbbbbb2222222",
      },
    });

    expect(orch.getLatestCheckpointForTurn(sess.id, 1)).toEqual({
      refName: "refs/agentos/checkpoints/s/turn/1-latest",
      commitOid: "bbbbbbb2222222",
    });

    // Rollback to turn 0 marks turn 1's checkpoints superseded -> lookup MUST return null
    orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 0,
      supportsNativeRollback: false,
      restoreSkippedReason: "chat_only",
    });
    expect(orch.getLatestCheckpointForTurn(sess.id, 1)).toBeNull();

    // New turn 1 checkpoint is visible again
    const t1b = orch.submitTurn({ callerId: "test", requestId: "v073-cp-1b", sessionId: sess.id, userPrompt: "Turn 1 retry" });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1b.runId,
      generation: t1b.generation,
      event: { type: "done", finalText: "Done 1b" },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1b.runId,
      generation: t1b.generation,
      event: {
        type: "checkpoint",
        turnIndex: 1,
        refName: "refs/agentos/checkpoints/s/turn/1-branch2",
        commitOid: "ccccccc3333333",
      },
    });
    expect(orch.getLatestCheckpointForTurn(sess.id, 1)).toEqual({
      refName: "refs/agentos/checkpoints/s/turn/1-branch2",
      commitOid: "ccccccc3333333",
    });

    db.close();
  });

  it("v0.7.3: prepareRollback cancels active/stalled/interrupted jobs, retires turn/approval/checkpoint outbox, enqueues control node.cancel, restores step_count, and omits implicit HEAD refName", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });

    // Turn 1: 2 tool_call events -> stepCount = 2
    const t1 = orch.submitTurn({ callerId: "test", requestId: "v073-pr-t1", sessionId: sess.id, userPrompt: "Turn 1" });
    for (const eff of orch.claimPendingOutbox("turn", 10)) {
      orch.markOutboxDone(eff.id);
    }
    for (let i = 1; i <= 2; i++) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "tool_start", callId: `c1-${i}`, name: "shell", input: { cmd: `echo ${i}` } },
      });
    }
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 done" },
    });
    expect(orch.getSession(sess.id)?.stepCount).toBe(2);

    // Turn 2: 3 tool_call events + waiting_approval (active run!) + pending approval_resolve & git.checkpoint outbox effects
    const t2 = orch.submitTurn({ callerId: "test", requestId: "v073-pr-t2", sessionId: sess.id, userPrompt: "Turn 2" });
    for (let i = 1; i <= 3; i++) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "tool_start", callId: `c2-${i}`, name: "shell", input: { cmd: `echo ${i}` } },
      });
    }
    expect(orch.getSession(sess.id)?.stepCount).toBe(5);

    // Move turn 2 job into waiting_approval, plus seed stalled & interrupted_unknown jobs and pending/inflight outbox effects
    orch.recordApprovalRequest({
      approvalId: "apr-rb-1",
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "shell",
      summary: "Run command",
      commandPreview: "echo hi",
      createdAt: Date.now(),
    });
    expect(orch.listPendingApprovals()).toHaveLength(1);
    const now = Date.now();
    db.db
      .prepare(
        `INSERT INTO jobs (id, session_id, run_id, node_id, generation, state, created_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, 'stalled', ?, ?)`,
      )
      .run("job_stalled_1", sess.id, "run_stalled_1", "node-1", t2.generation, now, now);
    db.db
      .prepare(
        `INSERT INTO jobs (id, session_id, run_id, node_id, generation, state, created_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, 'interrupted_unknown', ?, ?)`,
      )
      .run("job_interrupted_1", sess.id, "run_interrupted_1", "node-1", t2.generation, now, now);

    // Claim turn 2's node.run_turn first so it is inflight before seeding an inflight git.checkpoint
    const claimedRunTurns = orch.claimPendingOutbox("turn", 10);
    const turn2RunEffect = claimedRunTurns.find((e) => e.runId === t2.runId);
    expect(turn2RunEffect).toBeDefined();

    // Seed pending/inflight policy.approval_resolve and git.checkpoint effects
    db.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
         VALUES (?, 'control', ?, ?, ?, 'policy.approval_resolve', ?, ?, 'pending', ?, ?)`,
      )
      .run("eff_apr_1", sess.id, t2.runId, t2.generation, "node-1", "{}", now, now);
    db.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
         VALUES (?, 'checkpoint', ?, ?, ?, 'git.checkpoint', ?, ?, 'inflight', ?, ?)`,
      )
      .run("eff_cp_1", sess.id, t2.runId, t2.generation, "node-1", "{}", now, now);

    // Roll back to Turn 1 (without refName, with restoreSkippedReason: "no_worktree")
    const rb1 = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 1,
      supportsNativeRollback: false,
      restoreSkippedReason: "no_worktree",
    });

    expect(rb1.turnCount).toBe(1);
    expect(rb1.stepCount).toBe(2);
    expect(rb1.status).toBe("idle");
    expect(rb1.generation).toBe(t2.generation + 1);
    expect(orch.listPendingApprovals()).toHaveLength(0);

    // All 3 jobs (waiting_approval, stalled, interrupted_unknown) MUST be cancelled
    const jobStates = db.db
      .prepare("SELECT id, state FROM jobs WHERE session_id = ? AND id IN (?, 'job_stalled_1', 'job_interrupted_1')")
      .all(sess.id, t2.jobId) as Array<{ id: string; state: string }>;
    expect(jobStates).toHaveLength(3);
    for (const j of jobStates) {
      expect(j.state).toBe("cancelled");
    }

    // All 3 outbox effects (node.run_turn inflight, policy.approval_resolve pending, git.checkpoint inflight) MUST be retired
    const effectStatuses = db.db
      .prepare("SELECT id, status FROM outbox_effects WHERE id IN (?, 'eff_apr_1', 'eff_cp_1')")
      .all(turn2RunEffect!.id) as Array<{ id: string; status: string }>;
    expect(effectStatuses).toHaveLength(3);
    for (const e of effectStatuses) {
      expect(e.status).toBe("retired");
    }

    // Control-lane node.cancel effect MUST be enqueued in same tx with exact cancelSessionTree payload schema
    const controlCancels = orch.claimPendingOutbox("control", 10).filter((e) => e.effectType === "node.cancel");
    expect(controlCancels).toHaveLength(1);
    expect(controlCancels[0]?.sessionId).toBe(sess.id);
    expect(controlCancels[0]?.target).toBe(sess.nodeId);
    expect(controlCancels[0]?.generation).toBe(rb1.generation);
    expect(controlCancels[0]?.payload).toEqual({
      sessionId: sess.id,
      newGeneration: rb1.generation,
      reason: "rollback",
    });

    // Durable rollback event has restoreSkippedReason and NO refName
    const rb1Events = orch.listSessionEvents(sess.id).filter((e) => e.kind === "rollback");
    expect(rb1Events).toHaveLength(1);
    const rb1Payload = rb1Events[0]?.payload as Record<string, unknown>;
    expect(rb1Payload.restoreSkippedReason).toBe("no_worktree");
    expect("refName" in rb1Payload).toBe(false);

    // Now roll back idle session to Turn 0 (without refName, with restoreSkippedReason: "chat_only"):
    // - stepCount becomes 0
    // - NO node.cancel enqueued because session had no active run
    // - rollback event MUST NOT fabricate refName: "HEAD"
    const rb0 = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 0,
      supportsNativeRollback: false,
      restoreSkippedReason: "chat_only",
    });
    expect(rb0.turnCount).toBe(0);
    expect(rb0.stepCount).toBe(0);

    const extraCancels = orch.claimPendingOutbox("control", 10).filter((e) => e.effectType === "node.cancel");
    expect(extraCancels).toHaveLength(0);

    const allRbEvents = orch.listSessionEvents(sess.id).filter((e) => e.kind === "rollback");
    const rb0Payload = allRbEvents[allRbEvents.length - 1]?.payload as Record<string, unknown>;
    expect(rb0Payload.targetTurnIndex).toBe(0);
    expect(rb0Payload.restoreSkippedReason).toBe("chat_only");
    expect("refName" in rb0Payload).toBe(false);

    // Rolling back with explicit targetTurn === turnCount (0 -> 0) and explicit refName records refName cleanly
    const rbSame = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 0,
      supportsNativeRollback: false,
      refName: "HEAD",
      restoredFiles: 1,
    });
    expect(rbSame.turnCount).toBe(0);
    const latestRb = orch.listSessionEvents(sess.id).filter((e) => e.kind === "rollback").at(-1);
    const latestPayload = latestRb?.payload as Record<string, unknown>;
    expect(latestPayload.refName).toBe("HEAD");
    expect(latestPayload.restoredFiles).toBe(1);
    expect("restoreSkippedReason" in latestPayload).toBe(false);

    db.close();
  });

  it("v0.7.3: markOutboxFailed strictly no-ops on retired outbox effects (never resurrects or injects OUTBOX_DISPATCH_FAILED)", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });

    // Submit Turn 1 and claim its node.run_turn effect (status = 'inflight')
    const t1 = orch.submitTurn({ callerId: "test", requestId: "v073-ret-1", sessionId: sess.id, userPrompt: "Old prompt" });
    const claimed = orch.claimPendingOutbox("turn", 10);
    const oldEffect = claimed.find((e) => e.runId === t1.runId);
    expect(oldEffect).toBeDefined();

    // Roll back to Turn 0 -> retires the inflight node.run_turn effect
    orch.prepareRollback({ sessionId: sess.id, targetTurn: 0, supportsNativeRollback: false });
    const retiredRow = db.db
      .prepare("SELECT status FROM outbox_effects WHERE id = ?")
      .get(oldEffect!.id) as { status: string };
    expect(retiredRow.status).toBe("retired");

    // Submit a brand-new Turn 1 immediately after rollback
    const t1New = orch.submitTurn({
      callerId: "test",
      requestId: "v073-ret-2",
      sessionId: sess.id,
      userPrompt: "Edited prompt",
    });
    expect(orch.getSession(sess.id)?.status).toBe("running");

    // Now the stale RPC for the retired effect fails (both retryable=true AND retryable=false)
    const retryRes = orch.markOutboxFailed(oldEffect!.id, "transient rpc timeout", true);
    expect(retryRes).toEqual({ deadLettered: false });

    const fatalRes = orch.markOutboxFailed(oldEffect!.id, "fatal rpc abort", false);
    expect(fatalRes).toEqual({ deadLettered: false });

    // Retired effect MUST remain 'retired' (never resurrected to 'pending' or changed to 'dead')
    const afterRow = db.db
      .prepare("SELECT status, last_error FROM outbox_effects WHERE id = ?")
      .get(oldEffect!.id) as { status: string; last_error: string | null };
    expect(afterRow.status).toBe("retired");
    expect(afterRow.last_error).toBe("rollback");

    // Active new Turn 1 session & job MUST remain untouched, with ZERO OUTBOX_DISPATCH_FAILED events
    expect(orch.getSession(sess.id)?.status).toBe("running");
    const newJob = db.db.prepare("SELECT state FROM jobs WHERE id = ?").get(t1New.jobId) as { state: string };
    expect(newJob.state).toBe("queued");
    const errEvents = orch.listSessionEvents(sess.id).filter((e) => e.kind === "error");
    expect(errEvents).toHaveLength(0);

    db.close();
  });

  it("v0.7.3: submitTurn preserves continuityBrief on rollover successor Turn-1 retry and queries last 16 conversational events directly without tool-heavy truncation", () => {
    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    // Part A: Rollover successor Turn 1 fails -> rollback to Turn 0 -> retry Turn 1 MUST still inject continuityBrief!
    const sOrig = orch.createSession({ botId: bot.id, contextWindowTokens: 100_000 });
    const o1 = orch.submitTurn({
      callerId: "test",
      requestId: "v073-ho-o1",
      sessionId: sOrig.id,
      userPrompt: "Implement auth middleware in src/auth/jwt-guard.ts",
    });
    orch.ingestTurnEvent({
      sessionId: sOrig.id,
      runId: o1.runId,
      generation: o1.generation,
      event: { type: "usage", inputTokens: 90_000, cachedTokens: 0, outputTokens: 1_000, peakContextTokens: 90_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sOrig.id,
      runId: o1.runId,
      generation: o1.generation,
      event: { type: "done", finalText: "Finished jwt-guard.ts and verified tests." },
    });

    const rolledTurn = orch.submitTurn({
      callerId: "test",
      requestId: "v073-ho-o2",
      sessionId: sOrig.id,
      userPrompt: "Now add refresh token rotation",
    });
    expect(rolledTurn.rolledOverFrom).toBe(sOrig.id);
    const succId = rolledTurn.sessionId;
    const succBefore = orch.getSession(succId)!;
    expect(succBefore.continuityBrief).toBeTruthy();
    expect(succBefore.continuityBrief).toContain("jwt-guard.ts");

    // Simulate Turn 1 failure and rollback successor to Turn 0
    orch.ingestTurnEvent({
      sessionId: succId,
      runId: rolledTurn.runId,
      generation: rolledTurn.generation,
      event: { type: "error", code: "PROVIDER_ERROR", message: "upstream 502", retryable: true },
    });
    const succAtZero = orch.prepareRollback({
      sessionId: succId,
      targetTurn: 0,
      supportsNativeRollback: false,
      restoreSkippedReason: "no_worktree",
    });
    expect(succAtZero.turnCount).toBe(0);
    expect(succAtZero.nativeSessionRef).toBeNull();
    expect(succAtZero.continuityBrief).toContain("jwt-guard.ts");

    // Retry Turn 1 on successor -> MUST trigger handoff with continuityBrief preserved!
    const retryTurn = orch.submitTurn({
      callerId: "test",
      requestId: "v073-ho-retry",
      sessionId: succId,
      userPrompt: "Retry: add refresh token rotation",
    });
    expect(retryTurn.handoffInjected).toBe(true);

    const retryEffects = orch.claimPendingOutbox("turn", 20);
    const retryRunPayload = retryEffects.find((e) => e.runId === retryTurn.runId)?.payload as
      | { userPrompt?: string }
      | undefined;
    expect(retryRunPayload?.userPrompt).toContain("### Continuity Brief");
    expect(retryRunPayload?.userPrompt).toContain("jwt-guard.ts");
    expect(retryRunPayload?.userPrompt).toContain("Retry: add refresh token rotation");

    // Part B: Tool-heavy turns (>100 tool events) MUST NOT truncate earlier conversational user/assistant messages in handoff!
    const sTools = orch.createSession({ botId: bot.id, contextWindowTokens: 500_000 });
    const st1 = orch.submitTurn({
      callerId: "test",
      requestId: "v073-th-t1",
      sessionId: sTools.id,
      userPrompt: "FIRST_TURN_UNIQUE_PROMPT_MARKER",
    });
    orch.ingestTurnEvent({
      sessionId: sTools.id,
      runId: st1.runId,
      generation: st1.generation,
      event: { type: "done", finalText: "FIRST_TURN_UNIQUE_ANSWER_MARKER", nativeSessionRef: "native-ref-1" },
    });

    const st2 = orch.submitTurn({
      callerId: "test",
      requestId: "v073-th-t2",
      sessionId: sTools.id,
      userPrompt: "SECOND_TURN_UNIQUE_PROMPT_MARKER",
    });
    // Emit 120 tool_start + 120 tool_end events (= 240 events, far exceeding old tail: 100 limit!)
    for (let i = 0; i < 120; i++) {
      orch.ingestTurnEvent({
        sessionId: sTools.id,
        runId: st2.runId,
        generation: st2.generation,
        event: { type: "tool_start", callId: `tc-${i}`, name: "read_file", input: { path: `file-${i}.ts` } },
      });
      orch.ingestTurnEvent({
        sessionId: sTools.id,
        runId: st2.runId,
        generation: st2.generation,
        event: { type: "tool_end", callId: `tc-${i}`, output: "ok", isError: false, durationMs: 5 },
      });
    }
    orch.ingestTurnEvent({
      sessionId: sTools.id,
      runId: st2.runId,
      generation: st2.generation,
      event: { type: "done", finalText: "SECOND_TURN_UNIQUE_ANSWER_MARKER", nativeSessionRef: "native-ref-1" },
    });

    // Clear nativeSessionRef via non-native rollback to turn 2 (same turn), then submit Turn 3
    orch.prepareRollback({
      sessionId: sTools.id,
      targetTurn: 2,
      supportsNativeRollback: false,
    });
    const st3 = orch.submitTurn({
      callerId: "test",
      requestId: "v073-th-t3",
      sessionId: sTools.id,
      userPrompt: "Continue after heavy tool turn",
    });
    expect(st3.handoffInjected).toBe(true);

    const st3Effects = orch.claimPendingOutbox("turn", 20);
    const st3Payload = st3Effects.find((e) => e.runId === st3.runId)?.payload as
      | { userPrompt?: string }
      | undefined;
    expect(st3Payload?.userPrompt).toContain("FIRST_TURN_UNIQUE_PROMPT_MARKER");
    expect(st3Payload?.userPrompt).toContain("FIRST_TURN_UNIQUE_ANSWER_MARKER");
    expect(st3Payload?.userPrompt).toContain("SECOND_TURN_UNIQUE_PROMPT_MARKER");
    expect(st3Payload?.userPrompt).toContain("SECOND_TURN_UNIQUE_ANSWER_MARKER");
    // Ensure chronological order is preserved (T1 before T2)
    expect(st3Payload!.userPrompt!.indexOf("FIRST_TURN_UNIQUE_PROMPT_MARKER")).toBeLessThan(
      st3Payload!.userPrompt!.indexOf("SECOND_TURN_UNIQUE_PROMPT_MARKER"),
    );

    db.close();
  });

  it("v0.7.3 [PR-2 Wave 2A]: DB v11 -> v12 upgrades idempotently, creates browser_takeovers + browser_profiles_meta, and keeps sessions/jobs CHECK constraints intact", () => {
    const dbPath = join(tmpdir(), `nous-v12-mig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`);
    tempDirs.push(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);
    const now = Date.now();

    // Seed a legacy v11 database without browser_takeovers / browser_profiles_meta
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '11');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'online', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL,
        cpu_load_pct REAL, memory_used_mb REAL, agent_version TEXT, offline_dismissed_at INTEGER,
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT NOT NULL, edge_kind TEXT NOT NULL DEFAULT 'root',
        logical_lane_id TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard', worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'medium',
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_turn_context_tokens INTEGER, peak_context_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle', 'running', 'awaiting_approval', 'checkpointing', 'paused', 'interrupted_unknown', 'closed')),
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT, rolled_over_to TEXT,
        latest_plan_json TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        parent_job_id TEXT, node_id TEXT NOT NULL, generation INTEGER NOT NULL,
        permission_level TEXT NOT NULL DEFAULT 'L1',
        state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'waiting_approval', 'checkpointing', 'succeeded', 'failed', 'cancelled', 'stalled', 'interrupted_unknown')),
        last_activity_at INTEGER NOT NULL, error_text TEXT, dismissed_at INTEGER,
        created_at INTEGER NOT NULL, finished_at INTEGER
      );
    `);
    raw
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n1', 'Node1', 'linux', 'x64', 'pk', 'online', ?)")
      .run(now);
    raw
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b1', 'Bot1', 'n1', 'codex-acp', 'gpt-5-codex', '/tmp', ?)")
      .run(now);
    raw
      .prepare("INSERT INTO sessions (id, bot_id, node_id, root_session_id, logical_lane_id, provider, model, created_at, updated_at) VALUES ('s1', 'b1', 'n1', 's1', 's1', 'codex-acp', 'gpt-5-codex', ?, ?)")
      .run(now, now);
    raw.close();

    // First upgrade v11 -> current schema (>= v12)
    const migrated = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(12);
    const meta = migrated.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    // Verify tables & indexes exist
    const tables = migrated.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('browser_takeovers', 'browser_profiles_meta') ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual(["browser_profiles_meta", "browser_takeovers"]);

    const indexes = migrated.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_browser_takeovers_status_created', 'idx_browser_takeovers_session_status') ORDER BY name ASC",
      )
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual([
      "idx_browser_takeovers_session_status",
      "idx_browser_takeovers_status_created",
    ]);

    // Verify sessions.status & jobs.state CHECK constraints were NOT widened or altered
    expect(() =>
      migrated.db.prepare("UPDATE sessions SET status = 'waiting_human' WHERE id = 's1'").run(),
    ).toThrow();
    expect(() =>
      migrated.db.prepare("UPDATE sessions SET status = 'paused' WHERE id = 's1'").run(),
    ).not.toThrow();

    // Seed takeover & profile meta, close, and reopen to verify idempotency & persistence
    const orch1 = new CoreOrchestrator(migrated, new CoreEventBus());
    const tk = orch1.createBrowserTakeover({
      sessionId: "s1",
      nodeId: "n1",
      profileId: "work-sso",
      origin: "bot_request",
      reason: "SSO login expired",
      hintUrl: "https://sso.example.com/login",
    });
    const pm = orch1.upsertBrowserProfileMeta("n1", "work-sso", {
      checkUrl: "https://intra.example.com/home",
      loginUrlPattern: "/login",
    });
    migrated.close();

    const reopened = new CoreDatabase(dbPath);
    const orch2 = new CoreOrchestrator(reopened, new CoreEventBus());
    expect(orch2.getBrowserTakeover(tk.id)?.id).toBe(tk.id);
    expect(orch2.getBrowserProfileMeta("n1", "work-sso")?.checkUrl).toBe(pm.checkUrl);
    reopened.close();
  }, 20_000);

  it("v0.7.3 [PR-2 Wave 2A]: full durable async browser takeover lifecycle, CAS conflict protection, peek/dispatch, and submitTurn from paused", () => {
    const { db, bus, orch, bot } = setupEngine();
    const durableKinds: Array<{ kind: string; payload: unknown }> = [];
    bus.onDurable((evt) => {
      durableKinds.push({ kind: evt.kind, payload: evt.payload });
    });

    const sess = orch.createSession({ botId: bot.id });
    const turn1 = orch.submitTurn({
      callerId: "test",
      requestId: "tk-life-t1",
      sessionId: sess.id,
      userPrompt: "Open internal billing dashboard",
    });
    expect(orch.getSession(sess.id)?.status).toBe("running");

    // 1. Create takeover while turn is running
    const tk = orch.createBrowserTakeover({
      sessionId: sess.id,
      nodeId: "node-1",
      profileId: "corp-sso",
      leaseId: "lease_1",
      tabLabel: "tab-0",
      origin: "bot_request",
      reason: "Scan MFA QR code",
      hintUrl: "https://sso.example.com/qr",
      checkUrl: "https://billing.example.com",
      loginUrlPattern: "/login",
      screenshotArtifactId: "art_snap_1",
    });
    expect(BrowserTakeoverRecordSchema.parse(tk)).toEqual(tk);
    expect(tk.status).toBe("waiting_human");
    expect(tk.origin).toBe("bot_request");
    expect(tk.botId).toBe(bot.id);
    expect(tk.requestedGeneration).toBe(turn1.generation);
    expect(tk.turnIndex).toBe(1);
    expect(tk.expiresAt).toBeGreaterThan(tk.createdAt);
    expect(orch.hasOpenBrowserTakeover(sess.id)).toBe(true);
    expect(durableKinds.some((e) => e.kind === "browser_takeover_req")).toBe(true);

    // Human-interrupt takeover starts directly in in_progress
    const sess2 = orch.createSession({ botId: bot.id });
    const tkInterrupt = orch.createBrowserTakeover({
      sessionId: sess2.id,
      nodeId: "node-1",
      profileId: "corp-sso",
      origin: "human_interrupt",
      reason: "Human paused bot to solve CAPTCHA",
    });
    expect(tkInterrupt.status).toBe("in_progress");

    // List filters & FIFO ordering
    const pendingAll = orch.listPendingBrowserTakeovers();
    expect(pendingAll.map((r) => r.id)).toEqual([tk.id, tkInterrupt.id]);
    expect(orch.listPendingBrowserTakeovers({ sessionId: sess.id }).map((r) => r.id)).toEqual([tk.id]);
    expect(orch.listPendingBrowserTakeovers({ nodeId: "node-1", profileId: "corp-sso" })).toHaveLength(2);
    expect(orch.listBrowserTakeovers({ status: "open", limit: 1 })).toHaveLength(1);

    // 2. Claim takeover: waiting_human -> in_progress (idempotent on repeat; null on missing)
    const claimed = orch.markBrowserTakeoverInProgress(tk.id);
    expect(claimed?.status).toBe("in_progress");
    const claimedAgain = orch.markBrowserTakeoverInProgress(tk.id);
    expect(claimedAgain?.status).toBe("in_progress");
    expect(orch.markBrowserTakeoverInProgress("btk_missing")).toBeNull();

    // 3. Turn finishes -> idle, then transitionSessionToPausedIfTakeoverOpen -> paused
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: { type: "done", finalText: "Waiting for human SSO login." },
    });
    expect(orch.getSession(sess.id)?.status).toBe("idle");
    expect(orch.transitionSessionToPausedIfTakeoverOpen(sess.id)).toBe(true);
    expect(orch.getSession(sess.id)?.status).toBe("paused");
    // Already paused -> returns false
    expect(orch.transitionSessionToPausedIfTakeoverOpen(sess.id)).toBe(false);

    // 4. Resolve takeover atomically (CAS)
    const resolved = orch.resolveBrowserTakeover(tk.id, {
      status: "completed",
      resolvedBy: "owner:web",
      resolutionNote: "SSO login completed",
      resolvedUrl: "https://billing.example.com/overview",
      ssoStatus: "healthy",
    });
    expect(BrowserTakeoverRecordSchema.parse(resolved.takeover)).toEqual(resolved.takeover);
    expect(resolved.shouldResume).toBe(true);
    expect(resolved.supersededReason).toBeUndefined();
    expect(resolved.takeover.status).toBe("completed");
    expect(resolved.takeover.resolvedBy).toBe("owner:web");
    expect(resolved.takeover.resolvedUrl).toBe("https://billing.example.com/overview");
    expect(resolved.takeover.ssoStatus).toBe("healthy");
    expect(orch.hasOpenBrowserTakeover(sess.id)).toBe(false);
    // Session remains paused until continuation turn is submitted
    expect(orch.getSession(sess.id)?.status).toBe("paused");

    // Verify durable browser_takeover_res event persisted & broadcast
    const resEvts = orch.listSessionEvents(sess.id).filter((e) => e.kind === "browser_takeover_res");
    expect(resEvts).toHaveLength(1);
    expect(resEvts[0]?.payload).toMatchObject({
      takeoverId: tk.id,
      status: "completed",
      resolvedBy: "owner:web",
      resolvedUrl: "https://billing.example.com/overview",
      ssoStatus: "healthy",
      resolutionNote: "SSO login completed",
    });
    expect(durableKinds.some((e) => e.kind === "browser_takeover_res")).toBe(true);

    // Second resolve MUST throw TAKEOVER_ALREADY_RESOLVED
    let conflictCode = "";
    try {
      orch.resolveBrowserTakeover(tk.id, { status: "completed", resolvedBy: "owner:web" });
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      conflictCode = (err as GuardrailError).code;
    }
    expect(conflictCode).toBe("TAKEOVER_ALREADY_RESOLVED");

    // markBrowserTakeoverInProgress MUST NOT revert a resolved takeover
    expect(orch.markBrowserTakeoverInProgress(tk.id)?.status).toBe("completed");

    // Missing takeover throws TAKEOVER_NOT_FOUND
    let missingCode = "";
    try {
      orch.resolveBrowserTakeover("btk_unknown", { status: "cancelled", resolvedBy: "owner" });
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      missingCode = (err as GuardrailError).code;
    }
    expect(missingCode).toBe("TAKEOVER_NOT_FOUND");

    // 5. Non-destructive peekUndispatchedTakeoverResumes -> markTakeoverResumeDispatched
    const peek1 = orch.peekUndispatchedTakeoverResumes(sess.id);
    expect(peek1.map((r) => r.id)).toEqual([tk.id]);
    // Peeking twice does NOT consume
    expect(orch.peekUndispatchedTakeoverResumes(sess.id).map((r) => r.id)).toEqual([tk.id]);

    expect(orch.markTakeoverResumeDispatched(tk.id)).toBe(true);
    expect(orch.markTakeoverResumeDispatched(tk.id)).toBe(false);
    expect(orch.peekUndispatchedTakeoverResumes(sess.id)).toEqual([]);
    expect(orch.getBrowserTakeover(tk.id)?.resumeDispatchedAt).toBeTypeOf("number");

    // 6. submitTurn accepts sessions.status === 'paused' and transitions back to 'running'
    const turn2 = orch.submitTurn({
      callerId: "hub:takeover_resume",
      requestId: `takeover_resume_${tk.id}`,
      sessionId: sess.id,
      userPrompt: "Human finished SSO login; resume extracting billing report.",
    });
    expect(turn2.turnIndex).toBe(2);
    expect(orch.getSession(sess.id)?.status).toBe("running");

    // Completed history query
    expect(orch.listBrowserTakeovers({ status: "completed", sessionId: sess.id }).map((r) => r.id)).toEqual([tk.id]);
    expect(orch.listBrowserTakeovers({ status: "all", sessionId: sess.id }).map((r) => r.id)).toEqual([tk.id]);

    db.close();
  });

  it("v0.7.3 [PR-2 Wave 2A]: generation fencing marks resolveBrowserTakeover as superseded on generation bump or closed/rolled-over session", () => {
    const { db, orch, bot } = setupEngine();

    // Case 1: Generation advanced (rollback to same turn bumps generation without superseding turn_index <= targetTurn)
    const s1 = orch.createSession({ botId: bot.id });
    const t1 = orch.submitTurn({ callerId: "test", requestId: "gf-1", sessionId: s1.id, userPrompt: "Turn 1" });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done 1" },
    });
    const tk1 = orch.createBrowserTakeover({
      sessionId: s1.id,
      nodeId: "node-1",
      profileId: "default",
      origin: "bot_request",
      reason: "Login needed at turn 1",
    });
    expect(tk1.turnIndex).toBe(1);

    // Roll back to turn 1: turn_index === 1 is NOT > 1, so row stays waiting_human, but generation bumps 1 -> 2
    orch.prepareRollback({ sessionId: s1.id, targetTurn: 1, supportsNativeRollback: false });
    expect(orch.getSession(s1.id)?.generation).toBe(2);
    expect(orch.getBrowserTakeover(tk1.id)?.status).toBe("waiting_human");

    const res1 = orch.resolveBrowserTakeover(tk1.id, {
      status: "completed",
      resolvedBy: "owner:web",
    });
    expect(res1.shouldResume).toBe(false);
    expect(res1.supersededReason).toBe("generation_advanced");
    expect(res1.takeover.status).toBe("superseded");
    expect(orch.peekUndispatchedTakeoverResumes(s1.id)).toEqual([]);
    expect(orch.listSessionEvents(s1.id).filter((e) => e.kind === "browser_takeover_res")).toHaveLength(0);

    // Case 2: Session closed directly before resolve
    const s2 = orch.createSession({ botId: bot.id });
    const tk2 = orch.createBrowserTakeover({
      sessionId: s2.id,
      nodeId: "node-1",
      profileId: "default",
      origin: "bot_request",
      reason: "Login needed",
    });
    db.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(s2.id);

    // Creating a new takeover on closed session throws SESSION_CLOSED
    let closedErrCode = "";
    try {
      orch.createBrowserTakeover({
        sessionId: s2.id,
        nodeId: "node-1",
        profileId: "default",
        origin: "bot_request",
        reason: "Should fail",
      });
    } catch (err) {
      closedErrCode = (err as GuardrailError).code;
    }
    expect(closedErrCode).toBe("SESSION_CLOSED");

    const res2 = orch.resolveBrowserTakeover(tk2.id, {
      status: "completed",
      resolvedBy: "owner:web",
    });
    expect(res2.shouldResume).toBe(false);
    expect(res2.supersededReason).toBe("session_closed");
    expect(res2.takeover.status).toBe("superseded");
    expect(orch.peekUndispatchedTakeoverResumes(s2.id)).toEqual([]);

    // Case 3: Missing session when resolving an orphaned takeover row
    const s3 = orch.createSession({ botId: bot.id });
    const tk3 = orch.createBrowserTakeover({
      sessionId: s3.id,
      nodeId: "node-1",
      profileId: "default",
      origin: "bot_request",
      reason: "Orphan check",
    });
    db.db.prepare("DELETE FROM session_events WHERE session_id = ?").run(s3.id);
    db.db.prepare("DELETE FROM sessions WHERE id = ?").run(s3.id);
    const res3 = orch.resolveBrowserTakeover(tk3.id, {
      status: "completed",
      resolvedBy: "owner:web",
    });
    expect(res3.shouldResume).toBe(false);
    expect(res3.supersededReason).toBe("session_not_found");
    expect(res3.takeover.status).toBe("superseded");

    db.close();
  });

  it("v0.7.3 [PR-2 Wave 2A]: lifecycle hooks (prepareRollback, cancelSessionTree, deleteSession, archive, expireStaleBrowserTakeovers) clean up open takeovers", () => {
    const { db, bus, orch, bot } = setupEngine();
    const durableEvents: Array<{ sessionId: string; kind: string; payload: unknown }> = [];
    bus.onDurable((evt) => {
      durableEvents.push({ sessionId: evt.sessionId, kind: evt.kind, payload: evt.payload });
    });

    // 1. prepareRollback supersedes open takeovers with turn_index > targetTurn AND turn_index IS NULL
    const sRb = orch.createSession({ botId: bot.id });
    const rbt1 = orch.submitTurn({ callerId: "test", requestId: "rb-1", sessionId: sRb.id, userPrompt: "T1" });
    orch.ingestTurnEvent({ sessionId: sRb.id, runId: rbt1.runId, generation: rbt1.generation, event: { type: "done", finalText: "A1" } });
    const tkAtT1 = orch.createBrowserTakeover({
      sessionId: sRb.id,
      nodeId: "node-1",
      profileId: "p1",
      origin: "bot_request",
      reason: "Turn 1 takeover",
    });
    const rbt2 = orch.submitTurn({ callerId: "test", requestId: "rb-2", sessionId: sRb.id, userPrompt: "T2" });
    orch.ingestTurnEvent({ sessionId: sRb.id, runId: rbt2.runId, generation: rbt2.generation, event: { type: "done", finalText: "A2" } });
    const tkAtT2 = orch.createBrowserTakeover({
      sessionId: sRb.id,
      nodeId: "node-1",
      profileId: "p1",
      origin: "bot_request",
      reason: "Turn 2 takeover",
    });
    const tkUnturned = orch.createBrowserTakeover({
      sessionId: sRb.id,
      nodeId: "node-1",
      profileId: "p1",
      origin: "human_interrupt",
      reason: "Unturned takeover",
    });
    db.db.prepare("UPDATE browser_takeovers SET turn_index = NULL WHERE id = ?").run(tkUnturned.id);

    orch.prepareRollback({ sessionId: sRb.id, targetTurn: 1, supportsNativeRollback: false });
    expect(orch.getBrowserTakeover(tkAtT2.id)?.status).toBe("superseded");
    expect(orch.getBrowserTakeover(tkUnturned.id)?.status).toBe("superseded");
    expect(orch.getBrowserTakeover(tkAtT1.id)?.status).toBe("waiting_human");

    // 2. cancelSessionTree cancels open takeovers across parent + child and appends browser_takeover_res
    const parentSess = orch.createSession({ botId: bot.id });
    const childSess = orch.createSession({ botId: bot.id, parentSessionId: parentSess.id });
    const tkParent = orch.createBrowserTakeover({
      sessionId: parentSess.id,
      nodeId: "node-1",
      profileId: "p-parent",
      origin: "bot_request",
      reason: "Parent SSO",
    });
    const tkChild = orch.createBrowserTakeover({
      sessionId: childSess.id,
      nodeId: "node-1",
      profileId: "p-child",
      origin: "human_interrupt",
      reason: "Child CAPTCHA",
    });
    orch.cancelSessionTree(parentSess.id, "stop_all");

    expect(orch.getBrowserTakeover(tkParent.id)?.status).toBe("cancelled");
    expect(orch.getBrowserTakeover(tkParent.id)?.resolvedBy).toBe("system:session_cancel");
    expect(orch.getBrowserTakeover(tkChild.id)?.status).toBe("cancelled");
    expect(orch.getBrowserTakeover(tkChild.id)?.resolvedBy).toBe("system:session_cancel");
    expect(orch.peekUndispatchedTakeoverResumes(parentSess.id)).toEqual([]);
    expect(orch.peekUndispatchedTakeoverResumes(childSess.id)).toEqual([]);
    expect(
      durableEvents.some(
        (e) =>
          e.sessionId === childSess.id &&
          e.kind === "browser_takeover_res" &&
          (e.payload as { takeoverId?: string; resolvedBy?: string }).takeoverId === tkChild.id &&
          (e.payload as { resolvedBy?: string }).resolvedBy === "system:session_cancel",
      ),
    ).toBe(true);

    // 3. deleteSession removes browser_takeovers for deleted session and descendants
    const delParent = orch.createSession({ botId: bot.id });
    const delChild = orch.createSession({ botId: bot.id, parentSessionId: delParent.id });
    const tkDelParent = orch.createBrowserTakeover({
      sessionId: delParent.id,
      nodeId: "node-1",
      profileId: "p-del",
      origin: "bot_request",
      reason: "To delete parent",
    });
    const tkDelChild = orch.createBrowserTakeover({
      sessionId: delChild.id,
      nodeId: "node-1",
      profileId: "p-del",
      origin: "bot_request",
      reason: "To delete child",
    });
    orch.deleteSession(delParent.id);
    expect(orch.getBrowserTakeover(tkDelParent.id)).toBeNull();
    expect(orch.getBrowserTakeover(tkDelChild.id)).toBeNull();
    expect(orch.hasOpenBrowserTakeover(delParent.id)).toBe(false);

    // 4. updateSession({ archived: true }) supersedes open takeovers
    const sArch = orch.createSession({ botId: bot.id });
    const tkArch = orch.createBrowserTakeover({
      sessionId: sArch.id,
      nodeId: "node-1",
      profileId: "p-arch",
      origin: "bot_request",
      reason: "Archived session takeover",
    });
    orch.updateSession(sArch.id, { archived: true });
    expect(orch.getBrowserTakeover(tkArch.id)?.status).toBe("superseded");
    expect(orch.hasOpenBrowserTakeover(sArch.id)).toBe(false);

    // 5. expireStaleBrowserTakeovers expires stale takeovers, emits durable events, and unpauses only when no other open takeover remains
    const sExpSingle = orch.createSession({ botId: bot.id });
    const tkExp1 = orch.createBrowserTakeover({
      sessionId: sExpSingle.id,
      nodeId: "node-1",
      profileId: "p-exp",
      origin: "bot_request",
      reason: "Expires soon",
      expiresInMs: 1_000,
    });
    expect(orch.transitionSessionToPausedIfTakeoverOpen(sExpSingle.id)).toBe(true);
    expect(orch.getSession(sExpSingle.id)?.status).toBe("paused");

    const sExpDual = orch.createSession({ botId: bot.id });
    const tkExp2a = orch.createBrowserTakeover({
      sessionId: sExpDual.id,
      nodeId: "node-1",
      profileId: "p-exp-a",
      origin: "bot_request",
      reason: "Expires soon",
      expiresInMs: 1_000,
    });
    const tkExp2b = orch.createBrowserTakeover({
      sessionId: sExpDual.id,
      nodeId: "node-1",
      profileId: "p-exp-b",
      origin: "bot_request",
      reason: "Still fresh",
      expiresInMs: 60_000,
    });
    expect(orch.transitionSessionToPausedIfTakeoverOpen(sExpDual.id)).toBe(true);

    const expired = orch.expireStaleBrowserTakeovers(tkExp1.createdAt + 5_000);
    expect(expired.map((r) => r.id)).toEqual([tkExp1.id, tkExp2a.id]);
    expect(orch.getBrowserTakeover(tkExp1.id)?.status).toBe("expired");
    expect(orch.getBrowserTakeover(tkExp2a.id)?.status).toBe("expired");
    expect(orch.getBrowserTakeover(tkExp2b.id)?.status).toBe("waiting_human");

    // sExpSingle had no remaining open takeovers -> transitions back to idle
    expect(orch.getSession(sExpSingle.id)?.status).toBe("idle");
    // sExpDual still has tkExp2b open -> stays paused
    expect(orch.getSession(sExpDual.id)?.status).toBe("paused");

    // Durable browser_takeover_res events emitted for expired takeovers
    const expEvts = orch.listSessionEvents(sExpSingle.id).filter((e) => e.kind === "browser_takeover_res");
    expect(expEvts).toHaveLength(1);
    expect(expEvts[0]?.payload).toMatchObject({
      takeoverId: tkExp1.id,
      status: "expired",
    });

    db.close();
  });

  it("v0.7.3 [PR-2 Wave 2A]: browser_profiles_meta upsert/get/list preserves checkUrl & loginUrlPattern when updating lastSsoStatus", () => {
    const { db, orch } = setupEngine();

    expect(orch.getBrowserProfileMeta("node-1", "work-sso")).toBeNull();
    expect(orch.listBrowserProfilesMeta()).toEqual([]);

    // 1. Seed checkUrl & loginUrlPattern
    const initial = orch.upsertBrowserProfileMeta("node-1", "work-sso", {
      checkUrl: "https://intra.example.com/dashboard",
      loginUrlPattern: "/sso/login",
    });
    expect(BrowserProfileMetaSchema.parse(initial)).toEqual(initial);
    expect(initial.checkUrl).toBe("https://intra.example.com/dashboard");
    expect(initial.loginUrlPattern).toBe("/sso/login");
    expect(initial.lastSsoStatus).toBeNull();

    // 2. Update lastSsoStatus only -> MUST preserve checkUrl & loginUrlPattern
    const probedAt = Date.now();
    const afterProbe = orch.upsertBrowserProfileMeta("node-1", "work-sso", {
      lastSsoStatus: "healthy",
      lastSsoUrl: "https://intra.example.com/dashboard",
      lastSsoDetail: "Authenticated as owner",
      lastCheckedAt: probedAt,
    });
    expect(BrowserProfileMetaSchema.parse(afterProbe)).toEqual(afterProbe);
    expect(afterProbe.checkUrl).toBe("https://intra.example.com/dashboard");
    expect(afterProbe.loginUrlPattern).toBe("/sso/login");
    expect(afterProbe.lastSsoStatus).toBe("healthy");
    expect(afterProbe.lastSsoUrl).toBe("https://intra.example.com/dashboard");
    expect(afterProbe.lastSsoDetail).toBe("Authenticated as owner");
    expect(afterProbe.lastCheckedAt).toBe(probedAt);

    // 3. Explicit null clears a field without clobbering other fields
    const afterClearPattern = orch.upsertBrowserProfileMeta("node-1", "work-sso", {
      loginUrlPattern: null,
    });
    expect(afterClearPattern.checkUrl).toBe("https://intra.example.com/dashboard");
    expect(afterClearPattern.loginUrlPattern).toBeNull();
    expect(afterClearPattern.lastSsoStatus).toBe("healthy");

    // 4. Multi-node listing & filtering
    orch.upsertBrowserProfileMeta("node-1", "alpha", { lastSsoStatus: "expired" });
    orch.upsertBrowserProfileMeta("node-2", "home-default", { lastSsoStatus: "error" });
    expect(orch.listBrowserProfilesMeta("node-1").map((m) => m.profileId)).toEqual(["alpha", "work-sso"]);
    expect(orch.listBrowserProfilesMeta("node-2").map((m) => m.profileId)).toEqual(["home-default"]);
    expect(orch.listBrowserProfilesMeta().map((m) => `${m.nodeId}:${m.profileId}`)).toEqual([
      "node-1:alpha",
      "node-1:work-sso",
      "node-2:home-default",
    ]);

    db.close();
  });

  it("v0.8.0 Wave 1: migrates DB v12 -> v13 idempotently, supports atomic one-shot wakeups, decision_requests lifecycle, and frozen session effectiveToolGroups", () => {
    const dbPath = join(tmpdir(), `nous-v13-mig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`);
    tempDirs.push(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);

    // Seed a legacy v12 SQLite DB lacking cron_jobs one-shot columns, decision_requests, and sessions.effective_tool_groups_json
    const raw = new DatabaseSync(dbPath);
    const now = Date.now();
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '12');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offline', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL,
        cpu_load_pct REAL, memory_used_mb REAL, agent_version TEXT, offline_dismissed_at INTEGER, meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, node_id TEXT NOT NULL, parent_session_id TEXT,
        root_session_id TEXT NOT NULL, edge_kind TEXT NOT NULL DEFAULT 'root', logical_lane_id TEXT,
        delegation_depth INTEGER NOT NULL DEFAULT 0, entity_key TEXT, title TEXT, source TEXT,
        project_id TEXT, workstream_id TEXT, stage_tag TEXT, context_mode TEXT NOT NULL DEFAULT 'standard',
        worktree_id TEXT, worktree_path TEXT, branch_name TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT 'medium', context_window_tokens INTEGER NOT NULL DEFAULT 200000,
        last_turn_input_tokens INTEGER NOT NULL DEFAULT 0, last_turn_context_tokens INTEGER,
        peak_context_tokens INTEGER NOT NULL DEFAULT 0, native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle', turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT, rolled_over_to TEXT,
        latest_plan_json TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE cron_jobs (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cron_expression TEXT NOT NULL, timezone TEXT,
        kind TEXT NOT NULL, bot_id TEXT, session_id TEXT, cwd TEXT, prompt TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, last_run_at INTEGER, created_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n1', 'Node1', 'linux', 'x64', 'pk', 'online', ?)")
      .run(now);
    raw
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b1', 'Bot1', 'n1', 'codex-acp', 'gpt-5-codex', '/tmp', ?)")
      .run(now);
    raw
      .prepare("INSERT INTO sessions (id, bot_id, node_id, root_session_id, logical_lane_id, provider, model, created_at, updated_at) VALUES ('s_legacy', 'b1', 'n1', 's_legacy', 's_legacy', 'codex-acp', 'gpt-5-codex', ?, ?)")
      .run(now, now);
    raw
      .prepare("INSERT INTO cron_jobs (id, name, cron_expression, kind, bot_id, prompt, enabled, created_at) VALUES ('c_legacy', 'Daily', '0 9 * * *', 'turn', 'b1', 'Hi', 1, ?)")
      .run(now);
    raw.close();

    // Upgrade v12 -> v13
    const migrated = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(13);
    const meta = migrated.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    const orch = new CoreOrchestrator(migrated, new CoreEventBus());
    // Legacy session has null effectiveToolGroups (graceful fallback)
    expect(orch.getSession("s_legacy")?.effectiveToolGroups).toBeNull();
    // Legacy recurring cron preserves scheduleMode='recurring'
    expect(orch.getCronJob("c_legacy")?.scheduleMode).toBe("recurring");

    // New session enables all 10 standard MCP groups by default (including 'computer') without 'lifecycle'
    const fresh = orch.createSession({ botId: "b1" });
    expect(fresh.effectiveToolGroups).toBeTruthy();
    expect(fresh.effectiveToolGroups).toContain("computer");
    expect(fresh.effectiveToolGroups).toContain("scheduling");
    expect(fresh.effectiveToolGroups).toContain("decisions");
    expect(fresh.effectiveToolGroups).not.toContain("lifecycle");

    // Atomic one-shot claim fires strictly once
    const runAt = Date.now() + 30_000;
    const wkp = orch.createCronJob({
      name: "Once",
      scheduleMode: "once",
      runAt,
      kind: "turn",
      botId: "b1",
      sessionId: fresh.id,
      prompt: "Check result",
    });
    expect(orch.claimOneShotCronJob(wkp.id, runAt - 1)).toBe(false);
    expect(orch.claimOneShotCronJob(wkp.id, runAt)).toBe(true);
    expect(orch.claimOneShotCronJob(wkp.id, runAt + 5_000)).toBe(false);
    expect(orch.getCronJob(wkp.id)?.enabled).toBe(false);
    expect(orch.getCronJob(wkp.id)?.firedAt).toBe(runAt);

    // Direct owner reply auto-supersedes pending decision on that session
    const dec = orch.createDecisionRequest({
      sessionId: fresh.id,
      title: "Pick path",
      question: "Option A or B?",
      options: [{ label: "A" }, { label: "B" }],
    });
    expect(orch.hasPendingDecision(fresh.id)).toBe(true);
    orch.submitTurn({
      callerId: "web",
      requestId: "direct-reply-supersede",
      sessionId: fresh.id,
      cwd: "/tmp",
      userPrompt: "Let's just do option C instead",
    });
    expect(orch.getDecisionRequest(dec.id)?.status).toBe("superseded");
    expect(orch.hasPendingDecision(fresh.id)).toBe(false);

    // Reopen DB to verify v13 migration idempotency
    migrated.close();
    const reopened = new CoreDatabase(dbPath);
    const orch2 = new CoreOrchestrator(reopened, new CoreEventBus());
    expect(orch2.getDecisionRequest(dec.id)?.status).toBe("superseded");
    expect(orch2.getSession(fresh.id)?.effectiveToolGroups).toEqual(fresh.effectiveToolGroups);
    reopened.close();
  }, 20_000);

  it("v0.8.0 Wave 2 [DB v14]: migrates pending_lifecycle_reports, enforces atomic consumption, and isolates opt-in lifecycle toolGroup", () => {
    const dbPath = join(tmpdir(), `nous-v14-lifecycle-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
    tempDirs.push(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);
    const now = Date.now();

    // Seed a v13 schema database WITHOUT pending_lifecycle_reports
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '13');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offline', capabilities TEXT NOT NULL DEFAULT '{}',
        allowed_roots TEXT NOT NULL DEFAULT '[]', last_heartbeat INTEGER NOT NULL,
        cpu_load_pct REAL, memory_used_mb REAL, agent_version TEXT, offline_dismissed_at INTEGER,
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL,
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare("INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES ('n1', 'Node1', 'linux', 'x64', 'pk', 'online', ?)")
      .run(now);
    raw
      .prepare("INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES ('b_default', 'DefaultBot', 'n1', 'codex-acp', 'gpt-5', '/tmp', ?)")
      .run(now);
    raw.close();

    // Upgrade v13 -> v14
    const migrated = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(14);
    const meta = migrated.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    const orch = new CoreOrchestrator(migrated, new CoreEventBus());

    // 1. Default bot session does NOT include opt-in `lifecycle` group
    const defaultSess = orch.createSession({ botId: "b_default" });
    expect(defaultSess.effectiveToolGroups).not.toContain("lifecycle");

    // Explicit opt-in maintenance bot DOES include `lifecycle`
    const maintBot = orch.createBot({
      id: "b_maint",
      name: "MaintenanceBot",
      defaultNodeId: "n1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: "/tmp",
      toolGroups: ["core", "lifecycle"],
    });
    const maintSess = orch.createSession({ botId: maintBot.id });
    expect(maintSess.effectiveToolGroups).toContain("core");
    expect(maintSess.effectiveToolGroups).toContain("lifecycle");
    expect(maintBot.allowLifecycleTools).toBe(true);

    // 2. pending_lifecycle_reports CRUD + atomic consumption
    const created = orch.createPendingLifecycleReport({
      action: "upgrade",
      profile: "work",
      sourceKind: "release",
      fromVersion: "0.7.5",
      targetRef: "v0.8.0",
      originSessionId: maintSess.id,
      originBotId: maintBot.id,
      logPath: "/var/log/nous-lifecycle.log",
    });
    expect(created.id.startsWith("lcr_")).toBe(true);
    expect(created.status).toBe("pending");
    expect(created.consumedAt).toBeNull();

    // Unreconciled pending report cannot be claimed without reconcileStatus
    expect(orch.claimLifecycleReportForConsumption(created.id)).toBeNull();

    // Update to terminal status ('succeeded') then claim atomically -> exact once!
    const updated = orch.updatePendingLifecycleReport(created.id, {
      status: "succeeded",
      summaryMd: "Upgrade verified 0.7.5 -> 0.8.0",
    });
    expect(updated?.status).toBe("succeeded");
    expect(updated?.completedAt).not.toBeNull();

    const claimed1 = orch.claimLifecycleReportForConsumption(created.id, { now: now + 5_000 });
    expect(claimed1).not.toBeNull();
    expect(claimed1?.status).toBe("succeeded");
    expect(claimed1?.consumedAt).toBe(now + 5_000);

    // Second claim attempt MUST return null (exact-once consumption!)
    expect(orch.claimLifecycleReportForConsumption(created.id, { now: now + 6_000 })).toBeNull();
    expect(orch.listUnconsumedLifecycleReports()).toHaveLength(0);

    // 3. Reconciling an in-flight pending report atomically sets status + consumed_at
    const pending2 = orch.createPendingLifecycleReport({
      action: "restart",
      profile: "work",
      sourceKind: "restart_only",
      fromVersion: "0.7.5",
      targetRef: "0.7.5",
      originSessionId: maintSess.id,
    });
    const reconciled = orch.claimLifecycleReportForConsumption(pending2.id, {
      now: now + 10_000,
      reconcileStatus: "rolled_back",
      summaryMd: "Health check failed; rolled back to 0.7.5",
    });
    expect(reconciled?.status).toBe("rolled_back");
    expect(reconciled?.consumedAt).toBe(now + 10_000);
    expect(orch.claimLifecycleReportForConsumption(pending2.id, { reconcileStatus: "succeeded" })).toBeNull();

    migrated.close();
  }, 20_000);

  it("scales rollover step thresholds for 1M-context models, preserves 200k step limits, and guards legacy cumulative cached usage", () => {
    // Pure threshold helper checks (standard < 500k vs long-context >= 500k + custom overrides)
    expect(resolveRolloverStepThresholds(200_000)).toEqual({ softWarnSteps: 180, hardRolloverSteps: 250 });
    expect(resolveRolloverStepThresholds(499_999)).toEqual({ softWarnSteps: 180, hardRolloverSteps: 250 });
    expect(resolveRolloverStepThresholds(500_000)).toEqual({ softWarnSteps: 450, hardRolloverSteps: 600 });
    expect(resolveRolloverStepThresholds(1_000_000)).toEqual({ softWarnSteps: 450, hardRolloverSteps: 600 });
    expect(
      resolveRolloverStepThresholds(1_000_000, {
        longContextSoftWarnSteps: 700,
        longContextHardRolloverSteps: 520,
      }),
    ).toEqual({ softWarnSteps: 520, hardRolloverSteps: 520 });

    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    // 1. 1M-window session (gemini-4-neon -> 1_000_000) at stepCount=300, peakContextTokens=120_000 -> level "ok"
    const gemSess = orch.createSession({
      botId: bot.id,
      provider: "agy-acp",
      model: "gemini-4-neon",
      title: "Long-context 1M session",
    });
    expect(gemSess.contextWindowTokens).toBe(1_000_000);

    db.db
      .prepare("UPDATE sessions SET step_count = ?, peak_context_tokens = ?, last_turn_context_tokens = ? WHERE id = ?")
      .run(300, 120_000, 120_000, gemSess.id);
    const assess300 = orch.assessRollover(gemSess.id);
    expect(assess300.level).toBe("ok");
    expect(assess300.stepCount).toBe(300);
    expect(assess300.windowRatio).toBeCloseTo(0.12, 4);

    // 1M-window soft_warn at 450 steps, still soft_warn at 599, hard_rollover at 600
    db.db.prepare("UPDATE sessions SET step_count = ? WHERE id = ?").run(450, gemSess.id);
    const assess450 = orch.assessRollover(gemSess.id);
    expect(assess450.level).toBe("soft_warn");
    expect(assess450.reason).toContain("450");

    db.db.prepare("UPDATE sessions SET step_count = ? WHERE id = ?").run(599, gemSess.id);
    expect(orch.assessRollover(gemSess.id).level).toBe("soft_warn");

    db.db.prepare("UPDATE sessions SET step_count = ? WHERE id = ?").run(600, gemSess.id);
    const assess600 = orch.assessRollover(gemSess.id);
    expect(assess600.level).toBe("hard_rollover");
    expect(assess600.reason).toContain("600");

    // 1M-window primary context-pressure trigger still hard-rolls at peakContextTokens=820_000 (82% >= 80%) even with low steps
    db.db
      .prepare("UPDATE sessions SET step_count = ?, peak_context_tokens = ?, last_turn_context_tokens = ? WHERE id = ?")
      .run(40, 820_000, 820_000, gemSess.id);
    const assess820k = orch.assessRollover(gemSess.id);
    expect(assess820k.level).toBe("hard_rollover");
    expect(assess820k.windowRatio).toBeCloseTo(0.82, 4);
    expect(assess820k.reason).toContain("82.0%");

    // 2. Standard 200k-window session still warns at 180 and hard-rolls at 250 steps
    const stdSess = orch.createSession({
      botId: bot.id,
      provider: "claude-acp",
      model: "claude-sonnet-4-6",
      title: "Standard 200k session",
    });
    expect(stdSess.contextWindowTokens).toBe(200_000);

    db.db
      .prepare("UPDATE sessions SET step_count = ?, peak_context_tokens = ? WHERE id = ?")
      .run(179, 50_000, stdSess.id);
    expect(orch.assessRollover(stdSess.id).level).toBe("ok");

    db.db.prepare("UPDATE sessions SET step_count = ? WHERE id = ?").run(180, stdSess.id);
    const stdWarn = orch.assessRollover(stdSess.id);
    expect(stdWarn.level).toBe("soft_warn");
    expect(stdWarn.reason).toContain("180");

    db.db.prepare("UPDATE sessions SET step_count = ? WHERE id = ?").run(250, stdSess.id);
    const stdHard = orch.assessRollover(stdSess.id);
    expect(stdHard.level).toBe("hard_rollover");
    expect(stdHard.reason).toContain("250");

    // 3. Legacy usage event fallback with huge cumulative multi-step cached inputTokens NEVER divides gross input by effectiveWindow
    const legacySess = orch.createSession({
      botId: bot.id,
      provider: "gemini-acp",
      model: "gemini-4-neon",
      title: "Legacy cached usage session",
    });
    const legacyTurn = orch.submitTurn({
      callerId: "test",
      requestId: "legacy-usage-1",
      sessionId: legacySess.id,
      userPrompt: "Run 40 tool steps with 95% prompt cache hits",
    });
    // Simulate a legacy pre-v8 usage event without peakContextTokens + NULL last_turn_context_tokens + gross 6M input (5.88M cached)
    db.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
         VALUES (?, ?, ?, ?, 'usage', ?, 0, ?)`,
      )
      .run(
        "evt_legacy_usage_1",
        legacySess.id,
        legacyTurn.turnIndex,
        legacyTurn.generation,
        JSON.stringify({ inputTokens: 6_000_000, cachedTokens: 5_880_000, outputTokens: 15_000 }),
        Date.now(),
      );
    db.db
      .prepare(
        "UPDATE sessions SET peak_context_tokens = 0, last_turn_context_tokens = NULL, last_turn_input_tokens = 6000000, step_count = 300 WHERE id = ?",
      )
      .run(legacySess.id);
    const legacyAssess = orch.assessRollover(legacySess.id);
    expect(legacyAssess.level).toBe("ok");
    expect(legacyAssess.windowRatio).toBeCloseTo(135_000 / 1_000_000, 4);

    // 4. Custom rolloverStepLimits override via CoreOrchestratorOptions
    const customOrch = new CoreOrchestrator(db, new CoreEventBus(), {
      rolloverStepLimits: {
        longContextSoftWarnSteps: 310,
        longContextHardRolloverSteps: 350,
      },
    });
    db.db
      .prepare(
        "UPDATE sessions SET step_count = 350, last_turn_context_tokens = 120000, peak_context_tokens = 120000 WHERE id = ?",
      )
      .run(gemSess.id);
    const customAssess = customOrch.assessRollover(gemSess.id);
    expect(customAssess.level).toBe("hard_rollover");
    expect(customAssess.reason).toContain("350");

    db.close();
  });

  it("raises default continuityBrief to 4500 chars, eliminates Prior Brief nesting across 3-gen chained rollovers, and preserves long conclusions with head+tail clipping", () => {
    expect(DEFAULT_CONTINUITY_BRIEF_MAX_CHARS).toBe(4_500);
    expect(resolveContinuityBriefMaxChars(undefined)).toBe(4_500);
    expect(resolveContinuityBriefMaxChars(100)).toBe(MIN_CONTINUITY_BRIEF_MAX_CHARS);
    expect(resolveContinuityBriefMaxChars(50_000)).toBe(MAX_CONTINUITY_BRIEF_MAX_CHARS);
    expect(resolveContinuityBriefMaxChars(2_400)).toBe(2_400);

    // Direct stripPriorBriefMarkers unit checks
    expect(
      stripPriorBriefMarkers(
        "Prior Brief:\nPrior Brief:\n- Prior Brief: **Prior Brief:** Keep real task\nPrior Brief: **Important** detail\n- 承接目标: Prior Brief: Finish migration",
      ),
    ).toBe("- Keep real task\n**Important** detail\n- 承接目标: Finish migration");

    const { db, orch, bot } = setupEngine();
    orch.updateBot(bot.id, { tokenBudgetPerRoot: 0 });

    // Seed Gen 1 with legacy nested "Prior Brief:" lines to ensure chained rollovers strip & never accumulate them
    const gen1 = orch.createSession({
      botId: bot.id,
      provider: "gemini-acp",
      model: "gemini-4-neon",
      title: "3-Gen Rollover Continuity",
      contextWindowTokens: 1_000_000,
    });
    db.db
      .prepare("UPDATE sessions SET continuity_brief = ? WHERE id = ?")
      .run("Prior Brief:\nPrior Brief:\nLegacy summary for ISSUE-512 on packages/core-engine/src/database.ts", gen1.id);

    const makeLongConclusion = (genLabel: string, filePath: string, tailMarker: string): string =>
      [
        `[${genLabel}-START] Audited ${filePath} for PR #309 and commit 731fd4f.`,
        "Detailed findings: ".concat(
          Array.from({ length: 18 }, (_, i) => `Module check #${i + 1} verified cache-safe occupancy and state transition invariants cleanly.`).join(" "),
        ),
        `[${genLabel}-TAIL] ${tailMarker}`,
      ].join("\n");

    const gen1Conclusion = makeLongConclusion(
      "GEN1",
      "packages/core-engine/src/orchestrator.ts",
      "Gen1 verdict: 1M threshold scaling verified with zero regressions.",
    );
    expect(gen1Conclusion.length).toBeGreaterThan(1_200);

    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "chain-g1-t1",
      sessionId: gen1.id,
      userPrompt: "Harden rollover thresholds in packages/core-engine/src/orchestrator.ts for PR #309",
    });
    orch.ingestTurnEvent({
      sessionId: gen1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        entries: [
          { content: "Scale 1M step thresholds", status: "completed", priority: "high" },
          { content: "Raise continuityBrief default to 4500 chars", status: "in_progress", priority: "high" },
          { content: "Verify 3-generation rollover chain tests", status: "pending", priority: "medium" },
        ],
        source: "acp",
      },
    });
    orch.ingestTurnEvent({
      sessionId: gen1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 1_000_000, cachedTokens: 200_000, outputTokens: 10_000, peakContextTokens: 830_000 },
    });
    orch.ingestTurnEvent({
      sessionId: gen1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: gen1Conclusion },
    });

    // Rollover 1: Gen 1 -> Gen 2
    const r1 = orch.submitTurn({
      callerId: "test",
      requestId: "chain-g2-t1",
      sessionId: gen1.id,
      userPrompt: "Proceed with continuity brief upgrade in packages/core-engine/src/continuity.ts",
    });
    expect(r1.rolledOverFrom).toBe(gen1.id);
    const gen2Brief = r1.continuityBrief ?? "";
    expect(gen2Brief.length).toBeLessThanOrEqual(4_500);
    expect(gen2Brief).not.toMatch(/Prior Brief:/i);
    expect(gen2Brief).toContain("[GEN1-START]");
    expect(gen2Brief).toContain("[GEN1-TAIL] Gen1 verdict:");
    expect(gen2Brief).toContain("packages/core-engine/src/orchestrator.ts");
    expect(gen2Brief).toContain("Unfinished Plan Steps:");
    expect(gen2Brief).toContain("Raise continuityBrief default to 4500 chars");

    const gen2Conclusion = makeLongConclusion(
      "GEN2",
      "packages/core-engine/src/continuity.ts",
      "Gen2 verdict: 4500-char budget & Prior Brief deduplication implemented.",
    );
    expect(gen2Conclusion.length).toBeGreaterThan(1_200);
    orch.ingestTurnEvent({
      sessionId: r1.sessionId,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "usage", inputTokens: 1_100_000, cachedTokens: 300_000, outputTokens: 12_000, peakContextTokens: 840_000 },
    });
    orch.ingestTurnEvent({
      sessionId: r1.sessionId,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "done", finalText: gen2Conclusion },
    });

    // Rollover 2: Gen 2 -> Gen 3
    const r2 = orch.submitTurn({
      callerId: "test",
      requestId: "chain-g3-t1",
      sessionId: r1.sessionId,
      userPrompt: "Finalize verification in packages/core-engine/src/core-engine.test.ts",
    });
    expect(r2.rolledOverFrom).toBe(r1.sessionId);
    const gen3Brief = r2.continuityBrief ?? "";
    expect(gen3Brief.length).toBeLessThanOrEqual(4_500);
    expect(gen3Brief).not.toMatch(/Prior Brief:/i);
    expect(gen3Brief).toContain("[GEN2-START]");
    expect(gen3Brief).toContain("[GEN2-TAIL] Gen2 verdict:");
    expect(gen3Brief).toContain("packages/core-engine/src/continuity.ts");
    expect(gen3Brief).toContain("Verify 3-generation rollover chain tests");

    const gen3Conclusion = makeLongConclusion(
      "GEN3",
      "packages/core-engine/src/core-engine.test.ts",
      "Gen3 verdict: Full 3-generation continuity handoff verified cleanly.",
    );
    expect(gen3Conclusion.length).toBeGreaterThan(1_200);
    orch.ingestTurnEvent({
      sessionId: r2.sessionId,
      runId: r2.runId,
      generation: r2.generation,
      event: { type: "usage", inputTokens: 1_200_000, cachedTokens: 350_000, outputTokens: 14_000, peakContextTokens: 860_000 },
    });
    orch.ingestTurnEvent({
      sessionId: r2.sessionId,
      runId: r2.runId,
      generation: r2.generation,
      event: { type: "done", finalText: gen3Conclusion },
    });

    // Rollover 3: Gen 3 -> Gen 4
    const r3 = orch.submitTurn({
      callerId: "test",
      requestId: "chain-g4-t1",
      sessionId: r2.sessionId,
      userPrompt: "Produce final rollout summary",
    });
    expect(r3.rolledOverFrom).toBe(r2.sessionId);
    const gen4Brief = r3.continuityBrief ?? "";
    expect(gen4Brief.length).toBeGreaterThan(1_500); // proves 4500-char default preserves rich >1500-char brief instead of truncating at 1500
    expect(gen4Brief.length).toBeLessThanOrEqual(4_500);
    expect(gen4Brief).not.toMatch(/Prior Brief:/i);
    expect(gen4Brief).not.toContain("- 承接目标: - 承接目标:");
    expect(gen4Brief).toContain("## 当前目标");
    expect(gen4Brief).toContain("## 已完成改动与产物");
    expect(gen4Brief).toContain("## 阻塞与未决风险");
    expect(gen4Brief).toContain("## 下一步动作");
    expect(gen4Brief).toContain("[GEN3-START]");
    expect(gen4Brief).toContain("[GEN3-TAIL] Gen3 verdict: Full 3-generation continuity handoff verified cleanly.");
    expect(gen4Brief).toContain("packages/core-engine/src/core-engine.test.ts");
    expect(gen4Brief).toContain("PR #309");
    expect(gen4Brief).toContain("commit 731fd4f");
    expect(gen4Brief).toContain("Unfinished Plan Steps:");
    expect(gen4Brief).toContain("Verify 3-generation rollover chain tests");

    // Huge single assistant reply (>5000 chars) preserves BOTH head and tail cleanly within 4500 chars
    const hugeReply = [
      "HEAD_FINDING: Root cause isolated in packages/core-engine/src/orchestrator.ts for PR #777.",
      ...Array.from({ length: 70 }, (_, idx) => `Intermediate analysis detail line #${idx + 1}: verified token accounting, prompt cache ratios, and state invariants.`),
      "TAIL_VERDICT: All regression suites passed and ready for handoff.",
    ].join("\n");
    expect(hugeReply.length).toBeGreaterThan(5_000);

    const hugeBrief = buildDeterministicContinuityBrief({
      title: "Huge Reply Preservation",
      existingBrief: "Prior Brief:\nPrior Brief:\nLegacy context for ISSUE-888",
      latestPlan: {
        entries: [{ content: "Deploy verified fix", status: "pending", priority: "high" }],
        source: "acp",
        turnIndex: 1,
        updatedAt: Date.now(),
      },
      events: [
        { turnIndex: 1, kind: "user_msg", payload: { text: "Analyze huge trace and summarize verdict" } },
        { turnIndex: 1, kind: "assistant_final", payload: { finalText: hugeReply } },
      ],
    });
    expect(hugeBrief.length).toBeLessThanOrEqual(4_500);
    expect(hugeBrief.length).toBeGreaterThan(2_000);
    expect(hugeBrief).not.toMatch(/Prior Brief:/i);
    expect(hugeBrief).toContain("HEAD_FINDING: Root cause isolated");
    expect(hugeBrief).toContain("… [truncated] …");
    expect(hugeBrief).toContain("TAIL_VERDICT: All regression suites passed and ready for handoff.");
    expect(hugeBrief).toContain("packages/core-engine/src/orchestrator.ts");
    expect(hugeBrief).toContain("PR #777");
    expect(hugeBrief).toContain("Deploy verified fix");

    // Empty-turn chained rollovers never duplicate `Prior Brief:` or nest `- 承接目标:`
    const carriedGen2 = buildDeterministicContinuityBrief({
      title: "Chained Goal",
      existingBrief: "Prior Brief:\nPrior Brief:\n## 当前目标\n- 会话主题: Chained Goal\n- 最新需求 (T1): Keep original goal clean\n\n## 已完成改动与产物\n- T1 结论: Completed phase 1\n",
      events: [],
    });
    const carriedGen3 = buildDeterministicContinuityBrief({
      title: "Chained Goal",
      existingBrief: carriedGen2,
      events: [],
    });
    expect(carriedGen3).not.toMatch(/Prior Brief:/i);
    expect(carriedGen3).not.toContain("- 承接目标: - 承接目标:");
    expect(carriedGen3.match(/- 会话主题: Chained Goal/g)?.length).toBe(1);
    expect(carriedGen3).toContain("Keep original goal clean");
    expect(carriedGen3).toContain("Completed phase 1");

    db.close();
  });

  it("honors custom continuityBriefMaxChars across deterministic, async, and precomputed rollover paths with 100% secret redaction", async () => {
    const db = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const ghSecret = ["ghp", "CustomMaxCharsSecret1234567890"].join("_");
    const bearerSecret = ["eyJhbGciOiJIUzI1NiJ9", "customBudgetSecretPayload"].join(".");
    const customSecret = "SYNTHETIC_CUSTOM_SECRET_TOKEN_777";

    const orch = new CoreOrchestrator(db, bus, {
      continuityBriefMaxChars: 1_100,
      redactSecrets: (text) => text.replaceAll(customSecret, "[REDACTED_CUSTOM]"),
    });
    orch.upsertNode({
      id: "node-budget",
      name: "Budget Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["gemini-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot = orch.createBot({
      id: "bot-budget",
      name: "budget-bot",
      defaultNodeId: "node-budget",
      defaultProvider: "gemini-acp",
      defaultModel: "gemini-4-neon",
      homeDir: "/tmp",
      tokenBudgetPerRoot: 0,
    });

    const sess = orch.createSession({
      botId: bot.id,
      title: "Custom Budget & Redaction",
      contextWindowTokens: 100_000,
    });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "cb-1",
      sessionId: sess.id,
      userPrompt: `Verify packages/core-engine/src/continuity.ts with Authorization: Bearer ${bearerSecret}`,
    });
    const verboseReply = [
      `Opening summary with token=${ghSecret} and custom=${customSecret} in packages/core-engine/src/orchestrator.ts.`,
      ...Array.from({ length: 30 }, (_, i) => `Detailed observation #${i + 1}: checking deterministic budget compliance and secret stripping.`),
      "Closing verdict: redaction verified.",
    ].join("\n");
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "usage", inputTokens: 100_000, cachedTokens: 10_000, outputTokens: 2_000, peakContextTokens: 86_000 },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: verboseReply },
    });

    // 1. Deterministic rollover honors continuityBriefMaxChars=1100 and strips every secret
    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "cb-2",
      sessionId: sess.id,
      userPrompt: "Continue after capped rollover",
    });
    expect(t2.rolledOverFrom).toBe(sess.id);
    const brief1 = t2.continuityBrief ?? "";
    expect(brief1.length).toBeLessThanOrEqual(1_100);
    expect(brief1).toContain("## 当前目标");
    expect(brief1).toContain("## 已完成改动与产物");
    expect(brief1).toContain("## 阻塞与未决风险");
    expect(brief1).toContain("## 下一步动作");
    expect(brief1).toContain("[REDACTED_SECRET]");
    expect(brief1).toContain("[REDACTED_CUSTOM]");
    for (const s of [ghSecret, bearerSecret, customSecret]) {
      expect(brief1).not.toContain(s);
    }

    // 2. Precomputed brief & prepareContinuityBrief also honor continuityBriefMaxChars, strip Prior Brief:, and redact secrets
    const prepared = await orch.prepareContinuityBrief(sess.id, { reason: "manual_check" });
    expect(prepared.length).toBeLessThanOrEqual(1_100);
    for (const s of [ghSecret, bearerSecret, customSecret]) {
      expect(prepared).not.toContain(s);
    }

    orch.ingestTurnEvent({
      sessionId: t2.sessionId,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "usage", inputTokens: 100_000, cachedTokens: 10_000, outputTokens: 2_000, peakContextTokens: 88_000 },
    });
    orch.ingestTurnEvent({
      sessionId: t2.sessionId,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Done turn 2" },
    });

    const oversizedPrecomputed = `Prior Brief:\nPrior Brief:\n## 当前目标\n- Token ${ghSecret} ${customSecret}\n` + "x".repeat(3_000);
    const t3 = orch.submitTurn({
      callerId: "test",
      requestId: "cb-3",
      sessionId: t2.sessionId,
      userPrompt: "Proceed with precomputed brief",
      precomputedContinuityBrief: oversizedPrecomputed,
    });
    expect(t3.rolledOverFrom).toBe(t2.sessionId);
    const brief2 = t3.continuityBrief ?? "";
    expect(brief2.length).toBeLessThanOrEqual(1_100);
    expect(brief2).not.toMatch(/Prior Brief:/i);
    expect(brief2).toContain("[REDACTED_SECRET]");
    expect(brief2).toContain("[REDACTED_CUSTOM]");
    for (const s of [ghSecret, customSecret]) {
      expect(brief2).not.toContain(s);
    }

    // 3. Larger custom budget (e.g. 6500 chars) allows briefs > 4500 chars when content is rich
    let observedCtxMaxChars: number | undefined;
    const largeBrief = await resolveContinuityBrief(
      {
        sessionId: "sess_large_budget",
        maxChars: 6_500,
        events: [{ turnIndex: 1, kind: "user_msg", payload: { text: "Keep rich report" } }],
      },
      async (ctx) => {
        observedCtxMaxChars = ctx.maxChars;
        return `Prior Brief:\n## 当前目标\n- Rich handoff ${ghSecret}\n` + "a".repeat(5_500);
      },
    );
    expect(observedCtxMaxChars).toBe(6_500);
    expect(largeBrief.length).toBeGreaterThan(4_500);
    expect(largeBrief.length).toBeLessThanOrEqual(6_500);
    expect(largeBrief).not.toMatch(/Prior Brief:/i);
    expect(largeBrief).not.toContain(ghSecret);
    expect(largeBrief).toContain("[REDACTED_SECRET]");

    db.close();
  });

  it("persists redacted partialText on terminal error events while preserving failed job and idle session semantics", () => {
    const db = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const customSecret = "SYNTHETIC_CUSTOM_TOKEN_987654";
    const ghSecret = ["ghp", "SyntheticPartialErr1234567890"].join("_");
    const orch = new CoreOrchestrator(db, bus, {
      redactSecrets: (text) => text.replaceAll(customSecret, "[REDACTED_CUSTOM]"),
    });
    orch.upsertNode({
      id: "node-err-partial",
      name: "Err Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["agy-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot = orch.createBot({
      id: "bot-err-partial",
      name: "Err Bot",
      defaultNodeId: "node-err-partial",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      defaultEffort: "medium",
      homeDir: "/tmp/nous-err-partial",
      permissionPolicy: "L1",
    });
    const sess = orch.createSession({ botId: bot.id, title: "Partial Text On Error" });

    // Turn 1: error WITH partialText containing secrets
    const t1 = orch.submitTurn({
      callerId: "owner",
      requestId: "err-partial-1",
      sessionId: sess.id,
      userPrompt: "Analyze logs",
    });
    const r1 = orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "error",
        code: "ACP_TURN_FAILED",
        message: "ACP turn inactivity timeout (300000ms)",
        retryable: true,
        partialText: `Partial summary before timeout.\nSecret A: ${ghSecret}\nSecret B: ${customSecret}`,
      },
    });
    expect(r1.accepted).toBe(true);

    const updatedSess1 = orch.getSession(sess.id);
    expect(updatedSess1?.status).toBe("idle");
    const job1 = db.db
      .prepare("SELECT state, error_text FROM jobs WHERE run_id = ?")
      .get(t1.runId) as { state: string; error_text: string } | undefined;
    expect(job1?.state).toBe("failed");
    expect(job1?.error_text).toContain("ACP turn inactivity timeout");

    const events1 = orch.listSessionEvents(sess.id);
    expect(events1.some((e) => e.kind === "assistant_final")).toBe(false);
    const errEvt1 = events1.find((e) => e.kind === "error");
    expect(errEvt1).toBeDefined();
    const errPayload1 = errEvt1!.payload as { code?: string; message?: string; partialText?: string };
    expect(errPayload1.code).toBe("ACP_TURN_FAILED");
    expect(errPayload1.partialText).toContain("Partial summary before timeout.");
    expect(errPayload1.partialText).not.toContain(ghSecret);
    expect(errPayload1.partialText).not.toContain(customSecret);
    expect(errPayload1.partialText).toContain("[REDACTED_CUSTOM]");

    // Turn 2: error WITHOUT partialText remains backward-compatible
    const t2 = orch.submitTurn({
      callerId: "owner",
      requestId: "err-partial-2",
      sessionId: sess.id,
      userPrompt: "Retry",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "error",
        code: "ACP_TURN_FAILED",
        message: "Process crashed",
        retryable: true,
      },
    });
    const events2 = orch.listSessionEvents(sess.id).filter((e) => e.kind === "error");
    expect(events2).toHaveLength(2);
    const errPayload2 = events2[1]!.payload as { partialText?: string };
    expect(errPayload2.partialText).toBeUndefined();

    db.close();
  });
});
