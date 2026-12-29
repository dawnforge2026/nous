import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { DurableEventRecord, SessionSummary, WorkstreamSummary } from "../../lib/api.js";
import { RightInspector } from "../RightInspector.js";
import {
  clearPublishedSessionTimelineEvents,
  extractSessionDeliverables,
  publishSessionTimelineEvents,
  suggestDeliverableDocSlug,
} from "./deliverables-extractor.js";
import { InspectorDeliverablesPane } from "./InspectorDeliverablesPane.js";

function makeEvent(
  partial: Partial<DurableEventRecord> & Pick<DurableEventRecord, "kind" | "payload">,
): DurableEventRecord {
  return {
    eventId: partial.eventId ?? `evt_${Math.random().toString(36).slice(2, 9)}`,
    sessionId: partial.sessionId ?? "sess_gen2",
    seq: partial.seq ?? 1,
    turnIndex: partial.turnIndex ?? 1,
    generation: partial.generation ?? 1,
    kind: partial.kind,
    payload: partial.payload,
    createdAt: partial.createdAt ?? 1_770_000_000_000,
  };
}

function makeLongReportMarkdown(title = "Architecture Audit Report"): string {
  const bodyLines = Array.from({ length: 28 }, (_, i) => `- Finding #${i + 1}: verified invariant compliance.`);
  return [
    `# ${title}`,
    "",
    "## Executive Summary",
    "All core subsystems passed zero-network and isolation invariants.",
    "",
    "## Detailed Findings",
    ...bodyLines,
    "",
    "### Next Actions",
    "Proceed with rollout validation.",
  ].join("\n");
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = Date.now();
  return {
    id: "sess_deliv_1",
    botId: "bot_1",
    nodeId: "node_1",
    parentSessionId: null,
    rootSessionId: "sess_deliv_1",
    edgeKind: "root",
    delegationDepth: 0,
    title: "Deliverables Demo",
    source: "web",
    projectId: null,
    workstreamId: "ws_alpha",
    stageTag: "dev",
    contextMode: "standard",
    worktreeId: null,
    worktreePath: "/tmp/repo",
    branchName: "feat/deliverables",
    provider: "claude-acp",
    model: "claude-sonnet-4-5",
    effort: "high",
    contextWindowTokens: 200_000,
    lastTurnInputTokens: 1000,
    peakContextTokens: 1000,
    generation: 1,
    status: "idle",
    turnCount: 3,
    stepCount: 5,
    totalInputTokens: 5000,
    totalCachedTokens: 2000,
    totalOutputTokens: 1500,
    archived: false,
    pinned: false,
    firstUserPreview: "Generate architecture diagram",
    lastMessagePreview: "Done",
    createdAt: now - 5000,
    updatedAt: now,
    ...overrides,
  };
}

