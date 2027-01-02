import { describe, expect, it } from "vitest";
import {
  doesExternalDelegationEventMatchSession,
  type ExternalDelegationUpdatedEventDetail,
} from "./federation-events.js";

describe("federation-events — doesExternalDelegationEventMatchSession", () => {
  it("matches direct parentSessionId, activeParentSessionId, and delegation.parentSessionId", () => {
    const sessionIds = new Set(["sess_A", "sess_A_gen2"]);

    expect(
      doesExternalDelegationEventMatchSession(
        { parentSessionId: "sess_A" },
        sessionIds,
      ),
    ).toBe(true);

    expect(
      doesExternalDelegationEventMatchSession(
        { activeParentSessionId: "sess_A_gen2", parentSessionId: "sess_old" },
        sessionIds,
      ),
    ).toBe(true);

    expect(
      doesExternalDelegationEventMatchSession(
        {
          delegation: {
            id: "ext_1",
            parentSessionId: "sess_A",
            rootSessionId: "sess_A",
            targetHubLabel: "Peer",
            targetBotName: "Bot",
            remoteSessionId: "rem_1",
            title: "Task",
            status: "running",
            stepCount: 1,
            wakeParentOnComplete: true,
            createdAt: 1,
            updatedAt: 1,
          },
        },
        sessionIds,
      ),
    ).toBe(true);
  });

  it("matches when delegationAncestorSessionIds contains a session in sessionIds", () => {
    const sessionIds = new Set(["sess_A"]);
    const detail: ExternalDelegationUpdatedEventDetail = {
      parentSessionId: "sess_child_C",
      activeParentSessionId: "sess_child_C",
      rootSessionId: "sess_root",
      delegationAncestorSessionIds: ["sess_child_C", "sess_A", "sess_root"],
    };

    expect(doesExternalDelegationEventMatchSession(detail, sessionIds)).toBe(true);
  });

  it("strictly ignores fork and sidechat events sharing the same rootSessionId", () => {
    const originalSessionIds = new Set(["sess_A"]);

    // Fork B shares rootSessionId = sess_A, but delegationAncestorSessionIds stops at Fork B
    const forkEvent: ExternalDelegationUpdatedEventDetail = {
      action: "updated",
      parentSessionId: "sess_fork_B",
      activeParentSessionId: "sess_fork_B",
      rootSessionId: "sess_A",
      delegationAncestorSessionIds: ["sess_fork_B"],
      delegation: {
        id: "ext_fork_b",
        parentSessionId: "sess_fork_B",
        rootSessionId: "sess_A",
        targetHubLabel: "Peer",
        targetBotName: "ForkBot",
        remoteSessionId: "rem_fork_b",
        title: "Fork task",
        status: "running",
        stepCount: 42,
        wakeParentOnComplete: true,
        createdAt: 1,
        updatedAt: 2,
      },
    };

    // SideChat S shares rootSessionId = sess_A, but delegationAncestorSessionIds stops at SideChat S
    const sidechatEvent: ExternalDelegationUpdatedEventDetail = {
      action: "updated",
      parentSessionId: "side_S",
      activeParentSessionId: "side_S",
      rootSessionId: "sess_A",
      delegationAncestorSessionIds: ["side_S"],
      delegation: {
        id: "ext_side_s",
        parentSessionId: "side_S",
        rootSessionId: "sess_A",
        targetHubLabel: "Peer",
        targetBotName: "SideBot",
        remoteSessionId: "rem_side_s",
        title: "Sidechat task",
        status: "running",
        stepCount: 18,
        wakeParentOnComplete: true,
        createdAt: 1,
        updatedAt: 2,
      },
    };

    // Delegated child C under Fork B stops at Fork B (does NOT include sess_A)
    const forkChildEvent: ExternalDelegationUpdatedEventDetail = {
      action: "updated",
      parentSessionId: "sess_child_C",
      activeParentSessionId: "sess_child_C",
      rootSessionId: "sess_A",
      delegationAncestorSessionIds: ["sess_child_C", "sess_fork_B"],
    };

    // Legacy event with only rootSessionId matching and no ancestor match must also be rejected
    const rootOnlyEvent: ExternalDelegationUpdatedEventDetail = {
      action: "updated",
      parentSessionId: "sess_other_branch",
      activeParentSessionId: "sess_other_branch",
      rootSessionId: "sess_A",
    };

    expect(doesExternalDelegationEventMatchSession(forkEvent, originalSessionIds)).toBe(false);
    expect(doesExternalDelegationEventMatchSession(sidechatEvent, originalSessionIds)).toBe(false);
    expect(doesExternalDelegationEventMatchSession(forkChildEvent, originalSessionIds)).toBe(false);
    expect(doesExternalDelegationEventMatchSession(rootOnlyEvent, originalSessionIds)).toBe(false);

    // Meanwhile, Fork B DOES match both its own event and its delegated child C's event (but not SideChat S)
    const forkBSessionIds = new Set(["sess_fork_B"]);
    expect(doesExternalDelegationEventMatchSession(forkEvent, forkBSessionIds)).toBe(true);
    expect(doesExternalDelegationEventMatchSession(forkChildEvent, forkBSessionIds)).toBe(true);
    expect(doesExternalDelegationEventMatchSession(sidechatEvent, forkBSessionIds)).toBe(false);
  });
});
