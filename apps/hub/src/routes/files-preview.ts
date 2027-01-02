import { createHmac } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { NodeRecord } from "@nous/core-engine";
import { timingSafeTokenEqual } from "../auth.js";
import type { HubContext } from "../context.js";
import {
  INTERNAL_RELAY_DEVICE_HEADER,
  INTERNAL_RELAY_PEER_HEADER,
  INTERNAL_RELAY_SECRET_HEADER,
} from "../services/relay-tunnel.js";
import {
  DIRECT_MEDIA_STREAM_CHUNK_BYTES,
  INLINE_SAFE_AUDIO_MIMES,
  INLINE_SAFE_VIDEO_ARTIFACT_MIMES,
  MAX_MEDIA_STREAM_CHUNK_BYTES,
  RELAY_MEDIA_STREAM_CHUNK_BYTES,
  normalizeMimeBase,
  parseJsonObjectBody,
  parseSingleByteRange,
  resolveMediaStreamChunkBytes,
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

export type FilePreviewKind =
  | "markdown"
  | "text"
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "binary";

export const DEFAULT_FILE_MEDIA_TOKEN_TTL_MS = 10 * 60_000; // 10 minutes
export const FILE_RAW_STREAM_CHUNK_BYTES = DIRECT_MEDIA_STREAM_CHUNK_BYTES; // 2 MiB (direct LAN)
export const FILE_RAW_RELAY_STREAM_CHUNK_BYTES = RELAY_MEDIA_STREAM_CHUNK_BYTES; // 512 KiB (E2EE Relay)
export const MAX_FILE_RAW_STREAM_CHUNK_BYTES = MAX_MEDIA_STREAM_CHUNK_BYTES; // 4 MiB hard cap
const MAX_LEGACY_RAW_BYTES = 10 * 1024 * 1024; // 10 MiB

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
  streamable?: boolean;
  lineCount?: number;
  content?: string;
  rawBase64?: string;
}

export interface NodeFileChunkRpcResult {
  path: string;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  mimeType: string;
  size: number;
  mtimeMs: number;
  offset: number;
  length: number;
  chunkBase64: string;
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

export function getFilePreviewMediaTokenSecret(ctx: Pick<HubContext, "cookieSecret">): string {
  return `${ctx.cookieSecret}:file-preview-media`;
}

/**
 * Mints a short-lived HMAC-SHA256 media streaming token bound strictly to `(nodeId, canonicalPath, exp)`.
 */
export function signFilePreviewMediaToken(
  secret: string,
  nodeId: string,
  canonicalPath: string,
  ttlMs = DEFAULT_FILE_MEDIA_TOKEN_TTL_MS,
  nowMs = Date.now(),
): string {
  const exp = Math.trunc(nowMs + ttlMs);
  const sig = createHmac("sha256", secret)
    .update(`v1\0${nodeId}\0${canonicalPath}\0${exp}`)
    .digest("hex");
  return `v1.${exp}.${sig}`;
}

/**
 * Verifies a short-lived file preview media token against `(nodeId, canonicalPath)` and current time.
 */
export function verifyFilePreviewMediaToken(
  secret: string,
  token: string,
  nodeId: string,
  canonicalPath: string,
  nowMs = Date.now(),
): boolean {
  if (!token || !nodeId || !canonicalPath) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expStr = parts[1];
  const sig = parts[2];
  if (!expStr || !sig || !/^\d+$/.test(expStr)) return false;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp <= nowMs) return false;
  const expected = createHmac("sha256", secret)
    .update(`v1\0${nodeId}\0${canonicalPath}\0${exp}`)
    .digest("hex");
  return timingSafeTokenEqual(sig, expected);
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
  ...INLINE_SAFE_VIDEO_ARTIFACT_MIMES,
  ...INLINE_SAFE_AUDIO_MIMES,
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

  // Unified semantics: empty node.allowedRoots (`[]`) means unrestricted full filesystem access
  // (sensitive path denylist & `isSensitiveRepoFile` remain strictly enforced on the Node).
  return { allowed: true, bestRootLength: 0 };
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
): { status: 400 | 403 | 404 | 413 | 416 | 503; body: { error: string; message: string } } | null {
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
    if (/\bINVALID_RANGE\b/i.test(msg)) {
      return { status: 416, body: { error: "INVALID_RANGE", message: msg } };
    }
    if (/\bNOT_A_FILE\b|\bINVALID_PATH\b|not a regular file/i.test(msg)) {
      const code = /\bNOT_A_FILE\b|not a regular file/i.test(msg) ? "NOT_A_FILE" : "INVALID_PATH";
      return { status: 400, body: { error: code, message: msg } };
    }
  }
  return null;
}

