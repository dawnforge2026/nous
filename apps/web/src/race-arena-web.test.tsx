import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionRaceRecord, SessionSummary } from "./lib/api.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import { RaceSwimlaneCard } from "./components/race/RaceSwimlaneCard.js";
import { RaceStageBar } from "./components/race/RaceStageBar.js";
import { RaceOverviewDiffView } from "./components/race/RaceOverviewDiffView.js";
import { RaceBroadcastComposer } from "./components/race/RaceBroadcastComposer.js";
import { SidebarRaceGroup } from "./components/race/SidebarRaceGroup.js";
import { SidebarSessionRow } from "./components/layout/SidebarSessionRow.js";
import {
  buildRaceSessionContext,
  formatRaceLaneBadge,
  getRaceLaneDisplayName,
  isRaceBlindHidden,
  stripLegacyRaceTitlePrefix,
} from "./components/race/race-events.js";

function makeSampleRace(overrides?: Partial<SessionRaceRecord>): SessionRaceRecord {
  return {
    id: "race_demo123456",
    title: "Caching Layer Showdown",
    initialPrompt: "Implement an LRU cache",
    sourceSessionId: null,
    sourceTurnIndex: null,
    parentSessionId: "sess_parent1",
    workstreamId: "ws_1",
    projectId: "proj_1",
    isolationMode: "auto_isolated",
    blindMode: true,
    blindRevealedAt: null,
    status: "running",
    winnerLaneId: null,
    winnerSessionId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    pendingApprovalsCount: 1,
    lanes: [
      {
        raceId: "race_demo123456",
        laneId: "lane_1",
        laneIndex: 0,
        label: "Engineer (claude/claude-opus-4-6)",
        blindAlias: "Candidate B",
        botId: "bot_1",
        botName: "Engineer",
        nodeId: "node_1",
        sessionId: "sess_lane1",
        provider: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        worktreeId: "wt_1",
        worktreePath: "/repo/.nous-worktrees/lane-1",
        branchName: "race/demo1234/lane-1-claude",
        status: "active",
        eliminatedAt: null,
        eliminatedReason: null,
        createdAt: 1_700_000_000_000,
        sessionStatus: "running",
        elapsedMs: 12_400,
        totalInputTokens: 5_000,
        totalCachedTokens: 2_000,
        totalOutputTokens: 1_200,
        pendingApprovalsCount: 1,
        filesChanged: 2,
        additions: 45,
        deletions: 8,
        latestStepPreview: "Editing src/cache.ts",
      },
      {
        raceId: "race_demo123456",
        laneId: "lane_2",
        laneIndex: 1,
        label: "Engineer (codex/gpt-5.4)",
        blindAlias: "Candidate A",
        botId: "bot_1",
        botName: "Engineer",
        nodeId: "node_1",
        sessionId: "sess_lane2",
        provider: "codex",
        model: "gpt-5.4",
        effort: "medium",
        worktreeId: "wt_2",
        worktreePath: "/repo/.nous-worktrees/lane-2",
        branchName: "race/demo1234/lane-2-codex",
        status: "active",
        eliminatedAt: null,
        eliminatedReason: null,
        createdAt: 1_700_000_000_000,
        sessionStatus: "idle",
        elapsedMs: 8_200,
        totalInputTokens: 4_000,
        totalCachedTokens: 1_000,
        totalOutputTokens: 900,
        pendingApprovalsCount: 0,
        filesChanged: 1,
        additions: 30,
        deletions: 2,
        finalResponsePreview: "Implemented O(1) LRU cache with unit tests.",
      },
      {
        raceId: "race_demo123456",
        laneId: "lane_3",
        laneIndex: 2,
        label: "Engineer (agy-acp/gemini-3.1-pro)",
        blindAlias: "Candidate C",
        botId: "bot_1",
        botName: "Engineer",
        nodeId: "node_1",
        sessionId: "sess_lane3",
        provider: "agy-acp",
        model: "gemini-3.1-pro",
        effort: "high",
        worktreeId: "wt_3",
        worktreePath: "/repo/.nous-worktrees/lane-3",
        branchName: "race/demo1234/lane-3-agy",
        status: "eliminated",
        eliminatedAt: 1_700_000_005_000,
        eliminatedReason: "too slow",
        createdAt: 1_700_000_000_000,
        sessionStatus: "idle",
        elapsedMs: 5_000,
        totalInputTokens: 2_000,
        totalCachedTokens: 0,
        totalOutputTokens: 400,
        pendingApprovalsCount: 0,
      },
    ],
    ...overrides,
  };
}

