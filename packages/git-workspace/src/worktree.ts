import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  CowStrategy,
  GitRepoCandidate,
  WorktreeCheckoutResult,
  WorktreeCloneCowMaterializedMode,
  WorktreeCommitDiffResult,
  WorktreeCommitEntry,
  WorktreeCommitLogResult,
  WorktreeCommitResult,
  WorktreeDiscardResult,
  WorktreeLiveDiffMode,
  WorktreeLiveDiffResult,
  WorktreePrStatusCheckSummary,
  WorktreePrStatusResult,
  WorktreePushResult,
  WorktreeStageAction,
  WorktreeStatus,
  WorktreeStatusFile,
} from "@nous/protocol";
import {
  assertSafeCheckpointRestoreRef,
  captureCheckpoint,
  materializeTreeishIntoWorktree,
} from "./checkpoint.js";
import {
  assertSafeGitRef,
  buildGitPathspecs,
  buildSanitizedGitEnv,
  runGit,
  runGitBounded,
} from "./git-exec.js";
import { isSensitiveRepoFile, RepoFileError, trimIncompleteUtf8Tail } from "./repo-files.js";

const execFileAsync = promisify(execFile);

export interface CreateWorktreeOptions {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseRef?: string;
  sparsePaths?: string[];
  /** Extra paths relative to repoPath to copy (merged with .worktreeinclude if present). */
  includePaths?: string[];
  /** Optional CoW strategy override (defaults to empirical `detectCowStrategy` probe). */
  cowStrategy?: CowStrategy;
}

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  headOid: string;
  cowStrategy: CowStrategy;
  copiedIncludes: string[];
}

export interface CloneWorktreeCowOptions {
  /** Optional base Git repository path; auto-resolved via `git rev-parse --git-common-dir` when omitted. */
  repoPath?: string;
  sourceWorktreePath: string;
  targetWorktreePath: string;
  branch: string;
  /** Base Git ref/commit for the new branch (defaults to source worktree HEAD). */
  baseRef?: string;
  /** Optional historical checkpoint ref (`HEAD` or `refs/agentos/checkpoints/...`) to materialize. */
  checkpointRef?: string;
  /** Snapshot & materialize source uncommitted edits via isolated GIT_INDEX_FILE (default true). */
  includeUncommitted?: boolean;
  /** Extra relative paths to CoW-copy (merged with `.worktreeinclude`). */
  includePaths?: string[];
  /** Optional CoW strategy override (defaults to empirical `detectCowStrategy` probe). */
  cowStrategy?: CowStrategy;
}

export interface CloneWorktreeCowResult {
  repoPath: string;
  sourceWorktreePath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  headOid: string;
  cowStrategy: CowStrategy;
  copiedIncludes: string[];
  materializedMode: WorktreeCloneCowMaterializedMode;
}

function safeLstat(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function isPathStrictlyInside(realRoot: string, candidatePath: string): boolean {
  const rel = relative(realRoot, candidatePath);
  return rel !== "" && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
}

function isGitMetadataPath(realRoot: string, candidatePath: string): boolean {
  const rel = relative(realRoot, candidatePath);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return false;
  return rel
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

/**
 * Verifies that `targetPath` lies strictly inside `realRoot` and that NO existing path segment
 * (from `realRoot` down to `targetPath`, including `targetPath` itself) is a symlink — catching
 * both live and dangling symlinks without relying on `existsSync`.
 */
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
    if (st === null) {
      break;
    }
    if (st.isSymbolicLink()) {
      return false;
    }
    deepestExisting = cursor;
  }

  try {
    const realDeepest = realpathSync(deepestExisting);
    return realDeepest === realRoot || isPathStrictlyInside(realRoot, realDeepest);
  } catch {
    return false;
  }
}

function containsAnySymlink(dirPath: string): boolean {
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return true; // Fail closed if directory cannot be inspected
    }
    for (const ent of entries) {
      const child = join(current, ent.name);
      let st: Stats | null;
      try {
        st = safeLstat(child);
      } catch {
        return true;
      }
      if (!st) continue;
      if (st.isSymbolicLink()) return true;
      if (st.isDirectory()) stack.push(child);
    }
  }
  return false;
}

