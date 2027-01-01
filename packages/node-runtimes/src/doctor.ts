import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  BinaryManifestSchema,
  type BinaryManifest,
  type NodeCapabilities,
  type NodeDoctorSyncScope,
  type Platform,
} from "@nous/protocol";
import {
  currentArch,
  currentPlatform,
  detectOsSandboxKind,
  findExecutableInDirs,
  findExecutableOnPath,
  probeLinuxBwrapSandbox,
  resolveBundledToolBinDirs,
  resolveNpmPackageBin,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";
import {
  probeDesktopCuaCapabilities,
  resolveDesktopCuaHelperBinary,
} from "./desktop-cua.js";
import { hasGraphicalDesktopSession } from "./platform/browser-window.js";

const execFileAsync = promisify(execFile);

export interface BrowserCapabilitiesProbe {
  agentBrowser: boolean;
  chromiumAvailable: boolean;
  agentBrowserVersion?: string;
  agentBrowserPath?: string | null;
  chromePath?: string | null;
}

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "missing";
  expectedVersion?: string;
  detectedVersion?: string;
  path?: string | null;
  note?: string;
}

export interface DoctorReport {
  platform: string;
  arch: string;
  nodeVersion: string;
  osSandbox: string;
  checks: DoctorCheckItem[];
  capabilities: NodeCapabilities;
  healthy: boolean;
}

export interface DoctorSyncAction {
  name: string;
  kind: "standalone_binary" | "npm_package";
  version: string;
  status: "up_to_date" | "planned" | "installed" | "skipped" | "failed";
  url?: string;
  expectedSha256?: string;
  actualSha256?: string;
  installedPath?: string;
  command?: string;
  note?: string;
}

export interface DoctorSyncOptions {
  manifestPath?: string;
  extraBinDirs?: string[];
  installBinDir?: string;
  npmToolsDir?: string;
  dryRun?: boolean;
  installNpmPackages?: boolean;
  /** Sync scope: `"browser"` installs only pinned `agent-browser` (defaulting `installNpmPackages: true`); `"all"` (default) syncs all manifest items. */
  scope?: NodeDoctorSyncScope;
  /** Override platform/arch for cross-platform planning or tests. */
  platformOverride?: Platform;
  archOverride?: "x64" | "arm64";
}

export interface DoctorSyncReport {
  scope?: NodeDoctorSyncScope;
  platform: string;
  arch: string;
  targetKey: string;
  dryRun: boolean;
  actions: DoctorSyncAction[];
  allSynced: boolean;
  doctor: DoctorReport;
}

export function resolveManifestTargetKey(
  platform: Platform = currentPlatform(),
  arch: "x64" | "arm64" = currentArch(),
): string {
  const osPrefix = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
  const archSuffix = arch === "arm64" ? "aarch64" : "x86_64";
  return `${osPrefix}-${archSuffix}`;
}

/**
 * Resolves the bundled `binary-manifest.json` relative to this module's location
 * (walking up `..` through `../../../../..`) before falling back to `process.cwd()`,
 * so LaunchAgent / Task Scheduler / systemd daemons never break when started outside repo root.
 */
export function resolveDefaultManifestPath(opts: { cwd?: string } = {}): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "..", "binary-manifest.json"),
    resolve(moduleDir, "..", "..", "binary-manifest.json"),
    resolve(moduleDir, "..", "..", "..", "binary-manifest.json"),
    resolve(moduleDir, "..", "..", "..", "..", "binary-manifest.json"),
    resolve(moduleDir, "..", "..", "..", "..", "..", "binary-manifest.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return resolve(opts.cwd ?? process.cwd(), "binary-manifest.json");
}

export function computeSha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function extractSemver(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const match = /\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/.exec(raw);
  return match?.[0] ?? raw;
}

async function probeVersion(bin: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    const resolved = unwrapWindowsCommandShim(bin, { rejectUnwrappedBatch: true });
    const { stdout, stderr } = await execFileAsync(
      resolved.command,
      [...resolved.argsPrefix, ...args],
      {
        timeout: 6000,
        shell: false,
        windowsHide: true,
        env: sanitizeSubprocessEnv(process.env, {
          ...resolved.extraEnv,
          AGENT_BROWSER_NO_VERSION_CHECK: "1",
          PI_SKIP_VERSION_CHECK: "1",
        }),
      },
    );
    return (stdout.trim() || stderr.trim()).split(/\r?\n/)[0] ?? null;
  } catch {
    return null;
  }
}

export function versionMatches(
  detected: string | undefined,
  expected: string | undefined,
): boolean {
  if (!detected || !expected) return false;
  const cleanExpected = expected.trim().replace(/^v/i, "");
  if (!cleanExpected) return false;
  const escaped = cleanExpected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`(?:^|[^0-9A-Za-z._-])v?${escaped}(?=$|[^0-9A-Za-z._-])`, "i");
  return tokenRe.test(detected.trim());
}

const ARCHIVE_DOC_BASENAME_RE =
  /^(?:readme|license|licence|copying|notice|changelog|changes|history|authors|contributors|contributing|install|makefile|dockerfile|third[-_]?party|patents)(?:\..+)?$/i;

const ARCHIVE_NON_BINARY_EXT_RE =
  /\.(?:md|markdown|txt|rst|adoc|html|htm|json|ya?ml|toml|xml|csv|tsv|log|man|pdf|png|jpe?g|gif|webp|svg|ico|sig|asc|sha256|sha512|d\.ts|map|ts|tsx|jsx|css|scss|less|c|h|cc|cpp|hpp|rs|go|java|rb|php|pl|in|cfg|conf|ini|plist|desktop|service|1|2|3|4|5|6|7|8|9)$/i;

/**
 * Returns `true` only for actual executable/binary artifacts extracted from a release archive,
 * filtering out documentation (`README.md`, `LICENSE`, `*.txt`), checksums, configs, and dotfiles
 * so they are never copied into `~/.local/bin`.
 */
