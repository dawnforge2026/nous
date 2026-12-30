import type { RollbackSessionRequest } from "@nous/protocol";
import {
  parseBoundedIntOption,
  parseNonNegativeIntOption,
  printOut,
  resolveOnlineNodeId,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";

export function registerGitPtyCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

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
      const { RollbackSessionRequestSchema } = await import("@nous/protocol");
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
    .command("clone-cow")
    .description("Clone an existing Git worktree cleanly into a new branch using CoW for .worktreeinclude caches")
    .requiredOption("--node <nodeId>")
    .requiredOption("--source <path>", "Absolute path to the source Git worktree")
    .requiredOption("--branch <name>", "New branch name to create for the cloned worktree")
    .option("--repo <dir>", "Optional base Git repository path")
    .option("--target <path>", "Optional target path for the cloned worktree")
    .option("--base <ref>", "Optional base Git ref (defaults to source worktree HEAD)")
    .option("--checkpoint <ref>", "Optional historical checkpoint ref to materialize")
    .option("--no-uncommitted", "Do not copy uncommitted changes from the source worktree")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees/clone-cow`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.repo ? { repoPath: normalizeRemotePathInput(String(opts.repo)) } : {}),
            sourceWorktreePath: normalizeRemotePathInput(String(opts.source)),
            ...(opts.target ? { targetWorktreePath: normalizeRemotePathInput(String(opts.target)) } : {}),
            branch: String(opts.branch).trim(),
            ...(opts.base ? { baseRef: String(opts.base).trim() } : {}),
            ...(opts.checkpoint ? { checkpointRef: String(opts.checkpoint).trim() } : {}),
            ...(opts.uncommitted === false ? { includeUncommitted: false } : {}),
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
    .command("commits")
    .description("List branch commit history (baseRef..HEAD or recent commits) for a worktree")
    .requiredOption("--node <nodeId>")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .option("--base <ref>", "Optional base branch/ref")
    .option("--limit <n>", "Maximum number of commits to return (1-200)", "30")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees/commit-log`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(opts.worktree),
            ...(opts.base ? { baseRef: String(opts.base).trim() } : {}),
            limit: parseBoundedIntOption(opts.limit, "--limit", 1, 200),
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("commit-diff")
    .description("Inspect unified diff for a specific commit SHA in a worktree")
    .requiredOption("--node <nodeId>")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .requiredOption("--sha <commitSha>", "7-40 char hexadecimal Git commit SHA")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees/commit-diff`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(opts.worktree),
            commitSha: String(opts.sha).trim(),
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("stage")
    .description("Safely stage or unstage relative file paths in a worktree (blocks readOnlyRoots and secret files)")
    .requiredOption("--node <nodeId>")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .requiredOption("--paths <csv>", "Comma-separated worktree-relative file paths")
    .option("--unstage", "Unstage the specified paths instead of staging", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const paths = String(opts.paths)
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/worktrees/stage`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(opts.worktree),
            paths,
            action: opts.unstage ? "unstage" : "stage",
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("commit")
    .description("Create a safe Git commit in a worktree (enforces Git hooks; never passes --no-verify)")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .requiredOption("-m, --message <message>", "Non-empty commit message")
    .option("--stage-all", "Stage all tracked and non-sensitive untracked changes before committing", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/commit`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(String(opts.worktree)),
            message: String(opts.message),
            ...(opts.stageAll ? { stageAll: true } : {}),
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("discard")
    .description("Safely discard worktree file edits after capturing a recoverable Hidden Git Ref safety checkpoint")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .requiredOption("--paths <csv>", "Comma-separated worktree-relative file paths to discard")
    .option("--include-untracked", "Also remove specified untracked files after saving safety checkpoint", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const paths = String(opts.paths)
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/discard`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(String(opts.worktree)),
            paths,
            ...(opts.includeUntracked ? { includeUntracked: true } : {}),
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("checkout")
    .description("Switch to an existing branch or create and check out a new branch in a worktree")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .requiredOption("--branch <branch>", "Branch name to switch to or create")
    .option("-b, --create", "Create a new branch before checking out", false)
    .option("--base <ref>", "Optional base ref when creating a new branch")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/checkout`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(String(opts.worktree)),
            branch: String(opts.branch).trim(),
            ...(opts.create ? { create: true } : {}),
            ...(opts.base ? { baseRef: String(opts.base).trim() } : {}),
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("push")
    .description("Safely push a worktree branch to a remote (force push is strictly forbidden)")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .option("--remote <remote>", "Git remote name", "origin")
    .option("--branch <branch>", "Optional branch name (defaults to current branch)")
    .option("-u, --set-upstream", "Set upstream tracking reference (-u)", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/push`, {
          method: "POST",
          body: JSON.stringify({
            worktreePath: normalizeRemotePathInput(String(opts.worktree)),
            remote: String(opts.remote || "origin").trim(),
            ...(opts.branch ? { branch: String(opts.branch).trim() } : {}),
            ...(opts.setUpstream ? { setUpstream: true } : {}),
          }),
        }),
        g.json,
      );
    });
  wtCmd
    .command("pr-status")
    .description("Non-blocking read-only probe for the current branch's GitHub PR status via gh")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--worktree <dir>", "Absolute path of the worktree")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const qs = new URLSearchParams({
        worktreePath: normalizeRemotePathInput(String(opts.worktree)),
      }).toString();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/worktrees/pr-status?${qs}`),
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
  wtCmd
    .command("gc")
    .description("Garbage-collect orphaned local Git worktrees (and optionally orphan checkpoint refs)")
    .requiredOption("--repo <dir>", "Path to the base Git repository")
    .option("--dry-run", "Preview orphan worktrees and checkpoints without deleting", false)
    .option("--force", "Also remove dirty orphan worktrees", false)
    .option("--keep-branches", "Keep local branches of removed orphan worktrees", false)
    .option("--prune-checkpoints", "Also prune orphaned refs/agentos/checkpoints/* refs", false)
    .option("--active-worktrees <csv>", "Comma-separated active worktree paths to preserve")
    .option("--active-sessions <csv>", "Comma-separated active session IDs to preserve when pruning checkpoints")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const repoPath = normalizeRemotePathInput(opts.repo);
      const dryRun = Boolean(opts.dryRun);
      const { gcOrphanWorktrees, pruneOrphanCheckpoints } = await import("@nous/node-agent");
      const worktreesResult = await gcOrphanWorktrees({
        repoPath,
        dryRun,
        force: Boolean(opts.force),
        deleteBranch: !opts.keepBranches,
        activeWorktreePaths: splitCsv(opts.activeWorktrees) ?? [],
      });
      const checkpointsResult = opts.pruneCheckpoints
        ? await pruneOrphanCheckpoints(repoPath, splitCsv(opts.activeSessions) ?? [], { dryRun })
        : undefined;
      printOut(
        checkpointsResult
          ? { worktrees: worktreesResult, checkpoints: checkpointsResult }
          : worktreesResult,
        g.json,
      );
    });
  const poolCmd = wtCmd
    .command("pool")
    .description("Manage Pre-Warmed Git Worktree Pools for sub-second branch acquisition with CoW/hardlinked dependency preservation");
  const resolvePoolRootOpt = (opts: { pool?: string; poolRoot?: string }): string => {
    const raw = opts.pool ?? opts.poolRoot;
    if (!raw || !String(raw).trim()) {
      throw new Error("Missing required option: --pool <dir>");
    }
    return normalizeRemotePathInput(String(raw));
  };
  poolCmd
    .command("status")
    .description("Inspect live Pre-Warmed Worktree Pool slot states, HEAD OIDs, and active branches")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .option("--pool <dir>", "Absolute path to the worktree pool root directory")
    .option("--pool-root <dir>", "Alias for --pool")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const qs = new URLSearchParams({
        nodeId,
        repoPath: normalizeRemotePathInput(String(opts.repo)),
        poolRoot: resolvePoolRootOpt(opts),
      }).toString();
      printOut(await hubApi(`/api/v1/worktrees/pool/status?${qs}`), g.json);
    });
  poolCmd
    .command("warmup")
    .description("Pre-warm detached worktree pool slots (1..8) with CoW/hardlinked node_modules preservation")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .option("--pool <dir>", "Absolute path to the worktree pool root directory")
    .option("--pool-root <dir>", "Alias for --pool")
    .option("--slots <n>", "Number of slots to warm (1..8)", "2")
    .option("--max-slots <n>", "Maximum pool slot capacity (1..8)")
    .option("--base <ref>", "Optional base Git ref (defaults to repo HEAD)")
    .option("--cow <strategy>", "Optional CoW strategy override: apfs|reflink|none")
    .option("--include <csv>", "Optional comma-separated extra relative paths to copy into slots")
    .option(
      "--hydrate-deps",
      "Run pnpm install --frozen-lockfile --prefer-offline inside slots that still lack node_modules",
      false,
    )
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const slots = parseBoundedIntOption(opts.slots, "--slots", 1, 8);
      const maxSlots =
        opts.maxSlots !== undefined
          ? parseBoundedIntOption(opts.maxSlots, "--max-slots", 1, 8)
          : undefined;
      const includePaths = splitCsv(opts.include);
      printOut(
        await hubApi(`/api/v1/worktrees/pool/warmup`, {
          method: "POST",
          body: JSON.stringify({
            nodeId,
            repoPath: normalizeRemotePathInput(String(opts.repo)),
            poolRoot: resolvePoolRootOpt(opts),
            slots,
            ...(maxSlots !== undefined ? { maxSlots } : {}),
            ...(opts.base ? { baseRef: String(opts.base).trim() } : {}),
            ...(opts.cow ? { cowStrategy: String(opts.cow).trim() } : {}),
            ...(includePaths && includePaths.length > 0 ? { includePaths } : {}),
            ...(opts.hydrateDeps ? { hydrateInstall: true } : {}),
          }),
        }),
        g.json,
      );
    });
  poolCmd
    .command("acquire")
    .description("Acquire an idle pre-warmed worktree slot onto a target branch in < 1s")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .option("--pool <dir>", "Absolute path to the worktree pool root directory")
    .option("--pool-root <dir>", "Alias for --pool")
    .requiredOption("--branch <branch>", "Branch name to check out in the acquired slot")
    .option("--base <ref>", "Optional base Git ref (defaults to repo HEAD)")
    .option("--owner <label>", "Optional owner label (e.g. bot or task identifier)")
    .option("--workstream <workstreamId>", "Optional workstream ID for automatic cleanup on archive")
    .option("--auto-expand-max <n>", "Optionally expand pool up to N slots (1..8) if all are busy")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const autoExpandMax =
        opts.autoExpandMax !== undefined
          ? parseBoundedIntOption(opts.autoExpandMax, "--auto-expand-max", 1, 8)
          : undefined;
      printOut(
        await hubApi(`/api/v1/worktrees/pool/acquire`, {
          method: "POST",
          body: JSON.stringify({
            nodeId,
            repoPath: normalizeRemotePathInput(String(opts.repo)),
            poolRoot: resolvePoolRootOpt(opts),
            branch: String(opts.branch).trim(),
            ...(opts.base ? { baseRef: String(opts.base).trim() } : {}),
            ...(opts.owner ? { ownerLabel: String(opts.owner).trim() } : {}),
            ...(opts.workstream ? { workstreamId: String(opts.workstream).trim() } : {}),
            ...(autoExpandMax !== undefined ? { autoExpandMax } : {}),
          }),
        }),
        g.json,
      );
    });
  poolCmd
    .command("release")
    .description("Reset, clean untracked files (preserving node_modules), detach, and return a slot to idle")
    .option("--node <nodeId>", "Target node ID (auto-resolved when a single online node exists)")
    .requiredOption("--repo <dir>", "Absolute path to the base Git repository")
    .option("--pool <dir>", "Absolute path to the worktree pool root directory")
    .option("--pool-root <dir>", "Alias for --pool")
    .requiredOption("--slot <slotIdOrPath>", "Pool slot ID (e.g. slot-1) or absolute slot worktree path")
    .option("--base <ref>", "Optional base Git ref to detach back to")
    .option("--delete-branch", "Delete the temporary branch after detaching", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const nodeId = await resolveOnlineNodeId(hubApi, opts.node);
      const rawSlot = String(opts.slot).trim();
      const slotIdOrPath =
        rawSlot.includes("/") || rawSlot.includes("\\")
          ? normalizeRemotePathInput(rawSlot)
          : rawSlot;
      printOut(
        await hubApi(`/api/v1/worktrees/pool/release`, {
          method: "POST",
          body: JSON.stringify({
            nodeId,
            repoPath: normalizeRemotePathInput(String(opts.repo)),
            poolRoot: resolvePoolRootOpt(opts),
            slotIdOrPath,
            ...(opts.base ? { baseRef: String(opts.base).trim() } : {}),
            ...(opts.deleteBranch ? { deleteBranch: true } : {}),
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
      const lines = parseBoundedIntOption(opts.lines, "--lines", 1, 10_000);
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(opts.node)}/pty/${encodeURIComponent(opts.name)}/read?lines=${lines}`,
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
  ptyCmd
    .command("attention")
    .description("List herdr-core terminal agent attention items (waiting input / approval / errored)")
    .option("--node <nodeId>", "Filter by node ID")
    .option("--status <status>", "open|replied|dismissed|resolved|all", "open")
    .option("--limit <n>", "Max results", "100")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.node) qs.set("nodeId", String(opts.node).trim());
      if (opts.status) qs.set("status", String(opts.status).trim());
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 500)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/terminal-attention${suffix}`), g.json);
    });
  ptyCmd
    .command("attention-reply <id>")
    .description("Send an owner-authenticated reply to a terminal attention item and mark it replied")
    .requiredOption("--text <input>", "Reply text to write to the target terminal")
    .option("--no-newline", "Do not append trailing newline")
    .action(async (id: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const text = String(opts.text ?? "");
      if (!text.trim()) {
        throw new Error("Reply --text must not be empty");
      }
      printOut(
        await hubApi(`/api/v1/terminal-attention/${encodeURIComponent(id)}/reply`, {
          method: "POST",
          body: JSON.stringify({
            text,
            appendNewline: opts.newline !== false,
          }),
        }),
        g.json,
      );
    });
  ptyCmd
    .command("attention-dismiss <id>")
    .description("Dismiss a terminal attention item until a new prompt/turn fingerprint arrives")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/terminal-attention/${encodeURIComponent(id)}/dismiss`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
        g.json,
      );
    });
}
