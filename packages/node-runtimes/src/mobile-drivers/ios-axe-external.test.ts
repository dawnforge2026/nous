import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  AxeServeClient,
  IosCliAdapter,
  resolveExternalAxeBinary,
  type SafeSubprocessResult,
} from "../mobile-hot-driver.js";

function createFakeAxeProcess(
  pid: number,
  onRequest: (req: { id: number; method: string; params: Record<string, unknown> }, reply: (obj: unknown) => void) => void,
): { child: ChildProcess; markClosed: () => void } {
  const emitter = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: () => boolean;
  };
  emitter.pid = pid;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();

  let inBuf = "";
  emitter.stdin.on("data", (chunk: Buffer) => {
    inBuf += chunk.toString("utf8");
    let idx = inBuf.indexOf("\n");
    while (idx >= 0) {
      const line = inBuf.slice(0, idx).trim();
      inBuf = inBuf.slice(idx + 1);
      if (line) {
        const parsed = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
        onRequest(parsed, (obj) => {
          const raw = `${JSON.stringify(obj)}\n`;
          // Fragment output across two writes to verify line framing
          const mid = Math.max(1, Math.floor(raw.length / 2));
          emitter.stdout.write(raw.slice(0, mid));
          setTimeout(() => {
            if (!emitter.stdout.destroyed) {
              emitter.stdout.write(raw.slice(mid));
            }
          }, 2);
        });
      }
      idx = inBuf.indexOf("\n");
    }
  });

  const markClosed = () => {
    if (emitter.exitCode !== null) return;
    emitter.exitCode = 0;
    emitter.emit("exit", 0, null);
    emitter.emit("close", 0, null);
  };
  emitter.kill = () => {
    markClosed();
    return true;
  };

  return { child: emitter as unknown as ChildProcess, markClosed };
}

