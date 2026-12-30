import { Command } from "commander";
import {
  CliError,
  parseBoundedIntOption,
  printOut,
  resolveOnlineNodeId,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";

export function registerNodesCommand(ctx: CliContext): void {
  const { program, hubApi } = ctx;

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
            ttlSeconds: parseBoundedIntOption(opts.ttl, "--ttl", 1, 86_400),
            maxUses: parseBoundedIntOption(opts.maxUses, "--max-uses", 1, 1000),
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
      const depth = parseBoundedIntOption(opts.depth, "--depth", 0, 4);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/git-repos?maxDepth=${depth}`),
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
      if (opts.maxEntries !== undefined) {
        qs.set("maxEntries", String(parseBoundedIntOption(opts.maxEntries, "--max-entries", 1, 50_000)));
      }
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
      if (opts.maxBytes !== undefined) {
        qs.set("maxBytes", String(parseBoundedIntOption(opts.maxBytes, "--max-bytes", 1, 10_485_760)));
      }
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/files/content?${qs.toString()}`),
        g.json,
      );
    });
  nodesCmd
    .command("doctor")
    .description("Run Owner-only remote diagnostics (dependencies, ACP adapters, sandbox, CUA) on a connected node")
    .requiredOption("--node <nodeId>", "Target online node ID")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/doctor`, {
          method: "POST",
        }),
        g.json,
      );
    });
  nodesCmd
    .command("doctor-sync")
    .description("Run Owner-only remote dependency sync (agent-browser / manifest binaries) on a connected node")
    .requiredOption("--node <nodeId>", "Target online node ID")
    .option("--scope <scope>", "Sync scope: browser|all", "browser")
    .option("--dry-run", "Preview planned sync actions without mutating disk on the remote node", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const { NodeDoctorSyncParamsSchema } = await import("@nous/protocol");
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
  nodesCmd
    .command("cli-status")
    .description("Audit Agent CLI versions (agy, claude, codex, ACP adapters) and safe update guidance across nodes")
    .option("--node <nodeId>", "Optional target Node ID filter")
    .option("--refresh", "Bypass node fingerprint cache and Hub 15m release metadata cache", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.node) qs.set("nodeId", String(opts.node));
      if (opts.refresh) qs.set("refresh", "1");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/fleet/cli-versions${suffix}`), g.json);
    });
  nodesCmd
    .command("handover-drain <nodeId>")
    .description("Transition an online node's primary connection into graceful handover drain mode without aborting active runs")
    .option("--reason <text>", "Optional operator reason for handover drain")
    .option("--drain-timeout-ms <ms>", "Optional safety timeout in ms before forcing drain exit")
    .action(async (nodeId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {};
      if (typeof opts.reason === "string" && opts.reason.trim()) {
        body.reason = opts.reason.trim();
      }
      if (opts.drainTimeoutMs !== undefined) {
        body.drainTimeoutMs = parseBoundedIntOption(
          opts.drainTimeoutMs,
          "--drain-timeout-ms",
          1,
          86_400_000,
        );
      }
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-drain`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  nodesCmd
    .command("handover-status <nodeId>")
    .description("Inspect primary and draining dual-generation connection counts and active run counts for a node")
    .action(async (nodeId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-status`),
        g.json,
      );
    });
}

export function registerExecCommand(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  program
    .command("exec")
    .description("Run non-interactive host.exec on any connected node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .requiredOption("--cwd <dir>")
    .requiredOption("--cmd <command>")
    .option("--args <args...>", "Command arguments")
    .option("--sandbox", "Enable OS sandbox for this command")
    .option("--no-sandbox", "Disable OS sandbox for this command")
    .action(async (opts, cmd: Command) => {
      const g = program.opts<{ json: boolean }>();
      const rawCmd = String(opts.cmd ?? "").trim();
      const argsList: string[] = Array.isArray(opts.args) ? opts.args : [];
      if (
        /\s/.test(rawCmd) &&
        argsList.length === 0 &&
        !/^[a-zA-Z]:[\\/].*\.(?:exe|cmd|bat|com|ps1)$/i.test(rawCmd)
      ) {
        const tokens = rawCmd.split(/\s+/);
        const exampleBin = tokens[0] ?? "bash";
        const exampleArgs = tokens.slice(1).join(" ");
        throw new CliError(
          `Invalid --cmd "${rawCmd}": --cmd expects a single executable without shell arguments. Pass executable in --cmd and arguments in --args, e.g. --cmd ${exampleBin} --args ${exampleArgs} (or --cmd bash --args -lc "${rawCmd}").`,
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const explicitSandbox =
        cmd.getOptionValueSource("sandbox") === "cli" ? Boolean(opts.sandbox) : undefined;
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/exec`, {
          method: "POST",
          body: JSON.stringify({
            command: rawCmd,
            args: argsList,
            cwd: normalizeRemotePathInput(opts.cwd),
            ...(explicitSandbox !== undefined ? { useSandbox: explicitSandbox } : {}),
          }),
        }),
        g.json,
      );
    });
}
