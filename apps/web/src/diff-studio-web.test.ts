import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionSummary, WorktreeCommitEntry, WorktreeStatus } from "./lib/api.js";
import { splitUnifiedDiffByFile } from "./lib/chat-stream.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { DiffViewerPanel } from "./components/DiffViewerPanel.js";
import {
  INSERT_COMPOSER_REF_EVENT,
  mergeComposerInsertedText,
} from "./components/conversation/ConversationComposer.js";
import {
  buildBotDiffPrepPrompt,
  DiffAskBotPrepMenu,
  DiffCommitLogDrawer,
  formatRelativeCommitTime,
} from "./components/inspector/DiffCommitLogDrawer.js";
import {
  InspectorDiffPane,
  resolveFileStageAction,
} from "./components/inspector/InspectorDiffPane.js";

const SAMPLE_SESSION: SessionSummary = {
  id: "sess_diff_studio_1",
  botId: "bot_1",
  nodeId: "node_1",
  title: "Diff Studio Session",
  projectId: "proj_1",
  worktreeId: "wt_1",
  worktreePath: "/workspaces/wt/diff-studio",
  branchName: "feat/diff-studio",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "idle",
  turnCount: 2,
  stepCount: 4,
  totalInputTokens: 1200,
  totalCachedTokens: 300,
  totalOutputTokens: 400,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
};

const SAMPLE_COMMITS: WorktreeCommitEntry[] = [
  {
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    shortSha: "aaaaaaa",
    subject: "feat(diff): add commit timeline and per-commit viewer",
    authorName: "Alice",
    authoredAtMs: Date.now() - 5 * 60 * 1000,
    filesChanged: 3,
    insertions: 120,
    deletions: 14,
  },
  {
    sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    shortSha: "bbbbbbb",
    subject: "fix(git): handle unborn HEAD unstage",
    authorName: "Bob",
    authoredAtMs: Date.now() - 2 * 3600 * 1000,
    filesChanged: 1,
    insertions: 18,
    deletions: 2,
  },
];