describe("Session Deliverables Canvas extractor & UI", () => {
  afterEach(() => {
    clearPublishedSessionTimelineEvents();
  });

  it("extracts mermaid, svg, nous-visual, media ArtifactRefs, touched files, and structured reports across rollover chains without duplicates", () => {
    const mermaidBlock = "flowchart LR\n  A[Client] --> B[Hub]\n  B --> C[Node]";
    const svgBlock = '<svg viewBox="0 0 100 40"><rect width="100" height="40" fill="#2563eb"/></svg>';
    const visualBlock = '<div class="kpi"><strong>99.9%</strong> SLA</div>';
    const reportMd = makeLongReportMarkdown("Q4 Reliability Review");

    const events: DurableEventRecord[] = [
      // Gen 1 events
      makeEvent({
        sessionId: "sess_gen1",
        seq: 1,
        turnIndex: 1,
        kind: "user_msg",
        createdAt: 1000,
        payload: {
          text: "Review screenshot",
          artifacts: [
            {
              artifactId: "art_img_1",
              mime: "image/png",
              byteSize: 24_576,
              sha256: "a".repeat(64),
              filename: "dashboard-capture.png",
              downloadUrl: "http://127.0.0.1:4317/api/v1/artifacts/art_img_1?token=old",
            },
          ],
        },
      }),
      makeEvent({
        sessionId: "sess_gen1",
        seq: 2,
        turnIndex: 1,
        kind: "tool_call",
        createdAt: 1100,
        payload: {
          callId: "c1",
          name: "write_file",
          toolCategory: "file_edit",
          input: { path: "./apps/hub/src/services/session-export.ts" },
        },
      }),
      makeEvent({
        sessionId: "sess_gen1",
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        createdAt: 1200,
        payload: {
          callId: "c2",
          name: "apply_patch",
          input: {
            patch: [
              "*** Begin Patch",
              "*** Update File: apps/hub/src/services/session-export.ts",
              "*** Add File: apps/web/src/components/inspector/InspectorDeliverablesPane.tsx",
              "*** End Patch",
            ].join("\n"),
          },
        },
      }),
      makeEvent({
        sessionId: "sess_gen1",
        seq: 4,
        turnIndex: 1,
        kind: "assistant_final",
        createdAt: 1300,
        payload: {
          finalText: [
            "## System Topology",
            "",
            "```mermaid",
            mermaidBlock,
            "```",
            "",
            "### Status Badge",
            "```svg",
            svgBlock,
            "```",
            "",
            "```nous-visual Live SLA Card",
            visualBlock,
            "```",
          ].join("\n"),
        },
      }),
      // Gen 2 rollover events (with duplicate diagram + refreshed media token + new PDF + report + checkpoint)
      makeEvent({
        sessionId: "sess_gen2",
        seq: 1,
        turnIndex: 2,
        kind: "tool_result",
        createdAt: 2000,
        payload: {
          callId: "c3",
          name: "nous_browser_inspect",
          artifacts: [
            {
              artifactId: "art_img_1",
              mime: "image/png",
              byteSize: 24_576,
              sha256: "a".repeat(64),
              filename: "dashboard-capture.png",
              downloadUrl: "http://127.0.0.1:4317/api/v1/artifacts/art_img_1?token=fresh",
            },
            {
              artifactId: "art_pdf_2",
              mime: "application/pdf",
              byteSize: 102_400,
              sha256: "b".repeat(64),
              filename: "spec-v2.pdf",
              downloadUrl: "http://127.0.0.1:4317/api/v1/artifacts/art_pdf_2?token=tok2",
            },
          ],
        },
      }),
      makeEvent({
        sessionId: "sess_gen2",
        seq: 2,
        turnIndex: 2,
        kind: "checkpoint",
        createdAt: 2100,
        payload: {
          commitOid: "abcdef123456",
          files: ["apps/hub/src/services/session-export.ts", "packages/protocol/src/cost-budget.ts"],
        },
      }),
      makeEvent({
        sessionId: "sess_gen2",
        seq: 3,
        turnIndex: 2,
        kind: "assistant_final",
        createdAt: 2200,
        payload: {
          // Contains duplicate mermaid block (should be deduplicated) + substantial report
          finalText: `${reportMd}\n\n\`\`\`mermaid\n${mermaidBlock}\n\`\`\``,
        },
      }),
      // Short reply with 1 heading -> must NOT be classified as structured report
      makeEvent({
        sessionId: "sess_gen2",
        seq: 4,
        turnIndex: 3,
        kind: "assistant_final",
        createdAt: 2300,
        payload: {
          finalText: "## Quick Note\nAll done!",
        },
      }),
    ];

    const items = extractSessionDeliverables(events);

    const visuals = items.filter((i) => i.kind === "visual");
    expect(visuals).toHaveLength(3);
    expect(visuals.find((v) => v.language === "mermaid")?.title).toBe("System Topology");
    expect(visuals.find((v) => v.language === "svg")?.title).toBe("Status Badge");
    expect(visuals.find((v) => v.language === "nous-visual")?.title).toBe("Live SLA Card");

    const media = items.filter((i) => i.kind === "media");
    expect(media).toHaveLength(2);
    const png = media.find((m) => m.artifactId === "art_img_1");
    expect(png?.mediaType).toBe("image");
    expect(png?.downloadUrl).toContain("token=fresh");
    expect(media.find((m) => m.artifactId === "art_pdf_2")?.mediaType).toBe("pdf");

    const files = items.filter((i) => i.kind === "file");
    expect(files).toHaveLength(3);
    const exportFile = files.find((f) => f.filePath === "apps/hub/src/services/session-export.ts");
    expect(exportFile?.opCount).toBe(3); // write_file + apply_patch + checkpoint
    expect(exportFile?.turnIndex).toBe(2); // latest touched turn

    const reports = items.filter((i) => i.kind === "report");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.title).toBe("Q4 Reliability Review");
    expect(reports[0]?.lineCount).toBeGreaterThanOrEqual(30);
    expect(reports[0]?.headingCount).toBeGreaterThanOrEqual(2);
  });

  it("generates valid workstream doc slugs for ASCII and non-ASCII titles", () => {
    expect(suggestDeliverableDocSlug("Q4 Reliability Review!")).toBe("q4-reliability-review");
    expect(suggestDeliverableDocSlug("架构评审报告")).toMatch(/^deliverable-[a-z0-9]+$/);
  });

  it("renders InspectorDeliverablesPane (cards, filters, Workstream save button) and RightInspector deliverables tab cleanly", () => {
    const session = makeSession();
    const ws: WorkstreamSummary = {
      id: "ws_alpha",
      title: "Alpha Release",
      status: "active",
      phase: "in_progress",
      coordinatorBotId: null,
      briefMd: "",
      tags: [],
      activeSessionCount: 1,
      totalSessionCount: 1,
      activeWorktreeCount: 0,
      docCount: 0,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
    };
    const events: DurableEventRecord[] = [
      makeEvent({
        sessionId: session.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "t1", name: "edit_file", input: { file_path: "src/index.ts" } },
      }),
      makeEvent({
        sessionId: session.id,
        turnIndex: 2,
        kind: "assistant_final",
        payload: {
          finalText: `${makeLongReportMarkdown("Delivery Plan")}\n\n\`\`\`mermaid\ngraph TD\n  A --> B\n\`\`\``,
        },
      }),
    ];

    const paneHtml = renderToStaticMarkup(
      createElement(InspectorDeliverablesPane, {
        active: true,
        hubUrl: "http://127.0.0.1:4317",
        theme: "light",
        session,
        workstreams: [ws],
        overrideEvents: events,
        onOpenFile: () => undefined,
        onJumpToTurn: () => undefined,
      }),
    );

    expect(paneHtml).toContain('data-testid="deliverables-pane"');
    expect(paneHtml).toContain('data-testid="deliverables-filter-all"');
    expect(paneHtml).toContain('data-testid="deliverables-filter-visual"');
    expect(paneHtml).toContain('data-testid="deliverables-filter-media"');
    expect(paneHtml).toContain('data-testid="deliverables-filter-file"');
    expect(paneHtml).toContain('data-testid="deliverables-filter-report"');
    expect(paneHtml).toContain("Delivery Plan");
    expect(paneHtml).toContain("src/index.ts");
    expect(paneHtml).toContain("存入 Workstream 文档");

    // Verify RightInspector tab renders with live badge count from published timeline events
    publishSessionTimelineEvents(session.id, events);
    const inspectorHtml = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:4317",
        theme: "dark",
        tab: "deliverables",
        onChangeTab: () => undefined,
        maximized: false,
        onToggleMaximize: () => undefined,
        onClose: () => undefined,
        session,
        bot: null,
        node: null,
        nodes: [],
        bots: [],
        workstreams: [ws],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => undefined,
        onPromoteChildToMain: () => undefined,
        onEditBotKnowledge: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    expect(inspectorHtml).toContain('data-testid="inspector-tab-deliverables"');
    expect(inspectorHtml).toContain(">产物<");
    expect(inspectorHtml).toContain('aria-selected="true"');
    expect(inspectorHtml).toContain(">3<");
  });
});
