import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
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
    // Ignore live host HarmonyOS `hdc` targets when running E2E on a machine with physical devices attached
    expect(
      devJson.devices
        .filter((d) => d.driver !== "harmony_hdc")
        .map((d) => `${d.deviceId}:${d.driver}`)
        .sort(),
    ).toEqual([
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

  it("runs full compile -> save -> run -> drift(needs_heal) -> heal(v1->v2, replayRemaining) -> completed lifecycle AND strict real-ack /ws/mobile/:nodeId/:deviceId streaming with multi-viewer isolation & password-manager cutoff", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nous-node-mobile-pr2-e2e-")));
    dirs.push(dir);

    let androidInput = "";
    let statusVal = "Idle";
    let submitResId = "com.example.e2e:id/btn_submit";
    let submitLabel = "Submit";
    let fgApp = "com.example.e2e";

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
                lenPrefix("emulator-5554 device product:sdk_gphone model:Pixel_PR2 transport_id:1\n"),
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
                `<hierarchy>
                  <node text="Search" resource-id="com.example.e2e:id/btn_search" class="android.widget.Button" clickable="true" bounds="[10,10][200,80]" />
                  <node text="${androidInput}" resource-id="com.example.e2e:id/input_query" class="android.widget.EditText" clickable="true" bounds="[10,100][400,180]" />
                  <node text="${submitLabel}" resource-id="${submitResId}" class="android.widget.Button" clickable="true" bounds="[10,200][200,280]" />
                  <node text="${statusVal}" resource-id="com.example.e2e:id/txt_status" class="android.widget.TextView" clickable="false" bounds="[10,300][500,360]" />
                </hierarchy>`,
              );
            } else if (sh.includes("dumpsys")) {
              socket.end(`mCurrentFocus=Window{1 u0 ${fgApp}/com.example.Main}\n`);
            } else if (sh.includes("wm size")) {
              socket.end("Physical size: 1080x2400\n");
            } else if (sh.startsWith("input text ")) {
              androidInput = sh.slice("input text ".length).replace(/'/g, "");
              socket.end("");
            } else if (sh.startsWith("input tap ")) {
              const parts = sh.trim().split(/\s+/);
              const ty = Number(parts[3] ?? 0);
              if (ty >= 200 && ty <= 280) {
                statusVal = `Submitted:${androidInput}`;
              }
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
      nodeId: "node-mobile-pr2",
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      mobileCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        adbHost: "127.0.0.1",
        adbPort,
        allowlistDevices: [
          { deviceId: "emulator-5554", platform: "android", kind: "emulator", allowWrite: true },
        ],
      },
    });
    agents.push(agent);
    await agent.start();

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${hub.apiToken}`,
    };

    // 1. Record trajectory via Code-Mode script
    const seedScript = await fetch(`${info.baseUrl}/api/v1/nodes/node-mobile-pr2/mobile/script`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId: "emulator-5554",
        script: `
          await dev.tapMatch({ resourceId: "btn_search" });
          await dev.typeText({ target: "@m2", text: "seed-val" });
          await dev.tap({ target: "@m3" });
        `,
        finalObserve: "none",
      }),
    });
    expect(seedScript.status).toBe(200);

    // 2. Compile + save flow via REST
    const compileRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-mobile-pr2/mobile/flows/compile`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          deviceId: "emulator-5554",
          slug: "e2e-search-flow",
          title: "E2E Search Flow",
          save: true,
          assertions: [
            { kind: "foreground_app_equals", expected: "com.example.e2e" },
            {
              kind: "element_text_contains",
              locators: [{ strategy: "resource_id", resourceId: "com.example.e2e:id/txt_status" }],
              expected: "Submitted:",
            },
          ],
        }),
      },
    );
    expect(compileRes.status).toBe(200);
    const compiledBody = (await compileRes.json()) as {
      saved: boolean;
      flow: {
        slug: string;
        version: number;
        steps: Array<{ id: string; locators?: Array<{ strategy: string }> }>;
      };
    };
    expect(compiledBody.saved).toBe(true);
    expect(compiledBody.flow.version).toBe(1);
    expect(compiledBody.flow.steps).toHaveLength(3);
    expect(JSON.stringify(compiledBody.flow)).not.toContain("seed-val");
    expect(JSON.stringify(compiledBody.flow)).not.toMatch(/@m\d+/);

    // Strip screen_norm_point from step 3 to force semantic drift detection
    const semanticFlow = structuredClone(compiledBody.flow) as Record<string, unknown>;
    const flowSteps = semanticFlow.steps as Array<{
      id: string;
      locators?: Array<{ strategy: string }>;
      timeoutMs?: number;
    }>;
    flowSteps[2]!.locators = flowSteps[2]!.locators!.filter(
      (l) => l.strategy === "resource_id" || l.strategy === "role_text",
    );
    flowSteps[2]!.timeoutMs = 150;
    const putRes = await fetch(`${info.baseUrl}/api/v1/mobile/flows/e2e-search-flow`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify(semanticFlow),
    });
    expect(putRes.status).toBe(200);

    // 3. Replay cleanly (0-LLM, 0-Worker, 1-RPC)
    androidInput = "";
    statusVal = "Idle";
    const okRun = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-mobile-pr2/mobile/flows/e2e-search-flow/run`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          deviceId: "emulator-5554",
          inputs: { input_query: "clean-run" },
          finalObserve: "screenshot",
        }),
      },
    );
    expect(okRun.status).toBe(200);
    const okRunJson = (await okRun.json()) as {
      status: string;
      assertionsPassed: number;
      finalScreenshot: { artifactId: string; base64?: string };
    };
    expect(okRunJson.status).toBe("completed");
    expect(okRunJson.assertionsPassed).toBe(2);
    expect(okRunJson.finalScreenshot.artifactId).toBeTruthy();
    expect(okRunJson.finalScreenshot.base64).toBeUndefined();

    // 4. Simulate UI drift on Submit button -> needs_heal -> heal(v1->v2, replayRemaining) -> completed!
    submitResId = "com.example.e2e:id/btn_confirm_v2";
    submitLabel = "ConfirmNow";
    statusVal = "Idle";
    const driftRun = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-mobile-pr2/mobile/flows/e2e-search-flow/run`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          deviceId: "emulator-5554",
          inputs: { input_query: "healed-run" },
        }),
      },
    );
    expect(driftRun.status).toBe(200);
    const driftJson = (await driftRun.json()) as {
      status: string;
      healContext: {
        failedStepIndex: number;
        failedStepId: string;
        recoverySnapshot?: { tree: unknown[] };
      };
    };
    expect(driftJson.status).toBe("needs_heal");
    expect(driftJson.healContext.failedStepIndex).toBe(2);
    expect(JSON.stringify(driftJson.healContext.recoverySnapshot)).toContain("btn_confirm_v2");

    const healRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-mobile-pr2/mobile/flows/e2e-search-flow/heal`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          stepId: driftJson.healContext.failedStepId,
          locators: [{ strategy: "resource_id", resourceId: "com.example.e2e:id/btn_confirm_v2" }],
          expectedVersion: 1,
          replayRemaining: true,
          deviceId: "emulator-5554",
          inputs: { input_query: "healed-run" },
        }),
      },
    );
    expect(healRes.status).toBe(200);
    const healJson = (await healRes.json()) as {
      flow: { version: number; metadata?: { healCount?: number } };
      replayed: boolean;
      runResult: { status: string; assertionsPassed: number };
    };
    expect(healJson.flow.version).toBe(2);
    expect(healJson.flow.metadata?.healCount).toBe(1);
    expect(healJson.replayed).toBe(true);
    expect(healJson.runResult.status).toBe("completed");
    expect(healJson.runResult.assertionsPassed).toBe(2);

    // 5. Strict Real-`ack` Live Mobile Screen Streaming E2E over /ws/mobile/:nodeId/:deviceId
    const wsBase = info.baseUrl.replace(/^http:/, "ws:");

    // 5a. Unauthorized viewer rejected (HTTP 401)
    await expect(
      new Promise<void>((resolveOk, rejectErr) => {
        const unauthWs = new WebSocket(`${wsBase}/ws/mobile/node-mobile-pr2/emulator-5554`);
        unauthWs.on("open", () => resolveOk());
        unauthWs.on("error", rejectErr);
      }),
    ).rejects.toThrow(/401/);

    // 5b. Two isolated concurrent viewers (ALWAYS attach ws.on("message") BEFORE awaiting open!)
    const connectStreamViewer = async () => {
      const messages: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(
        `${wsBase}/ws/mobile/node-mobile-pr2/emulator-5554?maxFps=15&format=png&token=${encodeURIComponent(hub.apiToken)}`,
      );
      ws.on("message", (raw) => {
        messages.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
      });
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.once("open", () => resolveOpen());
        ws.once("error", rejectOpen);
      });
      return { ws, messages };
    };

    const viewer1 = await connectStreamViewer();
    const viewer2 = await connectStreamViewer();

    const waitFor = async (cond: () => boolean, timeoutMs = 2_000) => {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error("Timed out waiting for WS mobile stream condition");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    await waitFor(
      () =>
        viewer1.messages.some((m) => m.type === "frame" && m.seq === 1) &&
        viewer2.messages.some((m) => m.type === "frame" && m.seq === 1),
    );

    const hello1 = viewer1.messages.find((m) => m.type === "hello");
    const hello2 = viewer2.messages.find((m) => m.type === "hello");
    expect(hello1?.streamId).toBeTruthy();
    expect(hello2?.streamId).toBeTruthy();
    expect(hello1?.streamId).not.toBe(hello2?.streamId);

    // Wait 250ms with NO acks sent: NEITHER viewer receives frame #2 (zero synthetic acks!)
    await new Promise((r) => setTimeout(r, 250));
    expect(viewer1.messages.filter((m) => m.type === "frame")).toHaveLength(1);
    expect(viewer2.messages.filter((m) => m.type === "frame")).toHaveLength(1);

    // Viewer 1 sends real ack(seq=1) -> ONLY viewer 1 receives frame #2; viewer 2 stays at seq=1!
    viewer1.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await waitFor(() => viewer1.messages.some((m) => m.type === "frame" && m.seq === 2));
    await new Promise((r) => setTimeout(r, 150));
    expect(viewer1.messages.filter((m) => m.type === "frame")).toHaveLength(2);
    expect(viewer2.messages.filter((m) => m.type === "frame")).toHaveLength(1);

    // Foreground password manager cutoff -> viewer 1 acks seq=2 -> closed with "app_denylisted" without emitting frame #3!
    fgApp = "com.onepassword.android";
    viewer1.ws.send(JSON.stringify({ type: "ack", seq: 2 }));
    await waitFor(() =>
      viewer1.messages.some((m) => m.type === "closed" && m.reason === "app_denylisted"),
    );
    expect(viewer1.messages.filter((m) => m.type === "frame")).toHaveLength(2);

    viewer1.ws.close();
    viewer2.ws.close();
  });
});
