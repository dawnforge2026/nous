import type { Hono } from "hono";
import {
  PtyRunParamsSchema,
  PtyWriteParamsSchema,
  RepoListFilesParamsSchema,
  RepoReadFileParamsSchema,
  TerminalAttentionReplyParamsSchema,
  TerminalAttentionStatusSchema,
  WorktreeCheckoutParamsSchema,
  WorktreeCommitDiffParamsSchema,
  WorktreeCommitLogParamsSchema,
  WorktreeCommitParamsSchema,
  WorktreeCreateParamsSchema,
  WorktreeDiscardParamsSchema,
  WorktreeListParamsSchema,
  WorktreeLiveDiffModeSchema,
  WorktreePrStatusParamsSchema,
  WorktreePushParamsSchema,
  WorktreeRemoveParamsSchema,
  WorktreeStageParamsSchema,
  type RepoListFilesResult,
  type RepoReadFileResult,
  type SessionWorkspaceEntry,
  type SessionWorkspaceLiveGit,
  type TerminalAttentionRecord,
  type TerminalAttentionStatus,
  type WorktreeCheckoutResult,
  type WorktreeCommitDiffResult,
  type WorktreeCommitLogResult,
  type WorktreeCommitResult,
  type WorktreeDiscardResult,
  type WorktreeLiveDiffResult,
  type WorktreePrStatusResult,
  type WorktreePushResult,
  type WorktreeStatus,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  assertSafeGitRef,
  classifyNodeFsRpcError,
  hasGitPathSegment,
  isPathPlatformCompatible,
  isUnderRemoteRoot,
  normalizeRemotePath,
} from "../utils/path-git.js";

function extractRemoteBasename(rawPath: string): string {
  const clean = rawPath.trim().replace(/[\\/]+$/, "");
  if (!clean) return rawPath;
  const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return sepIdx >= 0 ? clean.slice(sepIdx + 1) || clean : clean;
}

