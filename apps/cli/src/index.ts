#!/usr/bin/env node
import { Command } from "commander";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  apiJson,
  defaultHubUrl,
  parseBoundedIntOption,
  type CliContext,
} from "./cli-helpers.js";
import { CLI_VERSION } from "./skills-doc.js";
import { registerArtifactsCommands } from "./commands/artifacts.js";
import { registerAuthSearchCommands } from "./commands/auth-search.js";
import { registerBotsCommands } from "./commands/bots.js";
import { registerBrowserCommands } from "./commands/browser.js";
import { registerBudgetCommands } from "./commands/budgets.js";
import { registerCompletionCommand } from "./commands/completion.js";
import { registerComputerCommands } from "./commands/computer.js";
import { registerCronOpsCommands } from "./commands/cron-ops.js";
import { registerDevicesCommands } from "./commands/devices.js";
import { registerFederationCommands } from "./commands/federation.js";
import { registerGitPtyCommands } from "./commands/git-pty.js";
import { registerInboxDecisionCommands } from "./commands/inbox-decisions.js";
import { registerDraftsCommand, registerKnowledgeCommands } from "./commands/knowledge.js";
import { registerLogsCommand } from "./commands/logs.js";
import { registerMemoryCommands } from "./commands/memory.js";
import { registerExecCommand, registerNodesCommand } from "./commands/nodes.js";
import { registerProjectWorkstreamCommands } from "./commands/projects-workstreams.js";
import { registerRaceCommands } from "./commands/races.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSessionCommands } from "./commands/sessions.js";
import { registerSidechatCommands } from "./commands/sidechat.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerSystemCommands } from "./commands/system.js";
import { registerTailWatchCommands } from "./commands/tail-watch.js";

export {
  startHubRuntime,
  startNodeRuntime,
  startAllInOneRuntime,
  type StartHubRuntimeOptions,
  type StartNodeRuntimeOptions,
  type StartAllInOneRuntimeOptions,
} from "./runtime.js";

const COLLIDABLE_ROOT_OPTIONS: ReadonlyArray<{ flag: string; attr: "profile" | "timeoutMs" }> = [
  { flag: "--profile", attr: "profile" },
  { flag: "--timeout-ms", attr: "timeoutMs" },
];

const ROOT_VALUE_OPTIONS = new Set(["--hub", "--profile", "--token", "--timeout-ms"]);

function commandSubtreeHasOption(cmd: Command, longFlag: string): boolean {
  if (cmd.options.some((opt) => opt.long === longFlag)) {
    return true;
  }
  return cmd.commands.some((sub) => commandSubtreeHasOption(sub, longFlag));
}

