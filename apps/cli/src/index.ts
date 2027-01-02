#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  apiFetchRaw,
  apiJson,
  CliError,
  defaultHubUrl,
  parseBoundedIntOption,
  type CliContext,
  type HubCallOptions,
} from "./cli-helpers.js";
import { CLI_VERSION } from "./skills-doc.js";
import { registerArtifactsCommands } from "./commands/artifacts.js";
import { registerAuthSearchCommands } from "./commands/auth-search.js";
import { registerBotsCommands } from "./commands/bots.js";
import { registerBrowserCommands } from "./commands/browser.js";
import { registerBudgetCommands } from "./commands/budgets.js";
import { registerChannelsCommands } from "./commands/channels.js";
import { registerCompletionCommand } from "./commands/completion.js";
import { registerComputerCommands } from "./commands/computer.js";
import { registerCronOpsCommands } from "./commands/cron-ops.js";
import { registerCuaCommands } from "./commands/cua.js";
import { registerDevicesCommands } from "./commands/devices.js";
import { registerFederationCommands } from "./commands/federation.js";
import { registerGitPtyCommands } from "./commands/git-pty.js";
import { registerInboxDecisionCommands } from "./commands/inbox-decisions.js";
import { registerDraftsCommand, registerKnowledgeCommands } from "./commands/knowledge.js";
import { registerLogsCommand } from "./commands/logs.js";
import { registerMemoryCommands } from "./commands/memory.js";
import { registerMobileCommands } from "./commands/mobile.js";
import { registerExecCommand, registerNodesCommand } from "./commands/nodes.js";
import { registerProjectWorkstreamCommands } from "./commands/projects-workstreams.js";
import { registerPluginCommands } from "./commands/plugins.js";
import { registerRaceCommands } from "./commands/races.js";
import { registerRecipeCommands } from "./commands/recipes.js";
import { registerRoomsCommands } from "./commands/rooms.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSessionCommands } from "./commands/sessions.js";
import { registerSidechatCommands } from "./commands/sidechat.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerSystemCommands } from "./commands/system.js";
import { registerTailWatchCommands } from "./commands/tail-watch.js";

export type {
  StartHubRuntimeOptions,
  StartNodeRuntimeOptions,
  StartAllInOneRuntimeOptions,
} from "./runtime.js";

export async function startHubRuntime(
  opts?: import("./runtime.js").StartHubRuntimeOptions,
) {
  const mod = await import("./runtime.js");
  return mod.startHubRuntime(opts);
}

export async function startNodeRuntime(
  opts?: import("./runtime.js").StartNodeRuntimeOptions,
) {
  const mod = await import("./runtime.js");
  return mod.startNodeRuntime(opts);
}

export async function startAllInOneRuntime(
  opts?: import("./runtime.js").StartAllInOneRuntimeOptions,
) {
  const mod = await import("./runtime.js");
  return mod.startAllInOneRuntime(opts);
}

const COLLIDABLE_ROOT_OPTIONS: ReadonlyArray<{ flag: string; attr: "profile" | "timeoutMs" }> = [
  { flag: "--profile", attr: "profile" },
  { flag: "--timeout-ms", attr: "timeoutMs" },
];

const ROOT_VALUE_OPTIONS = new Set(["--hub", "--profile", "--token", "--timeout-ms"]);

function findDirectSubcommand(parent: Command, token: string): Command | undefined {
  return parent.commands.find((c) => c.name() === token || c.aliases().includes(token));
}

function optionTakesValueOnChain(chain: readonly Command[], token: string): boolean {
  for (let idx = chain.length - 1; idx >= 0; idx--) {
    const cmd = chain[idx]!;
    for (const opt of cmd.options) {
      if (opt.long === token || opt.short === token) {
        return Boolean(opt.required || opt.optional);
      }
    }
  }
  return false;
}

interface MatchedLeafResolution {
  matchedPath: Command[];
  leadingValues: Partial<Record<"profile" | "timeoutMs", string>>;
  leadingIndices: Record<"profile" | "timeoutMs", number[]>;
}

/**
 * Walks argv from `startIdx` down the exact matched subcommand chain (excluding root `program`)
 * while capturing any leading root collidable flags (`--profile`, `--timeout-ms`).
 * Only options actually declared on the matched path (never on sibling subcommands!) are detached.
 */
