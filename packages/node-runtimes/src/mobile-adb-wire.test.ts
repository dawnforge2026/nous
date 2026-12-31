import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AdbWireClient, assertLoopbackMobileHost, encodeAdbWireFrame } from "./mobile-adb-wire.js";
import { MobileCuaError } from "./mobile-cua-error.js";

function lenPrefix(text: string): Buffer {
  const b = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from(b.byteLength.toString(16).padStart(4, "0"), "ascii"), b]);
}

describe("AdbWireClient (Zero-Spawn Loopback TCP ADB Server Wire Protocol)", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  async function startMockAdb(handler: (cmd: string, socket: Socket) => void | Promise<void>) {
    const server = createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.byteLength >= 4) {
          const lenHex = buf.subarray(0, 4).toString("ascii");
          const len = Number.parseInt(lenHex, 16);
          if (!Number.isFinite(len) || buf.byteLength < 4 + len) return;
          const cmd = buf.subarray(4, 4 + len).toString("utf8");
          buf = buf.subarray(4 + len);
          void handler(cmd, socket);
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind TCP server");
    return addr.port;
  }

  it("validates loopback-only ADB hosts and encodes 4-hex length-prefixed frames", () => {
    expect(assertLoopbackMobileHost("127.0.0.1")).toBe("127.0.0.1");
    expect(assertLoopbackMobileHost("localhost")).toBe("localhost");
    expect(assertLoopbackMobileHost("[::1]")).toBe("::1");
    expect(() => assertLoopbackMobileHost("10.0.0.5")).toThrow(MobileCuaError);
    expect(() => new AdbWireClient({ host: "192.168.1.9" })).toThrow(/INSECURE_DRIVER_URL_BLOCKED/);
    expect(encodeAdbWireFrame("host:version").toString("ascii")).toBe("000chost:version");
  });

  it("executes host:version, host:devices-l, shell:, and fragmented binary exec:screencap -p", async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x04, 0x38, 0x00, 0x00, 0x09, 0x60,
    ]);

    const port = await startMockAdb((cmd, socket) => {
      if (cmd === "host:version") {
        socket.write(Buffer.concat([Buffer.from("OKAY"), lenPrefix("0029")]));
        socket.end();
        return;
      }
      if (cmd === "host:devices-l") {
        const listing = [
          "emulator-5554 device product:sdk_gphone64 model:Pixel_8 device:emu64a transport_id:1",
          "R5CT1234567 unauthorized usb:1-1 transport_id:2",
          "R5CT9999999 offline transport_id:3",
        ].join("\n");
        socket.write(Buffer.concat([Buffer.from("OKAY"), lenPrefix(listing)]));
        socket.end();
        return;
      }
      if (cmd === "host:transport:emulator-5554") {
        socket.write(Buffer.from("OKAY"));
        return;
      }
      if (cmd === "shell:echo hello-wire") {
        socket.write(Buffer.from("OKAY"));
        socket.end(Buffer.from("hello-wire\n", "utf8"));
        return;
      }
      if (cmd === "exec:screencap -p") {
        // Deliberately fragment OKAY and binary payload across multiple writes
        socket.write(Buffer.from("OK"));
        setTimeout(() => {
          socket.write(Buffer.concat([Buffer.from("AY"), pngBytes.subarray(0, 10)]));
          setTimeout(() => {
            socket.end(pngBytes.subarray(10));
          }, 10);
        }, 10);
        return;
      }
      socket.write(Buffer.concat([Buffer.from("FAIL"), lenPrefix("unknown command")]));
      socket.end();
    });

    const client = new AdbWireClient({ host: "127.0.0.1", port });
    expect(await client.version()).toBe(41);
    expect(await client.ping()).toBe(true);

    const devices = await client.listDevices();
    expect(devices).toHaveLength(3);
    expect(devices[0]).toMatchObject({
      deviceId: "emulator-5554",
      state: "online",
      kind: "emulator",
      model: "Pixel_8",
    });
    expect(devices[1]).toMatchObject({
      deviceId: "R5CT1234567",
      state: "unauthorized",
      kind: "real",
    });
    expect(devices[2]).toMatchObject({
      deviceId: "R5CT9999999",
      state: "offline",
      kind: "real",
    });

    const shellOut = await client.shell("emulator-5554", "echo hello-wire");
    expect(shellOut).toBe("hello-wire\n");

    const shotBuf = await client.screencapPng("emulator-5554");
    expect(shotBuf.equals(pngBytes)).toBe(true);
  });

  it("maps ADB FAIL frames to typed MobileCuaError codes and enforces timeout and AbortSignal", async () => {
    const port = await startMockAdb((cmd, socket) => {
      if (cmd === "host:transport:offline-1") {
        socket.write(Buffer.concat([Buffer.from("FAIL"), lenPrefix("device offline")]));
        socket.end();
        return;
      }
      if (cmd === "host:transport:unauth-1") {
        socket.write(Buffer.concat([Buffer.from("FAIL"), lenPrefix("device unauthorized")]));
        socket.end();
        return;
      }
      if (cmd === "host:transport:missing-1") {
        socket.write(Buffer.concat([Buffer.from("FAIL"), lenPrefix("device 'missing-1' not found")]));
        socket.end();
        return;
      }
      if (cmd === "host:transport:slow-1") {
        socket.write(Buffer.from("OKAY"));
        return;
      }
      if (cmd === "shell:sleep 10") {
        socket.write(Buffer.from("OKAY"));
        // Intentionally never end to test timeout & abort
        return;
      }
    });

    const client = new AdbWireClient({ host: "127.0.0.1", port, defaultTimeoutMs: 500 });

    await expect(client.shell("offline-1", "id")).rejects.toMatchObject({ code: "DEVICE_OFFLINE" });
    await expect(client.shell("unauth-1", "id")).rejects.toMatchObject({
      code: "DEVICE_UNAUTHORIZED",
    });
    await expect(client.shell("missing-1", "id")).rejects.toMatchObject({
      code: "DEVICE_NOT_FOUND",
    });

    await expect(client.shell("slow-1", "sleep 10", { timeoutMs: 220 })).rejects.toThrow(
      /timed out/i,
    );

    const ac = new AbortController();
    const pending = client.shell("slow-1", "sleep 10", { timeoutMs: 5_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(pending).rejects.toThrow(/aborted/i);
  });

  it("fails fast in dumpUiXml on Android 'could not get idle state' without running double uiautomator dump, and falls back once for /dev/tty incompatibility", async () => {
    const idleShellCmds: string[] = [];
    const fallbackShellCmds: string[] = [];
    const budgetShellCmds: string[] = [];

    const port = await startMockAdb((cmd, socket) => {
      if (
        cmd === "host:transport:anim-1" ||
        cmd === "host:transport:notty-1" ||
        cmd === "host:transport:slow-dump"
      ) {
        (socket as Socket & { serial?: string }).serial = cmd.slice("host:transport:".length);
        socket.write(Buffer.from("OKAY"));
        return;
      }
      if (cmd.startsWith("shell:")) {
        const shellCmd = cmd.slice("shell:".length);
        const serial = (socket as Socket & { serial?: string }).serial;
        if (serial === "anim-1") {
          idleShellCmds.push(shellCmd);
          socket.write(Buffer.from("OKAY"));
          socket.end(Buffer.from("ERROR: could not get idle state.\n", "utf8"));
          return;
        }
        if (serial === "notty-1") {
          fallbackShellCmds.push(shellCmd);
          socket.write(Buffer.from("OKAY"));
          if (shellCmd === "uiautomator dump /dev/tty") {
            socket.end(Buffer.from("ERROR: failed to open /dev/tty\n", "utf8"));
          } else {
            socket.end(
              Buffer.from(
                '<hierarchy rotation="0"><node text="OK" class="android.widget.Button" clickable="true" bounds="[0,0][100,50]" /></hierarchy>',
                "utf8",
              ),
            );
          }
          return;
        }
        if (serial === "slow-dump") {
          budgetShellCmds.push(shellCmd);
          socket.write(Buffer.from("OKAY"));
          setTimeout(() => {
            socket.end(Buffer.from("UI hierchary dumped to: /dev/tty\n", "utf8"));
          }, 260);
          return;
        }
      }
      socket.write(Buffer.concat([Buffer.from("FAIL"), lenPrefix("unknown command")]));
      socket.end();
    });

    const client = new AdbWireClient({ host: "127.0.0.1", port, defaultTimeoutMs: 2_000 });

    // 1. UI-not-idle fails fast with clear guidance and ONLY 1 shell invocation (no double hang!)
    await expect(client.dumpUiXml("anim-1", { timeoutMs: 2_000 })).rejects.toMatchObject({
      code: "DRIVER_UNAVAILABLE",
      message: expect.stringMatching(/did not reach idle state.*screenshot/i),
    });
    expect(idleShellCmds).toEqual(["uiautomator dump /dev/tty"]);

    // 2. Non-idle /dev/tty error still falls back once to file dump and returns XML
    const xml = await client.dumpUiXml("notty-1", { timeoutMs: 2_000 });
    expect(xml).toContain("<hierarchy");
    expect(xml).toContain('text="OK"');
    expect(fallbackShellCmds).toHaveLength(2);

    // 3. When first dump consumes the timeout budget without XML, fallback is skipped instead of exceeding budget
    await expect(client.dumpUiXml("slow-dump", { timeoutMs: 320 })).rejects.toMatchObject({
      code: "DRIVER_UNAVAILABLE",
      message: expect.stringMatching(/timed out/i),
    });
    expect(budgetShellCmds).toHaveLength(1);
  });
});
