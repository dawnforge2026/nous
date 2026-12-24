import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

const GIT_TEST_ENV = {
  GIT_AUTHOR_NAME: "Nous Test",
  GIT_AUTHOR_EMAIL: "test@nous.local",
  GIT_COMMITTER_NAME: "Nous Test",
  GIT_COMMITTER_EMAIL: "test@nous.local",
};

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 20_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

async function initTempGitRepo(dir: string, repoLabel: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runGit(dir, ["init", "-b", "main"], GIT_TEST_ENV);
  writeFileSync(join(dir, "README.md"), `# ${repoLabel}\n`, "utf-8");
  await runGit(dir, ["add", "README.md"], GIT_TEST_ENV);
  await runGit(dir, ["commit", "-m", `init ${repoLabel}`], GIT_TEST_ENV);
}

interface ParsedMcpResult {
  status: "OK" | "ERR";
  rawText: string;
  data?: unknown;
}

function parseMcpOutputs(finalText: string): ParsedMcpResult[] {
  const results: ParsedMcpResult[] = [];
  for (const line of finalText.split(/\r?\n/)) {
    const m = /^MCP_RESULT\((OK|ERR)\):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const status = m[1] as "OK" | "ERR";
    const rawText = m[2] ?? "";
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = undefined;
    }
    results.push({ status, rawText, data });
  }
  return results;
}

function mcpCallDirective(toolName: string, args: Record<string, unknown>): string {
  return `[MCP_CALL:${toolName}|${JSON.stringify(args)}]`;
}

