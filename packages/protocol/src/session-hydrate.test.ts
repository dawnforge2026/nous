import { describe, expect, it } from "vitest";
import {
  CanonicalTurnEventSchema,
  CLIENT_MESSAGE_ID_MAX_CHARS,
  ClientMessageIdSchema,
  computeTokenQuadrant,
  CreateSessionRequestSchema,
  SessionHydrateResponseSchema,
  SUBMIT_TURN_DISPLAY_PREVIEW_MAX_CHARS,
  SUBMIT_TURN_EPHEMERAL_CONTEXT_MAX_CHARS,
  SubmitMessageRequestSchema,
  SubmitTurnReceiptSchema,
  SubmitTurnRequestSchema,
  UserMsgEventPayloadSchema,
} from "./index.js";

describe("Wave 1A protocol schemas (clientMessageId & SessionHydrateResponse)", () => {
  it("validates optional bounded clientMessageId on turn/message submission, receipt, and user_msg payload", () => {
    const reqWithId = SubmitTurnRequestSchema.parse({
      userPrompt: "Hello world",
      clientMessageId: "  cmsg_abc123  ",
    });
    expect(reqWithId.clientMessageId).toBe("cmsg_abc123");
    expect(SubmitMessageRequestSchema.parse({ userPrompt: "Hi" }).clientMessageId).toBeUndefined();

    // Rejects empty / whitespace-only and overly long IDs (> 128 chars)
    expect(ClientMessageIdSchema.safeParse("   ").success).toBe(false);
    expect(ClientMessageIdSchema.safeParse("x".repeat(CLIENT_MESSAGE_ID_MAX_CHARS)).success).toBe(true);
    expect(ClientMessageIdSchema.safeParse("x".repeat(CLIENT_MESSAGE_ID_MAX_CHARS + 1)).success).toBe(false);

    const payload = UserMsgEventPayloadSchema.parse({
      text: "Hello world",
      permissionLevel: "L1",
      clientMessageId: "cmsg_abc123",
      customMeta: "preserved",
    });
    expect(payload.clientMessageId).toBe("cmsg_abc123");
    expect((payload as Record<string, unknown>).customMeta).toBe("preserved");

    const receipt = SubmitTurnReceiptSchema.parse({
      deduplicated: false,
      sessionId: "sess_1",
      runId: "run_1",
      jobId: "job_1",
      turnIndex: 1,
      generation: 1,
      clientMessageId: "cmsg_abc123",
    });
    expect(receipt.clientMessageId).toBe("cmsg_abc123");
  });

  it("validates a complete SessionHydrateResponse payload", () => {
    const now = Date.now();
    const parsed = SessionHydrateResponseSchema.parse({
      generatedAt: now,
      session: {
        id: "sess_1",
        botId: "bot_1",
        nodeId: "node_1",
        parentSessionId: null,
        rootSessionId: "sess_1",
        edgeKind: "root",
        delegationDepth: 0,
        entityKey: null,
        title: "Test Session",
        source: null,
        projectId: null,
        workstreamId: null,
        stageTag: null,
        contextMode: "standard",
        worktreeId: null,
        worktreePath: null,
        branchName: null,
        provider: "codex-acp",
        model: "gpt-5.4",
        effort: "medium",
        contextWindowTokens: 200_000,
        lastTurnInputTokens: 0,
        peakContextTokens: 0,
        nativeSessionRef: null,
        generation: 1,
        status: "idle",
        turnCount: 1,
        stepCount: 0,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        totalOutputTokens: 0,
        continuityBrief: null,
        archived: false,
        pinned: false,
        tags: [],
        firstUserPreview: "Hello",
        lastMessagePreview: "Hello",
        createdAt: now,
        updatedAt: now,
      },
      contextMeter: {
        usedTokens: 0,
        windowTokens: 200_000,
        pct: 0,
        level: "normal",
        unknown: false,
      },
      events: [
        {
          seq: 1,
          eventId: "ev_1",
          sessionId: "sess_1",
          turnIndex: 1,
          generation: 1,
          kind: "user_msg",
          payload: { text: "Hello", clientMessageId: "cmsg_1" },
          createdAt: now,
        },
      ],
      subagentSummaries: [],
      hasMoreBefore: false,
      earliestSeq: 1,
      latestSeq: 1,
      rolloverChain: {
        logicalLaneId: "sess_1",
        currentSessionId: "sess_1",
        latestSessionId: "sess_1",
        rolloverCount: 0,
        generations: [
          {
            generationIndex: 1,
            sessionId: "sess_1",
            botId: "bot_1",
            nodeId: "node_1",
            edgeKind: "root",
            title: "Test Session",
            status: "idle",
            provider: "codex-acp",
            model: "gpt-5.4",
            turnCount: 1,
            stepCount: 0,
            tokens: computeTokenQuadrant({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 }),
            peakContextTokens: 0,
            contextWindowTokens: 200_000,
            rolledOverTo: null,
            rolloverReason: null,
            continuityBrief: null,
            createdAt: now,
            updatedAt: now,
            closedAt: null,
          },
        ],
      },
      queuedTurns: {
        sessionId: "sess_1",
        paused: false,
        pauseReason: null,
        items: [],
      },
      nativeCapabilities: {
        provider: "codex-acp",
        source: "fallback",
        availableCommands: [],
        availableModes: [],
        currentModeId: null,
        extraConfigOptions: [],
        supportsCompact: false,
        updatedAt: now,
      },
      activeWakeups: [],
      races: [],
      pendingApprovals: [],
      pendingDecisions: [],
      pendingTakeovers: [],
    });

    expect(parsed.session.id).toBe("sess_1");
    expect(parsed.earliestSeq).toBe(1);
    expect(parsed.latestSeq).toBe(1);
    expect(parsed.hasMoreBefore).toBe(false);
  });

  it("validates Wave 0 done.narrationSegments, SubmitTurnRequest ephemeralContext/displayPreview, and CreateSessionRequest titleLocked", () => {
    const doneWithNarration = CanonicalTurnEventSchema.parse({
      type: "done",
      finalText: "Clean final answer.",
      narrationSegments: ["Fetching metadata...", "Running tests..."],
    });
    expect(doneWithNarration.type === "done" && doneWithNarration.narrationSegments).toEqual([
      "Fetching metadata...",
      "Running tests...",
    ]);

    const doneLegacy = CanonicalTurnEventSchema.parse({
      type: "done",
      finalText: "Legacy answer.",
    });
    expect(doneLegacy.type === "done" && doneLegacy.narrationSegments).toBeUndefined();

    const turnReq = SubmitTurnRequestSchema.parse({
      userPrompt: "Deploy staging",
      ephemeralContext: "  <quote>previous msg</quote>  ",
      displayPreview: "  Deploy staging now  ",
    });
    expect(turnReq.ephemeralContext).toBe("<quote>previous msg</quote>");
    expect(turnReq.displayPreview).toBe("Deploy staging now");

    expect(
      SubmitTurnRequestSchema.safeParse({
        userPrompt: "Hi",
        ephemeralContext: "a".repeat(SUBMIT_TURN_EPHEMERAL_CONTEXT_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(
      SubmitTurnRequestSchema.safeParse({
        userPrompt: "Hi",
        displayPreview: "b".repeat(SUBMIT_TURN_DISPLAY_PREVIEW_MAX_CHARS + 1),
      }).success,
    ).toBe(false);

    const createReq = CreateSessionRequestSchema.parse({
      botId: "bot_1",
      title: "Provisional IM Thread",
      titleLocked: false,
      source: "channel:feishu",
    });
    expect(createReq.titleLocked).toBe(false);
    expect(createReq.source).toBe("channel:feishu");

    expect(
      CreateSessionRequestSchema.safeParse({
        botId: "bot_1",
        source: "x".repeat(33),
      }).success,
    ).toBe(false);
  });
});
