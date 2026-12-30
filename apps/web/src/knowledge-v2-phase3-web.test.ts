import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { KnowledgeHistoryAndDoctorPanel } from "./components/KnowledgeHistoryAndDoctorPanel.js";
import { NeedsYouDrawer } from "./components/layout/NeedsYouDrawer.js";
import type { KnowledgeDiagnosticsResult, SkillDraftRecord } from "./lib/api.js";

describe("Knowledge & Memory OS v2 — Phase 3 Web UI (Health Score, State Boards, Sleep Reflection, Draft Gate)", () => {
  it("renders knowledge-health-score, knowledge-state-boards, and knowledge-reflection-panel in Doctor tab", () => {
    const diagnostics: KnowledgeDiagnosticsResult = {
      invalidSkills: [],
      shadowedSkills: [],
      staleInvariants: [],
      totalSkills: 5,
      totalInvariants: 4,
      healthy: true,
      staleInvariantDays: 90,
      healthScore: 86,
      healthGrade: "B",
      healthKpis: {
        draftApprovalYield: 0.75,
        memoryActiveUtilizationRate: 0.6,
        skillTriggerCoverageRate: 0.8,
        consolidatorSignalRate: 0.5,
        l4TruncationBots: 0,
        bloatedSkills: 0,
        openSkillSeeds: 3,
        activeStateBoards: 2,
      },
      healthWarnings: [],
      memoryDiagnostics: {
        totalCards: 10,
        expiredCards: [],
        staleCards: [],
        quotaWarnings: [],
      },
    };

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          initialTab: "doctor",
          initialHistory: [],
          initialDiagnostics: diagnostics,
        }),
      ),
    );

    expect(html).toContain('data-testid="knowledge-health-score"');
    expect(html).toContain("86 / 100");
    expect(html).toContain("Grade B");
    expect(html).toContain("75%");
    expect(html).toContain('data-testid="knowledge-state-boards"');
    expect(html).toContain("Open Seeds: 3");
    expect(html).toContain('data-testid="knowledge-reflection-panel"');
    expect(html).toContain('data-testid="knowledge-reflection-dryrun-btn"');
    expect(html).toContain('data-testid="knowledge-reflection-run-btn"');
  });

  it("renders draft-quality-report badge, shadow replay TP/FP, and patch diff preview in NeedsYouDrawer", () => {
    const draft: SkillDraftRecord = {
      id: "draft_p3_1",
      kind: "skill",
      sourceSession: "sess_1",
      title: "Patch k8s-rollout triggers",
      contentMd: "---\nname: k8s-rollout\ndescription: Canary rollouts\n---\n\n## Pitfalls\n- Check pullSecret.",
      status: "proposed",
      sourceKind: "sleep_reflection",
      draftMode: "patch",
      targetSkillName: "k8s-rollout",
      qualityReport: {
        passed: true,
        hygienePassed: true,
        budgetPassed: true,
        dedupPassed: true,
        shadowReplay: {
          sourceMatches: 2,
          sourceTotal: 2,
          tpRecall: 1,
          unrelatedChecked: 20,
          fpCount: 0,
          fpRate: 0,
        },
        sourceSessions: ["sess_1", "sess_2"],
        unifiedDiff: "--- a/skills/k8s-rollout/SKILL.md\n+++ b/skills/k8s-rollout/SKILL.md\n+- Check pullSecret.",
        rejectionReasons: [],
      },
      createdAt: 1_700_000_000_000,
    };

    const html = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        inbox: {
          generatedAt: 1_700_000_000_000,
          pendingApprovals: [],
          pendingDecisions: [],
          pendingTakeovers: [],
          pendingDrafts: [draft],
          failedJobs: [],
          offlineNodes: [],
          pendingTerminalAttention: [],
          totalCount: 1,
        },
        bots: [],
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        onOpenSession: () => undefined,
        onOpenBrowserTakeover: () => undefined,
        onRefresh: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="draft-quality-report"');
    expect(html).toContain("6-Gate Passed");
    expect(html).toContain("Patch: k8s-rollout");
    expect(html).toContain("TP 100%");
    expect(html).toContain("FP 0%");
  });
});
