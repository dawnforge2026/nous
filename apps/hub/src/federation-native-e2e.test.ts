import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { extractFirstSafePullRequestUrl, HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface RunTurnInvocation {
  sessionId: string;
  runId: string;
  generation: number;
  userPrompt: string;
  cwd: string;
}

async function waitForCondition(
  predicate: () => boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const intervalMs = opts.intervalMs ?? 20;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for condition: ${opts.label ?? "predicate"}`);
}

describe("@nous/hub: Native Cross-Hub Federation Delegation, Outbound DLP Gate & Durable Outbox Callbacks (Two-Hub E2E)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function connectMockAcpNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRunTurn?: (
      turn: RunTurnInvocation,
      pushEvent: (event: CanonicalTurnEvent) => void,
    ) => void | Promise<void>;
  }): Promise<{
    ws: WebSocket;
    runTurns: RunTurnInvocation[];
    pushTurnEvent: (turn: Pick<RunTurnInvocation, "sessionId" | "runId" | "generation">, event: CanonicalTurnEvent) => void;
    close: () => Promise<void>;
  }> {
    const keyPair = generateEd25519KeyPair();
    const runTurns: RunTurnInvocation[] = [];
    const seqByRun = new Map<string, number>();
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    const pushTurnEvent = (
      turn: Pick<RunTurnInvocation, "sessionId" | "runId" | "generation">,
      event: CanonicalTurnEvent,
    ) => {
      const seq = (seqByRun.get(turn.runId) ?? 0) + 1;
      seqByRun.set(turn.runId, seq);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "normal",
          method: "session.event",
          params: {
            sessionId: turn.sessionId,
            runId: turn.runId,
            generation: turn.generation,
            seq,
            event,
          },
        }),
      );
    };

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)),
        5_000,
      );
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id !== undefined) {
          const params = msg.params ?? {};
          if (msg.method === "session.run_turn") {
            const turn: RunTurnInvocation = {
              sessionId: String(params.sessionId ?? ""),
              runId: String(params.runId ?? ""),
              generation: Number(params.generation ?? 1),
              userPrompt: String(params.userPrompt ?? ""),
              cwd: String(params.cwd ?? ""),
            };
            runTurns.push(turn);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } }));
            if (opts.onRunTurn) {
              void Promise.resolve(
                opts.onRunTurn(turn, (evt) => pushTurnEvent(turn, evt)),
              );
            }
            return;
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.on("error", reject);
    });

    const close = () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        ws.close();
      });

    return { ws, runTurns, pushTurnEvent, close };
  }

  async function mcpRpc(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ) {
    const mcpToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      result?: {
        isError?: boolean;
        tools?: Array<{ name: string }>;
        content?: Array<{ text: string }>;
      };
      error?: unknown;
    };
  }

  it("extractFirstSafePullRequestUrl extracts safe https PR URLs and ignores unsafe schemes or embedded creds", () => {
    expect(
      extractFirstSafePullRequestUrl(
        "Ignored http://github.com/org/repo/pull/1 and https://user:pw@github.com/org/repo/pull/2, opened [PR](https://github.com/example/nous/pull/142).",
      ),
    ).toBe("https://github.com/example/nous/pull/142");
    expect(extractFirstSafePullRequestUrl("No PR link here")).toBeUndefined();
  });

  it("enforces outbound DLP gate (custom blockPatterns, built-in secrets, maxPromptChars) and peer allowlists / L0 policy BEFORE any HTTP call reaches hubB", async () => {
    const dirA = makeTempDir("nous-fed-e2e-dlp-a");
    const dirB = makeTempDir("nous-fed-e2e-dlp-b");
    const hubBToken = "nous_hub_b_secret_token_001122334455";
    const hubAToken = "nous_hub_a_admin_token_998877665544";

    let hubBHttpCalls = 0;
    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedB = await hubB.start();
    cleanups.push(() => hubB.stop());

    const countingFetch: typeof fetch = async (input, init) => {
      hubBHttpCalls += 1;
      return fetch(input, init);
    };

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "Maintainer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          tokenEnv: "OSS_HUB_TOKEN",
          allowedBots: ["MaintainerBot"],
          allowedCallerBots: ["CoordBot"],
          dlp: {
            enabled: true,
            blockPatterns: ["internal\\.corp\\.invalid", "project-secret-codename"],
            maxPromptChars: 500,
          },
        },
      ],
      federationPeerCredentials: {
        OSS_HUB_TOKEN: hubBToken,
      },
      federationFetch: countingFetch,
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedA = await hubA.start();
    cleanups.push(() => hubA.stop());

    hubA.orchestrator.upsertNode({
      id: "node-a",
      name: "Node A",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pub-a",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const coordBot = hubA.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const otherCallerBot = hubA.orchestrator.createBot({
      name: "UnlistedCallerBot",
      defaultNodeId: "node-a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const readOnlyBot = hubA.orchestrator.createBot({
      name: "ReadOnlyBot",
      defaultNodeId: "node-a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L0",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });

    const coordSess = hubA.orchestrator.createSession({ botId: coordBot.id, title: "Parent A" });
    const otherSess = hubA.orchestrator.createSession({ botId: otherCallerBot.id, title: "Other A" });
    const l0Sess = hubA.orchestrator.createSession({ botId: readOnlyBot.id, title: "L0 A" });

    // 1. Sanitized peer discovery via GET /api/v1/federation/peers & MCP nous_federation_list_peers
    const peersHttp = await fetch(`${startedA.baseUrl}/api/v1/federation/peers`, {
      headers: { authorization: `Bearer ${hubAToken}` },
    });
    expect(peersHttp.status).toBe(200);
    const peersRaw = await peersHttp.text();
    expect(peersRaw).not.toContain(hubBToken);
    expect(peersRaw).not.toContain("OSS_HUB_TOKEN");
    expect(peersRaw).not.toContain("project-secret-codename");
    expect(JSON.parse(peersRaw)).toEqual({
      peers: [
        {
          id: "oss",
          label: "Maintainer Hub",
          targetProfile: "oss",
          hubUrl: startedB.baseUrl,
          allowedBots: ["MaintainerBot"],
          allowedCallerBots: ["CoordBot"],
          dlpEnabled: true,
        },
      ],
    });

    const mcpList = await mcpRpc(startedA.baseUrl, hubA, l0Sess.id, "tools/call", {
      name: "nous_federation_list_peers",
      arguments: {},
    });
    expect(mcpList.result?.isError).toBe(false);
    expect(mcpList.result?.content?.[0]?.text).toContain("Maintainer Hub");
    expect(mcpList.result?.content?.[0]?.text).not.toContain("project-secret-codename");

    // 2. Custom DLP pattern blocked with DLP_BLOCKED reporting rule & line number (never echoing secret)
    const customDlpRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(coordSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          prompt: "Line 1 clean\nLine 2 leaks https://api.internal.corp.invalid/v1\nLine 3 clean",
        }),
      },
    );
    expect(customDlpRes.status).toBe(422);
    const customDlpBody = (await customDlpRes.json()) as { error: string; message: string };
    expect(customDlpBody.error).toBe("DLP_BLOCKED");
    expect(customDlpBody.message).toContain("peer_dlp_pattern[0]");
    expect(customDlpBody.message).toContain("line 2");
    expect(customDlpBody.message).not.toContain("internal.corp.invalid");

    // 3. Built-in high-confidence secrets blocked (ghp_, NOUS_API_TOKEN=, extcb_, PEM key, Bearer)
    const syntheticGh = ["ghp", "_secretvalue1234567890abcd"].join("");
    const syntheticNousApiToken = ["NOUS_API_TOKEN", "=nous_secret1234567890abcdef"].join("");
    const syntheticExtcb = ["extcb", "_0123456789abcdef0123456789abcdef"].join("");
    const syntheticPem = ["-----BEGIN RSA", " PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"].join("");
    for (const secretSample of [
      `Use token ${syntheticGh}`,
      syntheticNousApiToken,
      `Callback token ${syntheticExtcb}`,
      syntheticPem,
      "Authorization: Bearer superSecretBearerToken99887766",
    ]) {
      const mcpBlocked = await mcpRpc(startedA.baseUrl, hubA, coordSess.id, "tools/call", {
        name: "nous_federation_delegate",
        arguments: {
          peerId: "oss",
          targetBot: "MaintainerBot",
          prompt: `First line\nSecond line\n${secretSample}`,
        },
      });
      expect(mcpBlocked.result?.isError).toBe(true);
      const errText = mcpBlocked.result?.content?.[0]?.text ?? "";
      expect(errText).toContain("DLP_BLOCKED");
      expect(errText).toContain("line 3");
      expect(errText).not.toContain(syntheticGh);
      expect(errText).not.toContain(syntheticExtcb);
      expect(errText).not.toContain("superSecretBearerToken99887766");
    }

    // 4. maxPromptChars exceeded -> DLP_BLOCKED
    const tooLongRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(coordSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          prompt: "x".repeat(501),
        }),
      },
    );
    expect(tooLongRes.status).toBe(422);
    expect(((await tooLongRes.json()) as { error: string }).error).toBe("DLP_BLOCKED");

    // 5. allowedBots enforcement
    const badTargetRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(coordSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "ForbiddenBot",
          prompt: "Clean task prompt",
        }),
      },
    );
    expect(badTargetRes.status).toBe(403);
    expect(((await badTargetRes.json()) as { error: string }).error).toBe(
      "FEDERATION_TARGET_BOT_NOT_ALLOWED",
    );

    // 6. allowedCallerBots enforcement
    const badCallerRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(otherSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          prompt: "Clean task prompt",
        }),
      },
    );
    expect(badCallerRes.status).toBe(403);
    expect(((await badCallerRes.json()) as { error: string }).error).toBe(
      "FEDERATION_CALLER_NOT_ALLOWED",
    );

    // 7. L0 caller blocked on BOTH MCP and REST with FORBIDDEN_BY_L0_POLICY
    const l0Mcp = await mcpRpc(startedA.baseUrl, hubA, l0Sess.id, "tools/call", {
      name: "nous_federation_delegate",
      arguments: {
        peerId: "oss",
        targetBot: "MaintainerBot",
        prompt: "Clean task prompt",
      },
    });
    expect(l0Mcp.result?.isError).toBe(true);
    expect(l0Mcp.result?.content?.[0]?.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0Rest = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(l0Sess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          prompt: "Clean task prompt",
        }),
      },
    );
    expect(l0Rest.status).toBe(403);
    expect(((await l0Rest.json()) as { error: string }).error).toBe("FORBIDDEN_BY_L0_POLICY");

    // CRITICAL: Not a single HTTP call ever reached hubB!
    expect(hubBHttpCalls).toBe(0);
  });

  it("completes full two-Hub live round-trip via nous_federation_delegate (tokenFile auth, progress + terminal completed callbacks, secret redaction, token wipe, parent wakeup, and remoteSessionId follow-up)", async () => {
    const dirA = makeTempDir("nous-fed-e2e-live-a");
    const dirB = makeTempDir("nous-fed-e2e-live-b");
    const hubAToken = "nous_e2e_a_token_1111222233334444";
    const hubBToken = "nous_e2e_b_token_5555666677778888";

    // Write a 0600 tokenFile for peer B
    const peerTokenFile = join(dirA, "peer-oss.env");
    writeFileSync(peerTokenFile, `NOUS_API_TOKEN=${hubBToken}\n`, "utf8");
    if (process.platform !== "win32") {
      chmodSync(peerTokenFile, 0o600);
    }

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 20,
      outboxBaseRetryDelayMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedB = await hubB.start();
    cleanups.push(() => hubB.stop());

    const syntheticFinalSecret = ["ghp", "_leakedInRemoteSummary123456"].join("");
    const nodeB = await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b-worker",
      allowedRoots: [dirB],
      onRunTurn: async (turn, pushEvent) => {
        // Emit 1 tool step to advance stepCount -> triggers throttled progress callback
        pushEvent({
          type: "tool_start",
          callId: `call_${turn.runId}_1`,
          name: "run_tests",
          input: { cmd: "pnpm test" },
        });
        await new Promise((r) => setTimeout(r, 80));
        pushEvent({
          type: "tool_end",
          callId: `call_${turn.runId}_1`,
          output: "All tests passed",
          isError: false,
          durationMs: 40,
        });
        // Emit terminal done with PR URL + a secret that must be redacted
        pushEvent({
          type: "done",
          finalText: `Implemented feature cleanly. Opened https://github.com/example/nous/pull/305 (ignored secret ${syntheticFinalSecret}).`,
          nativeSessionRef: `native_${turn.sessionId}`,
        });
      },
    });

    const maintainerBot = hubB.orchestrator.createBot({
      name: "MaintainerBot",
      defaultNodeId: "node-b-worker",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "Maintainer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          tokenFile: peerTokenFile,
          allowedBots: ["MaintainerBot"],
          allowedCallerBots: ["CoordBot"],
          defaultCwd: dirB,
          dlp: { enabled: true, blockPatterns: ["internal-only\\.invalid"] },
        },
      ],
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedA = await hubA.start();
    cleanups.push(() => hubA.stop());

    const nodeA = await connectMockAcpNode({
      wsUrl: startedA.localWsNodeUrl,
      nodeId: "node-a-coord",
      allowedRoots: [dirA],
    });

    const coordBot = hubA.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-a-coord",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const parentSess = hubA.orchestrator.createSession({
      botId: coordBot.id,
      title: "Work Coordinator",
    });

    // Subscribe to hubA UI WS to observe live external_delegation_updated broadcasts (created -> progress -> completed)
    const uiEvents: Array<{ action?: string; status?: string; stepCount?: number }> = [];
    const uiWs = new WebSocket(
      `${startedA.baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(hubAToken)}`,
    );
    cleanups.push(() => uiWs.terminate());
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });
    uiWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as {
        event?: {
          kind?: string;
          payload?: { action?: string; delegation?: { status?: string; stepCount?: number } };
        };
      };
      if (msg.event?.kind === "external_delegation_updated") {
        uiEvents.push({
          action: msg.event.payload?.action,
          status: msg.event.payload?.delegation?.status,
          stepCount: msg.event.payload?.delegation?.stepCount,
        });
      }
    });

    // Dispatch via MCP tool `nous_federation_delegate`
    const mcpCall = await mcpRpc(startedA.baseUrl, hubA, parentSess.id, "tools/call", {
      name: "nous_federation_delegate",
      arguments: {
        peerId: "oss",
        targetBot: maintainerBot.name,
        title: "Implement native federation",
        prompt: "Build native cross-Hub federation delegation and run tests.",
        branchName: "feat/native-fed",
      },
    });
    expect(mcpCall.result?.isError).toBe(false);
    const mcpRawText = mcpCall.result?.content?.[0]?.text ?? "";
    expect(mcpRawText).not.toContain("extcb_");
    expect(mcpRawText).not.toContain(hubBToken);

    const delegated = JSON.parse(mcpRawText) as {
      externalDelegationId: string;
      remoteSessionId: string;
      targetBotId: string;
      targetBotName: string;
      callbackUrl: string;
    };
    expect(delegated.externalDelegationId).toMatch(/^extdel_/);
    expect(delegated.remoteSessionId).toMatch(/^sess_/);
    expect(delegated.targetBotId).toBe(maintainerBot.id);
    expect(delegated.targetBotName).toBe("MaintainerBot");

    // Wait for hubA external delegation to reach completed, hubB callback wipe, AND parent session wakeup!
    await waitForCondition(
      () => {
        const rec = hubA.orchestrator.getExternalDelegation(delegated.externalDelegationId);
        const cb = hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId)[0];
        return rec?.status === "completed" && cb?.terminalSentAt !== null && nodeA.runTurns.length >= 1;
      },
      { label: "hubA external delegation completed, hubB token wiped & parent woken" },
    );

    const finalRec = hubA.orchestrator.getExternalDelegation(delegated.externalDelegationId)!;
    expect(finalRec.status).toBe("completed");
    expect(finalRec.stepCount).toBe(1);
    expect(finalRec.branchName).toBe("feat/native-fed");
    expect(finalRec.prUrl).toBe("https://github.com/example/nous/pull/305");
    expect(finalRec.summary).toContain("Implemented feature cleanly.");
    expect(finalRec.summary).not.toContain(syntheticFinalSecret);
    expect(finalRec.summary).toContain("[REDACTED_SECRET]");
    expect(finalRec.wakeDispatchedAt).not.toBeNull();

    // Verify UI WS observed created + running progress + terminal completed callbacks
    expect(uiEvents.some((e) => e.action === "created" && e.status === "running")).toBe(true);
    expect(uiEvents.some((e) => e.action === "callback" && e.status === "running" && e.stepCount === 1)).toBe(
      true,
    );
    expect(uiEvents.some((e) => e.action === "callback" && e.status === "completed")).toBe(true);

    // Verify hubB wiped callback_token = "" and set terminal_sent_at!
    const hubBCallbacks = hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId);
    expect(hubBCallbacks).toHaveLength(1);
    expect(hubBCallbacks[0]!.terminalSentAt).not.toBeNull();
    expect(hubBCallbacks[0]!.callbackToken).toBe("");

    // Verify hubA woke parent session with [EXTERNAL_DELEGATION_UPDATE]
    expect(nodeA.runTurns).toHaveLength(1);
    expect(nodeA.runTurns[0]!.sessionId).toBe(parentSess.id);
    expect(nodeA.runTurns[0]!.userPrompt).toContain("[EXTERNAL_DELEGATION_UPDATE]");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("https://github.com/example/nous/pull/305");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("feat/native-fed");

    // Complete hubA parent wakeup turn so parent is idle again, then test follow-up via remoteSessionId
    nodeA.pushTurnEvent(nodeA.runTurns[0]!, {
      type: "done",
      finalText: "Reviewed PR #305.",
    });
    await waitForCondition(
      () => hubA.orchestrator.getSession(parentSess.id)?.status === "idle",
      { label: "hubA parent idle" },
    );

    const followUp = await mcpRpc(startedA.baseUrl, hubA, parentSess.id, "tools/call", {
      name: "nous_federation_delegate",
      arguments: {
        peerId: "oss",
        targetBot: "MaintainerBot",
        remoteSessionId: delegated.remoteSessionId,
        title: "Follow-up polish",
        prompt: "Add extra docs for PR #305.",
      },
    });
    expect(followUp.result?.isError).toBe(false);
    const followUpData = JSON.parse(followUp.result?.content?.[0]?.text ?? "{}") as {
      externalDelegationId: string;
      remoteSessionId: string;
    };
    expect(followUpData.remoteSessionId).toBe(delegated.remoteSessionId);
    expect(followUpData.externalDelegationId).not.toBe(delegated.externalDelegationId);

    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(followUpData.externalDelegationId)?.status ===
          "completed" &&
        hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId, {
          activeOnly: true,
        }).length === 0 &&
        nodeA.runTurns.length >= 2,
      { label: "follow-up delegation completed, token wiped & parent woken" },
    );
    expect(nodeB.runTurns).toHaveLength(2);
    expect(nodeB.runTurns[1]!.sessionId).toBe(delegated.remoteSessionId);
    expect(
      hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId, {
        activeOnly: true,
      }),
    ).toEqual([]);
  });

  it("coordinates parallel batchKey + wakePolicy='wait_all' across 2 remote sessions on hubB and wakes hubA parent exactly once after both complete", async () => {
    const dirA = makeTempDir("nous-fed-e2e-batch-a");
    const dirB = makeTempDir("nous-fed-e2e-batch-b");
    const hubAToken = "nous_batch_a_token_1234567890ab";
    const hubBToken = "nous_batch_b_token_1234567890cd";

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedB = await hubB.start();
    cleanups.push(() => hubB.stop());

    const nodeB = await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b-batch",
      allowedRoots: [dirB],
    });
    hubB.orchestrator.createBot({
      name: "MaintainerBot",
      defaultNodeId: "node-b-batch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "Maintainer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          resolvedToken: hubBToken,
          defaultCwd: dirB,
        },
      ],
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedA = await hubA.start();
    cleanups.push(() => hubA.stop());

    const nodeA = await connectMockAcpNode({
      wsUrl: startedA.localWsNodeUrl,
      nodeId: "node-a-batch",
      allowedRoots: [dirA],
    });
    const coordBot = hubA.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-a-batch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const parentSess = hubA.orchestrator.createSession({ botId: coordBot.id, title: "Batch Parent" });

    // Dispatch 2 parallel remote sessions with shared batchKey & wait_all
    const [r1, r2] = await Promise.all([
      fetch(
        `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${hubAToken}`,
          },
          body: JSON.stringify({
            peerId: "oss",
            targetBot: "MaintainerBot",
            title: "Task Alpha",
            prompt: "Implement module Alpha",
            batchKey: "wave-fed-batch-1",
            wakePolicy: "wait_all",
          }),
        },
      ),
      fetch(
        `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${hubAToken}`,
          },
          body: JSON.stringify({
            peerId: "oss",
            targetBot: "MaintainerBot",
            title: "Task Beta",
            prompt: "Implement module Beta",
            batchKey: "wave-fed-batch-1",
            wakePolicy: "wait_all",
          }),
        },
      ),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const d1 = (await r1.json()) as { externalDelegationId: string; remoteSessionId: string };
    const d2 = (await r2.json()) as { externalDelegationId: string; remoteSessionId: string };

    await waitForCondition(() => nodeB.runTurns.length === 2, {
      label: "both remote turns arrived on hubB",
    });

    const turn1 = nodeB.runTurns.find((t) => t.sessionId === d1.remoteSessionId)!;
    const turn2 = nodeB.runTurns.find((t) => t.sessionId === d2.remoteSessionId)!;

    // Complete ONLY remote session 1 -> hubA marks d1 completed, MUST NOT wake parent yet
    nodeB.pushTurnEvent(turn1, { type: "done", finalText: "Alpha done cleanly." });
    await waitForCondition(
      () => hubA.orchestrator.getExternalDelegation(d1.externalDelegationId)?.status === "completed",
      { label: "d1 completed on hubA" },
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(nodeA.runTurns).toHaveLength(0);
    expect(hubA.orchestrator.getExternalDelegation(d1.externalDelegationId)?.wakeDispatchedAt).toBeNull();

    // Complete remote session 2 -> hubA wakes parent EXACTLY ONCE with both Alpha & Beta
    nodeB.pushTurnEvent(turn2, { type: "done", finalText: "Beta done cleanly." });
    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(d2.externalDelegationId)?.status === "completed" &&
        nodeA.runTurns.length >= 1,
      { label: "d2 completed & batch wakeup fired" },
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(nodeA.runTurns).toHaveLength(1);
    expect(nodeA.runTurns[0]!.userPrompt).toContain("[EXTERNAL_DELEGATION_UPDATE]");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("wave-fed-batch-1");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("Task Alpha");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("Task Beta");
    expect(hubA.orchestrator.getExternalDelegation(d1.externalDelegationId)?.wakeDispatchedAt).not.toBeNull();
    expect(hubA.orchestrator.getExternalDelegation(d2.externalDelegationId)?.wakeDispatchedAt).not.toBeNull();
  });

  it("recovers via Outbox retry when hubA callback returns transient 503 on first attempt, fails fast on 401, and delivers error/cancelled terminal callbacks", async () => {
    const dirA = makeTempDir("nous-fed-e2e-retry-a");
    const dirB = makeTempDir("nous-fed-e2e-retry-b");
    const hubAToken = "nous_retry_a_token_1234567890ab";
    const hubBToken = "nous_retry_b_token_1234567890cd";

    let callbackAttempts = 0;
    let injectNextStatus: number | null = 503;

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      federationFetch: async (input, init) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        if (urlStr.includes("/api/v1/federation/callbacks/")) {
          callbackAttempts += 1;
          if (injectNextStatus !== null) {
            const status = injectNextStatus;
            injectNextStatus = null;
            return new Response(JSON.stringify({ error: `INJECTED_${status}` }), {
              status,
              headers: { "content-type": "application/json" },
            });
          }
        }
        return fetch(input, init);
      },
      outboxPollMs: 20,
      outboxBaseRetryDelayMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedB = await hubB.start();
    cleanups.push(() => hubB.stop());

    const nodeB = await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b-retry",
      allowedRoots: [dirB],
    });
    hubB.orchestrator.createBot({
      name: "MaintainerBot",
      defaultNodeId: "node-b-retry",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "Maintainer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          resolvedToken: hubBToken,
          defaultCwd: dirB,
        },
      ],
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedA = await hubA.start();
    cleanups.push(() => hubA.stop());

    const nodeA = await connectMockAcpNode({
      wsUrl: startedA.localWsNodeUrl,
      nodeId: "node-a-retry",
      allowedRoots: [dirA],
    });
    const coordBot = hubA.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-a-retry",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const parentSess = hubA.orchestrator.createSession({ botId: coordBot.id, title: "Retry Parent" });

    // 1. Transient 503 on first callback attempt -> Outbox retries -> succeeds on attempt 2!
    const res1 = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          title: "Retryable task",
          prompt: "Verify 503 retry recovery",
        }),
      },
    );
    expect(res1.status).toBe(201);
    const d1 = (await res1.json()) as { externalDelegationId: string; remoteSessionId: string };

    await waitForCondition(() => nodeB.runTurns.length === 1, { label: "turn 1 on hubB" });
    nodeB.pushTurnEvent(nodeB.runTurns[0]!, {
      type: "done",
      finalText: "Recovered cleanly after transient 503.",
    });

    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(d1.externalDelegationId)?.status === "completed" &&
        hubB.orchestrator.listSessionCompletionCallbacks(d1.remoteSessionId)[0]?.terminalSentAt !==
          null &&
        nodeA.runTurns.length >= 1,
      { label: "503 retry delivered, token wiped & parent woken" },
    );
    expect(callbackAttempts).toBe(2);
    const cbAfterRetry = hubB.orchestrator.listSessionCompletionCallbacks(d1.remoteSessionId);
    expect(cbAfterRetry[0]!.terminalSentAt).not.toBeNull();
    expect(cbAfterRetry[0]!.callbackToken).toBe("");

    // Mark parent idle before next check
    nodeA.pushTurnEvent(nodeA.runTurns[0]!, { type: "done", finalText: "Ack." });
    await waitForCondition(
      () => hubA.orchestrator.getSession(parentSess.id)?.status === "idle",
      { label: "parent idle after retry ack" },
    );

    // 2. Remote error event delivers terminal "failed" callback
    const res2 = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          title: "Failing task",
          prompt: "Simulate remote error",
          wakeParentOnComplete: false,
        }),
      },
    );
    expect(res2.status).toBe(201);
    const d2 = (await res2.json()) as { externalDelegationId: string; remoteSessionId: string };
    await waitForCondition(() => nodeB.runTurns.length === 2, { label: "turn 2 on hubB" });
    nodeB.pushTurnEvent(nodeB.runTurns[1]!, {
      type: "error",
      code: "BUILD_FAILED",
      message: "Unit tests failed with exit code 1",
      retryable: false,
    });
    await waitForCondition(
      () => hubA.orchestrator.getExternalDelegation(d2.externalDelegationId)?.status === "failed",
      { label: "d2 failed callback delivered" },
    );
    expect(hubA.orchestrator.getExternalDelegation(d2.externalDelegationId)?.summary).toContain(
      "Unit tests failed",
    );

    // 3. Remote cancel delivers terminal "cancelled" callback
    const res3 = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          title: "Cancelled task",
          prompt: "Simulate remote cancel",
          wakeParentOnComplete: false,
        }),
      },
    );
    expect(res3.status).toBe(201);
    const d3 = (await res3.json()) as { externalDelegationId: string; remoteSessionId: string };
    await waitForCondition(() => nodeB.runTurns.length === 3, { label: "turn 3 on hubB" });

    const cancelRes = await fetch(
      `${startedB.baseUrl}/api/v1/sessions/${encodeURIComponent(d3.remoteSessionId)}/cancel`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubBToken}`,
        },
        body: JSON.stringify({ reason: "owner_aborted_remote" }),
      },
    );
    expect(cancelRes.status).toBe(200);
    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(d3.externalDelegationId)?.status === "cancelled",
      { label: "d3 cancelled callback delivered" },
    );

    // 4. HTTP 401 fails fast on attempt 1 (dead-lettered immediately without retries)
    const before401Attempts = callbackAttempts;
    injectNextStatus = 401;
    const res4 = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          title: "Unauthorized callback test",
          prompt: "Trigger 401 fail-fast",
          wakeParentOnComplete: false,
        }),
      },
    );
    expect(res4.status).toBe(201);
    const d4 = (await res4.json()) as { externalDelegationId: string; remoteSessionId: string };
    await waitForCondition(() => nodeB.runTurns.length === 4, { label: "turn 4 on hubB" });
    nodeB.pushTurnEvent(nodeB.runTurns[3]!, { type: "done", finalText: "Done 401" });

    await waitForCondition(
      () => {
        const row = hubB.coreDb.db
          .prepare(
            `SELECT status, attempts FROM outbox_effects
             WHERE session_id = ? AND effect_type = 'federation.notify_callback'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(d4.remoteSessionId) as { status: string; attempts: number } | undefined;
        return row?.status === "dead";
      },
      { label: "401 callback dead-lettered fast" },
    );
    const deadRow = hubB.coreDb.db
      .prepare(
        `SELECT status, attempts, last_error FROM outbox_effects
         WHERE session_id = ? AND effect_type = 'federation.notify_callback'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(d4.remoteSessionId) as { status: string; attempts: number; last_error: string };
    expect(deadRow.status).toBe("dead");
    expect(deadRow.attempts).toBe(1);
    expect(deadRow.last_error).toContain("401");
    expect(callbackAttempts).toBe(before401Attempts + 1);

    // 5. Remote turn dispatch failure marks local external_delegations row failed with sanitized summary
    const closedRemote = hubB.orchestrator.createSession({
      botId: hubB.orchestrator.listBots()[0]!.id,
      title: "Closed Remote",
    });
    hubB.coreDb.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(closedRemote.id);

    const failDispatchRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "MaintainerBot",
          remoteSessionId: closedRemote.id,
          title: "Closed remote session task",
          prompt: "Should mark local ledger failed",
        }),
      },
    );
    expect(failDispatchRes.status).toBe(502);
    const failDispatchBody = (await failDispatchRes.json()) as { error: string; message: string };
    expect(failDispatchBody.error).toBe("FEDERATION_DISPATCH_FAILED");
    const failedLedger = hubA.orchestrator
      .listExternalDelegationsForSession(parentSess.id)
      .find((r) => r.remoteSessionId === closedRemote.id);
    expect(failedLedger?.status).toBe("failed");
    expect(failedLedger?.summary).toContain("Remote turn dispatch failed");
  });

  it("supports completionCallback on POST /api/v1/sessions without echoing tokens and preserves callback delivery across target-Hub auto-rollover", async () => {
    const dirA = makeTempDir("nous-fed-e2e-roll-a");
    const dirB = makeTempDir("nous-fed-e2e-roll-b");
    const hubAToken = "nous_roll_a_token_1234567890ab";
    const hubBToken = "nous_roll_b_token_1234567890cd";

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedB = await hubB.start();
    cleanups.push(() => hubB.stop());

    const nodeB = await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b-roll",
      allowedRoots: [dirB],
    });
    const remoteBot = hubB.orchestrator.createBot({
      name: "MaintainerBot",
      defaultNodeId: "node-b-roll",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedA = await hubA.start();
    cleanups.push(() => hubA.stop());

    hubA.orchestrator.upsertNode({
      id: "node-a-roll",
      name: "Node A",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pub-a-roll",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const coordBot = hubA.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-a-roll",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const parentSess = hubA.orchestrator.createSession({ botId: coordBot.id, title: "Rollover Parent" });

    // Reject unsafe completionCallback URL on POST /api/v1/sessions
    const badCreate = await fetch(`${startedB.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hubBToken}`,
      },
      body: JSON.stringify({
        botId: remoteBot.id,
        completionCallback: {
          url: "https://user:pass@caller.example.com/cb",
          token: "extcb_bad",
        },
      }),
    });
    expect(badCreate.status).toBe(400);

    // Register tracked external delegation on hubA to get real callbackUrl & callbackToken
    const trackRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/external-delegations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetBotName: "MaintainerBot",
          remoteSessionId: "sess_placeholder",
          title: "Rollover target task",
          wakeParentOnComplete: false,
        }),
      },
    );
    expect(trackRes.status).toBe(201);
    const tracked = (await trackRes.json()) as {
      externalDelegationId: string;
      callbackUrl: string;
      callbackToken: string;
    };

    // Create remote session on hubB with completionCallback — token MUST NOT be echoed
    const createRes = await fetch(`${startedB.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hubBToken}`,
      },
      body: JSON.stringify({
        botId: remoteBot.id,
        title: "Session With Callback",
        completionCallback: {
          url: tracked.callbackUrl,
          token: tracked.callbackToken,
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const createRaw = await createRes.text();
    expect(createRaw).not.toContain(tracked.callbackToken);
    const { session: remoteSess } = JSON.parse(createRaw) as { session: { id: string } };

    // Force hard rollover condition on hubB before submitting turn
    hubB.coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(remoteSess.id);

    const turnRes = await fetch(
      `${startedB.baseUrl}/api/v1/sessions/${encodeURIComponent(remoteSess.id)}/turns`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubBToken}`,
        },
        body: JSON.stringify({
          userPrompt: "Execute after rollover",
          cwd: dirB,
        }),
      },
    );
    expect(turnRes.status).toBe(202);
    const turnRaw = await turnRes.text();
    expect(turnRaw).not.toContain(tracked.callbackToken);
    const receipt = JSON.parse(turnRaw) as { sessionId: string; rolledOverFrom?: string };
    expect(receipt.rolledOverFrom).toBe(remoteSess.id);
    expect(receipt.sessionId).not.toBe(remoteSess.id);

    await waitForCondition(() => nodeB.runTurns.length === 1, {
      label: "rolled-over turn arrived on nodeB",
    });
    expect(nodeB.runTurns[0]!.sessionId).toBe(receipt.sessionId);

    // Complete successor session -> migrated callback delivers completion to hubA and wipes token!
    nodeB.pushTurnEvent(nodeB.runTurns[0]!, {
      type: "done",
      finalText: "Completed seamlessly on rolled-over successor session.",
    });

    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(tracked.externalDelegationId)?.status ===
          "completed" &&
        hubB.orchestrator.listSessionCompletionCallbacks(receipt.sessionId)[0]?.terminalSentAt !==
          null,
      { label: "hubA received migrated rollover callback & hubB wiped token" },
    );
    expect(
      hubB.orchestrator.listSessionCompletionCallbacks(receipt.sessionId)[0]!.callbackToken,
    ).toBe("");
    expect(
      hubB.orchestrator.listSessionCompletionCallbacks(receipt.sessionId)[0]!.terminalSentAt,
    ).not.toBeNull();
  });

  it("defers Target-Hub terminal 'completed' callback while remote session waits on active child delegation, sends live 'running' progress, and fires final 'completed' only after child report resumes and Turn 2 finishes", async () => {
    const dirA = makeTempDir("nous-fed-e2e-defer-a");
    const dirB = makeTempDir("nous-fed-e2e-defer-b");
    const hubAToken = "nous_defer_a_token_1234567890ab";
    const hubBToken = "nous_defer_b_token_1234567890cd";

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedB = await hubB.start();
    cleanups.push(() => hubB.stop());

    let childTurnDeferred: RunTurnInvocation | null = null;
    let parentTurnCount = 0;
    let parentRemoteSessionId = "";

    const nodeB = await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b-defer",
      allowedRoots: [dirB],
      onRunTurn: async (turn, pushEvent) => {
        const sess = hubB.orchestrator.getSession(turn.sessionId);
        const bot = sess ? hubB.orchestrator.getBot(sess.botId) : null;

        if (bot?.name === "ParentBot") {
          parentTurnCount += 1;
          parentRemoteSessionId = turn.sessionId;
          if (parentTurnCount === 1) {
            // Turn 1: delegate QA work to ChildBot via real MCP tool `nous_bot_delegate`,
            // then end Turn 1 with an intermediate waiting message while ChildBot is still running.
            pushEvent({
              type: "tool_start",
              callId: `call_${turn.runId}_delegate`,
              name: "nous_bot_delegate",
              input: { targetBot: "ChildBot", prompt: "Run black-box QA verification" },
            });
            const delegateRes = await mcpRpc(startedB.baseUrl, hubB, turn.sessionId, "tools/call", {
              name: "nous_bot_delegate",
              arguments: {
                targetBot: "ChildBot",
                prompt: "Run black-box QA verification",
              },
            });
            expect(delegateRes.result?.isError).toBe(false);
            pushEvent({
              type: "tool_end",
              callId: `call_${turn.runId}_delegate`,
              output: delegateRes.result?.content?.[0]?.text ?? "delegated",
              isError: false,
              durationMs: 15,
            });
            pushEvent({
              type: "done",
              finalText: "Turn 1 complete: waiting for ChildBot QA verdict.",
            });
            return;
          }

          // Turn 2: woken by [CHILD_REPORT] from ChildBot -> emit final summary & PR URL!
          expect(turn.userPrompt).toContain("[CHILD_REPORT");
          expect(turn.userPrompt).toContain("QA PASS: all checks green");
          pushEvent({
            type: "tool_start",
            callId: `call_${turn.runId}_finalize`,
            name: "summarize_result",
            input: {},
          });
          pushEvent({
            type: "tool_end",
            callId: `call_${turn.runId}_finalize`,
            output: "ready",
            isError: false,
            durationMs: 10,
          });
          pushEvent({
            type: "done",
            finalText:
              "Turn 2 final delivery complete after QA PASS. Opened https://github.com/example/nous/pull/408.",
          });
          return;
        }

        if (bot?.name === "ChildBot") {
          // Hold ChildBot running so ParentBot finishes Turn 1 while ChildBot is still active
          childTurnDeferred = turn;
        }
      },
    });

    hubB.orchestrator.createBot({
      name: "ParentBot",
      defaultNodeId: "node-b-defer",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });
    hubB.orchestrator.createBot({
      name: "ChildBot",
      defaultNodeId: "node-b-defer",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "Maintainer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          tokenEnv: "OSS_DEFER_TOKEN",
          allowedBots: ["ParentBot"],
          allowedCallerBots: ["CoordBot"],
          defaultCwd: dirB,
        },
      ],
      federationPeerCredentials: { OSS_DEFER_TOKEN: hubBToken },
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const startedA = await hubA.start();
    cleanups.push(() => hubA.stop());

    const nodeA = await connectMockAcpNode({
      wsUrl: startedA.localWsNodeUrl,
      nodeId: "node-a-defer",
      allowedRoots: [dirA],
    });
    const coordBot = hubA.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-a-defer",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirA,
      tokenBudgetPerRoot: 0,
    });
    const callerSess = hubA.orchestrator.createSession({
      botId: coordBot.id,
      title: "Hub A Caller",
    });

    // 1. Hub A delegates to Hub B ParentBot via nous_federation_delegate
    const delegateCall = await mcpRpc(startedA.baseUrl, hubA, callerSess.id, "tools/call", {
      name: "nous_federation_delegate",
      arguments: {
        peerId: "oss",
        targetBot: "ParentBot",
        title: "Implement fix and run QA child",
        prompt: "Implement fix, delegate QA to ChildBot, then report final result.",
        branchName: "fix/defer-callback",
      },
    });
    expect(delegateCall.result?.isError).toBe(false);
    const delegated = JSON.parse(delegateCall.result?.content?.[0]?.text ?? "{}") as {
      externalDelegationId: string;
      remoteSessionId: string;
    };

    // Wait until ParentBot finished Turn 1 (idle), ChildBot is running, and Hub A received the deferred 'running' progress callback
    await waitForCondition(
      () =>
        childTurnDeferred !== null &&
        parentRemoteSessionId === delegated.remoteSessionId &&
        hubB.orchestrator.getSession(delegated.remoteSessionId)?.status === "idle" &&
        (hubA.orchestrator
          .getExternalDelegation(delegated.externalDelegationId)
          ?.summary?.includes("Turn 1 complete: waiting for ChildBot QA verdict.") ??
          false),
      { label: "ParentBot Turn 1 idle with deferred running progress delivered to hubA" },
    );

    // Give outbox an extra tick to prove no premature terminal callback fires while ChildBot runs
    await new Promise((r) => setTimeout(r, 120));

    // Assert Hub A is STILL 'running' and caller has NOT been woken yet
    const midRec = hubA.orchestrator.getExternalDelegation(delegated.externalDelegationId)!;
    expect(midRec.status).toBe("running");
    expect(midRec.completedAt).toBeNull();
    expect(midRec.wakeDispatchedAt).toBeNull();
    expect(midRec.summary).toContain("Turn 1 complete: waiting for ChildBot QA verdict.");
    expect(nodeA.runTurns).toHaveLength(0);

    // Assert Hub B kept callback registration active (terminalSentAt === null, token intact)
    const midCb = hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId)[0]!;
    expect(midCb.terminalSentAt).toBeNull();
    expect(midCb.callbackToken.length).toBeGreaterThan(0);

    // 2. Complete ChildBot -> delivers [CHILD_REPORT] -> wakes ParentBot Turn 2 -> Turn 2 completes!
    nodeB.pushTurnEvent(childTurnDeferred!, {
      type: "done",
      finalText: "QA PASS: all checks green",
    });

    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(delegated.externalDelegationId)?.status ===
          "completed" &&
        hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId)[0]
          ?.terminalSentAt !== null &&
        nodeA.runTurns.length === 1,
      { label: "ParentBot Turn 2 completed, hubA transitioned to completed & woke caller once" },
    );

    const finalRec = hubA.orchestrator.getExternalDelegation(delegated.externalDelegationId)!;
    expect(finalRec.status).toBe("completed");
    expect(finalRec.summary).toContain("Turn 2 final delivery complete after QA PASS.");
    expect(finalRec.prUrl).toBe("https://github.com/example/nous/pull/408");
    expect(finalRec.wakeDispatchedAt).not.toBeNull();

    // Hub A caller woken exactly once with Turn 2's final summary & PR URL
    expect(nodeA.runTurns).toHaveLength(1);
    expect(nodeA.runTurns[0]!.sessionId).toBe(callerSess.id);
    expect(nodeA.runTurns[0]!.userPrompt).toContain("[EXTERNAL_DELEGATION_UPDATE]");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("Turn 2 final delivery complete after QA PASS.");
    expect(nodeA.runTurns[0]!.userPrompt).toContain("https://github.com/example/nous/pull/408");

    // Hub B wiped callback_token and set terminalSentAt
    const finalCb = hubB.orchestrator.listSessionCompletionCallbacks(delegated.remoteSessionId)[0]!;
    expect(finalCb.terminalSentAt).not.toBeNull();
    expect(finalCb.callbackToken).toBe("");

    // 3. Safety net: parent terminal 'failed' is NEVER deferred even when a child delegation is active
    // First finish hubA caller wakeup turn so hubA is clean
    nodeA.pushTurnEvent(nodeA.runTurns[0]!, { type: "done", finalText: "Acknowledged." });
    await waitForCondition(
      () => hubA.orchestrator.getSession(callerSess.id)?.status === "idle",
      { label: "hubA caller idle before failure test" },
    );

    const failParentSess = hubB.orchestrator.createSession({
      botId: hubB.orchestrator.getBotByNameOrId("ParentBot")!.id,
      title: "Failing Parent With Active Child",
    });
    const failTrackRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(callerSess.id)}/external-delegations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetBotName: "ParentBot",
          remoteSessionId: failParentSess.id,
          title: "Immediate fail callback test",
          wakeParentOnComplete: false,
        }),
      },
    );
    expect(failTrackRes.status).toBe(201);
    const failTracked = (await failTrackRes.json()) as {
      externalDelegationId: string;
      callbackUrl: string;
      callbackToken: string;
    };

    hubB.orchestrator.registerSessionCompletionCallback({
      sessionId: failParentSess.id,
      url: failTracked.callbackUrl,
      token: failTracked.callbackToken,
    });
    const activeChild = hubB.orchestrator.createSession({
      botId: hubB.orchestrator.getBotByNameOrId("ChildBot")!.id,
      parentSessionId: failParentSess.id,
      title: "Still Running Child",
    });
    hubB.coreDb.db
      .prepare("UPDATE sessions SET status = 'running' WHERE id = ?")
      .run(activeChild.id);
    expect(hubB.orchestrator.hasPendingAsyncContinuation(failParentSess.id).waiting).toBe(true);

    // Emit fatal error on failParentSess -> MUST fire terminal 'failed' immediately without deferral
    const failTurn = hubB.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-fail-parent-immediate",
      sessionId: failParentSess.id,
      userPrompt: "Crash immediately",
      cwd: dirB,
    });
    hubB.orchestrator.ingestTurnEvent({
      sessionId: failParentSess.id,
      runId: failTurn.runId,
      generation: 1,
      event: {
        type: "error",
        code: "FATAL_PARENT_ERR",
        message: "Parent crashed fatally",
        retryable: false,
      },
    });

    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(failTracked.externalDelegationId)?.status ===
          "failed" &&
        hubB.orchestrator.listSessionCompletionCallbacks(failParentSess.id)[0]?.terminalSentAt !==
          null,
      { label: "failed terminal callback delivered immediately despite active child" },
    );
    expect(
      hubB.orchestrator.listSessionCompletionCallbacks(failParentSess.id)[0]!.callbackToken,
    ).toBe("");

    // 4. Safety net: if a delegated child FAILS while parent is waiting, child failure still wakes parent
    //    with [CHILD_REPORT (status=failed)] so parent runs Turn 2 and triggers deferred 'completed' cleanly
    let failingChildTurn: RunTurnInvocation | null = null;
    let recoverParentTurns = 0;
    const recoverParentBot = hubB.orchestrator.createBot({
      name: "RecoverParentBot",
      defaultNodeId: "node-b-defer",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });
    const failingChildBot = hubB.orchestrator.createBot({
      name: "FailingChildBot",
      defaultNodeId: "node-b-defer",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dirB,
      tokenBudgetPerRoot: 0,
    });

    const nodeBRecover = await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b-recover",
      allowedRoots: [dirB],
      onRunTurn: async (turn, pushEvent) => {
        const sess = hubB.orchestrator.getSession(turn.sessionId);
        const bot = sess ? hubB.orchestrator.getBot(sess.botId) : null;
        if (bot?.name === "RecoverParentBot") {
          recoverParentTurns += 1;
          if (recoverParentTurns === 1) {
            const delRes = await mcpRpc(startedB.baseUrl, hubB, turn.sessionId, "tools/call", {
              name: "nous_bot_delegate",
              arguments: {
                targetBot: failingChildBot.name,
                prompt: "Run risky check",
              },
            });
            expect(delRes.result?.isError).toBe(false);
            pushEvent({
              type: "done",
              finalText: "Turn 1: waiting for FailingChildBot.",
            });
            return;
          }
          expect(turn.userPrompt).toContain("[CHILD_REPORT");
          expect(turn.userPrompt).toContain("status=failed");
          pushEvent({
            type: "done",
            finalText: "Turn 2: handled child failure cleanly and completed.",
          });
          return;
        }
        if (bot?.name === "FailingChildBot") {
          failingChildTurn = turn;
        }
      },
    });
    hubB.orchestrator.updateBot(recoverParentBot.id, { defaultNodeId: "node-b-recover" });
    hubB.orchestrator.updateBot(failingChildBot.id, { defaultNodeId: "node-b-recover" });

    const recSess = hubB.orchestrator.createSession({
      botId: recoverParentBot.id,
      title: "Recover Parent Session",
    });
    const recTrackRes = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(callerSess.id)}/external-delegations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hubAToken}`,
        },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetBotName: recoverParentBot.name,
          remoteSessionId: recSess.id,
          title: "Child failure recovery callback test",
          wakeParentOnComplete: false,
        }),
      },
    );
    expect(recTrackRes.status).toBe(201);
    const recTracked = (await recTrackRes.json()) as {
      externalDelegationId: string;
      callbackUrl: string;
      callbackToken: string;
    };
    hubB.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-recover-parent-turn1",
      sessionId: recSess.id,
      userPrompt: "Delegate to FailingChildBot and handle outcome",
      cwd: dirB,
      completionCallback: {
        url: recTracked.callbackUrl,
        token: recTracked.callbackToken,
      },
    });

    await waitForCondition(
      () =>
        failingChildTurn !== null &&
        hubB.orchestrator.getSession(recSess.id)?.status === "idle" &&
        (hubA.orchestrator
          .getExternalDelegation(recTracked.externalDelegationId)
          ?.summary?.includes("Turn 1: waiting for FailingChildBot.") ??
          false),
      { label: "RecoverParentBot Turn 1 deferred while FailingChildBot running" },
    );
    expect(hubA.orchestrator.getExternalDelegation(recTracked.externalDelegationId)?.status).toBe(
      "running",
    );

    // Child fails -> wakes parent -> Parent Turn 2 completes -> Hub A receives final 'completed'!
    nodeBRecover.pushTurnEvent(failingChildTurn!, {
      type: "error",
      code: "CHILD_CRASH",
      message: "Child encountered build error",
      retryable: false,
    });

    await waitForCondition(
      () =>
        hubA.orchestrator.getExternalDelegation(recTracked.externalDelegationId)?.status ===
          "completed" &&
        hubB.orchestrator.listSessionCompletionCallbacks(recSess.id)[0]?.terminalSentAt !== null,
      { label: "RecoverParentBot Turn 2 completed after child failure" },
    );
    expect(
      hubA.orchestrator.getExternalDelegation(recTracked.externalDelegationId)?.summary,
    ).toContain("Turn 2: handled child failure cleanly and completed.");
    expect(hubB.orchestrator.listSessionCompletionCallbacks(recSess.id)[0]!.callbackToken).toBe("");
  }, 30_000);
});
