#!/usr/bin/env node
import { Command } from "commander";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { apiJson, defaultHubUrl, type CliContext } from "./cli-helpers.js";
import { CLI_VERSION } from "./skills-doc.js";
import { registerBotsCommands } from "./commands/bots.js";
import { registerBrowserCommands } from "./commands/browser.js";
import { registerCompletionCommand } from "./commands/completion.js";
import { registerComputerCommands } from "./commands/computer.js";
import { registerCronOpsCommands } from "./commands/cron-ops.js";
import { registerDevicesCommands } from "./commands/devices.js";
import { registerGitPtyCommands } from "./commands/git-pty.js";
import { registerInboxDecisionCommands } from "./commands/inbox-decisions.js";
import { registerDraftsCommand, registerKnowledgeCommands } from "./commands/knowledge.js";
import { registerExecCommand, registerNodesCommand } from "./commands/nodes.js";
import { registerProjectWorkstreamCommands } from "./commands/projects-workstreams.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSessionCommands } from "./commands/sessions.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerSystemCommands } from "./commands/system.js";

export {
  startHubRuntime,
  startNodeRuntime,
  startAllInOneRuntime,
  type StartHubRuntimeOptions,
  type StartNodeRuntimeOptions,
  type StartAllInOneRuntimeOptions,
} from "./runtime.js";

export function buildCli(): Command {
  const program = new Command();
  program
    .name("nous")
    .description("Nous Multi-Machine Agent OS Control Plane CLI")
    .version(CLI_VERSION)
    .option("--hub <url>", "Hub base URL", defaultHubUrl())
    .option(
      "--token <token>",
      "Hub API Bearer token (defaults to NOUS_API_TOKEN or profile credentials.env)",
    )
    .option("--json", "Output machine-readable JSON", false);

  const ctx: CliContext = {
    program,
    hubApi: (path: string, init?: RequestInit) => {
      const g = program.opts<{ hub: string; token?: string }>();
      return apiJson(g.hub, path, init, g.token);
    },
    json: () => Boolean(program.opts<{ json?: boolean }>().json),
  };

  // Preserve exact command registration order for --help and `nous schema`
  registerSystemCommands(ctx);
  registerRuntimeCommands(ctx);
  registerNodesCommand(ctx);
  registerBotsCommands(ctx);
  registerSessionCommands(ctx);
  registerExecCommand(ctx);
  registerKnowledgeCommands(ctx);
  registerInboxDecisionCommands(ctx);
  registerProjectWorkstreamCommands(ctx);
  registerDraftsCommand(ctx);
  registerCronOpsCommands(ctx);
  registerGitPtyCommands(ctx);
  registerBrowserCommands(ctx);
  registerComputerCommands(ctx);
  registerDevicesCommands(ctx);
  registerStatusCommand(ctx);
  registerCompletionCommand(ctx);

  return program;
}

export function isDirectCliExecution(
  entry: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (!entry) return false;
  try {
    const resolvedEntry = realpathSync(resolve(entry));
    const resolvedSelf = realpathSync(fileURLToPath(moduleUrl));
    return process.platform === "win32"
      ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedEntry === resolvedSelf;
  } catch {
    return moduleUrl === pathToFileURL(resolve(entry)).href;
  }
}

if (isDirectCliExecution()) {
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
