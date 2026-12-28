import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  WORKSTREAM_DOC_SLUG_RE,
  type FederationOverviewResponse,
  type SanitizedExternalDelegation,
  type WorkstreamBlueprint,
} from "./lib/api.js";
import {
  WorkstreamBlueprintPicker,
  applyWorkstreamBlueprintSelection,
  buildCreateWorkstreamRequestBody,
  type WorkstreamDraftFormState,
} from "./views/WorkstreamView.js";
import {
  FederationDashboardPanel,
  filterFederationDelegations,
  formatFederationDelegationStatus,
  isSafeExternalHttpUrl,
} from "./components/FederationDashboardPanel.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ObservatoryView } from "./views/ObservatoryView.js";
import { SettingsView } from "./views/SettingsView.js";

const SAMPLE_BLUEPRINTS: WorkstreamBlueprint[] = [
  {
    id: "feature-delivery",
    name: "功能研发交付",
    title: "功能研发交付",
    description: "端到端功能研发标准流程，自动预置需求规格、技术设计与验证清单文档。",
    category: "delivery",
    defaultPhase: "planning",
    briefTemplate: "## 目标与背景\n- 交付物：",
    starterDocs: [
      { slug: "prd.md", title: "PRD 需求规格", contentMd: "# PRD" },
      { slug: "design.md", title: "技术设计方案", contentMd: "# Design" },
      { slug: "verification.md", title: "验证与验收清单", contentMd: "# Verification" },
    ],
    tags: ["feature", "delivery"],
  },
  {
    id: "bug-investigation",
    name: "缺陷根因与回归",
    title: "缺陷根因与回归",
    description: "复杂缺陷排查与回归闭环模板。",
    category: "investigation",
    defaultPhase: "in_progress",
    briefTemplate: "## 故障现象\n- 影响范围：",
    starterDocs: [
      { slug: "triage.md", title: "故障定级", contentMd: "# Triage" },
      { slug: "root-cause.md", title: "根因分析", contentMd: "# RCA" },
      { slug: "regression-plan.md", title: "回归计划", contentMd: "# Regression" },
    ],
    tags: ["bugfix", "regression"],
  },
];

const SAMPLE_DELEGATIONS: SanitizedExternalDelegation[] = [
  {
    id: "extdel_running_1",
    parentSessionId: "sess_parent_1",
    rootSessionId: "sess_root_1",
    workstreamId: "ws_1",
    targetHubLabel: "OSS Maintainer Hub",
    targetProfile: "oss",
    targetBotName: "MaintainerBot",
    remoteSessionId: "remote_1",
    title: "Implement Workstream Blueprints",
    branchName: "feat/workstream-blueprints",
    status: "running",
    stepCount: 8,
    summary: "Writing protocol schemas and unit tests",
    prUrl: null,
    wakePolicy: "immediate",
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now() - 10_000,
    completedAt: null,
  },
  {
    id: "extdel_done_2",
    parentSessionId: "sess_parent_2",
    rootSessionId: "sess_root_2",
    workstreamId: null,
    targetHubLabel: "OSS Maintainer Hub",
    targetProfile: "oss",
    targetBotName: "MaintainerBot",
    remoteSessionId: "remote_2",
    title: "Add Federation Dashboard",
    branchName: "feat/federation-dashboard",
    status: "completed",
    stepCount: 15,
    summary: "Opened PR with full QA verification",
    prUrl: "https://github.com/dawnforge2026/nous/pull/88",
    wakePolicy: "wait_all",
    createdAt: Date.now() - 600_000,
    updatedAt: Date.now() - 60_000,
    completedAt: Date.now() - 60_000,
  },
  {
    id: "extdel_failed_3",
    parentSessionId: "sess_parent_3",
    rootSessionId: "sess_root_3",
    workstreamId: null,
    targetHubLabel: "Staging Hub",
    targetProfile: "staging",
    targetBotName: "QaBot",
    remoteSessionId: "remote_3",
    title: "Verify remote build matrix",
    branchName: "fix/build-matrix",
    status: "failed",
    stepCount: 4,
    summary: "Remote node disconnected mid-run",
    prUrl: "javascript:alert(1)",
    wakePolicy: "immediate",
    createdAt: Date.now() - 900_000,
    updatedAt: Date.now() - 300_000,
    completedAt: Date.now() - 300_000,
  },
];

const SAMPLE_OVERVIEW: FederationOverviewResponse = {
  peers: [
    {
      id: "oss-hub",
      label: "OSS Maintainer Hub",
      targetProfile: "oss",
      hubUrl: "http://127.0.0.1:9787",
      allowedBots: ["MaintainerBot", "QaBot"],
      allowedCallerBots: ["CoordBot"],
      dlpEnabled: true,
    },
  ],
  summary: {
    activeCount: 1,
    completedCount: 1,
    failedCount: 1,
    cancelledCount: 0,
    totalCount: 3,
  },
  delegations: SAMPLE_DELEGATIONS,
};

