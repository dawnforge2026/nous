import { existsSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface AllowedRootsCheckOptions {
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  realpath?: (p: string) => string;
}

function isWindowsPathStyle(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/**
 * Canonicalizes `rawPath` by resolving symlinks on the deepest existing ancestor
 * (so non-existent target paths like `worktree.create` destinations are still protected
 * against symlinked parent directory escapes and macOS `/var` -> `/private/var` aliasing).
 */
export function resolveCanonicalPath(
  rawPath: string,
  opts: AllowedRootsCheckOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const realpath = opts.realpath ?? realpathSync;
  const useWin = isWindowsPathStyle(rawPath, platform);
  const pathMod = useWin ? win32 : posix;

  const abs = pathMod.resolve(rawPath);
  const tail: string[] = [];
  let cursor = abs;

  while (true) {
    if (exists(cursor)) {
      let realCursor = cursor;
      try {
        realCursor = realpath(cursor);
      } catch {
        realCursor = cursor;
      }
      return tail.length > 0 ? pathMod.join(realCursor, ...tail) : realCursor;
    }
    const parent = pathMod.dirname(cursor);
    if (parent === cursor) {
      // Reached filesystem root without existing directory (e.g. simulated drive in unit tests)
      return tail.length > 0 ? pathMod.join(cursor, ...tail) : cursor;
    }
    tail.unshift(pathMod.basename(cursor));
    cursor = parent;
  }
}

function isCanonicalPathEqualOrInside(
  candidate: string,
  root: string,
  platform: NodeJS.Platform,
): boolean {
  const useWin = isWindowsPathStyle(candidate, platform) || isWindowsPathStyle(root, platform);
  const pathMod = useWin ? win32 : posix;
  const cmpRoot = useWin ? root.toLowerCase() : root;
  const cmpTarget = useWin ? candidate.toLowerCase() : candidate;
  const rel = pathMod.relative(cmpRoot, cmpTarget);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${pathMod.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !pathMod.isAbsolute(rel) &&
      !/^[a-zA-Z]:/.test(rel))
  );
}

/**
 * Computes the effective authorized symlink roots for `repo.list_files` / `repo.read_file` by
 * intersecting `nodeAllowedRoots` with `allowedBaseRoots` (when provided).
 *
 * - Returns `undefined` (fail closed to `repoRoot`-only symlinks) when `allowedBaseRoots` is
 *   explicitly empty (`[]`) or when neither list authorizes any root.
 * - When `allowedBaseRoots` is omitted, returns non-empty `nodeAllowedRoots`.
 * - When both are non-empty, returns canonical directory intersections so symlinks can never
 *   exceed either boundary.
 */
export function resolveAuthorizedSymlinkRoots(
  nodeAllowedRoots: string[],
  allowedBaseRoots?: string[],
  opts: AllowedRootsCheckOptions = {},
): string[] | undefined {
  const cleanNode = nodeAllowedRoots.map((r) => r.trim()).filter(Boolean);
  if (allowedBaseRoots === undefined) {
    return cleanNode.length > 0 ? cleanNode : undefined;
  }
  const cleanBase = allowedBaseRoots.map((r) => r.trim()).filter(Boolean);
  if (cleanBase.length === 0) {
    return undefined;
  }
  if (cleanNode.length === 0) {
    return cleanBase;
  }

  const platform = opts.platform ?? process.platform;
  const normNode = cleanNode.map((r) => resolveCanonicalPath(r, opts));
  const normBase = cleanBase.map((r) => resolveCanonicalPath(r, opts));
  const intersected: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (dir: string) => {
    const useWin = isWindowsPathStyle(dir, platform);
    const key = useWin ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      intersected.push(dir);
    }
  };

  for (const baseRoot of normBase) {
    for (const nodeRoot of normNode) {
      if (isCanonicalPathEqualOrInside(baseRoot, nodeRoot, platform)) {
        pushUnique(baseRoot);
      } else if (isCanonicalPathEqualOrInside(nodeRoot, baseRoot, platform)) {
        pushUnique(nodeRoot);
      }
    }
  }

  return intersected.length > 0 ? intersected : undefined;
}

/**
 * Enforces that `targetPath` lies within at least one directory in `allowedRoots`.
 * - No-op when `allowedRoots` is empty (unrestricted mode).
 * - Resolves symlinks via `realpathSync` on the deepest existing ancestor of both root and target.
 * - Rejects sibling prefix bypasses (e.g. `/work-evil` vs `/work`), traversal (`..`),
 *   symlink escapes, and cross-drive Windows paths with `PATH_OUTSIDE_ALLOWED_ROOTS`.
 */
export function assertPathWithinAllowedRoots(
  targetPath: string,
  allowedRoots: string[],
  opts: AllowedRootsCheckOptions = {},
): string {
  const cleanRoots = allowedRoots.map((r) => r.trim()).filter(Boolean);
  if (cleanRoots.length === 0) {
    return targetPath;
  }

  const platform = opts.platform ?? process.platform;
  const normTarget = resolveCanonicalPath(targetPath, opts);

  for (const root of cleanRoots) {
    const normRoot = resolveCanonicalPath(root, opts);
    if (isCanonicalPathEqualOrInside(normTarget, normRoot, platform)) {
      return normTarget;
    }
  }

  throw new Error(
    `PATH_OUTSIDE_ALLOWED_ROOTS: "${targetPath}" is outside allowedRoots [${cleanRoots.join(", ")}]`,
  );
}