function containsUnsafeNestedSymlink(realSrc: string, realRepo: string): boolean {
  const stack: string[] = [realSrc];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return true; // Fail closed if directory cannot be inspected
    }
    for (const ent of entries) {
      if (ent.name.toLowerCase() === ".git") {
        return true; // Never copy nested .git metadata directories/files
      }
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
            isGitMetadataPath(realRepo, resolved) ||
            isGitMetadataPath(realSrc, resolved)
          ) {
            return true;
          }
        } catch {
          // Dangling symlink, cycle, or unreadable target — fail closed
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

/**
 * Empirically probes whether the target directory supports zero-copy CoW cloning.
 */
export async function detectCowStrategy(dir: string): Promise<CowStrategy> {
  if (process.platform === "win32") return "none";
  mkdirSync(dir, { recursive: true });
  const probeId = randomUUID();
  const src = join(dir, `.nous-cow-src-${probeId}`);
  const dst = join(dir, `.nous-cow-dst-${probeId}`);
  try {
    writeFileSync(src, "cow-probe");
    if (process.platform === "darwin") {
      await execFileAsync("cp", ["-c", src, dst]);
      return "apfs";
    }
    if (process.platform === "linux") {
      await execFileAsync("cp", ["--reflink=always", src, dst]);
      return "reflink";
    }
    return "none";
  } catch {
    return "none";
  } finally {
    rmSync(src, { force: true });
    rmSync(dst, { force: true });
  }
}

async function copyWithCow(
  src: string,
  dst: string,
  strategy: CowStrategy,
  realRepo: string,
): Promise<void> {
  const srcStat = safeLstat(src);
  if (!srcStat || srcStat.isSymbolicLink()) {
    throw new Error(`Refusing to copy missing or symbolic link source: ${src}`);
  }
  const realSrc = realpathSync(src);
  if (srcStat.isDirectory() && containsUnsafeNestedSymlink(realSrc, realRepo)) {
    throw new Error(`Refusing to copy directory containing unsafe or dangling nested symlink: ${src}`);
  }
  const dstStat = safeLstat(dst);
  if (dstStat?.isSymbolicLink()) {
    throw new Error(`Refusing to copy onto symbolic link destination: ${dst}`);
  }
  mkdirSync(dirname(dst), { recursive: true });
  if (strategy === "apfs") {
    await execFileAsync("cp", ["-cR", src, dst]);
    return;
  }
  if (strategy === "reflink") {
    await execFileAsync("cp", ["-a", "--reflink=auto", src, dst]);
    return;
  }
  cpSync(src, dst, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter: (entrySrc, entryDst) => {
      try {
        const entryDstStat = safeLstat(entryDst);
        if (entryDstStat?.isSymbolicLink()) return false;
        if (basename(entrySrc).toLowerCase() === ".git") return false;
        const entrySrcStat = safeLstat(entrySrc);
        if (!entrySrcStat) return false;
        if (entrySrcStat.isSymbolicLink()) {
          const resolvedSrc = realpathSync(entrySrc);
          const boundaryRoot = srcStat.isDirectory() ? realSrc : realRepo;
          if (
            !isPathStrictlyInside(boundaryRoot, resolvedSrc) ||
            !isPathStrictlyInside(realRepo, resolvedSrc) ||
            isGitMetadataPath(realRepo, resolvedSrc) ||
            (srcStat.isDirectory() && isGitMetadataPath(realSrc, resolvedSrc))
          ) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    },
  });
}

function readWorktreeInclude(repoPath: string): string[] {
  let realRepo: string;
  try {
    realRepo = realpathSync(repoPath);
  } catch {
    return [];
  }
  const file = join(realRepo, ".worktreeinclude");
  let st: Stats | null;
  try {
    st = safeLstat(file);
  } catch {
    return [];
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) return [];
  return readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

async function copyWorktreeIncludes(params: {
  sourceRoot: string;
  fallbackSourceRoot?: string;
  targetWorktree: string;
  includeEntries: Iterable<string>;
  cowStrategy: CowStrategy;
  replaceExistingDir?: boolean;
}): Promise<string[]> {
  const realPrimarySrc = realpathSync(params.sourceRoot);
  const realFallbackSrc =
    params.fallbackSourceRoot && resolve(params.fallbackSourceRoot) !== resolve(params.sourceRoot)
      ? (() => {
          try {
            return realpathSync(params.fallbackSourceRoot);
          } catch {
            return undefined;
          }
        })()
      : undefined;
  const realWorktree = realpathSync(params.targetWorktree);
  const copiedIncludes: string[] = [];

  for (const rawRel of params.includeEntries) {
    const trimmedRel = rawRel.trim();
    if (!trimmedRel || trimmedRel.includes("\0") || isAbsolute(trimmedRel)) continue;

    const dst = resolve(realWorktree, trimmedRel);
    if (!isPathStrictlyInside(realWorktree, dst)) continue;
    if (isGitMetadataPath(realWorktree, dst)) continue;
    if (!isPathContainedWithoutSymlinks(realWorktree, dst)) continue;

    // Resolve source entry from primary source root first; only fall back if absent (never if symlink/unsafe)
    let chosenRoot: string | null = null;
    let chosenRealSrc: string | null = null;
    let chosenSrcStat: Stats | null = null;

    const trySourceRoot = (root: string): "matched" | "missing" | "unsafe" => {
      const candidate = resolve(root, trimmedRel);
      if (!isPathStrictlyInside(root, candidate)) return "unsafe";
      if (isGitMetadataPath(root, candidate)) return "unsafe";
      if (!isPathContainedWithoutSymlinks(root, candidate)) return "unsafe";

      let st: Stats | null;
      try {
        st = safeLstat(candidate);
      } catch {
        return "unsafe";
      }
      if (!st) return "missing";
      if (st.isSymbolicLink()) return "unsafe";

      let realCand: string;
      try {
        realCand = realpathSync(candidate);
      } catch {
        return "unsafe";
      }
      if (!isPathStrictlyInside(root, realCand) || isGitMetadataPath(root, realCand)) {
        return "unsafe";
      }
      if (st.isDirectory() && containsUnsafeNestedSymlink(realCand, root)) {
        return "unsafe";
      }
      chosenRoot = root;
      chosenRealSrc = realCand;
      chosenSrcStat = st;
      return "matched";
    };

    const primaryResult = trySourceRoot(realPrimarySrc);
    if (primaryResult === "unsafe") continue;
    if (primaryResult === "missing" && realFallbackSrc) {
      const fbResult = trySourceRoot(realFallbackSrc);
      if (fbResult !== "matched") continue;
    } else if (primaryResult !== "matched") {
      continue;
    }

    if (!chosenRoot || !chosenRealSrc || !chosenSrcStat) continue;

    let dstStat: Stats | null;
    try {
      dstStat = safeLstat(dst);
    } catch {
      continue;
    }
    if (dstStat?.isSymbolicLink()) continue;
    if (dstStat?.isDirectory() && containsAnySymlink(dst)) continue;

    mkdirSync(dirname(dst), { recursive: true });
    if (!isPathContainedWithoutSymlinks(realWorktree, dst)) continue;

    if (params.replaceExistingDir && (chosenSrcStat as Stats).isDirectory() && dstStat?.isDirectory()) {
      rmSync(dst, { recursive: true, force: true });
    }

    await copyWithCow(chosenRealSrc, dst, params.cowStrategy, chosenRoot);
    copiedIncludes.push(rawRel);
  }

  return copiedIncludes;
}

async function resolveGitMainRepoPath(worktreePath: string): Promise<string> {
  const cwd = resolve(worktreePath);
  const { stdout } = await runGit(cwd, ["rev-parse", "--git-common-dir"]);
  const commonDir = resolve(cwd, stdout.trim());
  if (basename(commonDir).toLowerCase() === ".git") {
    return dirname(commonDir);
  }
  return commonDir;
}

async function snapshotWorktreeToTreeOid(
  sourceWorktreePath: string,
  excludeDirAbs?: string,
): Promise<string> {
  const cwd = resolve(sourceWorktreePath);
  const tmpIndex = join(tmpdir(), `nous-cow-idx-${randomUUID()}`);
  try {
    // Preserve real index mtime (floored to whole seconds) for racy-git safety
    const realIndexRel = (await runGit(cwd, ["rev-parse", "--git-path", "index"])).stdout.trim();
    const realIndexAbs = resolve(cwd, realIndexRel);
    if (existsSync(realIndexAbs)) {
      const realIndexStat = statSync(realIndexAbs);
      copyFileSync(realIndexAbs, tmpIndex);
      utimesSync(
        tmpIndex,
        Math.floor(realIndexStat.atimeMs / 1000),
        Math.floor(realIndexStat.mtimeMs / 1000),
      );
    }

    const indexEnv = { GIT_INDEX_FILE: tmpIndex };
    await runGit(cwd, ["add", "-u", "--", "."], indexEnv);

    const { stdout: untrackedRaw } = await runGit(
      cwd,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      indexEnv,
    );
    const untracked = untrackedRaw.split("\0").filter(Boolean);
    const eligible: string[] = [];
    const normExclude = excludeDirAbs ? resolve(excludeDirAbs) : null;
    const realSourceRoot = realpathSync(cwd);

    for (const relPath of untracked) {
      if (
        relPath
          .split(/[\\/]+/)
          .filter(Boolean)
          .some((seg) => seg.toLowerCase() === ".git")
      ) {
        continue;
      }
      const fullPath = resolve(cwd, relPath);
      if (normExclude) {
        const relToExclude = relative(normExclude, fullPath);
        if (relToExclude === "" || (!relToExclude.startsWith("..") && !isAbsolute(relToExclude))) {
          continue;
        }
      }
      const st = safeLstat(fullPath);
      if (!st) continue;
      // Resolve realpath for ALL untracked entries (not just leaf symlinks):
      // on Windows (core.symlinks=false), `git ls-files --others` descends into directory junctions,
      // reporting `junction/secret.txt` whose leaf `lstat.isSymbolicLink()` is false while its
      // realpath escapes `realSourceRoot`!
      try {
        const resolved = realpathSync(fullPath);
        if (
          !isPathStrictlyInside(realSourceRoot, resolved) ||
          isGitMetadataPath(realSourceRoot, resolved)
        ) {
          continue;
        }
      } catch {
        // Dangling symlink or unreadable target — skip safely
        continue;
      }
      eligible.push(relPath);
    }

    // Stage untracked files in bounded chunks to avoid OS ARG_MAX limits
    const CHUNK_SIZE = 200;
    for (let i = 0; i < eligible.length; i += CHUNK_SIZE) {
      const batch = eligible.slice(i, i + CHUNK_SIZE);
      await runGit(cwd, ["add", "--", ...batch], indexEnv);
    }

    return (await runGit(cwd, ["write-tree"], indexEnv)).stdout.trim();
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

export async function createWorktree(opts: CreateWorktreeOptions): Promise<WorktreeInfo> {
  const safeBranch = assertSafeGitRef(opts.branch, "branch");
  const safeBaseRef =
    opts.baseRef !== undefined && opts.baseRef !== ""
      ? assertSafeGitRef(opts.baseRef, "baseRef")
      : undefined;

  const repoPath = resolve(opts.repoPath);
  const worktreePath = resolve(opts.worktreePath);
  mkdirSync(dirname(worktreePath), { recursive: true });

  if (process.platform === "win32") {
    await runGit(repoPath, ["config", "core.longpaths", "true"]).catch(() => undefined);
  }

  const args = ["worktree", "add", "-b", safeBranch, "--", worktreePath];
  if (safeBaseRef) args.push(safeBaseRef);
  await runGit(repoPath, args);

  if (opts.sparsePaths && opts.sparsePaths.length > 0) {
    await runGit(worktreePath, ["sparse-checkout", "init", "--cone"]);
    await runGit(worktreePath, ["sparse-checkout", "set", "--", ...opts.sparsePaths]);
  }

  const cowStrategy = opts.cowStrategy ?? (await detectCowStrategy(dirname(worktreePath)));
  const includeSet = new Set<string>([
    ...readWorktreeInclude(repoPath),
    ...(opts.includePaths ?? []),
  ]);

  const copiedIncludes = await copyWorktreeIncludes({
    sourceRoot: repoPath,
    targetWorktree: worktreePath,
    includeEntries: includeSet,
    cowStrategy,
  });

  const headOid = (await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  return {
    worktreePath,
    branch: safeBranch,
    headOid,
    cowStrategy,
    copiedIncludes,
  };
}

/**
 * Clones an existing Git worktree into a brand-new independent Git worktree using CoW for
 * `.worktreeinclude` caches and isolated-index Git plumbing for uncommitted/checkpoint state:
 * - NEVER copies `.git` files/metadata from the source worktree; always creates the new worktree
 *   via `git worktree add -b <branch> <targetWorktreePath> <baseRef>`.
 * - When `checkpointRef` is provided, materializes that exact historical checkpoint tree into the
 *   new worktree without mutating the source worktree.
 * - Otherwise, when `includeUncommitted !== false`, snapshots the source working tree via an
 *   isolated temporary `GIT_INDEX_FILE` (`git write-tree`) and materializes it into the new
 *   worktree without touching the source staging area or HEAD.
 * - Copies `.worktreeinclude` / `includePaths` entries using OS-native CoW (`cp -cR` on macOS APFS,
 *   `cp -a --reflink=auto` on Linux, safe fallback copy on Windows/non-CoW FS), strictly skipping
 *   `.git` and blocking path/symlink traversal.
 */
export async function cloneWorktreeCow(
  opts: CloneWorktreeCowOptions,
): Promise<CloneWorktreeCowResult> {
  const safeBranch = assertSafeGitRef(opts.branch, "branch");
  const safeBaseRef =
    opts.baseRef !== undefined && opts.baseRef !== ""
      ? assertSafeGitRef(opts.baseRef, "baseRef")
      : undefined;
  const safeCheckpointRef =
    opts.checkpointRef !== undefined && opts.checkpointRef !== ""
      ? assertSafeCheckpointRestoreRef(opts.checkpointRef)
      : undefined;

  const sourceWorktreePath = resolve(opts.sourceWorktreePath);
  const targetWorktreePath = resolve(opts.targetWorktreePath);

  if (!existsSync(sourceWorktreePath)) {
    throw new Error(`Source worktree does not exist: ${sourceWorktreePath}`);
  }
  if (sourceWorktreePath === targetWorktreePath) {
    throw new Error(`Target worktree path must differ from source worktree path: ${targetWorktreePath}`);
  }
  if (
    targetWorktreePath
      .split(/[\\/]+/)
      .filter(Boolean)
      .some((seg) => seg.toLowerCase() === ".git")
  ) {
    throw new Error(`Target worktree path must not contain a .git segment: ${targetWorktreePath}`);
  }

  const repoPath = opts.repoPath?.trim()
    ? resolve(opts.repoPath)
    : await resolveGitMainRepoPath(sourceWorktreePath);

  const sourceHeadOid = (await runGit(sourceWorktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  const effectiveBaseRef = safeBaseRef ?? sourceHeadOid;

  // Snapshot source working tree BEFORE `git worktree add` so nested targets can never pollute it
  let snapshotTreeOid: string | null = null;
  let baseTreeOid: string | null = null;
  if (!safeCheckpointRef && opts.includeUncommitted !== false) {
    baseTreeOid = (
      await runGit(repoPath, ["rev-parse", `${effectiveBaseRef}^{tree}`])
    ).stdout.trim();
    snapshotTreeOid = await snapshotWorktreeToTreeOid(sourceWorktreePath, targetWorktreePath);
  }

  mkdirSync(dirname(targetWorktreePath), { recursive: true });
  if (process.platform === "win32") {
    await runGit(repoPath, ["config", "core.longpaths", "true"]).catch(() => undefined);
  }

  await runGit(repoPath, [
    "worktree",
    "add",
    "-b",
    safeBranch,
    "--",
    targetWorktreePath,
    effectiveBaseRef,
  ]);

  try {
    let materializedMode: WorktreeCloneCowMaterializedMode = "clean_head";
    if (safeCheckpointRef) {
      await materializeTreeishIntoWorktree(targetWorktreePath, safeCheckpointRef);
      materializedMode = "checkpoint";
    } else if (snapshotTreeOid && snapshotTreeOid !== baseTreeOid) {
      await materializeTreeishIntoWorktree(targetWorktreePath, snapshotTreeOid);
      materializedMode = "working_tree";
    }

    const cowStrategy = opts.cowStrategy ?? (await detectCowStrategy(dirname(targetWorktreePath)));
    const includeSet = new Set<string>([
      ...readWorktreeInclude(sourceWorktreePath),
      ...readWorktreeInclude(repoPath),
      ...(opts.includePaths ?? []),
    ]);

    const copiedIncludes = await copyWorktreeIncludes({
      sourceRoot: sourceWorktreePath,
      fallbackSourceRoot: repoPath !== sourceWorktreePath ? repoPath : undefined,
      targetWorktree: targetWorktreePath,
      includeEntries: includeSet,
      cowStrategy,
      replaceExistingDir: true,
    });

    const headOid = (await runGit(targetWorktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    return {
      repoPath,
      sourceWorktreePath,
      worktreePath: targetWorktreePath,
      branch: safeBranch,
      baseRef: effectiveBaseRef,
      headOid,
      cowStrategy,
      copiedIncludes,
      materializedMode,
    };
  } catch (err) {
    // Best-effort rollback of newly created worktree and branch on post-creation error
    await runGit(repoPath, ["worktree", "remove", "--force", "--", targetWorktreePath]).catch(
      () => undefined,
    );
    await runGit(repoPath, ["branch", "-D", safeBranch]).catch(() => undefined);
    throw err;
  }
}

export async function removeWorktree(params: {
  repoPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
}): Promise<void> {
  const repoPath = resolve(params.repoPath);
  const worktreePath = resolve(params.worktreePath);

  let branchToDelete: string | undefined;
  if (params.deleteBranch) {
    const existing = await listWorktrees(repoPath).catch(() => []);
    const targetNorm = existsSync(worktreePath)
      ? (() => {
          try {
            return realpathSync(worktreePath);
          } catch {
            return worktreePath;
          }
        })()
      : worktreePath;
    const match = existing.find((wt) => {
      const wtAbs = resolve(wt.path);
      if (wtAbs === worktreePath || wtAbs === targetNorm) return true;
      if (existsSync(wtAbs)) {
        try {
          return realpathSync(wtAbs) === targetNorm;
        } catch {
          return false;
        }
      }
      return false;
    });
    if (match?.branch?.startsWith("refs/heads/")) {
      branchToDelete = match.branch.slice("refs/heads/".length);
    }
  }

  const args = ["worktree", "remove"];
  if (params.force) args.push("--force");
  args.push("--", worktreePath);
  await runGit(repoPath, args);

  if (params.deleteBranch && branchToDelete) {
    const safeBranch = assertSafeGitRef(branchToDelete, "branch");
    await runGit(repoPath, ["branch", params.force ? "-D" : "-d", safeBranch]).catch(() => undefined);
  }
}

export interface GcOrphanWorktreesOptions {
  repoPath: string;
  /** Worktree paths currently bound to active sessions (preserved untouched). */
  activeWorktreePaths?: Iterable<string>;
  /** Preview candidates without deleting worktrees or branches. */
  dryRun?: boolean;
  /** Also remove dirty worktrees (default false: dirty worktrees are preserved). */
  force?: boolean;
  /** Also delete local branches of removed orphan worktrees (default true). */
  deleteBranch?: boolean;
}

export interface GcOrphanWorktreeCandidate {
  worktreePath: string;
  branch?: string;
  status:
    | "removed"
    | "would_remove"
    | "skipped_dirty"
    | "skipped_active"
    | "skipped_main"
    | "pruned_missing"
    | "error";
  reason?: string;
}

export interface GcOrphanWorktreesResult {
  repoPath: string;
  dryRun: boolean;
  prunedMetadata: boolean;
  removedCount: number;
  skippedCount: number;
  candidates: GcOrphanWorktreeCandidate[];
}

function tryCanonicalRealpath(p: string): string {
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return p;
  }
}

function normalizePathSet(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  for (const raw of paths) {
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    out.add(norm(abs));
    if (existsSync(abs)) {
      out.add(norm(tryCanonicalRealpath(abs)));
    }
  }
  return out;
}

/**
 * Garbage-collects orphaned linked Git worktrees under `repoPath`:
 * - Always preserves the primary repository worktree.
 * - Always preserves worktrees listed in `activeWorktreePaths`.
 * - Preserves dirty worktrees by default unless `force: true`.
 * - Prunes stale Git worktree metadata when `dryRun` is false.
 */
export async function gcOrphanWorktrees(
  opts: GcOrphanWorktreesOptions,
): Promise<GcOrphanWorktreesResult> {
  const repoPath = resolve(opts.repoPath);
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const deleteBranch = opts.deleteBranch ?? true;
  const activeSet = normalizePathSet(opts.activeWorktreePaths ?? []);
  const mainSet = normalizePathSet([repoPath]);
  const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

  const worktrees = await listWorktrees(repoPath);
  const candidates: GcOrphanWorktreeCandidate[] = [];
  let removedCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < worktrees.length; i++) {
    const wt = worktrees[i]!;
    const wtAbs = resolve(wt.path);
    const wtReal = existsSync(wtAbs) ? tryCanonicalRealpath(wtAbs) : wtAbs;
    const branchShort = wt.branch?.startsWith("refs/heads/")
      ? wt.branch.slice("refs/heads/".length)
      : wt.branch;

    if (i === 0 || mainSet.has(normKey(wtAbs)) || mainSet.has(normKey(wtReal))) {
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: "skipped_main",
        reason: "Primary repository worktree",
      });
      skippedCount += 1;
      continue;
    }

    if (activeSet.has(normKey(wtAbs)) || activeSet.has(normKey(wtReal))) {
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: "skipped_active",
        reason: "Referenced by active session",
      });
      skippedCount += 1;
      continue;
    }

    if (!existsSync(wtAbs)) {
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: dryRun ? "would_remove" : "pruned_missing",
        reason: "Worktree directory missing on disk",
      });
      if (!dryRun) removedCount += 1;
      continue;
    }

    const status = await getWorktreeStatus(wtAbs);
    if (!status.clean && !force) {
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: "skipped_dirty",
        reason: `Uncommitted changes (${status.files.length} files)`,
      });
      skippedCount += 1;
      continue;
    }

    if (dryRun) {
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: "would_remove",
      });
      continue;
    }

    try {
      await removeWorktree({
        repoPath,
        worktreePath: wtAbs,
        force,
        deleteBranch,
      });
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: "removed",
      });
      removedCount += 1;
    } catch (err) {
      candidates.push({
        worktreePath: wtAbs,
        ...(branchShort ? { branch: branchShort } : {}),
        status: "error",
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let prunedMetadata = false;
  if (!dryRun) {
    await runGit(repoPath, ["worktree", "prune"]).catch(() => undefined);
    prunedMetadata = true;
  }

  return {
    repoPath,
    dryRun,
    prunedMetadata,
    removedCount,
    skippedCount,
    candidates,
  };
}

export async function listWorktrees(repoPath: string): Promise<Array<{ path: string; head?: string; branch?: string }>> {
  const { stdout } = await runGit(resolve(repoPath), ["worktree", "list", "--porcelain"]);
  const entries: Array<{ path: string; head?: string; branch?: string }> = [];
  let current: { path: string; head?: string; branch?: string } | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length).trim() };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}

