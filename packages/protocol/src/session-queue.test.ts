import { describe, expect, it } from "vitest";
import {
  EnqueueTurnRequestSchema,
  MAX_SESSION_QUEUE_ITEMS,
  QueuedTurnItemSchema,
  ResumeSessionQueueRequestSchema,
  SessionQueueStateSchema,
  SessionQueueUpdatedEventSchema,
  UpdateQueuedTurnRequestSchema,
} from "./session-queue.js";

describe("session-queue protocol schemas", () => {
  it("parses valid queued turn items and queue state", () => {
    expect(MAX_SESSION_QUEUE_ITEMS).toBe(20);
    const item = QueuedTurnItemSchema.parse({
      id: "qturn_123",
      sessionId: "sess_1",
      position: 0,
      userPrompt: "Run unit tests next",
      artifacts: [],
      status: "queued",
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
    const state = SessionQueueStateSchema.parse({
      sessionId: "sess_1",
      paused: false,
      pauseReason: null,
      items: [item],
    });
    const evt = SessionQueueUpdatedEventSchema.parse({
      type: "session_queue_updated",
      sessionId: "sess_1",
      queue: state,
    });
    expect(evt.queue.items).toHaveLength(1);
    expect(evt.queue.items[0]?.userPrompt).toBe("Run unit tests next");
  });

  it("validates enqueue, update, and resume request schemas", () => {
    expect(
      EnqueueTurnRequestSchema.parse({
        userPrompt: "  Next step  ",
        cwd: "/repo",
      }),
    ).toEqual({
      userPrompt: "Next step",
      cwd: "/repo",
    });

    expect(() => EnqueueTurnRequestSchema.parse({ userPrompt: "   " })).toThrow();
    expect(() => UpdateQueuedTurnRequestSchema.parse({})).toThrow();
    expect(UpdateQueuedTurnRequestSchema.parse({ position: 2 })).toEqual({ position: 2 });
    expect(UpdateQueuedTurnRequestSchema.parse({ userPrompt: "Edited" })).toEqual({
      userPrompt: "Edited",
    });
    expect(ResumeSessionQueueRequestSchema.parse({})).toEqual({});
  });
});
