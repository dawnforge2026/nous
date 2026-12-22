#!/usr/bin/env node
import { Command } from "commander";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "@nous/node-agent";
import { BrowserBridge, runDoctor, syncManifestDependencies } from "@nous/node-runtimes";
import { RpcMethodSchemas } from "@nous/protocol";
import {
  defaultProfilesBaseDir,
  initProfile,
  loadProfile,
  renderDeploymentArtifact,
  validateProfilesIsolation,
  type DeployRole,
  type DeployTargetOs,
} from "./profiles.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "./skills-doc.js";

function defaultHubUrl(): string {
  return process.env.NOUS_HUB_URL ?? "http://127.0.0.1:8787";
}

async function apiJson(
  hubUrl: string,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const res = await fetch(`${hubUrl.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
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
    .option("--json", "Output machine-readable JSON", false);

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
    .action((opts) => {
      const g = program.opts<{ json: boolean }>();
      const cfg = loadProfile(opts.profile, opts.profilesRoot);
      const artifact = renderDeploymentArtifact({
        profile: cfg,
        os: opts.os as DeployTargetOs,
        role: opts.role as DeployRole,
      });
      printOut(g.json ? artifact : artifact.content, g.json);
    });

  const skillsCmd = program.command("skills").description("Version-bound agent skill introspection");
  skillsCmd
    .command("get")
    .description("Print the CLI skill manual matching this binary version")
    .action(() => {
      const globalOpts = program.opts<{ json: boolean }>();
      printOut(
        globalOpts.json ? { version: CLI_VERSION, markdown: CLI_SKILLS_MANUAL } : CLI_SKILLS_MANUAL,
        globalOpts.json,
      );
    });

  program
    .command("schema")
    .description("Print supported RPC methods and version metadata")
    .action(() => {
      printOut(
        {
          version: CLI_VERSION,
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
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
      const hub = new HubServer({
        host: opts.host ?? profileCfg?.hub.host ?? "127.0.0.1",
        port: Number(opts.port ?? profileCfg?.hub.port ?? 8787),
        dbPath: resolve(opts.db ?? profileCfg?.paths.dbPath ?? join(homedir(), ".nous", "hub.sqlite")),
        artifactDir: profileCfg?.paths.artifactDir,
        knowledgeDir: profileCfg?.paths.knowledgeDir,
        nonOwnerMode: profileCfg?.channels.nonOwnerMode,
        webDistDir: opts.webDist
          ? resolve(opts.webDist)
          : profileCfg?.hub.webDistDir
            ? resolve(profileCfg.hub.webDistDir)
            : undefined,
      });
      const info = await hub.start();
      console.log(JSON.stringify({ status: "hub_started", profile: profileCfg?.profile ?? "default", ...info }));
      const shutdown = () => {
        void hub.stop().finally(() => process.exit(0));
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
    .action(async (opts) => {
      const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
      const defaultDataDir = join(homedir(), ".nous");
      const agent = new NodeAgent({
        nodeId: opts.nodeId ?? profileCfg?.node.nodeId ?? "node-local",
        name: profileCfg?.node.name,
        hubWsUrl: opts.hubWs ?? profileCfg?.node.hubWsUrl ?? "ws://127.0.0.1:8787/ws/node",
        keyDir: profileCfg?.paths.keysDir ?? join(defaultDataDir, "keys"),
        allowedRoots: profileCfg?.node.allowedRoots,
        browserBridge: new BrowserBridge({
          profilesDir: profileCfg?.paths.browserProfilesDir ?? join(defaultDataDir, "browser-profiles"),
        }),
      });
      await agent.start();
      console.log(
        JSON.stringify({
          status: "node_started",
          profile: profileCfg?.profile ?? "default",
          nodeId: opts.nodeId ?? profileCfg?.node.nodeId ?? "node-local",
        }),
      );
      const shutdown = () => {
        void agent.stop().finally(() => process.exit(0));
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
    .option("--node-id <id>", "Local node id")
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
      const dataDir = profileCfg?.paths.rootDir ?? join(homedir(), ".nous");
      const hub = new HubServer({
        host: opts.host ?? profileCfg?.hub.host ?? "127.0.0.1",
        port: Number(opts.port ?? profileCfg?.hub.port ?? 8787),
        dbPath: resolve(opts.db ?? profileCfg?.paths.dbPath ?? join(dataDir, "hub.sqlite")),
        artifactDir: profileCfg?.paths.artifactDir,
        knowledgeDir: profileCfg?.paths.knowledgeDir,
        nonOwnerMode: profileCfg?.channels.nonOwnerMode,
        webDistDir: opts.webDist
          ? resolve(opts.webDist)
          : profileCfg?.hub.webDistDir
            ? resolve(profileCfg.hub.webDistDir)
            : undefined,
      });
      const info = await hub.start();
      const nodeId = opts.nodeId ?? profileCfg?.node.nodeId ?? "node-local";
      const agent = new NodeAgent({
        nodeId,
        name: profileCfg?.node.name,
        hubWsUrl: info.wsNodeUrl,
        keyDir: profileCfg?.paths.keysDir ?? join(dataDir, "keys"),
        allowedRoots: profileCfg?.node.allowedRoots,
        browserBridge: new BrowserBridge({
          profilesDir: profileCfg?.paths.browserProfilesDir ?? join(dataDir, "browser-profiles"),
        }),
      });
      await agent.start();
      console.log(
        JSON.stringify({
          status: "all_in_one_started",
          profile: profileCfg?.profile ?? "default",
          ...info,
          nodeId,
        }),
      );
      const shutdown = () => {
        void agent.stop().then(() => hub.stop()).finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  const nodesCmd = program.command("nodes").description("Inspect registered execution nodes");
  nodesCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, "/api/v1/nodes"), g.json);
  });

  const botsCmd = program.command("bots").description("Manage bots");
  botsCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, "/api/v1/bots"), g.json);
  });
  botsCmd
    .command("create")
    .requiredOption("--name <name>")
    .requiredOption("--node <nodeId>")
    .requiredOption("--provider <provider>")
    .requiredOption("--model <model>")
    .requiredOption("--home <dir>")
    .option("--effort <effort>", "low|medium|high|xhigh", "medium")
    .option("--policy <level>", "L0|L1|L2", "L1")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const res = await apiJson(g.hub, "/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          name: opts.name,
          defaultNodeId: opts.node,
          defaultProvider: opts.provider,
          defaultModel: opts.model,
          defaultEffort: opts.effort,
          permissionPolicy: opts.policy,
          homeDir: resolve(opts.home),
        }),
      });
      printOut(res, g.json);
    });

  const sessCmd = program.command("session").description("Manage sessions and turns");
  sessCmd
    .command("create")
    .requiredOption("--bot <botId>")
    .option("--node <nodeId>")
    .option("--entity <key>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await apiJson(g.hub, "/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({ botId: opts.bot, nodeId: opts.node, entityKey: opts.entity }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("send")
    .requiredOption("--session <sessionId>")
    .requiredOption("--cwd <dir>")
    .requiredOption("--prompt <text>")
    .option("--request-id <id>", "Idempotency key")
    .option("--no-sandbox", "Disable OS sandbox for this turn")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await apiJson(g.hub, `/api/v1/sessions/${opts.session}/turns`, {
          method: "POST",
          headers: opts.requestId ? { "idempotency-key": opts.requestId, "x-caller-id": "cli" } : { "x-caller-id": "cli" },
          body: JSON.stringify({
            userPrompt: opts.prompt,
            cwd: resolve(opts.cwd),
            useSandbox: opts.sandbox,
          }),
        }),
        g.json,
      );
    });

  sessCmd
    .command("events")
    .requiredOption("--session <sessionId>")
    .option("--limit <n>", "Max events", "100")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await apiJson(g.hub, `/api/v1/sessions/${opts.session}/events?limit=${opts.limit}`), g.json);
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
        await apiJson(g.hub, `/api/v1/sessions/${opts.session}/switch-model`, {
          method: "POST",
          body: JSON.stringify({ provider: opts.provider, model: opts.model, effort: opts.effort }),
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
        await apiJson(g.hub, `/api/v1/sessions/${opts.session}/cancel`, {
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
        await apiJson(g.hub, `/api/v1/approvals/${opts.approval}/resolve`, {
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
    .option("--no-sandbox", "Disable OS sandbox")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await apiJson(g.hub, `/api/v1/nodes/${opts.node}/exec`, {
          method: "POST",
          body: JSON.stringify({
            command: opts.cmd,
            args: opts.args ?? [],
            cwd: resolve(opts.cwd),
            useSandbox: opts.sandbox,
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
      printOut(await apiJson(g.hub, `/api/v1/search?q=${encodeURIComponent(query)}`), g.json);
    });

  const knowledgeCmd = program.command("knowledge").description("Inspect four-layer knowledge repository");
  knowledgeCmd.command("context").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, "/api/v1/knowledge/context"), g.json);
  });
  knowledgeCmd.command("skill <name>").action(async (name: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, `/api/v1/knowledge/skills/${encodeURIComponent(name)}`), g.json);
  });

  const draftsCmd = program.command("drafts").description("Review and promote self-distilled knowledge drafts");
  draftsCmd
    .command("list")
    .option("--status <status>", "Filter by proposed|approved|rejected|applied")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      printOut(await apiJson(g.hub, `/api/v1/drafts${qs}`), g.json);
    });
  draftsCmd
    .command("approve <draftId>")
    .option("--remove-invariants <ids...>", "Optional old invariant IDs to prune when promoting an invariant")
    .action(async (draftId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await apiJson(g.hub, `/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
          method: "POST",
          body: JSON.stringify({ approve: true, removeInvariantIds: opts.removeInvariants }),
        }),
        g.json,
      );
    });
  draftsCmd.command("reject <draftId>").action(async (draftId: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(
      await apiJson(g.hub, `/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
        method: "POST",
        body: JSON.stringify({ approve: false }),
      }),
      g.json,
    );
  });

  const cronCmd = program.command("cron").description("Manage Hub scheduled cron jobs");
  cronCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, "/api/v1/cron"), g.json);
  });
  cronCmd
    .command("add")
    .requiredOption("--name <name>")
    .requiredOption("--expr <cronExpr>", "5-field UTC cron expression")
    .requiredOption("--kind <kind>", "turn|compaction|webhook_ping")
    .option("--bot <botId>")
    .option("--cwd <dir>")
    .option("--prompt <text>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await apiJson(g.hub, "/api/v1/cron", {
          method: "POST",
          body: JSON.stringify({
            name: opts.name,
            cronExpr: opts.expr,
            kind: opts.kind,
            botId: opts.bot,
            cwd: opts.cwd ? resolve(opts.cwd) : undefined,
            prompt: opts.prompt,
          }),
        }),
        g.json,
      );
    });
  cronCmd.command("tick").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, "/api/v1/cron/tick", { method: "POST" }), g.json);
  });
  cronCmd.command("delete <id>").action(async (id: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await apiJson(g.hub, `/api/v1/cron/${encodeURIComponent(id)}`, { method: "DELETE" }), g.json);
  });

  return program;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildCli().parseAsync(process.argv).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
