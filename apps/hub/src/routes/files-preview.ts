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

function resolvePreviewAllowedRoots(
  ctx: HubContext,
  node: NodeRecord,
  candidatePath: string,
): { allowed: boolean; baseRoots?: string[] } {
  if (!isPathPlatformCompatible(node.platform, candidatePath)) {
    return { allowed: false };
  }
  if (node.allowedRoots.length > 0) {
    return { allowed: isUnderRemoteRoot(node.platform, candidatePath, node.allowedRoots) };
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
  for (const root of knownRoots) {
    if (!isUnderRemoteRoot(node.platform, candidatePath, [root])) continue;
    const norm = normalizeRemotePath(node.platform, root);
    const key = node.platform === "win32" ? norm.toLowerCase() : norm;
    if (norm && !seen.has(key)) {
      seen.add(key);
      matchedRoots.push(norm);
    }
  }
  if (matchedRoots.length === 0) {
    return { allowed: false };
  }
  return { allowed: true, baseRoots: matchedRoots };
}

function validateAndAuthorizePath(
  ctx: HubContext,
  node: NodeRecord,
  rawPath: string,
  rawCwd?: string,
):
  | {
      ok: true;
      path: string;
      cwd?: string;
      baseRoots?: string[];
    }
  | {
      ok: false;
      status: 400 | 403;
      error: string;
      message: string;
    } {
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

  let candidate: string;
  if (isAbsoluteForPlatform(node.platform, path)) {
    candidate = normalizeRemotePath(node.platform, path);
  } else if (/^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/")) {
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

  if (hasGitPathSegment(path) || hasGitPathSegment(candidate)) {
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
  };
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
  ): Promise<Response> => {
    c.header("X-Content-Type-Options", "nosniff");
    const node = ctx.orchestrator.getNode(nodeId);
    if (!node) {
      return c.json(
        { error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` },
        404,
      );
    }
    const authz = validateAndAuthorizePath(ctx, node, rawPath, rawCwd);
    if (!authz.ok) {
      return c.json(
        { error: authz.error, message: authz.message },
        authz.status,
      );
    }

    try {
      const res = await ctx.nodeBridge.callNodeRpc<NodeFilePreviewRpcResult>(
        nodeId,
        "fs.read_preview",
        {
          path: authz.path,
          ...(authz.cwd ? { cwd: authz.cwd } : {}),
          ...(authz.baseRoots ? { allowedBaseRoots: authz.baseRoots } : {}),
          mode: "preview",
        },
        { priority: "normal", timeoutMs: 15_000 },
      );
      const rawUrl = `${rawUrlPrefix}?path=${encodeURIComponent(res.path)}`;
      c.header("Cache-Control", "private, no-store");
      return c.json(
        {
          nodeId,
          ...res,
          rawUrl,
        },
        200,
      );
    } catch (err) {
      const mapped = mapFilePreviewRpcError(err);
      if (mapped) {
        return c.json(mapped.body, mapped.status);
      }
      throw err;
    }
  };

  const handleRaw = async (
    c: Context,
    nodeId: string,
    rawPath: string,
    rawCwd: string | undefined,
    forceDownload: boolean,
  ): Promise<Response> => {
    c.header("X-Content-Type-Options", "nosniff");
    const node = ctx.orchestrator.getNode(nodeId);
    if (!node) {
      return c.json(
        { error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` },
        404,
      );
    }
    const authz = validateAndAuthorizePath(ctx, node, rawPath, rawCwd);
    if (!authz.ok) {
      return c.json(
        { error: authz.error, message: authz.message },
        authz.status,
      );
    }

    try {
      const res = await ctx.nodeBridge.callNodeRpc<NodeFilePreviewRpcResult>(
        nodeId,
        "fs.read_preview",
        {
          path: authz.path,
          ...(authz.cwd ? { cwd: authz.cwd } : {}),
          ...(authz.baseRoots ? { allowedBaseRoots: authz.baseRoots } : {}),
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
        return c.json(mapped.body, mapped.status);
      }
      throw err;
    }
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
    fallbackCwd?: string,
  ): Promise<Response> => {
    c.header("X-Content-Type-Options", "nosniff");
    const node = ctx.orchestrator.getNode(nodeId);
    if (!node) {
      return c.json(
        { error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` },
        404,
      );
    }
    const rawPath = typeof body.path === "string" ? body.path : "";
    const rawCwd =
      typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : fallbackCwd;
    const authz = validateAndAuthorizePath(ctx, node, rawPath, rawCwd);
    if (!authz.ok) {
      return c.json(
        { error: authz.error, message: authz.message },
        authz.status,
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

    try {
      const res = await ctx.nodeBridge.callNodeRpc<NodeFileOpenExternalRpcResult>(
        nodeId,
        "fs.open_external",
        {
          path: authz.path,
          ...(authz.cwd ? { cwd: authz.cwd } : {}),
          ...(authz.baseRoots ? { allowedBaseRoots: authz.baseRoots } : {}),
          app,
          ...(line !== undefined ? { line } : {}),
          ...(column !== undefined ? { column } : {}),
        },
        { priority: "control", timeoutMs: 10_000 },
      );
      return c.json(res, 200);
    } catch (err) {
      const mapped = mapFilePreviewRpcError(err);
      if (mapped) {
        return c.json(mapped.body, mapped.status);
      }
      throw err;
    }
  };

  // Node-scoped universal file preview routes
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
    );
  });

  app.get("/api/v1/nodes/:nodeId/files/raw", async (c) => {
    const nodeId = c.req.param("nodeId");
    const rawPath = c.req.query("path") ?? "";
    const rawCwd = c.req.query("cwd") ?? undefined;
    const download = c.req.query("download") === "1" || c.req.query("download") === "true";
    return await handleRaw(c, nodeId, rawPath, rawCwd, download);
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
    return await handleOpenExternal(c, nodeId, validated.data);
  });

  // Session-scoped universal file preview routes (works with or without a git worktree!)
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
    return await handleRaw(c, resolved.nodeId, rawPath, resolved.cwd, download);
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
    return await handleOpenExternal(c, resolved.nodeId, validated.data, resolved.cwd);
  });
}