export function isInstallableArchiveBinary(filePath: string): boolean {
  const name = basename(filePath);
  if (!name || name.startsWith(".")) return false;
  if (ARCHIVE_DOC_BASENAME_RE.test(name)) return false;
  if (ARCHIVE_NON_BINARY_EXT_RE.test(name)) return false;
  return true;
}

export const KNOWN_MANAGED_NPM_TOOL_PACKAGES: ReadonlySet<string> = new Set([
  "@openai/codex",
  "@anthropic-ai/claude-code",
  "@earendil-works/pi-coding-agent",
  "@agentclientprotocol/claude-agent-acp",
  "@agentclientprotocol/codex-acp",
  "agent-browser",
  "@anthropic-ai/sandbox-runtime",
]);

function loadKnownManagedNpmPackages(opts?: {
  extraKnownPackages?: Iterable<string>;
  manifestPath?: string;
}): Set<string> {
  const known = new Set<string>(KNOWN_MANAGED_NPM_TOOL_PACKAGES);
  if (opts?.extraKnownPackages) {
    for (const pkg of opts.extraKnownPackages) {
      if (typeof pkg === "string" && pkg.trim()) {
        known.add(pkg.trim());
      }
    }
  }
  try {
    const mPath = opts?.manifestPath ? resolve(opts.manifestPath) : resolveDefaultManifestPath();
    if (existsSync(mPath)) {
      const parsed = JSON.parse(readFileSync(mPath, "utf-8")) as {
        npmPackages?: Record<string, unknown>;
      };
      if (parsed.npmPackages && typeof parsed.npmPackages === "object") {
        for (const pkgName of Object.keys(parsed.npmPackages)) {
          if (pkgName.trim()) known.add(pkgName.trim());
        }
      }
    }
  } catch {
    // ignore missing/unreadable manifest
  }
  return known;
}

export interface ManagedNpmManifestResult {
  manifestPath: string;
  dependencies: Record<string, string>;
  addedPackages: string[];
}

/**
 * Ensures `<prefixDir>/package.json` exists and declares all currently installed managed
 * packages under `<prefixDir>/node_modules/` in `dependencies` BEFORE invoking
 * `npm install --prefix <prefixDir> --save ...`.
 *
 * In npm 10+ (Arborist), running `npm install --prefix <dir>` when `package.json` is absent
 * or lacks sibling packages causes Arborist to prune and delete all undeclared packages in
 * `<dir>/node_modules/`. Reconciling existing managed packages atomically prevents pruning.
 */
