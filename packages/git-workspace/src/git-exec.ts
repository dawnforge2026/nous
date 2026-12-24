import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

/**
 * Validates that a Git ref/branch name cannot inject CLI flags or path/range traversal.
 * Rejects empty values, leading `-`, NUL/control bytes, whitespace/newlines, `..`,
 * `:`, `\`, `@{`, leading/trailing `/`, `//`, and `.lock` suffixes.
 */
export function assertSafeGitRef(ref: string, label = "git ref"): string {
  if (typeof ref !== "string") {
    throw new Error(`Invalid ${label}: expected a string`);
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: must not be empty`);
  }
  if (ref !== trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: must not contain whitespace, newlines, or control characters`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${label} "${trimmed}": must not start with "-"`);
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("\\") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(`Invalid ${label} "${trimmed}": contains disallowed ref syntax or traversal pattern`);
  }
  return trimmed;
}

export async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<GitExecResult> {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  });
  return { stdout, stderr };
}
