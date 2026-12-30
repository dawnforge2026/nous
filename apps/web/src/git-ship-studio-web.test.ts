import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionSummary, WorktreeStatus } from "./lib/api.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { DiffViewerPanel } from "./components/DiffViewerPanel.js";
import {
  ConversationHeaderGitPill,
  formatHeaderPrBadgeMeta,
} from "./components/conversation/ConversationHeaderGitPill.js";
import {
  extractLocalBranchCandidates,
  InspectorGitShipBar,
} from "./components/inspector/InspectorGitShipBar.js";
import { InspectorDiffPane } from "./components/inspector/InspectorDiffPane.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

const SAMPLE_SESSION: SessionSummary = {
  id: "sess_ship_1",
  botId: "bot_1",
  nodeId: "node_1",
  title: "Ship Studio Session",
  projectId: "proj_1",
  worktreeId: "wt_1",
  worktreePath: "/workspaces/wt/ship-studio",
  branchName: "feat/git-ship-studio",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "idle",
  turnCount: 2,
  stepCount: 3,
  totalInputTokens: 1000,
  totalCachedTokens: 200,
  totalOutputTokens: 300,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
};

const SAMPLE_STATUS: WorktreeStatus = {
  worktreePath: "/workspaces/wt/ship-studio",
  branch: "feat/git-ship-studio",
  ahead: 2,
  behind: 1,
  stagedCount: 1,
  unstagedCount: 1,
  untrackedCount: 0,
  clean: false,
  files: [
    { path: "src/a.ts", stagedStatus: "M", unstagedStatus: " ", untracked: false },
    { path: "src/b.ts", stagedStatus: " ", unstagedStatus: "M", untracked: false },
  ],
  availableBaseRefs: ["main", "feat/git-ship-studio", "origin/main", "HEAD"],
};

const SAMPLE_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1,2 @@",
  " export const a = 1;",
  "+export const b = 2;",
].join("\n");

