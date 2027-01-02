import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  BotSummary,
  PendingApprovalRecord,
  ProjectSummary,
  SessionSummary,
  WorkstreamDoc,
  WorkstreamDocSummary,
  WorkstreamSummary,
  WorkstreamWorktreeHealth,
  WorktreeRecord,
} from "../../lib/api.js";
import {
  briefFieldsFromWorkstream,
  buildWorkstreamLogicalTasks,
  collectWorkstreamPendingApprovals,
  filterWorkstreamList,
  isBriefDraftDirty,
  reconcileSelectedRemoveIds,
  removeWorkstreamDocSummary,
  resolveBriefSyncAction,
  resolveDocAuthorLabel,
  selectBotForWorktreeReuse,
  sessionStatusMeta,
  shouldAutoLoadArchivePreview,
  summarizeWorkstreamListMetrics,
  upsertWorkstreamDocSummary,
  workstreamPhaseBadgeClass,
} from "./helpers.js";

function makeWorktree(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    id: "wt_1",
    nodeId: "node_linux",
    projectId: "proj_1",
    workstreamId: "ws_1",
    repoPath: "/workspace/repo",
    worktreePath: "/workspace/repo/.nous-worktrees/feat-a",
    branch: "feat/a",
    baseRef: "main",
    cowStrategy: "reflink",
    status: "active",
    lastUsedAt: 1000,
    createdAt: 1000,
    ...overrides,
  };
}

function makeHealth(
  overrides: Partial<WorkstreamWorktreeHealth> = {},
  wtOverrides: Partial<WorktreeRecord> = {},
): WorkstreamWorktreeHealth {
  const worktree = makeWorktree(wtOverrides);
  return {
    worktree,
    nodeOnline: true,
    safeToRemove: true,
    status: {
      worktreePath: worktree.worktreePath,
      branch: worktree.branch,
      exists: true,
      ahead: 0,
      behind: 0,
      aheadOfBase: 0,
      mergedIntoBase: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      clean: true,
      files: [],
    },
    ...overrides,
  };
}

