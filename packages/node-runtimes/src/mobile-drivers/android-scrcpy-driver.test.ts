import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AdbWireClient,
  ANDROID_KEYEVENT_ACTION_DOWN,
  ANDROID_KEYEVENT_ACTION_UP,
  ANDROID_MOTIONEVENT_ACTION_DOWN,
  ANDROID_MOTIONEVENT_ACTION_UP,
  AndroidScrcpyHotDriver,
  buildAdbDoubleTapShellCommand,
  buildAdbInputTextShellCommand,
  encodeScrcpyBackOrScreenOn,
  encodeScrcpyInjectKeycode,
  encodeScrcpyInjectScrollEvent,
  encodeScrcpyInjectText,
  encodeScrcpyInjectTouchEvent,
  encodeScrcpySetClipboard,
  SCRCPY_CONTROL_MSG_TYPE,
  SCRCPY_POINTER_ID_GENERIC_FINGER,
} from "../mobile-adb-wire.js";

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

const AMBIENT_MOBILE_DRIVER_ENV_KEYS = [
  "NOUS_HARMONY_AGENT_SO_PATH",
  "NOUS_HARMONY_AGENT_SO_SHA256",
  "NOUS_SCRCPY_SERVER_PATH",
  "NOUS_SCRCPY_SERVER_SHA256",
  "NOUS_SCRCPY_SERVER_VERSION",
] as const;

