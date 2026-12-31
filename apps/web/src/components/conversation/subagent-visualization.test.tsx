import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  DurableEventRecord,
  SessionSummary,
  SubagentEventsResponse,
  SubagentSummaryRecord,
} from "../../lib/api.js";
import {
  buildConversationTimeline,
  clusterRepeatedToolErrors,
  describeToolCall,
  stripCliSwarmBoardHints,
  type NativeSubagentLane,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { SubagentDetailDrawer } from "./SubagentDetailDrawer.js";
import {
  resolveCleanSubagentRole,
  sanitizeInternalIds,
  SubagentSwimlanes,
} from "./SubagentSwimlanes.js";
import {
  classifyToolTimelineErrors,
  formatHumanToolSummary,
  ToolTimelineGroup,
} from "./ToolTimelineGroup.js";
import { ConversationTurnBlock } from "./TurnBlock.js";

const MOCK_SESSION: SessionSummary = {
  id: "sess_subagent_viz",
  botId: "bot_coord",
  nodeId: "node_local",
  title: "Multi-Agent Research Session",
  branchName: "feat/subagent-viz",
  worktreePath: "/workspace/wt/subagent-viz",
  provider: "mock-acp",
  model: "claude-sonnet-4",
  effort: "high",
  generation: 1,
  status: "idle",
  turnCount: 1,
  stepCount: 6,
  totalInputTokens: 5000,
  totalCachedTokens: 2000,
  totalOutputTokens: 1200,
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_060_000,
};

function makeStep(overrides: Partial<ToolExecutionStep> = {}): ToolExecutionStep {
  return {
    id: `step_${Math.random().toString(36).slice(2, 8)}`,
    callId: `call_${Math.random().toString(36).slice(2, 8)}`,
    name: "read_file",
    label: "读取与检索",
    detail: "src/index.ts",
    category: "read",
    input: { path: "src/index.ts" },
    status: "done",
    isError: false,
    durationMs: 40,
    ...overrides,
  };
}

describe("Subagent visualization, honest error semantics, and drill-down drawer", () => {
  it("strips truncated 8-hex Subagent/Agent labels and replaces fallback titles with clean numbered roles", () => {
    expect(sanitizeInternalIds("Subagent 2c1f07ac")).toBe("Subagent");
    expect(sanitizeInternalIds("Agent a1b2c3d4")).toBe("Agent");
    expect(sanitizeInternalIds("subagent_2c1f07ac")).toBe("");
    expect(sanitizeInternalIds("Worker deadbeef · 架构审查")).toBe("Worker · 架构审查");
    expect(sanitizeInternalIds("Agent helper")).toBe("Agent helper");

    const lane1: NativeSubagentLane = {
      subagentId: "2c1f07ac-1111-4222-8333-444444444444",
      role: "Subagent 2c1f07ac",
      status: "done",
      startedAt: 1000,
      tools: [],
    };
    const lane2: NativeSubagentLane = {
      subagentId: "a1b2c3d4-1111-4222-8333-444444444444",
      role: "Agent a1b2c3d4",
      status: "done",
      startedAt: 1000,
      tools: [],
    };
    expect(resolveCleanSubagentRole(lane1, 0)).toBe("子代理 #1");
    expect(resolveCleanSubagentRole(lane2, 1)).toBe("子代理 #2");
  });

  it("classifies invoke_subagent, manage_subagents, swarm, and Claude Agent/Task as category 'subagent' (never 'delegate' or 'exec')", () => {
    const invokeRes = describeToolCall("invoke_subagent", {
      TypeName: "research",
      Role: "Frontend Inspector",
      Prompt: "Audit TurnBlock and SubagentSwimlanes",
    });
    expect(invokeRes.category).toBe("subagent");
    expect(invokeRes.label).toContain("启动子代理");
    expect(invokeRes.label).toContain("Frontend Inspector");
    expect(invokeRes.label).not.toContain("跨机委派");
    expect(invokeRes.label).not.toContain("执行命令");

    // Even when legacy backend tagged `Run manage_subagents` as `shell`, must classify as `subagent`!
    const manageRes = describeToolCall("Run manage_subagents", { Action: "list" }, "shell");
    expect(manageRes.category).toBe("subagent");
    expect(manageRes.label).toBe("管理子代理");
    expect(manageRes.detail).toBe("list");

    const claudeAgent = describeToolCall("Agent", {
      subagent_type: "Explore",
      description: "Find Swift models",
      prompt: "Locate SubagentLaneModel",
    });
    expect(claudeAgent.category).toBe("subagent");
    expect(claudeAgent.label).toContain("启动子代理");

    const swarmRes = describeToolCall("swarm", {
      action: "add",
      name: "worker-1",
      brief: "Run checks",
    });
    expect(swarmRes.category).toBe("subagent");
    expect(swarmRes.label).toContain("启动子代理");
  });

  it("reports honest tool summaries separating failed attempts and flags high-error-rate loops as 'warning' (never 'recovered')", () => {
    // 2 succeeded + 38 failed read_file calls followed by 1 final succeeded read_file
    const steps: ToolExecutionStep[] = [
      makeStep({ id: "ok_1", status: "done", isError: false }),
      ...Array.from({ length: 38 }, (_, i) =>
        makeStep({
          id: `err_${i}`,
          status: "error",
          isError: true,
          output: `ENOENT: no such file or directory, open '/repo/missing_${i}.ts'`,
        }),
      ),
      makeStep({ id: "ok_2", status: "done", isError: false }),
    ];

    const summary = formatHumanToolSummary(steps);
    expect(summary).toBe("读取 2 个文件 · 38 次失败");
    expect(summary).not.toContain("读取 40 个文件");

    const classification = classifyToolTimelineErrors(steps);
    expect(classification.severity).toBe("warning");
    expect(classification.errorCount).toBe(38);
    expect(classification.recoveredCount).toBe(0);
    expect(classification.maxConsecutiveErrors).toBe(38);
    expect(classification.errorRate).toBeCloseTo(38 / 40, 4);

    // 5 consecutive errors out of 30 total steps (< 30% overall, but >= 5 consecutive -> warning!)
    const consecutiveBurst: ToolExecutionStep[] = [
      ...Array.from({ length: 20 }, (_, i) => makeStep({ id: `ok_a_${i}` })),
      ...Array.from({ length: 5 }, (_, i) =>
        makeStep({ id: `burst_${i}`, status: "error", isError: true, output: "file does not exist" }),
      ),
      ...Array.from({ length: 5 }, (_, i) => makeStep({ id: `ok_b_${i}` })),
    ];
    const burstClass = classifyToolTimelineErrors(consecutiveBurst);
    expect(burstClass.severity).toBe("warning");
    expect(burstClass.maxConsecutiveErrors).toBe(5);
    expect(burstClass.recoveredCount).toBe(0);

    // UI renders warning badge and never whitewashes as recovered
    const html = renderToStaticMarkup(createElement(ToolTimelineGroup, { tools: steps }));
    expect(html).toContain('data-error-severity="warning"');
    expect(html).toContain('data-testid="tool-warning-badge"');
    expect(html).not.toContain('data-testid="tool-recovered-note"');
  });

  it("clusters repeated identical tool errors into compact expandable clusters", () => {
    const steps: ToolExecutionStep[] = [
      makeStep({ id: "ok_0", status: "done" }),
      ...Array.from({ length: 38 }, (_, i) =>
        makeStep({
          id: `e_${i}`,
          name: "read_file",
          status: "error",
          isError: true,
          output: `Error: ENOENT: no such file or directory, open '/work/file_${i}.ts'`,
        }),
      ),
      makeStep({ id: "ok_1", status: "done" }),
    ];

    const clustered = clusterRepeatedToolErrors(steps);
    expect(clustered).toHaveLength(3);
    expect(clustered[0]!.kind).toBe("step");
    expect(clustered[1]!.kind).toBe("error_cluster");
    if (clustered[1]!.kind === "error_cluster") {
      expect(clustered[1]!.toolName).toBe("read_file");
      expect(clustered[1]!.count).toBe(38);
      expect(clustered[1]!.signature).toBe("read_file: file does not exist");
      expect(clustered[1]!.steps).toHaveLength(38);
    }
    expect(clustered[2]!.kind).toBe("step");
  });

  it("merges subagentSummaries, live progress events, and legacy prefixed tools cleanly without duplicates and renders 4 concurrent lanes at Turn level", () => {
    const baseTs = 1_760_000_000_000;
    const summaries: SubagentSummaryRecord[] = [
      {
        subagentId: "2c1f07ac-0001-4000-8000-000000000001",
        turnIndex: 1,
        role: "Subagent 2c1f07ac",
        agentType: "research",
        model: "claude-sonnet-4",
        status: "completed",
        promptPreview: "Inspect backend SQLite indexes",
        summaryPreview: "Found 2 missing indexes on subagent_runs.",
        finalReport: "## Findings\n- Missing index on `turn_index`",
        workspaceUris: ["file:///workspace/repo"],
        startedAt: baseTs,
        completedAt: baseTs + 120_000,
        durationMs: 120_000,
        stepCount: 40,
        successCount: 2,
        errorCount: 38,
        highErrorRate: true,
        errorGroups: [
          {
            key: "read_file: file does not exist",
            toolName: "read_file",
            count: 38,
            sampleMessage: "file does not exist",
          },
        ],
        usage: { inputTokens: 12_000, outputTokens: 2_400, cachedTokens: 6_000 },
      },
      {
        subagentId: "sub_lane_2",
        turnIndex: 1,
        role: "Frontend Architect",
        agentType: "Explore",
        status: "completed",
        promptPreview: "Audit TurnBlock rendering",
        summaryPreview: "TurnBlock now renders SubagentSwimlanes at turn level.",
        startedAt: baseTs + 5_000,
        completedAt: baseTs + 105_000,
        durationMs: 100_000,
        stepCount: 8,
        successCount: 8,
        errorCount: 0,
        highErrorRate: false,
        errorGroups: [],
        usage: { inputTokens: 6_000, outputTokens: 1_100 },
      },
      {
        subagentId: "sub_lane_3",
        turnIndex: 1,
        role: "iOS Reviewer",
        agentType: "worker",
        status: "running",
        promptPreview: "Check Swift 6 Sendable models",
        currentAction: "read_file · SubagentLaneModel.swift",
        thinkingPreview: "Verifying actor isolation for HubTransport extension",
        startedAt: baseTs + 10_000,
        stepCount: 5,
        successCount: 5,
        errorCount: 0,
        highErrorRate: false,
        errorGroups: [],
      },
      {
        subagentId: "sub_lane_4",
        turnIndex: 1,
        role: "QA Verifier",
        agentType: "research",
        status: "error",
        promptPreview: "Run Playwright checks",
        summaryPreview: "Browser launch failed on missing display.",
        startedAt: baseTs + 15_000,
        completedAt: baseTs + 75_000,
        durationMs: 60_000,
        stepCount: 3,
        successCount: 0,
        errorCount: 3,
        highErrorRate: true,
        errorGroups: [
          { key: "run_command: exit 1", toolName: "run_command", count: 3, sampleMessage: "exit 1" },
        ],
      },
    ];

    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Run 4 parallel research subagents", permissionLevel: "L1" },
        createdAt: baseTs,
      },
      {
        seq: 2,
        eventId: "ev_n1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_narration",
        payload: { text: "Dispatching 4 subagents in parallel." },
        createdAt: baseTs + 500,
      },
      {
        seq: 3,
        eventId: "ev_prog",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_progress",
        payload: {
          subagentId: "sub_lane_3",
          status: "running",
          stepCount: 6,
          successCount: 6,
          errorCount: 0,
          currentAction: "grep_search · HubTransport",
          thinkingPreview: "Checking async throws signatures",
          updatedAt: baseTs + 40_000,
        },
        createdAt: baseTs + 40_000,
      },
      {
        seq: 4,
        eventId: "ev_final",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "All 4 subagents reported back." },
        createdAt: baseTs + 130_000,
      },
    ];

    const turns = buildConversationTimeline(events, [], summaries);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.subagents).toHaveLength(4);
    const lane3 = turns[0]!.subagents!.find((l) => l.subagentId === "sub_lane_3")!;
    expect(lane3.stepCount).toBe(6);
    expect(lane3.currentAction).toBe("grep_search · HubTransport");

    // Render TurnBlock directly and verify first-class Turn-level overview card & 4 lane cards
    const html = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        turn: turns[0]!,
        turnEvents: events,
        segmentSessionId: MOCK_SESSION.id,
        readOnly: false,
        isCurrentSegment: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: MOCK_SESSION,
        bot: null,
        bots: [],
        botById: new Map(),
        nodeById: new Map(),
        childSessionById: new Map(),
        activeStreamSessionId: MOCK_SESSION.id,
        flashedTurn: null,
        liveAttachesToLastTurn: false,
        lastTurnIndex: 1,
        latestFinalTurnIndex: 1,
        isRunning: false,
        sending: false,
        rollingBackTurn: null,
        runningElapsedMs: 0,
        liveText: "",
        liveThinking: "",
        copiedKey: null,
        cancellingTakeoverId: null,
        busyDecisionId: null,
        liveTakeoverStatusById: new Map(),
        liveDecisionById: new Map(),
        resolveBotIdForChildReport: () => undefined,
        onOpenInspector: () => {},
        onOpenFile: () => {},
        onCopyText: async () => {},
        onQuickReply: async () => {},
        onResolveApproval: async () => {},
        onCancelTakeover: async () => {},
        onAnswerDecision: async () => {},
        onDismissDecision: async () => {},
        onInlineRollback: async () => {},
        onRollbackAndResend: async () => {},
      }),
    );

    const visibleText = html.replace(/<[^>]+>/g, " ");
    expect(html).toContain('data-testid="subagent-overview-card"');
    expect(html.match(/data-testid="subagent-lane-card"/g)).toHaveLength(4);
    expect(html).toContain('data-testid="subagent-error-alert-badge"');
    expect(html).toContain('data-testid="subagent-conclusion-preview"');
    expect(html).toContain('data-testid="subagent-timing-summary"');
    expect(html).toContain('data-testid="subagent-token-pill"');
    expect(visibleText).toContain("并发子代理 · 4 路");
    expect(visibleText).toContain("子代理 #1");
    expect(visibleText).not.toContain("2c1f07ac");
    expect(visibleText).toContain("38 次失败");
    expect(visibleText).toContain("Found 2 missing indexes on subagent_runs.");
    expect(visibleText).toContain("查看轨迹与汇报");
  });

  it("renders SubagentDetailDrawer with prompt, workspace mounts, markdown report, metadata, onlyErrors toggle, and collapsed error clusters", () => {
    const lane: NativeSubagentLane = {
      subagentId: "sub_drawer_1",
      role: "Backend Auditor",
      agentType: "research",
      model: "claude-sonnet-4",
      status: "done",
      prompt: "Audit every route in apps/hub/src and report missing indexes.",
      promptPreview: "Audit every route in apps/hub/src",
      summaryPreview: "Found 2 missing indexes.",
      finalReport: "### Audit Summary\n- Add index on `subagent_runs(session_id, turn_index)`",
      workspaceUris: ["file:///workspace/nous"],
      startedAt: 1_760_000_000_000,
      completedAt: 1_760_000_090_000,
      durationMs: 90_000,
      stepCount: 40,
      successCount: 2,
      errorCount: 38,
      highErrorRate: true,
      errorGroups: [
        {
          key: "read_file: file does not exist",
          toolName: "read_file",
          count: 38,
          sampleMessage: "file does not exist",
        },
      ],
      usage: { inputTokens: 15_000, outputTokens: 3_000, cachedTokens: 8_000 },
      tools: [
        makeStep({ id: "ok_1", status: "done" }),
        ...Array.from({ length: 38 }, (_, i) =>
          makeStep({
            id: `err_${i}`,
            name: "read_file",
            status: "error",
            isError: true,
            output: `ENOENT: no such file or directory, open '/missing/${i}.ts'`,
          }),
        ),
        makeStep({ id: "ok_2", status: "done" }),
      ],
    };

    const mockFetch = vi.fn(
      async (): Promise<SubagentEventsResponse> => ({
        sessionId: MOCK_SESSION.id,
        subagentId: lane.subagentId,
        summary: null,
        events: [],
        hasMore: false,
        totalCount: 40,
        errorCount: 38,
      }),
    );

    const drawerHtml = renderToStaticMarkup(
      createElement(SubagentDetailDrawer, {
        lane,
        cleanRole: "Backend Auditor",
        sessionId: MOCK_SESSION.id,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        onClose: () => {},
        fetchEventsOverride: mockFetch,
      }),
    );

    expect(drawerHtml).toContain('data-testid="subagent-detail-drawer"');
    expect(drawerHtml).toContain('data-testid="subagent-scope-badge"');
    expect(drawerHtml).toContain("同会话并发子代理");
    expect(drawerHtml).toContain('data-testid="subagent-prompt-section"');
    expect(drawerHtml).toContain('data-testid="subagent-workspace-mounts"');
    expect(drawerHtml).toContain('data-testid="subagent-final-report-section"');
    expect(drawerHtml).toContain("Audit Summary");
    expect(drawerHtml).toContain('data-testid="subagent-trace-section"');
    expect(drawerHtml).toContain('data-testid="subagent-trace-only-errors-toggle"');
    expect(drawerHtml).toContain('data-testid="subagent-error-cluster"');
    expect(drawerHtml).toContain("read_file 失败 × 38");
    expect(drawerHtml).toContain('data-testid="subagent-metadata-section"');
    expect(drawerHtml).toContain("18K");

    // Also verify standalone SubagentSwimlanes renders cleanly with compact mode
    const compactHtml = renderToStaticMarkup(
      createElement(SubagentSwimlanes, { lanes: [lane], compact: true }),
    );
    expect(compactHtml).toContain('data-compact="true"');
    expect(compactHtml).toContain('data-testid="subagent-error-alert-badge"');

    // Enriched onlyErrors=1 tool_result-only events recover real tool name, category, input, and cluster signature
    const errorOnlyEvents: DurableEventRecord[] = [0, 1, 2].map((i) => ({
      seq: 100 + i,
      eventId: `ev_err_only_${i}`,
      sessionId: MOCK_SESSION.id,
      turnIndex: 1,
      generation: 1,
      kind: "tool_result",
      payload: {
        callId: `${lane.subagentId}:r_${i}`,
        name: "read_file",
        toolCategory: "file_read",
        input: { Path: `/repo/missing_${i}.ts` },
        output: `ENOENT: file does not exist /repo/missing_${i}.ts`,
        isError: true,
        durationMs: 12,
        subagentId: lane.subagentId,
        isSubagentTool: true,
      },
      createdAt: 1_760_000_000_000 + i * 100,
    }));
    const errOnlyTurns = buildConversationTimeline(errorOnlyEvents);
    expect(errOnlyTurns[0]?.tools).toHaveLength(3);
    expect(errOnlyTurns[0]!.tools[0]).toMatchObject({
      name: "read_file",
      category: "read",
      input: { Path: "/repo/missing_0.ts" },
      isError: true,
    });
    const errOnlyClusters = clusterRepeatedToolErrors(errOnlyTurns[0]!.tools, { collapseNonAdjacent: true });
    expect(errOnlyClusters).toHaveLength(1);
    expect(errOnlyClusters[0]).toMatchObject({
      kind: "error_cluster",
      toolName: "read_file",
      count: 3,
    });

    // AGY `File ../../../path/Foo.swift` + `File ../../../path/Bar.swift` collapse into ONE `read_file` cluster!
    const agyFileErrSteps = [
      makeStep({
        id: "agy_f1",
        name: "File ../../../apps/ios/Foo.swift",
        status: "error",
        isError: true,
        output: "ENOENT: file does not exist ../../../apps/ios/Foo.swift",
      }),
      makeStep({
        id: "agy_f2",
        name: "File ../../../apps/ios/Bar.swift",
        status: "error",
        isError: true,
        output: "ENOENT: file does not exist ../../../apps/ios/Bar.swift",
      }),
    ];
    const agyClusters = clusterRepeatedToolErrors(agyFileErrSteps);
    expect(agyClusters).toHaveLength(1);
    expect(agyClusters[0]).toMatchObject({
      kind: "error_cluster",
      toolName: "read_file",
      signature: "read_file: file does not exist",
      count: 2,
    });

    // SubagentDetailDrawer renders interleaved subagent_thought + tool steps + subagent_message blocks cleanly
    const conversationalEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_th_1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_thought",
        payload: { type: "subagent_thought", subagentId: lane.subagentId, text: "Comparing route schemas." },
        createdAt: 1_760_000_001_000,
      },
      {
        seq: 2,
        eventId: "ev_msg_stage",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_message",
        payload: { type: "subagent_message", subagentId: lane.subagentId, text: "Checked 2 files so far." },
        createdAt: 1_760_000_002_000,
      },
      {
        seq: 3,
        eventId: "ev_tc_1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: `${lane.subagentId}:c1`, name: "File ../../../apps/ios/Foo.swift", input: {} },
        createdAt: 1_760_000_003_000,
      },
      {
        seq: 4,
        eventId: "ev_tr_1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: `${lane.subagentId}:c1`, output: "ENOENT: file does not exist", isError: true, durationMs: 5 },
        createdAt: 1_760_000_004_000,
      },
      {
        seq: 5,
        eventId: "ev_msg_final",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_message",
        payload: {
          type: "subagent_message",
          subagentId: lane.subagentId,
          text: "### Final Verdict\nReady to merge.",
          isFinalReport: true,
        },
        createdAt: 1_760_000_005_000,
      },
    ];
    const convHtml = renderToStaticMarkup(
      createElement(SubagentDetailDrawer, {
        lane: { ...lane, stepCount: 1, errorCount: 1, successCount: 0, tools: [] },
        cleanRole: "Backend Auditor",
        sessionId: MOCK_SESSION.id,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        onClose: () => {},
        fetchEventsOverride: mockFetch,
        initialEvents: conversationalEvents,
      }),
    );
    expect(convHtml).toContain('data-testid="subagent-thought-block"');
    expect(convHtml).toContain('aria-expanded="false"');
    expect(convHtml).toContain('data-testid="subagent-message-block"');
    expect(convHtml).toContain('data-final-report="true"');
    expect(convHtml).toContain("阶段输出");
    expect(convHtml).toContain("最终汇报");
    expect(convHtml).toContain("对话与轨迹 (1)");
  });

  it("strips standalone AGY open_board CLI hints in static/streaming MarkdownRenderer and persisted TurnBlock while preserving fenced code blocks and inline code", () => {
    const legacyPersistedMd = [
      "Swarm coordinated 2 workers and collected all reports.",
      "",
      "```text",
      "Run /swarm board (default shortcut alt+s) to open the live board.",
      "```",
      "",
      "Inline doc mention: `Run /swarm board (default shortcut alt+s) to open the live board.`",
      "",
      "Run /swarm board (default shortcut alt+s) to open the live board.",
    ].join("\n");

    const sanitized = stripCliSwarmBoardHints(legacyPersistedMd);
    expect(sanitized).toContain(
      "```text\nRun /swarm board (default shortcut alt+s) to open the live board.\n```",
    );
    expect(sanitized).toContain(
      "Inline doc mention: `Run /swarm board (default shortcut alt+s) to open the live board.`",
    );
    expect(sanitized.endsWith("to open the live board.")).toBe(false);

    // Unclosed streaming code fence preserves text verbatim
    const streamingFence =
      "Example:\n```bash\nRun /swarm board (default shortcut alt+s) to open the live board.";
    expect(stripCliSwarmBoardHints(streamingFence)).toBe(streamingFence);

    // Static persisted message without fenced code block removes the dead CLI hint completely
    const plainLegacy =
      "All swarm checks finished.\n\nRun /swarm board (default shortcut alt+s) to open the live board.\n";
    const staticHtml = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: plainLegacy,
        eventId: "ev_swarm_legacy_1",
        streaming: false,
      }),
    );
    expect(staticHtml).toContain("All swarm checks finished.");
    expect(staticHtml).not.toContain("/swarm board");
    expect(staticHtml).not.toContain("alt+s");

    // Streaming mode strips standalone line cleanly as well
    const streamingHtml = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: plainLegacy,
        eventId: "ev_swarm_stream_1",
        streaming: true,
      }),
    );
    expect(streamingHtml).toContain("All swarm checks finished.");
    expect(streamingHtml).not.toContain("/swarm board");

    // Fenced code block inside MarkdownRenderer stays verbatim while trailing standalone line is stripped
    const mixedHtml = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: legacyPersistedMd,
        eventId: "ev_swarm_mixed_1",
        streaming: false,
      }),
    );
    const occurrences = mixedHtml.match(/open the live board\./g) ?? [];
    // Exactly 2 occurrences: 1 in fenced code block + 1 in inline code (3rd standalone line removed)
    expect(occurrences).toHaveLength(2);
  });

  it("renders AGY swarm-backed SubagentSwimlanes with member names, models, live thinking, and click-to-inspect details", () => {
    const baseTs = 1_760_000_000_000;
    const swarmEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_sw_u1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "/swarm audit backend and frontend", permissionLevel: "L1" },
        createdAt: baseTs,
      },
      {
        seq: 2,
        eventId: "ev_sw_sp1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_spawn",
        payload: {
          type: "subagent_spawn",
          subagentId: "aaaaaaaa-1111-4222-8333-444444444441",
          parentCallId: "tc_sw_add_1",
          role: "researcher",
          agentType: "swarm",
          model: "gemini-2.5-pro",
          promptPreview: "Audit Hub API routes",
          startedAt: baseTs + 100,
        },
        createdAt: baseTs + 100,
      },
      {
        seq: 3,
        eventId: "ev_sw_sp2",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_spawn",
        payload: {
          type: "subagent_spawn",
          subagentId: "bbbbbbbb-1111-4222-8333-444444444442",
          parentCallId: "tc_sw_add_2",
          role: "auditor",
          agentType: "swarm",
          model: "claude-sonnet-4",
          promptPreview: "Review Web rendering",
          startedAt: baseTs + 150,
        },
        createdAt: baseTs + 150,
      },
      {
        seq: 4,
        eventId: "ev_sw_prog1",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_progress",
        payload: {
          type: "subagent_progress",
          subagentId: "aaaaaaaa-1111-4222-8333-444444444441",
          status: "running",
          stepCount: 3,
          successCount: 3,
          errorCount: 0,
          currentAction: "Inspecting apps/hub/src/routes.ts",
          thinkingPreview: "Checking auth middleware coverage",
          usage: { inputTokens: 2000, outputTokens: 450, cachedTokens: 800 },
          updatedAt: baseTs + 5_000,
        },
        createdAt: baseTs + 5_000,
      },
      {
        seq: 5,
        eventId: "ev_sw_done2",
        sessionId: MOCK_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "subagent_done",
        payload: {
          type: "subagent_done",
          subagentId: "bbbbbbbb-1111-4222-8333-444444444442",
          role: "auditor",
          agentType: "swarm",
          model: "claude-sonnet-4",
          status: "completed",
          startedAt: baseTs + 150,
          completedAt: baseTs + 12_150,
          durationMs: 12_000,
          stepCount: 4,
          successCount: 4,
          errorCount: 0,
          summaryPreview: "@coordinator [done] Web markdown sanitization verified.",
          finalReport: "@coordinator [done] Web markdown sanitization verified.",
          usage: { inputTokens: 1800, outputTokens: 320 },
        },
        createdAt: baseTs + 12_150,
      },
    ];

    const turns = buildConversationTimeline(swarmEvents, [], []);
    expect(turns).toHaveLength(1);
    const lanes = turns[0]!.subagents ?? [];
    expect(lanes).toHaveLength(2);

    const html = renderToStaticMarkup(
      createElement(SubagentSwimlanes, {
        lanes,
        sessionId: MOCK_SESSION.id,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
      }),
    );
    expect(html).toContain('data-testid="subagent-overview-card"');
    expect(html).toContain("researcher");
    expect(html).toContain("auditor");
    expect(html).toContain("swarm");
    expect(html).toContain("gemini-2.5-pro");
    expect(html).toContain("claude-sonnet-4");
    expect(html).toContain("Inspecting apps/hub/src/routes.ts");
    expect(html).toContain("Checking auth middleware coverage");
    expect(html).toContain("Web markdown sanitization verified.");
    expect(html).toContain("查看轨迹与汇报");
  });
});
