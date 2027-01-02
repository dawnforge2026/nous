// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BotSummary,
  PendingApprovalRecord,
  SessionSummary,
  WorkstreamSummary,
} from "../../lib/api.js";
import {
  WORKSTREAM_LIST_VIEW_MODE_STORAGE_KEY,
  readSavedWorkstreamListViewMode,
  saveWorkstreamListViewMode,
} from "../../lib/ui-prefs.js";
import {
  computeElapsedDays,
  extractWorkstreamAnchors,
  isSafeExternalUrl,
} from "./anchor-extractor.js";
import { WorkstreamAnchorStrip } from "./WorkstreamAnchorStrip.js";
import { WorkstreamListView } from "./WorkstreamListView.js";

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_coord",
    name: "Lead Maintainer",
    provider: "codex",
    defaultNodeId: "node_1",
    homeDir: "/workspace/nous",
    permissionPolicy: "L2",
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as BotSummary;
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_1",
    botId: "bot_coord",
    nodeId: "node_1",
    title: "Implement Board Kanban",
    workstreamId: "ws_prog",
    stageTag: "开发",
    branchName: "feat/ws-board",
    provider: "codex",
    model: "gpt-5",
    effort: "medium",
    generation: 1,
    status: "running",
    turnCount: 4,
    totalInputTokens: 2000,
    totalOutputTokens: 500,
    totalCachedTokens: 0,
    createdAt: 1_000,
    updatedAt: Date.now() - 60_000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PendingApprovalRecord> = {}): PendingApprovalRecord {
  return {
    approvalId: "apr_1",
    sessionId: "sess_verify",
    botId: "bot_coord",
    nodeId: "node_1",
    sessionTitle: "Verify Release",
    toolName: "shell",
    summary: "Publish preview build",
    level: "L2",
    createdAt: Date.now() - 30_000,
    ...overrides,
  };
}

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  const now = Date.now();
  return {
    id: "ws_prog",
    title: "PR #241 Craft Board v0.9.1 PROJ-305",
    status: "active",
    phase: "in_progress",
    coordinatorBotId: "bot_coord",
    briefMd:
      "# PR #241 Craft Board\nTracking #888 and [Design Spec](https://example.com/spec) plus [PR Preview](https://github.com/org/repo/pull/241) and [Evil](javascript:alert(1)).",
    closureSummary: null,
    tags: ["web", "v0.9.1"],
    createdAt: now - 5 * 86_400_000,
    updatedAt: now - 2 * 86_400_000,
    archivedAt: null,
    activeSessionCount: 1,
    totalSessionCount: 2,
    activeWorktreeCount: 2,
    docCount: 3,
    ...overrides,
  };
}

function mockMatchMedia(isMobile: boolean) {
  const listeners = new Set<(ev: MediaQueryListEvent) => void>();
  const mql = {
    matches: isMobile,
    media: "(max-width: 768px)",
    onchange: null,
    addEventListener: (_: string, fn: (ev: MediaQueryListEvent) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (ev: MediaQueryListEvent) => void) => listeners.delete(fn),
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn(() => mql),
  });
}