describe("@nous/web Multi-Lane Race Arena Surfaces", () => {
  it("routes race_updated WS events to sessions, inbox, and workstreams refresh", () => {
    const plan = classifyDurableWsEvent({
      kind: "race_updated",
      workstreamId: "ws_1",
    });
    expect(plan.scopes).toEqual(["sessions", "inbox", "workstreams"]);
    expect(plan.incrementEventTick).toBe(true);
    expect(plan.incrementWorkstreamEventTick).toBe(true);
  });

  it("hides model identities in Blind Mode until revealed and renders Inline Live Race Card cleanly", () => {
    const blindRace = makeSampleRace();
    expect(isRaceBlindHidden(blindRace)).toBe(true);
    expect(getRaceLaneDisplayName(blindRace, blindRace.lanes[0]!)).toBe("Candidate B");

    const htmlBlind = renderToStaticMarkup(createElement(RaceSwimlaneCard, { race: blindRace }));
    expect(htmlBlind).toContain("Caching Layer Showdown");
    expect(htmlBlind).toContain("Candidate B");
    expect(htmlBlind).toContain("Candidate A");
    expect(htmlBlind).not.toContain("claude-opus-4-6");
    expect(htmlBlind).toContain("待审批");
    expect(htmlBlind).toContain("Worktree 隔离");

    const revealedRace = makeSampleRace({ blindRevealedAt: 1_700_000_020_000 });
    expect(isRaceBlindHidden(revealedRace)).toBe(false);
    const htmlRevealed = renderToStaticMarkup(
      createElement(RaceSwimlaneCard, { race: revealedRace }),
    );
    expect(htmlRevealed).toContain("claude-opus-4-6");
    expect(htmlRevealed).toContain("gpt-5.4");
  });

  it("renders RaceStageBar, RaceOverviewDiffView, RaceBroadcastComposer (excluding eliminated lanes), and SidebarRaceGroup with approval escalation", () => {
    const race = makeSampleRace({ blindMode: false });
    const stageHtml = renderToStaticMarkup(
      createElement(RaceStageBar, {
        hubUrl: "http://127.0.0.1:8787",
        race,
        primarySessionId: "sess_lane1",
        splitSessionId: "sess_lane2",
        viewMode: "live",
        onChangeViewMode: vi.fn(),
        onSelectPrimarySession: vi.fn(),
        onSelectSplitSession: vi.fn(),
        onRefreshRace: vi.fn(async () => undefined),
        onRefreshSessions: vi.fn(async () => undefined),
      }),
    );
    expect(stageHtml).toContain('data-testid="race-stage-bar"');
    expect(stageHtml).toContain('data-testid="race-view-live-btn"');
    expect(stageHtml).toContain('data-testid="race-view-overview-btn"');
    expect(stageHtml).toContain('data-testid="race-stage-lane-pill-lane_1"');
    expect(stageHtml).toContain('data-testid="race-stage-lane-pill-lane_2"');
    expect(stageHtml).toContain('data-testid="race-stage-lane-pill-lane_3"');
    expect(stageHtml).toContain('data-testid="race-select-winner-btn"');

    const overviewHtml = renderToStaticMarkup(
      createElement(RaceOverviewDiffView, {
        hubUrl: "http://127.0.0.1:8787",
        race,
        onOpenLaneLive: vi.fn(),
        onRefreshRace: vi.fn(async () => undefined),
        onRefreshSessions: vi.fn(async () => undefined),
      }),
    );
    expect(overviewHtml).toContain('data-testid="race-overview-matrix"');
    expect(overviewHtml).toContain('data-testid="race-diff-compare"');
    expect(overviewHtml).toContain("Implemented O(1) LRU cache");

    // 2 active lanes (lane_3 eliminated) — broadcast mode renders input, per_pane collapses input
    const composerBroadcastHtml = renderToStaticMarkup(
      createElement(RaceBroadcastComposer, {
        hubUrl: "http://127.0.0.1:8787",
        race,
        composerMode: "broadcast",
        onAfterBroadcast: vi.fn(async () => undefined),
      }),
    );
    expect(composerBroadcastHtml).toContain("同步广播追问");
    expect(composerBroadcastHtml).toContain("广播 (2)");
    expect(composerBroadcastHtml).toContain('data-testid="race-broadcast-input"');

    const composerPerPaneHtml = renderToStaticMarkup(
      createElement(RaceBroadcastComposer, {
        hubUrl: "http://127.0.0.1:8787",
        race,
        composerMode: "per_pane",
        onAfterBroadcast: vi.fn(async () => undefined),
      }),
    );
    expect(composerPerPaneHtml).toContain('data-testid="race-composer-mode-per-pane"');
    expect(composerPerPaneHtml).not.toContain('data-testid="race-broadcast-input"');

    const sessions: SessionSummary[] = race.lanes.slice(0, 2).map((l) => ({
      id: l.sessionId,
      botId: l.botId,
      nodeId: l.nodeId,
      raceId: race.id,
      raceLaneId: l.laneId,
      title: `[Race] ${race.title} · ${l.label}`,
      provider: l.provider,
      model: l.model,
      effort: l.effort,
      generation: 1,
      status: l.sessionStatus ?? "idle",
      turnCount: 1,
      totalInputTokens: 100,
      totalCachedTokens: 0,
      totalOutputTokens: 50,
      createdAt: race.createdAt,
      updatedAt: race.updatedAt,
    }));

    const sidebarGroupHtml = renderToStaticMarkup(
      createElement(
        SidebarRaceGroup,
        {
          raceId: race.id,
          sessions,
          activeSessionId: "sess_lane1",
          escalatedApprovalsCount: 2,
          onNavigateSession: vi.fn(),
        },
        createElement("div", null, "Lane rows"),
      ),
    );
    expect(sidebarGroupHtml).toContain(`data-testid="sidebar-race-group-${race.id}"`);
    expect(sidebarGroupHtml).toContain("Caching Layer Showdown");
    expect(sidebarGroupHtml).toContain("2路");
    expect(sidebarGroupHtml).toContain(`data-testid="sidebar-race-approval-badge-${race.id}"`);
  });

  it("strips legacy [Race] prefixes, renders clean Swords icon + distinct lane badges, and strictly masks Blind Mode in SidebarSessionRow", () => {
    expect(stripLegacyRaceTitlePrefix("[Race] Cache Showdown")).toBe("Cache Showdown");
    expect(stripLegacyRaceTitlePrefix("[赛马] Cache Showdown")).toBe("Cache Showdown");

    const blindRace = makeSampleRace({ blindMode: true, blindRevealedAt: null });
    const lane1 = blindRace.lanes[0]!;
    const sess: SessionSummary = {
      id: lane1.sessionId,
      botId: lane1.botId,
      nodeId: lane1.nodeId,
      raceId: blindRace.id,
      raceLaneId: lane1.laneId,
      title: "[Race] Caching Layer Showdown",
      provider: lane1.provider,
      model: lane1.model,
      effort: lane1.effort,
      generation: 1,
      status: "running",
      turnCount: 1,
      totalInputTokens: 100,
      totalCachedTokens: 0,
      totalOutputTokens: 50,
      createdAt: blindRace.createdAt,
      updatedAt: blindRace.updatedAt,
    };
    const chain = {
      logicalLaneId: sess.id,
      latest: sess,
      segments: [sess],
      allIds: [sess.id],
      rolloverCount: 0,
      generationIndex: 1,
      segmentCount: 1,
      rootId: sess.id,
    };

    const blindRowHtml = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain,
        section: "bot",
        active: false,
        botName: "Engineer",
        raceInfo: { race: blindRace, lane: lane1 },
        isRenaming: false,
        renameDraft: "",
        onChangeRenameDraft: vi.fn(),
        onStartRename: vi.fn(),
        onCancelRename: vi.fn(),
        onCommitRename: vi.fn(async () => undefined),
        onNavigate: vi.fn(),
        onTogglePin: vi.fn(async () => undefined),
        onArchive: vi.fn(async () => undefined),
        onDelete: vi.fn(async () => undefined),
      }),
    );
    expect(blindRowHtml).toContain('data-testid="sidebar-race-icon-badge"');
    expect(blindRowHtml).toContain('data-testid="sidebar-race-lane-badge"');
    expect(blindRowHtml).toContain("Caching Layer Showdown");
    expect(blindRowHtml).toContain("Candidate B");
    expect(blindRowHtml).not.toContain("[Race]");
    expect(blindRowHtml).not.toContain("claude-opus-4-6");
    expect(blindRowHtml).not.toContain("high");

    const revealedRace = makeSampleRace({ blindMode: true, blindRevealedAt: 1_700_000_020_000 });
    const revealedCtx = buildRaceSessionContext(revealedRace, lane1.sessionId)!;
    expect(revealedCtx.blindHidden).toBe(false);
    expect(formatRaceLaneBadge(revealedRace, lane1)).toContain("claude-opus-4-6");

    const revealedRowHtml = renderToStaticMarkup(
      createElement(SidebarSessionRow, {
        chain,
        section: "bot",
        active: false,
        botName: "Engineer",
        raceInfo: { race: revealedRace, lane: lane1 },
        isRenaming: false,
        renameDraft: "",
        onChangeRenameDraft: vi.fn(),
        onStartRename: vi.fn(),
        onCancelRename: vi.fn(),
        onCommitRename: vi.fn(async () => undefined),
        onNavigate: vi.fn(),
        onTogglePin: vi.fn(async () => undefined),
        onArchive: vi.fn(async () => undefined),
        onDelete: vi.fn(async () => undefined),
      }),
    );
    expect(revealedRowHtml).toContain("claude/claude-opus-4-6");
    expect(revealedRowHtml).toContain("high");
    expect(revealedRowHtml).not.toContain("[Race]");
  });
});