function splitLeadingSpaces(line: string, count: number): string[] {
  const out: string[] = [];
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const sp = line.indexOf(" ", pos);
    if (sp < 0) return out;
    out.push(line.slice(pos, sp));
    pos = sp + 1;
  }
  out.push(line.slice(pos));
  return out;
}

export interface GetWorktreeStatusOptions {
  repoPath?: string;
  baseRef?: string;
  /** When true, also returns `availableBaseRefs` (local + origin branches), `defaultBaseRef`, and resolved `repoPath`. */
  includeRefs?: boolean;
  /**
   * When true, upgrades default local branch `baseRef` (e.g. `dev` / `main`) to `origin/<baseRef>`
   * whenever `origin/<baseRef>` exists and is not behind the local branch (or falls back to repo default).
   */
  preferRemoteBase?: boolean;
}

const DEFAULT_BRANCH_PROBE_ORDER = ["main", "master", "dev", "develop"] as const;

async function resolveCommitOid(cwd: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    const oid = stdout.trim();
    return oid.length > 0 ? oid : null;
  } catch {
    return null;
  }
}

async function isCommitAncestor(
  cwd: string,
  ancestorOid: string,
  descendantOid: string,
): Promise<boolean> {
  if (ancestorOid === descendantOid) return true;
  try {
    await runGit(cwd, ["merge-base", "--is-ancestor", ancestorOid, descendantOid]);
    return true;
  } catch {
    return false;
  }
}

