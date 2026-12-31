import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractJsonObjectMessages,
  HARMONY_HYPIUM_HELPER_MODULE,
  HarmonyHdcAdapter,
  HarmonyUitestDaemonClient,
  parseStaleHarmonyUitestPids,
  reapStaleHarmonyUitestProcesses,
} from "../mobile-harmony-driver.js";

function createMockChild(pid: number): { child: ChildProcess; markClosed: () => void } {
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

describe("HarmonyUitestDaemonClient (:8012 JSON-RPC) & Stale PID Reaper", () => {
  const servers: Server[] = [];
  const daemons: HarmonyUitestDaemonClient[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of daemons.splice(0)) {
      await d.dispose();
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  interface MockHypiumRequest {
    module: string;
    method: string;
    params: {
      api: string;
      this?: string | null;
      args: unknown[];
      message_type?: string;
    };
    request_id: string;
  }

  async function startMockUitestDaemon(opts?: {
    onRpc?: (req: MockHypiumRequest) => { result?: unknown; exception?: unknown; error?: unknown };
    echoId?: boolean;
    trailingNewline?: boolean;
    fragmentResponse?: boolean;
  }): Promise<{ port: number; requests: MockHypiumRequest[] }> {
    const requests: MockHypiumRequest[] = [];
    const echoId = opts?.echoId ?? true;
    const trailingNewline = opts?.trailingNewline ?? true;
    const fragmentResponse = opts?.fragmentResponse ?? true;

    const server = createServer((socket: Socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as MockHypiumRequest;
            requests.push(req);
            const custom = opts?.onRpc?.(req);
            let payload: Record<string, unknown>;
            if (custom) {
              payload = {
                ...(echoId ? { request_id: req.request_id } : {}),
                ...custom,
              };
            } else {
              const result =
                req.method === "callHypiumApi" && req.params.api === "Driver.create"
                  ? "Driver#0"
                  : req.method === "Captures" && req.params.api === "captureLayout"
                    ? JSON.stringify({
                        attributes: {
                          type: "root",
                          bundleName: "com.example.hmos.fast",
                          bounds: "[0,0][1080,2406]",
                        },
                        children: [],
                      })
                    : { ok: true };
              payload = {
                ...(echoId ? { id: Number(req.request_id) } : {}),
                result,
              };
            }
            const resp = `${JSON.stringify(payload)}${trailingNewline ? "\n" : ""}`;
            if (fragmentResponse) {
              const half = Math.max(1, Math.floor(resp.length / 2));
              socket.write(resp.slice(0, half));
              setTimeout(() => {
                if (!socket.destroyed) socket.write(resp.slice(half));
              }, 2);
            } else {
              socket.write(resp);
            }
          }
          idx = buf.indexOf("\n");
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock uitest daemon");
    return { port: addr.port, requests };
  }

  it("enforces loopback-only host and parses/reaps stale uitest start-daemon PIDs safely", async () => {
    expect(() => new HarmonyUitestDaemonClient({ host: "10.0.0.9" })).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );

    const psEfOutput = [
      "UID        PID  PPID C STIME TTY          TIME CMD",
      "shell     1234     1 0 03:10 ?        00:00:01 uitest start-daemon singleness",
      "shell     2345     1 0 03:11 ?        00:00:00 /system/bin/uitest start-daemon",
      "shell     3456  2345 0 03:12 ?        00:00:00 grep uitest",
      "shell     4567     1 0 03:12 ?        00:00:00 uitest uiInput click 10 20",
      "root         1     0 0 01:00 ?        00:00:05 /init",
    ].join("\n");

    expect(parseStaleHarmonyUitestPids(psEfOutput)).toEqual([1234, 2345]);

    const hdcCalls: string[][] = [];
    const reaped = await reapStaleHarmonyUitestProcesses("FMR0224912000123", {
      hdcBin: "/opt/hdc/hdc",
      runSubprocess: async (_cmd, args) => {
        hdcCalls.push([...args]);
        if (args.includes("ps")) {
          return { exitCode: 0, stdout: psEfOutput, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(reaped).toEqual({ killedPids: [1234, 2345] });
    expect(hdcCalls).toEqual([
      ["-t", "FMR0224912000123", "shell", "ps", "-ef"],
      ["-t", "FMR0224912000123", "shell", "kill", "-9", "1234", "2345"],
    ]);
  });

  it("speaks Hypium callHypiumApi & Captures/captureLayout wire envelopes, parses responses with or without id/newline, surfaces exception, and auto-evicts on idle", async () => {
    // 1. Balanced JSON object framing (no trailing newline, nested braces in strings, back-to-back objects)
    const framed = extractJsonObjectMessages(
      '{"result":{"text":"a { } \\" \\\\ } b"}}{"result":"Driver#0"}{"partial":',
    );
    expect(framed.messages).toEqual([
      '{"result":{"text":"a { } \\" \\\\ } b"}}',
      '{"result":"Driver#0"}',
    ]);
    expect(framed.remainder).toBe('{"partial":');

    // 2. Real-device style server: NO echoed id/request_id AND NO trailing newline
    const mock = await startMockUitestDaemon({
      echoId: false,
      trailingNewline: false,
      fragmentResponse: true,
      onRpc: (req) => {
        if (req.method === "callHypiumApi" && req.params.api === "Driver.create") {
          return { result: "Driver#0" };
        }
        if (req.method === "callHypiumApi" && req.params.api === "Driver.getDisplaySize") {
          return { result: { x: 1080, y: 2406 } };
        }
        if (req.method === "Captures" && req.params.api === "captureLayout") {
          return {
            result: JSON.stringify({
              attributes: {
                type: "root",
                bundleName: "com.example.hmos.live",
                bounds: "[0,0][1080,2406]",
                text: "中文 {braces} \"quoted\"",
              },
              children: [],
            }),
          };
        }
        return { result: true };
      },
    });
    const daemon = new HarmonyUitestDaemonClient({
      host: "127.0.0.1",
      idleTtlMs: 120,
    });
    daemons.push(daemon);

    const driverRef = await daemon.connectToLoopbackPort("FMR-001", mock.port);
    expect(driverRef).toBe("Driver#0");
    expect(daemon.isConnected("FMR-001")).toBe(true);
    expect(daemon.getDriverRef("FMR-001")).toBe("Driver#0");

    // Concurrent calls are serialized per session so FIFO matching without request_id stays exact
    const [, , , , , , , displaySize, layout] = await Promise.all([
      daemon.click("FMR-001", 100, 200),
      daemon.doubleClick("FMR-001", 120, 220),
      daemon.longClick("FMR-001", 140, 240),
      daemon.swipe("FMR-001", 500, 1500, 500, 500, 2000),
      daemon.inputText("FMR-001", 200, 400, "你好 Harmony"),
      daemon.pressBack("FMR-001"),
      daemon.pressHome("FMR-001"),
      daemon.getDisplaySize("FMR-001"),
      daemon.captureLayout("FMR-001"),
    ]);

    expect(displaySize).toEqual({ width: 1080, height: 2406 });
    expect(layout).toMatchObject({
      attributes: {
        type: "root",
        bundleName: "com.example.hmos.live",
        text: '中文 {braces} "quoted"',
      },
    });

    // Verify exact Hypium helper envelopes on the wire
    expect(mock.requests.every((r) => r.module === HARMONY_HYPIUM_HELPER_MODULE)).toBe(true);
    expect(
      mock.requests.map((r) => ({
        method: r.method,
        api: r.params.api,
        target: r.params.this,
        args: r.params.args,
        messageType: r.params.message_type,
      })),
    ).toEqual([
      { method: "callHypiumApi", api: "Driver.create", target: null, args: [], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.click", target: "Driver#0", args: [100, 200], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.doubleClick", target: "Driver#0", args: [120, 220], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.longClick", target: "Driver#0", args: [140, 240], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.swipe", target: "Driver#0", args: [500, 1500, 500, 500, 2000], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.inputText", target: "Driver#0", args: [{ x: 200, y: 400 }, "你好 Harmony"], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.pressBack", target: "Driver#0", args: [], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.pressHome", target: "Driver#0", args: [], messageType: "hypium" },
      { method: "callHypiumApi", api: "Driver.getDisplaySize", target: "Driver#0", args: [], messageType: "hypium" },
      { method: "Captures", api: "captureLayout", target: undefined, args: [], messageType: undefined },
    ]);

    // Idle eviction closes socket cleanly
    await new Promise((r) => setTimeout(r, 170));
    expect(daemon.isConnected("FMR-001")).toBe(false);

    // 3. `{"exception": ...}` without id/newline surfaces as DRIVER_UNAVAILABLE
    const excMock = await startMockUitestDaemon({
      echoId: false,
      trailingNewline: false,
      fragmentResponse: false,
      onRpc: (req) =>
        req.params.api === "Driver.create"
          ? { result: "Driver#0" }
          : { exception: { code: 17000002, message: "uitest remote exception" } },
    });
    const excDaemon = new HarmonyUitestDaemonClient({ host: "127.0.0.1" });
    daemons.push(excDaemon);
    await excDaemon.connectToLoopbackPort("FMR-EXC", excMock.port);
    await expect(excDaemon.click("FMR-EXC", 10, 20)).rejects.toMatchObject({
      code: "DRIVER_UNAVAILABLE",
      message: expect.stringContaining("uitest remote exception"),
    });
  });

  it("runs full agent.so SHA-256 verification, stale PID reap, push, fport, start-daemon, and clean teardown", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nous-hmos-daemon-")));
    tempDirs.push(tmp);
    const agentPath = join(tmp, "agent.so");
    const agentBytes = Buffer.from("fake-local-harmony-agent-so");
    writeFileSync(agentPath, agentBytes);
    const goodSha = createHash("sha256").update(agentBytes).digest("hex");

    // 1. Hash mismatch fails closed before pushing
    const badDaemon = new HarmonyUitestDaemonClient({
      hdcBin: "/opt/hdc/hdc",
      agentSoPath: agentPath,
      expectedAgentSha256: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      runSubprocess: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    daemons.push(badDaemon);
    await expect(badDaemon.connect("HMOS-1")).rejects.toThrow(/SHA-256 mismatch/);

    // 2. Full managed connect + click + dispose
    const mock = await startMockUitestDaemon();
    const hdcCalls: string[][] = [];
    const killedPids: number[] = [];
    let mockChild: { markClosed: () => void } | null = null;

    const daemon = new HarmonyUitestDaemonClient({
      hdcBin: "/opt/hdc/hdc",
      agentSoPath: agentPath,
      expectedAgentSha256: goodSha,
      localPort: mock.port,
      runSubprocess: async (_cmd, args) => {
        hdcCalls.push([...args]);
        if (args.includes("ps")) {
          return {
            exitCode: 0,
            stdout: "shell 9876 1 0 03:00 ? 00:00:00 uitest start-daemon singleness\n",
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
      spawnProcess: (_cmd, args) => {
        hdcCalls.push([...args]);
        const m = createMockChild(91_001);
        mockChild = m;
        return m.child;
      },
      killTree: async (pid) => {
        killedPids.push(pid);
        mockChild?.markClosed();
      },
    });
    daemons.push(daemon);

    expect(daemon.isEnabled()).toBe(true);
    await daemon.click("HMOS-1", 320, 640);
    expect(hdcCalls).toEqual([
      ["-t", "HMOS-1", "shell", "ps", "-ef"],
      ["-t", "HMOS-1", "shell", "kill", "-9", "9876"],
      ["-t", "HMOS-1", "file", "send", agentPath, "/data/local/tmp/agent.so"],
      ["-t", "HMOS-1", "shell", "chmod", "+x", "/data/local/tmp/agent.so"],
      ["-t", "HMOS-1", "fport", `tcp:${mock.port}`, "tcp:8012"],
      ["-t", "HMOS-1", "shell", "uitest", "start-daemon", "singleness"],
    ]);
    expect(mock.requests.map((r) => r.params.api)).toEqual(["Driver.create", "Driver.click"]);

    await daemon.dispose();
    expect(killedPids).toEqual([91_001]);
    expect(
      hdcCalls.some((a) => a.join(" ") === `-t HMOS-1 fport rm tcp:${mock.port} tcp:8012`),
    ).toBe(true);

    // 3. Default real-device lifecycle (no custom spawnProcess): `uitest start-daemon singleness`
    //    runs via `runSubprocess`, exits 0 immediately after daemonizing, and connects cleanly!
    const daemonizeMock = await startMockUitestDaemon({ echoId: false, trailingNewline: false });
    const daemonizeCalls: string[][] = [];
    const daemonizeClient = new HarmonyUitestDaemonClient({
      hdcBin: "/opt/hdc/hdc",
      agentSoPath: agentPath,
      expectedAgentSha256: goodSha,
      localPort: daemonizeMock.port,
      runSubprocess: async (_cmd, args) => {
        daemonizeCalls.push([...args]);
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
    });
    daemons.push(daemonizeClient);

    await daemonizeClient.click("HMOS-BG", 50, 80);
    expect(daemonizeCalls).toEqual([
      ["-t", "HMOS-BG", "shell", "ps", "-ef"],
      ["-t", "HMOS-BG", "file", "send", agentPath, "/data/local/tmp/agent.so"],
      ["-t", "HMOS-BG", "shell", "chmod", "+x", "/data/local/tmp/agent.so"],
      ["-t", "HMOS-BG", "fport", `tcp:${daemonizeMock.port}`, "tcp:8012"],
      ["-t", "HMOS-BG", "shell", "uitest", "start-daemon", "singleness"],
    ]);
    expect(daemonizeClient.isConnected("HMOS-BG")).toBe(true);
    expect(daemonizeMock.requests.map((r) => r.params.api)).toEqual([
      "Driver.create",
      "Driver.click",
    ]);

    // 4. Custom spawnProcess exiting 0 immediately (daemonizing) is tolerated cleanly without teardown
    const immediateExitMock = await startMockUitestDaemon({ echoId: false, trailingNewline: false });
    const immediateKilled: number[] = [];
    const immediateClient = new HarmonyUitestDaemonClient({
      hdcBin: "/opt/hdc/hdc",
      agentSoPath: agentPath,
      localPort: immediateExitMock.port,
      runSubprocess: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawnProcess: () => {
        const m = createMockChild(91_002);
        // Simulate immediate exit 0 upon daemonizing
        m.markClosed();
        return m.child;
      },
      killTree: async (pid) => {
        immediateKilled.push(pid);
      },
    });
    daemons.push(immediateClient);

    await immediateClient.click("HMOS-EXIT0", 70, 90);
    expect(immediateClient.isConnected("HMOS-EXIT0")).toBe(true);
    await immediateClient.dispose();
    expect(immediateKilled).toEqual([]);
  });

  it("falls back transparently to hdc shell uitest uiInput when agent.so is unset and always enforces PASSWORD_FIELD_BLOCKED", async () => {
    // 1. Unset agent.so -> standard hdc shell uitest uiInput path with zero daemon overhead
    const fallbackCalls: string[][] = [];
    const standardAdapter = new HarmonyHdcAdapter({
      hdcBin: "/opt/hdc/hdc",
      env: {},
      agentSoPath: null,
      runSubprocess: async (_cmd, args) => {
        fallbackCalls.push([...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(standardAdapter.hasUitestDaemon()).toBe(false);
    await standardAdapter.executeAction("HMOS-STD", { action: "tap", x: 50, y: 60 });
    expect(fallbackCalls).toEqual([
      ["-t", "HMOS-STD", "shell", "uitest", "uiInput", "click", "50", "60"],
    ]);

    // 2. Enabled daemon routes actions via JSON-RPC, still blocks password fields, and falls back to hdc on daemon failure
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nous-hmos-adapter-")));
    tempDirs.push(tmp);
    const agentPath = join(tmp, "agent.so");
    writeFileSync(agentPath, "agent-so-bytes");

    const mock = await startMockUitestDaemon();
    let adapterMockChild: { markClosed: () => void } | null = null;
    const daemonClient = new HarmonyUitestDaemonClient({
      hdcBin: "/opt/hdc/hdc",
      agentSoPath: agentPath,
      localPort: mock.port,
      runSubprocess: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawnProcess: () => {
        const m = createMockChild(92_001);
        adapterMockChild = m;
        return m.child;
      },
      killTree: async () => {
        adapterMockChild?.markClosed();
      },
    });
    daemons.push(daemonClient);

    const adapterCalls: string[][] = [];
    const adapter = new HarmonyHdcAdapter({
      hdcBin: "/opt/hdc/hdc",
      daemonClient,
      runSubprocess: async (_cmd, args) => {
        adapterCalls.push([...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    expect(adapter.hasUitestDaemon()).toBe(true);
    await adapter.executeAction("HMOS-HOT", { action: "tap", x: 111, y: 222 });
    expect(mock.requests.map((r) => r.params.api)).toEqual(["Driver.create", "Driver.click"]);
    expect(adapterCalls).toHaveLength(0);

    // Password field block MUST fire before daemon or hdc
    await expect(
      adapter.executeAction("HMOS-HOT", {
        action: "type_text",
        x: 100,
        y: 200,
        text: "secret",
        targetNode: {
          ref: "@m1",
          role: "TextInput",
          clickable: true,
          enabled: true,
          focused: true,
          isPassword: true,
          bounds: { x: 0, y: 0, width: 100, height: 50 },
        },
      }),
    ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });

    // Even if daemon throws (e.g. broken agent), executeAction falls back cleanly to `hdc shell uitest uiInput`
    const brokenDaemon = new HarmonyUitestDaemonClient({
      hdcBin: null,
      agentSoPath: agentPath,
    });
    daemons.push(brokenDaemon);
    const fbAdapter = new HarmonyHdcAdapter({
      hdcBin: "/opt/hdc/hdc",
      daemonClient: brokenDaemon,
      runSubprocess: async (_cmd, args) => {
        adapterCalls.push([...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await fbAdapter.executeAction("HMOS-FB", { action: "double_tap", x: 88, y: 99 });
    expect(adapterCalls).toEqual([
      ["-t", "HMOS-FB", "shell", "uitest", "uiInput", "doubleClick", "88", "99"],
    ]);
  });
});
