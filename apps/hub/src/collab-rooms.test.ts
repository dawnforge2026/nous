import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CollabAcpWireEnvelope,
  CollabBoardPost,
  CollabMemberRecord,
  CollabRoomEvent,
  CollabRoomRecord,
  CollabTaskNode,
  SessionBroadcastResponse,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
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

interface CapturedTurnSubmission {
  sessionId: string;
  runId: string;
  generation: number;
  userPrompt: string;
  permissionLevel?: string;
  permissionMode?: string;
}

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

async function connectMockNode(params: {
  wsUrl: string;
  nodeId: string;
  allowedRoots: string[];
  onRpc: (method: string, rpcParams: Record<string, unknown>) => unknown | Promise<unknown>;
}): Promise<WebSocket> {
  const keyPair = generateEd25519KeyPair();
  const ws = new WebSocket(params.wsUrl);
  sockets.push(ws);

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Mock node connect timeout")), 5_000);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
        result?: { ok?: boolean };
      };
      if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
        const sig = signChallenge(msg.params.nonce, params.nodeId, keyPair.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `reg-${params.nodeId}`,
            priority: "control",
            method: "node.register",
            params: {
              nodeId: params.nodeId,
              name: params.nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: keyPair.publicKeyPem,
              challengeSignature: sig,
              allowedRoots: params.allowedRoots,
              capabilities: {
                acpProviders: ["claude", "codex", "mock-acp"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "reflink",
              },
              activeRuns: [],
            },
          }),
        );
        return;
      }
      if (msg.id === `reg-${params.nodeId}` && msg.result?.ok) {
        clearTimeout(timer);
        resolve();
        return;
      }
      if (msg.id !== undefined && typeof msg.method === "string") {
        const reqId = msg.id;
        const method = msg.method;
        const rpcParams = (msg.params ?? {}) as Record<string, unknown>;
        Promise.resolve()
          .then(() => params.onRpc(method, rpcParams))
          .then((result) => {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: reqId, result }));
          })
          .catch((err) => {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: reqId,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err),
                },
              }),
            );
          });
      }
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  await ready;
  return ws;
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
          scope?: string;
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
        // ignore non-JSON frames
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

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data: unknown }> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${sessionId}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "";
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return {
    isError: Boolean(body.result?.isError),
    text,
    data,
  };
}

async function bootCollabHub(prefix: string) {
  const dir = makeTempDir(prefix);
  const token = "collab-rooms-test-token";
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "core.sqlite"),
    artifactDir: join(dir, "artifacts"),
    knowledgeDir: join(dir, "knowledge"),
    apiToken: token,
    defaultCwd: dir,
    allowAutoEnroll: true,
    requireNodeEnrollToken: false,
    outboxPollMs: 25,
    lifecycleResumeDelayMs: 0,
    collabRoomWatchdogIntervalMs: 0,
  });
  hubs.push(hub);
  await hub.start();

  const submittedTurns: CapturedTurnSubmission[] = [];
  await connectMockNode({
    wsUrl: hub.wsNodeUrl,
    nodeId: "node_collab",
    allowedRoots: [dir],
    onRpc: (method, rpcParams) => {
      if (method === "session.run_turn") {
        submittedTurns.push({
          sessionId: String(rpcParams.sessionId ?? ""),
          runId: String(rpcParams.runId ?? ""),
          generation: Number(rpcParams.generation ?? 0),
          userPrompt: String(rpcParams.userPrompt ?? ""),
          permissionLevel:
            typeof rpcParams.permissionLevel === "string"
              ? rpcParams.permissionLevel
              : undefined,
          permissionMode:
            typeof rpcParams.permissionMode === "string"
              ? rpcParams.permissionMode
              : undefined,
        });
        return { accepted: true };
      }
      if (method === "worktree.clone_cow" || method === "worktree.create") {
        return {
          repoPath: String(rpcParams.repoPath ?? join(dir, "repo")),
          sourceWorktreePath: String(rpcParams.sourceWorktreePath ?? join(dir, "repo")),
          worktreePath: String(rpcParams.targetWorktreePath ?? rpcParams.worktreePath),
          branch: String(rpcParams.branch ?? "feat-test"),
          baseRef: String(rpcParams.baseRef ?? "main"),
          headOid: "abc12345",
          cowStrategy: "reflink",
          copiedIncludes: [],
          materializedMode: "clean_head",
          copiedCheckpoints: 0,
        };
      }
      if (method === "worktree.live_diff") {
        return {
          mode: "working_tree",
          baseRef: "main",
          truncated: false,
          diff: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1,2 @@\n+export const improved = true;\n",
        };
      }
      if (method === "worktree.remove") return { removed: true };
      return { ok: true };
    },
  });

  const botAlpha = hub.orchestrator.createBot({
    id: "bot_alpha",
    name: "AlphaBot",
    defaultNodeId: "node_collab",
    defaultProvider: "claude",
    defaultModel: "claude-sonnet-4-6",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: dir,
  });
  const botBeta = hub.orchestrator.createBot({
    id: "bot_beta",
    name: "BetaBot",
    defaultNodeId: "node_collab",
    defaultProvider: "codex",
    defaultModel: "gpt-5.4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: dir,
  });
  const botReviewer = hub.orchestrator.createBot({
    id: "bot_reviewer",
    name: "ReviewerBot",
    defaultNodeId: "node_collab",
    defaultProvider: "claude",
    defaultModel: "claude-opus-4-6",
    defaultEffort: "high",
    permissionPolicy: "L0",
    homeDir: dir,
  });

  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };

  const completeTurn = (
    turn: CapturedTurnSubmission,
    finalText: string,
    opts?: { withPrivateToolStep?: boolean },
  ) => {
    if (opts?.withPrivateToolStep) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: turn.sessionId,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId: `tc_${turn.runId}`,
          name: "read_file",
          input: { path: "/secret/internal/scratch.ts" },
        },
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: turn.sessionId,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_end",
          callId: `tc_${turn.runId}`,
          output: "PRIVATE_RAW_TOOL_OUTPUT_MUST_NOT_LEAK_TO_BOARD",
          isError: false,
          durationMs: 12,
        },
      });
    }
    hub.orchestrator.ingestTurnEvent({
      sessionId: turn.sessionId,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "done",
        finalText,
        nativeSessionRef: `native_${turn.sessionId}`,
      },
    });
  };

  return {
    dir,
    hub,
    token,
    baseUrl: hub.baseUrl,
    headers,
    submittedTurns,
    botAlpha,
    botBeta,
    botReviewer,
    completeTurn,
  };
}