export function ensureManagedNpmToolsManifest(
  prefixDir: string,
  opts?: {
    extraKnownPackages?: Iterable<string>;
    manifestPath?: string;
  },
): ManagedNpmManifestResult {
  const absPrefix = resolve(prefixDir);
  mkdirSync(absPrefix, { recursive: true });
  const pkgJsonPath = join(absPrefix, "package.json");

  let existingObj: Record<string, unknown> = {};
  if (existsSync(pkgJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingObj = parsed as Record<string, unknown>;
      }
    } catch {
      existingObj = {};
    }
  }

  const dependencies: Record<string, string> = {};
  const rawDeps = existingObj.dependencies;
  if (rawDeps && typeof rawDeps === "object" && !Array.isArray(rawDeps)) {
    for (const [k, v] of Object.entries(rawDeps as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        dependencies[k] = v.trim();
      }
    }
  }

  const knownPackages = loadKnownManagedNpmPackages(opts);
  const addedPackages: string[] = [];
  const nodeModulesDir = join(absPrefix, "node_modules");

  const tryRecordPackage = (pkgName: string, installedPkgJsonPath: string) => {
    if (!knownPackages.has(pkgName) || pkgName in dependencies) return;
    try {
      if (!existsSync(installedPkgJsonPath)) return;
      const parsed = JSON.parse(readFileSync(installedPkgJsonPath, "utf-8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        dependencies[pkgName] = parsed.version.trim();
        addedPackages.push(pkgName);
      }
    } catch {
      // ignore malformed installed package.json
    }
  };

  if (existsSync(nodeModulesDir)) {
    try {
      for (const entry of readdirSync(nodeModulesDir)) {
        if (!entry || entry.startsWith(".")) continue;
        const entryPath = join(nodeModulesDir, entry);
        let st;
        try {
          st = statSync(entryPath);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;

        if (entry.startsWith("@")) {
          try {
            for (const sub of readdirSync(entryPath)) {
              if (!sub || sub.startsWith(".")) continue;
              const scopedName = `${entry}/${sub}`;
              tryRecordPackage(scopedName, join(entryPath, sub, "package.json"));
            }
          } catch {
            // ignore unreadable scope dir
          }
        } else {
          tryRecordPackage(entry, join(entryPath, "package.json"));
        }
      }
    } catch {
      // ignore unreadable node_modules
    }
  }

  const sortedDeps: Record<string, string> = {};
  for (const key of Object.keys(dependencies).sort()) {
    sortedDeps[key] = dependencies[key]!;
  }

  const nextManifest: Record<string, unknown> = {
    ...existingObj,
    name:
      typeof existingObj.name === "string" && existingObj.name.trim()
        ? existingObj.name
        : "nous-managed-tools",
    private: typeof existingObj.private === "boolean" ? existingObj.private : true,
    dependencies: sortedDeps,
  };

  const tmpPath = join(
    absPrefix,
    `.package.json.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf-8");
    renameSync(tmpPath, pkgJsonPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return {
    manifestPath: pkgJsonPath,
    dependencies: sortedDeps,
    addedPackages,
  };
}

/**
 * Reads the real installed semver version from `<pkgName>/package.json` across:
 * 1. `npmToolsDir` (`<npmToolsDir>/node_modules/<pkgName>/package.json`)
 * 2. `extraBinDirs` ending in `node_modules/.bin`
 * 3. Global npm directories derived from `extraBinDirs`, `PATH`, and `process.execPath`
 *    (POSIX `<binDir>/../lib/node_modules/<pkgName>/package.json` and Windows `<binDir>/node_modules/<pkgName>/package.json`)
 * 4. Node module resolution (`createRequire`)
 */
export function readInstalledNpmPackageVersion(
  pkgName: string,
  opts: {
    npmToolsDir?: string;
    extraBinDirs?: string[];
    pathEnv?: string;
    execPath?: string;
  } = {},
): { version: string; path: string } | null {
  const pkgJsonCandidates: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (p: string) => {
    const key = process.platform === "win32" ? p.toLowerCase() : p;
    if (!seenCandidates.has(key)) {
      seenCandidates.add(key);
      pkgJsonCandidates.push(p);
    }
  };
  const parts = pkgName.split("/");

  // 1. Managed npmToolsDir (highest priority)
  if (opts.npmToolsDir) {
    addCandidate(join(resolve(opts.npmToolsDir), "node_modules", ...parts, "package.json"));
  }

  // 2. Sibling node_modules from `.../node_modules/.bin` entries in extraBinDirs
  for (const dir of opts.extraBinDirs ?? []) {
    if (!dir) continue;
    const absDir = resolve(dir);
    if (basename(absDir) === ".bin" && basename(dirname(absDir)) === "node_modules") {
      addCandidate(join(dirname(absDir), ...parts, "package.json"));
    }
  }

  // 3. Global npm fallback derived from extraBinDirs, PATH, and process.execPath
  const rawBinDirs: string[] = [
    ...(opts.extraBinDirs ?? []),
    ...(opts.pathEnv ?? process.env.PATH ?? "").split(delimiter),
    dirname(opts.execPath ?? process.execPath),
  ];
  const seenBinDirs = new Set<string>();
  for (const rawDir of rawBinDirs) {
    const trimmed = rawDir?.trim();
    if (!trimmed) continue;
    const absDir = resolve(trimmed);
    const binKey = process.platform === "win32" ? absDir.toLowerCase() : absDir;
    if (seenBinDirs.has(binKey)) continue;
    seenBinDirs.add(binKey);
    if (basename(absDir) === ".bin" && basename(dirname(absDir)) === "node_modules") {
      continue;
    }
    // POSIX global npm: <prefix>/bin -> <prefix>/lib/node_modules/<pkg>/package.json
    addCandidate(join(dirname(absDir), "lib", "node_modules", ...parts, "package.json"));
    // Windows global npm (e.g. AppData\Roaming\npm or Program Files\nodejs): <binDir>/node_modules/<pkg>/package.json
    addCandidate(join(absDir, "node_modules", ...parts, "package.json"));
  }

  for (const candidate of pkgJsonCandidates) {
    try {
      if (!existsSync(candidate)) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf-8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return { version: parsed.version.trim(), path: dirname(candidate) };
      }
    } catch {
      // ignore malformed package.json
    }
  }

  try {
    const req = createRequire(import.meta.url);
    const resolvedPath = req.resolve(`${pkgName}/package.json`);
    const parsed = JSON.parse(readFileSync(resolvedPath, "utf-8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return { version: parsed.version.trim(), path: dirname(resolvedPath) };
    }
  } catch {
    // not resolvable from workspace/bundled node_modules
  }

  return null;
}

function isRealPathInsideDir(realTarget: string, realRoot: string): boolean {
  const isWin =
    process.platform === "win32" ||
    /^[a-zA-Z]:[\\/]/.test(realTarget) ||
    /^[a-zA-Z]:[\\/]/.test(realRoot);
  const pathMod = isWin ? win32 : posix;
  const cmpRoot = isWin ? realRoot.toLowerCase() : realRoot;
  const cmpTarget = isWin ? realTarget.toLowerCase() : realTarget;
  const rel = pathMod.relative(cmpRoot, cmpTarget);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${pathMod.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !pathMod.isAbsolute(rel) &&
      !/^[a-zA-Z]:/.test(rel))
  );
}

export function findExtractedFiles(dir: string, rootReal?: string): string[] {
  const baseReal = rootReal ?? realpathSync(dir);
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      // Never follow archive symlinks (prevents arbitrary host file exfiltration into installBinDir)
      continue;
    }
    let fullReal: string;
    try {
      fullReal = realpathSync(full);
    } catch {
      continue;
    }
    if (!isRealPathInsideDir(fullReal, baseReal)) {
      continue;
    }
    if (st.isDirectory()) {
      out.push(...findExtractedFiles(full, baseReal));
    } else if (st.isFile()) {
      out.push(fullReal);
    }
  }
  return out;
}

export interface NativeAgentBrowserResolveOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  libc?: "glibc" | "musl" | null;
}

let cachedHostLinuxLibc: "glibc" | "musl" | null = null;

function detectHostLinuxLibc(arch: string): "glibc" | "musl" {
  if (cachedHostLinuxLibc) return cachedHostLinuxLibc;
  // Avoid `process.report.getReport()` on Linux: Node's diagnostic report performs
  // synchronous reverse-DNS (`getnameinfo`) lookups on every open network socket,
  // stalling the event loop for ~10s when an active relay/WS socket connects to a
  // host lacking a PTR record. Probing `/proc/self/maps` is sub-millisecond and
  // strictly zero-network.
  try {
    const maps = readFileSync("/proc/self/maps", "utf-8");
    if (/(?:^|\/)ld-musl-|libc\.musl-/.test(maps)) {
      cachedHostLinuxLibc = "musl";
      return cachedHostLinuxLibc;
    }
    if (/(?:^|\/)libc\.so(?:\.|$)|(?:^|\/)ld-linux/.test(maps)) {
      cachedHostLinuxLibc = "glibc";
      return cachedHostLinuxLibc;
    }
  } catch {
    // Fallback to dynamic loader path check when /proc is unavailable
  }
  const loaderArch = arch === "arm64" || arch === "aarch64" ? "aarch64" : "x86_64";
  cachedHostLinuxLibc = existsSync(`/lib/ld-musl-${loaderArch}.so.1`) ? "musl" : "glibc";
  return cachedHostLinuxLibc;
}

function getAgentBrowserNativeSpec(opts: NativeAgentBrowserResolveOptions = {}): {
  packageNames: string[];
  packageBinFile: string;
  localBinNames: string[];
  targetPlatform: NodeJS.Platform;
} | null {
  const targetPlatform = opts.platform ?? process.platform;
  const rawArch = opts.arch ?? process.arch;
  const archKey =
    rawArch === "arm64" || rawArch === "aarch64"
      ? "arm64"
      : rawArch === "x64" || rawArch === "x86_64"
        ? "x64"
        : null;
  if (!archKey) return null;

  if (targetPlatform === "darwin") {
    return {
      packageNames: [`@agent-browser/cli-darwin-${archKey}`],
      packageBinFile: "agent-browser",
      localBinNames: [`agent-browser-darwin-${archKey}`],
      targetPlatform,
    };
  }
  if (targetPlatform === "linux") {
    const libc = opts.libc ?? (process.platform === "linux" ? detectHostLinuxLibc(archKey) : "glibc");
    const primarySuffix = libc === "musl" ? "musl" : "gnu";
    const localPrimary = `agent-browser-linux-${libc === "musl" ? "musl-" : ""}${archKey}`;
    return {
      packageNames: [`@agent-browser/cli-linux-${archKey}-${primarySuffix}`],
      packageBinFile: "agent-browser",
      localBinNames: [localPrimary],
      targetPlatform,
    };
  }
  if (targetPlatform === "win32") {
    return {
      packageNames:
        archKey === "arm64"
          ? ["@agent-browser/cli-win32-arm64-msvc", "@agent-browser/cli-win32-x64-msvc"]
          : ["@agent-browser/cli-win32-x64-msvc"],
      packageBinFile: "agent-browser.exe",
      localBinNames:
        archKey === "arm64"
          ? ["agent-browser-win32-arm64.exe", "agent-browser-win32-x64.exe"]
          : ["agent-browser-win32-x64.exe"],
      targetPlatform,
    };
  }
  return null;
}

function isUsableNativeBinary(candidatePath: string, targetPlatform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidatePath);
    if (!st.isFile() || st.size <= 0) return false;
    if (targetPlatform !== "win32" && process.platform !== "win32") {
      return (st.mode & 0o111) !== 0;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveAgentBrowserPackageRootFromCandidate(
  candidatePath: string,
  targetPlatform: NodeJS.Platform,
): string | null {
  let effective = candidatePath;
  try {
    effective = realpathSync(candidatePath);
  } catch {
    // keep candidatePath
  }

  // Unwrap Windows .cmd / .bat shims pointing to agent-browser/bin/agent-browser.js
  if (/\.(?:cmd|bat)$/i.test(effective)) {
    try {
      const unwrapped = unwrapWindowsCommandShim(effective, {
        platform: targetPlatform === "win32" ? "win32" : process.platform,
      });
      if (unwrapped.argsPrefix[0]) {
        effective = unwrapped.argsPrefix[0];
      } else if (/\.exe$/i.test(unwrapped.command)) {
        return null;
      }
    } catch {
      // ignore shim parse errors
    }
  }

  // Inspect small POSIX shell shims in node_modules/.bin/agent-browser
  if (!/\.(?:js|mjs|cjs)$/i.test(effective)) {
    try {
      const st = statSync(effective);
      if (st.isFile() && st.size > 0 && st.size <= 16_384) {
        const text = readFileSync(effective, "utf-8");
        if (text.startsWith("#!")) {
          const jsRef =
            /(?:\$basedir|dirname\s+"\$0")\/([^\s"'`]+agent-browser\.js)/i.exec(text) ??
            /["']([^"'\r\n]+agent-browser\/bin\/agent-browser\.js)["']/i.exec(text);
          if (jsRef?.[1]) {
            const resolvedJs = resolve(dirname(effective), jsRef[1]);
            if (existsSync(resolvedJs)) {
              effective = resolvedJs;
            }
          } else {
            const siblingPkgJs = resolve(dirname(effective), "..", "agent-browser", "bin", "agent-browser.js");
            if (existsSync(siblingPkgJs)) {
              effective = siblingPkgJs;
            }
          }
        }
      }
    } catch {
      // ignore non-UTF8 binary read errors
    }
  }

  if (/\.(?:js|mjs|cjs)$/i.test(effective)) {
    const binDir = dirname(effective);
    if (basename(binDir) === "bin") {
      return dirname(binDir);
    }
    return binDir;
  }

  return null;
}

