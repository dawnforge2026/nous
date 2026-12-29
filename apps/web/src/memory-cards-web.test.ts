import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  classifyKnowledgeCommit,
  countDiagnosticsIssues,
  formatScopeLabel,
  KnowledgeHistoryAndDoctorPanel,
} from "./components/KnowledgeHistoryAndDoctorPanel.js";
import {
  computeExpiryStatus,
  computeUtf8ByteLength,
  evaluateMemoryByteBudget,
  evaluateMemoryQuotaStatus,
  filterMemoryCards,
  MEMORY_CARD_MAX_BYTES,
  MEMORY_SUMMARY_MAX_CHARS,
  MemoryCardsPanel,
  selectActiveMemoryQuota,
  shouldHandleMemoryShortcut,
} from "./components/MemoryCardsPanel.js";
import {
  buildMemoryCardPath,
  buildMemoryListPath,
  deleteMemoryCard,
  fetchMemoryCard,
  fetchMemoryCards,
  promoteMemoryCard,
  upsertMemoryCard,
  type KnowledgeCommitDiff,
  type KnowledgeDiagnosticsResult,
  type KnowledgeHistoryEntry,
  type MemoryCardDetail,
  type MemoryCardRecord,
  type MemoryListResult,
  type SkillDraftRecord,
} from "./lib/api.js";

const srcRoot = dirname(fileURLToPath(import.meta.url));

const sampleCards: MemoryCardRecord[] = [
  {
    scope: "global",
    scopeId: null,
    scopeLabel: "全局",
    category: "preference",
    key: "ts-esm-imports",
    relativePath: "global/memory/preference/ts-esm-imports.md",
    summary: "All relative TS imports must end with .js under NodeNext.",
    updatedAt: "2026-12-27T10:00:00.000Z",
    verifiedAt: "2026-12-27T10:00:00.000Z",
    ttlDays: null,
    expiresAt: null,
    isExpired: false,
    isStale: false,
    sourceSession: "sess_abc12345",
    byteSize: 412,
    hitCount: 14,
    lastHitAt: 1798350000000,
  },
  {
    scope: "project",
    scopeId: "proj-core",
    scopeLabel: "项目 · Core Repo",
    category: "pitfall",
    key: "win-ebusy-cleanup",
    relativePath: "projects/proj-core/memory/pitfall/win-ebusy-cleanup.md",
    summary: "Await child close after killProcessTree before rmSync on Windows.",
    updatedAt: "2026-12-20T08:00:00.000Z",
    verifiedAt: "2026-10-01T08:00:00.000Z",
    ttlDays: 30,
    expiresAt: "2026-12-30T08:00:00.000Z",
    isExpired: false,
    isStale: true,
    sourceSession: null,
    byteSize: 1720,
    hitCount: 0,
    lastHitAt: null,
  },
  {
    scope: "bot",
    scopeId: "bot-coder",
    scopeLabel: "Bot · Coder",
    category: "env",
    key: "pnpm-offline-store",
    relativePath: "bots/coder/memory/env/pnpm-offline-store.md",
    summary: "Use pnpm install --frozen-lockfile --prefer-offline in worktrees.",
    updatedAt: "2026-12-01T08:00:00.000Z",
    verifiedAt: "2026-12-01T08:00:00.000Z",
    ttlDays: 7,
    expiresAt: "2026-12-08T08:00:00.000Z",
    isExpired: true,
    isStale: false,
    sourceSession: "sess_def67890",
    byteSize: 280,
    hitCount: 5,
    lastHitAt: 1796500000000,
  },
];

const sampleDetail: MemoryCardDetail = {
  ...sampleCards[0]!,
  content: "# ESM Imports\n\nAlways append `.js` for local TypeScript imports under `NodeNext`.\n",
};

const sampleListData: MemoryListResult = {
  cards: sampleCards,
  quotas: {
    global: { label: "全局 (Global)", used: 16, limit: 20, pitfallUsed: 5, pitfallLimit: 5 },
    projects: {
      "proj-core": { label: "项目 · Core Repo", used: 4, limit: 20, pitfallUsed: 1, pitfallLimit: 5 },
    },
    bots: {
      "bot-coder": { label: "Bot · Coder", used: 9, limit: 20, pitfallUsed: 2, pitfallLimit: 5 },
    },
  },
};

