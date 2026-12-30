import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { OsSandboxKind } from "@nous/protocol";
import { detectOsSandboxKind } from "./platform/process-tree.js";

const require = createRequire(import.meta.url);

export interface SandboxParentProxy {
  http?: string;
  https?: string;
  noProxy?: string;
}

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
  /** Optional upstream HTTP/HTTPS parent proxy forwarded to `srt` (`network.parentProxy`). */
  parentProxy?: SandboxParentProxy;
  /** Allow binding/connecting on loopback inside the sandbox (macOS seatbelt / local servers). */
  allowLocalBinding?: boolean;
  /** Allow connecting to specific localhost TCP ports (macOS seatbelt). */
  allowLocalPorts?: number[];
  /** Allow connecting to specific Unix domain socket paths. */
  allowUnixSockets?: string[];
  /** Allow connecting to Unix domain sockets (e.g. local provider credential daemons). */
  allowAllUnixSockets?: boolean;
  /** Additional macOS XPC/Mach service names permitted under seatbelt. */
  allowMachLookup?: string[];
  /** When true, fail-closed with `OS_SANDBOX_UNAVAILABLE` if an OS sandbox cannot be enabled. */
  requireSandbox?: boolean;
}

export interface PrepareSandboxedCommandOptions {
  /** Override detected OS sandbox backend (primarily for deterministic cross-OS unit tests). */
  osSandbox?: OsSandboxKind;
  /** Override home directory used for filesystem policy resolution. */
  homeDir?: string;
  /** Override environment variables used to resolve `CLAUDE_CODE_TMPDIR` / `CLAUDE_TMPDIR`. */
  env?: NodeJS.ProcessEnv;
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

const DEFAULT_SANDBOX_NO_PROXY_ENTRIES = [
  "localhost",
  "127.0.0.1",
  "::1",
  "169.254.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
] as const;

function sanitizeProxyUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return undefined;
  }
  const userLower = parsed.username.toLowerCase();
  const passLower = parsed.password.toLowerCase();
  if (
    userLower === "srt" ||
    userLower.startsWith("srt.") ||
    passLower.startsWith("srt.") ||
    /^https?:\/\/[^/@]*srt\./i.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function sanitizeParentProxy(raw: SandboxParentProxy | undefined): SandboxParentProxy | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const http = sanitizeProxyUrl(raw.http);
  const https = sanitizeProxyUrl(raw.https);
  if (!http && !https) return undefined;
  const noProxy = typeof raw.noProxy === "string" && raw.noProxy.trim() ? raw.noProxy.trim() : undefined;
  return {
    ...(http ? { http } : {}),
    ...(https ? { https } : {}),
    ...(noProxy ? { noProxy } : {}),
  };
}

/**
 * Derives a validated `SandboxParentProxy` from a sanitized agent environment
 * (`HTTP_PROXY`/`http_proxy`, `HTTPS_PROXY`/`https_proxy`, `NO_PROXY`/`no_proxy`),
 * ignoring malformed URLs or `srt`'s own loopback proxy token (`srt.*`).
 */
export function deriveSandboxParentProxyFromEnv(
  env: Record<string, string | undefined>,
): SandboxParentProxy | undefined {
  return sanitizeParentProxy({
    http: env.HTTP_PROXY?.trim() || env.http_proxy?.trim(),
    https: env.HTTPS_PROXY?.trim() || env.https_proxy?.trim(),
    noProxy: env.NO_PROXY?.trim() || env.no_proxy?.trim(),
  });
}

function parseIpv4Octets(rawIp: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(rawIp);
  if (!m) return null;
  const octets = [
    Number.parseInt(m[1]!, 10),
    Number.parseInt(m[2]!, 10),
    Number.parseInt(m[3]!, 10),
    Number.parseInt(m[4]!, 10),
  ] as [number, number, number, number];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return octets;
}

