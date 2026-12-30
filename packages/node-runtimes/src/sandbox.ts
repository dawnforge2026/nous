import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { detectOsSandboxKind } from "./platform/process-tree.js";

const require = createRequire(import.meta.url);

export interface SandboxSpec {
  allowWriteDirs: string[];
  /**
   * Optional working directory of the sandboxed process.
   * Automatically carved out into `allowRead` when it resides beneath a `defaultSensitiveReadDenylist`
   * container (e.g. `~/.nous-profiles/<profile>/bots/<bot>`), while strictly refusing sensitive roots.
   */
  cwd?: string;
  /**
   * Explicit, tightly scoped read carve-outs (e.g. active provider's own config/auth dir).
   * Never unblocks immutable sensitive roots (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`,
   * `~/.npmrc`, `~/.netrc`, `~/.pypirc`, `<profileRoot>/secrets`, `~/.nous-profiles`, `~/.nous`, or sibling profiles).
   */
  allowReadDirs?: string[];
  denyReadDirs?: string[];
  denyWriteDirs?: string[];
  allowedDomains?: string[];
  /** When true, fail-closed with `OS_SANDBOX_UNAVAILABLE` if an OS sandbox cannot be enabled. */
  requireSandbox?: boolean;
}

export interface ResolvedSandboxFilesystemConfig {
  denyRead: string[];
  allowRead: string[];
  allowWrite: string[];
  denyWrite: string[];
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

function expandPathVariants(rawPath: string): string[] {
  const logical = resolve(rawPath);
  const canonical = canonicalizeWithAncestor(rawPath);
  return logical === canonical ? [logical] : [logical, canonical];
}

function normalizeForComparison(absPath: string): string {
  const resolved = resolve(absPath);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function isSameOrSubpath(candidate: string, root: string): boolean {
  const cmpCandidate = normalizeForComparison(candidate);
  const cmpRoot = normalizeForComparison(root);
  const rel = relative(cmpRoot, cmpCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function getImmutableHardDenyPaths(homeDir: string): string[] {
  const logicalPaths = [
    join(homeDir, ".ssh"),
    join(homeDir, ".aws"),
    join(homeDir, ".gnupg"),
    join(homeDir, ".nous", "secrets"),
    join(homeDir, ".kube"),
    join(homeDir, ".docker"),
    join(homeDir, ".npmrc"),
    join(homeDir, ".netrc"),
    join(homeDir, ".pypirc"),
  ];
  const out = new Set<string>();
  for (const p of logicalPaths) {
    for (const v of expandPathVariants(p)) {
      out.add(v);
    }
  }
  return [...out];
}

function getExactCarvableProviderRoots(homeDir: string): Set<string> {
  const out = new Set<string>();
  for (const p of [join(homeDir, ".claude"), join(homeDir, ".codex")]) {
    for (const v of expandPathVariants(p)) {
      out.add(normalizeForComparison(v));
    }
  }
  return out;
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

/**
 * Resolves the effective `srt` filesystem policy (`denyRead`, `allowRead`, `allowWrite`, `denyWrite`),
 * supporting tightly scoped provider config carve-outs while enforcing strict non-bypassable isolation:
 * - `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.npmrc`, `~/.netrc`, `~/.pypirc`,
 *   `~/.nous/secrets`, explicit `denyReadDirs`, and any `<profileRoot>/secrets` are NEVER unblocked.
 * - Broad containers (`~`, `/`, `~/.nous`, `~/.nous-profiles`, or an entire `~/.nous-profiles/<profile>`)
 *   cannot be opened via `allowReadDirs`; carving out `<profileRoot>/providers/<x>` keeps sibling profiles
 *   and `<profileRoot>/secrets` strictly denied.
 */
export function resolveSandboxFilesystemConfig(
  spec: SandboxSpec,
  homeDir: string = homedir(),
): ResolvedSandboxFilesystemConfig {
  const explicitDenyRead = (spec.denyReadDirs ?? [])
    .map((d) => d.trim())
    .filter(Boolean)
    .flatMap((d) => expandPathVariants(d));
  const immutableHardDenies = [
    ...new Set([...getImmutableHardDenyPaths(homeDir), ...explicitDenyRead]),
  ];

  const nousProfilesRoots = expandPathVariants(join(homeDir, ".nous-profiles"));
  const nousRoots = expandPathVariants(join(homeDir, ".nous"));
  const homeRoots = expandPathVariants(homeDir);
  const protectedContainerRoots = new Set<string>(
    [...homeRoots, ...nousProfilesRoots, ...nousRoots].map(normalizeForComparison),
  );

  const derivedProfileSecrets = new Set<string>();

  const inspectAllowReadCandidate = (
    rawPath: string,
  ): { allowed: boolean; profileRoots: string[] } => {
    const variants = expandPathVariants(rawPath);
    const profileRoots = new Set<string>();
    const matchedProfileNames = new Set<string>();
    for (const v of variants) {
      const cmpV = normalizeForComparison(v);
      // Never allow broad container roots (`~`, `~/.nous`, `~/.nous-profiles`) or filesystem root
      if (protectedContainerRoots.has(cmpV) || dirname(v) === v) {
        return { allowed: false, profileRoots: [] };
      }
      // Never allow any path equal to, inside, or an ancestor of an immutable hard-denied secret root
      for (const hardDeny of immutableHardDenies) {
        if (isSameOrSubpath(v, hardDeny) || isSameOrSubpath(hardDeny, v)) {
          return { allowed: false, profileRoots: [] };
        }
      }
      // Never allow an ancestor of `~/.nous-profiles` or `~/.nous`
      for (const container of [...nousProfilesRoots, ...nousRoots]) {
        if (isSameOrSubpath(container, v)) {
          return { allowed: false, profileRoots: [] };
        }
      }
      // If inside `~/.nous-profiles/<profileName>/...`, enforce strict subdirectory carve-out:
      // NEVER open the entire `<profileRoot>` or `<profileRoot>/secrets`, and NEVER return early
      // before validating every path variant (preventing symlink escapes to secrets / ~/.ssh / sibling profiles).
      for (const npRoot of nousProfilesRoots) {
        if (isSameOrSubpath(v, npRoot)) {
          const rel = relative(normalizeForComparison(npRoot), cmpV);
          const segments = rel.split(/[\\/]/).filter(Boolean);
          // Must have at least 2 segments (`<profileName>/<subdir>`, e.g. `work/providers/claude`)
          if (segments.length < 2) {
            return { allowed: false, profileRoots: [] };
          }
          const profileName = segments[0]!;
          const topChild = segments[1]!.toLowerCase();
          if (topChild === "secrets") {
            return { allowed: false, profileRoots: [] };
          }
          matchedProfileNames.add(profileName.toLowerCase());
          profileRoots.add(join(npRoot, profileName));
          break;
        }
      }
    }
    // Reject cross-profile symlinks (e.g. `~/.nous-profiles/work/bots/b/link -> ~/.nous-profiles/home/bots/other`)
    if (matchedProfileNames.size > 1) {
      return { allowed: false, profileRoots: [] };
    }
    return { allowed: true, profileRoots: [...profileRoots] };
  };

  const defaultDenyRoots = defaultSensitiveReadDenylist(homeDir);
  const isUnderDefaultDenyRoot = (rawPath: string): boolean => {
    const variants = expandPathVariants(rawPath);
    return variants.some((v) => defaultDenyRoots.some((denyRoot) => isSameOrSubpath(v, denyRoot)));
  };

  const allowReadSet = new Set<string>();
  const allowedCarveoutNormalized = new Set<string>();
  const tryCarveOutAllowRead = (rawPath: string): void => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const verdict = inspectAllowReadCandidate(trimmed);
    if (!verdict.allowed) return;
    for (const profileRoot of verdict.profileRoots) {
      for (const secVar of expandPathVariants(join(profileRoot, "secrets"))) {
        derivedProfileSecrets.add(secVar);
      }
    }
    for (const v of expandPathVariants(trimmed)) {
      allowReadSet.add(v);
      allowedCarveoutNormalized.add(normalizeForComparison(v));
    }
  };

  for (const raw of spec.allowReadDirs ?? []) {
    tryCarveOutAllowRead(raw);
  }
  // Automatically carve out `spec.cwd` and safe non-secret `spec.allowWriteDirs` when they reside
  // beneath a `defaultSensitiveReadDenylist` container (e.g. Bot `homeDir` under `~/.nous-profiles/<p>/bots/<bot>`),
  // while `inspectAllowReadCandidate` strictly refuses sensitive roots (`~/.ssh`, `~/.aws`, `<profileRoot>/secrets`, etc.).
  if (typeof spec.cwd === "string" && spec.cwd.trim() && isUnderDefaultDenyRoot(spec.cwd)) {
    tryCarveOutAllowRead(spec.cwd);
  }
  for (const raw of spec.allowWriteDirs ?? []) {
    if (typeof raw === "string" && raw.trim() && isUnderDefaultDenyRoot(raw)) {
      tryCarveOutAllowRead(raw);
    }
  }

  // Exact-match provider directories (`~/.claude`, `~/.codex`) can be cleanly un-denied from `denyRead`
  // when explicitly carved out via `allowReadDirs` (while keeping `~/.nous-profiles`, `~/.nous`, and
  // all immutable secrets strictly in `denyRead`).
  const exactCarvableRoots = getExactCarvableProviderRoots(homeDir);
  const baseDenyRead = [
    ...new Set([
      ...defaultDenyRoots,
      ...explicitDenyRead,
      ...derivedProfileSecrets,
    ]),
  ];
  const denyRead = baseDenyRead.filter((denyPath) => {
    const norm = normalizeForComparison(denyPath);
    if (exactCarvableRoots.has(norm) && allowedCarveoutNormalized.has(norm)) {
      return false;
    }
    return true;
  });

  const allowWrite = [
    ...new Set(spec.allowWriteDirs.map((d) => d.trim()).filter(Boolean).map((d) => resolve(d))),
  ];
  const denyWrite = [
    ...new Set([
      ...(spec.denyWriteDirs ?? []).map((d) => d.trim()).filter(Boolean).map((d) => resolve(d)),
      ...derivedProfileSecrets,
    ]),
  ];

  return {
    denyRead,
    allowRead: [...allowReadSet],
    allowWrite,
    denyWrite,
  };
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
  const fsConfig = resolveSandboxFilesystemConfig(spec);
  const allowedDomains = [
    ...new Set((spec.allowedDomains ?? []).map((d) => d.trim()).filter(Boolean)),
  ];

  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        filesystem: {
          denyRead: fsConfig.denyRead,
          ...(fsConfig.allowRead.length > 0 ? { allowRead: fsConfig.allowRead } : {}),
          allowWrite: fsConfig.allowWrite,
          denyWrite: fsConfig.denyWrite,
        },
        network: {
          allowedDomains,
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