function resolveMatchedCommandChain(
  program: Command,
  args: readonly string[],
  startIdx: number,
): MatchedLeafResolution {
  const matchedPath: Command[] = [];
  const leadingValues: Partial<Record<"profile" | "timeoutMs", string>> = {};
  const leadingIndices: Record<"profile" | "timeoutMs", number[]> = {
    profile: [],
    timeoutMs: [],
  };

  let currentCmd: Command = program;
  let inRoot = true;

  for (let i = startIdx; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") break;

    if (inRoot) {
      let matchedCollidable = false;
      for (const { flag, attr } of COLLIDABLE_ROOT_OPTIONS) {
        if (tok === flag && i + 1 < args.length) {
          leadingValues[attr] = args[i + 1]!;
          leadingIndices[attr].push(i, i + 1);
          i += 1;
          matchedCollidable = true;
          break;
        }
        if (tok.startsWith(`${flag}=`)) {
          leadingValues[attr] = tok.slice(flag.length + 1);
          leadingIndices[attr].push(i);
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
      const sub = findDirectSubcommand(currentCmd, tok);
      if (!sub) break;
      matchedPath.push(sub);
      currentCmd = sub;
      inRoot = false;
      continue;
    }

    // Inside a matched subcommand: stop walking once we hit a leaf with no subcommands
    if (currentCmd.commands.length === 0) break;

    if (tok.startsWith("-")) {
      if (!tok.includes("=") && optionTakesValueOnChain([program, ...matchedPath], tok)) {
        // Optional-value options only consume the next token if it does not look like a flag
        const nextTok = args[i + 1];
        if (nextTok !== undefined && !nextTok.startsWith("-")) {
          i += 1;
        }
      }
      continue;
    }

    const sub = findDirectSubcommand(currentCmd, tok);
    if (!sub) break;
    matchedPath.push(sub);
    currentCmd = sub;
  }

  return { matchedPath, leadingValues, leadingIndices };
}

function commandPathHasOption(pathCmds: readonly Command[], longFlag: string): boolean {
  return pathCmds.some((cmd) => cmd.options.some((opt) => opt.long === longFlag));
}

function configureCommandTreeForExecution(cmd: Command, wantsJson: boolean): void {
  cmd.exitOverride();
  if (wantsJson) {
    cmd.configureOutput({
      writeErr: () => {},
      outputError: () => {},
    });
  }
  for (const sub of cmd.commands) {
    configureCommandTreeForExecution(sub, wantsJson);
  }
}

export function buildCli(): Command {
  const program = new Command();
  program
    .name("nous")
    .description("Nous Multi-Machine Agent OS Control Plane CLI")
    .version(CLI_VERSION)
    .option(
      "--hub <url>",
      "Hub base URL (defaults to NOUS_HUB_URL, profile hub port, or http://127.0.0.1:8787)",
    )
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
    const { matchedPath, leadingValues, leadingIndices } = resolveMatchedCommandChain(
      program,
      rawArgs,
      startIdx,
    );
    if (matchedPath.length === 0) {
      return origParseAsync(argv, parseOptions);
    }

    const colliding = COLLIDABLE_ROOT_OPTIONS.filter(({ flag }) =>
      commandPathHasOption(matchedPath, flag),
    );
    if (colliding.length === 0) {
      return origParseAsync(argv, parseOptions);
    }

    // Preserve any leading root `--profile` / `--timeout-ms` passed before the subcommand while
    // detaching ONLY colliding root options for the exact matched command path.
    const removeIndices = new Set<number>();
    const rootOptions = program.options as unknown as Array<{ long?: string }>;
    const removed: Array<{ idx: number; opt: { long?: string } }> = [];
    for (const { flag, attr } of colliding) {
      const idx = rootOptions.findIndex((o) => o.long === flag);
      if (idx >= 0) {
        removed.push({ idx, opt: rootOptions.splice(idx, 1)[0]! });
      }
      for (const rmIdx of leadingIndices[attr]) {
        removeIndices.add(rmIdx);
      }
      if (leadingValues[attr] !== undefined) {
        program.setOptionValueWithSource(attr, leadingValues[attr], "cli");
      }
    }
    const cleanedArgs =
      removeIndices.size === 0
        ? [...rawArgs]
        : rawArgs.filter((_, idx) => !removeIndices.has(idx));

    try {
      return await origParseAsync(cleanedArgs, parseOptions);
    } finally {
      for (let i = removed.length - 1; i >= 0; i--) {
        const entry = removed[i]!;
        rootOptions.splice(entry.idx, 0, entry.opt);
      }
    }
  };

  const resolveHubUrl = (explicitProfile?: string): string => {
    const g = program.opts<{ hub?: string; profile?: string }>();
    return g.hub?.trim() || defaultHubUrl(explicitProfile ?? g.profile);
  };

  const resolveTimeoutMs = (): number => {
    const g = program.opts<{ timeoutMs?: string }>();
    return g.timeoutMs !== undefined
      ? parseBoundedIntOption(g.timeoutMs, "--timeout-ms", 100, 600_000)
      : 30_000;
  };

  const ctx: CliContext = {
    program,
    resolveHubUrl,
    resolveTimeoutMs,
    hubApi: (path: string, init?: RequestInit, opts?: HubCallOptions) => {
      const g = program.opts<{
        hub?: string;
        profile?: string;
        token?: string;
        timeoutMs?: string;
      }>();
      const effectiveProfile = opts?.profile ?? g.profile;
      const hubUrl = resolveHubUrl(effectiveProfile);
      const timeoutMs = opts?.timeoutMs ?? resolveTimeoutMs();
      return apiJson(hubUrl, path, init, g.token, {
        profile: effectiveProfile,
        timeoutMs,
      });
    },
    hubFetchRaw: (path: string, init?: RequestInit, opts?: HubCallOptions) => {
      const g = program.opts<{
        hub?: string;
        profile?: string;
        token?: string;
        timeoutMs?: string;
      }>();
      const effectiveProfile = opts?.profile ?? g.profile;
      const hubUrl = resolveHubUrl(effectiveProfile);
      const timeoutMs = opts?.timeoutMs ?? resolveTimeoutMs();
      return apiFetchRaw(hubUrl, path, init, g.token, {
        profile: effectiveProfile,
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
  registerRoomsCommands(ctx);
  registerSidechatCommands(ctx);
  registerExecCommand(ctx);
  registerAuthSearchCommands(ctx);
  registerKnowledgeCommands(ctx);
  registerMemoryCommands(ctx);
  registerArtifactsCommands(ctx);
  registerInboxDecisionCommands(ctx);
  registerProjectWorkstreamCommands(ctx);
  registerRecipeCommands(ctx);
  registerPluginCommands(ctx);
  registerDraftsCommand(ctx);
  registerCronOpsCommands(ctx);
  registerBudgetCommands(ctx);
  registerGitPtyCommands(ctx);
  registerBrowserCommands(ctx);
  registerComputerCommands(ctx);
  registerMobileCommands(ctx);
  registerCuaCommands(ctx);
  registerChannelsCommands(ctx);
  registerDevicesCommands(ctx);
  registerFederationCommands(ctx);
  registerLogsCommand(ctx);
  registerTailWatchCommands(ctx);
  registerStatusCommand(ctx);
  registerCompletionCommand(ctx);

  return program;
}

export async function executeCliProcess(
  argv: readonly string[] = process.argv,
  io: {
    writeErr?: (line: string) => void;
    exit?: (code: number) => void;
  } = {},
): Promise<number> {
  const wantsJson = argv.includes("--json");
  const cli = buildCli();
  configureCommandTreeForExecution(cli, wantsJson);
  const writeErr = io.writeErr ?? ((line: string) => console.error(line));

  try {
    await cli.parseAsync(argv);
    const code = typeof process.exitCode === "number" ? process.exitCode : 0;
    return code;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.exitCode === 0 ||
        err.code === "commander.helpDisplayed" ||
        err.code === "commander.version"
      ) {
        io.exit?.(0);
        return 0;
      }
      const cleanMessage = err.message.replace(/^error:\s*/i, "").trim();
      if (wantsJson) {
        writeErr(
          JSON.stringify({
            ok: false,
            errorCode: "CLI_USAGE_ERROR",
            error: cleanMessage,
          }),
        );
      }
      // In non-JSON mode, Commander already wrote the formatted usage error via writeErr.
      io.exit?.(2);
      return 2;
    }

    if (err instanceof CliError) {
      if (wantsJson) {
        writeErr(
          JSON.stringify({
            ok: false,
            errorCode: err.code,
            error: err.message,
            ...(err.status !== undefined ? { status: err.status } : {}),
            ...(err.hubUrl ? { hubUrl: err.hubUrl } : {}),
            ...(err.hint ? { hint: err.hint } : {}),
          }),
        );
      } else {
        writeErr(err.message);
        if (err.hint) {
          writeErr(`Hint: ${err.hint}`);
        }
      }
      io.exit?.(err.exitCode);
      return err.exitCode;
    }

    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      writeErr(
        JSON.stringify({
          ok: false,
          errorCode: "CLI_ERROR",
          error: message,
        }),
      );
    } else {
      writeErr(message);
    }
    io.exit?.(1);
    return 1;
  }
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
  void executeCliProcess(process.argv, {
    exit: (code) => process.exit(code),
  });
}
