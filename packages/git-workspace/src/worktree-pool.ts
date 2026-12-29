import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  type Stats,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  WORKTREE_POOL_MAX_SLOTS,
  WORKTREE_POOL_MIN_SLOTS,
  type CowStrategy,
  type WorktreePoolAcquireParams,
  type WorktreePoolAcquireResult,
  type WorktreePoolReleaseParams,
  type WorktreePoolReleaseResult,
  type WorktreePoolSlot,
  type WorktreePoolStatus,
  type WorktreePoolStatusParams,
  type WorktreePoolWarmupParams,
  type WorktreePoolWarmupResult,
} from "@nous/protocol";
import { assertSafeGitRef, runGit } from "./git-exec.js";
import { detectCowStrategy } from "./worktree.js";

const execFileAsync = promisify(execFile);

const POOL_STATE_FILENAME = ".nous-worktree-pool.json";
const POOL_LOCK_FILENAME = ".nous-worktree-pool.lock";
const DEFAULT_STALE_LOCK_MS = 60_000;
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const LOCKFILE_CANDIDATES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
] as const;

export type WorktreePoolErrorCode =
  | "WORKTREE_POOL_EXHAUSTED"
  | "WORKTREE_POOL_SLOT_NOT_FOUND"
  | "WORKTREE_POOL_INVALID_PATH"
  | "WORKTREE_POOL_LOCK_TIMEOUT"
  | "INVALID_GIT_REF";

export class WorktreePoolError extends Error {
  public readonly code: WorktreePoolErrorCode;

  constructor(code: WorktreePoolErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "WorktreePoolError";
    this.code = code;
  }
}

interface PoolLockPayload {
  pid: number;
  token: string;
  acquiredAt: number;
  hostname: string;
}

interface PersistedPoolState {
  version: 1;
  repoPath: string;
  poolRoot: string;
  maxSlots: number;
  cowStrategy?: CowStrategy;
  slots: WorktreePoolSlot[];
  updatedAt: number;
}

export interface PoolLockOptions {
  staleLockMs?: number;
  lockTimeoutMs?: number;
}

export type WarmupWorktreePoolOptions = WorktreePoolWarmupParams & PoolLockOptions;
export type AcquirePooledWorktreeOptions = WorktreePoolAcquireParams & PoolLockOptions;
export type ReleasePooledWorktreeOptions = WorktreePoolReleaseParams & PoolLockOptions;
export type GetWorktreePoolStatusOptions = WorktreePoolStatusParams;

// Per-poolRoot in-process FIFO mutex to prevent intra-process lockfile thrashing
const inProcessPoolQueues = new Map<string, Promise<void>>();

function normalizeKeyPath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function canonicalizePath(p: string): string {
  const abs = resolve(p);
  try {
    const real = realpathSync(abs);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    // Walk up to the deepest existing ancestor so non-existent leaf paths under symlinked
    // roots (e.g. macOS `/var -> /private/var`) resolve to the same canonical prefix.
    const tail: string[] = [];
    let cursor = abs;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(basename(cursor));
      cursor = parent;
      try {
        const realAncestor = realpathSync(cursor);
        const joined = join(realAncestor, ...tail);
        return process.platform === "win32" ? joined.toLowerCase() : joined;
      } catch {
        // continue walking up
      }
    }
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  }
}

function safeLstat(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

function hasGitSegment(p: string): boolean {
  return p
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

function isPathStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
}

function isPathSameOrInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || rel === "." || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isPathContainedWithoutSymlinks(realRoot: string, targetPath: string): boolean {
  const rel = relative(realRoot, targetPath);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return false;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return false;

  let cursor = realRoot;
  let deepestExisting = realRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    let st: Stats | null;
    try {
      st = safeLstat(cursor);
    } catch {
      return false;
    }
    if (st === null) break;
    if (st.isSymbolicLink()) return false;
    deepestExisting = cursor;
  }

  try {
    const realDeepest = realpathSync(deepestExisting);
    return realDeepest === realRoot || isPathStrictlyInside(realRoot, realDeepest);
  } catch {
    return false;
  }
}

function containsUnsafeNestedSymlink(realSrc: string, realRepo: string): boolean {
  const stack: string[] = [realSrc];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const ent of entries) {
      if (ent.name.toLowerCase() === ".git") return true;
      const child = join(current, ent.name);
      let st: Stats | null;
      try {
        st = safeLstat(child);
      } catch {
        return true;
      }
      if (!st) continue;
      if (st.isSymbolicLink()) {
        try {
          const resolved = realpathSync(child);
          if (
            !isPathStrictlyInside(realSrc, resolved) ||
            !isPathStrictlyInside(realRepo, resolved) ||
            hasGitSegment(relative(realRepo, resolved))
          ) {
            return true;
          }
        } catch {
          return true;
        }
        continue;
      }
      if (st.isDirectory()) {
        stack.push(child);
      }
    }
  }
  return false;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM") return true;
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function assertValidPoolPaths(rawRepoPath: string, rawPoolRoot: string): {
  repoPath: string;
  poolRoot: string;
} {
  if (!rawRepoPath || rawRepoPath.includes("\0")) {
    throw new WorktreePoolError("WORKTREE_POOL_INVALID_PATH", "repoPath is empty or contains NUL");
  }
  if (!rawPoolRoot || rawPoolRoot.includes("\0")) {
    throw new WorktreePoolError("WORKTREE_POOL_INVALID_PATH", "poolRoot is empty or contains NUL");
  }
  const repoPath = resolve(rawRepoPath);
  const poolRoot = resolve(rawPoolRoot);
  if (hasGitSegment(poolRoot)) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `poolRoot must not contain a .git segment: ${poolRoot}`,
    );
  }
  if (!existsSync(repoPath)) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `Repository path does not exist: ${repoPath}`,
    );
  }
  const canonRepo = canonicalizePath(repoPath);
  const canonPool = canonicalizePath(poolRoot);
  if (canonRepo === canonPool || isPathSameOrInside(canonPool, canonRepo)) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `poolRoot must not equal or contain repoPath: ${poolRoot}`,
    );
  }
  return { repoPath, poolRoot };
}