describe("anchor-extractor deterministic helper", () => {
  it("validates http/https URLs strictly and rejects javascript:, data:, vbscript:, file:, and control chars", () => {
    expect(isSafeExternalUrl("https://github.com/dawnforge2026/nous/pull/42")).toBe(
      "https://github.com/dawnforge2026/nous/pull/42",
    );
    expect(isSafeExternalUrl("http://localhost:5173/preview")).toBe("http://localhost:5173/preview");
    expect(isSafeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(isSafeExternalUrl("JAVASCRIPT:alert(document.cookie)")).toBeNull();
    expect(isSafeExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(isSafeExternalUrl("vbscript:msgbox(1)")).toBeNull();
    expect(isSafeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(isSafeExternalUrl("https://example.com/\u0007bell")).toBeNull();
    expect(isSafeExternalUrl("not-a-url")).toBeNull();
  });

  it("extracts tickets, semver versions, up to 4 safe links, deduplicates, ignores false positives, and computes stayDays", () => {
    const now = 1_750_000_000_000;
    const anchors = extractWorkstreamAnchors(
      {
        title: "PR #42 Ship PROJ-123 & #42 (v1.2.3-rc.1) using UTF-8 and SHA-256",
        tags: ["v1.2.3-rc.1", "v0.9.0", "ENG-99"],
        briefMd: [
          "Color token #ff00aa should not match.",
          "Ref #12345, proj-123, PR#42, and #12345 duplicate.",
          "[XSS 1](javascript:alert(1)) [XSS 2](data:text/html,hi) [File](file:///tmp/x)",
          "[Design Doc](https://docs.example.com/design/)",
          "[Design Dup](https://docs.example.com/design)",
          "[**Tracking Issue** with a super extremely verbose markdown link title exceeding cap](https://tracker.example.com/issues/123)",
          "[CI Run](http://ci.example.com/builds/7)",
          "[RFC](https://rfc.example.com/4)",
          "[Overflow 5th Link](https://overflow.example.com/5)",
        ].join("\n"),
        createdAt: now - 12 * 86_400_000,
        updatedAt: now - 9 * 86_400_000,
      },
      now,
    );

    // Tickets deduplicated, PR #42 suppresses duplicate standalone #42, technical prefixes & hex excluded
    expect(anchors.tickets.map((t) => t.label)).toEqual(["PR #42", "PROJ-123", "ENG-99", "#12345"]);

    // Versions deduplicated case-insensitively
    expect(anchors.versions.map((v) => v.label)).toEqual(["v1.2.3-rc.1", "v0.9.0"]);

    // Strictly capped at 4 safe links, unsafe protocols stripped, duplicate trailing slash merged
    expect(anchors.links).toHaveLength(4);
    expect(anchors.links.map((l) => l.url)).toEqual([
      "https://docs.example.com/design/",
      "https://tracker.example.com/issues/123",
      "http://ci.example.com/builds/7",
      "https://rfc.example.com/4",
    ]);
    expect(anchors.links[1]!.label.length).toBeLessThanOrEqual(36);
    expect(anchors.links[1]!.label).not.toContain("**");

    // Staleness calculation
    expect(anchors.stayDays).toBe(9);
    expect(anchors.createdDays).toBe(12);
    expect(anchors.isStale).toBe(true);
    expect(anchors.hasAnyAnchor).toBe(true);
    expect(computeElapsedDays(now + 10_000, now)).toBe(0);
    expect(computeElapsedDays(undefined, now)).toBe(0);
  });
});

describe("WorkstreamListView Board, Dense List, Mobile & Quick Peek Drawer", () => {
  beforeEach(() => {
    localStorage.clear();
    saveWorkstreamListViewMode("kanban");
    mockMatchMedia(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders 4 KPI cards, filters by running/approvals/worktrees, switches Kanban <-> Dense List and persists in localStorage", () => {
    const bot = makeBot();
    const wsPlan = makeWorkstream({
      id: "ws_plan",
      title: "Plan Q2 Architecture",
      phase: "planning",
      activeWorktreeCount: 0,
      briefMd: "Initial architecture outline",
      tags: [],
    });
    const wsProg = makeWorkstream({
      id: "ws_prog",
      title: "PR #241 Board Redesign v0.9.1",
      phase: "in_progress",
      activeWorktreeCount: 2,
    });
    const wsVerify = makeWorkstream({
      id: "ws_verify",
      title: "Verify L2 Release Gate PROJ-501",
      phase: "verifying",
      activeWorktreeCount: 1,
    });
    const wsReady = makeWorkstream({
      id: "ws_ready",
      title: "Ready to Archive Docs",
      phase: "ready_to_archive",
      activeWorktreeCount: 0,
      briefMd: "Done",
      tags: [],
    });

    const sessions = [
      makeSession({ id: "sess_prog_1", workstreamId: "ws_prog", status: "running" }),
      makeSession({ id: "sess_verify", workstreamId: "ws_verify", status: "awaiting_approval" }),
    ];
    const approvals = [makeApproval({ sessionId: "sess_verify" })];

    const onOpenWorkstream = vi.fn();
    const { unmount } = render(
      <WorkstreamListView
        hubUrl="http://127.0.0.1:4317"
        workstreams={[wsPlan, wsProg, wsVerify, wsReady]}
        sessions={sessions}
        bots={[bot]}
        pendingApprovals={approvals}
        onOpenWorkstream={onOpenWorkstream}
      />,
    );

    // 4 KPI cards show expected counts
    expect(screen.getByTestId("workstream-kpi-active").textContent).toContain("4");
    expect(screen.getByTestId("workstream-kpi-running").textContent).toContain("1");
    expect(screen.getByTestId("workstream-kpi-approvals").getAttribute("data-alert")).toBe("true");
    expect(screen.getByTestId("workstream-kpi-approvals").textContent).toContain("1");
    expect(screen.getByTestId("workstream-kpi-worktrees").textContent).toContain("3");

    // Default desktop mode is 4-column Phase Kanban
    expect(screen.getByTestId("workstream-card-grid").getAttribute("data-view-mode")).toBe("kanban");
    expect(screen.getByTestId("workstream-kanban-col-planning").textContent).toContain("Plan Q2 Architecture");
    expect(screen.getByTestId("workstream-kanban-col-in_progress").textContent).toContain("PR #241 Board Redesign");
    expect(screen.getByTestId("workstream-kanban-col-verifying").textContent).toContain("Verify L2 Release Gate");
    expect(screen.getByTestId("workstream-kanban-col-ready_to_archive").textContent).toContain("Ready to Archive Docs");

    // Left accent border signals: pending L2 -> warn, running -> running
    expect(screen.getByTestId("workstream-card-ws_verify").getAttribute("data-accent")).toBe("warn");
    expect(screen.getByTestId("workstream-card-ws_prog").getAttribute("data-accent")).toBe("running");

    // Clicking Running KPI card filters strictly to workstreams with running sessions
    fireEvent.click(screen.getByTestId("workstream-kpi-running"));
    expect(screen.queryByTestId("workstream-card-ws_plan")).toBeNull();
    expect(screen.getByTestId("workstream-card-ws_prog")).toBeTruthy();
    expect(screen.getByTestId("workstream-clear-kpi-filter")).toBeTruthy();

    // Clear KPI filter restores all 4 cards
    fireEvent.click(screen.getByTestId("workstream-clear-kpi-filter"));
    expect(screen.getByTestId("workstream-card-ws_plan")).toBeTruthy();

    // Switch to Dense List mode and verify localStorage persistence + collapsible phase groups
    fireEvent.click(screen.getByTestId("workstream-view-list-btn"));
    expect(screen.getByTestId("workstream-dense-list")).toBeTruthy();
    expect(screen.getByTestId("workstream-row-ws_prog")).toBeTruthy();
    expect(localStorage.getItem(WORKSTREAM_LIST_VIEW_MODE_STORAGE_KEY)).toBe("list");
    expect(readSavedWorkstreamListViewMode()).toBe("list");

    // Collapsing in_progress group hides ws_prog row cleanly
    const groupHeader = screen
      .getByTestId("workstream-list-group-in_progress")
      .querySelector("button")!;
    fireEvent.click(groupHeader);
    expect(screen.queryByTestId("workstream-row-ws_prog")).toBeNull();

    // Remounting preserves persisted "list" mode
    unmount();
    render(
      <WorkstreamListView
        hubUrl="http://127.0.0.1:4317"
        workstreams={[wsPlan, wsProg]}
        sessions={sessions}
        bots={[bot]}
        onOpenWorkstream={onOpenWorkstream}
      />,
    );
    expect(screen.getByTestId("workstream-dense-list")).toBeTruthy();
  });

  it("opens Quick Peek Drawer in place without unmounting board, supports Escape/backdrop close, Quick Dispatch, phase update, and direct jump", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/v1/workstreams/ws_prog") && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({ workstream: makeWorkstream({ id: "ws_prog", phase: "verifying" }) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/workstreams/ws_prog/sessions") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ session: makeSession({ id: "sess_dispatched_99", workstreamId: "ws_prog" }) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/sessions/sess_dispatched_99/turns") && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const bot = makeBot();
    const wsProg = makeWorkstream({ id: "ws_prog" });
    const sess = makeSession({ id: "sess_linked_1", workstreamId: "ws_prog" });
    const onOpenWorkstream = vi.fn();
    const onOpenSession = vi.fn();
    const onRefresh = vi.fn();

    render(
      <WorkstreamListView
        hubUrl="http://127.0.0.1:4317"
        workstreams={[wsProg]}
        sessions={[sess]}
        bots={[bot]}
        pendingApprovals={[makeApproval({ sessionId: "sess_linked_1" })]}
        onOpenWorkstream={onOpenWorkstream}
        onOpenSession={onOpenSession}
        onRefresh={onRefresh}
      />,
    );

    // Direct jump button navigates immediately without opening Quick Peek Drawer
    fireEvent.click(screen.getByTestId("workstream-open-full-ws_prog"));
    expect(onOpenWorkstream).toHaveBeenCalledWith("ws_prog");
    expect(screen.queryByTestId("workstream-quick-peek-drawer")).toBeNull();

    // Cmd/Ctrl+click on card also jumps straight to full workspace
    fireEvent.click(screen.getByTestId("workstream-card-ws_prog"), { metaKey: true });
    expect(onOpenWorkstream).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("workstream-quick-peek-drawer")).toBeNull();

    // Normal click opens Quick Peek Drawer in place while board remains mounted
    fireEvent.click(screen.getByTestId("workstream-card-ws_prog"));
    expect(screen.getByTestId("workstream-quick-peek-drawer")).toBeTruthy();
    expect(screen.getByTestId("workstream-card-grid")).toBeTruthy();
    expect(screen.getByTestId("workstream-quick-peek-approval-alert")).toBeTruthy();

    // Linked session open button fires onOpenSession
    fireEvent.click(screen.getByTestId("workstream-quick-peek-open-session-sess_linked_1"));
    expect(onOpenSession).toHaveBeenCalledWith("sess_linked_1");

    // Quick phase switch calls PATCH /api/v1/workstreams/ws_prog
    fireEvent.change(screen.getByTestId("workstream-quick-peek-phase-select"), {
      target: { value: "verifying" },
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:4317/api/v1/workstreams/ws_prog",
        expect.objectContaining({ method: "PATCH" }),
      );
    });

    // Quick Dispatch creates bound session and sends turn
    fireEvent.change(screen.getByTestId("workstream-quick-dispatch-input"), {
      target: { value: "Run regression suite on dark mode" },
    });
    fireEvent.submit(screen.getByTestId("workstream-quick-dispatch-form"));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:4317/api/v1/workstreams/ws_prog/sessions",
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:4317/api/v1/sessions/sess_dispatched_99/turns",
        expect.objectContaining({ method: "POST" }),
      );
    });

    // Post-dispatch inline shortcut jumps directly into the newly created session
    const openDispatchedBtn = await screen.findByTestId("workstream-quick-dispatch-open-session");
    fireEvent.click(openDispatchedBtn);
    expect(onOpenSession).toHaveBeenCalledWith("sess_dispatched_99");

    // Primary footer CTA navigates to full workspace
    fireEvent.click(screen.getByTestId("workstream-quick-peek-open-full"));
    expect(onOpenWorkstream).toHaveBeenCalledTimes(3);

    // Pressing Escape closes Quick Peek Drawer cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("workstream-quick-peek-drawer")).toBeNull();

    // Re-open and close via backdrop click
    fireEvent.click(screen.getByTestId("workstream-card-ws_prog"));
    expect(screen.getByTestId("workstream-quick-peek-drawer")).toBeTruthy();
    fireEvent.click(screen.getByTestId("workstream-quick-peek-backdrop"));
    expect(screen.queryByTestId("workstream-quick-peek-drawer")).toBeNull();
  });

  it("smartly defaults Quick Dispatch target Bot (coordinator -> recent session -> bots[0]), switches Bot, keeps selection after dispatch, and resets on workstream switch", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/v1/workstreams/") && url.endsWith("/sessions") && init?.method === "POST") {
        const payload = JSON.parse(String(init.body ?? "{}")) as { botId?: string };
        return new Response(
          JSON.stringify({
            session: makeSession({
              id: "sess_dispatched_specialist",
              botId: payload.botId ?? "bot_alpha",
              workstreamId: "ws_no_coord_no_sess",
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/sessions/sess_dispatched_specialist/turns") && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const botAlpha = makeBot({
      id: "bot_alpha",
      name: "Alpha Builder",
      homeDir: "/workspace/alpha",
      permissionPolicy: "L1",
    });
    const botCoord = makeBot({
      id: "bot_coord",
      name: "Lead Maintainer",
      homeDir: "/workspace/coord",
      permissionPolicy: "L2",
    });
    const botBeta = makeBot({
      id: "bot_beta",
      name: "Beta QA Specialist",
      homeDir: "/workspace/beta",
      permissionPolicy: "L0",
    });

    const wsWithCoord = makeWorkstream({
      id: "ws_with_coord",
      title: "Has Coordinator",
      coordinatorBotId: "bot_coord",
    });
    const wsRecentFallback = makeWorkstream({
      id: "ws_recent_fallback",
      title: "No Coordinator With Sessions",
      coordinatorBotId: null,
    });
    const wsFirstBotFallback = makeWorkstream({
      id: "ws_no_coord_no_sess",
      title: "No Coordinator No Sessions",
      coordinatorBotId: null,
    });

    const now = Date.now();
    const sessions = [
      makeSession({
        id: "sess_recent_older",
        workstreamId: "ws_recent_fallback",
        botId: "bot_alpha",
        updatedAt: now - 600_000,
      }),
      makeSession({
        id: "sess_recent_latest",
        workstreamId: "ws_recent_fallback",
        botId: "bot_beta",
        updatedAt: now - 10_000,
      }),
    ];

    const onOpenSession = vi.fn();

    render(
      <WorkstreamListView
        hubUrl="http://127.0.0.1:4317"
        workstreams={[wsWithCoord, wsRecentFallback, wsFirstBotFallback]}
        sessions={sessions}
        bots={[botAlpha, botCoord, botBeta]}
        onOpenWorkstream={() => undefined}
        onOpenSession={onOpenSession}
      />,
    );

    // 1. Workstream with coordinatorBotId -> selects coordinator and labels it "(负责人)"
    fireEvent.click(screen.getByTestId("workstream-card-ws_with_coord"));
    const select1 = screen.getByTestId("workstream-quick-dispatch-bot-select") as HTMLSelectElement;
    expect(select1.value).toBe("bot_coord");
    const optionTexts = Array.from(select1.options).map((o) => o.text);
    expect(optionTexts).toEqual([
      "Alpha Builder",
      "Lead Maintainer (负责人)",
      "Beta QA Specialist",
    ]);
    expect(
      (screen.getByTestId("workstream-quick-dispatch-input") as HTMLInputElement).placeholder,
    ).toContain("Lead Maintainer");

    // 2. Workstream without coordinatorBotId -> falls back to most recently active session's Bot
    fireEvent.click(screen.getByTestId("workstream-quick-peek-close"));
    fireEvent.click(screen.getByTestId("workstream-card-ws_recent_fallback"));
    const select2 = screen.getByTestId("workstream-quick-dispatch-bot-select") as HTMLSelectElement;
    expect(select2.value).toBe("bot_beta");
    expect(
      (screen.getByTestId("workstream-quick-dispatch-input") as HTMLInputElement).placeholder,
    ).toContain("Beta QA Specialist");

    // 3. Workstream without coordinatorBotId or linked sessions -> falls back to bots[0]
    fireEvent.click(screen.getByTestId("workstream-quick-peek-close"));
    fireEvent.click(screen.getByTestId("workstream-card-ws_no_coord_no_sess"));
    const select3 = screen.getByTestId("workstream-quick-dispatch-bot-select") as HTMLSelectElement;
    expect(select3.value).toBe("bot_alpha");
    expect(
      (screen.getByTestId("workstream-quick-dispatch-input") as HTMLInputElement).placeholder,
    ).toContain("Alpha Builder");

    // 4. Switching target Bot updates placeholder and dispatches to exact chosen Bot
    fireEvent.change(select3, { target: { value: "bot_beta" } });
    expect(select3.value).toBe("bot_beta");
    const dispatchInput = screen.getByTestId("workstream-quick-dispatch-input") as HTMLInputElement;
    expect(dispatchInput.placeholder).toContain("Beta QA Specialist");

    fireEvent.change(dispatchInput, { target: { value: "Verify mobile drawer layout" } });
    fireEvent.submit(screen.getByTestId("workstream-quick-dispatch-form"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:4317/api/v1/workstreams/ws_no_coord_no_sess/sessions",
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:4317/api/v1/sessions/sess_dispatched_specialist/turns",
        expect.objectContaining({ method: "POST" }),
      );
    });

    const createSessionCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith("/api/v1/workstreams/ws_no_coord_no_sess/sessions") &&
        init?.method === "POST",
    );
    expect(JSON.parse(String(createSessionCall?.[1]?.body ?? "{}"))).toMatchObject({
      botId: "bot_beta",
      title: "Verify mobile drawer layout",
    });

    const createTurnCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith("/api/v1/sessions/sess_dispatched_specialist/turns") &&
        init?.method === "POST",
    );
    expect(JSON.parse(String(createTurnCall?.[1]?.body ?? "{}"))).toMatchObject({
      userPrompt: "Verify mobile drawer layout",
      cwd: "/workspace/beta",
      permissionLevel: "L0",
    });

    // Selected Bot persists after dispatch and inline jump button opens newly created session
    expect((screen.getByTestId("workstream-quick-dispatch-bot-select") as HTMLSelectElement).value).toBe(
      "bot_beta",
    );
    const jumpBtn = await screen.findByTestId("workstream-quick-dispatch-open-session");
    fireEvent.click(jumpBtn);
    expect(onOpenSession).toHaveBeenCalledWith("sess_dispatched_specialist");

    // 5. Switching to another workstream resets selection & clears lastDispatchedSessionId shortcut
    fireEvent.click(screen.getByTestId("workstream-quick-peek-close"));
    fireEvent.click(screen.getByTestId("workstream-card-ws_with_coord"));
    expect((screen.getByTestId("workstream-quick-dispatch-bot-select") as HTMLSelectElement).value).toBe(
      "bot_coord",
    );
    expect(screen.queryByTestId("workstream-quick-dispatch-open-session")).toBeNull();
  });

  it("adapts cleanly to mobile (<= 768px) with horizontal phase filter pills and single-column card list", () => {
    mockMatchMedia(true);
    const bot = makeBot();
    const wsPlan = makeWorkstream({ id: "ws_plan", title: "Mobile Plan", phase: "planning" });
    const wsProg = makeWorkstream({ id: "ws_prog", title: "Mobile Build", phase: "in_progress" });

    render(
      <WorkstreamListView
        hubUrl="http://127.0.0.1:4317"
        workstreams={[wsPlan, wsProg]}
        bots={[bot]}
        onOpenWorkstream={() => undefined}
      />,
    );

    expect(screen.getByTestId("workstream-mobile-phase-pills")).toBeTruthy();
    expect(screen.getByTestId("workstream-mobile-card-list")).toBeTruthy();
    expect(screen.queryByTestId("workstream-card-grid")).toBeNull();
    expect(screen.getByTestId("workstream-card-ws_plan")).toBeTruthy();
    expect(screen.getByTestId("workstream-card-ws_prog")).toBeTruthy();

    // Selecting "planning" pill filters single-column list to planning only
    fireEvent.click(screen.getByTestId("workstream-mobile-phase-planning"));
    expect(screen.getByTestId("workstream-card-ws_plan")).toBeTruthy();
    expect(screen.queryByTestId("workstream-card-ws_prog")).toBeNull();
  });
});