const samplePromotedDraft: SkillDraftRecord = {
  id: "draft_mem_001",
  kind: "skill",
  sourceSession: "memory:global/preference/ts-esm-imports",
  title: "Enforce NodeNext .js relative imports",
  contentMd: "# Skill\nAlways append .js on relative imports.",
  status: "proposed",
  createdAt: 1798360000000,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Memory Cards API client contract", () => {
  it("builds exact REST URLs and query parameters for memory list and card endpoints", () => {
    expect(
      buildMemoryListPath({
        scope: "project",
        projectId: "proj-1",
        botId: "bot-1",
        category: "pitfall",
        includeExpired: true,
      }),
    ).toBe(
      "/api/v1/knowledge/memory?scope=project&projectId=proj-1&botId=bot-1&category=pitfall&includeExpired=true",
    );

    expect(buildMemoryListPath()).toBe("/api/v1/knowledge/memory?scope=all&includeExpired=false");

    expect(
      buildMemoryCardPath(
        {
          scope: "bot",
          category: "env",
          key: "pnpm-offline",
          botId: "bot-dev",
        },
        { reason: "obsolete" },
      ),
    ).toBe(
      "/api/v1/knowledge/memory/card?scope=bot&category=env&key=pnpm-offline&botId=bot-dev&reason=obsolete",
    );
  });

  it("executes GET/PUT/DELETE/POST calls against pinned routes and handles older Hub 404 gracefully", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    // 1. Older Hub 404 fallback on list
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Not Found" }), { status: 404 }),
    );
    const fallback = await fetchMemoryCards("http://127.0.0.1:8787", { scope: "all" });
    expect(fallback.unsupported).toBe(true);
    expect(fallback.cards).toEqual([]);
    expect(fallback.quotas.global.used).toBe(0);

    // 2. GET card detail
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ card: sampleDetail }), { status: 200 }),
    );
    const detailRes = await fetchMemoryCard("http://127.0.0.1:8787", {
      scope: "global",
      category: "preference",
      key: "ts-esm-imports",
    });
    expect(detailRes.card.key).toBe("ts-esm-imports");
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "http://127.0.0.1:8787/api/v1/knowledge/memory/card?scope=global&category=preference&key=ts-esm-imports",
    );

    // 3. PUT upsert card
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ card: sampleDetail, commitOid: "abc1234567" }), {
        status: 200,
      }),
    );
    const upsertRes = await upsertMemoryCard("http://127.0.0.1:8787", {
      scope: "project",
      projectId: "proj-core",
      category: "pitfall",
      key: "win-ebusy-cleanup",
      summary: "Await close before rmSync",
      content: "Details",
      ttlDays: 30,
      commitMessage: "memory(project): update win-ebusy-cleanup",
    });
    expect(upsertRes.commitOid).toBe("abc1234567");
    const upsertCall = fetchMock.mock.calls[2];
    expect(upsertCall?.[0]).toBe("http://127.0.0.1:8787/api/v1/knowledge/memory/card");
    expect(upsertCall?.[1]?.method).toBe("PUT");
    expect(JSON.parse(String(upsertCall?.[1]?.body))).toEqual({
      scope: "project",
      projectId: "proj-core",
      category: "pitfall",
      key: "win-ebusy-cleanup",
      summary: "Await close before rmSync",
      content: "Details",
      ttlDays: 30,
      commitMessage: "memory(project): update win-ebusy-cleanup",
    });

    // 4. DELETE card with reason
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          commitOid: "del9876543",
          relativePath: "global/memory/preference/ts-esm-imports.md",
        }),
        { status: 200 },
      ),
    );
    const deleteRes = await deleteMemoryCard("http://127.0.0.1:8787", {
      scope: "global",
      category: "preference",
      key: "ts-esm-imports",
      reason: "promoted_to_skill",
    });
    expect(deleteRes.ok).toBe(true);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      "http://127.0.0.1:8787/api/v1/knowledge/memory/card?scope=global&category=preference&key=ts-esm-imports&reason=promoted_to_skill",
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("DELETE");

    // 5. POST promote card to skill/invariant draft
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ draft: samplePromotedDraft }), { status: 200 }),
    );
    const promoteRes = await promoteMemoryCard("http://127.0.0.1:8787", {
      scope: "global",
      category: "preference",
      key: "ts-esm-imports",
      targetKind: "skill",
      title: "Enforce NodeNext .js relative imports",
    });
    expect(promoteRes.draft.id).toBe("draft_mem_001");
    const promoteCall = fetchMock.mock.calls[4];
    expect(promoteCall?.[0]).toBe("http://127.0.0.1:8787/api/v1/knowledge/memory/promote");
    expect(promoteCall?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(promoteCall?.[1]?.body))).toEqual({
      scope: "global",
      category: "preference",
      key: "ts-esm-imports",
      targetKind: "skill",
      title: "Enforce NodeNext .js relative imports",
    });
  });
});

