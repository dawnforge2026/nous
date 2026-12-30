import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV41,
  applyMigrationV42,
  CoreDatabase,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("Knowledge & Memory OS v2 — Phase 2 Core Engine & Migration v42", () => {
  const tempDirs: string[] = [];

  function makeTempDbPath(name = "hub.sqlite"): string {
    const dir = mkdtempSync(join(tmpdir(), "nous-core-v42-"));
    tempDirs.push(dir);
    return join(dir, name);
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("fresh CoreDatabase initializes SCHEMA_VERSION >= 42 with all v42 tables and decision category support", () => {
    const dbPath = makeTempDbPath();
    const coreDb = new CoreDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(42);
      const verRow = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(verRow.value)).toBe(SCHEMA_VERSION);

      const tables = (
        coreDb.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

      expect(tables).toContain("knowledge_chunks");
      expect(tables).toContain("knowledge_chunks_fts");
      expect(tables).toContain("knowledge_embeddings");
      expect(tables).toContain("live_state_boards");
      expect(tables).toContain("skill_seeds");

      const orch = new CoreOrchestrator(coreDb);
      const stat = orch.recordMemoryCardHit({
        scope: "project",
        scopeId: "my-proj",
        category: "decision",
        key: "use-sqlite-fts5",
      });
      expect(stat.category).toBe("decision");
      expect(stat.hitCount).toBe(1);
    } finally {
      coreDb.close();
    }
  });

  it("upgrades a legacy v41 DB to v42 idempotently without losing existing memory_card_stats rows", () => {
    const dbPath = makeTempDbPath("upgrade-v41.sqlite");
    const raw = new DatabaseSync(dbPath);
    try {
      applyMigrationV41(raw);
      raw
        .prepare(
          `INSERT INTO memory_card_stats (
            card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("pack:backend:pitfall:keep-me", "pack", "backend", "pitfall", "keep-me", 7, 1000, null, 2000);

      // Verify v41 rejects 'decision'
      expect(() =>
        raw
          .prepare(
            `INSERT INTO memory_card_stats (
              card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
            ) VALUES ('global::decision:arch', 'global', '', 'decision', 'arch', 1, 1000, NULL, 1000)`,
          )
          .run(),
      ).toThrow();

      // Apply v42 once -> rebuilds memory_card_stats and preserves row
      const r1 = applyMigrationV42(raw);
      expect(r1.rebuiltMemoryCardStats).toBe(true);

      // Apply v42 a second time -> idempotent no-op rebuild
      const r2 = applyMigrationV42(raw);
      expect(r2.rebuiltMemoryCardStats).toBe(false);

      const preserved = raw
        .prepare("SELECT * FROM memory_card_stats WHERE card_key = ?")
        .get("pack:backend:pitfall:keep-me") as { hit_count: number; scope: string };
      expect(preserved.hit_count).toBe(7);
      expect(preserved.scope).toBe("pack");

      // Now 'decision' category inserts cleanly
      raw
        .prepare(
          `INSERT INTO memory_card_stats (
            card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
          ) VALUES ('global::decision:arch', 'global', '', 'decision', 'arch', 1, 1000, NULL, 1000)`,
        )
        .run();
      const inserted = raw
        .prepare("SELECT category FROM memory_card_stats WHERE card_key = 'global::decision:arch'")
        .get() as { category: string };
      expect(inserted.category).toBe("decision");
    } finally {
      raw.close();
    }
  });

  it("supports full CRUD for knowledge_chunks/fts/embeddings, live_state_boards (+ prune), and skill_seeds", () => {
    const coreDb = new CoreDatabase(":memory:");
    try {
      const orch = new CoreOrchestrator(coreDb);

      // 1. Chunks + FTS + Embeddings
      orch.upsertKnowledgeChunks([
        {
          chunkId: "mem:global::decision:use-rrf",
          docKind: "memory",
          scope: "global",
          scopeId: "",
          name: "decision/use-rrf",
          sectionTitle: "use-rrf",
          summary: "Reciprocal Rank Fusion combines BM25, vectors, and entities",
          content: "RRF k=60 avoids score-scale drift across heterogeneous retrievers.",
          entities: ["rrf", "hybrid-search"],
          contentHash: "hash_v1",
        },
      ]);

      expect(orch.listKnowledgeChunkHashes().get("mem:global::decision:use-rrf")).toBe("hash_v1");
      const ftsHits = orch.searchKnowledgeChunksFts(["reciprocal", "hybrid-search"]);
      expect(ftsHits.map((h) => h.chunkId)).toContain("mem:global::decision:use-rrf");

      const missingBefore = orch.listChunksMissingEmbeddings("openai_compat:text-emb", 10);
      expect(missingBefore.map((c) => c.chunkId)).toEqual(["mem:global::decision:use-rrf"]);

      const vecBuf = Buffer.alloc(16);
      vecBuf.writeFloatLE(0.5, 0);
      vecBuf.writeFloatLE(0.5, 4);
      vecBuf.writeFloatLE(0.5, 8);
      vecBuf.writeFloatLE(0.5, 12);
      orch.upsertKnowledgeEmbedding({
        chunkId: "mem:global::decision:use-rrf",
        modelId: "openai_compat:text-emb",
        dim: 4,
        vecBlob: vecBuf,
        contentHash: "hash_v1",
      });

      const missingAfter = orch.listChunksMissingEmbeddings("openai_compat:text-emb", 10);
      expect(missingAfter).toEqual([]);

      expect(orch.deleteKnowledgeChunksByIds(["mem:global::decision:use-rrf"])).toBe(1);
      expect(orch.listKnowledgeEmbeddings("openai_compat:text-emb")).toEqual([]);

      // 2. Live State Boards + TTL expiration pruning
      const now = 1_750_000_000_000;
      const b1 = orch.upsertLiveStateBoard({
        scope: "project",
        scopeId: "nous",
        key: "release-v095",
        summary: "v0.9.5 release checklist",
        content: "- [x] CI green\n- [ ] Tag release",
        ttlDays: 7,
        sourceSession: "sess_1",
        now,
      });
      expect(b1.ttlDays).toBe(7);
      expect(b1.expiresAt).toBe(now + 7 * 86_400_000);

      // Update in place (same UNIQUE scope+scope_id+key)
      const b1Updated = orch.upsertLiveStateBoard({
        scope: "project",
        scopeId: "nous",
        key: "release-v095",
        summary: "v0.9.5 release checklist (updated)",
        content: "- [x] CI green\n- [x] Tag release",
        ttlDays: 1,
        now,
      });
      expect(b1Updated.id).toBe(b1.id);
      expect(b1Updated.summary).toContain("updated");

      expect(orch.listLiveStateBoards({ now: now + 1000 })).toHaveLength(1);
      expect(orch.listLiveStateBoards({ now: now + 2 * 86_400_000 })).toHaveLength(0);
      expect(orch.pruneExpiredStateBoards(now + 2 * 86_400_000)).toBe(1);

      // 3. Skill Seeds CRUD + dedup + status updates
      const seed = orch.createSkillSeed({
        botId: "bot_1",
        projectId: "proj_1",
        scope: "bot",
        domainTags: ["SQLite", "Migration"],
        title: "Safe SQLite Table Rebuild",
        problem: "Altering CHECK constraint without losing rows",
        steps: ["PRAGMA foreign_keys = OFF", "CREATE new table", "COPY & RENAME", "PRAGMA foreign_key_check"],
        verification: "vitest migration suite passes",
        sourceSession: "sess_42",
        turnIndex: 3,
      });
      expect(seed.status).toBe("open");
      expect(seed.domainTags).toEqual(["sqlite", "migration"]);
      expect(orch.findDuplicateSkillSeed({ sourceSession: "sess_42", title: "safe sqlite table rebuild" })?.id).toBe(seed.id);

      const updatedSeed = orch.updateSkillSeedStatus(seed.id, "clustered", "cluster_1");
      expect(updatedSeed?.status).toBe("clustered");
      expect(updatedSeed?.clusterId).toBe("cluster_1");
      expect(orch.listSkillSeeds({ status: "clustered", botId: "bot_1" })).toHaveLength(1);
    } finally {
      coreDb.close();
    }
  });
});