describe("@nous/web Diff Studio: Commits mode, Stage/Unstage, and Bot Commit/PR Prep", () => {
  it("splitUnifiedDiffByFile strips git show --format=medium commit headers and handles empty commits", () => {
    const gitShowOutput = [
      "commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "Author: Alice <alice@example.com>",
      "Date:   Mon Dec 28 06:00:00 2026 +0800",
      "",
      "    feat(diff): add commit timeline",
      "",
      "diff --git a/src/demo.ts b/src/demo.ts",
      "index 1111111..2222222 100644",
      "--- a/src/demo.ts",
      "+++ b/src/demo.ts",
      "@@ -1,2 +1,3 @@",
      " export const a = 1;",
      "+export const b = 2;",
    ].join("\n");

    const files = splitUnifiedDiffByFile(gitShowOutput);
    expect(files).toHaveLength(1);
    expect(files[0]!.fileName).toBe("src/demo.ts");
    expect(files[0]!.additions).toBe(1);
    expect(files[0]!.deletions).toBe(0);

    const emptyCommitShow = [
      "commit cccccccccccccccccccccccccccccccccccccccc",
      "Author: Alice <alice@example.com>",
      "Date:   Mon Dec 28 06:00:00 2026 +0800",
      "",
      "    chore: empty marker commit",
    ].join("\n");
    expect(splitUnifiedDiffByFile(emptyCommitShow)).toEqual([]);
  });

  it("renders InspectorDiffPane Commits pill, DiffCommitLogDrawer timeline, and Ask Bot Prep button", () => {
    const paneHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(InspectorDiffPane, {
          active: true,
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          session: SAMPLE_SESSION,
          effectiveNodeId: "node_1",
          effectiveWorktreePath: "/workspaces/wt/diff-studio",
          effectiveBaseRef: "main",
          initialDiffMode: "commits",
          sessionCheckpointTick: 0,
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(paneHtml).toContain('data-testid="diff-mode-commits"');
    expect(paneHtml).toContain('data-active="true"');
    expect(paneHtml).toContain("提交记录");
    expect(paneHtml).toContain('data-testid="diff-ask-bot-prep-btn"');
    expect(paneHtml).toContain("让 Bot 拟提交 / PR");
    expect(paneHtml).toContain('data-testid="diff-commit-log-drawer"');

    const drawerHtml = renderToStaticMarkup(
      createElement(DiffCommitLogDrawer, {
        commits: SAMPLE_COMMITS,
        totalAhead: 2,
        baseRef: "main",
        selectedCommitSha: SAMPLE_COMMITS[0]!.sha,
        loading: false,
        error: null,
        onSelectCommit: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="diff-commit-row"');
    expect(drawerHtml).toContain("aaaaaaa");
    expect(drawerHtml).toContain("bbbbbbb");
    expect(drawerHtml).toContain("+120");
    expect(drawerHtml).toContain("-14");
    expect(drawerHtml).toContain('data-selected="true"');
    expect(drawerHtml).toContain("相对 main 的提交记录 (2)");
    expect(formatRelativeCommitTime(Date.now() - 30_000)).toBe("刚刚");
    expect(formatRelativeCommitTime(Date.now() - 5 * 60_000)).toBe("5 分钟前");
  });

  it("resolves per-file Stage / Unstage actions accurately and renders DiffViewerPanel stage buttons", () => {
    const status: WorktreeStatus = {
      worktreePath: "/workspaces/wt/diff-studio",
      branch: "feat/diff-studio",
      ahead: 1,
      behind: 0,
      stagedCount: 1,
      unstagedCount: 1,
      untrackedCount: 1,
      clean: false,
      files: [
        { path: "src/staged-only.ts", stagedStatus: "M", unstagedStatus: " ", untracked: false },
        { path: "src/modified.ts", stagedStatus: " ", unstagedStatus: "M", untracked: false },
        { path: "src/both.ts", stagedStatus: "M", unstagedStatus: "M", untracked: false },
        { path: "src/new.ts", stagedStatus: " ", unstagedStatus: "?", untracked: true },
      ],
    };

    expect(resolveFileStageAction("working_tree", "src/staged-only.ts", status)).toBe("unstage");
    expect(resolveFileStageAction("working_tree", "src/modified.ts", status)).toBe("stage");
    expect(resolveFileStageAction("working_tree", "src/both.ts", status)).toBe("stage");
    expect(resolveFileStageAction("working_tree", "src/new.ts", status)).toBe("stage");
    expect(resolveFileStageAction("staged", "src/staged-only.ts", status)).toBe("unstage");
    expect(resolveFileStageAction("vs_base", "src/modified.ts", status)).toBeNull();
    expect(resolveFileStageAction("commits", "src/modified.ts", status)).toBeNull();
    expect(resolveFileStageAction("checkpoint", "src/modified.ts", status)).toBeNull();

    const sampleDiff = [
      "diff --git a/src/modified.ts b/src/modified.ts",
      "--- a/src/modified.ts",
      "+++ b/src/modified.ts",
      "@@ -1 +1 @@",
      "-const v = 1;",
      "+const v = 2;",
      "diff --git a/src/staged-only.ts b/src/staged-only.ts",
      "--- a/src/staged-only.ts",
      "+++ b/src/staged-only.ts",
      "@@ -1 +1 @@",
      "-const s = 1;",
      "+const s = 2;",
    ].join("\n");

    const viewerHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(DiffViewerPanel, {
          rawDiff: sampleDiff,
          theme: "light",
          fileStageAction: {
            resolveActionForFile: (p) => resolveFileStageAction("working_tree", p, status),
            onToggleFile: () => undefined,
          },
        }),
      ),
    );
    expect(viewerHtml).toContain('data-testid="diff-stage-file-btn"');
    expect(viewerHtml).toContain('data-stage-action="stage"');
    expect(viewerHtml).toContain('data-stage-action="unstage"');
    expect(viewerHtml).toContain("暂存");
    expect(viewerHtml).toContain("取消暂存");
  });

  it("composes structured Commit & PR prep prompts and merges cleanly into composer without auto-sending", () => {
    const commitPrompt = buildBotDiffPrepPrompt({
      kind: "commit",
      repoName: "nous",
      branchName: "feat/diff-studio",
      baseRef: "main",
      aheadCount: 2,
      behindCount: 0,
      stagedFiles: ["src/a.ts"],
      unstagedFiles: ["src/b.ts"],
      untrackedFiles: ["src/c.ts"],
      recentCommits: SAMPLE_COMMITS,
    });
    expect(commitPrompt).toContain("Conventional Commit");
    expect(commitPrompt).toContain("`feat/diff-studio`");
    expect(commitPrompt).toContain("`main`");
    expect(commitPrompt).toContain("`src/a.ts`");
    expect(commitPrompt).toContain("`src/b.ts`");
    expect(commitPrompt).toContain("`src/c.ts`");
    expect(commitPrompt).toContain("不要执行 `git commit`");

    const prPrompt = buildBotDiffPrepPrompt({
      kind: "pr",
      repoName: "nous",
      branchName: "feat/diff-studio",
      baseRef: "main",
      aheadCount: 2,
      behindCount: 1,
      stagedFiles: ["src/a.ts"],
      recentCommits: SAMPLE_COMMITS,
    });
    expect(prPrompt).toContain("Pull Request");
    expect(prPrompt).toContain("`aaaaaaa`");
    expect(prPrompt).toContain("领先 2 / 落后 1");
    expect(prPrompt).toContain("不要创建或推送 PR");

    expect(mergeComposerInsertedText("", commitPrompt)).toBe(commitPrompt);
    expect(mergeComposerInsertedText("先看下这个改动", commitPrompt)).toBe(
      `先看下这个改动\n\n${commitPrompt}`,
    );

    const prepBtnHtml = renderToStaticMarkup(
      createElement(DiffAskBotPrepMenu, {
        sessionId: SAMPLE_SESSION.id,
        branchName: "feat/diff-studio",
        baseRef: "main",
      }),
    );
    expect(prepBtnHtml).toContain('data-testid="diff-ask-bot-prep-btn"');
    expect(INSERT_COMPOSER_REF_EVENT).toBe("nous:insert-composer-ref");

    // Verify ConversationComposer wires `nous:insert-composer-ref` without auto-sending & slim-shell bounds hold
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const composerSrc = readFileSync(
      join(srcRoot, "components", "conversation", "ConversationComposer.tsx"),
      "utf8",
    );
    expect(composerSrc).toContain('INSERT_COMPOSER_REF_EVENT = "nous:insert-composer-ref"');
    expect(composerSrc).toContain("window.addEventListener(INSERT_COMPOSER_REF_EVENT");

    const appLines = readFileSync(join(srcRoot, "App.tsx"), "utf8").split("\n").length;
    const stageLines = readFileSync(join(srcRoot, "components", "ConversationStage.tsx"), "utf8").split("\n").length;
    const inspectorLines = readFileSync(join(srcRoot, "components", "RightInspector.tsx"), "utf8").split("\n").length;
    expect(appLines).toBeLessThan(700);
    expect(stageLines).toBeLessThan(500);
    expect(inspectorLines).toBeLessThan(500);
  });
});