describe("Memory Cards budget, quota, expiry, search, and CJK IME safety helpers", () => {
  it("computes UTF-8 byte lengths accurately for ASCII and CJK and enforces the 2048 B cap", () => {
    expect(computeUtf8ByteLength("abc")).toBe(3);
    // Each CJK ideograph is 3 UTF-8 bytes
    expect(computeUtf8ByteLength("现态记忆")).toBe(12);

    const okBudget = evaluateMemoryByteBudget("hello world");
    expect(okBudget.level).toBe("ok");
    expect(okBudget.overCap).toBe(false);
    expect(okBudget.maxBytes).toBe(MEMORY_CARD_MAX_BYTES);

    const warnBudget = evaluateMemoryByteBudget("a".repeat(1700));
    expect(warnBudget.level).toBe("warn");
    expect(warnBudget.overCap).toBe(false);

    const overBudget = evaluateMemoryByteBudget("测".repeat(683)); // 683 * 3 = 2049 B > 2048 B
    expect(overBudget.byteSize).toBe(2049);
    expect(overBudget.level).toBe("danger");
    expect(overBudget.overCap).toBe(true);
  });

  it("evaluates amber (>=80%) and red (100%) quota thresholds and resolves active scope quotas", () => {
    const okQ = evaluateMemoryQuotaStatus({ used: 5, limit: 20, pitfallUsed: 1, pitfallLimit: 5 });
    expect(okQ.totalLevel).toBe("ok");
    expect(okQ.pitfallLevel).toBe("ok");
    expect(okQ.overallLevel).toBe("ok");

    const warnQ = evaluateMemoryQuotaStatus({ used: 16, limit: 20, pitfallUsed: 2, pitfallLimit: 5 });
    expect(warnQ.totalLevel).toBe("warn");
    expect(warnQ.pitfallLevel).toBe("ok");
    expect(warnQ.overallLevel).toBe("warn");

    const dangerQ = evaluateMemoryQuotaStatus({ used: 16, limit: 20, pitfallUsed: 5, pitfallLimit: 5 });
    expect(dangerQ.totalLevel).toBe("warn");
    expect(dangerQ.pitfallLevel).toBe("danger");
    expect(dangerQ.overallLevel).toBe("danger");

    const activeGlobal = selectActiveMemoryQuota(sampleListData.quotas, {
      scopeFilter: "global",
      botId: null,
      selectedProjectId: "",
      selectedBotId: "",
    });
    expect(activeGlobal.quota.used).toBe(16);

    const activeProject = selectActiveMemoryQuota(sampleListData.quotas, {
      scopeFilter: "project",
      botId: "bot-coder",
      selectedProjectId: "proj-core",
      selectedBotId: "",
    });
    expect(activeProject.label).toContain("Core Repo");
    expect(activeProject.quota.used).toBe(4);
  });

  it("computes expiry/stale statuses and filters cards by category and search query", () => {
    const now = Date.parse("2026-12-28T08:00:00.000Z");
    expect(computeExpiryStatus(sampleCards[2]!, now).kind).toBe("expired");
    expect(computeExpiryStatus(sampleCards[1]!, now)).toMatchObject({
      kind: "expiring",
      remainingDays: 2,
      label: "剩余 2 天",
    });
    expect(
      computeExpiryStatus({ expiresAt: null, isExpired: false, isStale: true }, now),
    ).toMatchObject({
      kind: "stale",
      label: "待复核 stale",
    });

    expect(filterMemoryCards(sampleCards, { category: "pitfall" })).toHaveLength(1);
    expect(filterMemoryCards(sampleCards, { query: "NodeNext" }).map((c) => c.key)).toEqual([
      "ts-esm-imports",
    ]);
    expect(filterMemoryCards(sampleCards, { query: "避坑" }).map((c) => c.key)).toEqual([
      "win-ebusy-cleanup",
    ]);
  });

  it("guards keyboard shortcuts strictly against CJK IME composition and WKWebView post-composition ghost Enter", () => {
    // Active composition (standard browsers, keyCode 229, Process key)
    expect(shouldHandleMemoryShortcut({ key: "Enter", isComposing: true }, "submit_enter")).toBe(
      false,
    );
    expect(shouldHandleMemoryShortcut({ key: "Enter", keyCode: 229 }, "submit_enter")).toBe(false);
    expect(shouldHandleMemoryShortcut({ key: "Process" }, "submit_enter")).toBe(false);
    expect(
      shouldHandleMemoryShortcut({ key: "s", metaKey: true, isComposing: true }, "save"),
    ).toBe(false);

    // Safari / macOS WKWebView ghost Enter within 80ms after compositionend
    expect(
      shouldHandleMemoryShortcut(
        { key: "Enter", isComposing: false },
        "submit_enter",
        { composing: false, lastCompositionEndAt: 1000, now: 1045 },
      ),
    ).toBe(false);

    // Normal Enter & Cmd/Ctrl+S outside composition
    expect(
      shouldHandleMemoryShortcut(
        { key: "Enter", isComposing: false },
        "submit_enter",
        { composing: false, lastCompositionEndAt: 1000, now: 1200 },
      ),
    ).toBe(true);
    expect(
      shouldHandleMemoryShortcut({ key: "s", ctrlKey: true, isComposing: false }, "save"),
    ).toBe(true);

    // Static verification that MemoryCardsPanel wires useImeCompositionGuard across inputs
    const panelSrc = readFileSync(join(srcRoot, "components", "MemoryCardsPanel.tsx"), "utf8");
    expect(panelSrc).toContain("useImeCompositionGuard");
    expect(panelSrc).toContain("ime.compositionProps");
    expect(panelSrc).toContain("isImeEnterOrComposing");
  });
});