async function pickPreferredLocalOrOriginBranch(
  cwd: string,
  branchName: string,
): Promise<string | null> {
  const remoteRef = `origin/${branchName}`;
  const [remoteOid, localOid] = await Promise.all([
    resolveCommitOid(cwd, `refs/remotes/origin/${branchName}`),
    resolveCommitOid(cwd, `refs/heads/${branchName}`),
  ]);
  if (remoteOid && !localOid) {
    return remoteRef;
  }
  if (remoteOid && localOid) {
    const remoteNotBehindLocal = await isCommitAncestor(cwd, localOid, remoteOid);
    return remoteNotBehindLocal ? remoteRef : branchName;
  }
  if (localOid) {
    return branchName;
  }
  return null;
}

/**
 * Resolves the preferred default Compare baseline ref for a worktree:
 * - If `origin/<branch>` exists and is NOT behind local `<branch>` (equal or ahead, or local absent),
 *   prefers `origin/<branch>` so worktree diffs never include stale upstream history from an unpulled
 *   local default branch.
 * - Falls back to local `<branch>` when no remote exists or local `<branch>` is ahead/diverged.
 * - Preserves explicit remote-tracking refs (e.g. `origin/release/v22.3.0`), tags, and commit SHAs.
 */
export async function resolvePreferredDefaultBaseRef(
  worktreePath: string,
  candidateBaseRef?: string | null,
): Promise<string> {
  const cwd = resolve(worktreePath);
  const clean = candidateBaseRef?.trim() || undefined;
  const safeCandidate =
    clean && clean !== "HEAD" ? assertSafeGitRef(clean, "baseRef") : undefined;

  if (safeCandidate) {
    if (safeCandidate.startsWith("refs/") || /^[0-9a-f]{7,64}$/i.test(safeCandidate)) {
      return safeCandidate;
    }

    // Already an explicit remote-tracking ref (e.g. `origin/release/v22.3.0` or `upstream/main`)
    if (
      safeCandidate.startsWith("origin/") ||
      (await resolveCommitOid(cwd, `refs/remotes/${safeCandidate}`)) !== null
    ) {
      if ((await resolveCommitOid(cwd, safeCandidate)) !== null) {
        return safeCandidate;
      }
    } else {
      const preferred = await pickPreferredLocalOrOriginBranch(cwd, safeCandidate);
      if (preferred) {
        return preferred;
      }
      if ((await resolveCommitOid(cwd, safeCandidate)) !== null) {
        return safeCandidate;
      }
    }
  }

  // Auto-detect repository default branch from `refs/remotes/origin/HEAD`, then common branch names
  try {
    const { stdout } = await runGit(cwd, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    const remoteHead = stdout.trim();
    if (remoteHead) {
      const shortBranch = remoteHead.replace(/^origin\//, "");
      if (shortBranch && shortBranch !== remoteHead) {
        const preferred = await pickPreferredLocalOrOriginBranch(cwd, shortBranch);
        if (preferred) return preferred;
      }
      if ((await resolveCommitOid(cwd, remoteHead)) !== null) {
        return remoteHead;
      }
    }
  } catch {
    // ignore if origin/HEAD is unset
  }

  for (const branchName of DEFAULT_BRANCH_PROBE_ORDER) {
    const preferred = await pickPreferredLocalOrOriginBranch(cwd, branchName);
    if (preferred) return preferred;
  }

  return "HEAD";
}

/**
 * Inspects real-time Git status for a worktree/checkout using `-c core.quotePath=false`
 * and `--porcelain=v2 --branch -z` so CJK & space-containing filenames are never octal-escaped.
 *
 * When `worktreePath` no longer exists on disk, returns a graceful `exists: false` status
 * instead of throwing. When `opts.baseRef` is provided, it is strictly validated against
 * flag injection; if syntactically valid but unresolvable in Git, `aheadOfBase` and
 * `mergedIntoBase` remain `undefined` (never `0`) so callers fail closed.
 */
export async function getWorktreeStatus(
  worktreePath: string,
  opts?: GetWorktreeStatusOptions,
): Promise<WorktreeStatus> {
  const safeBaseRef =
    opts?.baseRef !== undefined && opts.baseRef !== ""
      ? assertSafeGitRef(opts.baseRef, "baseRef")
      : undefined;

  const cwd = resolve(worktreePath);
  if (!existsSync(cwd)) {
    return {
      worktreePath: cwd,
      branch: "",
      exists: false,
      ahead: 0,
      behind: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      clean: true,
      files: [],
    };
  }

  const { stdout } = await runGit(cwd, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
  ]);

  let branch = "HEAD";
  let headOid: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const files: WorktreeStatusFile[] = [];

  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith("# ")) {
      if (entry.startsWith("# branch.oid ")) {
        const val = entry.slice("# branch.oid ".length).trim();
        if (val && val !== "(initial)") headOid = val;
      } else if (entry.startsWith("# branch.head ")) {
        const val = entry.slice("# branch.head ".length).trim();
        if (val) branch = val;
      } else if (entry.startsWith("# branch.upstream ")) {
        const val = entry.slice("# branch.upstream ".length).trim();
        if (val) upstream = val;
      } else if (entry.startsWith("# branch.ab ")) {
        const m = /\+(\d+)\s+-(\d+)/.exec(entry);
        if (m) {
          ahead = Number(m[1]) || 0;
          behind = Number(m[2]) || 0;
        }
      }
      continue;
    }

    if (entry.startsWith("? ")) {
      const filePath = entry.slice(2);
      if (filePath) {
        files.push({
          path: filePath,
          stagedStatus: " ",
          unstagedStatus: "?",
          untracked: true,
        });
      }
      continue;
    }

    if (entry.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const parts = splitLeadingSpaces(entry, 8);
      const xy = parts[1] ?? "..";
      const filePath = parts[8];
      if (filePath) {
        files.push({
          path: filePath,
          stagedStatus: xy[0] === "." ? " " : (xy[0] ?? " "),
          unstagedStatus: xy[1] === "." ? " " : (xy[1] ?? " "),
          untracked: false,
        });
      }
      continue;
    }

    if (entry.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const parts = splitLeadingSpaces(entry, 9);
      const xy = parts[1] ?? "..";
      const filePath = parts[9];
      const origPath = tokens[i + 1];
      i += 1;
      if (filePath) {
        files.push({
          path: filePath,
          ...(origPath ? { origPath } : {}),
          stagedStatus: xy[0] === "." ? " " : (xy[0] ?? " "),
          unstagedStatus: xy[1] === "." ? " " : (xy[1] ?? " "),
          untracked: false,
        });
      }
      continue;
    }

    if (entry.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = splitLeadingSpaces(entry, 10);
      const xy = parts[1] ?? "UU";
      const filePath = parts[10];
      if (filePath) {
        files.push({
          path: filePath,
          stagedStatus: xy[0] === "." ? " " : (xy[0] ?? "U"),
          unstagedStatus: xy[1] === "." ? " " : (xy[1] ?? "U"),
          untracked: false,
        });
      }
    }
  }

  if (branch === "(detached)") {
    branch = headOid ? `detached@${headOid.slice(0, 7)}` : "HEAD";
  }

  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  for (const f of files) {
    if (f.untracked) {
      untrackedCount += 1;
    } else {
      if (f.stagedStatus.trim().length > 0) stagedCount += 1;
      if (f.unstagedStatus.trim().length > 0) unstagedCount += 1;
    }
  }

  const requestedRepo = opts?.repoPath?.trim() ? resolve(opts.repoPath) : undefined;
  const baseCheckCwd = requestedRepo && existsSync(requestedRepo) ? requestedRepo : cwd;

  let defaultBaseRef: string | undefined;
  if (opts?.includeRefs || opts?.preferRemoteBase) {
    defaultBaseRef = await resolvePreferredDefaultBaseRef(baseCheckCwd, safeBaseRef);
  }

  const effectiveBaseForComparison =
    opts?.preferRemoteBase && defaultBaseRef && defaultBaseRef !== "HEAD"
      ? defaultBaseRef
      : safeBaseRef;

  let aheadOfBase: number | undefined;
  let behindOfBase: number | undefined;
  let mergedIntoBase: boolean | undefined;
  let baseRefValid: boolean | undefined;
  if (effectiveBaseForComparison) {
    const baseOid = await resolveCommitOid(baseCheckCwd, effectiveBaseForComparison);
    baseRefValid = baseOid !== null;
    if (baseOid && headOid) {
      try {
        const { stdout: countRaw } = await runGit(baseCheckCwd, [
          "rev-list",
          "--left-right",
          "--count",
          `${baseOid}...${headOid}`,
        ]);
        const parts = countRaw.trim().split(/\s+/);
        const parsedBehind = Number.parseInt(parts[0] ?? "", 10);
        const parsedAhead = Number.parseInt(parts[1] ?? "", 10);
        if (Number.isFinite(parsedBehind) && parsedBehind >= 0) {
          behindOfBase = parsedBehind;
        }
        if (Number.isFinite(parsedAhead) && parsedAhead >= 0) {
          aheadOfBase = parsedAhead;
        }
      } catch {
        // ignore if commit range cannot be computed
      }

      try {
        await runGit(baseCheckCwd, ["merge-base", "--is-ancestor", headOid, baseOid]);
        mergedIntoBase = true;
      } catch (err) {
        const exitCode = (err as { code?: number | string })?.code;
        if (exitCode === 1) {
          mergedIntoBase = false;
        }
      }
    }
  }

  let availableBaseRefs: string[] | undefined;
  let resolvedRepoPath: string | undefined;
  if (opts?.includeRefs) {
    const refSet = new Set<string>();
    if (defaultBaseRef) refSet.add(defaultBaseRef);
    if (safeBaseRef) refSet.add(safeBaseRef);
    refSet.add("HEAD");
    if (upstream) refSet.add(upstream);
    try {
      const { stdout: refsRaw } = await runGit(cwd, [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)",
        "refs/heads",
        "refs/remotes/origin",
      ]);
      for (const rawLine of refsRaw.split(/\r?\n/)) {
        const ref = rawLine.trim();
        if (!ref || ref === "origin" || ref === "origin/HEAD") continue;
        refSet.add(ref);
        if (refSet.size >= 48) break;
      }
    } catch {
      // non-fatal: keep baseRef/HEAD/upstream
    }
    availableBaseRefs = [...refSet];
    try {
      resolvedRepoPath = await resolveGitMainRepoPath(cwd);
    } catch {
      // non-fatal
    }
  }

  return {
    worktreePath: cwd,
    branch,
    exists: true,
    ...(headOid ? { headOid } : {}),
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    ...(aheadOfBase !== undefined ? { aheadOfBase } : {}),
    ...(behindOfBase !== undefined ? { behindOfBase } : {}),
    ...(mergedIntoBase !== undefined ? { mergedIntoBase } : {}),
    ...(defaultBaseRef ? { defaultBaseRef } : {}),
    ...(baseRefValid !== undefined ? { baseRefValid } : {}),
    stagedCount,
    unstagedCount,
    untrackedCount,
    clean: files.length === 0,
    files,
    ...(availableBaseRefs ? { availableBaseRefs } : {}),
    ...(resolvedRepoPath ? { repoPath: resolvedRepoPath } : {}),
  };
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function formatUntrackedFileUnifiedDiff(
  relPath: string,
  realWorktree: string,
  maxFileBytes: number,
  statOnly = false,
): string {
  try {
    if (
      !relPath ||
      relPath.includes("\0") ||
      relPath
        .split(/[\\/]+/)
        .filter(Boolean)
        .some((seg) => seg.toLowerCase() === ".git")
    ) {
      return "";
    }
    const candidatePath = resolve(realWorktree, relPath);
    if (!isPathStrictlyInside(realWorktree, candidatePath)) {
      return "";
    }
    const lstat = safeLstat(candidatePath);
    if (!lstat) return "";

    let realTarget: string;
    try {
      realTarget = realpathSync(candidatePath);
    } catch {
      return ""; // Dangling or unreadable symlink
    }
    if (
      !isPathStrictlyInside(realWorktree, realTarget) ||
      isGitMetadataPath(realWorktree, realTarget)
    ) {
      return ""; // Reject escaping symlinks & .git metadata targets
    }

    const targetStat = safeLstat(realTarget);
    if (!targetStat || !targetStat.isFile()) return "";

    if (statOnly) {
      return ` ${relPath} (untracked)\n`;
    }

    if (isSensitiveRepoFile(relPath) || isSensitiveRepoFile(realTarget)) {
      return [
        `diff --git a/${relPath} b/${relPath}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${relPath}`,
        "@@ -0,0 +1,1 @@",
        "+[REDACTED: sensitive file content omitted]",
        "",
      ].join("\n");
    }

    if (targetStat.size > maxFileBytes) {
      return [
        `diff --git a/${relPath} b/${relPath}`,
        "new file mode 100644",
        `Binary files /dev/null and b/${relPath} differ`,
        "",
      ].join("\n");
    }
    const buf = readFileSync(realTarget);
    if (isBinaryBuffer(buf)) {
      return [
        `diff --git a/${relPath} b/${relPath}`,
        "new file mode 100644",
        `Binary files /dev/null and b/${relPath} differ`,
        "",
      ].join("\n");
    }
    const text = buf.toString("utf-8");
    const hasTrailingNewline = text.endsWith("\n");
    const rawLines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").split("\n");
    if (hasTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }
    const header = [
      `diff --git a/${relPath} b/${relPath}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${relPath}`,
    ];
    if (rawLines.length === 0) {
      return `${header.join("\n")}\n`;
    }
    header.push(`@@ -0,0 +1,${rawLines.length} @@`);
    for (const line of rawLines) {
      header.push(`+${line}`);
    }
    if (!hasTrailingNewline) {
      header.push("\\ No newline at end of file");
    }
    return `${header.join("\n")}\n`;
  } catch {
    return "";
  }
}

