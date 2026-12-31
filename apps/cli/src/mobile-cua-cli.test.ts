import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeCliProcess } from "./index.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("CLI `nous mobile` commands, schema & bundled skill reference", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  async function runCli(argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
    try {
      const code = await executeCliProcess(["node", "nous", ...argv], {
        writeErr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    } finally {
      console.log = origLog;
    }
  }

  it("exposes `nous mobile capabilities|devices|snapshot|screenshot|act|script --json` and skill docs parity", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const body = raw.trim() ? JSON.parse(raw) : undefined;
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/v1/nodes") {
          res.end(
            JSON.stringify({
              nodes: [
                {
                  id: "node-m1",
                  status: "online",
                  capabilities: { mobileCua: { available: true } },
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true, endpoint: req.url, received: body }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const hubUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const common = ["--hub", hubUrl, "--token", "test-tok", "--json"];

    const cap = await runCli([...common, "mobile", "capabilities", "--refresh"]);
    expect(cap.code).toBe(0);
    expect(JSON.parse(cap.stdout).endpoint).toBe("/api/v1/nodes/node-m1/mobile/capabilities?refresh=true");

    // Fleet-wide by default when --node is omitted or --all-nodes / --node all is given
    const dev = await runCli([...common, "mobile", "devices", "--platform", "android", "--include-offline"]);
    expect(dev.code).toBe(0);
    expect(JSON.parse(dev.stdout).endpoint).toBe(
      "/api/v1/mobile/devices?platform=android&includeOffline=true",
    );

    const fleetAll = await runCli([...common, "mobile", "devices", "--all-nodes", "--platform", "harmony"]);
    expect(fleetAll.code).toBe(0);
    expect(JSON.parse(fleetAll.stdout).endpoint).toBe(
      "/api/v1/mobile/devices?platform=harmony",
    );

    const harmonyDev = await runCli([
      ...common,
      "mobile",
      "devices",
      "--node",
      "node-m1",
      "--platform",
      "harmony",
    ]);
    expect(harmonyDev.code).toBe(0);
    expect(JSON.parse(harmonyDev.stdout).endpoint).toBe(
      "/api/v1/nodes/node-m1/mobile/devices?platform=harmony",
    );

    const snap = await runCli([
      ...common,
      "mobile",
      "snapshot",
      "--device",
      "emulator-5554",
      "--delta",
      "--refresh",
      "--role",
      "button",
      "--text-contains",
      "OK",
    ]);
    expect(snap.code).toBe(0);
    expect(JSON.parse(snap.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      delta: true,
      refresh: true,
      filter: { role: "button", textContains: "OK" },
    });

    const shot = await runCli([...common, "mobile", "screenshot", "--device", "emulator-5554", "--format", "jpeg", "--quality", "80"]);
    expect(shot.code).toBe(0);
    expect(JSON.parse(shot.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      format: "jpeg",
      quality: 80,
    });

    const act = await runCli([
      ...common,
      "mobile",
      "act",
      "--device",
      "emulator-5554",
      "--action",
      "tap",
      "--point-x",
      "0.5",
      "--point-y",
      "0.8",
      "--point-space",
      "screen_norm",
    ]);
    expect(act.code).toBe(0);
    expect(JSON.parse(act.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      action: "tap",
      point: { x: 0.5, y: 0.8, space: "screen_norm" },
    });

    const scr = await runCli([
      ...common,
      "mobile",
      "script",
      "--device",
      "emulator-5554",
      "--script",
      "await dev.back();",
      "--max-ops",
      "10",
      "--final-observe",
      "delta_snapshot",
    ]);
    expect(scr.code).toBe(0);
    expect(JSON.parse(scr.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      script: "await dev.back();",
      maxOps: 10,
      finalObserve: "delta_snapshot",
    });

    // Flow subcommands: list | get | save | delete | compile | run | heal
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-cli-mob-flow-")));
    tempDirs.push(tmpDir);
    const flowPath = join(tmpDir, "flow.json");
    writeFileSync(
      flowPath,
      JSON.stringify({
        slug: "checkout-flow",
        title: "Checkout",
        steps: [
          {
            id: "s1",
            op: "tap",
            locators: [{ strategy: "resource_id", resourceId: "com.example:id/btn_pay" }],
          },
        ],
      }),
      "utf8",
    );

    const flowList = await runCli([...common, "mobile", "flow", "list"]);
    expect(flowList.code).toBe(0);
    expect(JSON.parse(flowList.stdout).endpoint).toBe("/api/v1/mobile/flows");

    const flowGet = await runCli([...common, "mobile", "flow", "get", "checkout-flow"]);
    expect(flowGet.code).toBe(0);
    expect(JSON.parse(flowGet.stdout).endpoint).toBe("/api/v1/mobile/flows/checkout-flow");

    const flowSave = await runCli([
      ...common,
      "mobile",
      "flow",
      "save",
      "checkout-flow",
      "--file",
      flowPath,
      "--expected-version",
      "1",
    ]);
    expect(flowSave.code).toBe(0);
    expect(JSON.parse(flowSave.stdout).endpoint).toBe("/api/v1/mobile/flows/checkout-flow");
    expect(JSON.parse(flowSave.stdout).received).toMatchObject({ expectedVersion: 1 });

    const flowCompile = await runCli([
      ...common,
      "mobile",
      "flow",
      "compile",
      "--device",
      "emulator-5554",
      "--slug",
      "checkout-flow",
      "--title",
      "Checkout",
      "--save",
    ]);
    expect(flowCompile.code).toBe(0);
    expect(JSON.parse(flowCompile.stdout).endpoint).toBe(
      "/api/v1/nodes/node-m1/mobile/flows/compile",
    );
    expect(JSON.parse(flowCompile.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      slug: "checkout-flow",
      save: true,
    });

    const flowRun = await runCli([
      ...common,
      "mobile",
      "flow",
      "run",
      "checkout-flow",
      "--device",
      "emulator-5554",
      "--input",
      "query=nous",
      "--final-observe",
      "delta_snapshot",
    ]);
    expect(flowRun.code).toBe(0);
    expect(JSON.parse(flowRun.stdout).endpoint).toBe(
      "/api/v1/nodes/node-m1/mobile/flows/checkout-flow/run",
    );
    expect(JSON.parse(flowRun.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      inputs: { query: "nous" },
      finalObserve: "delta_snapshot",
    });

    const flowHeal = await runCli([
      ...common,
      "mobile",
      "flow",
      "heal",
      "checkout-flow",
      "--step-id",
      "s1",
      "--locators-json",
      '[{"strategy":"resource_id","resourceId":"com.example:id/btn_pay_v2"}]',
      "--expected-version",
      "1",
      "--replay-remaining",
      "--device",
      "emulator-5554",
    ]);
    expect(flowHeal.code).toBe(0);
    expect(JSON.parse(flowHeal.stdout).endpoint).toBe(
      "/api/v1/nodes/node-m1/mobile/flows/checkout-flow/heal",
    );
    expect(JSON.parse(flowHeal.stdout).received).toMatchObject({
      stepId: "s1",
      expectedVersion: 1,
      replayRemaining: true,
      deviceId: "emulator-5554",
    });

    const flowDelete = await runCli([...common, "mobile", "flow", "delete", "checkout-flow"]);
    expect(flowDelete.code).toBe(0);
    expect(JSON.parse(flowDelete.stdout).endpoint).toBe("/api/v1/mobile/flows/checkout-flow");

    // Bundled skill reference & CLI_SKILLS_MANUAL parity
    const mobileRef = readBundledSkill("nous/mobile");
    expect(mobileRef?.markdown).toContain("nous_mobile_script");
    expect(mobileRef?.markdown).toContain("nous_mobile_flow");
    expect(mobileRef?.markdown).toContain("harmony_hdc");
    expect(mobileRef?.markdown).toContain("android|ios|harmony");
    expect(mobileRef?.markdown).toContain("/ws/mobile/:nodeId/:deviceId");
    expect(mobileRef?.markdown).toContain("nous mobile capabilities");
    expect(mobileRef?.markdown).toContain("AMBIGUOUS_DEVICE_NODE");
    expect(mobileRef?.markdown).toContain("protectedDevices");
    expect(CLI_SKILLS_MANUAL).toContain("nous mobile script");
    expect(CLI_SKILLS_MANUAL).toContain("nous mobile flow");
    expect(CLI_SKILLS_MANUAL).toContain("nous_mobile_flow");
    expect(CLI_SKILLS_MANUAL).toContain("android|ios|harmony");
    expect(CLI_SKILLS_MANUAL).toContain("nous/mobile");
    expect(CLI_SKILLS_MANUAL).toContain("/api/v1/mobile/devices");
  });

  it("auto-routes unique --device across multi-node fleets, fails closed with AMBIGUOUS_DEVICE_NODE on collision, and forwards --effort/--fast on `nous session send`", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const body = raw.trim() ? JSON.parse(raw) : undefined;
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/v1/nodes") {
          res.end(
            JSON.stringify({
              nodes: [
                {
                  id: "node-mac",
                  status: "online",
                  capabilities: { mobileCua: { available: true } },
                },
                {
                  id: "node-linux",
                  status: "online",
                  capabilities: { mobileCua: { available: true } },
                },
              ],
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/mobile/devices")) {
          const includeOffline = req.url.includes("includeOffline=true");
          res.end(
            JSON.stringify({
              devices: [
                { deviceId: "IOS-SIM-UNIQUE", nodeId: "node-mac", platform: "ios", state: "booted" },
                { deviceId: "127.0.0.1:5555", nodeId: "node-linux", platform: "harmony", state: "online" },
                { deviceId: "DUP-DEVICE-99", nodeId: "node-mac", platform: "android", state: "online" },
                { deviceId: "DUP-DEVICE-99", nodeId: "node-linux", platform: "android", state: "online" },
                ...(includeOffline
                  ? [
                      {
                        deviceId: "OFFLINE-DEV-7",
                        nodeId: "node-mac",
                        platform: "android",
                        state: "offline",
                      },
                    ]
                  : []),
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true, endpoint: req.url, received: body }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const hubUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const common = ["--hub", hubUrl, "--token", "test-tok", "--json"];

    const prevNodeEnv = process.env.NOUS_NODE_ID;
    delete process.env.NOUS_NODE_ID;
    try {
      // 1. Unique device on node-mac auto-routes without --node (even with 2 online mobile nodes!)
      const snapMac = await runCli([...common, "mobile", "snapshot", "--device", "ios-sim-unique"]);
      expect(snapMac.code).toBe(0);
      expect(JSON.parse(snapMac.stdout).endpoint).toBe("/api/v1/nodes/node-mac/mobile/snapshot");

      // 2. Unique device on node-linux auto-routes across screenshot, act, script
      const shotLinux = await runCli([...common, "mobile", "screenshot", "--device", "127.0.0.1:5555"]);
      expect(shotLinux.code).toBe(0);
      expect(JSON.parse(shotLinux.stdout).endpoint).toBe("/api/v1/nodes/node-linux/mobile/screenshot");

      const actLinux = await runCli([
        ...common,
        "mobile",
        "act",
        "--device",
        "127.0.0.1:5555",
        "--action",
        "back",
      ]);
      expect(actLinux.code).toBe(0);
      expect(JSON.parse(actLinux.stdout).endpoint).toBe("/api/v1/nodes/node-linux/mobile/action");

      const scriptLinux = await runCli([
        ...common,
        "mobile",
        "script",
        "--device",
        "127.0.0.1:5555",
        "--script",
        "await dev.back();",
      ]);
      expect(scriptLinux.code).toBe(0);
      expect(JSON.parse(scriptLinux.stdout).endpoint).toBe("/api/v1/nodes/node-linux/mobile/script");

      // 3. Offline device falls back to includeOffline=true fleet query and auto-routes uniquely
      const snapOffline = await runCli([...common, "mobile", "snapshot", "--device", "OFFLINE-DEV-7"]);
      expect(snapOffline.code).toBe(0);
      expect(JSON.parse(snapOffline.stdout).endpoint).toBe("/api/v1/nodes/node-mac/mobile/snapshot");

      // 4. Ambiguous device present on >1 nodes fails closed with AMBIGUOUS_DEVICE_NODE
      const ambig = await runCli([...common, "mobile", "snapshot", "--device", "DUP-DEVICE-99"]);
      expect(ambig.code).toBe(2);
      const ambigCombined = `${ambig.stdout}\n${ambig.stderr}`;
      expect(ambigCombined).toContain("AMBIGUOUS_DEVICE_NODE");
      expect(ambigCombined).toContain("node-linux");
      expect(ambigCombined).toContain("node-mac");
      expect(ambigCombined).toContain("--node");

      // 5. Explicit --node overrides fleet auto-routing for ambiguous device
      const explicitNode = await runCli([
        ...common,
        "mobile",
        "snapshot",
        "--device",
        "DUP-DEVICE-99",
        "--node",
        "node-linux",
      ]);
      expect(explicitNode.code).toBe(0);
      expect(JSON.parse(explicitNode.stdout).endpoint).toBe("/api/v1/nodes/node-linux/mobile/snapshot");

      // 6. Unknown device falls back to existing multi-node Pass --node error
      const unknown = await runCli([...common, "mobile", "snapshot", "--device", "UNKNOWN-999"]);
      expect(unknown.code).toBe(2);
      expect(`${unknown.stdout}\n${unknown.stderr}`).toMatch(
        /Multiple online nodes available.*Pass --node/,
      );

      // 7. `nous session send --effort high --fast` forwards effort & fast cleanly
      const sendRes = await runCli([
        ...common,
        "session",
        "send",
        "sess_parity_1",
        "--prompt",
        "Run fast verification",
        "--effort",
        "high",
        "--fast",
      ]);
      expect(sendRes.code).toBe(0);
      const sendJson = JSON.parse(sendRes.stdout) as {
        endpoint: string;
        received: Record<string, unknown>;
      };
      expect(sendJson.endpoint).toBe("/api/v1/sessions/sess_parity_1/turns");
      expect(sendJson.received).toMatchObject({
        userPrompt: "Run fast verification",
        effort: "high",
        fast: true,
      });

      // 8. Omitting --effort and --fast leaves both omitted from payload
      const sendPlain = await runCli([
        ...common,
        "session",
        "send",
        "sess_parity_1",
        "--prompt",
        "Default turn",
      ]);
      expect(sendPlain.code).toBe(0);
      const sendPlainBody = JSON.parse(sendPlain.stdout).received as Record<string, unknown>;
      expect(sendPlainBody.effort).toBeUndefined();
      expect(sendPlainBody.fast).toBeUndefined();

      // 9. Invalid --effort fails fast with exit code 2 without hitting Hub
      const reqCountBefore = requests.length;
      const badEffort = await runCli([
        ...common,
        "session",
        "send",
        "sess_parity_1",
        "--prompt",
        "Bad effort",
        "--effort",
        "turbo",
      ]);
      expect(badEffort.code).toBe(2);
      const badEffortErr = JSON.parse(badEffort.stderr.trim()) as { errorCode: string; error: string };
      expect(badEffortErr.errorCode).toBe("CLI_USAGE_ERROR");
      expect(badEffortErr.error).toContain('Invalid --effort "turbo"');
      expect(requests.length).toBe(reqCountBefore);
    } finally {
      if (prevNodeEnv !== undefined) {
        process.env.NOUS_NODE_ID = prevNodeEnv;
      }
    }
  });
});