describe("WorkstreamView modular helpers (PR #19 hardening)", () => {
  it("[FE-P0-1] shouldAutoLoadArchivePreview never loops when previewError is set", () => {
    // Active workstream entering archive tab loads once
    expect(
      shouldAutoLoadArchivePreview({
        subTab: "archive",
        isArchived: false,
        hasArchivePreview: false,
        loadingPreview: false,
        previewError: null,
        worktreeCount: 0,
      }),
    ).toBe(true);

    // Once the request fails and sets previewError, auto-load MUST return false (no DDoS loop)
    let fetchCount = 0;
    let previewError: string | null = null;
    for (let renderPass = 0; renderPass < 5; renderPass++) {
      const shouldLoad = shouldAutoLoadArchivePreview({
        subTab: "archive",
        isArchived: false,
        hasArchivePreview: false,
        loadingPreview: false,
        previewError,
        worktreeCount: 2,
      });
      if (shouldLoad) {
        fetchCount += 1;
        previewError = "HTTP 503 Node offline";
      }
    }
    expect(fetchCount).toBe(1);

    // Worktrees tab also respects !previewError and requires worktreeCount > 0
    expect(
      shouldAutoLoadArchivePreview({
        subTab: "worktrees",
        isArchived: false,
        hasArchivePreview: false,
        loadingPreview: false,
        previewError: null,
        worktreeCount: 1,
      }),
    ).toBe(true);
    expect(
      shouldAutoLoadArchivePreview({
        subTab: "worktrees",
        isArchived: false,
        hasArchivePreview: false,
        loadingPreview: false,
        previewError: "Failed",
        worktreeCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadArchivePreview({
        subTab: "worktrees",
        isArchived: false,
        hasArchivePreview: false,
        loadingPreview: false,
        previewError: null,
        worktreeCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadArchivePreview({
        subTab: "archive",
        isArchived: true,
        hasArchivePreview: false,
        loadingPreview: false,
        previewError: null,
        worktreeCount: 2,
      }),
    ).toBe(false);
  });

  it("[FE-P0-2] preserves dirty brief drafts on detail reload and updates detail.docs locally", () => {
    const baseline = briefFieldsFromWorkstream({
      title: "Release Hardening",
      coordinatorBotId: "bot_coord",
      tags: ["release", "p0"],
      briefMd: "# Goal\nShip clean build",
    });
    expect(isBriefDraftDirty(baseline, { ...baseline })).toBe(false);
    expect(isBriefDraftDirty(baseline, { ...baseline, briefMd: "# Goal\nUnsaved edits" })).toBe(true);
    expect(isBriefDraftDirty(baseline, { ...baseline, title: "Updated Title" })).toBe(true);
    expect(isBriefDraftDirty(baseline, { ...baseline, coordinatorBotId: "" })).toBe(true);
    expect(isBriefDraftDirty(baseline, { ...baseline, tagsText: "release, p0, web" })).toBe(true);

    // Dirty brief draft on same workstream is preserved when preserveBriefDraft=true
    expect(
      resolveBriefSyncAction({
        prevWorkstreamId: "ws_1",
        nextWorkstreamId: "ws_1",
        briefDirty: true,
        preserveBriefDraft: true,
      }),
    ).toBe("preserve");

    // Clean brief accepts fresh server snapshot
    expect(
      resolveBriefSyncAction({
        prevWorkstreamId: "ws_1",
        nextWorkstreamId: "ws_1",
        briefDirty: false,
        preserveBriefDraft: true,
      }),
    ).toBe("replace");

    // Explicit non-preserving reload (e.g. archive/reopen) or switching workstream replaces
    expect(
      resolveBriefSyncAction({
        prevWorkstreamId: "ws_1",
        nextWorkstreamId: "ws_1",
        briefDirty: true,
        preserveBriefDraft: false,
      }),
    ).toBe("replace");
    expect(
      resolveBriefSyncAction({
        prevWorkstreamId: "ws_1",
        nextWorkstreamId: "ws_2",
        briefDirty: true,
        preserveBriefDraft: true,
      }),
    ).toBe("replace");

    // Local doc upsert & delete keep docs sorted (updatedAt DESC, slug ASC) without mutating input
    const initialDocs: WorkstreamDocSummary[] = [
      {
        id: "d1",
        workstreamId: "ws_1",
        slug: "api-spec",
        title: "API Spec",
        byteSize: 120,
        updatedAt: 1000,
      },
    ];
    const newDoc: WorkstreamDoc = {
      id: "d2",
      workstreamId: "ws_1",
      slug: "design",
      title: "Design Doc",
      contentMd: "中文方案",
      byteSize: 12,
      updatedAt: 2000,
    };
    const afterAdd = upsertWorkstreamDocSummary(initialDocs, newDoc);
    expect(initialDocs).toHaveLength(1);
    expect(afterAdd.map((d) => d.slug)).toEqual(["design", "api-spec"]);

    const updatedFirst: WorkstreamDoc = {
      id: "d1",
      workstreamId: "ws_1",
      slug: "api-spec",
      title: "API Spec v2",
      contentMd: "updated body",
      byteSize: 12,
      updatedAt: 3000,
    };
    const afterUpdate = upsertWorkstreamDocSummary(afterAdd, updatedFirst);
    expect(afterUpdate.map((d) => `${d.slug}:${d.title}`)).toEqual([
      "api-spec:API Spec v2",
      "design:Design Doc",
    ]);

    const afterDelete = removeWorkstreamDocSummary(afterUpdate, "api-spec");
    expect(afterDelete.map((d) => d.slug)).toEqual(["design"]);
  });

  it("[FE-P1-5] selectBotForWorktreeReuse picks node-matched project defaultBotId, else node-matched Bot, else fallback", () => {
    const bots: Array<Pick<BotSummary, "id" | "defaultNodeId" | "defaultProjectId">> = [
      { id: "bot_mac_coord", defaultNodeId: "node_mac", defaultProjectId: "proj_mac" },
      { id: "bot_linux_general", defaultNodeId: "node_linux", defaultProjectId: null },
      { id: "bot_linux_proj", defaultNodeId: "node_linux", defaultProjectId: "proj_linux" },
    ];
    const wtLinux = makeWorktree({ nodeId: "node_linux", projectId: "proj_linux" });

    // 1. Project defaultBotId on same node wins
    const projWithSameNodeDefault: Pick<ProjectSummary, "id" | "nodeId" | "defaultBotId"> = {
      id: "proj_linux",
      nodeId: "node_linux",
      defaultBotId: "bot_linux_general",
    };
    expect(
      selectBotForWorktreeReuse({
        worktree: wtLinux,
        matchedProject: projWithSameNodeDefault,
        bots,
        coordinatorBotId: "bot_mac_coord",
      }),
    ).toBe("bot_linux_general");

    // 2. Project defaultBotId on a DIFFERENT node is NOT picked over a Bot on wt.nodeId
    const projWithWrongNodeDefault: Pick<ProjectSummary, "id" | "nodeId" | "defaultBotId"> = {
      id: "proj_linux",
      nodeId: "node_linux",
      defaultBotId: "bot_mac_coord",
    };
    expect(
      selectBotForWorktreeReuse({
        worktree: wtLinux,
        matchedProject: projWithWrongNodeDefault,
        bots,
        coordinatorBotId: "bot_mac_coord",
      }),
    ).toBe("bot_linux_proj");

    // 3. No project defaultBotId -> picks Bot on wt.nodeId (preferring defaultProjectId match, else first on node)
    expect(
      selectBotForWorktreeReuse({
        worktree: wtLinux,
        matchedProject: null,
        bots,
        coordinatorBotId: "bot_mac_coord",
      }),
    ).toBe("bot_linux_general");

    // 4. Fallback when no Bot runs on target node
    const wtWin = makeWorktree({ nodeId: "node_win", projectId: null });
    expect(
      selectBotForWorktreeReuse({
        worktree: wtWin,
        matchedProject: null,
        bots,
        coordinatorBotId: "bot_mac_coord",
      }),
    ).toBe("bot_mac_coord");
  });

  it("[FE-P1-5] reconcileSelectedRemoveIds deselects newly unsafe worktrees unless explicitly force-confirmed", () => {
    const stillSafe = makeHealth({}, { id: "wt_still_safe" });
    const becameDirty = makeHealth(
      {
        safeToRemove: false,
        status: {
          worktreePath: "/workspace/repo/.nous-worktrees/dirty",
          branch: "feat/dirty",
          exists: true,
          ahead: 0,
          behind: 0,
          aheadOfBase: 0,
          mergedIntoBase: true,
          stagedCount: 1,
          unstagedCount: 0,
          untrackedCount: 0,
          clean: false,
          files: [],
        },
      },
      { id: "wt_became_dirty" },
    );
    const forceConfirmedStillUnmerged = makeHealth(
      {
        safeToRemove: false,
        status: {
          worktreePath: "/workspace/repo/.nous-worktrees/unmerged",
          branch: "feat/unmerged",
          exists: true,
          ahead: 2,
          behind: 0,
          aheadOfBase: 2,
          mergedIntoBase: false,
          stagedCount: 0,
          unstagedCount: 0,
          untrackedCount: 0,
          clean: true,
          files: [],
        },
      },
      { id: "wt_force_kept" },
    );
    const forceConfirmedNowClean = makeHealth({}, { id: "wt_force_now_clean" });
    const wentOffline = makeHealth(
      { nodeOnline: false, safeToRemove: false, status: undefined },
      { id: "wt_went_offline" },
    );

    const prevSelected = new Set([
      "wt_still_safe",
      "wt_became_dirty",
      "wt_force_kept",
      "wt_force_now_clean",
      "wt_went_offline",
      "wt_removed_from_list",
    ]);
    const prevConfirmedForce = new Set([
      "wt_force_kept",
      "wt_force_now_clean",
      "wt_went_offline",
    ]);

    const res = reconcileSelectedRemoveIds(prevSelected, prevConfirmedForce, [
      stillSafe,
      becameDirty,
      forceConfirmedStillUnmerged,
      forceConfirmedNowClean,
      wentOffline,
    ]);

    expect([...res.selectedRemoveIds].sort()).toEqual([
      "wt_force_kept",
      "wt_force_now_clean",
      "wt_still_safe",
    ]);
    expect([...res.confirmedForceIds]).toEqual(["wt_force_kept"]);
    expect(res.deselectedIds.sort()).toEqual([
      "wt_became_dirty",
      "wt_removed_from_list",
      "wt_went_offline",
    ]);
  });

  it("[FE-P0-2 / PR-A-P0-2 / PR-A-P0-6 / PR-C-2] verifies shell size (<400 lines), macOS-only drag region, manual Tabs + confirmingRef, and scrollable mobile tabs", () => {
    const workstreamDir = dirname(fileURLToPath(import.meta.url));
    const viewSource = readFileSync(join(workstreamDir, "..", "WorkstreamView.tsx"), "utf8");
    const subtabsBarSource = readFileSync(join(workstreamDir, "WorkstreamSubtabsBar.tsx"), "utf8");
    const viewCombinedSource = `${viewSource}\n${subtabsBarSource}`;
    const listViewSource = readFileSync(join(workstreamDir, "WorkstreamListView.tsx"), "utf8");
    const briefSource = readFileSync(join(workstreamDir, "WorkstreamBriefTab.tsx"), "utf8");
    const docsSource = readFileSync(join(workstreamDir, "WorkstreamDocsPanel.tsx"), "utf8");
    const lineCount = viewSource.split("\n").length;

    expect(lineCount).toBeLessThan(400);
    expect(viewSource).toContain("topBarLeftInset?: number");
    expect(viewSource).toContain("Math.max(16, topBarLeftInset)");
    expect(viewSource).toContain("macDragRegionProps");
    expect(viewSource).not.toContain('data-tauri-drag-region=""');
    expect(viewCombinedSource).toContain('activationMode="manual"');
    expect(viewSource).toContain("confirmingRef");
    expect(viewCombinedSource).toContain("nous-scroll-tabs-wrap");
    expect(viewCombinedSource).toContain("nous-scroll-tabs");
    expect(viewSource).toContain("minmax(min(100%, 340px), 1fr)");
    expect(viewSource).not.toContain("minmax(340px, 1fr)");

    // WorkstreamListView also respects macOS-only drag region
    expect(listViewSource).toContain("macDragRegionProps");
    expect(listViewSource).not.toContain('data-tauri-drag-region=""');

    // Brief & Docs upgraded to CodeMirror Markdown editor without raw <textarea> or jargon
    expect(briefSource).toContain("WorkstreamMarkdownEditor");
    expect(briefSource).not.toContain("<textarea");
    expect(briefSource).not.toContain("brief_md");
    expect(briefSource).not.toContain("单写者");
    expect(docsSource).toContain("WorkstreamMarkdownEditor");
    expect(docsSource).not.toContain("<textarea");
  });
});

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Implement feature",
    workstreamId: "ws_1",
    stageTag: "开发",
    branchName: "feat/ws-v2",
    provider: "codex",
    model: "gpt-5",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 3,
    totalInputTokens: 1200,
    totalOutputTokens: 300,
    totalCachedTokens: 0,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PendingApprovalRecord> = {}): PendingApprovalRecord {
  return {
    approvalId: "apr_1",
    sessionId: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    sessionTitle: "Implement feature",
    toolName: "shell",
    summary: "Run deploy script",
    level: "L2",
    createdAt: 3000,
    ...overrides,
  };
}

function makeWorkstreamSummary(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "Cross-platform Taskbar",
    status: "active",
    phase: "in_progress",
    coordinatorBotId: "bot_coord",
    briefMd: "# Goal\nDeliver `snake_case_api` cleanly",
    closureSummary: null,
    tags: ["ux", "v0.7.2"],
    createdAt: 1000,
    updatedAt: 5000,
    archivedAt: null,
    activeSessionCount: 2,
    totalSessionCount: 4,
    activeWorktreeCount: 1,
    docCount: 3,
    ...overrides,
  };
}

describe("Workstream v2 helpers (PR-A-P0-3 & PR-B-2)", () => {
  it("[PR-A-P0-3] sessionStatusMeta never renders closed as green and flags interrupted_unknown as danger", () => {
    const closed = sessionStatusMeta("closed");
    expect(closed.dotClass).toBe("offline");
    expect(closed.dotClass).not.toBe("online");
    expect(closed.badgeClass).toBe("");
    expect(closed.isTerminal).toBe(true);

    const interrupted = sessionStatusMeta("interrupted_unknown");
    expect(interrupted.dotClass).toBe("danger");
    expect(interrupted.badgeClass).toBe("ui-badge-danger");
    expect(interrupted.isAttention).toBe(true);

    expect(sessionStatusMeta("idle").dotClass).toBe("online");
    expect(sessionStatusMeta("running").dotClass).toBe("running");
    expect(sessionStatusMeta("checkpointing").dotClass).toBe("running");
    expect(sessionStatusMeta("awaiting_approval").dotClass).toBe("warn");
    expect(sessionStatusMeta("paused").dotClass).toBe("warn");
  });

  it("[PR-A-P0-3 / PR-B-2] buildWorkstreamLogicalTasks folds rollover chains, sums stats, attaches planSummary, and collects chain approvals", () => {
    const s1 = makeSession({
      id: "sess_s1",
      status: "closed",
      rolledOverTo: "sess_s2",
      stageTag: "方案",
      branchName: "feat/plan-bar",
      turnCount: 4,
      totalInputTokens: 1000,
      totalOutputTokens: 200,
      createdAt: 1000,
      updatedAt: 1500,
    });
    const s2 = makeSession({
      id: "sess_s2",
      status: "closed",
      rolledOverTo: "sess_s3",
      stageTag: null,
      branchName: null,
      turnCount: 5,
      totalInputTokens: 2000,
      totalOutputTokens: 400,
      createdAt: 2000,
      updatedAt: 2500,
    });
    const s3 = makeSession({
      id: "sess_s3",
      status: "awaiting_approval",
      rolledOverTo: null,
      stageTag: null,
      branchName: null,
      turnCount: 2,
      totalInputTokens: 500,
      totalOutputTokens: 100,
      latestPlan: {
        entries: [
          { content: "Step 1", status: "completed", priority: "high" },
          { content: "Step 2", status: "completed", priority: "medium" },
          { content: "Step 3", status: "in_progress", priority: "high", activeForm: "Wiring Workstream v2" },
          { content: "Step 4", status: "pending", priority: "low" },
        ],
        turnIndex: 2,
        updatedAt: 3500,
      },
      createdAt: 3000,
      updatedAt: 3500,
    });
    const independent = makeSession({
      id: "sess_other",
      botId: "bot_2",
      status: "closed",
      stageTag: "Review",
      turnCount: 1,
      totalInputTokens: 300,
      totalOutputTokens: 50,
      createdAt: 1100,
      updatedAt: 1200,
    });

    const approvals: PendingApprovalRecord[] = [
      makeApproval({ approvalId: "apr_s2", sessionId: "sess_s2" }),
      makeApproval({ approvalId: "apr_s3", sessionId: "sess_s3" }),
      makeApproval({ approvalId: "apr_unrelated", sessionId: "sess_outside_ws" }),
    ];

    const tasks = buildWorkstreamLogicalTasks([s1, independent, s3, s2], approvals);
    expect(tasks).toHaveLength(2);

    const folded = tasks[0]!;
    expect(folded.latest.id).toBe("sess_s3");
    expect(folded.chain.rootId).toBe("sess_s1");
    expect(folded.segmentCount).toBe(3);
    expect(folded.totalTurns).toBe(11);
    expect(folded.totalTokens).toBe(4200);
    // Falls back to earlier segment stageTag & branchName when latest omits them
    expect(folded.stageTag).toBe("方案");
    expect(folded.branchName).toBe("feat/plan-bar");
    expect(folded.statusMeta.dotClass).toBe("warn");
    expect(folded.planSummary?.badgeText).toBe("2/4");
    expect(folded.pendingApprovals.map((a) => a.approvalId).sort()).toEqual(["apr_s2", "apr_s3"]);

    const second = tasks[1]!;
    expect(second.latest.id).toBe("sess_other");
    expect(second.segmentCount).toBe(1);
    expect(second.statusMeta.dotClass).toBe("offline");
    expect(second.pendingApprovals).toHaveLength(0);

    // Workstream-level pending approval matching excludes unrelated sessions
    const wsApprovals = collectWorkstreamPendingApprovals([s1, s2, s3, independent], approvals);
    expect(wsApprovals.map((a) => a.approvalId).sort()).toEqual(["apr_s2", "apr_s3"]);
  });

  it("[PR-B-2] resolveDocAuthorLabel resolves Bot names and falls back cleanly", () => {
    const botMap = new Map<string, Pick<BotSummary, "id" | "name">>([
      ["bot_api", { id: "bot_api", name: "API Bot" }],
    ]);

    expect(resolveDocAuthorLabel("bot_api", botMap)).toEqual({
      label: "由 API Bot 维护",
      isBot: true,
      botId: "bot_api",
    });
    expect(resolveDocAuthorLabel("bot_unknown", botMap)).toEqual({
      label: "由 bot_unknown 维护",
      isBot: true,
      botId: "bot_unknown",
    });
    expect(resolveDocAuthorLabel(null, botMap)).toEqual({
      label: "人工维护",
      isBot: false,
      botId: null,
    });
    expect(resolveDocAuthorLabel(undefined, botMap)).toEqual({
      label: "人工维护",
      isBot: false,
      botId: null,
    });
  });

  it("[PR-B-2 / PR-C-1] filterWorkstreamList & summarizeWorkstreamListMetrics filter accurately and fold chains", () => {
    const botMap = new Map<string, Pick<BotSummary, "id" | "name">>([
      ["bot_coord", { id: "bot_coord", name: "Lead Planner" }],
      ["bot_ops", { id: "bot_ops", name: "Release Bot" }],
    ]);
    const wsActive = makeWorkstreamSummary({
      id: "ws_active",
      title: "Plan Bar Integration",
      status: "active",
      phase: "verifying",
      coordinatorBotId: "bot_coord",
      tags: ["plan-bar", "acp"],
      updatedAt: 5000,
    });
    const wsArchived = makeWorkstreamSummary({
      id: "ws_archived",
      title: "Legacy Diff Audit",
      status: "archived",
      phase: "ready_to_archive",
      coordinatorBotId: "bot_ops",
      briefMd: "Old brief",
      closureSummary: "Shipped merge-base fix cleanly",
      tags: ["git"],
      updatedAt: 9000,
      archivedAt: 9000,
      activeSessionCount: 0,
      totalSessionCount: 5,
    });

    expect(
      filterWorkstreamList({
        workstreams: [wsArchived, wsActive],
        statusFilter: "active",
        query: "",
        botById: botMap,
      }).map((w) => w.id),
    ).toEqual(["ws_active"]);

    expect(
      filterWorkstreamList({
        workstreams: [wsArchived, wsActive],
        statusFilter: "archived",
        query: "merge-base",
        botById: botMap,
      }).map((w) => w.id),
    ).toEqual(["ws_archived"]);

    // Coordinator bot name search works
    expect(
      filterWorkstreamList({
        workstreams: [wsArchived, wsActive],
        statusFilter: "all",
        query: "lead planner",
        botById: botMap,
      }).map((w) => w.id),
    ).toEqual(["ws_active"]);

    // In "all" mode, active workstreams sort ahead of archived ones even if archived has newer updatedAt
    expect(
      filterWorkstreamList({
        workstreams: [wsArchived, wsActive],
        statusFilter: "all",
        query: "",
        botById: botMap,
      }).map((w) => w.id),
    ).toEqual(["ws_active", "ws_archived"]);

    // Folded session metrics vs fallback metrics
    const sessions = [
      makeSession({ id: "a1", workstreamId: "ws_active", status: "closed", rolledOverTo: "a2" }),
      makeSession({ id: "a2", workstreamId: "ws_active", status: "running", rolledOverTo: null }),
      makeSession({ id: "a3", workstreamId: "ws_active", status: "closed", rolledOverTo: null }),
    ];
    const approvals = [makeApproval({ approvalId: "apr_a2", sessionId: "a2" })];

    const activeMetrics = summarizeWorkstreamListMetrics({
      workstream: wsActive,
      sessions,
      pendingApprovals: approvals,
    });
    expect(activeMetrics).toEqual({
      logicalSessionCount: 2,
      activeLogicalCount: 1,
      runningCount: 1,
      pendingApprovalCount: 1,
    });

    // When sessions array has no entries for archived workstream, falls back to summary counts
    const archivedMetrics = summarizeWorkstreamListMetrics({
      workstream: wsArchived,
      sessions,
      pendingApprovals: approvals,
    });
    expect(archivedMetrics).toEqual({
      logicalSessionCount: 5,
      activeLogicalCount: 0,
      runningCount: 0,
      pendingApprovalCount: 0,
    });

    expect(workstreamPhaseBadgeClass("planning")).toBe("");
    expect(workstreamPhaseBadgeClass("in_progress")).toBe("ui-badge-accent");
    expect(workstreamPhaseBadgeClass("verifying")).toBe("ui-badge-warn");
    expect(workstreamPhaseBadgeClass("ready_to_archive")).toBe("ui-badge-ok");
  });

  it("[v0.7.2b Wave 3a] verifies Workstream 协作与成本 tab, RightInspector 委派协作 v3 dual-mode panel, and ConversationStage continuous rollover stream & water-level bar", () => {
    const workstreamDir = dirname(fileURLToPath(import.meta.url));
    const readComponentBundle = (shellRel: string, dirRel: string) => {
      const shell = readFileSync(join(workstreamDir, shellRel), "utf8");
      const dirAbs = join(workstreamDir, dirRel);
      const parts = readdirSync(dirAbs, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:ts|tsx)$/.test(e.name) && !e.name.endsWith(".test.ts"))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((e) => readFileSync(join(dirAbs, e.name), "utf8"));
      return [shell, ...parts].join("\n");
    };
    const viewSource = readFileSync(join(workstreamDir, "..", "WorkstreamView.tsx"), "utf8");
    const subtabsBarSource = readFileSync(join(workstreamDir, "WorkstreamSubtabsBar.tsx"), "utf8");
    const viewCombinedSource = `${viewSource}\n${subtabsBarSource}`;
    const traceTabSource = readFileSync(join(workstreamDir, "WorkstreamTraceTab.tsx"), "utf8");
    const inspectorSource = readComponentBundle(
      "../../components/RightInspector.tsx",
      "../../components/inspector",
    );
    const stageSource = readComponentBundle(
      "../../components/ConversationStage.tsx",
      "../../components/conversation",
    );

    // 1. WorkstreamView + WorkstreamTraceTab
    expect(viewSource.split("\n").length).toBeLessThan(400);
    expect(viewCombinedSource).toContain('id: "trace"');
    expect(viewCombinedSource).toContain("协作与成本");
    expect(viewSource).toContain("<WorkstreamTraceTab");
    expect(traceTabSource).toContain("fetchWorkstreamTrace");
    expect(traceTabSource).toContain("<TaskCollaborationGraph");
    expect(traceTabSource).toContain("<TokenFinOpsSankey");
    expect(traceTabSource).toContain("↗ 在中间打开");
    expect(traceTabSource).not.toMatch(/nous-segmented-item[^"\n`]*\bactive\b/);

    // 2. RightInspector 协作 v3 dual-mode topology & FinOps panel (converged 5-tab bar)
    expect(inspectorSource).toContain('label: "协作"');
    expect(inspectorSource).toContain("fetchTaskTrace");
    expect(inspectorSource).toContain("mergeLiveStepUsageIntoTrace");
    expect(inspectorSource).toContain("<TaskCollaborationGraph");
    expect(inspectorSource).toContain("<TokenFinOpsSankey");
    expect(inspectorSource).toContain("liveStepUsageBySession");
    expect(inspectorSource).toContain("initialFocusBotId");
    expect(inspectorSource).toContain("onClearInitialFocusBotId");
    expect(inspectorSource).toContain("↗ 在中间打开");
    expect(inspectorSource).not.toContain("切为主会话");
    expect(inspectorSource).not.toMatch(/nous-segmented-item[^"\n`]*\bactive\b/);

    // 3. ConversationStage continuous rollover stream, water-level bar & seamless in-place handoff
    expect(stageSource).toContain("liveStepUsage?: LiveStepUsage | null");
    expect(stageSource).toContain("liveRolloverEvent?: LiveRolloverEvent | null");
    expect(stageSource).toContain("onSeamlessSessionRollover?:");
    expect(stageSource).toContain("focusBotId?: string");
    expect(stageSource).toContain("fetchSessionRolloverChain");
    expect(stageSource).toContain("computeContextWaterLevel");
    expect(stageSource).toContain("nous-water-level-bar");
    expect(stageSource).toContain("nous-water-level-fill");
    expect(stageSource).toContain("nous-rollover-divider");
    expect(stageSource).toContain("nous-rollover-brief-card");
    expect(stageSource).toContain("load-prior-rollover-gen-btn");
    expect(stageSource).toContain("performSeamlessRolloverHandoff");
    expect(stageSource).toContain("focusBotId: child.botId");
  });

  it("[v0.7.2 pre-merge polish] verifies FE-P1-1 scoped workstream ticks, FE-P1-3 mobile topbar, BE-P1-5 honest closure summary, and P2 docs/list polish", async () => {
    const { shouldRefreshWorkstreamForEvent } = await import("./useWorkstreamData.js");
    expect(shouldRefreshWorkstreamForEvent("ws_alpha", "ws_alpha")).toBe(true);
    expect(shouldRefreshWorkstreamForEvent("ws_alpha", null)).toBe(true);
    expect(shouldRefreshWorkstreamForEvent("ws_alpha", undefined)).toBe(true);
    expect(shouldRefreshWorkstreamForEvent("ws_alpha", "ws_beta")).toBe(false);

    const workstreamDir = dirname(fileURLToPath(import.meta.url));
    const viewSource = readFileSync(join(workstreamDir, "..", "WorkstreamView.tsx"), "utf8");
    const archiveSource = readFileSync(join(workstreamDir, "WorkstreamArchiveTab.tsx"), "utf8");
    const docsSource = readFileSync(join(workstreamDir, "WorkstreamDocsPanel.tsx"), "utf8");
    const listSource = readFileSync(join(workstreamDir, "WorkstreamListView.tsx"), "utf8");

    expect(viewSource.split("\n").length).toBeLessThan(400);
    expect(viewSource).toContain("workstreamEventTick?: number");
    expect(viewSource).toContain("lastEventWorkstreamId?: string | null");
    expect(viewSource).toContain("reconnectTick?: number");
    expect(viewSource).toContain("nous-topbar-title-block");
    expect(viewSource).toContain("nous-mobile-meta-strip");

    expect(archiveSource).toContain("本地即时生成结构化草稿");
    expect(archiveSource).toContain("✨ 让主控 Bot 深度总结");
    expect(archiveSource).toContain("res.usedBotCoordinator");

    expect(docsSource).toContain("docTitleInput.trim().length === 0");
    expect(listSource).toContain("nous-topbar-title-block");
  });
});


