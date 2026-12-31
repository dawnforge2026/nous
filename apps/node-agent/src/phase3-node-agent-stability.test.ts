import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import type { ProviderNativeCapabilitiesSnapshot } from "@nous/protocol";
import { AcpWarmPool, NEUTRAL_WARM_POOL_CWD_KEY } from "@nous/provider-acp";
import { DEFAULT_PROVIDER_PROBE_TIMEOUT_MS, NodeAgent } from "./node-agent.js";

const req = createRequire(import.meta.url);
const SDK_URL = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;

describe("Phase 3 (PR-C): NodeAgent Parallel Probe, Reconcile Cancel, CLI Update Warm Eviction & Fork/Recovery Parity", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    return dir;
  }

  const testCapabilities = (acpProviders: string[]) => ({
    os:
      process.platform === "darwin"
        ? ("darwin" as const)
        : process.platform === "win32"
          ? ("win32" as const)
          : ("linux" as const),
    arch: process.arch === "arm64" ? ("arm64" as const) : ("x64" as const),
    hasHerdr: false,
    hasAgentBrowser: false,
    osSandbox: "none" as const,
    acpProviders,
  });

  it("uses 30s default probe timeout, probes providers concurrently so slow providers never block siblings, and retries timed-out providers exactly once", async () => {
    expect(DEFAULT_PROVIDER_PROBE_TIMEOUT_MS).toBe(30_000);

    const dir = makeDir("nous-p3-parallel-probe-");
    const timestamps: Record<string, number> = {};
    const attempts: Record<string, number> = {
      "slow-codex": 0,
      "fast-agy": 0,
      "flaky-claude": 0,
      "broken-pi": 0,
    };

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "probe-token",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-p3-probe",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      capabilitiesOverride: testCapabilities([]),
      probeProvidersOnStartup: false,
      providerProbeTimeoutMs: 250,
      providerProbeRetryDelayMs: 60,
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    const makeMockAdapter = (
      providerId: string,
      impl: (signal?: AbortSignal) => Promise<ProviderNativeCapabilitiesSnapshot | null>,
    ) => ({
      probeNativeCapabilities: ({ signal }: { cwd: string; signal?: AbortSignal }) => impl(signal),
      getCachedNativeCapabilities: () => null,
      dispose: async () => undefined,
    });

    const makeSnapshot = (provider: string): ProviderNativeCapabilitiesSnapshot => ({
      provider,
      source: "live",
      availableCommands: [
        {
          name: "plan",
          description: "Plan mode",
          tier: "workflow",
          action: "mode_toggle",
          semanticTags: ["plan"],
          remapTarget: null,
          targetModeId: "plan",
        },
      ],
      availableModes: [],
      extraConfigOptions: [],
      supportsCompact: true,
      updatedAt: Date.now(),
    });

    const adaptersMap = (node as unknown as { adapters: Map<string, unknown> }).adapters;

    // 1. Slow provider (180ms < 250ms timeout) registered BEFORE fast sibling
    adaptersMap.set(
      "slow-codex",
      makeMockAdapter("slow-codex", async () => {
        attempts["slow-codex"]! += 1;
        await new Promise((r) => setTimeout(r, 180));
        timestamps["slow-codex"] = Date.now();
        return makeSnapshot("slow-codex");
      }),
    );

    // 2. Fast sibling (20ms) — must finish BEFORE slow-codex finishes, proving parallel probing
    adaptersMap.set(
      "fast-agy",
      makeMockAdapter("fast-agy", async () => {
        attempts["fast-agy"]! += 1;
        await new Promise((r) => setTimeout(r, 20));
        timestamps["fast-agy"] = Date.now();
        return makeSnapshot("fast-agy");
      }),
    );

    // 3. Flaky provider: hangs past 250ms timeout on attempt 1, succeeds immediately on retry attempt 2
    adaptersMap.set(
      "flaky-claude",
      makeMockAdapter("flaky-claude", async (signal) => {
        attempts["flaky-claude"]! += 1;
        if (attempts["flaky-claude"] === 1) {
          await new Promise<void>((_, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        timestamps["flaky-claude"] = Date.now();
        return makeSnapshot("flaky-claude");
      }),
    );

    // 4. Permanently broken/hanging provider: times out on attempt 1 and attempt 2, must NOT retry a 3rd time
    adaptersMap.set(
      "broken-pi",
      makeMockAdapter("broken-pi", async (signal) => {
        attempts["broken-pi"]! += 1;
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return null;
      }),
    );

    await node.probeProvidersNativeCapabilitiesInBackground();

    // Fast sibling finished well before slow-codex
    expect(timestamps["fast-agy"]).toBeDefined();
    expect(timestamps["slow-codex"]).toBeDefined();
    expect(timestamps["fast-agy"]!).toBeLessThan(timestamps["slow-codex"]!);

    // Wait for bounded retry of flaky-claude and broken-pi
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && (!timestamps["flaky-claude"] || attempts["broken-pi"]! < 2)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    // Wait a little extra to confirm broken-pi never loops past 2 attempts
    await new Promise((r) => setTimeout(r, 400));

    expect(attempts["slow-codex"]).toBe(1);
    expect(attempts["fast-agy"]).toBe(1);
    expect(attempts["flaky-claude"]).toBe(2);
    expect(timestamps["flaky-claude"]).toBeDefined();
    expect(attempts["broken-pi"]).toBe(2);
  }, 15_000);

  it("aborts live activeRuns listed in register-handshake reconcile.staleRunsToCancel immediately", async () => {
    const dir = makeDir("nous-p3-stale-cancel-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "stale-token",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-p3-stale",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      capabilitiesOverride: testCapabilities(["codex-acp"]),
      probeProvidersOnStartup: false,
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    const activeRuns = (
      node as unknown as {
        activeRuns: Map<
          string,
          { runId: string; sessionId: string; provider: string; generation: number; abort: AbortController; lastEventSeq: number }
        >;
        handleMessage: (ws: unknown, raw: string) => Promise<void>;
        ws: unknown;
      }
    ).activeRuns;

    const staleAc = new AbortController();
    const healthyAc = new AbortController();
    activeRuns.set("run_stale_1", {
      runId: "run_stale_1",
      sessionId: "sess_1",
      provider: "codex-acp",
      generation: 1,
      abort: staleAc,
      lastEventSeq: 0,
    });
    activeRuns.set("run_healthy_2", {
      runId: "run_healthy_2",
      sessionId: "sess_2",
      provider: "codex-acp",
      generation: 2,
      abort: healthyAc,
      lastEventSeq: 0,
    });

    const internal = node as unknown as {
      ws: { emit: (event: string, data: Buffer) => boolean };
    };
    internal.ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "register-handshake",
          result: {
            ok: true,
            reconcile: {
              retiredRunIds: [],
              staleRunsToCancel: [{ runId: "run_stale_1" }],
            },
          },
        }),
        "utf-8",
      ),
    );

    expect(staleAc.signal.aborted).toBe(true);
    expect(healthyAc.signal.aborted).toBe(false);
    activeRuns.clear();
  });

  it("evicts idle warm ACP workers (adapter pool + AcpWarmPool) before and after node.cli_update", async () => {
    const dir = makeDir("nous-p3-cli-update-evict-");
    const agentScript = join(dir, "mock-warm-cli.mjs");
    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(SDK_URL)};
import { Readable, Writable } from "node:stream";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "mock-warm-cli", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {} }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "warm_sess_1" }))
  .onRequest(acp.methods.agent.session.prompt, async () => ({ stopReason: "end_turn" }))
  .connect(stream).closed;
