// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FederationLiveProgressBar } from "./components/conversation/FederationLiveProgressBar.js";
import {
  dispatchExternalDelegationUpdatedEvent,
  formatFederationElapsed,
} from "./components/conversation/federation-events.js";
import type { ExternalDelegationRecord, SessionSummary } from "./lib/api.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_parent_1",
    botId: "bot_coord",
    nodeId: "node_local",
    rootSessionId: "sess_parent_1",
    title: "Cross-Hub Release",
    provider: "agy-acp",
    model: "gemini-3-pro",
    effort: "high",
    generation: 1,
    status: "idle",
    derivedState: "waiting_delegation",
    activeDelegationsCount: 1,
    activeDelegationTargets: ["OSS Hub · DouNai"],
    turnCount: 3,
    totalInputTokens: 1000,
    totalCachedTokens: 0,
    totalOutputTokens: 500,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makeDelegation(
  overrides: Partial<ExternalDelegationRecord> = {},
): ExternalDelegationRecord {
  return {
    id: "ext_del_1",
    parentSessionId: "sess_parent_1",
    rootSessionId: "sess_parent_1",
    workstreamId: null,
    batchKey: null,
    wakePolicy: "immediate",
    targetHubLabel: "OSS Hub",
    targetProfile: "oss",
    targetBotName: "DouNai",
    remoteSessionId: "remote_sess_1",
    remoteHubUrl: "http://127.0.0.1:8791",
    title: "Implement cross-OS CI collect-all runner",
    branchName: "feat/ci-collect-all",
    status: "running",
    stepCount: 3,
    summary: "Running targeted unit tests",
    prUrl: null,
    wakeParentOnComplete: true,
    wakeDispatchedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_012_000,
    completedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DOM Component Tests — FederationLiveProgressBar", () => {
  it("renders when pendingAsyncContinuation indicates active_external_delegation and hydrates running delegations from Hub", async () => {
    const running = makeDelegation({
      stepCount: 4,
      summary: "Compiling web bundle and verifying budget",
      createdAt: 1_700_000_000_000,
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ externalDelegations: [running] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const session = makeSession({
      pendingAsyncContinuation: { waiting: true, reason: "active_external_delegation" },
    });

    render(
      <FederationLiveProgressBar
        hubUrl="http://127.0.0.1:8788"
        session={session}
        nowMs={1_700_000_065_000}
        onOpenCollaborationInspector={vi.fn()}
      />,
    );

    // Immediately visible via pendingAsyncContinuation before hydration resolves
    expect(screen.getByTestId("federation-live-progress-bar")).toBeTruthy();

    // Hydrates full delegation metadata from Hub endpoint
    await waitFor(() => {
      expect(screen.getByTestId("federation-bar-title").textContent).toContain(
        "Implement cross-OS CI collect-all runner",
      );
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8788/api/v1/sessions/sess_parent_1/external-delegations?scope=subtree",
      expect.anything(),
    );
    expect(screen.getByTestId("federation-bar-target").textContent).toBe("OSS Hub · DouNai");
    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("4 steps");
    expect(screen.getByTestId("federation-bar-summary").textContent).toContain(
      "Compiling web bundle",
    );
    expect(screen.getByTestId("federation-bar-elapsed").textContent).toBe("1m 05s");
  });

  it("live-updates steps, progress summary, and ticking elapsed duration on external_delegation_updated events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_005_000);

    const initial = makeDelegation({
      stepCount: 2,
      summary: "Bootstrapping worktree",
      createdAt: 1_700_000_000_000,
    });

    render(
      <FederationLiveProgressBar
        hubUrl=""
        session={makeSession()}
        initialDelegations={[initial]}
        onOpenCollaborationInspector={vi.fn()}
      />,
    );

    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("2 steps");
    expect(screen.getByTestId("federation-bar-summary").textContent).toBe(
      "Bootstrapping worktree",
    );
    expect(screen.getByTestId("federation-bar-elapsed").textContent).toBe("0:05");

    // Advance wall clock by 4 seconds -> live timer ticks forward
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(screen.getByTestId("federation-bar-elapsed").textContent).toBe("0:09");

    // Dispatch live external_delegation_updated event -> steps & summary update in place
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "updated",
        activeParentSessionId: "sess_parent_1",
        parentSessionId: "sess_parent_1",
        rootSessionId: "sess_parent_1",
        delegation: makeDelegation({
          stepCount: 7,
          summary: "Running Playwright E2E and black-box QA",
          updatedAt: 1_700_000_009_000,
        }),
      });
    });

    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("7 steps");
    expect(screen.getByTestId("federation-bar-summary").textContent).toBe(
      "Running Playwright E2E and black-box QA",
    );

    // Events for unrelated sessions are strictly ignored
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "updated",
        activeParentSessionId: "sess_other_99",
        parentSessionId: "sess_other_99",
        rootSessionId: "sess_other_99",
        delegation: makeDelegation({
          id: "ext_del_other",
          parentSessionId: "sess_other_99",
          rootSessionId: "sess_other_99",
          stepCount: 99,
          summary: "Unrelated session noise",
        }),
      });
    });
    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("7 steps");
    expect(screen.queryByText(/Unrelated session noise/)).toBeNull();
  });

  it("handles multi-delegation batches cleanly with aggregate header and expandable rows", () => {
    const delA = makeDelegation({
      id: "ext_batch_1",
      batchKey: "batch_release_1",
      targetHubLabel: "OSS Hub",
      targetBotName: "DouNai",
      title: "Track A: Core Engine",
      status: "running",
      stepCount: 5,
      summary: "Executing unit tests",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
    });
    const delB = makeDelegation({
      id: "ext_batch_2",
      batchKey: "batch_release_1",
      targetHubLabel: "QA Hub",
      targetBotName: "DouCe",
      title: "Track B: Cross-OS E2E",
      status: "pending",
      stepCount: 2,
      summary: "Queued on macOS runner",
      createdAt: 1_700_000_015_000,
      updatedAt: 1_700_000_020_000,
    });

    render(
      <FederationLiveProgressBar
        hubUrl=""
        session={makeSession({ activeDelegationsCount: 2 })}
        initialDelegations={[delA, delB]}
        nowMs={1_700_000_030_000}
        onOpenCollaborationInspector={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("federation-live-progress-bar");
    expect(bar.getAttribute("data-active-count")).toBe("2");
    expect(bar.getAttribute("data-batch")).toBe("true");
    expect(bar.getAttribute("data-expanded")).toBe("false");
    expect(screen.getByTestId("federation-bar-count").textContent).toBe("2 running");
    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("7 steps");
    expect(screen.getByTestId("federation-bar-elapsed").textContent).toBe("0:30");
    expect(screen.queryByTestId("federation-bar-rows")).toBeNull();

    // Expand to inspect all concurrent rows in batch
    const toggleBtn = screen.getByTestId("federation-bar-toggle-btn");
    fireEvent.click(toggleBtn);
    expect(bar.getAttribute("data-expanded")).toBe("true");

    const rows = screen.getAllByTestId("federation-bar-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute("data-delegation-id")).toBe("ext_batch_1");
    expect(rows[0]!.textContent).toContain("OSS Hub · DouNai");
    expect(rows[0]!.textContent).toContain("Track A: Core Engine");
    expect(rows[0]!.textContent).toContain("5 steps");
    expect(rows[1]!.getAttribute("data-delegation-id")).toBe("ext_batch_2");
    expect(rows[1]!.textContent).toContain("QA Hub · DouCe");
    expect(rows[1]!.textContent).toContain("Track B: Cross-OS E2E");
    expect(rows[1]!.textContent).toContain("2 steps");

    // Collapse cleanly
    fireEvent.click(toggleBtn);
    expect(bar.getAttribute("data-expanded")).toBe("false");
    expect(screen.queryByTestId("federation-bar-rows")).toBeNull();
  });

  it("triggers the Inspector Collaboration jump handler when clicking the inspect button", () => {
    const onInspect = vi.fn();

    render(
      <FederationLiveProgressBar
        hubUrl=""
        session={makeSession()}
        initialDelegations={[makeDelegation()]}
        nowMs={1_700_000_020_000}
        onOpenCollaborationInspector={onInspect}
      />,
    );

    const inspectBtn = screen.getByTestId("federation-bar-inspect-btn");
    fireEvent.click(inspectBtn);
    expect(onInspect).toHaveBeenCalledTimes(1);
  });

  it("disappears cleanly when all delegations reach terminal state (completed/failed/cancelled)", () => {
    const d1 = makeDelegation({ id: "ext_term_1", status: "running" });
    const d2 = makeDelegation({ id: "ext_term_2", status: "running" });

    render(
      <FederationLiveProgressBar
        hubUrl=""
        session={makeSession({
          pendingAsyncContinuation: { waiting: true, reason: "active_external_delegation" },
        })}
        initialDelegations={[d1, d2]}
        nowMs={1_700_000_020_000}
        onOpenCollaborationInspector={vi.fn()}
      />,
    );

    expect(screen.getByTestId("federation-live-progress-bar")).toBeTruthy();

    // First delegation completes -> bar drops from 2 running to 1 running
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "callback",
        activeParentSessionId: "sess_parent_1",
        delegation: makeDelegation({
          id: "ext_term_1",
          status: "completed",
          completedAt: 1_700_000_018_000,
        }),
      });
    });
    expect(screen.getByTestId("federation-live-progress-bar").getAttribute("data-active-count")).toBe(
      "1",
    );

    // Second delegation fails -> zero active delegations -> bar unmounts cleanly!
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "callback",
        activeParentSessionId: "sess_parent_1",
        delegation: makeDelegation({
          id: "ext_term_2",
          status: "failed",
          completedAt: 1_700_000_019_000,
        }),
      });
    });
    expect(screen.queryByTestId("federation-live-progress-bar")).toBeNull();
  });

  it("isolates live WS updates from fork and sidechat sessions sharing rootSessionId while accepting direct and delegation-ancestor events", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ externalDelegations: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const originalSessionA = makeSession({
      id: "sess_A",
      rootSessionId: "sess_A",
      derivedState: "idle",
      activeDelegationsCount: 0,
      activeDelegationTargets: undefined,
    });

    render(
      <FederationLiveProgressBar
        hubUrl="http://127.0.0.1:8788"
        session={originalSessionA}
        nowMs={1_700_000_020_000}
        onOpenCollaborationInspector={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:8788/api/v1/sessions/sess_A/external-delegations?scope=subtree",
        expect.anything(),
      );
    });
    expect(screen.queryByTestId("federation-live-progress-bar")).toBeNull();

    // 1. Live event from Fork B sharing rootSessionId="sess_A" MUST be ignored
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "updated",
        parentSessionId: "sess_fork_B",
        activeParentSessionId: "sess_fork_B",
        rootSessionId: "sess_A",
        delegationAncestorSessionIds: ["sess_fork_B"],
        delegation: makeDelegation({
          id: "ext_fork_B",
          parentSessionId: "sess_fork_B",
          rootSessionId: "sess_A",
          title: "Fork B leaked task",
          stepCount: 250,
          status: "running",
        }),
      });
    });
    expect(screen.queryByTestId("federation-live-progress-bar")).toBeNull();

    // 2. Live event from SideChat S sharing rootSessionId="sess_A" MUST be ignored
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "updated",
        parentSessionId: "side_S",
        activeParentSessionId: "side_S",
        rootSessionId: "sess_A",
        delegationAncestorSessionIds: ["side_S"],
        delegation: makeDelegation({
          id: "ext_side_S",
          parentSessionId: "side_S",
          rootSessionId: "sess_A",
          title: "SideChat S leaked task",
          stepCount: 130,
          status: "running",
        }),
      });
    });
    expect(screen.queryByTestId("federation-live-progress-bar")).toBeNull();

    // 3. Live event from genuine delegated child C with delegationAncestorSessionIds=[C, sess_A] updates A immediately
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "updated",
        parentSessionId: "sess_child_C",
        activeParentSessionId: "sess_child_C",
        rootSessionId: "sess_A",
        delegationAncestorSessionIds: ["sess_child_C", "sess_A"],
        delegation: makeDelegation({
          id: "ext_child_C",
          parentSessionId: "sess_child_C",
          rootSessionId: "sess_A",
          title: "Genuine Child C task",
          stepCount: 6,
          summary: "Running child C checks",
          status: "running",
        }),
      });
    });

    expect(screen.getByTestId("federation-live-progress-bar")).toBeTruthy();
    expect(screen.getByTestId("federation-bar-title").textContent).toBe("Genuine Child C task");
    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("6 steps");

    // 4. Direct live event for sess_A also updates A immediately (becomes 2 running batch)
    act(() => {
      dispatchExternalDelegationUpdatedEvent({
        action: "created",
        parentSessionId: "sess_A",
        activeParentSessionId: "sess_A",
        rootSessionId: "sess_A",
        delegationAncestorSessionIds: ["sess_A"],
        delegation: makeDelegation({
          id: "ext_direct_A",
          parentSessionId: "sess_A",
          rootSessionId: "sess_A",
          title: "Direct A task",
          stepCount: 4,
          status: "running",
        }),
      });
    });

    expect(screen.getByTestId("federation-bar-count").textContent).toBe("2 running");
    expect(screen.getByTestId("federation-bar-steps").textContent).toBe("10 steps");
  });

  it("formats elapsed durations across seconds, minutes, and hours", () => {
    expect(formatFederationElapsed(0)).toBe("0:00");
    expect(formatFederationElapsed(9_400)).toBe("0:09");
    expect(formatFederationElapsed(75_000)).toBe("1m 15s");
    expect(formatFederationElapsed(3_720_000)).toBe("1h 02m");
  });
});
