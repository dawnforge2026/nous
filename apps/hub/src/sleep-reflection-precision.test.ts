import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMemoryCardStatKey } from "@nous/core-engine";
import { SkillDraftQualityReportSchema } from "@nous/protocol";
import {
  HubServer,
  isSyntheticOrAutomatedPrompt,
  matchesExplicitUserCorrectionCue,
  matchesUserMemoryOrCorrectionCue,
} from "./hub-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore cleanup race
    }
  });
  return dir;
}

function seedBotAndNode(hub: HubServer, rootDir: string) {
  hub.orchestrator.upsertNode({
    id: "node-prec",
    name: "Precision Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-prec",
    status: "online",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: [rootDir],
  });
  return hub.orchestrator.createBot({
    name: "PrecisionBot",
    slug: "precision-bot",
    defaultNodeId: "node-prec",
    defaultProvider: "codex-acp",
    defaultModel: "default",
    homeDir: rootDir,
    permissionPolicy: "L1",
  });
}

describe("Sleep Reflection Precision — Hub E2E Regressions", () => {
  it("AC1 & AC2: Strict attribution on assistant_final does NOT blindly mark passive jit_recall / skill_route as helped=true, while crediting explicit loads, pitfall_hint, and corroborated passive injections", async () => {
    // Protocol backward compatibility check
    const legacyParsed = SkillDraftQualityReportSchema.parse({
      passed: true,
      hygienePassed: true,
      budgetPassed: true,
      dedupPassed: true,
    });
    expect(legacyParsed.clusterFingerprint).toBeUndefined();
    expect(legacyParsed.sourceMemoryCardKey).toBeUndefined();

    const dir = createTempDir("nous-strict-attr-");
    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.start();
    const bot = seedBotAndNode(hub, dir);

    // Seed 3 memory cards: unrelated, corroborated-by-entities, corroborated-by-errorRegex
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "unrelated-docker-cache",
      summary: "Configure BuildKit gha cache for multi-arch builds",
      content: "Use buildx --cache-from type=gha for multi-arch builds.",
      entities: ["buildkit", "multi-arch"],
    });
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "sqlite-wal-busy",
      summary: "Enable PRAGMA busy_timeout and WAL mode before concurrent writes",
      content: "Set busy_timeout=5000 before opening secondary connections.",
      entities: ["busy_timeout", "wal"],
    });
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "ebusy-win-teardown",
      summary: "Await child close before removing temp cwd on Windows",
      content: "Always wait for child close after killProcessTree.",
      triggers: { errorRegex: ["EBUSY: resource busy"] },
    });

    const keyUnrelated = buildMemoryCardStatKey("global", "", "pitfall", "unrelated-docker-cache");
    const keyCorroborated = buildMemoryCardStatKey("global", "", "pitfall", "sqlite-wal-busy");
    const keyRegexMatch = buildMemoryCardStatKey("global", "", "pitfall", "ebusy-win-teardown");

    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const turn1 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "attr-turn-1",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "Fix the concurrent SQLite write test",
    });

    // Record all 5 attribution modes on turn 1
    const attrJitUnrelated = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "memory",
      itemKey: keyUnrelated,
      injectionMode: "jit_recall",
    });
    const attrJitCorroborated = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "memory",
      itemKey: keyCorroborated,
      injectionMode: "jit_recall",
    });
    const attrJitRegex = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "memory",
      itemKey: keyRegexMatch,
      injectionMode: "jit_recall",
    });
    const attrMcpRead = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "memory",
      itemKey: "global::env:explicit-read-card",
      injectionMode: "mcp_read",
    });
    const attrSkillRouteUnloaded = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "skill",
      itemKey: "unloaded-skill",
      injectionMode: "skill_route",
    });
    const attrSkillRouteLoaded = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "skill",
      itemKey: "loaded-skill",
      injectionMode: "skill_route",
    });
    const attrSkillLoad = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "skill",
      itemKey: "loaded-skill",
      injectionMode: "skill_load",
    });
    const attrPitfallHint = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
      botId: bot.id,
      itemKind: "pitfall_hint",
      itemKey: "global::pitfall:reactive-hint",
      injectionMode: "pitfall_hint",
    });

    // Simulate a tool call whose arguments corroborate a card + 1 recoverable tool error matching keyRegexMatch (actionableToolErrors = 1 < 3)
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: {
        type: "tool_start",
        callId: "c1",
        name: "run_command",
        input: { cmd: "pnpm test" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: {
        type: "tool_end",
        callId: "c1",
        isError: true,
        output: "Error: EBUSY: resource busy or locked, rmdir 'C:\\temp\\dir'",
        durationMs: 40,
      },
    });
    // Complete turn 1 mentioning busy_timeout + WAL in finalText
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: {
        type: "done",
        finalText: "Enabled PRAGMA busy_timeout=5000 with WAL mode to stabilize concurrent writes.",
      },
    });

    const eventsT1 = hub.orchestrator.listKnowledgeAttributionEvents({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
    });
    const byIdT1 = new Map(eventsT1.map((e) => [e.id, e]));

    // Explicit loads -> helped=true
    expect(byIdT1.get(attrMcpRead.id)?.helped).toBe(true);
    expect(byIdT1.get(attrSkillLoad.id)?.helped).toBe(true);
    // Passive skill_route -> helped=true ONLY if loaded via skill_load in same turn
    expect(byIdT1.get(attrSkillRouteLoaded.id)?.helped).toBe(true);
    expect(byIdT1.get(attrSkillRouteUnloaded.id)?.helped).toBe(false);
    // Passive jit_recall -> helped=true ONLY when corroborated (entities or errorRegex), NEVER blindly
    expect(byIdT1.get(attrJitUnrelated.id)?.helped).toBe(false);
    expect(byIdT1.get(attrJitCorroborated.id)?.helped).toBe(true);
    expect(byIdT1.get(attrJitRegex.id)?.helped).toBe(true);
    // pitfall_hint had 1 actionable error so errorPrevented stays false on turn 1
    expect(byIdT1.get(attrPitfallHint.id)?.errorPrevented).toBe(false);

    // Turn 2: clean turn (0 errors) with pitfall_hint + ordinary spec mentioning "默认"/"统一" (MUST NOT mark turn 1 userCorrected!)
    const turn2 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "attr-turn-2",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "请给这个接口补充默认参数和统一返回结构文档",
    });
    const attrPitfallHintT2 = hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: sess.id,
      turnIndex: turn2.turnIndex,
      botId: bot.id,
      itemKind: "pitfall_hint",
      itemKey: "global::pitfall:reactive-hint-2",
      injectionMode: "pitfall_hint",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "done", finalText: "已补充默认参数和统一返回结构说明。" },
    });

    const t2Hint = hub.orchestrator
      .listKnowledgeAttributionEvents({ sessionId: sess.id, turnIndex: turn2.turnIndex })
      .find((e) => e.id === attrPitfallHintT2.id);
    expect(t2Hint?.errorPrevented).toBe(true);
    expect(t2Hint?.helped).toBe(true);

    // Turn 1 MUST NOT be marked userCorrected by ordinary spec containing "默认"/"统一"
    const t1AfterT2 = hub.orchestrator.listKnowledgeAttributionEvents({
      sessionId: sess.id,
      turnIndex: turn1.turnIndex,
    });
    expect(t1AfterT2.every((e) => e.userCorrected === false)).toBe(true);

    // Turn 3: genuine human correction -> DOES mark turn 2 userCorrected=true!
    const turn3 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "attr-turn-3",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "不对，以后统一用 pnpm 而不是 npm，记住这个规则",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn3.runId,
      generation: turn3.generation,
      event: { type: "done", finalText: "好的，已记住以后统一使用 pnpm。" },
    });
    const t2AfterT3 = hub.orchestrator.listKnowledgeAttributionEvents({
      sessionId: sess.id,
      turnIndex: turn2.turnIndex,
    });
    expect(t2AfterT3.every((e) => e.userCorrected === true)).toBe(true);
  });

  it("AC3, AC4 & AC5: Hub SleepReflection returns noop for working L4 pitfalls, noisy errors, and delegated/ordinary prompts; enforces cross-lingual rejected-draft immunity & context-aware prompts", async () => {
    const dir = createTempDir("nous-refl-precision-e2e-");
    const capturedPrompts: string[] = [];

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
      knowledgeReflection: {
        enabled: true,
        minClusterSessions: 2,
        maxDraftsPerRun: 3,
      },
      knowledgeReflectionSynthesizer: async ({ cluster, prompt }) => {
        capturedPrompts.push(prompt);
        if (cluster.kind === "mature_pitfall_promotion" && cluster.suggestedDraftKind === "invariant") {
          return {
            kind: "invariant",
            draftMode: "new",
            title: "Configure SQLite WAL busy timeout",
            contentMd:
              "- [inv-sqlite-wal-busy-timeout] (verified_at: 2026-12-30) Always configure PRAGMA busy_timeout and WAL mode before concurrent SQLite writes.\n",
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        return null;
      },
    });
    cleanups.push(() => hub.stop());
    await hub.start();
    const bot = seedBotAndNode(hub, dir);

    // Seed an existing L2 invariant so we can verify prompt awareness
    await hub.knowledge.writeKnowledgeFile(
      "global/INVARIANTS.md",
      "# INVARIANTS\n\n- [inv-frozen-lockfile] (verified_at: 2026-12-20) Always run pnpm install --frozen-lockfile in CI.\n",
      { confirmGlobal: true },
    );

    // 1. Seed a WORKING L4 pitfall card (high helped, userCorrected=0, no matching skill)
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "working-l4-pitfall",
      summary: "Always probe bwrap live on AppArmor hosts",
      content: "Run bwrap --unshare-user live check before sandboxing.",
      evidence: [
        { session: "s_w1", date: "2026-12-25" },
        { session: "s_w2", date: "2026-12-26" },
        { session: "s_w3", date: "2026-12-27" },
      ],
    });
    const workingKey = buildMemoryCardStatKey("global", "", "pitfall", "working-l4-pitfall");
    for (let i = 1; i <= 4; i += 1) {
      hub.orchestrator.recordKnowledgeAttributionEvent({
        sessionId: `s_w${i}`,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "memory",
        itemKey: workingKey,
        injectionMode: "mcp_read",
        helped: true,
      });
    }

    // 2. Seed noisy "file does not exist" errors across 3 sessions
    for (let i = 1; i <= 3; i += 1) {
      const sErr = hub.orchestrator.createSession({ botId: bot.id });
      const t = hub.orchestrator.submitTurn({
        callerId: "owner",
        requestId: `noise-err-${i}`,
        sessionId: sErr.id,
        cwd: dir,
        userPrompt: "Read config file",
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: sErr.id,
        runId: t.runId,
        generation: t.generation,
        event: {
          type: "tool_start",
          callId: `err_c_${i}`,
          name: "read_file",
          input: { path: "missing.json" },
        },
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: sErr.id,
        runId: t.runId,
        generation: t.generation,
        event: {
          type: "tool_end",
          callId: `err_c_${i}`,
          isError: true,
          output: "file does not exist",
          durationMs: 10,
        },
      });
    }

    // 3. Seed delegated child sessions, sidechat sessions, synthetic wakeups, and ordinary root specs with "默认"/"统一"
    const parentSess = hub.orchestrator.createSession({ botId: bot.id });
    for (let i = 1; i <= 3; i += 1) {
      const child = hub.orchestrator.createSession({
        botId: bot.id,
        parentSessionId: parentSess.id,
      });
      hub.orchestrator.submitTurn({
        callerId: "owner",
        requestId: `child-corr-${i}`,
        sessionId: child.id,
        cwd: dir,
        userPrompt: "记住：以后统一使用 JSON 输出并默认关闭缓存",
      });
      const side = hub.orchestrator.createSidechatSession({
        parentSessionId: parentSess.id,
      });
      hub.orchestrator.submitTurn({
        callerId: "owner",
        requestId: `side-corr-${i}`,
        sessionId: side.id,
        cwd: dir,
        userPrompt: "记住：以后统一使用 JSON 输出并默认关闭缓存",
      });
      const rootOrdinary = hub.orchestrator.createSession({ botId: bot.id });
      hub.orchestrator.submitTurn({
        callerId: "owner",
        requestId: `root-ord-${i}`,
        sessionId: rootOrdinary.id,
        cwd: dir,
        userPrompt: "请把接口默认超时设为 30s 并统一错误码格式",
      });
      const rootSynthetic = hub.orchestrator.createSession({ botId: bot.id });
      hub.orchestrator.submitTurn({
        callerId: "owner",
        requestId: `root-synth-${i}`,
        sessionId: rootSynthetic.id,
        cwd: dir,
        userPrompt: "[SCHEDULED_WAKEUP] 记住以后统一检查 PR 状态",
      });
    }

    // Run Sleep Reflection -> MUST return clean noop (0 actionable clusters, 0 drafts)!
    const reflSvc = hub.getSleepReflectionService();
    const noopRes = await reflSvc.runReflection({ dryRun: false, now: new Date(Date.now() + 1000) });
    expect(noopRes.run.status).toBe("noop");
    expect(noopRes.createdDrafts).toHaveLength(0);
    expect(noopRes.clusters.filter((c) => c.suggestedDraftKind !== "prune")).toHaveLength(0);

    // 4. Now seed a Chinese L4 pitfall card with userCorrected=2 across 3 distinct real sessions -> promotes to English draft -> reject -> replay MUST return noop!
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "sqlite-wal-busy-timeout",
      summary: "并发写入 SQLite 前必须设置 PRAGMA busy_timeout 和 WAL 模式",
      content: "避免 SQLITE_BUSY 锁表，需开启 WAL 模式并设置 busy_timeout。",
      sourceSession: "sess_zh_1",
      evidence: [
        { session: "sess_zh_1", date: "2026-12-26" },
        { session: "sess_zh_2", date: "2026-12-27" },
      ],
    });
    const zhCardKey = buildMemoryCardStatKey("global", "", "pitfall", "sqlite-wal-busy-timeout");
    hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: "sess_zh_1",
      turnIndex: 1,
      botId: bot.id,
      itemKind: "memory",
      itemKey: zhCardKey,
      injectionMode: "jit_recall",
      userCorrected: true,
    });
    hub.orchestrator.recordKnowledgeAttributionEvent({
      sessionId: "sess_zh_3",
      turnIndex: 1,
      botId: bot.id,
      itemKind: "memory",
      itemKey: zhCardKey,
      injectionMode: "jit_recall",
      userCorrected: true,
    });

    const firstPromote = await reflSvc.runReflection({
      dryRun: false,
      now: new Date(Date.now() + 2000),
    });
    expect(firstPromote.createdDrafts).toHaveLength(1);
    const createdDraft = firstPromote.createdDrafts[0]!;
    expect(createdDraft.kind).toBe("invariant");
    expect(createdDraft.qualityReport?.clusterFingerprint).toBe(
      "global::pitfall/sqlite-wal-busy-timeout",
    );
    expect(createdDraft.qualityReport?.sourceMemoryCardKey).toBe(zhCardKey);

    // Verify synthesis prompt included existing L2 invariants & L4 memory cards!
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(1);
    expect(capturedPrompts[0]).toContain("inv-frozen-lockfile");
    expect(capturedPrompts[0]).toContain("sqlite-wal-busy-timeout");

    // User rejects the English draft -> re-running Sleep Reflection MUST return noop (100% cross-lingual immunity!)
    hub.orchestrator.updateSkillDraftStatus(createdDraft.id, "rejected");
    const replayAfterReject = await reflSvc.runReflection({
      dryRun: false,
      now: new Date(Date.now() + 3000),
    });
    expect(replayAfterReject.run.status).toBe("noop");
    expect(replayAfterReject.createdDrafts).toHaveLength(0);
    expect(replayAfterReject.clusters.filter((c) => c.suggestedDraftKind !== "prune")).toHaveLength(0);
  }, 20_000);

  it("AC4 (vector dedup): best-effort embedding cosine rejects cross-lingual duplicate of existing invariant and tolerates embedding failures non-fatally", async () => {
    const dir = createTempDir("nous-refl-vector-dedup-");
    let failEmbeddings = false;

    const mockFetch: typeof fetch = async (_url, init) => {
      if (failEmbeddings) {
        return new Response("Internal Server Error", { status: 500 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = Array.isArray(body.input) ? body.input : [];
      // Produce identical unit vector [1, 0, 0, 0] for texts about "pnpm"/"lockfile"/"锁文件", orthogonal [0, 1, 0, 0] otherwise
      const data = inputs.map((text, index) => {
        const isLockfileTopic = /pnpm|lockfile|锁文件/i.test(text);
        return {
          index,
          embedding: isLockfileTopic ? [1, 0, 0, 0] : [0, 1, 0, 0],
        };
      });
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
      knowledgeSearch: {
        embedding: {
          provider: "openai_compat",
          baseUrl: "http://127.0.0.1:9999/v1",
          model: "test-embed-v1",
          timeoutMs: 1000,
        },
      },
      knowledgeEmbeddingFetch: mockFetch,
      knowledgeReflection: {
        enabled: true,
        minClusterSessions: 2,
        maxDraftsPerRun: 2,
      },
      knowledgeReflectionSynthesizer: async () => ({
        kind: "invariant",
        draftMode: "new",
        title: "锁文件一致性规则",
        contentMd: "- [inv-zh-lockfile-rule] (verified_at: 2026-12-30) 安装依赖时必须严格校验锁文件一致性。\n",
        criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
      }),
    });
    cleanups.push(() => hub.stop());
    await hub.start();
    const bot = seedBotAndNode(hub, dir);

    // Seed an English existing invariant (no shared tokens with the Chinese draft!)
    await hub.knowledge.writeKnowledgeFile(
      "global/INVARIANTS.md",
      "# INVARIANTS\n\n- [inv-frozen-ci] (verified_at: 2026-12-20) Enforce strict pnpm lockfile integrity in CI.\n",
      { confirmGlobal: true },
    );

    // Seed 2 genuine root-session Chinese corrections so repeated_correction fires
    const s1 = hub.orchestrator.createSession({ botId: bot.id });
    const s2 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "vec-c1",
      sessionId: s1.id,
      cwd: dir,
      userPrompt: "记住：安装依赖时一定要严格校验锁文件",
    });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "vec-c2",
      sessionId: s2.id,
      cwd: dir,
      userPrompt: "记住以后安装依赖时必须严格校验锁文件",
    });

    // 1. With embeddings active -> cosine similarity = 1.0 >= 0.80 -> Gate 3 rejects!
    const resVec = await hub
      .getSleepReflectionService()
      .runReflection({ dryRun: false, now: new Date(Date.now() + 1000) });
    expect(resVec.createdDrafts).toHaveLength(0);
    expect(resVec.rejectedCandidates).toHaveLength(1);
    expect(resVec.rejectedCandidates[0]!.rejectionReasons.join(" ")).toContain(
      "dedup_existing_invariant_vector",
    );

    // 2. When embedding server returns 500 -> non-fatal fallback, runReflection still completes cleanly!
    failEmbeddings = true;
    const resFallback = await hub
      .getSleepReflectionService()
      .runReflection({ dryRun: true, now: new Date(Date.now() + 2000) });
    expect(resFallback.run.status).toBe("succeeded");
    expect(resFallback.previewCandidates?.length).toBe(1);
  });

  it("matchesExplicitUserCorrectionCue & isSyntheticOrAutomatedPrompt distinguish genuine corrections from ordinary specs & automated prompts", () => {
    // Ordinary specs with 默认 / 统一 / always / never -> FALSE
    expect(matchesExplicitUserCorrectionCue("请把默认超时改为可配置，并统一错误响应字段")).toBe(false);
    expect(matchesExplicitUserCorrectionCue("使用默认配置并统一代码风格")).toBe(false);
    expect(matchesExplicitUserCorrectionCue("Ensure the parser always returns UTF-8 and never throws")).toBe(false);
    expect(matchesUserMemoryOrCorrectionCue("请实现默认配置和统一日志格式")).toBe(false);

    // Synthetic prompts -> FALSE
    expect(isSyntheticOrAutomatedPrompt("[SCHEDULED_WAKEUP] 记住检查 PR")).toBe(true);
    expect(isSyntheticOrAutomatedPrompt("[EXTERNAL_DELEGATION_UPDATE] Remember this")).toBe(true);
    expect(isSyntheticOrAutomatedPrompt("[SYSTEM_CONTEXT_UPDATE] 以后统一这样")).toBe(true);
    expect(isSyntheticOrAutomatedPrompt("[POST_DEPLOY_VERIFY] 别再出错")).toBe(true);
    expect(isSyntheticOrAutomatedPrompt("<turn_recall>\nfoo\n</turn_recall>\n记住这个")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("[SCHEDULED_WAKEUP] 记住检查 PR")).toBe(false);

    // Genuine human corrections -> TRUE
    expect(matchesExplicitUserCorrectionCue("记住：以后统一用 pnpm")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("不对，别再用 npm install 了")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("把超时默认改为 30s")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("统一改为 ESM NodeNext 导入")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("下次注意先跑 typecheck")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("Remember: always use the HTTP API")).toBe(true);
    expect(matchesExplicitUserCorrectionCue("From now on, don't use default exports anymore")).toBe(true);
  });
});
