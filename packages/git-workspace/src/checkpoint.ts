import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  assertSafeGitRef,
  buildGitPathspecs,
  runGit,
  runGitBounded,
} from "./git-exec.js";

const CHECKPOINT_REF_PREFIX = "refs/agentos/checkpoints";
const SAFE_CHECKPOINT_REF_RE = /^refs\/agentos\/checkpoints\/[A-Za-z0-9._/-]+$/;
const DEFAULT_MAX_UNTRACKED_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface CaptureCheckpointOptions {
  worktreePath: string;
  sessionId: string;
  turnIndex: number;
  maxUntrackedFileBytes?: number;
}

export interface CaptureCheckpointResult {
  refName: string;
  treeOid: string;
  commitOid: string;
  prevRefName?: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  skippedUnchanged: boolean;
  skippedOversizedFiles: Array<{ path: string; bytes: number }>;
}

export interface GitDiffNumstatFile {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface GitDiffNumstatSummary {
  filesChanged: number;
  additions: number;
  deletions: number;
  files: GitDiffNumstatFile[];
}

export interface DiffCheckpointsDetailedResult {
  diff: string;
  truncated: boolean;
  stats: {
    filesChanged: number;
    additions: number;
    deletions: number;
  };
}

/**
 * Parses NUL-delimited `git diff --numstat -z` output (handles normal files, renames/copies,
 * binary files, empty files, spaces, tabs, and CJK paths identically across platforms).
 */
export function parseGitDiffNumstatZ(numstatRaw: string): GitDiffNumstatSummary {
  if (!numstatRaw) {
    return { filesChanged: 0, additions: 0, deletions: 0, files: [] };
  }
  const tokens = numstatRaw.split("\0");
  let filesChanged = 0;
  let additions = 0;
  let deletions = 0;
  const files: GitDiffNumstatFile[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const tab1 = token.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = token.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;

    const addStr = token.slice(0, tab1);
    const delStr = token.slice(tab1 + 1, tab2);
    let path = token.slice(tab2 + 1);
    let oldPath: string | undefined;
    if (path === "") {
      // Rename / copy record in `git diff --numstat -z`: "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
      oldPath = tokens[i + 1] ?? "";
      path = tokens[i + 2] ?? "";
      i += 2;
    }
    const isBinary = addStr === "-" || delStr === "-";
    const addNum = isBinary ? 0 : Number.parseInt(addStr, 10);
    const delNum = isBinary ? 0 : Number.parseInt(delStr, 10);
    const safeAdd = Number.isFinite(addNum) && addNum > 0 ? addNum : 0;
    const safeDel = Number.isFinite(delNum) && delNum > 0 ? delNum : 0;

    filesChanged += 1;
    additions += safeAdd;
    deletions += safeDel;
    files.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      additions: safeAdd,
      deletions: safeDel,
      isBinary,
    });
  }

  return { filesChanged, additions, deletions, files };
}

/**
 * Single source of truth for Git diff line/file counts (`git diff --numstat -z`) shared
 * between Turn checkpoint capture cards and Snapshot Diff panel headers.
 */
export async function getGitDiffNumstat(
  worktreePath: string,
  fromRef: string,
  toRef: string,
  opts?: Pick<DiffCheckpointsOptions, "paths" | "excludePatterns">,
): Promise<GitDiffNumstatSummary> {
  const safeFrom = assertSafeGitRef(fromRef, "fromRef");
  const safeTo = assertSafeGitRef(toRef, "toRef");
  const pathspecs = buildGitPathspecs({
    paths: opts?.paths,
    excludePatterns: opts?.excludePatterns,
  });
  const { stdout } = await runGit(resolve(worktreePath), [
    "-c",
    "core.quotePath=false",
    "diff",
    "--numstat",
    "-z",
    safeFrom,
    safeTo,
    "--",
    ...pathspecs,
  ]);
  return parseGitDiffNumstatZ(stdout);
}

export interface CheckpointEntry {
  turnIndex: number;
  refName: string;
  commitOid: string;
}

export interface CopyCheckpointsResult {
  copiedCount: number;
  checkpoints: CheckpointEntry[];
}

