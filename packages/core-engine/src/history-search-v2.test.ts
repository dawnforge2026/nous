import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV28,
  applyMigrationV41,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  parseHistorySearchQuery,
  SCHEMA_VERSION,
} from "./index.js";

describe("Core Engine Knowledge v2 Phase 1 (v41 pack scope migration & session_fts query planner)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("applies migration v41 idempotently on legacy v28 memory_card_stats and supports pack scope stats", () => {
    const dir = makeTempDir("nous-v41-mig-");
    const dbPath = join(dir, "legacy.sqlite");

    // 1. Seed a legacy v28 memory_card_stats table (CHECK only global/project/bot)
    const raw = new DatabaseSync(dbPath);
    applyMigrationV28(raw);
    raw
      .prepare(
        `INSERT INTO memory_card_stats (card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run("global::env:node-ver", "global", "", "env", "node-ver", 4, 1700000000000, 1700000000000);

    // 2. Apply v41 twice (first rebuilds, second is idempotent no-op)
    const first = applyMigrationV41(raw);
    expect(first.rebuiltMemoryCardStats).toBe(true);
    const second = applyMigrationV41(raw);
    expect(second.rebuiltMemoryCardStats).toBe(false);
    raw.close();

    // 3. Reopen via CoreDatabase and verify SCHEMA_VERSION >= 41, preserved row, and pack stats
    const coreDb = new CoreDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(41);
      const bus = new CoreEventBus();
      const orch = new CoreOrchestrator(coreDb, bus);

      const existing = orch.listMemoryCardStats({ scope: "global" });
      expect(existing).toHaveLength(1);
      expect(existing[0]?.hitCount).toBe(4);

      const packStat = orch.recordMemoryCardHit({
        scope: "pack",
        scopeId: "backend-ops",
        category: "pitfall",
        key: "redis-pool",
      });
      expect(packStat.scope).toBe("pack");
      expect(packStat.scopeId).toBe("backend-ops");
      expect(packStat.hitCount).toBe(1);
    } finally {
      coreDb.close();
    }
  });

  it("parses explicit OR, pipes, quoted phrases, and negative exclusions cleanly", () => {
    const parsedOr = parseHistorySearchQuery("7407091241 OR 7414692404 OR Reminder");
    expect(parsedOr.hasExplicitOr).toBe(true);
    expect(parsedOr.positiveTerms.map((t) => t.text)).toEqual([
      "7407091241",
      "7414692404",
      "Reminder",
    ]);
    expect(parsedOr.positiveTerms[0]?.isIdentifier).toBe(true);
    expect(parsedOr.positiveTerms[2]?.isIdentifier).toBe(false);

    const parsedComplex = parseHistorySearchQuery('"exact phrase" -excluded foo|bar');
    expect(parsedComplex.hasExplicitOr).toBe(true);
    expect(parsedComplex.negativeTerms).toEqual(["excluded"]);
    expect(parsedComplex.positiveTerms.map((t) => t.text)).toEqual([
      "exact phrase",
      "foo",
      "bar",
    ]);
  });

  it("supports explicit OR queries, negative exclusions, and Stage-2 Quorum Fallback for partial bilingual multi-word matches", () => {
    const dir = makeTempDir("nous-fts-planner-");
    const coreDb = new CoreDatabase(join(dir, "hub.sqlite"));
    try {
      const bus = new CoreEventBus();
      const orch = new CoreOrchestrator(coreDb, bus);

      orch.upsertNode({
        id: "node-1",
        name: "Node 1",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-1",
        status: "online",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [dir],
      });
      const bot = orch.createBot({
        name: "SearchBot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "default",
        homeDir: dir,
      });

      const seedSession = (title: string, prompt: string, reply: string) => {
        const sess = orch.createSession({ botId: bot.id, title });
        const turn = orch.submitTurn({
          callerId: "test",
          requestId: `req_${sess.id}`,
          sessionId: sess.id,
          userPrompt: prompt,
        });
        orch.ingestTurnEvent({
          sessionId: sess.id,
          runId: turn.runId,
          generation: turn.generation,
          event: { type: "done", finalText: reply },
        });
        return sess;
      };

      const s1 = seedSession(
        "Order 7407091241",
        "Check tracking for ticket 7407091241",
        "Ticket 7407091241 shipped cleanly.",
      );
      const s2 = seedSession(
        "Order 7414692404",
        "Investigate invoice 7414692404 latency",
        "Invoice 7414692404 resolved.",
      );
      const s3 = seedSession(
        "Daily Reminder",
        "Set a Reminder for deployment window",
        "Reminder configured for 10:00 UTC.",
      );
      const s4 = seedSession(
        "Deploy Rollback Session",
        "Canary deployment rollback verification on staging",
        "Staging deployment rollback succeeded without errors.",
      );
      const s5 = seedSession(
        "Bilingual Deploy Session",
        "检查 灰度发布 和 自动回滚 状态",
        "灰度发布与自动回滚已确认完成。",
      );

      // 1. Explicit OR query returns all 3 matching sessions instead of 0 hits!
      const orHits = orch.searchHistory("7407091241 OR 7414692404 OR Reminder", 10);
      expect(orHits.map((h) => h.sessionId).sort()).toEqual([s1.id, s2.id, s3.id].sort());

      // Lowercase `or` and pipe `|` work identically
      const pipeHits = orch.searchHistory("7407091241 | Reminder", 10);
      expect(pipeHits.map((h) => h.sessionId).sort()).toEqual([s1.id, s3.id].sort());

      // Negative `-term` excludes matching session
      const negHits = orch.searchHistory("7407091241 OR 7414692404 -latency", 10);
      expect(negHits.map((h) => h.sessionId)).toEqual([s1.id]);

      // 2. Stage-2 Quorum Fallback: 2 of 3 words present in English query -> returns s4 instead of 0 hits
      const quorumEn = orch.searchHistory("deployment rollback nonexistentword", 10);
      expect(quorumEn.length).toBeGreaterThanOrEqual(1);
      expect(quorumEn[0]?.sessionId).toBe(s4.id);

      // 3. Stage-2 Quorum Fallback: 2 of 3 words present in Chinese/bilingual query -> returns s5 instead of 0 hits
      const quorumZh = orch.searchHistory("灰度发布 自动回滚 不存在的词", 10);
      expect(quorumZh.length).toBeGreaterThanOrEqual(1);
      expect(quorumZh[0]?.sessionId).toBe(s5.id);

      // 4. Exact numeric ID boost ranks s1 (2/4 with exact numeric ID) ahead of s4 (2/4 without exact ID)
      const idBoostHits = orch.searchHistory("7407091241 ticket staging deployment", 10);
      expect(idBoostHits.length).toBeGreaterThanOrEqual(2);
      expect(idBoostHits[0]?.sessionId).toBe(s1.id);
      expect(idBoostHits.some((h) => h.sessionId === s4.id)).toBe(true);
    } finally {
      coreDb.close();
    }
  });
});