describe("iOS Simulator Fast Path (Unicode simctl pbcopy + AxeServeClient stdio broker)", () => {
  const activeClients: Array<{ close?: () => Promise<void>; dispose?: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const c of activeClients.splice(0)) {
      await c.close?.();
      await c.dispose?.();
    }
  });

  it("enforces strict opt-in for external axe binary (never auto-enables without NOUS_IOS_AXE_BIN / axeBin)", () => {
    // Even if `axe` is on PATH, default with NOUS_IOS_AXE_BIN unset MUST return null (MIT simctl/idb default)
    expect(
      resolveExternalAxeBinary({
        env: {},
        findOnPath: (name) => (name === "axe" ? "/opt/homebrew/bin/axe" : null),
      }),
    ).toBeNull();

    // Opt-in via NOUS_IOS_AXE_BIN=1 resolves `axe` on PATH
    expect(
      resolveExternalAxeBinary({
        env: { NOUS_IOS_AXE_BIN: "1" },
        findOnPath: (name) => (name === "axe" ? "/opt/homebrew/bin/axe" : null),
      }),
    ).toBe("/opt/homebrew/bin/axe");

    // Opt-in via explicit path checks fileExists
    expect(
      resolveExternalAxeBinary({
        env: { NOUS_IOS_AXE_BIN: "/custom/bin/axe" },
        fileExists: (p) => p === "/custom/bin/axe",
      }),
    ).toBe("/custom/bin/axe");

    // Absent binary returns null cleanly
    expect(
      resolveExternalAxeBinary({
        env: { NOUS_IOS_AXE_BIN: "/missing/axe" },
        fileExists: () => false,
      }),
    ).toBeNull();
  });

  it("speaks newline-delimited JSON-lines over stdio with AxeServeClient, auto-reaps on idle, and cleans up via killProcessTree", async () => {
    const received: Array<{ method: string; params: Record<string, unknown> }> = [];
    const killed: number[] = [];
    let activeMock: { markClosed: () => void } | null = null;

    const client = new AxeServeClient({
      udid: "SIM-UDID-AXE-1",
      axeBin: "/usr/local/bin/axe",
      fileExists: () => true,
      idleTtlMs: 90,
      spawnProcess: (_cmd, args) => {
        expect(args).toEqual(["serve", "--udid", "SIM-UDID-AXE-1"]);
        const mock = createFakeAxeProcess(70_100, (req, reply) => {
          received.push({ method: req.method, params: req.params });
          if (req.method === "describe_ui") {
            reply({ id: req.id, ok: true, result: [{ type: "Button", AXLabel: "Go" }] });
            return;
          }
          reply({ id: req.id, ok: true, result: null });
        });
        activeMock = mock;
        return mock.child;
      },
      killTree: async (pid) => {
        killed.push(pid);
        activeMock?.markClosed();
      },
    });
    activeClients.push(client);

    expect(client.isAvailable()).toBe(true);
    await client.tap(100, 200);
    await client.doubleTap(150, 250);
    await client.swipe(10, 500, 10, 100, { durationSec: 0.25 });
    await client.typeText("你好世界 🚀");
    await client.pressButton("HOME");
    await client.pressKey(40);
    await client.keyCombo([227], 25);
    const tree = await client.describeAll();

    expect(tree).toEqual([{ type: "Button", AXLabel: "Go" }]);
    expect(received.map((r) => r.method)).toEqual([
      "tap",
      "double_tap",
      "swipe",
      "type",
      "button",
      "key",
      "key_combo",
      "describe_ui",
    ]);
    expect(client.isRunning()).toBe(true);

    // Wait past idleTtlMs -> automatically reaps child via killProcessTree
    await new Promise((r) => setTimeout(r, 150));
    expect(killed).toEqual([70_100]);
    expect(client.isRunning()).toBe(false);
  });

  it("uses xcrun simctl pbcopy + Cmd+V paste fallback for non-ASCII Unicode text in idbTypeText and falls back cleanly when axe is absent", async () => {
    const calls: Array<{ cmd: string; args: string[]; input?: string | Buffer }> = [];
    let failIdbKeyCombo = false;

    const iosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: "/usr/local/bin/idb",
      osascriptBin: "/usr/bin/osascript",
      axeBin: null,
      runSubprocess: async (cmd, args, opts): Promise<SafeSubprocessResult> => {
        calls.push({ cmd, args: [...args], ...(opts?.input !== undefined ? { input: opts.input } : {}) });
        if (cmd === "/usr/local/bin/idb" && args[1] === "key-combo" && failIdbKeyCombo) {
          return { exitCode: 2, stdout: "", stderr: "invalid choice: 'key-combo'" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    activeClients.push(iosCli);

    expect(iosCli.hasAxe()).toBe(false);

    // Pure ASCII stays on direct `idb ui text`
    await iosCli.idbTypeText("SIM-1", "hello ascii");
    expect(calls).toEqual([
      { cmd: "/usr/local/bin/idb", args: ["ui", "text", "--udid", "SIM-1", "hello ascii"] },
    ]);

    // CJK / Unicode triggers `xcrun simctl pbcopy` + Cmd+V paste
    calls.length = 0;
    await iosCli.idbTypeText("SIM-1", "你好 Nous 🎉");
    expect(calls).toEqual([
      { cmd: "/usr/bin/xcrun", args: ["simctl", "pbcopy", "SIM-1"], input: "你好 Nous 🎉" },
      { cmd: "/usr/local/bin/idb", args: ["ui", "key-combo", "--udid", "SIM-1", "227", "25"] },
    ]);

    // When standard fb-idb lacks `key-combo`, falls back cleanly to macOS osascript Cmd+V
    calls.length = 0;
    failIdbKeyCombo = true;
    await iosCli.idbTypeText("SIM-1", "日本語テスト");
    expect(calls[0]).toEqual({
      cmd: "/usr/bin/xcrun",
      args: ["simctl", "pbcopy", "SIM-1"],
      input: "日本語テスト",
    });
    expect(calls[1]).toEqual({
      cmd: "/usr/local/bin/idb",
      args: ["ui", "key-combo", "--udid", "SIM-1", "227", "25"],
    });
    expect(calls[2]).toEqual({
      cmd: "/usr/bin/osascript",
      args: ["-e", 'tell application "System Events" to keystroke "v" using command down'],
    });
  });

  it("tightens default idbDoubleTap by overlapping slow cold CLI spawns and falls back from broken axe to idb", async () => {
    const startTimes: number[] = [];
    const slowIdbCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: "/usr/local/bin/idb",
      runSubprocess: async (): Promise<SafeSubprocessResult> => {
        startTimes.push(Date.now());
        await new Promise((r) => setTimeout(r, 150));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    activeClients.push(slowIdbCli);

    await slowIdbCli.idbDoubleTap("SIM-SLOW", 100, 200);
    expect(startTimes).toHaveLength(2);
    // Second tap started ~80ms after first (overlapping the 150ms cold spawn, well under 150ms!)
    expect(startTimes[1]! - startTimes[0]!).toBeLessThan(140);

    // When opted-in axe client errors, IosCliAdapter transparently falls back to idb CLI
    const idbFallbackCalls: string[][] = [];
    let brokenAxeMock: { markClosed: () => void } | null = null;
    const axeFallbackCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: "/usr/local/bin/idb",
      axeClientFactory: (udid) =>
        new AxeServeClient({
          udid,
          axeBin: "/usr/local/bin/axe",
          fileExists: () => true,
          spawnProcess: () => {
            const mock = createFakeAxeProcess(70_200, (req, reply) => {
              reply({ id: req.id, ok: false, error: { message: "axe crashed" } });
            });
            brokenAxeMock = mock;
            return mock.child;
          },
          killTree: async () => {
            brokenAxeMock?.markClosed();
          },
        }),
      runSubprocess: async (_cmd, args): Promise<SafeSubprocessResult> => {
        idbFallbackCalls.push([...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    activeClients.push(axeFallbackCli);

    await axeFallbackCli.idbTap("SIM-FALLBACK", 50, 60);
    expect(idbFallbackCalls).toEqual([["ui", "tap", "--udid", "SIM-FALLBACK", "50", "60"]]);
  });
});
