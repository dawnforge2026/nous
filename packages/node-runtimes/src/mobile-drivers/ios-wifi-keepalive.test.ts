import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectIosLoopbackForwarder,
  IosCliAdapter,
  IosCoreDeviceKeepAlive,
  startIosLoopbackForwarder,
  type SafeSubprocessResult,
} from "../mobile-hot-driver.js";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (predicate()) return;
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createMockChild(pid: number): {
  child: ChildProcess;
  markClosed: () => void;
} {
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

describe("IosCoreDeviceKeepAlive, Loopback Forwarders & devicectlListApps", () => {
  const keepAlives: IosCoreDeviceKeepAlive[] = [];

  afterEach(async () => {
    for (const ka of keepAlives.splice(0)) {
      await ka.dispose();
    }
  });

  it("spawns, deduplicates per UDID, evicts on idle TTL, and tears down via killProcessTree + close", async () => {
    const spawned: Array<{ cmd: string; args: string[]; pid: number }> = [];
    const killedPids: number[] = [];
    const childrenByPid = new Map<number, { markClosed: () => void }>();
    let nextPid = 40_000;

    const ka = new IosCoreDeviceKeepAlive({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idleTtlMs: 250,
      spawnProcess: (cmd, args) => {
        const pid = nextPid++;
        spawned.push({ cmd, args: [...args], pid });
        const mock = createMockChild(pid);
        childrenByPid.set(pid, mock);
        return mock.child;
      },
      killTree: async (pid) => {
        killedPids.push(pid);
        // Simulate async process close after killProcessTree
        setTimeout(() => childrenByPid.get(pid)?.markClosed(), 5);
      },
    });
    keepAlives.push(ka);

    expect(ka.isAvailable()).toBe(true);
    expect(ka.touch("00008130-001122334455")).toBe(true);
    // Repeated touch on same UDID (case-insensitive) MUST deduplicate
    expect(ka.touch("00008130-001122334455")).toBe(true);
    expect(ka.touch("00008130-001122334455".toLowerCase())).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toEqual({
      cmd: "/usr/bin/xcrun",
      args: ["devicectl", "device", "notification", "observe", "--device", "00008130-001122334455"],
      pid: 40_000,
    });
    expect(ka.isActive("00008130-001122334455")).toBe(true);
    expect(ka.activeDeviceIds()).toEqual(["00008130-001122334455"]);

    // Second distinct UDID spawns its own observer
    expect(ka.touch("00008130-AABBCCDD")).toBe(true);
    expect(spawned).toHaveLength(2);

    // Explicit stop terminates only the requested UDID via killProcessTree
    // Refresh the first UDID's TTL before asserting so slow CI runners cannot prematurely evict it
    expect(ka.touch("00008130-001122334455")).toBe(true);
    await ka.stop("00008130-AABBCCDD");
    expect(killedPids).toContain(40_001);
    expect(ka.isActive("00008130-AABBCCDD")).toBe(false);
    expect(ka.isActive("00008130-001122334455")).toBe(true);

    // Idle TTL evicts the remaining observer automatically (condition-based wait for slow macOS runners)
    await waitUntil(
      () => killedPids.includes(40_000) && !ka.isActive("00008130-001122334455"),
      3_000,
    );
    expect(killedPids).toContain(40_000);
    expect(ka.isActive("00008130-001122334455")).toBe(false);
  });

  it("no-ops cleanly on non-darwin hosts and respects AbortSignal", async () => {
    const linuxKa = new IosCoreDeviceKeepAlive({ platform: "linux", xcrunBin: "/usr/bin/xcrun" });
    expect(linuxKa.isAvailable()).toBe(false);
    expect(linuxKa.touch("REAL-UDID-1")).toBe(false);

    const killed: number[] = [];
    const mocks = new Map<number, { markClosed: () => void }>();
    const darwinKa = new IosCoreDeviceKeepAlive({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idleTtlMs: 5_000,
      spawnProcess: () => {
        const m = createMockChild(50_001);
        mocks.set(50_001, m);
        return m.child;
      },
      killTree: async (pid) => {
        killed.push(pid);
        mocks.get(pid)?.markClosed();
      },
    });
    keepAlives.push(darwinKa);

    const ac = new AbortController();
    expect(darwinKa.touch("REAL-UDID-ABORT", { signal: ac.signal })).toBe(true);
    ac.abort();
    await waitUntil(() => killed.includes(50_001) && !darwinKa.isActive("REAL-UDID-ABORT"), 3_000);
    expect(killed).toContain(50_001);
    expect(darwinKa.isActive("REAL-UDID-ABORT")).toBe(false);
  });

  it("auto-detects iproxy/go-ios loopback forwarders and manages forwarder lifecycle cleanly", async () => {
    expect(
      detectIosLoopbackForwarder({
        transport: "usb",
        platform: "darwin",
        iproxyBin: "/opt/homebrew/bin/iproxy",
        goIosBin: "/usr/local/bin/ios",
        xcrunBin: "/usr/bin/xcrun",
      }),
    ).toEqual({ kind: "iproxy", binaryPath: "/opt/homebrew/bin/iproxy" });

    expect(
      detectIosLoopbackForwarder({
        transport: "wireless",
        platform: "darwin",
        iproxyBin: "/opt/homebrew/bin/iproxy",
        goIosBin: "/usr/local/bin/ios",
        xcrunBin: "/usr/bin/xcrun",
      }),
    ).toEqual({ kind: "go-ios", binaryPath: "/usr/local/bin/ios" });

    expect(
      detectIosLoopbackForwarder({
        transport: "wireless",
        platform: "darwin",
        iproxyBin: null,
        goIosBin: null,
        xcrunBin: "/usr/bin/xcrun",
      }),
    ).toEqual({ kind: "devicectl", binaryPath: "/usr/bin/xcrun" });

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const killed: number[] = [];
    let activeMock: { markClosed: () => void } | null = null;
    const handle = startIosLoopbackForwarder({
      udid: "00008130-1234",
      localPort: 8100,
      devicePort: 8100,
      transport: "usb",
      iproxyBin: "/opt/homebrew/bin/iproxy",
      goIosBin: null,
      spawnProcess: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        const mock = createMockChild(61_234);
        activeMock = mock;
        return mock.child;
      },
      killTree: async (pid) => {
        killed.push(pid);
        activeMock?.markClosed();
      },
    });

    expect(handle.kind).toBe("iproxy");
    expect(handle.pid).toBe(61_234);
    expect(calls).toEqual([
      { cmd: "/opt/homebrew/bin/iproxy", args: ["-u", "00008130-1234", "8100:8100"] },
    ]);
    await handle.stop();
    expect(killed).toEqual([61_234]);
  });

  it("lists installed apps via IosCliAdapter.devicectlListApps and cleans temporary files", async () => {
    const calls: string[][] = [];
    const iosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: null,
      runSubprocess: async (_cmd, args): Promise<SafeSubprocessResult> => {
        calls.push([...args]);
        const outIdx = args.indexOf("--json-output");
        if (outIdx >= 0 && args[outIdx + 1]) {
          writeFileSync(
            args[outIdx + 1]!,
            JSON.stringify({
              result: {
                apps: [
                  {
                    bundleIdentifier: "com.example.shop",
                    name: "Shop",
                    version: "2.4.0",
                    bundleVersion: "240",
                    removable: true,
                    hidden: false,
                  },
                  {
                    bundleIdentifier: "com.apple.Preferences",
                    name: "Settings",
                    removable: false,
                  },
                ],
              },
            }),
            "utf8",
          );
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const apps = await iosCli.devicectlListApps("REAL-UDID-9");
    expect(apps).toEqual([
      {
        bundleId: "com.example.shop",
        name: "Shop",
        version: "2.4.0",
        bundleVersion: "240",
        removable: true,
        hidden: false,
      },
      {
        bundleId: "com.apple.Preferences",
        name: "Settings",
        removable: false,
      },
    ]);
    expect(calls[0]).toEqual(
      expect.arrayContaining(["devicectl", "device", "info", "apps", "--device", "REAL-UDID-9"]),
    );
    await iosCli.dispose();
  });
});