function extractLeadingRootCollidableOptions(
  args: readonly string[],
  startIdx: number,
): {
  firstCommand?: string;
  leadingValues: Partial<Record<"profile" | "timeoutMs", string>>;
  cleanedArgs: string[];
} {
  const leadingValues: Partial<Record<"profile" | "timeoutMs", string>> = {};
  let firstCommand: string | undefined;
  const removeIndices = new Set<number>();

  for (let i = startIdx; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") break;
    let matchedCollidable = false;
    for (const { flag, attr } of COLLIDABLE_ROOT_OPTIONS) {
      if (tok === flag && i + 1 < args.length) {
        leadingValues[attr] = args[i + 1]!;
        removeIndices.add(i);
        removeIndices.add(i + 1);
        i += 1;
        matchedCollidable = true;
        break;
      }
      if (tok.startsWith(`${flag}=`)) {
        leadingValues[attr] = tok.slice(flag.length + 1);
        removeIndices.add(i);
        matchedCollidable = true;
        break;
      }
    }
    if (matchedCollidable) continue;
    if (ROOT_VALUE_OPTIONS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    firstCommand = tok;
    break;
  }

  return {
    firstCommand,
    leadingValues,
    cleanedArgs:
      removeIndices.size === 0
        ? [...args]
        : args.filter((_, idx) => !removeIndices.has(idx)),
  };
}

export function buildCli(): Command {
  const program = new Command();
  program
    .name("nous")
    .description("Nous Multi-Machine Agent OS Control Plane CLI")
    .version(CLI_VERSION)
    .option("--hub <url>", "Hub base URL (defaults to NOUS_HUB_URL, profile hub port, or http://127.0.0.1:8787)")
    .option(
      "--profile <name>",
      "Isolated Nous profile name (aligns default Hub URL port & credentials.env token)",
    )
    .option(
      "--token <token>",
      "Hub API Bearer token (defaults to NOUS_API_TOKEN or profile credentials.env)",
    )
    .option("--timeout-ms <ms>", "HTTP request timeout in milliseconds for Hub API calls", "30000")
    .option("--json", "Output machine-readable JSON", false);

  const origParseAsync = program.parseAsync.bind(program);
  program.parseAsync = async function (
    argv?: readonly string[],
    parseOptions?: Parameters<Command["parseAsync"]>[1],
  ): Promise<Command> {
    const rawArgs = argv ?? process.argv;
    const startIdx = parseOptions?.from === "user" ? 0 : 2;
    const { firstCommand, leadingValues, cleanedArgs } = extractLeadingRootCollidableOptions(
      rawArgs,
      startIdx,
    );
    const targetCmd = firstCommand
      ? program.commands.find(
          (c) => c.name() === firstCommand || c.aliases().includes(firstCommand),
        )
      : undefined;
    if (!targetCmd) {
      return origParseAsync(argv, parseOptions);
    }

    const colliding = COLLIDABLE_ROOT_OPTIONS.filter(({ flag }) =>
      commandSubtreeHasOption(targetCmd, flag),
    );
    if (colliding.length === 0) {
      return origParseAsync(argv, parseOptions);
    }

    // Preserve any leading root `--profile` / `--timeout-ms` passed before the subcommand while
    // detaching colliding root options during parse so subcommands parse their own flags cleanly.
    const rootOptions = program.options as unknown as Array<{ long?: string }>;
    const removed: Array<{ idx: number; opt: { long?: string } }> = [];
    for (const { flag } of colliding) {
      const idx = rootOptions.findIndex((o) => o.long === flag);
      if (idx >= 0) {
        removed.push({ idx, opt: rootOptions.splice(idx, 1)[0]! });
      }
    }
    for (const { attr } of COLLIDABLE_ROOT_OPTIONS) {
      if (leadingValues[attr] !== undefined) {
        program.setOptionValueWithSource(attr, leadingValues[attr], "cli");
      }
    }
    try {
      return await origParseAsync(cleanedArgs, parseOptions);
    } finally {
      for (let i = removed.length - 1; i >= 0; i--) {
        const entry = removed[i]!;
        rootOptions.splice(entry.idx, 0, entry.opt);
      }
    }
  };

  const ctx: CliContext = {
    program,
    hubApi: (path: string, init?: RequestInit) => {
      const g = program.opts<{
        hub?: string;
        profile?: string;
        token?: string;
        timeoutMs?: string;
      }>();
      const hubUrl = g.hub?.trim() || defaultHubUrl(g.profile);
      const timeoutMs =
        g.timeoutMs !== undefined
          ? parseBoundedIntOption(g.timeoutMs, "--timeout-ms", 100, 600_000)
          : 30_000;
      return apiJson(hubUrl, path, init, g.token, {
        profile: g.profile,
        timeoutMs,
      });
    },
    json: () => Boolean(program.opts<{ json?: boolean }>().json),
  };

  // Preserve exact command registration order for --help and `nous schema`
  registerSystemCommands(ctx);
  registerRuntimeCommands(ctx);
  registerNodesCommand(ctx);
  registerBotsCommands(ctx);
  registerSessionCommands(ctx);
  registerRaceCommands(ctx);
  registerSidechatCommands(ctx);
  registerExecCommand(ctx);
  registerAuthSearchCommands(ctx);
  registerKnowledgeCommands(ctx);
  registerMemoryCommands(ctx);
  registerArtifactsCommands(ctx);
  registerInboxDecisionCommands(ctx);
  registerProjectWorkstreamCommands(ctx);
  registerDraftsCommand(ctx);
  registerCronOpsCommands(ctx);
  registerBudgetCommands(ctx);
  registerGitPtyCommands(ctx);
  registerBrowserCommands(ctx);
  registerComputerCommands(ctx);
  registerDevicesCommands(ctx);
  registerFederationCommands(ctx);
  registerLogsCommand(ctx);
  registerTailWatchCommands(ctx);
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