/**
 * Given a resolved `agent-browser` launcher path (`.js`, `.cmd`, or `.bin` shim),
 * prefers the platform-native Rust binary from `@agent-browser/cli-<platform>-<arch>*`
 * or `bin/agent-browser-<platform>-<arch>[.exe]` to avoid the ~40–60ms Node launcher hop.
 * Falls back cleanly to `candidatePath` when no native binary is present.
 */
export function resolveNativeAgentBrowserBinary(
  candidatePath: string,
  opts: NativeAgentBrowserResolveOptions = {},
): string {
  const spec = getAgentBrowserNativeSpec(opts);
  if (!spec) return candidatePath;

  const pkgRoot = resolveAgentBrowserPackageRootFromCandidate(candidatePath, spec.targetPlatform);
  if (!pkgRoot) return candidatePath;

  // 1. Prefer sibling platform-native binary inside `<agent-browser>/bin/` (matches agent-browser launcher order)
  for (const binName of spec.localBinNames) {
    const localNative = join(pkgRoot, "bin", binName);
    if (isUsableNativeBinary(localNative, spec.targetPlatform)) {
      return localNative;
    }
  }

  // 2. Check optional dependency package `@agent-browser/cli-<platform>-<arch>*`
  const pkgParentDir = dirname(pkgRoot);
  for (const pkgName of spec.packageNames) {
    const pkgParts = pkgName.split("/");
    const directCandidates = [
      join(pkgParentDir, ...pkgParts, "bin", spec.packageBinFile),
      join(pkgRoot, "node_modules", ...pkgParts, "bin", spec.packageBinFile),
    ];
    for (const candidate of directCandidates) {
      if (isUsableNativeBinary(candidate, spec.targetPlatform)) {
        return candidate;
      }
    }
    const pkgJson = join(pkgRoot, "package.json");
    if (existsSync(pkgJson)) {
      try {
        const req = createRequire(pkgJson);
        const optPkgJson = req.resolve(`${pkgName}/package.json`);
        const optNative = join(dirname(optPkgJson), "bin", spec.packageBinFile);
        if (isUsableNativeBinary(optNative, spec.targetPlatform)) {
          return optNative;
        }
      } catch {
        // optional platform package not installed
      }
    }
  }

  return candidatePath;
}

