import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import {
  generateCompletionScript,
  introspectCommandTree,
  parseCompletionShell,
} from "./commands/completion.js";
import {
  parseWatchIntervalSeconds,
  renderClusterStatusDashboard,
  runStatusWatchLoop,
  sanitizeDisplayText,
  shouldUseAnsiColor,
  type ClusterStatusSummary,
} from "./commands/status.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const activeHubs: HubServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
});

async function runCliCapture(argv: string[]): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | string | undefined;
}> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => {
    outLines.push(args.map((a) => String(a)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errLines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await buildCli().parseAsync(["node", "nous", ...argv]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return {
    stdout: outLines.join("\n").trim(),
    stderr: errLines.join("\n").trim(),
    exitCode,
  };
}

async function allocateClosedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
  return port;
}

describe("@nous/cli `nous status` cluster dashboard", () => {
  it("renders structured --json and human ANSI / --no-color dashboards against a live ephemeral HubServer", async () => {
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cli-status-test-token",
      profileName: "home",
      networkBoundary: "local_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    activeHubs.push(hub);
    const info = await hub.start();

    // Seed 2 nodes (1 online with CUA + telemetry, 1 offline)
    hub.orchestrator.upsertNode({
      id: "node-mac-1",
      name: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pub_mac_1",
      status: "online",
      cpuLoadPct: 24.6,
      memoryUsedMb: 2048,
      agentVersion: "0.9.0",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: true,
        desktopCua: {
          available: true,
          provider: "macos-ax",
          backgroundInput: true,
        },
        osSandbox: "seatbelt",
        cow: "apfs",
      },
    });
    hub.orchestrator.upsertNode({
      id: "node-linux-2",
      name: "Build Box",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_linux_2",
      status: "offline",
      agentVersion: "0.8.9",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "bwrap",
        cow: "none",
      },
    });

    // Seed bot
    const bot = hub.orchestrator.createBot({
      id: "bot-coder",
      name: "Coder Bot",
      defaultNodeId: "node-mac-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/nous-test-coder",
    });

    // Seed active running session
    const runningSess = hub.orchestrator.createSession({
      id: "sess-run-1",
      botId: bot.id,
      nodeId: "node-mac-1",
      title: "Implement CLI dashboard",
      branchName: "feat/cli-status",
      provider: "codex-acp",
      model: "gpt-5.4",
    });
    const runTurn = hub.orchestrator.submitTurn({
      callerId: "cli-owner",
      sessionId: runningSess.id,
      userPrompt: "Implement status command",
      requestId: "req-run-1",
      cwd: "/tmp/nous-test-coder",
    });

    // Seed session waiting on Hard L2 & Soft L2 approvals (with synthetic secret to verify redaction)
    const approvalSess = hub.orchestrator.createSession({
      id: "sess-appr-1",
      botId: bot.id,
      nodeId: "node-mac-1",
      title: "Deploy release artifact",
      branchName: "feat/deploy",
      provider: "codex-acp",
      model: "gpt-5.4",
    });
    const apprTurn = hub.orchestrator.submitTurn({
      callerId: "cli-owner",
      sessionId: approvalSess.id,
      userPrompt: "Push branch",
      requestId: "req-appr-1",
      cwd: "/tmp/nous-test-coder",
    });
    const syntheticBearerSecret = ["sk", "supersecretvalue1234567890"].join("-");
    const syntheticPatSecret = ["ghp", "1234567890abcdefghij"].join("_");

    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_hard_1",
      sessionId: approvalSess.id,
      runId: apprTurn.runId,
      generation: apprTurn.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "run_command",
      summary: `git reset --hard with token Bearer ${syntheticBearerSecret}`,
      commandPreview: "git reset --hard HEAD~1",
      matchedRule: "git_reset_hard",
      denyAllowSession: true,
      riskTier: "hard_l2",
      createdAt: Date.now(),
    });
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_soft_1",
      sessionId: runningSess.id,
      runId: runTurn.runId,
      generation: runTurn.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "run_command",
      summary: "git push origin feat/cli-status",
      commandPreview: "git push origin feat/cli-status",
      matchedRule: "git_push_feature",
      riskTier: "soft_l2",
      createdAt: Date.now(),
    });

    // Seed Decision Card
    hub.orchestrator.createDecisionRequest({
      id: "dec_1",
      sessionId: runningSess.id,
      botId: bot.id,
      title: "Select rollout strategy",
      question: "Which environment should receive canary first?",
      options: [
        { id: "opt_a", label: "Staging" },
        { id: "opt_b", label: "Canary" },
      ],
    });

    // Seed Browser Takeover
    hub.orchestrator.createBrowserTakeover({
      id: "bt_1",
      sessionId: runningSess.id,
      botId: bot.id,
      nodeId: "node-mac-1",
      profileId: "default",
      origin: "bot_request",
      reason: "Complete SSO login for https://example.com?token=secretvalue123456",
    });

    // Seed Terminal Attention
    hub.orchestrator.reconcileTerminalStatusSnapshot(
      "node-mac-1",
      [
        {
          address: "main/0",
          name: "worker-pty",
          agent: "claude",
          state: "waiting_input",
          snippet: "Approve migration? [y/N]",
        },
      ],
      Date.now(),
    );

    // Seed Failed Job on a dedicated session
    const failedSess = hub.orchestrator.createSession({
      id: "sess-fail-1",
      botId: bot.id,
      nodeId: "node-mac-1",
      title: "Nightly build check",
    });
    const failedTurn = hub.orchestrator.submitTurn({
      callerId: "cli-owner",
      sessionId: failedSess.id,
      userPrompt: "Run nightly check",
      requestId: "req-fail-1",
      cwd: "/tmp/nous-test-coder",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: failedSess.id,
      runId: failedTurn.runId,
      generation: failedTurn.generation,
      event: {
        type: "error",
        code: "TEST_FAILURE",
        message: `CI step failed with ${syntheticPatSecret}`,
        retryable: false,
      },
    });

    // 1. Verify `nous status --json`
    const jsonRes = await runCliCapture([
      "--hub",
      info.baseUrl,
      "--token",
      "cli-status-test-token",
      "status",
      "--json",
    ]);
    expect(jsonRes.exitCode).toBeUndefined();
    const summary = JSON.parse(jsonRes.stdout) as ClusterStatusSummary;
    expect(summary.ok).toBe(true);
    expect(summary.hub).toMatchObject({
      profile: "home",
      networkBoundary: "local_only",
      nodesOnline: 1,
      nodesTotal: 2,
    });
    expect(summary.botsCount).toBe(1);
    expect(summary.nodes).toHaveLength(2);
    expect(summary.nodes[0]).toMatchObject({
      id: "node-mac-1",
      name: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      status: "online",
      cpuLoadPct: 24.6,
      memoryUsedMb: 2048,
      desktopCua: true,
      browserCua: true,
      agentVersion: "0.9.0",
    });
    expect(summary.nodes[1]).toMatchObject({
      id: "node-linux-2",
      status: "offline",
      desktopCua: false,
      browserCua: false,
    });
    expect(summary.sessions.activeCount).toBeGreaterThanOrEqual(2);
    expect(summary.sessions.items.some((s) => s.botName === "Coder Bot")).toBe(true);
    expect(summary.sessions.items.some((s) => s.branchName === "feat/cli-status")).toBe(true);

    expect(summary.inbox.hardL2ApprovalsCount).toBe(1);
    expect(summary.inbox.softL2ApprovalsCount).toBe(1);
    expect(summary.inbox.decisionsCount).toBe(1);
    expect(summary.inbox.browserTakeoversCount).toBe(1);
    expect(summary.inbox.terminalAttentionCount).toBe(1);
    expect(summary.inbox.failedJobsCount).toBe(1);
    expect(summary.inbox.offlineNodesCount).toBe(1);
    expect(summary.inbox.totalCount).toBe(7);

    // Verify strict secret redaction in JSON urgent items
    const serializedUrgent = JSON.stringify(summary.inbox.urgentItems);
    expect(serializedUrgent).not.toContain(syntheticBearerSecret);
    expect(serializedUrgent).not.toContain("secretvalue123456");
    expect(serializedUrgent).not.toContain(syntheticPatSecret);
    expect(serializedUrgent).toContain("[REDACTED_SECRET]");

    // 2. Verify human `--no-color` rendering via CLI
    const plainRes = await runCliCapture([
      "--hub",
      info.baseUrl,
      "--token",
      "cli-status-test-token",
      "status",
      "--no-color",
    ]);
    expect(plainRes.exitCode).toBeUndefined();
    expect(plainRes.stdout).not.toMatch(/\x1b\[/);
    expect(plainRes.stdout).toContain("NOUS CLUSTER STATUS");
    expect(plainRes.stdout).toContain("Profile: home");
    expect(plainRes.stdout).toContain("1/2 online");
    expect(plainRes.stdout).toContain("Mac Studio");
    expect(plainRes.stdout).toContain("24.6%");
    expect(plainRes.stdout).toContain("2.0 GB");
    expect(plainRes.stdout).toContain("[Desktop CUA]");
    expect(plainRes.stdout).toContain("[Browser CUA]");
    expect(plainRes.stdout).toContain("Coder Bot");
    expect(plainRes.stdout).toContain("feat/cli-status");
    expect(plainRes.stdout).toContain("Hard L2: 1");
    expect(plainRes.stdout).toContain("Soft L2: 1");
    expect(plainRes.stdout).toContain("Decisions: 1");
    expect(plainRes.stdout).toContain("Failed Jobs: 1");
    expect(plainRes.stdout).toContain("Browser Takeovers: 1");
    expect(plainRes.stdout).toContain("Terminal Attention: 1");
    expect(plainRes.stdout).not.toContain(syntheticBearerSecret);
    expect(plainRes.stdout).not.toContain(syntheticPatSecret);

    // 3. Verify ANSI color output when enabled
    const colored = renderClusterStatusDashboard(summary, { color: true });
    expect(colored).toMatch(/\x1b\[/);
    expect(colored).toContain("NOUS CLUSTER STATUS");
    expect(colored).toContain("Mac Studio");
  });

  it("handles unreachable Hub gracefully with actionable diagnostics and exit code 1", async () => {
    const closedPort = await allocateClosedPort();
    const deadHubUrl = `http://127.0.0.1:${closedPort}`;

    const humanRes = await runCliCapture(["--hub", deadHubUrl, "status", "--no-color"]);
    expect(humanRes.exitCode).toBe(1);
    expect(humanRes.stderr).toContain("OFFLINE / UNREACHABLE");
    expect(humanRes.stderr).toContain(deadHubUrl);
    expect(humanRes.stderr).toContain("nous all-in-one");
    expect(humanRes.stderr).toContain("nous doctor");

    const jsonRes = await runCliCapture(["--hub", deadHubUrl, "status", "--json"]);
    expect(jsonRes.exitCode).toBe(1);
    const parsed = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      errorCode: string;
      hub: { url: string; reachable: boolean };
      diagnostics: string[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.errorCode).toBe("HUB_UNREACHABLE");
    expect(parsed.hub).toEqual({ url: deadHubUrl, reachable: false });
    expect(parsed.diagnostics.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces ANSI color auto-detection, --watch interval bounds, redaction, and clean watch teardown", async () => {
    expect(shouldUseAnsiColor({ isTTY: true, noColorFlag: false, env: {} })).toBe(true);
    expect(shouldUseAnsiColor({ isTTY: false, noColorFlag: false, env: {} })).toBe(false);
    expect(shouldUseAnsiColor({ isTTY: true, noColorFlag: true, env: {} })).toBe(false);
    expect(shouldUseAnsiColor({ isTTY: true, noColorFlag: false, env: { NO_COLOR: "1" } })).toBe(
      false,
    );
    expect(shouldUseAnsiColor({ isTTY: true, noColorFlag: false, env: { NO_COLOR: "" } })).toBe(
      false,
    );
    expect(shouldUseAnsiColor({ isTTY: true, noColorFlag: false, env: { TERM: "dumb" } })).toBe(
      false,
    );

    expect(parseWatchIntervalSeconds(undefined)).toBeNull();
    expect(parseWatchIntervalSeconds(false)).toBeNull();
    expect(parseWatchIntervalSeconds(true)).toBe(3);
    expect(parseWatchIntervalSeconds("5")).toBe(5);
    expect(parseWatchIntervalSeconds("1")).toBe(1);
    expect(() => parseWatchIntervalSeconds("0")).toThrow(/Invalid --watch interval/);
    expect(() => parseWatchIntervalSeconds("-2")).toThrow(/Invalid --watch interval/);
    expect(() => parseWatchIntervalSeconds("abc")).toThrow(/Invalid --watch interval/);

    expect(sanitizeDisplayText("hello \x1b[31mworld\x1b[0m\nnext", 60)).toBe("hello world next");
    expect(sanitizeDisplayText("api_key=super_secret_12345678", 80)).toBe(
      "api_key=[REDACTED_SECRET]",
    );

    // Watch loop executes poll and cleanly stops on abort
    const ac = new AbortController();
    let ticks = 0;
    await runStatusWatchLoop({
      intervalSec: 1,
      signal: ac.signal,
      pollOnce: async () => ({
        ok: false,
        fetchedAt: Date.now(),
        hub: { url: "http://127.0.0.1:1", reachable: false },
        errorCode: "HUB_UNREACHABLE",
        error: "ECONNREFUSED",
        diagnostics: ["Start Hub"],
      }),
      render: (_res, tick) => {
        ticks = tick + 1;
        ac.abort();
      },
    });
    expect(ticks).toBe(1);
  });
});