function classifyAllowedDomainEntry(rawEntry: string): {
  isLoopback: boolean;
  rfc1918Cidr: "10.0.0.0/8" | "172.16.0.0/12" | "192.168.0.0/16" | null;
} {
  const trimmed = rawEntry.trim().toLowerCase();
  if (!trimmed) return { isLoopback: false, rfc1918Cidr: null };

  // Handle CIDR notation (e.g. 10.0.0.0/8, 192.168.1.0/24)
  if (trimmed.includes("/")) {
    const slashIdx = trimmed.indexOf("/");
    const ipPart = trimmed.slice(0, slashIdx);
    const prefixStr = trimmed.slice(slashIdx + 1);
    if (!/^\d{1,2}$/.test(prefixStr)) {
      return { isLoopback: false, rfc1918Cidr: null };
    }
    const prefix = Number.parseInt(prefixStr, 10);
    if (prefix < 0 || prefix > 32) {
      return { isLoopback: false, rfc1918Cidr: null };
    }
    const octets = parseIpv4Octets(ipPart);
    if (!octets) return { isLoopback: false, rfc1918Cidr: null };
    const [a, b] = octets;
    if (a === 10 && prefix >= 8) return { isLoopback: false, rfc1918Cidr: "10.0.0.0/8" };
    if (a === 172 && b >= 16 && b <= 31 && prefix >= 12) {
      return { isLoopback: false, rfc1918Cidr: "172.16.0.0/12" };
    }
    if (a === 192 && b === 168 && prefix >= 16) {
      return { isLoopback: false, rfc1918Cidr: "192.168.0.0/16" };
    }
    return { isLoopback: false, rfc1918Cidr: null };
  }

  // Strip bracketed IPv6 host (with optional :port) or host:port
  let host = trimmed;
  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    if (closeIdx > 1) {
      host = host.slice(1, closeIdx);
    }
  } else {
    const firstColon = host.indexOf(":");
    const lastColon = host.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      const portPart = host.slice(firstColon + 1);
      if (/^\d{1,5}$/.test(portPart)) {
        host = host.slice(0, firstColon);
      }
    }
  }

  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return { isLoopback: true, rfc1918Cidr: null };
  }

  const octets = parseIpv4Octets(host);
  if (octets) {
    const [a, b] = octets;
    if (a === 10) return { isLoopback: false, rfc1918Cidr: "10.0.0.0/8" };
    if (a === 172 && b >= 16 && b <= 31) return { isLoopback: false, rfc1918Cidr: "172.16.0.0/12" };
    if (a === 192 && b === 168) return { isLoopback: false, rfc1918Cidr: "192.168.0.0/16" };
  }

  return { isLoopback: false, rfc1918Cidr: null };
}

/**
 * Computes the effective `NO_PROXY` / `no_proxy` value inside a POSIX `srt` sandbox (`bwrap` / `seatbelt`):
 * - Always preserves `"169.254.0.0/16"` (cloud metadata link-local MUST stay non-proxied / blocked).
 * - On `"bwrap"`: strips loopback entries (`localhost`, `127.0.0.1`, `::1`) ONLY when explicitly allowlisted
 *   in `allowedDomains` so allowlisted loopback targets (e.g. Hub HTTP MCP) route through `srt`'s proxy.
 * - On `"bwrap"` and `"seatbelt"`: strips ONLY the matching RFC1918 CIDR (`10.0.0.0/8`, `172.16.0.0/12`,
 *   or `192.168.0.0/16`) when a concrete private IPv4/CIDR in that range is explicitly in `allowedDomains`.
 */
export function computeSandboxedNoProxy(
  allowedDomains: readonly string[],
  osSandbox: OsSandboxKind,
): string {
  let allowlistedLoopback = false;
  const allowlistedRfc1918 = new Set<string>();

  for (const entry of allowedDomains) {
    if (typeof entry !== "string") continue;
    const classified = classifyAllowedDomainEntry(entry);
    if (classified.isLoopback) {
      allowlistedLoopback = true;
    }
    if (classified.rfc1918Cidr) {
      allowlistedRfc1918.add(classified.rfc1918Cidr);
    }
  }

  const removeLoopback = osSandbox === "bwrap" && allowlistedLoopback;
  const removeMatchedRfc1918 = osSandbox === "bwrap" || osSandbox === "seatbelt";

  const kept = DEFAULT_SANDBOX_NO_PROXY_ENTRIES.filter((item) => {
    if (item === "169.254.0.0/16") return true;
    if (removeLoopback && (item === "localhost" || item === "127.0.0.1" || item === "::1")) {
      return false;
    }
    if (removeMatchedRfc1918 && allowlistedRfc1918.has(item)) {
      return false;
    }
    return true;
  });

  return kept.join(",");
}