describe("Hub CollabRooms Backend — Milestone 4 E2E", () => {
  it("1. directed mode: @handle parallel fan-out, unmentioned owner -> coordinator, append-only incremental delta prompts, clean board (no private tool leak), L0 default ceiling, maxAutoHops fail-closed, bootstrap & unlisted room_lane", async () => {
    const { hub, baseUrl, headers, submittedTurns, botAlpha, botBeta, completeTurn } =
      await bootCollabHub("nous-collab-directed-");

    // Create directed room with @owner, @alpha (coordinator), @beta (specialist)
    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "swarm",
        title: "Architecture Swarm",
        floorPolicy: "directed",
        config: { maxAutoHops: 1 },
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha Coordinator",
            role: "coordinator",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
          },
          {
            memberId: "m_beta",
            handle: "beta",
            displayName: "Beta Specialist",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botBeta.id,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      room: CollabRoomRecord;
      members: CollabMemberRecord[];
    };
    const roomId = created.room.id;

    // 1a. Unmentioned owner post wakes coordinator (@alpha) ONLY
    const post1Res = await fetch(`${baseUrl}/api/v1/rooms/${roomId}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_owner",
        content: "TURN_ONE_INITIAL_QUESTION: Design the cache tier.",
      }),
    });
    expect(post1Res.status).toBe(201);
    const post1Json = (await post1Res.json()) as {
      accepted: boolean;
      wakeTargetHandles: string[];
    };
    expect(post1Json.accepted).toBe(true);
    expect(post1Json.wakeTargetHandles).toEqual(["alpha"]);

    await waitForCondition(() => submittedTurns.length === 1, 5_000, "alpha turn 1");
    const alphaTurn1 = submittedTurns[0]!;
    // Turn 0 prompt contains static <room_context> + initial post
    expect(alphaTurn1.userPrompt).toContain("<room_context");
    expect(alphaTurn1.userPrompt).toContain("TURN_ONE_INITIAL_QUESTION");
    // Default discussion permission ceiling is L0 / read_only
    expect(alphaTurn1.permissionLevel).toBe("L0");
    expect(alphaTurn1.permissionMode).toBe("read_only");

    // Verify room_lane session is excluded from GET /api/v1/sessions, and bootstrap includes active rooms
    const sessionsRes = (await (
      await fetch(`${baseUrl}/api/v1/sessions`, { headers })
    ).json()) as { sessions: Array<{ id: string }> };
    expect(sessionsRes.sessions.map((s) => s.id)).not.toContain(alphaTurn1.sessionId);

    const bootstrapRes = (await (
      await fetch(`${baseUrl}/api/v1/bootstrap`, { headers })
    ).json()) as { rooms: Array<{ id: string }>; activeRoomCount: number };
    expect(bootstrapRes.activeRoomCount).toBe(1);
    expect(bootstrapRes.rooms.map((r) => r.id)).toContain(roomId);

    // Complete alpha turn 1 WITH private tool step -> ONLY final text enters Board, private tool output stays in room_lane!
    completeTurn(alphaTurn1, "Alpha analysis done. @beta please benchmark Redis vs SQLite.", {
      withPrivateToolStep: true,
    });

    // Since maxAutoHops=1, alpha -> @beta (hop 1) wakes @beta!
    await waitForCondition(() => submittedTurns.length === 2, 5_000, "beta turn 1");
    const betaTurn1 = submittedTurns[1]!;
    expect(betaTurn1.userPrompt).toContain("<room_context");
    expect(betaTurn1.userPrompt).toContain("Alpha analysis done");

    // Check Clean Board invariant: no private tool output on board, privateTraceRef links to room_lane session
    const detailAfterAlpha = (await (
      await fetch(`${baseUrl}/api/v1/rooms/${roomId}`, { headers })
    ).json()) as { posts: CollabBoardPost[] };
    const alphaPost = detailAfterAlpha.posts.find((p) => p.authorHandle === "alpha");
    expect(alphaPost).toBeDefined();
    expect(alphaPost!.content).toContain("Alpha analysis done");
    expect(alphaPost!.content).not.toContain("PRIVATE_RAW_TOOL_OUTPUT_MUST_NOT_LEAK_TO_BOARD");
    expect(alphaPost!.privateTraceRef?.sessionId).toBe(alphaTurn1.sessionId);

    // Now beta tries to mention @alpha back (hop 2 > maxAutoHops=1 -> MUST be blocked fail-closed!)
    completeTurn(betaTurn1, "Benchmarks done. @alpha please review again.");
    await waitForCondition(
      () =>
        hub.orchestrator
          .listCollabRoomPosts(roomId)
          .some((p) => p.authorHandle === "beta"),
      5_000,
      "beta post persisted",
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(submittedTurns.length).toBe(2); // No hop 2 wake!

    // 1b. Owner posts @alpha @beta -> parallel fan-out + resets hop counter + Turn 2 prompt is STRICTLY incremental!
    const postOwnerFanout = await fetch(`${baseUrl}/api/v1/rooms/${roomId}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_owner",
        content: "@alpha @beta TURN_TWO_DELTA_ONLY: finalize TTL policy.",
      }),
    });
    expect(postOwnerFanout.status).toBe(201);
    const fanoutJson = (await postOwnerFanout.json()) as { wakeTargetHandles: string[] };
    expect(fanoutJson.wakeTargetHandles).toEqual(["alpha", "beta"]);

    await waitForCondition(() => submittedTurns.length === 4, 5_000, "parallel alpha & beta turn 2");
    const alphaTurn2 = submittedTurns.find(
      (t, idx) => idx >= 2 && t.sessionId === alphaTurn1.sessionId,
    )!;
    expect(alphaTurn2).toBeDefined();
    // Append-only KV-cache safe invariant: Turn 2 omits <room_context> AND omits Turn 1 history!
    expect(alphaTurn2.userPrompt).not.toContain("<room_context");
    expect(alphaTurn2.userPrompt).not.toContain("TURN_ONE_INITIAL_QUESTION");
    expect(alphaTurn2.userPrompt).toContain("TURN_TWO_DELTA_ONLY");
  });

  it("2. council mode: start_blind parallel hidden runs -> reveal simultaneously -> critique -> start_synthesis -> decide", async () => {
    const { hub, baseUrl, headers, submittedTurns, botAlpha, botBeta, completeTurn, token } =
      await bootCollabHub("nous-collab-council-");
    const ui = await connectUiWs(baseUrl, token);

    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "council",
        title: "Storage Engine Council",
        floorPolicy: "council",
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha",
            role: "coordinator",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
          },
          {
            memberId: "m_beta",
            handle: "beta",
            displayName: "Beta",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botBeta.id,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: CollabRoomRecord };

    // Start blind round with prompt
    const blindRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/council/advance`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "start_blind",
        prompt: "Propose a WAL compaction strategy.",
      }),
    });
    expect(blindRes.status).toBe(200);
    const blindJson = (await blindRes.json()) as {
      councilStage: string;
      wakeTargetHandles: string[];
    };
    expect(blindJson.councilStage).toBe("blind");
    expect(blindJson.wakeTargetHandles.sort()).toEqual(["alpha", "beta"]);

    await waitForCondition(() => submittedTurns.length === 2, 5_000, "both blind turns started");
    const [t1, t2] = submittedTurns;
    completeTurn(t1!, "ALPHA_SECRET_BLIND_PROPOSAL: incremental vacuum.");
    completeTurn(t2!, "BETA_SECRET_BLIND_PROPOSAL: scheduled checkpoint.");

    await waitForCondition(
      () =>
        hub.orchestrator
          .listCollabRoomPosts(room.id, { includeUnrevealed: true })
          .filter((p) => !p.revealed).length === 2,
      5_000,
      "both blind posts stored hidden",
    );

    // Verify strict blind isolation: alpha cannot see beta's unrevealed post, and vice versa
    const alphaView = (await (
      await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts?viewerMemberId=m_alpha`, { headers })
    ).json()) as { posts: CollabBoardPost[] };
    expect(alphaView.posts.some((p) => p.content.includes("ALPHA_SECRET_BLIND_PROPOSAL"))).toBe(true);
    expect(alphaView.posts.some((p) => p.content.includes("BETA_SECRET_BLIND_PROPOSAL"))).toBe(false);

    const betaView = (await (
      await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts?viewerMemberId=m_beta`, { headers })
    ).json()) as { posts: CollabBoardPost[] };
    expect(betaView.posts.some((p) => p.content.includes("BETA_SECRET_BLIND_PROPOSAL"))).toBe(true);
    expect(betaView.posts.some((p) => p.content.includes("ALPHA_SECRET_BLIND_PROPOSAL"))).toBe(false);

    // Reveal simultaneously -> transitions to critique & wakes both with each other's revealed proposal
    const revealRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/council/advance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "reveal" }),
    });
    expect(revealRes.status).toBe(200);
    const revealJson = (await revealRes.json()) as {
      councilStage: string;
      revealedSeqs: number[];
      wakeTargetHandles: string[];
    };
    expect(revealJson.councilStage).toBe("critique");
    expect(revealJson.revealedSeqs).toHaveLength(2);
    expect(revealJson.wakeTargetHandles.sort()).toEqual(["alpha", "beta"]);

    await waitForCondition(() => submittedTurns.length === 4, 5_000, "both critique turns started");
    // Verify WS received council_revealed event
    await waitForCondition(
      () => ui.collabEvents.some((e) => e.event.type === "council_revealed"),
      3_000,
      "WS council_revealed event",
    );
    // Critique prompts must now contain peer's revealed blind proposal!
    const critiqueAlpha = submittedTurns.find((t, i) => i >= 2 && t.sessionId === t1!.sessionId)!;
    expect(critiqueAlpha.userPrompt).toContain("BETA_SECRET_BLIND_PROPOSAL");
    expect(critiqueAlpha.userPrompt).toContain("Critique concrete differences");

    // Finish critique turns
    completeTurn(submittedTurns[2]!, "Alpha critique: checkpoint needs busy timeout.");
    completeTurn(submittedTurns[3]!, "Beta critique: vacuum locks write transactions.");

    // Start synthesis -> wakes chair (@alpha)
    const synthRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/council/advance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "start_synthesis", chairHandle: "alpha" }),
    });
    expect(synthRes.status).toBe(200);
    const synthJson = (await synthRes.json()) as {
      councilStage: string;
      wakeTargetHandles: string[];
    };
    expect(synthJson.councilStage).toBe("synthesis");
    expect(synthJson.wakeTargetHandles).toEqual(["alpha"]);

    await waitForCondition(() => submittedTurns.length === 5, 5_000, "chair synthesis turn");
    completeTurn(submittedTurns[4]!, "Synthesis: use PASSIVE WAL checkpoint with busy_timeout.");

    // Decide -> updates goal blackboard decisions & stage=decided
    const decideRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/council/advance`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "decide",
        summary: "Adopt PASSIVE WAL checkpoint with 5s busy_timeout",
        decidedBy: "owner",
      }),
    });
    expect(decideRes.status).toBe(200);
    const decideJson = (await decideRes.json()) as {
      councilStage: string;
      room: CollabRoomRecord;
    };
    expect(decideJson.councilStage).toBe("decided");
    expect(decideJson.room.goal.decisions).toHaveLength(1);
    expect(decideJson.room.goal.decisions[0]!.summary).toContain("PASSIVE WAL");
  });

  it("3. open mode: Commit Gate held on stale seenSeq with missed delta posts, CJK/Latin LCS anti-echo suppression, and maxBotTurnsSinceOwner circuit breaker", async () => {
    const { baseUrl, headers, botAlpha, botBeta } = await bootCollabHub("nous-collab-open-");

    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "group",
        title: "Open Brainstorm",
        floorPolicy: "open",
        config: {
          maxBotTurnsSinceOwner: 2,
          spokenYieldMinMs: 0,
          spokenYieldMaxMs: 0,
          dedupLcsRatio: 0.6,
          dedupMinChars: 6,
        },
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
          },
          {
            memberId: "m_beta",
            handle: "beta",
            displayName: "Beta",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botBeta.id,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: CollabRoomRecord };

    // Pause briefly to test deterministic Commit Gate via REST posts without auto-wake noise
    await fetch(`${baseUrl}/api/v1/rooms/${room.id}/pause`, { method: "POST", headers });
    await fetch(`${baseUrl}/api/v1/rooms/${room.id}/resume`, { method: "POST", headers });

    // Post #1 by owner (resets botTurnsSinceOwner=0)
    const p1 = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_owner",
        content: "讨论一下缓存过期策略和降级方案。",
      }),
    });
    expect(p1.status).toBe(201);

    // Post #2 by alpha with fresh seenSeq=1 -> admitted (botTurnsSinceOwner=1)
    const p2 = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_alpha",
        seenSeq: 1,
        content: "建议在缓存失效时采用主动刷新配合本地兜底队列，避免击穿数据库。",
      }),
    });
    expect(p2.status).toBe(201);

    // Post by beta with STALE seenSeq=1 (< latestSeq=2) -> HELD with missed post #2!
    const pStale = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_beta",
        seenSeq: 1,
        content: "我们可以增加指标监控。",
      }),
    });
    expect(pStale.status).toBe(200);
    const staleJson = (await pStale.json()) as {
      accepted: boolean;
      commitGate: { outcome: string; reason: string; missedPosts: CollabBoardPost[] };
    };
    expect(staleJson.accepted).toBe(false);
    expect(staleJson.commitGate.outcome).toBe("held");
    expect(staleJson.commitGate.reason).toBe("stale_seq");
    expect(staleJson.commitGate.missedPosts.map((m) => m.seq)).toEqual([2]);

    // Post by beta with fresh seenSeq=2 but near-duplicate CJK content -> SUPPRESSED by anti-echo LCS!
    const pEcho = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_beta",
        seenSeq: 2,
        content: "我也建议在缓存失效时采用主动刷新配合本地兜底队列，避免击穿数据库！",
      }),
    });
    expect(pEcho.status).toBe(200);
    const echoJson = (await pEcho.json()) as {
      accepted: boolean;
      commitGate: { outcome: string; reason: string; duplicateOfSeq: number };
    };
    expect(echoJson.accepted).toBe(false);
    expect(echoJson.commitGate.outcome).toBe("suppressed");
    expect(echoJson.commitGate.reason).toBe("anti_echo_duplicate");
    expect(echoJson.commitGate.duplicateOfSeq).toBe(2);

    // Distinct Post #3 by beta with seenSeq=2 -> admitted (botTurnsSinceOwner=2)
    const p3 = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_beta",
        seenSeq: 2,
        content: "Additionally add Prometheus latency histograms and circuit-breaker alerts.",
      }),
    });
    expect(p3.status).toBe(201);

    // Post #4 by alpha -> BLOCKED by maxBotTurnsSinceOwner=2 circuit breaker!
    const pBlocked = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_alpha",
        seenSeq: 3,
        content: "One more follow-up point from alpha.",
      }),
    });
    expect(pBlocked.status).toBe(200);
    const blockedJson = (await pBlocked.json()) as {
      accepted: boolean;
      blockedByCircuitBreaker: string;
    };
    expect(blockedJson.accepted).toBe(false);
    expect(blockedJson.blockedByCircuitBreaker).toBe("max_bot_turns_since_owner");
  });

  it("4. ZeroLlmStallWatchdog: deterministic sweep fires stall_nudge post + WS event, wakes stalled member, and escalates to @owner after maxStallNudges without waking bots", async () => {
    const { hub, baseUrl, headers, submittedTurns, botAlpha, token, completeTurn } =
      await bootCollabHub("nous-collab-watchdog-");
    const ui = await connectUiWs(baseUrl, token);

    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "swarm",
        title: "Watchdog Room",
        floorPolicy: "directed",
        config: { stallThresholdMs: 10_000, maxStallNudges: 2 },
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: CollabRoomRecord };

    // Post an @alpha mention directly in store so alpha is idle with unanswered mention
    const baseNow = Date.now();
    hub.orchestrator.appendCollabRoomPost(
      room.id,
      {
        channel: "main",
        authorId: "m_owner",
        authorHandle: "owner",
        authorDisplayName: "Owner",
        kind: "chat",
        mentions: ["alpha"],
        revealed: true,
        content: "@alpha please respond to this urgent question.",
        createdAt: baseNow,
      },
      { nowMs: baseNow },
    );

    // Nudge #1 at baseNow + 15_000ms -> fires stall_nudge & wakes @alpha
    const sweep1 = await hub.runCollabRoomWatchdogSweep(baseNow + 15_000);
    expect(sweep1.nudges).toHaveLength(1);
    expect(sweep1.nudges[0]).toMatchObject({
      roomId: room.id,
      targetHandle: "alpha",
      cause: "unanswered_mention",
      nudgeCount: 1,
      escalatedToOwner: false,
    });
    await waitForCondition(() => submittedTurns.length === 1, 5_000, "watchdog woke alpha");
    await waitForCondition(
      () => ui.collabEvents.some((e) => e.event.type === "stall_nudge" && !e.event.escalatedToOwner),
      3_000,
      "WS stall_nudge #1",
    );

    // Worker completes turn silently (NO_REPLY) without addressing the unanswered mention
    completeTurn(submittedTurns[0]!, "NO_REPLY");
    await waitForCondition(
      () => hub.orchestrator.getCollabRoomMember(room.id, "m_alpha")?.state === "idle",
      3_000,
      "alpha back to idle after silent turn",
    );

    // Nudge #2 at baseNow + 30_000ms
    const sweep2 = await hub.runCollabRoomWatchdogSweep(baseNow + 30_000);
    expect(sweep2.nudges).toHaveLength(1);
    expect(sweep2.nudges[0]!.nudgeCount).toBe(2);
    expect(sweep2.nudges[0]!.escalatedToOwner).toBe(false);
    await waitForCondition(() => submittedTurns.length === 2, 5_000, "watchdog woke alpha #2");

    // Worker again stays silent -> Nudge #3 exceeds maxStallNudges=2 -> ESCALATE TO @owner WITHOUT waking bots!
    completeTurn(submittedTurns[1]!, "NO_REPLY");
    await waitForCondition(
      () => hub.orchestrator.getCollabRoomMember(room.id, "m_alpha")?.state === "idle",
      3_000,
      "alpha back to idle after second silent turn",
    );
    const turnsBeforeEscalation = submittedTurns.length;

    const sweep3 = await hub.runCollabRoomWatchdogSweep(baseNow + 60_000);
    expect(sweep3.nudges).toHaveLength(1);
    expect(sweep3.nudges[0]).toMatchObject({
      roomId: room.id,
      targetHandle: "owner",
      cause: "owner_attention",
      nudgeCount: 3,
      escalatedToOwner: true,
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(submittedTurns.length).toBe(turnsBeforeEscalation); // Zero bot wakes on escalation!
    await waitForCondition(
      () => ui.collabEvents.some((e) => e.event.type === "stall_nudge" && e.event.escalatedToOwner),
      3_000,
      "WS owner escalation stall_nudge",
    );
  });

  it("5. Goal Task DAG: rejects cycle with 400, dispatches ready frontier tasks, posts task_report, cascades downstream task, transitions to review & wakes @reviewer", async () => {
    const { baseUrl, headers, submittedTurns, botAlpha, botBeta, botReviewer, completeTurn } =
      await bootCollabHub("nous-collab-dag-");

    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "swarm",
        title: "Execution DAG Room",
        floorPolicy: "directed",
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha Coder",
            role: "coder",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
          },
          {
            memberId: "m_beta",
            handle: "beta",
            displayName: "Beta Coder",
            role: "coder",
            runtimeKind: "nous_bot",
            botId: botBeta.id,
          },
          {
            memberId: "m_reviewer",
            handle: "reviewer",
            displayName: "Reviewer",
            role: "reviewer",
            runtimeKind: "nous_bot",
            botId: botReviewer.id,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: CollabRoomRecord };

    // Upsert task t1 (no deps) and t2 (depends on t1)
    const t1Res = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: "t1",
        title: "Implement schema",
        assigneeHandle: "alpha",
        dependsOn: [],
      }),
    });
    expect(t1Res.status).toBe(200);

    const t2Res = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: "t2",
        title: "Implement API routes",
        assigneeHandle: "beta",
        dependsOn: ["t1"],
      }),
    });
    expect(t2Res.status).toBe(200);

    // Attempt cycle t1 -> t2 -> t1 -> MUST fail with HTTP 400 COLLAB_TASK_CYCLE!
    const cycleRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: "t1",
        title: "Implement schema",
        assigneeHandle: "alpha",
        dependsOn: ["t2"],
      }),
    });
    expect(cycleRes.status).toBe(400);
    const cycleJson = (await cycleRes.json()) as { error: string };
    expect(cycleJson.error).toBe("COLLAB_TASK_CYCLE");

    // Dispatch ready frontier -> ONLY t1 dispatches!
    const dispatchRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/tasks/dispatch`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatchJson = (await dispatchRes.json()) as {
      dispatched: Array<{ taskId: string; sessionId: string }>;
    };
    expect(dispatchJson.dispatched).toHaveLength(1);
    expect(dispatchJson.dispatched[0]!.taskId).toBe("t1");

    await waitForCondition(() => submittedTurns.length === 1, 5_000, "t1 execution turn");
    const t1Turn = submittedTurns[0]!;
    expect(t1Turn.sessionId).toBe(dispatchJson.dispatched[0]!.sessionId);

    // Complete t1 -> posts task_report AND automatically cascades t2!
    completeTurn(t1Turn, "Schema migration applied and verified.");

    await waitForCondition(() => submittedTurns.length === 2, 5_000, "t2 cascaded execution turn");
    const t2Turn = submittedTurns[1]!;
    expect(t2Turn.userPrompt).toContain('task "t2"');

    // Complete t2 -> posts task_report, transitions room to `review`, and wakes @reviewer!
    completeTurn(t2Turn, "API routes implemented and unit tested.");

    await waitForCondition(() => submittedTurns.length === 3, 5_000, "@reviewer woken on review transition");
    const reviewTurn = submittedTurns[2]!;
    expect(reviewTurn.userPrompt).toContain("REVIEW");

    const finalDetail = (await (
      await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers })
    ).json()) as {
      room: CollabRoomRecord;
      posts: CollabBoardPost[];
      tasks: CollabTaskNode[];
    };
    expect(finalDetail.room.status).toBe("review");
    expect(finalDetail.tasks.every((t) => t.status === "done")).toBe(true);
    const taskReports = finalDetail.posts.filter((p) => p.kind === "task_report");
    expect(taskReports).toHaveLength(2);
    expect(taskReports[0]!.privateTraceRef?.sessionId).toBe(t1Turn.sessionId);
    expect(taskReports[1]!.privateTraceRef?.sessionId).toBe(t2Turn.sessionId);
  });

  it("6. promote-to-room (preserves source session + redacts brief) and race promote-to-council (seeds council without breaking /api/v1/races)", async () => {
    const { dir, hub, baseUrl, headers, botAlpha, botBeta } =
      await bootCollabHub("nous-collab-promote-");

    // Create a 1:1 session with a continuity brief & secret-containing message
    const sourceSess = hub.orchestrator.createSession({
      botId: botAlpha.id,
      title: "Auth Refactor 1:1",
      continuityBrief: "Working on OAuth PKCE flow with token sk-proj-secret1234567890abcdef1234567890.",
    });
    const r = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "src-turn-1",
      sessionId: sourceSess.id,
      userPrompt: "Let's design the PKCE refresh rotation.",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sourceSess.id,
      runId: r.runId,
      generation: r.generation,
      event: { type: "done", finalText: "Proposed rotating refresh tokens with reuse detection." },
    });

    // Promote 1:1 session to room
    const promoteRes = await fetch(`${baseUrl}/api/v1/sessions/${sourceSess.id}/promote-to-room`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "group",
        title: "PKCE Security Group",
        bots: [botBeta.id],
      }),
    });
    expect(promoteRes.status).toBe(201);
    const promoted = (await promoteRes.json()) as {
      room: CollabRoomRecord;
      members: CollabMemberRecord[];
      sourceSessionId: string;
      briefPost: CollabBoardPost;
    };
    expect(promoted.sourceSessionId).toBe(sourceSess.id);
    expect(promoted.room.parentSessionId).toBe(sourceSess.id);
    expect(promoted.members.map((m) => m.role)).toContain("owner");
    expect(promoted.members.some((m) => m.botId === botAlpha.id)).toBe(true);
    expect(promoted.members.some((m) => m.botId === botBeta.id)).toBe(true);
    expect(promoted.briefPost.kind).toBe("brief");
    expect(promoted.briefPost.content).toContain("PKCE");
    // Secrets redacted from brief
    expect(promoted.briefPost.content).not.toContain("sk-proj-secret1234567890abcdef1234567890");
    // Source session preserved unmodified
    const sourceAfter = hub.orchestrator.getSession(sourceSess.id);
    expect(sourceAfter?.title).toBe("Auth Refactor 1:1");
    expect(sourceAfter?.status).not.toBe("closed");

    // Create a 2-lane Race and promote it to Council
    const project = hub.orchestrator.createProject({
      name: "PromoteRepo",
      nodeId: "node_collab",
      repoPath: join(dir, "repo"),
      defaultBranch: "main",
      defaultBotId: botAlpha.id,
    });
    const raceRes = await fetch(`${baseUrl}/api/v1/races`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Index Strategy Race",
        prompt: "Optimize search index latency",
        projectId: project.id,
        targets: [
          { botId: botAlpha.id, label: "Claude Lane", provider: "claude", model: "claude-sonnet-4-6" },
          { botId: botBeta.id, label: "Codex Lane", provider: "codex", model: "gpt-5.4" },
        ],
      }),
    });
    expect(raceRes.status).toBe(201);
    const createdRace = (await raceRes.json()) as SessionBroadcastResponse;

    // Seed lane outputs
    for (const item of createdRace.created) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: item.sessionId,
        runId: item.runId,
        generation: 1,
        event: {
          type: "done",
          finalText: `Lane ${item.label} solution: tuned FTS5 BM25 weights.`,
        },
      });
    }

    const councilRes = await fetch(
      `${baseUrl}/api/v1/races/${createdRace.raceId}/promote-to-council`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ includeDiffs: true, autoWakeCritique: false }),
      },
    );
    expect(councilRes.status).toBe(201);
    const council = (await councilRes.json()) as {
      room: CollabRoomRecord;
      members: CollabMemberRecord[];
      seededPosts: CollabBoardPost[];
      raceId: string;
    };
    expect(council.raceId).toBe(createdRace.raceId);
    expect(council.room.kind).toBe("council");
    expect(council.room.floorPolicy).toBe("council");
    expect(council.room.councilStage).toBe("critique");
    expect(council.seededPosts).toHaveLength(2);
    expect(council.seededPosts[0]!.kind).toBe("finding");
    expect(council.seededPosts[0]!.content).toContain("FTS5 BM25");
    expect(council.seededPosts[0]!.content).toContain("Diff Summary");

    // Existing /api/v1/races/:id remains 100% intact
    const raceGet = await fetch(`${baseUrl}/api/v1/races/${createdRace.raceId}`, { headers });
    expect(raceGet.status).toBe(200);
  });

  it("7. ingestExternalRoomEvent projects _meta.nousCollab envelopes into SQLite idempotently and broadcasts /ws/ui collab_room_event", async () => {
    const { hub, baseUrl, headers, token, botAlpha } =
      await bootCollabHub("nous-collab-external-");
    const ui = await connectUiWs(baseUrl, token);
    const anchorSess = hub.orchestrator.createSession({
      botId: botAlpha.id,
      title: "External Swarm Host",
    });

    const roomId = "ext_swarm_42";
    const now = Date.now();
    const env1: CollabAcpWireEnvelope = {
      version: 1,
      roomId,
      event: {
        type: "member_upsert",
        member: {
          memberId: "ext_m1",
          roomId,
          handle: "planner",
          displayName: "External Planner",
          role: "coordinator",
          runtimeKind: "external_swarm",
          workspaceMode: "inherit",
          channels: ["main"],
          state: "working",
          lastReadSeq: 0,
          lastPostSeq: 0,
          lastActivityAt: now,
        },
        timestamp: now,
      },
    };
    hub.ingestExternalRoomEvent(anchorSess.id, env1);

    const env2: CollabAcpWireEnvelope = {
      version: 1,
      roomId,
      event: {
        type: "board_post",
        post: {
          seq: 1,
          roomId,
          channel: "main",
          authorId: "ext_m1",
          authorHandle: "planner",
          authorDisplayName: "External Planner",
          kind: "finding",
          mentions: [],
          revealed: true,
          content: "External swarm discovered 3 bottleneck queries.",
          createdAt: now + 10,
        },
        timestamp: now + 10,
      },
    };
    // Re-ingest twice to verify idempotency
    hub.ingestExternalRoomEvent(anchorSess.id, env2);
    hub.ingestExternalRoomEvent(anchorSess.id, env2);

    const detail = (await (
      await fetch(`${baseUrl}/api/v1/rooms/${roomId}`, { headers })
    ).json()) as {
      room: CollabRoomRecord;
      members: CollabMemberRecord[];
      posts: CollabBoardPost[];
    };
    expect(detail.room.id).toBe(roomId);
    expect(detail.room.kind).toBe("swarm");
    expect(detail.members).toHaveLength(1);
    expect(detail.posts).toHaveLength(1);
    expect(detail.posts[0]!.content).toContain("3 bottleneck queries");

    await waitForCondition(
      () =>
        ui.collabEvents.some(
          (e) => e.roomId === roomId && e.event.type === "board_post",
        ),
      3_000,
      "WS collab_room_event from external envelope",
    );
  });

  it("8. MCP ACL enforcement: rejects non-member sessions fail-closed (FORBIDDEN_ROOM_SCOPE), allows write-capable member tools without double-posting final text", async () => {
    const { hub, baseUrl, headers, submittedTurns, botAlpha, botBeta, completeTurn } =
      await bootCollabHub("nous-collab-mcp-acl-");

    // Create a room with @alpha (worktree_cow -> write-capable L1) and @owner (NO botBeta!)
    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "swarm",
        title: "ACL Test Room",
        floorPolicy: "directed",
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha Writer",
            role: "coordinator",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
            workspaceMode: "worktree_cow",
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: CollabRoomRecord };

    // Non-member session (botBeta is NOT in this room)
    const outsiderSess = hub.orchestrator.createSession({
      botId: botBeta.id,
      title: "Outsider Session",
    });

    const outsiderRead = await callMcpTool(baseUrl, hub, outsiderSess.id, "nous_room_read", {
      roomId: room.id,
    });
    expect(outsiderRead.isError).toBe(true);
    expect(outsiderRead.text).toContain("FORBIDDEN_ROOM_SCOPE");

    const outsiderPost = await callMcpTool(baseUrl, hub, outsiderSess.id, "nous_room_post", {
      roomId: room.id,
      content: "Unauthorized intrusion!",
    });
    expect(outsiderPost.isError).toBe(true);
    expect(outsiderPost.text).toContain("FORBIDDEN_ROOM_SCOPE");

    // Wake @alpha via owner post so alpha gets a worktree_cow (L1) room_lane session
    await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_owner",
        content: "@alpha update goal, add task, and post explicitly via MCP.",
      }),
    });
    await waitForCondition(() => submittedTurns.length === 1, 5_000, "alpha write-capable wake");
    const alphaTurn = submittedTurns[0]!;
    expect(alphaTurn.permissionLevel).toBe("L1");

    // Alpha calls nous_room_read -> OK
    const readRes = await callMcpTool(baseUrl, hub, alphaTurn.sessionId, "nous_room_read", {
      roomId: room.id,
    });
    expect(readRes.isError).toBe(false);

    // Alpha calls nous_room_goal_update -> OK
    const goalRes = await callMcpTool(baseUrl, hub, alphaTurn.sessionId, "nous_room_goal_update", {
      roomId: room.id,
      title: "Hardened Auth",
      objective: "Ship PKCE rotation",
      appendDecision: { summary: "Use SHA-256 code challenge" },
    });
    expect(goalRes.isError).toBe(false);

    // Alpha calls nous_room_task_upsert -> OK (and rejects cycle fail-closed)
    const taskRes = await callMcpTool(baseUrl, hub, alphaTurn.sessionId, "nous_room_task_upsert", {
      roomId: room.id,
      taskId: "t_auth",
      title: "Implement PKCE verifier",
      assigneeHandle: "alpha",
    });
    expect(taskRes.isError).toBe(false);

    const selfCycleRes = await callMcpTool(
      baseUrl,
      hub,
      alphaTurn.sessionId,
      "nous_room_task_upsert",
      {
        roomId: room.id,
        taskId: "t_auth",
        title: "Self-cycle",
        dependsOn: ["t_auth"],
      },
    );
    expect(selfCycleRes.isError).toBe(true);
    expect(selfCycleRes.text).toContain("cycle");

    // Alpha calls nous_room_post explicitly during the turn
    const mcpPostRes = await callMcpTool(baseUrl, hub, alphaTurn.sessionId, "nous_room_post", {
      roomId: room.id,
      kind: "finding",
      content: "EXPLICIT_MCP_POST_ONLY_ONCE",
    });
    expect(mcpPostRes.isError).toBe(false);

    // Now alpha's turn completes with finalText -> MUST NOT double-post to the Board!
    completeTurn(alphaTurn, "FINAL_TEXT_MUST_NOT_DOUBLE_POST");
    await new Promise((r) => setTimeout(r, 120));

    const posts = hub.orchestrator.listCollabRoomPosts(room.id);
    const alphaPosts = posts.filter((p) => p.authorHandle === "alpha");
    expect(alphaPosts).toHaveLength(1);
    expect(alphaPosts[0]!.content).toBe("EXPLICIT_MCP_POST_ONLY_ONCE");
  });

  it("9. open mode automated room_lane Commit Gate held re-wake with missed delta posts + pause/archive suppresses wakes", async () => {
    const { hub, baseUrl, headers, submittedTurns, botAlpha, botBeta, completeTurn } =
      await bootCollabHub("nous-collab-open-rewake-");

    const createRes = await fetch(`${baseUrl}/api/v1/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "group",
        title: "Concurrent Open Group",
        floorPolicy: "open",
        config: {
          maxBotTurnsSinceOwner: 6,
          spokenYieldMinMs: 0,
          spokenYieldMaxMs: 0,
        },
        members: [
          {
            memberId: "m_owner",
            handle: "owner",
            displayName: "Owner",
            role: "owner",
            runtimeKind: "owner",
          },
          {
            memberId: "m_alpha",
            handle: "alpha",
            displayName: "Alpha",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botAlpha.id,
          },
          {
            memberId: "m_beta",
            handle: "beta",
            displayName: "Beta",
            role: "specialist",
            runtimeKind: "nous_bot",
            botId: botBeta.id,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: CollabRoomRecord };

    // Owner post wakes BOTH alpha and beta concurrently (both see seq=1)
    await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        authorId: "m_owner",
        content: "Propose improvements for rate limiting.",
      }),
    });

    await waitForCondition(() => submittedTurns.length === 2, 5_000, "both open-mode bots woken");
    const [firstTurn, secondTurn] = submittedTurns;

    // First bot commits seq=2 with seenSeq=1 -> admitted!
    completeTurn(firstTurn!, "FIRST_BOT_RATE_LIMIT_IDEA: use token bucket per tenant.");
    await waitForCondition(
      () => hub.orchestrator.listCollabRoomPosts(room.id).length === 2,
      5_000,
      "first bot post committed as seq 2",
    );

    // Second bot finishes while still holding stale seenSeq=1 -> Commit Gate HOLDS & re-wakes with missed delta!
    completeTurn(secondTurn!, "SECOND_BOT_STALE_IDEA: add sliding window telemetry.");
    await waitForCondition(
      () =>
        submittedTurns.some(
          (t, i) =>
            i >= 2 &&
            t.sessionId === secondTurn!.sessionId &&
            t.userPrompt.includes("Commit Gate Held") &&
            t.userPrompt.includes("FIRST_BOT_RATE_LIMIT_IDEA"),
        ),
      5_000,
      "second bot re-woken with missed delta post",
    );

    // Pause room -> owner post does NOT wake bots; archive room -> further posts rejected
    const pauseRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/pause`, {
      method: "POST",
      headers,
    });
    expect(pauseRes.status).toBe(200);
    const turnsBeforePausedPost = submittedTurns.length;
    await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ authorId: "m_owner", content: "@alpha paused note" }),
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(submittedTurns.length).toBe(turnsBeforePausedPost);

    const archiveRes = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "Session complete" }),
    });
    expect(archiveRes.status).toBe(200);
    const postAfterArchive = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ authorId: "m_owner", content: "After archive" }),
    });
    expect(postAfterArchive.status).toBe(400);
  });
});
