import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectOsSandboxKind } from "./platform/process-tree.js";

const require = createRequire(import.meta.url);

export interface SandboxSpec {
  allowWriteDirs: string[];
  denyReadDirs?: string[];
  denyWriteDirs?: string[];
  allowedDomains?: string[];
}

export interface PreparedSandboxCommand {
  executable: string;
  args: string[];
  cleanup: () => void;
  sandboxed: boolean;
}

export function defaultSensitiveReadDenylist(): string[] {
  const home = homedir();
  return [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".nous", "secrets"),
  ];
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
    return {
      executable: command,
      args,
      cleanup: () => undefined,
      sandboxed: false,
    };
  }

  const settingsPath = join(tmpdir(), `nous-srt-${randomUUID()}.json`);
  const denyRead = [...new Set([...defaultSensitiveReadDenylist(), ...(spec.denyReadDirs ?? [])])];

  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        filesystem: {
          denyRead: denyRead.map((d) => resolve(d)),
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
    { mode: 0o600 },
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
