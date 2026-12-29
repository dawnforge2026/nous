import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../..");

describe("@nous/cli bots simulate-policy & Rule 6 docs sync", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function runCli(args: string[]): Promise<string> {
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      out.push(parts.map(String).join(" "));
    });
    try {
      const cli = buildCli();
      await cli.parseAsync(["node", "nous", ...args]);
      return out.join("\n");
    } finally {
      spy.mockRestore();
    }
  }

  it("executes `nous bots simulate-policy --json` and human output end-to-end against Hub", async () => {
    const dir = join(
      tmpdir(),
      `nous-cli-policy-sim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "cli-policy-sim-token",
      outboxPollMs: 30,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-cli-sim",
      name: "CLI Sim Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_cli_sim",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "sim-bot",
      slug: "sim-bot",
      defaultNodeId: "node-cli-sim",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "CLI Sim Session" });

    const baseArgs = ["--hub", info.baseUrl, "--token", hub.apiToken];

    // 1. JSON mode: Hard L2 git push main -> ask_l2
    const jsonOut = await runCli([
      ...baseArgs,
      "--json",
      "bots",
      "simulate-policy",
      "sim-bot",
      "--tool",
      "run_command",
      "--command",
      "git push origin main",
    ]);
    const parsed = JSON.parse(jsonOut) as {
      ok: boolean;
      verdict: string;
      effectiveLevel: string;
      winningLayer: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.verdict).toBe("ask_l2");
    expect(parsed.effectiveLevel).toBe("L2");

    // 2. Grant Soft L2 `rm_recursive_force` and verify `--session` picks up the grant
    hub.orchestrator.grantApproval({
      scopeKind: "lane",
      scopeId: sess.logicalLaneId || sess.id,
      botId: bot.id,
      matchedRule: "rm_recursive_force",
      targetScope: "*",
      grantedBy: "owner",
    });

    const grantedJsonOut = await runCli([
      ...baseArgs,
      "--json",
      "bots",
      "simulate-policy",
      bot.id,
      "--tool",
      "run_command",
      "--command",
      "rm -rf ./dist",
      "--session",
      sess.id,
    ]);
    const granted = JSON.parse(grantedJsonOut) as {
      verdict: string;
      winningLayer: string;
      matchedGrant?: { matchedRule: string };
    };
    expect(granted.verdict).toBe("allow");
    expect(granted.winningLayer).toBe("approval_grant");
    expect(granted.matchedGrant?.matchedRule).toBe("rm_recursive_force");

    // 3. Human output mode
    const humanOut = await runCli([
      ...baseArgs,
      "bots",
      "simulate-policy",
      bot.id,
      "--tool",
      "write_file",
      "--path",
      "src/index.ts",
      "--permission-level",
      "L0",
    ]);
    expect(humanOut).toContain("[DENY]");
    expect(humanOut).toContain("permission_policy");
  });

  it("keeps CLI skills-doc.ts and skills/nous/references/ops.md synchronized with `nous bots simulate-policy`", () => {
    expect(CLI_SKILLS_MANUAL).toContain("nous bots simulate-policy");
    const opsMd = readFileSync(join(REPO_ROOT, "skills/nous/references/ops.md"), "utf-8");
    expect(opsMd).toContain("nous bots simulate-policy");
  });
});
