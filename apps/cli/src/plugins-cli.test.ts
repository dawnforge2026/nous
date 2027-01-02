import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const hubs: HubServer[] = [];
const tempDirs: string[] = [];

async function runCliJson(hubUrl: string, token: string, args: string[]): Promise<unknown> {
  const cli = buildCli();
  const captured: string[] = [];
  const origLog = console.log;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...parts: unknown[]) => {
    captured.push(parts.map(String).join(" "));
  };
  try {
    await cli.parseAsync(["--hub", hubUrl, "--token", token, "--json", ...args], {
      from: "user",
    });
  } finally {
    console.log = origLog;
    process.exitCode = origExitCode;
  }
  return JSON.parse(captured.join("\n"));
}

afterEach(async () => {
  while (hubs.length > 0) {
    await hubs.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI `nous plugins` commands & Rule 6 docs parity", () => {
  it("supports validate, list, reload, approve, enable, disable, test-source, and snapshot with --json", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "nous-cli-plugins-"));
    tempDirs.push(pluginsDir);

    const demoDir = join(pluginsDir, "cli-demo");
    mkdirSync(join(demoDir, "ui"), { recursive: true });
    writeFileSync(join(demoDir, "ui", "index.html"), "<html><body>Demo</body></html>", "utf-8");
    writeFileSync(
      join(demoDir, "nous-plugin.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: "cli-demo",
          name: "CLI Demo Plugin",
          version: "1.0.0",
          surfaces: [
            { id: "main", title: "Main", slot: "home.widget", entry: "ui/index.html" },
          ],
          dataSources: [
            { id: "bots", kind: "nous_query", query: "bots.summary", staleTtlSec: 60 },
          ],
          permissions: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      pluginsDir,
      pluginSchedulerTickMs: 0,
      anomalyScanIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();

    // 1. Offline validate (valid + invalid)
    const validated = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "validate",
      demoDir,
    ])) as { ok: boolean; valid: boolean; pluginId: string; permissionsHash: string };
    expect(validated.ok).toBe(true);
    expect(validated.valid).toBe(true);
    expect(validated.pluginId).toBe("cli-demo");
    expect(validated.permissionsHash).toHaveLength(64);

    const invalidDir = join(pluginsDir, "invalid-local");
    mkdirSync(invalidDir, { recursive: true });
    const invalidRes = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "validate",
      invalidDir,
    ])) as { ok: boolean; valid: boolean; error: string };
    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.valid).toBe(false);
    expect(invalidRes.error).toContain("nous-plugin.json");

    // 2. list
    const listed = (await runCliJson(hub.baseUrl, hub.apiToken, ["plugins", "list"])) as {
      plugins: Array<{ id: string; status: string; permissionsHash: string }>;
    };
    expect(listed.plugins).toHaveLength(1);
    expect(listed.plugins[0]?.status).toBe("pending_approval");

    // 3. test-source (allowed for admin token even before approval)
    const tested = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "test-source",
      "cli-demo",
      "bots",
    ])) as { ok: boolean; status: string; payload: { query: string } };
    expect(tested.ok).toBe(true);
    expect(tested.payload.query).toBe("bots.summary");

    // 4. approve --enable --hash
    const approved = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "approve",
      "cli-demo",
      "--enable",
      "--hash",
      validated.permissionsHash,
    ])) as { ok: boolean; plugin: { status: string; enabled: boolean; approved: boolean } };
    expect(approved.ok).toBe(true);
    expect(approved.plugin.status).toBe("enabled");
    expect(approved.plugin.enabled).toBe(true);
    expect(approved.plugin.approved).toBe(true);

    // 5. disable & enable
    const disabled = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "disable",
      "cli-demo",
    ])) as { ok: boolean; plugin: { status: string; enabled: boolean } };
    expect(disabled.plugin.status).toBe("disabled");

    const enabled = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "enable",
      "cli-demo",
    ])) as { ok: boolean; plugin: { status: string; enabled: boolean } };
    expect(enabled.plugin.status).toBe("enabled");

    // 6. snapshot (--refresh)
    const snap = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "snapshot",
      "cli-demo",
      "bots",
      "--refresh",
    ])) as { status: string; stale: boolean; payload: { query: string } };
    expect(snap.status).toBe("ok");
    expect(snap.stale).toBe(false);
    expect(snap.payload.query).toBe("bots.summary");

    // 7. reload (discovers both cli-demo and invalid-local created inside pluginsDir)
    const reloaded = (await runCliJson(hub.baseUrl, hub.apiToken, ["plugins", "reload"])) as {
      ok: boolean;
      plugins: Array<{ id: string; status: string }>;
    };
    expect(reloaded.ok).toBe(true);
    expect(reloaded.plugins.map((p) => ({ id: p.id, status: p.status }))).toEqual([
      { id: "cli-demo", status: "enabled" },
      { id: "invalid-local", status: "invalid" },
    ]);
  });

  it("keeps Rule 6 CLI docs synced across skills-doc.ts, skills/nous/SKILL.md, and skills/nous/references/plugins.md", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const skillMd = readFileSync(join(repoRoot, "skills/nous/SKILL.md"), "utf-8");
    const pluginsRef = readFileSync(join(repoRoot, "skills/nous/references/plugins.md"), "utf-8");

    expect(skillMd.trim().split("\n").length).toBeLessThanOrEqual(45);
    expect(skillMd).toContain("references/plugins.md");
    expect(CLI_SKILLS_MANUAL).toContain("nous plugins list");
    expect(CLI_SKILLS_MANUAL).toContain("nous/plugins");

    for (const cmd of [
      "nous plugins list",
      "nous plugins validate",
      "nous plugins reload",
      "nous plugins approve",
      "nous plugins enable",
      "nous plugins disable",
      "nous plugins test-source",
      "nous plugins snapshot",
    ]) {
      expect(pluginsRef).toContain(cmd);
    }
  });
});
