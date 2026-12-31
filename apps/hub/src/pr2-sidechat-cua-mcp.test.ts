import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  inspectNodeUpgradeTransport,
  isPrivateLanRemoteAddress,
} from "./desktop-cua-helpers.js";
import { HubServer } from "./hub-server.js";

describe("PR 2 Hub Guarantees: WORKTREE_IN_USE, SIDECHAT_DELEGATION_NOT_SUPPORTED, Private-LAN CUA Transport & MCP Unfreeze", () => {
  const hubs: HubServer[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.stop();
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  async function startHub() {
    const dir = mkdtempSync(join(tmpdir(), "nous-pr2-hub-"));
    dirs.push(dir);
    const hub = new HubServer({
      dbPath: join(dir, "core.db"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "test-pr2-token",
      port: 0,
      host: "127.0.0.1",
    });
    hubs.push(hub);
    const info = await hub.start();
    hub.orchestrator.upsertNode({
      id: "node-pr2",
      name: "PR2 Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-pr2",
      name: "MainBot",
      defaultNodeId: "node-pr2",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionMode: "full_access",
      homeDir: dir,
    });
    return { dir, hub, baseUrl: info.baseUrl, bot };
  }

  it("P0 #3: rejects WORKTREE_IN_USE when removing a worktree bound to an active parent session (MCP & REST)", async () => {
    const { dir, hub, baseUrl, bot } = await startHub();
    const wtPath = join(dir, "wt-active");
    const parent = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Active Parent",
      worktreePath: wtPath,
      permissionMode: "full_access",
    });
    const side = hub.orchestrator.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "Clean up worktrees",
    });

    // Put parent into active `running` turn
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-parent-running",
      sessionId: parent.id,
      userPrompt: "Long coding turn",
      cwd: wtPath,
    });
    expect(hub.orchestrator.getSession(parent.id)?.status).toBe("running");

    // 1. Full-access SideChat attempting nous_worktree_remove on parent's active worktree -> WORKTREE_IN_USE!
    const mcpRes = await hub.tools.invokeTool(side.id, "nous_worktree_remove", {
      repoPath: join(dir, "repo"),
      worktreePath: wtPath,
    });
    expect(mcpRes.ok).toBe(false);
    expect(mcpRes.error).toContain("WORKTREE_IN_USE");
    expect(mcpRes.error).toContain(parent.id);

    // 2. REST DELETE /api/v1/nodes/:nodeId/worktrees on the same active worktree -> 409 WORKTREE_IN_USE!
    const restRes = await fetch(`${baseUrl}/api/v1/nodes/node-pr2/worktrees`, {
      method: "DELETE",
      headers: {
        authorization: "Bearer test-pr2-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repoPath: join(dir, "repo"),
        worktreePath: wtPath,
      }),
    });
    expect(restRes.status).toBe(409);
    const restJson = (await restRes.json()) as { error: string; message: string };
    expect(restJson.error).toBe("WORKTREE_IN_USE");
    expect(restJson.message).toContain(parent.id);
  });

  it("P0 #4: rejects nous_bot_delegate and nous_bot_delegate_batch from SideChat sessions with SIDECHAT_DELEGATION_NOT_SUPPORTED", async () => {
    const { hub, bot } = await startHub();
    const workerBot = hub.orchestrator.createBot({
      id: "bot-worker",
      name: "WorkerBot",
      defaultNodeId: "node-pr2",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionMode: "full_access",
      homeDir: bot.homeDir,
    });
    const parent = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Parent",
      permissionMode: "full_access",
    });
    const side = hub.orchestrator.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "Delegate work",
    });

    const single = await hub.tools.invokeTool(side.id, "nous_bot_delegate", {
      targetBot: workerBot.id,
      prompt: "Do sub-task",
    });
    expect(single.ok).toBe(false);
    expect(single.error).toContain("SIDECHAT_DELEGATION_NOT_SUPPORTED");

    const batch = await hub.tools.invokeTool(side.id, "nous_bot_delegate_batch", {
      tasks: [{ targetBot: workerBot.id, prompt: "Sub-task 1" }],
    });
    expect(batch.ok).toBe(false);
    expect(batch.error).toContain("SIDECHAT_DELEGATION_NOT_SUPPORTED");
  });

  it("Private-LAN CUA transport allows direct-socket RFC1918/Tailscale/ULA/link-local and rejects spoofed X-Forwarded-For from public IPs", () => {
    // Positive private LAN direct-socket addresses
    for (const addr of [
      "10.0.1.25",
      "172.16.0.10",
      "172.31.255.1",
      "192.168.1.42",
      "100.64.0.12",
      "100.127.255.254",
      "::ffff:192.168.1.42",
      "::ffff:100.100.5.6",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
    ]) {
      expect(isPrivateLanRemoteAddress(addr), `Expected ${addr} to be private LAN`).toBe(true);
      const info = inspectNodeUpgradeTransport({
        socket: { remoteAddress: addr },
        headers: {},
      } as unknown as IncomingMessage);
      expect(info.isPrivateLanTransport).toBe(true);
      expect(info.transportKind).toBe("private_lan");
      // Honest transport reporting: plaintext ws:// over private LAN is NOT TLS (isSecureTransport=false),
      // while node-bridge allows private_lan CUA RPCs with a plaintext warning and blocks public_cleartext!
      expect(info.isSecureTransport).toBe(false);
    }

    // Public IPs are NOT private LAN
    for (const pub of ["203.0.113.55", "8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "2606:4700::1"]) {
      expect(isPrivateLanRemoteAddress(pub), `Expected ${pub} to NOT be private LAN`).toBe(false);
    }

    // CRITICAL SECURITY TEST: Spoofed X-Forwarded-For from a non-loopback public socket MUST NOT bypass transport guard!
    const spoofedLoopbackXff = inspectNodeUpgradeTransport({
      socket: { remoteAddress: "203.0.113.55" },
      headers: {
        "x-forwarded-for": "127.0.0.1",
        "x-forwarded-proto": "https",
      },
    } as unknown as IncomingMessage);
    expect(spoofedLoopbackXff.isPrivateLanTransport).toBe(false);
    expect(spoofedLoopbackXff.transportKind).toBe("public_cleartext");
    expect(spoofedLoopbackXff.isSecureTransport).toBe(false);
    expect(spoofedLoopbackXff.remoteAddress).toBe("203.0.113.55");

    const spoofedLanXff = inspectNodeUpgradeTransport({
      socket: { remoteAddress: "203.0.113.55" },
      headers: {
        "x-forwarded-for": "192.168.1.10",
      },
    } as unknown as IncomingMessage);
    expect(spoofedLanXff.isPrivateLanTransport).toBe(false);
    expect(spoofedLanXff.isSecureTransport).toBe(false);

    // Loopback TLS-terminating reverse proxy with X-Forwarded-Proto: https IS trusted
    const loopbackTlsProxy = inspectNodeUpgradeTransport({
      socket: { remoteAddress: "127.0.0.1" },
      headers: {
        "x-forwarded-for": "203.0.113.55",
        "x-forwarded-proto": "https",
      },
    } as unknown as IncomingMessage);
    expect(loopbackTlsProxy.transportKind).toBe("tls");
    expect(loopbackTlsProxy.isSecureTransport).toBe(true);
  });

  it("MCP stateless HTTP POST contract keeps GET /mcp/v1/sessions/:id = 405 and listChanged = false", async () => {
    const { hub, baseUrl, bot } = await startHub();
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const mcpToken = hub.tools.signSessionToken(sess.id);
    const mcpUrl = `${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sess.id)}`;

    const getRes = await fetch(mcpUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${mcpToken}` },
    });
    expect(getRes.status).toBe(405);

    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result?: { capabilities?: { tools?: { listChanged?: boolean } } };
    };
    expect(initJson.result?.capabilities?.tools?.listChanged).toBe(false);
  });
});