describe("@nous/cli `nous completion <bash|zsh|fish>` auto-introspected shell completions", () => {
  it("generates valid non-empty completion scripts for bash, zsh, and fish containing live commands, nested subcommands, aliases, and flags", async () => {
    const bashRes = await runCliCapture(["completion", "bash"]);
    expect(bashRes.exitCode).toBeUndefined();
    const bashScript = bashRes.stdout;
    expect(bashScript).toContain("complete -o default -F _nous_completions nous");
    expect(bashScript).toContain("source <(nous completion bash)");
    for (const token of [
      "session",
      "sessions",
      "nodes",
      "bots",
      "workstreams",
      "workstream",
      "status",
      "completion",
      "browser",
      "takeovers",
      "doc",
      "docs",
      "--json",
      "--hub",
      "--token",
      "--watch",
      "--no-color",
      "bash zsh fish",
    ]) {
      expect(bashScript).toContain(token);
    }

    // Syntax-check generated Bash completion script with `bash -n` when bash is available
    if (process.platform !== "win32") {
      execFileSync("bash", ["-n"], { input: bashScript, stdio: ["pipe", "pipe", "pipe"] });
    }

    const zshRes = await runCliCapture(["completion", "zsh"]);
    expect(zshRes.exitCode).toBeUndefined();
    const zshScript = zshRes.stdout;
    expect(zshScript.startsWith("#compdef nous")).toBe(true);
    expect(zshScript).toContain("_nous()");
    expect(zshScript).toContain("_describe");
    for (const token of [
      "session",
      "sessions",
      "nodes",
      "bots",
      "workstreams",
      "status",
      "completion",
      "takeovers",
      "--json",
      "--hub",
      "--watch",
    ]) {
      expect(zshScript).toContain(token);
    }

    const fishRes = await runCliCapture(["completion", "fish"]);
    expect(fishRes.exitCode).toBeUndefined();
    const fishScript = fishRes.stdout;
    expect(fishScript).toContain("complete -c nous -e");
    expect(fishScript).toContain("function __nous_cmd_path");
    expect(fishScript).toContain("function __nous_using_path");
    for (const token of [
      "-a 'session'",
      "-a 'nodes'",
      "-a 'bots'",
      "-a 'workstreams'",
      "-a 'status'",
      "-a 'completion'",
      "-a 'takeovers'",
      "-l 'json'",
      "-l 'hub'",
      "-l 'watch'",
      "-l 'no-color'",
      "-a 'bash zsh fish'",
    ]) {
      expect(fishScript).toContain(token);
    }
  });

  it("dynamically reflects newly registered commands/subcommands/flags via live Commander introspection", () => {
    const cli = buildCli();
    const synthetic = cli.command("synthetic-probe").description("Dynamic introspection check");
    synthetic
      .command("ping")
      .description("Ping probe")
      .option("--probe-flag <val>", "Synthetic flag");

    const tree = introspectCommandTree(cli);
    const probeNode = tree.subcommands.find((c) => c.name === "synthetic-probe");
    expect(probeNode).toBeDefined();
    expect(probeNode?.subcommands.map((c) => c.name)).toContain("ping");

    for (const shell of ["bash", "zsh", "fish"] as const) {
      const script = generateCompletionScript(cli, shell);
      expect(script).toContain("synthetic-probe");
      expect(script).toContain("ping");
      expect(script).toContain(shell === "fish" ? "-l 'probe-flag'" : "--probe-flag");
    }
  });

  it("rejects unknown shells with a clear error", async () => {
    expect(() => parseCompletionShell("powershell")).toThrow(/Unsupported shell "powershell"/);
    await expect(runCliCapture(["completion", "unknown-shell"])).rejects.toThrow(
      /Unsupported shell "unknown-shell"/,
    );
  });

  it("keeps schema, CLI_SKILLS_MANUAL, skills/nous/SKILL.md, and references/ops.md in parity", async () => {
    const schemaRes = await runCliCapture(["schema"]);
    const schema = JSON.parse(schemaRes.stdout) as { commands: string[] };
    expect(schema.commands).toContain("status");
    expect(schema.commands).toContain("completion");

    expect(CLI_SKILLS_MANUAL).toContain("nous status [--watch [seconds]] [--no-color] [--json]");
    expect(CLI_SKILLS_MANUAL).toContain("nous completion <bash|zsh|fish>");

    const rootSkill = readBundledSkill("nous");
    expect(rootSkill?.markdown).toContain("nous status --json");
    expect(rootSkill?.markdown.split(/\r?\n/).length).toBeLessThanOrEqual(45);

    const opsRef = readBundledSkill("nous/ops");
    expect(opsRef?.markdown).toContain("nous status --json");
    expect(opsRef?.markdown).toContain("nous completion bash");
    expect(opsRef?.markdown).toContain("nous completion zsh");
    expect(opsRef?.markdown).toContain("nous completion fish");
  });
});
