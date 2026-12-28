import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  classifyDiffLine,
  countDiagnosticsIssues,
  formatRelativeCommitTime,
  formatScopeLabel,
  KnowledgeHistoryAndDoctorPanel,
} from "./components/KnowledgeHistoryAndDoctorPanel.js";
import type {
  KnowledgeCommitDiff,
  KnowledgeDiagnosticsResult,
  KnowledgeHistoryEntry,
} from "./lib/api.js";

const srcRoot = dirname(fileURLToPath(import.meta.url));

describe("KnowledgeHistoryAndDoctorPanel Web UI", () => {
  const sampleHistory: KnowledgeHistoryEntry[] = [
    {
      sha: "abcdef1234567890",
      shortSha: "abcdef1",
      message: "knowledge(bot): tighten SOUL guidelines",
      authorName: "Nous Knowledge",
      authoredAtMs: Date.now() - 180_000,
      filesChanged: ["bots/dev/SOUL.md", "bots/dev/INVARIANTS.md"],
    },
    {
      sha: "1122334455667788",
      shortSha: "1122334",
      message: "chore(knowledge): initialize three-layer knowledge registry",
      authorName: "Nous Knowledge",
      authoredAtMs: Date.now() - 7_200_000,
      filesChanged: ["SOUL.md", "global/INVARIANTS.md"],
    },
  ];

  const sampleDiff: KnowledgeCommitDiff = {
    sha: "abcdef1234567890",
    shortSha: "abcdef1",
    message: "knowledge(bot): tighten SOUL guidelines",
    authorName: "Nous Knowledge",
    authoredAtMs: Date.now() - 180_000,
    filesChanged: ["bots/dev/SOUL.md"],
    diff: [
      "diff --git a/bots/dev/SOUL.md b/bots/dev/SOUL.md",
      "--- a/bots/dev/SOUL.md",
      "+++ b/bots/dev/SOUL.md",
      "@@ -1,2 +1,2 @@",
      "-Old generic prompt",
      "+Updated Calm Precision prompt",
    ].join("\n"),
  };

  const sampleUnhealthyDiag: KnowledgeDiagnosticsResult = {
    invalidSkills: [
      {
        scope: "bot:dev",
        path: "bots/dev/skills/broken/SKILL.md",
        errorCode: "INVALID_SKILL_FRONTMATTER",
        message: "Invalid YAML frontmatter in SKILL.md",
      },
    ],
    shadowedSkills: [
      {
        name: "shared-ops",
        winnerScope: "bot:dev",
        shadowedScope: "global",
      },
    ],
    staleInvariants: [
      {
        scope: "global",
        id: "inv-stale-rule",
        verifiedAt: "2025-01-15",
        ageDays: 340,
        text: "Always verify 3-OS build matrices before tagging.",
      },
    ],
    totalSkills: 4,
    totalInvariants: 6,
    healthy: false,
    staleInvariantDays: 90,
  };

  it("classifies unified diff lines, counts diagnostics issues, and formats scopes & timestamps", () => {
    expect(classifyDiffLine("diff --git a/SOUL.md b/SOUL.md")).toBe("meta");
    expect(classifyDiffLine("--- a/SOUL.md")).toBe("meta");
    expect(classifyDiffLine("+++ b/SOUL.md")).toBe("meta");
    expect(classifyDiffLine("@@ -1,3 +1,4 @@")).toBe("hunk");
    expect(classifyDiffLine("+added line")).toBe("add");
    expect(classifyDiffLine("-removed line")).toBe("del");
    expect(classifyDiffLine(" unchanged context")).toBe("context");

    expect(countDiagnosticsIssues(sampleUnhealthyDiag)).toBe(3);
    expect(countDiagnosticsIssues(null)).toBe(0);
    expect(formatScopeLabel("global")).toBe("全局");
    expect(formatScopeLabel("bot:dev")).toBe("Bot · dev");
    expect(formatRelativeCommitTime(Date.now() - 30_000)).toBe("刚刚");
    expect(formatRelativeCommitTime(Date.now() - 300_000)).toBe("5分钟前");
  });

  it("renders History tab with commit timeline, changed file pills, colorized unified diff, and safe Git Revert button", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          initialTab: "history",
          initialHistory: sampleHistory,
          initialDiff: sampleDiff,
          initialDiagnostics: sampleUnhealthyDiag,
        }),
      ),
    );

    expect(html).toContain('data-testid="knowledge-history-doctor-panel"');
    expect(html).toContain('data-testid="knowledge-history-list"');
    expect(html).toContain('data-testid="knowledge-commit-diff-pane"');
    expect(html).toContain("abcdef1");
    expect(html).toContain("tighten SOUL guidelines");
    expect(html).toContain("bots/dev/SOUL.md");
    expect(html).toContain('data-diff-kind="del"');
    expect(html).toContain('data-diff-kind="add"');
    expect(html).toContain("-Old generic prompt");
    expect(html).toContain("+Updated Calm Precision prompt");
    expect(html).toContain('data-testid="knowledge-revert-btn"');
    expect(html).toContain("安全回滚此提交 (Git Revert)");
  });

  it("renders Doctor tab with health summary badge, invalid skills, shadowed skills, stale invariants, and 1-click verify button", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "dark",
          initialTab: "doctor",
          initialHistory: sampleHistory,
          initialDiff: sampleDiff,
          initialDiagnostics: sampleUnhealthyDiag,
        }),
      ),
    );

    expect(html).toContain('data-testid="knowledge-doctor-view"');
    expect(html).toContain('data-testid="knowledge-doctor-health-badge"');
    expect(html).toContain("发现 3 项待处理");
    expect(html).toContain("INVALID_SKILL_FRONTMATTER");
    expect(html).toContain("Invalid YAML frontmatter in SKILL.md");
    expect(html).toContain("shared-ops");
    expect(html).toContain("inv-stale-rule");
    expect(html).toContain("340 天前");
    expect(html).toContain('data-testid="knowledge-verify-invariant-btn"');
    expect(html).toContain("标记今天已复核");

    // Healthy state renders green badge
    const healthyHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          initialTab: "doctor",
          initialHistory: sampleHistory,
          initialDiff: sampleDiff,
          initialDiagnostics: {
            invalidSkills: [],
            shadowedSkills: [],
            staleInvariants: [],
            totalSkills: 2,
            totalInvariants: 3,
            healthy: true,
            staleInvariantDays: 90,
          },
        }),
      ),
    );
    expect(healthyHtml).toContain("健康");
  });

  it("wires KnowledgeHistoryAndDoctorPanel cleanly into BotKnowledgeEditor and preserves Wave 1C slim-shell bounds", () => {
    const editorSrc = readFileSync(join(srcRoot, "components", "BotKnowledgeEditor.tsx"), "utf8");
    expect(editorSrc).toContain("KnowledgeHistoryAndDoctorPanel");
    expect(editorSrc).toContain('data-testid="knowledge-history-doctor-toggle"');
    expect(editorSrc).toContain("版本历史与体检");

    const panelSrc = readFileSync(
      join(srcRoot, "components", "KnowledgeHistoryAndDoctorPanel.tsx"),
      "utf8",
    );
    expect(panelSrc).toContain("/api/v1/knowledge/history");
    expect(panelSrc).toContain("/api/v1/knowledge/commits/");
    expect(panelSrc).toContain("/api/v1/knowledge/revert");
    expect(panelSrc).toContain("/api/v1/knowledge/diagnostics");
    expect(panelSrc).toContain("/api/v1/knowledge/invariants/verify");

    // Verify slim-shell line bounds (<700 / <500)
    const appLines = readFileSync(join(srcRoot, "App.tsx"), "utf8").split(/\r?\n/).length;
    const stageLines = readFileSync(
      join(srcRoot, "components", "ConversationStage.tsx"),
      "utf8",
    ).split(/\r?\n/).length;
    const inspLines = readFileSync(
      join(srcRoot, "components", "RightInspector.tsx"),
      "utf8",
    ).split(/\r?\n/).length;
    expect(appLines).toBeLessThan(700);
    expect(stageLines).toBeLessThan(500);
    expect(inspLines).toBeLessThan(500);
  });
});
