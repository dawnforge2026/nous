import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProviderAdapter, canUseNativeAcpFork } from "./index.js";

function writeMockForkAgentScript(dir: string): string {
  const scriptPath = join(dir, "mock-fork-acp.mjs");
  writeFileSync(
    scriptPath,
    `
import { createInterface } from "node:readline";

const supportFork = process.env.MOCK_SUPPORT_FORK === "1";
const failFork = process.env.MOCK_FAIL_FORK === "1";
let seq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            resume: {},
            ...(supportFork ? { fork: {} } : {}),
          },
        },
        agentInfo: { name: "mock-fork-acp", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "session/new") {
    seq += 1;
    send({ jsonrpc: "2.0", id, result: { sessionId: "native_src_" + seq } });
    return;
  }

  if (method === "session/fork") {
    if (failFork) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "session/fork failed by mock" },
      });
      return;
    }
    seq += 1;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "native_fork_" + params.sessionId + "_" + seq,
      },
    });
    return;
  }

  if (method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ack:" + params.sessionId },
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
  return scriptPath;
}

describe("@nous/provider-acp session/fork (Wave 2B)", () => {
  const tempDirs: string[] = [];
  const adapters: AcpProviderAdapter[] = [];

  function mkDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const a of adapters.splice(0)) {
      await a.dispose();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("canUseNativeAcpFork enforces nativeSessionRef, latest-turn, and capability gates", () => {
    expect(
      canUseNativeAcpFork({
        supportsNativeFork: true,
        nativeSessionRef: "s1",
        atTurn: 3,
        currentTurn: 3,
      }),
    ).toEqual({ allowed: true });

    expect(
      canUseNativeAcpFork({
        supportsNativeFork: true,
        nativeSessionRef: null,
        atTurn: 3,
        currentTurn: 3,
      }),
    ).toEqual({ allowed: false, reason: "no_native_session_ref" });

    expect(
      canUseNativeAcpFork({
        supportsNativeFork: true,
        nativeSessionRef: "s1",
        atTurn: 1,
        currentTurn: 3,
      }),
    ).toEqual({ allowed: false, reason: "historical_turn_fork" });

    expect(
      canUseNativeAcpFork({
        supportsNativeFork: false,
        nativeSessionRef: "s1",
        atTurn: 3,
        currentTurn: 3,
      }),
    ).toEqual({ allowed: false, reason: "provider_unsupported" });
  });

  it("invokes native ACP session/fork at latest turn and falls back to continuity_brief on historical turns", async () => {
    const dir = mkDir("nous-acp-fork-native");
    const script = writeMockForkAgentScript(dir);
    const adapter = new AcpProviderAdapter({
      id: "mock-fork-native",
      command: process.execPath,
      args: [script],
      extraEnv: { MOCK_SUPPORT_FORK: "1" },
    });
    adapters.push(adapter);

    // 1. Native fork at latest turn succeeds
    const nativeRes = await adapter.forkSession({
      cwd: dir,
      nativeSessionRef: "native_src_1",
      atTurn: 2,
      currentTurn: 2,
    });
    expect(nativeRes.strategy).toBe("native_acp");
    expect(nativeRes.nativeSessionRef).toMatch(/^native_fork_native_src_1_/);

    // 2. Historical turn fork gracefully degrades to continuity_brief without mutating native ref
    const histRes = await adapter.forkSession({
      cwd: dir,
      nativeSessionRef: "native_src_1",
      atTurn: 1,
      currentTurn: 2,
    });
    expect(histRes).toEqual({
      strategy: "continuity_brief",
      nativeSessionRef: null,
      reason: "historical_turn_fork",
    });
  });

  it("gracefully degrades to continuity_brief when provider lacks session/fork capability or rejects RPC", async () => {
    const dir = mkDir("nous-acp-fork-fallback");
    const script = writeMockForkAgentScript(dir);

    const unsupported = new AcpProviderAdapter({
      id: "mock-no-fork",
      command: process.execPath,
      args: [script],
      extraEnv: { MOCK_SUPPORT_FORK: "0" },
    });
    adapters.push(unsupported);

    const res1 = await unsupported.forkSession({
      cwd: dir,
      nativeSessionRef: "native_src_1",
      atTurn: 1,
      currentTurn: 1,
    });
    expect(res1).toEqual({
      strategy: "continuity_brief",
      nativeSessionRef: null,
      reason: "provider_unsupported",
    });

    const failing = new AcpProviderAdapter({
      id: "mock-fail-fork",
      command: process.execPath,
      args: [script],
      extraEnv: { MOCK_SUPPORT_FORK: "1", MOCK_FAIL_FORK: "1" },
    });
    adapters.push(failing);

    const res2 = await failing.forkSession({
      cwd: dir,
      nativeSessionRef: "native_src_1",
      atTurn: 1,
      currentTurn: 1,
    });
    expect(res2.strategy).toBe("continuity_brief");
    expect(res2.nativeSessionRef).toBeNull();
    expect(res2.reason).toContain("native_fork_failed");
  });
});
