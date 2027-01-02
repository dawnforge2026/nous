import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { parsePluginActionArgs } from "./commands/plugins.js";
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

async function runCliText(hubUrl: string, token: string, args: string[]): Promise<string> {
  const cli = buildCli();
  const captured: string[] = [];
  const origLog = console.log;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...parts: unknown[]) => {
    captured.push(parts.map(String).join(" "));
  };
  try {
    await cli.parseAsync(["--hub", hubUrl, "--token", token, ...args], {
      from: "user",
    });
  } finally {
    console.log = origLog;
    process.exitCode = origExitCode;
  }
  return captured.join("\n");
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

  it("supports `nous plugins run-action` for L1 direct execution and L2 owner approval flow", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "nous-cli-plugin-actions-"));
    tempDirs.push(pluginsDir);

    const demoDir = join(pluginsDir, "action-demo");
    mkdirSync(join(demoDir, "ui"), { recursive: true });
    mkdirSync(join(demoDir, "scripts"), { recursive: true });
    writeFileSync(join(demoDir, "ui", "index.html"), "<html><body>Actions</body></html>", "utf-8");
    writeFileSync(
      join(demoDir, "scripts", "echo.mjs"),
      `const env = process.argv[2] || "";
const tag = process.argv[3] || "";
console.log(JSON.stringify({ ok: true, env, tag }));
`,
      "utf-8",
    );
    writeFileSync(
      join(demoDir, "scripts", "deploy.mjs"),
      `const target = process.argv[2] || "";
console.log(JSON.stringify({ deployed: true, target }));
`,
      "utf-8",
    );
    writeFileSync(
      join(demoDir, "nous-plugin.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: "action-demo",
          name: "Action Demo Plugin",
          version: "1.0.0",
          surfaces: [
            { id: "main", title: "Main", slot: "home.widget", entry: "ui/index.html" },
          ],
          dataSources: [],
          actions: [
            {
              id: "echo-args",
              label: "Echo Args",
              level: "L1",
              kind: "collector",
              runtime: "node",
              script: "scripts/echo.mjs",
              args: ["{{env}}", "{{tag}}"],
            },
            {
              id: "deploy-target",
              label: "Deploy Target",
              level: "L2",
              confirmPrompt: "Confirm deploying to target environment?",
              kind: "collector",
              runtime: "node",
              script: "scripts/deploy.mjs",
              args: ["{{target}}"],
            },
          ],
          permissions: {
            hostActions: ["plugin.invoke"],
            execCommands: ["node"],
          },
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

    // Approve & enable plugin first
    await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "approve",
      "action-demo",
      "--enable",
    ]);

    // 1. L1 action executes directly with --args-json merged & overridden by --arg
    const l1Res = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "run-action",
      "action-demo",
      "echo-args",
      "--args-json",
      '{"env":"dev","tag":"v1.2.3"}',
      "--arg",
      "env=staging",
    ])) as {
      ok: boolean;
      status: string;
      level: string;
      payload: { ok: boolean; env: string; tag: string };
    };
    expect(l1Res.ok).toBe(true);
    expect(l1Res.status).toBe("ok");
    expect(l1Res.level).toBe("L1");
    expect(l1Res.payload).toEqual({ ok: true, env: "staging", tag: "v1.2.3" });

    // 2. L2 action without approvalId returns 202 pending_approval
    const l2Pending = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "run-action",
      "action-demo",
      "deploy-target",
      "--arg",
      "target=prod",
    ])) as {
      ok: boolean;
      status: string;
      level: string;
      approvalId?: string;
      confirmPrompt?: string;
    };
    expect(l2Pending.ok).toBe(false);
    expect(l2Pending.status).toBe("pending_approval");
    expect(l2Pending.level).toBe("L2");
    expect(l2Pending.approvalId).toMatch(/^plg_appr_/);
    expect(l2Pending.confirmPrompt).toContain("Confirm deploying");

    // Human-readable output for pending approval prints approvalId, prompt, and re-run hint
    const l2PendingHuman = await runCliText(hub.baseUrl, hub.apiToken, [
      "plugins",
      "run-action",
      "action-demo",
      "deploy-target",
      "--arg",
      "target=prod",
      "--approval-id",
      l2Pending.approvalId!,
    ]);
    expect(l2PendingHuman).toContain(l2Pending.approvalId!);
    expect(l2PendingHuman).toContain("Confirm deploying");
    expect(l2PendingHuman).toContain("--approval-id");

    // 3. Approve via POST /api/v1/approvals/:approvalId/resolve (allow_once)
    const resolveRes = await fetch(
      `${hub.baseUrl}/api/v1/approvals/${encodeURIComponent(l2Pending.approvalId!)}/resolve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${hub.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "allow_once", resolvedBy: "cli-test" }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // 4. Re-running with --approval-id executes single-use and returns ok
    const l2Exec = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "plugins",
      "run-action",
      "action-demo",
      "deploy-target",
      "--arg",
      "target=prod",
      "--approval-id",
      l2Pending.approvalId!,
    ])) as {
      ok: boolean;
      status: string;
      level: string;
      payload: { deployed: boolean; target: string };
    };
    expect(l2Exec.ok).toBe(true);
    expect(l2Exec.status).toBe("ok");
    expect(l2Exec.level).toBe("L2");
    expect(l2Exec.payload).toEqual({ deployed: true, target: "prod" });

    // 5. Human-readable L1 output and parsePluginActionArgs validation checks
    const l1Human = await runCliText(hub.baseUrl, hub.apiToken, [
      "plugins",
      "run-action",
      "action-demo",
      "echo-args",
      "--arg",
      "env=qa",
      "--arg",
      "tag=v2",
    ]);
    expect(l1Human).toContain("action-demo/echo-args [L1] succeeded");
    expect(l1Human).toContain('"env": "qa"');

    expect(() => parsePluginActionArgs(["missing-equals"])).toThrow(/expected key=value/i);
    expect(() => parsePluginActionArgs(["=no-key"])).toThrow(/expected key=value/i);
    expect(() => parsePluginActionArgs(["   =blank-key"])).toThrow(/key cannot be empty/i);
    expect(() => parsePluginActionArgs([], "{not-json")).toThrow(/Invalid --args-json/i);
    expect(() => parsePluginActionArgs([], '["array"]')).toThrow(/JSON object/i);
    expect(() => parsePluginActionArgs([], '{"count":42}')).toThrow(/expected a string value/i);
  });

  it("keeps Rule 6 CLI docs synced across skills-doc.ts, skills/nous/SKILL.md, and skills/nous/references/plugins.md", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const skillMd = readFileSync(join(repoRoot, "skills/nous/SKILL.md"), "utf-8");
    const pluginsRef = readFileSync(join(repoRoot, "skills/nous/references/plugins.md"), "utf-8");

    expect(skillMd.trim().split("\n").length).toBeLessThanOrEqual(45);
    expect(skillMd).toContain("references/plugins.md");
    expect(CLI_SKILLS_MANUAL).toContain("nous plugins list");
    expect(CLI_SKILLS_MANUAL).toContain("nous plugins run-action");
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
      "nous plugins run-action",
    ]) {
      expect(pluginsRef).toContain(cmd);
    }
  });
});
