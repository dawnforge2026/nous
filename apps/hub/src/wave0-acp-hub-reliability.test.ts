import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  SessionSourceSchema,
  SUBMIT_TURN_DISPLAY_PREVIEW_MAX_CHARS,
  SUBMIT_TURN_EPHEMERAL_CONTEXT_MAX_CHARS,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import { normalizeChannelSessionSource } from "./services/outbox-and-events.js";

const HOST_PLATFORM: "darwin" | "win32" | "linux" =
  process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";

async function waitFor<T>(
  predicate: () => T | null | undefined | false,
  timeoutMs = 5_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("Wave 0: Hub ephemeralContext, displayPreview, titleLocked & channel owner source", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue teardown
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function setupHubWithMockNode(
    onRunTurn: (
      params: Record<string, unknown>,
      helpers: { emitTurnDone: (sessionId: string, runId: string, generation: number, nativeSessionRef?: string) => void },
    ) => unknown | Promise<unknown>,
  ) {
    const dir = makeDir("nous-wave0-hub");
    const apiToken = "test-wave0-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 15,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
      nonOwnerMode: "read_only_l0",
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    const keyPair = generateEd25519KeyPair();
    const ws = new WebSocket(started.wsNodeUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    const emitTurnDone = (
      sessionId: string,
      runId: string,
      generation: number,
      nativeSessionRef = "native_ref_wave0",
    ) => {
      setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session.event",
            params: {
              sessionId,
              runId,
              generation,
              seq: 1,
              event: {
                type: "done",
                finalText: "Turn done",
                nativeSessionRef,
                stopReason: "end_turn",
              },
            },
          }),
        );
      }, 10);
    };

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5_000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, "node-wave0-1", keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-node-wave0-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-wave0-1",
                name: "node-wave0-1",
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: [dir],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-node-wave0-1" && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.id && msg.method === "session.run_turn") {
          try {
            const result = await onRunTurn(msg.params ?? {}, { emitTurnDone });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: result ?? { accepted: true } }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const bot = hub.orchestrator.createBot({
      id: "bot_wave0",
      name: "Wave0Bot",
      defaultNodeId: "node-wave0-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    return {
      dir,
      hub,
      bot,
      baseUrl: started.baseUrl,
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
    };
  }

  it("forwards & merges ephemeralContext with Hub JIT recall + sidechat context on Turn 1 and Turn 2+, applies displayPreview, and enforces bounds", async () => {
    const dispatchedTurns: Array<Record<string, unknown>> = [];
    const { hub, bot, baseUrl, headers } = await setupHubWithMockNode((params, { emitTurnDone }) => {
      dispatchedTurns.push(params);
      emitTurnDone(String(params.sessionId), String(params.runId), Number(params.generation));
      return { accepted: true };
    });

    // Seed a global memory card so Hub JIT recall fires on matching prompts
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "pitfall",
      key: "k8s-rollout-canary",
      summary: "Always verify canary pod readiness probes before shifting 100% traffic.",
      content: "Check readiness probes and rollback timeout on canary deployments.",
      triggers: { keywords: ["canary", "rollout"] },
    });

    const createRes = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ botId: bot.id }),
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    // Validation bounds check
    const tooLongEph = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "hello",
        ephemeralContext: "x".repeat(SUBMIT_TURN_EPHEMERAL_CONTEXT_MAX_CHARS + 1),
      }),
    });
    expect(tooLongEph.status).toBe(400);

    const tooLongPreview = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "hello",
        displayPreview: "y".repeat(SUBMIT_TURN_DISPLAY_PREVIEW_MAX_CHARS + 1),
      }),
    });
    expect(tooLongPreview.status).toBe(400);

    // Turn 1: caller supplies BOTH ephemeralContext and displayPreview alongside JIT-recallable prompt
    const t1Res = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "w0-turn-1" },
      body: JSON.stringify({
        userPrompt: "Please inspect our canary rollout status in cluster eu-west-1 with full verbose payload details.",
        ephemeralContext: "<channel_context sender=\"alice\" reply_to=\"msg_101\"/>",
        displayPreview: "Inspect canary rollout in eu-west-1",
      }),
    });
    expect(t1Res.status).toBe(202);

    await waitFor(() => dispatchedTurns.length >= 1, 5_000, "turn 1 dispatch");
    await waitFor(() => hub.orchestrator.getSession(session.id)?.status === "idle", 5_000, "turn 1 idle");

    const turn1Rpc = dispatchedTurns[0]!;
    const turn1Eph = String(turn1Rpc.ephemeralContext ?? "");
    // Merged cleanly: BOTH Hub JIT recall AND caller ephemeralContext are present!
    expect(turn1Eph).toContain("<turn_recall>");
    expect(turn1Eph).toContain("k8s-rollout-canary");
    expect(turn1Eph).toContain('<channel_context sender="alice" reply_to="msg_101"/>');
    // systemPrompt MUST NOT be polluted by caller ephemeralContext
    expect(String(turn1Rpc.systemPrompt ?? "")).not.toContain("reply_to=\"msg_101\"");

    // Verify displayPreview populated firstUserPreview & lastMessagePreview while user_msg kept full text
    const sessAfterT1 = hub.orchestrator.getSession(session.id)!;
    expect(sessAfterT1.firstUserPreview).toBe("Inspect canary rollout in eu-west-1");
    expect(sessAfterT1.lastMessagePreview).toBe("Turn done"); // overwritten after assistant_final
    const eventsAfterT1 = hub.orchestrator.listSessionEvents(session.id, 50);
    const userMsg1 = eventsAfterT1.find((e) => e.kind === "user_msg");
    expect((userMsg1?.payload as { text: string }).text).toBe(
      "Please inspect our canary rollout status in cluster eu-west-1 with full verbose payload details.",
    );
    expect(JSON.stringify(userMsg1?.payload)).not.toContain("reply_to=\"msg_101\"");

    // Turn 2: warm resume with different ephemeralContext & displayPreview (firstUserPreview stays Turn 1!)
    const t2Res = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "w0-turn-2" },
      body: JSON.stringify({
        userPrompt: "Now promote the canary rollout to 50% traffic.",
        ephemeralContext: "<channel_context sender=\"alice\" reply_to=\"msg_202\"/>",
        displayPreview: "Promote canary to 50%",
      }),
    });
    expect(t2Res.status).toBe(202);

    // Check immediately while turn 2 is running (before assistant_final replaces lastMessagePreview)
    const sessDuringOrAfterT2 = hub.orchestrator.getSession(session.id)!;
    expect(sessDuringOrAfterT2.firstUserPreview).toBe("Inspect canary rollout in eu-west-1");

    await waitFor(() => dispatchedTurns.length >= 2, 5_000, "turn 2 dispatch");
    await waitFor(() => hub.orchestrator.getSession(session.id)?.status === "idle", 5_000, "turn 2 idle");

    const turn2Rpc = dispatchedTurns[1]!;
    expect(turn2Rpc.nativeSessionRef).toBe("native_ref_wave0");
    expect(String(turn2Rpc.ephemeralContext ?? "")).toContain(
      '<channel_context sender="alice" reply_to="msg_202"/>',
    );
    expect(String(turn2Rpc.ephemeralContext ?? "")).not.toContain("msg_101");

    // Sidechat merge check: caller ephemeralContext MUST merge with <parent_session>, NEVER be overwritten!
    const scCreateRes = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/sidechats`, {
      method: "POST",
      headers,
      body: JSON.stringify({ firstQuestion: "Side question" }),
    });
    expect(scCreateRes.status).toBe(201);
    const { sidechat } = (await scCreateRes.json()) as { sidechat: { id: string } };

    const scTurnRes = await fetch(`${baseUrl}/api/v1/sessions/${sidechat.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "w0-sidechat-1" },
      body: JSON.stringify({
        userPrompt: "Explain the canary rollout steps.",
        ephemeralContext: "<caller_sidechat_hint note=\"keep-short\"/>",
      }),
    });
    expect(scTurnRes.status).toBe(202);
    await waitFor(() => dispatchedTurns.length >= 3, 5_000, "sidechat turn dispatch");
    const scRpc = dispatchedTurns[2]!;
    const scEph = String(scRpc.ephemeralContext ?? "");
    expect(scEph).toContain("<parent_session");
    expect(scEph).toContain('<caller_sidechat_hint note="keep-short"/>');
  });

  it("supports titleLocked: false on POST /api/v1/sessions for evolvable provisional titles and locks after manual PATCH", async () => {
    const { hub, bot, baseUrl, headers } = await setupHubWithMockNode((params, { emitTurnDone }) => {
      emitTurnDone(String(params.sessionId), String(params.runId), Number(params.generation));
      return { accepted: true };
    });

    // 1. Create session with provisional non-casual title AND titleLocked: false
    const createUnlocked = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: bot.id,
        title: "IM Thread Provisional Title",
        titleLocked: false,
        source: "channel:feishu",
      }),
    });
    expect(createUnlocked.status).toBe(201);
    const { session: sUnlocked } = (await createUnlocked.json()) as {
      session: { id: string; title: string | null; source: string | null };
    };
    expect(sUnlocked.title).toBe("IM Thread Provisional Title");
    expect(sUnlocked.source).toBe("channel:feishu");
    expect(hub.orchestrator.isSessionTitleManuallyLocked(sUnlocked.id)).toBe(false);

    // 2. Plan update auto-evolves the provisional title
    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "w0-title-t1",
      sessionId: sUnlocked.id,
      userPrompt: "Let's investigate auth timeout",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sUnlocked.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        markdown: "# Fix OAuth Token Refresh Race\n- Inspect token cache\n- Add mutex",
        entries: [
          { content: "Inspect token cache", status: "in_progress", priority: "high" },
          { content: "Add refresh mutex", status: "pending", priority: "medium" },
        ],
      },
    });
    expect(hub.orchestrator.getSession(sUnlocked.id)?.title).toBe("Fix OAuth Token Refresh Race");

    // 3. Explicit manual PATCH rename locks the title against subsequent auto-evolution
    const patchRes = await fetch(`${baseUrl}/api/v1/sessions/${sUnlocked.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "Pinned By Owner" }),
    });
    expect(patchRes.status).toBe(200);
    expect(hub.orchestrator.isSessionTitleManuallyLocked(sUnlocked.id)).toBe(true);

    const batchRes = hub.orchestrator.maybeAutoEvolveTitleForDelegationBatch(sUnlocked.id, [
      "Should NOT overwrite pinned title",
    ]);
    expect(batchRes.updated).toBe(false);
    expect(hub.orchestrator.getSession(sUnlocked.id)?.title).toBe("Pinned By Owner");

    // 4. Omitting titleLocked preserves legacy locked-title semantics for pre-set non-casual titles
    const createLegacy = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: bot.id,
        title: "Explicit Custom Session Title",
      }),
    });
    expect(createLegacy.status).toBe(201);
    const { session: sLegacy } = (await createLegacy.json()) as { session: { id: string } };
    expect(hub.orchestrator.isSessionTitleManuallyLocked(sLegacy.id)).toBe(true);
  });

  it("sets non-null SessionSourceSchema-compliant source for owner and guest channel sessions in createChannelGatewayHost", async () => {
    const { hub } = await setupHubWithMockNode((params, { emitTurnDone }) => {
      emitTurnDone(String(params.sessionId), String(params.runId), Number(params.generation));
      return { accepted: true };
    });

    // Unit check on normalization & 32-char SessionSourceSchema ceiling
    const ownerNormal = normalizeChannelSessionSource("feishu", { isOwner: true });
    const guestNormal = normalizeChannelSessionSource("feishu", { isOwner: false });
    const ownerLong = normalizeChannelSessionSource("very-long-enterprise-webhook-channel-identifier-999", {
      isOwner: true,
    });
    const guestLong = normalizeChannelSessionSource("very-long-enterprise-webhook-channel-identifier-999", {
      isOwner: false,
    });
    expect(ownerNormal).toBe("channel:feishu");
    expect(guestNormal).toBe("channel:feishu:guest");
    expect(SessionSourceSchema.safeParse(ownerNormal).success).toBe(true);
    expect(SessionSourceSchema.safeParse(guestNormal).success).toBe(true);
    expect(SessionSourceSchema.safeParse(ownerLong).success).toBe(true);
    expect(SessionSourceSchema.safeParse(guestLong).success).toBe(true);
    expect(ownerLong.length).toBeLessThanOrEqual(32);
    expect(guestLong.length).toBeLessThanOrEqual(32);
    expect(guestLong.endsWith(":guest")).toBe(true);

    // Real ChannelGateway inbound envelope check for owner vs guest
    const ownerRes = await hub.channels.handleInbound({
      channelId: "feishu",
      idempotencyKey: "evt_owner_1",
      conversationKey: "chat_owner_1",
      sender: { id: "ou_owner_1", name: "Owner", isOwner: true },
      text: "Check today's deployment",
      attachments: [],
      timestamp: Date.now(),
    });
    expect(ownerRes.sessionId).toBeTruthy();
    const ownerSess = hub.orchestrator.getSession(ownerRes.sessionId!)!;
    expect(ownerSess.source).toBe("channel:feishu");
    expect(ownerSess.ownerLockedReadonly).toBe(false);
    expect(SessionSourceSchema.safeParse(ownerSess.source).success).toBe(true);

    const guestRes = await hub.channels.handleInbound({
      channelId: "feishu",
      idempotencyKey: "evt_guest_1",
      conversationKey: "chat_guest_1",
      sender: { id: "ou_guest_1", name: "Guest", isOwner: false },
      text: "What is the status?",
      attachments: [],
      timestamp: Date.now(),
    });
    expect(guestRes.sessionId).toBeTruthy();
    const guestSess = hub.orchestrator.getSession(guestRes.sessionId!)!;
    expect(guestSess.source).toBe("channel:feishu:guest");
    expect(guestSess.ownerLockedReadonly).toBe(true);
    expect(guestSess.permissionMode).toBe("read_only");
    expect(SessionSourceSchema.safeParse(guestSess.source).success).toBe(true);
  });
});
