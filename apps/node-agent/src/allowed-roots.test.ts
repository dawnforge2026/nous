import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { buildAgyAcpLaunchConfig } from "@nous/provider-acp";
import { assertPathWithinAllowedRoots } from "./allowed-roots.js";
import { loadOrCreateNodeIdentity, signNodeChallenge } from "./identity.js";
import { buildTurnSandboxSpec, NodeAgent } from "./node-agent.js";

describe("PR #13 NodeAgent security hardening: allowedRoots (P0-5) & non-loopback pairing auth (P0-6)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps still run
      }
    }
  });

  it("P0-5: enforces allowedRoots against sibling prefixes, traversal, symlinks, non-existent targets, and Windows cross-drive paths", () => {
    const base = join(tmpdir(), `nous-pr13-roots-${Date.now()}`);
    const allowed = join(base, "work");
    const child = join(allowed, "repo-a");
    const siblingEvil = join(base, "work-evil");
    const outside = join(base, "outside-secret");
    mkdirSync(child, { recursive: true });
    mkdirSync(siblingEvil, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "key.txt"), "secret", "utf-8");
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    // Valid existing subdir and non-existent worktree subdir are allowed
    expect(() => assertPathWithinAllowedRoots(allowed, [allowed])).not.toThrow();
    expect(() => assertPathWithinAllowedRoots(child, [allowed])).not.toThrow();
    expect(() =>
      assertPathWithinAllowedRoots(join(allowed, "worktrees", "wt-new-branch"), [allowed]),
    ).not.toThrow();

    // Outside directory, sibling prefix (`/work-evil`), and `..` traversal are rejected
    expect(() => assertPathWithinAllowedRoots(outside, [allowed])).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
    expect(() => assertPathWithinAllowedRoots(siblingEvil, [allowed])).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
    expect(() =>
      assertPathWithinAllowedRoots(join(allowed, "..", "outside-secret"), [allowed]),
    ).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    // Real symlink escape (both direct link and non-existent child inside symlinked dir)
    if (process.platform !== "win32") {
      const linkPath = join(allowed, "escape-link");
      symlinkSync(outside, linkPath, "dir");
      expect(() => assertPathWithinAllowedRoots(linkPath, [allowed])).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
      expect(() =>
        assertPathWithinAllowedRoots(join(linkPath, "nested-new-wt"), [allowed]),
      ).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
    }

    // Simulated Windows paths: case-insensitive match allowed, cross-drive rejected
    const winOpts = {
      platform: "win32" as const,
      exists: () => false,
      realpath: (p: string) => p,
    };
    expect(() =>
      assertPathWithinAllowedRoots("c:\\Work\\repos\\app", ["C:\\work"], winOpts),
    ).not.toThrow();
    expect(() =>
      assertPathWithinAllowedRoots("D:\\Work\\repos\\app", ["C:\\work"], winOpts),
    ).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
    expect(() =>
      assertPathWithinAllowedRoots("C:\\Work-Evil\\app", ["C:\\work"], winOpts),
    ).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
  });

  it("P0-5 live RPC: NodeAgent rejects out-of-root session.run_turn, host.exec, worktree.create, and pty.run", async () => {
    const base = join(tmpdir(), `nous-pr13-rpc-roots-${Date.now()}`);
    const allowed = join(base, "allowed");
    const forbidden = join(base, "forbidden");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(forbidden, { recursive: true });
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      dbPath: ":memory:",
      artifactDir: join(base, "artifacts"),
      knowledgeDir: join(base, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-jailed",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(base, "keys"),
      allowedRoots: [allowed],
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    await expect(
      hub.callNodeRpc("node-jailed", "host.exec", {
        execId: "ex-1",
        command: process.execPath,
        args: ["-v"],
        cwd: forbidden,
        useSandbox: false,
      }),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    await expect(
      hub.callNodeRpc("node-jailed", "worktree.create", {
        repoPath: allowed,
        worktreePath: join(forbidden, "wt-escape"),
        branch: "test-branch",
      }),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    await expect(
      hub.callNodeRpc("node-jailed", "pty.run", {
        name: "escape-term",
        cwd: forbidden,
        command: ["echo", "hi"],
      }),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    await expect(
      hub.callNodeRpc("node-jailed", "session.run_turn", {
        runId: "run-bad-cwd",
        sessionId: "sess-1",
        generation: 1,
        provider: "mock-acp",
        model: "mock-v1",
        cwd: forbidden,
        userPrompt: "hi",
        useSandbox: false,
      }),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    // Legitimate host.exec inside allowedRoots succeeds
    const okRes = (await hub.callNodeRpc("node-jailed", "host.exec", {
      execId: "ex-ok",
      command: process.execPath,
      args: ["-e", "console.log('jailed-ok')"],
      cwd: allowed,
      useSandbox: false,
    })) as { exitCode: number; stdout: string };
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout.trim()).toBe("jailed-ok");
  }, 15_000);

  it("P0-6: non-loopback Hub rejects unknown nodes without enrollToken (4003), allows minted enrollToken onboarding, permits pure-Ed25519 reconnect, and blocks nodeId hijacking", async () => {
    const base = join(tmpdir(), `nous-pr13-p06-${Date.now()}`);
    mkdirSync(base, { recursive: true });
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "0.0.0.0",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(base, "artifacts"),
      knowledgeDir: join(base, "knowledge"),
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    // 1. Unknown node WITHOUT enrollToken MUST be rejected with 4003
    const unauthAgent = new NodeAgent({
      nodeId: "node-lan-1",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(base, "keys-1"),
    });
    cleanups.push(() => unauthAgent.stop());
    await expect(unauthAgent.start(4000)).rejects.toThrow(/4003/);
    await unauthAgent.stop();
    expect(hub.orchestrator.getNode("node-lan-1")).toBeNull();

    // 2. Mint a single-use enroll token via authenticated REST API
    const mintRes = await fetch(`http://127.0.0.1:${info.port}/api/v1/nodes/enroll-token`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlSeconds: 300, maxUses: 1 }),
    });
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as { token: string; expiresAt: number; maxUses: number };
    expect(minted.token).toMatch(/^nous_enroll_[a-f0-9]{48}$/);

    // 3. Same node connects WITH minted enrollToken -> succeeds and persists Ed25519 public key
    const enrolledAgent = new NodeAgent({
      nodeId: "node-lan-1",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(base, "keys-1"),
      enrollToken: minted.token,
    });
    await enrolledAgent.start(5000);
    expect(hub.isNodeConnected("node-lan-1")).toBe(true);
    await enrolledAgent.stop();

    // 4. Reconnect with SAME keyDir and NO enrollToken -> succeeds purely via Ed25519 challenge!
    const reconnectingAgent = new NodeAgent({
      nodeId: "node-lan-1",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(base, "keys-1"),
    });
    cleanups.push(() => reconnectingAgent.stop());
    await reconnectingAgent.start(5000);
    expect(hub.isNodeConnected("node-lan-1")).toBe(true);

    // 5. Rogue node with DIFFERENT keypair trying to hijack `node-lan-1` (even with Hub apiToken!) MUST be rejected with 4003
    const rogueIdentity = loadOrCreateNodeIdentity("node-lan-1", join(base, "keys-rogue"));
    const rogueCloseCode = await new Promise<number>((resolveCode) => {
      const ws = new WebSocket(info.localWsNodeUrl, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as { method?: string; params?: { nonce?: string } };
        if (msg.method === "node.challenge" && msg.params?.nonce) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "hijack-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-lan-1",
                name: "hijacker",
                platform: "linux",
                arch: "x64",
                publicKey: rogueIdentity.publicKeyPem,
                capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
                allowedRoots: [],
                activeRuns: [],
                challengeSignature: signNodeChallenge(msg.params.nonce, rogueIdentity),
                enrollToken: hub.apiToken,
              },
            }),
          );
        }
      });
      ws.once("close", (code) => resolveCode(code));
    });
    expect(rogueCloseCode).toBe(4003);
  }, 15_000);

  it("P0-1: merges cwd, provider sandboxAllowWriteDirs (e.g. agy geminiDir), and node.sandbox allowlists when explicit sandboxing is enabled", () => {
    const base = join(tmpdir(), `nous-pr14-sbx-${Date.now()}`);
    const cwd = join(base, "repo");
    const geminiDir = join(base, "custom-gemini");
    const extraWrite = join(base, "cache-dir");

    const agyCfg = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      geminiDir,
      appDataDir: "work-agy",
    });
    expect(agyCfg.sandboxAllowWriteDirs).toContain(geminiDir);

    const spec = buildTurnSandboxSpec({
      cwd,
      requestedAllowedDomains: ["127.0.0.1"],
      providerAllowWriteDirs: agyCfg.sandboxAllowWriteDirs,
      nodeSandbox: {
        allowedDomains: ["generativelanguage.googleapis.com", "127.0.0.1"],
        allowWriteDirs: [extraWrite, cwd],
      },
    });

    expect(spec.allowWriteDirs).toContain(cwd);
    expect(spec.allowWriteDirs).toContain(geminiDir);
    expect(spec.allowWriteDirs).toContain(extraWrite);
    // Deduplicated
    expect(spec.allowWriteDirs.filter((d) => d === cwd)).toHaveLength(1);
    expect(spec.allowedDomains).toEqual(["127.0.0.1", "generativelanguage.googleapis.com"]);
  });
});
