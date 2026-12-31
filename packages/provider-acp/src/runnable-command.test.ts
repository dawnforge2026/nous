import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, resolveRunnableProviderCommand } from "./index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Minimal pure-Node JSON-RPC NDJSON ACP mock server (zero dependencies) so we can
 * verify spawning a real `.js` file with mode 0644 (non-executable) works cleanly
 * via AcpProviderAdapter without EACCES.
 */
const MINIMAL_FAKE_ACP_JS = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        agentInfo: { name: "fake-js-acp", version: "0.0.1" },
      },
    });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess_nonexec_1" },
    });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "NON_EXEC_JS_SPAWN_OK" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;

describe("resolveRunnableProviderCommand & non-executable .js provider spawn defense-in-depth", () => {
  it("wraps .js/.mjs/.cjs with process.execPath on win32 or when POSIX X_OK fails with EACCES", () => {
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });

    // Non-executable .js on POSIX wraps with execPath
    expect(
      resolveRunnableProviderCommand("/opt/provider/cli.js", ["--flag"], {
        platform: "linux",
        execPath: "/usr/bin/node",
        existsSyncFn: () => true,
        accessSyncFn: () => {
          throw eacces;
        },
      }),
    ).toEqual({
      command: "/usr/bin/node",
      args: ["/opt/provider/cli.js", "--flag"],
    });

    // Non-executable .mjs and .cjs also wrap
    expect(
      resolveRunnableProviderCommand("/opt/provider/entry.mjs", [], {
        platform: "darwin",
        execPath: "/usr/local/bin/node",
        existsSyncFn: () => true,
        accessSyncFn: () => {
          throw eacces;
        },
      }),
    ).toEqual({
      command: "/usr/local/bin/node",
      args: ["/opt/provider/entry.mjs"],
    });

    // Executable .js on POSIX is NOT wrapped unnecessarily
    expect(
      resolveRunnableProviderCommand("/opt/provider/cli.js", ["--flag"], {
        platform: "linux",
        execPath: "/usr/bin/node",
        existsSyncFn: () => true,
        accessSyncFn: () => undefined,
      }),
    ).toEqual({
      command: "/opt/provider/cli.js",
      args: ["--flag"],
    });

    // On win32, .js/.cjs/.mjs ALWAYS wraps with process.execPath
    expect(
      resolveRunnableProviderCommand("C:\\nous\\dist\\cli.js", ["--flag"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\nous\\dist\\cli.js", "--flag"],
    });

    // Non-JS binaries are untouched
    expect(
      resolveRunnableProviderCommand("/usr/local/bin/codex-acp", ["--stdio"], {
        platform: "linux",
        execPath: "/usr/bin/node",
        existsSyncFn: () => true,
        accessSyncFn: () => {
          throw eacces;
        },
      }),
    ).toEqual({
      command: "/usr/local/bin/codex-acp",
      args: ["--stdio"],
    });
  });

  it("spawns a real 0644 non-executable .cjs ACP provider script cleanly in both runTurn and probeNativeCapabilities", async () => {
    const dir = makeTempDir("nous-nonexec-acp-");
    const scriptPath = join(dir, "fake-acp.cjs");
    writeFileSync(scriptPath, MINIMAL_FAKE_ACP_JS, "utf-8");
    if (process.platform !== "win32") {
      chmodSync(scriptPath, 0o644);
    }

    const adapter = new AcpProviderAdapter({
      id: "fake-nonexec-acp",
      command: scriptPath,
      args: [],
      initializeTimeoutMs: 10_000,
      setupRpcTimeoutMs: 10_000,
      idleTimeoutMs: 30_000,
    });

    try {
      // 1. Probe spawn path succeeds without EACCES
      const probe = await adapter.probeNativeCapabilities({
        cwd: dir,
        waitForCommandsMs: 100,
      });
      expect(probe).not.toBeNull();

      // 2. Session spawn path succeeds without EACCES
      const events: CanonicalTurnEvent[] = [];
      const res = await adapter.runTurn({
        runId: "run_nonexec_1",
        cwd: dir,
        prompt: "hello",
        onEvent: (e) => events.push(e),
      });
      expect(res.stopReason).toBe("end_turn");
      expect(res.finalText).toContain("NON_EXEC_JS_SPAWN_OK");
    } finally {
      await adapter.dispose();
    }
  }, 20_000);
});