describe("MemoryCardsPanel SSR rendering & Promote-to-Draft UI", () => {
  it("renders scope tabs, category filters, quota bars, card metadata, byte budget, and Promote feedback banner", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(MemoryCardsPanel, {
          hubUrl: "http://127.0.0.1:8787",
          botId: "bot-coder",
          theme: "light",
          initialScope: "global",
          initialData: sampleListData,
          initialSelectedDetail: sampleDetail,
          initialPromoteResult: samplePromotedDraft,
        }),
      ),
    );

    expect(html).toContain('data-testid="memory-cards-panel"');
    expect(html).toContain('data-testid="memory-scope-all"');
    expect(html).toContain('data-testid="memory-scope-global"');
    expect(html).toContain('data-testid="memory-scope-project"');
    expect(html).toContain('data-testid="memory-scope-bot"');
    expect(html).toContain("当前 Bot");

    // Category pills
    expect(html).toContain('data-testid="memory-cat-preference"');
    expect(html).toContain('data-testid="memory-cat-env"');
    expect(html).toContain('data-testid="memory-cat-map"');
    expect(html).toContain('data-testid="memory-cat-pitfall"');

    // Quota bar shows amber/red levels for global (16/20 warn, 5/5 danger)
    expect(html).toContain('data-testid="memory-quota-bar"');
    expect(html).toContain('data-quota-level="danger"');
    expect(html).toContain("16 / 20");
    expect(html).toContain("5 / 5");

    // Card items metadata
    expect(html).toContain("ts-esm-imports");
    expect(html).toContain("win-ebusy-cleanup");
    expect(html).toContain("命中 14");
    expect(html).toContain("412 B / 2048 B");

    // Detail inspector counters and Promote actions
    expect(html).toContain(` / ${MEMORY_SUMMARY_MAX_CHARS}`);
    expect(html).toContain('data-testid="memory-byte-counter"');
    expect(html).toContain('data-testid="memory-promote-skill-btn"');
    expect(html).toContain('data-testid="memory-promote-invariant-btn"');
    expect(html).toContain('data-testid="memory-delete-btn"');
    expect(html).toContain('data-testid="memory-save-btn"');

    // Promote feedback banner linking to Needs You
    expect(html).toContain('data-testid="memory-promote-feedback-banner"');
    expect(html).toContain("Enforce NodeNext .js relative imports");
    expect(html).toContain('data-testid="memory-promote-needs-you-link"');
    expect(html).toContain('href="#/needs-you"');
  });

  it("renders graceful 404 unsupported Hub notice without crashing", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(MemoryCardsPanel, {
          hubUrl: "http://127.0.0.1:8787",
          botId: null,
          theme: "dark",
          initialData: {
            cards: [],
            quotas: {
              global: { used: 0, limit: 20, pitfallUsed: 0, pitfallLimit: 5 },
              projects: {},
              bots: {},
            },
            unsupported: true,
          },
        }),
      ),
    );

    expect(html).toContain('data-testid="memory-unsupported-banner"');
    expect(html).toContain("HTTP 404");
  });
});

