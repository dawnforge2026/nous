import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NeedsYouView } from "./views/NeedsYouView.js";
import {
  AGENT_ANOMALY_KIND_META,
  getMemoryNoopRateBadgeMeta,
} from "./views/ObservatoryView.js";

describe("@nous/web Wave 2C: AgentOps Anomalies & Trajectory Draft Badges", () => {
  it("exposes strictly generic metadata for all 9 AgentOps anomaly kinds in ObservatoryView", () => {
    expect(Object.keys(AGENT_ANOMALY_KIND_META).sort()).toEqual([
      "CACHE_COLLAPSE",
      "FAILOVER_STORM",
      "HIGH_ROLLOVER",
      "L2_APPROVAL_WAIT",
      "LONG_TOOL_RUN",
      "STALLED_RUN",
      "TOKEN_BURN_SPIKE",
      "TOOL_ERROR_LOOP",
      "TOOL_THRASHING",
    ]);

    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const obsSrc = readFileSync(join(srcRoot, "views", "ObservatoryView.tsx"), "utf8");
    expect(obsSrc).toContain("AgentOps 异常诊断 (Anomalies)");
    expect(obsSrc).toContain("立即扫描 (Scan)");
    expect(obsSrc).toContain("提炼防坑 Skill 草案 (Distill)");
    expect(obsSrc).toContain("fetchObservatoryAnomalies");
    expect(obsSrc).toContain("scanObservatoryAnomalies");
    expect(obsSrc).toContain("updateObservatoryAnomalyStatus");
    expect(obsSrc).toContain("distillSessionTrajectory");
  });

  it("renders trajectory_distill and linked anomaly badges in NeedsYouView alongside manual drafts", () => {
    const html = renderToStaticMarkup(
      createElement(NeedsYouView, {
        hubUrl: "http://127.0.0.1:8787",
        bots: [
          {
            id: "bot_1",
            name: "Dev Bot",
            slug: "dev-bot",
            defaultNodeId: "node_1",
            defaultProvider: "codex-acp",
            defaultModel: "gpt-5-codex",
            defaultEffort: "medium",
            permissionPolicy: "L1",
            homeDir: "/workspace",
          },
        ],
        inbox: {
          generatedAt: Date.now(),
          pendingApprovals: [],
          pendingDecisions: [],
          pendingTakeovers: [],
          offlineNodes: [],
          failedJobs: [],
          pendingDrafts: [
            {
              id: "draft_traj_1",
              kind: "skill",
              sourceSession: "sess_1",
              sourceBotId: "bot_1",
              sourceBotName: "Dev Bot",
              title: "recover-bash-oom",
              contentMd: "## Symptom\nWorker OOM",
              status: "proposed",
              sourceKind: "trajectory_distill",
              anomalyId: "anom_abc123",
              createdAt: Date.now(),
            },
          ],
          totalCount: 1,
        },
        onOpenSession: () => {},
        onOpenNodes: () => {},
        onRefresh: () => {},
      }),
    );

    expect(html).toContain("draft-source-trajectory-badge");
    expect(html).toContain("轨迹自动蒸馏");
    expect(html).toContain("draft-linked-anomaly-badge");
    expect(html).toContain("异常 anom_abc123");
    expect(html).toContain("批准归入该 Bot 私有库");
  });

  it("exposes Memory Consolidation telemetry KPIs, NOOP rate health thresholds, GC trigger, and commit revert in ObservatoryView", () => {
    expect(getMemoryNoopRateBadgeMeta(0, 0)).toEqual({
      label: "—",
      badgeClass: "",
      warningText: null,
    });
    expect(getMemoryNoopRateBadgeMeta(0.75, 12)).toEqual({
      label: "75%",
      badgeClass: "ui-badge-ok",
      warningText: null,
    });
    expect(getMemoryNoopRateBadgeMeta(0.6, 10)).toEqual({
      label: "60%",
      badgeClass: "",
      warningText: null,
    });
    expect(getMemoryNoopRateBadgeMeta(0.33, 9)).toMatchObject({
      label: "33%",
      badgeClass: "ui-badge-warn",
    });
    expect(getMemoryNoopRateBadgeMeta(0.33, 9).warningText).toContain("日记化漂移");

    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const obsSrc = readFileSync(join(srcRoot, "views", "ObservatoryView.tsx"), "utf8");
    expect(obsSrc).toContain("现态记忆整合 (Memory Consolidation)");
    expect(obsSrc).toContain("执行记忆 GC (Run Memory GC)");
    expect(obsSrc).toContain("回滚 (Revert)");
    expect(obsSrc).toContain("fetchMemoryConsolidations");
    expect(obsSrc).toContain("runMemoryGc");
    expect(obsSrc).toContain("/api/v1/knowledge/revert");
  });
});
