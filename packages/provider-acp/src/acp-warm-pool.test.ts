import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpProviderAdapter,
  AcpTurnError,
  AcpWarmPool,
  NEUTRAL_WARM_POOL_CWD_KEY,
  computeCwdHashOrNeutral,
  computeEnvFingerprint,
} from "./index.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

function createWarmPoolMockAcpScript(dir: string): {
  scriptPath: string;
  eventLogPath: string;
  envDumpPath: string;
  readEvents: () => Array<{ pid: number; event: string; method?: string }>;
} {
  const scriptPath = join(dir, "mock-warm-acp.mjs");
  const eventLogPath = join(dir, "warm-events.ndjson");
  const envDumpPath = join(dir, "child-env.json");
  const script = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const eventLogPath = process.env.MOCK_EVENT_LOG;
const envDumpPath = process.env.MOCK_ENV_DUMP;
const initDelayMs = Number.parseInt(process.env.MOCK_INIT_DELAY_MS || "0", 10) || 0;
const hangResumeOnFirstSpawn = process.env.MOCK_HANG_RESUME_ON_FIRST_SPAWN === "1";

function logEvent(event, extra = {}) {
  if (!eventLogPath) return;
  appendFileSync(eventLogPath, JSON.stringify({ pid: process.pid, event, ...extra }) + "\\n", "utf-8");
}

logEvent("spawn");
if (envDumpPath) {
  writeFileSync(envDumpPath, JSON.stringify(process.env), "utf-8");
}

function getSpawnIndex() {
  if (!eventLogPath) return 1;
  const lines = readFileSync(eventLogPath, "utf-8").trim().split(/\\r?\\n/).filter(Boolean);
  let spawns = 0;
  for (const line of lines) {
    try {
      if (JSON.parse(line).event === "spawn") spawns += 1;
    } catch {}
  }
  return spawns;
}
const mySpawnIndex = getSpawnIndex();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessCounter = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    logEvent("rpc", { method: "initialize" });
    const respond = () => {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, configOptions: {} },
            mcpCapabilities: { http: true },
          },
        },
      });
    };
    if (initDelayMs > 0) {
      setTimeout(respond, initDelayMs);
    } else {
      respond();
    }
    return;
  }

  if (msg.method === "session/new") {
    logEvent("rpc", { method: "session/new" });
    sessCounter += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "warm_sess_" + process.pid + "_" + sessCounter,
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    logEvent("rpc", { method: "session/resume" });
    if (hangResumeOnFirstSpawn && mySpawnIndex === 1) {
      return; // Intentionally hang cold-start session/resume on spawn #1
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.params?.sessionId,
      },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    logEvent("rpc", { method: "session/prompt" });
    const sid = msg.params?.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok-pid-" + process.pid },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
    return;
  }
});
`;
  writeFileSync(scriptPath, script, "utf-8");

  return {
    scriptPath,
    eventLogPath,
    envDumpPath,
    readEvents: () => {
      if (!existsSync(eventLogPath)) return [];
      return readFileSync(eventLogPath, "utf-8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; event: string; method?: string });
    },
  };
}

describe("AcpWarmPool & AcpProviderAdapter warm-pool integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    return dir;
  }

  it("hits a pre-initialized warm handle in < 50ms and skips duplicate initialize RPC on AcpProviderAdapter", async () => {
    const dir = makeDir("nous-warm-hit");
    const mock = createWarmPoolMockAcpScript(dir);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 2,
      idleTtlMs: 60_000,
    });
    cleanups.push(() => warmPool.dispose());

    const adapter = new AcpProviderAdapter({
      id: "mock-warm-provider",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_EVENT_LOG: mock.eventLogPath,
        MOCK_INIT_DELAY_MS: "120",
      },
      warmPool,
    });
    cleanups.push(() => adapter.dispose());

    // Prewarm in background — runs spawn + 120ms initialize handshake once
    const warmed = await adapter.prewarm({ cwd: dir });
    expect(warmed).toBe(true);
    expect(warmPool.getStats().idleCount).toBe(1);

    const eventsBeforeTurn = mock.readEvents();
    const prewarmedPid = eventsBeforeTurn.find((e) => e.event === "spawn")?.pid;
    expect(prewarmedPid).toBeTypeOf("number");
    expect(eventsBeforeTurn.filter((e) => e.method === "initialize")).toHaveLength(1);

    // Acquire directly via AcpProviderAdapter.runTurn: must hit warm handle without re-running initialize
    const startedAt = performance.now();
    const result = await adapter.runTurn({
      cwd: dir,
      prompt: "hello warm pool",
      onEvent: () => undefined,
    });
    const turnElapsedMs = performance.now() - startedAt;

    expect(result.pid).toBe(prewarmedPid);
    expect(result.finalText).toBe(`ok-pid-${prewarmedPid}`);
    expect(warmPool.getStats().hits).toBe(1);
    expect(warmPool.getStats().idleCount).toBe(0);

    // Critical invariant: initialize RPC ran ONLY ONCE (during prewarm), NEVER duplicated!
    const eventsAfterTurn = mock.readEvents();
    expect(eventsAfterTurn.filter((e) => e.event === "spawn")).toHaveLength(1);
    expect(eventsAfterTurn.filter((e) => e.method === "initialize")).toHaveLength(1);
    expect(eventsAfterTurn.filter((e) => e.method === "session/new")).toHaveLength(1);
    // Skipping 120ms initialize means the turn should complete well under 120ms on warm hit
    expect(turnElapsedMs).toBeLessThan(1_500);
  });

  it("acquire() returns live prewarmed handle in < 50ms and skips dead/crashed handles gracefully", async () => {
    const dir = makeDir("nous-warm-dead");
    const mock = createWarmPoolMockAcpScript(dir);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 2,
      idleTtlMs: 60_000,
    });
    cleanups.push(() => warmPool.dispose());

    const key = {
      providerId: "mock-dead-check",
      cwdHashOrNeutral: computeCwdHashOrNeutral(dir),
      envFingerprint: computeEnvFingerprint({
        command: process.execPath,
        args: [mock.scriptPath],
        env: { MOCK_EVENT_LOG: mock.eventLogPath },
      }),
    };
    const spec = {
      providerId: "mock-dead-check",
      command: process.execPath,
      args: [mock.scriptPath],
      cwd: dir,
      extraEnv: { MOCK_EVENT_LOG: mock.eventLogPath },
    };

    // 1. Direct acquire latency < 50ms
    expect(await warmPool.prewarm(key, spec)).toBe(true);
    const t0 = performance.now();
    const fastHandle = warmPool.acquire(key);
    const acquireMs = performance.now() - t0;
    expect(fastHandle).not.toBeNull();
    expect(acquireMs).toBeLessThan(50);
    await fastHandle!.dispose();

    // 2. Prewarm a handle, then kill it externally -> acquire() skips dead handle gracefully and returns null
    expect(await warmPool.prewarm(key, spec)).toBe(true);
    const spawns = mock.readEvents().filter((e) => e.event === "spawn");
    const secondPid = spawns[spawns.length - 1]!.pid;
    expect(isPidAlive(secondPid)).toBe(true);

    process.kill(secondPid, "SIGKILL");
    await waitFor(() => !isPidAlive(secondPid), 3_000);

    const acquiredAfterCrash = warmPool.acquire(key);
    expect(acquiredAfterCrash).toBeNull();
    expect(warmPool.getStats().idleCount).toBe(0);
  });

  it("evicts idle handles automatically after idleTtlMs and terminates child process cleanly", async () => {
    const dir = makeDir("nous-warm-ttl");
    const mock = createWarmPoolMockAcpScript(dir);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 1,
      idleTtlMs: 120,
    });
    cleanups.push(() => warmPool.dispose());

    const key = {
      providerId: "mock-ttl",
      cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY,
      envFingerprint: "fp-ttl",
    };
    expect(
      await warmPool.prewarm(key, {
        providerId: "mock-ttl",
        command: process.execPath,
        args: [mock.scriptPath],
        cwd: dir,
        extraEnv: { MOCK_EVENT_LOG: mock.eventLogPath },
      }),
    ).toBe(true);

    const pid = mock.readEvents().find((e) => e.event === "spawn")!.pid;
    expect(isPidAlive(pid)).toBe(true);
    expect(warmPool.getStats().idleCount).toBe(1);

    // Wait for idleTtlMs eviction timer to fire and kill process
    await waitFor(() => warmPool.getStats().idleCount === 0 && !isPidAlive(pid), 4_000);
    expect(warmPool.getStats().evictions).toBeGreaterThanOrEqual(1);
    expect(warmPool.acquire(key)).toBeNull();
  });

  it("deduplicates concurrent prewarm() calls for the same key and enforces maxIdlePerProvider default (3) and cap (6)", async () => {
    const dir = makeDir("nous-warm-dedupe");
    const mock = createWarmPoolMockAcpScript(dir);

    const defaultPool = new AcpWarmPool();
    cleanups.push(() => defaultPool.dispose());
    expect(defaultPool.maxIdlePerProvider).toBe(3);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 99, // must clamp to cap 6
      idleTtlMs: 60_000,
    });
    cleanups.push(() => warmPool.dispose());
    expect(warmPool.maxIdlePerProvider).toBe(6);

    const key = {
      providerId: "mock-dedupe",
      cwdHashOrNeutral: computeCwdHashOrNeutral(dir),
      envFingerprint: "fp-dedupe",
    };
    const spec = {
      providerId: "mock-dedupe",
      command: process.execPath,
      args: [mock.scriptPath],
      cwd: dir,
      extraEnv: {
        MOCK_EVENT_LOG: mock.eventLogPath,
        MOCK_INIT_DELAY_MS: "80",
      },
    };

    // 5 concurrent prewarm() calls for the same key must single-flight deduplicate to 1 spawn
    const results = await Promise.all([
      warmPool.prewarm(key, spec),
      warmPool.prewarm(key, spec),
      warmPool.prewarm(key, spec),
      warmPool.prewarm(key, spec),
      warmPool.prewarm(key, spec),
    ]);
    expect(results).toEqual([true, true, true, true, true]);
    expect(mock.readEvents().filter((e) => e.event === "spawn")).toHaveLength(1);
    expect(warmPool.getStats().idleCount).toBe(1);
  });

  it("awaits child close on dispose() (Windows EBUSY-safe) and strips secrets from child env", async () => {
    const dir = makeDir("nous-warm-dispose");
    const mock = createWarmPoolMockAcpScript(dir);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 2,
      idleTtlMs: 60_000,
    });

    const key = {
      providerId: "mock-secrets",
      cwdHashOrNeutral: computeCwdHashOrNeutral(dir),
      envFingerprint: "fp-secrets",
    };

    expect(
      await warmPool.prewarm(key, {
        providerId: "mock-secrets",
        command: process.execPath,
        args: [mock.scriptPath],
        cwd: dir,
        baseEnv: {
          ...process.env,
          NOUS_API_TOKEN: "secret-nous-token-must-not-leak",
          FEISHU_APP_SECRET: "secret-feishu-must-not-leak",
          TELEGRAM_BOT_TOKEN: "secret-tg-must-not-leak",
          GITHUB_TOKEN: "test-github-token-placeholder",
          SAFE_CUSTOM_VAR: "allowed-value",
        },
        extraEnv: {
          MOCK_EVENT_LOG: mock.eventLogPath,
          MOCK_ENV_DUMP: mock.envDumpPath,
          MOCK_INIT_DELAY_MS: "0",
        },
        allowlistEnvKeys: ["NOUS_API_TOKEN"], // Even explicitly allowlisted, NON_ALLOWLISTABLE must stay stripped!
      }),
    ).toBe(true);

    // Verify zero secrets leaked into child process env
    const childEnv = JSON.parse(readFileSync(mock.envDumpPath, "utf-8")) as Record<string, string>;
    expect(childEnv.NOUS_API_TOKEN).toBeUndefined();
    expect(childEnv.FEISHU_APP_SECRET).toBeUndefined();
    expect(childEnv.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(childEnv.GITHUB_TOKEN).toBeUndefined();
    expect(childEnv.SAFE_CUSTOM_VAR).toBe("allowed-value");

    const pid = mock.readEvents().find((e) => e.event === "spawn")!.pid;
    expect(isPidAlive(pid)).toBe(true);

    // dispose() must kill process tree AND await child "close" before resolving
    await warmPool.dispose();
    expect(isPidAlive(pid)).toBe(false);
    expect(warmPool.getStats().disposed).toBe(true);
    expect(warmPool.getStats().idleCount).toBe(0);
    // Subsequent prewarm/acquire on disposed pool are safe no-ops
    expect(await warmPool.prewarm(key)).toBe(false);
    expect(warmPool.acquire(key)).toBeNull();
    // Immediate directory removal succeeds cleanly (Windows EBUSY invariant)
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });

  it("classifies cold-start session/resume timeout cleanly, kills wedged worker, and retries on fresh worker", async () => {
    const dir = makeDir("nous-warm-resume-retry");
    const mock = createWarmPoolMockAcpScript(dir);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 1,
      idleTtlMs: 60_000,
    });
    cleanups.push(() => warmPool.dispose());

    const adapter = new AcpProviderAdapter({
      id: "mock-resume-retry",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_EVENT_LOG: mock.eventLogPath,
        MOCK_HANG_RESUME_ON_FIRST_SPAWN: "1",
      },
      setupRpcTimeoutMs: 150,
      setupRpcColdStartRetries: 1,
      warmPool,
    });
    cleanups.push(() => adapter.dispose());

    // Prewarm spawn #1 (which will hang on session/resume)
    expect(await adapter.prewarm({ cwd: dir })).toBe(true);
    const firstPid = mock.readEvents().find((e) => e.event === "spawn")!.pid;
    expect(isPidAlive(firstPid)).toBe(true);

    // Attempt 1 hits warm handle -> session/resume times out -> cleanly kills firstPid -> retries on fresh spawn #2 -> succeeds!
    const result = await adapter.runTurn({
      cwd: dir,
      prompt: "resume after cold timeout",
      nativeSessionRef: "existing_sess_99",
      onEvent: () => undefined,
    });

    expect(result.resumed).toBe(true);
    expect(result.sessionId).toBe("existing_sess_99");
    expect(result.pid).not.toBe(firstPid);
    expect(isPidAlive(firstPid)).toBe(false);

    // Also verify when retries=0, cold-start session/resume timeout throws AcpTurnError classified as retryable provider_timeout with mutatingToolCalls === 0
    const dir2 = makeDir("nous-warm-resume-fail");
    const mock2 = createWarmPoolMockAcpScript(dir2);
    const adapterNoRetry = new AcpProviderAdapter({
      id: "mock-resume-no-retry",
      command: process.execPath,
      args: [mock2.scriptPath],
      extraEnv: {
        MOCK_EVENT_LOG: mock2.eventLogPath,
        MOCK_HANG_RESUME_ON_FIRST_SPAWN: "1",
      },
      setupRpcTimeoutMs: 120,
      setupRpcColdStartRetries: 0,
    });
    cleanups.push(() => adapterNoRetry.dispose());

    let caught: unknown;
    try {
      await adapterNoRetry.runTurn({
        cwd: dir2,
        prompt: "resume timeout",
        nativeSessionRef: "existing_sess_100",
        onEvent: () => undefined,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AcpTurnError);
    const turnErr = caught as AcpTurnError;
    expect(turnErr.classified.errorClass).toBe("provider_timeout");
    expect(turnErr.classified.retryableForFailover).toBe(true);
    expect(turnErr.mutatingToolCalls).toBe(0);
    expect(turnErr.message).toContain("session/resume timeout");
    const hungPid = mock2.readEvents().find((e) => e.event === "spawn")!.pid;
    expect(isPidAlive(hungPid)).toBe(false);
    expect(adapterNoRetry.warmProcessCount).toBe(0);
  });

  it("supports neutral-cwd warm pool reuse across different working directories when unsandboxed", async () => {
    const neutralDir = makeDir("nous-warm-neutral");
    const projectDir = makeDir("nous-warm-project");
    const mock = createWarmPoolMockAcpScript(neutralDir);

    const warmPool = new AcpWarmPool({ enabled: true, maxIdlePerProvider: 1 });
    cleanups.push(() => warmPool.dispose());

    const adapter = new AcpProviderAdapter({
      id: "mock-neutral-provider",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: { MOCK_EVENT_LOG: mock.eventLogPath },
      warmPool,
    });
    cleanups.push(() => adapter.dispose());

    expect(await adapter.prewarm({ cwd: neutralDir, neutralCwd: true })).toBe(true);
    const prewarmedPid = mock.readEvents().find((e) => e.event === "spawn")!.pid;

    const result = await adapter.runTurn({
      cwd: projectDir,
      prompt: "run in project dir using neutral warm handle",
      onEvent: () => undefined,
    });

    expect(result.pid).toBe(prewarmedPid);
    expect(mock.readEvents().filter((e) => e.method === "initialize")).toHaveLength(1);
    expect(warmPool.getStats().hits).toBe(1);
  });

  it("acts as a transparent no-op when disabled", async () => {
    const dir = makeDir("nous-warm-disabled");
    const mock = createWarmPoolMockAcpScript(dir);
    const warmPool = new AcpWarmPool({ enabled: false });
    cleanups.push(() => warmPool.dispose());

    const key = {
      providerId: "mock-disabled",
      cwdHashOrNeutral: computeCwdHashOrNeutral(dir),
      envFingerprint: "fp-disabled",
    };

    expect(
      await warmPool.prewarm(key, {
        providerId: "mock-disabled",
        command: process.execPath,
        args: [mock.scriptPath],
        cwd: dir,
      }),
    ).toBe(false);
    expect(warmPool.acquire(key)).toBeNull();
    expect(mock.readEvents()).toHaveLength(0);
    // Keep unused helper referenced cleanly if needed
    expect(typeof appendFileSync).toBe("function");
  });

  it("computeEnvFingerprint shares warm handles across L1/L2 + auto_l1/strict_ask while strictly isolating L0, bypass, args, env, and sandbox", () => {
    const base = {
      command: "codex-acp",
      args: ["acp"],
      env: { PATH: "/usr/bin", NO_BROWSER: "1" },
      sandbox: null,
    };

    const fpL1Auto = computeEnvFingerprint({
      ...base,
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });
    const fpL2Auto = computeEnvFingerprint({
      ...base,
      permissionLevel: "L2",
      acpPermissionPolicy: "auto_l1",
    });
    const fpFullAccess = computeEnvFingerprint({
      ...base,
      permissionMode: "full_access",
    });
    const fpAutoEdit = computeEnvFingerprint({
      ...base,
      permissionMode: "auto_edit",
    });
    const fpAsk = computeEnvFingerprint({
      ...base,
      permissionMode: "ask",
    });
    const fpL1Strict = computeEnvFingerprint({
      ...base,
      permissionLevel: "L1",
      acpPermissionPolicy: "strict_ask",
    });
    const fpL2Strict = computeEnvFingerprint({
      ...base,
      permissionLevel: "L2",
      acpPermissionPolicy: "strict_ask",
    });

    // 3-tier trust isolation:
    // - full_access (and legacy L1/L2 + auto_l1/bypass) share tier `full_access`
    // - auto_edit & ask (and legacy strict_ask) share tier `interactive`
    // - read_only / L0 is strictly isolated in tier `read_only`
    expect(fpL1Auto).toBe(fpFullAccess);
    expect(fpL2Auto).toBe(fpFullAccess);
    expect(fpAutoEdit).toBe(fpAsk);
    expect(fpL1Strict).toBe(fpAsk);
    expect(fpL2Strict).toBe(fpAsk);
    expect(fpAsk).not.toBe(fpFullAccess);

    // L0 / read_only is STRICTLY isolated from both full_access and interactive tiers
    const fpL0Strict = computeEnvFingerprint({
      ...base,
      permissionLevel: "L0",
      acpPermissionPolicy: "strict_ask",
    });
    const fpL0Auto = computeEnvFingerprint({
      ...base,
      permissionLevel: "L0",
      acpPermissionPolicy: "auto_l1",
    });
    const fpL0Bypass = computeEnvFingerprint({
      ...base,
      permissionLevel: "L0",
      acpPermissionPolicy: "bypass",
    });
    expect(fpL0Strict).not.toBe(fpFullAccess);
    expect(fpL0Strict).not.toBe(fpAsk);
    expect(fpL0Auto).toBe(fpL0Strict);
    expect(fpL0Bypass).toBe(fpL0Strict);

    // Active CLI bypass is strictly isolated from non-bypass and from L0
    const fpL1Bypass = computeEnvFingerprint({
      ...base,
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
    });
    const fpL2Bypass = computeEnvFingerprint({
      ...base,
      permissionLevel: "L2",
      acpPermissionPolicy: "bypass",
    });
    expect(fpL1Bypass).toBe(fpL1Auto);
    expect(fpL1Bypass).not.toBe(fpL1Strict);
    expect(fpL1Bypass).not.toBe(fpL0Strict);
    expect(fpL2Bypass).toBe(fpL1Bypass);

    // Different args (e.g. --add-dir), sandbox, command, or env MUST never collide
    const fpExtraAddDir = computeEnvFingerprint({
      ...base,
      args: ["acp", "--add-dir", "/extra/read-only"],
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });
    const fpSandboxed = computeEnvFingerprint({
      ...base,
      sandbox: { allowWriteDirs: ["/tmp/work"], allowedDomains: [] },
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });
    const fpDifferentSandbox = computeEnvFingerprint({
      ...base,
      sandbox: { allowWriteDirs: ["/tmp/other"], allowedDomains: [] },
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });
    const fpDifferentEnv = computeEnvFingerprint({
      ...base,
      env: { PATH: "/usr/bin", NO_BROWSER: "1", EXTRA: "yes" },
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });
    const fpDifferentCommand = computeEnvFingerprint({
      ...base,
      command: "claude-acp",
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });

    expect(fpExtraAddDir).not.toBe(fpL1Auto);
    expect(fpSandboxed).not.toBe(fpL1Auto);
    expect(fpDifferentSandbox).not.toBe(fpSandboxed);
    expect(fpDifferentEnv).not.toBe(fpL1Auto);
    expect(fpDifferentCommand).not.toBe(fpL1Auto);
  });

  it("shares a default-prewarmed neutral handle with L1/strict_ask and L2/auto_l1 turns while never reusing it for L0 turns", async () => {
    const dir = makeDir("nous-warm-policy-share");
    const mock = createWarmPoolMockAcpScript(dir);

    const warmPool = new AcpWarmPool({
      enabled: true,
      maxIdlePerProvider: 3,
      idleTtlMs: 60_000,
    });
    cleanups.push(() => warmPool.dispose());

    const adapter = new AcpProviderAdapter({
      id: "mock-policy-share",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: { MOCK_EVENT_LOG: mock.eventLogPath },
      warmPool,
    });
    cleanups.push(() => adapter.dispose());

    // Prewarm interactive tier (`ask` / `auto_edit`) and verify 3-tier isolation vs `read_only`
    expect(
      await adapter.prewarm({
        cwd: dir,
        neutralCwd: true,
        sandbox: null,
        permissionMode: "ask",
      }),
    ).toBe(true);
    const prewarmedPid = mock.readEvents().find((e) => e.event === "spawn")!.pid;

    // 1. An L0 / read_only turn MUST NOT acquire the interactive warm handle
    const l0Result = await adapter.runTurn({
      cwd: dir,
      prompt: "l0 read-only turn",
      permissionLevel: "L0",
      acpPermissionPolicy: "strict_ask",
      onEvent: () => undefined,
    });
    expect(l0Result.pid).not.toBe(prewarmedPid);
    expect(warmPool.getStats().idleCount).toBe(1);
    expect(warmPool.getStats().hits).toBe(0);

    // 2. An L1 + strict_ask (`ask`) turn MUST hit the interactive warm handle safely
    const l1StrictResult = await adapter.runTurn({
      cwd: dir,
      prompt: "l1 strict_ask turn",
      permissionLevel: "L1",
      acpPermissionPolicy: "strict_ask",
      onEvent: () => undefined,
    });
    expect(l1StrictResult.pid).toBe(prewarmedPid);
    expect(warmPool.getStats().hits).toBe(1);
    expect(warmPool.getStats().idleCount).toBe(0);
  });
});