describe("@nous/web Workstream Blueprint Picker", () => {
  it("accepts .md doc slugs while rejecting traversal and uppercase slugs", () => {
    expect(WORKSTREAM_DOC_SLUG_RE.test("prd.md")).toBe(true);
    expect(WORKSTREAM_DOC_SLUG_RE.test("root-cause.md")).toBe(true);
    expect(WORKSTREAM_DOC_SLUG_RE.test("release-checklist.md")).toBe(true);
    expect(WORKSTREAM_DOC_SLUG_RE.test("../escape.md")).toBe(false);
    expect(WORKSTREAM_DOC_SLUG_RE.test("foo..bar.md")).toBe(false);
    expect(WORKSTREAM_DOC_SLUG_RE.test(".hidden")).toBe(false);
    expect(WORKSTREAM_DOC_SLUG_RE.test("trailing.")).toBe(false);
  });

  it("renders blank card and blueprint cards with starter doc preview badges", () => {
    const html = renderToStaticMarkup(
      createElement(WorkstreamBlueprintPicker, {
        blueprints: SAMPLE_BLUEPRINTS,
        selectedBlueprintId: "feature-delivery",
        onSelect: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="workstream-blueprint-picker"');
    expect(html).toContain('data-testid="workstream-blueprint-card-blank"');
    expect(html).toContain("空白需求");
    expect(html).toContain('data-testid="workstream-blueprint-card-feature-delivery"');
    expect(html).toContain('data-selected="true"');
    expect(html).toContain("功能研发交付");
    expect(html).toContain("prd.md");
    expect(html).toContain("design.md");
    expect(html).toContain("verification.md");
    expect(html).toContain("缺陷根因与回归");
    expect(html).toContain("triage.md");
  });

  it("pre-fills brief/phase/tags on blueprint selection, preserves manual edits, and builds POST payload with blueprintId", () => {
    const initial: WorkstreamDraftFormState = {
      selectedBlueprintId: null,
      phase: "in_progress",
      briefMd: "",
      tagsText: "",
      autoFilledBriefMd: null,
      autoFilledTagsText: null,
    };

    // Select feature-delivery -> pre-fills brief, phase, tags
    const s1 = applyWorkstreamBlueprintSelection(initial, SAMPLE_BLUEPRINTS[0]!);
    expect(s1.selectedBlueprintId).toBe("feature-delivery");
    expect(s1.phase).toBe("planning");
    expect(s1.briefMd).toBe(SAMPLE_BLUEPRINTS[0]!.briefTemplate);
    expect(s1.tagsText).toBe("feature, delivery");

    // Switch to bug-investigation -> cleanly replaces auto-filled template
    const s2 = applyWorkstreamBlueprintSelection(s1, SAMPLE_BLUEPRINTS[1]!);
    expect(s2.selectedBlueprintId).toBe("bug-investigation");
    expect(s2.phase).toBe("in_progress");
    expect(s2.briefMd).toBe(SAMPLE_BLUEPRINTS[1]!.briefTemplate);
    expect(s2.tagsText).toBe("bugfix, regression");

    // User customizes brief -> switching blueprint preserves custom brief
    const userEdited: WorkstreamDraftFormState = {
      ...s2,
      briefMd: "## My custom engineering brief",
    };
    const s3 = applyWorkstreamBlueprintSelection(userEdited, SAMPLE_BLUEPRINTS[0]!);
    expect(s3.selectedBlueprintId).toBe("feature-delivery");
    expect(s3.briefMd).toBe("## My custom engineering brief");

    // Resetting to blank clears auto-filled brief when untouched
    const sBlank = applyWorkstreamBlueprintSelection(s1, null, "in_progress");
    expect(sBlank.selectedBlueprintId).toBeNull();
    expect(sBlank.briefMd).toBe("");
    expect(sBlank.tagsText).toBe("");

    // Submission payload includes blueprintId only when selected
    const bodyWithBp = buildCreateWorkstreamRequestBody({
      title: "  Blueprint Feature  ",
      phase: s1.phase,
      coordinatorBotId: "bot_1",
      briefMd: s1.briefMd,
      tagsText: s1.tagsText,
      blueprintId: s1.selectedBlueprintId,
    });
    expect(bodyWithBp).toEqual({
      title: "Blueprint Feature",
      phase: "planning",
      coordinatorBotId: "bot_1",
      briefMd: SAMPLE_BLUEPRINTS[0]!.briefTemplate,
      tags: ["feature", "delivery"],
      blueprintId: "feature-delivery",
    });

    const bodyBlank = buildCreateWorkstreamRequestBody({
      title: "Blank Workstream",
      phase: "in_progress",
      coordinatorBotId: "",
      briefMd: "",
      tagsText: "",
      blueprintId: null,
    });
    expect(bodyBlank).toEqual({
      title: "Blank Workstream",
      phase: "in_progress",
      coordinatorBotId: null,
    });
    expect("blueprintId" in bodyBlank).toBe(false);
  });
});

describe("@nous/web FederationDashboardPanel", () => {
  it("filters delegations accurately across all/active/completed/failed statuses and validates external URLs", () => {
    expect(filterFederationDelegations(SAMPLE_DELEGATIONS, "all")).toHaveLength(3);
    expect(filterFederationDelegations(SAMPLE_DELEGATIONS, "active").map((d) => d.id)).toEqual([
      "extdel_running_1",
    ]);
    expect(filterFederationDelegations(SAMPLE_DELEGATIONS, "completed").map((d) => d.id)).toEqual([
      "extdel_done_2",
    ]);
    expect(filterFederationDelegations(SAMPLE_DELEGATIONS, "failed").map((d) => d.id)).toEqual([
      "extdel_failed_3",
    ]);

    expect(isSafeExternalHttpUrl("https://github.com/dawnforge2026/nous/pull/88")).toBe(true);
    expect(isSafeExternalHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalHttpUrl("https://user:pass@example.com/pull/1")).toBe(false);
    expect(formatFederationDelegationStatus("running").label).toBe("运行中");
    expect(formatFederationDelegationStatus("completed").label).toBe("已完成");
    expect(formatFederationDelegationStatus("failed").label).toBe("失败");
  });

  it("renders peer cards with DLP shield badge, bot chips, PR link, and jump-to-parent-session button", () => {
    const onOpenSession = vi.fn();
    const html = renderToStaticMarkup(
      createElement(FederationDashboardPanel, {
        hubUrl: "http://127.0.0.1:8787",
        initialOverview: SAMPLE_OVERVIEW,
        onOpenSession,
      }),
    );

    expect(html).toContain('data-testid="federation-dashboard-panel"');
    expect(html).toContain('data-testid="federation-peers-grid"');
    expect(html).toContain('data-testid="federation-peer-card-oss-hub"');
    expect(html).toContain("OSS Maintainer Hub");
    expect(html).toContain("profile: oss");
    expect(html).toContain("DLP 脱敏保护已启用");
    expect(html).toContain("MaintainerBot");
    expect(html).toContain("QaBot");
    expect(html).toContain("CoordBot");

    // Status filter pills & counts
    expect(html).toContain('data-testid="federation-status-filter"');
    expect(html).toContain("全部 (3)");
    expect(html).toContain("运行中 (1)");
    expect(html).toContain("已完成 (1)");
    expect(html).toContain("失败 (1)");

    // Delegations rows, branches, steps, safe PR link, unsafe PR link suppressed, jump button
    expect(html).toContain('data-testid="federation-delegation-row-extdel_running_1"');
    expect(html).toContain("feat/workstream-blueprints");
    expect(html).toContain("8 步");
    expect(html).toContain('data-testid="federation-pr-link-extdel_done_2"');
    expect(html).toContain("https://github.com/dawnforge2026/nous/pull/88");
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).toContain('data-testid="federation-jump-parent-extdel_done_2"');
    expect(html).toContain("定位父会话");
  });

  it("renders friendly empty state when no peers or delegations are configured", () => {
    const html = renderToStaticMarkup(
      createElement(FederationDashboardPanel, {
        hubUrl: "http://127.0.0.1:8787",
        initialOverview: {
          peers: [],
          summary: {
            activeCount: 0,
            completedCount: 0,
            failedCount: 0,
            cancelledCount: 0,
            totalCount: 0,
          },
          delegations: [],
        },
      }),
    );
    expect(html).toContain('data-testid="federation-peers-empty"');
    expect(html).toContain("hub.federationPeers");
    expect(html).toContain('data-testid="federation-delegations-empty"');
  });

  it("integrates FederationDashboardPanel in ObservatoryView federation tab and SettingsView Hub section", () => {
    const obsHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(ObservatoryView, {
          hubUrl: "http://127.0.0.1:8787",
          overview: null,
          drafts: [],
          cronJobs: [],
          bots: [],
          initialSubTab: "federation",
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(obsHtml).toContain('data-testid="observatory-tab-federation"');
    expect(obsHtml).toContain("跨 Hub 联邦");
    expect(obsHtml).toContain('data-testid="federation-dashboard-panel"');

    const settingsHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SettingsView, {
          hubUrl: "http://127.0.0.1:8787",
          activeProfile: "default",
          themePreference: "light",
          resolvedTheme: "light",
          isDesktop: false,
          localProfiles: [],
          savedHubs: [],
          initialSection: "hub",
          onChangeThemePreference: () => undefined,
          onConnectLocalProfile: async () => undefined,
          onConnectSavedHub: async () => undefined,
          onSaveHubBookmark: () => undefined,
          onRemoveHubBookmark: () => undefined,
          onDisconnect: async () => undefined,
          onCheckUpdates: () => undefined,
        }),
      ),
    );
    expect(settingsHtml).toContain('data-testid="settings-section-hub"');
    expect(settingsHtml).toContain('data-testid="federation-dashboard-panel"');
  });
});
