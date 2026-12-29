import { posix, win32 } from "node:path";
import { GuardrailError } from "@nous/core-engine";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

export function normalizeRemotePath(platform: string, p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    const norm = win32.normalize(trimmed.replaceAll("/", "\\"));
    if (/^[a-zA-Z]:\\$/.test(norm)) return norm;
    const stripped = norm.replace(/\\+$/, "");
    return stripped || "\\";
  }
  const norm = posix.normalize(trimmed);
  if (norm === "/") return "/";
  const stripped = norm.replace(/\/+$/, "");
  return stripped || "/";
}

export function dirnameRemotePath(platform: string, p: string): string {
  const norm = normalizeRemotePath(platform, p);
  const sepChar = platform === "win32" ? "\\" : "/";
  if (platform === "win32" && /^[a-zA-Z]:\\$/.test(norm)) return norm;
  const idx = norm.lastIndexOf(sepChar);
  if (idx <= 0) return platform === "win32" ? norm : "/";
  if (platform === "win32" && idx === 2 && /^[a-zA-Z]:\\/.test(norm)) {
    return `${norm.slice(0, 2)}\\`;
  }
  return norm.slice(0, idx);
}

export function joinRemotePath(platform: string, ...parts: string[]): string {
  const sepChar = platform === "win32" ? "\\" : "/";
  return parts
    .map((part, idx) => {
      const p = platform === "win32" ? part.replaceAll("/", "\\") : part.replaceAll("\\", "/");
      if (idx === 0) return p.replace(/[\\/]+$/, "");
      return p.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((p) => p.length > 0)
    .join(sepChar);
}

export function hasGitPathSegment(p: string): boolean {
  return p
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

export function isUnderRemoteRoot(platform: string, candidate: string, roots: string[]): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  if (roots.length === 0) return true;
  const normCand = normalizeRemotePath(platform, candidate);
  if (!normCand) return false;
  const cmpCand = platform === "win32" ? normCand.toLowerCase() : normCand;
  return roots.some((root) => {
    if (!root || root.includes("\0")) return false;
    const normRoot = normalizeRemotePath(platform, root);
    if (!normRoot) return false;
    const cmpRoot = platform === "win32" ? normRoot.toLowerCase() : normRoot;
    if (platform === "win32") {
      if (cmpRoot.endsWith("\\")) {
        return cmpCand === cmpRoot || cmpCand.startsWith(cmpRoot);
      }
      return cmpCand === cmpRoot || cmpCand.startsWith(`${cmpRoot}\\`);
    }
    if (cmpRoot === "/") {
      return cmpCand.startsWith("/");
    }
    return cmpCand === cmpRoot || cmpCand.startsWith(`${cmpRoot}/`);
  });
}

export function isPathPlatformCompatible(platform: string, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (platform === "win32") {
    // Reject obvious POSIX absolute paths (e.g. /Users/foo or /home/foo) sent to a Windows node
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      return false;
    }
    return true;
  }
  // Reject obvious Windows drive-letter or UNC paths sent to a POSIX node
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return false;
  }
  return true;
}

export function isAbsoluteRemotePath(platform: string, rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  }
  return trimmed.startsWith("/");
}

/**
 * Returns true if `rawPath` resolves to a filesystem root (`/`, `C:\`, `C:/`, `\`, `\\`, or UNC share root `\\server\share`).
 */
export function isFilesystemRootPath(platform: string, rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  // Catch raw Windows/UNC root patterns regardless of declared platform
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) return true;
  if (/^\\\\(?:[^\\]+(?:\\[^\\]+)?)?[\\/]*$/.test(trimmed)) return true;
  if (/^\/+$/.test(trimmed)) return true;

  const norm = normalizeRemotePath(platform, trimmed);
  if (!norm) return false;
  if (platform === "win32") {
    if (norm === "\\" || norm === "\\\\") return true;
    if (/^[a-zA-Z]:\\?$/.test(norm)) return true;
    if (/^\\\\[^\\]+(?:\\[^\\]+)?$/.test(norm)) return true;
    return false;
  }
  return norm === "/";
}