async function resolveOptionalGitRef(cwd: string, ref: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Produces a live unified diff for a Git worktree/checkout using `-c core.quotePath=false`
 * across three modes:
 * - `"working_tree"`: all uncommitted tracked changes (staged + unstaged vs HEAD) + untracked non-ignored files
 * - `"staged"`: currently staged changes (`git diff --cached`)
 * - `"vs_base"`: working tree changes relative to `merge-base(baseRef, HEAD)` (defaults to main/master/HEAD;
 *   falls back to `baseRef` when histories are unrelated), equivalent to three-dot `baseRef...HEAD` plus
 *   uncommitted tracked working-tree edits so upstream commits on `baseRef` are never pulled in as reverse diffs
 */
export async function getWorktreeLiveDiff(
  worktreePath: string,
  opts: {
    mode?: WorktreeLiveDiffMode;
    baseRef?: string;
    preferRemoteBase?: boolean;
    maxDiffBytes?: number;
    paths?: string[];
    statOnly?: boolean;
    excludePatterns?: string[];
  } = {},
): Promise<WorktreeLiveDiffResult & { mergeBaseOid?: string }> {
  const cwd = resolve(worktreePath);
  const mode: WorktreeLiveDiffMode = opts.mode ?? "working_tree";
  const maxDiffBytes = opts.maxDiffBytes ?? 4 * 1024 * 1024;
  const statOnly = Boolean(opts.statOnly);
  const pathspecs = buildGitPathspecs({
    paths: opts.paths,
    excludePatterns: opts.excludePatterns,
  });
  let diff = "";
  let truncated = false;
  let resolvedBaseRef: string | undefined =
    opts.baseRef !== undefined && opts.baseRef !== ""
      ? assertSafeGitRef(opts.baseRef, "baseRef")
      : undefined;
  let mergeBaseOid: string | undefined;

  if (mode === "staged") {
    const args = ["-c", "core.quotePath=false", "diff", "--cached"];
    if (statOnly) args.push("--stat");
    args.push("--", ...pathspecs);
    const res = await runGitBounded(cwd, args, { maxOutputBytes: maxDiffBytes });
    diff = res.stdout;
    truncated = res.truncated;
  } else if (mode === "vs_base") {
    const hasHead = await resolveOptionalGitRef(cwd, "HEAD");
    if (!resolvedBaseRef || opts.preferRemoteBase) {
      resolvedBaseRef = await resolvePreferredDefaultBaseRef(cwd, resolvedBaseRef);
    }
    if (!hasHead && !(await resolveOptionalGitRef(cwd, resolvedBaseRef))) {
      // Brand-new repo with unborn HEAD (0 commits) — return empty diff gracefully
      diff = "";
    } else {
      let diffTarget = resolvedBaseRef;
      if (hasHead) {
        try {
          const mb = (await runGit(cwd, ["merge-base", resolvedBaseRef, "HEAD"])).stdout.trim();
          if (/^[0-9a-f]{7,64}$/i.test(mb)) {
            mergeBaseOid = mb;
            diffTarget = mb;
          }
        } catch {
          // Unrelated histories — fall back cleanly to resolvedBaseRef
        }
      }
      const args = ["-c", "core.quotePath=false", "diff"];
      if (statOnly) args.push("--stat");
      args.push(diffTarget, "--", ...pathspecs);
      const res = await runGitBounded(cwd, args, { maxOutputBytes: maxDiffBytes });
      diff = res.stdout;
      truncated = res.truncated;
    }
  } else {
    const hasHead = await resolveOptionalGitRef(cwd, "HEAD");
    const args = ["-c", "core.quotePath=false", "diff"];
    if (statOnly) args.push("--stat");
    args.push(hasHead ? "HEAD" : "--cached", "--", ...pathspecs);
    const res = await runGitBounded(cwd, args, { maxOutputBytes: maxDiffBytes });
    diff = res.stdout;
    truncated = res.truncated;

    // Also include untracked non-ignored files in working_tree mode (unless already capped)
    if (!truncated) {
      const lsArgs = ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"];
      if (pathspecs.length > 0) {
        lsArgs.push("--", ...pathspecs);
      }
      const { stdout: untrackedRaw } = await runGit(cwd, lsArgs);
      const realWorktree = realpathSync(cwd);
      const untracked = untrackedRaw.split("\0").filter(Boolean).slice(0, 60);
      for (const rel of untracked) {
        if (Buffer.byteLength(diff, "utf-8") >= maxDiffBytes) {
          truncated = true;
          break;
        }
        const chunk = formatUntrackedFileUnifiedDiff(rel, realWorktree, 512 * 1024, statOnly);
        if (chunk) {
          diff = diff && !diff.endsWith("\n") ? `${diff}\n${chunk}` : `${diff}${chunk}`;
        }
      }
    }
  }

  const diffBuf = Buffer.from(diff, "utf-8");
  if (diffBuf.byteLength > maxDiffBytes) {
    diff = trimIncompleteUtf8Tail(diffBuf.subarray(0, maxDiffBytes)).toString("utf-8");
    truncated = true;
  }

  return {
    diff,
    mode,
    ...(resolvedBaseRef ? { baseRef: resolvedBaseRef } : {}),
    ...(mergeBaseOid ? { mergeBaseOid } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

const COMMIT_SHA_RE = /^[0-9a-fA-F]{7,40}$/;

/**
 * Strictly validates a Git commit SHA (7-40 hex chars, zero whitespace or flag characters).
 */
export function assertSafeCommitSha(commitSha: string): string {
  if (typeof commitSha !== "string" || !COMMIT_SHA_RE.test(commitSha)) {
    throw new Error(
      `Invalid commitSha "${String(commitSha)}": must be a 7-40 character hexadecimal Git commit SHA`,
    );
  }
  return commitSha;
}

export interface GetWorktreeCommitLogOptions {
  worktreePath: string;
  baseRef?: string;
  limit?: number;
}

/**
 * Lists chronological commits for a worktree using `baseRef..HEAD` when `baseRef` is reachable
 * (and distinct from `"HEAD"`), falling back to `-n <limit> HEAD` otherwise.
 */
export async function getWorktreeCommitLog(
  opts: GetWorktreeCommitLogOptions,
): Promise<WorktreeCommitLogResult> {
  const safeBaseRef =
    opts.baseRef !== undefined && opts.baseRef !== ""
      ? assertSafeGitRef(opts.baseRef, "baseRef")
      : undefined;
  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 30)));
  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }

  const hasHead = await resolveOptionalGitRef(cwd, "HEAD");
  if (!hasHead) {
    return {
      commits: [],
      ...(safeBaseRef ? { baseRef: safeBaseRef } : {}),
      totalAhead: 0,
    };
  }

  let useBaseRange = false;
  let totalAhead = 0;
  if (safeBaseRef && safeBaseRef !== "HEAD") {
    const baseReachable = await resolveOptionalGitRef(cwd, `${safeBaseRef}^{commit}`);
    if (baseReachable) {
      useBaseRange = true;
      try {
        const { stdout: countOut } = await runGit(cwd, [
          "rev-list",
          "--count",
          `${safeBaseRef}..HEAD`,
        ]);
        const parsedCount = Number.parseInt(countOut.trim(), 10);
        if (Number.isFinite(parsedCount) && parsedCount >= 0) {
          totalAhead = parsedCount;
        }
      } catch {
        useBaseRange = false;
      }
    }
  }

  const rangeArg = useBaseRange && safeBaseRef ? `${safeBaseRef}..HEAD` : "HEAD";
  const { stdout } = await runGit(cwd, [
    "-c",
    "core.quotePath=false",
    "log",
    "--no-color",
    "-n",
    String(limit),
    "--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f",
    "--shortstat",
    rangeArg,
    "--",
  ]);

  const commits: WorktreeCommitEntry[] = [];
  for (const rawRecord of stdout.split("\x1e")) {
    if (!rawRecord.trim()) continue;
    const fields = rawRecord.split("\x1f");
    if (fields.length < 5) continue;
    const sha = (fields[0] ?? "").trim();
    if (!COMMIT_SHA_RE.test(sha)) continue;
    const shortSha = (fields[1] ?? "").trim() || sha.slice(0, 7);
    const subject = (fields[2] ?? "").replace(/[\r\n]+/g, " ").trim();
    const authorName = (fields[3] ?? "").trim();
    const authoredSec = Number.parseInt((fields[4] ?? "").trim(), 10);
    const authoredAtMs = Number.isFinite(authoredSec) && authoredSec >= 0 ? authoredSec * 1000 : 0;
    const statText = fields.slice(5).join("\x1f");

    const filesMatch = /(\d+)\s+files?\s+changed/i.exec(statText);
    const insMatch = /(\d+)\s+insertions?\(\+\)/i.exec(statText);
    const delMatch = /(\d+)\s+deletions?\(-\)/i.exec(statText);

    commits.push({
      sha,
      shortSha,
      subject,
      authorName,
      authoredAtMs,
      filesChanged: filesMatch ? Number.parseInt(filesMatch[1]!, 10) || 0 : 0,
      insertions: insMatch ? Number.parseInt(insMatch[1]!, 10) || 0 : 0,
      deletions: delMatch ? Number.parseInt(delMatch[1]!, 10) || 0 : 0,
    });
  }

  if (!useBaseRange) {
    totalAhead = commits.length;
  }

  return {
    commits,
    ...(safeBaseRef ? { baseRef: safeBaseRef } : {}),
    totalAhead,
  };
}

