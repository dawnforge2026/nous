import { describe, expect, it } from "vitest";
import {
  CreateSessionRequestSchema,
  ParentWakeupModeSchema,
  SessionRecordSchema,
  SessionUpdateInputSchema,
} from "./index.js";

describe("ParentWakeupMode protocol schemas", () => {
  it("validates ParentWakeupModeSchema values and rejects unknown values", () => {
    expect(ParentWakeupModeSchema.parse("delegated_only")).toBe("delegated_only");
    expect(ParentWakeupModeSchema.parse("always")).toBe("always");
    expect(ParentWakeupModeSchema.parse("muted")).toBe("muted");
    expect(ParentWakeupModeSchema.safeParse("silent").success).toBe(false);
  });

  it("defaults parentWakeupMode to delegated_only on SessionRecordSchema and accepts it on Create/Update schemas", () => {
    const createReq = CreateSessionRequestSchema.parse({
      botId: "bot_1",
      parentWakeupMode: "muted",
    });
    expect(createReq.parentWakeupMode).toBe("muted");

    const updateReq = SessionUpdateInputSchema.parse({
      parentWakeupMode: "always",
    });
    expect(updateReq.parentWakeupMode).toBe("always");

    const sess = SessionRecordSchema.parse({
      id: "sess_1",
      botId: "bot_1",
      nodeId: "node_1",
      parentSessionId: "sess_parent",
      rootSessionId: "sess_parent",
      edgeKind: "delegation",
      delegationDepth: 1,
      entityKey: null,
      title: null,
      source: "delegation",
      projectId: null,
      workstreamId: null,
      stageTag: null,
      contextMode: "standard",
      worktreeId: null,
      worktreePath: null,
      branchName: null,
      provider: "codex-acp",
      model: "gpt-5-codex",
      effort: "medium",
      contextWindowTokens: 200_000,
      lastTurnInputTokens: 0,
      nativeSessionRef: null,
      generation: 1,
      status: "idle",
      turnCount: 0,
      stepCount: 0,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      continuityBrief: null,
      archived: false,
      pinned: false,
      firstUserPreview: null,
      lastMessagePreview: null,
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(sess.parentWakeupMode).toBe("delegated_only");
  });
});
