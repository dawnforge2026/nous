import type { Context, Hono } from "hono";
import { z } from "zod";
import type { NodeRecord } from "@nous/core-engine";
import type { HubContext } from "../context.js";
import {
  normalizeMimeBase,
  parseJsonObjectBody,
  sanitizeDownloadFilename,
} from "../utils/http-helpers.js";
import {
  hasGitPathSegment,
  isAbsoluteRemotePath,
  isFilesystemRootPath,
  isPathPlatformCompatible,
  isUnderRemoteRoot,
  joinRemotePath,
  normalizeRemotePath,
} from "../utils/path-git.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

const FileOpenExternalBodySchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
  app: z.enum(["vscode", "default"]).optional(),
  line: z.number().finite().min(1).optional(),
  column: z.number().finite().min(1).optional(),
});

export type FilePreviewKind = "markdown" | "text" | "image" | "pdf" | "binary";

export interface NodeFilePreviewRpcResult {
  path: string;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  mimeType: string;
  language?: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  tooLarge: boolean;
  maxBytes: number;
  lineCount?: number;
  content?: string;
  rawBase64?: string;
}

export interface NodeFileOpenExternalRpcResult {
  ok: boolean;
  opened: boolean;
  path: string;
  app: "vscode" | "default";
  command?: string;
  reason?: string;
  message?: string;
}

const SAFE_RAW_INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/x-icon",
  "image/avif",
  "text/plain",
  "text/markdown",
]);

function isAbsoluteForPlatform(platform: string, rawPath: string): boolean {
  return isAbsoluteRemotePath(platform, rawPath);
}

function isAbsoluteAnyPlatformPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return (
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\")
  );
}

function resolvePreviewAllowedRoots(
  ctx: HubContext,
  node: NodeRecord,
  candidatePath: string,
): { allowed: boolean; baseRoots?: string[]; bestRootLength: number } {
  if (!isPathPlatformCompatible(node.platform, candidatePath)) {
    return { allowed: false, bestRootLength: 0 };
  }
  if (node.allowedRoots.length > 0) {
    let bestRootLength = 0;
    let matched = false;
    for (const root of node.allowedRoots) {
      if (!isUnderRemoteRoot(node.platform, candidatePath, [root])) continue;
      matched = true;
      const norm = normalizeRemotePath(node.platform, root);
      if (norm.length > bestRootLength) {
        bestRootLength = norm.length;
      }
    }
    return { allowed: matched, bestRootLength };
  }

  // Fail-closed when node.allowedRoots is empty: allow only registered projects, worktrees,
  // active session worktrees/cwds, or registered bot homeDirs belonging to this node.
  // Never promote a filesystem root (`/`, `C:\`, UNC share root) into knownRoots.
  const knownRoots: string[] = [];
  const pushSafeKnownRoot = (rawRoot: string | null | undefined) => {
    const trimmed = rawRoot?.trim();
    if (!trimmed) return;
    if (!isPathPlatformCompatible(node.platform, trimmed)) return;
    if (!isAbsoluteForPlatform(node.platform, trimmed)) return;
    if (isFilesystemRootPath(node.platform, trimmed)) return;
    knownRoots.push(trimmed);
  };
  for (const project of ctx.orchestrator.listProjects()) {
    if (project.nodeId === node.id) {
      pushSafeKnownRoot(project.repoPath);
    }
  }
  for (const wt of ctx.orchestrator.listWorktrees()) {
    if (wt.nodeId === node.id && wt.status !== "cleaned") {
      pushSafeKnownRoot(wt.worktreePath);
    }
  }
  for (const sess of ctx.orchestrator.listSessions()) {
    if (sess.nodeId !== node.id || sess.archived || sess.status === "closed") continue;
    pushSafeKnownRoot(sess.worktreePath);
    pushSafeKnownRoot(ctx.sessionLastCwd.get(sess.id));
  }
  for (const bot of ctx.orchestrator.listBots()) {
    if (bot.defaultNodeId === node.id) {
      pushSafeKnownRoot(bot.homeDir);
    }
  }

  const matchedRoots: string[] = [];
  const seen = new Set<string>();
  let bestRootLength = 0;
  for (const root of knownRoots) {
    if (!isUnderRemoteRoot(node.platform, candidatePath, [root])) continue;
    const norm = normalizeRemotePath(node.platform, root);
    const key = node.platform === "win32" ? norm.toLowerCase() : norm;
    if (norm && !seen.has(key)) {
      seen.add(key);
      matchedRoots.push(norm);
      if (norm.length > bestRootLength) {
        bestRootLength = norm.length;
      }
    }
  }
  if (matchedRoots.length === 0) {
    return { allowed: false, bestRootLength: 0 };
  }
  return { allowed: true, baseRoots: matchedRoots, bestRootLength };
}

