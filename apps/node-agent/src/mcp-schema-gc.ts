import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/**
 * Strict pattern matching ONLY session-scoped Nous Hub MCP schema directories
 * materialized by ACP providers (`nous-hub_<8+ lowercase hex>`).
 * Never matches legacy `nous-hub`, third-party MCP servers, or non-hex names.
 */
export const STALE_MCP_SCHEMA_DIR_RE = /^nous-hub_[0-9a-f]{8,}$/;

/** Default TTL (24h) before an inactive session-scoped MCP schema directory is eligible for GC. */
export const DEFAULT_MCP_SCHEMA_GC_TTL_MS = 24 * 60 * 60 * 1000;

/** Default periodic GC interval (1h) on NodeAgent. */
export const DEFAULT_MCP_SCHEMA_GC_INTERVAL_MS = 60 * 60 * 1000;

export interface ProviderArgsLike {
  args?: readonly string[];
}

export interface PruneStaleMcpSchemaDirsOptions {
  mcpDirs: readonly string[];
  activeServerNames?: ReadonlySet<string> | readonly string[];
  ttlMs?: number;
  nowMs?: number;
  logger?: (message: string) => void;
}

export interface PruneStaleMcpSchemaDirsResult {
  scannedMcpDirs: number;
  pruned: string[];
  skippedActive: string[];
  skippedFresh: string[];
  skippedUnsafe: string[];
  errors: Array<{ path: string; error: string }>;
}

function readCliFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? "";
    if (token === flag && i + 1 < args.length) {
      const next = (args[i + 1] ?? "").trim();
      if (next) return next;
    } else if (token.startsWith(`${flag}=`)) {
      const val = token.slice(flag.length + 1).trim();
      if (val) return val;
    }
  }
  return undefined;
}

function normalizePathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

/**
 * Derives deduplicated `<geminiDir>/<appDataDir>/mcp` directories from configured ACP
 * provider launch arguments (`--gemini-dir` and `--app-data-dir`).
 * Requires both flags to be explicitly present so host-user default directories are never touched.
 */
export function deriveProviderMcpSchemaDirs(providers: Iterable<ProviderArgsLike>): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();

  for (const provider of providers) {
    const args = provider.args;
    if (!Array.isArray(args) || args.length === 0) continue;
    const geminiDirRaw = readCliFlagValue(args, "--gemini-dir");
    const appDataDirRaw = readCliFlagValue(args, "--app-data-dir");
    if (!geminiDirRaw || !appDataDirRaw) continue;

    const geminiDir = resolve(geminiDirRaw);
    const appDataRoot = isAbsolute(appDataDirRaw)
      ? resolve(appDataDirRaw)
      : resolve(geminiDir, appDataDirRaw);
    const mcpDir = resolve(appDataRoot, "mcp");
    const key = normalizePathKey(mcpDir);
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(mcpDir);
    }
  }

  return dirs;
}

function isDirectChildContained(realParentDir: string, realChildPath: string): boolean {
  const rel = relative(realParentDir, realChildPath);
  if (
    !rel ||
    rel === "." ||
    rel.startsWith("..") ||
    isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\")
  ) {
    return false;
  }
  const reconstructed = resolve(realParentDir, rel);
  return normalizePathKey(reconstructed) === normalizePathKey(realChildPath);
}

/**
 * Best-effort, fail-safe garbage collector for stale session-scoped `nous-hub_<hex>` MCP
 * schema directories under `<geminiDir>/<appDataDir>/mcp/`.
 *
 * Safety invariants:
 * - Strictly matches `/^nous-hub_[0-9a-f]{8,}$/` (never touches `nous-hub` or third-party dirs).
 * - Never follows symlinks (neither the `mcp/` root nor individual entries) and verifies
 *   realpath direct-child containment before deletion.
 * - Never removes entries matching any currently active session's MCP server name.
 * - Never removes entries newer than or equal to `ttlMs` (default 24h).
 * - Never throws on filesystem errors; collects errors for observability and continues.
 */
export function pruneStaleMcpSchemaDirs(
  opts: PruneStaleMcpSchemaDirsOptions,
): PruneStaleMcpSchemaDirsResult {
  const result: PruneStaleMcpSchemaDirsResult = {
    scannedMcpDirs: 0,
    pruned: [],
    skippedActive: [],
    skippedFresh: [],
    skippedUnsafe: [],
    errors: [],
  };

  const ttlMs =
    typeof opts.ttlMs === "number" && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0
      ? opts.ttlMs
      : DEFAULT_MCP_SCHEMA_GC_TTL_MS;
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const activeSet =
    opts.activeServerNames instanceof Set
      ? opts.activeServerNames
      : new Set(opts.activeServerNames ?? []);

  const seenRealRoots = new Set<string>();

  for (const rawMcpDir of opts.mcpDirs) {
    if (!rawMcpDir || !rawMcpDir.trim()) continue;
    let rootStat;
    try {
      rootStat = lstatSync(rawMcpDir);
    } catch {
      // Missing or inaccessible mcp dir is normal on fresh profiles — skip silently.
      continue;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      result.skippedUnsafe.push(rawMcpDir);
      continue;
    }

    let realMcpDir: string;
    try {
      realMcpDir = realpathSync(rawMcpDir);
    } catch (err) {
      result.errors.push({
        path: rawMcpDir,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const rootKey = normalizePathKey(realMcpDir);
    if (seenRealRoots.has(rootKey)) continue;
    seenRealRoots.add(rootKey);

    let entries: string[];
    try {
      entries = readdirSync(realMcpDir);
    } catch (err) {
      result.errors.push({
        path: realMcpDir,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    result.scannedMcpDirs += 1;

    for (const entryName of entries) {
      if (!STALE_MCP_SCHEMA_DIR_RE.test(entryName)) {
        continue;
      }

      const entryPath = join(realMcpDir, entryName);
      if (activeSet.has(entryName)) {
        result.skippedActive.push(entryPath);
        continue;
      }

      let entryStat;
      try {
        entryStat = lstatSync(entryPath);
      } catch (err) {
        result.errors.push({
          path: entryPath,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (entryStat.isSymbolicLink()) {
        result.skippedUnsafe.push(entryPath);
        continue;
      }
      if (!entryStat.isDirectory()) {
        continue;
      }

      let realEntry: string;
      try {
        realEntry = realpathSync(entryPath);
      } catch (err) {
        result.errors.push({
          path: entryPath,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (!isDirectChildContained(realMcpDir, realEntry)) {
        result.skippedUnsafe.push(entryPath);
        continue;
      }

      const ageMs = nowMs - entryStat.mtimeMs;
      if (ageMs <= ttlMs) {
        result.skippedFresh.push(entryPath);
        continue;
      }

      try {
        rmSync(realEntry, { recursive: true, force: true });
        result.pruned.push(realEntry);
      } catch (err) {
        result.errors.push({
          path: realEntry,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (result.pruned.length > 0) {
    const log = opts.logger ?? ((msg: string) => console.info(msg));
    try {
      log(
        `[nous node] mcp-schema-gc pruned ${result.pruned.length} stale dir(s) across ${result.scannedMcpDirs} mcp dir(s)`,
      );
    } catch {
      // Never let logging disrupt GC or caller
    }
  }

  return result;
}
