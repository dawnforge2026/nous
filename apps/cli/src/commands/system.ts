import { resolve } from "node:path";
import type { Command } from "commander";
import { CliError, parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";
import { defaultProfilesBaseDir } from "../profile-lite.js";
import {
  installBundledSkills,
  listBundledSkills,
  parseSkillInstallTarget,
  readBundledSkill,
} from "../skill-installer.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "../skills-doc.js";
import { introspectCommandTree } from "./completion.js";

function requireProfileOption(
  localProfile: string | undefined,
  rootProfile: string | undefined,
): string {
  const resolved = (localProfile ?? rootProfile ?? "").trim();
  if (!resolved) {
    throw new CliError("Missing required option '--profile <name>'.", {
      code: "CLI_USAGE_ERROR",
      exitCode: 2,
    });
  }
  return resolved;
}

function findSchemaTargetCommand(program: Command, query: string): Command | undefined {
  const parts = query
    .trim()
    .split(/[\s:]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return program;
  let current: Command = program;
  for (const part of parts) {
    const next = current.commands.find((c) => c.name() === part || c.aliases().includes(part));
    if (!next) return undefined;
    current = next;
  }
  return current;
}

export function registerSystemCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  program
    .command("doctor")
    .description("Check or sync local node dependencies against binary-manifest.json")
    .option("--manifest <path>", "Path to binary-manifest.json (defaults to bundled manifest)")
    .option("--sync", "Download & SHA-256 verify pinned binaries from binary-manifest.json", false)
    .option("--dry-run", "Show planned --sync actions without mutating disk", false)
    .option("--install-npm", "Also install pinned npm CLI packages during --sync", false)
    .option("--bin-dir <dir>", "Target install directory for standalone binaries")
    .action(async (opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      const { resolveBundledToolBinDirs, runDoctor, syncManifestDependencies } = await import(
        "@nous/node-runtimes"
      );
      const extraBinDirs = resolveBundledToolBinDirs({
        extraDirs: opts.binDir ? [resolve(opts.binDir)] : undefined,
      });
      if (opts.sync) {
        const syncReport = await syncManifestDependencies({
          manifestPath: opts.manifest,
          extraBinDirs,
          dryRun: Boolean(opts.dryRun),
          installNpmPackages: Boolean(opts.installNpm),
          installBinDir: opts.binDir ? resolve(opts.binDir) : undefined,
        });
        printOut(syncReport, globalOpts.json);
        if (!syncReport.allSynced || !syncReport.doctor.healthy) process.exitCode = 1;
        return;
      }
      const report = await runDoctor({
        manifestPath: opts.manifest,
        extraBinDirs,
      });
      printOut(report, globalOpts.json);
      if (!report.healthy) process.exitCode = 1;
    });
  const profileCmd = program.command("profile").description("Manage physically isolated dual-instance profiles (work / home)");
  profileCmd
    .command("init")
    .option("--profile <name>", "Profile name (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Hub bind host")
    .option("--port <port>", "Hub bind port")
    .option("--node-id <id>", "Local Node ID")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory")
    .option("--force", "Overwrite existing profile.json", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const profileName = requireProfileOption(opts.profile, g.profile);
      const port =
        opts.port !== undefined ? parseBoundedIntOption(opts.port, "--port", 1, 65535) : undefined;
      const { initProfile } = await import("../profile-config.js");
      const res = initProfile({
        profile: profileName,
        baseDir: opts.profilesRoot,
        host: opts.host,
        port,
        nodeId: opts.nodeId,
        webDistDir: opts.webDist,
        force: Boolean(opts.force),
      });
      printOut(res, g.json);
    });
  profileCmd
    .command("show")
    .option("--profile <name>", "Profile name")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const profileName = requireProfileOption(opts.profile, g.profile);
      const { loadProfile } = await import("../profile-config.js");
      printOut(loadProfile(profileName, opts.profilesRoot), g.json);
    });
  profileCmd
    .command("validate")
    .description("Verify 100% physical isolation across multiple profiles (zero shared DB/secrets/ports)")
    .requiredOption("--profiles <list>", "Comma-separated profile names (e.g. work,home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const names = String(opts.profiles)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const { validateProfilesIsolation } = await import("../profile-config.js");
      const report = validateProfilesIsolation(names, opts.profilesRoot);
      printOut(report, g.json);
      if (!report.isolated) process.exitCode = 1;
    });
  const deployCmd = program.command("deploy").description("Render 3-OS daemon templates (systemd --user / LaunchAgent / Task Scheduler InteractiveToken)");
  deployCmd
    .command("render")
    .option("--profile <name>", "Isolated profile name (e.g. work, home)")
    .requiredOption("--os <os>", "Target OS: linux | macos | windows")
    .option("--role <role>", "Daemon role: hub | node | all-in-one", "all-in-one")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--cli-entry <path>", "Explicit absolute path to Nous CLI entrypoint (defaults to installed dist/index.js)")
    .option("--node-bin <path>", "Explicit persistent path to the node executable")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const profileName = requireProfileOption(opts.profile, g.profile);
      const { loadProfile, parseDeployRole, parseDeployTargetOs, renderDeploymentArtifact } =
        await import("../profile-config.js");
      const os = parseDeployTargetOs(opts.os);
      const role = parseDeployRole(opts.role);
      const cfg = loadProfile(profileName, opts.profilesRoot);
      const artifact = renderDeploymentArtifact({
        profile: cfg,
        os,
        role,
        cliEntry: opts.cliEntry,
        nodeBin: opts.nodeBin,
      });
      if (!g.json && artifact.warnings.length > 0) {
        for (const w of artifact.warnings) {
          console.error(`[nous deploy] ${w}`);
        }
      }
      printOut(g.json ? artifact : artifact.content, g.json);
    });
  const lifecycleCmd = program
    .command("lifecycle")
    .description("Cross-platform detached self-restart & self-upgrade with anti-brick rollback and post-restart resume");
  lifecycleCmd
    .command("restart")
    .description("Safely restart Nous Hub/Node services (optionally detached from current process tree)")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--target <target>", "Target service scope: hub | node | all", "all")
    .option("--detached", "Spawn detached maintenance runner outside current process tree", false)
    .option("--operation-id <id>", "Optional operation ID (lcr_...) for correlation")
    .option("--report-session <sessionId>", "Session ID to automatically resume after restart")
    .option("--report-bot <botId>", "Origin Bot ID for post-restart report")
    .option("--health-timeout-sec <sec>", "Health check watchdog timeout in seconds (1..600)", "30")
    .option("--hub-health-url <url>", "Override Hub base URL polled for /api/v1/health")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; token?: string; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const { LifecycleTargetSchema } = await import("@nous/protocol");
      const target = LifecycleTargetSchema.parse(String(opts.target).trim());
      const healthTimeoutSec = parseBoundedIntOption(
        opts.healthTimeoutSec,
        "--health-timeout-sec",
        1,
        600,
      );
      const { runLifecycleCommand } = await import("../lifecycle.js");
      const res = await runLifecycleCommand({
        operationId: opts.operationId,
        action: "restart",
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        target,
        detached: Boolean(opts.detached),
        reportSessionId: opts.reportSession,
        reportBotId: opts.reportBot,
        healthTimeoutSec,
        hubHealthUrl: opts.hubHealthUrl,
        token: g.token,
      });
      printOut(res, g.json);
      if (!res.ok) process.exitCode = 1;
    });
  lifecycleCmd
    .command("upgrade")
    .description("Safely upgrade Nous from an official release (SHA-256 verified) or local build with anti-brick rollback")
    .option("--from-release <tag>", "Official GitHub release tag (e.g. v0.8.0)")
    .option("--from-local <dirOrRef>", "Local built runtime directory or Git ref")
    .option("--release-base-url <url>", "Optional release download base URL override (mirror/testing)")
    .option("--install-dir <dir>", "Override active Nous runtime installation directory")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--target <target>", "Target service scope: hub | node | all", "all")
    .option("--detached", "Spawn detached maintenance runner outside current process tree", false)
    .option("--operation-id <id>", "Optional operation ID (lcr_...) for correlation")
    .option("--report-session <sessionId>", "Session ID to automatically resume after upgrade/rollback")
    .option("--report-bot <botId>", "Origin Bot ID for post-restart report")
    .option("--health-timeout-sec <sec>", "Anti-brick health watchdog timeout in seconds (1..600)", "30")
    .option("--no-rollback", "Disable automatic anti-brick rollback on health check failure")
    .option("--hub-health-url <url>", "Override Hub base URL polled for /api/v1/health")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; token?: string; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const { LifecycleTargetSchema } = await import("@nous/protocol");
      const target = LifecycleTargetSchema.parse(String(opts.target).trim());
      const healthTimeoutSec = parseBoundedIntOption(
        opts.healthTimeoutSec,
        "--health-timeout-sec",
        1,
        600,
      );
      const { runLifecycleCommand } = await import("../lifecycle.js");
      const res = await runLifecycleCommand({
        operationId: opts.operationId,
        action: "upgrade",
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        target,
        fromRelease: opts.fromRelease,
        fromLocal: opts.fromLocal,
        releaseBaseUrl: opts.releaseBaseUrl,
        installDir: opts.installDir,
        detached: Boolean(opts.detached),
        noRollback: opts.rollback === false,
        reportSessionId: opts.reportSession,
        reportBotId: opts.reportBot,
        healthTimeoutSec,
        hubHealthUrl: opts.hubHealthUrl,
        token: g.token,
      });
      printOut(res, g.json);
      if (!res.ok) process.exitCode = 1;
    });
  lifecycleCmd
    .command("status [operationId]")
    .description("Inspect lifecycle operation status (queries Hub API with automatic local log/SQLite fallback)")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--local", "Read directly from local profile status JSON files and SQLite without calling Hub", false)
    .option("--limit <n>", "Maximum operations to list", "20")
    .action(async (operationId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const limit = parseBoundedIntOption(opts.limit, "--limit", 1, 100);
      const { runLifecycleStatusCommand } = await import("../lifecycle.js");
      const res = await runLifecycleStatusCommand({
        operationId,
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        localOnly: Boolean(opts.local),
        limit,
        fetchFromHub: (path) => hubApi(path, undefined, { profile: resolvedProfile }),
      });
      printOut(res, g.json);
    });
  lifecycleCmd
    .command("drain")
    .description("Enter Hub graceful drain mode (pauses new turn dispatches without dropping queued turns)")
    .option("--wait <sec>", "Wait up to N seconds (0..300) for in-flight jobs to drain", "0")
    .option("--auto-undrain <sec>", "Safety TTL in seconds (5..3600) before Hub auto-resumes turns", "600")
    .option("--reason <text>", "Optional drain reason recorded in drain status")
    .option("--exclude-session <id>", "Exclude a specific session ID when checking active in-flight jobs")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const waitSec = parseBoundedIntOption(opts.wait, "--wait", 0, 300);
      const autoUndrainSec = parseBoundedIntOption(opts.autoUndrain, "--auto-undrain", 5, 3600);
      const waitMs = waitSec * 1000;
      const autoUndrainMs = autoUndrainSec * 1000;
      const body: Record<string, unknown> = {
        waitMs,
        autoUndrainMs,
        ...(opts.reason ? { reason: String(opts.reason) } : {}),
        ...(opts.excludeSession ? { excludeSessionId: String(opts.excludeSession).trim() } : {}),
      };
      const res = (await hubApi("/api/v1/lifecycle/drain", {
        method: "POST",
        body: JSON.stringify(body),
        ...(waitMs > 0 ? { signal: AbortSignal.timeout(Math.max(30_000, waitMs + 15_000)) } : {}),
      })) as { drained?: boolean };
      printOut(res, g.json);
      if (waitMs > 0 && res?.drained === false) {
        process.exitCode = 2;
      }
    });
  lifecycleCmd
    .command("undrain")
    .description("Exit Hub graceful drain mode and immediately resume queued turns")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi("/api/v1/lifecycle/undrain", {
        method: "POST",
      });
      printOut(res, g.json);
    });
  lifecycleCmd
    .command("drain-status")
    .description("Inspect Hub graceful drain status, active in-flight jobs, and queued turns")
    .option("--exclude-session <id>", "Exclude a specific session ID when checking active in-flight jobs")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.excludeSession) qs.set("excludeSessionId", String(opts.excludeSession).trim());
      const path = qs.toString() ? `/api/v1/lifecycle/drain?${qs.toString()}` : "/api/v1/lifecycle/drain";
      const res = await hubApi(path);
      printOut(res, g.json);
    });
  const skillsCmd = program.command("skills").description("Version-bound AI agent skill discovery & installer (agentskills.io)");
  skillsCmd
    .command("list")
    .description("List bundled agentskills.io skills (single external entrypoint `nous` + internal meta-skills)")
    .option("--skills-dir <dir>", "Optional custom skills directory")
    .action((opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      const skills = listBundledSkills(opts.skillsDir);
      printOut(
        globalOpts.json
          ? {
              version: CLI_VERSION,
              skills: skills.map(({ name, description, scope, references }) => ({
                name,
                description,
                scope,
                references,
              })),
            }
          : skills.map((s) => `${s.name} [${s.scope}] — ${s.description}`).join("\n"),
        globalOpts.json,
      );
    });
  skillsCmd
    .command("get [name]")
    .description("Print the CLI manual (no args), a skill SKILL.md (`nous`), or a sub-reference (`nous/browser`)")
    .option("--skills-dir <dir>", "Optional custom skills directory")
    .action((name: string | undefined, opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      if (!name) {
        printOut(
          globalOpts.json ? { version: CLI_VERSION, markdown: CLI_SKILLS_MANUAL } : CLI_SKILLS_MANUAL,
          globalOpts.json,
        );
        return;
      }
      const found = readBundledSkill(name, opts.skillsDir);
      if (!found) {
        throw new Error(`Unknown skill or reference "${name}". Run \`nous skills list\` to see available skills.`);
      }
      printOut(
        globalOpts.json ? { version: CLI_VERSION, ...found } : found.markdown,
        globalOpts.json,
      );
    });
  skillsCmd
    .command("install")
    .description("Install the single `nous` agentskills.io skill (+ references/) into external AI tools")
    .option("--target <target>", "claude | codex | antigravity | cursor | agents | all", "agents")
    .option("--include-meta", "Also install internal platform meta-skills (bot-architect, skill-distiller)", false)
    .option("--dir <dir>", "Override install directory directly")
    .option("--project <dir>", "Project root when --target agents or all", process.cwd())
    .option("--skills-dir <dir>", "Optional custom source skills directory")
    .option("--no-force", "Skip overwriting existing SKILL.md files")
    .action((opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      const target = parseSkillInstallTarget(opts.target);
      const res = installBundledSkills({
        target,
        includeMeta: Boolean(opts.includeMeta),
        customDir: opts.dir,
        projectDir: opts.project,
        skillsDir: opts.skillsDir,
        force: opts.force,
      });
      printOut(res, globalOpts.json);
    });
  const hooksCmd = program
    .command("hooks")
    .description("Inspect Hub Lifecycle Hooks (Guard + Observer) and audit run history");
  hooksCmd
    .command("list")
    .description("List registered Hub lifecycle hooks and summary statistics")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi("/api/v1/hooks");
      printOut(res, g.json);
    });
  hooksCmd
    .command("runs")
    .description("Query persisted Hub hook execution audit runs (hub_hook_runs)")
    .option("--event <eventName>", "Filter by hook event name (e.g. before_tool_call, after_turn)")
    .option("--hook <hookId>", "Filter by hook ID")
    .option("--session <sessionId>", "Filter by session ID")
    .option("--outcome <outcome>", "Filter by outcome (allow|deny|escalate_l2|observed|timeout|error)")
    .option("--limit <n>", "Maximum audit rows to return (1..500)", "50")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const limit = parseBoundedIntOption(opts.limit, "--limit", 1, 500);
      const qs = new URLSearchParams();
      qs.set("limit", String(limit));
      if (opts.event) qs.set("event", String(opts.event).trim());
      if (opts.hook) qs.set("hookId", String(opts.hook).trim());
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      if (opts.outcome) qs.set("outcome", String(opts.outcome).trim());
      const res = await hubApi(`/api/v1/hooks/runs?${qs.toString()}`);
      printOut(res, g.json);
    });
  hooksCmd
    .command("test")
    .description("Dry-run Hub lifecycle hooks against a sample context (zero side effects, zero audit writes)")
    .requiredOption("--event <eventName>", "Hook event name (e.g. before_tool_call, before_turn, after_turn)")
    .option("--tool <toolName>", "Sample tool name")
    .option("--prompt <text>", "Sample user prompt text")
    .option("--args <json>", "Optional JSON object string for sample tool arguments")
    .option("--bot <botId>", "Optional bot ID, slug, or name")
    .option("--session <sessionId>", "Optional session ID")
    .option("--hook <hookId>", "Optional single hook ID to evaluate")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {
        event: String(opts.event).trim(),
      };
      if (opts.tool !== undefined) body.toolName = String(opts.tool);
      if (opts.prompt !== undefined) body.userPrompt = String(opts.prompt);
      if (opts.args !== undefined) {
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(String(opts.args));
        } catch (err) {
          throw new Error(`Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
          throw new Error("--args must be a JSON object");
        }
        body.args = parsedArgs;
      }
      if (opts.bot !== undefined) body.botId = String(opts.bot).trim();
      if (opts.session !== undefined) body.sessionId = String(opts.session).trim();
      if (opts.hook !== undefined) body.hookId = String(opts.hook).trim();
      const res = await hubApi("/api/v1/hooks/dry-run", {
        method: "POST",
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });

  const relayCmd = program
    .command("relay")
    .description("Manage home-only optional self-hosted E2EE Blind Relay (CloudPort)");
  relayCmd
    .command("status")
    .description("Inspect Hub CloudPort / E2EE relay status and boundary allowance")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi("/api/v1/relay/status");
      printOut(res, g.json);
    });
  relayCmd
    .command("peers")
    .description("List paired remote E2EE relay peers (forbidden on work/intranet_only hubs)")
    .option("--status <status>", "Filter by status: all | active | revoked", "all")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.status) qs.set("status", String(opts.status).trim());
      const res = await hubApi(`/api/v1/relay/peers?${qs.toString()}`);
      printOut(res, g.json);
    });
  relayCmd
    .command("revoke <peerId>")
    .description("Revoke a paired E2EE relay peer and immediately disconnect its tunnel")
    .action(async (peerId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(`/api/v1/relay/peers/${encodeURIComponent(peerId)}/revoke`, {
        method: "POST",
      });
      printOut(res, g.json);
    });
  relayCmd
    .command("server")
    .description("Start a standalone self-hosted zero-knowledge E2EE blind relay server")
    .requiredOption("--port <port>", "TCP port to listen on (0..65535)")
    .option("--host <host>", "Bind host address", "127.0.0.1")
    .option("--max-frame-bytes <bytes>", "Maximum WebSocket frame size in bytes", "1048576")
    .option("--idle-timeout-ms <ms>", "Idle connection timeout in ms (0 disables)", "300000")
    .action(async (opts) => {
      const port = parseBoundedIntOption(opts.port, "--port", 0, 65535);
      const maxFrameBytes = parseBoundedIntOption(
        opts.maxFrameBytes,
        "--max-frame-bytes",
        1024,
        16_777_216,
      );
      const idleTimeoutMs = parseBoundedIntOption(
        opts.idleTimeoutMs,
        "--idle-timeout-ms",
        0,
        86_400_000,
      );
      const { createBlindRelayServer } = await import("@nous/cloud-relay");
      const server = createBlindRelayServer({
        host: String(opts.host).trim() || "127.0.0.1",
        port,
        maxFrameBytes,
        idleTimeoutMs,
      });
      const info = await server.start();
      console.log(
        JSON.stringify({
          status: "blind_relay_started",
          ...info,
        }),
      );
      const shutdown = () => {
        void server.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  program
    .command("schema [command]")
    .description("Print supported RPC methods, full CLI command tree, and version metadata")
    .action(async (commandQuery: string | undefined) => {
      if (commandQuery && commandQuery.trim()) {
        const target = findSchemaTargetCommand(program, commandQuery);
        if (!target) {
          throw new CliError(
            `Unknown command "${commandQuery}". Run \`nous schema\` to list all available commands.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        printOut(
          {
            version: CLI_VERSION,
            command: target.name(),
            commandTree: introspectCommandTree(target),
          },
          true,
        );
        return;
      }
      const { RpcMethodSchemas } = await import("@nous/protocol");
      printOut(
        {
          version: CLI_VERSION,
          commands: program.commands.map((c) => c.name()),
          commandTree: introspectCommandTree(program),
          bundledSkills: listBundledSkills().map((s) => s.name),
          rpcMethods: Object.keys(RpcMethodSchemas),
        },
        true,
      );
    });
}