describe("Full Workspace Anchor Strip & Craft 3.0 CSS/Security Invariants", () => {
  afterEach(() => cleanup());

  it("renders extracted version, ticket, and safe external link chips with no unsafe links", () => {
    const ws = makeWorkstream({
      title: "Release v0.9.2 #777 NOUS-42",
      briefMd:
        "See [PRD](https://docs.example.com/prd) and [Bad](javascript:alert(1)) for details.",
    });

    render(
      <WorkstreamAnchorStrip
        workstream={ws}
        sessionCount={4}
        docCount={2}
        worktreeCount={1}
      />,
    );

    const strip = screen.getByTestId("workstream-anchor-strip");
    expect(strip.textContent).toContain("v0.9.2");
    expect(strip.textContent).toContain("NOUS-42");
    expect(strip.textContent).toContain("#777");
    expect(strip.textContent).toContain("PRD");
    expect(strip.textContent).not.toContain("Bad");

    const linkAnchor = strip.querySelector("a");
    expect(linkAnchor?.getAttribute("href")).toBe("https://docs.example.com/prd");
    expect(linkAnchor?.getAttribute("rel")).toContain("noopener");
  });

  it("enforces Craft 3.0 CSS tokens, copyTextToClipboard invariant, and WorkstreamView < 400 lines", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const readNormalized = (...parts: string[]) =>
      readFileSync(join(dir, ...parts), "utf8").replace(/\r\n/g, "\n");
    const viewSrc = readNormalized("..", "WorkstreamView.tsx");
    const stripSrc = readNormalized("WorkstreamAnchorStrip.tsx");
    const drawerSrc = readNormalized("WorkstreamQuickPeekDrawer.tsx");
    const listSrc = readNormalized("WorkstreamListView.tsx");
    const viewsCss = readNormalized("..", "..", "styles", "views-v2.css");
    const mobileCss = readNormalized("..", "..", "styles", "mobile-pwa-craft3.css");

    expect(viewSrc.split("\n").length).toBeLessThan(400);
    expect(viewSrc).toContain("<WorkstreamAnchorStrip");

    for (const src of [stripSrc, drawerSrc, listSrc]) {
      expect(src).not.toContain("navigator.clipboard.writeText");
      expect(src).not.toContain("animate-spin");
      expect(src).not.toContain("--status-error");
    }
    expect(stripSrc).toContain("copyTextToClipboard");

    for (const css of [viewsCss, mobileCss]) {
      expect(css).not.toContain("--status-error");
      expect(css).not.toContain("--border-default");
      expect(css).not.toContain("--border-subtle");
      expect(css).not.toContain("--shadow-color");
      expect(css).not.toContain("--shadow-lg");
    }

    // Regression guard: mobile (<=768px) Workstreams overrides MUST live in views-v2.css
    // AFTER desktop .v2-ws-* rules so Vite CSS bundle order never shadows them.
    const desktopMobilePillsIdx = viewsCss.indexOf(".v2-ws-mobile-phase-pills {\n  display: none;");
    const desktopSheetHandleIdx = viewsCss.indexOf(".v2-ws-peek-sheet-handle {\n  display: none;");
    const mobileBlockIdx = viewsCss.lastIndexOf("@media (max-width: 768px)");
    expect(desktopMobilePillsIdx).toBeGreaterThan(-1);
    expect(desktopSheetHandleIdx).toBeGreaterThan(-1);
    expect(mobileBlockIdx).toBeGreaterThan(desktopMobilePillsIdx);
    expect(mobileBlockIdx).toBeGreaterThan(desktopSheetHandleIdx);
    expect(viewsCss.slice(mobileBlockIdx)).toContain(".v2-ws-mobile-phase-pills");
    expect(viewsCss.slice(mobileBlockIdx)).toContain(".v2-ws-peek-sheet-handle");
    expect(mobileCss).not.toContain(".v2-ws-mobile-phase-pills");
  });
});