/**
 * Single source of truth for locating the `agent-browser` CLI across:
 * 1. Caller-supplied `extraDirs`
 * 2. Bundled/managed tool dirs (`packages/node-runtimes/node_modules/.bin`, repo root, `~/.nous/tools/node_modules/.bin`, `~/.nous/bin`, `~/.local/bin`)
 * 3. Direct npm package `bin` resolution via `createRequire(import.meta.url)`
 * 4. System `PATH`
 *
 * Automatically prefers the platform-native Rust binary over the `.js` launcher wrapper
 * when installed alongside `agent-browser` or via `@agent-browser/cli-<platform>-<arch>*`.
 */
export function resolveAgentBrowserBinary(
  extraDirs: string[] = [],
  opts?: NativeAgentBrowserResolveOptions,
): string | null {
  const targetPlatform = opts?.platform ?? process.platform;
  if (extraDirs.length > 0) {
    const fromExtra = findExecutableInDirs("agent-browser", extraDirs, targetPlatform);
    if (fromExtra) return resolveNativeAgentBrowserBinary(fromExtra, opts);
  }
  const fromBundledDirs = findExecutableInDirs(
    "agent-browser",
    resolveBundledToolBinDirs(),
    targetPlatform,
  );
  if (fromBundledDirs) return resolveNativeAgentBrowserBinary(fromBundledDirs, opts);
  const fromPackage = resolveNpmPackageBin("agent-browser", "agent-browser");
  if (fromPackage) return resolveNativeAgentBrowserBinary(fromPackage, opts);
  const fromPath = findExecutableOnPath("agent-browser");
  return fromPath ? resolveNativeAgentBrowserBinary(fromPath, opts) : null;
}

/**
 * Locates an installed Chromium-family browser across PATH and standard OS installation directories
 * (crucial on Windows where Chrome and Edge are not added to PATH by default).
 */
