import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  BotSummary,
  ProjectSummary,
  WorkstreamDoc,
  WorkstreamDocSummary,
  WorkstreamWorktreeHealth,
  WorktreeRecord,
} from "../../lib/api.js";
import {
  briefFieldsFromWorkstream,
  isBriefDraftDirty,
  reconcileSelectedRemoveIds,
  removeWorkstreamDocSummary,
  resolveBriefSyncAction,
  selectBotForWorktreeReuse,
  shouldAutoLoadArchivePreview,
  upsertWorkstreamDocSummary,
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

  it("[FE-P0-2 / FE-P0-6 / P2] verifies shell size (<400 lines), topBarLeftInset + drag region, and responsive grid", () => {
    const workstreamDir = dirname(fileURLToPath(import.meta.url));
    const viewSource = readFileSync(join(workstreamDir, "..", "WorkstreamView.tsx"), "utf8");
    const lineCount = viewSource.split("\n").length;

    expect(lineCount).toBeLessThan(400);
    expect(viewSource).toContain("topBarLeftInset?: number");
    expect(viewSource).toContain("Math.max(16, topBarLeftInset)");
    expect(viewSource).toContain("data-tauri-drag-region");
    expect(viewSource).toContain("minmax(min(100%, 340px), 1fr)");
    expect(viewSource).not.toContain("minmax(340px, 1fr)");
  });
});