export function slugifyBranchSegment(input: string, maxLen = 48): string {
  const limit = Math.max(1, Math.trunc(maxLen));
  let clean = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, limit)
    .replace(/^[._-]+|[._-]+$/g, "");
  while (clean.endsWith(".lock")) {
    clean = clean.slice(0, -".lock".length).replace(/^[._-]+|[._-]+$/g, "");
  }
  return clean || `wt-${Date.now().toString(36).slice(-Math.min(limit, 8))}`;
}

export function assertSafeGitRef(ref: string, label = "git ref"): string {
  if (typeof ref !== "string") {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label}: expected a string`);
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label}: must not be empty`);
  }
  if (ref !== trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label}: must not contain whitespace, newlines, or control characters`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label} "${trimmed}": must not start with "-"`,
    );
  }
  const segments = trimmed.split("/");
  if (
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("\\") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    segments.some((seg) => seg.startsWith(".") || seg.endsWith(".") || seg.endsWith(".lock"))
  ) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label} "${trimmed}": contains disallowed ref syntax or traversal pattern`,
    );
  }
  return trimmed;
}

export function classifyNodeFsRpcError(
  err: unknown,
  opts?: { notFoundCode?: string },
): { status: 400 | 403 | 404 | 503; body: { error: string; message: string } } | null {
  if (err instanceof NodeNotConnectedError) {
    return { status: 503, body: { error: "NODE_OFFLINE", message: err.message } };
  }
  if (err instanceof GuardrailError) {
    const status: 400 | 403 | 404 | 503 =
      err.code === "NODE_OFFLINE"
        ? 503
        : err.code === "SENSITIVE_FILE_BLOCKED"
          ? 403
          : err.code.endsWith("_NOT_FOUND")
            ? 404
            : 400;
    return { status, body: { error: err.code, message: err.message } };
  }
  if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } };
  }
  if (err instanceof Error) {
    const msg = err.message;
    const errCode = (err as { code?: unknown }).code;
    if (errCode === "SENSITIVE_FILE_BLOCKED" || /\bSENSITIVE_FILE_BLOCKED\b/i.test(msg)) {
      return { status: 403, body: { error: "SENSITIVE_FILE_BLOCKED", message: msg } };
    }
    if (
      errCode === "READ_ONLY_ROOT" ||
      errCode === "READONLY_ROOT_FORBIDDEN" ||
      /\b(?:READ_ONLY_ROOT|READONLY_ROOT_FORBIDDEN)\b/i.test(msg)
    ) {
      return { status: 403, body: { error: "READ_ONLY_ROOT", message: msg } };
    }
    if (
      /invalid\s+(?:baseRef|fromRef|toRef|git\s+ref|refName|branch|reference|commitSha)|unknown\s+revision|bad\s+revision|ambiguous\s+argument|not\s+a\s+valid\s+object\s+name|not\s+a\s+tree\s+object/i.test(
        msg,
      )
    ) {
      return { status: 400, body: { error: "INVALID_GIT_REF", message: msg } };
    }
    if (/outside\s+allowed\s*roots|allowedRoots|PATH_OUTSIDE_ALLOWED_ROOTS/i.test(msg)) {
      return { status: 400, body: { error: "PATH_OUTSIDE_ALLOWED_ROOTS", message: msg } };
    }
    if (
      /path\s+escape|escapes\s+.*root|traversal|\.\.\s*segment|absolute\s+path|invalid\s+(?:rel)?path|\.git\b.*(?:denied|forbidden|blocked|not allowed)|symlink.*(?:escape|outside|dangling)/i.test(
        msg,
      )
    ) {
      return { status: 400, body: { error: "INVALID_PATH", message: msg } };
    }
    if (
      /\bENOENT\b|no such file or directory|does not exist|not exist|not a git repository|not a directory|\bENOTDIR\b|\bEISDIR\b|cannot change to|path not found|not a regular file/i.test(
        msg,
      )
    ) {
      return {
        status: 400,
        body: { error: opts?.notFoundCode ?? "INVALID_WORKTREE_PATH", message: msg },
      };
    }
  }
  return null;
}
