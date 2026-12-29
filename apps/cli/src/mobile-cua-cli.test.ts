import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { executeCliProcess } from "./index.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("CLI `nous mobile` commands, schema & bundled skill reference", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((r) => srv.close(() => r()));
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

    const dev = await runCli([...common, "mobile", "devices", "--platform", "android", "--include-offline"]);
    expect(dev.code).toBe(0);
    expect(JSON.parse(dev.stdout).endpoint).toBe(
      "/api/v1/nodes/node-m1/mobile/devices?platform=android&includeOffline=true",
    );

    const snap = await runCli([
      ...common,
      "mobile",
      "snapshot",
      "--device",
      "emulator-5554",
      "--delta",
      "--role",
      "button",
      "--text-contains",
      "OK",
    ]);
    expect(snap.code).toBe(0);
    expect(JSON.parse(snap.stdout).received).toMatchObject({
      deviceId: "emulator-5554",
      delta: true,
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

    // Bundled skill reference & CLI_SKILLS_MANUAL parity
    const mobileRef = readBundledSkill("nous/mobile");
    expect(mobileRef?.markdown).toContain("nous_mobile_script");
    expect(mobileRef?.markdown).toContain("nous mobile capabilities");
    expect(CLI_SKILLS_MANUAL).toContain("nous mobile script");
    expect(CLI_SKILLS_MANUAL).toContain("nous/mobile");
  });
});
