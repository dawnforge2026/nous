import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { listCheckpoints, runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Phase 1 End-to-End: Hub <-> Outbound Ed25519 NodeAgent <-> ACP + L2 + Git Checkpoint + Reconcile", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps (hub.stop, rmSync) still run
      }
    }
  });

  it("rejects forged Ed25519 handshakes, executes full L2 approval turn + hidden Git Ref checkpoint + remote host.exec + artifact store", async () => {
    const workRoot = join(tmpdir(), `nous-e2e-${Date.now()}`);
    const repoDir = join(workRoot, "repo");
    const keyDir = join(workRoot, "keys");
    mkdirSync(repoDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    // Init real git repo so NodeAgent automatically triggers Hidden Git Ref checkpoint on turn completion
    const gitEnv = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    await runGit(repoDir, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(repoDir, "README.md"), "# E2E Repo\n");
    await runGit(repoDir, ["add", "README.md"], gitEnv);
    await runGit(repoDir, ["commit", "-m", "init"], gitEnv);

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      outboxPollMs: 20,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    // 1. Rogue node with invalid Ed25519 signature MUST be rejected with close code 4003
    const rogueCloseCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(hubInfo.wsNodeUrl);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { method?: string };
        if (msg.method === "node.challenge") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "bad-reg",
              method: "node.register",
              params: {
                nodeId: "rogue-node",
                name: "Rogue",
                platform: "linux",
                arch: "x64",
                publicKey: "not-a-valid-key",
                capabilities: {},
                allowedRoots: [],
                activeRuns: [],
                challengeSignature: "forged",
              },
            }),
          );
        }
      });
      ws.on("close", (code) => resolve(code));
    });
    expect(rogueCloseCode).toBe(4003);

    // 2. Legitimate NodeAgent connects outbound WS with real Ed25519 keypair
    const tsxCli = require.resolve("tsx/cli");
    const agent = new NodeAgent({
      nodeId: "node-e2e-1",
      name: "E2E Node",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [repoDir],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
        },
      ],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };

    // Verify node is online via Hub HTTP API
    const nodesRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes`, { headers: authHeaders })
    ).json()) as {
      nodes: Array<{ id: string; status: string }>;
    };
    expect(nodesRes.nodes.find((n) => n.id === "node-e2e-1")?.status).toBe("online");

    // 3. Create Bot + Session
    const botRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          name: "e2e-bot",
          defaultNodeId: "node-e2e-1",
          defaultProvider: "mock-acp",
          defaultModel: "mock-v1",
          permissionMode: "ask",
          homeDir: join(workRoot, "bot-home"),
        }),
      })
    ).json()) as { bot: { id: string } };

    const sessRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ botId: botRes.bot.id, worktreeId: "wt-e2e-1" }),
      })
    ).json()) as { session: { id: string } };
    const sessionId = sessRes.session.id;

    // 4. Submit idempotent turn (modify repo file too so checkpoint captures a real tree)
    writeFileSync(join(repoDir, "feature.ts"), "export const ok = true;\n");
    const submit1 = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "e2e-turn-1",
          "x-caller-id": "e2e-test",
          ...authHeaders,
        },
        body: JSON.stringify({
          userPrompt: "Push feature branch 飞书审批验证",
          cwd: repoDir,
          useSandbox: false,
        }),
      })
    ).json()) as { deduplicated: boolean; runId: string };
    expect(submit1.deduplicated).toBe(false);

    // Duplicate idempotency key returns deduplicated=true
    const submitDup = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "e2e-turn-1",
          "x-caller-id": "e2e-test",
          ...authHeaders,
        },
        body: JSON.stringify({
          userPrompt: "Push feature branch 飞书审批验证",
          cwd: repoDir,
          useSandbox: false,
        }),
      })
    ).json()) as { deduplicated: boolean; runId: string };
    expect(submitDup.deduplicated).toBe(true);
    expect(submitDup.runId).toBe(submit1.runId);

    // 5. Wait for Hub to receive synchronous L2 approval_req from NodeAgent
    const approvalReq = await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sessionId);
      const found = evts.find((e) => e.kind === "approval_req");
      return found ? (found.payload as { approvalId: string }) : null;
    }, 10_000);
    expect(hub.orchestrator.getSession(sessionId)?.status).toBe("awaiting_approval");

    // Approve over Hub REST API -> control lane pushes resolution over WS -> ACP completes -> Checkpoint written!
    const approveHttp = await fetch(`${hubInfo.baseUrl}/api/v1/approvals/${approvalReq.approvalId}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        sessionId,
        decision: "allow_once",
        resolvedBy: "owner-e2e",
      }),
    });
    expect(approveHttp.ok).toBe(true);

    // Wait for both assistant_final AND automatic Hidden Git Ref checkpoint!
    await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sessionId);
      return evts.some((e) => e.kind === "assistant_final") && evts.some((e) => e.kind === "checkpoint");
    }, 10_000);

    expect(hub.orchestrator.getSession(sessionId)?.status).toBe("idle");
    const cps = await listCheckpoints(repoDir, sessionId);
    expect(cps).toHaveLength(1);
    expect(cps[0]?.turnIndex).toBe(1);

    // 6. Bilingual Chinese FTS5 search over HTTP API
    const searchRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/search?q=${encodeURIComponent("飞书审批")}`, {
        headers: authHeaders,
      })
    ).json()) as { hits: Array<{ sessionId: string }> };
    expect(searchRes.hits.some((h) => h.sessionId === sessionId)).toBe(true);

    // 7. Remote non-interactive host.exec RPC
    const execRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-1/exec`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          command: process.execPath,
          args: ["-e", "console.log('REMOTE_EXEC_OK')"],
          cwd: repoDir,
          useSandbox: false,
        }),
      })
    ).json()) as { exitCode: number; stdout: string };
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout.trim()).toBe("REMOTE_EXEC_OK");

    // 8. HTTP Artifact Store upload + signed download + tamper rejection
    const artRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { "content-type": "text/plain", "x-session-id": sessionId, ...authHeaders },
        body: "screenshot-payload-bytes",
      })
    ).json()) as { artifact: { id: string }; downloadUrl: string };

    const dlOk = await fetch(artRes.downloadUrl);
    expect(dlOk.status).toBe(200);
    expect(await dlOk.text()).toBe("screenshot-payload-bytes");

    const dlBad = await fetch(`${hubInfo.baseUrl}/api/v1/artifacts/${artRes.artifact.id}?token=bad`);
    expect(dlBad.status).toBe(401);
  }, 25_000);

  it("reconciles in-flight turns safely across Hub restart without blind replay", async () => {
    const workRoot = join(tmpdir(), `nous-reconcile-${Date.now()}`);
    const dbPath = join(workRoot, "hub.sqlite");
    const keyDir = join(workRoot, "keys");
    mkdirSync(workRoot, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    // Start Hub #1
    const hub1 = new HubServer({ dbPath, port: 0, outboxPollMs: 20 });
    const info1 = await hub1.start();

    const agent = new NodeAgent({
      nodeId: "node-rec",
      hubWsUrl: info1.wsNodeUrl,
      keyDir,
      reconnectBaseDelayMs: 80,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub1.orchestrator.createBot({
      name: "rec-bot",
      defaultNodeId: "node-rec",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: join(workRoot, "bot"),
    });
    const sess = hub1.orchestrator.createSession({ botId: bot.id });
    const turn = hub1.orchestrator.submitTurn({
      callerId: "test",
      requestId: "rec-1",
      sessionId: sess.id,
      userPrompt: "Task running before crash",
      cwd: workRoot,
    });
    // Mark job running/inflight as if node had started it, then vanished before Hub #2 boots
    hub1.orchestrator.claimPendingOutbox("turn", 5);
    hub1.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "text_delta", text: "in progress" },
    });

    // Simulate Hub #1 crash/stop
    await hub1.stop();

    // Restart Hub #2 on the SAME port & SAME SQLite WAL file
    const hub2 = new HubServer({ dbPath, port: info1.port, outboxPollMs: 20 });
    await hub2.start();
    cleanups.push(() => hub2.stop());

    // NodeAgent automatically reconnects with empty activeRuns[] -> Hub #2 MUST reconcile & retire!
    await waitFor(() => hub2.isNodeConnected("node-rec"), 8_000);
    await waitFor(
      () => hub2.orchestrator.getSession(sess.id)?.status === "interrupted_unknown",
      5_000,
    );

    expect(hub2.orchestrator.getSession(sess.id)?.status).toBe("interrupted_unknown");
    expect(hub2.orchestrator.claimPendingOutbox("turn", 10)).toHaveLength(0);
  }, 20_000);
});
