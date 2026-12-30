import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSafeRegexPattern, MEMORY_L4_INDEX_MAX_BYTES } from "@nous/protocol";
import {
  KnowledgeRegistry,
  MemoryStore,
  parseAndValidateSkillMarkdown,
  parseMemoryCardMarkdown,
  scanSkillsWithDiagnostics,
  searchKnowledgeIndex,
  serializeMemoryCardMarkdown,
} from "./index.js";

describe("Knowledge & Memory OS v2 — Phase 1 (Protocol, Pack Scope, L4 Anti-Starvation, Skill Triggers, BM25)", () => {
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

  it("validates safe regexes and rejects catastrophic or malformed regexes cleanly", () => {
    expect(isSafeRegexPattern("ECONNREFUSED|ETIMEDOUT")).toBe(true);
    expect(isSafeRegexPattern("ENOENT.*package\\.json")).toBe(true);
    // Catastrophic nested quantifiers & invalid syntax
    expect(isSafeRegexPattern("(a+)+$")).toBe(false);
    expect(isSafeRegexPattern("([a-zA-Z]+)*")).toBe(false);
    expect(isSafeRegexPattern("(foo|bar)+")).toBe(false);
    expect(isSafeRegexPattern("[unclosed")).toBe(false);
    expect(isSafeRegexPattern("a{1,500}")).toBe(false);
    expect(isSafeRegexPattern("(a)\\1")).toBe(false);
  });

  it("round-trips pinned and triggers on memory cards and rejects unsafe trigger regexes", async () => {
    const repoDir = makeTempDir("nous-mem-v2-triggers-");
    const store = new MemoryStore(repoDir);

    const serialized = serializeMemoryCardMarkdown({
      key: "bwrap-ubuntu",
      category: "pitfall",
      summary: "Ubuntu 24.04 AppArmor blocks unprivileged bwrap namespaces",
      updatedAt: "2026-12-30",
      verifiedAt: "2026-12-30",
      pinned: true,
      triggers: {
        keywords: ["bwrap", "AppArmor"],
        errorRegex: ["bwrap:.*setting up uid map", "Operation not permitted.*bwrap"],
        commands: ["bwrap --unshare-user"],
        negativeKeywords: ["docker-desktop"],
      },
      content: "Probe `bwrap --unshare-user --unshare-net` live before enabling sandbox.",
    });

    const parsed = parseMemoryCardMarkdown(serialized.markdown);
    expect(parsed.pinned).toBe(true);
    expect(parsed.triggers).toEqual({
      keywords: ["bwrap", "AppArmor"],
      errorRegex: ["bwrap:.*setting up uid map", "Operation not permitted.*bwrap"],
      commands: ["bwrap --unshare-user"],
      negativeKeywords: ["docker-desktop"],
    });

    const upserted = await store.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "bwrap-ubuntu",
      summary: "Ubuntu 24.04 AppArmor blocks unprivileged bwrap namespaces",
      content: "Probe `bwrap --unshare-user --unshare-net` live before enabling sandbox.",
      pinned: true,
      triggers: {
        keywords: ["bwrap", "AppArmor"],
        errorRegex: ["bwrap:.*setting up uid map"],
        commands: ["bwrap --unshare-user"],
        negativeKeywords: ["docker-desktop"],
      },
      now: new Date("2026-12-30T00:00:00Z"),
    });
    expect(upserted.card.pinned).toBe(true);
    expect(upserted.card.triggers?.errorRegex).toEqual(["bwrap:.*setting up uid map"]);

    const readBack = store.readCard({
      scope: "global",
      category: "pitfall",
      key: "bwrap-ubuntu",
    });
    expect(readBack?.pinned).toBe(true);
    expect(readBack?.triggers?.keywords).toEqual(["bwrap", "AppArmor"]);

    // Unsafe regex rejected on strict upsert
    await expect(
      store.upsertCard({
        scope: "global",
        category: "pitfall",
        key: "bad-regex-card",
        summary: "Bad regex",
        content: "Should fail validation.",
        triggers: { errorRegex: ["(a+)+$"] },
      }),
    ).rejects.toThrow(/INVALID_MEMORY_FRONTMATTER|unsafe/i);
  });

  it("supports pack scope storage, quotas, visibility isolation, and L4 anti-starvation (pinned + preference survive 25 newer env/pitfall cards)", async () => {
    const repoDir = makeTempDir("nous-mem-v2-l4-");
    const reg = new KnowledgeRegistry(repoDir, {
      includeDefaultExternalSkills: false,
      memoryQuotas: { global: 40, project: 30, pack: 25, bot: 25, pitfallPerScope: 30 },
    });
    await reg.init();

    expect(MEMORY_L4_INDEX_MAX_BYTES).toBe(3072);

    // 1. Pack-scoped card visible ONLY to bots subscribing to that pack
    const packRes = await reg.upsertMemoryCard({
      scope: "pack",
      scopeSlug: "backend-ops",
      category: "env",
      key: "staging-db-port",
      summary: "Staging Postgres tunnel runs on localhost:15432",
      content: "Use `127.0.0.1:15432` for staging migrations.",
      now: new Date("2026-12-20T00:00:00Z"),
    });
    expect(packRes.card.relativePath).toBe("packs/backend-ops/memory/env/staging-db-port.md");
    expect(reg.getMemoryQuotas().packs["backend-ops"]?.used).toBe(1);
    expect(reg.getMemoryQuotas().packs["backend-ops"]?.limit).toBe(25);

    const withPackCtx = reg.compileTurnContext({ slug: "ops-bot", skillPacks: ["backend-ops"] });
    expect(withPackCtx.systemPromptSection).toContain("[pack:backend-ops:env/staging-db-port]");

    const withoutPackCtx = reg.compileTurnContext({ slug: "other-bot", skillPacks: ["frontend"] });
    expect(withoutPackCtx.systemPromptSection).not.toContain("staging-db-port");

    // 2. Older pinned card & older preference cards MUST survive 25 newer env/pitfall cards
    await reg.upsertMemoryCard({
      scope: "global",
      category: "map",
      key: "pinned-routing-hub",
      summary: "Core pinned routing map that must never be evicted",
      content: "Always route release tasks through release-coordinator.",
      pinned: true,
      updatedAt: "2026-12-01",
      verifiedAt: "2026-12-01",
    });
    await reg.upsertMemoryCard({
      scope: "global",
      category: "preference",
      key: "reply-tone",
      summary: "Concise bilingual responses with clickable file links",
      content: "Prefer concise bullet summaries.",
      updatedAt: "2026-12-02",
      verifiedAt: "2026-12-02",
    });
    await reg.upsertMemoryCard({
      scope: "global",
      category: "preference",
      key: "pr-style",
      summary: "Always use conventional commits and squash merge",
      content: "Use feat(...), fix(...), refactor(...).",
      updatedAt: "2026-12-03",
      verifiedAt: "2026-12-03",
    });

    for (let i = 0; i < 25; i += 1) {
      await reg.upsertMemoryCard({
        scope: "global",
        category: i % 2 === 0 ? "env" : "pitfall",
        key: `churn-card-${String(i).padStart(2, "0")}`,
        summary: `Newer operational churn card #${i} describing transient runner topology and port diagnostics (${"z".repeat(45)})`,
        content: `Churn details ${i}.`,
        updatedAt: "2026-12-30",
        verifiedAt: "2026-12-30",
      });
    }

    const l4 = reg.memory.compileL4IndexSection(
      { botSlug: "ops-bot", packSlugs: ["backend-ops"] },
      { maxBytes: 2048, now: new Date("2026-12-30T00:00:00Z") },
    );
    expect(l4.byteSize).toBeLessThanOrEqual(2048);
    expect(l4.omittedCount).toBeGreaterThan(0);
    expect(l4.section).toContain("[global:map/pinned-routing-hub]");
    expect(l4.section).toContain("[global:preference/reply-tone]");
    expect(l4.section).toContain("[global:preference/pr-style]");
  });

  it("parses SKILL.md triggers cleanly and safely ignores invalid errorPatterns without crashing scanning", () => {
    const skillsDir = makeTempDir("nous-skill-triggers-");
    const skillDir = join(skillsDir, "deploy-helper");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: deploy-helper",
        "description: Safe canary rollout and rollback procedures",
        "triggers:",
        "  keywords:",
        "    - canary",
        "    - rollback",
        "  fileGlobs:",
        "    - deploy/**",
        "    - ../escape/**",
        "  errorPatterns:",
        "    - 'CrashLoopBackOff|ImagePullBackOff'",
        "    - '(a+)+$'",
        "    - '[invalid-regex'",
        "  commands:",
        "    - kubectl rollout",
        "  negativeKeywords:",
        "    - local-dev-only",
        "  injectMode: summary",
        "---",
        "# Deploy Helper",
        "Run canary health checks before promoting.",
      ].join("\n"),
      "utf-8",
    );

    const parsed = parseAndValidateSkillMarkdown(
      [
        "---",
        "name: deploy-helper",
        "description: Safe canary rollout",
        "triggers:",
        "  errorPatterns:",
        "    - 'CrashLoopBackOff'",
        "    - '(a+)+$'",
        "  injectMode: summary",
        "---",
        "Body text.",
      ].join("\n"),
    );
    expect(parsed.triggers?.errorPatterns).toEqual(["CrashLoopBackOff"]);
    expect(parsed.triggers?.injectMode).toBe("summary");
    expect(parsed.triggerWarnings?.length).toBeGreaterThan(0);

    const scanned = scanSkillsWithDiagnostics(skillsDir, "global", "skills");
    expect(scanned.invalid).toHaveLength(0);
    expect(scanned.valid).toHaveLength(1);
    expect(scanned.valid[0]?.triggers).toEqual({
      keywords: ["canary", "rollback"],
      fileGlobs: ["deploy/**"],
      errorPatterns: ["CrashLoopBackOff|ImagePullBackOff"],
      commands: ["kubectl rollout"],
      negativeKeywords: ["local-dev-only"],
      injectMode: "summary",
    });
  });

  it("ranks an exact concise memory card above a 1,500-reference mega-skill via calibrated BM25 and emits top-3 matchedReferences", () => {
    const megaRefs: string[] = [];
    for (let i = 0; i < 1500; i += 1) {
      if (i < 5) {
        megaRefs.push(`references/billing-invoice-guide-${i}.md`);
      } else {
        megaRefs.push(`references/api-endpoint-${String(i).padStart(4, "0")}.md`);
      }
    }

    const hits = searchKnowledgeIndex("billing invoice header", [
      {
        kind: "skill",
        name: "mega-enterprise-cli",
        source: "global",
        description: "All-in-one enterprise CLI suite covering 1500 modules and billing reports",
        references: megaRefs,
        body: "Use this CLI for enterprise workflows including billing and reporting.",
      },
      {
        kind: "memory",
        name: "pitfall/billing-invoice-header",
        source: "project",
        description: "Billing invoice header requires X-Billing-Tenant",
        body: "Always pass X-Billing-Tenant when querying billing invoice header APIs.",
      },
    ]);

    expect(hits.length).toBe(2);
    expect(hits[0]?.kind).toBe("memory");
    expect(hits[0]?.name).toBe("pitfall/billing-invoice-header");
    expect(hits[1]?.kind).toBe("skill");
    expect(hits[1]?.referenceCount).toBe(1500);
    expect(hits[1]?.matchedReferences?.length).toBeLessThanOrEqual(3);
    expect(hits[1]?.matchedReferences?.[0]).toContain("billing-invoice");
  });

  it("supports scopeAll cross-project, cross-pack, and cross-bot search in KnowledgeRegistry", async () => {
    const repoDir = makeTempDir("nous-scope-all-");
    const reg = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });
    await reg.init();

    await reg.upsertMemoryCard({
      scope: "project",
      scopeSlug: "proj-alpha",
      category: "env",
      key: "alpha-sentinel",
      summary: "Alpha sentinel token verification rule",
      content: "AlphaSentinelMarker991 lives in proj-alpha.",
    });
    await reg.upsertMemoryCard({
      scope: "pack",
      scopeSlug: "pack-beta",
      category: "map",
      key: "beta-sentinel",
      summary: "Beta pack sentinel mapping",
      content: "AlphaSentinelMarker991 also referenced in pack-beta.",
    });
    await reg.upsertMemoryCard({
      scope: "bot",
      scopeSlug: "bot-gamma",
      category: "pitfall",
      key: "gamma-sentinel",
      summary: "Gamma bot pitfall",
      content: "AlphaSentinelMarker991 pitfall on bot-gamma.",
    });

    // Scoped to unrelated bot-delta sees 0 of the 3 cards
    const scopedHits = reg.searchKnowledgeIndex("AlphaSentinelMarker991", {
      slug: "bot-delta",
      projectSlug: "proj-other",
    });
    expect(scopedHits).toHaveLength(0);

    // scopeAll sees all 3 across projects, packs, and bots!
    const allHits = reg.searchKnowledgeIndex(
      "AlphaSentinelMarker991",
      { slug: "bot-delta", projectSlug: "proj-other" },
      { scopeAll: true },
    );
    expect(allHits.map((h) => h.name).sort()).toEqual([
      "env/alpha-sentinel",
      "map/beta-sentinel",
      "pitfall/gamma-sentinel",
    ]);
  });
});