function assertSafeCheckpointSessionId(sessionId: string): string {
  const safe = assertSafeGitRef(sessionId, "sessionId");
  if (safe.includes("/") || !/^[A-Za-z0-9._-]+$/.test(safe)) {
    throw new Error(`Invalid checkpoint sessionId "${sessionId}": must contain only [A-Za-z0-9._-]`);
  }
  return safe;
}

export function assertSafeCheckpointRestoreRef(refName: string): string {
  const safeRef = assertSafeGitRef(refName, "refName");
  if (safeRef === "HEAD") {
    return safeRef;
  }
  if (
    !safeRef.startsWith(`${CHECKPOINT_REF_PREFIX}/`) ||
    !SAFE_CHECKPOINT_REF_RE.test(safeRef) ||
    /[~^]/.test(safeRef)
  ) {
    throw new Error(
      `Invalid restoreCheckpoint refName "${refName}": only "HEAD" or "${CHECKPOINT_REF_PREFIX}/..." refs are allowed`,
    );
  }
  return safeRef;
}

export function checkpointRefName(sessionId: string, turnIndex: number): string {
  const safeSession = assertSafeCheckpointSessionId(sessionId);
  if (!Number.isInteger(turnIndex) || turnIndex < 0) {
    throw new Error(`Invalid checkpoint turnIndex: ${turnIndex}`);
  }
  return `${CHECKPOINT_REF_PREFIX}/${safeSession}/turn/${turnIndex}`;
}

async function resolveOptionalRef(cwd: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    const oid = stdout.trim();
    return oid.length > 0 ? oid : null;
  } catch {
    return null;
  }
}

/**
 * Captures a full workspace snapshot (tracked edits + untracked non-ignored files)
 * into a hidden Git ref using an isolated temporary GIT_INDEX_FILE.
 * NEVER mutates the user's real `.git/index`, HEAD, or branch list.
 */