type AuthorizedPathResult = {
  ok: true;
  path: string;
  cwd?: string;
  baseRoots?: string[];
  bestRootLength: number;
};

type RejectedPathResult = {
  ok: false;
  status: 400 | 403;
  error: string;
  message: string;
};

function validateAndAuthorizePath(
  ctx: HubContext,
  node: NodeRecord,
  rawPath: string,
  rawCwd?: string,
): AuthorizedPathResult | RejectedPathResult {
  const path = rawPath.trim();
  const cwd = rawCwd?.trim() || undefined;
  if (!path) {
    return { ok: false, status: 400, error: "MISSING_PATH", message: "path query parameter is required" };
  }
  if (path.includes("\0") || (cwd && cwd.includes("\0"))) {
    return { ok: false, status: 400, error: "INVALID_PATH", message: "Path must not contain NUL bytes" };
  }
  if (/^(?:javascript|data|vbscript|http|https|mailto|blob|tel):/i.test(path)) {
    return {
      ok: false,
      status: 400,
      error: "INVALID_PATH",
      message: `Disallowed URI scheme in file path: "${path}"`,
    };
  }
  if (hasGitPathSegment(path)) {
    return {
      ok: false,
      status: 403,
      error: "SENSITIVE_FILE_BLOCKED",
      message: `Access to ".git" internal metadata is not allowed: "${path}"`,
    };
  }

  let candidate: string;
  if (isAbsoluteForPlatform(node.platform, path)) {
    candidate = normalizeRemotePath(node.platform, path);
  } else if (isAbsoluteAnyPlatformPath(path)) {
    // Absolute path for a different OS platform than the target node
    return {
      ok: false,
      status: 403,
      error: "PATH_OUTSIDE_ALLOWED_ROOTS",
      message: `Path "${path}" is incompatible with platform "${node.platform}" and outside allowedRoots`,
    };
  } else {
    if (!cwd) {
      return {
        ok: false,
        status: 400,
        error: "MISSING_CWD",
        message: "Relative file path requires cwd or a session with a working directory",
      };
    }
    if (!isAbsoluteForPlatform(node.platform, cwd)) {
      return {
        ok: false,
        status: 400,
        error: "INVALID_PATH",
        message: `cwd "${cwd}" must be an absolute path for platform "${node.platform}"`,
      };
    }
    candidate = normalizeRemotePath(node.platform, joinRemotePath(node.platform, cwd, path));
  }

  if (hasGitPathSegment(candidate)) {
    return {
      ok: false,
      status: 403,
      error: "SENSITIVE_FILE_BLOCKED",
      message: `Access to ".git" internal metadata is not allowed: "${path}"`,
    };
  }

  const rootCheck = resolvePreviewAllowedRoots(ctx, node, candidate);
  if (!rootCheck.allowed) {
    return {
      ok: false,
      status: 403,
      error: "PATH_OUTSIDE_ALLOWED_ROOTS",
      message: `Path "${path}" is outside allowedRoots for node "${node.id}".`,
    };
  }

  return {
    ok: true,
    path,
    ...(cwd ? { cwd } : {}),
    ...(rootCheck.baseRoots ? { baseRoots: rootCheck.baseRoots } : {}),
    bestRootLength: rootCheck.bestRootLength,
  };
}

