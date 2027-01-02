import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { CollabRoomEvent, CollabRoomTurnEvent } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

const tempDirs: string[] = [];
const hubs: HubServer[] = [];
const sockets: WebSocket[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop()!;
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  while (hubs.length > 0) {
    const hub = hubs.pop()!;
    await hub.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function connectUiWs(
  baseUrl: string,
  token: string,
): Promise<{
  ws: WebSocket;
  collabEvents: Array<{ roomId: string; event: CollabRoomEvent }>;
}> {
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);
  sockets.push(ws);
  const collabEvents: Array<{ roomId: string; event: CollabRoomEvent }> = [];

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("UI WS open timeout")), 5_000);
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as {
          event?: { kind?: string; roomId?: string; event?: CollabRoomEvent };
        };
        if (
          msg.event?.kind === "collab_room_event" &&
          typeof msg.event.roomId === "string" &&
          msg.event.event
        ) {
          collabEvents.push({ roomId: msg.event.roomId, event: msg.event.event });
        }
      } catch {
        // ignore
      }
    });
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  return { ws, collabEvents };
}

describe("Hub turn-lifecycle -> CollabRoomService.ingestExternalRoomEvent projection", () => {
  it("persists incoming collab_room_event turns into SQLite, redacts secrets, enforces generation fencing, and broadcasts /ws/ui", async () => {
    const dataDir = makeTempDir("nous-hub-collab-proj");
    const authToken = "test-hub-token-collab-proj";
    const hub = new HubServer({
      dbPath: join(dataDir, "hub.db"),
      artifactDir: join(dataDir, "artifacts"),
      knowledgeDir: join(dataDir, "knowledge"),
      port: 0,
      host: "127.0.0.1",
      apiToken: authToken,
      defaultCwd: dataDir,
      collabRoomWatchdogIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();

    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const ui = await connectUiWs(baseUrl, authToken);

    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "Local Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "test-public-key",
      capabilities: {
        acpProviders: ["pi-acp", "agy-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "reflink",
      },
      allowedRoots: [dataDir],
      status: "online",
    });

    const bot = hub.orchestrator.createBot({
      name: "Pi Swarm Bot",
      slug: "pi-swarm-bot",
      defaultProvider: "pi-acp",
      defaultModel: "openai/gpt-5",
      defaultNodeId: "node-local",
      homeDir: dataDir,
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-local",
      provider: "pi-acp",
      title: "Swarm Host Session",
    });

    const hubInternal = hub as unknown as {
      ctx: {
        services: {
          failover: {
            handleIncomingTurnEvent: (params: {
              sessionId: string;
              runId: string;
              generation: number;
              event: CollabRoomTurnEvent;
            }) => { accepted: boolean; reason?: string };
          };
        };
      };
    };

    const now = Date.now();
    const roomId = "pi_swarm_live_01";

    // 1. Stale generation event MUST be fenced and rejected
    const staleRes = hubInternal.ctx.services.failover.handleIncomingTurnEvent({
      sessionId: sess.id,
      runId: "run_stale",
      generation: sess.generation - 1,
      event: {
        type: "collab_room_event",
        roomId,
        event: {
          type: "room_closed",
          roomId,
          status: "archived",
          timestamp: now,
        },
      },
    });
    expect(staleRes.accepted).toBe(false);
    expect(staleRes.reason).toBe("stale_generation");
    expect(hub.orchestrator.getCollabRoom(roomId)).toBeNull();

    // 2. Valid room_state event persists room + members into SQLite and broadcasts over /ws/ui
    const r1 = hubInternal.ctx.services.failover.handleIncomingTurnEvent({
      sessionId: sess.id,
      runId: "run_live",
      generation: sess.generation,
      event: {
        type: "collab_room_event",
        roomId,
        event: {
          type: "room_state",
          room: {
            id: roomId,
            kind: "swarm",
            title: "Pi Native Swarm Projection",
            floorPolicy: "directed",
            status: "active",
            councilStage: "idle",
            parentSessionId: sess.id,
            goal: {
              title: "Pi Native Swarm Projection",
              objective: "Verify end-to-end Hub projection",
              acceptanceCriteria: ["SQLite persisted", "WS broadcast received"],
              decisions: [],
              openQuestions: [],
              tasks: [],
              revision: 1,
            },
            config: {
              maxAutoHops: 5,
              maxBotTurnsSinceOwner: 12,
              stallThresholdMs: 180_000,
              maxStallNudges: 3,
              maxHeldRetries: 4,
              dedupLcsRatio: 0.6,
              dedupMinChars: 6,
              spokenYieldMinMs: 1000,
              spokenYieldMaxMs: 4000,
            },
            nextSeq: 1,
            botTurnsSinceOwner: 0,
            autoHopsSinceOwner: 0,
            createdAt: now,
            updatedAt: now,
          },
          members: [
            {
              memberId: "coord_1",
              roomId,
              handle: "coordinator",
              displayName: "Coordinator",
              role: "coordinator",
              runtimeKind: "pi_inproc",
              model: "openai/gpt-5",
              workspaceMode: "inherit",
              channels: ["main"],
              state: "working",
              lastReadSeq: 0,
              lastPostSeq: 0,
              lastActivityAt: now,
            },
            {
              memberId: "reviewer_1",
              roomId,
              handle: "reviewer",
              displayName: "Reviewer",
              role: "reviewer",
              runtimeKind: "pi_inproc",
              model: "anthropic/claude-sonnet-4-5",
              workspaceMode: "readonly",
              channels: ["main"],
              state: "waiting",
              lastReadSeq: 0,
              lastPostSeq: 0,
              lastActivityAt: now,
            },
          ],
          timestamp: now,
        },
      },
    });
    expect(r1.accepted).toBe(true);

    // 3. Board post containing an accidental secret token gets redacted BEFORE persistence & broadcast
    const syntheticSecret = ["sk", "ant", "api03", "FAKE_TEST_VALUE_1234567890"].join("-");
    const r2 = hubInternal.ctx.services.failover.handleIncomingTurnEvent({
      sessionId: sess.id,
      runId: "run_live",
      generation: sess.generation,
      event: {
        type: "collab_room_event",
        roomId,
        event: {
          type: "board_post",
          post: {
            seq: 1,
            roomId,
            channel: "main",
            authorId: "coord_1",
            authorHandle: "coordinator",
            authorDisplayName: "Coordinator",
            kind: "finding",
            mentions: ["reviewer"],
            revealed: true,
            content: `Found leaked token ${syntheticSecret} in fixture @reviewer`,
            createdAt: now + 50,
          },
          timestamp: now + 50,
        },
      },
    });
    expect(r2.accepted).toBe(true);

    await waitForCondition(
      () =>
        ui.collabEvents.some((e) => e.roomId === roomId && e.event.type === "room_state") &&
        ui.collabEvents.some((e) => e.roomId === roomId && e.event.type === "board_post"),
      5_000,
      "WS collab_room_event broadcasts",
    );

    const storedRoom = hub.orchestrator.getCollabRoom(roomId);
    expect(storedRoom).not.toBeNull();
    expect(storedRoom?.title).toBe("Pi Native Swarm Projection");
    expect(storedRoom?.parentSessionId).toBe(sess.id);

    const storedMembers = hub.orchestrator.listCollabRoomMembers(roomId);
    expect(storedMembers.map((m) => m.handle)).toEqual(["coordinator", "reviewer"]);

    const storedPosts = hub.orchestrator.listCollabRoomPosts(roomId);
    expect(storedPosts).toHaveLength(1);
    expect(storedPosts[0]!.content).not.toContain("FAKE_TEST_VALUE_1234567890");
    expect(storedPosts[0]!.mentions).toEqual(["reviewer"]);

    const wsBoardPost = ui.collabEvents.find(
      (e) => e.roomId === roomId && e.event.type === "board_post",
    );
    expect(wsBoardPost).toBeDefined();
    if (wsBoardPost?.event.type === "board_post") {
      expect(wsBoardPost.event.post.content).not.toContain("FAKE_TEST_VALUE_1234567890");
    }
  });
});