export async function captureCheckpoint(
  opts: CaptureCheckpointOptions,
): Promise<CaptureCheckpointResult> {
  const safeSessionId = assertSafeCheckpointSessionId(opts.sessionId);
  const cwd = resolve(opts.worktreePath);
  const maxBytes = opts.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  const tmpIndex = join(tmpdir(), `nous-git-idx-${randomUUID()}`);

  const skippedOversizedFiles: Array<{ path: string; bytes: number }> = [];

  try {
    // 1. Copy current index into isolated temp index so tracked deletions/moves are preserved.
    //    CRITICAL: Preserve the real index's mtime (floored to whole seconds) so Git's racy-git
    //    check stays intact on Linux/macOS/Windows when a tracked file was modified with identical
    //    byte length in the same second as the real index update.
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

    // 2. Stage tracked modifications & deletions
    await runGit(cwd, ["add", "-u", "--", "."], indexEnv);

    // 3. Enumerate untracked non-ignored files, enforce realpath containment
    //    (blocking escaping symlinks and Windows directory junctions under core.symlinks=false),
    //    and filter oversized binaries
    const { stdout: untrackedRaw } = await runGit(
      cwd,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      indexEnv,
    );
    const untracked = untrackedRaw.split("\0").filter(Boolean);
    const eligibleUntracked: string[] = [];
    const realRoot = realpathSync(cwd);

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
      try {
        lstatSync(fullPath);
        const resolved = realpathSync(fullPath);
        const relToRoot = relative(realRoot, resolved);
        if (
          !relToRoot ||
          relToRoot === "." ||
          relToRoot.startsWith("..") ||
          isAbsolute(relToRoot) ||
          relToRoot
            .split(/[\\/]+/)
            .filter(Boolean)
            .some((seg) => seg.toLowerCase() === ".git")
        ) {
          continue;
        }
        const st = statSync(resolved);
        if (st.isDirectory()) {
          // Nested untracked directory (e.g. embedded .git repository) — skip safely
          continue;
        }
        if (st.isFile() && st.size > maxBytes) {
          skippedOversizedFiles.push({ path: relPath, bytes: st.size });
          continue;
        }
        eligibleUntracked.push(relPath);
      } catch {
        // File vanished concurrently, dangling symlink, or unreadable target; skip safely
      }
    }

    const CHUNK_SIZE = 200;
    for (let i = 0; i < eligibleUntracked.length; i += CHUNK_SIZE) {
      const batch = eligibleUntracked.slice(i, i + CHUNK_SIZE);
      await runGit(cwd, ["add", "--", ...batch], indexEnv);
    }

    // 4. Write tree & check deduplication against previous turn
    const treeOid = (await runGit(cwd, ["write-tree"], indexEnv)).stdout.trim();
    const refName = checkpointRefName(safeSessionId, opts.turnIndex);

    const prevRef =
      opts.turnIndex > 1 ? checkpointRefName(safeSessionId, opts.turnIndex - 1) : null;
    const prevCommitOid = prevRef ? await resolveOptionalRef(cwd, prevRef) : null;

    if (prevCommitOid) {
      const prevTreeOid = (await runGit(cwd, ["rev-parse", `${prevCommitOid}^{tree}`])).stdout.trim();
      if (prevTreeOid === treeOid) {
        await runGit(cwd, ["update-ref", refName, prevCommitOid]);
        return {
          refName,
          treeOid,
          commitOid: prevCommitOid,
          ...(prevRef ? { prevRefName: prevRef } : {}),
          filesChanged: 0,
          additions: 0,
          deletions: 0,
          skippedUnchanged: true,
          skippedOversizedFiles,
        };
      }
    }

    const headOid = await resolveOptionalRef(cwd, "HEAD");
    const parentOid = prevCommitOid ?? headOid;
    const prevRefName = prevCommitOid && prevRef ? prevRef : headOid ? "HEAD" : undefined;
    const commitArgs = ["commit-tree", treeOid];
    if (parentOid) {
      commitArgs.push("-p", parentOid);
    }
    commitArgs.push("-m", `nous checkpoint session=${safeSessionId} turn=${opts.turnIndex}`);

    const commitOid = (
      await runGit(cwd, commitArgs, {
        GIT_AUTHOR_NAME: "Nous Checkpoint",
        GIT_AUTHOR_EMAIL: "checkpoint@nous.local",
        GIT_COMMITTER_NAME: "Nous Checkpoint",
        GIT_COMMITTER_EMAIL: "checkpoint@nous.local",
      })
    ).stdout.trim();

    await runGit(cwd, ["update-ref", refName, commitOid]);

    let filesChanged = 0;
    let additions = 0;
    let deletions = 0;
    if (parentOid) {
      const summary = await getGitDiffNumstat(cwd, parentOid, commitOid).catch(() => ({
        filesChanged: 0,
        additions: 0,
        deletions: 0,
        files: [],
      }));
      filesChanged = summary.filesChanged;
      additions = summary.additions;
      deletions = summary.deletions;
    }

    return {
      refName,
      treeOid,
      commitOid,
      ...(prevRefName ? { prevRefName } : {}),
      filesChanged,
      additions,
      deletions,
      skippedUnchanged: false,
      skippedOversizedFiles,
    };
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

export async function listCheckpoints(
  worktreePath: string,
  sessionId: string,
): Promise<CheckpointEntry[]> {
  const safeSessionId = assertSafeCheckpointSessionId(sessionId);
  const cwd = resolve(worktreePath);
  const prefix = `${CHECKPOINT_REF_PREFIX}/${safeSessionId}/turn/`;
  const { stdout } = await runGit(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    prefix,
  ]);
  const entries: CheckpointEntry[] = [];
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    const [refName, commitOid] = line.split(" ");
    if (!refName || !commitOid) continue;
    const turnStr = refName.slice(prefix.length);
    const turnIndex = Number(turnStr);
    if (Number.isInteger(turnIndex)) {
      entries.push({ turnIndex, refName, commitOid });
    }
  }
  return entries.sort((a, b) => a.turnIndex - b.turnIndex);
}

export interface DiffCheckpointsOptions {
  paths?: string[];
  statOnly?: boolean;
  excludePatterns?: string[];
  maxDiffBytes?: number;
}

