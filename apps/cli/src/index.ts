#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "@nous/node-agent";
import {
  BrowserBridge,
  resolveAgentBrowserBinary,
  resolveBundledToolBinDirs,
  runDoctor,
  syncManifestDependencies,
  type DesktopCuaPolicyInput,
} from "@nous/node-runtimes";
import {
  BrowserActionNameSchema,
  BrowserActionParamsSchema,
  BrowserCloseTabParamsSchema,
  BrowserFocusTabParamsSchema,
  BrowserNavigateActionSchema,
  BrowserNavigateParamsSchema,
  BrowserTakeoverCancelInputSchema,
  BrowserTakeoverCompleteInputSchema,
  BrowserTakeoverStatusSchema,
  DesktopCuaActionNameSchema,
  DesktopCuaActionParamsSchema,
  DesktopCuaFocusPolicySchema,
  DesktopCuaPointSpaceSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScrollDirectionSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaWindowsParamsSchema,
  LifecycleTargetSchema,
  NodeDoctorSyncParamsSchema,
  NodeDoctorSyncScopeSchema,
  resolveToolGroupsInput,
  RollbackSessionRequestSchema,
  RpcMethodSchemas,
  type BrowserLeaseRequest,
  type RollbackSessionRequest,
} from "@nous/protocol";
import type { AcpServerLaunchConfig } from "@nous/provider-acp";
import {
  buildConfiguredChannelAdapters,
  defaultProfilesBaseDir,
  ensureProfileApiToken,
  ensureProfileHmacSecret,
  initProfile,
  loadCredentialsEnvFile,
  loadProfile,
  normalizeRemotePathInput,
  renderDeploymentArtifact,
  resolveNodeProviders,
  validateProfilesIsolation,
  type DeployRole,
  type DeployTargetOs,
} from "./profiles.js";
import {
  installBundledSkills,
  listBundledSkills,
  readBundledSkill,
  type SkillInstallTarget,
} from "./skill-installer.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "./skills-doc.js";
import {
  createHubLifecycleLauncher,
  runLifecycleCommand,
  runLifecycleStatusCommand,
} from "./lifecycle.js";

function defaultHubUrl(): string {
  return process.env.NOUS_HUB_URL ?? "http://127.0.0.1:8787";
}

function resolveCliToken(explicitToken?: string): string | undefined {
  if (explicitToken?.trim()) return explicitToken.trim();
  if (process.env.NOUS_API_TOKEN?.trim()) return process.env.NOUS_API_TOKEN.trim();
  if (process.env.NOUS_PROFILE?.trim()) {
    const cfg = loadProfile(process.env.NOUS_PROFILE.trim());
    const creds = loadCredentialsEnvFile(cfg.paths.credentialsFile);
    if (creds.NOUS_API_TOKEN) return creds.NOUS_API_TOKEN;
  }
  return undefined;
}

async function apiJson(
  hubUrl: string,
  path: string,
  init?: RequestInit,
  token?: string,
): Promise<unknown> {
  const bearer = resolveCliToken(token);
  const res = await fetch(`${hubUrl.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

export interface StartHubRuntimeOptions {
  profile?: string;
  profilesRoot?: string;
  host?: string;
  port?: number;
  publicBaseUrl?: string;
  defaultUseSandbox?: boolean;
  allowInsecureDesktopCuaTransport?: boolean;
  dbPath?: string;
  webDistDir?: string;
  apiToken?: string;
  hmacSecret?: string;
}

function parseOptionalBooleanEnv(raw: string | undefined): boolean | undefined {
  const norm = raw?.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return undefined;
}

export async function startHubRuntime(opts: StartHubRuntimeOptions = {}) {
  const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
  const credentials = profileCfg ? loadCredentialsEnvFile(profileCfg.paths.credentialsFile) : {};
  const apiToken =
    opts.apiToken ??
    process.env.NOUS_API_TOKEN ??
    credentials.NOUS_API_TOKEN ??
    (profileCfg ? ensureProfileApiToken(profileCfg.paths.credentialsFile) : undefined);
  const hmacSecret =
    opts.hmacSecret ??
    process.env.NOUS_HMAC_SECRET ??
    credentials.NOUS_HMAC_SECRET ??
    (profileCfg ? ensureProfileHmacSecret(profileCfg.paths.credentialsFile) : undefined);
  const envSandbox = parseOptionalBooleanEnv(process.env.NOUS_DEFAULT_USE_SANDBOX);
  const envAllowInsecureCua = parseOptionalBooleanEnv(
    process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT,
  );
  const allowInsecureDesktopCuaTransport =
    opts.allowInsecureDesktopCuaTransport ??
    envAllowInsecureCua ??
    profileCfg?.hub.allowInsecureDesktopCuaTransport ??
    false;

  if (allowInsecureDesktopCuaTransport) {
    console.warn(
      "[nous hub] WARNING: allowInsecureDesktopCuaTransport is enabled; Desktop CUA (computer.*) RPCs are allowed over non-loopback cleartext ws:// links. Use only on a trusted private LAN or terminate TLS via wss://.",
    );
  }

  const hub = new HubServer({
    host: opts.host ?? profileCfg?.hub.host ?? "127.0.0.1",
    port: opts.port ?? profileCfg?.hub.port ?? 8787,
    publicBaseUrl: opts.publicBaseUrl ?? profileCfg?.hub.publicBaseUrl,
    defaultUseSandbox:
      opts.defaultUseSandbox ?? (envSandbox !== undefined ? undefined : profileCfg?.hub.defaultUseSandbox),
    allowInsecureDesktopCuaTransport,
    dbPath: resolve(opts.dbPath ?? profileCfg?.paths.dbPath ?? join(homedir(), ".nous", "hub.sqlite")),
    artifactDir: profileCfg?.paths.artifactDir,
    knowledgeDir: profileCfg?.paths.knowledgeDir,
    externalSkillDirs: profileCfg?.knowledge.externalSkillDirs,
    nonOwnerMode: profileCfg?.channels.nonOwnerMode,
    channelRoutes: profileCfg?.channels.routes,
    mcpServers: profileCfg?.hub.mcpServers,
    apiToken,
    hmacSecret,
    allowedOrigins: profileCfg?.hub.allowedOrigins,
    webDistDir: opts.webDistDir
      ? resolve(opts.webDistDir)
      : profileCfg?.hub.webDistDir
        ? resolve(profileCfg.hub.webDistDir)
        : undefined,
    profileName: profileCfg?.profile ?? opts.profile ?? "default",
    profileLogsDir: profileCfg?.paths.logsDir,
    lifecycleLauncher: createHubLifecycleLauncher({
      profilesRoot: opts.profilesRoot,
    }),
  });

  const artifactBridge = hub.createChannelArtifactBridge();
  const { adapters, defaultBots, skipped } = buildConfiguredChannelAdapters(
    profileCfg,
    credentials,
    artifactBridge,
  );
  for (const adapter of adapters) {
    hub.registerChannel(adapter, { defaultBotId: defaultBots[adapter.id] });
  }

  const info = await hub.start();
  return {
    hub,
    info,
    profile: profileCfg?.profile ?? "default",
    channelsRegistered: adapters.map((a) => a.id),
    channelsSkipped: skipped,
  };
}

export interface StartNodeRuntimeOptions {
  profile?: string;
  profilesRoot?: string;
  hubWsUrl?: string;
  nodeId?: string;
  enrollToken?: string;
  sandbox?: { allowedDomains?: string[]; allowWriteDirs?: string[] };
  customProviders?: AcpServerLaunchConfig[];
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  extraBinDirs?: string[];
  agentBrowserBinary?: string;
  desktopCuaPolicy?: DesktopCuaPolicyInput;
  desktopCuaHelperPath?: string | null;
  profileRootDir?: string;
}

export async function startNodeRuntime(opts: StartNodeRuntimeOptions = {}) {
  const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
  const credentials = profileCfg ? loadCredentialsEnvFile(profileCfg.paths.credentialsFile) : {};
  const defaultDataDir = join(homedir(), ".nous");
  const bundledBinDirs = resolveBundledToolBinDirs({ extraDirs: opts.extraBinDirs });
  const agentBrowserPath = opts.agentBrowserBinary ?? resolveAgentBrowserBinary(bundledBinDirs);
  const providers = resolveNodeProviders(profileCfg, {
    extraBinDirs: bundledBinDirs,
    customProviders: opts.customProviders,
    lookupExecutable: opts.lookupExecutable,
  });

  const enrollToken =
    opts.enrollToken ??
    (profileCfg?.node.enrollTokenEnv
      ? (credentials[profileCfg.node.enrollTokenEnv] ?? process.env[profileCfg.node.enrollTokenEnv])
      : undefined) ??
    process.env.NOUS_NODE_ENROLL_TOKEN ??
    credentials.NOUS_NODE_ENROLL_TOKEN ??
    process.env.NOUS_API_TOKEN ??
    credentials.NOUS_API_TOKEN;

  const nodeId = opts.nodeId ?? profileCfg?.node.nodeId ?? "node-local";
  const agent = new NodeAgent({
    nodeId,
    name: profileCfg?.node.name,
    hubWsUrl: opts.hubWsUrl ?? profileCfg?.node.hubWsUrl ?? "ws://127.0.0.1:8787/ws/node",
    enrollToken,
    keyDir: profileCfg?.paths.keysDir ?? join(defaultDataDir, "keys"),
    allowedRoots: profileCfg?.node.allowedRoots,
    sandbox: opts.sandbox ?? profileCfg?.node.sandbox,
    acpPermissionPolicy: profileCfg?.node.acpPermissionPolicy,
    l2CommandPatterns: profileCfg?.node.l2CommandPatterns,
    mcpServers: profileCfg?.node.mcpServers,
    providers,
    desktopCuaPolicy: opts.desktopCuaPolicy ?? profileCfg?.node.desktopCua,
    desktopCuaHelperPath: opts.desktopCuaHelperPath,
    profileRootDir: opts.profileRootDir ?? profileCfg?.paths.rootDir,
    browserBridge: new BrowserBridge({
      ...(opts.agentBrowserBinary !== undefined ? { binaryPath: opts.agentBrowserBinary } : {}),
      extraBinDirs: bundledBinDirs,
      profilesDir: profileCfg?.paths.browserProfilesDir ?? join(defaultDataDir, "browser-profiles"),
    }),
  });
  await agent.start();
  return {
    agent,
    nodeId,
    profile: profileCfg?.profile ?? "default",
    providers: agent.listProviders(),
    agentBrowserPath,
  };
}

export interface StartAllInOneRuntimeOptions extends StartHubRuntimeOptions {
  nodeId?: string;
  enrollToken?: string;
  customProviders?: AcpServerLaunchConfig[];
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  extraBinDirs?: string[];
  agentBrowserBinary?: string;
  desktopCuaPolicy?: DesktopCuaPolicyInput;
  desktopCuaHelperPath?: string | null;
  profileRootDir?: string;
}

export async function startAllInOneRuntime(opts: StartAllInOneRuntimeOptions = {}) {
  const hubStarted = await startHubRuntime(opts);
  try {
    const nodeStarted = await startNodeRuntime({
      profile: opts.profile,
      profilesRoot: opts.profilesRoot,
      // Always dial loopback-normalized localWsNodeUrl (never 0.0.0.0, which fails on Windows)
      hubWsUrl: hubStarted.info.localWsNodeUrl,
      nodeId: opts.nodeId,
      enrollToken: opts.enrollToken ?? hubStarted.hub.apiToken,
      customProviders: opts.customProviders,
      lookupExecutable: opts.lookupExecutable,
      extraBinDirs: opts.extraBinDirs,
      agentBrowserBinary: opts.agentBrowserBinary,
      desktopCuaPolicy: opts.desktopCuaPolicy,
      desktopCuaHelperPath: opts.desktopCuaHelperPath,
      profileRootDir: opts.profileRootDir,
    });
    return {
      ...hubStarted,
      agent: nodeStarted.agent,
      nodeId: nodeStarted.nodeId,
      providers: nodeStarted.providers,
      agentBrowserPath: nodeStarted.agentBrowserPath,
      stop: async () => {
        await nodeStarted.agent.stop();
        await hubStarted.hub.stop();
      },
    };
  } catch (err) {
    await hubStarted.hub.stop();
    throw err;
  }
}

function parseNonNegativeIntOption(raw: string, flagName: string): number {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a non-negative integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a non-negative integer.`);
  }
  return value;
}

