import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { assertNoSecrets } from "@nous/knowledge";
import type { OutboundResponse } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import {
  compareSemver,
  HUB_VERSION,
  HubServer,
  isDisallowedUpdateIp,
  isUnderRemoteRoot,
  normalizeRemotePath,
  parseSafeUpdateEndpointUrl,
} from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface UiFrame {
  scope: string;
  event: Record<string, unknown>;
}

describe("v0.7.2 HubServer hardening, Plan Bar, Workstream v2, Repo Files & Observatory filters", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function connectUiSocket(
    baseUrl: string,
    apiToken: string,
  ): Promise<{ ws: WebSocket; frames: UiFrame[]; waitFor: (pred: (f: UiFrame) => boolean, timeoutMs?: number) => Promise<UiFrame> }> {
    const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(apiToken)}`;
    const frames: UiFrame[] = [];
    const waiters: Array<{ pred: (f: UiFrame) => boolean; resolve: (f: UiFrame) => void }> = [];

    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    // Attach message listener BEFORE awaiting open (prevent immediate-frame race)
    const helloPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("/ws/ui hello timeout")), 5000);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf-8")) as UiFrame;
        frames.push(parsed);
        if (parsed.scope === "system" && parsed.event?.type === "hello") {
          clearTimeout(timer);
          resolve();
        }
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      });
      ws.on("error", reject);
    });
    await helloPromise;

    const waitFor = (pred: (f: UiFrame) => boolean, timeoutMs = 4000): Promise<UiFrame> => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<UiFrame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for UI frame")), timeoutMs);
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolve(f);
          },
        });
      });
    };

    return { ws, frames, waitFor };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    agentVersion?: string;
    keyPair?: { publicKeyPem: string; privateKeyPem: string };
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{
    ws: WebSocket;
    keyPair: { publicKeyPem: string; privateKeyPem: string };
    calls: Array<{ method: string; params: Record<string, unknown> }>;
  }> {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5000);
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
                ...(opts.agentVersion ? { agentVersion: opts.agentVersion } : {}),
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
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = opts.onRpc ? await opts.onRpc(msg.method, params) : { ok: true };
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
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
      ws.on("error", reject);
    });

    return { ws, keyPair, calls };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: unknown }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    const text = body.result.content[0]?.text ?? "";
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { isError: body.result.isError, text, data };
  }

  it("[PR-A-P0-1/4/5/9 & P2] enforces live-diff 400 + mergeBaseOid, session delete UI broadcast, /turns 400 validation, structured approvals, 315s revival, and /updates/latest offline degradation", async () => {
    const dir = makeDir("nous-v072-pra");
    const allowedRoot = join(dir, "workspace");
    const repoDir = join(allowedRoot, "repo-a");
    mkdirSync(repoDir, { recursive: true });

    // Local loopback server (must NEVER be hit by /api/v1/updates/latest SSRF attempts)
    let loopbackUpdaterHits = 0;
    const mockUpdater = createServer((_req, res) => {
      loopbackUpdaterHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "9.9.9" }));
    });
    await new Promise<void>((resolve) => mockUpdater.listen(0, "127.0.0.1", resolve));
    const updaterPort = (mockUpdater.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockUpdater.close(() => resolve());
        }),
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      updateManifestUrl: "https://releases.example.test/broken.json",
      updateDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      updateFetch: (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u === "https://releases.example.test/latest.json") {
          return new Response(
            JSON.stringify({
              version: "9.9.9",
              notes: "Test mirror release",
              pub_date: "2026-12-24T00:00:00Z",
              releaseUrl: "https://example.invalid/releases/v9.9.9",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("upstream unavailable", { status: 503 });
      }) as typeof fetch,
    });
    cleanups.push(() => hub.stop());

    // Register mock IM channel adapter to verify matchedRule/matchedSnippet in IM approval cards
    const channelDeliveries: OutboundResponse[] = [];
    const mockAdapter: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 16_384,
      },
      start: async () => {},
      stop: async () => {},
      send: async (response) => {
        channelDeliveries.push(response);
        return { externalMessageId: `msg_${channelDeliveries.length}` };
      },
    };
    hub.registerChannel(mockAdapter);

    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const missingPath = join(allowedRoot, "non-existent-wt");
    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-alpha",
      allowedRoots: [allowedRoot],
      agentVersion: "0.7.1",
      onRpc: (method, params) => {
        if (method === "worktree.live_diff") {
          if (params.worktreePath === missingPath) {
            throw new Error(`ENOENT: no such file or directory, stat '${missingPath}'`);
          }
          return {
            diff: "diff --git a/a.ts b/a.ts\n+const ok = 1;\n",
            mode: params.mode,
            baseRef: "main",
            mergeBaseOid: "deadbeef1234567",
            truncated: false,
          };
        }
        return { ok: true };
      },
    });

    // 1. Live diff: forwards mergeBaseOid, returns clean 400 on outside-allowed-roots / cross-OS / non-existent path
    const okDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(repoDir)}&mode=vs_base&base=main`,
      { headers },
    );
    expect(okDiffRes.status).toBe(200);
    const okDiff = (await okDiffRes.json()) as { mergeBaseOid?: string; diff: string };
    expect(okDiff.mergeBaseOid).toBe("deadbeef1234567");

    const outsidePath = join(dir, "other-root", "repo");
    const outsideDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(outsidePath)}`,
      { headers },
    );
    expect(outsideDiffRes.status).toBe(400);
    expect(((await outsideDiffRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const crossOsPath = HOST_PLATFORM === "win32" ? "/Users/dev/cross-node-repo" : "C:\\Users\\dev\\cross-node-repo";
    const crossOsRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(crossOsPath)}`,
      { headers },
    );
    expect(crossOsRes.status).toBe(400);
    expect(((await crossOsRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const missingDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(missingPath)}`,
      { headers },
    );
    expect(missingDiffRes.status).toBe(400);
    expect(((await missingDiffRes.json()) as { error: string }).error).toBe("INVALID_WORKTREE_PATH");

    // 2. Strict Zod validation on POST /api/v1/sessions/:id/turns
    const bot = hub.orchestrator.createBot({
      name: "alpha-bot",
      defaultNodeId: "node-alpha",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: repoDir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    for (const badBody of [
      JSON.stringify({}),
      JSON.stringify({ userPrompt: "" }),
      JSON.stringify({ userPrompt: "   \n\t  " }),
      JSON.stringify({ userPrompt: 42 }),
      "{broken-json",
    ]) {
      const r = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
        method: "POST",
        headers,
        body: badBody,
      });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe("INVALID_REQUEST");
    }

    // 3. Structured L2 approval fields (matchedRule & matchedSnippet) via WS, /approvals, /inbox, /needs-you, and IM card
    hub.orchestrator.upsertChannelBinding("mock-im", "conv-42", sess.id, { conversationKey: "conv-42" });
    const approvalFramePromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "approval_req",
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "control",
        method: "policy.approval_request",
        params: {
          approvalId: "appr_v072_1",
          sessionId: sess.id,
          runId: "run_1",
          generation: sess.generation,
          source: "acp_permission_request",
          level: "L2",
          toolName: "bash",
          summary: "Destructive command detected",
          commandPreview: "echo hi\nrm -rf /var/data\necho done",
          matchedRule: "destructive_rm_rf",
          matchedSnippet: "rm -rf /var/data",
          createdAt: Date.now(),
        },
      }),
    );

    const approvalFrame = await approvalFramePromise;
    const approvalPayload = approvalFrame.event.payload as {
      matchedRule?: string;
      matchedSnippet?: string;
    };
    expect(approvalPayload.matchedRule).toBe("destructive_rm_rf");
    expect(approvalPayload.matchedSnippet).toBe("rm -rf /var/data");

    const approvalsRes = await fetch(`${info.baseUrl}/api/v1/approvals`, { headers });
    expect(approvalsRes.status).toBe(200);
    const approvalsJson = (await approvalsRes.json()) as {
      approvals: Array<{ approvalId: string; matchedRule?: string; matchedSnippet?: string }>;
    };
    expect(approvalsJson.approvals[0]?.approvalId).toBe("appr_v072_1");
    expect(approvalsJson.approvals[0]?.matchedRule).toBe("destructive_rm_rf");
    expect(approvalsJson.approvals[0]?.matchedSnippet).toBe("rm -rf /var/data");

    const inboxRes = await fetch(`${info.baseUrl}/api/v1/inbox`, { headers });
    expect(inboxRes.status).toBe(200);
    const inboxJson = (await inboxRes.json()) as {
      pendingApprovals: Array<{ matchedRule?: string; matchedSnippet?: string }>;
    };
    expect(inboxJson.pendingApprovals[0]?.matchedRule).toBe("destructive_rm_rf");
    expect(inboxJson.pendingApprovals[0]?.matchedSnippet).toBe("rm -rf /var/data");

    // Wait for outbox channel delivery and verify matchedRule + matchedSnippet in IM markdown
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (channelDeliveries.length > 0) return resolve();
        if (Date.now() > deadline) return reject(new Error("Timed out waiting for IM approval card"));
        setTimeout(poll, 25);
      };
      poll();
    });
    expect(channelDeliveries[0]?.markdown).toContain("destructive_rm_rf");
    expect(channelDeliveries[0]?.markdown).toContain("rm -rf /var/data");

    // 4. DELETE /api/v1/sessions/:id immediately broadcasts session_deleted + approvals_updated
    const delEvtPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_deleted",
    );
    const apprUpdPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "approvals_updated",
    );
    const delRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    const delEvt = await delEvtPromise;
    expect((delEvt.event.payload as { sessionId: string; cancelledApprovals: string[] }).sessionId).toBe(
      sess.id,
    );
    expect(
      (delEvt.event.payload as { cancelledApprovals: string[] }).cancelledApprovals,
    ).toContain("appr_v072_1");
    const apprUpd = await apprUpdPromise;
    expect(
      (apprUpd.event.payload as { cancelledApprovals: string[] }).cancelledApprovals,
    ).toContain("appr_v072_1");

    // 5. Revival window 315s: dead control effect 305s old is revived upon node reconnect!
    const reviveSess = hub.orchestrator.createSession({ botId: bot.id });
    const deadTime = Date.now() - 305_000;
    hub.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, effect_type, target, session_id, run_id, generation, payload_json, status, attempts, next_retry_at, last_error, created_at, updated_at)
         VALUES (?, 'control', 'policy.approval_resolve', ?, ?, NULL, 1, ?, 'dead', 5, 0, 'offline', ?, ?)`,
      )
      .run(
        "eff_revive_305s",
        "node-alpha",
        reviveSess.id,
        JSON.stringify({
          approvalId: "appr_revive",
          sessionId: reviveSess.id,
          generation: 1,
          decision: "allow_once",
          resolvedBy: "owner",
          resolvedAt: deadTime,
        }),
        deadTime,
        deadTime,
      );

    // Reconnect node-alpha with same keyPair -> triggers 315s revival!
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-alpha",
      allowedRoots: [allowedRoot],
      keyPair: node.keyPair,
    });
    const effRow = hub.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE id = ?")
      .get("eff_revive_305s") as { status: string };
    expect(effRow.status).not.toBe("dead");

    // 6. GET /api/v1/updates/latest: graceful HTTP 200 offline degradation + safe ?endpoint mirror support
    const offlineUpdRes = await fetch(`${info.baseUrl}/api/v1/updates/latest?force=1`, { headers });
    expect(offlineUpdRes.status).toBe(200);
    const offlineUpd = (await offlineUpdRes.json()) as {
      available: boolean;
      checkFailed: boolean;
      reason: string;
      currentVersion: string;
      latestVersion: string | null;
    };
    expect(offlineUpd.available).toBe(false);
    expect(offlineUpd.checkFailed).toBe(true);
    expect(offlineUpd.reason).toBe("offline_or_unreachable");
    expect(offlineUpd.currentVersion).toBe(HUB_VERSION);
    expect(offlineUpd.latestVersion).toBeNull();

    const mirrorUrl = "https://releases.example.test/latest.json";
    const mirrorRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent(mirrorUrl)}`,
      { headers },
    );
    expect(mirrorRes.status).toBe(200);
    const mirrorJson = (await mirrorRes.json()) as {
      available: boolean;
      checkFailed: boolean;
      version: string;
      latestVersion: string;
      currentVersion: string;
    };
    expect(mirrorJson.available).toBe(true);
    expect(mirrorJson.checkFailed).toBe(false);
    expect(mirrorJson.version).toBe("9.9.9");
    expect(mirrorJson.latestVersion).toBe("9.9.9");
    expect(mirrorJson.currentVersion).toBe(HUB_VERSION);

    const loopbackSsrfRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent(`http://127.0.0.1:${updaterPort}/latest.json`)}`,
      { headers },
    );
    expect(loopbackSsrfRes.status).toBe(400);
    expect(((await loopbackSsrfRes.json()) as { error: string }).error).toBe(
      "INVALID_UPDATER_ENDPOINT",
    );
    expect(loopbackUpdaterHits).toBe(0);

    const badEndpointRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?endpoint=${encodeURIComponent("file:///etc/passwd")}`,
      { headers },
    );
    expect(badEndpointRes.status).toBe(400);
    expect(((await badEndpointRes.json()) as { error: string }).error).toBe(
      "INVALID_UPDATER_ENDPOINT",
    );
  });

  it("[PR-B-1/2 & PR-B-3 #7] forwards durable plan_update, exposes session v2 fields, runs workstream v2 MCP tools, multi-bot doc ownership, closure synthesis, and beforeSeq pagination", async () => {
    const dir = makeDir("nous-v072-prb");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);
    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-work",
      allowedRoots: [dir],
    });

    const coordBot = hub.orchestrator.createBot({
      name: "lead-bot",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerABot = hub.orchestrator.createBot({
      name: "worker-a",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerBBot = hub.orchestrator.createBot({
      name: "worker-b",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const guestBot = hub.orchestrator.createBot({
      name: "guest-l0",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });

    const rootSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Lead session" });
    const childSess = hub.orchestrator.createSession({
      botId: workerABot.id,
      parentSessionId: rootSess.id,
      title: "Worker A child",
    });
    const unrelatedSess = hub.orchestrator.createSession({
      botId: workerBBot.id,
      title: "Unrelated worker B",
    });
    const guestSess = hub.orchestrator.createSession({ botId: guestBot.id });

    // 1. Durable plan_update forwarded over /ws/ui + exposed on GET /sessions & GET /sessions/:id
    const turnReceipt = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "plan-turn-1",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Run plan steps",
    });
    const planFramePromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "plan_update" && f.event.sessionId === rootSess.id,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId: rootSess.id,
          runId: turnReceipt.runId,
          generation: turnReceipt.generation,
          seq: 1,
          event: {
            type: "plan_update",
            planId: "plan-1",
            source: "acp",
            entries: [
              { content: "Inspect schema", status: "completed", priority: "high" },
              { content: "Implement endpoint", status: "in_progress", priority: "high" },
              { content: "Run verification", status: "pending", priority: "medium" },
            ],
          },
        },
      }),
    );
    const planFrame = await planFramePromise;
    const planPayload = planFrame.event.payload as { snapshot?: { entries: unknown[] } };
    expect(planPayload.snapshot?.entries).toHaveLength(3);

    const getSessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${rootSess.id}`, { headers });
    expect(getSessRes.status).toBe(200);
    const getSessJson = (await getSessRes.json()) as {
      session: {
        latestPlan?: { entries: unknown[] } | null;
        rolledOverTo?: string | null;
        lastTurnContextTokens?: number | null;
      };
    };
    expect(getSessJson.session.latestPlan?.entries).toHaveLength(3);
    expect("rolledOverTo" in getSessJson.session).toBe(true);
    expect("lastTurnContextTokens" in getSessJson.session).toBe(true);

    const listSessRes = await fetch(`${info.baseUrl}/api/v1/sessions`, { headers });
    const listSessJson = (await listSessRes.json()) as {
      sessions: Array<{ id: string; latestPlan?: { entries: unknown[] } | null }>;
    };
    expect(listSessJson.sessions.find((s) => s.id === rootSess.id)?.latestPlan?.entries).toHaveLength(3);

    // Finish rootSess turn cleanly so we can test archive behavior later
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      event: {
        type: "done",
        finalText:
          "Final architecture shipped cleanly.\n\n## Friction\n- Symptom: SQLite lock contention on batch write\n- Root Cause: Concurrent unbatched inserts\n- Fix: Wrap multi-row writes in a single SQLite transaction",
      },
    });

    // 2. nous_workstream_create (L1): L0 blocked, secret blocked, valid call creates + binds subtree + broadcasts UI
    const l0Create = await callMcpTool(info.baseUrl, hub, guestSess.id, "nous_workstream_create", {
      title: "Blocked L0",
    });
    expect(l0Create.isError).toBe(true);
    expect(l0Create.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const secretCreate = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_create", {
      title: "Safe Title",
      briefMd: "token: ghp_1234567890abcdefghij1234567890",
    });
    expect(secretCreate.isError).toBe(true);
    expect(secretCreate.text).toMatch(/secret/i);

    const wsCreatedUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "workstream_updated",
    );
    const createdMcp = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_create", {
      title: "Cross-Platform Taskbar Refactor",
      phase: "planning",
      briefMd: "# Goals\n- Unify plan bar\n- Harden multi-bot workstream docs",
      tags: ["v072", "ux"],
    });
    expect(createdMcp.isError).toBe(false);
    const createdData = createdMcp.data as {
      workstream: { id: string; coordinatorBotId: string; phase: string };
      boundSessionIds: string[];
    };
    expect(createdData.workstream.coordinatorBotId).toBe(coordBot.id);
    expect(createdData.workstream.phase).toBe("planning");
    expect(createdData.boundSessionIds).toContain(rootSess.id);
    expect(createdData.boundSessionIds).toContain(childSess.id);
    await wsCreatedUiPromise;

    const wsId = createdData.workstream.id;

    // 3. Multi-bot workstream_docs collaboration & DOC_OWNED_BY_ANOTHER_BOT ownership guard
    // Worker A (bound via subtree) CAN create its own doc
    const workerADoc = await callMcpTool(info.baseUrl, hub, childSess.id, "nous_workstream_write_doc", {
      slug: "api-plan",
      title: "API Plan",
      contentMd: "Detailed endpoint contract and pagination cursors.\n- 注意: always validate beforeSeq as integer.",
    });
    expect(workerADoc.isError).toBe(false);
    expect((workerADoc.data as { doc: { authorBotId: string } }).doc.authorBotId).toBe(workerABot.id);

    // Worker A CANNOT overwrite briefMd (single-writer)
    const workerABrief = await callMcpTool(info.baseUrl, hub, childSess.id, "nous_workstream_update_brief", {
      briefMd: "hijack",
    });
    expect(workerABrief.isError).toBe(true);
    expect(workerABrief.text).toContain("WORKSTREAM_SINGLE_WRITER_VIOLATION");

    // nous_workstream_bind_session rejects unrelated cross-bot session
    const badBind = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_bind_session", {
      workstreamId: wsId,
      sessionId: unrelatedSess.id,
    });
    expect(badBind.isError).toBe(true);
    expect(badBind.text).toContain("FORBIDDEN_SESSION_ACCESS");

    // Bind unrelatedSess via REST POST /api/v1/workstreams/:id/sessions/bind (owner action)
    const restBindRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${wsId}/sessions/bind`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: unrelatedSess.id, includeSubtree: true }),
    });
    expect(restBindRes.status).toBe(200);
    expect(((await restBindRes.json()) as { updatedSessionIds: string[] }).updatedSessionIds).toContain(
      unrelatedSess.id,
    );

    // Worker B (now bound) CANNOT overwrite Worker A's doc -> DOC_OWNED_BY_ANOTHER_BOT
    const workerBClobber = await callMcpTool(info.baseUrl, hub, unrelatedSess.id, "nous_workstream_write_doc", {
      slug: "api-plan",
      title: "Overwritten by B",
      contentMd: "clobbered",
    });
    expect(workerBClobber.isError).toBe(true);
    expect(workerBClobber.text).toContain("DOC_OWNED_BY_ANOTHER_BOT");

    // Worker B CAN create its own distinct doc
    const workerBOwnDoc = await callMcpTool(info.baseUrl, hub, unrelatedSess.id, "nous_workstream_write_doc", {
      slug: "qa-checklist",
      title: "QA Checklist",
      contentMd: "Verify responsive layout across desktop and mobile viewports.",
    });
    expect(workerBOwnDoc.isError).toBe(false);

    // Coordinator CAN still update Worker A's doc and preserves Worker A as original author
    const coordManageDoc = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_write_doc", {
      slug: "api-plan",
      title: "API Plan (Final)",
      contentMd: "Finalized endpoint contract and pagination cursors.\n- 注意: always validate beforeSeq as integer.",
    });
    expect(coordManageDoc.isError).toBe(false);
    expect((coordManageDoc.data as { doc: { authorBotId: string | null } }).doc.authorBotId).toBe(
      workerABot.id,
    );

    // 4. REST PATCH /api/v1/workstreams/:id phase update & POST /generate-closure-summary
    const patchPhaseRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${wsId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ phase: "ready_to_archive" }),
    });
    expect(patchPhaseRes.status).toBe(200);
    expect(((await patchPhaseRes.json()) as { workstream: { phase: string } }).workstream.phase).toBe(
      "ready_to_archive",
    );

    const genClosureRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/${wsId}/generate-closure-summary`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "deterministic" }),
      },
    );
    expect(genClosureRes.status).toBe(200);
    const closureJson = (await genClosureRes.json()) as {
      mode: string;
      usedBotCoordinator: boolean;
      closureSummary: string;
      suggestedDrafts: Array<{ title: string; summary: string; contentMd: string; targetScope: string }>;
    };
    expect(closureJson.mode).toBe("deterministic");
    expect(closureJson.usedBotCoordinator).toBe(false);
    expect(closureJson.closureSummary).toContain("## 最终方案");
    expect(closureJson.closureSummary).toContain("## 关键拍板");
    expect(closureJson.closureSummary).toContain("## 踩坑与可复用结论");
    expect(closureJson.suggestedDrafts.length).toBeGreaterThan(0);

    // 5. nous_workstream_archive: rejects when another session is running unless forceRunning=true (L2 gated!)
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "child-running-1",
      sessionId: childSess.id,
      cwd: dir,
      userPrompt: "Long running child work",
    });

    const nonCoordArchive = await callMcpTool(info.baseUrl, hub, unrelatedSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
    });
    expect(nonCoordArchive.isError).toBe(true);
    expect(nonCoordArchive.text).toContain("WORKSTREAM_COORDINATOR_REQUIRED");

    const blockedArchive = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
      closureSummary: closureJson.closureSummary,
    });
    expect(blockedArchive.isError).toBe(true);
    expect(blockedArchive.text).toContain("WORKSTREAM_HAS_RUNNING_SESSIONS");

    const secretArchive = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
      closureSummary: "apiKey: sk-1234567890abcdef1234567890abcdef",
    });
    expect(secretArchive.isError).toBe(true);
    expect(secretArchive.text).toMatch(/secret/i);

    const forceArchiveApprPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "approval_req" && f.event.sessionId === rootSess.id,
    );
    const forcedArchivePromise = callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
      closureSummary: closureJson.closureSummary,
      forceRunning: true,
    });
    const forceArchiveApprFrame = await forceArchiveApprPromise;
    const forceApprovalId = String(
      (forceArchiveApprFrame.event.payload as { approvalId?: string }).approvalId ?? "",
    );
    expect(forceApprovalId).toBeTruthy();
    const resolveForceRes = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(forceApprovalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: rootSess.id, decision: "allow_once", resolvedBy: "owner" }),
      },
    );
    expect(resolveForceRes.status).toBe(200);
    const forcedArchive = await forcedArchivePromise;
    expect(forcedArchive.isError).toBe(false);
    expect((forcedArchive.data as { workstream: { status: string } }).workstream.status).toBe("archived");

    // 6. GET /api/v1/sessions/:id/events?beforeSeq=...&limit=... pagination
    const pageSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Long history" });
    for (let i = 1; i <= 7; i += 1) {
      const rec = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `hist-${i}`,
        sessionId: pageSess.id,
        cwd: dir,
        userPrompt: `Turn prompt ${i}`,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: pageSess.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "done", finalText: `Reply ${i}` },
      });
    }

    const tailRes = await fetch(`${info.baseUrl}/api/v1/sessions/${pageSess.id}/events?tail=5`, {
      headers,
    });
    expect(tailRes.status).toBe(200);
    const tailJson = (await tailRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(tailJson.events).toHaveLength(5);
    expect(tailJson.hasMore).toBe(true);

    const firstCursor = tailJson.events[0]!.seq;
    const prevRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${pageSess.id}/events?beforeSeq=${firstCursor}&limit=5`,
      { headers },
    );
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(prevJson.events).toHaveLength(5);
    expect(prevJson.events.every((e) => e.seq < firstCursor)).toBe(true);
    expect(prevJson.events[0]!.seq).toBeLessThan(prevJson.events[4]!.seq);

    const allOlderRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${pageSess.id}/events?beforeSeq=${prevJson.events[0]!.seq}&limit=100`,
      { headers },
    );
    const allOlderJson = (await allOlderRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(allOlderJson.hasMore).toBe(false);
  });

  it("[PR-C-4 & PR-C-6] proxies repo files tree/content, persists node telemetry & deleteNode 409/force, filters observatory, and dismisses failed jobs accurately", async () => {
    const dir = makeDir("nous-v072-prc");
    const allowedRoot = join(dir, "repos");
    const repoPath = join(allowedRoot, "demo-app");
    mkdirSync(repoPath, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-files",
      allowedRoots: [allowedRoot],
      agentVersion: "0.7.1",
      onRpc: (method, params) => {
        if (method === "repo.list_files") {
          return {
            relPath: String(params.relPath ?? ""),
            entries: [
              { name: "src", path: "src", kind: "dir" },
              { name: "README.md", path: "README.md", kind: "file", size: 42 },
            ],
            truncated: false,
          };
        }
        if (method === "repo.read_file") {
          if (String(params.relPath).includes("..")) {
            throw new Error("Path traversal blocked");
          }
          return {
            path: String(params.relPath),
            size: 12,
            binary: false,
            truncated: false,
            content: "hello world\n",
          };
        }
        return { ok: true };
      },
    });

    // 1. Repo file tree & content proxy + allowedRoots validation
    const treeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/tree?cwd=${encodeURIComponent(repoPath)}&path=src`,
      { headers },
    );
    expect(treeRes.status).toBe(200);
    const treeJson = (await treeRes.json()) as { entries: Array<{ name: string }> };
    expect(treeJson.entries.map((e) => e.name)).toContain("README.md");

    const fileRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/content?cwd=${encodeURIComponent(repoPath)}&path=README.md`,
      { headers },
    );
    expect(fileRes.status).toBe(200);
    expect(((await fileRes.json()) as { content: string }).content).toBe("hello world\n");

    const outsideFilesRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/tree?cwd=${encodeURIComponent(join(dir, "forbidden"))}`,
      { headers },
    );
    expect(outsideFilesRes.status).toBe(400);
    expect(((await outsideFilesRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const traversalRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/content?cwd=${encodeURIComponent(repoPath)}&path=../secret.txt`,
      { headers },
    );
    expect(traversalRes.status).toBe(400);

    // 2. Heartbeat persists cpuLoadPct / memoryUsedMb / agentVersion & broadcasts node_status
    const hbEvtPromise = ui.waitFor(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "node_status" &&
        (f.event.payload as { cpuLoadPct?: number } | undefined)?.cpuLoadPct === 37.5,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "node.heartbeat",
        params: {
          nodeId: "node-files",
          timestamp: Date.now(),
          cpuLoadPct: 37.5,
          memoryUsedMb: 4096,
          agentVersion: "0.7.1-rc",
          activeRuns: [],
        },
      }),
    );
    await hbEvtPromise;

    const nodesListRes = await fetch(`${info.baseUrl}/api/v1/nodes`, { headers });
    const nodesListJson = (await nodesListRes.json()) as {
      nodes: Array<{ id: string; cpuLoadPct?: number | null; memoryUsedMb?: number | null; agentVersion?: string | null }>;
    };
    const nRec = nodesListJson.nodes.find((n) => n.id === "node-files");
    expect(nRec?.cpuLoadPct).toBe(37.5);
    expect(nRec?.memoryUsedMb).toBe(4096);
    expect(nRec?.agentVersion).toBe("0.7.1-rc");

    // 3. Observatory filters (?range=24h|7d|30d & ?botId=...)
    const bot1 = hub.orchestrator.createBot({
      name: "obs-bot-1",
      defaultNodeId: "node-files",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
    });
    const bot2 = hub.orchestrator.createBot({
      name: "obs-bot-2",
      defaultNodeId: "node-files",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
    });
    const s1 = hub.orchestrator.createSession({ botId: bot1.id });
    const s2 = hub.orchestrator.createSession({ botId: bot2.id });
    const r1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "obs-1",
      sessionId: s1.id,
      cwd: dir,
      userPrompt: "Turn 1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: s1.id,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "usage", inputTokens: 1000, cachedTokens: 200, outputTokens: 300 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: s1.id,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "done", finalText: "Observatory turn 1 complete" },
    });

    const obsFilteredRes = await fetch(
      `${info.baseUrl}/api/v1/observatory?range=7d&botId=${encodeURIComponent(bot1.id)}`,
      { headers },
    );
    expect(obsFilteredRes.status).toBe(200);
    const obsFiltered = (await obsFilteredRes.json()) as {
      filters?: { rangeHours?: number; botId?: string };
      sessions: { total: number };
      tokens: { totalInput: number };
    };
    expect(obsFiltered.filters?.rangeHours).toBe(168);
    expect(obsFiltered.filters?.botId).toBe(bot1.id);
    expect(obsFiltered.sessions.total).toBe(1);
    expect(obsFiltered.tokens.totalInput).toBe(1000);

    const badObsRange = await fetch(`${info.baseUrl}/api/v1/observatory?range=99y`, { headers });
    expect(badObsRange.status).toBe(400);

    // 4. Failed jobs dismiss + /api/v1/inbox & /api/v1/needs-you accuracy (> 8 failed jobs, no silent truncation!)
    const failedJobIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const rec = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `fail-job-${i}`,
        sessionId: s2.id,
        cwd: dir,
        userPrompt: `Failing run ${i}`,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: s2.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "error", code: "MOCK_FAIL", message: `Boom ${i}`, retryable: false },
      });
      const row = hub.coreDb.db
        .prepare("SELECT id FROM jobs WHERE run_id = ?")
        .get(rec.runId) as { id: string };
      failedJobIds.push(row.id);
    }

    const needsYouBefore = (await (
      await fetch(`${info.baseUrl}/api/v1/needs-you`, { headers })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(needsYouBefore.failedJobs).toHaveLength(10);
    expect(needsYouBefore.totalCount).toBe(10);

    const dismissEvtPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "jobs_updated",
    );
    const dismissOneRes = await fetch(
      `${info.baseUrl}/api/v1/jobs/${encodeURIComponent(failedJobIds[0]!)}/dismiss`,
      { method: "POST", headers },
    );
    expect(dismissOneRes.status).toBe(200);
    await dismissEvtPromise;

    const inboxAfterOne = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(inboxAfterOne.failedJobs).toHaveLength(9);
    expect(inboxAfterOne.totalCount).toBe(9);

    const dismissAllRes = await fetch(`${info.baseUrl}/api/v1/jobs/dismiss-failed`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(dismissAllRes.status).toBe(200);
    expect(((await dismissAllRes.json()) as { dismissedCount: number }).dismissedCount).toBe(9);

    const inboxAfterAll = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(inboxAfterAll.failedJobs).toHaveLength(0);
    expect(inboxAfterAll.totalCount).toBe(0);

    // 5. DELETE /api/v1/nodes/:id (409 while online, 503 for offline files/tree, 409 NODE_IN_USE without force, 200 with force)
    const delOnlineRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-files`, {
      method: "DELETE",
      headers,
    });
    expect(delOnlineRes.status).toBe(409);
    expect(((await delOnlineRes.json()) as { error: string }).error).toBe("NODE_ONLINE");

    // Reassign bots to another node before deleting node-files so only project/session references remain
    hub.orchestrator.upsertNode({
      id: "node-other",
      name: "node-other",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-other",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "offline",
    });
    hub.orchestrator.updateBot(bot1.id, { defaultNodeId: "node-other" });
    hub.orchestrator.updateBot(bot2.id, { defaultNodeId: "node-other" });

    // Disconnect node-files -> offline status broadcast
    const offlineEvtPromise = ui.waitFor(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "node_status" &&
        (f.event.payload as { nodeId?: string; status?: string } | undefined)?.nodeId === "node-files" &&
        (f.event.payload as { status?: string } | undefined)?.status === "offline",
    );
    node.ws.close();
    await offlineEvtPromise;

    // Offline node files/tree returns 503
    const offlineFilesRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/tree?cwd=${encodeURIComponent(repoPath)}`,
      { headers },
    );
    expect(offlineFilesRes.status).toBe(503);

    // Deleting offline node with sessions without ?force=true -> 409 NODE_IN_USE
    const delInUseRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-files`, {
      method: "DELETE",
      headers,
    });
    expect(delInUseRes.status).toBe(409);
    expect(((await delInUseRes.json()) as { error: string }).error).toBe("NODE_IN_USE");

    // Deleting offline node with ?force=true -> 200 + broadcasts node_deleted
    const nodeDeletedEvtPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "node_deleted",
    );
    const delForceRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-files?force=true`, {
      method: "DELETE",
      headers,
    });
    expect(delForceRes.status).toBe(200);
    const delForceJson = (await delForceRes.json()) as {
      deleted: boolean;
      nodeId: string;
      deletedSessionIds: string[];
    };
    expect(delForceJson.deleted).toBe(true);
    expect(delForceJson.deletedSessionIds.length).toBeGreaterThanOrEqual(2);
    await nodeDeletedEvtPromise;
  });

  it("v0.7.2 [Wave 2a]: streams ephemeral step_usage, tags delegation events, runs async Fast-Tier continuity brief on HTTP & IM rollover, broadcasts enriched session_rolled_over, and serves /traces, /workstreams/:id/trace, /rollover-chain & extended /observatory", async () => {
    const dir = makeDir("nous-hub-v072-wave2a");
    let briefCalls = 0;
    let shouldFailBrief = false;

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      port: 0,
      host: "127.0.0.1",
      outboxPollMs: 25,
      defaultCwd: dir,
      generateContinuityBrief: async (ctx) => {
        briefCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (shouldFailBrief) {
          throw new Error("Simulated Fast-Tier timeout");
        }
        return [
          "## Current Goal",
          `Continue ${ctx.title ?? ctx.sessionId} cleanly`,
          "## Completed Changes & Artifacts",
          `- Reason: ${ctx.rolloverReason ?? "hard_rollover"}`,
          "## Open Risks",
          "- None",
          "## Next Action",
          "- Proceed with remaining verification",
        ].join("\n");
      },
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-trace-a",
      allowedRoots: [dir],
      onRpc: (method) => {
        if (method === "session.run_turn") return { accepted: true };
        return { ok: true };
      },
    });

    const leadBot = hub.orchestrator.createBot({
      name: "lead-alpha",
      defaultNodeId: "node-trace-a",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "worker-beta",
      defaultNodeId: "node-trace-a",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });

    const wsCreated = hub.orchestrator.createWorkstream({
      title: "Trace & Rollover Verification",
      coordinatorBotId: leadBot.id,
      briefMd: "# Brief\nVerify trace, rollover chain, and live step_usage.",
    });

    const rootSess = hub.orchestrator.createSession({
      botId: leadBot.id,
      title: "Root Coordinator Task",
      workstreamId: wsCreated.id,
    });

    // 1. Verify MCP nous_bot_delegate & nous_bot_delegate_batch include toolCategory, delegatedSessionId & batchId
    const mcpToken = hub.tools.signSessionToken(rootSess.id);
    const singleDelRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${rootSess.id}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "nous_bot_delegate",
          arguments: {
            targetBot: workerBot.id,
            prompt: "Inspect service logs",
            cwd: dir,
          },
        },
      }),
    });
    expect(singleDelRes.status).toBe(200);
    const singleDelJson = (await singleDelRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(singleDelJson.result.isError).toBe(false);
    const singleDelPayload = JSON.parse(singleDelJson.result.content[0]!.text) as {
      toolCategory: string;
      delegatedSessionId: string;
      childSessionId: string;
      runId: string;
    };
    expect(singleDelPayload.toolCategory).toBe("delegate");
    expect(singleDelPayload.delegatedSessionId).toBe(singleDelPayload.childSessionId);

    const childSessId = singleDelPayload.childSessionId;
    const childRunId = singleDelPayload.runId;

    const batchDelRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${rootSess.id}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "nous_bot_delegate_batch",
          arguments: {
            wakePolicy: "wait_all",
            tasks: [{ targetBot: workerBot.id, prompt: "Check build health", cwd: dir }],
          },
        },
      }),
    });
    expect(batchDelRes.status).toBe(200);
    const batchDelJson = (await batchDelRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    const batchPayload = JSON.parse(batchDelJson.result.content[0]!.text) as {
      toolCategory: string;
      batchId: string;
      delegatedSessionId: string;
      tasks: Array<{ toolCategory: string; delegatedSessionId: string; batchId: string }>;
    };
    expect(batchPayload.toolCategory).toBe("delegate");
    expect(batchPayload.batchId).toBeTruthy();
    expect(batchPayload.delegatedSessionId).toBeTruthy();
    expect(batchPayload.tasks[0]?.toolCategory).toBe("delegate");
    expect(batchPayload.tasks[0]?.batchId).toBe(batchPayload.batchId);

    // 2. Verify live step_usage from mock node -> /ws/ui ephemeral frame (with rootSessionId),
    //    live non-zero tokens in GET /sessions, GET /sessions/:id, GET /traces/:rootSessionId,
    //    and ZERO step_usage rows persisted to SQLite session_events!
    const stepUsageUiPromise = ui.waitFor(
      (f) =>
        f.scope === "ephemeral" &&
        f.event.sessionId === childSessId &&
        (f.event.delta as { type?: string } | undefined)?.type === "step_usage",
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "stream",
        method: "session.event",
        params: {
          sessionId: childSessId,
          runId: childRunId,
          generation: 1,
          seq: 1,
          event: {
            type: "step_usage",
            inputTokens: 45_000,
            cachedTokens: 35_000,
            uncachedInputTokens: 10_000,
            outputTokens: 800,
            currentContextTokens: 45_800,
            stepIndex: 1,
          },
        },
      }),
    );
    const stepUsageFrame = await stepUsageUiPromise;
    expect(stepUsageFrame.event.rootSessionId).toBe(rootSess.id);
    expect(stepUsageFrame.event.delta).toMatchObject({
      type: "step_usage",
      inputTokens: 45_000,
      cachedTokens: 35_000,
      uncachedInputTokens: 10_000,
      outputTokens: 800,
      currentContextTokens: 45_800,
      stepIndex: 1,
    });

    // Zero step_usage rows in SQLite session_events
    const stepUsageRows = hub.coreDb.db
      .prepare("SELECT COUNT(*) as cnt FROM session_events WHERE kind = 'step_usage'")
      .get() as { cnt: number };
    expect(stepUsageRows.cnt).toBe(0);

    // GET /api/v1/sessions/:id and GET /api/v1/sessions expose edgeKind, logicalLaneId, peakContextTokens & live tokens
    const childGetJson = (await (
      await fetch(`${info.baseUrl}/api/v1/sessions/${childSessId}`, { headers })
    ).json()) as {
      session: {
        id: string;
        edgeKind: string;
        logicalLaneId: string;
        totalInputTokens: number;
        peakContextTokens: number;
      };
    };
    expect(childGetJson.session.edgeKind).toBe("delegation");
    expect(childGetJson.session.logicalLaneId).toBe(childSessId);
    expect(childGetJson.session.totalInputTokens).toBe(45_000);
    expect(childGetJson.session.peakContextTokens).toBe(45_800);

    const listSessionsJson = (await (
      await fetch(`${info.baseUrl}/api/v1/sessions`, { headers })
    ).json()) as {
      sessions: Array<{ id: string; edgeKind: string; totalInputTokens: number; peakContextTokens: number }>;
    };
    const listedChild = listSessionsJson.sessions.find((s) => s.id === childSessId);
    expect(listedChild?.edgeKind).toBe("delegation");
    expect(listedChild?.totalInputTokens).toBe(45_000);
    expect(listedChild?.peakContextTokens).toBe(45_800);

    // GET /api/v1/traces/:rootSessionId shows live non-zero tokens while child is still running
    const liveTraceRes = await fetch(`${info.baseUrl}/api/v1/traces/${rootSess.id}`, { headers });
    expect(liveTraceRes.status).toBe(200);
    const liveTrace = (await liveTraceRes.json()) as {
      rootSessionId: string;
      summary: { botCount: number; tokens: { grossInput: number; uncachedInput: number; weightedCostUnits: number } };
      bots: Array<{ botId: string; sessions: Array<{ sessionId: string; hasLiveUsage?: boolean; tokens: { grossInput: number } }> }>;
      edges: Array<{ fromBotId: string; toBotId: string; kind: string; roundCount: number }>;
    };
    expect(liveTrace.rootSessionId).toBe(rootSess.id);
    expect(liveTrace.summary.botCount).toBe(2);
    expect(liveTrace.summary.tokens.grossInput).toBe(45_000);
    expect(liveTrace.summary.tokens.uncachedInput).toBe(10_000);
    expect(liveTrace.summary.tokens.weightedCostUnits).toBeGreaterThan(0);
    expect(liveTrace.edges).toHaveLength(1);
    expect(liveTrace.edges[0]).toMatchObject({
      fromBotId: leadBot.id,
      toBotId: workerBot.id,
      kind: "delegation",
    });

    // Send a delegation tool_start + tool_end over node WS and verify enrichment
    const rootTurn = hub.orchestrator.submitTurn({
      callerId: "test-root",
      requestId: "req-root-1",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Coordinate worker task",
    });
    const toolEndUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "tool_result" && f.event.sessionId === rootSess.id,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "stream",
        method: "session.event",
        params: {
          sessionId: rootSess.id,
          runId: rootTurn.runId,
          generation: rootTurn.generation,
          seq: 1,
          event: {
            type: "tool_start",
            callId: "call-del-1",
            name: "nous_bot_delegate",
            input: { targetBot: workerBot.id, prompt: "Inspect" },
          },
        },
      }),
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "stream",
        method: "session.event",
        params: {
          sessionId: rootSess.id,
          runId: rootTurn.runId,
          generation: rootTurn.generation,
          seq: 2,
          event: {
            type: "tool_end",
            callId: "call-del-1",
            output: JSON.stringify({ childSessionId: childSessId, batchId: batchPayload.batchId }),
            isError: false,
            durationMs: 42,
          },
        },
      }),
    );
    const toolEndFrame = await toolEndUiPromise;
    expect(toolEndFrame.event.payload).toMatchObject({
      callId: "call-del-1",
      toolCategory: "delegate",
      delegatedSessionId: childSessId,
      batchId: batchPayload.batchId,
    });

    // Complete root turn with high peak_context_tokens (>= 80% of gpt-5.4 272k window) to trigger rollover
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rootTurn.runId,
      generation: rootTurn.generation,
      event: {
        type: "usage",
        inputTokens: 240_000,
        cachedTokens: 180_000,
        outputTokens: 4_000,
        peakContextTokens: 225_000,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rootTurn.runId,
      generation: rootTurn.generation,
      event: { type: "done", finalText: "Root turn 1 finished." },
    });

    // 3. Trigger HTTP rollover on POST /api/v1/sessions/:id/turns -> async Fast-Tier brief + enriched /ws/ui session_rolled_over!
    const rolloverUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === rootSess.id,
    );
    const rolloverTurnRes = await fetch(`${info.baseUrl}/api/v1/sessions/${rootSess.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "req-rollover-http-1" },
      body: JSON.stringify({ userPrompt: "Continue after rollover", cwd: dir }),
    });
    expect(rolloverTurnRes.status).toBe(202);
    const rolloverReceipt = (await rolloverTurnRes.json()) as {
      sessionId: string;
      runId: string;
      rolledOverFrom?: string;
      rolloverReason?: string;
      continuityBrief?: string;
    };
    expect(rolloverReceipt.rolledOverFrom).toBe(rootSess.id);
    expect(rolloverReceipt.sessionId).not.toBe(rootSess.id);
    expect(rolloverReceipt.rolloverReason).toBeTruthy();
    expect(rolloverReceipt.continuityBrief).toContain("## Current Goal");
    expect(briefCalls).toBe(1);

    const rolloverFrame = await rolloverUiPromise;
    expect(rolloverFrame.event.payload).toMatchObject({
      fromSessionId: rootSess.id,
      toSessionId: rolloverReceipt.sessionId,
      logicalLaneId: rootSess.id,
      generationIndex: 2,
      rolloverCount: 1,
      rootSessionId: rootSess.id,
      rolloverReason: rolloverReceipt.rolloverReason,
      continuityBrief: rolloverReceipt.continuityBrief,
    });

    // 4. Verify IM ChannelGateway rollover also uses submitTurnAsync with deterministic fallback on Fast-Tier error
    const gen2Id = rolloverReceipt.sessionId;
    hub.orchestrator.upsertChannelBinding("mock-im", "chat-rollover-1", gen2Id, {
      conversationKey: "chat-rollover-1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen2Id,
      runId: rolloverReceipt.runId,
      generation: 1,
      event: { type: "usage", inputTokens: 235_000, cachedTokens: 175_000, outputTokens: 2_000, peakContextTokens: 228_000 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen2Id,
      runId: rolloverReceipt.runId,
      generation: 1,
      event: { type: "done", finalText: "Gen 2 done." },
    });

    shouldFailBrief = true;
    const imRolloverPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === gen2Id,
    );
    const mockIm: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: false,
        attachments: false,
        recall: false,
        maxMessageBytes: 16_384,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async () => ({ externalMessageId: "m1" }),
    };
    hub.registerChannel(mockIm);
    await hub.channels.handleInbound({
      channelId: "mock-im",
      idempotencyKey: "im-msg-rollover-1",
      conversationKey: "chat-rollover-1",
      sender: { id: "owner-1", name: "Owner", isOwner: true },
      text: "Trigger IM rollover with deterministic fallback",
      attachments: [],
      timestamp: Date.now(),
    });
    const imRolloverFrame = await imRolloverPromise;
    expect(briefCalls).toBe(2);
    const imRolloverPayload = imRolloverFrame.event.payload as {
      fromSessionId: string;
      toSessionId: string;
      generationIndex: number;
      rolloverCount: number;
      continuityBrief: string;
    };
    expect(imRolloverPayload.fromSessionId).toBe(gen2Id);
    expect(imRolloverPayload.generationIndex).toBe(3);
    expect(imRolloverPayload.rolloverCount).toBe(2);
    expect(imRolloverPayload.continuityBrief.length).toBeGreaterThan(20);

    // Record L2 approval wait & complete childSess so Observatory toolLatencyByCategory includes approval_wait
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_obs_1",
      sessionId: childSessId,
      runId: childRunId,
      generation: 1,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "git push",
      createdAt: Date.now() - 120,
    });
    hub.orchestrator.resolveApproval({
      approvalId: "appr_obs_1",
      sessionId: childSessId,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: childSessId,
      runId: childRunId,
      generation: 1,
      event: { type: "usage", inputTokens: 45_000, cachedTokens: 35_000, outputTokens: 800, peakContextTokens: 45_800 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: childSessId,
      runId: childRunId,
      generation: 1,
      event: { type: "done", finalText: "Child finished." },
    });

    // 5. Verify GET /api/v1/sessions/:id/rollover-chain, GET /api/v1/workstreams/:id/trace, and 404s
    const chainRes = await fetch(`${info.baseUrl}/api/v1/sessions/${imRolloverPayload.toSessionId}/rollover-chain`, {
      headers,
    });
    expect(chainRes.status).toBe(200);
    const chain = (await chainRes.json()) as {
      logicalLaneId: string;
      latestSessionId: string;
      rolloverCount: number;
      generations: Array<{ sessionId: string; generationIndex: number; rolloverReason: string | null; continuityBrief: string | null }>;
    };
    expect(chain.logicalLaneId).toBe(rootSess.id);
    expect(chain.latestSessionId).toBe(imRolloverPayload.toSessionId);
    expect(chain.rolloverCount).toBe(2);
    expect(chain.generations).toHaveLength(3);
    expect(chain.generations[0]?.continuityBrief).toContain("## Current Goal");
    expect(chain.generations[0]?.rolloverReason).toBeTruthy();

    const wsTraceRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${wsCreated.id}/trace`, { headers });
    expect(wsTraceRes.status).toBe(200);
    const wsTrace = (await wsTraceRes.json()) as {
      workstreamId: string;
      summary: { botCount: number; rolloverCount: number; sessionCount: number };
    };
    expect(wsTrace.workstreamId).toBe(wsCreated.id);
    expect(wsTrace.summary.botCount).toBe(2);
    expect(wsTrace.summary.rolloverCount).toBe(2);

    expect((await fetch(`${info.baseUrl}/api/v1/traces/sess_unknown_404`, { headers })).status).toBe(404);
    expect((await fetch(`${info.baseUrl}/api/v1/workstreams/ws_unknown_404/trace`, { headers })).status).toBe(404);
    expect((await fetch(`${info.baseUrl}/api/v1/sessions/sess_unknown_404/rollover-chain`, { headers })).status).toBe(404);

    // 6. Verify GET /api/v1/observatory?range=today|7d|30d|all returns extended fields
    for (const range of ["today", "7d", "30d", "all"] as const) {
      const obsRes = await fetch(`${info.baseUrl}/api/v1/observatory?range=${range}`, { headers });
      expect(obsRes.status).toBe(200);
      const obs = (await obsRes.json()) as {
        filters?: { range?: string };
        tokens: { uncachedInput?: number; weightedCostUnits?: number };
        dailyUsage: unknown[];
        byBot: Array<{ botId: string; uncachedInput: number }>;
        recentRuns: Array<{ rootSessionId: string; rolloverCount: number }>;
        toolLatencyByCategory: Array<{ category: string; calls: number; p50Ms: number; p95Ms: number; errorRate: number }>;
      };
      expect(obs.filters?.range).toBe(range);
      expect(typeof obs.tokens.uncachedInput).toBe("number");
      expect(typeof obs.tokens.weightedCostUnits).toBe("number");
      expect(obs.dailyUsage.length).toBeGreaterThanOrEqual(1);
      expect(obs.byBot.length).toBeGreaterThanOrEqual(2);
      expect(obs.recentRuns.some((r) => r.rootSessionId === rootSess.id && r.rolloverCount === 2)).toBe(true);
      expect(obs.toolLatencyByCategory.some((c) => c.category === "delegate")).toBe(true);
      expect(obs.toolLatencyByCategory.some((c) => c.category === "approval_wait")).toBe(true);
    }
  });

  it("[BE-P0-2 & BE-P1-6 #2] hardens isUnderRemoteRoot, blocks empty-allowedRoots & .git cwd reads, maps SENSITIVE_FILE_BLOCKED to 403, and maps invalid/unknown git refs to 400", async () => {
    // 1. Cross-OS isUnderRemoteRoot & normalizeRemotePath unit coverage
    expect(normalizeRemotePath("linux", "/workspace/repo/../etc/passwd")).toBe("/workspace/etc/passwd");
    expect(normalizeRemotePath("linux", "/workspace/../../etc/passwd")).toBe("/etc/passwd");
    expect(normalizeRemotePath("win32", "C:/work/repo/../secret")).toBe("C:\\work\\secret");
    expect(isUnderRemoteRoot("linux", "/workspace/../etc/passwd", ["/workspace"])).toBe(false);
    expect(isUnderRemoteRoot("linux", "/workspace/repo", ["/"])).toBe(true);
    expect(isUnderRemoteRoot("linux", "relative/path", ["/"])).toBe(false);
    expect(isUnderRemoteRoot("linux", "/workspace2/repo", ["/workspace"])).toBe(false);
    expect(isUnderRemoteRoot("win32", "C:\\work\\..\\Windows\\System32", ["C:\\work"])).toBe(false);
    expect(isUnderRemoteRoot("win32", "C:\\work\\repo", ["C:\\"])).toBe(true);
    expect(isUnderRemoteRoot("win32", "D:\\work\\repo", ["C:\\"])).toBe(false);

    const dir = makeDir("nous-v072-p02");
    const repoPath = join(dir, "registered-repo");
    const unregisteredPath = join(dir, "unregistered-dir");
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(unregisteredPath, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // Connect node with EMPTY allowedRoots to verify fail-closed repo-files boundary!
    const emptyRootsNode = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-empty-roots",
      allowedRoots: [],
      onRpc: (method, params) => {
        if (method === "repo.list_files") {
          return {
            repoRoot: String(params.repoRoot),
            path: String(params.relPath ?? ""),
            entries: [{ name: "README.md", path: "README.md", kind: "file", size: 12 }],
            truncated: false,
          };
        }
        if (method === "repo.read_file") {
          if (String(params.relPath) === ".env") {
            throw new Error(
              'SENSITIVE_FILE_BLOCKED: Reading sensitive credential file ".env" is not allowed',
            );
          }
          return {
            repoRoot: String(params.repoRoot),
            path: String(params.relPath),
            size: 12,
            binary: false,
            truncated: false,
            content: "hello\n",
          };
        }
        if (method === "worktree.live_diff") {
          if (String(params.baseRef) === "nonexistent-branch") {
            throw new Error("fatal: ambiguous argument 'nonexistent-branch': unknown revision or path not in the working tree.");
          }
          return { mode: String(params.mode), diff: "", truncated: false, byteLength: 0 };
        }
        return { ok: true };
      },
    });

    // Empty allowedRoots + no registered project/worktree/session -> MUST reject arbitrary filesystem read!
    const arbitraryTreeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/tree?cwd=${encodeURIComponent(unregisteredPath)}`,
      { headers },
    );
    expect(arbitraryTreeRes.status).toBe(400);
    expect(((await arbitraryTreeRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );
    expect(emptyRootsNode.calls).toHaveLength(0);

    // Register a project on node-empty-roots -> registered repoPath is allowed, sibling unregisteredPath stays blocked
    hub.orchestrator.createProject({
      name: "Demo Project",
      nodeId: "node-empty-roots",
      repoPath,
      defaultBranch: "main",
    });

    const allowedTreeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/tree?cwd=${encodeURIComponent(repoPath)}`,
      { headers },
    );
    expect(allowedTreeRes.status).toBe(200);

    const siblingTreeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/tree?cwd=${encodeURIComponent(unregisteredPath)}`,
      { headers },
    );
    expect(siblingTreeRes.status).toBe(400);
    expect(((await siblingTreeRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    // Upfront .git cwd segment rejection (never forwarded to node RPC)
    const rpcCountBeforeGit = emptyRootsNode.calls.length;
    const gitCwdRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/content?cwd=${encodeURIComponent(join(repoPath, ".git"))}&path=config`,
      { headers },
    );
    expect(gitCwdRes.status).toBe(400);
    expect(((await gitCwdRes.json()) as { error: string }).error).toBe("INVALID_PATH");
    expect(emptyRootsNode.calls.length).toBe(rpcCountBeforeGit);

    // SENSITIVE_FILE_BLOCKED from node RPC maps to HTTP 403
    const envReadRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/content?cwd=${encodeURIComponent(repoPath)}&path=.env`,
      { headers },
    );
    expect(envReadRes.status).toBe(403);
    expect(((await envReadRes.json()) as { error: string }).error).toBe("SENSITIVE_FILE_BLOCKED");

    // [BE-P1-6 #2] baseRef upfront validation (400 INVALID_GIT_REF) & git revision error 400 mapping
    const bot = hub.orchestrator.createBot({
      name: "diff-bot",
      defaultNodeId: "node-empty-roots",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: repoPath,
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-empty-roots",
      worktreePath: repoPath,
    });

    const rpcBeforeBadRef = emptyRootsNode.calls.length;
    const flagLiveDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/worktrees/live-diff?worktreePath=${encodeURIComponent(repoPath)}&mode=vs_base&base=${encodeURIComponent("--output=/tmp/evil")}`,
      { headers },
    );
    expect(flagLiveDiffRes.status).toBe(400);
    expect(((await flagLiveDiffRes.json()) as { error: string }).error).toBe("INVALID_GIT_REF");

    const rangeSessDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${sess.id}/diff?mode=vs_base&base=${encodeURIComponent("main..HEAD")}`,
      { headers },
    );
    expect(rangeSessDiffRes.status).toBe(400);
    expect(((await rangeSessDiffRes.json()) as { error: string }).error).toBe("INVALID_GIT_REF");
    expect(emptyRootsNode.calls.length).toBe(rpcBeforeBadRef);

    const unknownRevRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/worktrees/live-diff?worktreePath=${encodeURIComponent(repoPath)}&mode=vs_base&base=nonexistent-branch`,
      { headers },
    );
    expect(unknownRevRes.status).toBe(400);
    expect(((await unknownRevRes.json()) as { error: string }).error).toBe("INVALID_GIT_REF");
  });

  it("[BE-P0-3] blocks unrelated L1 self-bind, child includeSubtree parent/sibling hijack, and L0/non-owner session rebinding into sensitive workstreams", async () => {
    const dir = makeDir("nous-v072-p03");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      nonOwnerMode: "read_only_l0",
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p03",
      allowedRoots: [dir],
    });

    const coordBot = hub.orchestrator.createBot({
      name: "coord-p03",
      defaultNodeId: "node-p03",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const childBot = hub.orchestrator.createBot({
      name: "child-p03",
      defaultNodeId: "node-p03",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const siblingBot = hub.orchestrator.createBot({
      name: "sibling-p03",
      defaultNodeId: "node-p03",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const intruderBot = hub.orchestrator.createBot({
      name: "intruder-p03",
      defaultNodeId: "node-p03",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    // Workstream with coordinatorBotId set AND workstream with coordinatorBotId === null
    const sensitiveWs = hub.orchestrator.createWorkstream({
      title: "Sensitive Roadmap",
      briefMd: "Private architecture milestones.",
      coordinatorBotId: coordBot.id,
    });
    const unassignedWs = hub.orchestrator.createWorkstream({
      title: "Human Unassigned Workstream",
      briefMd: "Owned by human UI.",
      coordinatorBotId: null,
    });

    // Tree 1: parent -> child -> grandchild, plus sibling
    const parentSess = hub.orchestrator.createSession({
      botId: coordBot.id,
      workstreamId: sensitiveWs.id,
      title: "Parent Coordinator",
    });
    const childSess = hub.orchestrator.createSession({
      botId: childBot.id,
      parentSessionId: parentSess.id,
      workstreamId: sensitiveWs.id,
      title: "Child Worker",
    });
    const grandchildSess = hub.orchestrator.createSession({
      botId: childBot.id,
      parentSessionId: childSess.id,
      workstreamId: sensitiveWs.id,
      title: "Grandchild Worker",
    });
    const siblingSess = hub.orchestrator.createSession({
      botId: siblingBot.id,
      parentSessionId: parentSess.id,
      workstreamId: sensitiveWs.id,
      title: "Sibling Worker",
    });
    const intruderSess = hub.orchestrator.createSession({
      botId: intruderBot.id,
      title: "Unrelated Intruder",
    });

    // (a) Unrelated L1 bot attempting to self-bind into someone else's workstream (both assigned & null coordinator) -> REJECTED!
    const selfBindAssigned = await callMcpTool(
      info.baseUrl,
      hub,
      intruderSess.id,
      "nous_workstream_bind_session",
      { workstreamId: sensitiveWs.id },
    );
    expect(selfBindAssigned.isError).toBe(true);
    expect(selfBindAssigned.text).toContain("FORBIDDEN_WORKSTREAM_ACCESS");
    expect(hub.orchestrator.getSession(intruderSess.id)?.workstreamId).toBeNull();

    const selfBindUnassigned = await callMcpTool(
      info.baseUrl,
      hub,
      intruderSess.id,
      "nous_workstream_bind_session",
      { workstreamId: unassignedWs.id },
    );
    expect(selfBindUnassigned.isError).toBe(true);
    expect(selfBindUnassigned.text).toContain("FORBIDDEN_WORKSTREAM_ACCESS");
    expect(hub.orchestrator.getSession(intruderSess.id)?.workstreamId).toBeNull();

    // (b) Child bot trying to hijack parent coordinator & sibling sessions via includeSubtree: true!
    // Child creates a separate workstream with bindCurrentSession: true, includeSubtree: true
    const childCreateWs = await callMcpTool(
      info.baseUrl,
      hub,
      childSess.id,
      "nous_workstream_create",
      { title: "Child Side Quest", bindCurrentSession: true, includeSubtree: true },
    );
    expect(childCreateWs.isError).toBe(false);
    const sideWsId = (childCreateWs.data as { workstream: { id: string }; boundSessionIds: string[] }).workstream.id;
    const childBoundIds = (childCreateWs.data as { boundSessionIds: string[] }).boundSessionIds;
    // ONLY child & grandchild moved; parent & sibling MUST remain untouched on sensitiveWs!
    expect(childBoundIds).toContain(childSess.id);
    expect(childBoundIds).toContain(grandchildSess.id);
    expect(childBoundIds).not.toContain(parentSess.id);
    expect(childBoundIds).not.toContain(siblingSess.id);
    expect(hub.orchestrator.getSession(parentSess.id)?.workstreamId).toBe(sensitiveWs.id);
    expect(hub.orchestrator.getSession(siblingSess.id)?.workstreamId).toBe(sensitiveWs.id);

    // Child explicitly calling nous_workstream_bind_session targeting parentSess or siblingSess -> REJECTED!
    const hijackParent = await callMcpTool(
      info.baseUrl,
      hub,
      childSess.id,
      "nous_workstream_bind_session",
      { workstreamId: sideWsId, sessionId: parentSess.id, includeSubtree: true },
    );
    expect(hijackParent.isError).toBe(true);
    expect(hijackParent.text).toContain("FORBIDDEN_SESSION_ACCESS");

    const hijackSibling = await callMcpTool(
      info.baseUrl,
      hub,
      childSess.id,
      "nous_workstream_bind_session",
      { workstreamId: sideWsId, sessionId: siblingSess.id, includeSubtree: true },
    );
    expect(hijackSibling.isError).toBe(true);
    expect(hijackSibling.text).toContain("FORBIDDEN_SESSION_ACCESS");
    expect(hub.orchestrator.getSession(parentSess.id)?.workstreamId).toBe(sensitiveWs.id);
    expect(hub.orchestrator.getSession(siblingSess.id)?.workstreamId).toBe(sensitiveWs.id);

    // Child calling nous_workstream_bind_session on ITSELF with includeSubtree: true only touches child + grandchild
    const rebindSelfSubtree = await callMcpTool(
      info.baseUrl,
      hub,
      childSess.id,
      "nous_workstream_bind_session",
      { workstreamId: sideWsId, includeSubtree: true },
    );
    expect(rebindSelfSubtree.isError).toBe(false);
    const selfUpdated = (rebindSelfSubtree.data as { updatedSessionIds: string[] }).updatedSessionIds;
    expect(selfUpdated).not.toContain(parentSess.id);
    expect(selfUpdated).not.toContain(siblingSess.id);
    expect(hub.orchestrator.getSession(parentSess.id)?.workstreamId).toBe(sensitiveWs.id);
    expect(hub.orchestrator.getSession(siblingSess.id)?.workstreamId).toBe(sensitiveWs.id);

    // (c) L1 session trying to rebind a same-Bot L0 non-owner session into sensitiveWs -> REJECTED with FORBIDDEN_L0_REBIND!
    const sameBotL0Sess = hub.orchestrator.createSession({
      botId: coordBot.id,
      title: "Same-Bot Non-Owner Group Chat",
    });
    hub.orchestrator.submitTurn({
      callerId: "channel:mock-chat",
      requestId: "l0-non-owner-req-1",
      sessionId: sameBotL0Sess.id,
      cwd: dir,
      userPrompt: "Guest question",
      permissionLevel: "L0",
    });

    const rebindL0 = await callMcpTool(
      info.baseUrl,
      hub,
      parentSess.id,
      "nous_workstream_bind_session",
      { workstreamId: sensitiveWs.id, sessionId: sameBotL0Sess.id },
    );
    expect(rebindL0.isError).toBe(true);
    expect(rebindL0.text).toContain("FORBIDDEN_L0_REBIND");
    expect(hub.orchestrator.getSession(sameBotL0Sess.id)?.workstreamId).toBeNull();

    // Even a same-Bot L1 session in a DIFFERENT root tree cannot be cross-tree bound anymore (isSameBot removed)
    const sameBotOtherTreeSess = hub.orchestrator.createSession({
      botId: coordBot.id,
      title: "Separate Tree Same Bot",
    });
    const crossTreeSameBot = await callMcpTool(
      info.baseUrl,
      hub,
      parentSess.id,
      "nous_workstream_bind_session",
      { workstreamId: sensitiveWs.id, sessionId: sameBotOtherTreeSess.id },
    );
    expect(crossTreeSameBot.isError).toBe(true);
    expect(crossTreeSameBot.text).toContain("FORBIDDEN_SESSION_ACCESS");
    expect(hub.orchestrator.getSession(sameBotOtherTreeSess.id)?.workstreamId).toBeNull();
  });

  it("[BE-P0-4] blocks SSRF endpoints/DNS/redirects, enforces 16-entry LRU cache bound, and computes real semver availability", async () => {
    // Pure helper checks
    expect(compareSemver("9.9.9", HUB_VERSION)).toBeGreaterThan(0);
    expect(compareSemver(HUB_VERSION, HUB_VERSION)).toBe(0);
    expect(compareSemver(`v${HUB_VERSION}`, HUB_VERSION)).toBe(0);
    expect(compareSemver("0.7.1", HUB_VERSION)).toBeLessThan(0);
    expect(compareSemver("0.7.2-rc.1", HUB_VERSION)).toBeLessThan(0);
    expect(compareSemver("0.10.0", HUB_VERSION)).toBeGreaterThan(0);

    expect(isDisallowedUpdateIp("127.0.0.1")).toBe(true);
    expect(isDisallowedUpdateIp("169.254.169.254")).toBe(true);
    expect(isDisallowedUpdateIp("0.0.0.0")).toBe(true);
    expect(isDisallowedUpdateIp("::1")).toBe(true);
    expect(isDisallowedUpdateIp("::")).toBe(true);
    expect(isDisallowedUpdateIp("fe80::1")).toBe(true);
    expect(isDisallowedUpdateIp("fd00:ec2::254")).toBe(true);
    expect(isDisallowedUpdateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isDisallowedUpdateIp("::ffff:169.254.169.254")).toBe(true);
    expect(isDisallowedUpdateIp("::ffff:0.0.0.0")).toBe(true);
    expect(isDisallowedUpdateIp("93.184.216.34")).toBe(false);
    expect(isDisallowedUpdateIp("192.0.2.1")).toBe(false);
    expect(() => parseSafeUpdateEndpointUrl("http://metadata.google.internal/computeMetadata/v1/")).toThrow(
      /INVALID_UPDATER_ENDPOINT|disallowed/i,
    );

    const dir = makeDir("nous-v072-p04");
    const fetchedUrls: string[] = [];
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      updateDnsLookup: async (hostname) => {
        if (hostname === "rebind-loopback.example.test") {
          return [{ address: "127.0.0.1", family: 4 }];
        }
        if (hostname === "rebind-imds.example.test") {
          return [{ address: "169.254.169.254", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      updateFetch: (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchedUrls.push(u);
        if (u.includes("/redirect-loopback")) {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:9999/secret.json" },
          });
        }
        if (u.includes("/same-version")) {
          return new Response(JSON.stringify({ version: HUB_VERSION }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (u.includes("/older-version")) {
          return new Response(JSON.stringify({ version: "0.7.1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ version: "0.8.0", notes: "New release" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = { authorization: `Bearer ${hub.apiToken}` };

    // 1. Direct & DNS & Redirect SSRF payloads MUST return HTTP 400 INVALID_UPDATER_ENDPOINT
    const ssrfUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:8080/latest.json",
      "http://localhost:8080/latest.json",
      "http://sub.localhost/latest.json",
      "http://[::1]:8080/latest.json",
      "http://[::ffff:127.0.0.1]/latest.json",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://0.0.0.0/latest.json",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.goog/",
      "http://instance-data/",
      "https://rebind-loopback.example.test/latest.json",
      "https://rebind-imds.example.test/latest.json",
      "https://mirror.example.test/redirect-loopback",
    ];
    for (const bad of ssrfUrls) {
      const res = await fetch(
        `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent(bad)}`,
        { headers },
      );
      expect(res.status, `Expected 400 for ${bad}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("INVALID_UPDATER_ENDPOINT");
    }
    expect(fetchedUrls.some((u) => u.includes("127.0.0.1") || u.includes("169.254.169.254"))).toBe(
      false,
    );

    // 2. Real semver: same or older version -> available: false; newer -> available: true
    const sameRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent("https://mirror.example.test/same-version")}`,
      { headers },
    );
    expect(sameRes.status).toBe(200);
    expect(((await sameRes.json()) as { available: boolean }).available).toBe(false);

    const olderRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent("https://mirror.example.test/older-version")}`,
      { headers },
    );
    expect(olderRes.status).toBe(200);
    expect(((await olderRes.json()) as { available: boolean }).available).toBe(false);

    // 3. Bounded 16-entry LRU cache: 20 distinct endpoints cap cache size at 16 and evict oldest
    for (let i = 1; i <= 20; i += 1) {
      const ep = `https://mirror.example.test/cache-entry-${i}.json`;
      const res = await fetch(
        `${info.baseUrl}/api/v1/updates/latest?endpoint=${encodeURIComponent(ep)}`,
        { headers },
      );
      expect(res.status).toBe(200);
    }
    expect(hub.getUpdateCacheSize()).toBe(16);

    // Entry 20 should be a cache hit (no extra fetch), entry 1 was evicted (triggers new fetch)
    const countBeforeHit = fetchedUrls.length;
    const hit20 = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?endpoint=${encodeURIComponent("https://mirror.example.test/cache-entry-20.json")}`,
      { headers },
    );
    expect(((await hit20.json()) as { cached: boolean }).cached).toBe(true);
    expect(fetchedUrls.length).toBe(countBeforeHit);

    const miss1 = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?endpoint=${encodeURIComponent("https://mirror.example.test/cache-entry-1.json")}`,
      { headers },
    );
    expect(((await miss1.json()) as { cached: boolean }).cached).toBe(false);
    expect(fetchedUrls.length).toBe(countBeforeHit + 1);
    expect(hub.getUpdateCacheSize()).toBe(16);
  });

  it("[BE-P1-3, BE-P1-4, BE-P1-5] unifies secret redaction across approvals & closure, protects human-authored docs, gates forceRunning L2, and runs honest bot closure synthesis", async () => {
    const dir = makeDir("nous-v072-p13-15");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      closureSynthesisTimeoutMs: 5000,
    });
    cleanups.push(() => hub.stop());

    const channelDeliveries: OutboundResponse[] = [];
    const mockAdapter: ChannelAdapter = {
      id: "mock-im-redact",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 16_384,
      },
      start: async () => {},
      stop: async () => {},
      send: async (response) => {
        channelDeliveries.push(response);
        return { externalMessageId: `msg_${channelDeliveries.length}` };
      },
    };
    hub.registerChannel(mockAdapter);

    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    let synthNodeWs: WebSocket | null = null;
    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p15",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "session.run_turn" && String(params.runId).startsWith("ephem_closure_")) {
          // Simulate read-only coordinator Bot emitting a synthesized closure summary
          expect(params.permissionLevel).toBe("L0");
          expect(params.mcpServers).toEqual([]);
          setTimeout(() => {
            synthNodeWs?.send(
              JSON.stringify({
                jsonrpc: "2.0",
                priority: "normal",
                method: "session.event",
                params: {
                  sessionId: String(params.sessionId),
                  runId: String(params.runId),
                  generation: 1,
                  seq: 1,
                  event: {
                    type: "done",
                    finalText:
                      "## 最终方案\n- 主控 Bot 深度总结：已完成全部模块收口。\n\n## 关键拍板\n- 严格启用 L0 只读总结通道。\n\n## 踩坑与可复用结论\n- 凭据 ghu_1234567890abcdef 已自动脱敏。",
                  },
                },
              }),
            );
          }, 15);
          return { accepted: true, runId: String(params.runId) };
        }
        return { ok: true };
      },
    });
    synthNodeWs = node.ws;

    const coordBot = hub.orchestrator.createBot({
      name: "coord-p15",
      defaultNodeId: "node-p15",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerBot = hub.orchestrator.createBot({
      name: "worker-p15",
      defaultNodeId: "node-p15",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    const ws = hub.orchestrator.createWorkstream({
      title: "Redaction & Closure Verification",
      briefMd: "# Scope\nVerify doc ownership and closure synthesis.",
      coordinatorBotId: coordBot.id,
    });
    const coordSess = hub.orchestrator.createSession({ botId: coordBot.id, workstreamId: ws.id });
    const workerSess = hub.orchestrator.createSession({ botId: workerBot.id, workstreamId: ws.id });
    hub.orchestrator.upsertChannelBinding("mock-im-redact", "chat-redact", coordSess.id, {
      conversationKey: "chat-redact",
    });

    // 1. [BE-P1-3] Node policy.approval_request & closure synthesis redact ghu_, 15-char ghp_, Telegram token, and truncated PEM
    const ghu = "ghu_1234567890abcdef";
    const ghp15 = "ghp_1234567890abcde";
    const tg = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const truncPem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw";

    const apprUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "approval_req" && f.event.sessionId === coordSess.id,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "control",
        method: "policy.approval_request",
        params: {
          approvalId: "appr_redact_node_1",
          sessionId: coordSess.id,
          runId: "run_redact_1",
          generation: 1,
          source: "acp_permission_request",
          level: "L2",
          toolName: "execute",
          summary: `Push with ${ghu} and ${ghp15}`,
          commandPreview: `curl -H "${tg}" && echo "${truncPem}"`,
          matchedRule: "git_force_push",
          matchedSnippet: `export A=${ghu} B=${ghp15} C=${tg} D=${truncPem}`,
          rawInput: { cmd: `${ghu} ${ghp15} ${tg} ${truncPem}` },
          createdAt: Date.now(),
        },
      }),
    );
    await apprUiPromise;
    await new Promise((r) => setTimeout(r, 80));

    const persistedAppr = hub.orchestrator.listPendingApprovals(20).find((a) => a.approvalId === "appr_redact_node_1");
    expect(persistedAppr).toBeDefined();
    const persistedJson = JSON.stringify(persistedAppr);
    for (const secret of [ghu, ghp15, tg, "BEGIN PRIVATE KEY"]) {
      expect(persistedJson).not.toContain(secret);
    }
    expect(channelDeliveries.length).toBeGreaterThanOrEqual(1);
    const imMarkdown = channelDeliveries.map((d) => d.markdown).join("\n");
    for (const secret of [ghu, ghp15, tg, "BEGIN PRIVATE KEY"]) {
      expect(imMarkdown).not.toContain(secret);
    }

    // Record a session assistant_final containing all 4 secret shapes and verify closure synthesis redacts them cleanly
    const tRec = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "redact-closure-turn-1",
      sessionId: workerSess.id,
      cwd: dir,
      userPrompt: "Summarize diagnostics",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: workerSess.id,
      runId: tRec.runId,
      generation: tRec.generation,
      event: {
        type: "done",
        finalText: `Completed run with leaks ${ghu} ${ghp15} ${tg} ${truncPem}`,
      },
    });

    const detClosureRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/${ws.id}/generate-closure-summary`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "deterministic" }),
      },
    );
    expect(detClosureRes.status).toBe(200);
    const detClosure = (await detClosureRes.json()) as {
      mode: string;
      usedBotCoordinator: boolean;
      closureSummary: string;
    };
    expect(detClosure.mode).toBe("deterministic");
    expect(detClosure.usedBotCoordinator).toBe(false);
    expect(() => assertNoSecrets(detClosure.closureSummary)).not.toThrow();
    for (const secret of [ghu, ghp15, tg, "BEGIN PRIVATE KEY"]) {
      expect(detClosure.closureSummary).not.toContain(secret);
    }

    // 2. [BE-P1-4] Human-created doc (authorBotId === null) cannot be overwritten by participating non-coordinator Bot
    const humanDocRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/docs/human-spec`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ title: "Human Spec", contentMd: "Authoritative human requirements." }),
    });
    expect(humanDocRes.status).toBe(200);
    expect(((await humanDocRes.json()) as { doc: { authorBotId: string | null } }).doc.authorBotId).toBeNull();

    const workerHijackHuman = await callMcpTool(
      info.baseUrl,
      hub,
      workerSess.id,
      "nous_workstream_write_doc",
      {
        workstreamId: ws.id,
        slug: "human-spec",
        title: "Hijacked",
        contentMd: "Should fail",
      },
    );
    expect(workerHijackHuman.isError).toBe(true);
    expect(workerHijackHuman.text).toContain("DOC_OWNED_BY_ANOTHER_BOT");

    // Coordinator CAN edit human-spec and preserves authorBotId === null
    const coordEditHuman = await callMcpTool(
      info.baseUrl,
      hub,
      coordSess.id,
      "nous_workstream_write_doc",
      {
        workstreamId: ws.id,
        slug: "human-spec",
        title: "Human Spec (Annotated)",
        contentMd: "Authoritative human requirements + coordinator notes.",
      },
    );
    expect(coordEditHuman.isError).toBe(false);
    expect((coordEditHuman.data as { doc: { authorBotId: string | null } }).doc.authorBotId).toBeNull();

    // Coordinator editing worker's doc preserves workerBot.id so worker can still edit afterwards
    const workerWriteOwn = await callMcpTool(
      info.baseUrl,
      hub,
      workerSess.id,
      "nous_workstream_write_doc",
      {
        workstreamId: ws.id,
        slug: "worker-notes",
        title: "Worker Notes",
        contentMd: "Initial notes",
      },
    );
    expect(workerWriteOwn.isError).toBe(false);

    const coordPolishWorker = await callMcpTool(
      info.baseUrl,
      hub,
      coordSess.id,
      "nous_workstream_write_doc",
      {
        workstreamId: ws.id,
        slug: "worker-notes",
        title: "Worker Notes (Polished)",
        contentMd: "Polished by coordinator",
      },
    );
    expect(coordPolishWorker.isError).toBe(false);
    expect((coordPolishWorker.data as { doc: { authorBotId: string | null } }).doc.authorBotId).toBe(
      workerBot.id,
    );

    const workerReEditOwn = await callMcpTool(
      info.baseUrl,
      hub,
      workerSess.id,
      "nous_workstream_write_doc",
      {
        workstreamId: ws.id,
        slug: "worker-notes",
        title: "Worker Notes v2",
        contentMd: "Worker can still update its own doc!",
      },
    );
    expect(workerReEditOwn.isError).toBe(false);

    // 3. [BE-P1-5] Honest generate-closure-summary mode: "bot" (online coordinator -> usedBotCoordinator: true; no online coordinator -> explicit fallbackReason)
    const sessionCountBefore = hub.orchestrator.listSessions().length;
    const botClosureRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/${ws.id}/generate-closure-summary`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "bot" }),
      },
    );
    expect(botClosureRes.status).toBe(200);
    const botClosure = (await botClosureRes.json()) as {
      mode: string;
      usedBotCoordinator: boolean;
      fallbackReason: string | null;
      closureSummary: string;
    };
    expect(botClosure.mode).toBe("bot");
    expect(botClosure.usedBotCoordinator).toBe(true);
    expect(botClosure.fallbackReason).toBeNull();
    expect(botClosure.closureSummary).toContain("主控 Bot 深度总结");
    expect(botClosure.closureSummary).not.toContain(ghu);
    expect(hub.orchestrator.listSessions().length).toBe(sessionCountBefore); // Zero ephemeral session pollution!

    // Workstream without coordinator -> mode: "bot" explicitly reports fallbackReason: "no_online_coordinator"
    const wsNoCoord = hub.orchestrator.createWorkstream({
      title: "No Coordinator WS",
      briefMd: "Manual workstream",
      coordinatorBotId: null,
    });
    const fallbackRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/${wsNoCoord.id}/generate-closure-summary`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "bot" }),
      },
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = (await fallbackRes.json()) as {
      mode: string;
      usedBotCoordinator: boolean;
      fallbackReason: string | null;
      closureSummary: string;
    };
    expect(fallbackJson.mode).toBe("bot");
    expect(fallbackJson.usedBotCoordinator).toBe(false);
    expect(fallbackJson.fallbackReason).toBe("no_online_coordinator");
    expect(fallbackJson.closureSummary).toContain("## 最终方案");

    // 4. [BE-P1-5] nous_workstream_archive forceRunning non-boolean bypass ("true" / 1) escalates to L2 AND fails strict boolean check
    const seenForceApprovalIds = new Set<string>();
    for (const badForce of ["true", 1] as unknown[]) {
      const apprP = ui.waitFor((f) => {
        if (f.scope !== "durable" || f.event.kind !== "approval_req" || f.event.sessionId !== coordSess.id) {
          return false;
        }
        const payload = f.event.payload as { toolName?: string; approvalId?: string };
        return (
          payload.toolName === "nous_workstream_archive" &&
          typeof payload.approvalId === "string" &&
          !seenForceApprovalIds.has(payload.approvalId)
        );
      });
      const callP = callMcpTool(info.baseUrl, hub, coordSess.id, "nous_workstream_archive", {
        workstreamId: ws.id,
        forceRunning: badForce,
      });
      const frame = await apprP;
      const aid = String((frame.event.payload as { approvalId?: string }).approvalId ?? "");
      seenForceApprovalIds.add(aid);
      hub.orchestrator.resolveApproval({
        approvalId: aid,
        sessionId: coordSess.id,
        decision: "allow_once",
        resolvedBy: "owner",
        dispatchToNode: false,
      });
      const outcome = await callP;
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toContain("INVALID_ARGUMENT");
    }
  });

  it("[FE-P1-6 #3] supports POST /api/v1/nodes/:id/dismiss-offline, excludes dismissed offline nodes from inbox, and re-surfaces after reconnect/disconnect", async () => {
    const dir = makeDir("nous-v072-dismiss-offline");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = { authorization: `Bearer ${hub.apiToken}` };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    // 404 on unknown node
    const missingRes = await fetch(`${info.baseUrl}/api/v1/nodes/unknown-node/dismiss-offline`, {
      method: "POST",
      headers,
    });
    expect(missingRes.status).toBe(404);
    expect(((await missingRes.json()) as { error: string }).error).toBe("NODE_NOT_FOUND");

    // Connect node -> 409 NODE_ONLINE while online
    const onlineNode = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-spare-box",
      allowedRoots: [dir],
    });
    const onlineRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-spare-box/dismiss-offline`, {
      method: "POST",
      headers,
    });
    expect(onlineRes.status).toBe(409);
    expect(((await onlineRes.json()) as { error: string }).error).toBe("NODE_ONLINE");

    // Disconnect -> appears in /api/v1/inbox and /api/v1/needs-you
    onlineNode.ws.terminate();
    await new Promise((r) => setTimeout(r, 80));

    const inboxBefore = (await (await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })).json()) as {
      offlineNodes: Array<{ id: string }>;
      totalCount: number;
    };
    expect(inboxBefore.offlineNodes.map((n) => n.id)).toContain("node-spare-box");
    expect(inboxBefore.totalCount).toBe(1);

    // Dismiss offline alert -> 200, broadcasts node_status & inbox_updated, removes from inbox & needs-you
    const inboxEventPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "inbox_updated",
    );
    const dismissRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-spare-box/dismiss-offline`, {
      method: "POST",
      headers,
    });
    expect(dismissRes.status).toBe(200);
    const dismissJson = (await dismissRes.json()) as {
      ok: boolean;
      nodeId: string;
      dismissedAt: number;
    };
    expect(dismissJson.ok).toBe(true);
    expect(dismissJson.nodeId).toBe("node-spare-box");
    expect(dismissJson.dismissedAt).toBeGreaterThan(0);
    await inboxEventPromise;

    const inboxAfter = (await (await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })).json()) as {
      offlineNodes: Array<{ id: string }>;
      totalCount: number;
    };
    expect(inboxAfter.offlineNodes).toEqual([]);
    expect(inboxAfter.totalCount).toBe(0);

    const needsYouAfter = (await (
      await fetch(`${info.baseUrl}/api/v1/needs-you`, { headers })
    ).json()) as { offlineNodes: Array<{ id: string }>; totalCount: number };
    expect(needsYouAfter.offlineNodes).toEqual([]);
    expect(needsYouAfter.totalCount).toBe(0);

    // Reconnect and later disconnect -> re-surfaces in inbox automatically!
    const reconnected = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-spare-box",
      allowedRoots: [dir],
      keyPair: onlineNode.keyPair,
    });
    reconnected.ws.terminate();
    await new Promise((r) => setTimeout(r, 80));

    const inboxResurfaced = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { offlineNodes: Array<{ id: string }>; totalCount: number };
    expect(inboxResurfaced.offlineNodes.map((n) => n.id)).toContain("node-spare-box");
    expect(inboxResurfaced.totalCount).toBe(1);
  });

  it("[R2-P0-2, R2-P0-3, R2-P2-3, R2-P2-4] blocks unbound brief edits on coordinatorless workstreams, redacts continuity briefs end-to-end & on legacy rows, broadcasts workstreamId on durable events, and hardens SSRF + empty-allowedRoots repo-files", async () => {
    const dir = makeDir("nous-v072-r2-hub");
    const repoPath = join(dir, "registered-repo");
    mkdirSync(join(repoPath, "subdir"), { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      updateDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      updateFetch: (async () =>
        new Response(JSON.stringify({ version: HUB_VERSION }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-r2-empty",
      allowedRoots: [],
      onRpc: (method, params) => {
        if (method === "repo.list_files" || method === "repo.read_file") {
          const baseRoots = params.allowedBaseRoots as string[] | undefined;
          if (String(params.repoRoot).endsWith("escape-link") && Array.isArray(baseRoots) && baseRoots.length > 0) {
            throw new Error(
              `PATH_OUTSIDE_ALLOWED_ROOTS: Repository root "${String(params.repoRoot)}" resolves outside allowed base roots`,
            );
          }
          if (method === "repo.list_files") {
            return {
              relPath: String(params.relPath ?? ""),
              entries: [{ name: "README.md", path: "README.md", kind: "file", size: 8 }],
              truncated: false,
            };
          }
          return {
            path: String(params.relPath),
            size: 8,
            binary: false,
            truncated: false,
            content: "# Demo\n",
          };
        }
        return { accepted: true, runId: String(params.runId ?? "run_ok") };
      },
    });

    const botA = hub.orchestrator.createBot({
      name: "r2-worker-a",
      defaultNodeId: "node-r2-empty",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: repoPath,
      permissionPolicy: "L1",
    });
    const botB = hub.orchestrator.createBot({
      name: "r2-worker-b",
      defaultNodeId: "node-r2-empty",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: repoPath,
      permissionPolicy: "L1",
    });

    // 1. [R2-P0-2] Coordinatorless workstream (coordinatorBotId: null):
    //    unbound L1 bot fails with WORKSTREAM_NOT_BOUND; bound L1 bot succeeds!
    const wsNoCoord = hub.orchestrator.createWorkstream({
      title: "Coordinatorless Roadmap",
      briefMd: "# Original Brief\nDo not hijack.",
      phase: "planning",
      coordinatorBotId: null,
    });
    const boundSess = hub.orchestrator.createSession({
      botId: botA.id,
      workstreamId: wsNoCoord.id,
      title: "Bound Worker",
    });
    const unboundSess = hub.orchestrator.createSession({
      botId: botB.id,
      title: "Unbound Outsider",
    });

    const hijackRes = await callMcpTool(
      info.baseUrl,
      hub,
      unboundSess.id,
      "nous_workstream_update_brief",
      {
        workstreamId: wsNoCoord.id,
        title: "Hijacked Title",
        phase: "in_progress",
        briefMd: "Injected malicious brief",
      },
    );
    expect(hijackRes.isError).toBe(true);
    expect(hijackRes.text).toContain("WORKSTREAM_NOT_BOUND");
    const afterHijack = hub.orchestrator.getWorkstream(wsNoCoord.id);
    expect(afterHijack?.title).toBe("Coordinatorless Roadmap");
    expect(afterHijack?.briefMd).toBe("# Original Brief\nDo not hijack.");
    expect(afterHijack?.phase).toBe("planning");

    const boundUpdateRes = await callMcpTool(
      info.baseUrl,
      hub,
      boundSess.id,
      "nous_workstream_update_brief",
      {
        workstreamId: wsNoCoord.id,
        phase: "in_progress",
        briefMd: "# Updated Brief\nAuthorized participant update.",
      },
    );
    expect(boundUpdateRes.isError).toBe(false);
    const afterBoundUpdate = hub.orchestrator.getWorkstream(wsNoCoord.id);
    expect(afterBoundUpdate?.phase).toBe("in_progress");
    expect(afterBoundUpdate?.briefMd).toContain("Authorized participant update.");

    // 2. [R2-P0-3 & R2-P2-3] Bound session durable WS broadcasts carry workstreamId,
    //    unbound session omits workstreamId, and rollover continuity briefs redact all secret shapes!
    const bearerSecret = "sk-live-secret9876543210abcdef";
    const ghpSecret = "ghp_1234567890abcdefghij123456";
    const tgSecret = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const urlSecret = "secretPass12345";

    const boundUsageP = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "usage" && f.event.sessionId === boundSess.id,
    );
    const boundFinalP = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "assistant_final" && f.event.sessionId === boundSess.id,
    );
    const boundPlanP = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "plan_update" && f.event.sessionId === boundSess.id,
    );

    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "r2-bound-turn-1",
      sessionId: boundSess.id,
      cwd: repoPath,
      userPrompt: "Run diagnostic and prepare rollover",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: boundSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        planId: "p-r2",
        source: "acp",
        entries: [{ content: "Audit", status: "in_progress", priority: "high" }],
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: boundSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "tool_end",
        callId: "tc-err-1",
        isError: true,
        durationMs: 12,
        output: `Auth failed: Authorization: Bearer ${bearerSecret}; token=${ghpSecret}; https://api.telegram.org/bot${tgSecret}/getMe; https://git:${urlSecret}@github.com/org/repo.git`,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: boundSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "usage",
        inputTokens: 195_000,
        cachedTokens: 150_000,
        outputTokens: 1_500,
        peakContextTokens: 190_000,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: boundSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "done",
        finalText: "Diagnostic completed with error details captured.",
      },
    });

    const [boundUsageFrame, boundFinalFrame, boundPlanFrame] = await Promise.all([
      boundUsageP,
      boundFinalP,
      boundPlanP,
    ]);
    for (const frame of [boundUsageFrame, boundFinalFrame, boundPlanFrame]) {
      expect(frame.event.workstreamId).toBe(wsNoCoord.id);
      expect((frame.event.payload as { workstreamId?: string }).workstreamId).toBe(wsNoCoord.id);
    }

    // Unbound session durable broadcasts MUST omit workstreamId (never trigger wildcard workstream refresh!)
    const unboundUsageP = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "usage" && f.event.sessionId === unboundSess.id,
    );
    const unboundFinalP = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "assistant_final" && f.event.sessionId === unboundSess.id,
    );
    const tu = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "r2-unbound-turn-1",
      sessionId: unboundSess.id,
      cwd: repoPath,
      userPrompt: "Unbound ping",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: unboundSess.id,
      runId: tu.runId,
      generation: tu.generation,
      event: { type: "usage", inputTokens: 1000, cachedTokens: 0, outputTokens: 100 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: unboundSess.id,
      runId: tu.runId,
      generation: tu.generation,
      event: { type: "done", finalText: "Pong" },
    });
    const [unboundUsageFrame, unboundFinalFrame] = await Promise.all([unboundUsageP, unboundFinalP]);
    expect(unboundUsageFrame.event.workstreamId).toBeUndefined();
    expect((unboundUsageFrame.event.payload as { workstreamId?: unknown }).workstreamId).toBeUndefined();
    expect(unboundFinalFrame.event.workstreamId).toBeUndefined();
    expect((unboundFinalFrame.event.payload as { workstreamId?: unknown }).workstreamId).toBeUndefined();

    // Trigger rollover via POST /api/v1/sessions/:id/turns -> verify continuityBrief redaction + workstreamId on session_rolled_over!
    const rolloverFrameP = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === boundSess.id,
    );
    const turn2Res = await fetch(`${info.baseUrl}/api/v1/sessions/${boundSess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Continue after rollover", cwd: repoPath }),
    });
    expect(turn2Res.status).toBe(202);
    const turn2Receipt = (await turn2Res.json()) as {
      sessionId: string;
      rolledOverFrom?: string;
      continuityBrief?: string;
    };
    expect(turn2Receipt.rolledOverFrom).toBe(boundSess.id);
    expect(turn2Receipt.continuityBrief).toBeTruthy();

    const rolloverFrame = await rolloverFrameP;
    expect(rolloverFrame.event.workstreamId).toBe(wsNoCoord.id);
    const roPayload = rolloverFrame.event.payload as {
      workstreamId?: string;
      continuityBrief?: string;
      toSessionId?: string;
    };
    expect(roPayload.workstreamId).toBe(wsNoCoord.id);
    expect(roPayload.toSessionId).toBe(turn2Receipt.sessionId);

    const leakedSecrets = [bearerSecret, ghpSecret, tgSecret, urlSecret];
    for (const secret of leakedSecrets) {
      expect(turn2Receipt.continuityBrief ?? "").not.toContain(secret);
      expect(roPayload.continuityBrief ?? "").not.toContain(secret);
      expect(hub.orchestrator.getSession(turn2Receipt.sessionId)?.continuityBrief ?? "").not.toContain(
        secret,
      );
    }

    // Simulate a legacy pre-fix DB row with unredacted secrets in sessions.continuity_brief and session_rolled_over event
    const legacyBrief = `Legacy brief leak: Authorization: Bearer ${bearerSecret} ${ghpSecret} https://api.telegram.org/bot${tgSecret}/getMe https://git:${urlSecret}@github.com/org/repo.git`;
    hub.coreDb.db
      .prepare("UPDATE sessions SET continuity_brief = ? WHERE id = ?")
      .run(legacyBrief, turn2Receipt.sessionId);
    hub.coreDb.db
      .prepare(
        "UPDATE session_events SET payload_json = ? WHERE session_id = ? AND kind = 'session_rolled_over'",
      )
      .run(
        JSON.stringify({
          fromSessionId: boundSess.id,
          toSessionId: turn2Receipt.sessionId,
          continuityBrief: legacyBrief,
        }),
        boundSess.id,
      );

    const [sessApiRes, chainApiRes, eventsApiRes, traceApiRes, wsTraceApiRes] = await Promise.all([
      fetch(`${info.baseUrl}/api/v1/sessions/${turn2Receipt.sessionId}`, { headers }),
      fetch(`${info.baseUrl}/api/v1/sessions/${turn2Receipt.sessionId}/rollover-chain`, { headers }),
      fetch(`${info.baseUrl}/api/v1/sessions/${boundSess.id}/events`, { headers }),
      fetch(`${info.baseUrl}/api/v1/traces/${boundSess.id}`, { headers }),
      fetch(`${info.baseUrl}/api/v1/workstreams/${wsNoCoord.id}/trace`, { headers }),
    ]);
    for (const res of [sessApiRes, chainApiRes, traceApiRes, wsTraceApiRes]) {
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).toContain("[REDACTED_SECRET]");
      for (const secret of leakedSecrets) {
        expect(bodyText).not.toContain(secret);
      }
    }
    expect(eventsApiRes.status).toBe(200);
    const eventsJson = (await eventsApiRes.json()) as {
      session: { continuityBrief?: string | null } | null;
      events: Array<{ kind: string; payload?: { continuityBrief?: string } }>;
    };
    const roEventBrief =
      eventsJson.events.find((e) => e.kind === "session_rolled_over")?.payload?.continuityBrief ?? "";
    expect(roEventBrief).toContain("[REDACTED_SECRET]");
    expect(eventsJson.session?.continuityBrief ?? "").toContain("[REDACTED_SECRET]");
    for (const secret of leakedSecrets) {
      expect(roEventBrief).not.toContain(secret);
      expect(eventsJson.session?.continuityBrief ?? "").not.toContain(secret);
    }

    // 3. [R2-P2-4] Additional SSRF IPs (Alibaba Cloud IMDS 100.100.100.200 & IPv4-translated ::ffff:0:0:0/96)
    for (const badIp of [
      "100.100.100.200",
      "::ffff:100.100.100.200",
      "64:ff9b::100.100.100.200",
      "::ffff:0:127.0.0.1",
      "::ffff:0:169.254.169.254",
      "::ffff:0:100.100.100.200",
      "::ffff:0:0.0.0.0",
      "::ffff:0:7f00:1",
    ]) {
      expect(isDisallowedUpdateIp(badIp), `Expected ${badIp} to be disallowed`).toBe(true);
    }
    expect(isDisallowedUpdateIp("100.100.100.201")).toBe(false);

    for (const badUrl of [
      "http://100.100.100.200/latest/meta-data/",
      "http://[::ffff:100.100.100.200]/latest/meta-data/",
      "http://[::ffff:0:127.0.0.1]/latest.json",
      "http://[::ffff:0:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:0:100.100.100.200]/latest/meta-data/",
    ]) {
      const res = await fetch(
        `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent(badUrl)}`,
        { headers },
      );
      expect(res.status, `Expected 400 for ${badUrl}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("INVALID_UPDATER_ENDPOINT");
    }

    // 4. [R2-P2-4] Empty allowedRoots passes matched project allowedBaseRoots on RPC & rejects symlink escape
    hub.orchestrator.createProject({
      name: "R2 Demo Repo",
      nodeId: "node-r2-empty",
      repoPath,
      defaultBranch: "main",
    });

    const subCwd = join(repoPath, "subdir");
    const okTreeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-r2-empty/files/tree?cwd=${encodeURIComponent(subCwd)}`,
      { headers },
    );
    expect(okTreeRes.status).toBe(200);
    const listCall = [...node.calls].reverse().find((c) => c.method === "repo.list_files");
    expect(listCall?.params.allowedBaseRoots).toEqual([normalizeRemotePath(HOST_PLATFORM, repoPath)]);

    const okContentRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-r2-empty/files/content?cwd=${encodeURIComponent(subCwd)}&path=README.md`,
      { headers },
    );
    expect(okContentRes.status).toBe(200);
    const readCall = [...node.calls].reverse().find((c) => c.method === "repo.read_file");
    expect(readCall?.params.allowedBaseRoots).toEqual([normalizeRemotePath(HOST_PLATFORM, repoPath)]);

    const escapeCwd = join(repoPath, "escape-link");
    const escapeTreeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-r2-empty/files/tree?cwd=${encodeURIComponent(escapeCwd)}`,
      { headers },
    );
    expect(escapeTreeRes.status).toBe(400);
    expect(((await escapeTreeRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");

    const escapeContentRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-r2-empty/files/content?cwd=${encodeURIComponent(escapeCwd)}&path=secret.txt`,
      { headers },
    );
    expect(escapeContentRes.status).toBe(400);
    expect(((await escapeContentRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
  });

  it("[v0.7.3 Part A] hardens POST /api/v1/sessions/:id/rollback for non-worktree, chatOnly, no_checkpoint_for_turn, checkpointing pre-validation, allowedRoots, RPC errors, and approvals_updated broadcast", async () => {
    const dir = makeDir("nous-v073-part-a-rollback");
    const allowedRoot = join(dir, "workspace");
    const wtPath = join(allowedRoot, "repo-wt");
    const outsideWt = join(dir, "outside-wt");
    mkdirSync(wtPath, { recursive: true });
    mkdirSync(outsideWt, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      outboxPollMs: 15,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    let restoreMode: "ok" | "enoent" | "bad_ref" = "ok";
    const runTurnCalls: Array<Record<string, unknown>> = [];
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-rb-1",
      allowedRoots: [allowedRoot],
      onRpc: (method, params) => {
        if (method === "session.run_turn") {
          runTurnCalls.push(params);
          return { accepted: true };
        }
        if (method === "worktree.restore") {
          if (restoreMode === "enoent") {
            throw new Error("ENOENT: no such file or directory, chdir '/missing/wt'");
          }
          if (restoreMode === "bad_ref") {
            throw new Error("fatal: Not a valid object name refs/agentos/checkpoints/missing/turn/1");
          }
          return { restoredFiles: 2, removedExtraFiles: ["extra.tmp"], prunedCheckpoints: 1 };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "rollback-bot",
      defaultNodeId: "node-rb-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: allowedRoot,
      permissionPolicy: "L1",
    });

    const countRestoreCalls = () => node.calls.filter((c) => c.method === "worktree.restore").length;

    // 1. Malformed JSON & invalid schema -> 400 INVALID_REQUEST; unknown session -> 404 SESSION_NOT_FOUND
    const sessNoWt = hub.orchestrator.createSession({ botId: bot.id });
    const badJsonRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessNoWt.id}/rollback`, {
      method: "POST",
      headers,
      body: "{bad-json",
    });
    expect(badJsonRes.status).toBe(400);
    expect(((await badJsonRes.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    const badSchemaRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessNoWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: -1 }),
    });
    expect(badSchemaRes.status).toBe(400);
    expect(((await badSchemaRes.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    const notFoundRes = await fetch(`${info.baseUrl}/api/v1/sessions/sess_missing_404/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0 }),
    });
    expect(notFoundRes.status).toBe(404);
    expect(((await notFoundRes.json()) as { error: string }).error).toBe("SESSION_NOT_FOUND");

    // 2. Spec §1.3 Case 1: Non-worktree session Turn 1 error -> rollback { targetTurnIndex: 0, refName: "HEAD" }
    const t1Sub = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "nw-t1",
      sessionId: sessNoWt.id,
      userPrompt: "Turn 1 prompt",
      cwd: allowedRoot,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sessNoWt.id,
      runId: t1Sub.runId,
      generation: 1,
      event: { type: "error", code: "NODE_OFFLINE", message: "node disconnected", retryable: true },
    });

    const c1Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sessNoWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0, refName: "HEAD" }),
    });
    expect(c1Res.status).toBe(200);
    const c1Body = (await c1Res.json()) as {
      ok: boolean;
      restored: { skipped?: boolean; reason?: string; restoredFiles?: number };
      rollback: { turnCount: number; generation: number; nativeSessionRef: string | null };
    };
    expect(c1Body.ok).toBe(true);
    expect(c1Body.restored).toEqual({ skipped: true, reason: "no_worktree", restoredFiles: 0 });
    expect(c1Body.rollback.turnCount).toBe(0);
    expect(c1Body.rollback.generation).toBe(2);
    expect(countRestoreCalls()).toBe(0);

    const c1RbEvt = hub.orchestrator
      .listSessionEvents(sessNoWt.id, { tail: 20 })
      .find((e) => e.kind === "rollback");
    expect(c1RbEvt?.payload).toMatchObject({ restoreSkippedReason: "no_worktree" });
    expect((c1RbEvt?.payload as { refName?: string } | undefined)?.refName).toBeUndefined();

    // 3. Spec §1.3 Case 3: Non-worktree session explicit non-HEAD checkpoint ref -> 400 MISSING_WORKTREE_PATH
    const c3Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sessNoWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        targetTurnIndex: 0,
        refName: "refs/agentos/checkpoints/fake/turn/1",
      }),
    });
    expect(c3Res.status).toBe(400);
    expect(((await c3Res.json()) as { error: string }).error).toBe("MISSING_WORKTREE_PATH");

    // 4. Spec §1.3 Case 2: Non-worktree session Turn 2 error -> rollback { targetTurnIndex: 1 }, then resend triggers cross_provider_handoff
    const t1Ok = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "nw-t1-ok",
      sessionId: sessNoWt.id,
      userPrompt: "Remember alpha=42",
      cwd: allowedRoot,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sessNoWt.id,
      runId: t1Ok.runId,
      generation: t1Ok.generation,
      event: { type: "done", finalText: "Noted alpha=42", nativeSessionRef: "native-ref-1" },
    });
    const t2Err = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "nw-t2-err",
      sessionId: sessNoWt.id,
      userPrompt: "Turn 2 fails",
      cwd: allowedRoot,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sessNoWt.id,
      runId: t2Err.runId,
      generation: t2Err.generation,
      event: { type: "error", code: "UPSTREAM_500", message: "boom", retryable: true },
    });

    const c2Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sessNoWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 1 }),
    });
    expect(c2Res.status).toBe(200);
    const c2Body = (await c2Res.json()) as {
      ok: boolean;
      restored: { skipped?: boolean; reason?: string };
      rollback: { turnCount: number; nativeSessionRef: string | null };
    };
    expect(c2Body.restored.reason).toBe("no_worktree");
    expect(c2Body.rollback.turnCount).toBe(1);
    expect(c2Body.rollback.nativeSessionRef).toBeNull();

    const prevRunTurnLen = runTurnCalls.length;
    const resendRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessNoWt.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Retry Turn 2 with handoff", cwd: allowedRoot }),
    });
    expect(resendRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 80));
    const handoffDispatch = runTurnCalls
      .slice(prevRunTurnLen)
      .find((p) => p.sessionId === sessNoWt.id);
    expect(handoffDispatch).toBeTruthy();
    const combinedPrompt = `${String(handoffDispatch?.systemPrompt ?? "")}\n${String(handoffDispatch?.userPrompt ?? "")}`;
    expect(combinedPrompt).toContain("Remember alpha=42");
    expect(combinedPrompt).toContain("Noted alpha=42");
    const handoffEvt = hub.orchestrator
      .listSessionEvents(sessNoWt.id, { tail: 20 })
      .find((e) => e.kind === "cross_provider_handoff");
    expect(handoffEvt).toBeTruthy();

    // 5. Spec §1.3 Case 4: Worktree session with Turn 1 lacking a checkpoint -> graceful downgrade no_checkpoint_for_turn
    const sessWt = hub.orchestrator.createSession({
      botId: bot.id,
      worktreePath: wtPath,
      branchName: "feat/rb",
    });
    const wtT1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "wt-t1",
      sessionId: sessWt.id,
      userPrompt: "Read-only turn 1",
      cwd: wtPath,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sessWt.id,
      runId: wtT1.runId,
      generation: wtT1.generation,
      event: { type: "done", finalText: "Done without checkpoint" },
    });
    // Unlock from checkpointing back to idle without recording a checkpoint event
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(sessWt.id);

    const restoresBeforeC4 = countRestoreCalls();
    const c4Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 1 }),
    });
    expect(c4Res.status).toBe(200);
    const c4Body = (await c4Res.json()) as {
      ok: boolean;
      restored: { skipped?: boolean; reason?: string; restoredFiles?: number };
    };
    expect(c4Body.restored).toEqual({
      skipped: true,
      reason: "no_checkpoint_for_turn",
      restoredFiles: 0,
    });
    expect(countRestoreCalls()).toBe(restoresBeforeC4);

    // 6. Worktree session with chatOnly: true at targetTurnIndex: 0 -> reason "chat_only", 0 RPCs, NO refName: "HEAD"
    const restoresBeforeChatOnly = countRestoreCalls();
    const chatOnlyRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0, chatOnly: true }),
    });
    expect(chatOnlyRes.status).toBe(200);
    const chatOnlyBody = (await chatOnlyRes.json()) as {
      ok: boolean;
      restored: { skipped?: boolean; reason?: string };
    };
    expect(chatOnlyBody.restored).toEqual({ skipped: true, reason: "chat_only", restoredFiles: 0 });
    expect(countRestoreCalls()).toBe(restoresBeforeChatOnly);
    const latestWtRb = [...hub.orchestrator.listSessionEvents(sessWt.id, { tail: 20 })]
      .reverse()
      .find((e) => e.kind === "rollback");
    expect(latestWtRb?.payload).toMatchObject({ restoreSkippedReason: "chat_only" });
    expect((latestWtRb?.payload as { refName?: string } | undefined)?.refName).toBeUndefined();

    // 7. targetTurnIndex > turnCount -> 400 INVALID_ROLLBACK_TARGET; outside allowedRoots -> 400 PATH_OUTSIDE_ALLOWED_ROOTS
    const oobRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 5 }),
    });
    expect(oobRes.status).toBe(400);
    expect(((await oobRes.json()) as { error: string }).error).toBe("INVALID_ROLLBACK_TARGET");

    const restoresBeforeOutside = countRestoreCalls();
    const outsideRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0, worktreePath: outsideWt }),
    });
    expect(outsideRes.status).toBe(400);
    expect(((await outsideRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
    expect(countRestoreCalls()).toBe(restoresBeforeOutside);

    // 8. checkpointing status pre-validation rejects BEFORE worktree.restore (0 RPC calls!)
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'checkpointing' WHERE id = ?").run(sessWt.id);
    const restoresBeforeCp = countRestoreCalls();
    const cpBusyRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0 }),
    });
    expect(cpBusyRes.status).toBe(400);
    expect(((await cpBusyRes.json()) as { error: string }).error).toBe("CHECKPOINT_IN_PROGRESS");
    expect(countRestoreCalls()).toBe(restoresBeforeCp);
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(sessWt.id);

    // 9. Missing worktree (ENOENT) -> 400 INVALID_WORKTREE_PATH & bad ref -> 400 INVALID_GIT_REF (with chatOnly hint; NEVER downgrades!)
    restoreMode = "enoent";
    const enoentRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0 }),
    });
    expect(enoentRes.status).toBe(400);
    const enoentBody = (await enoentRes.json()) as { error: string; message: string };
    expect(enoentBody.error).toBe("INVALID_WORKTREE_PATH");
    expect(enoentBody.message).toContain("chatOnly: true");

    restoreMode = "bad_ref";
    const badRefRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        targetTurnIndex: 0,
        refName: "refs/agentos/checkpoints/missing/turn/1",
      }),
    });
    expect(badRefRes.status).toBe(400);
    const badRefBody = (await badRefRes.json()) as { error: string; message: string };
    expect(badRefBody.error).toBe("INVALID_GIT_REF");
    expect(badRefBody.message).toContain("chatOnly: true");
    restoreMode = "ok";

    // 10. Pending approval (awaiting_approval) rollback broadcasts `approvals_updated` on /ws/ui
    const sessAppr = hub.orchestrator.createSession({ botId: bot.id });
    const apprSub = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "appr-t1",
      sessionId: sessAppr.id,
      userPrompt: "Need approval",
      cwd: allowedRoot,
    });
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_rb_broadcast_1",
      sessionId: sessAppr.id,
      runId: apprSub.runId,
      generation: apprSub.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Run dangerous cmd",
      createdAt: Date.now(),
    });
    expect(hub.orchestrator.getSession(sessAppr.id)?.status).toBe("awaiting_approval");

    const apprBroadcastPromise = ui.waitFor(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "approvals_updated" &&
        f.event.sessionId === sessAppr.id,
    );
    const apprRbRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessAppr.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0 }),
    });
    expect(apprRbRes.status).toBe(200);
    const apprFrame = await apprBroadcastPromise;
    expect(apprFrame.event.payload).toMatchObject({
      reason: "rollback",
      sessionId: sessAppr.id,
      cancelledApprovals: ["appr_rb_broadcast_1"],
    });

    // 11. Offline node on worktree restore -> 503 NODE_OFFLINE (with chatOnly hint)
    node.ws.close();
    await new Promise((r) => setTimeout(r, 60));
    const offlineRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0 }),
    });
    expect(offlineRes.status).toBe(503);
    const offlineBody = (await offlineRes.json()) as { error: string; message: string };
    expect(offlineBody.error).toBe("NODE_OFFLINE");
    expect(offlineBody.message).toContain("chatOnly: true");

    // 12. Closed session -> 400 SESSION_CLOSED
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sessWt.id);
    const closedRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessWt.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0, chatOnly: true }),
    });
    expect(closedRes.status).toBe(400);
    expect(((await closedRes.json()) as { error: string }).error).toBe("SESSION_CLOSED");
  });
});