export async function diffCheckpointsDetailed(
  worktreePath: string,
  fromRef: string,
  toRef: string,
  opts?: DiffCheckpointsOptions,
): Promise<DiffCheckpointsDetailedResult> {
  const safeFrom = assertSafeGitRef(fromRef, "fromRef");
  const safeTo = assertSafeGitRef(toRef, "toRef");
  const cwd = resolve(worktreePath);
  const pathspecs = buildGitPathspecs({
    paths: opts?.paths,
    excludePatterns: opts?.excludePatterns,
  });
  const args = ["-c", "core.quotePath=false", "diff"];
  if (opts?.statOnly) args.push("--stat");
  args.push(safeFrom, safeTo, "--", ...pathspecs);

  const [bounded, numstat] = await Promise.all([
    runGitBounded(cwd, args, {
      maxOutputBytes: opts?.maxDiffBytes ?? 8 * 1024 * 1024,
    }),
    getGitDiffNumstat(cwd, safeFrom, safeTo, {
      paths: opts?.paths,
      excludePatterns: opts?.excludePatterns,
    }),
  ]);

  return {
    diff: bounded.stdout,
    truncated: bounded.truncated,
    stats: {
      filesChanged: numstat.filesChanged,
      additions: numstat.additions,
      deletions: numstat.deletions,
    },
  };
}

export async function diffCheckpoints(
  worktreePath: string,
  fromRef: string,
  toRef: string,
  opts?: DiffCheckpointsOptions,
): Promise<string> {
  const safeFrom = assertSafeGitRef(fromRef, "fromRef");
  const safeTo = assertSafeGitRef(toRef, "toRef");
  const pathspecs = buildGitPathspecs({
    paths: opts?.paths,
    excludePatterns: opts?.excludePatterns,
  });
  const args = ["-c", "core.quotePath=false", "diff"];
  if (opts?.statOnly) args.push("--stat");
  args.push(safeFrom, safeTo, "--", ...pathspecs);
  const { stdout } = await runGitBounded(resolve(worktreePath), args, {
    maxOutputBytes: opts?.maxDiffBytes ?? 8 * 1024 * 1024,
  });
  return stdout;
}

const HEX_OID_RE = /^[0-9a-f]{40,64}$/i;

export interface MaterializeTreeishOptions {
  maxUntrackedFileBytes?: number;
}

export interface MaterializeTreeishResult {
  restoredFiles: number;
  removedExtraFiles: string[];
  preservedOversizedFiles: string[];
  warnings: string[];
}

/**
 * Materializes a validated treeish (either a 40/64-char hex Git tree/commit OID or a whitelisted
 * `HEAD` / `refs/agentos/checkpoints/...` ref) into `worktreePath` using an isolated temporary
 * `GIT_INDEX_FILE` so HEAD and the worktree's real `.git/index` stay completely untouched.
 */