function isUnsupportedChunkRpcError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /unknown\s+(?:rpc|method)|method\s+not\s+found|unsupported\s+rpc|unexpected\s+rpc/i.test(
    err.message,
  );
}

function hasValidControlAuthForRaw(c: Context, ctx: HubContext): boolean {
  const contextControlAuth = c.get("controlAuth" as never) as { authorized?: boolean } | undefined;
  if (contextControlAuth?.authorized) return true;
  return ctx.isControlRequestAuthorized({
    authorization: c.req.header("authorization"),
    cookie: c.req.header("cookie"),
    internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
    internalRelayPeerId: c.req.header(INTERNAL_RELAY_PEER_HEADER),
    internalRelayDeviceId: c.req.header(INTERNAL_RELAY_DEVICE_HEADER),
  });
}

function buildRawResponseHeaders(params: {
  mimeType: string;
  name: string;
  forceDownload: boolean;
}): Record<string, string> {
  const baseMime = normalizeMimeBase(params.mimeType || "application/octet-stream");
  const canInline = !params.forceDownload && SAFE_RAW_INLINE_MIMES.has(baseMime);
  const safeName = sanitizeDownloadFilename(params.name, "file");
  const contentType = canInline
    ? baseMime === "text/plain" || baseMime === "text/markdown"
      ? `${baseMime}; charset=utf-8`
      : baseMime
    : "application/octet-stream";

  return {
    "content-type": contentType,
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "accept-ranges": "bytes",
    "content-disposition": canInline
      ? `inline; filename="${safeName}"`
      : `attachment; filename="${safeName}"`,
  };
}

