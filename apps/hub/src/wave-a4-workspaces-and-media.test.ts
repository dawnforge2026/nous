import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import { parseUnifiedDiffFiles } from "./services/race-service.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("@nous/hub Wave A4: Dynamic Workspaces/Worktree Binding, Diff BaseRef, and Event Artifact URL Re-signing", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startHub() {
    const dir = makeDir("nous-wave-a4-hub");
    const apiToken = "wave-a4-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 40,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };
    return { hub, info, headers, dir };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }) {
    const keyPair = generateEd25519KeyPair();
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
      const timer = setTimeout(() => reject(new Error(`Node ${opts.nodeId} handshake timeout`)), 5000);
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
                  acpProviders: ["codex-acp"],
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

    return { ws, calls };
  }

  it("validates & binds workspaces via PATCH /sessions/:id, auto-binds via nous_worktree_create, aggregates /workspaces, and defaults Diff ?baseRef to worktree.baseRef", async () => {
    const { hub, info, headers } = await startHub();
    const rootDir = HOST_PLATFORM === "win32" ? "C:\\workspaces" : "/workspaces";
    const repoMain = HOST_PLATFORM === "win32" ? "C:\\workspaces\\app-core" : "/workspaces/app-core";
    const wtHotfix =
      HOST_PLATFORM === "win32"
        ? "C:\\workspaces\\wt\\app-core-hotfix"
        : "/workspaces/wt/app-core-hotfix";
    const repoSecondary =
      HOST_PLATFORM === "win32" ? "C:\\workspaces\\shared-lib" : "/workspaces/shared-lib";
    const wtSecondary =
      HOST_PLATFORM === "win32"
        ? "C:\\workspaces\\wt\\shared-lib-feat"
        : "/workspaces/wt/shared-lib-feat";
    const childWt =
      HOST_PLATFORM === "win32" ? "C:\\workspaces\\child-repo" : "/workspaces/child-repo";
    const wsSiblingWt =
      HOST_PLATFORM === "win32" ? "C:\\workspaces\\sibling-repo" : "/workspaces/sibling-repo";
    const outsidePath =
      HOST_PLATFORM === "win32" ? "D:\\forbidden\\repo" : "/etc/forbidden-repo";

    const nodeCalls = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-a4",
      allowedRoots: [rootDir],
      onRpc: (method, params) => {
        if (method === "worktree.list") {
          return { worktrees: [] };
        }
        if (method === "worktree.create") {
          return {
            worktreePath: String(params.worktreePath),
            branch: String(params.branch),
            headOid: "abc1234deadbeef",
            cowStrategy: "none",
            copiedIncludes: [],
          };
        }
        if (method === "worktree.status") {
          const wt = String(params.worktreePath);
          if (wt === wtHotfix) {
            return {
              worktreePath: wt,
              repoPath: repoMain,
              // Reflect live terminal branch switch (differs from stale session.branchName!)
              branch: "hotfix/switched-live",
              headOid: "abc1234",
              ahead: 0,
              behind: 0,
              aheadOfBase: 3,
              behindOfBase: 1,
              stagedCount: 1,
              unstagedCount: 1,
              untrackedCount: 0,
              clean: false,
              files: [
                { path: "src/a.ts", stagedStatus: "M", unstagedStatus: " ", untracked: false },
                { path: "src/b.ts", stagedStatus: " ", unstagedStatus: "M", untracked: false },
              ],
              availableBaseRefs: ["origin/release/v22.3.0", "HEAD", "main", "dev"],
            };
          }
          return {
            worktreePath: wt,
            branch: "feat/secondary",
            ahead: 1,
            behind: 0,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            clean: true,
            files: [],
            availableBaseRefs: ["HEAD", "main"],
          };
        }
        if (method === "worktree.live_diff") {
          return {
            diff: `diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new-${String(params.baseRef ?? "NONE")}\n`,
            mode: String(params.mode ?? "working_tree"),
            baseRef: params.baseRef ? String(params.baseRef) : undefined,
            mergeBaseOid: "1234567890abcdef",
          };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "Maintainer",
      defaultNodeId: "node-a4",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: rootDir,
    });
    const project = hub.orchestrator.createProject({
      name: "app-core",
      nodeId: "node-a4",
      repoPath: repoMain,
      defaultBranch: "main",
    });
    const ws = hub.orchestrator.createWorkstream({ title: "Wave A4 Release" });

    // Create an unbound session (null worktreePath)
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "Unbound Session",
    });
    expect(session.worktreePath).toBeNull();

    // 1. PATCH /sessions/:id rejects paths outside allowedRoots and .git segments
    const outsideRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ worktreePath: outsidePath }),
    });
    expect(outsideRes.status).toBe(400);
    expect(((await outsideRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const dotGitRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ worktreePath: `${repoMain}/.git` }),
    });
    expect(dotGitRes.status).toBe(400);
    expect(((await dotGitRes.json()) as { error: string }).error).toBe("INVALID_PATH");

    // 2. Bot invokes nous_worktree_create via MCP -> auto-binds primary worktree on unbound session!
    const mcpToken = hub.tools.signSessionToken(session.id);
    const mcpCreate1 = await fetch(`${info.baseUrl}/mcp/v1/sessions/${session.id}`, {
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
          name: "nous_worktree_create",
          arguments: {
            repoPath: repoMain,
            worktreePath: wtHotfix,
            branch: "hotfix/initial",
            baseRef: "origin/release/v22.3.0",
          },
        },
      }),
    });
    expect(mcpCreate1.status).toBe(200);
    const mcpPayload1 = (await mcpCreate1.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const parsedCreate1 = JSON.parse(mcpPayload1.result?.content?.[0]?.text ?? "{}") as {
      boundToSession?: boolean;
      worktreeId?: string;
    };
    expect(parsedCreate1.boundToSession).toBe(true);
    expect(parsedCreate1.worktreeId).toBeTruthy();

    // Session now has worktreePath/worktreeId bound, so Per-Turn Git Checkpoints fire automatically!
    const boundSess = hub.orchestrator.getSession(session.id)!;
    expect(boundSess.worktreePath).toBe(wtHotfix);
    expect(boundSess.worktreeId).toBe(parsedCreate1.worktreeId);
    expect(boundSess.projectId).toBe(project.id);

    // Verify Per-Turn Checkpoint outbox effect is automatically queued on turn completion
    const turnReceipt = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-cp-check",
      sessionId: session.id,
      userPrompt: "Apply hotfix",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      event: { type: "done", finalText: "Done" },
    });
    const checkpointEffects = hub.coreDb.db
      .prepare(
        "SELECT effect_type, payload_json FROM outbox_effects WHERE session_id = ? AND effect_type = 'git.checkpoint'",
      )
      .all(session.id) as Array<{ effect_type: string; payload_json: string }>;
    expect(checkpointEffects).toHaveLength(1);
    expect(JSON.parse(checkpointEffects[0]!.payload_json)).toMatchObject({
      worktreePath: wtHotfix,
    });

    // 3. Second nous_worktree_create for another repo adds a secondary workspace without replacing primary
    const mcpCreate2 = await fetch(`${info.baseUrl}/mcp/v1/sessions/${session.id}`, {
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
          name: "nous_worktree_create",
          arguments: {
            repoPath: repoSecondary,
            worktreePath: wtSecondary,
            branch: "feat/secondary",
            baseRef: "main",
          },
        },
      }),
    });
    expect(mcpCreate2.status).toBe(200);
    const mcpPayload2 = (await mcpCreate2.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const parsedCreate2 = JSON.parse(mcpPayload2.result?.content?.[0]?.text ?? "{}") as {
      boundToSession?: boolean;
    };
    expect(parsedCreate2.boundToSession).toBe(false);
    expect(hub.orchestrator.getSession(session.id)?.worktreePath).toBe(wtHotfix);

    // 4. Create a delegated child session + same-Workstream sibling session
    hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: session.id,
      workstreamId: ws.id,
      worktreePath: childWt,
      branchName: "feat/child",
      title: "Child Worker",
    });
    hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      worktreePath: wsSiblingWt,
      branchName: "feat/sibling",
      title: "Workstream Sibling",
    });

    // 5. GET /sessions/:id/workspaces?includeRelated=true returns all 4 workspaces with live git metadata
    const wsRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/workspaces?includeRelated=true`,
      { headers },
    );
    expect(wsRes.status).toBe(200);
    const wsData = (await wsRes.json()) as {
      sessionId: string;
      primaryWorktreePath: string;
      workspaces: Array<{
        origin: string;
        worktreePath: string;
        baseRef: string;
        currentBranch: string;
        ahead: number;
        behind: number;
        dirtyCount: number;
        availableBaseRefs: string[];
      }>;
    };
    expect(wsData.primaryWorktreePath).toBe(wtHotfix);
    expect(wsData.workspaces.map((w) => [w.origin, w.worktreePath])).toEqual([
      ["session", wtHotfix],
      ["session", wtSecondary],
      ["child", childWt],
      ["workstream", wsSiblingWt],
    ]);
    // Live branch reflects git switch ("hotfix/switched-live"), not stale session.branchName ("hotfix/initial")
    expect(wsData.workspaces[0]).toMatchObject({
      baseRef: "origin/release/v22.3.0",
      currentBranch: "hotfix/switched-live",
      ahead: 3,
      behind: 1,
      dirtyCount: 2,
    });
    expect(wsData.workspaces[0]?.availableBaseRefs).toContain("origin/release/v22.3.0");
    expect(wsData.workspaces[0]?.availableBaseRefs).toContain("dev");

    // 6. GET /sessions/:id/diff?mode=vs_base defaults baseRef to worktree.baseRef ("origin/release/v22.3.0")!
    const defaultDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/diff?mode=vs_base`,
      { headers },
    );
    expect(defaultDiffRes.status).toBe(200);
    const defaultDiffData = (await defaultDiffRes.json()) as { diff: string; baseRef: string };
    expect(defaultDiffData.baseRef).toBe("origin/release/v22.3.0");
    expect(defaultDiffData.diff).toContain("+new-origin/release/v22.3.0");

    // 7. Explicit ?baseRef=dev&worktreePath=<wtSecondary> overrides worktree & baseRef (even without ?mode=)
    const customDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/diff?baseRef=dev&worktreePath=${encodeURIComponent(wtSecondary)}`,
      { headers },
    );
    expect(customDiffRes.status).toBe(200);
    const customDiffData = (await customDiffRes.json()) as {
      diff: string;
      baseRef: string;
      worktreePath: string;
    };
    expect(customDiffData.baseRef).toBe("dev");
    expect(customDiffData.worktreePath).toBe(wtSecondary);
    expect(customDiffData.diff).toContain("+new-dev");

    // 8. PATCH /sessions/:id switching primary workspace to project main checkout works cleanly
    const patchRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ worktreePath: repoMain, baseRef: "main" }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { session: { worktreePath: string; branchName: string } };
    expect(patched.session.worktreePath).toBe(repoMain);
    expect(nodeCalls.calls.some((c) => c.method === "worktree.live_diff")).toBe(true);
  });

  it("re-signs expired artifact downloadUrls in GET /api/v1/sessions/:id/events for user_msg and assistant_final", async () => {
    const { hub, info, headers } = await startHub();
    hub.orchestrator.upsertNode({
      id: "node-media",
      name: "Media Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-media",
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
      name: "MediaBot",
      defaultNodeId: "node-media",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
    });
    const session = hub.orchestrator.createSession({ botId: bot.id, title: "Image History" });

    // Store two PNG artifacts
    const pngBytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pngBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
    const art1 = hub.artifacts.put({ data: pngBytes1, mimeType: "image/png", sessionId: session.id });
    const art2 = hub.artifacts.put({ data: pngBytes2, mimeType: "image/png", sessionId: session.id });

    // Mint ALREADY-EXPIRED tokens (ttlMs = -60_000)
    const expiredToken1 = hub.artifacts.signToken(art1.id, -60_000);
    const expiredToken2 = hub.artifacts.signToken(art2.id, -60_000);
    const expiredUrl1 = `${info.baseUrl}/api/v1/artifacts/${art1.id}?token=${expiredToken1}`;
    const expiredUrl2 = `${info.baseUrl}/api/v1/artifacts/${art2.id}?token=${expiredToken2}`;

    // Confirm expired URL genuinely returns 401 before reload
    const beforeFetch = await fetch(expiredUrl1);
    expect(beforeFetch.status).toBe(401);

    // Persist user_msg & assistant_final with expired artifact downloadUrls
    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-media-1",
      sessionId: session.id,
      userPrompt: "Look at this screenshot",
      artifacts: [
        {
          artifactId: art1.id,
          mime: "image/png",
          byteSize: art1.byteSize,
          sha256: art1.sha256,
          filename: "input.png",
          downloadUrl: expiredUrl1,
        },
      ],
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "done",
        finalText: "Here is the annotated result",
        artifacts: [
          {
            artifactId: art2.id,
            mime: "image/png",
            byteSize: art2.byteSize,
            sha256: art2.sha256,
            filename: "output.png",
            downloadUrl: expiredUrl2,
          },
        ],
      },
    });

    // Reload history via GET /api/v1/sessions/:id/events
    const eventsRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}/events`, {
      headers,
    });
    expect(eventsRes.status).toBe(200);
    const eventsData = (await eventsRes.json()) as {
      events: Array<{
        kind: string;
        payload: { artifacts?: Array<{ artifactId: string; downloadUrl?: string; filename?: string }> };
      }>;
    };

    const userEvt = eventsData.events.find((e) => e.kind === "user_msg");
    const assistantEvt = eventsData.events.find((e) => e.kind === "assistant_final");
    const freshUrl1 = userEvt?.payload.artifacts?.[0]?.downloadUrl ?? "";
    const freshUrl2 = assistantEvt?.payload.artifacts?.[0]?.downloadUrl ?? "";

    expect(freshUrl1).not.toBe(expiredUrl1);
    expect(freshUrl2).not.toBe(expiredUrl2);
    expect(freshUrl1).toContain(`/api/v1/artifacts/${art1.id}?token=`);
    expect(freshUrl2).toContain(`/api/v1/artifacts/${art2.id}?token=`);

    // Freshly re-signed URLs succeed without Authorization header (works directly in <img src="...">)
    const imgRes1 = await fetch(freshUrl1);
    expect(imgRes1.status).toBe(200);
    expect(imgRes1.headers.get("content-type")).toBe("image/png");
    expect(imgRes1.headers.get("content-disposition")).toBe("inline");
    expect(Buffer.from(await imgRes1.arrayBuffer()).equals(pngBytes1)).toBe(true);

    const imgRes2 = await fetch(freshUrl2);
    expect(imgRes2.status).toBe(200);
    expect(Buffer.from(await imgRes2.arrayBuffer()).equals(pngBytes2)).toBe(true);
  });

  it("Wave 3.3: ArtifactStore defaults to 24h TTL, GET /artifacts/:id supports Hub auth fallback, /sign & /refresh-urls mint fresh URLs, and resolveTurnArtifacts always re-signs stale client URLs", async () => {
    const { hub, info, headers } = await startHub();
    const apiToken = hub.apiToken;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    const stored = hub.artifacts.put({ data: pngBytes, mimeType: "image/png" });

    // 1. Default signToken TTL is 24 hours (not 5 minutes)
    const beforeSign = Date.now();
    const defaultToken = hub.artifacts.signToken(stored.id);
    const expMs = Number(defaultToken.split(".")[0]);
    expect(expMs - beforeSign).toBeGreaterThanOrEqual(23.5 * 60 * 60_000);
    expect(expMs - beforeSign).toBeLessThanOrEqual(24.5 * 60 * 60_000);
    expect(hub.artifacts.verifyToken(stored.id, defaultToken)).toBe(true);

    // 2. Expired token without Hub auth -> strictly 401
    const expiredToken = hub.artifacts.signToken(stored.id, -60_000);
    const expiredUrl = `${info.baseUrl}/api/v1/artifacts/${stored.id}?token=${expiredToken}`;
    expect((await fetch(expiredUrl)).status).toBe(401);
    expect((await fetch(`${info.baseUrl}/api/v1/artifacts/${stored.id}`)).status).toBe(401);

    // 3. Expired or missing token WITH Hub Bearer auth -> 200 fallback
    const authedNoToken = await fetch(`${info.baseUrl}/api/v1/artifacts/${stored.id}`, { headers });
    expect(authedNoToken.status).toBe(200);
    expect(Buffer.from(await authedNoToken.arrayBuffer()).equals(pngBytes)).toBe(true);

    const authedExpiredToken = await fetch(expiredUrl, { headers });
    expect(authedExpiredToken.status).toBe(200);

    // 4. Valid HttpOnly session cookie fallback
    const loginRes = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: apiToken }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0] ?? "";
    expect(cookiePair).toContain("nous_session=");
    const cookieAuthed = await fetch(expiredUrl, { headers: { cookie: cookiePair } });
    expect(cookieAuthed.status).toBe(200);

    // 5. GET /api/v1/artifacts/:id/sign & POST /api/v1/artifacts/refresh-urls
    expect((await fetch(`${info.baseUrl}/api/v1/artifacts/${stored.id}/sign`)).status).toBe(401);
    const signRes = await fetch(`${info.baseUrl}/api/v1/artifacts/${stored.id}/sign`, { headers });
    expect(signRes.status).toBe(200);
    const signJson = (await signRes.json()) as { artifactId: string; downloadUrl: string };
    expect(signJson.artifactId).toBe(stored.id);
    expect(signJson.downloadUrl).not.toBe(expiredUrl);
    expect((await fetch(signJson.downloadUrl)).status).toBe(200);

    const refreshRes = await fetch(`${info.baseUrl}/api/v1/artifacts/refresh-urls`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ artifactIds: [stored.id, "art_missing"] }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshJson = (await refreshRes.json()) as {
      urls: Record<string, { downloadUrl: string } | null>;
    };
    expect(refreshJson.urls[stored.id]?.downloadUrl).toContain(`/api/v1/artifacts/${stored.id}?token=`);
    expect(refreshJson.urls.art_missing).toBeNull();
    expect((await fetch(refreshJson.urls[stored.id]!.downloadUrl)).status).toBe(200);

    // 6. POST /api/v1/sessions/:id/turns always re-signs stale/expired client downloadUrl!
    hub.orchestrator.upsertNode({
      id: "node-w33-art",
      name: "Node W33",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-w33-art",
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
      name: "W33ArtBot",
      defaultNodeId: "node-w33-art",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Stale Draft Send" });
    const sendRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        userPrompt: "Inspect attached screenshot",
        artifacts: [
          {
            artifactId: stored.id,
            mime: "image/png",
            byteSize: stored.byteSize,
            sha256: stored.sha256,
            filename: "draft.png",
            downloadUrl: expiredUrl,
          },
        ],
      }),
    });
    expect(sendRes.status).toBe(202);
    const persistedEvents = hub.orchestrator.listSessionEvents(sess.id);
    const userMsgEvt = persistedEvents.find((e) => e.kind === "user_msg");
    const sentArt = (userMsgEvt?.payload as { artifacts?: Array<{ downloadUrl?: string }> })?.artifacts?.[0];
    expect(sentArt?.downloadUrl).toBeDefined();
    expect(sentArt?.downloadUrl).not.toBe(expiredUrl);
    expect((await fetch(sentArt!.downloadUrl!)).status).toBe(200);
  });

  it("propagates preferRemoteBase for default vs_base baseline, preserves explicit manual baseRef, forwards checkpoint diff stats, and counts +++/--- lines in parseUnifiedDiffFiles", async () => {
    const { hub, info, headers } = await startHub();
    const rootDir = HOST_PLATFORM === "win32" ? "C:\\workspaces" : "/workspaces";
    const repoPath = HOST_PLATFORM === "win32" ? "C:\\workspaces\\demo" : "/workspaces/demo";
    const wtPath = HOST_PLATFORM === "win32" ? "C:\\workspaces\\wt\\demo-feat" : "/workspaces/wt/demo-feat";

    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-base-pref",
      allowedRoots: [rootDir],
      onRpc: (method, params) => {
        rpcLog.push({ method, params });
        if (method === "worktree.status") {
          const preferRemote = Boolean(params.preferRemoteBase);
          return {
            worktreePath: String(params.worktreePath),
            repoPath,
            branch: "feat/demo",
            headOid: "1111111",
            ahead: 0,
            behind: 0,
            aheadOfBase: 1,
            behindOfBase: 0,
            defaultBaseRef: "origin/dev",
            baseRefValid: String(params.baseRef ?? "") !== "origin/deleted-branch",
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            clean: true,
            files: [],
            availableBaseRefs: preferRemote
              ? ["origin/dev", "dev", "HEAD"]
              : ["dev", "origin/dev", "HEAD"],
          };
        }
        if (method === "worktree.live_diff") {
          const resolvedBase = params.preferRemoteBase ? "origin/dev" : String(params.baseRef ?? "dev");
          return {
            diff: `diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1,2 @@\n const a = 1;\n+const base = "${resolvedBase}";\n`,
            mode: String(params.mode ?? "vs_base"),
            baseRef: resolvedBase,
            mergeBaseOid: "abcdef1234567890",
            truncated: false,
          };
        }
        if (method === "worktree.diff") {
          return {
            diff: "diff --git a/c.ts b/c.ts\n--- a/c.ts\n+++ b/c.ts\n@@ -1,2 +1,2 @@\n---old\n+++new\n",
            truncated: true,
            stats: { filesChanged: 12, additions: 63444, deletions: 18 },
          };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "BaseBot",
      defaultNodeId: "node-base-pref",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: rootDir,
    });
    const project = hub.orchestrator.createProject({
      name: "demo",
      nodeId: "node-base-pref",
      repoPath,
      defaultBranch: "dev",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      projectId: project.id,
      worktreePath: wtPath,
      branchName: "feat/demo",
      title: "Base Ref Resolution",
    });

    // 1. GET /workspaces passes preferRemoteBase: true and adopts node's defaultBaseRef (`origin/dev`)
    const wsRes = await fetch(`${info.baseUrl}/api/v1/sessions/${session.id}/workspaces`, { headers });
    expect(wsRes.status).toBe(200);
    const wsJson = (await wsRes.json()) as {
      workspaces: Array<{ baseRef: string; defaultBaseRef?: string; availableBaseRefs: string[] }>;
    };
    expect(wsJson.workspaces[0]?.baseRef).toBe("origin/dev");
    expect(wsJson.workspaces[0]?.defaultBaseRef).toBe("origin/dev");
    const statusRpc = rpcLog.find((c) => c.method === "worktree.status");
    expect(statusRpc?.params.preferRemoteBase).toBe(true);

    // 2. Default vs_base diff (no explicit baseRef) forwards preferRemoteBase: true -> resolves origin/dev
    const autoDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/diff?mode=vs_base`,
      { headers },
    );
    expect(autoDiffRes.status).toBe(200);
    const autoDiff = (await autoDiffRes.json()) as { baseRef: string; diff: string };
    expect(autoDiff.baseRef).toBe("origin/dev");
    expect(autoDiff.diff).toContain("origin/dev");

    // 3. Explicit manual ?baseRef=dev does NOT force preferRemoteBase -> stays on local `dev`
    const manualDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/diff?mode=vs_base&baseRef=dev`,
      { headers },
    );
    expect(manualDiffRes.status).toBe(200);
    const manualDiff = (await manualDiffRes.json()) as { baseRef: string; diff: string };
    expect(manualDiff.baseRef).toBe("dev");
    expect(manualDiff.diff).toContain('"dev"');

    // 4. Checkpoint diff forwards authoritative stats & truncated flag
    const cpDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/diff?from=HEAD&to=refs/agentos/checkpoints/${session.id}/turn/1`,
      { headers },
    );
    expect(cpDiffRes.status).toBe(200);
    const cpDiff = (await cpDiffRes.json()) as {
      diff: string;
      truncated?: boolean;
      stats?: { filesChanged: number; additions: number; deletions: number };
    };
    expect(cpDiff.truncated).toBe(true);
    expect(cpDiff.stats).toEqual({ filesChanged: 12, additions: 63444, deletions: 18 });

    // 5. Hub race-service parseUnifiedDiffFiles counts +++ / --- content lines inside hunks
    const parsedRaceDiff = parseUnifiedDiffFiles(
      [
        "diff --git a/demo.ts b/demo.ts",
        "--- a/demo.ts",
        "+++ b/demo.ts",
        "@@ -1,3 +1,3 @@",
        " keep",
        "---old",
        "----",
        "+++new",
        "++++",
      ].join("\n"),
    );
    expect(parsedRaceDiff.additions).toBe(2);
    expect(parsedRaceDiff.deletions).toBe(2);
  });
});
