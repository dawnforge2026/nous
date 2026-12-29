import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import { formatWorkflowRunHuman } from "./commands/recipes.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const hubs: HubServer[] = [];
const tempDirs: string[] = [];

async function runCliJson(hubUrl: string, token: string, args: string[]): Promise<unknown> {
  const cli = buildCli();
  const captured: string[] = [];
  const origLog = console.log;
  console.log = (...parts: unknown[]) => {
    captured.push(parts.map(String).join(" "));
  };
  try {
    await cli.parseAsync(["--hub", hubUrl, "--token", token, "--json", ...args], {
      from: "user",
    });
  } finally {
    console.log = origLog;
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

describe("CLI `nous recipes` commands & Rule 6 skills docs sync", () => {
  it("supports list, show, save, run (with --worktree-path/--worktree-id), runs, approve-gate, cancel, and delete with --json & TTY parity", async () => {
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      outboxPollMs: 50,
      cronTickMs: 60_000,
      anomalyScanIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();
    await hub.knowledge.init();

    hub.orchestrator.upsertNode({
      id: "node-cli",
      name: "CLI Node",
      platform: "linux",
      arch: "x64",
      publicKey: "cli-pub",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    hub.orchestrator.createBot({
      id: "bot-cli",
      name: "CLI Bot",
      slug: "cli-bot",
      defaultNodeId: "node-cli",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: process.cwd(),
      permissionPolicy: "L1",
    });

    // 1. list
    const listed = (await runCliJson(hub.baseUrl, hub.apiToken, ["recipes", "list"])) as {
      recipes: Array<{ slug: string }>;
    };
    expect(listed.recipes.some((r) => r.slug === "pr-audit-pipeline")).toBe(true);

    // 2. show
    const shown = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "show",
      "pr-audit-pipeline",
    ])) as { recipe: { slug: string; stages: unknown[] } };
    expect(shown.recipe.slug).toBe("pr-audit-pipeline");
    expect(shown.recipe.stages.length).toBeGreaterThanOrEqual(2);

    // 3. save
    const dir = mkdtempSync(join(tmpdir(), "nous-cli-recipe-"));
    tempDirs.push(dir);
    const recipeFile = join(dir, "cli-demo.json");
    writeFileSync(
      recipeFile,
      JSON.stringify({
        slug: "cli-demo",
        name: "CLI Demo Pipeline",
        description: "Demo",
        inputs: [{ key: "target", label: "Target", type: "string", required: true }],
        stages: [
          {
            id: "step1",
            name: "Step 1",
            kind: "bot",
            botSlug: "cli-bot",
            approvalGate: true,
            promptTemplate: "Run {{inputs.target}}",
          },
          {
            id: "step2",
            name: "Step 2",
            kind: "bot",
            botSlug: "cli-bot",
            dependsOn: ["step1"],
            promptTemplate: "Follow {{prev.summary}}",
          },
        ],
      }),
      "utf-8",
    );

    const saved = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "save",
      "cli-demo",
      "--file",
      recipeFile,
    ])) as { recipe: { slug: string } };
    expect(saved.recipe.slug).toBe("cli-demo");

    // 4. run with --worktree-path & --worktree-id
    const started = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "run",
      "cli-demo",
      "--input",
      "target=alpha",
      "--worktree-path",
      "/repo/wt-cli-1",
      "--worktree-id",
      "wt_cli_1",
    ])) as {
      run: import("@nous/protocol").WorkflowRun;
    };
    expect(started.run.status).toBe("running");
    expect(started.run.sharedWorktreePath).toBe("/repo/wt-cli-1");
    expect(started.run.sharedWorktreeId).toBe("wt_cli_1");
    expect(started.run.stages[0]?.kind).toBe("bot");
    expect(started.run.stages[0]?.iterationCount).toBe(0);

    // Complete stage1 with structured JSON -> enters waiting_gate
    const s1Sess = started.run.stages[0]!.sessionId!;
    const active = hub.orchestrator.getActiveRun(s1Sess);
    hub.orchestrator.ingestTurnEvent({
      sessionId: s1Sess,
      runId: active?.runId ?? "run_cli_1",
      generation: active?.generation ?? 1,
      event: { type: "done", finalText: 'Step 1 done\n```json\n{"score":98}\n```' },
    });

    // 5. runs + TTY human formatter parity
    const runsRes = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "runs",
      "--recipe",
      "cli-demo",
    ])) as { runs: import("@nous/protocol").WorkflowRun[] };
    expect(runsRes.runs[0]?.status).toBe("waiting_gate");
    expect(runsRes.runs[0]?.stages[0]?.outputs).toEqual({ score: 98 });

    const ttyRendered = formatWorkflowRunHuman({
      ...runsRes.runs[0]!,
      stages: runsRes.runs[0]!.stages.map((st, idx) =>
        idx === 0 ? { ...st, iterationCount: 1 } : st,
      ),
    });
    expect(ttyRendered).toContain("<bot>");
    expect(ttyRendered).toContain("iter=1");
    expect(ttyRendered).toContain('{"score":98}');
    expect(ttyRendered).toContain("worktree=/repo/wt-cli-1");

    // 6. approve-gate
    const approved = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "approve-gate",
      started.run.id,
      "--note",
      "CLI approved",
    ])) as { run: { status: string; stages: Array<{ status: string }> } };
    expect(approved.run.status).toBe("running");
    expect(approved.run.stages[0]?.status).toBe("completed");
    expect(approved.run.stages[1]?.status).toBe("running");

    // 7. cancel
    const cancelled = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "cancel",
      started.run.id,
      "--reason",
      "CLI cancel test",
    ])) as { run: { status: string } };
    expect(cancelled.run.status).toBe("cancelled");

    // 8. delete
    const deleted = (await runCliJson(hub.baseUrl, hub.apiToken, [
      "recipes",
      "delete",
      "cli-demo",
    ])) as { ok: boolean; slug: string };
    expect(deleted.ok).toBe(true);
    expect(deleted.slug).toBe("cli-demo");
  });

  it("keeps Rule 6 CLI docs synced in skills-doc.ts and skills/nous/references/ops.md", () => {
    expect(CLI_SKILLS_MANUAL).toContain("nous recipes list --json");
    expect(CLI_SKILLS_MANUAL).toContain("nous recipes approve-gate");
    expect(CLI_SKILLS_MANUAL).toContain("--worktree-path");
    expect(CLI_SKILLS_MANUAL).toContain("nous_recipe_run");
    expect(CLI_SKILLS_MANUAL).toContain("run_recipe");

    const here = dirname(fileURLToPath(import.meta.url));
    const opsMd = readFileSync(resolve(here, "../../../skills/nous/references/ops.md"), "utf-8");
    expect(opsMd).toContain("nous recipes list --json");
    expect(opsMd).toContain("nous recipes approve-gate");
    expect(opsMd).toContain("nous recipes cancel");
    expect(opsMd).toContain("--worktree-path");
  });
});