export interface GetWorktreeCommitDiffOptions {
  worktreePath: string;
  commitSha: string;
  maxDiffBytes?: number;
}

/**
 * Returns a bounded unified patch (`git show --patch --no-color --format=medium <sha>`)
 * and commit metadata for a strictly validated hexadecimal commit SHA.
 */
export async function getWorktreeCommitDiff(
  opts: GetWorktreeCommitDiffOptions,
): Promise<WorktreeCommitDiffResult> {
  const safeSha = assertSafeCommitSha(opts.commitSha);
  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }
  const maxDiffBytes = Math.max(1024, Math.trunc(opts.maxDiffBytes ?? 4 * 1024 * 1024));

  const { stdout: metaOut } = await runGit(cwd, [
    "-c",
    "core.quotePath=false",
    "show",
    "-s",
    "--no-color",
    "--format=%H%x1f%s%x1f%an%x1f%at",
    safeSha,
    "--",
  ]);
  const metaParts = metaOut.trimEnd().split("\x1f");
  const resolvedSha = (metaParts[0] ?? "").trim();
  if (!COMMIT_SHA_RE.test(resolvedSha)) {
    throw new Error(`Unknown revision or commitSha: ${safeSha}`);
  }
  const subject = (metaParts[1] ?? "").replace(/[\r\n]+/g, " ").trim();
  const authorName = (metaParts[2] ?? "").trim();
  const authoredSec = Number.parseInt((metaParts[3] ?? "").trim(), 10);
  const authoredAtMs = Number.isFinite(authoredSec) && authoredSec >= 0 ? authoredSec * 1000 : 0;

  const { stdout: patchOut } = await runGit(cwd, [
    "-c",
    "core.quotePath=false",
    "show",
    "--patch",
    "--no-color",
    "--format=medium",
    resolvedSha,
  ]);
  const rawBuf = Buffer.from(patchOut, "utf-8");
  const byteSize = rawBuf.byteLength;
  const truncated = byteSize > maxDiffBytes;
  const diff = truncated
    ? trimIncompleteUtf8Tail(rawBuf.subarray(0, maxDiffBytes)).toString("utf-8")
    : patchOut;

  return {
    commitSha: resolvedSha,
    subject,
    authorName,
    authoredAtMs,
    diff,
    truncated,
    byteSize,
  };
}

function validateStageRelativePath(realRoot: string, rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) {
    throw new Error("Invalid path: must be a non-empty string without NUL bytes");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === ".") {
    throw new Error(`Invalid path "${rawPath}": must reference a file inside the worktree`);
  }
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Invalid path "${rawPath}": absolute paths are not allowed`);
  }

  let posix = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  if (!posix || posix === ".") {
    throw new Error(`Invalid path "${rawPath}": must reference a file inside the worktree`);
  }

  const segments = posix.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(
        `Invalid path "${rawPath}": path traversal or empty segment is not allowed`,
      );
    }
    if (seg.toLowerCase() === ".git") {
      throw new Error(`Access to ".git" metadata is not allowed: "${rawPath}"`);
    }
  }

  const normalizedRel = segments.join("/");
  const absCandidate = resolve(realRoot, normalizedRel);
  if (!isPathStrictlyInside(realRoot, absCandidate) || isGitMetadataPath(realRoot, absCandidate)) {
    throw new Error(`Path "${rawPath}" escapes worktree root`);
  }

  // Verify existing path segments do not traverse out of realRoot via symlinks
  // (allow missing leaf so deleted tracked files can still be staged/unstaged cleanly).
  let cursor = realRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = safeLstat(cursor);
    if (!st) break;
    if (st.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(cursor);
      } catch {
        throw new Error(`Path "${rawPath}" contains a broken or unreadable symbolic link`);
      }
      if (
        !isPathStrictlyInside(realRoot, realTarget) ||
        isGitMetadataPath(realRoot, realTarget)
      ) {
        throw new Error(`Path "${rawPath}" escapes worktree root via symbolic link`);
      }
    }
  }

  return normalizedRel;
}

export interface StageOrUnstageWorktreeFilesOptions {
  worktreePath: string;
  paths: string[];
  action: WorktreeStageAction;
}

/**
 * Safely stages (`git add --`) or unstages (`git restore --staged --` with unborn-HEAD /
 * legacy fallback) validated worktree-relative file paths and returns updated `WorktreeStatus`.
 * Blocks path traversal, absolute paths, `.git` metadata, and staging sensitive secret files.
 */
export async function stageOrUnstageWorktreeFiles(
  opts: StageOrUnstageWorktreeFilesOptions,
): Promise<WorktreeStatus> {
  if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
    throw new Error("Invalid paths: must provide at least one file path");
  }
  if (opts.action !== "stage" && opts.action !== "unstage") {
    throw new Error(`Invalid stage action "${String(opts.action)}": expected "stage" or "unstage"`);
  }

  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }
  const realRoot = realpathSync(cwd);
  const rootStat = safeLstat(realRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${cwd}`);
  }

  const normalizedPaths: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of opts.paths) {
    const normalizedRel = validateStageRelativePath(realRoot, rawPath);
    if (opts.action === "stage" && isSensitiveRepoFile(normalizedRel)) {
      throw new RepoFileError(
        "SENSITIVE_FILE_BLOCKED",
        `SENSITIVE_FILE_BLOCKED: Refusing to stage sensitive file "${normalizedRel}"`,
      );
    }
    if (!seen.has(normalizedRel)) {
      seen.add(normalizedRel);
      normalizedPaths.push(normalizedRel);
    }
  }

  if (opts.action === "stage") {
    await runGit(cwd, ["add", "--", ...normalizedPaths]);
  } else {
    const hasHead = await resolveOptionalGitRef(cwd, "HEAD");
    if (hasHead) {
      try {
        await runGit(cwd, ["restore", "--staged", "--", ...normalizedPaths]);
      } catch {
        await runGit(cwd, ["reset", "HEAD", "--", ...normalizedPaths]);
      }
    } else {
      try {
        await runGit(cwd, ["rm", "--cached", "--", ...normalizedPaths]);
      } catch {
        await runGit(cwd, ["reset", "--", ...normalizedPaths]);
      }
    }
  }

  return getWorktreeStatus(cwd);
}

function extractExecErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
    const stdout = typeof rec.stdout === "string" ? rec.stdout.trim() : "";
    if (stderr) return stderr;
    if (stdout) return stdout;
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
  }
  return fallback;
}

export interface CommitWorktreeOptions {
  worktreePath: string;
  message: string;
  stageAll?: boolean;
}

/**
 * Safely creates a Git commit in `worktreePath`:
 * - Validates a non-empty commit message.
 * - Optionally stages tracked & non-sensitive untracked changes when `stageAll: true`.
 * - Executes `git commit -m <message>` via `execFile` (STRICTLY NEVER passes `--no-verify`),
 *   preserving pre-commit / commit-msg hook output cleanly on failure.
 */
export async function commitWorktree(opts: CommitWorktreeOptions): Promise<WorktreeCommitResult> {
  if ("noVerify" in opts && (opts as Record<string, unknown>).noVerify !== undefined) {
    throw new Error("GIT_HYGIENE_FORBIDDEN: --no-verify is strictly forbidden in commitWorktree");
  }
  const trimmedMessage = typeof opts.message === "string" ? opts.message.trim() : "";
  if (!trimmedMessage) {
    throw new Error("Invalid commit message: must not be empty");
  }

  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }
  const realRoot = realpathSync(cwd);
  const rootStat = safeLstat(realRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${cwd}`);
  }

  if (opts.stageAll) {
    // Check non-ignored untracked files for sensitive secrets before staging everything
    const { stdout: untrackedRaw } = await runGit(cwd, [
      "-c",
      "core.quotePath=false",
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    const untracked = untrackedRaw.split("\0").filter(Boolean);
    for (const rel of untracked) {
      if (isSensitiveRepoFile(rel)) {
        throw new RepoFileError(
          "SENSITIVE_FILE_BLOCKED",
          `SENSITIVE_FILE_BLOCKED: Refusing to stage sensitive file "${rel}" via stageAll`,
        );
      }
    }
    await runGit(cwd, ["add", "-A", "--", "."]);
  }

  let stdout = "";
  try {
    const res = await runGit(cwd, ["commit", "-m", trimmedMessage]);
    stdout = res.stdout;
  } catch (err) {
    throw new Error(extractExecErrorMessage(err, "git commit failed"));
  }

  const commitSha = (await runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
  const shortSha = commitSha.slice(0, 7);
  let branch = "HEAD";
  try {
    const sym = (await runGit(cwd, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
    if (sym) branch = sym;
  } catch {
    try {
      const abbrev = (await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
      if (abbrev) branch = abbrev;
    } catch {
      // keep HEAD
    }
  }
  const firstLine =
    stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? `[${branch} ${shortSha}] ${trimmedMessage.split(/\r?\n/)[0] ?? ""}`;

  return {
    commitSha,
    shortSha,
    branch,
    summary: firstLine,
  };
}

export interface DiscardWorktreeFilesOptions {
  worktreePath: string;
  paths: string[];
  includeUntracked?: boolean;
}

/**
 * Safely discards changes for the requested worktree-relative `paths`:
 * - Validates every relative path (rejects `..` traversal, absolute paths, `.git`, escaping symlinks).
 * - MANDATORY SAFETY CHECKPOINT: Captures an isolated-index Hidden Git Ref snapshot via
 *   `captureCheckpoint` BEFORE discarding any file so pre-discard bytes remain 100% recoverable.
 * - Restores tracked files (`git restore --source=HEAD --staged --worktree` with fallback) and
 *   removes selected untracked files ONLY when `includeUntracked: true`.
 */
export async function discardWorktreeFiles(
  opts: DiscardWorktreeFilesOptions,
): Promise<WorktreeDiscardResult> {
  if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
    throw new Error("Invalid paths: must provide at least one file path to discard");
  }

  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }
  const realRoot = realpathSync(cwd);
  const rootStat = safeLstat(realRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${cwd}`);
  }

  const normalizedPaths: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of opts.paths) {
    const normalizedRel = validateStageRelativePath(realRoot, rawPath);
    if (!seen.has(normalizedRel)) {
      seen.add(normalizedRel);
      normalizedPaths.push(normalizedRel);
    }
  }

  // Mandatory Safety Snapshot BEFORE any destructive discard
  const safetySessionId = `discard-safety-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const safety = await captureCheckpoint({
    worktreePath: cwd,
    sessionId: safetySessionId,
    turnIndex: 0,
  });

  const hasHead = await resolveOptionalGitRef(cwd, "HEAD");
  const headPathSet = new Set<string>();
  if (hasHead) {
    const { stdout: headTreeRaw } = await runGit(cwd, [
      "-c",
      "core.quotePath=false",
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      "HEAD",
      "--",
      ...normalizedPaths,
    ]);
    for (const p of headTreeRaw.split("\0").filter(Boolean)) {
      headPathSet.add(p);
    }
  }

  const { stdout: cachedRaw } = await runGit(cwd, [
    "-c",
    "core.quotePath=false",
    "ls-files",
    "--cached",
    "-z",
    "--",
    ...normalizedPaths,
  ]);
  const cachedPathSet = new Set(cachedRaw.split("\0").filter(Boolean));

  const { stdout: untrackedRaw } = await runGit(cwd, [
    "-c",
    "core.quotePath=false",
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ...normalizedPaths,
  ]);
  const untrackedPathSet = new Set(untrackedRaw.split("\0").filter(Boolean));

  const inHeadPaths: string[] = [];
  const stagedOnlyNewPaths: string[] = [];
  const untrackedPaths: string[] = [];

  for (const rel of normalizedPaths) {
    if (headPathSet.has(rel)) {
      inHeadPaths.push(rel);
    } else if (cachedPathSet.has(rel)) {
      stagedOnlyNewPaths.push(rel);
    } else if (untrackedPathSet.has(rel)) {
      untrackedPaths.push(rel);
    }
  }

  const discardedSet = new Set<string>();

  if (inHeadPaths.length > 0) {
    try {
      await runGit(cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...inHeadPaths]);
    } catch {
      await runGit(cwd, ["reset", "HEAD", "--", ...inHeadPaths]);
      await runGit(cwd, ["checkout", "--", ...inHeadPaths]);
    }
    for (const rel of inHeadPaths) discardedSet.add(rel);
  }

  if (stagedOnlyNewPaths.length > 0) {
    try {
      await runGit(cwd, ["rm", "--cached", "--", ...stagedOnlyNewPaths]);
    } catch {
      await runGit(cwd, ["reset", "--", ...stagedOnlyNewPaths]);
    }
    for (const rel of stagedOnlyNewPaths) {
      if (opts.includeUntracked) {
        const absTarget = resolve(realRoot, rel);
        if (isPathStrictlyInside(realRoot, absTarget) && !isGitMetadataPath(realRoot, absTarget)) {
          rmSync(absTarget, { force: true });
        }
      }
      discardedSet.add(rel);
    }
  }

  if (opts.includeUntracked && untrackedPaths.length > 0) {
    for (const rel of untrackedPaths) {
      const absTarget = resolve(realRoot, rel);
      if (!isPathStrictlyInside(realRoot, absTarget) || isGitMetadataPath(realRoot, absTarget)) {
        continue;
      }
      rmSync(absTarget, { force: true });
      discardedSet.add(rel);
    }
  }

  const discardedPaths = normalizedPaths.filter((p) => discardedSet.has(p));

  return {
    discardedPaths,
    safetyCheckpointRef: safety.refName,
    safetyCommitSha: safety.commitOid,
  };
}

export interface CheckoutBranchOptions {
  worktreePath: string;
  branch: string;
  create?: boolean;
  baseRef?: string;
}

/**
 * Safely checks out an existing branch or creates & checks out a new branch (`-b`).
 * Strictly validates `branch` and optional `baseRef` via `assertSafeGitRef`.
 */
export async function checkoutBranch(opts: CheckoutBranchOptions): Promise<WorktreeCheckoutResult> {
  const safeBranch = assertSafeGitRef(opts.branch, "branch");
  const safeBaseRef =
    opts.baseRef !== undefined && opts.baseRef !== ""
      ? assertSafeGitRef(opts.baseRef, "baseRef")
      : undefined;

  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }
  const realRoot = realpathSync(cwd);
  const rootStat = safeLstat(realRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${cwd}`);
  }

  const args = opts.create
    ? ["checkout", "-b", safeBranch, ...(safeBaseRef ? [safeBaseRef] : [])]
    : ["checkout", safeBranch];

  try {
    await runGit(cwd, args);
  } catch (err) {
    throw new Error(extractExecErrorMessage(err, `git checkout ${safeBranch} failed`));
  }

  const headSha = (await runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
  return {
    branch: safeBranch,
    headSha,
    created: Boolean(opts.create),
  };
}

export interface PushWorktreeOptions {
  worktreePath: string;
  remote?: string;
  branch?: string;
  setUpstream?: boolean;
}

const FORCE_FLAG_PATTERN = /^(?:-f|--force|--force-with-lease(?:=.*)?|--force-if-includes)$/i;