interface AuthorizedFileTarget {
  node: NodeRecord;
  authz: AuthorizedPathResult;
}

function resolveAuthorizedFileTargets(
  ctx: HubContext,
  primaryNodeId: string,
  rawPath: string,
  rawCwd: string | undefined,
  allowCrossNodeFallback: boolean,
):
  | { ok: true; targets: AuthorizedFileTarget[] }
  | { ok: false; status: 400 | 403 | 404; error: string; message: string } {
  const primaryNode = ctx.orchestrator.getNode(primaryNodeId);
  if (!primaryNode) {
    return {
      ok: false,
      status: 404,
      error: "NODE_NOT_FOUND",
      message: `Unknown node: ${primaryNodeId}`,
    };
  }

  const primaryAuthz = validateAndAuthorizePath(ctx, primaryNode, rawPath, rawCwd);
  if (primaryAuthz.ok) {
    return {
      ok: true,
      targets: [{ node: primaryNode, authz: primaryAuthz }],
    };
  }

  if (
    !allowCrossNodeFallback ||
    primaryAuthz.status !== 403 ||
    primaryAuthz.error !== "PATH_OUTSIDE_ALLOWED_ROOTS" ||
    !isAbsoluteAnyPlatformPath(rawPath)
  ) {
    return primaryAuthz;
  }

  const candidates: AuthorizedFileTarget[] = [];
  for (const candidateNode of ctx.orchestrator.listNodes()) {
    if (candidateNode.id === primaryNode.id) continue;
    if (candidateNode.status !== "online" || !ctx.nodeBridge.isNodeConnected(candidateNode.id)) {
      continue;
    }
    const candAuthz = validateAndAuthorizePath(ctx, candidateNode, rawPath, undefined);
    if (candAuthz.ok) {
      candidates.push({ node: candidateNode, authz: candAuthz });
    }
  }

  if (candidates.length === 0) {
    return primaryAuthz;
  }

  candidates.sort((a, b) => {
    if (b.authz.bestRootLength !== a.authz.bestRootLength) {
      return b.authz.bestRootLength - a.authz.bestRootLength;
    }
    return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
  });

  return { ok: true, targets: candidates };
}

function mapFilePreviewRpcError(
  err: unknown,
): { status: 400 | 403 | 404 | 413 | 503; body: { error: string; message: string } } | null {
  if (err instanceof NodeNotConnectedError) {
    return { status: 503, body: { error: "NODE_OFFLINE", message: err.message } };
  }
  if (err instanceof Error) {
    const msg = err.message;
    if (/\bPATH_OUTSIDE_ALLOWED_ROOTS\b|outside\s+allowed\s*roots/i.test(msg)) {
      return { status: 403, body: { error: "PATH_OUTSIDE_ALLOWED_ROOTS", message: msg } };
    }
    if (/\bSENSITIVE_FILE_BLOCKED\b/i.test(msg)) {
      return { status: 403, body: { error: "SENSITIVE_FILE_BLOCKED", message: msg } };
    }
    if (/\bFILE_NOT_FOUND\b|\bENOENT\b|no such file/i.test(msg)) {
      return { status: 404, body: { error: "FILE_NOT_FOUND", message: msg } };
    }
    if (/\bFILE_TOO_LARGE\b/i.test(msg)) {
      return { status: 413, body: { error: "FILE_TOO_LARGE", message: msg } };
    }
    if (/\bNOT_A_FILE\b|\bINVALID_PATH\b|not a regular file/i.test(msg)) {
      const code = /\bNOT_A_FILE\b|not a regular file/i.test(msg) ? "NOT_A_FILE" : "INVALID_PATH";
      return { status: 400, body: { error: code, message: msg } };
    }
  }
  return null;
}

