import { describe, expect, it } from "vitest";
import {
  buildDefaultProfileConfig,
  KnowledgeDiagnosticsResultSchema,
  MemoryCardCategorySchema,
  MemoryCardDetailSchema,
  MemoryCardKeyRegex,
  MemoryCardPromoteInputSchema,
  MemoryCardRecordSchema,
  MemoryCardScopeSchema,
  MemoryCardUpsertInputSchema,
  MemoryConsolidationOpSchema,
  MemoryConsolidationPlanSchema,
  MemoryConsolidationRunSchema,
  MemoryConsolidatorConfigSchema,
  MemoryQuotasConfigSchema,
  NousProfileConfigSchema,
  SkillDraftSourceKindSchema,
} from "./index.js";

describe("@nous/protocol bounded state memory schemas", () => {
  it("validates scopes, categories, keys, records, upsert, promote, and consolidation schemas", () => {
    expect(MemoryCardScopeSchema.parse("global")).toBe("global");
    expect(MemoryCardScopeSchema.parse("project")).toBe("project");
    expect(MemoryCardScopeSchema.parse("bot")).toBe("bot");
    expect(() => MemoryCardScopeSchema.parse("workspace")).toThrow();

    expect(MemoryCardCategorySchema.parse("preference")).toBe("preference");
    expect(MemoryCardCategorySchema.parse("env")).toBe("env");
    expect(MemoryCardCategorySchema.parse("map")).toBe("map");
    expect(MemoryCardCategorySchema.parse("pitfall")).toBe("pitfall");
    expect(() => MemoryCardCategorySchema.parse("diary")).toThrow();

    expect(MemoryCardKeyRegex.test("db.primary-v2")).toBe(true);
    expect(MemoryCardKeyRegex.test("a")).toBe(false); // min 2 chars
    expect(MemoryCardKeyRegex.test("../escape")).toBe(false);
    expect(MemoryCardKeyRegex.test("Upper_Case")).toBe(false);

    expect(SkillDraftSourceKindSchema.parse("memory_promote")).toBe("memory_promote");

    const record = MemoryCardRecordSchema.parse({
      scope: "project",
      scopeId: "proj_abc123",
      scopeLabel: "nous",
      category: "map",
      key: "monorepo-layout",
      relativePath: "projects/nous/memory/map/monorepo-layout.md",
      summary: "Monorepo layering: protocol -> core-engine/knowledge -> hub/web",
      updatedAt: "2026-12-28",
      verifiedAt: "2026-12-28",
      ttlDays: 30,
      expiresAt: "2027-01-27",
      isExpired: false,
      isStale: false,
      sourceSession: "sess_1",
      byteSize: 128,
      hitCount: 4,
      lastHitAt: 1_766_900_000_000,
    });
    expect(record.scope).toBe("project");

    const detail = MemoryCardDetailSchema.parse({
      ...record,
      content: "Layer 0 is packages/protocol.",
    });
    expect(detail.content).toContain("packages/protocol");

    const upsert = MemoryCardUpsertInputSchema.parse({
      scope: "bot",
      botId: "bot_coder",
      category: "pitfall",
      key: "esm-js-ext",
      summary: "Relative imports under NodeNext must end in .js",
      content: "Always import relative TS files with .js suffix.",
      ttlDays: null,
    });
    expect(upsert.ttlDays).toBeNull();

    const promote = MemoryCardPromoteInputSchema.parse({
      scope: "bot",
      botId: "bot_coder",
      category: "pitfall",
      key: "esm-js-ext",
      targetKind: "invariant",
      title: "ESM .js extension rule",
    });
    expect(promote.targetKind).toBe("invariant");

    const quotas = MemoryQuotasConfigSchema.parse({});
    expect(quotas).toEqual({ global: 30, project: 30, bot: 25, pitfallPerScope: 20 });

    const consolidator = MemoryConsolidatorConfigSchema.parse({});
    expect(consolidator).toEqual({
      enabled: false,
      timeoutMs: 30_000,
      maxOpsPerRun: 8,
      dailyGcCron: "0 4 * * *",
    });

    const op = MemoryConsolidationOpSchema.parse({
      op: "delete",
      scope: "global",
      category: "env",
      key: "old-proxy",
      reason: "Decommissioned staging host",
    });
    const plan = MemoryConsolidationPlanSchema.parse({
      ops: [op],
      summary: "Removed obsolete staging host card",
    });
    expect(plan.ops).toHaveLength(1);

    const run = MemoryConsolidationRunSchema.parse({
      id: "mrun_123456",
      sessionId: "sess_1",
      botId: "bot_1",
      projectId: "proj_1",
      triggerReason: "session_idle",
      status: "succeeded",
      ops: [op],
      opCount: 1,
      commitOid: "abcdef1234567",
      errorMessage: null,
      durationMs: 420,
      createdAt: Date.now(),
    });
    expect(run.opCount).toBe(1);

    const diag = KnowledgeDiagnosticsResultSchema.parse({
      invalidSkills: [],
      shadowedSkills: [],
      staleInvariants: [],
      totalSkills: 0,
      totalInvariants: 0,
      healthy: true,
      memoryDiagnostics: {
        totalCards: 2,
        expiredCards: [],
        staleCards: [
          {
            scope: "global",
            scopeId: null,
            category: "env",
            key: "staging-host",
            verifiedAt: "2026-01-01",
            ageDays: 360,
            hitCount: 3,
          },
        ],
        quotaWarnings: [],
      },
    });
    expect(diag.memoryDiagnostics?.totalCards).toBe(2);
  });

  it("keeps NousProfileConfigSchema backward-compatible when knowledge.memory is absent or partial", () => {
    const baseCfg = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-mem-proto-test" });
    expect(baseCfg.knowledge.memory.enabled).toBe(true);
    expect(baseCfg.knowledge.memory.quotas).toEqual({
      global: 30,
      project: 30,
      bot: 25,
      pitfallPerScope: 20,
    });
    expect(baseCfg.knowledge.memory.consolidator.enabled).toBe(false);

    // Strip knowledge.memory as in legacy profile.json files
    const legacyRaw = structuredClone(baseCfg) as Record<string, unknown>;
    legacyRaw.knowledge = { externalSkillDirs: ["/opt/ext-skills"] };
    const parsedLegacy = NousProfileConfigSchema.parse(legacyRaw);
    expect(parsedLegacy.knowledge.externalSkillDirs).toEqual(["/opt/ext-skills"]);
    expect(parsedLegacy.knowledge.memory.enabled).toBe(true);
    expect(parsedLegacy.knowledge.memory.quotas.global).toBe(30);

    // Partial override
    const partialRaw = structuredClone(baseCfg) as Record<string, unknown>;
    partialRaw.knowledge = {
      externalSkillDirs: [],
      memory: {
        quotas: { global: 40 },
        consolidator: { enabled: true, model: "fast-model" },
      },
    };
    const parsedPartial = NousProfileConfigSchema.parse(partialRaw);
    expect(parsedPartial.knowledge.memory.quotas).toEqual({
      global: 40,
      project: 30,
      bot: 25,
      pitfallPerScope: 20,
    });
    expect(parsedPartial.knowledge.memory.consolidator).toEqual({
      enabled: true,
      model: "fast-model",
      timeoutMs: 30_000,
      maxOpsPerRun: 8,
      dailyGcCron: "0 4 * * *",
    });
  });
});
