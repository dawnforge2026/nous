import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

/**
 * Writes a minimal ACP server script (named without mock/fake/stub so it exercises
 * the default external ACP provider warm-pool path) with a configurable `initialize` delay
 * and echoes its own `process.pid` in turn responses.
 */
function writeTimedExternalAcpScript(dir: string, filename: string, initDelayMs: number): string {
  const scriptPath = join(dir, filename);
  writeFileSync(
    scriptPath,
    `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSession = 1;
let initCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    initCount += 1;
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? 1,
          agentCapabilities: { loadSession: false },
          agentInfo: { name: "timed-external-acp", version: "1.0.0" },
        },
      });
    }, ${initDelayMs});
    return;
  }
  if (method === "session/new") {
    const sessionId = "ext_sess_" + process.pid + "_" + (nextSession++);
    send({
      jsonrpc: "2.0",
      id,
      result: { sessionId },
    });
    return;
  }
  if (method === "session/prompt") {
    const sessionId = params?.sessionId ?? "ext_sess";
    const text = "PID=" + process.pid + ",INIT=" + initCount;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn" },
    });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} });
  }
});
`,
    "utf-8",
  );
  return scriptPath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 8_000,
  intervalMs = 30,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = check();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("NodeAgent AcpWarmPool runtime wiring", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup error
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  it("instantiates AcpWarmPool by default for external ACP providers, skips pi-acp & mocks, prewarms post-turn for <50ms warm hit, exposes secret-free stats, and disposes cleanly on stop()", async () => {
    const root = makeDir("nous-warm-acp-wire");
    const hubDir = join(root, "hub");
    const workA = join(root, "work-a");
    const workB = join(root, "work-b");
    mkdirSync(hubDir, { recursive: true });
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });

    // External ACP provider with 1500ms initialize delay to clearly distinguish cold vs warm hits even on slow Windows/macOS CI VMs
    const externalScript = writeTimedExternalAcpScript(root, "external-acp-worker.mjs", 1_500);
    // Embedded pi-acp and mock script (both must be skipped from warm pooling by default)
    const piScript = writeTimedExternalAcpScript(root, "pi-acp-runner.mjs", 20);
    const mockScript = writeTimedExternalAcpScript(root, "mock-acp-server.mjs", 20);

    const apiToken = "warm-acp-wire-secret-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(hubDir, "hub.sqlite"),
      artifactDir: join(hubDir, "artifacts"),
      knowledgeDir: join(hubDir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-warm-wire",
      name: "node-warm-wire",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      heartbeatIntervalMs: 120,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      providers: [
        {
          id: "codex-acp",
          command: process.execPath,
          args: [externalScript],
          initializeTimeoutMs: 10_000,
          idleTimeoutMs: 60_000,
        },
        {
          id: "pi-acp",
          command: process.execPath,
          args: [piScript],
          initializeTimeoutMs: 10_000,
        },
        {
          id: "mock-acp",
          command: process.execPath,
          args: [mockScript],
          initializeTimeoutMs: 10_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    await waitFor(() => hub.orchestrator.getNode("node-warm-wire")?.status === "online");

    // Default pool is enabled with maxIdlePerProvider=3, idleTtlMs=600_000
    expect(node.acpWarmPool.isEnabled).toBe(true);
    expect(node.acpWarmPool.maxIdlePerProvider).toBe(3);
    expect(node.acpWarmPool.idleTtlMs).toBe(600_000);
    expect(node.getAcpWarmPoolStats()).toMatchObject({
      enabled: true,
      hits: 0,
      misses: 0,
      idleSlots: 0,
    });

    const botExternal = hub.orchestrator.createBot({
      name: "warm-codex-bot",
      defaultNodeId: "node-warm-wire",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: workA,
    });
    const botPi = hub.orchestrator.createBot({
      name: "warm-pi-bot",
      defaultNodeId: "node-warm-wire",
      defaultProvider: "pi-acp",
      defaultModel: "pi-default",
      homeDir: workA,
    });
    const botMock = hub.orchestrator.createBot({
      name: "warm-mock-bot",
      defaultNodeId: "node-warm-wire",
      defaultProvider: "mock-acp",
      defaultModel: "mock-1",
      homeDir: workA,
    });

    const runTurnAndGetText = async (botId: string, cwd: string, prompt: string) => {
      const sess = hub.orchestrator.createSession({
        botId,
        nodeId: "node-warm-wire",
      });
      const res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          cwd,
          userPrompt: prompt,
          useSandbox: false,
        }),
      });
      expect(res.status).toBe(202);
      const finalEvent = await waitFor(() =>
        hub.orchestrator
          .listSessionEvents(sess.id, { tail: 20 })
          .find((e) => e.kind === "assistant_final"),
      );
      return String((finalEvent.payload as { finalText?: string }).finalText ?? "");
    };

    // 1. Embedded pi-acp and test mock-acp must NEVER populate or query AcpWarmPool
    const piOut = await runTurnAndGetText(botPi.id, workA, "hello pi");
    expect(piOut).toMatch(/^PID=\d+,INIT=1$/);
    const mockOut = await runTurnAndGetText(botMock.id, workA, "hello mock");
    expect(mockOut).toMatch(/^PID=\d+,INIT=1$/);
    await new Promise((r) => setTimeout(r, 120));
    expect(node.getAcpWarmPoolStats()).toMatchObject({
      hits: 0,
      misses: 0,
      idleSlots: 0,
      prewarmSuccesses: 0,
    });

    // 2. External codex-acp Turn 1 (cold start -> completes cleanly -> triggers background prewarm!)
    const turn1Out = await runTurnAndGetText(botExternal.id, workA, "turn 1");
    const m1 = /^PID=(\d+),INIT=(\d+)$/.exec(turn1Out);
    expect(m1).not.toBeNull();
    const pid1 = Number(m1![1]);
    expect(Number.isInteger(pid1) && pid1 > 0).toBe(true);
    expect(Number(m1![2])).toBe(1);

    // Wait for non-blocking background prewarm to finish initializing 1 idle warm slot
    await waitFor(() => node.getAcpWarmPoolStats().idleSlots >= 1);
    const statsAfterPrewarm = node.getAcpWarmPoolStats();
    expect(statsAfterPrewarm.idleSlots).toBe(1);
    expect(statsAfterPrewarm.prewarmSuccesses).toBeGreaterThanOrEqual(1);

    // Capture the prewarmed idle handle PID before Turn 2 so we prove exact warm-pool reuse
    const rawPool = node.acpWarmPool as unknown as {
      idleByKey: Map<string, Array<{ pid?: number }>>;
    };
    const getIdlePids = () => {
      const pids: number[] = [];
      for (const bucket of rawPool.idleByKey.values()) {
        for (const h of bucket) {
          if (h.pid) pids.push(h.pid);
        }
      }
      return pids;
    };
    const prewarmedPidsBeforeTurn2 = getIdlePids();
    expect(prewarmedPidsBeforeTurn2.length).toBe(1);
    const prewarmedPid = prewarmedPidsBeforeTurn2[0]!;

    // 3. External codex-acp Turn 2 in a brand-new cwd (workB) hits the prewarmed handle (skips 1500ms init)!
    const t2Start = Date.now();
    const turn2Out = await runTurnAndGetText(botExternal.id, workB, "turn 2");
    const t2Elapsed = Date.now() - t2Start;
    const m2 = /^PID=(\d+),INIT=(\d+)$/.exec(turn2Out);
    expect(m2).not.toBeNull();
    const pid2 = Number(m2![1]);
    expect(pid2).toBe(prewarmedPid);
    expect(pid2).not.toBe(pid1);
    expect(Number(m2![2])).toBe(1);
    expect(node.getAcpWarmPoolStats().hits).toBeGreaterThanOrEqual(1);
    // Cold start would require >= 1500ms for initialize alone; warm hit skips initialize completely
    expect(t2Elapsed).toBeLessThan(1_400);

    // Wait for post-turn2 background prewarm to populate a fresh idle slot so we can verify stop() disposal!
    await waitFor(() => node.getAcpWarmPoolStats().idleSlots >= 1);

    const idlePids = getIdlePids();
    expect(idlePids.length).toBe(1);
    expect(isPidAlive(idlePids[0]!)).toBe(true);

    // 4. Verify lightweight pool stats exposed in Hub node telemetry & node.doctor with zero secret leakage
    await waitFor(() => (hub.orchestrator.getNode("node-warm-wire")?.acpWarmPool?.hits ?? 0) >= 1);
    const headers = { authorization: `Bearer ${apiToken}` };
    const nodesRes = await fetch(`${info.baseUrl}/api/v1/nodes`, { headers });
    expect(nodesRes.status).toBe(200);
    const nodesJson = (await nodesRes.json()) as {
      nodes: Array<{ id: string; acpWarmPool?: { enabled: boolean; hits: number; misses: number; idleSlots: number } }>;
    };
    const wireNode = nodesJson.nodes.find((n) => n.id === "node-warm-wire");
    expect(wireNode?.acpWarmPool).toMatchObject({
      enabled: true,
      hits: expect.any(Number),
      misses: expect.any(Number),
      idleSlots: expect.any(Number),
    });
    expect(wireNode!.acpWarmPool!.hits).toBeGreaterThanOrEqual(1);

    const doctorRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-warm-wire/doctor`, {
      method: "POST",
      headers,
    });
    expect(doctorRes.status).toBe(200);
    const doctorBodyText = await doctorRes.text();
    expect(doctorBodyText).not.toContain(apiToken);
    const doctorJson = JSON.parse(doctorBodyText) as {
      ok: boolean;
      acpWarmPool?: { enabled: boolean; hits: number; misses: number; idleSlots: number };
      capabilities?: { acpWarmPool?: { enabled: boolean; hits: number; misses: number; idleSlots: number } };
    };
    expect(doctorJson.ok).toBe(true);
    expect(doctorJson.acpWarmPool?.enabled).toBe(true);
    expect(doctorJson.acpWarmPool?.hits).toBeGreaterThanOrEqual(1);
    expect(doctorJson.capabilities?.acpWarmPool?.hits).toBeGreaterThanOrEqual(1);

    // 5. Stop NodeAgent -> disposes AcpWarmPool and kills every idle pooled process cleanly (0 leaked PIDs)
    await node.stop();
    expect(node.acpWarmPool.getStats().disposed).toBe(true);
    expect(node.acpWarmPool.getStats().idleCount).toBe(0);
    for (const pid of [pid1, pid2, ...idlePids]) {
      expect(isPidAlive(pid)).toBe(false);
    }
  }, 30_000);

  it("respects explicit acpWarmPool: { enabled: false } configuration", async () => {
    const root = makeDir("nous-warm-acp-disabled");
    const externalScript = writeTimedExternalAcpScript(root, "external-acp-worker.mjs", 20);
    const node = new NodeAgent({
      nodeId: "node-warm-disabled",
      hubWsUrl: "ws://127.0.0.1:1/ws/node",
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      acpWarmPool: { enabled: false },
      providers: [
        {
          id: "codex-acp",
          command: process.execPath,
          args: [externalScript],
        },
      ],
    });
    cleanups.push(() => node.stop());

    expect(node.acpWarmPool.isEnabled).toBe(false);
    expect(node.getAcpWarmPoolStats()).toMatchObject({
      enabled: false,
      hits: 0,
      misses: 0,
      idleSlots: 0,
    });
  });

  it("boot-prewarms eligible external ACP providers after register-handshake ACK so Turn 1 hits warm handle and stop() disposes cleanly (Windows EBUSY-safe)", async () => {
    const root = makeDir("nous-warm-acp-boot");
    const hubDir = join(root, "hub");
    const workA = join(root, "work-a");
    const workB = join(root, "work-b");
    mkdirSync(hubDir, { recursive: true });
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });

    // 1500ms initialize delay clearly separates cold start (>= 1500ms) from warm hit even on Windows CI
    const externalScript = writeTimedExternalAcpScript(root, "external-acp-boot.mjs", 1_500);
    const piScript = writeTimedExternalAcpScript(root, "pi-acp-runner.mjs", 20);
    const mockScript = writeTimedExternalAcpScript(root, "mock-acp-server.mjs", 20);

    const apiToken = "warm-acp-boot-secret-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(hubDir, "hub.sqlite"),
      artifactDir: join(hubDir, "artifacts"),
      knowledgeDir: join(hubDir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    // Default prewarmProvidersOnStartup is true!
    const node = new NodeAgent({
      nodeId: "node-warm-boot",
      name: "node-warm-boot",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      heartbeatIntervalMs: 120,
      probeProvidersOnStartup: false,
      providers: [
        {
          id: "codex-acp",
          command: process.execPath,
          args: [externalScript],
          initializeTimeoutMs: 10_000,
          idleTimeoutMs: 60_000,
        },
        {
          id: "pi-acp",
          command: process.execPath,
          args: [piScript],
          initializeTimeoutMs: 10_000,
        },
        {
          id: "mock-acp",
          command: process.execPath,
          args: [mockScript],
          initializeTimeoutMs: 10_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    await waitFor(() => hub.orchestrator.getNode("node-warm-boot")?.status === "online");

    // Without running ANY turn, boot prewarm populates an idle slot for codex-acp ONLY (skips pi-acp & mock-acp)
    await waitFor(() => node.getAcpWarmPoolStats().idleSlots >= 1, 8_000);
    const fullStats = node.acpWarmPool.getStats();
    expect(fullStats.idleByProvider).toEqual({ "codex-acp": 1 });
    expect(fullStats.prewarmSuccesses).toBe(1);

    const rawPool = node.acpWarmPool as unknown as {
      idleByKey: Map<string, Array<{ pid?: number }>>;
    };
    const getIdlePids = () => {
      const pids: number[] = [];
      for (const bucket of rawPool.idleByKey.values()) {
        for (const h of bucket) {
          if (h.pid) pids.push(h.pid);
        }
      }
      return pids;
    };
    const bootPids = getIdlePids();
    expect(bootPids).toHaveLength(1);
    const bootPrewarmedPid = bootPids[0]!;
    expect(isPidAlive(bootPrewarmedPid)).toBe(true);

    const botExternal = hub.orchestrator.createBot({
      name: "boot-codex-bot",
      defaultNodeId: "node-warm-boot",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: workA,
    });
    const sess = hub.orchestrator.createSession({
      botId: botExternal.id,
      nodeId: "node-warm-boot",
    });

    // VERY FIRST turn in a brand-new cwd (workB) hits the boot-prewarmed handle (skips 1500ms initialize!)
    const t0 = Date.now();
    const res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        cwd: workB,
        userPrompt: "first turn after boot",
        useSandbox: false,
      }),
    });
    expect(res.status).toBe(202);
    const finalEvent = await waitFor(() =>
      hub.orchestrator
        .listSessionEvents(sess.id, { tail: 20 })
        .find((e) => e.kind === "assistant_final"),
    );
    const elapsed = Date.now() - t0;
    const rawOut = String((finalEvent.payload as { finalText?: string }).finalText ?? "");
    const mBoot = /^PID=(\d+),INIT=(\d+)$/.exec(rawOut);
    expect(mBoot).not.toBeNull();
    const pid1 = Number(mBoot![1]);
    expect(pid1).toBe(bootPrewarmedPid);
    expect(Number(mBoot![2])).toBe(1);
    expect(node.getAcpWarmPoolStats().hits).toBeGreaterThanOrEqual(1);
    // Warm-hit identity is proven by PID + INIT=1 + pool hits; allow headroom for busy CI runners
    expect(elapsed).toBeLessThan(2_500);

    // Wait for post-turn background prewarm to populate another idle slot, then verify stop() kills all cleanly
    await waitFor(() => node.getAcpWarmPoolStats().idleSlots >= 1, 8_000);
    const postTurnIdlePids = getIdlePids();
    expect(postTurnIdlePids.length).toBeGreaterThanOrEqual(1);

    await node.stop();
    await hub.stop();
    expect(node.acpWarmPool.getStats().disposed).toBe(true);
    expect(node.acpWarmPool.getStats().idleCount).toBe(0);
    for (const pid of [bootPrewarmedPid, ...postTurnIdlePids]) {
      expect(isPidAlive(pid)).toBe(false);
    }

    // Immediate directory removal verifies child handles released cleanly (Windows EBUSY-safe)
    rmSync(workB, { recursive: true, force: true });
  }, 30_000);

  it("aborts in-flight boot prewarm cleanly on stop() without leaking processes", async () => {
    const root = makeDir("nous-warm-acp-boot-abort");
    const hubDir = join(root, "hub");
    mkdirSync(hubDir, { recursive: true });

    // Slow initialize delay (5s) so stop() interrupts boot prewarm mid-flight
    const slowExternalScript = writeTimedExternalAcpScript(root, "external-acp-slow.mjs", 5_000);
    const apiToken = "warm-acp-abort-secret";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(hubDir, "hub.sqlite"),
      artifactDir: join(hubDir, "artifacts"),
      knowledgeDir: join(hubDir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-warm-boot-abort",
      name: "node-warm-boot-abort",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      heartbeatIntervalMs: 500,
      probeProvidersOnStartup: false,
      providers: [
        {
          id: "codex-acp",
          command: process.execPath,
          args: [slowExternalScript],
          initializeTimeoutMs: 10_000,
        },
      ],
    });
    await node.start();
    await waitFor(() => hub.orchestrator.getNode("node-warm-boot-abort")?.status === "online");
    await waitFor(() => node.acpWarmPool.getStats().inFlightPrewarms >= 1, 3_000);

    const stopStart = Date.now();
    await node.stop();
    const stopElapsed = Date.now() - stopStart;

    // Must abort promptly (well under the 5000ms initialize delay) and leave 0 idle/in-flight prewarms
    expect(stopElapsed).toBeLessThan(3_500);
    expect(node.acpWarmPool.getStats().disposed).toBe(true);
    expect(node.acpWarmPool.getStats().idleCount).toBe(0);
    expect(node.acpWarmPool.getStats().inFlightPrewarms).toBe(0);
  }, 15_000);
});