describe("KnowledgeHistoryAndDoctorPanel Memory & Combined Invariants Integration", () => {
  const memoryHistory: KnowledgeHistoryEntry[] = [
    {
      sha: "mem111122223333",
      shortSha: "mem1111",
      message: "memory(consolidate): merge 2 env cards and expire stale tip",
      authorName: "Nous Memory",
      authoredAtMs: Date.now() - 120_000,
      filesChanged: ["global/memory/env/node-version.md"],
    },
    {
      sha: "mem444455556666",
      shortSha: "mem4444",
      message: "memory(project): upsert pitfall/win-ebusy-cleanup",
      authorName: "Nous Memory",
      authoredAtMs: Date.now() - 600_000,
      filesChanged: ["projects/proj-core/memory/pitfall/win-ebusy-cleanup.md"],
    },
  ];

  const memoryDiff: KnowledgeCommitDiff = {
    sha: "mem111122223333",
    shortSha: "mem1111",
    message: "memory(consolidate): merge 2 env cards and expire stale tip",
    authorName: "Nous Memory",
    authoredAtMs: Date.now() - 120_000,
    filesChanged: ["global/memory/env/node-version.md"],
    diff: "@@ -1 +1 @@\n-Node 20\n+Node >= 22.12.0\n",
  };

  const fullDiagnostics: KnowledgeDiagnosticsResult = {
    invalidSkills: [],
    shadowedSkills: [],
    staleInvariants: [],
    totalSkills: 5,
    totalInvariants: 8,
    healthy: false,
    staleInvariantDays: 90,
    memoryDiagnostics: {
      totalCards: 12,
      expiredCards: [
        {
          scope: "bot",
          scopeId: "bot-coder",
          category: "env",
          key: "old-temp-port",
          expiresAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      staleCards: [
        {
          scope: "project",
          scopeId: "proj-core",
          category: "pitfall",
          key: "legacy-build-flag",
          verifiedAt: "2026-08-10T00:00:00.000Z",
          ageDays: 140,
          hitCount: 0,
        },
      ],
      quotaWarnings: [
        {
          scope: "global",
          scopeId: null,
          used: 18,
          limit: 20,
        },
      ],
    },
    combinedInvariantsWarnings: [
      {
        scope: "bot:coder",
        byteSize: 4200,
        maxBytes: 4096,
        count: 32,
        maxCount: 30,
      },
    ],
  };

  it("classifies memory(...) and memory(consolidate): commits and badges them in History with Revert support", () => {
    expect(classifyKnowledgeCommit("memory(consolidate): prune expired cards")).toEqual({
      kind: "memory_consolidate",
      badgeLabel: "记忆整合",
    });
    expect(classifyKnowledgeCommit("memory(global): upsert preference/style")).toEqual({
      kind: "memory",
      badgeLabel: "现态记忆",
    });
    expect(classifyKnowledgeCommit("Revert \"memory(global): upsert\"")).toEqual({
      kind: "revert",
      badgeLabel: "回滚",
    });
    expect(classifyKnowledgeCommit("knowledge(bot): update SOUL.md")).toEqual({
      kind: "normal",
      badgeLabel: null,
    });

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          initialTab: "history",
          initialHistory: memoryHistory,
          initialDiff: memoryDiff,
          initialDiagnostics: fullDiagnostics,
        }),
      ),
    );

    expect(html).toContain('data-commit-kind="memory_consolidate"');
    expect(html).toContain('data-commit-kind="memory"');
    expect(html).toContain('data-testid="knowledge-commit-memory-badge"');
    expect(html).toContain('data-testid="knowledge-diff-memory-badge"');
    expect(html).toContain("记忆整合");
    expect(html).toContain("现态记忆");
    expect(html).toContain('data-testid="knowledge-revert-btn"');
  });

  it("renders optional memoryDiagnostics & combinedInvariantsWarnings in Doctor and stays graceful when omitted", () => {
    expect(countDiagnosticsIssues(fullDiagnostics)).toBe(4);
    expect(formatScopeLabel("project:core")).toBe("项目 · core");

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "dark",
          initialTab: "doctor",
          initialHistory: memoryHistory,
          initialDiff: memoryDiff,
          initialDiagnostics: fullDiagnostics,
          onNavigateToMemoryCard: () => {},
          onNavigateToMemory: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="knowledge-doctor-memory-total"');
    expect(html).toContain("现态记忆: 12");
    expect(html).toContain('data-testid="knowledge-doctor-combined-invariants"');
    expect(html).toContain("4200 / 4096 B");
    expect(html).toContain("32 / 30 条");
    expect(html).toContain('data-testid="knowledge-doctor-memory-quotas"');
    expect(html).toContain("18 / 20");
    expect(html).toContain('data-testid="knowledge-doctor-memory-expired"');
    expect(html).toContain("old-temp-port");
    expect(html).toContain('data-testid="knowledge-doctor-memory-stale"');
    expect(html).toContain("legacy-build-flag");
    expect(html).toContain("命中 0 次");
    expect(html).toContain('data-testid="knowledge-memory-inspect-btn"');
    expect(html).toContain('data-testid="knowledge-memory-delete-expired-btn"');

    // Graceful rendering when optional fields are absent (older Hub)
    const legacyHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          initialTab: "doctor",
          initialHistory: [],
          initialDiff: null,
          initialDiagnostics: {
            invalidSkills: [],
            shadowedSkills: [],
            staleInvariants: [],
            totalSkills: 3,
            totalInvariants: 4,
            healthy: true,
          },
        }),
      ),
    );
    expect(legacyHtml).toContain("健康");
    expect(legacyHtml).not.toContain('data-testid="knowledge-doctor-memory-expired"');
    expect(legacyHtml).not.toContain('data-testid="knowledge-doctor-combined-invariants"');
  });

  it("integrates MemoryCardsPanel and 3-mode workspace switch cleanly into BotKnowledgeEditor", () => {
    const editorSrc = readFileSync(join(srcRoot, "components", "BotKnowledgeEditor.tsx"), "utf8");
    expect(editorSrc).toContain("MemoryCardsPanel");
    expect(editorSrc).toContain('data-testid="knowledge-workspace-tabs"');
    expect(editorSrc).toContain('data-testid="knowledge-mode-files"');
    expect(editorSrc).toContain('data-testid="knowledge-mode-memory"');
    expect(editorSrc).toContain('data-testid="knowledge-history-doctor-toggle"');
    expect(editorSrc).toContain("onNavigateToMemoryCard");
  });
});