async function assertGitRepo(repoPath: string): Promise<void> {
  try {
    await runGit(repoPath, ["rev-parse", "--git-dir"]);
  } catch (err) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `Path is not a valid Git repository (${repoPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Cross-platform atomic pool lock combining an in-process mutex with an `O_CREAT | O_EXCL`
 * lockfile (`.nous-worktree-pool.lock`) plus dead-PID / timeout stale-lock recovery.
 */
async function withPoolLock<T>(
  poolRoot: string,
  fn: () => Promise<T>,
  opts?: PoolLockOptions,
): Promise<T> {
  mkdirSync(poolRoot, { recursive: true });
  const queueKey = normalizeKeyPath(poolRoot);
  const prev = inProcessPoolQueues.get(queueKey) ?? Promise.resolve();

  let releaseInProcess!: () => void;
  const next = new Promise<void>((r) => {
    releaseInProcess = r;
  });
  const chained = prev.then(() => next);
  inProcessPoolQueues.set(queueKey, chained);

  await prev;

  const lockPath = join(poolRoot, POOL_LOCK_FILENAME);
  const staleLockMs = Math.max(200, Math.trunc(opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS));
  const lockTimeoutMs = Math.max(500, Math.trunc(opts?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  const token = randomUUID();
  const currentHost = hostname();
  const deadline = Date.now() + lockTimeoutMs;
  let acquired = false;

  try {
    while (!acquired) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          const payload: PoolLockPayload = {
            pid: process.pid,
            token,
            acquiredAt: Date.now(),
            hostname: currentHost,
          };
          writeSync(fd, JSON.stringify(payload), 0, "utf-8");
        } finally {
          closeSync(fd);
        }
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw err;

        // Check whether existing lock is stale
        let shouldReclaim = false;
        try {
          const st = statSync(lockPath);
          const ageMs = Date.now() - st.mtimeMs;
          if (ageMs >= staleLockMs) {
            shouldReclaim = true;
          } else {
            const raw = readFileSync(lockPath, "utf-8").trim();
            if (!raw) {
              if (ageMs >= Math.min(staleLockMs, 2_000)) {
                shouldReclaim = true;
              }
            } else {
              try {
                const parsed = JSON.parse(raw) as Partial<PoolLockPayload>;
                if (
                  parsed.hostname === currentHost &&
                  typeof parsed.pid === "number" &&
                  parsed.pid > 0 &&
                  !isProcessAlive(parsed.pid)
                ) {
                  shouldReclaim = true;
                } else if (
                  typeof parsed.acquiredAt === "number" &&
                  Date.now() - parsed.acquiredAt >= staleLockMs
                ) {
                  shouldReclaim = true;
                }
              } catch {
                if (ageMs >= Math.min(staleLockMs, 2_000)) {
                  shouldReclaim = true;
                }
              }
            }
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
        }

        if (shouldReclaim) {
          rmSync(lockPath, { force: true });
          continue;
        }

        if (Date.now() >= deadline) {
          throw new WorktreePoolError(
            "WORKTREE_POOL_LOCK_TIMEOUT",
            `Timed out waiting for worktree pool lock at ${lockPath} after ${lockTimeoutMs}ms`,
          );
        }

        await sleep(15 + Math.floor(Math.random() * 25));
      }
    }

    return await fn();
  } finally {
    if (acquired) {
      try {
        const raw = readFileSync(lockPath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<PoolLockPayload>;
        if (parsed.token === token) {
          rmSync(lockPath, { force: true });
        }
      } catch {
        // Already removed or unreadable
      }
    }
    releaseInProcess();
    if (inProcessPoolQueues.get(queueKey) === chained) {
      inProcessPoolQueues.delete(queueKey);
    }
  }
}

function readPoolState(repoPath: string, poolRoot: string): PersistedPoolState {
  const statePath = join(poolRoot, POOL_STATE_FILENAME);
  if (!existsSync(statePath)) {
    return {
      version: 1,
      repoPath,
      poolRoot,
      maxSlots: WORKTREE_POOL_MIN_SLOTS,
      slots: [],
      updatedAt: Date.now(),
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as Partial<PersistedPoolState>;
    const rawMax =
      typeof parsed.maxSlots === "number" && Number.isFinite(parsed.maxSlots)
        ? Math.trunc(parsed.maxSlots)
        : WORKTREE_POOL_MIN_SLOTS;
    const maxSlots = Math.min(WORKTREE_POOL_MAX_SLOTS, Math.max(WORKTREE_POOL_MIN_SLOTS, rawMax));
    const slots = Array.isArray(parsed.slots) ? (parsed.slots as WorktreePoolSlot[]) : [];
    return {
      version: 1,
      repoPath: typeof parsed.repoPath === "string" && parsed.repoPath ? parsed.repoPath : repoPath,
      poolRoot: typeof parsed.poolRoot === "string" && parsed.poolRoot ? parsed.poolRoot : poolRoot,
      maxSlots,
      ...(parsed.cowStrategy ? { cowStrategy: parsed.cowStrategy } : {}),
      slots,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return {
      version: 1,
      repoPath,
      poolRoot,
      maxSlots: WORKTREE_POOL_MIN_SLOTS,
      slots: [],
      updatedAt: Date.now(),
    };
  }
}

function writePoolStateAtomic(poolRoot: string, state: PersistedPoolState): void {
  mkdirSync(poolRoot, { recursive: true });
  const statePath = join(poolRoot, POOL_STATE_FILENAME);
  const tmpPath = join(poolRoot, `${POOL_STATE_FILENAME}.tmp.${randomUUID()}`);
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  writeFileSync(tmpPath, payload, "utf-8");
  try {
    renameSync(tmpPath, statePath);
  } catch {
    try {
      copyFileSync(tmpPath, statePath);
    } finally {
      rmSync(tmpPath, { force: true });
    }
  }
}

/**
 * Computes a deterministic SHA-256 digest of project dependency lockfiles (or `package.json` fallback)
 * so pooled worktrees can verify whether pre-installed `node_modules` match the checked-out commit.
 */
export function computeRepoLockfileHash(dir: string): string | null {
  const hash = createHash("sha256");
  let matched = 0;

  for (const name of LOCKFILE_CANDIDATES) {
    const full = join(dir, name);
    const st = safeLstat(full);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    hash.update(name);
    hash.update("\0");
    hash.update(readFileSync(full));
    hash.update("\0");
    matched++;
  }

  if (matched > 0) {
    return hash.digest("hex");
  }

  const pkgPath = join(dir, "package.json");
  const pkgStat = safeLstat(pkgPath);
  if (pkgStat && !pkgStat.isSymbolicLink() && pkgStat.isFile()) {
    hash.update("package.json\0");
    hash.update(readFileSync(pkgPath));
    return hash.digest("hex");
  }

  return null;
}

function readWorktreeIncludeEntries(repoPath: string): string[] {
  let realRepo: string;
  try {
    realRepo = realpathSync(repoPath);
  } catch {
    return [];
  }
  const file = join(realRepo, ".worktreeinclude");
  const st = safeLstat(file);
  if (!st || st.isSymbolicLink() || !st.isFile()) return [];
  return readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function isNodeModulesRelPath(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg === "node_modules");
}

function copyDirectoryTreeWithHardlinks(
  srcDir: string,
  dstDir: string,
  realSrcRoot: string,
  realRepo: string,
  preferHardlink: boolean,
): void {
  mkdirSync(dstDir, { recursive: true });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name.toLowerCase() === ".git") continue;
    const entrySrc = join(srcDir, ent.name);
    const entryDst = join(dstDir, ent.name);
    const st = safeLstat(entrySrc);
    if (!st) continue;

    if (st.isSymbolicLink()) {
      try {
        const resolved = realpathSync(entrySrc);
        if (
          !isPathStrictlyInside(realSrcRoot, resolved) ||
          !isPathStrictlyInside(realRepo, resolved) ||
          hasGitSegment(relative(realRepo, resolved))
        ) {
          continue;
        }
        const rawTarget = readlinkSync(entrySrc);
        if (safeLstat(entryDst)) {
          rmSync(entryDst, { recursive: true, force: true });
        }
        const targetStat = statSync(resolved);
        symlinkSync(
          rawTarget,
          entryDst,
          process.platform === "win32" ? (targetStat.isDirectory() ? "junction" : "file") : undefined,
        );
      } catch {
        continue;
      }
      continue;
    }

    if (st.isDirectory()) {
      copyDirectoryTreeWithHardlinks(entrySrc, entryDst, realSrcRoot, realRepo, preferHardlink);
      continue;
    }

    if (st.isFile()) {
      if (safeLstat(entryDst)) {
        rmSync(entryDst, { force: true });
      }
      if (preferHardlink) {
        try {
          linkSync(entrySrc, entryDst);
          continue;
        } catch {
          // Fall back to regular copy on EXDEV / EPERM / EMLINK / unsupported FS
        }
      }
      copyFileSync(entrySrc, entryDst);
    }
  }
}

async function copyPoolIncludes(params: {
  repoPath: string;
  slotPath: string;
  cowStrategy: CowStrategy;
  includePaths?: string[];
  replaceExisting?: boolean;
}): Promise<string[]> {
  const realRepo = realpathSync(params.repoPath);
  const realSlot = realpathSync(params.slotPath);

  const includeSet = new Set<string>([
    ...readWorktreeIncludeEntries(realRepo),
    ...(params.includePaths ?? []),
  ]);

  // Always preserve root node_modules if present as a real directory in the base repo
  const rootNmStat = safeLstat(join(realRepo, "node_modules"));
  if (rootNmStat && !rootNmStat.isSymbolicLink() && rootNmStat.isDirectory()) {
    includeSet.add("node_modules");
  }

  const copied: string[] = [];

  for (const rawRel of includeSet) {
    const trimmedRel = rawRel.trim();
    if (!trimmedRel || trimmedRel.includes("\0") || isAbsolute(trimmedRel)) continue;

    const src = resolve(realRepo, trimmedRel);
    const dst = resolve(realSlot, trimmedRel);
    if (!isPathStrictlyInside(realRepo, src) || hasGitSegment(relative(realRepo, src))) continue;
    if (!isPathStrictlyInside(realSlot, dst) || hasGitSegment(relative(realSlot, dst))) continue;
    if (!isPathContainedWithoutSymlinks(realRepo, src)) continue;
    if (!isPathContainedWithoutSymlinks(realSlot, dst)) continue;

    const srcStat = safeLstat(src);
    if (!srcStat || srcStat.isSymbolicLink()) continue;

    let realSrc: string;
    try {
      realSrc = realpathSync(src);
    } catch {
      continue;
    }
    if (!isPathStrictlyInside(realRepo, realSrc) || hasGitSegment(relative(realRepo, realSrc))) {
      continue;
    }
    if (srcStat.isDirectory() && containsUnsafeNestedSymlink(realSrc, realRepo)) {
      continue;
    }

    const dstStat = safeLstat(dst);
    if (dstStat?.isSymbolicLink()) continue;
    if (dstStat && !params.replaceExisting) {
      // Already present in slot
      continue;
    }
    if (dstStat && params.replaceExisting) {
      rmSync(dst, { recursive: true, force: true });
    }

    mkdirSync(dirname(dst), { recursive: true });
    if (!isPathContainedWithoutSymlinks(realSlot, dst)) continue;

    if (params.cowStrategy === "apfs") {
      await execFileAsync("cp", ["-cR", realSrc, dst]);
    } else if (params.cowStrategy === "reflink") {
      await execFileAsync("cp", ["-a", "--reflink=auto", realSrc, dst]);
    } else if (srcStat.isDirectory()) {
      copyDirectoryTreeWithHardlinks(
        realSrc,
        dst,
        realSrc,
        realRepo,
        isNodeModulesRelPath(trimmedRel),
      );
    } else if (srcStat.isFile()) {
      copyFileSync(realSrc, dst);
    } else {
      continue;
    }
    copied.push(trimmedRel);
  }

  return copied;
}

async function resolveBaseCommit(
  repoPath: string,
  baseRef?: string,
): Promise<{ safeBaseRef: string; commitOid: string }> {
  const safeBaseRef =
    baseRef !== undefined && baseRef !== "" ? assertSafeGitRef(baseRef, "baseRef") : "HEAD";
  const { stdout } = await runGit(repoPath, ["rev-parse", "--verify", `${safeBaseRef}^{commit}`]);
  return { safeBaseRef, commitOid: stdout.trim() };
}

function isHealthyWorktreeDir(slotPath: string): boolean {
  if (!existsSync(slotPath)) return false;
  const gitMarker = join(slotPath, ".git");
  return existsSync(gitMarker);
}

async function probeSlotGitMeta(slotPath: string): Promise<{
  healthy: boolean;
  headOid: string | null;
  branch: string | null;
  hasNodeModules: boolean;
}> {
  if (!isHealthyWorktreeDir(slotPath)) {
    return {
      healthy: false,
      headOid: null,
      branch: null,
      hasNodeModules: existsSync(join(slotPath, "node_modules")),
    };
  }
  try {
    const headOid = (await runGit(slotPath, ["rev-parse", "HEAD"])).stdout.trim() || null;
    let branch: string | null = null;
    try {
      branch =
        (await runGit(slotPath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() ||
        null;
    } catch {
      branch = null;
    }
    return {
      healthy: Boolean(headOid),
      headOid,
      branch,
      hasNodeModules: existsSync(join(slotPath, "node_modules")),
    };
  } catch {
    return {
      healthy: false,
      headOid: null,
      branch: null,
      hasNodeModules: existsSync(join(slotPath, "node_modules")),
    };
  }
}

async function createDetachedSlotWorktree(params: {
  repoPath: string;
  poolRoot: string;
  slotId: string;
  slotPath: string;
  commitOid: string;
  baseRef: string;
  cowStrategy: CowStrategy;
  includePaths?: string[];
}): Promise<WorktreePoolSlot> {
  const realPoolRoot = realpathSync(params.poolRoot);
  const relSlotFromPool = relative(resolve(params.poolRoot), resolve(params.slotPath));
  if (
    !relSlotFromPool ||
    relSlotFromPool === "." ||
    relSlotFromPool.startsWith("..") ||
    isAbsolute(relSlotFromPool)
  ) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `Slot path escapes poolRoot: ${params.slotPath}`,
    );
  }
  const canonicalSlotPath = resolve(realPoolRoot, relSlotFromPool);
  if (
    !isPathStrictlyInside(realPoolRoot, canonicalSlotPath) ||
    !isPathContainedWithoutSymlinks(realPoolRoot, canonicalSlotPath)
  ) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `Slot path escapes poolRoot: ${params.slotPath}`,
    );
  }

  if (process.platform === "win32") {
    await runGit(params.repoPath, ["config", "core.longpaths", "true"]).catch(() => undefined);
  }

  // Clean up stale metadata or broken directory strictly inside poolRoot
  if (existsSync(params.slotPath)) {
    await runGit(params.repoPath, ["worktree", "remove", "--force", "--", params.slotPath]).catch(
      () => undefined,
    );
    if (existsSync(params.slotPath)) {
      rmSync(params.slotPath, { recursive: true, force: true });
    }
  }
  await runGit(params.repoPath, ["worktree", "prune"]).catch(() => undefined);

  await runGit(params.repoPath, [
    "worktree",
    "add",
    "--detach",
    "--",
    params.slotPath,
    params.commitOid,
  ]);

  await copyPoolIncludes({
    repoPath: params.repoPath,
    slotPath: params.slotPath,
    cowStrategy: params.cowStrategy,
    includePaths: params.includePaths,
    replaceExisting: true,
  });

  const headOid = (await runGit(params.slotPath, ["rev-parse", "HEAD"])).stdout.trim();
  const lockfileHash = computeRepoLockfileHash(params.slotPath);
  const hasNodeModules = existsSync(join(params.slotPath, "node_modules"));
  const now = Date.now();

  return {
    slotId: params.slotId,
    worktreePath: params.slotPath,
    state: "idle",
    branch: null,
    headOid,
    baseRef: params.baseRef,
    ownerLabel: null,
    workstreamId: null,
    lockfileHash,
    cowStrategy: params.cowStrategy,
    hasNodeModules,
    createdAt: now,
    updatedAt: now,
    acquiredAt: null,
    releasedAt: null,
  };
}

function summarizePoolStatus(state: PersistedPoolState): WorktreePoolStatus {
  const sortedSlots = [...state.slots].sort((a, b) =>
    a.slotId.localeCompare(b.slotId, undefined, { numeric: true }),
  );
  let idleSlots = 0;
  let busySlots = 0;
  let brokenSlots = 0;
  for (const s of sortedSlots) {
    if (s.state === "idle") idleSlots++;
    else if (s.state === "busy") busySlots++;
    else brokenSlots++;
  }
  return {
    repoPath: state.repoPath,
    poolRoot: state.poolRoot,
    maxSlots: state.maxSlots,
    totalSlots: sortedSlots.length,
    idleSlots,
    busySlots,
    brokenSlots,
    ...(state.cowStrategy ? { cowStrategy: state.cowStrategy } : {}),
    slots: sortedSlots,
    updatedAt: state.updatedAt,
  };
}

function validateSlotBounds(value: number, label: string): number {
  const n = Math.trunc(value);
  if (!Number.isFinite(value) || n < WORKTREE_POOL_MIN_SLOTS || n > WORKTREE_POOL_MAX_SLOTS) {
    throw new WorktreePoolError(
      "WORKTREE_POOL_INVALID_PATH",
      `${label} must be an integer between ${WORKTREE_POOL_MIN_SLOTS} and ${WORKTREE_POOL_MAX_SLOTS}`,
    );
  }
  return n;
}

/**
 * Pre-warms `slots` detached worktree slots under `<poolRoot>/slot-{1..N}` using OS-native CoW
 * (macOS APFS `cp -cR`, Linux `--reflink=auto`) or fast hardlinked `node_modules` copy without
 * clobbering any currently `busy` slots.
 */
export async function warmupWorktreePool(
  opts: WarmupWorktreePoolOptions,
): Promise<WorktreePoolWarmupResult> {
  const startedAt = Date.now();
  const { repoPath, poolRoot } = assertValidPoolPaths(opts.repoPath, opts.poolRoot);
  await assertGitRepo(repoPath);

  const requestedSlots = validateSlotBounds(opts.slots ?? 2, "slots");
  const requestedMaxSlots =
    opts.maxSlots !== undefined ? validateSlotBounds(opts.maxSlots, "maxSlots") : undefined;
  if (requestedMaxSlots !== undefined && requestedSlots > requestedMaxSlots) {
    throw new WorktreePoolError("WORKTREE_POOL_INVALID_PATH", "slots must not exceed maxSlots");
  }

  const { safeBaseRef, commitOid } = await resolveBaseCommit(repoPath, opts.baseRef);

  return await withPoolLock(
    poolRoot,
    async () => {
      const state = readPoolState(repoPath, poolRoot);
      const cowStrategy = opts.cowStrategy ?? state.cowStrategy ?? (await detectCowStrategy(poolRoot));
      const effectiveMaxSlots = Math.min(
        WORKTREE_POOL_MAX_SLOTS,
        Math.max(requestedSlots, requestedMaxSlots ?? state.maxSlots),
      );

      const slotMap = new Map<string, WorktreePoolSlot>();
      for (const s of state.slots) {
        slotMap.set(s.slotId, s);
      }

      const createdSlotIds: string[] = [];
      const repairedSlotIds: string[] = [];
      const preservedBusySlotIds: string[] = [];

      // Preserve every busy slot already tracked (even if slot index > requestedSlots)
      for (const existing of state.slots) {
        if (existing.state === "busy") {
          preservedBusySlotIds.push(existing.slotId);
        }
      }

      for (let i = 1; i <= requestedSlots; i++) {
        const slotId = `slot-${i}`;
        const slotPath = join(poolRoot, slotId);
        const existing = slotMap.get(slotId);

        if (existing && existing.state === "busy") {
          // Never clobber an active busy slot during warmup
          continue;
        }

        if (existing && existing.state === "idle") {
          const probe = await probeSlotGitMeta(slotPath);
          if (probe.healthy) {
            // Hydrate missing node_modules / includes if base repo has them
            await copyPoolIncludes({
              repoPath,
              slotPath,
              cowStrategy,
              includePaths: opts.includePaths,
              replaceExisting: false,
            });
            const updatedSlot: WorktreePoolSlot = {
              ...existing,
              worktreePath: slotPath,
              headOid: probe.headOid,
              branch: probe.branch,
              lockfileHash: computeRepoLockfileHash(slotPath),
              cowStrategy,
              hasNodeModules: existsSync(join(slotPath, "node_modules")),
              updatedAt: Date.now(),
            };
            slotMap.set(slotId, updatedSlot);
            continue;
          }
          // Existing slot directory is missing or broken -> repair it
          const repaired = await createDetachedSlotWorktree({
            repoPath,
            poolRoot,
            slotId,
            slotPath,
            commitOid,
            baseRef: safeBaseRef,
            cowStrategy,
            includePaths: opts.includePaths,
          });
          slotMap.set(slotId, repaired);
          repairedSlotIds.push(slotId);
          continue;
        }

        // Create missing slot
        const created = await createDetachedSlotWorktree({
          repoPath,
          poolRoot,
          slotId,
          slotPath,
          commitOid,
          baseRef: safeBaseRef,
          cowStrategy,
          includePaths: opts.includePaths,
        });
        slotMap.set(slotId, created);
        createdSlotIds.push(slotId);
      }

      const nextState: PersistedPoolState = {
        version: 1,
        repoPath,
        poolRoot,
        maxSlots: effectiveMaxSlots,
        cowStrategy,
        slots: [...slotMap.values()],
        updatedAt: Date.now(),
      };
      writePoolStateAtomic(poolRoot, nextState);

      return {
        ...summarizePoolStatus(nextState),
        createdSlotIds,
        repairedSlotIds,
        preservedBusySlotIds,
        durationMs: Date.now() - startedAt,
      };
    },
    opts,
  );
}

/**
 * Acquires an idle pre-warmed worktree slot in < 1s via `git reset --hard`,
 * `git clean -fd -e node_modules -e '*\/node_modules'`, and `git checkout -B <branch> <baseRef>`.
 * Preserves pre-installed `node_modules` when the lockfile hash matches, and guarantees via
 * atomic locking that concurrent calls never receive the same slot.
 */
export async function acquirePooledWorktree(
  opts: AcquirePooledWorktreeOptions,
): Promise<WorktreePoolAcquireResult> {
  const startedAt = Date.now();
  const safeBranch = assertSafeGitRef(opts.branch, "branch");
  const { repoPath, poolRoot } = assertValidPoolPaths(opts.repoPath, opts.poolRoot);
  await assertGitRepo(repoPath);

  const autoExpandMax =
    opts.autoExpandMax !== undefined
      ? validateSlotBounds(opts.autoExpandMax, "autoExpandMax")
      : undefined;

  const { safeBaseRef, commitOid } = await resolveBaseCommit(repoPath, opts.baseRef);

  // Phase 1: Atomically reserve an idle slot (or allocate a new slot index if autoExpandMax allows)
  interface Reservation {
    slotId: string;
    slotPath: string;
    needsCreate: boolean;
    previousSlot: WorktreePoolSlot | null;
    cowStrategy: CowStrategy;
  }

  const reservation = await withPoolLock<Reservation>(
    poolRoot,
    async () => {
      const state = readPoolState(repoPath, poolRoot);
      const cowStrategy = opts.cowStrategy ?? state.cowStrategy ?? (await detectCowStrategy(poolRoot));
      const now = Date.now();

      // Find first healthy idle slot
      const sorted = [...state.slots].sort((a, b) =>
        a.slotId.localeCompare(b.slotId, undefined, { numeric: true }),
      );
      let chosen: WorktreePoolSlot | null = null;
      for (const s of sorted) {
        if (s.state !== "idle") continue;
        if (isHealthyWorktreeDir(s.worktreePath)) {
          chosen = s;
          break;
        }
        // Mark missing/corrupted idle slot as broken so we don't pick it
        s.state = "broken";
        s.updatedAt = now;
      }

      if (chosen) {
        const previousSnapshot: WorktreePoolSlot = { ...chosen };
        chosen.state = "busy";
        chosen.branch = safeBranch;
        chosen.baseRef = safeBaseRef;
        chosen.ownerLabel = opts.ownerLabel?.trim() || null;
        chosen.workstreamId = opts.workstreamId?.trim() || null;
        chosen.acquiredAt = now;
        chosen.updatedAt = now;
        state.cowStrategy = cowStrategy;
        state.updatedAt = now;
        writePoolStateAtomic(poolRoot, state);
        return {
          slotId: chosen.slotId,
          slotPath: chosen.worktreePath,
          needsCreate: false,
          previousSlot: previousSnapshot,
          cowStrategy,
        };
      }

      // No idle slot available — try auto-expanding if permitted
      const expandCap = autoExpandMax !== undefined ? autoExpandMax : 0;
      const existingIds = new Set(state.slots.map((s) => s.slotId));
      let nextSlotId: string | null = null;
      if (expandCap > 0) {
        for (let i = 1; i <= expandCap; i++) {
          const candidateId = `slot-${i}`;
          const existing = state.slots.find((s) => s.slotId === candidateId);
          if (!existing || existing.state === "broken") {
            nextSlotId = candidateId;
            break;
          }
        }
      }

      if (!nextSlotId) {
        const busyCount = state.slots.filter((s) => s.state === "busy").length;
        throw new WorktreePoolError(
          "WORKTREE_POOL_EXHAUSTED",
          `No idle worktree pool slots available in ${poolRoot} (busy: ${busyCount}, total: ${state.slots.length}). Release a slot or pass autoExpandMax.`,
        );
      }

      const slotPath = join(poolRoot, nextSlotId);
      const reservedSlot: WorktreePoolSlot = {
        slotId: nextSlotId,
        worktreePath: slotPath,
        state: "busy",
        branch: safeBranch,
        headOid: null,
        baseRef: safeBaseRef,
        ownerLabel: opts.ownerLabel?.trim() || null,
        workstreamId: opts.workstreamId?.trim() || null,
        lockfileHash: null,
        cowStrategy,
        hasNodeModules: false,
        createdAt: now,
        updatedAt: now,
        acquiredAt: now,
        releasedAt: null,
      };

      const nextSlots = state.slots.filter((s) => s.slotId !== nextSlotId);
      nextSlots.push(reservedSlot);
      if (existingIds.has(nextSlotId)) {
        // Replacing a broken slot entry
      }
      const nextState: PersistedPoolState = {
        version: 1,
        repoPath,
        poolRoot,
        maxSlots: Math.min(WORKTREE_POOL_MAX_SLOTS, Math.max(state.maxSlots, expandCap)),
        cowStrategy,
        slots: nextSlots,
        updatedAt: now,
      };
      writePoolStateAtomic(poolRoot, nextState);

      return {
        slotId: nextSlotId,
        slotPath,
        needsCreate: true,
        previousSlot: null,
        cowStrategy,
      };
    },
    opts,
  );

  // Phase 2: Perform Git checkout on the exclusively reserved slot outside the global pool lock
  try {
    let preservedNodeModules = false;
    let lockfileMatched = true;

    if (reservation.needsCreate) {
      await createDetachedSlotWorktree({
        repoPath,
        poolRoot,
        slotId: reservation.slotId,
        slotPath: reservation.slotPath,
        commitOid,
        baseRef: safeBaseRef,
        cowStrategy: reservation.cowStrategy,
        includePaths: opts.includePaths,
      });
      await runGit(reservation.slotPath, ["checkout", "-B", safeBranch, commitOid]);
      preservedNodeModules = existsSync(join(reservation.slotPath, "node_modules"));
      lockfileMatched = true;
    } else {
      const previousLockfileHash =
        reservation.previousSlot?.lockfileHash ?? computeRepoLockfileHash(reservation.slotPath);
      const hadNodeModulesBefore = existsSync(join(reservation.slotPath, "node_modules"));

      await runGit(reservation.slotPath, ["reset", "--hard"]);
      await runGit(reservation.slotPath, [
        "clean",
        "-fd",
        "-e",
        "node_modules",
        "-e",
        "*/node_modules",
      ]);
      await runGit(reservation.slotPath, ["checkout", "-B", safeBranch, commitOid]);

      const newLockfileHash = computeRepoLockfileHash(reservation.slotPath);
      lockfileMatched =
        previousLockfileHash === newLockfileHash ||
        (previousLockfileHash === null && newLockfileHash === null);

      const slotNmPath = join(reservation.slotPath, "node_modules");
      if (!lockfileMatched && existsSync(slotNmPath)) {
        const repoLockfileHash = computeRepoLockfileHash(repoPath);
        if (
          repoLockfileHash !== null &&
          repoLockfileHash === newLockfileHash &&
          existsSync(join(repoPath, "node_modules"))
        ) {
          await copyPoolIncludes({
            repoPath,
            slotPath: reservation.slotPath,
            cowStrategy: reservation.cowStrategy,
            includePaths: ["node_modules"],
            replaceExisting: true,
          });
          preservedNodeModules = existsSync(slotNmPath);
        } else {
          rmSync(slotNmPath, { recursive: true, force: true });
          preservedNodeModules = false;
        }
      } else {
        preservedNodeModules = hadNodeModulesBefore && existsSync(slotNmPath);
      }
    }

    const headOid = (await runGit(reservation.slotPath, ["rev-parse", "HEAD"])).stdout.trim();
    const lockfileHash = computeRepoLockfileHash(reservation.slotPath);
    const hasNodeModules = existsSync(join(reservation.slotPath, "node_modules"));
    const durationMs = Date.now() - startedAt;

    const finalSlot = await withPoolLock<WorktreePoolSlot>(
      poolRoot,
      async () => {
        const state = readPoolState(repoPath, poolRoot);
        const target = state.slots.find((s) => s.slotId === reservation.slotId);
        const now = Date.now();
        const updated: WorktreePoolSlot = {
          ...(target ?? {
            slotId: reservation.slotId,
            worktreePath: reservation.slotPath,
            createdAt: now,
          }),
          state: "busy",
          branch: safeBranch,
          headOid,
          baseRef: safeBaseRef,
          ownerLabel: opts.ownerLabel?.trim() || null,
          workstreamId: opts.workstreamId?.trim() || null,
          lockfileHash,
          cowStrategy: reservation.cowStrategy,
          hasNodeModules,
          preservedNodeModules,
          lastDurationMs: durationMs,
          updatedAt: now,
          acquiredAt: target?.acquiredAt ?? now,
        };
        const nextSlots = state.slots.filter((s) => s.slotId !== reservation.slotId);
        nextSlots.push(updated);
        state.slots = nextSlots;
        state.updatedAt = now;
        writePoolStateAtomic(poolRoot, state);
        return updated;
      },
      opts,
    );

    return {
      slot: finalSlot,
      worktreePath: reservation.slotPath,
      branch: safeBranch,
      headOid,
      baseRef: safeBaseRef,
      expanded: reservation.needsCreate,
      preservedNodeModules,
      lockfileMatched,
      durationMs,
    };
  } catch (err) {
    // Roll back reservation so a failed acquire never leaks a permanently busy slot
    await withPoolLock(
      poolRoot,
      async () => {
        const state = readPoolState(repoPath, poolRoot);
        if (reservation.needsCreate) {
          await runGit(repoPath, ["worktree", "remove", "--force", "--", reservation.slotPath]).catch(
            () => undefined,
          );
          if (existsSync(reservation.slotPath)) {
            rmSync(reservation.slotPath, { recursive: true, force: true });
          }
          state.slots = state.slots.filter((s) => s.slotId !== reservation.slotId);
        } else if (reservation.previousSlot) {
          state.slots = state.slots.map((s) =>
            s.slotId === reservation.slotId
              ? { ...reservation.previousSlot!, updatedAt: Date.now() }
              : s,
          );
        }
        state.updatedAt = Date.now();
        writePoolStateAtomic(poolRoot, state);
      },
      opts,
    ).catch(() => undefined);
    throw err;
  }
}

/**
 * Releases a pooled worktree slot back to `idle`: resets and cleans untracked files (preserving
 * `node_modules` and nested `*\/node_modules`), detaches back to `baseRef`, and optionally deletes
 * the temporary branch.
 */
export async function releasePooledWorktree(
  opts: ReleasePooledWorktreeOptions,
): Promise<WorktreePoolReleaseResult> {
  const startedAt = Date.now();
  const { repoPath, poolRoot } = assertValidPoolPaths(opts.repoPath, opts.poolRoot);
  await assertGitRepo(repoPath);

  const rawSelector = opts.slotIdOrPath.trim();
  if (!rawSelector || rawSelector.includes("\0")) {
    throw new WorktreePoolError("WORKTREE_POOL_SLOT_NOT_FOUND", "slotIdOrPath must not be empty");
  }

  return await withPoolLock(
    poolRoot,
    async () => {
      const state = readPoolState(repoPath, poolRoot);
      const selectorCanon = isAbsolute(rawSelector) ? canonicalizePath(rawSelector) : null;

      const match = state.slots.find((s) => {
        if (s.slotId === rawSelector) return true;
        if (selectorCanon && canonicalizePath(s.worktreePath) === selectorCanon) return true;
        if (resolve(s.worktreePath) === resolve(rawSelector)) return true;
        return false;
      });

      if (!match) {
        throw new WorktreePoolError(
          "WORKTREE_POOL_SLOT_NOT_FOUND",
          `No worktree pool slot matching "${rawSelector}" in ${poolRoot}`,
        );
      }

      if (!isHealthyWorktreeDir(match.worktreePath)) {
        throw new WorktreePoolError(
          "WORKTREE_POOL_INVALID_PATH",
          `Pool slot "${match.slotId}" directory is missing or corrupted at ${match.worktreePath}`,
        );
      }

      const effectiveBaseRefInput = opts.baseRef ?? match.baseRef ?? undefined;
      const { safeBaseRef, commitOid } = await resolveBaseCommit(repoPath, effectiveBaseRefInput);

      // Capture branch name before detaching so we can optionally delete it afterward
      let previousBranch: string | null = null;
      try {
        previousBranch =
          (
            await runGit(match.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
          ).stdout.trim() || null;
      } catch {
        previousBranch = match.branch ?? null;
      }

      await runGit(match.worktreePath, ["reset", "--hard"]);
      await runGit(match.worktreePath, [
        "clean",
        "-fd",
        "-e",
        "node_modules",
        "-e",
        "*/node_modules",
      ]);
      await runGit(match.worktreePath, ["checkout", "--detach", commitOid]);

      let deletedBranch: string | null = null;
      if (opts.deleteBranch && previousBranch) {
        try {
          const safePrev = assertSafeGitRef(previousBranch, "branch");
          await runGit(repoPath, ["branch", "-D", safePrev]);
          deletedBranch = safePrev;
        } catch {
          deletedBranch = null;
        }
      }

      const headOid = (await runGit(match.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
      const lockfileHash = computeRepoLockfileHash(match.worktreePath);
      const preservedNodeModules = existsSync(join(match.worktreePath, "node_modules"));
      const now = Date.now();
      const durationMs = now - startedAt;

      const updatedSlot: WorktreePoolSlot = {
        ...match,
        state: "idle",
        branch: null,
        headOid,
        baseRef: safeBaseRef,
        ownerLabel: null,
        workstreamId: null,
        lockfileHash,
        hasNodeModules: preservedNodeModules,
        preservedNodeModules,
        releasedAt: now,
        updatedAt: now,
        lastDurationMs: durationMs,
      };

      state.slots = state.slots.map((s) => (s.slotId === match.slotId ? updatedSlot : s));
      state.updatedAt = now;
      writePoolStateAtomic(poolRoot, state);

      return {
        slot: updatedSlot,
        released: true,
        deletedBranch,
        preservedNodeModules,
        durationMs,
      };
    },
    opts,
  );
}

/**
 * Inspects live pool slot states, HEAD OIDs, active branches, and disk-safe metadata.
 */
export async function getWorktreePoolStatus(
  opts: GetWorktreePoolStatusOptions,
): Promise<WorktreePoolStatus> {
  const { repoPath, poolRoot } = assertValidPoolPaths(opts.repoPath, opts.poolRoot);
  await assertGitRepo(repoPath);

  const state = readPoolState(repoPath, poolRoot);
  const liveSlots: WorktreePoolSlot[] = [];

  for (const slot of state.slots) {
    const probe = await probeSlotGitMeta(slot.worktreePath);
    if (!probe.healthy) {
      liveSlots.push({
        ...slot,
        state: "broken",
        headOid: null,
        hasNodeModules: probe.hasNodeModules,
      });
      continue;
    }
    liveSlots.push({
      ...slot,
      headOid: probe.headOid,
      branch: probe.branch ?? (slot.state === "busy" ? slot.branch : null),
      hasNodeModules: probe.hasNodeModules,
    });
  }

  return summarizePoolStatus({
    ...state,
    slots: liveSlots,
  });
}

export function formatPoolSlotBasename(slotPath: string): string {
  return basename(slotPath);
}
