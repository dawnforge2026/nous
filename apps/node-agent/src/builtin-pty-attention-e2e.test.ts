import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import type { HerdrPtyRuntime, HerdrTerminalInfo } from "@nous/node-runtimes";
import { NodeAgent } from "./index.js";

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (v: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 35));
    last = await fn();
  }
  return last;
}

describe("P1 E2E: Built-in PTY Attention Detection (Works without herdr-core & merges with herdr-core)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleanup
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  it("surfaces OSC 7501 waiting_input and non-zero exit from built-in PTYs into Needs You inbox without herdr-core, supports reply & clear on resume/close", async () => {
    const workDir = makeTempDir("nous-builtin-pty-e2e");
    const keyDir = join(workDir, "keys");
    const apiToken = "builtin-pty-attention-secret-token";

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(workDir, "hub.sqlite"),
      artifactDir: join(workDir, "artifacts"),
      knowledgeDir: join(workDir, "knowledge"),
      apiToken,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    const agent = new NodeAgent({
      nodeId: "node-builtin-pty-1",
      name: "No-Herdr Machine",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir,
      allowedRoots: [workDir],
      herdrStatusWatcherOptions: { enabled: false },
      interactivePtyOptions: { promptIdleTimeoutMs: 0 },
    });
    // Explicitly ensure no herdr runtime is attached on this machine
    (agent as unknown as { pty: HerdrPtyRuntime | null }).pty = null;
    await agent.start();
    cleanups.push(() => agent.stop());

    // 1. Launch built-in PTY emitting OSC 7501 waiting_input and waiting for owner reply
    const waitScript = [
      'process.stdout.write("\\x1b]7501;state=waiting_input;agent=codex;turn=1\\x07Approve release build? [y/N]\\n");',
      'process.stdin.resume();',
      'process.stdin.once("data", (d) => {',
      '  process.stdout.write("RESUMED:" + d.toString().trim() + "\\n");',
      '  setTimeout(() => process.exit(0), 50);',
      '});',
    ].join(" ");

    const runResp = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-builtin-pty-1/pty/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "release-shell",
        cwd: workDir,
        command: [process.execPath, "-e", waitScript],
        mode: "interactive",
      }),
    });
    expect(runResp.status).toBe(201);

    // Wait for built-in PTY attention item to surface in /api/v1/inbox
    const inbox1 = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: Array<{
            id: string;
            terminalAddress: string;
            terminalName?: string | null;
            agentKind?: string | null;
            state: string;
            snippet?: string | null;
            status: string;
          }>;
          totalCount: number;
        },
      (d) => d.pendingTerminalAttention.some((item) => item.terminalAddress === "builtin://release-shell"),
    );

    const attn = inbox1.pendingTerminalAttention.find(
      (item) => item.terminalAddress === "builtin://release-shell",
    )!;
    expect(attn).toMatchObject({
      terminalAddress: "builtin://release-shell",
      terminalName: "release-shell",
      agentKind: "codex",
      state: "waiting_input",
      status: "open",
    });
    expect(attn.snippet).toContain("Approve release build? [y/N]");

    // Reply via Needs You terminal-attention API -> writes to builtin://release-shell & clears inbox!
    const replyResp = await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention/${attn.id}/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "yes", appendNewline: true }),
    });
    expect(replyResp.status).toBe(200);

    const inboxCleared = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: unknown[];
          totalCount: number;
        },
      (d) => d.pendingTerminalAttention.length === 0,
    );
    expect(inboxCleared.totalCount).toBe(0);

    // Verify PTY actually received the reply text
    const readResp = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-builtin-pty-1/pty/release-shell/read`,
      { headers: authHeaders },
    );
    expect(readResp.status).toBe(200);
    const readData = (await readResp.json()) as { output: string };
    expect(readData.output).toContain("RESUMED:yes");

    // 2. Launch built-in PTY that fails with non-zero exit code -> surfaces as errored, clears when killed/closed
    const failResp = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-builtin-pty-1/pty/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "failing-build",
        cwd: workDir,
        command: [process.execPath, "-e", 'console.error("Build failed: missing artifact"); process.exit(2);'],
        mode: "interactive",
      }),
    });
    expect(failResp.status).toBe(201);

    const inboxErr = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: Array<{
            id: string;
            terminalAddress: string;
            state: string;
            snippet?: string | null;
          }>;
        },
      (d) => d.pendingTerminalAttention.some((item) => item.terminalAddress === "builtin://failing-build"),
    );

    const errItem = inboxErr.pendingTerminalAttention.find(
      (item) => item.terminalAddress === "builtin://failing-build",
    )!;
    expect(errItem.state).toBe("errored");
    expect(errItem.snippet).toContain("Build failed: missing artifact");

    // Kill/close the failed PTY -> automatically clears Needs You inbox
    const killResp = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-builtin-pty-1/pty/failing-build`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(killResp.status).toBe(200);

    const inboxAfterKill = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: unknown[];
        },
      (d) => d.pendingTerminalAttention.length === 0,
    );
    expect(inboxAfterKill.pendingTerminalAttention).toHaveLength(0);
  }, 20_000);

  it("merges built-in PTY status entries alongside herdr-core full snapshots without wiping either source", async () => {
    const workDir = makeTempDir("nous-builtin-herdr-merge");
    const keyDir = join(workDir, "keys");
    const apiToken = "merge-pty-attention-secret-token";

    const mockHerdrTerminals: HerdrTerminalInfo[] = [
      {
        address: "main/0",
        name: "herdr-claude",
        agent: "claude",
        state: "waiting_input",
        turn: 1,
        cwd: workDir,
      },
    ];
    const mockHerdr = {
      list: vi.fn(async () => mockHerdrTerminals),
      read: vi.fn(async () => "Herdr waiting for confirmation [y/N]"),
      send: vi.fn(async () => undefined),
      runBackground: vi.fn(),
      kill: vi.fn(async () => undefined),
      version: vi.fn(async () => "herdr-core 0.1.23"),
      restartServer: vi.fn(async () => "ok"),
      stopServer: vi.fn(async () => undefined),
    } as unknown as HerdrPtyRuntime;

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(workDir, "hub.sqlite"),
      artifactDir: join(workDir, "artifacts"),
      knowledgeDir: join(workDir, "knowledge"),
      apiToken,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    const agent = new NodeAgent({
      nodeId: "node-merged-pty-1",
      name: "Hybrid Node",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir,
      allowedRoots: [workDir],
      herdrRuntime: mockHerdr,
      herdrStatusWatcherOptions: {
        activePollMs: 60_000,
        idlePollMs: 60_000,
        heartbeatSyncMs: 0,
      },
      interactivePtyOptions: { promptIdleTimeoutMs: 0 },
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    // Start a built-in PTY emitting OSC 7501 waiting_input
    const runResp = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-merged-pty-1/pty/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "local-shell",
        cwd: workDir,
        command: [
          process.execPath,
          "-e",
          'process.stdout.write("\\x1b]7501;waiting_input\\x07Need input\\n"); process.stdin.resume();',
        ],
        mode: "interactive",
      }),
    });
    expect(runResp.status).toBe(201);

    // Wait for BOTH herdr and built-in items to be open
    const bothOpen = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: Array<{ terminalAddress: string; state: string }>;
        },
      (d) => d.pendingTerminalAttention.length === 2,
    );
    expect(bothOpen.pendingTerminalAttention.map((i) => i.terminalAddress).sort()).toEqual([
      "builtin://local-shell",
      "main/0",
    ]);

    // Trigger a full authoritative herdr poll -> MUST preserve builtin://local-shell!
    await agent.pollTerminalStatusNow({ forceFull: true });
    await new Promise((r) => setTimeout(r, 80));

    const stillBothOpen = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })
    ).json()) as { pendingTerminalAttention: Array<{ terminalAddress: string }> };
    expect(stillBothOpen.pendingTerminalAttention.map((i) => i.terminalAddress).sort()).toEqual([
      "builtin://local-shell",
      "main/0",
    ]);
  }, 20_000);
});
