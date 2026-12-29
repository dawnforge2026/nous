import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

function lenPrefix(str: string): Buffer {
  const b = Buffer.from(str, "utf8");
  return Buffer.concat([Buffer.from(b.byteLength.toString(16).padStart(4, "0"), "ascii"), b]);
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("NodeAgent <-> Hub Mobile CUA E2E (Zero-Spawn ADB Wire + Loopback WDA HTTP)", () => {
  const hubs: HubServer[] = [];
  const agents: NodeAgent[] = [];
  const tcpServers: TcpServer[] = [];
  const httpServers: HttpServer[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const a of agents.splice(0)) await a.stop().catch(() => undefined);
    for (const h of hubs.splice(0)) await h.stop().catch(() => undefined);
    for (const s of tcpServers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
    for (const s of httpServers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("executes full Android ADB-wire & iOS WDA HTTP workflows end-to-end through Hub MCP & REST", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nous-node-mobile-e2e-")));
    dirs.push(dir);

    let androidInput = "";
    const adbServer = createTcpServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.byteLength >= 4) {
          const len = Number.parseInt(buf.subarray(0, 4).toString("ascii"), 16);
          if (!Number.isFinite(len) || buf.byteLength < 4 + len) return;
          const cmd = buf.subarray(4, 4 + len).toString("utf8");
          buf = buf.subarray(4 + len);
          if (cmd === "host:version") {
            socket.write(Buffer.concat([Buffer.from("OKAY"), lenPrefix("0029")]));
            socket.end();
          } else if (cmd === "host:devices-l") {
            socket.write(
              Buffer.concat([
                Buffer.from("OKAY"),
                lenPrefix("emulator-5554 device product:sdk_gphone model:Pixel_E2E transport_id:1\n"),
              ]),
            );
            socket.end();
          } else if (cmd.startsWith("host:transport:")) {
            socket.write(Buffer.from("OKAY"));
          } else if (cmd.startsWith("shell:")) {
            const sh = cmd.slice("shell:".length);
            socket.write(Buffer.from("OKAY"));
            if (sh.includes("uiautomator dump")) {
              socket.end(
                `<hierarchy><node text="Search" class="android.widget.Button" clickable="true" bounds="[10,10][200,80]" /><node text="${androidInput}" class="android.widget.EditText" clickable="true" bounds="[10,100][400,180]" /></hierarchy>`,
              );
            } else if (sh.includes("dumpsys")) {
              socket.end("mCurrentFocus=Window{1 u0 com.example.e2e/com.example.Main}\n");
            } else if (sh.includes("wm size")) {
              socket.end("Physical size: 1080x2400\n");
            } else if (sh.startsWith("input text ")) {
              androidInput = sh.slice("input text ".length).replace(/'/g, "");
              socket.end("");
            } else {
              socket.end("");
            }
          } else if (cmd.startsWith("exec:screencap")) {
            socket.write(Buffer.from("OKAY"));
            socket.end(PNG_1X1);
          }
        }
      });
    });
    tcpServers.push(adbServer);
    await new Promise<void>((r) => adbServer.listen(0, "127.0.0.1", () => r()));
    const adbPort = (adbServer.address() as { port: number }).port;

    const wdaServer = createHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/status") {
        res.end(JSON.stringify({ value: { ready: true, os: { version: "18.2" }, device: "iPhone Sim" }, sessionId: "wda-1" }));
      } else if (req.url === "/session") {
        res.end(JSON.stringify({ sessionId: "wda-1", value: { sessionId: "wda-1" } }));
      } else if (req.url === "/wda/activeAppInfo") {
        res.end(JSON.stringify({ value: { bundleId: "com.example.ios", name: "Demo" } }));
      } else if (req.url === "/source") {
        res.end(
          JSON.stringify({
            value: `<AppiumAUT><XCUIElementTypeButton name="go_btn" label="Go" enabled="true" x="10" y="20" width="100" height="40" /></AppiumAUT>`,
          }),
        );
      } else if (req.url === "/screenshot") {
        res.end(JSON.stringify({ value: PNG_1X1.toString("base64") }));
      } else {
        res.end(JSON.stringify({ value: null }));
      }
    });
    httpServers.push(wdaServer);
    await new Promise<void>((r) => wdaServer.listen(0, "127.0.0.1", () => r()));
    const wdaUrl = `http://127.0.0.1:${(wdaServer.address() as { port: number }).port}`;

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 50,
    });
    hubs.push(hub);
    const info = await hub.start();

    const agent = new NodeAgent({
      hubWsUrl: info.wsNodeUrl,
      nodeId: "node-mobile-e2e",
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      mobileCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        adbHost: "127.0.0.1",
        adbPort,
        allowlistDevices: [
          { deviceId: "emulator-5554", platform: "android", kind: "emulator", allowWrite: true },
          { deviceId: "ios-sim-1", platform: "ios", kind: "simulator", allowWrite: true },
        ],
        hotDriverUrls: {
          "ios-sim-1": wdaUrl,
        },
      },
    });
    agents.push(agent);
    await agent.start();

    // Node registration advertises capabilities.mobileCua
    const nodeRec = hub.orchestrator.getNode("node-mobile-e2e");
    expect(nodeRec?.capabilities.mobileCua?.available).toBe(true);
    expect(nodeRec?.capabilities.mobileCua?.adbWireAvailable).toBe(true);

    // REST list devices discovers both Android ADB-wire emulator and iOS WDA simulator
    const devRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-mobile-e2e/mobile/devices`, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(devRes.status).toBe(200);
    const devJson = (await devRes.json()) as { devices: Array<{ deviceId: string; driver: string }> };
    expect(devJson.devices.map((d) => `${d.deviceId}:${d.driver}`).sort()).toEqual([
      "emulator-5554:adb_wire",
      "ios-sim-1:ios_wda_http",
    ]);

    // REST Code-Mode script over Android zero-spawn ADB wire
    const scriptRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-mobile-e2e/mobile/script`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({
        deviceId: "emulator-5554",
        script: `
          await dev.tapMatch({ textContains: "Search" });
          await dev.typeText({ target: "@m2", text: "hello-adb-wire" });
          return { typed: true };
        `,
        finalObserve: "delta_snapshot",
      }),
    });
    expect(scriptRes.status).toBe(200);
    const scriptJson = (await scriptRes.json()) as {
      ok: boolean;
      result: { typed: boolean };
      stateSummary: { driverUsed: string; opsExecuted: number };
      finalSnapshot: { diff: { changed: Array<{ ref: string }> } };
    };
    expect(scriptJson.ok).toBe(true);
    expect(scriptJson.result).toEqual({ typed: true });
    expect(scriptJson.stateSummary.driverUsed).toBe("adb_wire");
    expect(scriptJson.stateSummary.opsExecuted).toBe(2);
    expect(scriptJson.finalSnapshot.diff.changed[0]?.ref).toBe("@m2");

    // REST screenshot over iOS WDA returns 15m TTL ArtifactRef (zero raw base64)
    const iosShot = await fetch(`${info.baseUrl}/api/v1/nodes/node-mobile-e2e/mobile/screenshot`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ deviceId: "ios-sim-1" }),
    });
    expect(iosShot.status).toBe(200);
    const iosShotBody = (await iosShot.json()) as {
      driverUsed: string;
      artifactId: string;
      base64?: string;
    };
    expect(iosShotBody.driverUsed).toBe("ios_wda_http");
    expect(iosShotBody.artifactId).toBeTruthy();
    expect(iosShotBody.base64).toBeUndefined();
  });
});
