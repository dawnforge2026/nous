import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { interpolateRecipeHookInputs } from "./hook-registry.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface RunTurnCall {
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
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const intervalMs = opts.intervalMs ?? 15;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for condition: ${opts.label ?? "predicate"}`);
}

describe("@nous/hub: Batch Cross-Hub Federation & Observer Lifecycle Hooks", () => {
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

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
  }): Promise<{ ws: WebSocket; runTurns: RunTurnCall[] }> {
    const keyPair = generateEd25519KeyPair();
    const runTurns: RunTurnCall[] = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5_000);
      ws.on("message", (raw) => {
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
        if (msg.method === "session.run_turn" && msg.id !== undefined) {
          const p = (msg.params ?? {}) as Record<string, unknown>;
          runTurns.push({
            sessionId: String(p.sessionId ?? ""),
            runId: String(p.runId ?? ""),
            generation: Number(p.generation ?? 1),
            userPrompt: String(p.userPrompt ?? ""),
            cwd: String(p.cwd ?? ""),
          });
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } }));
          return;
        }
        if (msg.method && msg.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.on("error", reject);
    });

    return { ws, runTurns };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
    const mcpToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const json = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const text = json.result?.content?.[0]?.text ?? "";
    let data: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // error string
    }
    return { isError: Boolean(json.result?.isError), text, data };
  }

  it("fail-closed pre-validation blocks entire batch BEFORE any remote HTTP call if ANY task trips DLP or allowlist", async () => {
    const dir = makeTempDir("nous-fed-batch-dlp");
    const remoteRequests: string[] = [];
    const mockFederationFetch = (async (input: string | URL | Request) => {
      remoteRequests.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as typeof fetch;

    const token = "batch-dlp-hub-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
      federationFetch: mockFederationFetch,
      federationPeers: [
        {
          id: "oss-peer",
          label: "OSS Peer Hub",
          targetProfile: "oss",
          hubUrl: "http://127.0.0.1:19999",
          resolvedToken: "peer-secret-token-value",
          allowedBots: ["MaintainerBot"],
          allowedCallerBots: ["CoordBot"],
          dlp: {
            enabled: true,
            blockPatterns: ["INTERNAL_PROJECT_CODENAME"],
          },
        },
      ],
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    await connectMockNode({ wsUrl: started.wsNodeUrl, nodeId: "node-local", allowedRoots: [dir] });

    const coordBot = hub.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const otherBot = hub.orchestrator.createBot({
      name: "UnallowedCaller",
      defaultNodeId: "node-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const coordSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Batch Coordinator" });
    const otherSess = hub.orchestrator.createSession({ botId: otherBot.id, title: "Other Session" });

    // 1. Task #2 of 3 contains a GitHub token -> entire batch blocked via MCP with ZERO network calls
    const leakedSecret = ["ghp", "1234567890abcdef1234567890abcdef"].join("_");
    const mcpDlpFail = await callMcpTool(
      started.baseUrl,
      hub,
      coordSess.id,
      "nous_federation_delegate_batch",
      {
        peerId: "oss-peer",
        tasks: [
          { targetBot: "MaintainerBot", prompt: "Clean task 1" },
          { targetBot: "MaintainerBot", prompt: `Task 2 leaks ${leakedSecret}` },
          { targetBot: "MaintainerBot", prompt: "Clean task 3" },
        ],
      },
    );
    expect(mcpDlpFail.isError).toBe(true);
    expect(mcpDlpFail.text).toContain("DLP_BLOCKED");
    expect(mcpDlpFail.text).not.toContain(leakedSecret);
    expect(remoteRequests).toHaveLength(0);
    expect(hub.orchestrator.listExternalDelegationsForSession(coordSess.id)).toHaveLength(0);

    // 2. Custom peer DLP pattern in task summary blocked via REST (HTTP 422) with ZERO network calls
    const restDlpRes = await fetch(
      `${started.baseUrl}/api/v1/sessions/${encodeURIComponent(coordSess.id)}/federation/delegate-batch`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          peerId: "oss-peer",
          tasks: [
            { targetBot: "MaintainerBot", prompt: "Safe prompt 1" },
            {
              targetBot: "MaintainerBot",
              prompt: "Safe prompt 2",
              summary: "Mentions INTERNAL_PROJECT_CODENAME in summary",
            },
          ],
        }),
      },
    );
    expect(restDlpRes.status).toBe(422);
    const restDlpJson = (await restDlpRes.json()) as { error?: string };
    expect(restDlpJson.error).toBe("DLP_BLOCKED");
    expect(remoteRequests).toHaveLength(0);

    // 3. Disallowed targetBot in ANY task blocked BEFORE network call (HTTP 403)
    const badTargetRes = await fetch(
      `${started.baseUrl}/api/v1/sessions/${encodeURIComponent(coordSess.id)}/federation/delegate-batch`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          peerId: "oss-peer",
          tasks: [
            { targetBot: "MaintainerBot", prompt: "Valid target" },
            { targetBot: "ForbiddenBot", prompt: "Disallowed target" },
          ],
        }),
      },
    );
    expect(badTargetRes.status).toBe(403);
    expect(((await badTargetRes.json()) as { error?: string }).error).toBe(
      "FEDERATION_TARGET_BOT_NOT_ALLOWED",
    );
    expect(remoteRequests).toHaveLength(0);

    // 4. Disallowed caller bot blocked BEFORE network call (HTTP 403)
    const badCallerRes = await fetch(
      `${started.baseUrl}/api/v1/sessions/${encodeURIComponent(otherSess.id)}/federation/delegate-batch`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          peerId: "oss-peer",
          tasks: [{ targetBot: "MaintainerBot", prompt: "Should fail caller allowlist" }],
        }),
      },
    );
    expect(badCallerRes.status).toBe(403);
    expect(((await badCallerRes.json()) as { error?: string }).error).toBe(
      "FEDERATION_CALLER_NOT_ALLOWED",
    );
    expect(remoteRequests).toHaveLength(0);
  });

  it("dispatches concurrent batch tasks with bounded concurrency (<=4), shared auto batchKey, partial error reporting, and wait_all parent wakeup", async () => {
    const dir = makeTempDir("nous-fed-batch-concurrent");
    let currentInFlightTurns = 0;
    let maxInFlightTurns = 0;
    let remoteSessionCounter = 0;
    const capturedCallbacks = new Map<string, { url: string; token: string }>();

    const mockFederationFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/v1/bots")) {
        return new Response(
          JSON.stringify({
            bots: [{ id: "remote-bot-1", name: "MaintainerBot", slug: "maintainer-bot", homeDir: "/tmp" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/sessions")) {
        remoteSessionCounter += 1;
        return new Response(
          JSON.stringify({ session: { id: `rsess_${remoteSessionCounter}` } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      const turnMatch = /\/api\/v1\/sessions\/([^/]+)\/turns$/.exec(url);
      if (turnMatch) {
        const rsId = decodeURIComponent(turnMatch[1]!);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          userPrompt?: string;
          completionCallback?: { url: string; token: string };
        };
        currentInFlightTurns += 1;
        if (currentInFlightTurns > maxInFlightTurns) {
          maxInFlightTurns = currentInFlightTurns;
        }
        await new Promise((r) => setTimeout(r, 35));
        currentInFlightTurns -= 1;

        if (body.userPrompt?.includes("FORCE_REMOTE_500")) {
          return new Response(JSON.stringify({ error: "REMOTE_FAIL", message: "Simulated peer 500" }), {
            status: 500,
          });
        }
        if (body.completionCallback) {
          capturedCallbacks.set(rsId, body.completionCallback);
        }
        return new Response(
          JSON.stringify({ sessionId: rsId, runId: `rrun_${rsId}`, jobId: `rjob_${rsId}` }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const token = "batch-concurrent-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
      federationFetch: mockFederationFetch,
      federationPeers: [
        {
          id: "oss-peer",
          label: "OSS Peer Hub",
          targetProfile: "oss",
          hubUrl: "http://127.0.0.1:19998",
          resolvedToken: "peer-token-123",
          allowedBots: ["MaintainerBot"],
        },
      ],
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    const node = await connectMockNode({
      wsUrl: started.wsNodeUrl,
      nodeId: "node-local",
      allowedRoots: [dir],
    });

    const coordBot = hub.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const parentSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Parallel Ship" });

    // 1. Dispatch 6 tasks via MCP nous_federation_delegate_batch (no batchKey -> auto fedb_*)
    const batchRes = await callMcpTool(
      started.baseUrl,
      hub,
      parentSess.id,
      "nous_federation_delegate_batch",
      {
        peerId: "oss-peer",
        tasks: Array.from({ length: 6 }, (_, i) => ({
          targetBot: "MaintainerBot",
          title: `Track ${i + 1}`,
          prompt: `Implement track ${i + 1}`,
          branchName: `feat/track-${i + 1}`,
        })),
      },
    );
    expect(batchRes.isError).toBe(false);
    expect(batchRes.data?.toolCategory).toBe("delegate");
    expect(batchRes.data?.wakePolicy).toBe("wait_all");
    expect(String(batchRes.data?.batchKey ?? "")).toMatch(/^fedb_[a-f0-9]+$/);
    const delegations = (batchRes.data?.delegations ?? []) as Array<{
      externalDelegationId: string;
      remoteSessionId: string;
      delegation: { batchKey?: string; wakePolicy?: string };
    }>;
    expect(delegations).toHaveLength(6);
    expect(batchRes.data?.errors).toEqual([]);
    // Bounded concurrency 4: genuinely concurrent (>1) and strictly bounded (<=4)
    expect(maxInFlightTurns).toBeGreaterThan(1);
    expect(maxInFlightTurns).toBeLessThanOrEqual(4);
    for (const d of delegations) {
      expect(d.delegation.batchKey).toBe(batchRes.data?.batchKey);
      expect(d.delegation.wakePolicy).toBe("wait_all");
    }

    // 2. Verify wait_all barrier: completing first 5 tasks does NOT wake parent; 6th wakes parent ONCE
    for (let i = 0; i < 5; i++) {
      const d = delegations[i]!;
      const cb = capturedCallbacks.get(d.remoteSessionId)!;
      const cbRes = await fetch(cb.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cb.token}`,
        },
        body: JSON.stringify({
          status: "completed",
          summary: `Finished track ${i + 1}`,
        }),
      });
      expect(cbRes.status).toBe(200);
      const cbJson = (await cbRes.json()) as { wokeParent?: boolean };
      expect(cbJson.wokeParent).toBe(false);
    }
    expect(node.runTurns).toHaveLength(0);

    const lastDeleg = delegations[5]!;
    const lastCb = capturedCallbacks.get(lastDeleg.remoteSessionId)!;
    const lastCbRes = await fetch(lastCb.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${lastCb.token}`,
      },
      body: JSON.stringify({
        status: "completed",
        summary: "Finished track 6",
        prUrl: "https://github.com/example/nous/pull/99",
      }),
    });
    expect(lastCbRes.status).toBe(200);
    const lastCbJson = (await lastCbRes.json()) as { wokeParent?: boolean };
    expect(lastCbJson.wokeParent).toBe(true);
    await waitForCondition(() => node.runTurns.length === 1, {
      label: "parent wait_all wakeup turn delivered to mock node",
    });
    expect(node.runTurns).toHaveLength(1);
    expect(node.runTurns[0]!.userPrompt).toContain(String(batchRes.data?.batchKey));
    expect(node.runTurns[0]!.userPrompt).toContain("6/6 completed");

    // 3. REST POST /api/v1/sessions/:id/federation/delegate-batch supports explicit batchKey & partial errors
    const restBatchRes = await fetch(
      `${started.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate-batch`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          peerId: "oss-peer",
          batchKey: "explicit-batch-1",
          wakePolicy: "immediate",
          tasks: [
            { targetBot: "MaintainerBot", title: "Good Task", prompt: "Ship cleanly" },
            { targetBot: "MaintainerBot", title: "Broken Task", prompt: "FORCE_REMOTE_500" },
          ],
        }),
      },
    );
    expect(restBatchRes.status).toBe(201);
    const restBatchJson = (await restBatchRes.json()) as {
      toolCategory: string;
      batchKey: string;
      wakePolicy: string;
      delegations: unknown[];
      errors: Array<{ index: number; title: string; code: string }>;
    };
    expect(restBatchJson.toolCategory).toBe("delegate");
    expect(restBatchJson.batchKey).toBe("explicit-batch-1");
    expect(restBatchJson.wakePolicy).toBe("immediate");
    expect(restBatchJson.delegations).toHaveLength(1);
    expect(restBatchJson.errors).toHaveLength(1);
    expect(restBatchJson.errors[0]!.index).toBe(1);
    expect(restBatchJson.errors[0]!.title).toBe("Broken Task");
  });

  it("fires federation_completed observer hooks exactly once (idempotent on duplicate callbacks), interpolates {{event.*}} into run_recipe inputs, filters via inputPattern, and covers track & reconcile paths", async () => {
    const dir = makeTempDir("nous-fed-hooks");
    const webhookDeliveries: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockWebhookFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      webhookDeliveries.push({
        url: typeof input === "string" ? input : input.toString(),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const mockReconcileFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/events?")) {
        return new Response(
          JSON.stringify({
            events: [
              {
                kind: "assistant_final",
                payload: { finalText: "Merged https://github.com/example/nous/pull/777" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          session: { id: "rs_stale_1", status: "idle", stepCount: 5, branchName: "feat/reconciled" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const token = "fed-hooks-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
      hookWebhookFetch: mockWebhookFetch,
      federationFetch: mockReconcileFetch,
      federationPeers: [
        {
          id: "oss-peer",
          label: "OSS Peer Hub",
          targetProfile: "oss",
          hubUrl: "http://127.0.0.1:19997",
          resolvedToken: "peer-token-456",
        },
      ],
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };

    await connectMockNode({ wsUrl: started.wsNodeUrl, nodeId: "node-local", allowedRoots: [dir] });

    const workerBot = hub.orchestrator.createBot({
      name: "DeployBot",
      defaultNodeId: "node-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const parentSess = hub.orchestrator.createSession({ botId: workerBot.id, title: "Release Coord" });
    const ws = hub.orchestrator.createWorkstream({
      title: "Release WS",
      coordinatorBotId: workerBot.id,
      briefMd: "Track release",
    });
    hub.orchestrator.bindSessionToWorkstream(parentSess.id, ws.id);

    // 1. Guard hooks MUST strictly reject federation_completed, workstream_archived, workflow_stage_failed
    for (const ev of ["federation_completed", "workstream_archived", "workflow_stage_failed"] as const) {
      const badRes = await fetch(`${started.baseUrl}/api/v1/hooks`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          id: `guard-reject-${ev}`,
          kind: "guard",
          events: [ev],
          decision: "deny",
        }),
      });
      expect(badRes.status).toBe(400);
    }

    // 2. Save recipe that expects interpolated inputs
    await hub.knowledge.saveRecipe({
      slug: "post-merge-deploy",
      name: "Post-Merge Deploy",
      description: "Deploys after cross-hub PR completes",
      inputs: [
        { key: "prUrl", label: "PR URL", type: "string", required: true },
        { key: "mergeSha", label: "Merge SHA", type: "string", required: true },
        { key: "changedAreas", label: "Changed Areas", type: "string", required: false },
        { key: "peerId", label: "Peer ID", type: "string", required: false },
        { key: "dryRun", label: "Dry Run", type: "boolean", required: false },
      ],
      stages: [
        {
          id: "deploy",
          name: "Deploy",
          botSlug: workerBot.slug,
          promptTemplate: "Deploy {{inputs.mergeSha}} from {{inputs.prUrl}} ({{inputs.changedAreas}})",
        },
      ],
    });

    // 3. Register run_recipe observer hook filtered on `"status":"completed"` + webhook observer hook
    const recipeHookRes = await fetch(`${started.baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "obs-fed-deploy",
        kind: "observer",
        handlerType: "run_recipe",
        events: ["federation_completed"],
        inputPattern: '"status":"completed"',
        recipeConfig: {
          recipeSlug: "post-merge-deploy",
          cooldownMs: 100,
          inputs: {
            prUrl: "{{event.prUrl}}",
            mergeSha: "{{event.mergeSha}}",
            changedAreas: "{{event.changedAreas}}",
            peerId: "{{event.peerId}}",
            dryRun: false,
          },
        },
      }),
    });
    expect(recipeHookRes.status).toBe(201);

    const webhookHookRes = await fetch(`${started.baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "obs-fed-webhook",
        kind: "observer",
        handlerType: "webhook",
        events: ["federation_completed"],
        webhookUrl: "http://127.0.0.1:18999/hook",
      }),
    });
    expect(webhookHookRes.status).toBe(201);

    // 4. Create external delegation & send non-terminal "running" callback -> NO hook fires
    const created = hub.orchestrator.createExternalDelegation({
      parentSessionId: parentSess.id,
      workstreamId: ws.id,
      targetHubLabel: "OSS Peer Hub",
      targetProfile: "oss",
      targetBotName: "MaintainerBot",
      remoteSessionId: "rs_hook_1",
      remoteHubUrl: "http://127.0.0.1:19997",
      title: "Ship batch federation",
      branchName: "feat/batch-fed",
      status: "running",
      stepCount: 0,
      wakePolicy: "immediate",
      wakeParentOnComplete: false,
    });
    const cbUrl = `${started.baseUrl}/api/v1/federation/callbacks/${encodeURIComponent(created.record.id)}`;

    const runningRes = await fetch(cbUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({ status: "running", stepCount: 2, summary: "Running tests..." }),
    });
    expect(runningRes.status).toBe(200);
    await hub.hooks.flushObservers();
    expect(hub.orchestrator.listWorkflowRuns({ recipeSlug: "post-merge-deploy" })).toHaveLength(0);
    expect(webhookDeliveries).toHaveLength(0);

    // 5. First terminal "completed" callback with mergeSha, changedAreas & a secret in summary
    const rawSecret = ["sk", "ant", "secretvalue1234567890"].join("-");
    const doneRes1 = await fetch(cbUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "completed",
        stepCount: 5,
        prUrl: "https://github.com/example/nous/pull/142",
        mergeSha: "deadbeef12345678",
        changedAreas: ["apps/hub", "packages/protocol"],
        summary: `PR merged cleanly (ignore leaked ${rawSecret})`,
      }),
    });
    expect(doneRes1.status).toBe(200);
    await hub.hooks.flushObservers();

    const runsAfter1 = hub.orchestrator.listWorkflowRuns({ recipeSlug: "post-merge-deploy" });
    expect(runsAfter1).toHaveLength(1);
    expect(runsAfter1[0]!.inputs).toEqual({
      prUrl: "https://github.com/example/nous/pull/142",
      mergeSha: "deadbeef12345678",
      changedAreas: "apps/hub, packages/protocol",
      peerId: "oss-peer",
      dryRun: false,
    });
    // Stored hook template remains unmutated
    expect(hub.hooks.getHook("obs-fed-deploy")?.recipeConfig?.inputs?.prUrl).toBe("{{event.prUrl}}");

    expect(webhookDeliveries).toHaveLength(1);
    const whPayload = (webhookDeliveries[0]!.body.payload ?? {}) as Record<string, unknown>;
    expect(whPayload.externalDelegationId).toBe(created.record.id);
    expect(whPayload.peerId).toBe("oss-peer");
    expect(whPayload.targetProfile).toBe("oss");
    expect(whPayload.targetBotName).toBe("MaintainerBot");
    expect(whPayload.remoteSessionId).toBe("rs_hook_1");
    expect(whPayload.status).toBe("completed");
    expect(whPayload.branchName).toBe("feat/batch-fed");
    expect(whPayload.prUrl).toBe("https://github.com/example/nous/pull/142");
    expect(whPayload.mergeSha).toBe("deadbeef12345678");
    expect(whPayload.changedAreas).toEqual(["apps/hub", "packages/protocol"]);
    expect(whPayload.workstreamId).toBe(ws.id);
    expect(whPayload.parentSessionId).toBe(parentSess.id);
    expect(String(whPayload.summary ?? "")).not.toContain(rawSecret);

    // 6. Duplicate terminal callback -> idempotent (NO second recipe run, NO second webhook)
    const doneRes2 = await fetch(cbUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "completed",
        stepCount: 5,
        prUrl: "https://github.com/example/nous/pull/142",
        mergeSha: "deadbeef12345678",
      }),
    });
    expect(doneRes2.status).toBe(200);
    await hub.hooks.flushObservers();
    expect(hub.orchestrator.listWorkflowRuns({ recipeSlug: "post-merge-deploy" })).toHaveLength(1);
    expect(webhookDeliveries).toHaveLength(1);

    // 7. Failed delegation via nous_external_delegation_track: filtered out by inputPattern for recipe, received by webhook ONCE
    const tracked = await callMcpTool(
      started.baseUrl,
      hub,
      parentSess.id,
      "nous_external_delegation_track",
      {
        targetHubLabel: "OSS Peer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rs_track_2",
        remoteHubUrl: "http://127.0.0.1:19997",
        title: "Failed track test",
        status: "running",
        wakeParentOnComplete: false,
      },
    );
    expect(tracked.isError).toBe(false);
    const trackedId = String(tracked.data?.externalDelegationId);

    const trackFail1 = await callMcpTool(
      started.baseUrl,
      hub,
      parentSess.id,
      "nous_external_delegation_track",
      {
        externalDelegationId: trackedId,
        status: "failed",
        summary: "CI timed out",
        changedAreas: ["apps/hub"],
      },
    );
    expect(trackFail1.isError).toBe(false);
    await hub.hooks.flushObservers();
    // Recipe hook did NOT fire because inputPattern requires "status":"completed"
    expect(hub.orchestrator.listWorkflowRuns({ recipeSlug: "post-merge-deploy" })).toHaveLength(1);
    // Webhook hook DID fire once for failed status
    expect(webhookDeliveries).toHaveLength(2);
    expect((webhookDeliveries[1]!.body.payload as Record<string, unknown>).status).toBe("failed");

    // Duplicate update via track tool -> idempotent, still 2 webhook deliveries
    await callMcpTool(started.baseUrl, hub, parentSess.id, "nous_external_delegation_track", {
      externalDelegationId: trackedId,
      status: "failed",
      summary: "Duplicate update",
    });
    await hub.hooks.flushObservers();
    expect(webhookDeliveries).toHaveLength(2);

    // 8. Liveness reconcile transition emits federation_completed observer hook
    const stale = hub.orchestrator.createExternalDelegation({
      parentSessionId: parentSess.id,
      workstreamId: ws.id,
      targetHubLabel: "OSS Peer Hub",
      targetProfile: "oss",
      targetBotName: "MaintainerBot",
      remoteSessionId: "rs_stale_1",
      remoteHubUrl: "http://127.0.0.1:19997",
      title: "Stale delegation",
      status: "running",
      stepCount: 0,
      wakePolicy: "immediate",
      wakeParentOnComplete: false,
    });
    // Reconcile with threshold 0 so it immediately probes mockReconcileFetch
    const reconcileSummary = await hub.reconcileStaleExternalDelegations({
      staleThresholdMs: 0,
      now: Date.now() + 5_000,
    });
    expect(reconcileSummary.reconciledIds).toContain(stale.record.id);
    await hub.hooks.flushObservers();
    expect(webhookDeliveries).toHaveLength(3);
    expect((webhookDeliveries[2]!.body.payload as Record<string, unknown>).externalDelegationId).toBe(
      stale.record.id,
    );
    expect((webhookDeliveries[2]!.body.payload as Record<string, unknown>).prUrl).toBe(
      "https://github.com/example/nous/pull/777",
    );
  });

  it("emits workstream_archived observer hook via REST and MCP archive with redacted payload and {{event.*}} recipe interpolation", async () => {
    const dir = makeTempDir("nous-ws-archive-hook");
    const token = "ws-archive-hook-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };

    await connectMockNode({ wsUrl: started.wsNodeUrl, nodeId: "node-local", allowedRoots: [dir] });

    const coordBot = hub.orchestrator.createBot({
      name: "CleanupBot",
      defaultNodeId: "node-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    await hub.knowledge.saveRecipe({
      slug: "worktree-cleanup",
      name: "Worktree Cleanup",
      description: "Cleans up archived workstream resources",
      inputs: [
        { key: "workstreamId", label: "Workstream ID", type: "string", required: true },
        { key: "title", label: "Title", type: "string", required: true },
        { key: "activeWorktreeCount", label: "Active Worktrees", type: "string", required: false },
      ],
      stages: [
        {
          id: "cleanup",
          name: "Cleanup",
          botSlug: coordBot.slug,
          promptTemplate: "Clean {{inputs.workstreamId}} ({{inputs.title}}, worktrees={{inputs.activeWorktreeCount}})",
        },
      ],
    });

    const observedEvents: Array<Record<string, unknown>> = [];
    hub.hooks.registerHook(
      {
        id: "local-ws-archive-observer",
        kind: "observer",
        handlerType: "local",
        events: ["workstream_archived"],
      },
      {
        localObserver: (ctx) => {
          observedEvents.push(ctx.payload ?? {});
        },
      },
    );

    const recipeHookRes = await fetch(`${started.baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "obs-ws-cleanup-recipe",
        kind: "observer",
        handlerType: "run_recipe",
        events: ["workstream_archived"],
        recipeConfig: {
          recipeSlug: "worktree-cleanup",
          cooldownMs: 100,
          inputs: {
            workstreamId: "{{event.workstreamId}}",
            title: "{{event.title}}",
            activeWorktreeCount: "{{event.activeWorktreeCount}}",
          },
        },
      }),
    });
    expect(recipeHookRes.status).toBe(201);

    // 1. Archive workstream #1 via REST with 2 non-cleaned worktrees
    const ws1 = hub.orchestrator.createWorkstream({
      title: "Feature Alpha",
      coordinatorBotId: coordBot.id,
      briefMd: "Alpha work",
    });
    hub.orchestrator.recordWorktree({
      nodeId: "node-local",
      workstreamId: ws1.id,
      repoPath: dir,
      worktreePath: join(dir, "wt-1"),
      branch: "feat/alpha-1",
      baseRef: "main",
      cowStrategy: "none",
      status: "active",
    });
    hub.orchestrator.recordWorktree({
      nodeId: "node-local",
      workstreamId: ws1.id,
      repoPath: dir,
      worktreePath: join(dir, "wt-2"),
      branch: "feat/alpha-2",
      baseRef: "main",
      cowStrategy: "none",
      status: "active",
    });

    const archRes = await fetch(
      `${started.baseUrl}/api/v1/workstreams/${encodeURIComponent(ws1.id)}/archive`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          closureSummary: "Shipped Feature Alpha cleanly.",
          closeSessions: true,
        }),
      },
    );
    expect(archRes.status).toBe(200);
    await hub.hooks.flushObservers();

    expect(observedEvents).toHaveLength(1);
    expect(observedEvents[0]).toMatchObject({
      workstreamId: ws1.id,
      title: "Feature Alpha",
      closureSummary: "Shipped Feature Alpha cleanly.",
      activeWorktreeCount: 2,
    });
    expect(typeof observedEvents[0]!.archivedAt).toBe("number");

    const runs = hub.orchestrator.listWorkflowRuns({ recipeSlug: "worktree-cleanup" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.inputs).toEqual({
      workstreamId: ws1.id,
      title: "Feature Alpha",
      activeWorktreeCount: "2",
    });

    // Re-archiving already-archived ws1 via REST does NOT emit duplicate event
    const archAgainRes = await fetch(
      `${started.baseUrl}/api/v1/workstreams/${encodeURIComponent(ws1.id)}/archive`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ closureSummary: "Duplicate archive" }),
      },
    );
    expect(archAgainRes.status).toBe(200);
    await hub.hooks.flushObservers();
    expect(observedEvents).toHaveLength(1);

    // 2. Archive workstream #2 via MCP tool nous_workstream_archive
    const ws2 = hub.orchestrator.createWorkstream({
      title: "Feature Beta",
      coordinatorBotId: coordBot.id,
      briefMd: "Beta work",
    });
    const coordSess = hub.orchestrator.createSession({
      botId: coordBot.id,
      workstreamId: ws2.id,
      title: "Beta Coord",
    });
    const mcpArch = await callMcpTool(
      started.baseUrl,
      hub,
      coordSess.id,
      "nous_workstream_archive",
      {
        workstreamId: ws2.id,
        closureSummary: "Shipped Feature Beta via MCP.",
      },
    );
    expect(mcpArch.isError).toBe(false);
    await hub.hooks.flushObservers();

    expect(observedEvents).toHaveLength(2);
    expect(observedEvents[1]).toMatchObject({
      workstreamId: ws2.id,
      title: "Feature Beta",
      closureSummary: "Shipped Feature Beta via MCP.",
      activeWorktreeCount: 0,
    });
  });

  it("interpolateRecipeHookInputs handles missing fields, nested paths, prototype-pollution guards, and non-string values safely", () => {
    const out = interpolateRecipeHookInputs(
      {
        prUrl: "{{event.prUrl}}",
        missing: "{{event.nonExistent}}",
        proto: "{{event.__proto__.polluted}}",
        ctor: "{{event.constructor.name}}",
        nested: "{{event.meta.env}}",
        eventName: "{{event.eventName}}",
        retries: 3,
        force: true,
      },
      {
        eventName: "federation_completed",
        sessionId: "sess-1",
        payload: {
          prUrl: "https://github.com/example/nous/pull/5",
          meta: { env: "staging" },
        },
      },
    );
    expect(out).toEqual({
      prUrl: "https://github.com/example/nous/pull/5",
      missing: "",
      proto: "",
      ctor: "",
      nested: "staging",
      eventName: "federation_completed",
      retries: 3,
      force: true,
    });
  });
});
