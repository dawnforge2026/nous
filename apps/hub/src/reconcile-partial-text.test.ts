import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, HubServer, signChallenge } from "./index.js";

const cleanupHubs: HubServer[] = [];
const cleanupSockets: WebSocket[] = [];
const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function connectMockNode(opts: {
  wsUrl: string;
  nodeId: string;
  allowedRoots: string[];
  keys: ReturnType<typeof generateEd25519KeyPair>;
  activeRuns?: Array<{ sessionId: string; runId: string; generation: number }>;
  onTurn?: (params: Record<string, unknown>) => void;
}): Promise<{
  ws: WebSocket;
  sendSessionEvent: (params: {
    sessionId: string;
    runId: string;
    generation: number;
    seq: number;
    event: Record<string, unknown>;
  }) => void;
  close: () => Promise<void>;
}> {
  const ws = new WebSocket(opts.wsUrl);
  cleanupSockets.push(ws);

  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("Mock node handshake timeout")), 5_000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf-8")) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (frame.method === "node.challenge" && frame.params?.nonce) {
        const sig = signChallenge(String(frame.params.nonce), opts.nodeId, opts.keys.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg_1",
            priority: "control",
            method: "node.register",
            params: {
              nodeId: opts.nodeId,
              name: opts.nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: opts.keys.publicKeyPem,
              challengeSignature: sig,
              allowedRoots: opts.allowedRoots,
              agentVersion: "0.9.0",
              capabilities: {
                acpProviders: ["codex-acp"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "none",
              },
              activeRuns: opts.activeRuns ?? [],
            },
          }),
        );
        return;
      }
      if (frame.id === "reg_1") {
        clearTimeout(timer);
        if (frame.error) {
          rejectReady(new Error(frame.error.message ?? "node.register rejected"));
        } else {
          resolveReady();
        }
        return;
      }
      if (frame.method && frame.id !== undefined) {
        if (frame.method === "session.run_turn") {
          opts.onTurn?.(frame.params ?? {});
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));
      }
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });
  });

  return {
    ws,
    sendSessionEvent: (params) => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "stream",
          method: "session.event",
          params,
        }),
      );
    },
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

afterEach(async () => {
  for (const ws of cleanupSockets.splice(0)) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  for (const hub of cleanupHubs.splice(0)) {
    await hub.stop().catch(() => undefined);
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Hub reconnect reconcile partialText preservation & live snapshot cleanup", () => {
  it("rescues streamed text_delta with secret redaction into durable job_state(interrupted_unknown) and clears live snapshots", async () => {
    const dir = makeTempDir("nous-hub-reconcile-partial-");
    const keys = generateEd25519KeyPair();
    const hub = new HubServer({
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      defaultCwd: dir,
      outboxPollMs: 30,
    });
    cleanupHubs.push(hub);
    await hub.start();

    const receivedTurns: Array<Record<string, unknown>> = [];
    const node1 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-partial-1",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => receivedTurns.push(p),
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-partial",
      name: "PartialBot",
      defaultNodeId: "node-partial-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Reconnect Partial Rescue E2E",
    });

    // 1. Submit turn
    const turnRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "Investigate cluster logs", cwd: dir }),
    });
    expect(turnRes.status).toBe(202);
    const turnReceipt = (await turnRes.json()) as { runId: string; generation: number };
    await waitFor(() => receivedTurns.length === 1);

    // 2. Stream thinking_delta + text_delta chunks (including a dynamically assembled synthetic secret)
    const syntheticSecret = ["ghp", "Z9Y8X7W6V5U4T3S2R1Q0P9O8N7M6L5K4J3I2"].join("_");
    node1.sendSessionEvent({
      sessionId: session.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      seq: 1,
      event: { type: "thinking_delta", text: "Checking cluster metrics before responding..." },
    });
    node1.sendSessionEvent({
      sessionId: session.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      seq: 2,
      event: { type: "text_delta", text: "## Live Progress\n\nChecked node-1 and found token " },
    });
    node1.sendSessionEvent({
      sessionId: session.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      seq: 3,
      event: { type: "text_delta", text: `${syntheticSecret} in staging config.` },
    });

    // Confirm Hub buffered liveText and liveThinking before disconnect
    const fetchEvents = async () => {
      const res = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/events`, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        liveText?: string | null;
        liveThinking?: string | null;
        events: Array<{ kind: string; payload: Record<string, unknown> }>;
      };
    };

    let preDropPayload: { liveText?: string | null; liveThinking?: string | null } = {};
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      preDropPayload = await fetchEvents();
      if (
        typeof preDropPayload.liveText === "string" &&
        preDropPayload.liveText.includes("staging config.") &&
        typeof preDropPayload.liveThinking === "string" &&
        preDropPayload.liveThinking.includes("Checking cluster metrics")
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(preDropPayload.liveText).toContain("Live Progress");
    expect(preDropPayload.liveThinking).toContain("Checking cluster metrics");

    // 3. Abruptly drop node WS (no done / no error) and reconnect with activeRuns: []
    await node1.close();
    const node2 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-partial-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
      onTurn: (p) => receivedTurns.push(p),
    });

    // 4. Verify durable job_state(interrupted_unknown) rescued redacted partialText
    //    AND cleared both liveTextSnapshots and liveThinkingSnapshots
    await waitFor(
      () => hub.orchestrator.getSession(session.id)?.status === "interrupted_unknown",
    );

    const postReconcile = await fetchEvents();
    const jobStateEvt = postReconcile.events.find((e) => e.kind === "job_state");
    expect(jobStateEvt).toBeDefined();
    expect(jobStateEvt!.payload.state).toBe("interrupted_unknown");
    expect(jobStateEvt!.payload.reason).toBe("node_reconcile_missing");
    expect(jobStateEvt!.payload.message).toBe(
      "Node reconnected without active run; retired without blind replay",
    );
    expect(typeof jobStateEvt!.payload.partialText).toBe("string");
    const rescued = String(jobStateEvt!.payload.partialText);
    expect(rescued).toContain("## Live Progress");
    expect(rescued).toContain("in staging config.");
    expect(rescued).not.toContain(syntheticSecret);

    // Live snapshots MUST be cleared so stale buffers never leak or duplicate
    expect(postReconcile.liveText ?? "").toBe("");
    expect(postReconcile.liveThinking ?? "").toBe("");

    // Confirm no blind replay happened on node2
    expect(receivedTurns).toHaveLength(1);

    // 5. Start a new turn (higher generation) and drop BEFORE streaming any text ->
    //    must NOT inherit turn 1's partial text!
    const turn2Res = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "Second turn with no output before drop", cwd: dir }),
    });
    expect(turn2Res.status).toBe(202);
    await waitFor(() => receivedTurns.length === 2);

    await node2.close();
    const node3 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-partial-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
    });

    await waitFor(() => {
      const evts = hub.orchestrator
        .listSessionEvents(session.id, 50)
        .filter((e) => e.kind === "job_state");
      return evts.length >= 2;
    });
    const jobStateEvts = hub.orchestrator
      .listSessionEvents(session.id, 50)
      .filter((e) => e.kind === "job_state");
    expect(jobStateEvts).toHaveLength(2);
    expect((jobStateEvts[1]!.payload as Record<string, unknown>).partialText).toBeUndefined();
    await node3.close();
  });
});