export function findBrowserExecutable(opts: {
  platform?: NodeJS.Platform;
  extraDirs?: string[];
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  lookupOnPath?: (name: string, extraDirs?: string[]) => string | null;
} = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const extraDirs = opts.extraDirs ?? [];
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const lookup = opts.lookupOnPath ?? findExecutableOnPath;

  const pathNames =
    platform === "win32"
      ? ["chrome", "google-chrome", "msedge", "chromium"]
      : ["google-chrome", "chromium", "chromium-browser"];

  for (const name of pathNames) {
    const found = lookup(name, extraDirs);
    if (found) return found;
  }

  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(
      (r): r is string => Boolean(r && r.trim()),
    );
    const relCandidates = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
    ];
    for (const rel of relCandidates) {
      for (const root of roots) {
        const candidate = `${root.replace(/[\\/]+$/, "")}\\${rel}`;
        if (exists(candidate)) return candidate;
      }
    }
  } else if (platform === "darwin") {
    const macCandidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
    for (const candidate of macCandidates) {
      if (exists(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Probes browser automation capabilities (`agent-browser` CLI + Chromium-family browser + version)
 * so NodeAgent and CLI share the exact same diagnostics as `runDoctor()`.
 */
export async function probeBrowserCapabilities(opts: {
  extraBinDirs?: string[];
} = {}): Promise<BrowserCapabilitiesProbe> {
  const extraDirs = opts.extraBinDirs ?? [];
  const searchDirs = resolveBundledToolBinDirs({ extraDirs });
  const abBin = resolveAgentBrowserBinary(extraDirs);
  const chromeBin = findBrowserExecutable({ extraDirs: searchDirs });
  const abVerRaw = abBin ? await probeVersion(abBin) : null;
  return {
    agentBrowser: Boolean(abBin),
    chromiumAvailable: Boolean(chromeBin),
    agentBrowserVersion: extractSemver(abVerRaw),
    agentBrowserPath: abBin,
    chromePath: chromeBin,
  };
}

export async function runDoctor(opts: {
  manifestPath?: string;
  extraBinDirs?: string[];
  desktopCuaHelperPath?: string | null;
} = {}): Promise<DoctorReport> {
  const extraDirs = opts.extraBinDirs ?? [];
  const searchDirs = resolveBundledToolBinDirs({ extraDirs });
  let manifest: Partial<BinaryManifest> = {};

  const resolvedManifest = opts.manifestPath
    ? resolve(opts.manifestPath)
    : resolveDefaultManifestPath();
  if (existsSync(resolvedManifest)) {
    manifest = BinaryManifestSchema.parse(
      JSON.parse(readFileSync(resolvedManifest, "utf-8")),
    );
  }

  const gitBin = findExecutableOnPath("git", searchDirs);
  const npmBin = findExecutableOnPath("npm", searchDirs);
  const pythonBin =
    process.platform !== "win32"
      ? (findExecutableOnPath("python3", searchDirs) ?? findExecutableOnPath("python", searchDirs))
      : null;
  const hcBin = findExecutableOnPath("hc", searchDirs) ?? findExecutableOnPath("herdr-core", searchDirs);
  const abBin = resolveAgentBrowserBinary(extraDirs);
  const desktopCuaBin =
    opts.desktopCuaHelperPath !== undefined
      ? opts.desktopCuaHelperPath
      : resolveDesktopCuaHelperBinary({ extraBinDirs: searchDirs });
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const workspacePiCli = resolve(moduleDir, "..", "..", "provider-pi-acp", "dist", "cli.js");
  const acpSpecs = [
    ["agy-acp", "agy", null, false, null],
    ["codex-acp", "codex-acp", "@agentclientprotocol/codex-acp", false, null],
    ["claude-acp", "claude-agent-acp", "@agentclientprotocol/claude-agent-acp", false, null],
    ["pi-acp", "nous-pi-acp", "@nous/provider-pi-acp", true, "Optional built-in Pi (ACP) provider not installed"],
  ] as const;
  const acpBins = acpSpecs.map(([label, binName, pkgKey, isOptionalPi, missingNote]) => ({
    label,
    pkgKey,
    isOptionalPi,
    missingNote,
    found:
      findExecutableOnPath(binName, searchDirs) ??
      (label === "claude-acp" ? findExecutableOnPath("claude-code-acp", searchDirs) : null) ??
      (pkgKey ? resolveNpmPackageBin(pkgKey, binName) : null) ??
      (isOptionalPi && existsSync(workspacePiCli) ? workspacePiCli : null),
  }));

  // Probe all independent binary versions and stateless Desktop CUA probe in parallel
  const [gitVer, npmVer, pythonVer, hcVer, abVer, desktopCuaCaps, ...acpVers] = await Promise.all([
    gitBin ? probeVersion(gitBin) : Promise.resolve(null),
    npmBin ? probeVersion(npmBin) : Promise.resolve(null),
    pythonBin ? probeVersion(pythonBin) : Promise.resolve(null),
    hcBin ? probeVersion(hcBin) : Promise.resolve(null),
    abBin ? probeVersion(abBin) : Promise.resolve(null),
    probeDesktopCuaCapabilities({
      helperPath: opts.desktopCuaHelperPath,
      extraBinDirs: searchDirs,
    }),
    ...acpBins.map((item) => (item.found ? probeVersion(item.found) : Promise.resolve(null))),
  ]);

  const checks: DoctorCheckItem[] = [];

  // 1. Node.js
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    status: nodeMajor >= 22 ? "ok" : "warn",
    expectedVersion: ">=22.12.0",
    detectedVersion: process.version,
    path: process.execPath,
  });

  // 2. Git
  checks.push({
    name: "git",
    status: gitBin ? "ok" : "missing",
    detectedVersion: gitVer ?? undefined,
    path: gitBin,
  });

  // 2b. npm (required for `nous doctor --sync --install-npm`)
  checks.push({
    name: "npm",
    status: npmBin ? "ok" : "warn",
    detectedVersion: npmVer ?? undefined,
    path: npmBin,
    note: npmBin ? undefined : "npm not found on PATH (required for `nous doctor --sync --install-npm`)",
  });

  // 2c. python3 (Unix real PTY bridge)
  if (process.platform !== "win32") {
    checks.push({
      name: "python3",
      status: pythonBin ? "ok" : "warn",
      detectedVersion: pythonVer ?? undefined,
      path: pythonBin,
      note: pythonBin
        ? undefined
        : "python3 not found on PATH; built-in interactive PTY will fall back to piped shell",
    });
  }

  // 3. herdr-core (hc)
  const hcExpected = manifest.standaloneBinaries?.["herdr-core"]?.version;
  const hcDrift = Boolean(hcBin && hcExpected && hcVer && !versionMatches(hcVer, hcExpected));
  checks.push({
    name: "herdr-core",
    status: hcBin && !hcDrift ? "ok" : "warn",
    expectedVersion: hcExpected,
    detectedVersion: hcVer ?? undefined,
    path: hcBin,
    note: !hcBin
      ? "Run `nous doctor --sync` to install SHA-256 verified herdr-core"
      : hcDrift
        ? `Version drift: detected "${hcVer}", expected "${hcExpected}". Run \`nous doctor --sync\` to align.`
        : undefined,
  });

  // 4. agent-browser
  const abExpected = manifest.npmPackages?.["agent-browser"]?.version;
  const abDrift = Boolean(abBin && abExpected && abVer && !versionMatches(abVer, abExpected));
  checks.push({
    name: "agent-browser",
    status: abBin && !abDrift ? "ok" : "warn",
    expectedVersion: abExpected,
    detectedVersion: abVer ?? undefined,
    path: abBin,
    note: abDrift
      ? `Version drift: detected "${abVer}", expected "${abExpected}". Run \`nous doctor --sync --install-npm\` to align.`
      : undefined,
  });

  // 5. ACP adapters
  const acpProviders: string[] = [];
  acpBins.forEach((item, idx) => {
    if (item.found) acpProviders.push(item.label);
    const expected = item.pkgKey ? manifest.npmPackages?.[item.pkgKey]?.version : undefined;
    const detected = acpVers[idx] ?? undefined;
    const drifted = Boolean(item.found && expected && detected && !versionMatches(detected, expected));
    checks.push({
      name: item.label,
      status: item.found && !drifted ? "ok" : "warn",
      expectedVersion: expected,
      detectedVersion: detected,
      path: item.found,
      note: drifted
        ? `Version drift: detected "${detected}", expected "${expected}".`
        : !item.found && item.missingNote
          ? item.missingNote
          : undefined,
    });
  });

  // 6. OS Sandbox
  const osSandbox = detectOsSandboxKind();
  const linuxSandboxReason =
    process.platform === "linux" && osSandbox === "none" ? probeLinuxBwrapSandbox().reason : undefined;
  checks.push({
    name: "os-sandbox",
    status: osSandbox !== "none" ? "ok" : "warn",
    detectedVersion: osSandbox,
    note:
      osSandbox === "none"
        ? `${linuxSandboxReason ? `${linuxSandboxReason}; ` : ""}OS sandbox inactive; Hub split-authority credential isolation + ACP approval remain enforced`
        : undefined,
  });

  // 7. Chrome / Edge / Chromium
  const chromeBin = findBrowserExecutable({ extraDirs: searchDirs });
  checks.push({
    name: "chrome",
    status: chromeBin ? "ok" : "warn",
    path: chromeBin,
  });

  // 8. Native Desktop CUA helper (optional, stateless probe)
  checks.push({
    name: "desktop-cua",
    status: desktopCuaCaps.available ? "ok" : "warn",
    detectedVersion: desktopCuaCaps.helperVersion ?? desktopCuaCaps.provider,
    path: desktopCuaBin,
    note: desktopCuaCaps.available
      ? undefined
      : process.platform === "linux" && !desktopCuaBin
        ? "Linux Native Desktop CUA helper (`nous-cua-linux`) not installed; install to ~/.nous/tools/nous-cua-linux or build native/nous-cua-linux (optional, disabled by default)"
        : `Native Desktop CUA unavailable (${desktopCuaCaps.unavailableReason ?? "HELPER_UNAVAILABLE"}); optional and disabled by default`,
  });

  const healthy = checks.every((c) => c.status !== "missing");

  return {
    platform: currentPlatform(),
    arch: currentArch(),
    nodeVersion: process.version,
    osSandbox,
    checks,
    capabilities: {
      acpProviders,
      herdrCore: Boolean(hcBin),
      agentBrowser: Boolean(abBin),
      chromiumAvailable: Boolean(chromeBin),
      agentBrowserVersion: extractSemver(abVer),
      hasGraphicalDesktop: hasGraphicalDesktopSession(),
      desktopCua: desktopCuaCaps,
      osSandbox,
      cow: process.platform === "darwin" ? "apfs" : "none",
    },
    healthy,
  };
}

/**
 * Aligns local node binaries and pinned CLI packages against `binary-manifest.json`.
 * Strictly verifies SHA-256 digests BEFORE installing any downloaded standalone binary.
 */
export async function syncManifestDependencies(
  opts: DoctorSyncOptions = {},
): Promise<DoctorSyncReport> {
  const manifestPath = resolve(opts.manifestPath ?? resolveDefaultManifestPath());
  if (!existsSync(manifestPath)) {
    throw new Error(`binary-manifest.json not found at ${manifestPath}`);
  }
  const manifest = BinaryManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf-8")));
  const scope: NodeDoctorSyncScope = opts.scope ?? "all";
  const installNpmPackages = opts.installNpmPackages ?? (scope === "browser");
  const platform = opts.platformOverride ?? currentPlatform();
  const arch = opts.archOverride ?? currentArch();
  const targetKey = resolveManifestTargetKey(platform, arch);
  const dryRun = opts.dryRun ?? false;
  const installBinDir = resolve(opts.installBinDir ?? join(homedir(), ".local", "bin"));
  const npmToolsDir = resolve(opts.npmToolsDir ?? join(homedir(), ".nous", "tools"));
  const extraBinDirs = [installBinDir, join(npmToolsDir, "node_modules", ".bin"), ...(opts.extraBinDirs ?? [])];

  const initialReport = await runDoctor({ manifestPath, extraBinDirs });
  const actions: DoctorSyncAction[] = [];

  // 1. Standalone binaries (e.g. herdr-core) with strict SHA-256 verification
  // Skipped when scope === "browser" (only syncs pinned agent-browser).
  if (scope !== "browser") {
    for (const [binName, spec] of Object.entries(manifest.standaloneBinaries)) {
      const existing = initialReport.checks.find((c) => c.name === binName);
      if (existing?.status === "ok" && versionMatches(existing.detectedVersion, spec.version)) {
        actions.push({
          name: binName,
          kind: "standalone_binary",
          version: spec.version,
          status: "up_to_date",
          installedPath: existing.path ?? undefined,
        });
        continue;
      }

      const target = spec.targets[targetKey];
      if (!target) {
        actions.push({
          name: binName,
          kind: "standalone_binary",
          version: spec.version,
          status: "skipped",
          note: `No manifest target published for ${targetKey}`,
        });
        continue;
      }

      if (dryRun) {
        actions.push({
          name: binName,
          kind: "standalone_binary",
          version: spec.version,
          status: "planned",
          url: target.url,
          expectedSha256: target.sha256,
          note: `Would download, verify SHA-256, and install into ${installBinDir}`,
        });
        continue;
      }

      const safeBinSlug = binName.replace(/[^A-Za-z0-9._-]/g, "_");
      const scratch = mkdtempSync(join(tmpdir(), `nous-sync-${safeBinSlug}-`));
      try {
        const res = await fetch(target.url, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} downloading ${target.url}`);
        }
        const bytes = Buffer.from(await res.arrayBuffer());
        const actualSha256 = computeSha256(bytes);
        if (actualSha256.toLowerCase() !== target.sha256.toLowerCase()) {
          throw new Error(
            `SHA-256 mismatch for ${binName}@${spec.version} (${targetKey}): expected ${target.sha256}, got ${actualSha256}`,
          );
        }

        const fileName = basename(new URL(target.url).pathname) || `${binName}.bin`;
        const downloadPath = join(scratch, fileName);
        writeFileSync(downloadPath, bytes);
        mkdirSync(installBinDir, { recursive: true });

        const installedPaths: string[] = [];
        if (fileName.endsWith(".tar.gz") || fileName.endsWith(".tgz")) {
          const extractDir = join(scratch, "extract");
          mkdirSync(extractDir, { recursive: true });
          await execFileAsync("tar", ["-xzf", downloadPath, "-C", extractDir], {
            timeout: 30_000,
            shell: false,
            windowsHide: true,
            env: sanitizeSubprocessEnv(process.env),
          });
          for (const f of findExtractedFiles(extractDir).filter(isInstallableArchiveBinary)) {
            const dest = join(installBinDir, basename(f));
            copyFileSync(f, dest);
            if (process.platform !== "win32") chmodSync(dest, 0o755);
            installedPaths.push(dest);
          }
        } else if (fileName.endsWith(".zip")) {
          const extractDir = join(scratch, "extract");
          mkdirSync(extractDir, { recursive: true });
          if (process.platform === "win32") {
            await execFileAsync(
              "powershell",
              [
                "-NoProfile",
                "-Command",
                `Expand-Archive -Path '${downloadPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
              ],
              {
                timeout: 30_000,
                shell: false,
                windowsHide: true,
                env: sanitizeSubprocessEnv(process.env),
              },
            );
          } else {
            await execFileAsync("unzip", ["-o", downloadPath, "-d", extractDir], {
              timeout: 30_000,
              shell: false,
              windowsHide: true,
              env: sanitizeSubprocessEnv(process.env),
            });
          }
          for (const f of findExtractedFiles(extractDir).filter(isInstallableArchiveBinary)) {
            const dest = join(installBinDir, basename(f));
            copyFileSync(f, dest);
            if (process.platform !== "win32") chmodSync(dest, 0o755);
            installedPaths.push(dest);
          }
        } else {
          const dest = join(installBinDir, fileName);
          copyFileSync(downloadPath, dest);
          if (process.platform !== "win32") chmodSync(dest, 0o755);
          installedPaths.push(dest);
        }

        actions.push({
          name: binName,
          kind: "standalone_binary",
          version: spec.version,
          status: "installed",
          url: target.url,
          expectedSha256: target.sha256,
          actualSha256,
          installedPath: installedPaths[0] ?? installBinDir,
        });
      } catch (err) {
        actions.push({
          name: binName,
          kind: "standalone_binary",
          version: spec.version,
          status: "failed",
          url: target.url,
          expectedSha256: target.sha256,
          note: err instanceof Error ? err.message : String(err),
        });
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }

  // 2. Pinned CLI npm packages (agent-browser, codex-acp, claude-agent-acp, sandbox-runtime)
  const allNpmCliMap: Array<{ pkg: string; checkName: string }> = [
    { pkg: "agent-browser", checkName: "agent-browser" },
    { pkg: "@agentclientprotocol/codex-acp", checkName: "codex-acp" },
    { pkg: "@agentclientprotocol/claude-agent-acp", checkName: "claude-acp" },
    { pkg: "@anthropic-ai/sandbox-runtime", checkName: "os-sandbox" },
  ];
  const npmCliMap =
    scope === "browser"
      ? allNpmCliMap.filter((item) => item.pkg === "agent-browser")
      : allNpmCliMap;

  for (const item of npmCliMap) {
    const pkgSpec = manifest.npmPackages[item.pkg];
    if (!pkgSpec) continue;
    const existing = initialReport.checks.find((c) => c.name === item.checkName);
    const installedPkg = readInstalledNpmPackageVersion(item.pkg, {
      npmToolsDir,
      extraBinDirs,
    });
    const isUpToDateByCheck =
      existing?.status === "ok" && versionMatches(existing.detectedVersion, pkgSpec.version);
    const isUpToDateByPkgJson =
      installedPkg !== null && versionMatches(installedPkg.version, pkgSpec.version);
    if (isUpToDateByCheck || isUpToDateByPkgJson) {
      actions.push({
        name: item.pkg,
        kind: "npm_package",
        version: pkgSpec.version,
        status: "up_to_date",
        installedPath: existing?.path ?? installedPkg?.path ?? undefined,
      });
      continue;
    }

    const pinnedSpec = `${item.pkg}@${pkgSpec.version}`;
    const displayToolsDir = /\s/.test(npmToolsDir) ? `"${npmToolsDir}"` : npmToolsDir;
    const installCmd = `npm install --prefix ${displayToolsDir} --save ${pinnedSpec}`;

    if (dryRun || !installNpmPackages) {
      actions.push({
        name: item.pkg,
        kind: "npm_package",
        version: pkgSpec.version,
        status: dryRun ? "planned" : "skipped",
        command: installCmd,
        note: dryRun
          ? `Would install pinned ${pinnedSpec}`
          : "Pass installNpmPackages=true (or --install-npm) to install pinned CLI npm packages",
      });
      continue;
    }

    try {
      ensureManagedNpmToolsManifest(npmToolsDir, { manifestPath });
      const npmBin = findExecutableOnPath("npm", extraBinDirs);
      if (!npmBin) throw new Error("npm binary not found on PATH");
      const unwrappedNpm = unwrapWindowsCommandShim(npmBin, { rejectUnwrappedBatch: true });
      await execFileAsync(
        unwrappedNpm.command,
        [...unwrappedNpm.argsPrefix, "install", "--prefix", npmToolsDir, "--save", pinnedSpec],
        {
          timeout: 120_000,
          shell: false,
          windowsHide: true,
          env: sanitizeSubprocessEnv(process.env, unwrappedNpm.extraEnv),
        },
      );
      actions.push({
        name: item.pkg,
        kind: "npm_package",
        version: pkgSpec.version,
        status: "installed",
        command: installCmd,
        installedPath: join(npmToolsDir, "node_modules", ".bin"),
      });
    } catch (err) {
      actions.push({
        name: item.pkg,
        kind: "npm_package",
        version: pkgSpec.version,
        status: "failed",
        command: installCmd,
        note: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const finalReport =
    dryRun || actions.every((a) => a.status !== "installed")
      ? initialReport
      : await runDoctor({ manifestPath, extraBinDirs });
  const allSynced = actions.every((a) => a.status !== "failed");

  return {
    scope,
    platform,
    arch,
    targetKey,
    dryRun,
    actions,
    allSynced,
    doctor: finalReport,
  };
}