function buildUnsatisfiableRangeResponse(totalBytes: number): Response {
  return new Response(null, {
    status: 416,
    headers: {
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
      "accept-ranges": "bytes",
      "content-range": `bytes */${Math.max(0, totalBytes)}`,
    },
  });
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
        const isStreamableMedia =
          (res.kind === "video" || res.kind === "audio" || res.streamable === true) &&
          !res.tooLarge;
        let streamUrl: string | undefined;
        if (isStreamableMedia) {
          const mediaToken = signFilePreviewMediaToken(
            getFilePreviewMediaTokenSecret(ctx),
            target.node.id,
            res.path,
          );
          streamUrl = `${rawUrl}&mediaToken=${encodeURIComponent(mediaToken)}`;
        }
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            nodeId: target.node.id,
            ...res,
            ...(isStreamableMedia ? { streamable: true } : {}),
            rawUrl,
            ...(streamUrl ? { streamUrl } : {}),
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
    const hasControlAuth = hasValidControlAuthForRaw(c, ctx);
    const mediaToken = c.req.query("mediaToken") ?? "";
    const mediaTokenSecret = getFilePreviewMediaTokenSecret(ctx);

    if (!hasControlAuth && !mediaToken) {
      return c.json(
        { error: "UNAUTHORIZED", message: "Valid Hub API authentication or mediaToken required" },
        401,
      );
    }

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

    let targets = resolvedTargets.targets;
    if (!hasControlAuth) {
      // Pre-RPC mediaToken verification prevents unauthenticated callers from probing node files
      targets = targets.filter((t) =>
        verifyFilePreviewMediaToken(mediaTokenSecret, mediaToken, t.node.id, t.authz.path),
      );
      if (targets.length === 0) {
        return c.json(
          { error: "UNAUTHORIZED", message: "Invalid or expired mediaToken" },
          401,
        );
      }
    }

    const isHead = c.req.method.toUpperCase() === "HEAD";
    const rangeHeader = c.req.header("range");
    const isRelayRequest = Boolean(
      ctx.isTrustedRelayRequest?.({
        internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
        internalRelayPeerId: c.req.header(INTERNAL_RELAY_PEER_HEADER),
      }),
    );
    const maxChunkWindow = resolveMediaStreamChunkBytes({
      isRelay: isRelayRequest,
      relayOverrideBytes: ctx.relayMediaStreamChunkBytes,
      directOverrideBytes: ctx.directMediaStreamChunkBytes,
    });

    const readChunkWithFallback = async (
      target: AuthorizedFileTarget,
      meta: NodeFilePreviewRpcResult,
      offset: number,
      length: number,
    ): Promise<{ bytes: Buffer; totalSize: number; canonicalPath: string }> => {
      try {
        const chunk = await ctx.nodeBridge.callNodeRpc<NodeFileChunkRpcResult>(
          target.node.id,
          "fs.read_chunk",
          {
            path: meta.path,
            ...(target.authz.baseRoots ? { allowedBaseRoots: target.authz.baseRoots } : {}),
            offset,
            length,
          },
          { priority: "normal", timeoutMs: 25_000 },
        );
        return {
          bytes: Buffer.from(chunk.chunkBase64 ?? "", "base64"),
          totalSize: chunk.size ?? meta.size,
          canonicalPath: chunk.path || meta.path,
        };
      } catch (chunkErr) {
        if (isUnsupportedChunkRpcError(chunkErr) && meta.size <= MAX_LEGACY_RAW_BYTES) {
          const legacy = await ctx.nodeBridge.callNodeRpc<NodeFilePreviewRpcResult>(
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
          const allBytes = Buffer.from(legacy.rawBase64 ?? "", "base64");
          const end = Math.min(allBytes.byteLength, offset + length);
          return {
            bytes: allBytes.subarray(offset, end),
            totalSize: allBytes.byteLength,
            canonicalPath: legacy.path || meta.path,
          };
        }
        throw chunkErr;
      }
    };

    let lastNotFound: { status: 404; body: { error: string; message: string } } | null = null;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      try {
        const meta = await ctx.nodeBridge.callNodeRpc<NodeFilePreviewRpcResult>(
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

        // Post-RPC canonical path check defends against symlink swaps between signing & streaming
        if (
          !hasControlAuth &&
          !verifyFilePreviewMediaToken(mediaTokenSecret, mediaToken, target.node.id, meta.path)
        ) {
          return c.json(
            { error: "UNAUTHORIZED", message: "Invalid or expired mediaToken" },
            401,
          );
        }

        if (meta.tooLarge) {
          return c.json(
            {
              error: "FILE_TOO_LARGE",
              message: `File "${meta.name}" (${meta.size} bytes) exceeds preview limit (${meta.maxBytes} bytes)`,
            },
            413,
          );
        }

        const totalBytes = Math.max(0, Math.trunc(meta.size));
        const baseHeaders = buildRawResponseHeaders({
          mimeType: meta.mimeType,
          name: meta.name,
          forceDownload,
        });
        const parsedRange = parseSingleByteRange(rangeHeader, totalBytes);
        if (parsedRange.kind === "unsatisfiable") {
          return buildUnsatisfiableRangeResponse(totalBytes);
        }

        const isMediaStream =
          meta.kind === "video" || meta.kind === "audio" || meta.streamable === true;

        if (isHead) {
          if (parsedRange.kind === "valid") {
            const windowEnd = Math.min(parsedRange.end, parsedRange.start + maxChunkWindow - 1);
            const contentLength = Math.max(0, windowEnd - parsedRange.start + 1);
            return new Response(null, {
              status: 206,
              headers: {
                ...baseHeaders,
                "content-range": `bytes ${parsedRange.start}-${windowEnd}/${totalBytes}`,
                "content-length": String(contentLength),
              },
            });
          }
          return new Response(null, {
            status: 200,
            headers: {
              ...baseHeaders,
              "content-length": String(totalBytes),
            },
          });
        }

        if (totalBytes === 0) {
          return new Response(new Uint8Array(0), {
            status: 200,
            headers: {
              ...baseHeaders,
              "content-length": "0",
            },
          });
        }

        // Explicit or open-ended Range request: return capped <= 2 MiB 206 Partial Content via fs.read_chunk
        if (parsedRange.kind === "valid") {
          const windowEnd = Math.min(parsedRange.end, parsedRange.start + maxChunkWindow - 1);
          const readLen = windowEnd - parsedRange.start + 1;
          const { bytes, totalSize, canonicalPath } = await readChunkWithFallback(
            target,
            meta,
            parsedRange.start,
            readLen,
          );
          if (
            !hasControlAuth &&
            !verifyFilePreviewMediaToken(mediaTokenSecret, mediaToken, target.node.id, canonicalPath)
          ) {
            return c.json(
              { error: "UNAUTHORIZED", message: "Invalid or expired mediaToken" },
              401,
            );
          }
          if (bytes.byteLength === 0) {
            return buildUnsatisfiableRangeResponse(totalSize);
          }
          const actualEnd = parsedRange.start + bytes.byteLength - 1;
          return new Response(new Uint8Array(bytes), {
            status: 206,
            headers: {
              ...baseHeaders,
              "content-range": `bytes ${parsedRange.start}-${actualEnd}/${totalSize}`,
              "content-length": String(bytes.byteLength),
            },
          });
        }

        // Unranged media streaming request for files larger than a single chunk window:
        // cap the initial response at 2 MiB (206 Partial Content) so browsers / AVPlayer
        // continue with Range requests without hitting 16 MiB nodeWss or Relay limits.
        if (isMediaStream && !forceDownload && totalBytes > maxChunkWindow) {
          const { bytes, totalSize, canonicalPath } = await readChunkWithFallback(
            target,
            meta,
            0,
            maxChunkWindow,
          );
          if (
            !hasControlAuth &&
            !verifyFilePreviewMediaToken(mediaTokenSecret, mediaToken, target.node.id, canonicalPath)
          ) {
            return c.json(
              { error: "UNAUTHORIZED", message: "Invalid or expired mediaToken" },
              401,
            );
          }
          if (bytes.byteLength === 0) {
            return buildUnsatisfiableRangeResponse(totalSize);
          }
          const actualEnd = bytes.byteLength - 1;
          return new Response(new Uint8Array(bytes), {
            status: 206,
            headers: {
              ...baseHeaders,
              "content-range": `bytes 0-${actualEnd}/${totalSize}`,
              "content-length": String(bytes.byteLength),
            },
          });
        }

        // Full-file download of >10 MiB files (e.g. ?download=1 on a large video/audio):
        // stream chunk-by-chunk over fs.read_chunk without exceeding nodeWss 16 MiB frames.
        if (totalBytes > MAX_LEGACY_RAW_BYTES) {
          const first = await readChunkWithFallback(target, meta, 0, maxChunkWindow);
          if (
            !hasControlAuth &&
            !verifyFilePreviewMediaToken(
              mediaTokenSecret,
              mediaToken,
              target.node.id,
              first.canonicalPath,
            )
          ) {
            return c.json(
              { error: "UNAUTHORIZED", message: "Invalid or expired mediaToken" },
              401,
            );
          }
          const streamTotal = first.totalSize;
          let nextOffset = first.bytes.byteLength;
          let firstSent = false;
          const bodyStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (!firstSent) {
                firstSent = true;
                if (first.bytes.byteLength > 0) {
                  controller.enqueue(new Uint8Array(first.bytes));
                }
                if (nextOffset >= streamTotal || first.bytes.byteLength === 0) {
                  controller.close();
                }
                return;
              }
              if (nextOffset >= streamTotal) {
                controller.close();
                return;
              }
              try {
                const nextLen = Math.min(maxChunkWindow, streamTotal - nextOffset);
                const nextChunk = await readChunkWithFallback(target, meta, nextOffset, nextLen);
                if (nextChunk.bytes.byteLength === 0) {
                  controller.close();
                  return;
                }
                nextOffset += nextChunk.bytes.byteLength;
                controller.enqueue(new Uint8Array(nextChunk.bytes));
                if (nextOffset >= streamTotal) {
                  controller.close();
                }
              } catch (streamErr) {
                controller.error(streamErr);
              }
            },
          });
          return new Response(bodyStream, {
            status: 200,
            headers: {
              ...baseHeaders,
              "content-length": String(streamTotal),
            },
          });
        }

        // Backward-compatible path for <= 10 MiB non-ranged files (images, SVG, PDF, small downloads)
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
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            ...baseHeaders,
            "content-length": String(bytes.byteLength),
          },
        });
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

  app.on(["GET", "HEAD"], "/api/v1/nodes/:nodeId/files/raw", async (c) => {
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

  app.on(["GET", "HEAD"], "/api/v1/sessions/:id/files/raw", async (c) => {
    const sessionId = c.req.param("id");
    const resolved = resolveSessionPreviewContext(ctx, sessionId, c.req.query("cwd") ?? undefined);
    if (!resolved) {
      if (!hasValidControlAuthForRaw(c, ctx)) {
        return c.json({ error: "UNAUTHORIZED", message: "Invalid or expired mediaToken" }, 401);
      }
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
