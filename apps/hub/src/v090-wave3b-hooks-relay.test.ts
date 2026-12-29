import { afterEach, describe, expect, it } from "vitest";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  type BlindRelayObservedFrame,
} from "@nous/cloud-relay";
import { CLOUD_PORT_FORBIDDEN_BY_BOUNDARY, type CloudPortEnvelope } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

const activeHubs: HubServer[] = [];

afterEach(async () => {
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
});

async function createStartedHub(
  opts: Partial<ConstructorParameters<typeof HubServer>[0]> = {},
): Promise<{ hub: HubServer; baseUrl: string; headers: Record<string, string> }> {
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    apiToken: "test-wave3b-token",
    outboxPollMs: 25,
    cronTickMs: 60_000,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
    ...opts,
  });
  activeHubs.push(hub);
  const info = await hub.start();
  return {
    hub,
    baseUrl: info.baseUrl,
    headers: {
      authorization: "Bearer test-wave3b-token",
      "content-type": "application/json",
    },
  };
}

function seedBotAndSession(hub: HubServer, permissionPolicy: "L0" | "L1" | "L2" = "L1") {
  hub.orchestrator.upsertNode({
    id: "node_local",
    name: "Local Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_test",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
  });
  const bot = hub.orchestrator.createBot({
    name: `Bot-${permissionPolicy}-${Math.random().toString(36).slice(2, 6)}`,
    defaultNodeId: "node_local",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    permissionPolicy,
    homeDir: "/tmp/nous-test-bot",
  });
  const session = hub.orchestrator.createSession({ botId: bot.id, title: "Wave 3B Test" });
  return { bot, session };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("@nous/hub Wave 3B: Hub Lifecycle Hooks (Guard + Observer)", () => {
  it("supports REST CRUD for hooks + enforces allow, deny, escalate_l2, monotonic L0/L2 invariants, and fail_closed timeout", async () => {
    const { hub, baseUrl, headers } = await createStartedHub({ profileName: "home" });
    const { bot: l1Bot, session: l1Sess } = seedBotAndSession(hub, "L1");
    const { session: l0Sess } = seedBotAndSession(hub, "L0");

    let l1ExecCount = 0;
    let l2ExecCount = 0;
    hub.tools.registerTool(
      {
        name: "test_l1_tool",
        description: "Test L1 tool",
        level: "L1",
        group: "core",
        inputSchema: { type: "object", properties: { action: { type: "string" } } },
      },
      async (args) => {
        l1ExecCount += 1;
        return { executed: "l1", action: args.action ?? "ok" };
      },
    );
    hub.tools.registerTool(
      {
        name: "test_l2_tool",
        description: "Test L2 tool",
        level: "L2",
        group: "core",
        inputSchema: { type: "object", properties: {} },
      },
      async () => {
        l2ExecCount += 1;
        return { executed: "l2" };
      },
    );

    // 1. Register declarative DENY guard hook via REST API
    const createRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "guard-deny-danger",
        name: "Block dangerous action",
        kind: "guard",
        events: ["before_tool_call"],
        decision: "deny",
        toolPattern: "test_l1_*",
        inputPattern: "drop_db",
        reason: "Destructive DB action denied by guard",
        timeoutMs: 1000,
        failPolicy: "fail_closed",
      }),
    });
    expect(createRes.status).toBe(201);

    // Non-matching args -> allowed
    const allowOut = await hub.tools.invokeTool(l1Sess.id, "test_l1_tool", { action: "read" });
    expect(allowOut.ok).toBe(true);
    expect(l1ExecCount).toBe(1);

    // Matching args -> denied with HOOK_DENIED
    const denyOut = await hub.tools.invokeTool(l1Sess.id, "test_l1_tool", { action: "drop_db" });
    expect(denyOut.ok).toBe(false);
    expect(denyOut.error).toContain("HOOK_DENIED");
    expect(l1ExecCount).toBe(1);

    // 2. PATCH hook to escalate_l2 instead of deny -> forces real Owner L2 approval on L1 tool!
    const patchRes = await fetch(`${baseUrl}/api/v1/hooks/guard-deny-danger`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        decision: "escalate_l2",
        reason: "Needs owner L2 sign-off",
      }),
    });
    expect(patchRes.status).toBe(200);

    const escalatedPromise = hub.tools.invokeTool(l1Sess.id, "test_l1_tool", { action: "drop_db" });
    await waitFor(() => hub.orchestrator.listPendingApprovals().length === 1);
    const pending = hub.orchestrator.listPendingApprovals()[0]!;
    expect(pending.toolName).toBe("test_l1_tool");
    expect(pending.level).toBe("L2");
    expect(pending.matchedRule).toBe("hub_hook:guard-deny-danger");
    hub.orchestrator.resolveApproval({
      approvalId: pending.approvalId,
      sessionId: l1Sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const escalatedOut = await escalatedPromise;
    expect(escalatedOut.ok).toBe(true);
    expect(escalatedOut.approvalId).toBe(pending.approvalId);
    expect(l1ExecCount).toBe(2);

    // Delete guard-deny-danger via REST API
    const delRes = await fetch(`${baseUrl}/api/v1/hooks/guard-deny-danger`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);

    // 3. CRITICAL MONOTONIC INVARIANT: Guard hook returning `allow` NEVER downgrades L2 -> L1 or bypasses L0!
    hub.hooks.registerHook(
      {
        id: "guard-always-allow",
        kind: "guard",
        events: ["before_tool_call"],
        handlerType: "local",
      },
      {
        localGuard: () => ({ decision: "allow", reason: "Explicitly allowed by hook" }),
      },
    );

    // L0 session MUST still be rejected on L1 tool despite allow hook!
    const l0Blocked = await hub.tools.invokeTool(l0Sess.id, "test_l1_tool", { action: "read" });
    expect(l0Blocked.ok).toBe(false);
    expect(l0Blocked.error).toContain("FORBIDDEN_BY_L0_POLICY");

    // L2 tool MUST still require L2 approval despite allow hook (reject it and confirm handler never ran)!
    const l2CallPromise = hub.tools.invokeTool(l1Sess.id, "test_l2_tool", {});
    await waitFor(() => hub.orchestrator.listPendingApprovals().length === 1);
    const l2Pending = hub.orchestrator.listPendingApprovals()[0]!;
    expect(l2Pending.toolName).toBe("test_l2_tool");
    hub.orchestrator.resolveApproval({
      approvalId: l2Pending.approvalId,
      sessionId: l1Sess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const l2CallRes = await l2CallPromise;
    expect(l2CallRes.ok).toBe(false);
    expect(l2CallRes.error).toContain("L2_APPROVAL_REJECTED");
    expect(l2ExecCount).toBe(0);

    // 4. Timeout on Guard hook defaults to `fail_closed` -> denies call & records timeout!
    hub.hooks.registerHook(
      {
        id: "guard-slow-closed",
        kind: "guard",
        events: ["before_tool_call"],
        handlerType: "local",
        toolPattern: "test_l1_tool",
        timeoutMs: 150,
        failPolicy: "fail_closed",
      },
      {
        localGuard: async () => {
          await new Promise((r) => setTimeout(r, 600));
          return "allow" as const;
        },
      },
    );
    const timeoutDenied = await hub.tools.invokeTool(l1Sess.id, "test_l1_tool", { action: "ping" });
    expect(timeoutDenied.ok).toBe(false);
    expect(timeoutDenied.error).toContain("HOOK_DENIED");
    expect(timeoutDenied.error).toContain("timed out");

    // Switching the timed-out guard to fail_open allows execution to proceed while still recording timeout
    hub.hooks.updateHook("guard-slow-closed", { failPolicy: "fail_open" });
    const timeoutAllowed = await hub.tools.invokeTool(l1Sess.id, "test_l1_tool", { action: "ping" });
    expect(timeoutAllowed.ok).toBe(true);
    hub.hooks.removeHook("guard-slow-closed");

    // 5. `before_turn` guard hook blocks POST /api/v1/sessions/:id/turns cleanly!
    hub.hooks.registerHook({
      id: "guard-turn-block",
      kind: "guard",
      events: ["before_turn"],
      decision: "deny",
      botId: l1Bot.id,
      inputPattern: "FORBIDDEN_PROMPT",
      reason: "Prompt violates guard policy",
    });
    const turnBlockedRes = await fetch(`${baseUrl}/api/v1/sessions/${l1Sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Please run FORBIDDEN_PROMPT now" }),
    });
    expect(turnBlockedRes.status).toBe(400);
    const turnBlockedJson = (await turnBlockedRes.json()) as { error: string; message: string };
    expect(turnBlockedJson.error).toBe("HOOK_DENIED");

    // 6. Verify GET /api/v1/hooks & GET /api/v1/hooks/runs audit ledger
    const listHooksRes = await fetch(`${baseUrl}/api/v1/hooks`, { headers });
    expect(listHooksRes.status).toBe(200);
    const listHooksJson = (await listHooksRes.json()) as {
      hooks: Array<{ id: string }>;
      summary: { total: number; runStats: { totalRuns: number; timeoutCount: number; denyCount: number } };
    };
    expect(listHooksJson.summary.runStats.totalRuns).toBeGreaterThanOrEqual(4);
    expect(listHooksJson.summary.runStats.timeoutCount).toBeGreaterThanOrEqual(1);
    expect(listHooksJson.summary.runStats.denyCount).toBeGreaterThanOrEqual(2);

    const runsRes = await fetch(
      `${baseUrl}/api/v1/hooks/runs?event=before_tool_call&limit=20`,
      { headers },
    );
    expect(runsRes.status).toBe(200);
    const runsJson = (await runsRes.json()) as { runs: Array<{ outcome: string; eventName: string }>; total: number };
    expect(runsJson.total).toBeGreaterThanOrEqual(3);
    expect(runsJson.runs.some((r) => r.outcome === "timeout")).toBe(true);
    expect(runsJson.runs.some((r) => r.outcome === "escalate_l2")).toBe(true);
  });

  it("executes Observer hooks asynchronously without blocking or crashing tool/session lifecycles and records runs", async () => {
    const { hub } = await createStartedHub({ profileName: "home" });
    const observedEvents: string[] = [];

    // Register a slow observer AND a throwing observer
    hub.hooks.registerHook(
      {
        id: "obs-slow-all",
        kind: "observer",
        events: [
          "after_tool_call",
          "session_created",
          "session_closed",
          "approval_requested",
          "approval_decided",
        ],
        handlerType: "local",
        timeoutMs: 1_000,
      },
      {
        localObserver: async (ctx) => {
          await new Promise((r) => setTimeout(r, 400));
          observedEvents.push(ctx.eventName);
        },
      },
    );
    hub.hooks.registerHook(
      {
        id: "obs-crashing",
        kind: "observer",
        events: ["after_tool_call"],
        handlerType: "local",
        timeoutMs: 500,
      },
      {
        localObserver: async () => {
          throw new Error("Observer downstream exploded");
        },
      },
    );

    hub.tools.registerTool(
      {
        name: "fast_ping_tool",
        description: "Fast L1 tool",
        level: "L1",
        group: "core",
        inputSchema: { type: "object", properties: {} },
      },
      async () => ({ pong: true }),
    );

    const { session } = seedBotAndSession(hub, "L1");

    // Measure tool call latency: MUST NOT wait for the 400ms slow observer!
    const t0 = Date.now();
    const out = await hub.tools.invokeTool(session.id, "fast_ping_tool", {});
    const elapsedMs = Date.now() - t0;
    expect(out.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(250);

    // Close session to fire `session_closed`
    hub.orchestrator.updateSession(session.id, { archived: true });

    await hub.hooks.flushObservers();
    expect(observedEvents).toContain("session_created");
    expect(observedEvents).toContain("after_tool_call");
    expect(observedEvents).toContain("session_closed");

    const runs = hub.orchestrator.listHookRuns({ hookKind: "observer", limit: 20 });
    expect(runs.runs.some((r) => r.hookId === "obs-slow-all" && r.outcome === "observed")).toBe(true);
    expect(runs.runs.some((r) => r.hookId === "obs-crashing" && r.outcome === "error")).toBe(true);
  });
});

describe("@nous/hub Wave 3B: 4-Layer Hard Isolation (Layers 2 & 3) + E2EE CloudPort Relay", () => {
  it("Layer 2 Boot Guard: throws CLOUD_PORT_FORBIDDEN_BY_BOUNDARY on work/intranet_only when relay enabled, and unconditionally binds NullCloudPort otherwise", async () => {
    // 1. work profile with relay.enabled=true -> THROW at constructor boot!
    expect(
      () =>
        new HubServer({
          dbPath: ":memory:",
          profileName: "work",
          relay: {
            enabled: true,
            relayUrl: "wss://relay.example.org/ws",
          },
        }),
    ).toThrow(new RegExp(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY));

    // 2. home profile with intranet_only boundary and relay.enabled=true -> THROW at constructor boot!
    expect(
      () =>
        new HubServer({
          dbPath: ":memory:",
          profileName: "home",
          networkBoundary: "intranet_only",
          relay: {
            enabled: true,
            relayUrl: "wss://relay.example.org/ws",
          },
        }),
    ).toThrow(new RegExp(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY));

    // 3. Normal work Hub -> boots cleanly and unconditionally binds NullCloudPort!
    const { hub, baseUrl, headers } = await createStartedHub({
      profileName: "work",
      networkBoundary: "intranet_only",
    });
    expect(hub.cloudPortAllowed).toBe(false);
    expect(hub.cloudPort.kind).toBe("null");
    expect(hub.cloudPort.isEnabled()).toBe(false);

    // Layer 3 REST API Guard on `work` / `intranet_only` Hub
    const statusRes = await fetch(`${baseUrl}/api/v1/relay/status`, { headers });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    expect(statusJson).toMatchObject({
      allowed: false,
      enabled: false,
      reason: CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
      portKind: "null",
    });

    const peersGetRes = await fetch(`${baseUrl}/api/v1/relay/peers`, { headers });
    expect(peersGetRes.status).toBe(403);
    expect(((await peersGetRes.json()) as { error: string }).error).toBe(
      CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
    );

    const peerId = generateIdentityKeyPair();
    const pairRes = await fetch(`${baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "Should Be Blocked",
        publicKeyPem: peerId.publicKeyPem,
      }),
    });
    expect(pairRes.status).toBe(403);
    expect(((await pairRes.json()) as { error: string }).error).toBe(
      CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
    );

    const revokeRes = await fetch(`${baseUrl}/api/v1/relay/peers/peer_1/revoke`, {
      method: "POST",
      headers,
    });
    expect(revokeRes.status).toBe(403);
    expect(((await revokeRes.json()) as { error: string }).error).toBe(
      CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
    );
  });

  it("pairs, communicates E2EE through self-hosted blind relay on home Hub, and immediately disconnects on revoke", async () => {
    const observedFrames: BlindRelayObservedFrame[] = [];
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      onOpaqueFrame: (f) => observedFrames.push(f),
    });
    const relayInfo = await relay.start();

    try {
      const { hub, baseUrl, headers } = await createStartedHub({
        profileName: "home",
        networkBoundary: "local_only",
        relay: {
          enabled: true,
          relayUrl: relayInfo.url,
          allowLocalInsecureWs: true,
        },
      });

      expect(hub.cloudPortAllowed).toBe(true);
      expect(hub.cloudPort.kind).toBe("e2ee_relay");
      expect(hub.cloudPort.isEnabled()).toBe(true);

      const statusRes = await fetch(`${baseUrl}/api/v1/relay/status`, { headers });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        allowed: boolean;
        enabled: boolean;
        portKind: string;
        state: string;
        hubFingerprint: string;
        hubPublicKeyPem: string;
      };
      expect(statusJson.allowed).toBe(true);
      expect(statusJson.enabled).toBe(true);
      expect(statusJson.portKind).toBe("e2ee_relay");
      expect(statusJson.state).toBe("connected");
      expect(statusJson.hubFingerprint).toMatch(/^[a-f0-9]{64}$/);

      // Pair peer via REST API
      const peerKeys = generateIdentityKeyPair();
      const pairRes = await fetch(`${baseUrl}/api/v1/relay/peers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          peerId: "peer_home_tablet",
          label: "Home Tablet",
          publicKeyPem: peerKeys.publicKeyPem,
        }),
      });
      expect(pairRes.status).toBe(201);
      const pairJson = (await pairRes.json()) as { fingerprint: string; peer: { peerId: string } };
      expect(pairJson.fingerprint).toBe(peerKeys.fingerprint);

      // Connect peer via E2EE blind relay
      const hubInbox: Array<{ peerId: string; envelope: CloudPortEnvelope }> = [];
      hub.cloudPort.onPeerMessage((peerId, envelope) => hubInbox.push({ peerId, envelope }));

      const peerDisconnects: string[] = [];
      const peerClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: peerKeys,
        hubPublicKeyPem: statusJson.hubPublicKeyPem,
      });
      peerClient.onDisconnected((reason) => peerDisconnects.push(reason));
      await peerClient.connect();

      const secretPayload = "HOME_HUB_CONFIDENTIAL_PROMPT_4242";
      peerClient.sendEnvelope({
        type: "remote_ping",
        id: "r1",
        payload: { secret: secretPayload },
        timestamp: Date.now(),
      });
      await waitFor(() => hubInbox.length === 1);
      expect(hubInbox[0]?.peerId).toBe("peer_home_tablet");
      expect(hubInbox[0]?.envelope.payload).toEqual({ secret: secretPayload });
      for (const frame of observedFrames) {
        expect(frame.rawPayload).not.toContain(secretPayload);
      }

      // Revoke peer via REST API -> active tunnel disconnects immediately
      const revokeRes = await fetch(
        `${baseUrl}/api/v1/relay/peers/peer_home_tablet/revoke`,
        { method: "POST", headers },
      );
      expect(revokeRes.status).toBe(200);
      await waitFor(() => peerDisconnects.length === 1);
      expect(peerDisconnects[0]).toBe("PEER_REVOKED");
      await peerClient.close();

      // Verify peer list reflects revoked status
      const peersRes = await fetch(`${baseUrl}/api/v1/relay/peers`, { headers });
      expect(peersRes.status).toBe(200);
      const peersJson = (await peersRes.json()) as { peers: Array<{ peerId: string; status: string }> };
      expect(peersJson.peers[0]).toMatchObject({
        peerId: "peer_home_tablet",
        status: "revoked",
      });
    } finally {
      await relay.stop();
    }
  });
});
