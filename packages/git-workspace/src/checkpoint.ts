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
import { assertSafeGitRef, runGit } from "./git-exec.js";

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
      const { stdout: numstatRaw } = await runGit(cwd, ["diff", "--numstat", parentOid, commitOid, "--"]).catch(() => ({
        stdout: "",
      }));
      for (const line of numstatRaw.split(/\r?\n/).filter(Boolean)) {
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        filesChanged += 1;
        const add = Number(parts[0]);
        const del = Number(parts[1]);
        if (Number.isFinite(add)) additions += add;
        if (Number.isFinite(del)) deletions += del;
      }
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

export async function diffCheckpoints(
  worktreePath: string,
  fromRef: string,
  toRef: string,
): Promise<string> {
  const safeFrom = assertSafeGitRef(fromRef, "fromRef");
  const safeTo = assertSafeGitRef(toRef, "toRef");
  const { stdout } = await runGit(resolve(worktreePath), [
    "-c",
    "core.quotePath=false",
    "diff",
    safeFrom,
    safeTo,
    "--",
  ]);
  return stdout;
}

export const getDiffBetweenRefs = diffCheckpoints;

const HEX_OID_RE = /^[0-9a-f]{40,64}$/i;

/**
 * Materializes a validated treeish (either a 40/64-char hex Git tree/commit OID or a whitelisted
 * `HEAD` / `refs/agentos/checkpoints/...` ref) into `worktreePath` using an isolated temporary
 * `GIT_INDEX_FILE` so HEAD and the worktree's real `.git/index` stay completely untouched.
 */
export async function materializeTreeishIntoWorktree(
  worktreePath: string,
  treeish: string,
): Promise<{ restoredFiles: number; removedExtraFiles: string[] }> {
  const safeTreeish = HEX_OID_RE.test(treeish)
    ? treeish
    : assertSafeCheckpointRestoreRef(treeish);
  const cwd = resolve(worktreePath);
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

    // Find current tracked + untracked (non-ignored) files to remove extras absent from snapshot
    const { stdout: currentRaw } = await runGit(cwd, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    const currentFiles = currentRaw.split("\0").filter(Boolean);
    const removedExtraFiles: string[] = [];
    for (const rel of currentFiles) {
      if (!targetFiles.has(rel)) {
        rmSync(join(cwd, rel), { force: true });
        removedExtraFiles.push(rel);
      }
    }

    const indexEnv = { GIT_INDEX_FILE: tmpIndex };
    await runGit(cwd, ["read-tree", safeTreeish], indexEnv);
    await runGit(cwd, ["checkout-index", "-a", "-f"], indexEnv);

    return { restoredFiles: targetFiles.size, removedExtraFiles };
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
): Promise<{ restoredFiles: number; removedExtraFiles: string[] }> {
  const safeRef = assertSafeCheckpointRestoreRef(refName);
  return materializeTreeishIntoWorktree(worktreePath, safeRef);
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
