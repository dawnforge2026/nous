#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "@nous/node-agent";
import { BrowserBridge, runDoctor, syncManifestDependencies } from "@nous/node-runtimes";
import { RpcMethodSchemas } from "@nous/protocol";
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
  dbPath?: string;
  webDistDir?: string;
  apiToken?: string;
  hmacSecret?: string;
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
  const envSandboxRaw = process.env.NOUS_DEFAULT_USE_SANDBOX?.trim().toLowerCase();
  const hasEnvSandbox =
    envSandboxRaw === "1" ||
    envSandboxRaw === "true" ||
    envSandboxRaw === "yes" ||
    envSandboxRaw === "on" ||
    envSandboxRaw === "0" ||
    envSandboxRaw === "false" ||
    envSandboxRaw === "no" ||
    envSandboxRaw === "off";

  const hub = new HubServer({
    host: opts.host ?? profileCfg?.hub.host ?? "127.0.0.1",
    port: opts.port ?? profileCfg?.hub.port ?? 8787,
    publicBaseUrl: opts.publicBaseUrl ?? profileCfg?.hub.publicBaseUrl,
    defaultUseSandbox: opts.defaultUseSandbox ?? (hasEnvSandbox ? undefined : profileCfg?.hub.defaultUseSandbox),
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
}

export async function startNodeRuntime(opts: StartNodeRuntimeOptions = {}) {
  const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
  const credentials = profileCfg ? loadCredentialsEnvFile(profileCfg.paths.credentialsFile) : {};
  const defaultDataDir = join(homedir(), ".nous");
  const providers = resolveNodeProviders(profileCfg, {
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
    browserBridge: new BrowserBridge({
      profilesDir: profileCfg?.paths.browserProfilesDir ?? join(defaultDataDir, "browser-profiles"),
    }),
  });
  await agent.start();
  return {
    agent,
    nodeId,
    profile: profileCfg?.profile ?? "default",
    providers: agent.listProviders(),
  };
}

export interface StartAllInOneRuntimeOptions extends StartHubRuntimeOptions {
  nodeId?: string;
  enrollToken?: string;
  customProviders?: AcpServerLaunchConfig[];
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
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
    });
    return {
      ...hubStarted,
      agent: nodeStarted.agent,
      nodeId: nodeStarted.nodeId,
      providers: nodeStarted.providers,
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
      if (opts.sync) {
        const syncReport = await syncManifestDependencies({
          manifestPath: opts.manifest,
          dryRun: Boolean(opts.dryRun),
          installNpmPackages: Boolean(opts.installNpm),
          installBinDir: opts.binDir ? resolve(opts.binDir) : undefined,
        });
        printOut(syncReport, globalOpts.json);
        if (!syncReport.allSynced || !syncReport.doctor.healthy) process.exitCode = 1;
        return;
      }
      const report = await runDoctor({ manifestPath: opts.manifest });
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

  const botsCmd = program.command("bots").description("Manage bots");
  const splitCsv = (val?: string) =>
    val !== undefined
      ? val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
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
    .option("--skills <csv>", "Comma-separated enabled skill names")
    .option("--skill-packs <csv>", "Comma-separated enabled skill pack names")
    .option("--effort <effort>", "low|medium|high|xhigh", "medium")
    .option("--policy <level>", "L0|L1|L2", "L1")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const res = await hubApi("/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          name: opts.name,
          slug: opts.slug,
          defaultNodeId: opts.node,
          defaultProvider: opts.provider,
          defaultModel: opts.model,
          defaultEffort: opts.effort,
          permissionPolicy: opts.policy,
          ...(opts.acpPolicy ? { acpPermissionPolicy: opts.acpPolicy } : {}),
          homeDir: normalizeRemotePathInput(opts.home),
          enabledSkills: splitCsv(opts.skills),
          skillPacks: splitCsv(opts.skillPacks),
        }),
      });
      printOut(res, g.json);
    });
  botsCmd
    .command("update <idOrName>")
    .description("Update an existing Bot's model, node, policies, skills, or homeDir without DB edits")
    .option("--name <name>")
    .option("--slug <slug>")
    .option("--node <nodeId>")
    .option("--provider <provider>")
    .option("--model <model>")
    .option("--effort <effort>", "low|medium|high|xhigh")
    .option("--policy <level>", "L0|L1|L2")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass|clear")
    .option("--home <dir>")
    .option("--skills <csv>", "Comma-separated enabled skill names (empty string clears)")
    .option("--skill-packs <csv>", "Comma-separated enabled skill pack names (empty string clears)")
    .option("--max-delegation-depth <n>")
    .option("--token-budget <n>")
    .action(async (idOrName: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.name !== undefined) patch.name = opts.name;
      if (opts.slug !== undefined) patch.slug = opts.slug;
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
      if (opts.maxDelegationDepth !== undefined) {
        patch.maxDelegationDepth = Number(opts.maxDelegationDepth);
      }
      if (opts.tokenBudget !== undefined) {
        patch.tokenBudgetPerRoot = Number(opts.tokenBudget);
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
          }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("update")
    .description("Update metadata (title, archive, pin) on an existing session")
    .requiredOption("--session <sessionId>")
    .option("--title <title>", "New human-readable title (empty string clears)")
    .option("--archive", "Mark session as archived")
    .option("--unarchive", "Restore session from archive")
    .option("--pin", "Pin session to top")
    .option("--unpin", "Unpin session")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title === "" ? null : opts.title;
      if (opts.archive) patch.archived = true;
      if (opts.unarchive) patch.archived = false;
      if (opts.pin) patch.pinned = true;
      if (opts.unpin) patch.pinned = false;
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
    .option("--tail <n>", "Return the latest N events in chronological order")
    .option("--include-superseded", "Include post-rollback superseded events")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.tail !== undefined) qs.set("tail", String(opts.tail));
      if (opts.afterSeq !== undefined) qs.set("afterSeq", String(opts.afterSeq));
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
    .action(async (query: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/search?q=${encodeURIComponent(query)}`), g.json);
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

  program
    .command("inbox")
    .description("View unified Needs You inbox (L2 approvals, knowledge drafts, offline nodes, failed jobs)")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/inbox"), g.json);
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
            source: "cli",
          }),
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
    .option("--remove-invariants <ids...>", "Optional old invariant IDs to prune when promoting an invariant")
    .action(async (draftId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
          method: "POST",
          body: JSON.stringify({ approve: true, removeInvariantIds: opts.removeInvariants }),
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

  const cronCmd = program.command("cron").description("Manage Hub scheduled cron jobs");
  cronCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/cron"), g.json);
  });
  cronCmd
    .command("add")
    .requiredOption("--name <name>")
    .requiredOption("--expr <cronExpr>", "5-field cron expression (UTC unless --timezone is specified)")
    .requiredOption("--kind <kind>", "turn|compaction|webhook_ping")
    .option("--timezone <iana>", "Optional IANA timezone (e.g. Asia/Shanghai, America/Los_Angeles)")
    .option("--bot <botId>")
    .option("--cwd <dir>")
    .option("--prompt <text>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/cron", {
          method: "POST",
          body: JSON.stringify({
            name: opts.name,
            cronExpr: opts.expr,
            ...(opts.timezone ? { timezone: opts.timezone } : {}),
            kind: opts.kind,
            botId: opts.bot,
            cwd: opts.cwd ? normalizeRemotePathInput(opts.cwd) : undefined,
            prompt: opts.prompt,
          }),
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
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = opts.force ? "?force=1" : "";
      printOut(await hubApi(`/api/v1/updates/latest${qs}`), g.json);
    });

  // ---------- Observatory, Time Machine, Persistent PTY & Remote Browser Commands ----------

  const obsCmd = program.command("observatory").description("Read direct Hub SQLite telemetry and compact cold data");
  obsCmd.command("status").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/observatory"), g.json);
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
    .requiredOption("--session <sessionId>")
    .option("--worktree <dir>")
    .requiredOption("--turn <n>", "Target turn index to roll back to (0 = HEAD baseline)")
    .option("--ref <refName>", "Hidden Git Ref name (defaults to HEAD when --turn 0)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/rollback`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.worktree ? { worktreePath: normalizeRemotePathInput(opts.worktree) } : {}),
            targetTurnIndex: Number(opts.turn),
            ...(opts.ref ? { refName: opts.ref } : {}),
          }),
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
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({ worktreePath: normalizeRemotePathInput(opts.worktree) }).toString();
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

  const browserCmd = program.command("browser").description("Drive remote agent-browser tab leases, actions, and SSO probes");
  browserCmd
    .command("lease")
    .requiredOption("--node <nodeId>")
    .requiredOption("--profile <profileId>")
    .requiredOption("--session <sessionId>")
    .option("--url <url>", "Initial URL to open")
    .option("--allowed-domains <domains...>", "Optional domain allowlist")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/lease`, {
          method: "POST",
          body: JSON.stringify({
            profileId: opts.profile,
            sessionId: opts.session,
            initialUrl: opts.url,
            allowedDomains: opts.allowedDomains ?? [],
          }),
        }),
        g.json,
      );
    });
  browserCmd
    .command("action")
    .requiredOption("--node <nodeId>")
    .requiredOption("--lease <leaseId>")
    .requiredOption("--action <action>", "open|snapshot|click|fill|get_text|errors|insert_text")
    .option("--target <target>", "URL, @ref, or CSS selector")
    .option("--value <value>", "Text value for fill or insert_text")
    .option("--delta", "Return delta snapshot diff", false)
    .option("--no-observe", "Disable --observe error collection")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/action`, {
          method: "POST",
          body: JSON.stringify({
            leaseId: opts.lease,
            action: opts.action,
            target: opts.target,
            value: opts.value,
            delta: Boolean(opts.delta),
            observe: opts.observe,
          }),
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
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/sso-probe`, {
          method: "POST",
          body: JSON.stringify({
            profileId: opts.profile,
            checkUrl: opts.url,
            loginUrlPattern: opts.loginPattern,
          }),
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