function parseBoundedIntOption(
  raw: string,
  flagName: string,
  min: number,
  max: number,
): number {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}": must be an integer between ${min} and ${max}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${flagName} "${raw}": must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseFiniteNumberOption(raw: string, flagName: string): number {
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a finite number.`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a finite number.`);
  }
  return value;
}

function parseDesktopCuaBoundsOption(raw: string): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const parts = String(raw)
    .split(",")
    .map((entry) => entry.trim());
  if (parts.length !== 4 || parts.some((entry) => entry.length === 0)) {
    throw new Error(
      `Invalid --bounds "${raw}": expected 4 comma-separated numbers "x,y,width,height".`,
    );
  }
  const nums = parts.map((entry) => Number(entry));
  if (nums.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Invalid --bounds "${raw}": expected 4 finite numbers "x,y,width,height".`,
    );
  }
  const [x, y, width, height] = nums as [number, number, number, number];
  if (width < 0 || height < 0) {
    throw new Error(
      `Invalid --bounds "${raw}": width and height must be non-negative.`,
    );
  }
  return { x, y, width, height };
}

function collectBrowserFiles(raw: string, previous?: string[]): string[] {
  const next = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => normalizeRemotePathInput(entry));
  return [...(previous ?? []), ...next];
}

function printOut(data: unknown, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else if (typeof data === "string") {
    console.log(data);
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

export function buildCli(): Command {
  const program = new Command();
  program
    .name("nous")
    .description("Nous Multi-Machine Agent OS Control Plane CLI")
    .version(CLI_VERSION)
    .option("--hub <url>", "Hub base URL", defaultHubUrl())
    .option("--token <token>", "Hub API Bearer token (defaults to NOUS_API_TOKEN or profile credentials.env)")
    .option("--json", "Output machine-readable JSON", false);

  const hubApi = (path: string, init?: RequestInit) => {
    const g = program.opts<{ hub: string; token?: string }>();
    return apiJson(g.hub, path, init, g.token);
  };

  program
    .command("doctor")
    .description("Check or sync local node dependencies against binary-manifest.json")
    .option("--manifest <path>", "Path to binary-manifest.json", resolve("binary-manifest.json"))
    .option("--sync", "Download & SHA-256 verify pinned binaries from binary-manifest.json", false)
    .option("--dry-run", "Show planned --sync actions without mutating disk", false)
    .option("--install-npm", "Also install pinned npm CLI packages during --sync", false)
    .option("--bin-dir <dir>", "Target install directory for standalone binaries")
    .action(async (opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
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
    .requiredOption("--profile <name>", "Profile name (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Hub bind host")
    .option("--port <port>", "Hub bind port")
    .option("--node-id <id>", "Local Node ID")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory")
    .option("--force", "Overwrite existing profile.json", false)
    .action((opts) => {
      const g = program.opts<{ json: boolean }>();
      const res = initProfile({
        profile: opts.profile,
        baseDir: opts.profilesRoot,
        host: opts.host,
        port: opts.port ? Number(opts.port) : undefined,
        nodeId: opts.nodeId,
        webDistDir: opts.webDist,
        force: Boolean(opts.force),
      });
      printOut(res, g.json);
    });
  profileCmd
    .command("show")
    .requiredOption("--profile <name>", "Profile name")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .action((opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(loadProfile(opts.profile, opts.profilesRoot), g.json);
    });
  profileCmd
    .command("validate")
    .description("Verify 100% physical isolation across multiple profiles (zero shared DB/secrets/ports)")
    .requiredOption("--profiles <list>", "Comma-separated profile names (e.g. work,home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .action((opts) => {
      const g = program.opts<{ json: boolean }>();
      const names = String(opts.profiles)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const report = validateProfilesIsolation(names, opts.profilesRoot);
      printOut(report, g.json);
      if (!report.isolated) process.exitCode = 1;
    });

  const deployCmd = program.command("deploy").description("Render 3-OS daemon templates (systemd --user / LaunchAgent / Task Scheduler InteractiveToken)");
  deployCmd
    .command("render")
    .requiredOption("--profile <name>", "Isolated profile name (e.g. work, home)")
    .requiredOption("--os <os>", "Target OS: linux | macos | windows")
    .option("--role <role>", "Daemon role: hub | node | all-in-one", "all-in-one")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--cli-entry <path>", "Explicit absolute path to Nous CLI entrypoint (defaults to installed dist/index.js)")
    .option("--node-bin <path>", "Explicit persistent path to the node executable")
    .action((opts) => {
      const g = program.opts<{ json: boolean }>();
      const cfg = loadProfile(opts.profile, opts.profilesRoot);
      const artifact = renderDeploymentArtifact({
        profile: cfg,
        os: opts.os as DeployTargetOs,
        role: opts.role as DeployRole,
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
      const g = program.opts<{ json: boolean; token?: string }>();
      const target = LifecycleTargetSchema.parse(String(opts.target).trim());
      const healthTimeoutSec = parseBoundedIntOption(
        opts.healthTimeoutSec,
        "--health-timeout-sec",
        1,
        600,
      );
      const res = await runLifecycleCommand({
        operationId: opts.operationId,
        action: "restart",
        profile: opts.profile,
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
      const g = program.opts<{ json: boolean; token?: string }>();
      const target = LifecycleTargetSchema.parse(String(opts.target).trim());
      const healthTimeoutSec = parseBoundedIntOption(
        opts.healthTimeoutSec,
        "--health-timeout-sec",
        1,
        600,
      );
      const res = await runLifecycleCommand({
        operationId: opts.operationId,
        action: "upgrade",
        profile: opts.profile,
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
      const g = program.opts<{ json: boolean }>();
      const limit = parseBoundedIntOption(opts.limit, "--limit", 1, 100);
      const res = await runLifecycleStatusCommand({
        operationId,
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        localOnly: Boolean(opts.local),
        limit,
        fetchFromHub: (path) => hubApi(path),
      });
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
      const res = installBundledSkills({
        target: opts.target as SkillInstallTarget,
        includeMeta: Boolean(opts.includeMeta),
        customDir: opts.dir,
        projectDir: opts.project,
        skillsDir: opts.skillsDir,
        force: opts.force,
      });
      printOut(res, globalOpts.json);
    });

  program
    .command("schema")
    .description("Print supported RPC methods, CLI commands, and version metadata")
    .action(() => {
      printOut(
        {
          version: CLI_VERSION,
          commands: program.commands.map((c) => c.name()),
          bundledSkills: listBundledSkills().map((s) => s.name),
          rpcMethods: Object.keys(RpcMethodSchemas),
        },
        true,
      );
    });

  const hubCmd = program.command("hub").description("Manage the central Hub control plane");
  hubCmd
    .command("start")
    .option("--profile <name>", "Load isolated profile configuration (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Bind host")
    .option("--port <port>", "Bind port")
    .option("--public-base-url <url>", "Reachable public/LAN Hub base URL (e.g. http://192.168.1.10:8787)")
    .option(
      "--allow-insecure-desktop-cua-transport",
      "Explicitly allow Desktop CUA (computer.*) RPC over non-loopback cleartext ws:// links (trusted private LAN only)",
    )
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const g = program.opts<{ token?: string }>();
      const started = await startHubRuntime({
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        host: opts.host,
        port: opts.port ? Number(opts.port) : undefined,
        publicBaseUrl: opts.publicBaseUrl,
        allowInsecureDesktopCuaTransport: opts.allowInsecureDesktopCuaTransport ? true : undefined,
        dbPath: opts.db,
        webDistDir: opts.webDist,
        apiToken: g.token,
      });
      console.log(
        JSON.stringify({
          status: "hub_started",
          profile: started.profile,
          ...started.info,
          authEnabled: true,
          channels: started.channelsRegistered,
        }),
      );
      const shutdown = () => {
        void started.hub.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  const nodeCmd = program.command("node").description("Manage a local execution Node Agent");
  nodeCmd
    .command("start")
    .option("--profile <name>", "Load isolated profile configuration (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--hub-ws <url>", "Hub WebSocket URL (ws://.../ws/node)")
    .option("--node-id <id>", "Execution node ID")
    .option("--enroll-token <token>", "Enrollment token for first-time pairing to a non-loopback Hub")
    .action(async (opts) => {
      const started = await startNodeRuntime({
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        hubWsUrl: opts.hubWs,
        nodeId: opts.nodeId,
        enrollToken: opts.enrollToken,
      });
      console.log(
        JSON.stringify({
          status: "node_started",
          profile: started.profile,
          nodeId: started.nodeId,
          providers: started.providers,
        }),
      );
      const shutdown = () => {
        void started.agent.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  program
    .command("all-in-one")
    .description("Start Hub + local Node Agent together (single-machine mode)")
    .option("--profile <name>", "Load isolated profile configuration (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Bind host")
    .option("--port <port>", "Bind port")
    .option("--public-base-url <url>", "Reachable public/LAN Hub base URL (e.g. http://192.168.1.10:8787)")
    .option(
      "--allow-insecure-desktop-cua-transport",
      "Explicitly allow Desktop CUA (computer.*) RPC over non-loopback cleartext ws:// links (trusted private LAN only)",
    )
    .option("--node-id <id>", "Local node id")
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const g = program.opts<{ token?: string }>();
      const started = await startAllInOneRuntime({
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        host: opts.host,
        port: opts.port ? Number(opts.port) : undefined,
        publicBaseUrl: opts.publicBaseUrl,
        allowInsecureDesktopCuaTransport: opts.allowInsecureDesktopCuaTransport ? true : undefined,
        nodeId: opts.nodeId,
        dbPath: opts.db,
        webDistDir: opts.webDist,
        apiToken: g.token,
      });
      console.log(
        JSON.stringify({
          status: "all_in_one_started",
          profile: started.profile,
          ...started.info,
          authEnabled: true,
          nodeId: started.nodeId,
          providers: started.providers,
          channels: started.channelsRegistered,
        }),
      );
      const shutdown = () => {
        void started.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  const nodesCmd = program.command("nodes").description("Inspect and pair execution nodes");
  nodesCmd.command("list").action(async () => {
    const g = program.opts<{ json: boolean }>();
    printOut(await hubApi("/api/v1/nodes"), g.json);
  });
  nodesCmd
    .command("enroll-token")
    .description("Mint a short-lived pairing token for onboarding a new remote Node Agent")
    .option("--ttl <seconds>", "Token lifetime in seconds", "900")
    .option("--max-uses <n>", "Maximum node enrollments permitted for this token", "1")
    .option("--note <text>", "Optional operator note")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi("/api/v1/nodes/enroll-token", {
          method: "POST",
          body: JSON.stringify({
            ttlSeconds: Number(opts.ttl),
            maxUses: Number(opts.maxUses),
            note: opts.note,
          }),
        }),
        g.json,
      );
    });
  nodesCmd
    .command("repos")
    .description("Discover primary Git repositories under a node's allowedRoots")
    .requiredOption("--node <nodeId>")
    .option("--depth <n>", "Max directory scan depth (0-4)", "2")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/git-repos?maxDepth=${Number(opts.depth)}`),
        g.json,
      );
    });
  nodesCmd
    .command("delete <id>")
    .description("Delete an offline execution node record (rejects online or in-use nodes unless --force on offline node)")
    .option("--force", "Force cascade-delete referencing projects/sessions on an offline node", false)
    .action(async (id: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = opts.force ? "?force=true" : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(id)}${qs}`, { method: "DELETE" }),
        g.json,
      );
    });
  nodesCmd
    .command("dismiss-offline <nodeId>")
    .description("Dismiss an offline node alert from the Needs You inbox until it reconnects and goes offline again")
    .action(async (nodeId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/dismiss-offline`, {
          method: "POST",
        }),
        g.json,
      );
    });
  nodesCmd
    .command("files-tree")
    .description("List read-only directory entries inside a repository on a connected node")
    .requiredOption("--node <nodeId>")
    .requiredOption("--cwd <dir>", "Repository or worktree root inside node allowedRoots")
    .option("--path <relPath>", "Optional relative subdirectory path", "")
    .option("--max-entries <n>", "Optional max entries cap")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({ cwd: normalizeRemotePathInput(opts.cwd) });
      if (opts.path) qs.set("path", String(opts.path));
      if (opts.maxEntries !== undefined) qs.set("maxEntries", String(Number(opts.maxEntries)));
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/files/tree?${qs.toString()}`),
        g.json,
      );
    });
  nodesCmd
    .command("files-content")
    .description("Read a bounded file preview inside a repository on a connected node")
    .requiredOption("--node <nodeId>")
    .requiredOption("--cwd <dir>", "Repository or worktree root inside node allowedRoots")
    .requiredOption("--path <relPath>", "Relative file path inside the repository")
    .option("--max-bytes <n>", "Optional max bytes cap")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({
        cwd: normalizeRemotePathInput(opts.cwd),
        path: String(opts.path),
      });
      if (opts.maxBytes !== undefined) qs.set("maxBytes", String(Number(opts.maxBytes)));
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/files/content?${qs.toString()}`),
        g.json,
      );
    });
  nodesCmd
    .command("doctor-sync")
    .description("Run Owner-only remote dependency sync (agent-browser / manifest binaries) on a connected node")
    .requiredOption("--node <nodeId>", "Target online node ID")
    .option("--scope <scope>", `Sync scope: ${NodeDoctorSyncScopeSchema.options.join("|")}`, "browser")
    .option("--dry-run", "Preview planned sync actions without mutating disk on the remote node", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const parsed = NodeDoctorSyncParamsSchema.safeParse({
        scope: opts.scope,
        dryRun: Boolean(opts.dryRun),
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid doctor-sync options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/doctor/sync`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  const botsCmd = program.command("bots").description("Manage bots");
  const splitCsv = (val?: string) =>
    val !== undefined
      ? val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  const parseTokenBudgetOption = (raw: string): number => {
    const trimmed = String(raw).trim();
    if (!trimmed) {
      throw new Error(`Invalid --token-budget "${raw}": must be a non-negative integer (0 = unlimited).`);
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid --token-budget "${raw}": must be a non-negative integer (0 = unlimited).`);
    }
    return value;
  };
  botsCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/bots"), g.json);
  });
  botsCmd
    .command("create")
    .requiredOption("--name <name>")
    .requiredOption("--node <nodeId>")
    .requiredOption("--provider <provider>")
    .requiredOption("--model <model>")
    .requiredOption("--home <dir>")
    .option("--slug <slug>", "Optional isolated knowledge directory slug (bots/<slug>)")
    .option("--description <text>", "Optional role description shown in Bot discovery")
    .option("--default-project <projectId>", "Optional default Project ID (or `clear`) for worktree delegation")
    .option("--skills <csv>", "Comma-separated enabled skill names")
    .option("--skill-packs <csv>", "Comma-separated enabled skill pack names")
    .option(
      "--tool-groups <csv>",
      "Comma-separated MCP tool groups or presets (all|coordinator|coder|ops-cua|readonly; core,delegation,workstream,git,browser,computer,channel,scheduling,decisions)",
    )
    .option("--effort <effort>", "low|medium|high|xhigh", "medium")
    .option("--policy <level>", "L0|L1 (Plan B: L0 read-only; L1 read/write with L2 approval; legacy L2 maps to L1)", "L1")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass (local ACP only; never overrides L0 or Hub L2)")
    .option(
      "--token-budget <n>",
      "Cache-weighted effective root-tree token budget (default 10000000; 0 = unlimited; cached tokens billed at 0.1x)",
    )
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const tokenBudgetPerRoot =
        opts.tokenBudget !== undefined ? parseTokenBudgetOption(String(opts.tokenBudget)) : undefined;
      const toolGroups =
        opts.toolGroups !== undefined && String(opts.toolGroups).trim() && String(opts.toolGroups).trim() !== "clear"
          ? resolveToolGroupsInput(splitCsv(String(opts.toolGroups)) ?? [])
          : undefined;
      const res = await hubApi("/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          name: opts.name,
          slug: opts.slug,
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          ...(opts.defaultProject !== undefined
            ? {
                defaultProjectId:
                  opts.defaultProject === "clear" || opts.defaultProject === ""
                    ? null
                    : opts.defaultProject,
              }
            : {}),
          defaultNodeId: opts.node,
          defaultProvider: opts.provider,
          defaultModel: opts.model,
          defaultEffort: opts.effort,
          permissionPolicy: opts.policy,
          ...(opts.acpPolicy ? { acpPermissionPolicy: opts.acpPolicy } : {}),
          ...(tokenBudgetPerRoot !== undefined ? { tokenBudgetPerRoot } : {}),
          ...(toolGroups && toolGroups.length > 0 ? { toolGroups } : {}),
          homeDir: normalizeRemotePathInput(opts.home),
          enabledSkills: splitCsv(opts.skills),
          skillPacks: splitCsv(opts.skillPacks),
        }),
      });
      printOut(res, g.json);
    });
  botsCmd
    .command("update <idOrName>")
    .description("Update an existing Bot's model, node, description, default project, policies, skills, or homeDir without DB edits")
    .option("--name <name>")
    .option("--slug <slug>")
    .option("--description <text>", "Role description shown in Bot discovery (empty string clears)")
    .option("--default-project <projectId>", "Default Project ID (or `clear` to unset)")
    .option("--node <nodeId>")
    .option("--provider <provider>")
    .option("--model <model>")
    .option("--effort <effort>", "low|medium|high|xhigh")
    .option("--policy <level>", "L0|L1 (Plan B: L0 read-only; L1 read/write with L2 approval; legacy L2 maps to L1)")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass|clear (local ACP only; never overrides L0 or Hub L2)")
    .option("--home <dir>")
    .option("--skills <csv>", "Comma-separated enabled skill names (empty string clears)")
    .option("--skill-packs <csv>", "Comma-separated enabled skill pack names (empty string clears)")
    .option(
      "--tool-groups <csv>",
      "Comma-separated MCP tool groups or presets (all|coordinator|coder|ops-cua|readonly), or `clear` to reset to default",
    )
    .option("--max-delegation-depth <n>")
    .option(
      "--token-budget <n>",
      "Cache-weighted effective root-tree token budget (default 10000000; 0 = unlimited; cached tokens billed at 0.1x)",
    )
    .action(async (idOrName: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.name !== undefined) patch.name = opts.name;
      if (opts.slug !== undefined) patch.slug = opts.slug;
      if (opts.description !== undefined) {
        patch.description = opts.description === "" ? null : opts.description;
      }
      if (opts.defaultProject !== undefined) {
        patch.defaultProjectId =
          opts.defaultProject === "clear" || opts.defaultProject === "" ? null : opts.defaultProject;
      }
      if (opts.node !== undefined) patch.defaultNodeId = opts.node;
      if (opts.provider !== undefined) patch.defaultProvider = opts.provider;
      if (opts.model !== undefined) patch.defaultModel = opts.model;
      if (opts.effort !== undefined) patch.defaultEffort = opts.effort;
      if (opts.policy !== undefined) patch.permissionPolicy = opts.policy;
      if (opts.acpPolicy !== undefined) {
        patch.acpPermissionPolicy =
          opts.acpPolicy === "clear" || opts.acpPolicy === "" ? null : opts.acpPolicy;
      }
      if (opts.home !== undefined) patch.homeDir = normalizeRemotePathInput(opts.home);
      if (opts.skills !== undefined) patch.enabledSkills = splitCsv(opts.skills) ?? [];
      if (opts.skillPacks !== undefined) patch.skillPacks = splitCsv(opts.skillPacks) ?? [];
      if (opts.toolGroups !== undefined) {
        const rawTg = String(opts.toolGroups).trim();
        patch.toolGroups =
          rawTg === "" || rawTg.toLowerCase() === "clear"
            ? null
            : resolveToolGroupsInput(splitCsv(rawTg) ?? []);
      }
      if (opts.maxDelegationDepth !== undefined) {
        patch.maxDelegationDepth = Number(opts.maxDelegationDepth);
      }
      if (opts.tokenBudget !== undefined) {
        patch.tokenBudgetPerRoot = parseTokenBudgetOption(String(opts.tokenBudget));
      }
      const res = await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      printOut(res, g.json);
    });
  botsCmd
    .command("delete <idOrName>")
    .description("Delete a Bot and clean up its sessions/bindings")
    .action(async (idOrName: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, { method: "DELETE" }), g.json);
    });

  const sessCmd = program.command("session").alias("sessions").description("Manage sessions and turns");
  sessCmd
    .command("list")
    .description("List sessions with previews, pin, and archive state")
    .option("--archived", "Show only archived sessions")
    .option("--active", "Show only non-archived sessions")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = opts.archived ? "?archived=true" : opts.active ? "?archived=false" : "";
      printOut(await hubApi(`/api/v1/sessions${qs}`), g.json);
    });
  sessCmd
    .command("create")
    .requiredOption("--bot <botId>")
    .option("--node <nodeId>")
    .option("--entity <key>")
    .option("--title <title>", "Optional human-readable session title")
    .option("--worktree <id>", "Managed worktree ID to enable automatic per-turn checkpoints")
    .option("--workstream <workstreamId>", "Optional Workstream ID to bind this session to")
    .option("--stage <tag>", "Optional stage tag within the Workstream")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({
            botId: opts.bot,
            nodeId: opts.node,
            entityKey: opts.entity,
            title: opts.title,
            worktreeId: opts.worktree,
            ...(opts.workstream ? { workstreamId: opts.workstream } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
          }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("get")
    .description("Inspect a single session including latestPlan, edgeKind, logicalLaneId, rolledOverTo, and peakContextTokens")
    .requiredOption("--session <sessionId>")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}`), g.json);
    });

  sessCmd
    .command("rollover-chain [sessionId]")
    .description("Inspect ordered same-Bot rollover generations, continuity briefs, and token quadrants for a logical lane")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = (sessionId ?? opts.session ?? "").trim();
      if (!resolvedId) {
        throw new Error("sessionId is required (pass `nous session rollover-chain <sessionId>` or `--session <sessionId>`)");
      }
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/rollover-chain`),
        g.json,
      );
    });

  sessCmd
    .command("update")
    .description("Update metadata (title, archive, pin, workstream, stage, context-mode) on an existing session")
    .requiredOption("--session <sessionId>")
    .option("--title <title>", "New human-readable title (empty string clears)")
    .option("--archive", "Mark session as archived")
    .option("--unarchive", "Restore session from archive")
    .option("--pin", "Pin session to top")
    .option("--unpin", "Unpin session")
    .option("--workstream <workstreamId>", "Attach session to a workstream ID (or `clear` to detach)")
    .option("--include-subtree", "When changing --workstream, bind/unbind the entire rootSessionId subtree", false)
    .option("--stage <tag>", "Stage tag within the workstream (or `clear` to unset)")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title === "" ? null : opts.title;
      if (opts.archive) patch.archived = true;
      if (opts.unarchive) patch.archived = false;
      if (opts.pin) patch.pinned = true;
      if (opts.unpin) patch.pinned = false;
      if (opts.workstream !== undefined) {
        patch.workstreamId = opts.workstream === "clear" || opts.workstream === "" ? null : opts.workstream;
        if (opts.includeSubtree) patch.includeSubtree = true;
      }
      if (opts.stage !== undefined) {
        patch.stageTag = opts.stage === "clear" || opts.stage === "" ? null : opts.stage;
      }
      if (opts.contextMode !== undefined) {
        patch.contextMode = opts.contextMode;
      }
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });

  sessCmd
    .command("delete")
    .description("Permanently delete a session and its events/child delegation sessions")
    .requiredOption("--session <sessionId>")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}`, { method: "DELETE" }),
        g.json,
      );
    });

  sessCmd
    .command("send")
    .requiredOption("--session <sessionId>")
    .requiredOption("--cwd <dir>")
    .requiredOption("--prompt <text>")
    .option("--request-id <id>", "Idempotency key")
    .option("--artifact <artifactIds...>", "Hub Artifact IDs to attach to this turn (e.g. images/files)")
    .option("--acp-policy <policy>", "Optional per-turn ACP permission policy (auto_l1|strict_ask|bypass)")
    .option(
      "--allow-new-root",
      "Rotate to a fresh root session when ROOT_TOKEN_BUDGET_EXCEEDED (preserves unconsumed child reports and IM bindings)",
      false,
    )
    .option("--sandbox", "Enable OS sandbox for this turn")
    .option("--no-sandbox", "Disable OS sandbox for this turn")
    .action(async (opts, cmd: Command) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const explicitSandbox =
        cmd.getOptionValueSource("sandbox") === "cli" ? Boolean(opts.sandbox) : undefined;
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/turns`, {
          method: "POST",
          headers: opts.requestId ? { "idempotency-key": opts.requestId, "x-caller-id": "cli" } : { "x-caller-id": "cli" },
          body: JSON.stringify({
            userPrompt: opts.prompt,
            cwd: normalizeRemotePathInput(opts.cwd),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
            ...(opts.acpPolicy ? { acpPermissionPolicy: opts.acpPolicy } : {}),
            ...(opts.allowNewRoot ? { allowNewRootOnBudgetExceeded: true } : {}),
            ...(explicitSandbox !== undefined ? { useSandbox: explicitSandbox } : {}),
          }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("events")
    .requiredOption("--session <sessionId>")
    .option("--limit <n>", "Max events to return")
    .option("--after-seq <n>", "Return events strictly after this seq cursor (for incremental polling)")
    .option("--before-seq <n>", "Return earlier events strictly before this seq cursor (backwards pagination)")
    .option("--tail <n>", "Return the latest N events in chronological order")
    .option("--include-superseded", "Include post-rollback superseded events")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.tail !== undefined) qs.set("tail", String(opts.tail));
      if (opts.afterSeq !== undefined) qs.set("afterSeq", String(opts.afterSeq));
      if (opts.beforeSeq !== undefined) qs.set("beforeSeq", String(opts.beforeSeq));
      if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
      else if (opts.tail === undefined) qs.set("limit", "100");
      if (opts.includeSuperseded) qs.set("includeSuperseded", "1");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/events?${qs.toString()}`),
        g.json,
      );
    });

  sessCmd
    .command("switch-model")
    .requiredOption("--session <sessionId>")
    .requiredOption("--model <model>")
    .option("--provider <provider>")
    .option("--effort <effort>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${opts.session}/switch-model`, {
          method: "POST",
          body: JSON.stringify({ provider: opts.provider, model: opts.model, effort: opts.effort }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("steer")
    .description("Send live mid-turn steering instruction (and optional artifacts) to an in-flight session run")
    .requiredOption("--session <sessionId>")
    .option("--text <text>", "Steering instruction text")
    .option("--artifact <artifactIds...>", "Optional Hub Artifact IDs to attach")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/steer`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.text ? { text: opts.text } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("cancel")
    .requiredOption("--session <sessionId>")
    .option("--reason <reason>", "Cancellation reason", "cli_cancelled")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${opts.session}/cancel`, {
          method: "POST",
          body: JSON.stringify({ reason: opts.reason }),
        }),
        g.json,
      );
    });

  const approvalsCmd = program.command("approvals").description("Inspect pending L2 approval requests");
  approvalsCmd
    .command("list")
    .option("--session <sessionId>", "Filter pending approvals by session ID")
    .option("--limit <n>", "Maximum approvals to return", "50")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (opts.limit !== undefined) qs.set("limit", String(Number(opts.limit)));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/approvals${suffix}`), g.json);
    });

  const jobsCmd = program.command("jobs").description("Dismiss acknowledged failed/stalled execution jobs");
  jobsCmd
    .command("dismiss <jobId>")
    .description("Dismiss a single failed/stalled job from Needs You")
    .action(async (jobId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/jobs/${encodeURIComponent(jobId)}/dismiss`, { method: "POST" }),
        g.json,
      );
    });
  jobsCmd
    .command("dismiss-failed")
    .description("Dismiss all (or selected) failed/stalled jobs from Needs You")
    .option("--ids <csv>", "Optional comma-separated job IDs to dismiss")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const jobIds = splitCsv(opts.ids);
      printOut(
        await hubApi("/api/v1/jobs/dismiss-failed", {
          method: "POST",
          body: JSON.stringify(jobIds && jobIds.length > 0 ? { jobIds } : {}),
        }),
        g.json,
      );
    });

  program
    .command("approve")
    .requiredOption("--approval <approvalId>")
    .requiredOption("--session <sessionId>")
    .requiredOption("--decision <decision>", "allow_once|allow_session|reject")
    .option("--by <actor>", "Approver identity", "owner-cli")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/approvals/${opts.approval}/resolve`, {
          method: "POST",
          body: JSON.stringify({
            sessionId: opts.session,
            decision: opts.decision,
            resolvedBy: opts.by,
          }),
        }),
        g.json,
      );
    });

  program
    .command("exec")
    .description("Run non-interactive host.exec on any connected node")
    .requiredOption("--node <nodeId>")
    .requiredOption("--cwd <dir>")
    .requiredOption("--cmd <command>")
    .option("--args <args...>", "Command arguments")
    .option("--sandbox", "Enable OS sandbox for this command")
    .option("--no-sandbox", "Disable OS sandbox for this command")
    .action(async (opts, cmd: Command) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const explicitSandbox =
        cmd.getOptionValueSource("sandbox") === "cli" ? Boolean(opts.sandbox) : undefined;
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/exec`, {
          method: "POST",
          body: JSON.stringify({
            command: opts.cmd,
            args: opts.args ?? [],
            cwd: normalizeRemotePathInput(opts.cwd),
            ...(explicitSandbox !== undefined ? { useSandbox: explicitSandbox } : {}),
          }),
        }),
        g.json,
      );
    });

  program
    .command("search <query>")
    .description("Search bilingual Chinese + code history via FTS5 trigram")
    .option("--bot <botId>", "Filter hits to sessions owned by a specific Bot")
    .option("--workstream <workstreamId>", "Filter hits to sessions belonging to a specific Workstream")
    .option("--no-archived", "Exclude archived sessions from search results")
    .option("--limit <n>", "Max hits to return")
    .action(async (query: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams({ q: query });
      if (opts.bot) params.set("botId", opts.bot);
      if (opts.workstream) params.set("workstreamId", opts.workstream);
      if (opts.archived === false) params.set("includeArchived", "false");
      if (opts.limit !== undefined) params.set("limit", String(Number(opts.limit)));
      printOut(await hubApi(`/api/v1/search?${params.toString()}`), g.json);
    });

  const knowledgeCmd = program.command("knowledge").description("Inspect three-layer knowledge registry");
  knowledgeCmd
    .command("context")
    .option("--bot <botId>", "Compile per-Bot isolated SOUL/INVARIANTS/skills context")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.bot ? `?botId=${encodeURIComponent(opts.bot)}` : "";
      printOut(await hubApi(`/api/v1/knowledge/context${qs}`), g.json);
    });
  knowledgeCmd
    .command("skill <name>")
    .option("--bot <botId>", "Resolve skill in the context of a specific Bot")
    .option("--ref <refPath>", "Read an on-demand reference file inside the skill (e.g. references/guide.md)")
    .action(async (name: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.bot) params.set("botId", opts.bot);
      if (opts.ref) params.set("reference", opts.ref);
      const qs = params.toString() ? `?${params.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/skills/${encodeURIComponent(name)}${qs}`), g.json);
    });
  knowledgeCmd
    .command("tree")
    .option("--bot <botId>", "List editable knowledge tree for a specific Bot (or global when omitted)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const path = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/tree`
        : "/api/v1/knowledge/tree";
      printOut(await hubApi(path), g.json);
    });
  knowledgeCmd
    .command("read")
    .option("--bot <botId>", "Read knowledge file scoped to a specific Bot")
    .requiredOption("--path <relPath>", "Relative markdown path (e.g. SOUL.md, bots/<slug>/SOUL.md, global/INVARIANTS.md)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const base = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/file`
        : "/api/v1/knowledge/file";
      printOut(await hubApi(`${base}?path=${encodeURIComponent(opts.path)}`), g.json);
    });
  knowledgeCmd
    .command("write")
    .option("--bot <botId>", "Write knowledge file scoped to a specific Bot")
    .requiredOption("--path <relPath>", "Relative markdown path")
    .option("--content <markdown>", "Inline markdown content")
    .option("--file <absPath>", "Read markdown content from a local file")
    .option("--message <commitMsg>", "Optional Git commit message")
    .option("--confirm-global", "Explicitly confirm editing a global knowledge file", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const content =
        typeof opts.file === "string" ? readFileSync(opts.file, "utf-8") : String(opts.content ?? "");
      const base = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/file`
        : "/api/v1/knowledge/file";
      printOut(
        await hubApi(base, {
          method: "PUT",
          body: JSON.stringify({
            path: opts.path,
            content,
            ...(opts.message ? { commitMessage: opts.message } : {}),
            ...(opts.confirmGlobal ? { confirmGlobal: true } : {}),
          }),
        }),
        g.json,
      );
    });
  knowledgeCmd
    .command("delete")
    .option("--bot <botId>", "Delete skill file scoped to a specific Bot")
    .requiredOption("--path <relPath>", "Relative markdown path under skills/")
    .option("--confirm-global", "Explicitly confirm deleting a global skill file", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const base = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/file`
        : "/api/v1/knowledge/file";
      const qs = new URLSearchParams({
        path: opts.path,
        ...(opts.confirmGlobal ? { confirmGlobal: "true" } : {}),
      }).toString();
      printOut(await hubApi(`${base}?${qs}`, { method: "DELETE" }), g.json);
    });
  knowledgeCmd
    .command("revert <commitOid>")
    .action(async (commitOid: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/knowledge/revert", {
          method: "POST",
          body: JSON.stringify({ commitOid }),
        }),
        g.json,
      );
    });

  const parseOptionIds = (raw: string[] | undefined): string[] => {
    if (!raw || raw.length === 0) return [];
    const out: string[] = [];
    for (const entry of raw) {
      for (const part of String(entry).split(",")) {
        const clean = part.trim();
        if (clean && !out.includes(clean)) out.push(clean);
      }
    }
    return out;
  };

  const inboxCmd = program
    .command("inbox")
    .description("View unified Needs You inbox (pending decisions, L2 approvals, browser takeovers, knowledge drafts, offline nodes, failed jobs)")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/inbox"), g.json);
    });
  inboxCmd
    .command("answer <decisionId>")
    .description("Answer a pending structured Decision Card from the inbox and resume the session")
    .option("--option <id>", "Selected option ID (repeatable or comma-separated)", (v, prev: string[]) => [...prev, v], [] as string[])
    .option("--text <text>", "Optional custom freeform text answer")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const selectedOptionIds = parseOptionIds(opts.option);
      const customText = typeof opts.text === "string" && opts.text.trim() ? opts.text.trim() : undefined;
      if (selectedOptionIds.length === 0 && !customText) {
        throw new Error("Provide at least one --option <id> or --text '<text>'");
      }
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/answer`, {
          method: "POST",
          body: JSON.stringify({
            ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
            ...(customText ? { customText } : {}),
            answeredBy: opts.by,
          }),
        }),
        g.json,
      );
    });
  inboxCmd
    .command("dismiss <decisionId>")
    .description("Dismiss a pending Decision Card without resuming the session")
    .option("--reason <text>", "Optional dismissal reason")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/dismiss`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.reason ? { reason: opts.reason } : {}),
            dismissedBy: opts.by,
          }),
        }),
        g.json,
      );
    });

  const decisionsCmd = program
    .command("decisions")
    .description("List, answer, or dismiss structured Decision Cards (nous_ask_decision)");
  decisionsCmd
    .command("list")
    .option("--status <status>", "pending|answered|dismissed|superseded|all", "pending")
    .option("--session <sessionId>", "Filter by session ID")
    .option("--bot <botId>", "Filter by bot ID")
    .option("--limit <n>", "Max results", "100")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.status) qs.set("status", String(opts.status));
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (opts.bot) qs.set("botId", String(opts.bot));
      if (opts.limit) qs.set("limit", String(opts.limit));
      printOut(await hubApi(`/api/v1/decisions?${qs.toString()}`), g.json);
    });
  decisionsCmd
    .command("answer <decisionId>")
    .description("Answer a pending Decision Card and automatically resume the target session")
    .option("--option <id>", "Selected option ID (repeatable or comma-separated)", (v, prev: string[]) => [...prev, v], [] as string[])
    .option("--text <text>", "Optional custom freeform text answer")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const selectedOptionIds = parseOptionIds(opts.option);
      const customText = typeof opts.text === "string" && opts.text.trim() ? opts.text.trim() : undefined;
      if (selectedOptionIds.length === 0 && !customText) {
        throw new Error("Provide at least one --option <id> or --text '<text>'");
      }
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/answer`, {
          method: "POST",
          body: JSON.stringify({
            ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
            ...(customText ? { customText } : {}),
            answeredBy: opts.by,
          }),
        }),
        g.json,
      );
    });
  decisionsCmd
    .command("dismiss <decisionId>")
    .description("Dismiss a pending Decision Card without resuming the session")
    .option("--reason <text>", "Optional dismissal reason")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/dismiss`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.reason ? { reason: opts.reason } : {}),
            dismissedBy: opts.by,
          }),
        }),
        g.json,
      );
    });

  const projectsCmd = program.command("projects").description("Manage registered Git projects and one-click worktree sessions");
  projectsCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/projects"), g.json);
  });
  projectsCmd
    .command("add")
    .requiredOption("--name <name>", "Project display name")
    .requiredOption("--node <nodeId>", "Node hosting the repository")
    .requiredOption("--repo <absPath>", "Absolute Git repository path on target node")
    .option("--branch <branch>", "Default base branch", "main")
    .option("--bot <botId>", "Default Bot ID for this project")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/projects", {
          method: "POST",
          body: JSON.stringify({
            name: opts.name,
            nodeId: opts.node,
            repoPath: normalizeRemotePathInput(opts.repo),
            defaultBranch: opts.branch,
            ...(opts.bot ? { defaultBotId: opts.bot } : {}),
          }),
        }),
        g.json,
      );
    });
  projectsCmd
    .command("update <projectId>")
    .option("--name <name>")
    .option("--branch <branch>")
    .option("--bot <botId>")
    .action(async (projectId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            ...(opts.name ? { name: opts.name } : {}),
            ...(opts.branch ? { defaultBranch: opts.branch } : {}),
            ...(opts.bot !== undefined ? { defaultBotId: opts.bot || null } : {}),
          }),
        }),
        g.json,
      );
    });
  projectsCmd.command("delete <projectId>").action(async (projectId: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi(`/api/v1/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" }), g.json);
  });
  projectsCmd
    .command("session <projectId>")
    .option("--mode <mode>", "new_worktree|main_checkout|existing_worktree", "new_worktree")
    .option("--bot <botId>", "Bot ID override")
    .option("--branch <branch>", "Branch name for new worktree")
    .option("--base <ref>", "Base branch/ref")
    .option("--worktree <dir>", "Existing or custom target worktree path")
    .option("--title <title>", "Human-readable session title")
    .option("--workstream <workstreamId>", "Optional Workstream ID to bind this session to")
    .option("--stage <tag>", "Optional stage tag within the Workstream")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .action(async (projectId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/projects/${encodeURIComponent(projectId)}/sessions`, {
          method: "POST",
          body: JSON.stringify({
            mode: opts.mode,
            ...(opts.bot ? { botId: opts.bot } : {}),
            ...(opts.branch ? { branch: opts.branch } : {}),
            ...(opts.base ? { baseRef: opts.base } : {}),
            ...(opts.worktree ? { worktreePath: normalizeRemotePathInput(opts.worktree) } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.workstream ? { workstreamId: opts.workstream } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
            source: "cli",
          }),
        }),
        g.json,
      );
    });

  const workstreamsCmd = program
    .command("workstreams")
    .alias("workstream")
    .description("Manage multi-Bot workstreams, shared briefs, on-demand docs, staged sessions, and cold archiving");
  workstreamsCmd
    .command("list")
    .description("List workstreams with active session, doc, and worktree counts")
    .option("--status <status>", "Filter by active|archived|all")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      printOut(await hubApi(`/api/v1/workstreams${qs}`), g.json);
    });
  workstreamsCmd
    .command("create")
    .description("Create a new workstream")
    .requiredOption("--title <title>", "Workstream title")
    .option("--phase <phase>", "Workstream lifecycle phase: planning|in_progress|verifying|ready_to_archive")
    .option("--coordinator <botId>", "Optional coordinator Bot ID (enforces single-writer briefMd)")
    .option("--brief <md>", "Optional initial shared contract markdown (<= 8 KiB)")
    .option("--brief-file <path>", "Optional local file path to read initial brief markdown")
    .option("--tags <csv>", "Optional comma-separated tags")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const body: Record<string, unknown> = { title: opts.title };
      if (opts.phase !== undefined) {
        body.phase = String(opts.phase);
      }
      if (opts.coordinator !== undefined) {
        body.coordinatorBotId =
          opts.coordinator === "clear" || opts.coordinator === "" ? null : opts.coordinator;
      }
      if (typeof opts.briefFile === "string") {
        body.briefMd = readFileSync(opts.briefFile, "utf-8");
      } else if (opts.brief !== undefined) {
        body.briefMd = String(opts.brief);
      }
      if (opts.tags !== undefined) {
        body.tags = splitCsv(opts.tags) ?? [];
      }
      printOut(
        await hubApi("/api/v1/workstreams", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("get <workstreamId>")
    .description("Inspect a workstream, its docs index, sessions, and tracked worktrees")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}`), g.json);
    });
  workstreamsCmd
    .command("trace <workstreamId>")
    .description("Inspect aggregated multi-Bot collaboration topology, FinOps token quadrants, and anomalies for a workstream")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/trace`),
        g.json,
      );
    });
  workstreamsCmd
    .command("update <workstreamId>")
    .description("Update workstream title, phase, coordinator Bot, shared brief, or tags")
    .option("--title <title>", "New workstream title")
    .option("--phase <phase>", "Workstream lifecycle phase: planning|in_progress|verifying|ready_to_archive")
    .option("--coordinator <botId>", "Coordinator Bot ID (or `clear` to unset)")
    .option("--brief <md>", "Updated shared contract markdown (<= 8 KiB)")
    .option("--brief-file <path>", "Read updated brief markdown from a local file")
    .option("--tags <csv>", "Comma-separated tags (empty string clears)")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title;
      if (opts.phase !== undefined) patch.phase = String(opts.phase);
      if (opts.coordinator !== undefined) {
        patch.coordinatorBotId =
          opts.coordinator === "clear" || opts.coordinator === "" ? null : opts.coordinator;
      }
      if (typeof opts.briefFile === "string") {
        patch.briefMd = readFileSync(opts.briefFile, "utf-8");
      } else if (opts.brief !== undefined) {
        patch.briefMd = String(opts.brief);
      }
      if (opts.tags !== undefined) {
        patch.tags = splitCsv(opts.tags) ?? [];
      }
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("bind <workstreamId> <sessionId>")
    .description("Bind an existing session (and optionally its full rootSessionId subtree) to an active workstream")
    .option("--include-subtree", "Also bind the session's entire delegation/rollover subtree", false)
    .action(async (workstreamId: string, sessionId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions/bind`, {
          method: "POST",
          body: JSON.stringify({
            sessionId,
            includeSubtree: Boolean(opts.includeSubtree),
          }),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("delete <workstreamId>")
    .description("Delete a workstream record (detaches sessions/worktrees without removing files on disk)")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}`, { method: "DELETE" }),
        g.json,
      );
    });
  workstreamsCmd
    .command("search <query>")
    .description("Search active/archived workstreams (titles, briefs, docs, closure summaries) via FTS5")
    .option("--status <status>", "Filter by active|archived|all")
    .option("--limit <n>", "Max hits to return")
    .action(async (query: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams({ q: query });
      if (opts.status) params.set("status", String(opts.status));
      if (opts.limit !== undefined) params.set("limit", String(Number(opts.limit)));
      printOut(await hubApi(`/api/v1/workstreams/search?${params.toString()}`), g.json);
    });
  workstreamsCmd
    .command("session <workstreamId>")
    .description("Create a staged session bound to a workstream (optionally provisioning or reusing a project worktree)")
    .option("--bot <botId>", "Target Bot ID (defaults to workstream coordinator or project default Bot)")
    .option("--title <title>", "Human-readable session title")
    .option("--stage <tag>", "Stage tag (e.g. research, dev, bugfix, review)")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .option("--project <projectId>", "Optional Project ID for worktree provisioning")
    .option("--mode <mode>", "Worktree mode: new_worktree|existing_worktree|main_checkout")
    .option("--branch <branch>", "Branch name for new_worktree")
    .option("--base-ref <ref>", "Base branch/ref for new_worktree")
    .option("--worktree-path <path>", "Existing or custom target worktree path")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.bot ? { botId: opts.bot } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
            ...(opts.project ? { projectId: opts.project } : {}),
            ...(opts.mode ? { mode: opts.mode } : {}),
            ...(opts.branch ? { branch: opts.branch } : {}),
            ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
            ...(opts.worktreePath ? { worktreePath: normalizeRemotePathInput(opts.worktreePath) } : {}),
            source: "cli",
          }),
        }),
        g.json,
      );
    });

  const workstreamDocCmd = workstreamsCmd
    .command("doc")
    .alias("docs")
    .description("Manage on-demand workstream documents (<= 64 KiB each)");
  workstreamDocCmd
    .command("list <workstreamId>")
    .description("List on-demand documents in a workstream")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs`), g.json);
    });
  workstreamDocCmd
    .command("read <workstreamId> <slug>")
    .description("Read an on-demand workstream document by slug")
    .action(async (workstreamId: string, slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
        ),
        g.json,
      );
    });
  workstreamDocCmd
    .command("write <workstreamId> <slug>")
    .description("Create or update an on-demand workstream document")
    .requiredOption("--title <title>", "Document title")
    .option("--content <md>", "Inline markdown content (<= 64 KiB)")
    .option("--file <path>", "Read markdown content from a local file")
    .action(async (workstreamId: string, slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const contentMd =
        typeof opts.file === "string" ? readFileSync(opts.file, "utf-8") : String(opts.content ?? "");
      printOut(
        await hubApi(
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              title: opts.title,
              contentMd,
            }),
          },
        ),
        g.json,
      );
    });
  workstreamDocCmd
    .command("delete <workstreamId> <slug>")
    .description("Delete an on-demand workstream document")
    .action(async (workstreamId: string, slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });

  workstreamsCmd
    .command("generate-closure <workstreamId>")
    .description("Synthesize structured closure summary and candidate reusable Skill drafts for a workstream")
    .option("--mode <mode>", "deterministic|bot", "deterministic")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/generate-closure-summary`, {
          method: "POST",
          body: JSON.stringify({ mode: opts.mode }),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("archive-preview <workstreamId>")
    .description("Preview closure summary and live Git worktree health before archiving")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/archive-preview`),
        g.json,
      );
    });
  workstreamsCmd
    .command("archive <workstreamId>")
    .description("Freeze brief, archive sessions, index closure summary, and safely reclaim selected worktrees")
    .option("--summary <md>", "Custom closure summary markdown (<= 8 KiB)")
    .option("--summary-file <path>", "Read closure summary markdown from a local file")
    .option("--keep-sessions", "Keep workstream sessions unarchived instead of archiving them", false)
    .option("--cancel-running", "Cancel any currently running sessions in this workstream", false)
    .option("--remove-worktrees <csv>", "Comma-separated worktree IDs to remove")
    .option("--force-worktrees <csv>", "Comma-separated worktree IDs explicitly confirmed for forced removal even if dirty/unmerged")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const body: Record<string, unknown> = {
        closeSessions: !opts.keepSessions,
        cancelRunningSessions: Boolean(opts.cancelRunning),
      };
      if (typeof opts.summaryFile === "string") {
        body.closureSummary = readFileSync(opts.summaryFile, "utf-8");
      } else if (opts.summary !== undefined) {
        body.closureSummary = String(opts.summary);
      }
      const removeWorktreeIds = splitCsv(opts.removeWorktrees);
      if (removeWorktreeIds && removeWorktreeIds.length > 0) {
        body.removeWorktreeIds = removeWorktreeIds;
      }
      const forceWorktreeIds = splitCsv(opts.forceWorktrees);
      if (forceWorktreeIds && forceWorktreeIds.length > 0) {
        body.forceWorktreeIds = forceWorktreeIds;
      }
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/archive`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("reopen <workstreamId>")
    .description("Reopen an archived workstream (optionally restoring archived sessions)")
    .option("--restore-sessions", "Also unarchive sessions belonging to this workstream", false)
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/reopen`, {
          method: "POST",
          body: JSON.stringify({ restoreSessions: Boolean(opts.restoreSessions) }),
        }),
        g.json,
      );
    });

  const draftsCmd = program.command("drafts").description("Review and promote self-distilled knowledge drafts");
  draftsCmd
    .command("list")
    .option("--status <status>", "Filter by proposed|approved|rejected|applied")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      printOut(await hubApi(`/api/v1/drafts${qs}`), g.json);
    });
  draftsCmd
    .command("approve <draftId>")
    .option("--scope <scope>", "Target scope for skill/invariant drafts: bot|global (defaults to bot-private)")
    .option("--remove-invariants <ids...>", "Optional old invariant IDs to prune when promoting an invariant")
    .action(async (draftId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
          method: "POST",
          body: JSON.stringify({
            approve: true,
            ...(opts.scope ? { scope: opts.scope } : {}),
            ...(opts.removeInvariants ? { removeInvariantIds: opts.removeInvariants } : {}),
          }),
        }),
        g.json,
      );
    });
  draftsCmd.command("reject <draftId>").action(async (draftId: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(
      await hubApi(`/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
        method: "POST",
        body: JSON.stringify({ approve: false }),
      }),
      g.json,
    );
  });

  const parseDelayDurationSeconds = (raw: string): number => {
    const trimmed = raw.trim().toLowerCase();
    const match = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/.exec(trimmed);
    if (!match) {
      throw new Error(
        `Invalid duration "${raw}". Use formats like 30s, 5m, 2h, 1d, or plain seconds (e.g. 120).`,
      );
    }
    const num = Number(match[1]);
    const unit = match[2] ?? "s";
    const multiplier = unit.startsWith("d")
      ? 86_400
      : unit.startsWith("h")
        ? 3_600
        : unit.startsWith("m")
          ? 60
          : 1;
    const seconds = Math.round(num * multiplier);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 604_800) {
      throw new Error(`Duration "${raw}" resolves to ${seconds}s; must be between 1s and 7d (604800s).`);
    }
    return seconds;
  };

  const cronCmd = program.command("cron").description("Manage Hub scheduled cron jobs and one-shot wakeups");
  cronCmd
    .command("list")
    .option("--mode <mode>", "Filter by schedule mode (recurring|once)")
    .option("--session <sessionId>", "Filter by target session ID")
    .option("--bot <botId>", "Filter by Bot ID")
    .option("--active", "Only show active pending jobs")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.mode) qs.set("mode", String(opts.mode));
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (opts.bot) qs.set("botId", String(opts.bot));
      if (opts.active) qs.set("activeOnly", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/cron${suffix}`), g.json);
    });
  cronCmd
    .command("add")
    .requiredOption("--name <name>")
    .option("--expr <cronExpr>", "5-field cron expression (required for recurring mode; UTC unless --timezone is specified)")
    .option("--kind <kind>", "turn|compaction|webhook_ping", "turn")
    .option("--timezone <iana>", "Optional IANA timezone (e.g. Asia/Shanghai, America/Los_Angeles)")
    .option("--once", "Create a one-shot delayed wakeup instead of a recurring cron job")
    .option("--in <duration>", "Relative delay for --once mode (e.g. 30s, 5m, 2h, 1d)")
    .option("--at <iso>", "Absolute ISO-8601 timestamp for --once mode")
    .option("--session <sessionId>", "Optional target session ID to resume when firing")
    .option("--auto-delete", "Automatically delete the one-shot wakeup row after firing")
    .option("--bot <botId>")
    .option("--cwd <dir>")
    .option("--prompt <text>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const isOnce = Boolean(opts.once || opts.in || opts.at);
      const body: Record<string, unknown> = {
        name: opts.name,
        kind: opts.kind ?? "turn",
        ...(opts.bot ? { botId: opts.bot } : {}),
        ...(opts.session ? { sessionId: opts.session } : {}),
        ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
        ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
      };
      if (isOnce) {
        if (Boolean(opts.in) === Boolean(opts.at)) {
          throw new Error("One-shot mode (--once) requires exactly one of --in <duration> or --at <ISO-8601>");
        }
        body.mode = "once";
        if (opts.in) {
          body.delaySeconds = parseDelayDurationSeconds(String(opts.in));
        } else {
          body.runAt = String(opts.at).trim();
        }
        if (opts.autoDelete) {
          body.autoDelete = true;
        }
      } else {
        if (!opts.expr) {
          throw new Error("Recurring cron jobs require --expr <cronExpr> (or pass --once --in|--at)");
        }
        body.mode = "recurring";
        body.cronExpr = opts.expr;
        if (opts.timezone) body.timezone = opts.timezone;
      }
      printOut(
        await hubApi("/api/v1/cron", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  cronCmd
    .command("update <id>")
    .description("Update an existing cron job (schedule, timezone, prompt, cwd, bot, enabled state)")
    .option("--name <name>")
    .option("--expr <cronExpr>", "5-field cron expression")
    .option("--timezone <iana>", "IANA timezone (pass empty string to reset to UTC)")
    .option("--bot <botId>")
    .option("--cwd <dir>")
    .option("--prompt <text>")
    .option("--enable", "Enable the cron job")
    .option("--disable", "Disable the cron job")
    .action(async (id: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.name !== undefined) patch.name = opts.name;
      if (opts.expr !== undefined) patch.cronExpr = opts.expr;
      if (opts.timezone !== undefined) patch.timezone = opts.timezone === "" ? null : opts.timezone;
      if (opts.bot !== undefined) patch.botId = opts.bot;
      if (opts.cwd !== undefined) patch.cwd = normalizeRemotePathInput(opts.cwd);
      if (opts.prompt !== undefined) patch.prompt = opts.prompt;
      if (opts.enable) patch.enabled = true;
      if (opts.disable) patch.enabled = false;
      printOut(
        await hubApi(`/api/v1/cron/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });
  cronCmd
    .command("run <id>")
    .description("Manually trigger a Cron job immediately")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/cron/${encodeURIComponent(id)}/run`, { method: "POST" }), g.json);
    });
  cronCmd.command("tick").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/cron/tick", { method: "POST" }), g.json);
  });
  cronCmd.command("delete <id>").action(async (id: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi(`/api/v1/cron/${encodeURIComponent(id)}`, { method: "DELETE" }), g.json);
  });

  const providersCmd = program.command("providers").description("Inspect available ACP providers and model catalogs");
  providersCmd.command("models").action(async () => {
    const g = program.opts<{ json: boolean }>();
    printOut(await hubApi("/api/v1/providers/models"), g.json);
  });

  const updatesCmd = program.command("updates").description("Check Hub-proxied Nous release updates");
  updatesCmd
    .command("latest")
    .option("--force", "Bypass Hub 10-minute manifest cache", false)
    .option("--endpoint <url>", "Optional custom intranet update manifest URL (http/https)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.force) qs.set("force", "1");
      if (opts.endpoint) qs.set("endpoint", String(opts.endpoint));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/updates/latest${suffix}`), g.json);
    });

  // ---------- Traces, Observatory, Time Machine, Persistent PTY & Remote Browser Commands ----------

  const tracesCmd = program
    .command("traces")
    .alias("trace")
    .description("Inspect full-tree multi-Bot collaboration topology, FinOps token quadrants, and anomalies");
  tracesCmd
    .command("get <rootSessionId>")
    .description("Fetch the full collaboration & FinOps trace for a task tree (accepts any session in the tree)")
    .action(async (rootSessionId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/traces/${encodeURIComponent(rootSessionId)}`), g.json);
    });

  const buildObservatoryQuery = (opts: { range?: string; bot?: string }) => {
    const qs = new URLSearchParams();
    if (opts.range) qs.set("range", String(opts.range));
    if (opts.bot) qs.set("botId", String(opts.bot));
    const encoded = qs.toString();
    return encoded ? `/api/v1/observatory?${encoded}` : "/api/v1/observatory";
  };

  const obsCmd = program
    .command("observatory")
    .description("Read direct Hub SQLite telemetry and compact cold data")
    .option("--range <range>", "Time range filter: today|24h|7d|30d|all")
    .option("--bot <botId>", "Filter telemetry by Bot ID or name")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(buildObservatoryQuery(opts)), g.json);
    });
  obsCmd
    .command("status")
    .option("--range <range>", "Time range filter: today|24h|7d|30d|all")
    .option("--bot <botId>", "Filter telemetry by Bot ID or name")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = obsCmd.opts<{ range?: string; bot?: string }>();
      printOut(
        await hubApi(
          buildObservatoryQuery({
            range: opts.range ?? parentOpts.range,
            bot: opts.bot ?? parentOpts.bot,
          }),
        ),
        g.json,
      );
    });
  obsCmd
    .command("compact")
    .option("--days <days>", "Archive tool outputs older than N days", "30")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/observatory/compact", {
          method: "POST",
          body: JSON.stringify({ olderThanDays: Number(opts.days) }),
        }),
        g.json,
      );
    });

  const tmCmd = program.command("timemachine").description("Inspect Hidden Git Ref checkpoints, turn diffs, and atomic rollbacks");
  tmCmd
    .command("checkpoints")
    .requiredOption("--session <sessionId>")
    .option("--worktree <dir>", "Optional absolute worktree path to query refs live from node")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.worktree ? `?worktreePath=${encodeURIComponent(normalizeRemotePathInput(opts.worktree))}` : "";
      printOut(await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/checkpoints${qs}`), g.json);
    });
  tmCmd
    .command("diff")
    .requiredOption("--session <sessionId>")
    .option("--worktree <dir>")
    .option("--from <ref>")
    .option("--to <ref>")
    .option("--mode <mode>", "Optional live diff mode: working_tree|staged|vs_base")
    .option("--base <ref>", "Optional base ref for vs_base mode")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params: Record<string, string> = {};
      if (opts.worktree) params.worktreePath = normalizeRemotePathInput(opts.worktree);
      if (opts.from) params.from = opts.from;
      if (opts.to) params.to = opts.to;
      if (opts.mode) params.mode = opts.mode;
      if (opts.base) params.base = opts.base;
      const qs = new URLSearchParams(params).toString();
      printOut(await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/diff?${qs}`), g.json);
    });
  tmCmd
    .command("rollback")
    .description(
      "Roll back a session to a target turn (supports non-worktree rollback, --chat-only, and auto-resolved checkpoint refs)",
    )
    .requiredOption("--session <sessionId>", "Session ID to roll back")
    .option(
      "--worktree <dir>",
      "Optional absolute worktree path (omit for non-worktree rollback or to use the session's bound worktree)",
    )
    .requiredOption("--turn <n>", "Non-negative integer turn index to roll back to (0 = initial baseline / HEAD)")
    .option(
      "--ref <refName>",
      "Optional Hidden Git Ref name (omit to auto-resolve the turn's latest checkpoint or HEAD for --turn 0)",
    )
    .option(
      "--chat-only",
      "Roll back conversation history only without restoring Git worktree files",
      false,
    )
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const targetTurnIndex = parseNonNegativeIntOption(opts.turn, "--turn");
      const rawBody: RollbackSessionRequest = {
        targetTurnIndex,
        ...(opts.worktree ? { worktreePath: normalizeRemotePathInput(opts.worktree) } : {}),
        ...(opts.ref ? { refName: String(opts.ref).trim() } : {}),
        ...(opts.chatOnly ? { chatOnly: true } : {}),
      };
      const parsed = RollbackSessionRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(`Invalid rollback options: ${path}${issue?.message ?? parsed.error.message}`);
      }
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/rollback`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  const wtCmd = program
    .command("worktree")
    .alias("worktrees")
    .description("Manage isolated Git worktrees, live status, and live diffs on connected nodes");
  wtCmd
    .command("create")
    .requiredOption("--node <nodeId>")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .requiredOption("--worktree <dir>", "Target path for the new Git worktree")
    .requiredOption("--branch <branch>", "Branch name to create for the worktree")
    .option("--base <ref>", "Optional base ref (defaults to HEAD)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees`, {
          method: "POST",
          body: JSON.stringify({
            repoPath: normalizeRemotePathInput(opts.repo),
            worktreePath: normalizeRemotePathInput(opts.worktree),
            branch: opts.branch,
            baseRef: opts.base,
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("list")
    .requiredOption("--node <nodeId>")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams({ repoPath: normalizeRemotePathInput(opts.repo) }).toString();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees?${qs}`),
        g.json,
      );
    });
  wtCmd
    .command("status")
    .description("Inspect live Git branch, ahead/behind, and dirty file counts for a worktree")
    .requiredOption("--node <nodeId>")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .option("--repo <dir>", "Optional base Git repository path for merge-base inspection")
    .option("--base <ref>", "Optional base branch/ref for aheadOfBase/mergedIntoBase checks")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const params: Record<string, string> = {
        worktreePath: normalizeRemotePathInput(opts.worktree),
      };
      if (opts.repo) params.repoPath = normalizeRemotePathInput(opts.repo);
      if (opts.base) params.baseRef = opts.base;
      const qs = new URLSearchParams(params).toString();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees/status?${qs}`),
        g.json,
      );
    });
  wtCmd
    .command("diff")
    .description("Inspect live Git diff (working_tree | staged | vs_base) for a worktree")
    .requiredOption("--node <nodeId>")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .option("--mode <mode>", "working_tree|staged|vs_base", "working_tree")
    .option("--base <ref>", "Base branch/ref for vs_base mode")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const params: Record<string, string> = {
        worktreePath: normalizeRemotePathInput(opts.worktree),
        mode: opts.mode,
      };
      if (opts.base) params.base = opts.base;
      const qs = new URLSearchParams(params).toString();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees/live-diff?${qs}`),
        g.json,
      );
    });
  wtCmd
    .command("remove")
    .requiredOption("--node <nodeId>")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree to remove")
    .option("--force", "Force removal even if dirty", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees`, {
          method: "DELETE",
          body: JSON.stringify({
            repoPath: normalizeRemotePathInput(opts.repo),
            worktreePath: normalizeRemotePathInput(opts.worktree),
            force: Boolean(opts.force),
          }),
        }),
        g.json,
      );
    });

  const ptyCmd = program.command("pty").description("Manage remote persistent interactive & herdr-core (hc) terminals");
  ptyCmd
    .command("list")
    .requiredOption("--node <nodeId>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/pty`), g.json);
    });
  ptyCmd
    .command("run")
    .requiredOption("--node <nodeId>")
    .requiredOption("--name <name>")
    .option("--cwd <dir>", "Optional working directory (defaults to node allowedRoot/home)")
    .option("--cmd <command>", "Optional command (defaults to OS shell)")
    .option("--args <args...>", "Command arguments")
    .option("--mode <mode>", "auto|interactive|herdr", "auto")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/pty/run`, {
          method: "POST",
          body: JSON.stringify({
            name: opts.name,
            ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
            ...(opts.cmd ? { command: [opts.cmd, ...(opts.args ?? [])] } : {}),
            mode: opts.mode,
          }),
        }),
        g.json,
      );
    });
  ptyCmd
    .command("read")
    .requiredOption("--node <nodeId>")
    .requiredOption("--name <name>")
    .option("--lines <n>", "Number of lines to read", "120")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(opts.node)}/pty/${encodeURIComponent(opts.name)}/read?lines=${Number(opts.lines)}`,
        ),
        g.json,
      );
    });
  ptyCmd
    .command("write")
    .requiredOption("--node <nodeId>")
    .requiredOption("--name <name>")
    .requiredOption("--text <text>")
    .option("--no-enter", "Do not append Enter/newline")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(opts.node)}/pty/${encodeURIComponent(opts.name)}/write`,
          {
            method: "POST",
            body: JSON.stringify({ text: opts.text, enter: opts.enter }),
          },
        ),
        g.json,
      );
    });
  ptyCmd
    .command("kill")
    .requiredOption("--node <nodeId>")
    .requiredOption("--name <name>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(opts.node)}/pty/${encodeURIComponent(opts.name)}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });

  const browserCmd = program
    .command("browser")
    .description("Drive remote agent-browser profiles, tabs, takeovers, tab leases, 23 structured actions, and SSO probes");
  const resolveBrowserNodeId = async (explicitNodeId?: string): Promise<string> => {
    if (explicitNodeId?.trim()) return explicitNodeId.trim();
    if (process.env.NOUS_NODE_ID?.trim()) return process.env.NOUS_NODE_ID.trim();
    const res = (await hubApi("/api/v1/nodes")) as {
      nodes?: Array<{
        id: string;
        status?: string;
        capabilities?: { agentBrowser?: boolean };
      }>;
    };
    const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
    const online = nodes.filter((n) => n.status === "online");
    if (online.length === 1) {
      return online[0]!.id;
    }
    if (online.length > 1) {
      const browserCapable = online.filter((n) => n.capabilities?.agentBrowser);
      if (browserCapable.length === 1) {
        return browserCapable[0]!.id;
      }
      throw new Error(
        `Multiple online nodes available (${online.map((n) => n.id).join(", ")}). Pass --node <nodeId>.`,
      );
    }
    throw new Error("No online nodes found on Hub. Start a node or pass --node <nodeId>.");
  };
  const assertHttpOrHttpsUrl = (rawUrl: string, contextLabel: string): void => {
    const parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(
        `Invalid ${contextLabel}: scheme "${parsedUrl.protocol}" is not allowed; only http:// and https:// URLs are permitted.`,
      );
    }
  };
  const browserTakeoverStatusFilters = [
    "open",
    "all",
    ...BrowserTakeoverStatusSchema.options,
  ] as const;
  const browserTakeoversCmd = browserCmd
    .command("takeovers")
    .alias("takeover")
    .description("List, complete, or cancel async human browser takeover requests");
  browserTakeoversCmd
    .command("list")
    .description("List browser human-takeover requests (defaults to open takeovers)")
    .option(
      "--status <status>",
      `Status filter: ${browserTakeoverStatusFilters.join("|")}`,
      "open",
    )
    .option("--session <sessionId>", "Filter by session ID")
    .option("--node <nodeId>", "Filter by node ID")
    .option("--profile <profileId>", "Filter by browser profile ID")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const status = String(opts.status ?? "open").trim();
      if (!(browserTakeoverStatusFilters as readonly string[]).includes(status)) {
        throw new Error(
          `Invalid --status "${opts.status}": must be one of ${browserTakeoverStatusFilters.join(", ")}.`,
        );
      }
      const qs = new URLSearchParams();
      qs.set("status", status);
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      if (opts.node) qs.set("nodeId", String(opts.node).trim());
      if (opts.profile) qs.set("profileId", String(opts.profile).trim());
      printOut(await hubApi(`/api/v1/browser/takeovers?${qs.toString()}`), g.json);
    });
  browserTakeoversCmd
    .command("complete <takeoverId>")
    .description("Complete a human takeover and hand control back so Hub auto-resumes the Bot")
    .option("--probe", "Run an in-place SSO health probe before resuming the Bot", false)
    .option("--check-url <url>", "Optional http(s) URL to probe for SSO health")
    .option("--login-pattern <regex>", "Optional URL substring/regex indicating expired login")
    .option("--note <text>", "Optional resolution note passed to the resumed Bot turn")
    .action(async (takeoverId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        ...(opts.probe ? { runSsoProbe: true } : {}),
        ...(opts.checkUrl !== undefined ? { checkUrl: String(opts.checkUrl).trim() } : {}),
        ...(opts.loginPattern !== undefined ? { loginUrlPattern: String(opts.loginPattern) } : {}),
        ...(opts.note !== undefined ? { note: String(opts.note) } : {}),
      };
      const parsed = BrowserTakeoverCompleteInputSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser takeover complete options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.checkUrl) {
        assertHttpOrHttpsUrl(parsed.data.checkUrl, "browser takeover complete --check-url");
      }
      printOut(
        await hubApi(`/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/complete`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserTakeoversCmd
    .command("cancel <takeoverId>")
    .description("Cancel an open human takeover request")
    .option("--reason <text>", "Optional cancellation reason")
    .action(async (takeoverId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        ...(opts.reason !== undefined ? { reason: String(opts.reason) } : {}),
      };
      const parsed = BrowserTakeoverCancelInputSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser takeover cancel options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/cancel`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("profiles")
    .description("List browser profiles, active leases, stream status, and cached SSO health on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--include-size", "Compute on-disk profile directory sizes in bytes", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveBrowserNodeId(opts.node);
      const qs = opts.includeSize ? "?includeSize=true" : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles${qs}`),
        g.json,
      );
    });
  const listBrowserTabs = async (opts: { node?: string; profile?: string }) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    const profileId = opts.profile?.trim();
    if (!profileId) {
      throw new Error("Missing required option '--profile <profileId>'.");
    }
    const nodeId = await resolveBrowserNodeId(opts.node);
    printOut(
      await hubApi(
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles/${encodeURIComponent(profileId)}/tabs`,
      ),
      g.json,
    );
  };
  const browserTabsCmd = browserCmd
    .command("tabs")
    .description("List, focus, or close live tabs for a browser profile without cold-launching an idle Chrome daemon")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .action(async (opts) => {
      await listBrowserTabs(opts);
    });
  browserTabsCmd
    .command("list")
    .description("List live tabs for a browser profile without cold-launching an idle Chrome daemon")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .action(async (opts) => {
      const parentOpts = browserTabsCmd.opts<{ node?: string; profile?: string }>();
      await listBrowserTabs({
        node: opts.node ?? parentOpts.node,
        profile: opts.profile ?? parentOpts.profile,
      });
    });
  browserTabsCmd
    .command("focus")
    .description("Focus a specific live tab in a browser profile by tabId or label")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .requiredOption("--target <tabId|label>", "Tab ID or label to focus")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = browserTabsCmd.opts<{ node?: string; profile?: string }>();
      const profileId = (opts.profile ?? parentOpts.profile)?.trim();
      if (!profileId) {
        throw new Error("Missing required option '--profile <profileId>'.");
      }
      const parsed = BrowserFocusTabParamsSchema.safeParse({
        profileId,
        target: String(opts.target).trim(),
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser tabs focus options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveBrowserNodeId(opts.node ?? parentOpts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/tabs/focus`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserTabsCmd
    .command("close")
    .description("Close a specific live tab in a browser profile by tabId or label")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .requiredOption("--target <tabId|label>", "Tab ID or label to close")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = browserTabsCmd.opts<{ node?: string; profile?: string }>();
      const profileId = (opts.profile ?? parentOpts.profile)?.trim();
      if (!profileId) {
        throw new Error("Missing required option '--profile <profileId>'.");
      }
      const parsed = BrowserCloseTabParamsSchema.safeParse({
        profileId,
        target: String(opts.target).trim(),
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser tabs close options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveBrowserNodeId(opts.node ?? parentOpts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/tabs/close`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("navigate")
    .description("Navigate the active or leased tab in a browser profile (open|back|forward|reload)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .requiredOption("--profile <profileId>", "Browser profile ID")
    .requiredOption("--action <action>", BrowserNavigateActionSchema.options.join("|"))
    .option("--url <url>", "Target http(s) URL (required when --action open)")
    .option("--lease <leaseId>", "Optional active lease ID to navigate")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        profileId: String(opts.profile).trim(),
        action: opts.action,
        ...(opts.url !== undefined ? { url: String(opts.url).trim() } : {}),
        ...(opts.lease !== undefined ? { leaseId: String(opts.lease).trim() } : {}),
      };
      const parsed = BrowserNavigateParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser navigate options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.url) {
        assertHttpOrHttpsUrl(parsed.data.url, "browser navigate --url");
      }
      const nodeId = await resolveBrowserNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/navigate`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("lease")
    .description("Acquire a persistent profile tab lease or stateless --ephemeral domain-contained browser session")
    .requiredOption("--node <nodeId>")
    .requiredOption("--profile <profileId>")
    .requiredOption("--session <sessionId>")
    .option("--url <url>", "Initial URL to open")
    .option("--allowed-domains <domains...>", "Optional domain allowlist")
    .option(
      "--ephemeral",
      "Launch a stateless ephemeral browser session (enables strict native --allowed-domains containment without --profile)",
      false,
    )
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const allowedDomains = Array.isArray(opts.allowedDomains)
        ? opts.allowedDomains
            .flatMap((d: string) => d.split(","))
            .map((d: string) => d.trim())
            .filter(Boolean)
        : [];
      const payload: BrowserLeaseRequest = {
        profileId: opts.profile,
        sessionId: opts.session,
        ...(opts.url ? { initialUrl: opts.url } : {}),
        allowedDomains,
        ...(opts.ephemeral ? { ephemeral: true } : {}),
      };
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/lease`, {
          method: "POST",
          body: JSON.stringify(payload),
        }),
        g.json,
      );
    });
  browserCmd
    .command("action")
    .description("Execute one of the 23 structured browser actions on an active tab lease")
    .requiredOption("--node <nodeId>")
    .requiredOption("--lease <leaseId>")
    .requiredOption("--action <action>", BrowserActionNameSchema.options.join("|"))
    .option("--target <target>", "URL, @ref, CSS selector, key name, frame target, or wait target")
    .option("--value <value>", "Text value for fill, insert_text, select, press, dialog, or wait")
    .option("--selector <selector>", "Optional CSS selector scope (for snapshot -s or scroll --selector)")
    .option("--direction <direction>", "Scroll direction: up|down|left|right")
    .option("--amount <px>", "Scroll amount in pixels (1..20000)")
    .option("--by <mode>", "Select match mode: value|label")
    .option("--files <paths>", "File path(s) to upload (comma-separated or repeatable; max 10)", collectBrowserFiles)
    .option("--wait-mode <mode>", "Wait mode: selector|text|url|load")
    .option("--wait-state <state>", "Wait selector state: visible|hidden|attached|detached")
    .option("--load-state <state>", "Wait load state: domcontentloaded|load|networkidle")
    .option("--timeout-ms <ms>", "Wait timeout in milliseconds (1..30000)")
    .option("--dialog-action <action>", "Dialog action: status|accept|dismiss")
    .option("--filter <pattern>", "URL substring filter for network requests")
    .option("--limit <n>", "Maximum entries to return for network requests (1..50)")
    .option("--clear", "Clear buffered errors, console messages, or network requests", false)
    .option("--full-page", "Capture full-page screenshot", false)
    .option("--annotate", "Annotate interactive elements on screenshot", false)
    .option("--delta", "Return delta snapshot diff", false)
    .option("--no-observe", "Disable --observe error collection")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        leaseId: opts.lease,
        action: opts.action,
        ...(opts.target !== undefined ? { target: opts.target } : {}),
        ...(opts.value !== undefined ? { value: opts.value } : {}),
        delta: Boolean(opts.delta),
        observe: opts.observe,
        ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
        ...(opts.direction !== undefined ? { direction: opts.direction } : {}),
        ...(opts.amount !== undefined
          ? { amount: parseBoundedIntOption(opts.amount, "--amount", 1, 20_000) }
          : {}),
        ...(opts.by !== undefined ? { by: opts.by } : {}),
        ...(opts.files !== undefined ? { files: opts.files } : {}),
        ...(opts.waitMode !== undefined ? { waitMode: opts.waitMode } : {}),
        ...(opts.waitState !== undefined ? { waitState: opts.waitState } : {}),
        ...(opts.loadState !== undefined ? { loadState: opts.loadState } : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1, 30_000) }
          : {}),
        ...(opts.dialogAction !== undefined ? { dialogAction: opts.dialogAction } : {}),
        ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
        ...(opts.limit !== undefined
          ? { limit: parseBoundedIntOption(opts.limit, "--limit", 1, 50) }
          : {}),
        ...(opts.clear ? { clear: true } : {}),
        ...(opts.fullPage ? { fullPage: true } : {}),
        ...(opts.annotate ? { annotate: true } : {}),
      };
      const parsed = BrowserActionParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser action options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/action`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("release")
    .requiredOption("--node <nodeId>")
    .requiredOption("--lease <leaseId>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/lease/${encodeURIComponent(opts.lease)}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });
  browserCmd
    .command("sso-probe")
    .requiredOption("--node <nodeId>")
    .requiredOption("--profile <profileId>")
    .requiredOption("--url <checkUrl>")
    .option("--login-pattern <pattern>", "URL substring/regex indicating expired login", "/login")
    .option("--expected-selector <selector>", "Optional selector/text expected when authenticated")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/sso-probe`, {
          method: "POST",
          body: JSON.stringify({
            profileId: opts.profile,
            checkUrl: opts.url,
            loginUrlPattern: opts.loginPattern,
            ...(opts.expectedSelector ? { expectedSelector: opts.expectedSelector } : {}),
          }),
        }),
        g.json,
      );
    });

  const computerCmd = program
    .command("computer")
    .description(
      "Inspect and drive opt-in Native Desktop CUA (macOS/Windows) windows, accessibility trees, screenshots, and actions",
    );
  const resolveComputerNodeId = async (explicitNodeId?: string): Promise<string> => {
    if (explicitNodeId?.trim()) return explicitNodeId.trim();
    if (process.env.NOUS_NODE_ID?.trim()) return process.env.NOUS_NODE_ID.trim();
    const res = (await hubApi("/api/v1/nodes")) as {
      nodes?: Array<{
        id: string;
        status?: string;
        capabilities?: { desktopCua?: { available?: boolean } };
      }>;
    };
    const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
    const online = nodes.filter((n) => n.status === "online");
    if (online.length === 1) {
      return online[0]!.id;
    }
    if (online.length > 1) {
      const cuaCapable = online.filter((n) => n.capabilities?.desktopCua?.available);
      if (cuaCapable.length === 1) {
        return cuaCapable[0]!.id;
      }
      throw new Error(
        `Multiple online nodes available (${online.map((n) => n.id).join(", ")}). Pass --node <nodeId>.`,
      );
    }
    throw new Error("No online nodes found on Hub. Start a node or pass --node <nodeId>.");
  };
  computerCmd
    .command("capabilities")
    .description("Probe Native Desktop CUA availability, provider, permissions, and session state on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/capabilities`),
        g.json,
      );
    });
  computerCmd
    .command("apps")
    .description("List running desktop applications with OS-verified identities on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/apps`), g.json);
    });
  computerCmd
    .command("windows")
    .description("List desktop windows with bounds, DPI scale, minimized, focused, and elevated flags")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--app <appId>", "Filter windows by verified application ID")
    .option("--no-minimized", "Exclude minimized windows")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawParams: Record<string, unknown> = {
        ...(opts.app !== undefined ? { appId: String(opts.app) } : {}),
        includeMinimized: opts.minimized !== false,
      };
      const parsed = DesktopCuaWindowsParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer windows options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      const qs = new URLSearchParams();
      if (parsed.data.appId !== undefined) qs.set("appId", parsed.data.appId);
      if (!parsed.data.includeMinimized) qs.set("includeMinimized", "false");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/windows${suffix}`),
        g.json,
      );
    });
  computerCmd
    .command("snapshot")
    .description("Capture a password-redacted accessibility tree snapshot (@uN refs) for a desktop window")
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--max-depth <n>", "Maximum accessibility tree traversal depth (1..16)")
    .option("--all-nodes", "Include non-interactive accessibility nodes (sets interactiveOnly=false)", false)
    .option("--delta", "Return incremental treeDiff against previous snapshot", false)
    .option("--base-snapshot <id>", "Optional base snapshot ID for delta diffing")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        ...(opts.maxDepth !== undefined
          ? { maxDepth: parseBoundedIntOption(opts.maxDepth, "--max-depth", 1, 16) }
          : {}),
        interactiveOnly: !opts.allNodes,
        delta: Boolean(opts.delta),
        ...(opts.baseSnapshot !== undefined
          ? { baseSnapshotId: String(opts.baseSnapshot).trim() }
          : {}),
      };
      const parsed = DesktopCuaSnapshotParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer snapshot options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/snapshot`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  computerCmd
    .command("screenshot")
    .description("Capture a password-masked window screenshot stored as a 15m TTL Hub ArtifactRef")
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--annotated", "Overlay @uN interactive element boxes on screenshot", false)
    .option("--format <format>", "Image format: jpeg|png")
    .option("--quality <n>", "JPEG encoding quality (30..95)")
    .option("--max-width <n>", "Maximum image width in pixels (320..1920)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        annotated: Boolean(opts.annotated),
        ...(opts.format !== undefined ? { format: String(opts.format).trim() } : {}),
        ...(opts.quality !== undefined
          ? { quality: parseBoundedIntOption(opts.quality, "--quality", 30, 95) }
          : {}),
        ...(opts.maxWidth !== undefined
          ? { maxWidth: parseBoundedIntOption(opts.maxWidth, "--max-width", 320, 1920) }
          : {}),
      };
      const parsed = DesktopCuaScreenshotParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer screenshot options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/screenshot`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  computerCmd
    .command("action")
    .description("Execute a structured Native Desktop CUA action on a window or application")
    .requiredOption("--action <action>", DesktopCuaActionNameSchema.options.join("|"))
    .option("--window <windowId>", "Target desktop window ID (required except for launch_app)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--target <ref>", "Element ref from snapshot (e.g. @u12)")
    .option("--snapshot <id>", "Snapshot ID associated with --target")
    .option("--point-x <n>", "Point X coordinate (requires --point-y and --point-space)")
    .option("--point-y <n>", "Point Y coordinate (requires --point-x and --point-space)")
    .option("--point-space <space>", `Point coordinate space: ${DesktopCuaPointSpaceSchema.options.join("|")}`)
    .option("--screenshot <id>", "Optional screenshot ID associated with --point-x/--point-y")
    .option("--text <text>", "Text payload for type_text or set_value")
    .option("--keys <keys>", "Comma-separated key chord names for press_key (1..8 keys, e.g. Meta,k)")
    .option("--direction <direction>", `Scroll direction: ${DesktopCuaScrollDirectionSchema.options.join("|")}`)
    .option("--amount <n>", "Scroll amount (1..20000)")
    .option("--bounds <x,y,w,h>", "Target window logical rect for move_resize (x,y,width,height)")
    .option("--app <appId>", "Verified application ID for launch_app")
    .option("--focus-policy <policy>", `Window focus policy: ${DesktopCuaFocusPolicySchema.options.join("|")}`)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasAnyPointFlag =
        opts.pointX !== undefined ||
        opts.pointY !== undefined ||
        opts.pointSpace !== undefined ||
        opts.screenshot !== undefined;
      let point: Record<string, unknown> | undefined;
      if (hasAnyPointFlag) {
        if (
          opts.pointX === undefined ||
          opts.pointY === undefined ||
          opts.pointSpace === undefined
        ) {
          throw new Error(
            "Invalid point options: --point-x, --point-y, and --point-space must all be provided together.",
          );
        }
        point = {
          x: parseFiniteNumberOption(opts.pointX, "--point-x"),
          y: parseFiniteNumberOption(opts.pointY, "--point-y"),
          space: String(opts.pointSpace).trim(),
          ...(opts.screenshot !== undefined ? { screenshotId: String(opts.screenshot).trim() } : {}),
        };
      }
      let keys: string[] | undefined;
      if (opts.keys !== undefined) {
        keys = String(opts.keys)
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean);
        if (keys.length === 0) {
          throw new Error("Invalid --keys: provide 1..8 comma-separated key names.");
        }
      }
      const rawPayload: Record<string, unknown> = {
        action: String(opts.action).trim(),
        ...(opts.window !== undefined ? { windowId: String(opts.window).trim() } : {}),
        ...(opts.target !== undefined ? { target: String(opts.target).trim() } : {}),
        ...(opts.snapshot !== undefined ? { snapshotId: String(opts.snapshot).trim() } : {}),
        ...(point !== undefined ? { point } : {}),
        ...(opts.text !== undefined ? { text: String(opts.text) } : {}),
        ...(keys !== undefined ? { keys } : {}),
        ...(opts.direction !== undefined ? { direction: String(opts.direction).trim() } : {}),
        ...(opts.amount !== undefined
          ? { amount: parseBoundedIntOption(opts.amount, "--amount", 1, 20_000) }
          : {}),
        ...(opts.bounds !== undefined ? { bounds: parseDesktopCuaBoundsOption(opts.bounds) } : {}),
        ...(opts.app !== undefined ? { appId: String(opts.app).trim() } : {}),
        ...(opts.focusPolicy !== undefined
          ? { focusPolicy: String(opts.focusPolicy).trim() }
          : {}),
      };
      const parsed = DesktopCuaActionParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer action options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.action === "launch_app" && !parsed.data.appId) {
        throw new Error(
          "Invalid computer action options: --app <appId> is required when --action is 'launch_app'.",
        );
      }
      if (parsed.data.action !== "launch_app" && !parsed.data.windowId) {
        throw new Error(
          `Invalid computer action options: --window <windowId> is required when --action is '${parsed.data.action}'.`,
        );
      }
      if (parsed.data.action === "press_key" && (!parsed.data.keys || parsed.data.keys.length === 0)) {
        throw new Error(
          "Invalid computer action options: --keys <k1,k2> is required when --action is 'press_key'.",
        );
      }
      if (parsed.data.action === "scroll" && !parsed.data.direction) {
        throw new Error(
          "Invalid computer action options: --direction <up|down|left|right> is required when --action is 'scroll'.",
        );
      }
      if (parsed.data.action === "move_resize" && !parsed.data.bounds) {
        throw new Error(
          "Invalid computer action options: --bounds <x,y,w,h> is required when --action is 'move_resize'.",
        );
      }
      if (
        (parsed.data.action === "type_text" || parsed.data.action === "set_value") &&
        parsed.data.text === undefined
      ) {
        throw new Error(
          `Invalid computer action options: --text <text> is required when --action is '${parsed.data.action}'.`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/action`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  return program;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = buildCli();
  cli.parseAsync(process.argv).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    const wantsJson = process.argv.includes("--json");
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: message }));
    } else {
      console.error(message);
    }
    process.exit(1);
  });
}
