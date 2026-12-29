import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { detectOsSandboxKind } from "./platform/process-tree.js";

const require = createRequire(import.meta.url);

export interface SandboxSpec {
  allowWriteDirs: string[];
  denyReadDirs?: string[];
  denyWriteDirs?: string[];
  allowedDomains?: string[];
  /** When true, fail-closed with `OS_SANDBOX_UNAVAILABLE` if an OS sandbox cannot be enabled. */
  requireSandbox?: boolean;
}

export interface PreparedSandboxCommand {
  executable: string;
  args: string[];
  cleanup: () => void;
  sandboxed: boolean;
}

function canonicalizeWithAncestor(rawPath: string): string {
  const abs = resolve(rawPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const real = realpathSync(cursor);
        return tail.length > 0 ? join(real, ...tail) : real;
      } catch {
        return abs;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    tail.unshift(basename(cursor));
    cursor = parent;
  }
}

export function defaultSensitiveReadDenylist(homeDir: string = homedir()): string[] {
  const logicalPaths = [
    join(homeDir, ".ssh"),
    join(homeDir, ".aws"),
    join(homeDir, ".gnupg"),
    join(homeDir, ".nous", "secrets"),
    join(homeDir, ".nous-profiles"),
    join(homeDir, ".nous"),
    join(homeDir, ".kube"),
    join(homeDir, ".docker"),
    join(homeDir, ".claude"),
    join(homeDir, ".codex"),
    join(homeDir, ".npmrc"),
    join(homeDir, ".netrc"),
    join(homeDir, ".pypirc"),
  ];
  const out = new Set<string>();
  for (const p of logicalPaths) {
    out.add(resolve(p));
    out.add(canonicalizeWithAncestor(p));
  }
  return [...out];
}

function resolveSrtCliEntry(): string | null {
  try {
    return require.resolve("@anthropic-ai/sandbox-runtime/dist/cli.js");
  } catch {
    return null;
  }
}

/**
 * Wraps a command with `@anthropic-ai/sandbox-runtime` (srt) when an OS sandbox is available.
 * Resolves the JS entry via `createRequire` and launches with `process.execPath` to stay safe on Windows.
 */
export function prepareSandboxedCommand(
  command: string,
  args: string[],
  spec: SandboxSpec,
): PreparedSandboxCommand {
  const osSandbox = detectOsSandboxKind();
  const srtEntry = resolveSrtCliEntry();

  if (osSandbox === "none" || !srtEntry) {
    if (spec.requireSandbox) {
      throw new Error(
        `OS_SANDBOX_UNAVAILABLE: OS sandbox is required but unavailable (osSandbox=${osSandbox}, srtAvailable=${Boolean(srtEntry)})`,
      );
    }
    return {
      executable: command,
      args,
      cleanup: () => undefined,
      sandboxed: false,
    };
  }

  const settingsPath = join(tmpdir(), `nous-srt-${randomUUID()}.json`);
  const denyRead = [
    ...new Set([
      ...defaultSensitiveReadDenylist(),
      ...(spec.denyReadDirs ?? []).flatMap((d) => [resolve(d), canonicalizeWithAncestor(d)]),
    ]),
  ];

  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        filesystem: {
          denyRead,
          allowWrite: spec.allowWriteDirs.map((d) => resolve(d)),
          denyWrite: (spec.denyWriteDirs ?? []).map((d) => resolve(d)),
        },
        network: {
          allowedDomains: spec.allowedDomains ?? [],
          deniedDomains: [],
        },
      },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );

  return {
    executable: process.execPath,
    args: [srtEntry, "--settings", settingsPath, "--", command, ...args],
    cleanup: () => {
      rmSync(settingsPath, { force: true });
    },
    sandboxed: true,
  };
}