describe("@nous/web Git Ship Studio & Live Header Git/PR Pill", () => {
  it("formatHeaderPrBadgeMeta handles open, draft, merged, failing checks, and unavailable states", () => {
    expect(formatHeaderPrBadgeMeta(null)).toBeNull();
    expect(formatHeaderPrBadgeMeta({ available: false, reason: "no_pr_for_branch" })).toBeNull();

    const openOk = formatHeaderPrBadgeMeta({
      available: true,
      number: 99,
      url: "https://github.com/dawnforge2026/nous/pull/99",
      state: "OPEN",
      title: "feat: ship studio",
      isDraft: false,
      checks: { total: 2, passed: 2, failed: 0, pending: 0, conclusion: "passing" },
    });
    expect(openOk?.label).toBe("PR #99");
    expect(openOk?.color).toBe("var(--status-ok)");
    expect(openOk?.title).toContain("Checks 2/2");

    const draft = formatHeaderPrBadgeMeta({
      available: true,
      number: 100,
      url: "https://github.com/dawnforge2026/nous/pull/100",
      state: "OPEN",
      isDraft: true,
    });
    expect(draft?.label).toBe("PR #100 Draft");

    const merged = formatHeaderPrBadgeMeta({
      available: true,
      number: 101,
      url: "https://github.com/dawnforge2026/nous/pull/101",
      state: "MERGED",
    });
    expect(merged?.label).toBe("PR #101 Merged");
    expect(merged?.color).toBe("var(--accent-primary)");

    const failing = formatHeaderPrBadgeMeta({
      available: true,
      number: 102,
      url: "https://github.com/dawnforge2026/nous/pull/102",
      state: "OPEN",
      checks: { total: 3, passed: 2, failed: 1, pending: 0, conclusion: "failing" },
    });
    expect(failing?.color).toBe("var(--status-danger)");
  });

  it("renders ConversationHeaderGitPill with branch name and click target", () => {
    const html = renderToStaticMarkup(
      createElement(ConversationHeaderGitPill, {
        nodeId: "node_1",
        worktreePath: "/workspaces/wt/ship-studio",
        fallbackBranchName: "feat/git-ship-studio",
        sessionId: "sess_ship_1",
        turnCount: 2,
        onOpenDiff: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="header-git-pill"');
    expect(html).toContain('data-testid="header-git-branch-btn"');
    expect(html).toContain("feat/git-ship-studio");
  });

  it("extractLocalBranchCandidates deduplicates HEAD and remote refs and InspectorGitShipBar renders commit/push/branch controls", () => {
    expect(
      extractLocalBranchCandidates(
        ["HEAD", "main", "origin/main", "upstream/main", "feat/a", "main"],
        "feat/git-ship-studio",
      ),
    ).toEqual(["feat/git-ship-studio", "main", "feat/a"]);

    // Collapsed by default as a 36px sticky bottom dock
    const collapsedHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(InspectorGitShipBar, {
          hubUrl: "http://127.0.0.1:8787",
          nodeId: "node_1",
          worktreePath: "/workspaces/wt/ship-studio",
          sessionId: "sess_ship_1",
          repoName: "nous",
          branchName: "feat/git-ship-studio",
          baseRef: "main",
          worktreeStatus: SAMPLE_STATUS,
          availableBranches: SAMPLE_STATUS.availableBaseRefs,
          onGitMutated: () => undefined,
        }),
      ),
    );
    expect(collapsedHtml).toContain('data-testid="git-ship-bar"');
    expect(collapsedHtml).toContain('data-expanded="false"');
    expect(collapsedHtml).toContain("展开 Commit / Push");
    expect(collapsedHtml).not.toContain('data-testid="git-ship-commit-input"');

    // Expanded drawer renders commit, stage-all, single bot draft button, and push controls
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(InspectorGitShipBar, {
          hubUrl: "http://127.0.0.1:8787",
          nodeId: "node_1",
          worktreePath: "/workspaces/wt/ship-studio",
          sessionId: "sess_ship_1",
          repoName: "nous",
          branchName: "feat/git-ship-studio",
          baseRef: "main",
          worktreeStatus: SAMPLE_STATUS,
          availableBranches: SAMPLE_STATUS.availableBaseRefs,
          defaultExpanded: true,
          onGitMutated: () => undefined,
        }),
      ),
    );
    expect(html).toContain('data-testid="git-ship-bar"');
    expect(html).toContain('data-expanded="true"');
    expect(html).toContain('data-testid="git-ship-commit-input"');
    expect(html).toContain('data-testid="git-ship-stage-all-checkbox"');
    expect(html).toContain('data-testid="git-ship-draft-btn"');
    expect(html).toContain("让 Bot 起草");
    expect(html).toContain('data-testid="git-ship-commit-btn"');
    expect(html).toContain('data-testid="git-ship-push-btn"');
    expect(html).toContain("Push ↑2");
  });

  it("renders per-file Discard button with aria-label in DiffViewerPanel and embeds Ship Bar in InspectorDiffPane", () => {
    const viewerHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(DiffViewerPanel, {
          rawDiff: SAMPLE_DIFF,
          theme: "light",
          fileDiscardAction: {
            canDiscardFile: () => true,
            isUntrackedFile: () => false,
            onDiscardFile: () => undefined,
          },
        }),
      ),
    );
    expect(viewerHtml).toContain('data-testid="diff-discard-file-btn"');
    expect(viewerHtml).toContain('aria-label="放弃修改 src/a.ts"');

    const paneHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(InspectorDiffPane, {
          active: true,
          hubUrl: "http://127.0.0.1:8787",
          theme: "dark",
          session: SAMPLE_SESSION,
          effectiveNodeId: "node_1",
          effectiveWorktreePath: "/workspaces/wt/ship-studio",
          effectiveBaseRef: "main",
          sessionCheckpointTick: 0,
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(paneHtml).toContain('data-testid="git-ship-bar"');
  });

  it("wires useImeCompositionGuard in InspectorGitShipBar and uses zero polling intervals in ConversationHeaderGitPill", () => {
    const shipBarSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorGitShipBar.tsx"),
      "utf-8",
    );
    expect(shipBarSrc).toContain("useImeCompositionGuard");
    expect(shipBarSrc).toContain("compositionProps");

    const pillSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ConversationHeaderGitPill.tsx"),
      "utf-8",
    );
    expect(pillSrc).not.toContain("setInterval");
  });
});