function resolvePosixEnvBin(): string {
  try {
    accessSync("/usr/bin/env", constants.X_OK);
    return "/usr/bin/env";
  } catch {
    return "env";
  }
}

function resolveSafeSandboxTempDir(
  homeDir: string,
  immutableHardDenies: readonly string[],
  denyWriteDirs: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { primary: string; variants: string[] } | null {
  const raw = env.CLAUDE_CODE_TMPDIR?.trim() || env.CLAUDE_TMPDIR?.trim() || "/tmp/claude";
  if (!isAbsolute(raw)) {
    return null;
  }

  const variants = expandPathVariants(raw);
  const broadTempRoots = new Set<string>(
    [
      ...expandPathVariants("/tmp"),
      ...expandPathVariants("/private/tmp"),
      ...expandPathVariants("/var/tmp"),
      ...expandPathVariants("/private/var/tmp"),
    ].map(normalizeForComparison),
  );
  const homeRoots = expandPathVariants(homeDir);
  const nousRoots = expandPathVariants(join(homeDir, ".nous"));
  const nousProfilesRoots = expandPathVariants(join(homeDir, ".nous-profiles"));
  const explicitDenyWrite = (denyWriteDirs ?? [])
    .map((d) => d.trim())
    .filter(Boolean)
    .flatMap((d) => expandPathVariants(d));

  for (const v of variants) {
    if (dirname(v) === v) {
      return null;
    }
    const withoutDrive = v.replace(/^[a-zA-Z]:/, "");
    const segments = withoutDrive.split(/[\\/]/).filter(Boolean);
    if (segments.length < 2) {
      return null;
    }
    const cmpV = normalizeForComparison(v);
    if (broadTempRoots.has(cmpV)) {
      return null;
    }
    for (const h of homeRoots) {
      if (normalizeForComparison(h) === cmpV || isSameOrSubpath(h, v)) {
        return null;
      }
    }
    for (const container of [...nousRoots, ...nousProfilesRoots]) {
      if (isSameOrSubpath(v, container) || isSameOrSubpath(container, v)) {
        return null;
      }
    }
    for (const hardDeny of immutableHardDenies) {
      if (isSameOrSubpath(v, hardDeny) || isSameOrSubpath(hardDeny, v)) {
        return null;
      }
    }
    for (const dw of explicitDenyWrite) {
      if (isSameOrSubpath(v, dw)) {
        return null;
      }
    }
  }

  return {
    primary: resolve(raw),
    variants,
  };
}

/**
 * Resolves the effective `srt` filesystem policy (`denyRead`, `allowRead`, `allowWrite`, `denyWrite`),
 * supporting tightly scoped provider config carve-outs while enforcing strict non-bypassable isolation:
 * - `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.npmrc`, `~/.netrc`, `~/.pypirc`,
 *   `~/.nous/secrets`, explicit `denyReadDirs`, and any `<profileRoot>/secrets` are NEVER unblocked.
 * - Broad containers (`~`, `/`, `~/.nous`, `~/.nous-profiles`, or an entire `~/.nous-profiles/<profile>`)
 *   cannot be opened via `allowReadDirs`; carving out `<profileRoot>/providers/<x>` keeps sibling profiles
 *   and `<profileRoot>/secrets` strictly denied.
 * - `~/.nous/tools` (installed by `nous doctor --sync`) is automatically carved into `allowRead` while
 *   keeping `~/.nous` and `~/.nous/secrets` strictly denied.
 * - `srt`'s specific temp subdirectory (`/tmp/claude` or `CLAUDE_CODE_TMPDIR`/`CLAUDE_TMPDIR`, never broad `/tmp`)
 *   is included in `allowWrite` so Linux `bwrap` and macOS `seatbelt` processes can use `TMPDIR`.
 */
export function resolveSandboxFilesystemConfig(
  spec: SandboxSpec,
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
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

  // Automatically allow reading `~/.nous/tools` (where `nous doctor --sync` installs ACP CLIs
  // and runtime helpers) while keeping `~/.nous` and `~/.nous/secrets` strictly denied.
  tryCarveOutAllowRead(join(homeDir, ".nous", "tools"));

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

  const sandboxTmp = resolveSafeSandboxTempDir(homeDir, immutableHardDenies, spec.denyWriteDirs, env);
  const allowWrite = [
    ...new Set([
      ...spec.allowWriteDirs.map((d) => d.trim()).filter(Boolean).map((d) => resolve(d)),
      ...(sandboxTmp ? sandboxTmp.variants : []),
    ]),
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
  opts?: PrepareSandboxedCommandOptions,
): PreparedSandboxCommand {
  const osSandbox = opts?.osSandbox ?? detectOsSandboxKind();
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

  const effectiveHomeDir = opts?.homeDir ?? homedir();
  const effectiveEnv = opts?.env ?? process.env;
  const isPosixSandbox = osSandbox === "bwrap" || osSandbox === "seatbelt";

  if (isPosixSandbox) {
    const explicitDenyRead = (spec.denyReadDirs ?? [])
      .map((d) => d.trim())
      .filter(Boolean)
      .flatMap((d) => expandPathVariants(d));
    const immutableHardDenies = [
      ...new Set([...getImmutableHardDenyPaths(effectiveHomeDir), ...explicitDenyRead]),
    ];
    const sandboxTmp = resolveSafeSandboxTempDir(
      effectiveHomeDir,
      immutableHardDenies,
      spec.denyWriteDirs,
      effectiveEnv,
    );
    if (sandboxTmp) {
      try {
        mkdirSync(sandboxTmp.primary, { recursive: true, mode: 0o700 });
      } catch {
        // best-effort pre-creation so Linux `bwrap --bind` can mount TMPDIR read-write
      }
    }
  }

  const settingsPath = join(tmpdir(), `nous-srt-${randomUUID()}.json`);
  const fsConfig = resolveSandboxFilesystemConfig(spec, effectiveHomeDir, effectiveEnv);
  const allowedDomains = [
    ...new Set((spec.allowedDomains ?? []).map((d) => d.trim()).filter(Boolean)),
  ];
  const parentProxy = sanitizeParentProxy(spec.parentProxy);
  const allowLocalPorts = [
    ...new Set(
      (spec.allowLocalPorts ?? []).filter(
        (p): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535,
      ),
    ),
  ];
  const allowUnixSockets = [
    ...new Set((spec.allowUnixSockets ?? []).map((s) => s.trim()).filter(Boolean)),
  ];
  const allowMachLookup = [
    ...new Set((spec.allowMachLookup ?? []).map((s) => s.trim()).filter(Boolean)),
  ];

  const networkConfig: Record<string, unknown> = {
    allowedDomains,
    deniedDomains: [],
    ...(parentProxy ? { parentProxy } : {}),
    ...(typeof spec.allowLocalBinding === "boolean"
      ? { allowLocalBinding: spec.allowLocalBinding }
      : {}),
    ...(allowLocalPorts.length > 0 ? { allowLocalPorts } : {}),
    ...(allowUnixSockets.length > 0 ? { allowUnixSockets } : {}),
    ...(typeof spec.allowAllUnixSockets === "boolean"
      ? { allowAllUnixSockets: spec.allowAllUnixSockets }
      : {}),
    ...(allowMachLookup.length > 0 ? { allowMachLookup } : {}),
  };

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
        network: networkConfig,
      },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );

  const wrappedCommandArgs = isPosixSandbox
    ? (() => {
        const noProxy = computeSandboxedNoProxy(allowedDomains, osSandbox);
        return [
          resolvePosixEnvBin(),
          "NODE_USE_ENV_PROXY=1",
          `NO_PROXY=${noProxy}`,
          `no_proxy=${noProxy}`,
          command,
          ...args,
        ];
      })()
    : [command, ...args];

  return {
    executable: process.execPath,
    args: [srtEntry, "--settings", settingsPath, "--", ...wrappedCommandArgs],
    cleanup: () => {
      rmSync(settingsPath, { force: true });
    },
    sandboxed: true,
  };
}