function normalizePathForCompare(p: string | null | undefined): string {
  const resolved = resolve(p ?? "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

describe("v0.7.0 E2E: Multi-Bot Workstream Lifecycle (Hub + NodeAgent + Real Git Repos)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure later cleanups (hub.stop, rmSync) still run even if an earlier teardown throws
      }
    }
  });

  it("executes the full multi-bot Workstream lifecycle: single-writer brief/docs, context modes, wait_all_or_error batch fan-out with isolated worktrees, L0 narrowing, auto-rollover lineage, existing_worktree reuse, session scope guard, bot-private draft promotion, safe dirty-worktree archive, cold search, reopen, and deleteBot", async () => {
    // =========================================================================
    // 1. Setup: 1 Hub + 1 NodeAgent + 2 real temp Git repos + 4 Bots
    // =========================================================================
    const rawRoot = resolve(
      tmpdir(),
      `nous-e2e-workstream-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(rawRoot, { recursive: true });
    const workRoot = realpathSync(rawRoot);
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }));

    const workspaceRoot = join(workRoot, "workspace");
    const repoFrontendDir = join(workspaceRoot, "repo-frontend");
    const repoMobileDir = join(workspaceRoot, "repo-mobile");
    const knowledgeDir = join(workRoot, "knowledge");
    mkdirSync(workspaceRoot, { recursive: true });

    await initTempGitRepo(repoFrontendDir, "repo-frontend");
    await initTempGitRepo(repoMobileDir, "repo-mobile");

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir,
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceRoot,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const node = new NodeAgent({
      nodeId: "node-ws-e2e",
      name: "Workstream E2E Node",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceRoot],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const apiJson = async <T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${hubInfo.baseUrl}${path}`, {
        ...init,
        headers: {
          ...authHeaders,
          ...(init?.headers ?? {}),
        },
      });
      const body = (await res.json()) as T;
      return { status: res.status, body };
    };

    let reqSeq = 0;
    const runTurnAndWait = async (
      sessionId: string,
      userPrompt: string,
      cwd = workspaceRoot,
    ): Promise<{
      receipt: {
        sessionId: string;
        runId: string;
        jobId: string;
        turnIndex: number;
        rolledOverFrom?: string;
        handoffInjected?: boolean;
      };
      finalText: string;
    }> => {
      reqSeq += 1;
      const { status, body: receipt } = await apiJson<{
        sessionId: string;
        runId: string;
        jobId: string;
        turnIndex: number;
        rolledOverFrom?: string;
        handoffInjected?: boolean;
      }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
        method: "POST",
        headers: { "idempotency-key": `ws-e2e-turn-${reqSeq}` },
        body: JSON.stringify({ userPrompt, cwd, useSandbox: false }),
      });
      expect(status).toBe(202);

      let finalText = "";
      try {
        finalText = await waitFor(
          () => {
            const evs = hub.orchestrator.listSessionEvents(receipt.sessionId, { tail: 200 });
            const errEv = evs.find((e) => e.kind === "error" && e.turnIndex === receipt.turnIndex);
            if (errEv) {
              throw new Error(
                `Turn ${receipt.turnIndex} on ${receipt.sessionId} failed with error event: ${JSON.stringify(errEv.payload)}`,
              );
            }
            const ev = evs.find((e) => e.kind === "assistant_final" && e.turnIndex === receipt.turnIndex);
            return ev ? String((ev.payload as { finalText?: string }).finalText ?? "") : null;
          },
          20_000,
          `turn ${receipt.turnIndex} on ${receipt.sessionId}`,
        );
      } catch (err) {
        const s = hub.orchestrator.getSession(receipt.sessionId);
        const evs = hub.orchestrator.listSessionEvents(receipt.sessionId, { tail: 50 });
        throw new Error(
          `${err instanceof Error ? err.message : String(err)} | session=${JSON.stringify(s)} | events=${JSON.stringify(evs)}`,
        );
      }

      await waitFor(
        () => {
          const s = hub.orchestrator.getSession(receipt.sessionId);
          return s && s.status === "idle";
        },
        10_000,
        `session ${receipt.sessionId} idle after turn ${receipt.turnIndex}`,
      );

      return { receipt, finalText };
    };

    // Register 2 Git repos as Projects
    const projFrontendRes = await apiJson<{ project: { id: string; name: string } }>("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify({
        name: "repo-frontend",
        nodeId: "node-ws-e2e",
        repoPath: repoFrontendDir,
        defaultBranch: "main",
      }),
    });
    expect(projFrontendRes.status).toBe(201);
    const projFrontend = projFrontendRes.body.project;

    const projMobileRes = await apiJson<{ project: { id: string; name: string } }>("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify({
        name: "repo-mobile",
        nodeId: "node-ws-e2e",
        repoPath: repoMobileDir,
        defaultBranch: "main",
      }),
    });
    expect(projMobileRes.status).toBe(201);
    const projMobile = projMobileRes.body.project;

    // Register 4 Bots
    const mkBot = async (payload: Record<string, unknown>) => {
      const res = await apiJson<{
        bot: {
          id: string;
          name: string;
          slug: string;
          description?: string;
          defaultProjectId?: string | null;
          permissionPolicy: string;
        };
      }>("/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          defaultNodeId: "node-ws-e2e",
          defaultProvider: "mock-acp",
          defaultModel: "mock-v1",
          homeDir: workspaceRoot,
          ...payload,
        }),
      });
      expect(res.status).toBe(201);
      return res.body.bot;
    };

    const coordinatorBot = await mkBot({
      name: "coordinator",
      slug: "coordinator",
      permissionPolicy: "L1",
      description: "Owns requirement breakdown & cross-platform coordination",
    });
    const backendRoBot = await mkBot({
      name: "backend-ro",
      slug: "backend-ro",
      permissionPolicy: "L0",
      // Even with bypass locally, Plan B L0 hard-block MUST reject shell exec & L1/L2 MCP writes
      acpPermissionPolicy: "bypass",
      description: "Read-only backend analyzer",
    });
    const frontendDevBot = await mkBot({
      name: "frontend-dev",
      slug: "frontend-dev",
      permissionPolicy: "L1",
      defaultProjectId: projFrontend.id,
    });
    const mobileDevBot = await mkBot({
      name: "mobile-dev",
      slug: "mobile-dev",
      permissionPolicy: "L1",
      defaultProjectId: projMobile.id,
    });

    // =========================================================================
    // 2. Workstream creation, single-writer brief & on-demand docs,
    //    nous_bot_list metadata, and standard/minimal/unbound context injection
    // =========================================================================
    const createWsRes = await apiJson<{
      workstream: { id: string; title: string; status: string; coordinatorBotId: string | null };
    }>("/api/v1/workstreams", {
      method: "POST",
      body: JSON.stringify({
        title: "Cross-Platform Checkout Redesign",
        coordinatorBotId: coordinatorBot.id,
        briefMd: "Initial draft brief.",
        tags: ["checkout", "multi-bot"],
      }),
    });
    expect(createWsRes.status).toBe(201);
    const ws = createWsRes.body.workstream;
    expect(ws.status).toBe("active");
    expect(ws.coordinatorBotId).toBe(coordinatorBot.id);

    const createWsSession = async (payload: Record<string, unknown>) => {
      const res = await apiJson<{
        session: {
          id: string;
          botId: string;
          workstreamId: string | null;
          stageTag: string | null;
          contextMode: string;
          rootSessionId: string;
          worktreeId?: string | null;
          worktreePath?: string | null;
          branchName?: string | null;
        };
      }>(`/api/v1/workstreams/${ws.id}/sessions`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(201);
      return res.body.session;
    };

    const coordSess = await createWsSession({
      botId: coordinatorBot.id,
      stageTag: "planning",
      contextMode: "standard",
    });

    // Coordinator updates briefMd and writes on-demand doc `api-contract` via real ACP MCP calls
    const detailedBrief = [
      "Goal: Deliver unified v2 checkout flow across web frontend and mobile clients with strict idempotency.",
      "",
      `Detailed Architecture Notes (STANDARD_MODE_ONLY_DETAIL_MARKER): ${"Align cart pricing, coupon validation, and retry backoff across clients. ".repeat(10)}`,
    ].join("\n");

    const briefTurn = await runTurnAndWait(
      coordSess.id,
      mcpCallDirective("nous_workstream_update_brief", { briefMd: detailedBrief }),
    );
    const briefMcp = parseMcpOutputs(briefTurn.finalText);
    expect(briefMcp).toHaveLength(1);
    expect(briefMcp[0]?.status).toBe("OK");
    expect(hub.orchestrator.getWorkstream(ws.id)?.briefMd).toContain("STANDARD_MODE_ONLY_DETAIL_MARKER");

    const docTurn = await runTurnAndWait(
      coordSess.id,
      mcpCallDirective("nous_workstream_write_doc", {
        slug: "api-contract",
        title: "Checkout API v2 Contract",
        contentMd:
          "# Checkout API v2 Contract\n\nPOST /v2/checkout requires `Idempotency-Key` and returns `{ orderId, totalCents, currency }`.\nErrors follow RFC 9457 problem details.",
      }),
    );
    const docMcp = parseMcpOutputs(docTurn.finalText);
    expect(docMcp).toHaveLength(1);
    expect(docMcp[0]?.status).toBe("OK");
    expect(hub.orchestrator.getWorkstreamDoc(ws.id, "api-contract")?.contentMd).toContain("Idempotency-Key");

    // Verify `nous_bot_list` returns description and defaultProjectId
    const botListTurn = await runTurnAndWait(coordSess.id, mcpCallDirective("nous_bot_list", {}));
    const botListMcp = parseMcpOutputs(botListTurn.finalText);
    expect(botListMcp[0]?.status).toBe("OK");
    const listedBots = (
      botListMcp[0]?.data as {
        bots: Array<{ name: string; description: string | null; defaultProjectId: string | null }>;
      }
    ).bots;
    expect(listedBots.find((b) => b.name === "coordinator")?.description).toBe(
      "Owns requirement breakdown & cross-platform coordination",
    );
    expect(listedBots.find((b) => b.name === "backend-ro")?.description).toBe(
      "Read-only backend analyzer",
    );
    expect(listedBots.find((b) => b.name === "frontend-dev")?.defaultProjectId).toBe(projFrontend.id);
    expect(listedBots.find((b) => b.name === "mobile-dev")?.defaultProjectId).toBe(projMobile.id);

    // Create fresh sessions AFTER brief & doc updates so Turn 1 systemPrompt captures updated context:
    // - standard mode session
    // - minimal (Code Review) mode session for frontend-dev
    // - backend-ro (L0) session
    // - unbound standalone session
    const standardInspectSess = await createWsSession({
      botId: coordinatorBot.id,
      stageTag: "architecture",
      contextMode: "standard",
    });
    const frontendReviewSess = await createWsSession({
      botId: frontendDevBot.id,
      stageTag: "code-review",
      contextMode: "minimal",
    });
    const backendRoSess = await createWsSession({
      botId: backendRoBot.id,
      stageTag: "backend-audit",
      contextMode: "standard",
    });
    const unboundSessRes = await apiJson<{ session: { id: string } }>("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ botId: coordinatorBot.id }),
    });
    expect(unboundSessRes.status).toBe(201);
    const unboundSess = unboundSessRes.body.session;

    // Verify `node.run_turn` injects full context for `standard`, excerpt for `minimal`, ZERO for unbound
    const [stdInspect, minInspect, unboundInspect] = await Promise.all([
      runTurnAndWait(standardInspectSess.id, "[INSPECT_STATE]"),
      runTurnAndWait(frontendReviewSess.id, "[INSPECT_STATE]"),
      runTurnAndWait(unboundSess.id, "[INSPECT_STATE]"),
    ]);

    const stdState = JSON.parse(stdInspect.finalText) as { systemPrompt: string };
    const minState = JSON.parse(minInspect.finalText) as { systemPrompt: string };
    const unboundState = JSON.parse(unboundInspect.finalText) as { systemPrompt: string };

    expect(stdState.systemPrompt).toContain("## Active Workstream Context");
    expect(stdState.systemPrompt).toContain("Cross-Platform Checkout Redesign");
    expect(stdState.systemPrompt).toContain("`api-contract`");
    expect(stdState.systemPrompt).toContain("STANDARD_MODE_ONLY_DETAIL_MARKER");

    expect(minState.systemPrompt).toContain("## Active Workstream Context");
    expect(minState.systemPrompt).toContain("Goal: Deliver unified v2 checkout flow");
    expect(minState.systemPrompt).toContain("`api-contract`");
    expect(minState.systemPrompt).toContain("nous_workstream_get");
    expect(minState.systemPrompt).not.toContain("STANDARD_MODE_ONLY_DETAIL_MARKER");

    expect(unboundState.systemPrompt).not.toContain("## Active Workstream Context");
    expect(unboundState.systemPrompt).not.toContain("Cross-Platform Checkout Redesign");

    // [v0.7.2 PR-B-2] Multi-Bot Workstream Doc Collaboration:
    // - `brief_md` STILL enforces strict single-writer (`WORKSTREAM_SINGLE_WRITER_VIOLATION`) for non-coordinator bots
    // - Participating L1 bot (`frontend-dev`) CANNOT overwrite coordinator's `api-contract` (`DOC_OWNED_BY_ANOTHER_BOT`),
    //   CAN create & update its own doc (`authorBotId = frontendDevBot.id`)
    // - Different non-coordinator L1 bot (`mobile-dev`) CANNOT overwrite `frontend-dev`'s doc (`DOC_OWNED_BY_ANOTHER_BOT`)
    // - Coordinator bot CAN still update `frontend-dev`'s doc
    const feCollabTurn = await runTurnAndWait(
      frontendReviewSess.id,
      [
        mcpCallDirective("nous_workstream_update_brief", {
          briefMd: "Specialist unauthorized overwrite attempt",
        }),
        mcpCallDirective("nous_workstream_write_doc", {
          slug: "api-contract",
          title: "Hijacked API Contract",
          contentMd: "Should fail because coordinator owns api-contract",
        }),
        mcpCallDirective("nous_workstream_write_doc", {
          slug: "frontend-notes",
          title: "Frontend Implementation Notes",
          contentMd: "Initial web checkout notes authored by frontend-dev.",
        }),
        mcpCallDirective("nous_workstream_write_doc", {
          slug: "frontend-notes",
          title: "Frontend Implementation Notes v2",
          contentMd: "Updated web checkout notes by author frontend-dev.",
        }),
      ].join("\n"),
    );
    const feCollabMcp = parseMcpOutputs(feCollabTurn.finalText);
    expect(feCollabMcp).toHaveLength(4);
    expect(feCollabMcp[0]?.status).toBe("ERR");
    expect(feCollabMcp[0]?.rawText).toContain("WORKSTREAM_SINGLE_WRITER_VIOLATION");
    expect(feCollabMcp[1]?.status).toBe("ERR");
    expect(feCollabMcp[1]?.rawText).toContain("DOC_OWNED_BY_ANOTHER_BOT");
    expect(feCollabMcp[2]?.status).toBe("OK");
    expect((feCollabMcp[2]?.data as { doc: { authorBotId: string } }).doc.authorBotId).toBe(
      frontendDevBot.id,
    );
    expect(feCollabMcp[3]?.status).toBe("OK");
    expect((feCollabMcp[3]?.data as { doc: { authorBotId: string } }).doc.authorBotId).toBe(
      frontendDevBot.id,
    );
    expect(hub.orchestrator.getWorkstreamDoc(ws.id, "frontend-notes")?.contentMd).toContain(
      "Updated web checkout notes by author frontend-dev.",
    );

    const mobileReviewSess = await createWsSession({
      botId: mobileDevBot.id,
      stageTag: "mobile-review",
      contextMode: "minimal",
    });
    const mobileClobberTurn = await runTurnAndWait(
      mobileReviewSess.id,
      mcpCallDirective("nous_workstream_write_doc", {
        slug: "frontend-notes",
        title: "Unauthorized Mobile Overwrite",
        contentMd: "Should fail with DOC_OWNED_BY_ANOTHER_BOT",
      }),
    );
    const mobileClobberMcp = parseMcpOutputs(mobileClobberTurn.finalText);
    expect(mobileClobberMcp).toHaveLength(1);
    expect(mobileClobberMcp[0]?.status).toBe("ERR");
    expect(mobileClobberMcp[0]?.rawText).toContain("DOC_OWNED_BY_ANOTHER_BOT");
    expect(hub.orchestrator.getWorkstreamDoc(ws.id, "frontend-notes")?.contentMd).toContain(
      "Updated web checkout notes by author frontend-dev.",
    );

    const coordOverrideTurn = await runTurnAndWait(
      coordSess.id,
      mcpCallDirective("nous_workstream_write_doc", {
        slug: "frontend-notes",
        title: "Frontend Implementation Notes (Reviewed)",
        contentMd: "Coordinator-reviewed web checkout notes.",
      }),
    );
    const coordOverrideMcp = parseMcpOutputs(coordOverrideTurn.finalText);
    expect(coordOverrideMcp).toHaveLength(1);
    expect(coordOverrideMcp[0]?.status).toBe("OK");
    expect(hub.orchestrator.getWorkstreamDoc(ws.id, "frontend-notes")?.contentMd).toContain(
      "Coordinator-reviewed web checkout notes.",
    );

    // `backend-ro` (L0) CAN call L0 read tools, HARD-BLOCKED on L1 write tools and shell execution (even with bypass)
    const roMcpTurn = await runTurnAndWait(
      backendRoSess.id,
      [
        mcpCallDirective("nous_workstream_read_doc", { slug: "api-contract" }),
        mcpCallDirective("nous_workstream_update_brief", { briefMd: "L0 should be hard-blocked" }),
        mcpCallDirective("nous_bot_delegate", { targetBot: "frontend-dev", prompt: "L0 escalation attempt" }),
      ].join("\n"),
    );
    const roMcp = parseMcpOutputs(roMcpTurn.finalText);
    expect(roMcp).toHaveLength(3);
    expect(roMcp[0]?.status).toBe("OK");
    expect((roMcp[0]?.data as { found: boolean; doc: { contentMd: string } }).doc.contentMd).toContain(
      "Idempotency-Key",
    );
    expect(roMcp[1]?.status).toBe("ERR");
    expect(roMcp[1]?.rawText).toContain("FORBIDDEN_BY_L0_POLICY");
    expect(roMcp[2]?.status).toBe("ERR");
    expect(roMcp[2]?.rawText).toContain("FORBIDDEN_BY_L0_POLICY");

    const roExecTurn = await runTurnAndWait(backendRoSess.id, "[PERM_SAFE_EXEC]");
    expect(roExecTurn.finalText).toContain("Blocked by L2 rejection");

    // =========================================================================
    // 3. Batch Fan-Out (`nous_bot_delegate_batch` with `wait_all_or_error`)
    //    + Auto Worktree Creation + Monotonic Narrowing
    // =========================================================================
    const mobileDelayMs = process.platform === "linux" ? 2500 : 7500;
    const batchPrompt = mcpCallDirective("nous_bot_delegate_batch", {
      wakePolicy: "wait_all_or_error",
      tasks: [
        {
          targetBot: "frontend-dev",
          prompt: "[PLAIN_REPLY:Frontend-UI-Checkout-Ready]",
          projectId: projFrontend.id,
          worktreeMode: "new_worktree",
          branch: "feat/ws-ui",
          stageTag: "dev-frontend",
          useSandbox: false,
        },
        {
          targetBot: "mobile-dev",
          prompt: `[DELAYED_OK:${mobileDelayMs}]`,
          projectId: projMobile.id,
          worktreeMode: "new_worktree",
          branch: "feat/ws-mobile",
          stageTag: "dev-mobile",
          useSandbox: false,
        },
      ],
    });

    const batchDispatch = await runTurnAndWait(coordSess.id, batchPrompt);
    const batchMcp = parseMcpOutputs(batchDispatch.finalText);
    expect(batchMcp).toHaveLength(1);
    expect(batchMcp[0]?.status).toBe("OK");

    const batchOut = batchMcp[0]?.data as {
      batchId: string;
      wakePolicy: string;
      tasks: Array<{
        childSessionId: string;
        targetBotName: string;
        workstreamId: string;
        projectId?: string;
        worktreeId?: string;
        worktreePath?: string;
        branchName?: string;
      }>;
    };
    expect(batchOut.wakePolicy).toBe("wait_all_or_error");
    expect(batchOut.tasks).toHaveLength(2);

    const feTask = batchOut.tasks.find((t) => t.targetBotName === "frontend-dev")!;
    const mobileTask = batchOut.tasks.find((t) => t.targetBotName === "mobile-dev")!;
    expect(feTask.workstreamId).toBe(ws.id);
    expect(mobileTask.workstreamId).toBe(ws.id);
    expect(feTask.branchName).toBe("feat/ws-ui");
    expect(mobileTask.branchName).toBe("feat/ws-mobile");
    expect(feTask.worktreeId).toBeTruthy();
    expect(mobileTask.worktreeId).toBeTruthy();
    expect(feTask.worktreePath).toBeTruthy();
    expect(mobileTask.worktreePath).toBeTruthy();

    const frontendWtPath = feTask.worktreePath!;
    const mobileWtPath = mobileTask.worktreePath!;
    const frontendWtId = feTask.worktreeId!;
    const mobileWtId = mobileTask.worktreeId!;

    // Verify real isolated Git worktrees exist on disk and are recorded in SQLite worktrees ledger
    expect(existsSync(join(frontendWtPath, "README.md"))).toBe(true);
    expect(existsSync(join(mobileWtPath, "README.md"))).toBe(true);
    const ledgerAfterBatch = hub.orchestrator.listWorktrees({ workstreamId: ws.id });
    expect(ledgerAfterBatch).toHaveLength(2);
    expect(ledgerAfterBatch.find((w) => w.id === frontendWtId)).toMatchObject({
      projectId: projFrontend.id,
      workstreamId: ws.id,
      branch: "feat/ws-ui",
      status: "active",
    });
    expect(ledgerAfterBatch.find((w) => w.id === mobileWtId)).toMatchObject({
      projectId: projMobile.id,
      workstreamId: ws.id,
      branch: "feat/ws-mobile",
      status: "active",
    });

    // Wait for 1st child (frontend-dev) to complete while 2nd child (mobile-dev) is still running on [DELAYED_OK:...]
    await waitFor(
      () => {
        const s = hub.orchestrator.getSession(feTask.childSessionId);
        const done = hub.orchestrator
          .listSessionEvents(feTask.childSessionId, { tail: 50 })
          .some((e) => e.kind === "assistant_final");
        return s?.status === "idle" && done;
      },
      25_000,
      "frontend-dev child completion",
    );
    expect(hub.orchestrator.getSession(mobileTask.childSessionId)?.status).toBe("running");

    // Wait briefly and assert Coordinator is NOT woken when only the 1st child completed!
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.orchestrator.getDelegationBatch(batchOut.batchId)?.status).toBe("open");
    expect(hub.orchestrator.getSession(coordSess.id)?.status).toBe("idle");
    const reportsWhilePending = hub.orchestrator
      .listSessionEvents(coordSess.id, { tail: 200 })
      .filter((e) => e.kind === "child_report");
    expect(reportsWhilePending).toHaveLength(0);

    // Wait for 2nd child (mobile-dev) to complete and wake Coordinator ONCE with BOTH child reports!
    const aggregatedReply = await waitFor(
      () => {
        const s = hub.orchestrator.getSession(coordSess.id);
        if (s?.status !== "idle") return null;
        const evs = hub.orchestrator.listSessionEvents(coordSess.id, { tail: 200 });
        const wakeEvs = evs.filter((e) => e.kind === "child_report");
        if (wakeEvs.length === 0) return null;
        const wakeTurnIdx = wakeEvs[0]!.turnIndex;
        const finalEv = evs.find((e) => e.kind === "assistant_final" && e.turnIndex === wakeTurnIdx);
        return finalEv ? String((finalEv.payload as { finalText?: string }).finalText ?? "") : null;
      },
      30_000,
      "coordinator batch wakeup",
    );

    expect(hub.orchestrator.getDelegationBatch(batchOut.batchId)?.status).toBe("flushed");
    const batchChildReports = hub.orchestrator
      .listSessionEvents(coordSess.id, { tail: 200 })
      .filter((e) => e.kind === "child_report");
    expect(batchChildReports).toHaveLength(1);
    const coalesced = (
      batchChildReports[0]?.payload as { reports?: Array<{ childSessionId: string; summaryText: string }> }
    ).reports;
    expect(coalesced).toHaveLength(2);
    expect(coalesced?.map((r) => r.childSessionId).sort()).toEqual(
      [feTask.childSessionId, mobileTask.childSessionId].sort(),
    );
    expect(aggregatedReply).toContain("CHILD_REPORT from frontend-dev");
    expect(aggregatedReply).toContain("Frontend-UI-Checkout-Ready");
    expect(aggregatedReply).toContain("CHILD_REPORT from mobile-dev");
    expect(aggregatedReply).toContain("DELAYED_OK");

    // Monotonic narrowing: Coordinator (L1) delegates to backend-ro (L0) -> stays strictly L0!
    const roDelegateTurn = await runTurnAndWait(
      coordSess.id,
      mcpCallDirective("nous_bot_delegate", {
        targetBot: "backend-ro",
        prompt: "[PERM_SAFE_EXEC]",
        stageTag: "ro-delegated-check",
        useSandbox: false,
      }),
    );
    const roDelMcp = parseMcpOutputs(roDelegateTurn.finalText);
    expect(roDelMcp[0]?.status).toBe("OK");
    const roDelData = roDelMcp[0]?.data as { childSessionId: string; workstreamId: string };
    expect(roDelData.workstreamId).toBe(ws.id);
    expect(hub.orchestrator.getSessionEffectivePermission(roDelData.childSessionId)).toBe("L0");

    // Wait for delegated backend-ro child to finish (rejected on shell exec) AND Coordinator wakeup to go idle
    const roChildFinal = await waitFor(
      () => {
        const f = hub.orchestrator
          .listSessionEvents(roDelData.childSessionId, { tail: 50 })
          .find((e) => e.kind === "assistant_final");
        return f ? String((f.payload as { finalText?: string }).finalText ?? "") : null;
      },
      15_000,
      "delegated backend-ro child completion",
    );
    expect(roChildFinal).toContain("Blocked by L2 rejection");

    // Wait for Coordinator's wakeup from backend-ro to complete so coordSess is cleanly idle
    await waitFor(
      () => {
        const s = hub.orchestrator.getSession(coordSess.id);
        const evs = hub.orchestrator.listSessionEvents(coordSess.id, { tail: 200 });
        const reports = evs.filter((e) => e.kind === "child_report");
        if (reports.length < 2) return false;
        const lastWakeTurn = reports[reports.length - 1]!.turnIndex;
        const finished = evs.some((e) => e.kind === "assistant_final" && e.turnIndex === lastWakeTurn);
        return s?.status === "idle" && finished;
      },
      20_000,
      "coordinator idle after backend-ro wakeup",
    );

    // =========================================================================
    // 4. Auto-Rollover Lineage + Bugfix `existing_worktree` Reuse
    //    + Session Scope Guard (`nous_session_send`)
    // =========================================================================
    // Lower coordSess contextWindowTokens via switch-model so lastTurnInputTokens (>=1200) triggers hard_rollover
    const narrowCtxRes = await apiJson<{ session: { contextWindowTokens: number } }>(
      `/api/v1/sessions/${encodeURIComponent(coordSess.id)}/switch-model`,
      {
        method: "POST",
        body: JSON.stringify({ provider: "mock-acp", model: "mock-v1", contextWindowTokens: 1400 }),
      },
    );
    expect(narrowCtxRes.status).toBe(200);

    const rolloverTurn = await runTurnAndWait(coordSess.id, "[PLAIN_REPLY:Coordinator-Rollover-Complete]");
    expect(rolloverTurn.receipt.rolledOverFrom).toBe(coordSess.id);
    expect(rolloverTurn.receipt.sessionId).not.toBe(coordSess.id);
    expect(rolloverTurn.receipt.handoffInjected).toBe(true);

    const rolledCoordId = rolloverTurn.receipt.sessionId;
    const oldCoord = hub.orchestrator.getSession(coordSess.id)!;
    const rolledCoord = hub.orchestrator.getSession(rolledCoordId)!;
    expect(oldCoord.status).toBe("closed");
    expect(rolledCoord.workstreamId).toBe(ws.id);
    expect(rolledCoord.stageTag).toBe("planning");
    expect(rolledCoord.contextMode).toBe("standard");
    expect(rolledCoord.rootSessionId).toBe(coordSess.rootSessionId);

    // Restore normal context window on rolled-over coordinator so follow-up turns stay on rolledCoordId
    const restoreCtxRes = await apiJson<{ session: { contextWindowTokens: number } }>(
      `/api/v1/sessions/${encodeURIComponent(rolledCoordId)}/switch-model`,
      {
        method: "POST",
        body: JSON.stringify({ provider: "mock-acp", model: "mock-v1", contextWindowTokens: 200_000 }),
      },
    );
    expect(restoreCtxRes.status).toBe(200);

    // Rolled-over coordinator calls `nous_session_status` -> MUST still see BOTH platform child sessions!
    const statusAfterRollover = await runTurnAndWait(
      rolledCoordId,
      mcpCallDirective("nous_session_status", {}),
    );
    const statusMcp = parseMcpOutputs(statusAfterRollover.finalText);
    expect(statusMcp[0]?.status).toBe("OK");
    const statusData = statusMcp[0]?.data as {
      rootSessionId: string;
      workstreamId?: string;
      children: Array<{ sessionId: string; botName: string }>;
      workstreamSessions?: Array<{ sessionId: string; botName: string }>;
    };
    expect(statusData.rootSessionId).toBe(coordSess.rootSessionId);
    expect(statusData.workstreamId).toBe(ws.id);
    expect(statusData.children.map((c) => c.sessionId)).toContain(feTask.childSessionId);
    expect(statusData.children.map((c) => c.sessionId)).toContain(mobileTask.childSessionId);
    expect(statusData.workstreamSessions?.map((s) => s.sessionId)).toContain(feTask.childSessionId);
    expect(statusData.workstreamSessions?.map((s) => s.sessionId)).toContain(mobileTask.childSessionId);

    // Follow-up bugfix session for projFrontend with `mode: "existing_worktree"` (NO explicit worktreePath)
    // MUST reuse the workstream's active worktree on `feat/ws-ui` without creating a duplicate!
    const bugfixSess = await createWsSession({
      botId: frontendDevBot.id,
      stageTag: "bugfix",
      projectId: projFrontend.id,
      mode: "existing_worktree",
    });
    expect(bugfixSess.worktreeId).toBe(frontendWtId);
    expect(normalizePathForCompare(bugfixSess.worktreePath)).toBe(
      normalizePathForCompare(frontendWtPath),
    );
    expect(bugfixSess.branchName).toBe("feat/ws-ui");
    expect(
      hub.orchestrator.listWorktrees({ workstreamId: ws.id, projectId: projFrontend.id }),
    ).toHaveLength(1);

    // Session Scope Guard (`nous_session_send`):
    // - Succeeds for `bugfixSess` (same workstream, different rootSessionId)
    // - Rejected with FORBIDDEN_SESSION_SCOPE for `unboundSess` (outside workstream & root tree)
    const scopeSendTurn = await runTurnAndWait(
      rolledCoordId,
      [
        mcpCallDirective("nous_session_send", {
          sessionId: bugfixSess.id,
          text: "[PLAIN_REPLY:Bugfix-Reused-Worktree-OK]",
          useSandbox: false,
        }),
        mcpCallDirective("nous_session_send", {
          sessionId: unboundSess.id,
          text: "Should be blocked by scope guard",
          useSandbox: false,
        }),
      ].join("\n"),
    );
    const scopeMcp = parseMcpOutputs(scopeSendTurn.finalText);
    expect(scopeMcp).toHaveLength(2);
    expect(scopeMcp[0]?.status).toBe("OK");
    expect((scopeMcp[0]?.data as { mode: string }).mode).toBe("submitted_turn");
    expect(scopeMcp[1]?.status).toBe("ERR");
    expect(scopeMcp[1]?.rawText).toContain("FORBIDDEN_SESSION_SCOPE");

    const bugfixReply = await waitFor(
      () => {
        const s = hub.orchestrator.getSession(bugfixSess.id);
        const f = hub.orchestrator
          .listSessionEvents(bugfixSess.id, { tail: 50 })
          .find((e) => e.kind === "assistant_final");
        return s?.status === "idle" && f
          ? String((f.payload as { finalText?: string }).finalText ?? "")
          : null;
      },
      15_000,
      "bugfix session reply",
    );
    expect(bugfixReply).toBe("Bugfix-Reused-Worktree-OK");

    // =========================================================================
    // 5. Bot-Private Skill Draft Promotion (`scope: "bot"` default vs `"global"`)
    // =========================================================================
    const proposeBotDraftTurn = await runTurnAndWait(
      mobileTask.childSessionId,
      mcpCallDirective("nous_knowledge_propose_draft", {
        kind: "skill",
        title: "Mobile Deep Link Audit",
        contentMd: [
          "---",
          "name: mobile-deeplink-audit",
          "description: Audit iOS universal links and Android app links before release.",
          "---",
          "# Mobile Deep Link Audit",
          "Verify associated domains and intent filters match production endpoints.",
        ].join("\n"),
      }),
      mobileWtPath,
    );
    const botDraftMcp = parseMcpOutputs(proposeBotDraftTurn.finalText);
    expect(botDraftMcp[0]?.status).toBe("OK");
    const botDraftId = (botDraftMcp[0]?.data as { draftId: string }).draftId;

    // Approve with default scope ({ approve: true }) -> lands in bots/mobile-dev/skills/...
    const approveBotDraftRes = await apiJson<{
      status: string;
      appliedScope: string;
      targetBotSlug: string | null;
      relativePath: string;
    }>(`/api/v1/drafts/${encodeURIComponent(botDraftId)}/review`, {
      method: "POST",
      body: JSON.stringify({ approve: true }),
    });
    expect(approveBotDraftRes.status).toBe(200);
    expect(approveBotDraftRes.body.status).toBe("applied");
    expect(approveBotDraftRes.body.appliedScope).toBe("bot");
    expect(approveBotDraftRes.body.targetBotSlug).toBe("mobile-dev");
    expect(approveBotDraftRes.body.relativePath).toBe("bots/mobile-dev/skills/mobile-deeplink-audit/SKILL.md");
    expect(existsSync(join(knowledgeDir, approveBotDraftRes.body.relativePath))).toBe(true);

    // Verify skill index isolation: mobile-dev sees it, frontend-dev does NOT!
    const mobileCtxRes = await apiJson<{ skillIndex: Array<{ name: string; source: string }> }>(
      `/api/v1/knowledge/context?botId=${encodeURIComponent(mobileDevBot.id)}`,
    );
    const frontendCtxRes = await apiJson<{ skillIndex: Array<{ name: string; source: string }> }>(
      `/api/v1/knowledge/context?botId=${encodeURIComponent(frontendDevBot.id)}`,
    );
    expect(mobileCtxRes.body.skillIndex.some((s) => s.name === "mobile-deeplink-audit")).toBe(true);
    expect(frontendCtxRes.body.skillIndex.some((s) => s.name === "mobile-deeplink-audit")).toBe(false);

    // Propose 2nd skill draft and approve explicitly with { approve: true, scope: "global" }
    const proposeGlobalDraftTurn = await runTurnAndWait(
      mobileTask.childSessionId,
      mcpCallDirective("nous_knowledge_propose_draft", {
        kind: "skill",
        title: "Shared Release Smoke",
        contentMd: [
          "---",
          "name: shared-release-smoke",
          "description: Cross-platform release smoke verification checklist.",
          "---",
          "# Shared Release Smoke",
          "Run smoke assertions across web and mobile builds.",
        ].join("\n"),
      }),
      mobileWtPath,
    );
    const globalDraftMcp = parseMcpOutputs(proposeGlobalDraftTurn.finalText);
    expect(globalDraftMcp[0]?.status).toBe("OK");
    const globalDraftId = (globalDraftMcp[0]?.data as { draftId: string }).draftId;

    const approveGlobalRes = await apiJson<{
      status: string;
      appliedScope: string;
      targetBotSlug: string | null;
      relativePath: string;
    }>(`/api/v1/drafts/${encodeURIComponent(globalDraftId)}/review`, {
      method: "POST",
      body: JSON.stringify({ approve: true, scope: "global" }),
    });
    expect(approveGlobalRes.status).toBe(200);
    expect(approveGlobalRes.body.status).toBe("applied");
    expect(approveGlobalRes.body.appliedScope).toBe("global");
    expect(approveGlobalRes.body.targetBotSlug).toBeNull();
    expect(approveGlobalRes.body.relativePath).toBe("global/skills/shared-release-smoke/SKILL.md");
    expect(existsSync(join(knowledgeDir, approveGlobalRes.body.relativePath))).toBe(true);

    // Both mobile-dev and frontend-dev now see the global skill, while frontend-dev STILL does not see mobile's private skill
    const frontendCtxAfterGlobal = await apiJson<{ skillIndex: Array<{ name: string }> }>(
      `/api/v1/knowledge/context?botId=${encodeURIComponent(frontendDevBot.id)}`,
    );
    expect(frontendCtxAfterGlobal.body.skillIndex.some((s) => s.name === "shared-release-smoke")).toBe(true);
    expect(frontendCtxAfterGlobal.body.skillIndex.some((s) => s.name === "mobile-deeplink-audit")).toBe(false);

    // Wait for any async child wakeup triggered on rolledCoordId by mobile-dev's draft turns to finish cleanly
    await waitFor(
      () => {
        const allWsSessions = hub.orchestrator.listSessionsByWorkstream(ws.id);
        const allIdleOrClosed = allWsSessions.every((s) => s.status === "idle" || s.status === "closed");
        return allIdleOrClosed && node.listActiveRuns().length === 0;
      },
      20_000,
      "all workstream sessions idle before archive",
    );

    // Seed a unique frontend-dev message inside ws1 AFTER statusAfterRollover so coordinator has never seen it
    await runTurnAndWait(
      frontendReviewSess.id,
      "[PLAIN_REPLY:ONLY_FRONTEND_WS1_COLD_TOKEN_883 verified review checklist]",
    );

    // =========================================================================
    // 6. Safe Archive Preview, Dirty Worktree Protection, Zero Prompt Bleed,
    //    Tier-1 Cold History Search, Reopen & deleteBot FK Safety
    // =========================================================================
    // Make an uncommitted edit in frontend-dev's worktree while keeping mobile-dev's worktree clean at base HEAD
    writeFileSync(join(frontendWtPath, "uncommitted-wip.tsx"), "export const dirtyWip = true;\n", "utf-8");

    const previewRes = await apiJson<{
      workstream: { id: string; status: string };
      totalSessionCount: number;
      activeSessionCount: number;
      runningSessionCount: number;
      suggestedClosureSummary: string;
      worktrees: Array<{
        worktree: { id: string; worktreePath: string; branch: string };
        nodeOnline: boolean;
        safeToRemove: boolean;
        warning?: string;
      }>;
    }>(`/api/v1/workstreams/${ws.id}/archive-preview`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.runningSessionCount).toBe(0);
    expect(previewRes.body.suggestedClosureSummary).toContain("Cross-Platform Checkout Redesign");
    expect(previewRes.body.suggestedClosureSummary).toContain("api-contract");

    const mobileHealth = previewRes.body.worktrees.find((w) => w.worktree.id === mobileWtId);
    const frontendHealth = previewRes.body.worktrees.find((w) => w.worktree.id === frontendWtId);
    expect(mobileHealth?.nodeOnline).toBe(true);
    expect(mobileHealth?.safeToRemove).toBe(true);
    expect(frontendHealth?.nodeOnline).toBe(true);
    expect(frontendHealth?.safeToRemove).toBe(false);
    expect(frontendHealth?.warning).toMatch(/Uncommitted changes/i);

    // Archive requesting removal of BOTH worktrees WITHOUT forceWorktreeIds:
    // - clean mobile-dev worktree IS removed (`cleaned`) and deleted from disk
    // - dirty frontend-dev worktree is REFUSED, preserved on disk, and reported in `failedWorktrees`
    const archiveRes = await apiJson<{
      workstream: { id: string; status: string; closureSummary: string | null };
      archivedSessionIds: string[];
      removedWorktreeIds: string[];
      failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }>;
    }>(`/api/v1/workstreams/${ws.id}/archive`, {
      method: "POST",
      body: JSON.stringify({
        closureSummary:
          "Checkout redesign shipped across web and mobile with COLD_ARCHIVE_TOKEN_991 verified.",
        closeSessions: true,
        removeWorktreeIds: [mobileWtId, frontendWtId],
      }),
    });
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.workstream.status).toBe("archived");
    expect(archiveRes.body.removedWorktreeIds).toEqual([mobileWtId]);
    expect(archiveRes.body.failedWorktrees).toHaveLength(1);
    expect(archiveRes.body.failedWorktrees[0]?.worktreeId).toBe(frontendWtId);
    expect(archiveRes.body.failedWorktrees[0]?.error).toMatch(/forceWorktreeIds/i);

    expect(existsSync(mobileWtPath)).toBe(false);
    expect(existsSync(frontendWtPath)).toBe(true);
    expect(existsSync(join(frontendWtPath, "uncommitted-wip.tsx"))).toBe(true);
    expect(hub.orchestrator.getWorktree(mobileWtId)?.status).toBe("cleaned");
    expect(hub.orchestrator.getWorktree(frontendWtId)?.status).toBe("archived");

    const wsSessionsAfterArchive = hub.orchestrator.listSessionsByWorkstream(ws.id);
    expect(wsSessionsAfterArchive.length).toBeGreaterThanOrEqual(7);
    expect(wsSessionsAfterArchive.every((s) => s.archived === true)).toBe(true);

    // Archived workstream session produces ZERO workstream context injection; also verify via real `node.run_turn`
    // on an archived workstream whose session remained open (`closeSessions: false`).
    expect(hub.buildActiveWorkstreamContext(hub.orchestrator.getSession(rolledCoordId)!)).toBe("");
    const wsArchivedKeepOpenRes = await apiJson<{ workstream: { id: string } }>("/api/v1/workstreams", {
      method: "POST",
      body: JSON.stringify({
        title: "Archived Keep-Open Context Check",
        coordinatorBotId: coordinatorBot.id,
        briefMd: "ARCHIVED_KEEP_OPEN_BLEED_GUARD_MARKER",
      }),
    });
    expect(wsArchivedKeepOpenRes.status).toBe(201);
    const wsArchivedKeepOpenId = wsArchivedKeepOpenRes.body.workstream.id;
    const archivedOpenSessRes = await apiJson<{ session: { id: string } }>(
      `/api/v1/workstreams/${wsArchivedKeepOpenId}/sessions`,
      {
        method: "POST",
        body: JSON.stringify({ botId: coordinatorBot.id, stageTag: "verify-archived" }),
      },
    );
    expect(archivedOpenSessRes.status).toBe(201);
    const archivedOpenSess = archivedOpenSessRes.body.session;
    const archiveKeepOpenRes = await apiJson<{ workstream: { status: string } }>(
      `/api/v1/workstreams/${wsArchivedKeepOpenId}/archive`,
      {
        method: "POST",
        body: JSON.stringify({ closureSummary: "Archived without closing session.", closeSessions: false }),
      },
    );
    expect(archiveKeepOpenRes.status).toBe(200);
    expect(archiveKeepOpenRes.body.workstream.status).toBe("archived");

    // Start a brand-new Workstream + standalone session -> verify ZERO prompt bleed from archived workstreams
    const ws2Res = await apiJson<{ workstream: { id: string } }>("/api/v1/workstreams", {
      method: "POST",
      body: JSON.stringify({
        title: "Next Quarter Telemetry Pipeline",
        coordinatorBotId: coordinatorBot.id,
        briefMd: "Goal: instrument client startup latency histograms.",
      }),
    });
    expect(ws2Res.status).toBe(201);
    const ws2 = ws2Res.body.workstream;

    const ws2SessRes = await apiJson<{ session: { id: string } }>(`/api/v1/workstreams/${ws2.id}/sessions`, {
      method: "POST",
      body: JSON.stringify({ botId: coordinatorBot.id, stageTag: "kickoff", contextMode: "standard" }),
    });
    expect(ws2SessRes.status).toBe(201);
    const ws2Sess = ws2SessRes.body.session;

    const standaloneAfterArchiveRes = await apiJson<{ session: { id: string } }>("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ botId: coordinatorBot.id }),
    });
    expect(standaloneAfterArchiveRes.status).toBe(201);
    const standaloneAfterArchive = standaloneAfterArchiveRes.body.session;

    const [archivedInspect, ws2Inspect, standaloneInspect] = await Promise.all([
      runTurnAndWait(archivedOpenSess.id, "[INSPECT_STATE]"),
      runTurnAndWait(ws2Sess.id, "[INSPECT_STATE]"),
      runTurnAndWait(standaloneAfterArchive.id, "[INSPECT_STATE]"),
    ]);
    const archivedState = JSON.parse(archivedInspect.finalText) as { systemPrompt: string };
    const ws2State = JSON.parse(ws2Inspect.finalText) as { systemPrompt: string };
    const standaloneState = JSON.parse(standaloneInspect.finalText) as { systemPrompt: string };

    expect(archivedState.systemPrompt).not.toContain("## Active Workstream Context");
    expect(archivedState.systemPrompt).not.toContain("ARCHIVED_KEEP_OPEN_BLEED_GUARD_MARKER");
    expect(archivedState.systemPrompt).not.toContain("Cross-Platform Checkout Redesign");

    expect(ws2State.systemPrompt).toContain("## Active Workstream Context");
    expect(ws2State.systemPrompt).toContain("Next Quarter Telemetry Pipeline");
    expect(ws2State.systemPrompt).not.toContain("Cross-Platform Checkout Redesign");
    expect(ws2State.systemPrompt).not.toContain("STANDARD_MODE_ONLY_DETAIL_MARKER");

    expect(standaloneState.systemPrompt).not.toContain("## Active Workstream Context");
    expect(standaloneState.systemPrompt).not.toContain("Cross-Platform Checkout Redesign");

    // Seed a coordinator-only token in ws2 so we can verify `nous_knowledge_search` scope isolation
    await runTurnAndWait(ws2Sess.id, "[PLAIN_REPLY:ONLY_COORD_WS2_TOKEN_774 telemetry kickoff]");

    // Verify exact 0-hit isolation via Hub's signed MCP endpoint BEFORE any ws2 user prompt mentions the ws1 token
    const callSignedMcp = async (sessionId: string, toolName: string, args: Record<string, unknown>) => {
      const token = hub.tools.signSessionToken(sessionId);
      const res = await fetch(`${hubInfo.baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(payload.result.isError).toBe(false);
      return JSON.parse(payload.result.content[0]?.text ?? "{}") as {
        hits: Array<{ sessionId: string; workstreamId?: string; status?: string; closureSummary?: string | null }>;
      };
    };

    // scope: "bot" (coordinator) -> strictly 0 hits for frontend-dev's token
    const exactBotMiss = await callSignedMcp(ws2Sess.id, "nous_knowledge_search", {
      query: "ONLY_FRONTEND_WS1_COLD_TOKEN_883",
      scope: "bot",
    });
    expect(exactBotMiss.hits).toHaveLength(0);

    // scope: "workstream" (defaults to ws2) -> strictly 0 hits for archived ws1's token
    const exactWs2Miss = await callSignedMcp(ws2Sess.id, "nous_knowledge_search", {
      query: "ONLY_FRONTEND_WS1_COLD_TOKEN_883",
      scope: "workstream",
    });
    expect(exactWs2Miss.hits).toHaveLength(0);

    // scope: "workstream" targeting archived ws1 -> finds frontendReviewSess cleanly (two-hop cold retrieval!)
    const exactWs1Hit = await callSignedMcp(ws2Sess.id, "nous_knowledge_search", {
      query: "ONLY_FRONTEND_WS1_COLD_TOKEN_883",
      scope: "workstream",
      workstreamId: ws.id,
    });
    expect(exactWs1Hit.hits.map((h) => h.sessionId)).toEqual([frontendReviewSess.id]);

    // scope: "bot" (coordinator) finds coordinator's own ws2 turn
    const exactBotHit = await callSignedMcp(ws2Sess.id, "nous_knowledge_search", {
      query: "ONLY_COORD_WS2_TOKEN_774",
      scope: "bot",
    });
    expect(exactBotHit.hits.map((h) => h.sessionId)).toEqual([ws2Sess.id]);

    // Also verify Tier-1 Cold History Search (`nous_workstream_search`) + scoped `nous_knowledge_search`
    // end-to-end inside a real ACP turn on ws2Sess
    const coldSearchTurn = await runTurnAndWait(
      ws2Sess.id,
      [
        mcpCallDirective("nous_workstream_search", {
          query: "COLD_ARCHIVE_TOKEN_991",
          status: "archived",
        }),
        mcpCallDirective("nous_knowledge_search", {
          query: "ONLY_FRONTEND_WS1_COLD_TOKEN_883",
          scope: "bot",
        }),
        mcpCallDirective("nous_knowledge_search", {
          query: "ONLY_FRONTEND_WS1_COLD_TOKEN_883",
          scope: "workstream",
          workstreamId: ws.id,
        }),
      ].join("\n"),
    );

    const coldMcp = parseMcpOutputs(coldSearchTurn.finalText);
    expect(coldMcp).toHaveLength(3);
    expect(coldMcp.every((r) => r.status === "OK")).toBe(true);

    // 1) nous_workstream_search finds archived workstream closureSummary
    const wsSearchData = coldMcp[0]?.data as {
      hits: Array<{ workstreamId: string; status: string; closureSummary: string | null }>;
    };
    expect(wsSearchData.hits).toHaveLength(1);
    expect(wsSearchData.hits[0]?.workstreamId).toBe(ws.id);
    expect(wsSearchData.hits[0]?.status).toBe("archived");
    expect(wsSearchData.hits[0]?.closureSummary).toContain("COLD_ARCHIVE_TOKEN_991");

    // 2) nous_knowledge_search(scope: "bot") from coordinator NEVER leaks frontend-dev's session
    const botScopeResult = coldMcp[1]?.data as { hits: Array<{ sessionId: string }> };
    expect(botScopeResult.hits.some((h) => h.sessionId === frontendReviewSess.id)).toBe(false);

    // 3) nous_knowledge_search(scope: "workstream", workstreamId: ws.id) drills into archived ws1 sessions!
    const ws1DrillHit = coldMcp[2]?.data as { hits: Array<{ sessionId: string }> };
    expect(ws1DrillHit.hits.map((h) => h.sessionId)).toEqual([frontendReviewSess.id]);

    // Reopen archived workstream -> restores status, archived sessions, and preserved dirty worktree
    const reopenRes = await apiJson<{
      workstream: { id: string; status: string };
      restoredSessionIds: string[];
    }>(`/api/v1/workstreams/${ws.id}/reopen`, {
      method: "POST",
      body: JSON.stringify({ restoreSessions: true }),
    });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.workstream.status).toBe("active");
    expect(reopenRes.body.restoredSessionIds.length).toBeGreaterThanOrEqual(7);
    expect(hub.orchestrator.getSession(rolledCoordId)?.archived).toBe(false);
    expect(hub.orchestrator.getWorktree(frontendWtId)?.status).toBe("active");
    expect(hub.orchestrator.getWorktree(mobileWtId)?.status).toBe("cleaned");

    // Delete coordinator bot -> cleanly nulls workstreams.coordinatorBotId without FK errors!
    const delBotRes = await apiJson<{ deleted: boolean }>(`/api/v1/bots/${encodeURIComponent(coordinatorBot.id)}`, {
      method: "DELETE",
    });
    expect(delBotRes.status).toBe(200);
    expect(hub.orchestrator.getBot(coordinatorBot.id)).toBeNull();
    expect(hub.orchestrator.getWorkstream(ws.id)?.coordinatorBotId).toBeNull();
    expect(hub.orchestrator.getWorkstream(ws2.id)?.coordinatorBotId).toBeNull();
  }, 120_000);
});
