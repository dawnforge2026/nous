import { describe, expect, it } from "vitest";
import {
  SESSION_BROADCAST_MAX_BOTS,
  SESSION_BROADCAST_MIN_BOTS,
  SessionBroadcastRequestSchema,
  SessionBroadcastResponseSchema,
} from "./session-broadcast.js";

describe("session-broadcast protocol schemas", () => {
  it("accepts a valid 2..6 bot broadcast request with optional metadata and overrides", () => {
    const parsed = SessionBroadcastRequestSchema.parse({
      botIds: ["bot_a", "bot_b", "bot_c"],
      prompt: "Compare three caching designs for multi-tenant SQLite.",
      title: "SQLite Caching Compare",
      workstreamId: "ws_123",
      projectId: "proj_456",
      artifacts: [{ artifactId: "art_1", filename: "diagram.png" }],
      modelOverrides: {
        bot_a: { model: "claude-opus-4-6", effort: "high" },
      },
      permissionLevel: "L0",
    });

    expect(parsed.botIds).toEqual(["bot_a", "bot_b", "bot_c"]);
    expect(parsed.title).toBe("SQLite Caching Compare");
    expect(parsed.modelOverrides?.bot_a).toEqual({ model: "claude-opus-4-6", effort: "high" });
    expect(parsed.permissionLevel).toBe("L0");
  });

  it("rejects fewer than 2 bots, more than 6 bots, duplicates, and empty prompt", () => {
    expect(SESSION_BROADCAST_MIN_BOTS).toBe(2);
    expect(SESSION_BROADCAST_MAX_BOTS).toBe(6);

    expect(
      SessionBroadcastRequestSchema.safeParse({
        botIds: ["bot_only_one"],
        prompt: "Hello",
      }).success,
    ).toBe(false);

    expect(
      SessionBroadcastRequestSchema.safeParse({
        botIds: ["b1", "b2", "b3", "b4", "b5", "b6", "b7"],
        prompt: "Hello",
      }).success,
    ).toBe(false);

    expect(
      SessionBroadcastRequestSchema.safeParse({
        botIds: ["bot_a", "bot_a"],
        prompt: "Hello",
      }).success,
    ).toBe(false);

    expect(
      SessionBroadcastRequestSchema.safeParse({
        botIds: ["bot_a", "bot_b"],
        prompt: "   ",
      }).success,
    ).toBe(false);
  });

  it("validates structured broadcast response payloads with partial errors", () => {
    const res = SessionBroadcastResponseSchema.parse({
      broadcastId: "bcast_abc123def456",
      created: [
        {
          botId: "bot_a",
          botName: "Architect",
          sessionId: "sess_1",
          runId: "run_1",
          jobId: "job_1",
          status: "running",
          title: "[对比] Compare · Architect",
          model: "gpt-5.4",
          effort: "high",
        },
      ],
      errors: [
        {
          botId: "bot_b",
          botName: "Reviewer",
          error: "Node offline",
          code: "NODE_OFFLINE",
        },
      ],
    });
    expect(res.created).toHaveLength(1);
    expect(res.errors).toHaveLength(1);
  });
});
