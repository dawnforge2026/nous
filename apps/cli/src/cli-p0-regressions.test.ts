import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Option } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import {
  apiJson,
  CliError,
  printOut,
  resolveCliToken,
} from "./cli-helpers.js";
import {
  generateCompletionScript,
  introspectCommandTree,
} from "./commands/completion.js";
import { parseRaceTargetSpec } from "./commands/races.js";
import { buildCli, executeCliProcess } from "./index.js";
import { pruneLifecycleBackups } from "./lifecycle.js";
import { initProfile, renderDeploymentArtifact } from "./profile-config.js";
import { installBundledSkills, listBundledSkills, readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = resolve(__dirname, "..", "dist", "index.js");

const tempDirs: string[] = [];
const activeHubs: HubServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function startTestHub(token = "cli-p0-reg-token"): Promise<{
  hub: HubServer;
  baseUrl: string;
  token: string;
}> {
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    apiToken: token,
    profileName: "test-reg",
    networkBoundary: "local_only",
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });
  activeHubs.push(hub);
  const info = await hub.start();
  return { hub, baseUrl: info.baseUrl, token };
}

describe("@nous/cli P0/P1 regressions, startup cleanliness, validation & Rule 6 parity", () => {
  it("streams liveText diffs without duplicating finalText and resets cursorSeq on --allow-new-root rollover", async () => {
    const { hub, baseUrl, token } = await startTestHub();
    const dir = join(tmpdir(), `nous-cli-stream-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    hub.orchestrator.upsertNode({
      id: "node-s1",
      name: "Stream Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_s1",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-s1",
      name: "Stream Bot",
      defaultNodeId: "node-s1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({
      id: "sess_stream_1",
      botId: bot.id,
      nodeId: "node-s1",
      title: "Stream session",
    });

    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });

    const streamPromise = buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "--token",
      token,
      "session",
      "send",
      session.id,
      "--prompt",
      "stream test",
      "--stream",
      "--wait-timeout-sec",
      "10",
    ]);

    let activeRun = hub.orchestrator.getActiveRun(session.id);
    for (let i = 0; i < 40 && !activeRun; i++) {
      await new Promise((r) => setTimeout(r, 25));
      activeRun = hub.orchestrator.getActiveRun(session.id);
    }
    expect(activeRun).toBeDefined();

    // Emit ephemeral text deltas (liveText) -> wait for poll -> emit more -> emit assistant_final
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: activeRun!.runId,
      generation: activeRun!.generation,
      event: { type: "text_delta", text: "Hello " },
    });
    await new Promise((r) => setTimeout(r, 320));
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: activeRun!.runId,
      generation: activeRun!.generation,
      event: { type: "text_delta", text: "world" },
    });
    await new Promise((r) => setTimeout(r, 320));
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: activeRun!.runId,
      generation: activeRun!.generation,
      event: { type: "done", finalText: "Hello world!" },
    });

    await streamPromise;
    expect(chunks.join("")).toBe("Hello world!\n");
    expect(process.exitCode).toBeUndefined();

    // Rollover scenario: POST /turns returns a NEW sessionId whose first event has seq=1 < old session cursorSeq=50
    const seenPollUrls: string[] = [];
    const rolloverServer = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const url = req.url ?? "";
        res.setHeader("content-type", "application/json");
        if (url === "/api/v1/sessions/sess_old/events?tail=1") {
          res.end(JSON.stringify({ events: [{ seq: 50, kind: "assistant_final" }] }));
          return;
        }
        if (url === "/api/v1/sessions/sess_old/turns") {
          res.end(
            JSON.stringify({
              sessionId: "sess_new_root",
              runId: "run_new",
              turnIndex: 1,
              rolledOverFromSessionId: "sess_old",
            }),
          );
          return;
        }
        if (url.startsWith("/api/v1/sessions/sess_new_root/events")) {
          seenPollUrls.push(url);
          res.end(
            JSON.stringify({
              events: [
                {
                  seq: 2,
                  turnIndex: 1,
                  kind: "assistant_final",
                  payload: { finalText: "Rolled over cleanly" },
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => rolloverServer.listen(0, "127.0.0.1", r));
    const port = (rolloverServer.address() as { port: number }).port;
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => logs.push(String(m ?? "")));
    try {
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        `http://127.0.0.1:${port}`,
        "--json",
        "session",
        "send",
        "sess_old",
        "--prompt",
        "roll over",
        "--allow-new-root",
        "--wait",
        "--wait-timeout-sec",
        "5",
      ]);
      expect(seenPollUrls[0]).toContain("afterSeq=0");
      const out = JSON.parse(logs.at(-1)!) as { terminalEvent: { payload: { finalText: string } } };
      expect(out.terminalEvent.payload.finalText).toBe("Rolled over cleanly");
    } finally {
      await new Promise<void>((r) => rolloverServer.close(() => r()));
    }
  });

  it("resolves Hub URL in `session export` and `status` without `--hub` (via NOUS_HUB_URL) and preserves budget fields on partial update", async () => {
    const { hub, baseUrl, token } = await startTestHub();
    const dir = join(tmpdir(), `nous-cli-export-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    hub.orchestrator.upsertNode({
      id: "node-e1",
      name: "Export Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_e1",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-e1",
      name: "Export Bot",
      defaultNodeId: "node-e1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({
      id: "sess_export_1",
      botId: bot.id,
      nodeId: "node-e1",
      title: "Export test",
    });

    const prevHub = process.env.NOUS_HUB_URL;
    const prevTok = process.env.NOUS_API_TOKEN;
    const prevProf = process.env.NOUS_PROFILE;
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => logs.push(String(m ?? "")));
    try {
      process.env.NOUS_HUB_URL = baseUrl;
      process.env.NOUS_API_TOKEN = token;
      delete process.env.NOUS_PROFILE;

      // 1. `nous session export` works WITHOUT `--hub` and WITH positional sessionId
      await buildCli().parseAsync([
        "node",
        "nous",
        "--json",
        "session",
        "export",
        session.id,
        "--format",
        "markdown",
      ]);
      const exported = JSON.parse(logs.at(-1)!) as { sessionId: string; content: string };
      expect(exported.sessionId).toBe(session.id);
      expect(exported.content).toContain("Export test");

      // 2. `nous status` shows non-blank Hub URL without `--hub`
      await buildCli().parseAsync(["node", "nous", "status", "--no-color"]);
      expect(logs.at(-1)).toContain(`Hub URL: ${baseUrl}`);

      // 3. `nous budget set --id <id> --hard-limit 150` preserves window=monthly & action=block!
      await buildCli().parseAsync([
        "node",
        "nous",
        "--json",
        "budget",
        "set",
        "--scope",
        "global",
        "--window",
        "monthly",
        "--soft-warn",
        "50",
        "--hard-limit",
        "100",
        "--action",
        "block",
      ]);
      const created = JSON.parse(logs.at(-1)!) as {
        budget: { id: string; window: string; action: string; hardLimitUsd: number };
      };
      expect(created.budget.window).toBe("monthly");
      expect(created.budget.action).toBe("block");

      await buildCli().parseAsync([
        "node",
        "nous",
        "--json",
        "budget",
        "set",
        "--id",
        created.budget.id,
        "--hard-limit",
        "150",
      ]);
      const updated = JSON.parse(logs.at(-1)!) as {
        budget: { id: string; window: string; action: string; hardLimitUsd: number };
      };
      expect(updated.budget.window).toBe("monthly");
      expect(updated.budget.action).toBe("block");
      expect(updated.budget.hardLimitUsd).toBe(150);

      // Reject conflicting --enable + --disable and invalid enum
      await expect(
        buildCli().parseAsync([
          "node",
          "nous",
          "budget",
          "set",
          "--id",
          created.budget.id,
          "--enable",
          "--disable",
        ]),
      ).rejects.toThrow(/Cannot pass both --enable and --disable/);
      await expect(
        buildCli().parseAsync(["node", "nous", "budget", "set", "--window", "yearly"]),
      ).rejects.toThrow(/Invalid --window/);
    } finally {
      if (prevHub === undefined) delete process.env.NOUS_HUB_URL;
      else process.env.NOUS_HUB_URL = prevHub;
      if (prevTok === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevTok;
      if (prevProf === undefined) delete process.env.NOUS_PROFILE;
      else process.env.NOUS_PROFILE = prevProf;
    }
  });

  it("enforces strict JSON + exit code 2 on Commander parse errors and supports exact-leaf COLLIDABLE_ROOT_OPTIONS", async () => {
    const errLines: string[] = [];
    let exitCode = -1;

    // Missing required flag on `approve` (CommanderError) with --json -> strict JSON + exitCode 2
    const code1 = await executeCliProcess(["node", "nous", "approve", "--json"], {
      writeErr: (l) => errLines.push(l),
      exit: (c) => {
        exitCode = c;
      },
    });
    expect(code1).toBe(2);
    expect(exitCode).toBe(2);
    const parsedErr1 = JSON.parse(errLines.at(-1)!) as {
      ok: boolean;
      errorCode: string;
      error: string;
    };
    expect(parsedErr1.ok).toBe(false);
    expect(parsedErr1.errorCode).toBe("CLI_USAGE_ERROR");
    expect(parsedErr1.error).toContain("--approval");

    // Missing sessionId on `session send --json` -> strict JSON + exitCode 2
    const code2 = await executeCliProcess(["node", "nous", "session", "send", "--json"], {
      writeErr: (l) => errLines.push(l),
      exit: (c) => {
        exitCode = c;
      },
    });
    expect(code2).toBe(2);
    const parsedErr2 = JSON.parse(errLines.at(-1)!) as { ok: boolean; errorCode: string };
    expect(parsedErr2.ok).toBe(false);
    expect(parsedErr2.errorCode).toBe("CLI_USAGE_ERROR");

    // Help with --json exits 0 without JSON error
    const errBeforeHelp = errLines.length;
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const helpCode = await executeCliProcess(["node", "nous", "--help", "--json"], {
      writeErr: (l) => errLines.push(l),
      exit: (c) => {
        exitCode = c;
      },
    });
    expect(helpCode).toBe(0);
    expect(errLines.length).toBe(errBeforeHelp);

    // COLLIDABLE_ROOT_OPTIONS exact leaf matching:
    // `nous lifecycle drain --profile work` & `nous providers models --timeout-ms 5000` & `nous --profile work profile show`
    const profilesRoot = join(tmpdir(), `nous-cli-collide-${Date.now()}`);
    mkdirSync(profilesRoot, { recursive: true });
    tempDirs.push(profilesRoot);
    const { baseUrl, token } = await startTestHub();
    const hubPort = Number(new URL(baseUrl).port);
    const init = initProfile({
      profile: "work",
      baseDir: profilesRoot,
      host: "127.0.0.1",
      port: hubPort,
    });
    writeFileSync(init.profile.paths.credentialsFile, `NOUS_API_TOKEN=${token}\n`, "utf-8");

    const prevRoot = process.env.NOUS_PROFILES_ROOT;
    const prevHub = process.env.NOUS_HUB_URL;
    const prevTok = process.env.NOUS_API_TOKEN;
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => logs.push(String(m ?? "")));
    try {
      process.env.NOUS_PROFILES_ROOT = profilesRoot;
      delete process.env.NOUS_HUB_URL;
      delete process.env.NOUS_API_TOKEN;

      await buildCli().parseAsync([
        "node",
        "nous",
        "--profile",
        "work",
        "--json",
        "profile",
        "show",
      ]);
      const shownProfile = JSON.parse(logs.at(-1)!) as { profile: string };
      expect(shownProfile.profile).toBe("work");

      await buildCli().parseAsync([
        "node",
        "nous",
        "--json",
        "lifecycle",
        "drain",
        "--profile",
        "work",
      ]);
      const drained = JSON.parse(logs.at(-1)!) as { draining?: boolean };
      expect(drained.draining).toBe(true);

      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        baseUrl,
        "--token",
        token,
        "--json",
        "providers",
        "models",
        "--timeout-ms",
        "5000",
      ]);
      const models = JSON.parse(logs.at(-1)!) as { providers: unknown[] };
      expect(Array.isArray(models.providers)).toBe(true);
    } finally {
      if (prevRoot === undefined) delete process.env.NOUS_PROFILES_ROOT;
      else process.env.NOUS_PROFILES_ROOT = prevRoot;
      if (prevHub === undefined) delete process.env.NOUS_HUB_URL;
      else process.env.NOUS_HUB_URL = prevHub;
      if (prevTok === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevTok;
    }
  });

  it("validates inbox TTY formatting, EffortLevel max, deploy/skills/write guards, exec ergonomics, auth isolation & backup retention", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => logs.push(String(m ?? "")));

    // 1. Real Hub /api/v1/inbox payload formatting
    printOut(
      {
        generatedAt: Date.now(),
        pendingApprovals: [{ approvalId: "apr_99", summary: "git push origin main" }],
        pendingDecisions: [{ id: "dec_99", title: "Pick DB engine" }],
        pendingDrafts: [{ id: "drf_99", title: "Retry backoff skill" }],
        pendingTakeovers: [{ id: "bt_99", reason: "SSO login" }],
        pendingTerminalAttention: [{ id: "ta_99", snippet: "Continue? [y/N]" }],
        offlineNodes: [{ id: "node-off-1", name: "Build Box" }],
        failedJobs: [{ jobId: "job_99", errorText: "OOM killed" }],
        actionableCount: 6,
        totalCount: 7,
      },
      false,
    );
    const inboxText = logs.at(-1)!;
    expect(inboxText).toContain("Needs You Inbox (total=7, actionable=6");
    expect(inboxText).toContain("Pending Approvals (1):".replace("Pending ", ""));
    expect(inboxText).toContain("apr_99: git push origin main");
    expect(inboxText).toContain("dec_99: Pick DB engine");
    expect(inboxText).toContain("ta_99: Continue? [y/N]");
    expect(inboxText).toContain("job_99: OOM killed");

    // 2. EffortLevelSchema allows "max"
    expect(parseRaceTargetSpec("bot-a:claude:claude-opus-4-6:max")).toMatchObject({
      botId: "bot-a",
      effort: "max",
    });

    // 3. deploy render validates --os & --role instead of falling through to Windows XML
    const profilesRoot = join(tmpdir(), `nous-cli-val-${Date.now()}`);
    mkdirSync(profilesRoot, { recursive: true });
    tempDirs.push(profilesRoot);
    const prof = initProfile({ profile: "valtest", baseDir: profilesRoot }).profile;
    expect(() =>
      renderDeploymentArtifact({
        profile: prof,
        os: "freebsd" as "linux",
        role: "hub",
      }),
    ).toThrow(/Invalid --os/);
    expect(() =>
      renderDeploymentArtifact({
        profile: prof,
        os: "linux",
        role: "worker" as "hub",
      }),
    ).toThrow(/Invalid --role/);

    // 4. skills install rejects unknown target
    expect(() =>
      installBundledSkills({ target: "vscode" as "agents", projectDir: profilesRoot }),
    ).toThrow(/Invalid --target/);

    // 5. knowledge write & workstreams doc write reject omitted --content/--file unless --allow-empty
    await expect(
      buildCli().parseAsync(["node", "nous", "knowledge", "write", "--path", "SOUL.md"]),
    ).rejects.toThrow(/Either --content .* or --file .* is required/);
    await expect(
      buildCli().parseAsync([
        "node",
        "nous",
        "workstreams",
        "doc",
        "write",
        "ws_1",
        "spec",
        "--title",
        "Spec",
      ]),
    ).rejects.toThrow(/Either --content .* or --file .* is required/);

    // 6. nous exec rejects whitespace in --cmd without --args with actionable hint
    await expect(
      buildCli().parseAsync([
        "node",
        "nous",
        "exec",
        "--node",
        "node-1",
        "--cwd",
        profilesRoot,
        "--cmd",
        "git status",
      ]),
    ).rejects.toThrow(/Pass executable in --cmd and arguments in --args/);

    // 7. NaN numeric options are rejected cleanly
    await expect(
      buildCli().parseAsync(["node", "nous", "nodes", "enroll-token", "--ttl", "abc"]),
    ).rejects.toThrow(/Invalid --ttl/);
    await expect(
      buildCli().parseAsync(["node", "nous", "federation", "delegations", "--limit", "NaN"]),
    ).rejects.toThrow(/Invalid --limit/);

    // 8. Auth isolation: explicitProfile NEVER falls back to ambient NOUS_API_TOKEN or NOUS_PROFILE
    const isolatedProf = initProfile({ profile: "isolated-notoken", baseDir: profilesRoot });
    writeFileSync(isolatedProf.profile.paths.credentialsFile, "# empty\n", "utf-8");
    const prevRoot = process.env.NOUS_PROFILES_ROOT;
    const prevTok = process.env.NOUS_API_TOKEN;
    const prevProf = process.env.NOUS_PROFILE;
    try {
      process.env.NOUS_PROFILES_ROOT = profilesRoot;
      process.env.NOUS_API_TOKEN = "ambient-other-profile-secret";
      process.env.NOUS_PROFILE = "valtest";
      expect(resolveCliToken(undefined, "isolated-notoken")).toBeUndefined();

      // Corrupt NOUS_PROFILE config doesn't throw
      const corruptPath = join(profilesRoot, "broken", "profile.json");
      mkdirSync(dirname(corruptPath), { recursive: true });
      writeFileSync(corruptPath, "{not valid json", "utf-8");
      delete process.env.NOUS_API_TOKEN;
      process.env.NOUS_PROFILE = "broken";
      expect(resolveCliToken()).toBeUndefined();
    } finally {
      if (prevRoot === undefined) delete process.env.NOUS_PROFILES_ROOT;
      else process.env.NOUS_PROFILES_ROOT = prevRoot;
      if (prevTok === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevTok;
      if (prevProf === undefined) delete process.env.NOUS_PROFILE;
      else process.env.NOUS_PROFILE = prevProf;
    }

    // 9. CliError diagnostics for unreachable Hub
    await expect(apiJson("http://127.0.0.1:1", "/api/v1/health", undefined, undefined, { timeoutMs: 500 })).rejects.toThrow(
      CliError,
    );

    // 10. Lifecycle backup retention prunes older `pre-lifecycle-*` directories keeping newest 10 (or custom maxBackups)
    const backupsDir = join(profilesRoot, "backups");
    mkdirSync(backupsDir, { recursive: true });
    for (let i = 1; i <= 14; i++) {
      const bdir = join(backupsDir, `pre-lifecycle-2026-12-${String(i).padStart(2, "0")}-v0.9.0-op${i}`);
      mkdirSync(bdir, { recursive: true });
      writeFileSync(
        join(bdir, "backup-manifest.json"),
        JSON.stringify({ createdAt: 1_700_000_000_000 + i * 1000 }),
        "utf-8",
      );
    }
    const unrelatedDir = join(backupsDir, "manual-keep");
    mkdirSync(unrelatedDir, { recursive: true });
    const pruned = pruneLifecycleBackups(backupsDir, { maxBackups: 10 });
    expect(pruned.kept).toHaveLength(10);
    expect(pruned.removed).toHaveLength(4);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(join(backupsDir, "pre-lifecycle-2026-12-01-v0.9.0-op1"))).toBe(false);
    expect(existsSync(join(backupsDir, "pre-lifecycle-2026-12-14-v0.9.0-op14"))).toBe(true);

    // 11. sidechat ask --wait fails non-zero on error/cancelled and throws on timeout
    const sideServer = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const url = req.url ?? "";
        res.setHeader("content-type", "application/json");
        if (url.endsWith("/sidechats")) {
          res.end(JSON.stringify({ sidechat: { id: "sc_err" } }));
          return;
        }
        if (url.endsWith("/turns")) {
          res.end(JSON.stringify({ runId: "run_sc", turnIndex: 1 }));
          return;
        }
        if (url.includes("/sc_err/events")) {
          res.end(
            JSON.stringify({
              session: { status: "running" },
              events: [{ kind: "error", turnIndex: 1, payload: { message: "Sidechat failed" } }],
            }),
          );
          return;
        }
        if (url.includes("/sc_timeout/events")) {
          res.end(JSON.stringify({ session: { status: "running" }, events: [] }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => sideServer.listen(0, "127.0.0.1", r));
    const sidePort = (sideServer.address() as { port: number }).port;
    try {
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        `http://127.0.0.1:${sidePort}`,
        "--json",
        "sidechat",
        "ask",
        "sess_parent",
        "test error",
        "--wait",
        "--wait-timeout-ms",
        "2000",
      ]);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;

      await expect(
        buildCli().parseAsync([
          "node",
          "nous",
          "--hub",
          `http://127.0.0.1:${sidePort}`,
          "--json",
          "sidechat",
          "ask",
          "sess_parent",
          "test timeout",
          "--sidechat",
          "sc_timeout",
          "--wait",
          "--wait-timeout-ms",
          "1000",
        ]),
      ).rejects.toThrow(/Timed out waiting for sidechat/);
    } finally {
      await new Promise<void>((r) => sideServer.close(() => r()));
    }
  });

  it("scopes completion value flags by cmd_path, registers nous+agentos, emits option choices, enriches schema, and enforces Rule 6 docs drift-guard", async () => {
    const cli = buildCli();
    const tree = introspectCommandTree(cli);

    // 1. No duplicate --json option on subcommands (global --json lives on root only)
    const dupJsonPaths: string[] = [];
    const walkDupJson = (node: typeof tree, path: string) => {
      if (path && node.options.some((o) => o.long === "--json")) {
        dupJsonPaths.push(path);
      }
      for (const sub of node.subcommands) {
        walkDupJson(sub, path ? `${path} ${sub.name}` : sub.name);
      }
    };
    walkDupJson(tree, "");
    expect(dupJsonPaths).toEqual([]);

    // 2. Scoped value flags: `--wait` is a value flag ONLY for `lifecycle:drain`, NOT for `session:send`!
    const bash = generateCompletionScript(cli, "bash");
    const zsh = generateCompletionScript(cli, "zsh");
    const fish = generateCompletionScript(cli, "fish");
    expect(bash).toContain('"lifecycle:drain::--wait"');
    expect(bash).not.toContain('"session:send::--wait"');
    expect(bash).toContain("complete -o default -F _nous_completions nous");
    expect(bash).toContain("complete -o default -F _nous_completions agentos");
    expect(zsh).toContain("#compdef nous agentos");
    expect(zsh).toContain("compdef _nous nous agentos");
    expect(fish).toContain("complete -c agentos -w nous");

    // 3. Option `.choices(...)` completions emitted in bash, zsh, and fish
    const syntheticCli = buildCli();
    syntheticCli
      .command("choice-probe")
      .description("Test choices completion")
      .addOption(new Option("--mode <mode>", "Mode").choices(["alpha", "beta", "gamma"]));
    expect(generateCompletionScript(syntheticCli, "bash")).toContain('"choice-probe::--mode") opt_choices="alpha beta gamma"');
    expect(generateCompletionScript(syntheticCli, "zsh")).toContain("'choice-probe::--mode') opt_choices=('alpha:alpha' 'beta:beta' 'gamma:gamma')");
    expect(generateCompletionScript(syntheticCli, "fish")).toContain("-a 'alpha beta gamma'");

    // 4. `nous schema` includes `commandTree` and `nous schema session` scopes to that command
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => logs.push(String(m ?? "")));
    await buildCli().parseAsync(["node", "nous", "schema"]);
    const fullSchema = JSON.parse(logs.at(-1)!) as {
      commands: string[];
      commandTree: { name: string; subcommands: Array<{ name: string }> };
    };
    expect(fullSchema.commandTree.name).toBe("nous");
    expect(fullSchema.commandTree.subcommands.map((c) => c.name)).toEqual(fullSchema.commands);

    await buildCli().parseAsync(["node", "nous", "schema", "session"]);
    const sessionSchema = JSON.parse(logs.at(-1)!) as {
      command: string;
      commandTree: { name: string; subcommands: Array<{ name: string }> };
    };
    expect(sessionSchema.command).toBe("session");
    expect(sessionSchema.commandTree.subcommands.map((c) => c.name)).toContain("send");

    // 5. Rule 6 CI drift-guard: every top-level and second-level command in `buildCli()` is documented
    // in BOTH `CLI_SKILLS_MANUAL` and `skills/nous/**`!
    const rootSkill = readBundledSkill("nous");
    expect(rootSkill).not.toBeNull();
    expect(rootSkill!.markdown).toContain("allow_once|allow_session|reject");
    expect(rootSkill!.markdown.split(/\r?\n/).length).toBeLessThanOrEqual(45);

    const nousSkillEntry = listBundledSkills().find((s) => s.name === "nous");
    expect(nousSkillEntry).toBeDefined();
    const refDocs = (nousSkillEntry?.references ?? []).map((rel) => {
      const refName = rel.replace(/^references\//, "").replace(/\.md$/, "");
      return {
        name: refName,
        markdown: readBundledSkill(`nous/${refName}`)?.markdown ?? "",
      };
    });
    const combinedSkillsDocs = [rootSkill!.markdown, ...refDocs.map((r) => r.markdown)].join("\n");

    const missingInManual: string[] = [];
    const missingInSkills: string[] = [];

    const docMentionsSubcommand = (doc: string, parent: string, sub: string): boolean => {
      const escapedParent = parent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapedSub = sub.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Matches `nous <parent> <sub>` or grouped pipe syntax like `nous pty list|run|read|write|kill`
      const directRe = new RegExp(`\\bnous\\s+${escapedParent}\\s+(?:[a-z0-9_-]+\\|)*${escapedSub}\\b`);
      return directRe.test(doc);
    };

    for (const topCmd of tree.subcommands) {
      const topRe = new RegExp(`\\bnous\\s+${topCmd.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (!topRe.test(CLI_SKILLS_MANUAL)) {
        missingInManual.push(`nous ${topCmd.name}`);
      }
      if (!topRe.test(combinedSkillsDocs)) {
        missingInSkills.push(`nous ${topCmd.name}`);
      }
      for (const sub of topCmd.subcommands) {
        if (!docMentionsSubcommand(CLI_SKILLS_MANUAL, topCmd.name, sub.name)) {
          missingInManual.push(`nous ${topCmd.name} ${sub.name}`);
        }
        if (!docMentionsSubcommand(combinedSkillsDocs, topCmd.name, sub.name)) {
          missingInSkills.push(`nous ${topCmd.name} ${sub.name}`);
        }
      }
    }
    expect(missingInManual).toEqual([]);
    expect(missingInSkills).toEqual([]);

    // Zero duplicate `knowledge doctor` entries in skills-doc.ts or ops.md
    const opsMd = refDocs.find((r) => r.name === "ops")?.markdown ?? "";
    expect((CLI_SKILLS_MANUAL.match(/nous knowledge doctor/g) ?? []).length).toBe(1);
    expect((opsMd.match(/nous knowledge doctor/g) ?? []).length).toBe(1);

    // timemachine.md has balanced ``` fences and no bare `nous ...` lines outside fenced blocks
    const tmMd = refDocs.find((r) => r.name === "timemachine")?.markdown ?? "";
    const fenceCount = (tmMd.match(/^```/gm) ?? []).length;
    expect(fenceCount % 2).toBe(0);
    let inFence = false;
    for (const line of tmMd.split(/\r?\n/)) {
      if (line.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (!inFence) {
        expect(line.trim().startsWith("nous ")).toBe(false);
      }
    }
  });

  it("produces empty stderr (zero ExperimentalWarning: SQLite) on compiled CLI cold-start commands", () => {
    if (!existsSync(CLI_DIST_ENTRY)) {
      return;
    }
    for (const args of [
      ["--version"],
      ["schema"],
      ["completion", "bash"],
      ["skills", "list", "--json"],
    ]) {
      const res = spawnSync(process.execPath, [CLI_DIST_ENTRY, ...args], {
        encoding: "utf-8",
        timeout: 10_000,
      });
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stderr).not.toContain("ExperimentalWarning");
      expect(res.stderr).not.toContain("SQLite");
    }

    // Also verify real subprocess `nous session send --json` returns exitCode 2 + strict JSON on stderr
    const errRes = spawnSync(process.execPath, [CLI_DIST_ENTRY, "session", "send", "--json"], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(errRes.status).toBe(2);
    expect(errRes.stdout.trim()).toBe("");
    const errJson = JSON.parse(errRes.stderr.trim()) as { ok: boolean; errorCode: string };
    expect(errJson.ok).toBe(false);
    expect(errJson.errorCode).toBe("CLI_USAGE_ERROR");
  });
});
