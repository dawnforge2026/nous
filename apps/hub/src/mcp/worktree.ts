import {
  WorktreeCreateParamsSchema,
  WorktreeListParamsSchema,
  WorktreeRemoveParamsSchema,
  type CowStrategy,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { assertSafeGitRef, normalizeRemotePath } from "../utils/path-git.js";

const ACTIVE_WORKTREE_SESSION_STATUSES = new Set([
  "running",
  "awaiting_approval",
  "checkpointing",
]);

/**
 * Checks whether any active session (parent, sidechat, or sibling in `running` /
 * `awaiting_approval` / `checkpointing`) is currently bound to `worktreePath` on `nodeId`.
 * Returns the matching active session IDs so callers can fail closed with `WORKTREE_IN_USE`.
 */
export function findActiveSessionsBoundToWorktree(
  ctx: HubContext,
  nodeId: string,
  worktreePath: string,
  opts?: { excludeSessionId?: string },
): string[] {
  const targetNode = ctx.orchestrator.getNode(nodeId);
  const nodePlatform = targetNode?.platform ?? "linux";
  const normTarget = normalizeRemotePath(nodePlatform, worktreePath);
  const cmpTarget =
    nodePlatform === "win32" || nodePlatform === "darwin"
      ? normTarget.toLowerCase()
      : normTarget;
  const activeIds: string[] = [];
  for (const s of ctx.orchestrator.listSessions({ includeSidechats: true })) {
    if (opts?.excludeSessionId && s.id === opts.excludeSessionId) continue;
    if (s.nodeId !== nodeId) continue;
    if (!ACTIVE_WORKTREE_SESSION_STATUSES.has(s.status)) continue;
    if (!s.worktreePath) continue;
    const normSess = normalizeRemotePath(nodePlatform, s.worktreePath);
    const cmpSess =
      nodePlatform === "win32" || nodePlatform === "darwin"
        ? normSess.toLowerCase()
        : normSess;
    if (cmpSess === cmpTarget) {
      activeIds.push(s.id);
    }
  }
  return activeIds;
}

/**
 * Registers the 3 `git` MCP tools:
 * - `nous_worktree_list`
 * - `nous_worktree_create`
 * - `nous_worktree_remove`
 */
export function registerWorktreeMcpTools(ctx: HubContext): void {
  // L1: List Git worktrees for a repository on the target (or session's) Node
  ctx.tools.registerTool(
    {
      name: "nous_worktree_list",
      description:
        "List managed Git worktrees for a repository on a Node (defaults to the caller session's Node).",
      level: "L1",
      group: "git",
      inputSchema: {
        type: "object",
        properties: {
          repoPath: {
            type: "string",
            description: "Absolute path to the Git repository on the target Node",
          },
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
        },
        required: ["repoPath"],
      },
    },
    async (args, toolCtx) => {
      if (toolCtx.permissionLevel === "L0") {
        throw new Error(
          "FORBIDDEN_BY_L0_POLICY (L0_SCOPE_RESTRICTED): nous_worktree_list is blocked in L0 read-only sessions.",
        );
      }
      const sess = ctx.orchestrator.getSession(toolCtx.sessionId);
      const targetNodeId =
        typeof args.nodeId === "string" && args.nodeId.trim()
          ? args.nodeId.trim()
          : sess?.nodeId;
      if (!targetNodeId) {
        throw new Error("Unable to determine target nodeId for nous_worktree_list");
      }
      const params = WorktreeListParamsSchema.parse({ repoPath: String(args.repoPath ?? "") });
      return ctx.nodeBridge.callNodeRpc(targetNodeId, "worktree.list", params, {
        priority: "normal",
        timeoutMs: 15_000,
      });
    },
  );

  // L1: Create a managed Git worktree on the target (or session's) Node and sync SQLite worktrees ledger
  ctx.tools.registerTool(
    {
      name: "nous_worktree_create",
      description:
        "Create an isolated Git worktree (with optional CoW/sparse paths) on a Node (defaults to the caller session's Node) and record it in Hub's SQLite worktrees ledger.",
      level: "L1",
      group: "git",
      inputSchema: {
        type: "object",
        properties: {
          repoPath: { type: "string" },
          worktreePath: { type: "string" },
          branch: { type: "string" },
          baseRef: { type: "string" },
          sparsePaths: { type: "array", items: { type: "string" } },
          includePaths: { type: "array", items: { type: "string" } },
          nodeId: { type: "string" },
        },
        required: ["repoPath", "worktreePath", "branch"],
      },
    },
    async (args, toolCtx) => {
      const sess = ctx.orchestrator.getSession(toolCtx.sessionId);
      const targetNodeId =
        typeof args.nodeId === "string" && args.nodeId.trim()
          ? args.nodeId.trim()
          : sess?.nodeId;
      if (!targetNodeId) {
        throw new Error("Unable to determine target nodeId for nous_worktree_create");
      }
      const params = WorktreeCreateParamsSchema.parse({
        repoPath: args.repoPath,
        worktreePath: args.worktreePath,
        branch: args.branch,
        ...(typeof args.baseRef === "string" && args.baseRef.trim()
          ? { baseRef: args.baseRef.trim() }
          : {}),
        ...(Array.isArray(args.sparsePaths) ? { sparsePaths: args.sparsePaths } : {}),
        ...(Array.isArray(args.includePaths) ? { includePaths: args.includePaths } : {}),
      });
      assertSafeGitRef(params.branch, "branch");
      if (params.baseRef) {
        assertSafeGitRef(params.baseRef, "baseRef");
      }
      const created = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        targetNodeId,
        "worktree.create",
        params,
        {
          priority: "normal",
          timeoutMs: 30_000,
        },
      );

      const targetNode = ctx.orchestrator.getNode(targetNodeId);
      const nodePlatform = targetNode?.platform ?? "linux";
      const normRepo = normalizeRemotePath(nodePlatform, params.repoPath);
      const matchedProject =
        ctx.orchestrator
          .listProjects()
          .find(
            (p) =>
              p.nodeId === targetNodeId &&
              normalizeRemotePath(nodePlatform, p.repoPath) === normRepo,
          ) ?? null;
      const cowRaw = created?.cowStrategy;
      const cowStrategy: CowStrategy =
        cowRaw === "apfs" || cowRaw === "reflink" ? cowRaw : "none";
      const record = ctx.orchestrator.recordWorktree({
        nodeId: targetNodeId,
        projectId: matchedProject?.id ?? sess?.projectId ?? null,
        workstreamId: sess?.workstreamId ?? null,
        repoPath: params.repoPath,
        worktreePath:
          typeof created?.worktreePath === "string" && created.worktreePath.trim()
            ? created.worktreePath
            : params.worktreePath,
        branch:
          typeof created?.branch === "string" && created.branch.trim()
            ? created.branch
            : params.branch,
        baseRef: params.baseRef ?? matchedProject?.defaultBranch ?? "",
        cowStrategy,
        status: "active",
      });

      let sessionWorktree = null;
      let boundToSession = false;
      if (sess) {
        const synced = ctx.orchestrator.upsertSessionWorktree({
          sessionId: sess.id,
          nodeId: targetNodeId,
          repoPath: params.repoPath,
          worktreePath: record.worktreePath,
          projectId: record.projectId ?? matchedProject?.id ?? sess.projectId ?? null,
          worktreeId: record.id,
          branchName: record.branch,
          baseRef: record.baseRef || matchedProject?.defaultBranch || null,
          setPrimaryIfUnbound: targetNodeId === sess.nodeId,
          source: "mcp_worktree_create",
        });
        sessionWorktree = synced.record;
        boundToSession = synced.promotedPrimary;
      }

      return {
        ...(created && typeof created === "object" ? created : {}),
        worktreeId: record.id,
        worktreeRecord: record,
        boundToSession,
        ...(sessionWorktree ? { sessionWorktree } : {}),
      };
    },
  );

  // L1 (escalates to L2 approval when force=true): Remove a managed Git worktree and sync SQLite worktrees ledger
  ctx.tools.registerTool(
    {
      name: "nous_worktree_remove",
      description:
        "Remove a managed Git worktree on a Node (defaults to the caller session's Node) and mark it cleaned in Hub's SQLite worktrees ledger. Setting `force: true` escalates to L2 owner approval.",
      level: "L1",
      group: "git",
      inputSchema: {
        type: "object",
        properties: {
          repoPath: { type: "string" },
          worktreePath: { type: "string" },
          force: { type: "boolean" },
          nodeId: { type: "string" },
        },
        required: ["repoPath", "worktreePath"],
      },
    },
    async (args, toolCtx) => {
      if (args.force !== undefined && typeof args.force !== "boolean") {
        throw new Error("INVALID_ARGUMENT: `force` must be a boolean");
      }
      const sess = ctx.orchestrator.getSession(toolCtx.sessionId);
      const targetNodeId =
        typeof args.nodeId === "string" && args.nodeId.trim()
          ? args.nodeId.trim()
          : sess?.nodeId;
      if (!targetNodeId) {
        throw new Error("Unable to determine target nodeId for nous_worktree_remove");
      }
      const params = WorktreeRemoveParamsSchema.parse({
        repoPath: args.repoPath,
        worktreePath: args.worktreePath,
        force: args.force === true,
      });
      const inUseSessions = findActiveSessionsBoundToWorktree(
        ctx,
        targetNodeId,
        params.worktreePath,
        sess && sess.edgeKind !== "sidechat" ? { excludeSessionId: sess.id } : undefined,
      );
      if (inUseSessions.length > 0) {
        throw new Error(
          `WORKTREE_IN_USE: Refusing to remove worktree "${params.worktreePath}" because active session(s) are currently using it: ${inUseSessions.join(", ")}`,
        );
      }
      const removed = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        targetNodeId,
        "worktree.remove",
        params,
        {
          priority: "normal",
          timeoutMs: 30_000,
        },
      );

      const targetNode = ctx.orchestrator.getNode(targetNodeId);
      const nodePlatform = targetNode?.platform ?? "linux";
      const normWtPath = normalizeRemotePath(nodePlatform, params.worktreePath);
      const normCmp = nodePlatform === "win32" ? normWtPath.toLowerCase() : normWtPath;
      const cleanedLedgerIds: string[] = [];
      for (const wt of ctx.orchestrator.listWorktrees({ nodeId: targetNodeId, status: "all" })) {
        if (wt.status === "cleaned") continue;
        const wtNorm = normalizeRemotePath(nodePlatform, wt.worktreePath);
        const wtCmp = nodePlatform === "win32" ? wtNorm.toLowerCase() : wtNorm;
        if (wtCmp === normCmp) {
          ctx.orchestrator.markWorktreeStatus(wt.id, "cleaned");
          cleanedLedgerIds.push(wt.id);
        }
      }

      return {
        ...(removed && typeof removed === "object" ? removed : { removed: true }),
        cleanedLedgerIds,
      };
    },
    (args) => ({
      summary: `Force-remove Git worktree "${String(args.worktreePath ?? "")}" (discards uncommitted changes)`,
      commandPreview: `git worktree remove --force ${String(args.worktreePath ?? "")}`,
    }),
    {
      resolveLevel: (args) => (Boolean(args.force) ? "L2" : "L1"),
    },
  );
}