`,
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "update-token",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const warmPool = new AcpWarmPool({ enabled: true, maxIdlePerProvider: 2, idleTtlMs: 60_000 });
    cleanups.push(() => warmPool.dispose());

    let warmPoolIdleDuringUpdate = -1;
    let adapterPoolSizeDuringUpdate = -1;
    let updatedFlag = false;

    const node = new NodeAgent({
      nodeId: "node-p3-update",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      capabilitiesOverride: testCapabilities(["codex-acp", "agy-acp"]),
      probeProvidersOnStartup: false,
      acpWarmPool: warmPool,
      providers: [
        { id: "codex-acp", command: process.execPath, args: [agentScript] },
        { id: "agy-acp", command: process.execPath, args: [agentScript] },
      ],
      cliUpdateOptions: {
        lookupExecutable: (name) => {
          if (name === "codex") return "/fake/node_modules/.bin/codex";
          if (name === "npm") return "/fake/bin/npm";
          return null;
        },
        resolveRealPath: (p) =>
          p.endsWith("codex") ? "/fake/lib/node_modules/@openai/codex/bin/codex.js" : p,
        statFile: () => ({ mtimeMs: 1_700_000_000_000, size: 1024 }),
        checkWritable: () => true,
        readNpmPackage: () => null,
        execCli: async (_bin, args) => {
          if (warmPoolIdleDuringUpdate === -1) {
            warmPoolIdleDuringUpdate = warmPool.getStats().idleByProvider["codex-acp"] ?? 0;
            const codexAdapter = (
              node as unknown as { adapters: Map<string, { pool: Map<string, unknown> }> }
            ).adapters.get("codex-acp");
            adapterPoolSizeDuringUpdate = codexAdapter?.pool.size ?? -1;
          }
          if (args.includes("--version")) {
            return { stdout: updatedFlag ? "codex-cli 0.2.0" : "codex-cli 0.1.0", stderr: "", exitCode: 0 };
          }
          // Re-seed warmPool during update to verify POST-update eviction also clears it!
          updatedFlag = true;
          await warmPool.prewarm(
            { providerId: "codex-acp", cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY, envFingerprint: "fp-post" },
            { providerId: "codex-acp", command: process.execPath, args: [agentScript], cwd: dir },
          );
          return { stdout: "updated", stderr: "", exitCode: 0 };
        },
      },
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    // Seed both warmPool and adapter's local warm process pool for codex-acp & agy-acp
    await warmPool.prewarm(
      { providerId: "codex-acp", cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY, envFingerprint: "fp-c" },
      { providerId: "codex-acp", command: process.execPath, args: [agentScript], cwd: dir },
    );
    await warmPool.prewarm(
      { providerId: "agy-acp", cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY, envFingerprint: "fp-a" },
      { providerId: "agy-acp", command: process.execPath, args: [agentScript], cwd: dir },
    );
    const codexAdapter = (
      node as unknown as {
        adapters: Map<string, { runTurn: (o: unknown) => Promise<unknown>; pool: Map<string, unknown> }>;
      }
    ).adapters.get("codex-acp")!;
    await codexAdapter.runTurn({ cwd: dir, prompt: "warm up", onEvent: () => undefined });
    expect(codexAdapter.pool.size).toBe(1);
    expect(warmPool.getStats().idleByProvider["codex-acp"]).toBe(1);
    expect(warmPool.getStats().idleByProvider["agy-acp"]).toBe(1);

    const res = await fetch(`${hub.baseUrl}/api/v1/nodes/node-p3-update/cli-versions/update`, {
      method: "POST",
      headers: {
        authorization: "Bearer update-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ cli: "codex" }),
    });
    expect(res.status).toBe(200);

    // Idle workers for codex-acp were evicted BEFORE runLocalCliUpdate ran, AND post-update re-seeded worker was evicted AFTER!
    expect(warmPoolIdleDuringUpdate).toBe(0);
    expect(adapterPoolSizeDuringUpdate).toBe(0);
    expect(codexAdapter.pool.size).toBe(0);
    expect(warmPool.getStats().idleByProvider["codex-acp"] ?? 0).toBe(0);
    // Unrelated provider agy-acp stayed warm
    expect(warmPool.getStats().idleByProvider["agy-acp"]).toBe(1);
  }, 30_000);

  it("preserves modeId & extraConfigOptions during policy-rejection recovery and aligns session.fork poolKey with runTurn", async () => {
    const dir = makeDir("nous-p3-recovery-fork-");
    const roDir = join(dir, "readonly");
    const extraReadDir = join(dir, "extra-docs");
    const logFile = join(dir, "agent-log.json");
    const agentScript = join(dir, "mock-recovery-fork.mjs");

    writeFileSync(
      agentScript,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logFile = ${JSON.stringify(logFile)};
const record = (entry) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let curMode = "default";
let curFast = "off";
let promptCount = 0;
let nextRpcId = 1000;
const pendingClientRequests = new Map();

const makeOpts = () => [
  { id: "fast", name: "Fast", type: "select", currentValue: curFast, options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }] },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === undefined && msg.id !== undefined) {
    const waiter = pendingClientRequests.get(msg.id);
    if (waiter) {
      pendingClientRequests.delete(msg.id);
      waiter(msg.result);
    }
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
        agentInfo: { name: "mock-recovery-fork", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "rec_sess_1",
        modes: { currentModeId: curMode, availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
        configOptions: makeOpts(),
      },
    });
    return;
  }
  if (method === "session/set_mode") {
    curMode = params.modeId;
    record({ rpc: "setMode", modeId: curMode });
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId === "fast") curFast = params.value;
    record({ rpc: "setConfigOption", configId: params.configId, value: params.value });
    send({ jsonrpc: "2.0", id, result: { configOptions: makeOpts() } });
    return;
  }
  if (method === "session/fork") {
    record({ rpc: "fork", sessionId: params.sessionId });
    send({ jsonrpc: "2.0", id, result: { sessionId: "rec_fork_2" } });
    return;
  }
  if (method === "session/prompt") {
    promptCount += 1;
    record({ rpc: "prompt", promptCount, curMode, curFast });
    if (promptCount === 1) {
      const permReqId = nextRpcId++;
      pendingClientRequests.set(permReqId, () => {
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      send({
        jsonrpc: "2.0",
        id: permReqId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc_ro_1",
            title: "write_file",
            kind: "edit",
            rawInput: { path: ${JSON.stringify(join(roDir, "blocked.txt"))}, content: "x" },
            locations: [{ path: ${JSON.stringify(join(roDir, "blocked.txt"))} }],
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "RECOVERED:" + curMode + ":" + curFast },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
});
`,
      "utf-8",
    );

    const { mkdirSync } = await import("node:fs");
    mkdirSync(roDir, { recursive: true });
    mkdirSync(extraReadDir, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "rec-token",
      outboxPollMs: 40,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-p3-rec",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      readOnlyRoots: [roDir],
      capabilitiesOverride: testCapabilities(["agy-acp"]),
      probeProvidersOnStartup: false,
      providers: [
        { id: "agy-acp", command: process.execPath, args: [agentScript] },
      ],
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    // Spy on adapter.runTurn and adapter.forkSession options to assert exact parity
    const agyAdapter = (
      node as unknown as {
        adapters: Map<
          string,
          {
            runTurn: (...args: unknown[]) => Promise<unknown>;
            forkSession: (...args: unknown[]) => Promise<unknown>;
          }
        >;
      }
    ).adapters.get("agy-acp")!;

    const runTurnCalls: Array<Record<string, unknown>> = [];
    const origRunTurn = agyAdapter.runTurn.bind(agyAdapter);
    agyAdapter.runTurn = (async (opts: Record<string, unknown>) => {
      runTurnCalls.push(opts);
      return origRunTurn(opts);
    }) as typeof agyAdapter.runTurn;

    const forkCalls: Array<Record<string, unknown>> = [];
    const origFork = agyAdapter.forkSession.bind(agyAdapter);
    agyAdapter.forkSession = (async (opts: Record<string, unknown>) => {
      forkCalls.push(opts);
      return origFork(opts);
    }) as typeof agyAdapter.forkSession;

    const bot = hub.orchestrator.createBot({
      name: "rec-bot",
      defaultNodeId: "node-p3-rec",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      permissionPolicy: "L1",
      homeDir: dir,
      additionalReadDirs: [extraReadDir],
    });
    // Use declarative INVARIANTS.md path guard via hub.knowledge to trigger deterministic policy rejection + recovery
    await hub.knowledge.writeKnowledgeFile(
      `bots/${bot.slug}/INVARIANTS.md`,
      `# INVARIANTS\n\n- [deny-ro-dir] (verified_at: 2026-12-28) Never write into protected dir. [guard:deny:path=${roDir}]\n`,
      { target: { slug: bot.slug, name: bot.name, botId: bot.id }, commitMessage: "test: seed invariant guard" },
    );
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.setSessionMode(sess.id, "plan");
    hub.orchestrator.setSessionConfigOption(sess.id, "fast", "on");

    const headers = { authorization: "Bearer rec-token", "content-type": "application/json" };
    const tRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "try blocked edit", cwd: dir }),
    });
    expect(tRes.status).toBe(202);

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const cur = hub.orchestrator.getSession(sess.id);
      if (runTurnCalls.length >= 1 && cur && cur.status === "idle" && !hub.orchestrator.isSessionBusy(sess.id)) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Recovery runTurn (call #2) MUST preserve modeId and extraConfigOptions!
    expect(runTurnCalls.length).toBeGreaterThanOrEqual(2);
    expect(runTurnCalls[1]!.modeId).toBe("plan");
    expect(runTurnCalls[1]!.extraConfigOptions).toEqual({ fast: "on" });

    // Fork the session: NodeAgent MUST align additionalReadDirs & permissionMode with runTurn
    // so session/fork reuses the EXACT same warm ACP process PID!
    const forkRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/fork`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(forkRes.status).toBe(201);
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]!.additionalReadDirs).toEqual([extraReadDir]);

    const entries = readFileSync(logFile, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { pid: number; rpc: string });
    const promptPid = entries.find((e) => e.rpc === "prompt")?.pid;
    const forkPid = entries.find((e) => e.rpc === "fork")?.pid;
    expect(promptPid).toBeDefined();
    expect(forkPid).toBe(promptPid);
  }, 30_000);
});
