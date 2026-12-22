import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { CowStrategy } from "@nous/protocol";
import { runGit } from "./git-exec.js";

const execFileAsync = promisify(execFile);

export interface CreateWorktreeOptions {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseRef?: string;
  sparsePaths?: string[];
  /** Extra paths relative to repoPath to copy (merged with .worktreeinclude if present). */
  includePaths?: string[];
}

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  headOid: string;
  cowStrategy: CowStrategy;
  copiedIncludes: string[];
}

/**
 * Empirically probes whether the target directory supports zero-copy CoW cloning.
 */
export async function detectCowStrategy(dir: string): Promise<CowStrategy> {
  if (process.platform === "win32") return "none";
  mkdirSync(dir, { recursive: true });
  const src = join(dir, `.nous-cow-src-${Date.now()}`);
  const dst = join(dir, `.nous-cow-dst-${Date.now()}`);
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

async function copyWithCow(src: string, dst: string, strategy: CowStrategy): Promise<void> {
  mkdirSync(dirname(dst), { recursive: true });
  if (strategy === "apfs") {
    await execFileAsync("cp", ["-cR", src, dst]);
    return;
  }
  if (strategy === "reflink") {
    await execFileAsync("cp", ["-a", "--reflink=auto", src, dst]);
    return;
  }
  cpSync(src, dst, { recursive: true, force: true });
}

function readWorktreeInclude(repoPath: string): string[] {
  const file = join(repoPath, ".worktreeinclude");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export async function createWorktree(opts: CreateWorktreeOptions): Promise<WorktreeInfo> {
  const repoPath = resolve(opts.repoPath);
  const worktreePath = resolve(opts.worktreePath);
  mkdirSync(dirname(worktreePath), { recursive: true });

  if (process.platform === "win32") {
    await runGit(repoPath, ["config", "core.longpaths", "true"]).catch(() => undefined);
  }

  const args = ["worktree", "add", "-b", opts.branch, worktreePath];
  if (opts.baseRef) args.push(opts.baseRef);
  await runGit(repoPath, args);

  if (opts.sparsePaths && opts.sparsePaths.length > 0) {
    await runGit(worktreePath, ["sparse-checkout", "init", "--cone"]);
    await runGit(worktreePath, ["sparse-checkout", "set", ...opts.sparsePaths]);
  }

  const cowStrategy = await detectCowStrategy(dirname(worktreePath));
  const includeSet = new Set<string>([
    ...readWorktreeInclude(repoPath),
    ...(opts.includePaths ?? []),
  ]);

  const copiedIncludes: string[] = [];
  for (const rel of includeSet) {
    const src = resolve(repoPath, rel);
    const dst = resolve(worktreePath, rel);
    if (!src.startsWith(repoPath) || !dst.startsWith(worktreePath)) continue;
    if (!existsSync(src)) continue;
    await copyWithCow(src, dst, cowStrategy);
    copiedIncludes.push(rel);
  }

  const headOid = (await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  return {
    worktreePath,
    branch: opts.branch,
    headOid,
    cowStrategy,
    copiedIncludes,
  };
}

export async function removeWorktree(params: {
  repoPath: string;
  worktreePath: string;
  force?: boolean;
}): Promise<void> {
  const args = ["worktree", "remove"];
  if (params.force) args.push("--force");
  args.push(resolve(params.worktreePath));
  await runGit(resolve(params.repoPath), args);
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