function resolveSessionPreviewContext(ctx: HubContext, sessionId: string, explicitCwd?: string) {
  const session = ctx.orchestrator.getSession(sessionId);
  if (!session) return null;
  const project = session.projectId ? ctx.orchestrator.getProject(session.projectId) : null;
  const bot = ctx.orchestrator.getBot(session.botId);
  const effectiveCwd =
    explicitCwd?.trim() ||
    session.worktreePath?.trim() ||
    ctx.sessionLastCwd.get(session.id)?.trim() ||
    project?.repoPath?.trim() ||
    bot?.homeDir?.trim() ||
    undefined;
  return {
    nodeId: session.nodeId,
    cwd: effectiveCwd,
  };
}

/**
 * Registers universal node-wide & session-scoped file preview, raw binary streaming,
 * and controlled external-editor open routes with strict `allowedRoots` + security headers.
 */
export function registerFilesPreviewRoutes(app: Hono, ctx: HubContext): void {
  const handlePreview = async (
    c: Context,
    nodeId: string,
    rawPath: string,
    rawCwd: string | undefined,
    rawUrlPrefix: string,
    allowCrossNodeFallback: boolean,
  ): Promise<Response> => {
    c.header("X-Content-Type-Options", "nosniff");
    const resolvedTargets = resolveAuthorizedFileTargets(
      ctx,
      nodeId,
      rawPath,
      rawCwd,
      allowCrossNodeFallback,
    );
    if (!resolvedTargets.ok) {
      return c.json(
        { error: resolvedTargets.error, message: resolvedTargets.message },
        resolvedTargets.status,
      );
    }

    const { targets } = resolvedTargets;
    let lastNotFound: { status: 404; body: { error: string; message: string } } | null = null;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      try {
        const res = await ctx.nodeBridge.callNodeRpc<NodeFilePreviewRpcResult>(
          target.node.id,
          "fs.read_preview",
          {
            path: target.authz.path,
            ...(target.authz.cwd ? { cwd: target.authz.cwd } : {}),
            ...(target.authz.baseRoots ? { allowedBaseRoots: target.authz.baseRoots } : {}),
            mode: "preview",
          },
          { priority: "normal", timeoutMs: 15_000 },
        );
        const effectiveRawPrefix =
          target.node.id === nodeId
            ? rawUrlPrefix
            : `/api/v1/nodes/${encodeURIComponent(target.node.id)}/files/raw`;
        const rawUrl = `${effectiveRawPrefix}?path=${encodeURIComponent(res.path)}`;
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            nodeId: target.node.id,
            ...res,
            rawUrl,
          },
          200,
        );
      } catch (err) {
        const mapped = mapFilePreviewRpcError(err);
        if (mapped) {
          if (
            mapped.status === 404 &&
            mapped.body.error === "FILE_NOT_FOUND" &&
            i < targets.length - 1
          ) {
            lastNotFound = { status: 404, body: mapped.body };
            continue;
          }
          return c.json(mapped.body, mapped.status);
        }
        throw err;
      }
    }

    return c.json(
      lastNotFound?.body ?? { error: "FILE_NOT_FOUND", message: `File not found: ${rawPath}` },
      404,
    );
  };

  const handleRaw = async (
    c: Context,
    nodeId: string,
    rawPath: string,
    rawCwd: string | undefined,
    forceDownload: boolean,
    allowCrossNodeFallback: boolean,
  ): Promise<Response> => {
    c.header("X-Content-Type-Options", "nosniff");
    const resolvedTargets = resolveAuthorizedFileTargets(
      ctx,
      nodeId,
      rawPath,
      rawCwd,
      allowCrossNodeFallback,
    );
    if (!resolvedTargets.ok) {
      return c.json(
        { error: resolvedTargets.error, message: resolvedTargets.message },
        resolvedTargets.status,
      );
    }

    const { targets } = resolvedTargets;
    let lastNotFound: { status: 404; body: { error: string; message: string } } | null = null;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      try {
        const res = await ctx.nodeBridge.callNodeRpc<NodeFilePreviewRpcResult>(
          target.node.id,
          "fs.read_preview",
          {
            path: target.authz.path,
            ...(target.authz.cwd ? { cwd: target.authz.cwd } : {}),
            ...(target.authz.baseRoots ? { allowedBaseRoots: target.authz.baseRoots } : {}),
            mode: "raw",
          },
          { priority: "normal", timeoutMs: 25_000 },
        );
        const bytes = Buffer.from(res.rawBase64 ?? "", "base64");
        const baseMime = normalizeMimeBase(res.mimeType || "application/octet-stream");
        const canInline = !forceDownload && SAFE_RAW_INLINE_MIMES.has(baseMime);
        const safeName = sanitizeDownloadFilename(res.name, "file");
        const contentType = canInline
          ? baseMime === "text/plain" || baseMime === "text/markdown"
            ? `${baseMime}; charset=utf-8`
            : baseMime
          : "application/octet-stream";

        c.header("Content-Type", contentType);
        c.header("Content-Length", String(bytes.byteLength));
        c.header("Content-Security-Policy", "default-src 'none'; sandbox");
        c.header("X-Content-Type-Options", "nosniff");
        c.header("Cache-Control", "private, no-store");
        c.header(
          "Content-Disposition",
          canInline
            ? `inline; filename="${safeName}"`
            : `attachment; filename="${safeName}"`,
        );
        return c.body(new Uint8Array(bytes), 200);
      } catch (err) {
        const mapped = mapFilePreviewRpcError(err);
        if (mapped) {
          if (
            mapped.status === 404 &&
            mapped.body.error === "FILE_NOT_FOUND" &&
            i < targets.length - 1
          ) {
            lastNotFound = { status: 404, body: mapped.body };
            continue;
          }
          return c.json(mapped.body, mapped.status);
        }
        throw err;
      }
    }

    return c.json(
      lastNotFound?.body ?? { error: "FILE_NOT_FOUND", message: `File not found: ${rawPath}` },
      404,
    );
  };

  const handleOpenExternal = async (
    c: Context,
    nodeId: string,
    body: {
      path?: unknown;
      cwd?: unknown;
      app?: unknown;
      line?: unknown;
      column?: unknown;
    },
    allowCrossNodeFallback: boolean,
    fallbackCwd?: string,
  ): Promise<Response> => {
    c.header("X-Content-Type-Options", "nosniff");
    const rawPath = typeof body.path === "string" ? body.path : "";
    const rawCwd =
      typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : fallbackCwd;
    const resolvedTargets = resolveAuthorizedFileTargets(
      ctx,
      nodeId,
      rawPath,
      rawCwd,
      allowCrossNodeFallback,
    );
    if (!resolvedTargets.ok) {
      return c.json(
        { error: resolvedTargets.error, message: resolvedTargets.message },
        resolvedTargets.status,
      );
    }
    const app = body.app === "vscode" ? "vscode" : "default";
    const line =
      typeof body.line === "number" && Number.isFinite(body.line) && body.line >= 1
        ? Math.trunc(body.line)
        : undefined;
    const column =
      typeof body.column === "number" && Number.isFinite(body.column) && body.column >= 1
        ? Math.trunc(body.column)
        : undefined;

    const { targets } = resolvedTargets;
    let lastNotFound: { status: 404; body: { error: string; message: string } } | null = null;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      try {
        const res = await ctx.nodeBridge.callNodeRpc<NodeFileOpenExternalRpcResult>(
          target.node.id,
          "fs.open_external",
          {
            path: target.authz.path,
            ...(target.authz.cwd ? { cwd: target.authz.cwd } : {}),
            ...(target.authz.baseRoots ? { allowedBaseRoots: target.authz.baseRoots } : {}),
            app,
            ...(line !== undefined ? { line } : {}),
            ...(column !== undefined ? { column } : {}),
          },
          { priority: "control", timeoutMs: 10_000 },
        );
        return c.json({ nodeId: target.node.id, ...res }, 200);
      } catch (err) {
        const mapped = mapFilePreviewRpcError(err);
        if (mapped) {
          if (
            mapped.status === 404 &&
            mapped.body.error === "FILE_NOT_FOUND" &&
            i < targets.length - 1
          ) {
            lastNotFound = { status: 404, body: mapped.body };
            continue;
          }
          return c.json(mapped.body, mapped.status);
        }
        throw err;
      }
    }

    return c.json(
      lastNotFound?.body ?? { error: "FILE_NOT_FOUND", message: `File not found: ${rawPath}` },
      404,
    );
  };

  // Node-scoped universal file preview routes (strictly bound to :nodeId — no cross-node routing)
  app.get("/api/v1/nodes/:nodeId/files/preview", async (c) => {
    const nodeId = c.req.param("nodeId");
    const rawPath = c.req.query("path") ?? "";
    const rawCwd = c.req.query("cwd") ?? undefined;
    return await handlePreview(
      c,
      nodeId,
      rawPath,
      rawCwd,
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/files/raw`,
      false,
    );
  });

  app.get("/api/v1/nodes/:nodeId/files/raw", async (c) => {
    const nodeId = c.req.param("nodeId");
    const rawPath = c.req.query("path") ?? "";
    const rawCwd = c.req.query("cwd") ?? undefined;
    const download = c.req.query("download") === "1" || c.req.query("download") === "true";
    return await handleRaw(c, nodeId, rawPath, rawCwd, download, false);
  });

  app.post("/api/v1/nodes/:nodeId/files/open", async (c) => {
    const nodeId = c.req.param("nodeId");
    const parsedObj = await parseJsonObjectBody(c);
    if (!parsedObj.ok) return parsedObj.response;
    const validated = FileOpenExternalBodySchema.safeParse(parsedObj.value);
    if (!validated.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: validated.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }
    return await handleOpenExternal(c, nodeId, validated.data, false);
  });

  // Session-scoped universal file preview routes (works with or without a git worktree,
  // and auto-routes cross-node absolute paths to matching online nodes)
  app.get("/api/v1/sessions/:id/files/preview", async (c) => {
    const sessionId = c.req.param("id");
    const resolved = resolveSessionPreviewContext(ctx, sessionId, c.req.query("cwd") ?? undefined);
    if (!resolved) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const rawPath = c.req.query("path") ?? "";
    return await handlePreview(
      c,
      resolved.nodeId,
      rawPath,
      resolved.cwd,
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/raw`,
      true,
    );
  });

  app.get("/api/v1/sessions/:id/files/raw", async (c) => {
    const sessionId = c.req.param("id");
    const resolved = resolveSessionPreviewContext(ctx, sessionId, c.req.query("cwd") ?? undefined);
    if (!resolved) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const rawPath = c.req.query("path") ?? "";
    const download = c.req.query("download") === "1" || c.req.query("download") === "true";
    return await handleRaw(c, resolved.nodeId, rawPath, resolved.cwd, download, true);
  });

  app.post("/api/v1/sessions/:id/files/open", async (c) => {
    const sessionId = c.req.param("id");
    const parsedObj = await parseJsonObjectBody(c);
    if (!parsedObj.ok) return parsedObj.response;
    const validated = FileOpenExternalBodySchema.safeParse(parsedObj.value);
    if (!validated.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: validated.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }
    const explicitCwd = typeof validated.data.cwd === "string" ? validated.data.cwd : undefined;
    const resolved = resolveSessionPreviewContext(ctx, sessionId, explicitCwd);
    if (!resolved) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    return await handleOpenExternal(c, resolved.nodeId, validated.data, true, resolved.cwd);
  });
}
