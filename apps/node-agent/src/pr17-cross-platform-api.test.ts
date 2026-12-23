import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { captureCheckpoint, createWorktree, runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

describe("PR #17 Cross-Platform Backend E2E (Sessions, Search, Worktrees, Knowledge, Cron, Updater, Providers, Interactive PTY WS)", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => undefined);
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeDir(prefix: string): string {
    const dir = resolve(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  }

  it("verifies PR #17 REST & /ws/pty contracts end-to-end across Hub and NodeAgent", async () => {
    const root = makeDir("nous-pr17-e2e");
    const allowedRoot = join(root, "workspace");
    const repoPath = join(allowedRoot, "demo-app");
    const extSkillsDir = join(root, "ext-skills");
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(join(extSkillsDir, "shared-ci"), { recursive: true });
    writeFileSync(
      join(extSkillsDir, "shared-ci", "SKILL.md"),
      "---\nname: shared-ci\ndescription: Shared CI helper skill\n---\n# Shared CI\n",
      "utf-8",
    );

    const gitEnv = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    await runGit(repoPath, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(repoPath, "index.ts"), "export const v = 1;\n", "utf-8");
    await runGit(repoPath, ["add", "index.ts"], gitEnv);
    await runGit(repoPath, ["commit", "-m", "init"], gitEnv);
    // Switch main checkout to a real feature branch to test live branch detection
    await runGit(repoPath, ["checkout", "-b", "feat/live-main"], gitEnv);

    // Create an existing linked worktree
    const existingWt = join(allowedRoot, "demo-app-existing-wt");
    await createWorktree({ repoPath, worktreePath: existingWt, branch: "feat/existing-wt", baseRef: "main" });

    // Local mock updater server to verify /api/v1/updates/latest caching + ?force=1
    let manifestFetches = 0;
    const mockUpdater = createServer((req, res) => {
      if (req.url === "/latest.json") {
        manifestFetches += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            version: "0.7.0",
            notes: "Release 0.7.0 notes",
            pub_date: "2026-12-23T00:00:00Z",
            platforms: { "linux-x86_64": { url: "https://example.invalid/nous.AppImage" } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((r) => mockUpdater.listen(0, "127.0.0.1", () => r()));
    cleanups.push(async () => {
      await new Promise<void>((r) => mockUpdater.close(() => r()));
    });
    const updaterPort = (mockUpdater.address() as { port: number }).port;

    const hub = new HubServer({
      dbPath: join(root, "hub.sqlite"),
      artifactDir: join(root, "artifacts"),
      knowledgeDir: join(root, "knowledge"),
      externalSkillDirs: [extSkillsDir],
      apiToken: "nous_pr17_test_token",
      updateManifestUrl: `http://127.0.0.1:${updaterPort}/latest.json`,
      outboxPollMs: 50,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-pr17",
      name: "PR17 Dev Node",
      hubWsUrl: info.wsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [allowedRoot],
      capabilitiesOverride: { acpProviders: ["codex-acp", "claude-code-acp"] },
    });
    await node.start();
    cleanups.push(() => node.stop());

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. Create bot + verify provider model catalog
    const botRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "dev-bot",
        defaultNodeId: "node-pr17",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: allowedRoot,
      }),
    });
    expect(botRes.status).toBe(201);
    const { bot } = (await botRes.json()) as { bot: { id: string } };

    const catalogRes = await fetch(`${info.baseUrl}/api/v1/providers/models`, { headers });
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as {
      providers: Array<{ id: string; availableOnNodes: string[]; models: Array<{ id: string }> }>;
    };
    const codex = catalog.providers.find((p) => p.id === "codex-acp");
    expect(codex?.availableOnNodes).toContain("node-pr17");
    expect(codex?.models.some((m) => m.id === "gpt-5.4")).toBe(true);

    // 2. Discover Git repos on node
    const reposRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-pr17/git-repos`, { headers });
    expect(reposRes.status).toBe(200);
    const { repos } = (await reposRes.json()) as { repos: Array<{ name: string; repoPath: string; defaultBranch: string }> };
    expect(repos).toEqual([{ name: "demo-app", repoPath, defaultBranch: "feat/live-main" }]);

    // 3. Register project + main_checkout detects real live branch + existing_worktree attaches cleanly
    const projRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "demo-app",
        nodeId: "node-pr17",
        repoPath,
        defaultBranch: "main",
        defaultBotId: bot.id,
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    const mainSessRes = await fetch(`${info.baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "main_checkout" }),
    });
    expect(mainSessRes.status).toBe(201);
    const { session: mainSess } = (await mainSessRes.json()) as { session: { id: string; branchName: string } };
    expect(mainSess.branchName).toBe("feat/live-main");

    const extWtSessRes = await fetch(`${info.baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "existing_worktree", worktreePath: existingWt }),
    });
    expect(extWtSessRes.status).toBe(201);
    const { session: wtSess } = (await extWtSessRes.json()) as {
      session: { id: string; branchName: string; worktreePath: string };
    };
    expect(wtSess.branchName).toBe("feat/existing-wt");
    expect(wtSess.worktreePath).toBe(existingWt);

    // 4. Live worktree status + live diff (with CJK + space filename) + Turn 0 HEAD rollback
    const cjkFile = "组件 视图.ets";
    writeFileSync(join(existingWt, cjkFile), "export struct ViewCard {}\n", "utf-8");
    writeFileSync(join(existingWt, "index.ts"), "export const v = 2;\n", "utf-8");

    const statusRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-pr17/worktrees/status?worktreePath=${encodeURIComponent(existingWt)}`,
      { headers },
    );
    expect(statusRes.status).toBe(200);
    const wtStatus = (await statusRes.json()) as {
      branch: string;
      clean: boolean;
      unstagedCount: number;
      untrackedCount: number;
    };
    expect(wtStatus.branch).toBe("feat/existing-wt");
    expect(wtStatus.clean).toBe(false);
    expect(wtStatus.unstagedCount).toBe(1);
    expect(wtStatus.untrackedCount).toBe(1);

    const liveDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-pr17/worktrees/live-diff?worktreePath=${encodeURIComponent(existingWt)}&mode=working_tree`,
      { headers },
    );
    expect(liveDiffRes.status).toBe(200);
    const liveDiff = (await liveDiffRes.json()) as { diff: string; mode: string };
    expect(liveDiff.mode).toBe("working_tree");
    expect(liveDiff.diff).toContain(cjkFile);
    expect(liveDiff.diff).not.toContain("\\347");

    // Session diff endpoint also supports ?to=WORKING_TREE
    const sessLiveDiffRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${wtSess.id}/diff?to=WORKING_TREE`,
      { headers },
    );
    expect(sessLiveDiffRes.status).toBe(200);
    const sessLiveDiff = (await sessLiveDiffRes.json()) as { diff: string };
    expect(sessLiveDiff.diff).toContain(cjkFile);

    // Capture a checkpoint and submit a turn, then roll back to Turn 0 (HEAD baseline)
    await captureCheckpoint({ worktreePath: existingWt, sessionId: wtSess.id, turnIndex: 1 });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "rb-turn-1",
      sessionId: wtSess.id,
      userPrompt: "【来自群聊】修改组件视图文件并记录检查点（执行说明：测试用）",
      cwd: existingWt,
    });

    const rbRes = await fetch(`${info.baseUrl}/api/v1/sessions/${wtSess.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0 }),
    });
    expect(rbRes.status).toBe(200);
    expect(existsSync(join(existingWt, cjkFile))).toBe(false);
    expect(readFileSync(join(existingWt, "index.ts"), "utf-8").replace(/\r\n/g, "\n")).toBe(
      "export const v = 1;\n",
    );

    const evAfterRb = (await (
      await fetch(`${info.baseUrl}/api/v1/sessions/${wtSess.id}/events`, { headers })
    ).json()) as { events: Array<{ kind: string; turnIndex: number }> };
    expect(evAfterRb.events.some((e) => e.kind === "rollback" && e.turnIndex === 0)).toBe(true);
    expect(evAfterRb.events.some((e) => e.turnIndex === 1)).toBe(false);

    // 5. Session archive/pin/delete + Search alias (/api/v1/sessions/search)
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "search-turn-1",
      sessionId: mainSess.id,
      userPrompt: "[TIER:pro] 验证跨平台检索高亮和会话归档功能",
      cwd: repoPath,
    });

    const patchSess = await fetch(`${info.baseUrl}/api/v1/sessions/${mainSess.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ pinned: true, archived: true }),
    });
    expect(patchSess.status).toBe(200);
    const patched = (await patchSess.json()) as {
      session: { pinned: boolean; archived: boolean; firstUserPreview: string | null };
    };
    expect(patched.session.pinned).toBe(true);
    expect(patched.session.archived).toBe(true);
    expect(patched.session.firstUserPreview).toBe("验证跨平台检索高亮和会话归档功能");

    const searchAliasRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/search?q=${encodeURIComponent("跨平台检索")}`,
      { headers },
    );
    expect(searchAliasRes.status).toBe(200);
    const { hits } = (await searchAliasRes.json()) as {
      hits: Array<{ sessionId: string; snippet: string; turnIndex: number; sessionTitle: string | null }>;
    };
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe(mainSess.id);
    expect(hits[0]?.snippet).toContain("<mark>");
    expect(hits[0]?.turnIndex).toBe(1);

    const delSessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${wtSess.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delSessRes.status).toBe(200);
    expect(hub.orchestrator.getSession(wtSess.id)).toBeNull();

    // 6. Knowledge tree externalSkills + invariantsBudget + read-only external file
    const treeRes = await fetch(`${info.baseUrl}/api/v1/bots/${bot.id}/knowledge/tree`, { headers });
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as {
      externalSkills: Array<{ path: string; scope: string; editable: boolean }>;
      invariantsBudget: { maxLines: number; maxBytes: number };
    };
    expect(tree.externalSkills.some((s) => s.path === "external/shared-ci/SKILL.md" && s.editable === false)).toBe(true);
    expect(tree.invariantsBudget.maxLines).toBe(30);
    expect(tree.invariantsBudget.maxBytes).toBe(4096);

    const readExtRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${bot.id}/knowledge/file?path=${encodeURIComponent("external/shared-ci/SKILL.md")}`,
      { headers },
    );
    expect(readExtRes.status).toBe(200);
    const readExt = (await readExtRes.json()) as { editable: boolean; content: string };
    expect(readExt.editable).toBe(false);
    expect(readExt.content).toContain("# Shared CI");

    const writeExtRes = await fetch(`${info.baseUrl}/api/v1/bots/${bot.id}/knowledge/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "external/shared-ci/SKILL.md", content: "hacked" }),
    });
    expect(writeExtRes.status).toBe(400);

    // 7. Cron manual run (`POST /api/v1/cron/:id/run`)
    const cronCreateRes = await fetch(`${info.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "manual-test-job",
        cronExpr: "0 9 * * 1-5",
        timezone: "Asia/Shanghai",
        kind: "compaction",
      }),
    });
    expect(cronCreateRes.status).toBe(201);
    const { job: cronJob } = (await cronCreateRes.json()) as { job: { id: string } };
    const cronRunRes = await fetch(`${info.baseUrl}/api/v1/cron/${cronJob.id}/run`, {
      method: "POST",
      headers,
    });
    expect(cronRunRes.status).toBe(200);
    const cronRan = (await cronRunRes.json()) as { ok: boolean; job: { lastRunAt: number | null } };
    expect(cronRan.ok).toBe(true);
    expect(cronRan.job.lastRunAt).toBeGreaterThan(0);

    // 8. Web updater proxy with 10-minute cache + ?force=1
    const upd1 = (await (await fetch(`${info.baseUrl}/api/v1/updates/latest`, { headers })).json()) as {
      version: string;
      cached: boolean;
    };
    expect(upd1.version).toBe("0.7.0");
    expect(upd1.cached).toBe(false);
    expect(manifestFetches).toBe(1);

    const upd2 = (await (await fetch(`${info.baseUrl}/api/v1/updates/latest`, { headers })).json()) as {
      cached: boolean;
    };
    expect(upd2.cached).toBe(true);
    expect(manifestFetches).toBe(1);

    const upd3 = (await (await fetch(`${info.baseUrl}/api/v1/updates/latest?force=1`, { headers })).json()) as {
      cached: boolean;
    };
    expect(upd3.cached).toBe(false);
    expect(manifestFetches).toBe(2);

    // 9. Interactive PTY REST + Bidirectional /ws/pty/:nodeId/:name
    const ptyListRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-pr17/pty`, { headers });
    expect(ptyListRes.status).toBe(200);
    const ptyList = (await ptyListRes.json()) as { available: boolean; defaultShell: string[]; defaultCwd: string };
    expect(ptyList.available).toBe(true);
    expect(ptyList.defaultShell.length).toBeGreaterThan(0);
    expect(ptyList.defaultCwd).toBe(allowedRoot);

    const ptyStartRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-pr17/pty/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "live-shell",
        cwd: allowedRoot,
        command: process.platform === "win32" ? ["cmd.exe"] : ["/bin/sh"],
        mode: "interactive",
      }),
    });
    expect(ptyStartRes.status).toBe(201);

    // Unauthenticated /ws/pty upgrade MUST be rejected
    await expect(
      new Promise<void>((resolveOk, rejectErr) => {
        const unauthedWs = new WebSocket(`${info.baseUrl.replace(/^http/, "ws")}/ws/pty/node-pr17/live-shell`);
        unauthedWs.once("open", () => {
          unauthedWs.close();
          resolveOk();
        });
        unauthedWs.once("error", (err) => rejectErr(err));
      }),
    ).rejects.toThrow();

    // Authenticated /ws/pty bidirectional streaming (attach message handler BEFORE open per AGENTS.md §5!)
    const wsUrl = `${info.baseUrl.replace(/^http/, "ws")}/ws/pty/node-pr17/live-shell?token=${encodeURIComponent(hub.apiToken)}`;
    const ptyWs = new WebSocket(wsUrl);
    let readyReceived = false;
    let pongReceived = false;
    let wsOutput = "";

    ptyWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as { type: string; data?: string };
      if (msg.type === "ready") readyReceived = true;
      if (msg.type === "pong") pongReceived = true;
      if (msg.type === "output" && typeof msg.data === "string") wsOutput += msg.data;
    });

    await new Promise<void>((resolveOpen, rejectOpen) => {
      ptyWs.once("open", () => resolveOpen());
      ptyWs.once("error", (err) => rejectOpen(err));
    });

    const waitReady = Date.now() + 5000;
    while (!readyReceived && Date.now() < waitReady) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(readyReceived).toBe(true);

    ptyWs.send(JSON.stringify({ type: "ping" }));
    ptyWs.send(JSON.stringify({ type: "resize", cols: 110, rows: 35 }));
    ptyWs.send(JSON.stringify({ type: "input", data: "echo PR17_WS_PTY_OK\r" }));

    const waitOut = Date.now() + 6000;
    while ((!wsOutput.includes("PR17_WS_PTY_OK") || !pongReceived) && Date.now() < waitOut) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(pongReceived).toBe(true);
    expect(wsOutput).toContain("PR17_WS_PTY_OK");
    ptyWs.close();

    const ptyKillRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-pr17/pty/live-shell`, {
      method: "DELETE",
      headers,
    });
    expect(ptyKillRes.status).toBe(200);

    // 10. Delete Bot cascades cleanly via DELETE /api/v1/bots/:id
    const delBotRes = await fetch(`${info.baseUrl}/api/v1/bots/${bot.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delBotRes.status).toBe(200);
    expect(hub.orchestrator.getBot(bot.id)).toBeNull();
  }, 45_000);
});
