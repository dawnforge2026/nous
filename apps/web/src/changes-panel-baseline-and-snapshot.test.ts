import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionWorkspaceSummary, WorktreeStatus } from "./lib/api.js";
import { parseUnifiedDiff } from "./lib/api.js";
import { splitUnifiedDiffByFile } from "./lib/chat-stream.js";
import {
  buildDiffBaseRefRepoBranchKey,
  clearInspectorPaneStates,
  clearSavedDiffBaseRefOverrides,
  INSPECTOR_DIFF_BASE_REF_STORAGE_KEY,
  normalizeDiffBaseRefWorkspaceKey,
  readSavedDiffBaseRefOverrides,
  removeDiffBaseRefOverride,
  saveDiffBaseRefOverride,
} from "./lib/ui-prefs.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { DiffViewerPanel } from "./components/DiffViewerPanel.js";
import {
  buildBaseRefOptions,
  isInvalidGitBaseRefError,
  resolveDefaultBaseRefForWorkspace,
  resolveEffectiveBaseRefForWorkspace,
} from "./components/inspector/InspectorDiffPane.js";

function makeMockStorage() {
  const backing = new Map<string, string>();
  return {
    backing,
    storage: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, val: string) => {
        backing.set(key, val);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    },
  };
}

describe("@nous/web Changes panel fixes: remote default baseline, baseline persistence, and exact snapshot diff counts", () => {
  afterEach(() => {
    clearInspectorPaneStates();
  });

  it("1. prefers Git-verified origin/<default> defaultBaseRef over stale local defaultBranch and labels it as default", () => {
    const wsWithOriginDefault: SessionWorkspaceSummary = {
      sessionId: "sess_1",
      origin: "session",
      nodeId: "node_1",
      repoPath: "/repos/nous",
      repoName: "nous",
      worktreePath: "/wt/feat-a",
      projectId: "proj_1",
      worktreeId: "wt_1",
      branchName: "feat/a",
      baseRef: "origin/dev",
      defaultBaseRef: "origin/dev",
      isPrimary: true,
      source: "session_init",
      firstSeenAt: 1,
      lastSeenAt: 2,
      currentBranch: "feat/a",
      ahead: 1,
      behind: 0,
      dirtyCount: 0,
      availableBaseRefs: ["origin/dev", "dev", "HEAD"],
    };

    expect(
      resolveDefaultBaseRefForWorkspace({
        workspace: wsWithOriginDefault,
        fallbackBaseRef: "dev",
      }),
    ).toBe("origin/dev");

    // Even when workspace is still synthetic (`baseRef: "dev"`), live worktreeStatus.defaultBaseRef upgrades to `origin/dev`
    const syntheticWs: SessionWorkspaceSummary = {
      ...wsWithOriginDefault,
      baseRef: "dev",
      defaultBaseRef: undefined,
      availableBaseRefs: ["dev", "HEAD"],
    };
    const liveStatus: WorktreeStatus = {
      worktreePath: "/wt/feat-a",
      branch: "feat/a",
      ahead: 0,
      behind: 0,
      defaultBaseRef: "origin/dev",
      baseRefValid: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      clean: true,
      files: [],
      availableBaseRefs: ["origin/dev", "dev", "HEAD"],
    };

    expect(
      resolveEffectiveBaseRefForWorkspace({
        workspace: syntheticWs,
        worktreeStatus: liveStatus,
        baseRefOverrides: {},
        fallbackBaseRef: "dev",
      }),
    ).toBe("origin/dev");

    const options = buildBaseRefOptions({
      workspace: syntheticWs,
      worktreeStatus: liveStatus,
      fallbackBaseRef: "dev",
      activeBaseRef: "origin/dev",
    });
    expect(options[0]).toEqual({ value: "origin/dev", label: "origin/dev (默认)" });
    expect(options.map((o) => o.value)).toContain("dev");

    // Pure local repo with no origin remote falls back cleanly to local `dev`
    const localOnlyStatus: WorktreeStatus = {
      ...liveStatus,
      defaultBaseRef: "dev",
      availableBaseRefs: ["dev", "HEAD"],
    };
    expect(
      resolveEffectiveBaseRefForWorkspace({
        workspace: syntheticWs,
        worktreeStatus: localOnlyStatus,
        baseRefOverrides: {},
        fallbackBaseRef: "dev",
      }),
    ).toBe("dev");
  });

  it("2. persists manual Compare baseRef per session + workspace (and repo+branch) across global store & localStorage, and clears only on invalidation", () => {
    const mock = makeMockStorage();
    const normKey = normalizeDiffBaseRefWorkspaceKey("node_1", "/wt/feat-a/");
    expect(normKey).toBe("node_1::/wt/feat-a");
    const repoBranchKey = buildDiffBaseRefRepoBranchKey("node_1", "/repos/nous/", "feat/a");

    // Save override for sess_1
    const afterSave = saveDiffBaseRefOverride("sess_1", normKey, "origin/release/v2", {
      repoBranchKey,
      storage: mock.storage,
    });
    expect(afterSave[normKey]).toBe("origin/release/v2");
    expect(mock.backing.get(INSPECTOR_DIFF_BASE_REF_STORAGE_KEY)).toContain("origin/release/v2");

    // Reload from localStorage (simulated page refresh)
    const reloaded = readSavedDiffBaseRefOverrides("sess_1", mock.storage);
    expect(reloaded[normKey]).toBe("origin/release/v2");

    // Isolated from another session on a different branch
    const otherSession = readSavedDiffBaseRefOverrides("sess_2", mock.storage);
    expect(otherSession[normKey]).toBeUndefined();

    // Workspace with trailing slash still matches persisted normalized key
    const wsTrailingSlash: SessionWorkspaceSummary = {
      sessionId: "sess_1",
      origin: "session",
      nodeId: "node_1",
      repoPath: "/repos/nous",
      repoName: "nous",
      worktreePath: "/wt/feat-a/",
      projectId: "proj_1",
      worktreeId: "wt_1",
      branchName: "feat/a",
      baseRef: "dev",
      isPrimary: true,
      source: "session_init",
      firstSeenAt: 1,
      lastSeenAt: 2,
      currentBranch: "feat/a",
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      availableBaseRefs: ["origin/dev", "dev", "HEAD"],
    };
    expect(
      resolveEffectiveBaseRefForWorkspace({
        workspace: wsTrailingSlash,
        baseRefOverrides: reloaded,
        fallbackBaseRef: "dev",
      }),
    ).toBe("origin/release/v2");

    // Removing invalidated override clears both session key and repoBranch fallback -> falls back to default
    const afterRemove = removeDiffBaseRefOverride("sess_1", normKey, {
      repoBranchKey,
      storage: mock.storage,
    });
    expect(afterRemove[normKey]).toBeUndefined();
    expect(afterRemove[repoBranchKey]).toBeUndefined();
    expect(
      resolveEffectiveBaseRefForWorkspace({
        workspace: wsTrailingSlash,
        baseRefOverrides: afterRemove,
        fallbackBaseRef: "dev",
      }),
    ).toBe("dev");

    // Global in-memory store works even without localStorage (default storage = undefined in Node)
    saveDiffBaseRefOverride("sess_mem", normKey, "origin/dev");
    expect(readSavedDiffBaseRefOverrides("sess_mem")[normKey]).toBe("origin/dev");
    removeDiffBaseRefOverride("sess_mem", normKey);
    expect(readSavedDiffBaseRefOverrides("sess_mem")[normKey]).toBeUndefined();

    clearSavedDiffBaseRefOverrides(mock.storage);
    expect(mock.backing.has(INSPECTOR_DIFF_BASE_REF_STORAGE_KEY)).toBe(false);

    // Invalid ref error classifier matches Git errors and ignores transient network failures
    expect(isInvalidGitBaseRefError(new Error("fatal: ambiguous argument 'origin/gone': unknown revision"))).toBe(true);
    expect(isInvalidGitBaseRefError(new Error("fatal: bad revision 'origin/deleted'"))).toBe(true);
    expect(isInvalidGitBaseRefError(new Error("Network request timeout"))).toBe(false);
  });

  it("3. counts +++ and --- hunk content lines accurately in splitUnifiedDiffByFile & parseUnifiedDiff and honors authoritativeStats in DiffViewerPanel", () => {
    const trickyDiff = [
      "diff --git a/src/counter.ts b/src/counter.ts",
      "index 1111111..2222222 100644",
      "--- a/src/counter.ts",
      "+++ b/src/counter.ts",
      "@@ -1,4 +1,5 @@",
      " export function step(n: number) {",
      "---old-hr",
      "----",
      "-  return n;",
      "\\ No newline at end of file",
      "+++counter;",
      "++++",
      "+++ b/not-a-header",
      "+  return n + 1;",
      " }",
    ].join("\n");

    const split = splitUnifiedDiffByFile(trickyDiff);
    expect(split).toHaveLength(1);
    // 4 added lines (`+++counter;`, `++++`, `+++ b/not-a-header`, `+  return n + 1;`)
    // 3 deleted lines (`---old-hr`, `----`, `-  return n;`)
    expect(split[0]!.additions).toBe(4);
    expect(split[0]!.deletions).toBe(3);

    const parsedLines = parseUnifiedDiff(trickyDiff);
    expect(parsedLines.filter((l) => l.kind === "add")).toHaveLength(4);
    expect(parsedLines.filter((l) => l.kind === "del")).toHaveLength(3);
    expect(parsedLines.filter((l) => l.kind === "meta").map((l) => l.text)).toContain("--- a/src/counter.ts");
    expect(parsedLines.filter((l) => l.kind === "meta").map((l) => l.text)).toContain("+++ b/src/counter.ts");

    // DiffViewerPanel renders exact parsed counts when untruncated
    const normalHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(DiffViewerPanel, {
          rawDiff: trickyDiff,
          theme: "light",
        }),
      ),
    );
    expect(normalHtml).toContain('data-testid="diff-summary-files"');
    expect(normalHtml).toContain(">1 文件<");
    expect(normalHtml).toContain('data-testid="diff-summary-additions"');
    expect(normalHtml).toContain(">+4<");
    expect(normalHtml).toContain('data-testid="diff-summary-deletions"');
    expect(normalHtml).toContain(">-3<");

    // DiffViewerPanel uses authoritativeStats when provided (e.g. massive truncated checkpoint diff: +63444)
    const truncatedHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(DiffViewerPanel, {
          rawDiff: trickyDiff,
          theme: "dark",
          authoritativeStats: { filesChanged: 128, additions: 63444, deletions: 320 },
          truncated: true,
        }),
      ),
    );
    expect(truncatedHtml).toContain(">128 文件<");
    expect(truncatedHtml).toContain(">+63444<");
    expect(truncatedHtml).toContain(">-320<");
    expect(truncatedHtml).toContain('data-testid="diff-truncated-banner"');
    expect(truncatedHtml).toContain("已加载 1/128 个文件");
  });
});
