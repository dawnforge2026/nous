#!/usr/bin/env node
import { Command } from "commander";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "@nous/node-agent";
import { runDoctor } from "@nous/node-runtimes";
import { RpcMethodSchemas } from "@nous/protocol";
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
    .description("Check local node dependencies against binary-manifest.json")
    .option("--manifest <path>", "Path to binary-manifest.json", resolve("binary-manifest.json"))
    .action(async (opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      const report = await runDoctor({ manifestPath: opts.manifest });
      printOut(report, globalOpts.json);
      if (!report.healthy) process.exitCode = 1;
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
    .option("--host <host>", "Bind host", "127.0.0.1")
    .option("--port <port>", "Bind port", "8787")
    .option("--db <path>", "SQLite WAL database path", join(homedir(), ".nous", "hub.sqlite"))
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const hub = new HubServer({
        host: opts.host,
        port: Number(opts.port),
        dbPath: resolve(opts.db),
        webDistDir: opts.webDist ? resolve(opts.webDist) : undefined,
      });
      const info = await hub.start();
      console.log(JSON.stringify({ status: "hub_started", ...info }));
      const shutdown = () => {
        void hub.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  program
    .command("all-in-one")
    .description("Start Hub + local Node Agent together (single-machine mode)")
    .option("--host <host>", "Bind host", "127.0.0.1")
    .option("--port <port>", "Bind port", "8787")
    .option("--node-id <id>", "Local node id", "node-local")
    .option("--db <path>", "SQLite WAL database path", join(homedir(), ".nous", "hub.sqlite"))
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const dataDir = join(homedir(), ".nous");
      const hub = new HubServer({
        host: opts.host,
        port: Number(opts.port),
        dbPath: resolve(opts.db),
        webDistDir: opts.webDist ? resolve(opts.webDist) : undefined,
      });
      const info = await hub.start();
      const agent = new NodeAgent({
        nodeId: opts.nodeId,
        hubWsUrl: info.wsNodeUrl,
        keyDir: join(dataDir, "keys"),
      });
      await agent.start();
      console.log(JSON.stringify({ status: "all_in_one_started", ...info, nodeId: opts.nodeId }));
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