export async function materializeTreeishIntoWorktree(
  worktreePath: string,
  treeish: string,
  opts?: MaterializeTreeishOptions,
): Promise<MaterializeTreeishResult> {
  const safeTreeish = HEX_OID_RE.test(treeish)
    ? treeish
    : assertSafeCheckpointRestoreRef(treeish);
  const cwd = resolve(worktreePath);
  const realRoot = realpathSync(cwd);
  const maxBytes = opts?.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  const tmpIndex = join(tmpdir(), `nous-git-restore-${randomUUID()}`);

  try {
    const { stdout: targetFilesRaw } = await runGit(cwd, [
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      safeTreeish,
      "--",
    ]);
    const targetFiles = new Set(targetFilesRaw.split("\0").filter(Boolean));

    // Separate tracked vs untracked (non-ignored) files so oversized untracked files
    // (> maxUntrackedFileBytes, never captured in checkpoints) are preserved rather than deleted.
    const [{ stdout: trackedRaw }, { stdout: untrackedRaw }] = await Promise.all([
      runGit(cwd, ["ls-files", "--cached", "-z"]),
      runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    const trackedFiles = new Set(trackedRaw.split("\0").filter(Boolean));
    const currentFiles = new Set([
      ...trackedFiles,
      ...untrackedRaw.split("\0").filter(Boolean),
    ]);

    const removedExtraFiles: string[] = [];
    const preservedOversizedFiles: string[] = [];
    const warnings: string[] = [];

    for (const rel of currentFiles) {
      if (targetFiles.has(rel)) continue;
      const segments = rel.split(/[\\/]+/).filter(Boolean);
      if (segments.some((seg) => seg.toLowerCase() === ".git")) {
        warnings.push(`Skipped .git path during checkpoint restore: ${rel}`);
        continue;
      }

      const fullPath = resolve(cwd, rel);
      const relFromCwd = relative(cwd, fullPath);
      if (!relFromCwd || relFromCwd === "." || relFromCwd.startsWith("..") || isAbsolute(relFromCwd)) {
        warnings.push(`Skipped out-of-worktree path during checkpoint restore: ${rel}`);
        continue;
      }

      let lst;
      try {
        lst = lstatSync(fullPath);
      } catch {
        // Vanished concurrently; ignore safely
        continue;
      }

      if (lst.isDirectory()) {
        // Nested untracked directory (typically an embedded Git repository ending in "/").
        // Never crash with EISDIR or destroy an embedded repo during restore.
        warnings.push(`Skipped nested directory during checkpoint restore: ${rel}`);
        continue;
      }

      if (!lst.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = realpathSync(fullPath);
        } catch {
          continue;
        }
        const relToRealRoot = relative(realRoot, resolved);
        if (
          !relToRealRoot ||
          relToRealRoot === "." ||
          relToRealRoot.startsWith("..") ||
          isAbsolute(relToRealRoot)
        ) {
          warnings.push(`Skipped escaping path during checkpoint restore: ${rel}`);
          continue;
        }
        if (!trackedFiles.has(rel) && lst.isFile() && lst.size > maxBytes) {
          preservedOversizedFiles.push(rel);
          warnings.push(
            `Preserved oversized untracked file (> ${maxBytes} bytes) not captured in checkpoint: ${rel}`,
          );
          continue;
        }
      }

      rmSync(fullPath, { force: true });
      removedExtraFiles.push(rel);
    }

    const indexEnv = { GIT_INDEX_FILE: tmpIndex };
    await runGit(cwd, ["read-tree", safeTreeish], indexEnv);
    await runGit(cwd, ["checkout-index", "-a", "-f"], indexEnv);

    return {
      restoredFiles: targetFiles.size,
      removedExtraFiles,
      preservedOversizedFiles,
      warnings,
    };
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

/**
 * Restores the working tree files to the exact snapshot captured in `refName`,
 * using an isolated temp index so HEAD and the user's real `.git/index` stay intact,
 * and cleans up any non-ignored files created after that snapshot.
 *
 * Strictly whitelists `HEAD` and `refs/agentos/checkpoints/...` refs to prevent arbitrary
 * ref checkout or Git flag injection.
 */
export async function restoreCheckpoint(
  worktreePath: string,
  refName: string,
  opts?: MaterializeTreeishOptions,
): Promise<MaterializeTreeishResult> {
  const safeRef = assertSafeCheckpointRestoreRef(refName);
  return materializeTreeishIntoWorktree(worktreePath, safeRef, opts);
}

/**
 * Zero-copy Git ref duplication (`git update-ref`) mapping
 * `refs/agentos/checkpoints/<fromSessionId>/turn/<N>` -> `refs/agentos/checkpoints/<toSessionId>/turn/<N>`
 * for all turns `<= upToTurn`, reusing the exact existing Git commit/tree objects with zero object duplication.
 */
export async function copyCheckpoints(
  repoPath: string,
  fromSessionId: string,
  toSessionId: string,
  upToTurn: number,
): Promise<CopyCheckpointsResult> {
  const safeFrom = assertSafeCheckpointSessionId(fromSessionId);
  const safeTo = assertSafeCheckpointSessionId(toSessionId);
  if (safeFrom === safeTo) {
    throw new Error(`Cannot copy checkpoints onto the same sessionId "${safeFrom}"`);
  }
  if (!Number.isInteger(upToTurn) || upToTurn < 0) {
    throw new Error(`Invalid copyCheckpoints upToTurn: ${upToTurn}`);
  }
  const cwd = resolve(repoPath);
  const entries = (await listCheckpoints(cwd, safeFrom)).filter((e) => e.turnIndex <= upToTurn);
  const checkpoints: CheckpointEntry[] = [];
  for (const entry of entries) {
    const targetRef = checkpointRefName(safeTo, entry.turnIndex);
    await runGit(cwd, ["update-ref", targetRef, entry.commitOid]);
    checkpoints.push({
      turnIndex: entry.turnIndex,
      refName: targetRef,
      commitOid: entry.commitOid,
    });
  }
  return {
    copiedCount: checkpoints.length,
    checkpoints,
  };
}

export async function pruneCheckpoints(worktreePath: string, sessionId: string): Promise<number> {
  const safeSessionId = assertSafeCheckpointSessionId(sessionId);
  const cwd = resolve(worktreePath);
  const entries = await listCheckpoints(cwd, safeSessionId);
  for (const e of entries) {
    await runGit(cwd, ["update-ref", "-d", e.refName]);
  }
  return entries.length;
}

export interface CheckpointSessionSummary {
  sessionId: string;
  checkpointCount: number;
  latestTurnIndex: number;
  refs: string[];
}

export interface PruneOrphanCheckpointsResult {
  dryRun: boolean;
  orphanSessions: string[];
  prunedSessionCount: number;
  prunedRefCount: number;
}

/**
 * Lists all sessions that currently have Hidden Git Ref checkpoints under `refs/agentos/checkpoints/`.
 */
export async function listAllCheckpointSessions(
  repoPath: string,
): Promise<CheckpointSessionSummary[]> {
  const cwd = resolve(repoPath);
  const prefix = `${CHECKPOINT_REF_PREFIX}/`;
  const { stdout } = await runGit(cwd, [
    "for-each-ref",
    "--format=%(refname)",
    prefix,
  ]);
  const bySession = new Map<string, { refs: string[]; latestTurnIndex: number }>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const refName = rawLine.trim();
    if (!refName.startsWith(prefix)) continue;
    const rest = refName.slice(prefix.length);
    const match = /^([A-Za-z0-9._-]+)\/turn\/(\d+)$/.exec(rest);
    if (!match) continue;
    const sessionId = match[1]!;
    const turnIndex = Number(match[2]!);
    const existing = bySession.get(sessionId);
    if (existing) {
      existing.refs.push(refName);
      if (turnIndex > existing.latestTurnIndex) {
        existing.latestTurnIndex = turnIndex;
      }
    } else {
      bySession.set(sessionId, { refs: [refName], latestTurnIndex: turnIndex });
    }
  }
  return [...bySession.entries()]
    .map(([sessionId, info]) => ({
      sessionId,
      checkpointCount: info.refs.length,
      latestTurnIndex: info.latestTurnIndex,
      refs: info.refs.sort(),
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

/**
 * Removes Hidden Git Ref checkpoints for sessions that are NOT in `activeSessionIds`.
 * Preserves all active session checkpoints untouched.
 */
export async function pruneOrphanCheckpoints(
  repoPath: string,
  activeSessionIds: Iterable<string>,
  opts: { dryRun?: boolean } = {},
): Promise<PruneOrphanCheckpointsResult> {
  const cwd = resolve(repoPath);
  const dryRun = Boolean(opts.dryRun);
  const activeSet = new Set<string>();
  for (const id of activeSessionIds) {
    const trimmed = String(id).trim();
    if (trimmed) activeSet.add(trimmed);
  }

  const allSessions = await listAllCheckpointSessions(cwd);
  const orphanSessions: string[] = [];
  let prunedRefCount = 0;

  for (const sess of allSessions) {
    if (activeSet.has(sess.sessionId)) continue;
    orphanSessions.push(sess.sessionId);
    if (dryRun) {
      prunedRefCount += sess.refs.length;
    } else {
      for (const refName of sess.refs) {
        await runGit(cwd, ["update-ref", "-d", refName]);
        prunedRefCount += 1;
      }
    }
  }

  return {
    dryRun,
    orphanSessions,
    prunedSessionCount: orphanSessions.length,
    prunedRefCount,
  };
}

export async function pruneCheckpointsAfter(
  worktreePath: string,
  sessionId: string,
  targetTurnIndex: number,
): Promise<number> {
  const safeSessionId = assertSafeCheckpointSessionId(sessionId);
  const cwd = resolve(worktreePath);
  const entries = (await listCheckpoints(cwd, safeSessionId)).filter(
    (e) => e.turnIndex > targetTurnIndex,
  );
  for (const e of entries) {
    await runGit(cwd, ["update-ref", "-d", e.refName]);
  }
  return entries.length;
}