describe("AndroidScrcpyHotDriver & adb_wire Wave 3 Enhancements", () => {
  const servers: Server[] = [];
  const drivers: AndroidScrcpyHotDriver[] = [];
  const tempDirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    savedEnv.clear();
    for (const key of AMBIENT_MOBILE_DRIVER_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    for (const d of drivers.splice(0)) {
      await d.dispose();
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const key of AMBIENT_MOBILE_DRIVER_ENV_KEYS) {
      const prev = savedEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    savedEnv.clear();
  });

  async function startScrcpyMockServer(
    onData: (chunk: Buffer) => void,
    sendDummyByte = true,
  ): Promise<number> {
    const server = createServer((socket: Socket) => {
      if (sendDummyByte) {
        socket.write(Buffer.from([0x00]));
      }
      socket.on("data", onData);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock scrcpy server");
    return addr.port;
  }

  it("encodes scrcpy v2/v3 binary control packets accurately (big-endian) and enforces loopback host", () => {
    expect(() => new AndroidScrcpyHotDriver({ serial: "SER1", host: "192.168.1.42" })).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );

    // INJECT_TOUCH_EVENT (32 bytes)
    const touchDown = encodeScrcpyInjectTouchEvent({
      action: ANDROID_MOTIONEVENT_ACTION_DOWN,
      x: 540,
      y: 1200,
      screenWidth: 1080,
      screenHeight: 2400,
      pressure: 1,
    });
    expect(touchDown.byteLength).toBe(32);
    expect(touchDown.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT);
    expect(touchDown.readUInt8(1)).toBe(ANDROID_MOTIONEVENT_ACTION_DOWN);
    expect(touchDown.readBigInt64BE(2)).toBe(SCRCPY_POINTER_ID_GENERIC_FINGER);
    expect(touchDown.readInt32BE(10)).toBe(540);
    expect(touchDown.readInt32BE(14)).toBe(1200);
    expect(touchDown.readUInt16BE(18)).toBe(1080);
    expect(touchDown.readUInt16BE(20)).toBe(2400);
    expect(touchDown.readUInt16BE(22)).toBe(0xffff);

    const touchUp = encodeScrcpyInjectTouchEvent({
      action: ANDROID_MOTIONEVENT_ACTION_UP,
      x: 540,
      y: 1200,
      screenWidth: 1080,
      screenHeight: 2400,
    });
    expect(touchUp.readUInt16BE(22)).toBe(0);

    // INJECT_KEYCODE (14 bytes)
    const keyDown = encodeScrcpyInjectKeycode({
      action: ANDROID_KEYEVENT_ACTION_DOWN,
      keycode: 66,
      repeat: 0,
      metastate: 1,
    });
    expect(keyDown.byteLength).toBe(14);
    expect(keyDown.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE);
    expect(keyDown.readUInt8(1)).toBe(ANDROID_KEYEVENT_ACTION_DOWN);
    expect(keyDown.readInt32BE(2)).toBe(66);
    expect(keyDown.readInt32BE(10)).toBe(1);

    // INJECT_SCROLL_EVENT (21 bytes)
    const scroll = encodeScrcpyInjectScrollEvent({
      x: 500,
      y: 900,
      screenWidth: 1080,
      screenHeight: 2400,
      hscroll: 0.5,
      vscroll: -1,
    });
    expect(scroll.byteLength).toBe(21);
    expect(scroll.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_SCROLL_EVENT);
    expect(scroll.readInt32BE(1)).toBe(500);
    expect(scroll.readInt32BE(5)).toBe(900);
    expect(scroll.readUInt16BE(9)).toBe(1080);
    expect(scroll.readUInt16BE(11)).toBe(2400);
    expect(scroll.readInt16BE(13)).toBe(Math.round(0.5 * 0x7fff));
    expect(scroll.readInt16BE(15)).toBe(-0x8000);

    // INJECT_TEXT
    const textPkt = encodeScrcpyInjectText("hello");
    expect(textPkt.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TEXT);
    expect(textPkt.readUInt32BE(1)).toBe(5);
    expect(textPkt.subarray(5).toString("utf8")).toBe("hello");

    // SET_CLIPBOARD
    const clipPkt = encodeScrcpySetClipboard({ text: "你好", paste: true, sequence: 7n });
    expect(clipPkt.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD);
    expect(clipPkt.readBigUInt64BE(1)).toBe(7n);
    expect(clipPkt.readUInt8(9)).toBe(1);
    expect(clipPkt.readUInt32BE(10)).toBe(Buffer.byteLength("你好", "utf8"));
    expect(clipPkt.subarray(14).toString("utf8")).toBe("你好");

    // BACK_OR_SCREEN_ON
    expect(encodeScrcpyBackOrScreenOn(ANDROID_KEYEVENT_ACTION_UP)).toEqual(Buffer.from([4, 1]));
  });

  it("streams binary control frames over loopback TCP and routes Unicode text to SET_CLIPBOARD paste", async () => {
    const receivedChunks: Buffer[] = [];
    const port = await startScrcpyMockServer((chunk) => receivedChunks.push(chunk), true);

    const driver = new AndroidScrcpyHotDriver({
      serial: "R5CT0001",
      host: "127.0.0.1",
      screenSize: { width: 1080, height: 2400 },
    });
    drivers.push(driver);

    await driver.connectToForwardedPort(port);
    expect(driver.isConnected()).toBe(true);

    expect(await driver.tap(300, 600)).toEqual({ driverUsed: "scrcpy" });
    expect(await driver.pressKey(4)).toEqual({ driverUsed: "scrcpy" });
    expect(await driver.scroll(500, 1000, 0, -0.5)).toEqual({ driverUsed: "scrcpy" });
    expect(await driver.typeText("ascii-123")).toEqual({ driverUsed: "scrcpy" });
    expect(await driver.typeText("中文输入")).toEqual({ driverUsed: "scrcpy" });

    await new Promise((r) => setTimeout(r, 30));
    const all = Buffer.concat(receivedChunks);
    // Expected stream: tap (64B) + pressKey (28B) + scroll (21B) + injectText (5+9=14B) + setClipboard (14+12=26B)
    expect(all.byteLength).toBe(64 + 28 + 21 + 14 + 26);

    // Check tap DOWN + UP
    expect(all.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT);
    expect(all.readUInt8(1)).toBe(ANDROID_MOTIONEVENT_ACTION_DOWN);
    expect(all.readUInt8(32)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT);
    expect(all.readUInt8(33)).toBe(ANDROID_MOTIONEVENT_ACTION_UP);
    // Check pressKey DOWN + UP at offset 64
    expect(all.readUInt8(64)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE);
    expect(all.readInt32BE(66)).toBe(4);
    expect(all.readUInt8(78)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE);
    expect(all.readUInt8(79)).toBe(ANDROID_KEYEVENT_ACTION_UP);
    // Check scroll at offset 92
    expect(all.readUInt8(92)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_SCROLL_EVENT);
    // Check ASCII INJECT_TEXT at offset 113
    expect(all.readUInt8(113)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TEXT);
    // Check Unicode SET_CLIPBOARD with paste=1 at offset 127
    expect(all.readUInt8(127)).toBe(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD);
    expect(all.readUInt8(127 + 9)).toBe(1);
  });

  it("verifies jar SHA-256, runs push/forward/spawn/dispose lifecycle, and falls back to adb_wire when jar is absent", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nous-scrcpy-test-")));
    tempDirs.push(tmp);
    const jarPath = join(tmp, "scrcpy-server.jar");
    const jarBytes = Buffer.from("fake-apache2-scrcpy-jar-content");
    writeFileSync(jarPath, jarBytes);
    const goodSha = createHash("sha256").update(jarBytes).digest("hex");

    // 1. Graceful adb_wire fallback when jar path is unset
    const fallbackShells: string[] = [];
    const fallbackDriver = new AndroidScrcpyHotDriver({
      serial: "SER-FB",
      scrcpyServerPath: null,
      env: {},
      adbWireFallback: {
        shell: async (_serial, cmd) => {
          fallbackShells.push(cmd);
          return "";
        },
      },
    });
    drivers.push(fallbackDriver);

    expect(fallbackDriver.isAvailable()).toBe(false);
    expect(await fallbackDriver.tap(100, 200)).toEqual({ driverUsed: "adb_wire" });
    expect(await fallbackDriver.pressKey(66)).toEqual({ driverUsed: "adb_wire" });
    expect(fallbackShells).toEqual(["input tap 100 200", "input keyevent 66"]);

    // 2. SHA-256 mismatch rejects fail-closed before pushing
    const badShaDriver = new AndroidScrcpyHotDriver({
      serial: "SER-BAD-SHA",
      scrcpyServerPath: jarPath,
      expectedSha256: "0000000000000000000000000000000000000000000000000000000000000000",
      adbBin: "/usr/bin/adb",
    });
    drivers.push(badShaDriver);
    await expect(badShaDriver.connect()).rejects.toThrow(/SHA-256 mismatch/);

    // 3. Full managed lifecycle with valid SHA-256 + mock loopback server
    const mockPort = await startScrcpyMockServer(() => undefined, true);
    const adbCalls: string[][] = [];
    const killedPids: number[] = [];
    let mockChild: { markClosed: () => void } | null = null;

    const managedDriver = new AndroidScrcpyHotDriver({
      serial: "SER-MANAGED",
      scrcpyServerPath: jarPath,
      expectedSha256: goodSha,
      localPort: mockPort,
      adbBin: "/usr/bin/adb",
      runSubprocess: async (_cmd, args) => {
        adbCalls.push([...args]);
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
      spawnProcess: (_cmd, args) => {
        adbCalls.push([...args]);
        const m = createMockChild(81_001);
        mockChild = m;
        return m.child;
      },
      killTree: async (pid) => {
        killedPids.push(pid);
        mockChild?.markClosed();
      },
    });
    drivers.push(managedDriver);

    await managedDriver.connect();
    expect(managedDriver.isConnected()).toBe(true);
    expect(adbCalls[0]).toEqual([
      "-s",
      "SER-MANAGED",
      "push",
      jarPath,
      "/data/local/tmp/nous-scrcpy-server.jar",
    ]);
    expect(adbCalls[1]?.slice(0, 4)).toEqual(["-s", "SER-MANAGED", "forward", `tcp:${mockPort}`]);
    expect(adbCalls[2]?.[3]).toContain("com.genymobile.scrcpy.Server");

    await managedDriver.dispose();
    expect(killedPids).toEqual([81_001]);
    expect(
      adbCalls.some(
        (a) => a.join(" ") === `-s SER-MANAGED forward --remove tcp:${mockPort}`,
      ),
    ).toBe(true);

    // 4. NOUS_SCRCPY_SERVER_VERSION env var support (scrcpy 3.x / 4.x) + explicit override + default fallback
    const v3Port = await startScrcpyMockServer(() => undefined, true);
    const v3SpawnArgs: string[][] = [];
    let v3Child: { markClosed: () => void } | null = null;
    const v3Driver = new AndroidScrcpyHotDriver({
      serial: "SER-V3",
      env: { NOUS_SCRCPY_SERVER_PATH: jarPath, NOUS_SCRCPY_SERVER_VERSION: "3.1" },
      localPort: v3Port,
      adbBin: "/usr/bin/adb",
      runSubprocess: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }),
      spawnProcess: (_cmd, args) => {
        v3SpawnArgs.push([...args]);
        const m = createMockChild(81_002);
        v3Child = m;
        return m.child;
      },
      killTree: async () => {
        v3Child?.markClosed();
      },
    });
    drivers.push(v3Driver);
    expect(v3Driver.getServerVersion()).toBe("3.1");
    await v3Driver.connect();
    expect(v3SpawnArgs[0]?.[3]).toContain("com.genymobile.scrcpy.Server 3.1 ");

    const overrideDriver = new AndroidScrcpyHotDriver({
      serial: "SER-V4",
      scrcpyVersion: "4.0",
      env: { NOUS_SCRCPY_SERVER_VERSION: "3.1" },
    });
    drivers.push(overrideDriver);
    expect(overrideDriver.getServerVersion()).toBe("4.0");

    const defaultVerDriver = new AndroidScrcpyHotDriver({
      serial: "SER-DEF",
      env: {},
    });
    drivers.push(defaultVerDriver);
    expect(defaultVerDriver.getServerVersion()).toBe("2.7");
  });

  it("builds single-shell overlapped doubleTap and safe Unicode clipboard/broadcast commands in AdbWireClient", async () => {
    const doubleCmd = buildAdbDoubleTapShellCommand(120.4, 240.6, 50);
    expect(doubleCmd).toBe("(input tap 120 241) & p1=$!; sleep 0.050; input tap 120 241; wait $p1");

    expect(buildAdbInputTextShellCommand("hello world")).toBe("input text 'hello%sworld'");

    const unicodeText = "你好 'world'; $(id)";
    const unicodeCmd = buildAdbInputTextShellCommand(unicodeText);
    const expectedB64 = Buffer.from(unicodeText, "utf8").toString("base64");
    expect(unicodeCmd).toContain("cmd clipboard set-text '你好 '\\''world'\\''; $(id)'");
    expect(unicodeCmd).toContain("input keyevent 279");
    expect(unicodeCmd).toContain(`am broadcast -a ADB_INPUT_B64 --es msg ${expectedB64}`);

    expect(buildAdbInputTextShellCommand("你好", { preferBroadcast: true })).toBe(
      `am broadcast -a ADB_INPUT_B64 --es msg ${Buffer.from("你好", "utf8").toString("base64")}`,
    );

    // Wire-level roundtrip over local mock ADB server
    const receivedCmds: string[] = [];
    const adbServer = createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.byteLength >= 4) {
          const len = Number.parseInt(buf.subarray(0, 4).toString("ascii"), 16);
          if (buf.byteLength < 4 + len) return;
          const cmd = buf.subarray(4, 4 + len).toString("utf8");
          buf = buf.subarray(4 + len);
          receivedCmds.push(cmd);
          if (cmd.startsWith("host-serial:") && cmd.includes(":forward:")) {
            socket.write(Buffer.from("OKAYOKAY"));
            socket.end();
          } else if (cmd.startsWith("host-serial:") && cmd.includes(":killforward:")) {
            socket.write(Buffer.from("OKAY"));
            socket.end();
          } else if (cmd.startsWith("host:transport:")) {
            socket.write(Buffer.from("OKAY"));
          } else if (cmd.startsWith("shell:")) {
            socket.write(Buffer.from("OKAY"));
            socket.end();
          }
        }
      });
    });
    servers.push(adbServer);
    await new Promise<void>((resolve) => adbServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = adbServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock ADB server");

    const wire = new AdbWireClient({ host: "127.0.0.1", port: addr.port });
    await wire.doubleTap("SER-1", 100, 200);
    await wire.typeText("SER-1", "中文测试");
    await wire.forward("SER-1", "tcp:27183", "localabstract:scrcpy_00000001");
    await wire.removeForward("SER-1", "tcp:27183");

    expect(receivedCmds).toContain(
      "shell:(input tap 100 200) & p1=$!; sleep 0.050; input tap 100 200; wait $p1",
    );
    expect(receivedCmds.some((c) => c.startsWith("shell:(cmd clipboard set-text '中文测试'"))).toBe(
      true,
    );
    expect(receivedCmds).toContain("host-serial:SER-1:forward:tcp:27183;localabstract:scrcpy_00000001");
    expect(receivedCmds).toContain("host-serial:SER-1:killforward:tcp:27183");
  });
});
