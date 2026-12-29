import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface MockRpcCall {
  method: string;
  params: Record<string, unknown>;
}

describe("v0.7.0 Workstreams & Multi-Bot Hub Control Plane", () => {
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

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{ ws: WebSocket; calls: MockRpcCall[] }> {
    const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();
    const calls: MockRpcCall[] = [];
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
          const sig = signChallenge(msg.params.nonce, opts.nodeId, privateKeyPem);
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
                publicKey: publicKeyPem,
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

  it("supports Workstream REST CRUD, docs, /search route precedence, assertNoSecrets, worktree health preview, safe/force archive, and reopen", async () => {
    const dir = makeDir("nous-ws-rest");
    const repoRoot = join(dir, "repos");
    const repoPath = join(repoRoot, "app-repo");
    const cleanWtPath = join(repoRoot, ".nous-worktrees", "app-repo-feat-clean");
    const dirtyWtPath = join(repoRoot, ".nous-worktrees", "app-repo-feat-dirty");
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

    const removedPaths: string[] = [];
    const { calls } = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-dev",
      allowedRoots: [repoRoot],
      onRpc: (method, params) => {
        if (method === "worktree.list") {
          return { worktrees: [{ path: repoPath, branch: "refs/heads/main" }] };
        }
        if (method === "worktree.create") {
          return {
            worktreePath: String(params.worktreePath),
            branch: String(params.branch),
            headOid: "abc1234",
            cowStrategy: "none",
            copiedIncludes: [],
          };
        }
        if (method === "worktree.status") {
          const wtPath = String(params.worktreePath);
          if (wtPath === dirtyWtPath) {
            return {
              worktreePath: wtPath,
              branch: "feat/dirty",
              exists: true,
              ahead: 1,
              behind: 0,
              aheadOfBase: 2,
              mergedIntoBase: false,
              stagedCount: 0,
              unstagedCount: 1,
              untrackedCount: 0,
              clean: false,
              files: [{ path: "src/index.ts", stagedStatus: " ", unstagedStatus: "M", untracked: false }],
            };
          }
          return {
            worktreePath: wtPath,
            branch: "feat/clean",
            exists: true,
            ahead: 0,
            behind: 0,
            aheadOfBase: 0,
            mergedIntoBase: true,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            clean: true,
            files: [],
          };
        }
        if (method === "worktree.remove") {
          removedPaths.push(String(params.worktreePath));
          return { removed: true, worktreePath: String(params.worktreePath) };
        }
        return { ok: true };
      },
    });

    // Create project & bot with description + defaultProjectId
    const projRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "app-repo",
        nodeId: "node-dev",
        repoPath,
        defaultBranch: "main",
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    const botRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "coord-bot",
        description: "Primary workstream coordinator",
        defaultProjectId: project.id,
        defaultNodeId: "node-dev",
        defaultProvider: "mock-acp",
        defaultModel: "mock-v1",
        homeDir: repoRoot,
      }),
    });
    expect(botRes.status).toBe(201);
    const { bot: coordBot } = (await botRes.json()) as {
      bot: { id: string; description?: string; defaultProjectId?: string | null };
    };
    expect(coordBot.description).toBe("Primary workstream coordinator");
    expect(coordBot.defaultProjectId).toBe(project.id);

    // 1. Secret leak blocked on POST /api/v1/workstreams
    const leakCreate = await fetch(`${info.baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Secret Leak Test",
        briefMd: "Token: ghp_1234567890abcdef1234567890abcdef1234",
      }),
    });
    expect(leakCreate.status).toBe(400);

    // 2. Create, list, get, patch workstream
    const createWs = await fetch(`${info.baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Auth Token Refresh Initiative",
        coordinatorBotId: coordBot.id,
        briefMd: "Goal: harden session refresh flow across clients.",
        tags: ["auth", "v0.7"],
      }),
    });
    expect(createWs.status).toBe(201);
    const { workstream } = (await createWs.json()) as { workstream: { id: string; title: string } };

    const listRes = await fetch(`${info.baseUrl}/api/v1/workstreams?status=active`, { headers });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      workstreams: Array<{ id: string; activeSessionCount: number; docCount: number }>;
    };
    expect(listJson.workstreams.some((w) => w.id === workstream.id)).toBe(true);

    // Secret blocked on PATCH
    const leakPatch = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ briefMd: "sk-1234567890abcdef1234567890abcdef" }),
    });
    expect(leakPatch.status).toBe(400);

    // 3. Workstream Docs CRUD + assertNoSecrets
    const leakDoc = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/docs/api-spec`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        title: "API Spec",
        contentMd: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      }),
    });
    expect(leakDoc.status).toBe(400);

    const putDoc = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/docs/api-spec`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        title: "API Contract",
        contentMd: "# API Contract\nPOST /refresh returns 200.",
      }),
    });
    expect(putDoc.status).toBe(200);

    const getDoc = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/docs/api-spec`, {
      headers,
    });
    expect(getDoc.status).toBe(200);
    const docData = (await getDoc.json()) as { doc: { slug: string; contentMd: string } };
    expect(docData.doc.slug).toBe("api-spec");
    expect(docData.doc.contentMd).toContain("POST /refresh");

    // 4. Create staged sessions with new_worktree + existing_worktree auto-lookup from ledger!
    const cleanSessRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: coordBot.id,
        stageTag: "dev",
        projectId: project.id,
        mode: "new_worktree",
        branch: "feat/clean",
        worktreePath: cleanWtPath,
      }),
    });
    expect(cleanSessRes.status).toBe(201);
    const cleanSessData = (await cleanSessRes.json()) as {
      session: { id: string; workstreamId: string; stageTag: string; worktreePath: string; worktreeId: string };
    };
    expect(cleanSessData.session.workstreamId).toBe(workstream.id);
    expect(cleanSessData.session.stageTag).toBe("dev");
    expect(cleanSessData.session.worktreePath).toBe(cleanWtPath);

    // Reuse existing_worktree WITHOUT explicit worktreePath -> auto-lookup from workstream ledger!
    const bugfixSessRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: coordBot.id,
        stageTag: "bugfix",
        contextMode: "minimal",
        projectId: project.id,
        mode: "existing_worktree",
      }),
    });
    expect(bugfixSessRes.status).toBe(201);
    const bugfixSessData = (await bugfixSessRes.json()) as {
      session: { id: string; worktreePath: string; contextMode: string };
    };
    expect(bugfixSessData.session.worktreePath).toBe(cleanWtPath);
    expect(bugfixSessData.session.contextMode).toBe("minimal");

    // Also add a second dirty/unmerged worktree to this workstream
    const dirtySessRes = await fetch(`${info.baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: coordBot.id,
        workstreamId: workstream.id,
        stageTag: "experiment",
        mode: "new_worktree",
        branch: "feat/dirty",
        worktreePath: dirtyWtPath,
      }),
    });
    expect(dirtySessRes.status).toBe(201);
    const dirtySessData = (await dirtySessRes.json()) as {
      session: { id: string; worktreeId: string };
    };

    // Verify GET /api/v1/nodes/:nodeId/worktrees/status forwards repoPath & baseRef
    const wtStatusRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-dev/worktrees/status?worktreePath=${encodeURIComponent(dirtyWtPath)}&repoPath=${encodeURIComponent(repoPath)}&baseRef=main`,
      { headers },
    );
    expect(wtStatusRes.status).toBe(200);
    const lastStatusCall = [...calls].reverse().find((c) => c.method === "worktree.status");
    expect(lastStatusCall?.params).toMatchObject({
      worktreePath: dirtyWtPath,
      repoPath,
      baseRef: "main",
    });

    // 5. GET /api/v1/workstreams/:id/archive-preview checks live health & builds deterministic summary
    const previewRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/${workstream.id}/archive-preview`,
      { headers },
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      totalSessionCount: number;
      activeSessionCount: number;
      suggestedClosureSummary: string;
      worktrees: Array<{
        worktree: { id: string; worktreePath: string };
        nodeOnline: boolean;
        safeToRemove: boolean;
        warning?: string;
      }>;
    };
    expect(preview.totalSessionCount).toBe(3);
    expect(preview.activeSessionCount).toBe(3);
    expect(preview.suggestedClosureSummary).toContain("Auth Token Refresh Initiative");
    expect(preview.suggestedClosureSummary).toContain("api-spec");
    const cleanHealth = preview.worktrees.find((w) => w.worktree.worktreePath === cleanWtPath);
    const dirtyHealth = preview.worktrees.find((w) => w.worktree.worktreePath === dirtyWtPath);
    expect(cleanHealth?.safeToRemove).toBe(true);
    expect(dirtyHealth?.safeToRemove).toBe(false);
    expect(dirtyHealth?.warning).toMatch(/Uncommitted changes/i);
    expect(dirtyHealth?.warning).toMatch(/Unmerged commits/i);

    // 6. Archive rejects secrets in closureSummary
    const leakArchive = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        closureSummary: "Shipped with token ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    });
    expect(leakArchive.status).toBe(400);

    // 7. Archive removes clean worktree, REFUSES dirty worktree without forceWorktreeIds, archives sessions
    const archiveRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        closureSummary: "Auth refresh hardened and shipped to staging.",
        closeSessions: true,
        removeWorktreeIds: [cleanSessData.session.worktreeId, dirtySessData.session.worktreeId],
      }),
    });
    expect(archiveRes.status).toBe(200);
    const archived = (await archiveRes.json()) as {
      workstream: { status: string; closureSummary: string };
      archivedSessionIds: string[];
      removedWorktreeIds: string[];
      failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }>;
    };
    expect(archived.workstream.status).toBe("archived");
    expect(archived.archivedSessionIds).toHaveLength(3);
    expect(archived.removedWorktreeIds).toEqual([cleanSessData.session.worktreeId]);
    expect(archived.failedWorktrees).toHaveLength(1);
    expect(archived.failedWorktrees[0]?.worktreeId).toBe(dirtySessData.session.worktreeId);
    expect(archived.failedWorktrees[0]?.error).toMatch(/forceWorktreeIds/i);
    expect(removedPaths).toEqual([cleanWtPath]);
    expect(hub.orchestrator.getWorktree(cleanSessData.session.worktreeId)?.status).toBe("cleaned");
    expect(hub.orchestrator.getWorktree(dirtySessData.session.worktreeId)?.status).toBe("archived");

    // 8. GET /api/v1/workstreams/search MUST match before /:id and find archived closureSummary
    const searchRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/search?q=${encodeURIComponent("staging")}&status=archived`,
      { headers },
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { hits: Array<{ workstreamId: string; status: string }> };
    expect(searchJson.hits).toHaveLength(1);
    expect(searchJson.hits[0]?.workstreamId).toBe(workstream.id);
    expect(searchJson.hits[0]?.status).toBe("archived");

    // 9. Reopen restores workstream, sessions, and non-cleaned worktrees
    const reopenRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/reopen`, {
      method: "POST",
      headers,
      body: JSON.stringify({ restoreSessions: true }),
    });
    expect(reopenRes.status).toBe(200);
    const reopened = (await reopenRes.json()) as {
      workstream: { status: string };
      restoredSessionIds: string[];
    };
    expect(reopened.workstream.status).toBe("active");
    expect(reopened.restoredSessionIds).toHaveLength(3);
    expect(hub.orchestrator.getWorktree(dirtySessData.session.worktreeId)?.status).toBe("active");
    expect(hub.orchestrator.getWorktree(cleanSessData.session.worktreeId)?.status).toBe("cleaned");

    // 10. Delete workstream preserves sessions
    const delRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    expect(hub.orchestrator.getSession(cleanSessData.session.id)?.workstreamId).toBeNull();
  }, 15_000);

  it("enforces single-writer brief/doc rules, assertNoSecrets, L0 hard-block, and dynamic standard/minimal/archived context injection", async () => {
    const dir = makeDir("nous-ws-mcp");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 20,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const capturedSystemPrompts: Array<{ sessionId: string; systemPrompt: string }> = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-ctx",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "session.run_turn") {
          capturedSystemPrompts.push({
            sessionId: String(params.sessionId),
            systemPrompt: String(params.systemPrompt ?? ""),
          });
          return { accepted: true, runId: params.runId };
        }
        return { ok: true };
      },
    });

    const coordBot = hub.orchestrator.createBot({
      name: "coordinator",
      defaultNodeId: "node-ctx",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "worker-l1",
      defaultNodeId: "node-ctx",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const readonlyBot = hub.orchestrator.createBot({
      name: "observer-l0",
      defaultNodeId: "node-ctx",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L0",
      homeDir: dir,
    });

    const longBrief = [
      "First paragraph: align pagination cursor format across services.",
      "",
      "Second paragraph: SECOND_PARAGRAPH_DETAILS_ONLY_IN_STANDARD_MODE " + "x".repeat(650),
    ].join("\n");

    const ws = hub.orchestrator.createWorkstream({
      title: "Pagination Alignment",
      coordinatorBotId: coordBot.id,
      briefMd: longBrief,
      tags: ["api"],
    });

    const coordSess = hub.orchestrator.createSession({
      botId: coordBot.id,
      workstreamId: ws.id,
      stageTag: "planning",
      contextMode: "standard",
    });
    const workerSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      workstreamId: ws.id,
      stageTag: "review",
      contextMode: "minimal",
    });
    const roSess = hub.orchestrator.createSession({
      botId: readonlyBot.id,
      workstreamId: ws.id,
      stageTag: "audit",
    });
    const freeSess = hub.orchestrator.createSession({
      botId: coordBot.id,
    });

    // 1. Coordinator updates brief & writes doc via MCP -> allowed
    const updOk = await callMcpTool(info.baseUrl, hub, coordSess.id, "nous_workstream_update_brief", {
      briefMd: `${longBrief}\n\nUpdated by coordinator.`,
    });
    expect(updOk.isError).toBe(false);

    const docOk = await callMcpTool(info.baseUrl, hub, coordSess.id, "nous_workstream_write_doc", {
      slug: "cursor-spec",
      title: "Cursor Spec",
      contentMd: "Opaque base64 cursor spec.",
    });
    expect(docOk.isError).toBe(false);

    // 2. Non-coordinator L1 worker CANNOT write briefMd (strict single-writer) and CANNOT overwrite another bot's doc
    const workerBriefDenied = await callMcpTool(
      info.baseUrl,
      hub,
      workerSess.id,
      "nous_workstream_update_brief",
      { briefMd: "Unauthorized overwrite" },
    );
    expect(workerBriefDenied.isError).toBe(true);
    expect(workerBriefDenied.text).toContain("WORKSTREAM_SINGLE_WRITER_VIOLATION");
    expect(workerBriefDenied.text).toContain("coordinator");

    const workerDocOverwriteDenied = await callMcpTool(
      info.baseUrl,
      hub,
      workerSess.id,
      "nous_workstream_write_doc",
      { slug: "cursor-spec", title: "Hijacked Spec", contentMd: "nope" },
    );
    expect(workerDocOverwriteDenied.isError).toBe(true);
    expect(workerDocOverwriteDenied.text).toContain("DOC_OWNED_BY_ANOTHER_BOT");

    // 3. Coordinator secret leak blocked by assertNoSecrets
    const secretDenied = await callMcpTool(
      info.baseUrl,
      hub,
      coordSess.id,
      "nous_workstream_update_brief",
      { briefMd: "apiKey: sk-1234567890abcdef1234567890abcdef" },
    );
    expect(secretDenied.isError).toBe(true);
    expect(secretDenied.text).toMatch(/secret/i);

    // 4. L0 read-only bot CAN read via L0 tools, CANNOT write even if workstream has no coordinator
    const roRead = await callMcpTool(info.baseUrl, hub, roSess.id, "nous_workstream_get", {});
    expect(roRead.isError).toBe(false);
    expect((roRead.data as { found: boolean; docs: unknown[] }).found).toBe(true);
    expect((roRead.data as { docs: Array<{ slug: string }> }).docs[0]?.slug).toBe("cursor-spec");

    const roDocRead = await callMcpTool(info.baseUrl, hub, roSess.id, "nous_workstream_read_doc", {
      slug: "cursor-spec",
    });
    expect(roDocRead.isError).toBe(false);
    expect((roDocRead.data as { found: boolean; doc: { contentMd: string } }).doc.contentMd).toContain(
      "Opaque base64",
    );

    const roWriteBlocked = await callMcpTool(
      info.baseUrl,
      hub,
      roSess.id,
      "nous_workstream_update_brief",
      { briefMd: "should fail L0" },
    );
    expect(roWriteBlocked.isError).toBe(true);
    expect(roWriteBlocked.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // 5. Dynamic context injection: standard vs minimal vs unbound vs archived
    const stdCtx = hub.buildActiveWorkstreamContext(hub.orchestrator.getSession(coordSess.id)!);
    expect(stdCtx).toContain("## Active Workstream Context");
    expect(stdCtx).toContain("Pagination Alignment");
    expect(stdCtx).toContain("`cursor-spec`");
    expect(stdCtx).toContain("SECOND_PARAGRAPH_DETAILS_ONLY_IN_STANDARD_MODE");

    const minCtx = hub.buildActiveWorkstreamContext(hub.orchestrator.getSession(workerSess.id)!);
    expect(minCtx).toContain("## Active Workstream Context");
    expect(minCtx).toContain("First paragraph: align pagination cursor format");
    expect(minCtx).not.toContain("SECOND_PARAGRAPH_DETAILS_ONLY_IN_STANDARD_MODE");
    expect(minCtx).toContain("nous_workstream_get");

    expect(hub.buildActiveWorkstreamContext(freeSess)).toBe("");

    // Verify actual outbox `node.run_turn` dispatch injects workstream context
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-std-ctx",
      sessionId: coordSess.id,
      cwd: dir,
      userPrompt: "Start planning",
      useSandbox: false,
    });
    const waitDeadline = Date.now() + 5_000;
    while (
      Date.now() < waitDeadline &&
      !capturedSystemPrompts.some((p) => p.sessionId === coordSess.id)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const dispatched = capturedSystemPrompts.find((p) => p.sessionId === coordSess.id);
    expect(dispatched?.systemPrompt).toContain("## Active Workstream Context");
    expect(dispatched?.systemPrompt).toContain("Pagination Alignment");

    // 6. Archived workstream rejects MCP writes & produces ZERO bytes of context injection
    hub.orchestrator.archiveWorkstream(ws.id, { closureSummary: "Completed pagination work.", closeSessions: false });
    expect(hub.buildActiveWorkstreamContext(hub.orchestrator.getSession(coordSess.id)!)).toBe("");

    const archivedWrite = await callMcpTool(
      info.baseUrl,
      hub,
      coordSess.id,
      "nous_workstream_update_brief",
      { briefMd: "edit after archive" },
    );
    expect(archivedWrite.isError).toBe(true);
    expect(archivedWrite.text).toContain("WORKSTREAM_ARCHIVED");

    const roSearchBlocked = await callMcpTool(info.baseUrl, hub, roSess.id, "nous_workstream_search", {
      query: "Completed pagination",
      status: "archived",
    });
    expect(roSearchBlocked.isError).toBe(true);
    expect(roSearchBlocked.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const searchTool = await callMcpTool(info.baseUrl, hub, coordSess.id, "nous_workstream_search", {
      query: "Completed pagination",
      status: "archived",
    });
    expect(searchTool.isError).toBe(false);
    expect((searchTool.data as { hits: Array<{ workstreamId: string }> }).hits[0]?.workstreamId).toBe(
      ws.id,
    );
  }, 15_000);

  it("promotes skill/invariant drafts to source bot's private knowledge by default and supports explicit global scope", async () => {
    const dir = makeDir("nous-ws-drafts");
    const knowledgeDir = join(dir, "knowledge");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir,
      port: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-k",
      name: "Node K",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-k",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
      status: "online",
    });

    const iosBot = hub.orchestrator.createBot({
      name: "Mobile Specialist",
      slug: "mobile-spec",
      defaultNodeId: "node-k",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: iosBot.id });

    const skillDraftRes = await fetch(`${info.baseUrl}/api/v1/drafts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "skill",
        sourceSession: sess.id,
        title: "Build Diagnostics Skill",
        contentMd: [
          "---",
          "name: build-diagnostics",
          "description: Diagnose incremental build cache issues cleanly.",
          "---",
          "# Build Diagnostics",
          "Inspect build cache state before running a clean rebuild.",
        ].join("\n"),
      }),
    });
    expect(skillDraftRes.status).toBe(201);
    const { draft: skillDraft } = (await skillDraftRes.json()) as {
      draft: { id: string; sourceBotId: string; sourceBotName: string; sourceBotSlug: string };
    };
    expect(skillDraft.sourceBotId).toBe(iosBot.id);
    expect(skillDraft.sourceBotName).toBe("Mobile Specialist");
    expect(skillDraft.sourceBotSlug).toBe("mobile-spec");

    // Verify GET /api/v1/drafts and GET /api/v1/inbox enrich drafts with sourceBot metadata
    const draftsList = (await (
      await fetch(`${info.baseUrl}/api/v1/drafts`, { headers })
    ).json()) as { drafts: Array<{ id: string; sourceBotSlug: string | null }> };
    expect(draftsList.drafts[0]?.sourceBotSlug).toBe("mobile-spec");

    const inboxData = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { pendingDrafts: Array<{ id: string; sourceBotName: string | null }> };
    expect(inboxData.pendingDrafts[0]?.sourceBotName).toBe("Mobile Specialist");

    // Default approval (no scope passed) -> lands in bots/mobile-spec/skills/...
    const botApproveRes = await fetch(`${info.baseUrl}/api/v1/drafts/${skillDraft.id}/review`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true }),
    });
    expect(botApproveRes.status).toBe(200);
    const botApprove = (await botApproveRes.json()) as {
      status: string;
      relativePath: string;
      appliedScope: string;
      targetBotSlug: string | null;
    };
    expect(botApprove.status).toBe("applied");
    expect(botApprove.appliedScope).toBe("bot");
    expect(botApprove.targetBotSlug).toBe("mobile-spec");
    expect(botApprove.relativePath).toBe("bots/mobile-spec/skills/build-diagnostics/SKILL.md");
    expect(existsSync(join(knowledgeDir, botApprove.relativePath))).toBe(true);

    // Explicit scope: "global" -> lands in global/INVARIANTS.md
    const invDraft = hub.orchestrator.createSkillDraft({
      kind: "invariant",
      sourceSession: sess.id,
      title: "Always verify checksums",
      contentMd:
        "- [inv-test-01] (verified_at: 2026-12-23) Always verify release artifact SHA-256 checksums before publishing.",
    });

    const invalidScopeRes = await fetch(`${info.baseUrl}/api/v1/drafts/${invDraft.id}/review`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true, scope: "invalid" }),
    });
    expect(invalidScopeRes.status).toBe(400);

    const globalApproveRes = await fetch(`${info.baseUrl}/api/v1/drafts/${invDraft.id}/review`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true, scope: "global" }),
    });
    expect(globalApproveRes.status).toBe(200);
    const globalApprove = (await globalApproveRes.json()) as {
      status: string;
      relativePath: string;
      appliedScope: string;
      targetBotSlug: string | null;
    };
    expect(globalApprove.status).toBe("applied");
    expect(globalApprove.appliedScope).toBe("global");
    expect(globalApprove.targetBotSlug).toBeNull();
    expect(globalApprove.relativePath).toBe("global/INVARIANTS.md");
  }, 15_000);

  it("supports nous_bot_list SOUL excerpt, nous_session_send scope guard, nous_session_status root+workstream aggregation, scoped knowledge search, and nous_bot_delegate_batch wait_all_or_error wakeup", async () => {
    const dir = makeDir("nous-ws-batch");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 20,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-b",
      name: "Node B",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-b",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const proj = hub.orchestrator.createProject({
      name: "core-service",
      nodeId: "node-b",
      repoPath: dir,
      defaultBranch: "main",
    });

    const leadBot = hub.orchestrator.createBot({
      name: "lead-bot",
      slug: "lead-bot",
      description: "Coordinates multi-bot implementation batches",
      defaultProjectId: proj.id,
      defaultNodeId: "node-b",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const devA = hub.orchestrator.createBot({
      name: "dev-a",
      slug: "dev-a",
      defaultNodeId: "node-b",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L2", // Higher than leadBot's L1 -> delegation must monotonically narrow to L1!
      homeDir: dir,
    });
    const devB = hub.orchestrator.createBot({
      name: "dev-b",
      slug: "dev-b",
      defaultNodeId: "node-b",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    // Write custom SOUL.md for dev-a (no explicit description) so nous_bot_list extracts its first paragraph
    await hub.knowledge.writeKnowledgeFile(
      "SOUL.md",
      "# Dev A Persona\n\nSpecializes in distributed storage engines and lock-free indexing.\n\n## Details\nMore details.",
      { target: { botId: devA.id, slug: devA.slug, name: devA.name, homeDir: devA.homeDir } },
    );

    const ws = hub.orchestrator.createWorkstream({
      title: "Batch Sync Workstream",
      coordinatorBotId: leadBot.id,
      briefMd: "Coordinate dev-a and dev-b.",
    });

    const leadSess = hub.orchestrator.createSession({
      botId: leadBot.id,
      workstreamId: ws.id,
      stageTag: "orchestrate",
    });
    const peerWsSess = hub.orchestrator.createSession({
      botId: devB.id,
      workstreamId: ws.id,
      stageTag: "peer",
    });
    const unrelatedSess = hub.orchestrator.createSession({
      botId: devB.id,
    });

    // 1. nous_bot_list returns explicit description + SOUL.md excerpt + defaultProjectId
    const botListOut = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_list", {});
    expect(botListOut.isError).toBe(false);
    const listedBots = (botListOut.data as {
      bots: Array<{ name: string; description: string | null; defaultProjectId: string | null }>;
    }).bots;
    const listedLead = listedBots.find((b) => b.name === "lead-bot");
    const listedDevA = listedBots.find((b) => b.name === "dev-a");
    expect(listedLead?.description).toBe("Coordinates multi-bot implementation batches");
    expect(listedLead?.defaultProjectId).toBe(proj.id);
    expect(listedDevA?.description).toBe(
      "Specializes in distributed storage engines and lock-free indexing.",
    );
    expect(listedDevA?.defaultProjectId).toBeNull();

    // 2. nous_session_send scope guard: blocks unrelated session, allows same-workstream peer!
    const deniedSend = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_session_send", {
      sessionId: unrelatedSess.id,
      text: "Hello outsider",
    });
    expect(deniedSend.isError).toBe(true);
    expect(deniedSend.text).toContain("FORBIDDEN_SESSION_SCOPE");

    const allowedPeerSend = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_session_send", {
      sessionId: peerWsSess.id,
      text: "Please check peer schema",
    });
    expect(allowedPeerSend.isError).toBe(false);
    expect((allowedPeerSend.data as { mode: string }).mode).toBe("submitted_turn");

    // 3. Scoped nous_knowledge_search (bot vs workstream vs all) & GET /api/v1/search filters
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "fts-unrelated",
      sessionId: unrelatedSess.id,
      cwd: dir,
      userPrompt: "UNIQUE_TOKEN_ALPHA_777 outside workstream",
      useSandbox: false,
    });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "fts-lead",
      sessionId: leadSess.id,
      cwd: dir,
      userPrompt: "UNIQUE_TOKEN_ALPHA_777 inside lead session",
      useSandbox: false,
    });
    // Mark leadSess back to idle so batch wakeup can later wake it cleanly
    const leadActive = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadActive.runId,
      generation: leadActive.generation,
      event: { type: "done", finalText: "lead ready" },
    });

    const botScopedSearch = await callMcpTool(
      info.baseUrl,
      hub,
      leadSess.id,
      "nous_knowledge_search",
      { query: "UNIQUE_TOKEN_ALPHA_777" }, // default scope = "bot"
    );
    expect(botScopedSearch.isError).toBe(false);
    const botHits = (botScopedSearch.data as { hits: Array<{ sessionId: string }> }).hits;
    expect(botHits.map((h) => h.sessionId)).toEqual([leadSess.id]);

    const allScopedSearch = await callMcpTool(
      info.baseUrl,
      hub,
      leadSess.id,
      "nous_knowledge_search",
      { query: "UNIQUE_TOKEN_ALPHA_777", scope: "all" },
    );
    expect(
      (allScopedSearch.data as { hits: Array<{ sessionId: string }> }).hits.map((h) => h.sessionId).sort(),
    ).toEqual([leadSess.id, unrelatedSess.id].sort());

    const restScopedSearch = (await (
      await fetch(
        `${info.baseUrl}/api/v1/search?q=UNIQUE_TOKEN_ALPHA_777&workstreamId=${encodeURIComponent(ws.id)}`,
        { headers: { authorization: `Bearer ${hub.apiToken}` } },
      )
    ).json()) as { hits: Array<{ sessionId: string }> };
    expect(restScopedSearch.hits.map((h) => h.sessionId)).toEqual([leadSess.id]);

    // 4. nous_bot_delegate_batch with wakePolicy: "wait_all_or_error" + monotonic narrowing
    const batchCall = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all_or_error",
      tasks: [
        { targetBot: "dev-a", prompt: "Implement storage index", stageTag: "impl-a" },
        { targetBot: "dev-b", prompt: "Implement query layer", stageTag: "impl-b" },
      ],
    });
    expect(batchCall.isError).toBe(false);
    const batchOut = batchCall.data as {
      batchId: string;
      wakePolicy: string;
      tasks: Array<{ childSessionId: string; runId: string; workstreamId: string; stageTag: string }>;
    };
    expect(batchOut.wakePolicy).toBe("wait_all_or_error");
    expect(batchOut.tasks).toHaveLength(2);
    expect(batchOut.tasks[0]?.workstreamId).toBe(ws.id);
    expect(batchOut.tasks[1]?.workstreamId).toBe(ws.id);

    const childAId = batchOut.tasks[0]!.childSessionId;
    const childBId = batchOut.tasks[1]!.childSessionId;

    // Monotonic narrowing: leadBot is L1, devA is L2 -> childA's turn MUST be narrowed to L1!
    expect(hub.orchestrator.getSessionEffectivePermission(childAId)).toBe("L1");

    // nous_session_status aggregates full root tree + workstreamSessions
    const statusOut = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_session_status", {});
    expect(statusOut.isError).toBe(false);
    const statusData = statusOut.data as {
      children: Array<{ sessionId: string }>;
      workstreamSessions: Array<{ sessionId: string }>;
    };
    expect(statusData.children.map((c) => c.sessionId)).toContain(childAId);
    expect(statusData.children.map((c) => c.sessionId)).toContain(childBId);
    expect(statusData.workstreamSessions.map((s) => s.sessionId)).toContain(peerWsSess.id);

    // Child A succeeds -> parent MUST NOT wake yet because Child B is still running!
    const runA = hub.orchestrator.getActiveRun(childAId)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: childAId,
      runId: runA.runId,
      generation: runA.generation,
      event: { type: "done", finalText: "Child A index complete" },
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("idle");
    expect(hub.orchestrator.getDelegationBatch(batchOut.batchId)?.status).toBe("open");

    // Child B succeeds -> batch flushes and wakes parent ONCE with BOTH child reports coalesced!
    const runB = hub.orchestrator.getActiveRun(childBId)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: childBId,
      runId: runB.runId,
      generation: runB.generation,
      event: { type: "done", finalText: "Child B query complete" },
    });
    expect(hub.orchestrator.getDelegationBatch(batchOut.batchId)?.status).toBe("flushed");
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");

    const childReportEvents = hub.orchestrator
      .listSessionEvents(leadSess.id)
      .filter((e) => e.kind === "child_report");
    expect(childReportEvents).toHaveLength(1);
    const wakeReports = (
      childReportEvents[0]?.payload as { reports?: Array<{ childSessionId: string; summaryText: string }> }
    )?.reports;
    expect(wakeReports).toHaveLength(2);
    expect(wakeReports?.map((r) => r.summaryText)).toEqual([
      "Child A index complete",
      "Child B query complete",
    ]);

    // 5. Verify wait_all_or_error wakes IMMEDIATELY when a child fails!
    const leadWakeRun = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadWakeRun.runId,
      generation: leadWakeRun.generation,
      event: { type: "done", finalText: "Synthesized batch 1" },
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("idle");

    const batch2Call = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all_or_error",
      tasks: [
        { targetBot: "dev-a", prompt: "Step 2A" },
        { targetBot: "dev-b", prompt: "Step 2B" },
      ],
    });
    expect(batch2Call.isError).toBe(false);
    const batch2Out = batch2Call.data as {
      batchId: string;
      tasks: Array<{ childSessionId: string }>;
    };
    const failChildId = batch2Out.tasks[0]!.childSessionId;
    const failRun = hub.orchestrator.getActiveRun(failChildId)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: failChildId,
      runId: failRun.runId,
      generation: failRun.generation,
      event: { type: "error", code: "BUILD_FAILED", message: "Compile error in storage.ts", retryable: false },
    });

    // Parent wakes IMMEDIATELY on child failure even though sibling is still running
    expect(hub.orchestrator.getDelegationBatch(batch2Out.batchId)?.status).toBe("flushed");
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");
  }, 15_000);

  it("enforces archived workstream immutability on REST, targetSessionId scope & project nodeId in delegation, partial batch failure unwind, and 400 validation errors", async () => {
    const dir = makeDir("nous-ws-hardening");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 20,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-1",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });
    hub.orchestrator.upsertNode({
      id: "node-2",
      name: "Node 2",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-2",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const proj = hub.orchestrator.createProject({
      name: "node1-repo",
      nodeId: "node-1",
      repoPath: dir,
      defaultBranch: "main",
    });
    const leadBot = hub.orchestrator.createBot({
      name: "lead",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "worker",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });

    const ws = hub.orchestrator.createWorkstream({
      title: "Frozen Workstream",
      coordinatorBotId: leadBot.id,
      briefMd: "Initial brief",
    });
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "plan", {
      title: "Plan",
      contentMd: "Frozen plan",
    });
    const freeSess = hub.orchestrator.createSession({ botId: leadBot.id });

    // Archive the workstream, then verify ALL mutating REST endpoints reject with 400 WORKSTREAM_ARCHIVED
    hub.orchestrator.archiveWorkstream(ws.id, { closureSummary: "Done" });

    const patchArch = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ briefMd: "Mutate frozen" }),
    });
    expect(patchArch.status).toBe(400);
    expect(((await patchArch.json()) as { error: string }).error).toBe("WORKSTREAM_ARCHIVED");

    const putDocArch = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/docs/plan`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ title: "Plan 2", contentMd: "Mutate doc" }),
    });
    expect(putDocArch.status).toBe(400);
    expect(((await putDocArch.json()) as { error: string }).error).toBe("WORKSTREAM_ARCHIVED");

    const delDocArch = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/docs/plan`, {
      method: "DELETE",
      headers,
    });
    expect(delDocArch.status).toBe(400);
    expect(((await delDocArch.json()) as { error: string }).error).toBe("WORKSTREAM_ARCHIVED");

    const createSessArch = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ botId: leadBot.id, workstreamId: ws.id }),
    });
    expect(createSessArch.status).toBe(400);
    expect(((await createSessArch.json()) as { error: string }).error).toBe("WORKSTREAM_ARCHIVED");

    const patchSessArch = await fetch(`${info.baseUrl}/api/v1/sessions/${freeSess.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ workstreamId: ws.id }),
    });
    expect(patchSessArch.status).toBe(400);
    expect(((await patchSessArch.json()) as { error: string }).error).toBe("WORKSTREAM_ARCHIVED");

    // Defect #4: invalid contextMode & malformed JSON return 400 (not 500)
    const badContextRes = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ botId: leadBot.id, contextMode: "invalid_mode" }),
    });
    expect(badContextRes.status).toBe(400);

    const badJsonWs = await fetch(`${info.baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers,
      body: "{not valid json",
    });
    expect(badJsonWs.status).toBe(400);

    const activeWs = hub.orchestrator.createWorkstream({
      title: "Active Guard Workstream",
      coordinatorBotId: leadBot.id,
      briefMd: "Active brief",
    });
    const badJsonDoc = await fetch(`${info.baseUrl}/api/v1/workstreams/${activeWs.id}/docs/spec`, {
      method: "PUT",
      headers,
      body: "{bad",
    });
    expect(badJsonDoc.status).toBe(400);

    // Defect #2: nous_bot_delegate targetSessionId existence, scope guard, and project nodeId mismatch
    const callerSess = hub.orchestrator.createSession({
      botId: leadBot.id,
      workstreamId: activeWs.id,
    });
    const unrelatedWorkerSess = hub.orchestrator.createSession({
      botId: workerBot.id,
    });

    const missingTarget = await callMcpTool(info.baseUrl, hub, callerSess.id, "nous_bot_delegate", {
      targetBot: "worker",
      targetSessionId: "sess_does_not_exist",
      prompt: "Should fail",
    });
    expect(missingTarget.isError).toBe(true);
    expect(missingTarget.text).toContain("SESSION_NOT_FOUND");

    const crossScopeTarget = await callMcpTool(info.baseUrl, hub, callerSess.id, "nous_bot_delegate", {
      targetBot: "worker",
      targetSessionId: unrelatedWorkerSess.id,
      prompt: "Inject into unrelated session",
    });
    expect(crossScopeTarget.isError).toBe(true);
    expect(crossScopeTarget.text).toContain("FORBIDDEN_SESSION_SCOPE");

    const mismatchedNode = await callMcpTool(info.baseUrl, hub, callerSess.id, "nous_bot_delegate", {
      targetBot: "worker",
      projectId: proj.id,
      nodeId: "node-2",
      worktreeMode: "main_checkout",
      prompt: "Wrong node for project",
    });
    expect(mismatchedNode.isError).toBe(true);
    expect(mismatchedNode.text).toContain("NODE_MISMATCH");

    // Defect #3: partial submitTurn failure in nous_bot_delegate_batch unwinds open batch cleanly
    const closedPeerSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      workstreamId: activeWs.id,
    });
    hub.coreDb.db
      .prepare("UPDATE sessions SET status = 'closed' WHERE id = ?")
      .run(closedPeerSess.id);

    // Case 3a: task #1 fails immediately (0 tasks started) -> batch is marked 'cancelled'
    const zeroStartBatch = await callMcpTool(
      info.baseUrl,
      hub,
      callerSess.id,
      "nous_bot_delegate_batch",
      {
        wakePolicy: "wait_all",
        tasks: [{ targetBot: "worker", targetSessionId: closedPeerSess.id, prompt: "Closed task fails" }],
      },
    );
    expect(zeroStartBatch.isError).toBe(true);
    expect(zeroStartBatch.text).toContain("closed");
    expect(hub.orchestrator.hasPendingUnreadyBatch(callerSess.id)).toBe(false);

    // Case 3b: atomic pre-validation rejects closed task #2 BEFORE creating task #1 (zero orphan sessions!)
    const childrenBefore = hub.orchestrator.listChildSessions(callerSess.id).length;
    const preValidatedFailBatch = await callMcpTool(
      info.baseUrl,
      hub,
      callerSess.id,
      "nous_bot_delegate_batch",
      {
        wakePolicy: "wait_all",
        tasks: [
          { targetBot: "worker", prompt: "Fresh child task #1 should not be created" },
          { targetBot: "worker", targetSessionId: closedPeerSess.id, prompt: "Closed task #2 fails pre-validation" },
        ],
      },
    );
    expect(preValidatedFailBatch.isError).toBe(true);
    expect(preValidatedFailBatch.text).toContain("closed");
    expect(hub.orchestrator.listChildSessions(callerSess.id).length).toBe(childrenBefore);
    expect(hub.orchestrator.hasPendingUnreadyBatch(callerSess.id)).toBe(false);

    // Case 3c: simulate mid-batch submitTurn failure after task #1 starts -> batch unwinds so task #1 is NOT deadlocked!
    const origSubmitTurn = hub.orchestrator.submitTurn.bind(hub.orchestrator);
    let submitCallNum = 0;
    hub.orchestrator.submitTurn = ((params: Parameters<typeof origSubmitTurn>[0]) => {
      submitCallNum++;
      if (submitCallNum === 2) {
        throw new Error("SIMULATED_MID_BATCH_SUBMIT_FAILURE");
      }
      return origSubmitTurn(params);
    }) as typeof hub.orchestrator.submitTurn;
    let partialFailBatch: Awaited<ReturnType<typeof callMcpTool>>;
    try {
      partialFailBatch = await callMcpTool(
        info.baseUrl,
        hub,
        callerSess.id,
        "nous_bot_delegate_batch",
        {
          wakePolicy: "wait_all",
          tasks: [
            { targetBot: "worker", prompt: "Fresh child task #1" },
            { targetBot: "worker", prompt: "Fresh child task #2 fails mid-submit" },
          ],
        },
      );
    } finally {
      hub.orchestrator.submitTurn = origSubmitTurn;
    }
    expect(partialFailBatch.isError).toBe(true);
    expect(partialFailBatch.text).toContain("SIMULATED_MID_BATCH_SUBMIT_FAILURE");

    // Find the fresh child created for task #1 that actually started a run and complete it -> must wake callerSess!
    const freshChild = hub.orchestrator
      .listChildSessions(callerSess.id)
      .find((s) => Boolean(hub.orchestrator.getActiveRun(s.id)))!;
    expect(freshChild).toBeTruthy();
    const freshRun = hub.orchestrator.getActiveRun(freshChild.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: freshChild.id,
      runId: freshRun.runId,
      generation: freshRun.generation,
      event: { type: "done", finalText: "Task #1 finished despite task #2 submit failure" },
    });
    expect(hub.orchestrator.getSession(callerSess.id)?.status).toBe("running");
    expect(hub.orchestrator.hasPendingUnreadyBatch(callerSess.id)).toBe(false);
  }, 15_000);
});