function dedupRefs(refs: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const clean = typeof r === "string" ? r.trim() : "";
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

const MAX_LIVE_WORKSPACE_PROBES = 20;

export function registerWorktreesGitPtyRoutes(app: Hono, ctx: HubContext): void {
  // ---------- Dynamic Session Workspaces / Multi-Repo Aggregation ----------

  app.get("/api/v1/sessions/:id/workspaces", async (c) => {
    const sessionId = c.req.param("id");
    const sess = ctx.orchestrator.getSession(sessionId);
    if (!sess) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }

    const includeRelated =
      c.req.query("includeRelated") === "true" || c.req.query("includeRelated") === "1";
    const includeLive =
      c.req.query("live") !== "false" && c.req.query("live") !== "0";

    const candidates = ctx.orchestrator.collectRelatedSessionWorktrees(sessionId, {
      includeRelated,
    });
    const nodesById = new Map(ctx.orchestrator.listNodes().map((n) => [n.id, n]));
    const botsById = new Map(ctx.orchestrator.listBots().map((b) => [b.id, b]));

    const workspaces: SessionWorkspaceEntry[] = await Promise.all(
      candidates.map(async (cand, idx): Promise<SessionWorkspaceEntry> => {
        const rec = cand.record;
        const node = nodesById.get(rec.nodeId) ?? null;
        const nodeOnline = Boolean(node && ctx.nodeBridge.isNodeConnected(node.id));
        const ownerBot = cand.ownerSession ? botsById.get(cand.ownerSession.botId) ?? null : null;
        const effectiveBaseRef =
          cand.resolvedBaseRef ?? cand.projectRecord?.defaultBranch ?? null;

        let liveStatus: WorktreeStatus | null = null;
        if (
          includeLive &&
          idx < MAX_LIVE_WORKSPACE_PROBES &&
          node &&
          nodeOnline &&
          isPathPlatformCompatible(node.platform, rec.worktreePath) &&
          (node.allowedRoots.length === 0 ||
            isUnderRemoteRoot(node.platform, rec.worktreePath, node.allowedRoots))
        ) {
          liveStatus = await ctx.nodeBridge
            .callNodeRpc<WorktreeStatus>(
              node.id,
              "worktree.status",
              {
                worktreePath: rec.worktreePath,
                ...(rec.repoPath ? { repoPath: rec.repoPath } : {}),
                ...(effectiveBaseRef ? { baseRef: effectiveBaseRef } : {}),
                includeRefs: true,
              },
              { priority: "normal", timeoutMs: 8_000 },
            )
            .catch(() => null);
        }

        const effectiveRepoPath = liveStatus?.repoPath?.trim() || rec.repoPath;
        const repoName =
          cand.projectRecord?.name || extractRemoteBasename(effectiveRepoPath || rec.worktreePath);
        const exists = liveStatus ? liveStatus.exists !== false : true;
        const currentBranch = liveStatus
          ? exists
            ? liveStatus.branch || null
            : null
          : rec.branchName;
        const dirtyCount = liveStatus
          ? Array.isArray(liveStatus.files)
            ? liveStatus.files.length
            : (liveStatus.stagedCount ?? 0) +
              (liveStatus.unstagedCount ?? 0) +
              (liveStatus.untrackedCount ?? 0)
          : 0;
        const ahead = liveStatus
          ? liveStatus.upstream
            ? liveStatus.ahead
            : (liveStatus.aheadOfBase ?? liveStatus.ahead ?? 0)
          : 0;
        const behind = liveStatus
          ? liveStatus.upstream
            ? liveStatus.behind
            : (liveStatus.behindOfBase ?? liveStatus.behind ?? 0)
          : 0;
        const availableBaseRefs = dedupRefs([
          effectiveBaseRef,
          "HEAD",
          cand.projectRecord?.defaultBranch,
          liveStatus?.upstream,
          ...(liveStatus?.availableBaseRefs ?? []),
        ]);

        const liveGit: SessionWorkspaceLiveGit | null = liveStatus
          ? {
              exists,
              currentBranch,
              headOid: liveStatus.headOid ?? null,
              upstream: liveStatus.upstream ?? null,
              ahead,
              behind,
              aheadOfBase: liveStatus.aheadOfBase ?? null,
              behindOfBase: liveStatus.behindOfBase ?? null,
              mergedIntoBase: liveStatus.mergedIntoBase ?? null,
              baseRef: effectiveBaseRef ?? "HEAD",
              dirtyCount,
              stagedCount: liveStatus.stagedCount ?? 0,
              unstagedCount: liveStatus.unstagedCount ?? 0,
              untrackedCount: liveStatus.untrackedCount ?? 0,
              clean: liveStatus.clean,
              availableBaseRefs,
            }
          : null;

        return {
          sessionId: rec.sessionId,
          sessionTitle: cand.ownerSession?.title ?? null,
          botId: cand.ownerSession?.botId ?? null,
          botName: ownerBot?.name ?? cand.ownerSession?.botId ?? null,
          origin: cand.origin,
          nodeId: rec.nodeId,
          nodeName: node?.name ?? rec.nodeId,
          nodeOnline,
          repoPath: effectiveRepoPath,
          repoName,
          worktreePath: rec.worktreePath,
          projectId: rec.projectId,
          projectName: cand.projectRecord?.name ?? null,
          worktreeId: rec.worktreeId,
          branchName: rec.branchName,
          baseRef: effectiveBaseRef ?? "HEAD",
          isPrimary: cand.origin === "session" && rec.isPrimary,
          source: rec.source,
          firstSeenAt: rec.firstSeenAt,
          lastSeenAt: rec.lastSeenAt,
          currentBranch,
          ahead,
          behind,
          aheadOfBase: liveStatus?.aheadOfBase ?? null,
          behindOfBase: liveStatus?.behindOfBase ?? null,
          dirtyCount,
          availableBaseRefs,
          liveGit,
        };
      }),
    );

    return c.json({
      sessionId,
      primaryWorktreePath: sess.worktreePath,
      workspaces,
      generatedAt: Date.now(),
    });
  });

  // ---------- Managed Git Worktrees & Repo Discovery (Node RPC Bridge) ----------

  app.post("/api/v1/nodes/:nodeId/worktrees", async (c) => {
    const nodeId = c.req.param("nodeId");
    const body = WorktreeCreateParamsSchema.parse(await c.req.json());
    const res = await ctx.nodeBridge.callNodeRpc(nodeId, "worktree.create", body, {
      priority: "normal",
      timeoutMs: 120_000,
    });
    return c.json(res, 201);
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/clone-cow", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const rawBody = await c.req.json();
      const res = await ctx.services.sessionFork.cloneWorktreeCow(nodeId, rawBody);
      return c.json(res, 201);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/worktrees", async (c) => {
    const nodeId = c.req.param("nodeId");
    const repoPath = c.req.query("repoPath") ?? "";
    const body = WorktreeListParamsSchema.parse({ repoPath });
    const res = await ctx.nodeBridge.callNodeRpc(nodeId, "worktree.list", body, {
      priority: "normal",
      timeoutMs: 15_000,
    });
    return c.json(res);
  });

  app.get("/api/v1/nodes/:nodeId/worktrees/status", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const worktreePath = c.req.query("worktreePath")?.trim() ?? "";
      if (!worktreePath) {
        return c.json(
          { error: "MISSING_WORKTREE_PATH", message: "worktreePath query parameter is required" },
          400,
        );
      }
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const repoPath = c.req.query("repoPath")?.trim() || undefined;
      const baseRef = c.req.query("baseRef")?.trim() || undefined;
      const includeRefs =
        c.req.query("includeRefs") === "true" || c.req.query("includeRefs") === "1";
      const res = await ctx.nodeBridge.callNodeRpc(
        nodeId,
        "worktree.status",
        {
          worktreePath,
          ...(repoPath ? { repoPath } : {}),
          ...(baseRef ? { baseRef } : {}),
          ...(includeRefs ? { includeRefs: true } : {}),
        },
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      if (err instanceof Error) {
        return c.json({ error: "GIT_OPERATION_FAILED", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/worktrees/live-diff", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const worktreePath = c.req.query("worktreePath")?.trim() ?? "";
      if (!worktreePath) {
        return c.json(
          { error: "MISSING_WORKTREE_PATH", message: "worktreePath query parameter is required" },
          400,
        );
      }
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const mode = WorktreeLiveDiffModeSchema.parse(c.req.query("mode") ?? "working_tree");
      const rawBase = c.req.query("base") ?? c.req.query("baseRef");
      const baseRef =
        rawBase !== undefined && rawBase !== ""
          ? assertSafeGitRef(rawBase, "baseRef")
          : undefined;
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeLiveDiffResult>(
        nodeId,
        "worktree.live_diff",
        { worktreePath, mode, ...(baseRef ? { baseRef } : {}) },
        { priority: "normal", timeoutMs: 20_000 },
      );
      return c.json({
        ...res,
        ...(res.mergeBaseOid !== undefined ? { mergeBaseOid: res.mergeBaseOid } : {}),
      });
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/commit-log", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreeCommitLogParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const baseRef =
        parsed.baseRef !== undefined && parsed.baseRef !== ""
          ? assertSafeGitRef(parsed.baseRef, "baseRef")
          : undefined;
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeCommitLogResult>(
        nodeId,
        "worktree.commit_log",
        { worktreePath, ...(baseRef ? { baseRef } : {}), limit: parsed.limit },
        { priority: "normal", timeoutMs: 20_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/commit-diff", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreeCommitDiffParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeCommitDiffResult>(
        nodeId,
        "worktree.commit_diff",
        {
          worktreePath,
          commitSha: parsed.commitSha,
          ...(parsed.maxDiffBytes !== undefined ? { maxDiffBytes: parsed.maxDiffBytes } : {}),
        },
        { priority: "normal", timeoutMs: 20_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/stage", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreeStageParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeStatus>(
        nodeId,
        "worktree.stage",
        {
          worktreePath,
          paths: parsed.paths,
          action: parsed.action,
        },
        { priority: "normal", timeoutMs: 20_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/commit", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreeCommitParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeCommitResult>(
        nodeId,
        "worktree.commit",
        {
          worktreePath,
          message: parsed.message,
          ...(parsed.stageAll !== undefined ? { stageAll: parsed.stageAll } : {}),
        },
        { priority: "normal", timeoutMs: 60_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      if (err instanceof Error) {
        return c.json({ error: "GIT_OPERATION_FAILED", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/discard", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreeDiscardParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeDiscardResult>(
        nodeId,
        "worktree.discard",
        {
          worktreePath,
          paths: parsed.paths,
          ...(parsed.includeUntracked !== undefined
            ? { includeUntracked: parsed.includeUntracked }
            : {}),
        },
        { priority: "normal", timeoutMs: 30_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      if (err instanceof Error) {
        return c.json({ error: "GIT_OPERATION_FAILED", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/checkout", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreeCheckoutParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const branch = assertSafeGitRef(parsed.branch, "branch");
      const baseRef =
        parsed.baseRef !== undefined && parsed.baseRef !== ""
          ? assertSafeGitRef(parsed.baseRef, "baseRef")
          : undefined;
      const res = await ctx.nodeBridge.callNodeRpc<WorktreeCheckoutResult>(
        nodeId,
        "worktree.checkout",
        {
          worktreePath,
          branch,
          ...(parsed.create !== undefined ? { create: parsed.create } : {}),
          ...(baseRef ? { baseRef } : {}),
        },
        { priority: "normal", timeoutMs: 30_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      if (err instanceof Error) {
        return c.json({ error: "GIT_OPERATION_FAILED", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/worktrees/push", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const parsed = WorktreePushParamsSchema.parse(await c.req.json());
      const worktreePath = parsed.worktreePath.trim();
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const remote = assertSafeGitRef(parsed.remote, "remote");
      let branch: string | undefined;
      if (parsed.branch !== undefined && parsed.branch !== "") {
        if (parsed.branch.startsWith("+")) {
          return c.json(
            {
              error: "FORCE_PUSH_FORBIDDEN",
              message: `Disallowed force refspec "${parsed.branch}"`,
            },
            400,
          );
        }
        branch = assertSafeGitRef(parsed.branch, "branch");
      }
      const res = await ctx.nodeBridge.callNodeRpc<WorktreePushResult>(
        nodeId,
        "worktree.push",
        {
          worktreePath,
          remote,
          ...(branch ? { branch } : {}),
          ...(parsed.setUpstream !== undefined ? { setUpstream: parsed.setUpstream } : {}),
        },
        { priority: "normal", timeoutMs: 60_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      if (err instanceof Error) {
        const isForce = /\bFORCE_PUSH_FORBIDDEN\b/i.test(err.message);
        return c.json(
          { error: isForce ? "FORCE_PUSH_FORBIDDEN" : "GIT_OPERATION_FAILED", message: err.message },
          400,
        );
      }
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/worktrees/pr-status", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const worktreePath = c.req.query("worktreePath")?.trim() ?? "";
      if (!worktreePath) {
        return c.json(
          { error: "MISSING_WORKTREE_PATH", message: "worktreePath query parameter is required" },
          400,
        );
      }
      if (
        !isPathPlatformCompatible(node.platform, worktreePath) ||
        (node.allowedRoots.length > 0 &&
          !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
      ) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const params = WorktreePrStatusParamsSchema.parse({ worktreePath });
      try {
        const res = await ctx.nodeBridge.callNodeRpc<WorktreePrStatusResult>(
          nodeId,
          "worktree.pr_status",
          params,
          { priority: "normal", timeoutMs: 10_000 },
        );
        return c.json(res);
      } catch (rpcErr) {
        const mappedRpc = classifyNodeFsRpcError(rpcErr, { notFoundCode: "INVALID_WORKTREE_PATH" });
        if (mappedRpc?.body.error === "PATH_OUTSIDE_ALLOWED_ROOTS") {
          return c.json(mappedRpc.body, mappedRpc.status);
        }
        return c.json<WorktreePrStatusResult>({
          available: false,
          reason: mappedRpc?.body.error === "NODE_OFFLINE" ? "node_offline" : "unavailable",
        });
      }
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/files/tree", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const cwd = (c.req.query("cwd") ?? c.req.query("repoRoot") ?? "").trim();
      if (!cwd) {
        return c.json({ error: "MISSING_CWD", message: "cwd query parameter is required" }, 400);
      }
      if (hasGitPathSegment(cwd) || hasGitPathSegment(normalizeRemotePath(node.platform, cwd))) {
        return c.json(
          {
            error: "INVALID_PATH",
            message: `Directory "${cwd}" contains a disallowed .git path segment.`,
          },
          400,
        );
      }
      const rootCheck = ctx.services.workstream.resolveAllowedRepoFilesRoots(node, cwd);
      if (!rootCheck.allowed) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Directory "${cwd}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const relPath = (c.req.query("path") ?? c.req.query("relPath") ?? "").trim();
      const rawMaxEntries = c.req.query("maxEntries");
      const maxEntries =
        rawMaxEntries !== undefined && rawMaxEntries.trim() !== ""
          ? Number(rawMaxEntries)
          : undefined;
      const params = RepoListFilesParamsSchema.parse({
        repoRoot: cwd,
        relPath,
        ...(maxEntries !== undefined ? { maxEntries } : {}),
        ...(rootCheck.baseRoots ? { allowedBaseRoots: rootCheck.baseRoots } : {}),
      });
      const res = await ctx.nodeBridge.callNodeRpc<RepoListFilesResult>(
        nodeId,
        "repo.list_files",
        params,
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "PATH_NOT_FOUND" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/files/content", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const node = ctx.orchestrator.getNode(nodeId);
      if (!node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const cwd = (c.req.query("cwd") ?? c.req.query("repoRoot") ?? "").trim();
      if (!cwd) {
        return c.json({ error: "MISSING_CWD", message: "cwd query parameter is required" }, 400);
      }
      if (hasGitPathSegment(cwd) || hasGitPathSegment(normalizeRemotePath(node.platform, cwd))) {
        return c.json(
          {
            error: "INVALID_PATH",
            message: `Directory "${cwd}" contains a disallowed .git path segment.`,
          },
          400,
        );
      }
      const rootCheck = ctx.services.workstream.resolveAllowedRepoFilesRoots(node, cwd);
      if (!rootCheck.allowed) {
        return c.json(
          {
            error: "PATH_OUTSIDE_ALLOWED_ROOTS",
            message: `Directory "${cwd}" is outside allowedRoots for node "${node.id}".`,
          },
          400,
        );
      }
      const relPath = (c.req.query("path") ?? c.req.query("relPath") ?? "").trim();
      if (!relPath) {
        return c.json({ error: "MISSING_PATH", message: "path query parameter is required" }, 400);
      }
      const rawMaxBytes = c.req.query("maxBytes");
      const maxBytes =
        rawMaxBytes !== undefined && rawMaxBytes.trim() !== "" ? Number(rawMaxBytes) : undefined;
      const params = RepoReadFileParamsSchema.parse({
        repoRoot: cwd,
        relPath,
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(rootCheck.baseRoots ? { allowedBaseRoots: rootCheck.baseRoots } : {}),
      });
      const res = await ctx.nodeBridge.callNodeRpc<RepoReadFileResult>(
        nodeId,
        "repo.read_file",
        params,
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "PATH_NOT_FOUND" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/git-repos", async (c) => {
    const nodeId = c.req.param("nodeId");
    const rawDepth = c.req.query("maxDepth");
    const maxDepth =
      rawDepth !== undefined && Number.isFinite(Number(rawDepth)) ? Number(rawDepth) : 2;
    const res = await ctx.nodeBridge.callNodeRpc(
      nodeId,
      "git.discover_repos",
      { maxDepth },
      { priority: "normal", timeoutMs: 20_000 },
    );
    return c.json(res);
  });

  app.delete("/api/v1/nodes/:nodeId/worktrees", async (c) => {
    const nodeId = c.req.param("nodeId");
    const body = WorktreeRemoveParamsSchema.parse(await c.req.json());
    const res = await ctx.nodeBridge.callNodeRpc(nodeId, "worktree.remove", body, {
      priority: "normal",
      timeoutMs: 30_000,
    });
    return c.json(res);
  });

  // ---------- Phase 3: Live herdr-core PTY Terminal ----------

  app.get("/api/v1/nodes/:nodeId/pty", async (c) => {
    const nodeId = c.req.param("nodeId");
    const res = await ctx.nodeBridge.callNodeRpc(nodeId, "pty.list", {}, { timeoutMs: 10_000 });
    return c.json(res);
  });

  app.post("/api/v1/nodes/:nodeId/pty/run", async (c) => {
    const nodeId = c.req.param("nodeId");
    const body = PtyRunParamsSchema.parse(await c.req.json());
    const res = await ctx.nodeBridge.callNodeRpc(nodeId, "pty.run", body, { timeoutMs: 15_000 });
    return c.json(res, 201);
  });

  app.get("/api/v1/nodes/:nodeId/pty/:name/read", async (c) => {
    const nodeId = c.req.param("nodeId");
    const name = c.req.param("name");
    const lines = Number(c.req.query("lines") ?? 120);
    const res = await ctx.nodeBridge.callNodeRpc(
      nodeId,
      "pty.read",
      { name, lines },
      { timeoutMs: 10_000 },
    );
    return c.json(res);
  });

  app.post("/api/v1/nodes/:nodeId/pty/:name/write", async (c) => {
    const nodeId = c.req.param("nodeId");
    const name = c.req.param("name");
    const raw = (await c.req.json()) as { text: string; enter?: boolean };
    const body = PtyWriteParamsSchema.parse({ name, text: raw.text, enter: raw.enter ?? true });
    const res = await ctx.nodeBridge.callNodeRpc(nodeId, "pty.write", body, {
      priority: "control",
      timeoutMs: 10_000,
    });
    return c.json(res);
  });

  app.delete("/api/v1/nodes/:nodeId/pty/:name", async (c) => {
    const nodeId = c.req.param("nodeId");
    const name = c.req.param("name");
    const res = await ctx.nodeBridge.callNodeRpc(
      nodeId,
      "pty.kill",
      { name },
      { priority: "control", timeoutMs: 10_000 },
    );
    return c.json(res);
  });

  // ---------- Wave 3A: herdr-core Terminal Agent Attention Inbox ----------

  const enrichTerminalAttention = (item: TerminalAttentionRecord): TerminalAttentionRecord => {
    const node = ctx.orchestrator.getNode(item.nodeId);
    return {
      ...item,
      nodeName: node?.name ?? item.nodeId,
    };
  };

  app.get("/api/v1/terminal-attention", (c) => {
    const rawStatus = c.req.query("status")?.trim() || "open";
    const status: TerminalAttentionStatus | "all" =
      rawStatus === "all" ? "all" : TerminalAttentionStatusSchema.parse(rawStatus);
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const rawLimit = c.req.query("limit");
    const limit =
      rawLimit !== undefined && rawLimit.trim() !== "" && Number.isFinite(Number(rawLimit))
        ? Number(rawLimit)
        : undefined;
    const items = ctx.orchestrator
      .listTerminalAttention({
        status,
        ...(nodeId ? { nodeId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      .map(enrichTerminalAttention);
    return c.json({ items, generatedAt: Date.now() });
  });

  app.post("/api/v1/terminal-attention/:id/reply", async (c) => {
    const id = c.req.param("id");
    const body = TerminalAttentionReplyParamsSchema.parse(await c.req.json());
    const existing = ctx.orchestrator.getTerminalAttention(id);
    if (!existing) {
      return c.json(
        {
          error: "TERMINAL_ATTENTION_NOT_FOUND",
          message: `Unknown terminal attention item: ${id}`,
        },
        404,
      );
    }

    await ctx.nodeBridge.callNodeRpc(
      existing.nodeId,
      "pty.write",
      {
        name: existing.terminalAddress,
        text: body.text,
        enter: body.appendNewline,
      },
      { priority: "control", timeoutMs: 10_000 },
    );

    const updated = ctx.orchestrator.markTerminalAttentionReplied(id) ?? existing;
    const enriched = enrichTerminalAttention(updated);
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "terminal_attention_updated",
        payload: {
          action: "replied",
          nodeId: enriched.nodeId,
          item: enriched,
        },
        createdAt: Date.now(),
      },
    });
    return c.json({ ok: true, item: enriched });
  });

  app.post("/api/v1/terminal-attention/:id/dismiss", (c) => {
    const id = c.req.param("id");
    const existing = ctx.orchestrator.getTerminalAttention(id);
    if (!existing) {
      return c.json(
        {
          error: "TERMINAL_ATTENTION_NOT_FOUND",
          message: `Unknown terminal attention item: ${id}`,
        },
        404,
      );
    }
    const updated = ctx.orchestrator.dismissTerminalAttention(id) ?? existing;
    const enriched = enrichTerminalAttention(updated);
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "terminal_attention_updated",
        payload: {
          action: "dismissed",
          nodeId: enriched.nodeId,
          item: enriched,
        },
        createdAt: Date.now(),
      },
    });
    return c.json({ ok: true, item: enriched });
  });
}