/**
 * Safely pushes a branch to a remote (`git push [-u] <remote> <branch>`).
 * Strictly forbids force-pushing (`--force`, `-f`, `--force-with-lease`, or `+refspec`)
 * at both schema and runtime layers.
 */
export async function pushWorktree(opts: PushWorktreeOptions): Promise<WorktreePushResult> {
  const rawRecord = opts as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(rawRecord)) {
    if (/force/i.test(k) && v !== undefined && v !== false) {
      throw new Error("FORCE_PUSH_FORBIDDEN: Force-pushing is strictly forbidden");
    }
    if (typeof v === "string" && FORCE_FLAG_PATTERN.test(v.trim())) {
      throw new Error(`FORCE_PUSH_FORBIDDEN: Disallowed force flag "${v}"`);
    }
  }

  const rawRemote = opts.remote?.trim() || "origin";
  if (FORCE_FLAG_PATTERN.test(rawRemote)) {
    throw new Error(`FORCE_PUSH_FORBIDDEN: Disallowed remote "${rawRemote}"`);
  }
  const safeRemote = assertSafeGitRef(rawRemote, "remote");

  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    throw new Error(`Worktree path does not exist: ${cwd}`);
  }
  const realRoot = realpathSync(cwd);
  const rootStat = safeLstat(realRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${cwd}`);
  }

  let targetBranch: string;
  if (opts.branch !== undefined && opts.branch.trim() !== "") {
    const trimmedBranch = opts.branch.trim();
    if (trimmedBranch.startsWith("+") || FORCE_FLAG_PATTERN.test(trimmedBranch)) {
      throw new Error(`FORCE_PUSH_FORBIDDEN: Disallowed force refspec or flag "${trimmedBranch}"`);
    }
    targetBranch = assertSafeGitRef(trimmedBranch, "branch");
  } else {
    try {
      const sym = (await runGit(cwd, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
      if (!sym) {
        throw new Error("Cannot push detached HEAD without an explicit branch name");
      }
      targetBranch = assertSafeGitRef(sym, "branch");
    } catch (err) {
      throw new Error(
        extractExecErrorMessage(err, "Cannot push detached HEAD without an explicit branch name"),
      );
    }
  }

  const args = ["push", ...(opts.setUpstream ? ["-u"] : []), safeRemote, targetBranch];
  let stdout = "";
  let stderr = "";
  try {
    const res = await runGit(cwd, args);
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    throw new Error(extractExecErrorMessage(err, `git push ${safeRemote} ${targetBranch} failed`));
  }

  const combined = (stderr.trim() || stdout.trim() || `Pushed ${targetBranch} to ${safeRemote}`)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4)
    .join("\n");

  return {
    remote: safeRemote,
    branch: targetBranch,
    summary: combined,
  };
}

export interface GetWorktreePrStatusOptions {
  worktreePath: string;
  /** Optional binary override (defaults to `"gh"`), useful for deterministic tests. */
  ghBinary?: string;
  /** Optional probe timeout in ms (defaults to `6_000`). */
  timeoutMs?: number;
}

function summarizePrChecks(rawRollup: unknown): WorktreePrStatusCheckSummary {
  const items = Array.isArray(rawRollup) ? rawRollup : [];
  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { conclusion?: unknown; status?: unknown; state?: unknown };
    const conclusion = typeof rec.conclusion === "string" ? rec.conclusion.toUpperCase() : "";
    const status = typeof rec.status === "string" ? rec.status.toUpperCase() : "";
    const state = typeof rec.state === "string" ? rec.state.toUpperCase() : "";

    if (
      conclusion === "SUCCESS" ||
      conclusion === "NEUTRAL" ||
      conclusion === "SKIPPED" ||
      state === "SUCCESS"
    ) {
      passed += 1;
    } else if (
      conclusion === "FAILURE" ||
      conclusion === "TIMED_OUT" ||
      conclusion === "CANCELLED" ||
      conclusion === "ACTION_REQUIRED" ||
      conclusion === "STALE" ||
      conclusion === "STARTUP_FAILURE" ||
      state === "FAILURE" ||
      state === "ERROR"
    ) {
      failed += 1;
    } else if (status || state || conclusion) {
      pending += 1;
    } else {
      pending += 1;
    }
  }

  const total = passed + failed + pending;
  const conclusion: WorktreePrStatusCheckSummary["conclusion"] =
    total === 0 ? "none" : failed > 0 ? "failing" : pending > 0 ? "pending" : "passing";
  return { total, passed, failed, pending, conclusion };
}

/**
 * Non-blocking read-only probe for the current branch's GitHub Pull Request via `gh pr view`.
 * Gracefully returns `{ available: false, reason }` if `gh` is missing, unauthenticated, timed out,
 * or no PR exists — NEVER throws or stalls.
 */
export async function getWorktreePrStatus(
  opts: GetWorktreePrStatusOptions,
): Promise<WorktreePrStatusResult> {
  const cwd = resolve(opts.worktreePath);
  if (!existsSync(cwd)) {
    return { available: false, reason: "worktree_not_found" };
  }

  const ghBin = opts.ghBinary?.trim() || "gh";
  const timeoutMs = Math.max(500, Math.min(15_000, Math.trunc(opts.timeoutMs ?? 6_000)));

  try {
    const { stdout } = await execFileAsync(
      ghBin,
      ["pr", "view", "--json", "number,url,state,title,isDraft,statusCheckRollup"],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: buildSanitizedGitEnv({ GH_PROMPT_DISABLED: "1" }),
      },
    );

    const parsed = JSON.parse(stdout) as {
      number?: unknown;
      url?: unknown;
      state?: unknown;
      title?: unknown;
      isDraft?: unknown;
      statusCheckRollup?: unknown;
    };

    const prNumber = typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number > 0
      ? parsed.number
      : undefined;
    const prUrl = typeof parsed.url === "string" && /^https?:\/\//i.test(parsed.url.trim())
      ? parsed.url.trim()
      : undefined;
    const rawState = typeof parsed.state === "string" ? parsed.state.toUpperCase() : "";
    const prState: "OPEN" | "CLOSED" | "MERGED" | undefined =
      rawState === "OPEN" || rawState === "CLOSED" || rawState === "MERGED" ? rawState : undefined;

    if (!prNumber || !prUrl) {
      return { available: false, reason: "no_pr_for_branch" };
    }

    return {
      available: true,
      number: prNumber,
      url: prUrl,
      ...(prState ? { state: prState } : {}),
      ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
      ...(typeof parsed.isDraft === "boolean" ? { isDraft: parsed.isDraft } : {}),
      checks: summarizePrChecks(parsed.statusCheckRollup),
    };
  } catch (err) {
    const rec = err as { code?: unknown; killed?: unknown; stderr?: unknown; message?: unknown };
    if (rec?.code === "ENOENT") {
      return { available: false, reason: "gh_not_installed" };
    }
    if (rec?.killed || rec?.code === "ETIMEDOUT") {
      return { available: false, reason: "timeout" };
    }
    const stderrText =
      (typeof rec?.stderr === "string" ? rec.stderr : "") ||
      (typeof rec?.message === "string" ? rec.message : "");
    if (/not logged into|gh auth login|authentication/i.test(stderrText)) {
      return { available: false, reason: "gh_not_authenticated" };
    }
    if (/no pull requests found|could not resolve to a pullrequest/i.test(stderrText)) {
      return { available: false, reason: "no_pr_for_branch" };
    }
    return { available: false, reason: "unavailable" };
  }
}

const DISCOVER_SKIP_DIRS = new Set([
  ".git",
  ".nous-worktrees",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  "__pycache__",
  ".venv",
  "venv",
]);

async function detectRepoDefaultBranch(repoDir: string): Promise<string> {
  try {
    const { stdout } = await runGit(repoDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    const remoteHead = stdout.trim();
    if (remoteHead) {
      return remoteHead.replace(/^origin\//, "");
    }
  } catch {
    // ignore if no origin remote
  }
  try {
    const { stdout } = await runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const cur = stdout.trim();
    if (cur && cur !== "HEAD") return cur;
  } catch {
    // ignore unborn HEAD
  }
  return "main";
}

/**
 * Scans `roots` up to `maxDepth` (default 2) for primary Git repositories (directories containing
 * a `.git` directory, excluding linked worktrees whose `.git` is a file) for 1-click Project import.
 */
export async function discoverGitRepos(
  roots: string[],
  maxDepth = 2,
): Promise<GitRepoCandidate[]> {
  const depthCap = Math.max(0, Math.min(4, Math.trunc(maxDepth)));
  const seen = new Set<string>();
  const foundDirs: string[] = [];

  const scanDir = (dir: string, depth: number) => {
    const abs = resolve(dir);
    if (seen.has(abs) || !existsSync(abs)) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;

    const dotGit = join(abs, ".git");
    try {
      if (existsSync(dotGit) && statSync(dotGit).isDirectory()) {
        seen.add(abs);
        foundDirs.push(abs);
        return; // Do not recurse inside an already discovered repo
      }
    } catch {
      // ignore stat race
    }

    if (depth >= depthCap) return;

    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") || DISCOVER_SKIP_DIRS.has(ent.name)) continue;
      scanDir(join(abs, ent.name), depth + 1);
    }
  };

  for (const root of roots) {
    if (root && root.trim()) {
      scanDir(root, 0);
    }
  }

  const results: GitRepoCandidate[] = [];
  for (const repoPath of foundDirs) {
    const defaultBranch = await detectRepoDefaultBranch(repoPath);
    results.push({
      name: basename(repoPath) || repoPath,
      repoPath,
      defaultBranch,
    });
  }

  return results.sort((a, b) => a.name.localeCompare(b.name) || a.repoPath.localeCompare(b.repoPath));
}

