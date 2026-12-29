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
  const targetIsWin = isWindowsPathStyle(normTarget, platform);

  for (const root of cleanRoots) {
    const normRoot = resolveCanonicalPath(root, opts);
    const useWin = targetIsWin || isWindowsPathStyle(normRoot, platform);
    const pathMod = useWin ? win32 : posix;

    const cmpRoot = useWin ? normRoot.toLowerCase() : normRoot;
    const cmpTarget = useWin ? normTarget.toLowerCase() : normTarget;
    const rel = pathMod.relative(cmpRoot, cmpTarget);

    if (
      rel === "" ||
      (rel !== ".." &&
        !rel.startsWith(`..${pathMod.sep}`) &&
        !rel.startsWith("../") &&
        !rel.startsWith("..\\") &&
        !pathMod.isAbsolute(rel) &&
        !/^[a-zA-Z]:/.test(rel))
    ) {
      return normTarget;
    }
  }

  throw new Error(
    `PATH_OUTSIDE_ALLOWED_ROOTS: "${targetPath}" is outside allowedRoots [${cleanRoots.join(", ")}]`,
  );
}
