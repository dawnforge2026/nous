import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMemoryPromoteDraftContent,
  KnowledgeGuardError,
  KnowledgeRegistry,
  matchesMemoryPathGlob,
  MemoryStore,
  parseAndValidateInvariants,
  parseAndValidateSkillMarkdown,
  parseMemoryCardMarkdown,
  selectRelevantMemoryCards,
  serializeMemoryCardMarkdown,
} from "./index.js";

describe("@nous/knowledge bounded state memory store & L4 turn context", () => {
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

  it("supports upsert-only state replacement (no append) with clean isolated Git commits", async () => {
    const repoDir = makeTempDir("nous-mem-upsert-");
    const reg = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });
    await reg.init();

    // Ensure no append primitive exists on MemoryStore
    expect("appendCard" in reg.memory).toBe(false);
    expect("append" in reg.memory).toBe(false);

    const first = await reg.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "staging-db",
      summary: "Staging Postgres runs on port 5433",
      content: "Primary staging DB is on localhost:5433.",
      sourceSession: "sess_1",
      now: new Date("2026-12-28T00:00:00Z"),
    });
    expect(first.commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(first.card.relativePath).toBe("global/memory/env/staging-db.md");
    expect(first.card.updatedAt).toBe("2026-12-28");

    // Upserting the same key replaces body rather than appending
    const second = await reg.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "staging-db",
      summary: "Staging Postgres moved to port 5435",
      content: "Primary staging DB migrated to localhost:5435.",
      sourceSession: "sess_2",
      now: new Date("2026-12-28T00:00:00Z"),
    });
    expect(second.commitOid).not.toBe(first.commitOid);

    const loaded = reg.readMemoryCard({ scope: "global", category: "env", key: "staging-db" });
    expect(loaded?.content).toBe("Primary staging DB migrated to localhost:5435.");
    expect(loaded?.content).not.toContain("5433");
    expect(loaded?.sourceSession).toBe("sess_2");

    const commits = await reg.logCommits(5);
    expect(commits.some((c) => c.subject.includes("memory(upsert): global env/staging-db"))).toBe(
      true,
    );

    const deleted = await reg.deleteMemoryCard({
      scope: "global",
      category: "env",
      key: "staging-db",
      reason: "Cluster retired",
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.relativePath).toBe("global/memory/env/staging-db.md");
    expect(reg.readMemoryCard({ scope: "global", category: "env", key: "staging-db" })).toBeNull();
  });

  it("enforces 2048-byte body cap, 160-char summary cap, secret scanning, and per-scope/pitfall quotas", async () => {
    const repoDir = makeTempDir("nous-mem-quota-");
    const store = new MemoryStore(repoDir, {
      quotas: { global: 3, project: 2, bot: 2, pitfallPerScope: 1 },
    });

    // 2048B body cap (including multi-byte UTF-8)
    const oversizedBody = "a".repeat(2049);
    await expect(
      store.upsertCard({
        scope: "global",
        category: "map",
        key: "too-big",
        summary: "Oversized card",
        content: oversizedBody,
      }),
    ).rejects.toMatchObject({ code: "MEMORY_CARD_BYTES_EXCEEDED" });

    // Multi-byte UTF-8 > 2048 bytes even though char length < 2048
    const oversizedCjk = "中".repeat(700); // 2100 UTF-8 bytes
    await expect(
      store.upsertCard({
        scope: "global",
        category: "map",
        key: "too-big-cjk",
        summary: "Oversized CJK card",
        content: oversizedCjk,
      }),
    ).rejects.toMatchObject({ code: "MEMORY_CARD_BYTES_EXCEEDED" });

    // 160-char summary cap
    await expect(
      store.upsertCard({
        scope: "global",
        category: "map",
        key: "long-summary",
        summary: "x".repeat(161),
        content: "Valid body",
      }),
    ).rejects.toMatchObject({ code: "INVALID_MEMORY_SUMMARY" });

    // Secret guard (constructed dynamically so static DLP stays clean)
    const fakeSecret = ["ghp", "abcdef1234567890abcdef1234567890abcd"].join("_");
    await expect(
      store.upsertCard({
        scope: "global",
        category: "env",
        key: "secret-leak",
        summary: "Do not allow secrets",
        content: `Token is ${fakeSecret}`,
      }),
    ).rejects.toMatchObject({ code: "SECRET_DETECTED" });

    // Pitfall quota = 1
    await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "pitfall",
      key: "pitfall-1",
      summary: "First pitfall",
      content: "Details 1",
    });
    await expect(
      store.upsertCard({
        scope: "bot",
        scopeSlug: "coder",
        category: "pitfall",
        key: "pitfall-2",
        summary: "Second pitfall exceeds pitfallPerScope",
        content: "Details 2",
      }),
    ).rejects.toMatchObject({ code: "MEMORY_QUOTA_EXCEEDED" });

    // Updating existing pitfall in-place is still permitted at capacity
    await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "pitfall",
      key: "pitfall-1",
      summary: "Updated first pitfall",
      content: "Updated details 1",
    });

    // Total bot scope quota = 2 (1 pitfall + 1 map = 2)
    await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "map",
      key: "map-1",
      summary: "Repo layout",
      content: "Layout details",
    });
    await expect(
      store.upsertCard({
        scope: "bot",
        scopeSlug: "coder",
        category: "env",
        key: "env-1",
        summary: "Exceeds total bot quota",
        content: "Env details",
      }),
    ).rejects.toMatchObject({ code: "MEMORY_QUOTA_EXCEEDED" });

    // Deleting frees a slot
    await store.deleteCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "map",
      key: "map-1",
      reason: "Merged",
    });
    const inserted = await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "env",
      key: "env-1",
      summary: "Now fits after delete",
      content: "Env details",
    });
    expect(inserted.card.key).toBe("env-1");
  });

  it("rejects symlink escapes and path traversal on read/upsert/delete", async () => {
    const base = makeTempDir("nous-mem-symlink-");
    const repoDir = join(base, "knowledge");
    const outsideDir = join(base, "outside");
    mkdirSync(join(repoDir, "global", "memory", "env"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "secret.md");
    writeFileSync(
      outsideFile,
      "---\nkey: escaped\ncategory: env\nsummary: Outside\nupdated_at: 2026-12-28\nverified_at: 2026-12-28\n---\nOutside body\n",
      "utf-8",
    );
    symlinkSync(outsideFile, join(repoDir, "global", "memory", "env", "escaped.md"));

    const store = new MemoryStore(repoDir);

    // Listing skips symlinked card files safely
    expect(store.listCards({ scope: "global" })).toEqual([]);

    // Explicit read/upsert/delete reject symlink
    expect(() =>
      store.readCard({ scope: "global", category: "env", key: "escaped" }),
    ).toThrow(KnowledgeGuardError);
    await expect(
      store.upsertCard({
        scope: "global",
        category: "env",
        key: "escaped",
        summary: "Attempt overwrite",
        content: "Should fail",
      }),
    ).rejects.toMatchObject({ code: "INVALID_KNOWLEDGE_PATH" });
    await expect(
      store.deleteCard({ scope: "global", category: "env", key: "escaped" }),
    ).rejects.toMatchObject({ code: "INVALID_KNOWLEDGE_PATH" });

    // Key traversal rejected
    expect(() =>
      store.readCard({ scope: "global", category: "env", key: "../outside" }),
    ).toThrow(KnowledgeGuardError);
  });

  it("handles TTL expiry, L4 Turn 1 index 2048B budget & priority ordering, unified search, and promote drafts", async () => {
    const repoDir = makeTempDir("nous-mem-l4-");
    const reg = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });
    await reg.init();

    // 0 memory cards -> L4 section omitted cleanly
    const emptyCtx = reg.compileTurnContext({ slug: "coder", projectSlug: "nous" });
    expect(emptyCtx.systemPromptSection).not.toContain("## L4 · Active Memory Index");
    expect(emptyCtx.memoryIndex).toBeUndefined();

    // Expired card (updated 2026-11-01, ttl_days 7 -> expired on 2026-11-08)
    await reg.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "temp-freeze",
      summary: "Temporary release freeze",
      content: "Do not deploy during freeze.",
      ttlDays: 7,
      updatedAt: "2026-11-01",
      verifiedAt: "2026-11-01",
      now: new Date("2026-11-01T00:00:00Z"),
    });

    // Active global, project, and bot cards
    await reg.upsertMemoryCard({
      scope: "global",
      category: "preference",
      key: "reply-style",
      summary: "Prefer concise bullet summaries with clickable file links",
      content: "Keep responses concise and structured.",
      now: new Date("2026-12-28T00:00:00Z"),
    });
    await reg.upsertMemoryCard({
      scope: "project",
      scopeSlug: "nous",
      category: "map",
      key: "core-architecture",
      summary: "Hub SQLite WAL state machine lives in packages/core-engine",
      content: "Layer 0 protocol, Layer 1 core-engine/knowledge, Layer 3 hub/web.",
      now: new Date("2026-12-28T00:00:00Z"),
    });
    await reg.upsertMemoryCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "pitfall",
      key: "windows-ebusy",
      summary: "Always await child close after killProcessTree before rmSync",
      content: "Windows holds directory handles until subprocess close event fires.",
      now: new Date("2026-12-28T00:00:00Z"),
    });

    // Expired card excluded from active list and Turn 1 L4 index, visible when includeExpired=true
    const activeCards = reg.listMemoryCards({ scope: "all", includeExpired: false });
    expect(activeCards.map((c) => c.key)).not.toContain("temp-freeze");
    const allCards = reg.listMemoryCards({ scope: "all", includeExpired: true });
    expect(allCards.find((c) => c.key === "temp-freeze")?.isExpired).toBe(true);

    // Turn 1 context includes L4 section ordered bot > project > global
    const compiled = reg.compileTurnContext({ slug: "coder", projectSlug: "nous" });
    expect(compiled.systemPromptSection).toContain("## L4 · Active Memory Index (Read on Demand)");
    expect(compiled.systemPromptSection).not.toContain("temp-freeze");
    const botPos = compiled.systemPromptSection.indexOf("[bot:pitfall/windows-ebusy]");
    const projPos = compiled.systemPromptSection.indexOf("[project:map/core-architecture]");
    const globPos = compiled.systemPromptSection.indexOf("[global:preference/reply-style]");
    expect(botPos).toBeGreaterThan(-1);
    expect(projPos).toBeGreaterThan(botPos);
    expect(globPos).toBeGreaterThan(projPos);

    // Unified searchKnowledgeIndex finds active memory cards and excludes expired ones
    const hits = reg.searchKnowledgeIndex("killProcessTree Windows", {
      slug: "coder",
      projectSlug: "nous",
    });
    expect(hits.some((h) => h.kind === "memory" && h.name === "pitfall/windows-ebusy")).toBe(true);
    const expiredHits = reg.searchKnowledgeIndex("release freeze", {
      slug: "coder",
      projectSlug: "nous",
    });
    expect(expiredHits.some((h) => h.name === "env/temp-freeze")).toBe(false);

    // L4 2048-byte budget cap with omission footer
    for (let i = 0; i < 20; i++) {
      await reg.upsertMemoryCard({
        scope: "global",
        category: "map",
        key: `module-card-${String(i).padStart(2, "0")}`,
        summary: `Module ${i} architectural map covering routing, middleware, storage, and synchronization details (${"x".repeat(40)})`,
        content: `Detailed module ${i} documentation.`,
        now: new Date("2026-12-28T00:00:00Z"),
      });
    }
    const l4 = reg.memory.compileL4IndexSection(
      { botSlug: "coder", projectSlug: "nous" },
      { maxBytes: 2048, now: new Date("2026-12-28T00:00:00Z") },
    );
    expect(l4.byteSize).toBeLessThanOrEqual(2048);
    expect(l4.omittedCount).toBeGreaterThan(0);
    expect(l4.section).toContain("nous_memory_read");
    expect(l4.section).toContain("nous_knowledge_search");

    // Promote helpers produce valid SKILL.md and INVARIANTS line
    const pitfallCard = reg.readMemoryCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "pitfall",
      key: "windows-ebusy",
    })!;
    const skillDraft = buildMemoryPromoteDraftContent(pitfallCard, "skill", {
      today: "2026-12-28",
    });
    expect(() => parseAndValidateSkillMarkdown(skillDraft.contentMd)).not.toThrow();

    const invDraft = buildMemoryPromoteDraftContent(pitfallCard, "invariant", {
      today: "2026-12-28",
    });
    const parsedInv = parseAndValidateInvariants(invDraft.contentMd);
    expect(parsedInv.entries).toHaveLength(1);
    expect(parsedInv.entries[0]?.verifiedAt).toBe("2026-12-28");
  });

  it("round-trips pathGlobs and stageTags through YAML frontmatter while keeping legacy cards identical", async () => {
    const repoDir = makeTempDir("nous-mem-path-meta-");
    const store = new MemoryStore(repoDir);

    const legacySerialized = serializeMemoryCardMarkdown({
      key: "legacy-note",
      category: "env",
      summary: "Legacy card without pathGlobs or stageTags",
      updatedAt: "2026-12-29",
      verifiedAt: "2026-12-29",
      content: "Plain body without path or stage metadata.",
    });
    expect(legacySerialized.markdown).not.toContain("path_globs");
    expect(legacySerialized.markdown).not.toContain("stage_tags");
    const legacyParsed = parseMemoryCardMarkdown(legacySerialized.markdown);
    expect(legacyParsed.pathGlobs).toBeUndefined();
    expect(legacyParsed.stageTags).toBeUndefined();

    const upsertRes = await store.upsertCard({
      scope: "project",
      scopeSlug: "nous",
      category: "pitfall",
      key: "web-sandbox-rule",
      summary: "Keep InlineVisualCard sandbox strict without allow-same-origin",
      content: "InlineVisualCard must keep sandbox=allow-scripts only.",
      pathGlobs: ["apps/web/**", "apps/web/src/components/InlineVisualCard.tsx"],
      stageTags: ["Dev", "QA"],
      now: new Date("2026-12-29T00:00:00Z"),
    });
    expect(upsertRes.card.pathGlobs).toEqual([
      "apps/web/**",
      "apps/web/src/components/InlineVisualCard.tsx",
    ]);
    expect(upsertRes.card.stageTags).toEqual(["dev", "qa"]);

    const loaded = store.readCard({
      scope: "project",
      scopeSlug: "nous",
      category: "pitfall",
      key: "web-sandbox-rule",
    });
    expect(loaded?.pathGlobs).toEqual([
      "apps/web/**",
      "apps/web/src/components/InlineVisualCard.tsx",
    ]);
    expect(loaded?.stageTags).toEqual(["dev", "qa"]);

    // Unsafe pathGlobs rejected on upsert
    await expect(
      store.upsertCard({
        scope: "project",
        scopeSlug: "nous",
        category: "map",
        key: "bad-glob",
        summary: "Unsafe glob",
        content: "Should fail",
        pathGlobs: ["../secrets/**"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_MEMORY_FRONTMATTER" });
  });

  it("matches relative/absolute paths safely and scores selectRelevantMemoryCards in deterministic priority order within byte budget", async () => {
    expect(matchesMemoryPathGlob("apps/web/src/App.tsx", "apps/web/**")).toBe(true);
    expect(matchesMemoryPathGlob("apps/web", "apps/web/**")).toBe(true);
    expect(matchesMemoryPathGlob("apps/web-legacy/src/App.tsx", "apps/web/**")).toBe(false);
    expect(
      matchesMemoryPathGlob(
        "/workspace/repo/worktrees/feat-1/packages/protocol/src/knowledge.ts",
        "packages/protocol/**",
      ),
    ).toBe(true);
    expect(matchesMemoryPathGlob("packages/protocol/src/knowledge.ts", "packages/protocol/src/*.ts")).toBe(
      true,
    );
    expect(matchesMemoryPathGlob("apps/hub/src/context.ts", "../escape/**")).toBe(false);

    const repoDir = makeTempDir("nous-mem-select-");
    const store = new MemoryStore(repoDir);
    const now = new Date("2026-12-29T00:00:00Z");

    await store.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "global-pitfall",
      summary: "Global pitfall baseline",
      content: "Global pitfall details.",
      now,
    });
    await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "map",
      key: "bot-map",
      summary: "Bot map baseline",
      content: "Bot map details.",
      now,
    });
    await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "pitfall",
      key: "bot-pitfall",
      summary: "Bot pitfall baseline",
      content: "Bot pitfall details.",
      now,
    });
    await store.upsertCard({
      scope: "project",
      scopeSlug: "nous",
      category: "map",
      key: "proj-map",
      summary: "Project map baseline",
      content: "Project map details.",
      now,
    });
    await store.upsertCard({
      scope: "project",
      scopeSlug: "nous",
      category: "pitfall",
      key: "proj-pitfall",
      summary: "Project pitfall baseline",
      content: "Project pitfall details.",
      now,
    });
    await store.upsertCard({
      scope: "bot",
      scopeSlug: "coder",
      category: "env",
      key: "qa-stage-card",
      summary: "QA stage checklist",
      content: "Always run targeted black-box E2E checks.",
      stageTags: ["qa"],
      now,
    });
    await store.upsertCard({
      scope: "project",
      scopeSlug: "nous",
      category: "map",
      key: "protocol-glob-card",
      summary: "Protocol glob match",
      content: "Schemas live in packages/protocol/src.",
      pathGlobs: ["packages/protocol/**"],
      now,
    });
    await store.upsertCard({
      scope: "project",
      scopeSlug: "nous",
      category: "pitfall",
      key: "protocol-exact-card",
      summary: "Exact file pitfall",
      content: "knowledge.ts requires Zod v4 schemas.",
      pathGlobs: ["packages/protocol/src/knowledge.ts"],
      now,
    });
    // Card from a different project must be ignored
    await store.upsertCard({
      scope: "project",
      scopeSlug: "other-project",
      category: "pitfall",
      key: "wrong-project-card",
      summary: "Must not leak across projects",
      content: "Other project secret map.",
      pathGlobs: ["packages/protocol/src/knowledge.ts"],
      now,
    });

    const selected = selectRelevantMemoryCards({
      store,
      projectSlug: "nous",
      botSlug: "coder",
      stageTag: "qa",
      targetPaths: ["packages/protocol/src/knowledge.ts"],
      maxCards: 8,
      maxBytes: 4096,
      now,
    });

    expect(selected.cards.map((c) => c.key)).toEqual([
      "protocol-exact-card",
      "protocol-glob-card",
      "qa-stage-card",
      "proj-pitfall",
      "proj-map",
      "bot-pitfall",
      "bot-map",
      "global-pitfall",
    ]);
    expect(selected.cards.map((c) => c.key)).not.toContain("wrong-project-card");
    expect(selected.matches[0]?.matchedPathGlobs).toEqual(["packages/protocol/src/knowledge.ts"]);
    expect(selected.matches[2]?.matchedStageTag).toBe("qa");

    // Byte budget enforcement
    const tightlyCapped = store.selectRelevantMemoryCards({
      projectSlug: "nous",
      botSlug: "coder",
      stageTag: "qa",
      targetPaths: ["packages/protocol/src/knowledge.ts"],
      maxCards: 8,
      maxBytes: 220,
      now,
    });
    expect(tightlyCapped.cards.length).toBeGreaterThanOrEqual(1);
    expect(tightlyCapped.cards.length).toBeLessThan(8);
    expect(tightlyCapped.totalBytes).toBeLessThanOrEqual(220);
    expect(tightlyCapped.cards[0]?.key).toBe("protocol-exact-card");
  });
});
