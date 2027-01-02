import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { GuardrailError, type PendingApprovalSummary } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import { hostExec } from "@nous/node-runtimes";
import {
  canonicalizePluginPermissionsPayload,
  HostExecParamsSchema,
  PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES,
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_MIN_BACKGROUND_REFRESH_SEC,
  PluginIdSchema,
  PluginManifestSchema,
  PluginSummaryBadgeSchema,
  validatePluginRelativePath,
  type ApprovalDecision,
  type PluginAction,
  type PluginActionInvokeRequest,
  type PluginActionInvokeResponse,
  type PluginApproveRequest,
  type PluginCollectorAction,
  type PluginCollectorDataSource,
  type PluginCommandAction,
  type PluginCommandDataSource,
  type PluginDataSource,
  type PluginExecTarget,
  type PluginHttpAuth,
  type PluginHttpJsonAction,
  type PluginHttpJsonDataSource,
  type PluginKvResponse,
  type PluginListResponse,
  type PluginManifest,
  type PluginNousQueryDataSource,
  type PluginReloadResponse,
  type PluginSnapshotRecord,
  type PluginSnapshotResponse,
  type PluginSourceTestResponse,
  type PluginStatePatchRequest,
  type PluginStateRecord,
  type PluginStatus,
  type PluginSummaryBadge,
  type PluginSummaryItem,
  type PluginSurfaceBundleResponse,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { buildInboxPayload } from "../routes/health-bootstrap.js";
import {
  assertSafeOutboundUrlWithDns,
  type OutboundDnsLookup,
} from "../utils/outbound-url.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";
import {
  buildDefaultAllowedTokenDirs,
  canonicalizePathPreservingMissingTail,
  isForbiddenSystemOrSensitivePath,
  isUnderCanonicalDir,
} from "./cli-quota-service.js";

export const DEFAULT_PLUGIN_SCHEDULER_TICK_MS = 10_000;
export const DEFAULT_PLUGIN_WATCHER_DEBOUNCE_MS = 300;
export const DEFAULT_PLUGIN_STALE_TTL_SEC = 60;
export const PLUGIN_FAILURE_BACKOFF_BASE_MS = 30_000;
export const PLUGIN_FAILURE_BACKOFF_MAX_MS = 30 * 60_000; // 30 minutes
export const PLUGIN_MAX_SURFACE_HTML_BYTES = 2 * 1024 * 1024; // 2 MiB
export const PLUGIN_MAX_COLLECTOR_SCRIPT_BYTES = 256 * 1024; // 256 KiB

const FORBIDDEN_PLUGIN_ENV_KEYS = new Set([
  "NOUS_API_TOKEN",
  "NOUS_HMAC_SECRET",
  "NOUS_NODE_ENROLL_TOKEN",
  "NOUS_WEBHOOK_SECRET",
  "FEISHU_APP_SECRET",
  "FEISHU_APP_ID",
  "TELEGRAM_BOT_TOKEN",
]);

const SENSITIVE_SUBPROCESS_ENV_KEYS = [
  "NOUS_API_TOKEN",
  "NOUS_HMAC_SECRET",
  "NOUS_NODE_ENROLL_TOKEN",
  "NOUS_WEBHOOK_SECRET",
  "FEISHU_APP_SECRET",
  "FEISHU_APP_ID",
  "TELEGRAM_BOT_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
] as const;

export interface PluginServiceOptions {
  pluginsDir: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: OutboundDnsLookup | null;
  now?: () => number;
  schedulerTickMs?: number;
  enableWatcher?: boolean;
  watcherDebounceMs?: number;
  credentials?: Record<string, string>;
  allowedTokenDirs?: string[];
  hubInternalPaths?: string[];
}

export interface DiscoveredValidPlugin {
  valid: true;
  id: string;
  pluginDir: string;
  realPluginDir: string;
  manifest: PluginManifest;
  permissionsHash: string;
  manifestSha256: string;
}

export interface DiscoveredInvalidPlugin {
  valid: false;
  id: string;
  pluginDir: string;
  error: string;
}

export type DiscoveredPlugin = DiscoveredValidPlugin | DiscoveredInvalidPlugin;

export function computePluginPermissionsHash(manifest: PluginManifest): string {
  const canonical = canonicalizePluginPermissionsPayload(manifest);
  return createHash("sha256").update(canonical, "utf-8").digest("hex");
}

/**
 * Strips attacker-controlled `<meta http-equiv="content-security-policy">` and `<base>` tags
 * from plugin surface HTML before serving it to zero-network sandboxed iframe hosts.
 */
export function sanitizePluginSurfaceHtml(rawHtml: string): string {
  let cleaned = rawHtml;
  // Remove any <meta ... http-equiv="content-security-policy" ...> (quoted or unquoted, case-insensitive, multiline)
  cleaned = cleaned.replace(
    /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"[^"]*content-security-policy[^"]*"|'[^']*content-security-policy[^']*'|[^\s>]*content-security-policy[^\s>]*)[^>]*>/gi,
    "",
  );
  // Remove any <base ...> tags (and stray </base> tags)
  cleaned = cleaned.replace(/<\/?base\b[^>]*>/gi, "");
  return cleaned;
}

function resolveCanonicalWatchDir(dir: string): string {
  try {
    return typeof realpathSync.native === "function"
      ? realpathSync.native(dir)
      : realpathSync(dir);
  } catch {
    return dir;
  }
}

function isPathStrictlyInsideDir(candidateRealPath: string, rootRealDir: string): boolean {
  const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const cmpCand = isCaseInsensitive ? candidateRealPath.toLowerCase() : candidateRealPath;
  const cmpRoot = isCaseInsensitive ? rootRealDir.toLowerCase() : rootRealDir;
  const rel = relative(cmpRoot, cmpCand);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Resolves a plugin-relative POSIX path strictly inside `realPluginDir`, verifying the file
 * exists, is a regular file, and does not escape via path traversal or symlinks.
 */
export function resolvePluginFileSafely(
  realPluginDir: string,
  relPath: string,
  label: string,
): { ok: true; realPath: string; normalizedRelPath: string } | { ok: false; error: string } {
  const check = validatePluginRelativePath(relPath);
  if (!check.ok) {
    return { ok: false, error: `Invalid ${label} "${relPath}": ${check.error}` };
  }
  const absPath = resolve(realPluginDir, ...check.normalized.split("/"));
  if (!existsSync(absPath)) {
    return { ok: false, error: `Missing ${label} file "${check.normalized}"` };
  }
  let realFilePath: string;
  try {
    realFilePath = realpathSync(absPath);
  } catch (err) {
    return {
      ok: false,
      error: `Unable to resolve ${label} "${check.normalized}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isPathStrictlyInsideDir(realFilePath, realPluginDir)) {
    return {
      ok: false,
      error: `${label} "${check.normalized}" escapes plugin root via symlink or path traversal`,
    };
  }
  let st;
  try {
    st = statSync(realFilePath);
  } catch (err) {
    return {
      ok: false,
      error: `Unable to stat ${label} "${check.normalized}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!st.isFile()) {
    return { ok: false, error: `${label} "${check.normalized}" must be a regular file` };
  }
  return { ok: true, realPath: realFilePath, normalizedRelPath: check.normalized };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseHtmlTagAttributes(rawAttrs: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawAttrs)) !== null) {
    const name = (match[1] ?? "").toLowerCase();
    if (!name) continue;
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(name, val);
  }
  return attrs;
}

/**
 * Normalizes a local relative asset reference (`href`/`src`) authored inside a plugin HTML entry
 * (e.g. `./styles.css`, `assets/app.js`) relative to the entry file's directory inside the plugin.
 * Strictly rejects external URLs (`http:`, `https:`, `//`, any scheme), absolute paths (`/`/`~`),
 * backslashes, and `..` traversal segments BEFORE resolution.
 */
export function resolveLocalSurfaceAssetRelPath(
  rawRef: string,
  entryRelPath: string,
  label: string,
): { ok: true; combinedRelPath: string } | { ok: false; error: string } {
  const trimmed = rawRef.trim();
  if (!trimmed) {
    return { ok: false, error: `Invalid ${label}: asset reference must not be empty` };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: `Invalid ${label} "${trimmed}": contains control characters` };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, error: `Invalid ${label} "${trimmed}": backslashes are not allowed` };
  }
  if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return {
      ok: false,
      error: `Disallowed external or scheme URL in ${label} "${trimmed}"; plugins must be zero-network and use local relative files only`,
    };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) {
    return {
      ok: false,
      error: `Invalid ${label} "${trimmed}": absolute paths are not allowed`,
    };
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return {
      ok: false,
      error: `Invalid ${label} "${trimmed}": query strings and fragments are not supported on local assets`,
    };
  }

  const rawSegments = trimmed.split("/");
  if (rawSegments.some((seg) => seg === "..")) {
    return {
      ok: false,
      error: `Invalid ${label} "${trimmed}": path traversal segment ".." is not allowed`,
    };
  }

  // Strip leading "./" prefixes (e.g. "./styles.css" -> "styles.css")
  let stripped = trimmed;
  while (stripped.startsWith("./")) {
    stripped = stripped.slice(2);
  }
  const relCheck = validatePluginRelativePath(stripped);
  if (!relCheck.ok) {
    return { ok: false, error: `Invalid ${label} "${trimmed}": ${relCheck.error}` };
  }

  const entryDir = posix.dirname(entryRelPath);
  const combinedRelPath =
    entryDir && entryDir !== "." ? `${entryDir}/${relCheck.normalized}` : relCheck.normalized;
  return { ok: true, combinedRelPath };
}

export type AssemblePluginSurfaceHtmlResult =
  | {
      ok: true;
      assembledHtml: string;
      normalizedEntryRelPath: string;
      assetRealPaths: string[];
      assetRelPaths: string[];
    }
  | {
      ok: false;
      code: "PLUGIN_INVALID_SURFACE" | "PLUGIN_SURFACE_TOO_LARGE";
      error: string;
    };

/**
 * Loads a plugin surface entry HTML and optionally inlines validated local relative
 * `<link rel="stylesheet" href="...">` CSS files and `<script src="..."></script>` JS files.
 * - Rejects external URLs (`http:`/`https:`/`//`), absolute paths, `..`, and symlinks escaping `realPluginDir`.
 * - Escapes `</style` and `</script` safely inside inlined blocks.
 * - Enforces `PLUGIN_MAX_SURFACE_HTML_BYTES` across the full assembled output BEFORE sanitization.
 */
export function assemblePluginSurfaceHtml(
  realPluginDir: string,
  entryRelPath: string,
  label: string,
  maxBytes: number = PLUGIN_MAX_SURFACE_HTML_BYTES,
): AssemblePluginSurfaceHtmlResult {
  const resolvedEntry = resolvePluginFileSafely(realPluginDir, entryRelPath, label);
  if (!resolvedEntry.ok) {
    return { ok: false, code: "PLUGIN_INVALID_SURFACE", error: resolvedEntry.error };
  }

  let entryStat;
  try {
    entryStat = statSync(resolvedEntry.realPath);
  } catch (err) {
    return {
      ok: false,
      code: "PLUGIN_INVALID_SURFACE",
      error: `Unable to stat ${label}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (entryStat.size > maxBytes) {
    return {
      ok: false,
      code: "PLUGIN_SURFACE_TOO_LARGE",
      error: `Surface HTML "${entryRelPath}" exceeds ${maxBytes} bytes`,
    };
  }

  let rawHtml: string;
  try {
    rawHtml = readFileSync(resolvedEntry.realPath, "utf-8");
  } catch (err) {
    return {
      ok: false,
      code: "PLUGIN_INVALID_SURFACE",
      error: `Unable to read ${label}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const assetRealPaths: string[] = [];
  const assetRelPaths: string[] = [];
  const seenAssets = new Set<string>();
  let totalAssetBytesRead = Buffer.byteLength(rawHtml, "utf-8");
  if (totalAssetBytesRead > maxBytes) {
    return {
      ok: false,
      code: "PLUGIN_SURFACE_TOO_LARGE",
      error: `Surface HTML "${entryRelPath}" exceeds ${maxBytes} bytes`,
    };
  }

  // Single-pass tokenizer: preserves HTML comments and inline <script> bodies verbatim
  // so string literals inside inline JS never trigger false asset rewrites.
  const tokenRe =
    /(<!--[\s\S]*?-->)|(<script\b([^>]*)>([\s\S]*?)<\/script\s*>)|(<link\b([^>]*?)\/?>)/gi;

  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(rawHtml)) !== null) {
    out += rawHtml.slice(lastIndex, match.index);
    lastIndex = tokenRe.lastIndex;

    const commentMatch = match[1];
    const scriptFull = match[2];
    const scriptAttrsRaw = match[3];
    const linkFull = match[5];
    const linkAttrsRaw = match[6];

    if (commentMatch !== undefined) {
      out += commentMatch;
      continue;
    }

    if (scriptFull !== undefined) {
      const attrs = parseHtmlTagAttributes(scriptAttrsRaw ?? "");
      if (!attrs.has("src")) {
        out += scriptFull;
        continue;
      }
      const rawSrc = attrs.get("src") ?? "";
      const refCheck = resolveLocalSurfaceAssetRelPath(
        rawSrc,
        resolvedEntry.normalizedRelPath,
        `${label} <script src>`,
      );
      if (!refCheck.ok) {
        return { ok: false, code: "PLUGIN_INVALID_SURFACE", error: refCheck.error };
      }
      const resolvedAsset = resolvePluginFileSafely(
        realPluginDir,
        refCheck.combinedRelPath,
        `${label} script asset`,
      );
      if (!resolvedAsset.ok) {
        return { ok: false, code: "PLUGIN_INVALID_SURFACE", error: resolvedAsset.error };
      }
      const assetStat = statSync(resolvedAsset.realPath);
      if (assetStat.size > maxBytes || totalAssetBytesRead + assetStat.size > maxBytes) {
        return {
          ok: false,
          code: "PLUGIN_SURFACE_TOO_LARGE",
          error: `Assembled surface "${entryRelPath}" exceeds ${maxBytes} bytes after inlining "${resolvedAsset.normalizedRelPath}"`,
        };
      }
      const rawJs = readFileSync(resolvedAsset.realPath, "utf-8");
      totalAssetBytesRead += Buffer.byteLength(rawJs, "utf-8");
      if (totalAssetBytesRead > maxBytes) {
        return {
          ok: false,
          code: "PLUGIN_SURFACE_TOO_LARGE",
          error: `Assembled surface "${entryRelPath}" exceeds ${maxBytes} bytes after inlining "${resolvedAsset.normalizedRelPath}"`,
        };
      }
      if (!seenAssets.has(resolvedAsset.realPath)) {
        seenAssets.add(resolvedAsset.realPath);
        assetRealPaths.push(resolvedAsset.realPath);
        assetRelPaths.push(resolvedAsset.normalizedRelPath);
      }
      const safeJs = rawJs.replace(/<\/script/gi, "<\\/script");
      const rawType = (attrs.get("type") ?? "").trim();
      const typeAttr =
        rawType && /^[a-zA-Z0-9/+._-]+$/.test(rawType)
          ? ` type="${escapeHtmlAttr(rawType)}"`
          : "";
      out += `<script${typeAttr} data-plugin-asset="${escapeHtmlAttr(resolvedAsset.normalizedRelPath)}">\n${safeJs}\n</script>`;
      continue;
    }

    if (linkFull !== undefined) {
      const attrs = parseHtmlTagAttributes(linkAttrsRaw ?? "");
      const relTokens = (attrs.get("rel") ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (!relTokens.includes("stylesheet") || !attrs.has("href")) {
        out += linkFull;
        continue;
      }
      const rawHref = attrs.get("href") ?? "";
      const refCheck = resolveLocalSurfaceAssetRelPath(
        rawHref,
        resolvedEntry.normalizedRelPath,
        `${label} <link rel="stylesheet" href>`,
      );
      if (!refCheck.ok) {
        return { ok: false, code: "PLUGIN_INVALID_SURFACE", error: refCheck.error };
      }
      const resolvedAsset = resolvePluginFileSafely(
        realPluginDir,
        refCheck.combinedRelPath,
        `${label} stylesheet asset`,
      );
      if (!resolvedAsset.ok) {
        return { ok: false, code: "PLUGIN_INVALID_SURFACE", error: resolvedAsset.error };
      }
      const assetStat = statSync(resolvedAsset.realPath);
      if (assetStat.size > maxBytes || totalAssetBytesRead + assetStat.size > maxBytes) {
        return {
          ok: false,
          code: "PLUGIN_SURFACE_TOO_LARGE",
          error: `Assembled surface "${entryRelPath}" exceeds ${maxBytes} bytes after inlining "${resolvedAsset.normalizedRelPath}"`,
        };
      }
      const rawCss = readFileSync(resolvedAsset.realPath, "utf-8");
      totalAssetBytesRead += Buffer.byteLength(rawCss, "utf-8");
      if (totalAssetBytesRead > maxBytes) {
        return {
          ok: false,
          code: "PLUGIN_SURFACE_TOO_LARGE",
          error: `Assembled surface "${entryRelPath}" exceeds ${maxBytes} bytes after inlining "${resolvedAsset.normalizedRelPath}"`,
        };
      }
      if (!seenAssets.has(resolvedAsset.realPath)) {
        seenAssets.add(resolvedAsset.realPath);
        assetRealPaths.push(resolvedAsset.realPath);
        assetRelPaths.push(resolvedAsset.normalizedRelPath);
      }
      const safeCss = rawCss.replace(/<\/style/gi, "<\\/style");
      out += `<style data-plugin-asset="${escapeHtmlAttr(resolvedAsset.normalizedRelPath)}">\n${safeCss}\n</style>`;
      continue;
    }
  }

  out += rawHtml.slice(lastIndex);

  if (Buffer.byteLength(out, "utf-8") > maxBytes) {
    return {
      ok: false,
      code: "PLUGIN_SURFACE_TOO_LARGE",
      error: `Assembled surface "${entryRelPath}" exceeds ${maxBytes} bytes`,
    };
  }

  return {
    ok: true,
    assembledHtml: out,
    normalizedEntryRelPath: resolvedEntry.normalizedRelPath,
    assetRealPaths,
    assetRelPaths,
  };
}

/**
 * Validates a single plugin directory containing `nous-plugin.json` and all referenced
 * surface entry HTML and collector script paths. Never throws.
 */
export function validatePluginDirectory(
  pluginDir: string,
  opts?: { expectedId?: string; pluginsRootRealDir?: string },
): DiscoveredPlugin {
  const fallbackId = opts?.expectedId ?? basename(pluginDir);
  try {
    if (!existsSync(pluginDir)) {
      return {
        valid: false,
        id: fallbackId,
        pluginDir,
        error: `Plugin directory does not exist: ${pluginDir}`,
      };
    }
    const realPluginDir = realpathSync(pluginDir);
    if (!statSync(realPluginDir).isDirectory()) {
      return {
        valid: false,
        id: fallbackId,
        pluginDir,
        error: "Plugin path is not a directory",
      };
    }
    if (opts?.pluginsRootRealDir) {
      if (!isPathStrictlyInsideDir(realPluginDir, opts.pluginsRootRealDir)) {
        return {
          valid: false,
          id: fallbackId,
          pluginDir,
          error: "Plugin directory escapes plugins root via symlink",
        };
      }
    }

    const manifestPath = join(realPluginDir, PLUGIN_MANIFEST_FILENAME);
    if (!existsSync(manifestPath)) {
      return {
        valid: false,
        id: fallbackId,
        pluginDir,
        error: `Missing ${PLUGIN_MANIFEST_FILENAME}`,
      };
    }
    const realManifestPath = realpathSync(manifestPath);
    if (!isPathStrictlyInsideDir(realManifestPath, realPluginDir)) {
      return {
        valid: false,
        id: fallbackId,
        pluginDir,
        error: `${PLUGIN_MANIFEST_FILENAME} escapes plugin root via symlink`,
      };
    }

    const rawText = readFileSync(realManifestPath, "utf-8");
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch (err) {
      return {
        valid: false,
        id: fallbackId,
        pluginDir,
        error: `Invalid JSON in ${PLUGIN_MANIFEST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const parsed = PluginManifestSchema.safeParse(rawJson);
    if (!parsed.success) {
      const msg = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`)
        .join("; ");
      return {
        valid: false,
        id: fallbackId,
        pluginDir,
        error: `Manifest validation failed: ${msg}`,
      };
    }

    const manifest = parsed.data;
    if (opts?.expectedId && manifest.id !== opts.expectedId) {
      return {
        valid: false,
        id: opts.expectedId,
        pluginDir,
        error: `Manifest id "${manifest.id}" must match directory name "${opts.expectedId}"`,
      };
    }

    for (const surface of manifest.surfaces) {
      const assembled = assemblePluginSurfaceHtml(
        realPluginDir,
        surface.entry,
        `surface "${surface.id}" entry`,
      );
      if (!assembled.ok) {
        return {
          valid: false,
          id: manifest.id,
          pluginDir,
          error: assembled.error,
        };
      }
    }

    for (const ds of manifest.dataSources) {
      if (ds.kind === "collector") {
        const resolved = resolvePluginFileSafely(
          realPluginDir,
          ds.script,
          `collector dataSource "${ds.id}" script`,
        );
        if (!resolved.ok) {
          return {
            valid: false,
            id: manifest.id,
            pluginDir,
            error: resolved.error,
          };
        }
      }
    }

    for (const act of manifest.actions ?? []) {
      if (act.kind === "collector") {
        const resolved = resolvePluginFileSafely(
          realPluginDir,
          act.script,
          `collector action "${act.id}" script`,
        );
        if (!resolved.ok) {
          return {
            valid: false,
            id: manifest.id,
            pluginDir,
            error: resolved.error,
          };
        }
      }
    }

    const permissionsHash = computePluginPermissionsHash(manifest);
    const manifestSha256 = createHash("sha256").update(rawText, "utf-8").digest("hex");
    return {
      valid: true,
      id: manifest.id,
      pluginDir,
      realPluginDir,
      manifest,
      permissionsHash,
      manifestSha256,
    };
  } catch (err) {
    return {
      valid: false,
      id: fallbackId,
      pluginDir,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function normalizeHostForAllowlist(host: string): string {
  return host
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
}

export function isDomainAllowedByPluginPermissions(
  hostname: string,
  allowedDomains: readonly string[],
): boolean {
  const normHost = normalizeHostForAllowlist(hostname);
  if (!normHost) return false;
  for (const rawPattern of allowedDomains) {
    const pattern = normalizeHostForAllowlist(rawPattern);
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".example.com"
      if (normHost.endsWith(suffix) && normHost.length > suffix.length) {
        return true;
      }
    } else if (normHost === pattern) {
      return true;
    }
  }
  return false;
}

function isForbiddenPluginEnvKey(envKey: string): boolean {
  const upper = envKey.trim().toUpperCase();
  if (!upper) return true;
  if (FORBIDDEN_PLUGIN_ENV_KEYS.has(upper)) return true;
  if (upper.startsWith("FEISHU_") || upper.startsWith("TELEGRAM_")) return true;
  if (
    upper.startsWith("NOUS_") &&
    (upper.includes("TOKEN") || upper.includes("SECRET") || upper.includes("KEY"))
  ) {
    return true;
  }
  return false;
}

function isCommandAllowedByPluginPermissions(
  command: string,
  allowedCommands: readonly string[],
): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  for (const entry of allowedCommands) {
    const norm = entry.trim();
    if (!norm) continue;
    if (norm === trimmed) {
      return true;
    }
  }
  return false;
}

function isNodeAllowedByPluginPermissions(
  nodeId: string,
  allowedNodes: readonly string[],
): boolean {
  return allowedNodes.includes("*") || allowedNodes.includes(nodeId);
}

function redactLiteralSecrets(text: string, literalSecrets: readonly string[]): string {
  let out = redactSecrets(text);
  for (const secret of literalSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED_SECRET]");
    }
  }
  return out;
}

function redactJsonValue(value: unknown, literalSecrets: readonly string[]): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactLiteralSecrets(value, literalSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, literalSecrets));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactJsonValue(v, literalSecrets);
    }
    return out;
  }
  return value;
}

function extractSummaryBadgesFromPayload(
  payload: unknown,
  literalSecrets: readonly string[],
): PluginSummaryBadge[] | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const rawBadges = obj.summaryBadges ?? obj.summary;
  if (!Array.isArray(rawBadges)) {
    return null;
  }
  const out: PluginSummaryBadge[] = [];
  for (const item of rawBadges.slice(0, 12)) {
    const parsed = PluginSummaryBadgeSchema.safeParse(item);
    if (parsed.success) {
      out.push({
        ...parsed.data,
        label: redactLiteralSecrets(parsed.data.label, literalSecrets).slice(0, 64),
      });
    }
  }
  return out.length > 0 ? out : null;
}

async function readResponseWithByteLimit(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const text = await response.text();
    const buf = Buffer.from(text, "utf-8");
    if (buf.byteLength > maxBytes) {
      throw new GuardrailError(
        "PLUGIN_PAYLOAD_TOO_LARGE",
        `HTTP response exceeds maxPayloadBytes (${maxBytes} bytes)`,
      );
    }
    return { text, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GuardrailError(
          "PLUGIN_PAYLOAD_TOO_LARGE",
          `HTTP response exceeds maxPayloadBytes (${maxBytes} bytes)`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks, totalBytes).toString("utf-8"), truncated: false };
}

interface FailureBackoffState {
  consecutiveFailures: number;
  nextAllowedAttemptAt: number;
}

type PluginActionApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "consumed"
  | "expired";

interface PluginActionApprovalRecord {
  approvalId: string;
  pluginId: string;
  pluginName: string;
  actionId: string;
  label: string;
  confirmPrompt: string | null;
  permissionsHash: string;
  argsDigest: string;
  targetScope: "hub" | "node";
  nodeId: string;
  summary: string;
  commandPreview: string;
  status: PluginActionApprovalStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
  reason: string | null;
  consumedAt: number | null;
}

function interpolatePluginActionTemplate(
  raw: string,
  args: Record<string, string>,
): string {
  return raw.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_match, key: string) =>
    Object.prototype.hasOwnProperty.call(args, key) ? (args[key] ?? "") : "",
  );
}

function computePluginActionArgsDigest(
  pluginId: string,
  actionId: string,
  permissionsHash: string,
  args: Record<string, string>,
): string {
  const sortedArgs: Record<string, string> = {};
  for (const k of Object.keys(args).sort()) {
    sortedArgs[k] = args[k] ?? "";
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        pluginId,
        actionId,
        permissionsHash,
        args: sortedArgs,
      }),
      "utf-8",
    )
    .digest("hex");
}

function resolveActionTarget(action: PluginAction): PluginExecTarget {
  return action.target ?? { scope: "hub" };
}

function buildRedactedActionPreview(
  action: PluginAction,
  args: Record<string, string>,
): string {
  if (action.kind === "command") {
    const resolvedArgs = (action.args ?? []).map((a) =>
      interpolatePluginActionTemplate(a, args),
    );
    const preview =
      resolvedArgs.length > 0
        ? `${action.command} ${resolvedArgs.join(" ")}`
        : action.command;
    return redactSecrets(preview).slice(0, 500);
  }
  if (action.kind === "collector") {
    const resolvedArgs = (action.args ?? []).map((a) =>
      interpolatePluginActionTemplate(a, args),
    );
    const preview =
      resolvedArgs.length > 0
        ? `${action.runtime} ${action.script} ${resolvedArgs.join(" ")}`
        : `${action.runtime} ${action.script}`;
    return redactSecrets(preview).slice(0, 500);
  }
  const resolvedUrl = interpolatePluginActionTemplate(action.url, args);
  const method = action.method ?? "GET";
  return redactSecrets(`${method} ${resolvedUrl}`).slice(0, 500);
}

type PluginWatchTargetMeta =
  | { kind: "root" }
  | { kind: "plugin_root" | "plugin_asset"; pluginId: string };

/**
 * Generic Hub Plugin System service:
 * - Safe filesystem PluginLoader (manifest validation + anti-traversal/symlink escape checks)
 * - Anti-TOCTOU SHA-256 permissions fingerprint gate (UI edits never invalidate approvals)
 * - Debounced cross-platform `fs.watch` hot-reload (UI-only live reload + manifest rescan)
 * - Multi-node DataSource engine (`nous_query`, `command`, `http_json`, `collector`)
 * - SWR SQLite caching, single-flight refresh dedup, offline-node graceful degradation
 * - Mandatory secret redaction + outbound SSRF/networkBoundary/allowlist enforcement
 * - Lightweight background refresh scheduler with exponential failure backoff
 */
export class PluginService {
  public readonly pluginsDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly dnsLookup: OutboundDnsLookup | null | undefined;
  private readonly nowFn: () => number;
  private readonly schedulerTickMs: number;
  private readonly enableWatcher: boolean;
  private readonly watcherDebounceMs: number;
  private readonly credentials: Record<string, string>;
  private readonly extraAllowedTokenDirs: string[];
  private readonly hubInternalPaths: string[];

  private readonly discovered = new Map<string, DiscoveredPlugin>();
  private readonly inFlightRefreshes = new Map<string, Promise<PluginSnapshotResponse>>();
  private readonly failureBackoff = new Map<string, FailureBackoffState>();
  private readonly actionApprovals = new Map<string, PluginActionApprovalRecord>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly watcherMeta = new Map<string, PluginWatchTargetMeta>();
  private knownPluginDirNames = new Set<string>();
  private watcherDebounceTimer: NodeJS.Timeout | null = null;
  private pendingFullReload = false;
  private pendingRootCheck = false;
  private readonly pendingUiPluginIds = new Set<string>();
  private readonly pendingManifestCheckPluginIds = new Set<string>();
  private schedulerTimer: NodeJS.Timeout | null = null;
  private started = false;
  private disposed = false;

  constructor(
    private readonly ctx: HubContext,
    opts: PluginServiceOptions,
  ) {
    this.pluginsDir = resolve(opts.pluginsDir);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.dnsLookup = opts.dnsLookup;
    this.nowFn = opts.now ?? (() => Date.now());
    this.schedulerTickMs =
      opts.schedulerTickMs !== undefined
        ? Math.max(0, Math.trunc(opts.schedulerTickMs))
        : DEFAULT_PLUGIN_SCHEDULER_TICK_MS;
    this.enableWatcher = opts.enableWatcher !== false;
    this.watcherDebounceMs =
      opts.watcherDebounceMs !== undefined
        ? Math.max(20, Math.trunc(opts.watcherDebounceMs))
        : DEFAULT_PLUGIN_WATCHER_DEBOUNCE_MS;
    this.credentials = { ...(opts.credentials ?? {}) };
    this.extraAllowedTokenDirs = (opts.allowedTokenDirs ?? [])
      .filter((d) => typeof d === "string" && d.trim().length > 0 && isAbsolute(d.trim()))
      .map((d) => canonicalizePathPreservingMissingTail(d.trim()))
      .filter((d) => d !== "/" && !/^[a-zA-Z]:\\?$/.test(d) && !isForbiddenSystemOrSensitivePath(d));
    this.hubInternalPaths = (opts.hubInternalPaths ?? [])
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .map((p) => canonicalizePathPreservingMissingTail(p.trim()));
  }

  public start(): void {
    this.disposed = false;
    this.started = true;
    this.reload({ broadcast: false });
    if (this.schedulerTickMs > 0 && !this.schedulerTimer) {
      this.schedulerTimer = setInterval(() => {
        this.runSchedulerTick();
      }, this.schedulerTickMs);
      this.schedulerTimer.unref?.();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.started = false;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.watcherDebounceTimer) {
      clearTimeout(this.watcherDebounceTimer);
      this.watcherDebounceTimer = null;
    }
    this.pendingFullReload = false;
    this.pendingRootCheck = false;
    this.pendingUiPluginIds.clear();
    this.pendingManifestCheckPluginIds.clear();
    this.actionApprovals.clear();
    this.closeAllWatchers();
  }

  public getWatchedDirectoryCount(): number {
    return this.watchers.size;
  }

  // ---------- Cross-Platform Debounced fs.watch Hot-Reload ----------

  private closeAllWatchers(): void {
    for (const watcher of this.watchers.values()) {
      try {
        watcher.removeAllListeners();
        watcher.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.watchers.clear();
    this.watcherMeta.clear();
  }

  private listPluginSubdirectoryNames(): Set<string> {
    const names = new Set<string>();
    if (!existsSync(this.pluginsDir)) return names;
    let realRoot: string | null = null;
    try {
      if (statSync(this.pluginsDir).isDirectory()) {
        realRoot = realpathSync(this.pluginsDir);
      }
    } catch {
      realRoot = null;
    }
    if (!realRoot) return names;
    try {
      for (const entryName of readdirSync(realRoot)) {
        if (entryName.startsWith(".")) continue;
        const candidateDir = join(realRoot, entryName);
        try {
          const lst = lstatSync(candidateDir);
          if (lst.isDirectory() || lst.isSymbolicLink()) {
            names.add(entryName);
          }
        } catch {
          // Ignore disappearing entries
        }
      }
    } catch {
      // Ignore unreadable root
    }
    return names;
  }

  private collectDesiredWatchTargets(): Map<string, PluginWatchTargetMeta> {
    const targets = new Map<string, PluginWatchTargetMeta>();
    if (!existsSync(this.pluginsDir)) return targets;
    let realRoot: string | null = null;
    try {
      if (statSync(this.pluginsDir).isDirectory()) {
        realRoot = realpathSync(this.pluginsDir);
      }
    } catch {
      realRoot = null;
    }
    if (!realRoot) return targets;

    targets.set(realRoot, { kind: "root" });

    const addNestedDirs = (fileRealPath: string, pluginRootDir: string, pluginId: string): void => {
      let cur = dirname(fileRealPath);
      while (cur && cur !== pluginRootDir && isPathStrictlyInsideDir(cur, pluginRootDir)) {
        if (!targets.has(cur)) {
          targets.set(cur, { kind: "plugin_asset", pluginId });
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    };

    for (const entry of this.discovered.values()) {
      if (entry.valid) {
        targets.set(entry.realPluginDir, { kind: "plugin_root", pluginId: entry.id });
        for (const surface of entry.manifest.surfaces) {
          const resolved = resolvePluginFileSafely(
            entry.realPluginDir,
            surface.entry,
            `surface "${surface.id}" entry`,
          );
          if (resolved.ok) {
            addNestedDirs(resolved.realPath, entry.realPluginDir, entry.id);
          }
          const assembled = assemblePluginSurfaceHtml(
            entry.realPluginDir,
            surface.entry,
            `surface "${surface.id}" entry`,
          );
          if (assembled.ok) {
            for (const assetRealPath of assembled.assetRealPaths) {
              addNestedDirs(assetRealPath, entry.realPluginDir, entry.id);
            }
          }
        }
        for (const ds of entry.manifest.dataSources) {
          if (ds.kind === "collector") {
            const resolved = resolvePluginFileSafely(
              entry.realPluginDir,
              ds.script,
              `collector "${ds.id}" script`,
            );
            if (resolved.ok) {
              addNestedDirs(resolved.realPath, entry.realPluginDir, entry.id);
            }
          }
        }
        for (const act of entry.manifest.actions ?? []) {
          if (act.kind === "collector") {
            const resolved = resolvePluginFileSafely(
              entry.realPluginDir,
              act.script,
              `collector action "${act.id}" script`,
            );
            if (resolved.ok) {
              addNestedDirs(resolved.realPath, entry.realPluginDir, entry.id);
            }
          }
        }
      } else {
        try {
          if (existsSync(entry.pluginDir) && statSync(entry.pluginDir).isDirectory()) {
            const realInvalidDir = realpathSync(entry.pluginDir);
            if (isPathStrictlyInsideDir(realInvalidDir, realRoot)) {
              targets.set(realInvalidDir, { kind: "plugin_root", pluginId: entry.id });
            }
          }
        } catch {
          // Ignore unreadable invalid plugin directory
        }
      }
    }

    return targets;
  }

  private syncWatchers(): void {
    if (this.disposed || !this.started || !this.enableWatcher) {
      this.closeAllWatchers();
      return;
    }

    const desired = this.collectDesiredWatchTargets();

    // Synchronously close watchers for removed/stale directories (prevents Windows EBUSY)
    for (const [watchDir, watcher] of this.watchers.entries()) {
      if (!desired.has(watchDir)) {
        try {
          watcher.removeAllListeners();
          watcher.close();
        } catch {
          // Ignore close errors
        }
        this.watchers.delete(watchDir);
        this.watcherMeta.delete(watchDir);
      }
    }

    for (const [watchDir, meta] of desired.entries()) {
      this.watcherMeta.set(watchDir, meta);
      if (this.watchers.has(watchDir)) continue;
      try {
        // Use realpathSync.native so Windows 8.3 short paths (e.g. C:\Users\ADMINI~1\...)
        // expand to canonical Win32 paths and never trigger libuv src\win\fs-event.c assertion.
        const nativeWatchDir = resolveCanonicalWatchDir(watchDir);
        const watcher = watch(nativeWatchDir, { persistent: false }, (_eventType, rawFilename) => {
          this.handleFsWatchEvent(watchDir, rawFilename);
        });
        watcher.on("error", () => {
          // Gracefully detach dead watcher (e.g. directory deleted on Windows/Linux)
          try {
            watcher.removeAllListeners();
            watcher.close();
          } catch {
            // Ignore close errors
          }
          if (this.watchers.get(watchDir) === watcher) {
            this.watchers.delete(watchDir);
            this.watcherMeta.delete(watchDir);
          }
          if (!this.disposed) {
            this.pendingFullReload = true;
            this.scheduleWatcherFlush();
          }
        });
        this.watchers.set(watchDir, watcher);
      } catch {
        // Ignore transient watch failures (e.g. directory removed mid-scan or OS watch limit)
      }
    }
  }

  private handleFsWatchEvent(watchDir: string, rawFilename: string | Buffer | null): void {
    if (this.disposed) return;
    const meta = this.watcherMeta.get(watchDir);
    if (!meta) return;

    const filename =
      typeof rawFilename === "string"
        ? rawFilename
        : rawFilename
          ? rawFilename.toString("utf-8")
          : null;

    if (meta.kind === "root") {
      this.pendingRootCheck = true;
      if (filename && this.discovered.has(filename)) {
        this.pendingManifestCheckPluginIds.add(filename);
      }
      this.scheduleWatcherFlush();
      return;
    }

    if (meta.kind === "plugin_root") {
      const entry = this.discovered.get(meta.pluginId);
      if (!entry || !entry.valid || filename === null || filename === PLUGIN_MANIFEST_FILENAME) {
        this.pendingManifestCheckPluginIds.add(meta.pluginId);
        if (entry?.valid && filename === null) {
          this.pendingUiPluginIds.add(meta.pluginId);
        }
      } else {
        this.pendingUiPluginIds.add(meta.pluginId);
        // Also check manifest in case editor performed an atomic rename into nous-plugin.json
        this.pendingManifestCheckPluginIds.add(meta.pluginId);
      }
      this.scheduleWatcherFlush();
      return;
    }

    // plugin_asset (e.g. ui/index.html)
    this.pendingUiPluginIds.add(meta.pluginId);
    this.scheduleWatcherFlush();
  }

  private scheduleWatcherFlush(): void {
    if (this.disposed) return;
    if (this.watcherDebounceTimer) {
      clearTimeout(this.watcherDebounceTimer);
    }
    this.watcherDebounceTimer = setTimeout(() => {
      this.watcherDebounceTimer = null;
      this.flushWatcherChanges();
    }, this.watcherDebounceMs);
    this.watcherDebounceTimer.unref?.();
  }

  private hasPluginManifestChanged(entry: DiscoveredValidPlugin): boolean {
    const manifestPath = join(entry.realPluginDir, PLUGIN_MANIFEST_FILENAME);
    if (!existsSync(manifestPath)) return true;
    try {
      const rawText = readFileSync(manifestPath, "utf-8");
      const digest = createHash("sha256").update(rawText, "utf-8").digest("hex");
      return digest !== entry.manifestSha256;
    } catch {
      return true;
    }
  }

  private arePluginSurfaceFilesIntact(entry: DiscoveredValidPlugin): boolean {
    for (const surface of entry.manifest.surfaces) {
      const assembled = assemblePluginSurfaceHtml(
        entry.realPluginDir,
        surface.entry,
        `surface "${surface.id}" entry`,
      );
      if (!assembled.ok) return false;
    }
    return true;
  }

  private flushWatcherChanges(): void {
    if (this.disposed) return;

    let shouldFullReload = this.pendingFullReload;
    const shouldCheckRoot = this.pendingRootCheck;
    const manifestCheckIds = new Set(this.pendingManifestCheckPluginIds);
    const uiUpdateIds = new Set(this.pendingUiPluginIds);

    this.pendingFullReload = false;
    this.pendingRootCheck = false;
    this.pendingManifestCheckPluginIds.clear();
    this.pendingUiPluginIds.clear();

    if (!shouldFullReload && shouldCheckRoot) {
      const currentDirNames = this.listPluginSubdirectoryNames();
      if (currentDirNames.size !== this.knownPluginDirNames.size) {
        shouldFullReload = true;
      } else {
        for (const name of currentDirNames) {
          if (!this.knownPluginDirNames.has(name)) {
            shouldFullReload = true;
            break;
          }
        }
      }
    }

    if (!shouldFullReload) {
      for (const pluginId of manifestCheckIds) {
        const entry = this.discovered.get(pluginId);
        if (!entry || !entry.valid) {
          shouldFullReload = true;
          break;
        }
        if (this.hasPluginManifestChanged(entry)) {
          shouldFullReload = true;
          break;
        }
      }
    }

    if (!shouldFullReload) {
      for (const pluginId of uiUpdateIds) {
        const entry = this.discovered.get(pluginId);
        if (!entry || !entry.valid || !this.arePluginSurfaceFilesIntact(entry)) {
          shouldFullReload = true;
          break;
        }
      }
    }

    if (shouldFullReload) {
      this.reload({ broadcast: true });
      return;
    }

    // Pure UI/asset change inside already-valid plugin(s):
    // Keep nested asset watchers synced (e.g. newly added local CSS/JS subdirs) and
    // broadcast plugins_updated (action: "updated") WITHOUT touching approvedPermissionsHash
    if (uiUpdateIds.size > 0 && this.started && !this.disposed) {
      this.syncWatchers();
    }
    const now = this.nowFn();
    for (const pluginId of [...uiUpdateIds].sort()) {
      const entry = this.discovered.get(pluginId);
      if (!entry || !entry.valid) continue;
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "plugins_updated",
          payload: {
            action: "updated",
            pluginId,
            updatedAt: now,
          },
          createdAt: now,
        },
      });
    }
  }

  // ---------- Discovery & State Projection ----------

  public reload(opts?: { broadcast?: boolean }): PluginReloadResponse {
    const now = this.nowFn();
    this.discovered.clear();

    const nextKnownDirNames = new Set<string>();
    if (existsSync(this.pluginsDir)) {
      let realRoot: string | null = null;
      try {
        if (statSync(this.pluginsDir).isDirectory()) {
          realRoot = realpathSync(this.pluginsDir);
        }
      } catch {
        realRoot = null;
      }

      if (realRoot) {
        let entries: string[] = [];
        try {
          entries = readdirSync(realRoot).sort();
        } catch {
          entries = [];
        }

        for (const entryName of entries) {
          if (entryName.startsWith(".")) continue;
          const candidateDir = join(realRoot, entryName);
          let isDirOrSymlink = false;
          try {
            const lst = lstatSync(candidateDir);
            isDirOrSymlink = lst.isDirectory() || lst.isSymbolicLink();
          } catch {
            continue;
          }
          if (!isDirOrSymlink) continue;
          nextKnownDirNames.add(entryName);

          // Validate slug early or record invalid if directory contains a manifest
          const idCheck = PluginIdSchema.safeParse(entryName);
          if (!idCheck.success) {
            if (existsSync(join(candidateDir, PLUGIN_MANIFEST_FILENAME))) {
              this.discovered.set(entryName, {
                valid: false,
                id: entryName,
                pluginDir: candidateDir,
                error: `Invalid plugin directory slug "${entryName}": ${idCheck.error.issues[0]?.message ?? "invalid slug"}`,
              });
            }
            continue;
          }

          const result = validatePluginDirectory(candidateDir, {
            expectedId: entryName,
            pluginsRootRealDir: realRoot,
          });
          this.discovered.set(result.id, result);
        }
      }
    }

    this.knownPluginDirNames = nextKnownDirNames;
    if (this.started && !this.disposed) {
      this.syncWatchers();
    }

    const plugins = this.buildPluginSummaryList();
    if (opts?.broadcast !== false) {
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "plugins_updated",
          payload: {
            action: "reloaded",
            pluginIds: plugins.map((p) => p.id),
            updatedAt: now,
          },
          createdAt: now,
        },
      });
    }

    return {
      ok: true,
      plugins,
      pluginsDir: this.pluginsDir,
      reloadedAt: now,
    };
  }

  public listPlugins(): PluginListResponse {
    return {
      plugins: this.buildPluginSummaryList(),
      pluginsDir: this.pluginsDir,
      generatedAt: this.nowFn(),
    };
  }

  public getPlugin(pluginId: string): PluginSummaryItem | null {
    const entry = this.discovered.get(pluginId);
    if (!entry) return null;
    const state = this.safeGetState(pluginId);
    const snapshots = this.safeListSnapshots(pluginId);
    return this.buildPluginSummaryItem(entry, state, snapshots);
  }

  public approvePlugin(
    pluginId: string,
    rawReq: PluginApproveRequest = {},
  ): PluginSummaryItem {
    const entry = this.requireValidPlugin(pluginId);
    if (
      rawReq.permissionsHash &&
      rawReq.permissionsHash.trim() !== entry.permissionsHash
    ) {
      throw new GuardrailError(
        "PLUGIN_PERMISSIONS_HASH_MISMATCH",
        `Permissions hash mismatch for plugin "${pluginId}": manifest changed since inspection; reload and re-review permissions`,
      );
    }

    const existing = this.ctx.orchestrator.getPluginState(pluginId);
    const now = this.nowFn();
    const state = this.ctx.orchestrator.upsertPluginState({
      pluginId,
      approvedPermissionsHash: entry.permissionsHash,
      enabled: rawReq.enable !== undefined ? rawReq.enable : (existing?.enabled ?? false),
      now,
    });

    const summary = this.buildPluginSummaryItem(
      entry,
      state,
      this.safeListSnapshots(pluginId),
    );
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "plugins_updated",
        payload: {
          action: "approved",
          pluginId,
          status: summary.status,
          permissionsHash: entry.permissionsHash,
          updatedAt: now,
        },
        createdAt: now,
      },
    });
    return summary;
  }

  public updatePluginState(
    pluginId: string,
    patch: PluginStatePatchRequest,
  ): PluginSummaryItem {
    const entry = this.requireValidPlugin(pluginId);
    const existing = this.ctx.orchestrator.getPluginState(pluginId);
    const approved = existing?.approvedPermissionsHash === entry.permissionsHash;

    if (patch.enabled === true && !approved) {
      throw new GuardrailError(
        "PLUGIN_NOT_APPROVED",
        `Plugin "${pluginId}" must be approved before enabling (current status: pending_approval)`,
      );
    }

    const nextSlotDefaults: Record<string, string> = { ...(existing?.slotDefaults ?? {}) };
    if (patch.slotDefaults) {
      for (const [slot, surfaceId] of Object.entries(patch.slotDefaults)) {
        if (surfaceId === null || surfaceId.trim() === "") {
          delete nextSlotDefaults[slot];
        } else {
          nextSlotDefaults[slot] = surfaceId.trim();
        }
      }
    }

    const nextConfig =
      patch.config !== undefined
        ? (redactJsonValue(patch.config, []) as Record<string, unknown>)
        : (existing?.config ?? {});

    const now = this.nowFn();
    const state = this.ctx.orchestrator.upsertPluginState({
      pluginId,
      enabled: patch.enabled !== undefined ? patch.enabled : (existing?.enabled ?? false),
      approvedPermissionsHash: existing?.approvedPermissionsHash ?? null,
      config: nextConfig,
      slotDefaults: nextSlotDefaults,
      now,
    });

    const summary = this.buildPluginSummaryItem(
      entry,
      state,
      this.safeListSnapshots(pluginId),
    );
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "plugins_updated",
        payload: {
          action: "state_updated",
          pluginId,
          status: summary.status,
          updatedAt: now,
        },
        createdAt: now,
      },
    });
    return summary;
  }

  // ---------- Surface Bundle ----------

  public getSurfaceBundle(
    pluginId: string,
    surfaceId: string,
  ): PluginSurfaceBundleResponse {
    const entry = this.requireValidPlugin(pluginId);
    const surface = entry.manifest.surfaces.find((s) => s.id === surfaceId);
    if (!surface) {
      throw new GuardrailError(
        "PLUGIN_SURFACE_NOT_FOUND",
        `Unknown surface "${surfaceId}" on plugin "${pluginId}"`,
      );
    }

    // Re-validate entry and local relative CSS/JS assets on every read (anti-TOCTOU symlink defense),
    // enforcing PLUGIN_MAX_SURFACE_HTML_BYTES across assembled output BEFORE sanitization.
    const assembled = assemblePluginSurfaceHtml(
      entry.realPluginDir,
      surface.entry,
      `surface "${surface.id}" entry`,
    );
    if (!assembled.ok) {
      throw new GuardrailError(assembled.code, assembled.error);
    }

    const html = sanitizePluginSurfaceHtml(assembled.assembledHtml);
    const sha256 = createHash("sha256").update(html, "utf-8").digest("hex");

    return {
      pluginId: entry.id,
      surfaceId: surface.id,
      slot: surface.slot,
      title: surface.title,
      entry: assembled.normalizedEntryRelPath,
      version: entry.manifest.version,
      permissionsHash: entry.permissionsHash,
      externalLinkDomains: [...entry.manifest.permissions.externalLinkDomains],
      html,
      sha256,
      fetchedAt: this.nowFn(),
    };
  }

  // ---------- Declarative L1 / L2 Actions & Approval Governance ----------

  private pruneExpiredActionApprovals(now: number): void {
    const retainAfterMs = 15 * 60_000;
    for (const [id, rec] of this.actionApprovals.entries()) {
      if (rec.status === "pending" && now > rec.expiresAt) {
        rec.status = "expired";
      } else if (rec.status === "approved" && now > rec.expiresAt) {
        rec.status = "expired";
      }
      if (
        rec.status !== "pending" &&
        now > rec.expiresAt + retainAfterMs &&
        this.actionApprovals.size > 128
      ) {
        this.actionApprovals.delete(id);
      }
    }
  }

  public isPluginActionApproval(approvalId: string): boolean {
    return this.actionApprovals.has(approvalId);
  }

  public listPendingActionApprovals(): PendingApprovalSummary[] {
    const now = this.nowFn();
    this.pruneExpiredActionApprovals(now);
    const out: PendingApprovalSummary[] = [];
    for (const rec of this.actionApprovals.values()) {
      if (rec.status !== "pending") continue;
      out.push({
        approvalId: rec.approvalId,
        sessionId: `plugin:${rec.pluginId}`,
        botId: `plugin:${rec.pluginId}`,
        nodeId: rec.nodeId,
        sessionTitle: `Plugin: ${rec.pluginName}`,
        toolName: `plugin:${rec.pluginId}/${rec.actionId}`,
        summary: rec.summary,
        commandPreview: rec.commandPreview,
        denyAllowSession: true,
        riskTier: "hard_l2",
        level: "L2",
        source: "plugin",
        rawInput: {
          pluginId: rec.pluginId,
          actionId: rec.actionId,
          label: rec.label,
          ...(rec.confirmPrompt ? { confirmPrompt: rec.confirmPrompt } : {}),
          target: rec.targetScope === "node" ? { scope: "node", nodeId: rec.nodeId } : { scope: "hub" },
          preview: rec.commandPreview,
        },
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
      });
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  public resolveActionApproval(params: {
    approvalId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
    reason?: string;
  }): {
    approvalId: string;
    pluginId: string;
    actionId: string;
    decision: ApprovalDecision;
    status: PluginActionApprovalStatus;
    resolvedAt: number;
  } {
    const now = this.nowFn();
    this.pruneExpiredActionApprovals(now);
    const rec = this.actionApprovals.get(params.approvalId);
    if (!rec) {
      throw new GuardrailError(
        "APPROVAL_NOT_FOUND",
        `Unknown plugin action approval request: ${params.approvalId}`,
      );
    }
    if (rec.status === "expired" || now > rec.expiresAt) {
      rec.status = "expired";
      throw new GuardrailError(
        "APPROVAL_ALREADY_RESOLVED",
        `Plugin action approval ${params.approvalId} has expired`,
      );
    }
    if (rec.status !== "pending") {
      throw new GuardrailError(
        "APPROVAL_ALREADY_RESOLVED",
        `Plugin action approval ${params.approvalId} is not pending (status: ${rec.status})`,
      );
    }

    const approved =
      params.decision === "allow_once" ||
      params.decision === "allow_session" ||
      params.decision === "allow_tree";
    rec.status = approved ? "approved" : "rejected";
    rec.resolvedAt = now;
    rec.resolvedBy = params.resolvedBy;
    rec.reason = params.reason ?? null;

    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "approval_res",
        sessionId: `plugin:${rec.pluginId}`,
        payload: {
          approvalId: rec.approvalId,
          sessionId: `plugin:${rec.pluginId}`,
          pluginId: rec.pluginId,
          actionId: rec.actionId,
          decision: params.decision,
          resolvedBy: params.resolvedBy,
          ...(params.reason ? { reason: params.reason } : {}),
          resolvedAt: now,
          source: "plugin",
        },
        createdAt: now,
      },
    });

    return {
      approvalId: rec.approvalId,
      pluginId: rec.pluginId,
      actionId: rec.actionId,
      decision: params.decision,
      status: rec.status,
      resolvedAt: now,
    };
  }

  public async invokeAction(
    pluginId: string,
    actionId: string,
    req: PluginActionInvokeRequest = {},
  ): Promise<PluginActionInvokeResponse> {
    const entry = this.requireValidPlugin(pluginId);
    const state = this.ctx.orchestrator.getPluginState(entry.id);
    if (!state || state.approvedPermissionsHash !== entry.permissionsHash) {
      throw new GuardrailError(
        "PLUGIN_NOT_APPROVED",
        `Plugin "${entry.id}" requires owner approval before invoking actions (status: pending_approval)`,
      );
    }
    if (!state.enabled) {
      throw new GuardrailError(
        "PLUGIN_DISABLED",
        `Plugin "${entry.id}" must be enabled before invoking actions`,
      );
    }

    const action = (entry.manifest.actions ?? []).find((a) => a.id === actionId);
    if (!action) {
      throw new GuardrailError(
        "PLUGIN_ACTION_NOT_FOUND",
        `Unknown action "${actionId}" on plugin "${entry.id}"`,
      );
    }

    const args = req.args ?? {};
    await this.precheckActionGuardrails(entry, action, args);

    if (action.level === "L1") {
      const exec = await this.executeAction(entry, action, args);
      return {
        ok: exec.status === "ok",
        status: exec.status,
        pluginId: entry.id,
        actionId: action.id,
        level: "L1",
        payload: exec.payload,
        durationMs: exec.durationMs,
        ...(exec.error ? { error: exec.error } : {}),
      };
    }

    // L2 governance: NEVER execute without an explicit, single-use owner approval matching
    // pluginId + actionId + permissionsHash + argsDigest.
    const now = this.nowFn();
    this.pruneExpiredActionApprovals(now);
    const argsDigest = computePluginActionArgsDigest(
      entry.id,
      action.id,
      entry.permissionsHash,
      args,
    );

    if (!req.approvalId) {
      const approvalId = `plg_appr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const target = resolveActionTarget(action);
      const commandPreview = buildRedactedActionPreview(action, args);
      const confirmPrompt = action.confirmPrompt
        ? redactSecrets(action.confirmPrompt)
        : `Confirm L2 action "${action.label}" (${action.id}) on plugin "${entry.manifest.name}"?`;
      const summary = redactSecrets(
        `Plugin "${entry.manifest.name}" (${entry.id}) action "${action.label}" (${action.id}) — ${confirmPrompt}`,
      );
      const expiresAt = now + this.ctx.approvalTimeoutMs;
      const rec: PluginActionApprovalRecord = {
        approvalId,
        pluginId: entry.id,
        pluginName: entry.manifest.name,
        actionId: action.id,
        label: action.label,
        confirmPrompt,
        permissionsHash: entry.permissionsHash,
        argsDigest,
        targetScope: target.scope,
        nodeId: target.scope === "node" ? (target.nodeId ?? "unknown") : "hub",
        summary,
        commandPreview,
        status: "pending",
        createdAt: now,
        expiresAt,
        resolvedAt: null,
        resolvedBy: null,
        reason: null,
        consumedAt: null,
      };
      this.actionApprovals.set(approvalId, rec);

      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "approval_req",
          sessionId: `plugin:${entry.id}`,
          payload: {
            approvalId,
            sessionId: `plugin:${entry.id}`,
            pluginId: entry.id,
            actionId: action.id,
            label: action.label,
            toolName: `plugin:${entry.id}/${action.id}`,
            summary,
            commandPreview,
            confirmPrompt,
            level: "L2",
            denyAllowSession: true,
            riskTier: "hard_l2",
            source: "plugin",
            createdAt: now,
            expiresAt,
          },
          createdAt: now,
        },
      });

      return {
        ok: false,
        status: "pending_approval",
        pluginId: entry.id,
        actionId: action.id,
        level: "L2",
        approvalId,
        confirmPrompt,
      };
    }

    const rec = this.actionApprovals.get(req.approvalId);
    if (!rec) {
      throw new GuardrailError(
        "PLUGIN_APPROVAL_NOT_FOUND",
        `Unknown or expired approvalId "${req.approvalId}" for plugin action "${entry.id}/${action.id}"`,
      );
    }
    if (
      rec.pluginId !== entry.id ||
      rec.actionId !== action.id ||
      rec.permissionsHash !== entry.permissionsHash ||
      rec.argsDigest !== argsDigest
    ) {
      throw new GuardrailError(
        "PLUGIN_APPROVAL_MISMATCH",
        `Approval "${req.approvalId}" does not match plugin "${entry.id}", action "${action.id}", current permissions, or arguments`,
      );
    }
    if (rec.status === "consumed") {
      throw new GuardrailError(
        "PLUGIN_APPROVAL_ALREADY_USED",
        `Approval "${req.approvalId}" has already been consumed and cannot be replayed`,
      );
    }
    if (rec.status === "rejected") {
      throw new GuardrailError(
        "PLUGIN_APPROVAL_REJECTED",
        `Approval "${req.approvalId}" was rejected by the owner`,
      );
    }
    if (rec.status === "expired" || now > rec.expiresAt) {
      rec.status = "expired";
      throw new GuardrailError(
        "PLUGIN_APPROVAL_EXPIRED",
        `Approval "${req.approvalId}" has expired; please request a new approval`,
      );
    }
    if (rec.status === "pending") {
      return {
        ok: false,
        status: "pending_approval",
        pluginId: entry.id,
        actionId: action.id,
        level: "L2",
        approvalId: rec.approvalId,
        confirmPrompt: rec.confirmPrompt,
      };
    }

    // Consume single-use approval atomically BEFORE executing so concurrent replays cannot pass
    rec.status = "consumed";
    rec.consumedAt = now;

    const exec = await this.executeAction(entry, action, args);
    return {
      ok: exec.status === "ok",
      status: exec.status,
      pluginId: entry.id,
      actionId: action.id,
      level: "L2",
      payload: exec.payload,
      durationMs: exec.durationMs,
      approvalId: rec.approvalId,
      ...(exec.error ? { error: exec.error } : {}),
    };
  }

  private async precheckActionGuardrails(
    entry: DiscoveredValidPlugin,
    action: PluginAction,
    args: Record<string, string>,
  ): Promise<void> {
    const target = resolveActionTarget(action);
    if (target.scope === "node") {
      const nodeId = target.nodeId ?? "";
      if (!nodeId || !isNodeAllowedByPluginPermissions(nodeId, entry.manifest.permissions.execNodes)) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Node "${nodeId || "unknown"}" is not declared in plugin "${entry.id}" permissions.execNodes`,
        );
      }
    }

    if (action.kind === "command") {
      if (
        !isCommandAllowedByPluginPermissions(action.command, entry.manifest.permissions.execCommands)
      ) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Command "${action.command}" is not declared in plugin "${entry.id}" permissions.execCommands`,
        );
      }
      return;
    }

    if (action.kind === "collector") {
      if (
        !isCommandAllowedByPluginPermissions(action.runtime, entry.manifest.permissions.execCommands)
      ) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Collector runtime "${action.runtime}" is not declared in plugin "${entry.id}" permissions.execCommands`,
        );
      }
      const resolved = resolvePluginFileSafely(
        entry.realPluginDir,
        action.script,
        `collector action "${action.id}" script`,
      );
      if (!resolved.ok) {
        throw new GuardrailError("PLUGIN_PERMISSION_DENIED", resolved.error);
      }
      return;
    }

    // http_json action guardrails (SSRF + httpDomains + remote-secret-block + auth path/key checks)
    const resolvedUrl = interpolatePluginActionTemplate(action.url, args);
    const safeUrl = await assertSafeOutboundUrlWithDns(resolvedUrl, {
      networkBoundary: this.ctx.networkBoundary,
      label: `Plugin "${entry.id}" action "${action.id}" URL`,
      errorCode: "SSRF_URL_BLOCKED",
      dnsLookup: this.dnsLookup,
    });
    const parsedUrl = new URL(safeUrl);
    if (
      !isDomainAllowedByPluginPermissions(parsedUrl.hostname, entry.manifest.permissions.httpDomains)
    ) {
      throw new GuardrailError(
        "PLUGIN_PERMISSION_DENIED",
        `HTTP domain "${parsedUrl.hostname}" is not declared in plugin "${entry.id}" permissions.httpDomains`,
      );
    }
    if (target.scope === "node" && action.auth && action.auth.type !== "none") {
      throw new GuardrailError(
        "PLUGIN_PERMISSION_DENIED",
        'Remote node http_json actions cannot inject Hub-side secrets; use target.scope="hub" or auth.type="none"',
      );
    }
    if (action.auth && (action.auth.type === "bearer_env" || action.auth.type === "header_env")) {
      const envKey = action.auth.envKey?.trim() ?? "";
      if (!envKey || isForbiddenPluginEnvKey(envKey)) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Access to protected Hub secret env key "${envKey}" is forbidden for plugins`,
        );
      }
    } else if (
      action.auth &&
      (action.auth.type === "bearer_file" || action.auth.type === "header_file")
    ) {
      this.resolveSafePluginTokenFilePath(action.auth.tokenFilePath ?? "");
    }
  }

  private async executeAction(
    entry: DiscoveredValidPlugin,
    action: PluginAction,
    args: Record<string, string>,
  ): Promise<{
    status: "ok" | "error";
    payload: unknown | null;
    error: string | null;
    durationMs: number;
  }> {
    const startedAt = this.nowFn();
    const literalSecrets: string[] = [];

    try {
      let rawPayload: unknown;
      if (action.kind === "command") {
        rawPayload = await this.executeCommandAction(entry, action, args);
      } else if (action.kind === "collector") {
        rawPayload = await this.executeCollectorAction(entry, action, args);
      } else {
        rawPayload = await this.executeHttpJsonAction(entry, action, args, literalSecrets);
      }

      const redactedPayload = redactJsonValue(rawPayload, literalSecrets);
      const finishedAt = this.nowFn();
      return {
        status: "ok",
        payload: redactedPayload,
        error: null,
        durationMs: Math.max(0, finishedAt - startedAt),
      };
    } catch (err) {
      const finishedAt = this.nowFn();
      if (
        err instanceof GuardrailError &&
        (err.code === "PLUGIN_PERMISSION_DENIED" ||
          err.code === "SSRF_URL_BLOCKED" ||
          err.code === "INVALID_TOKEN_FILE_PATH")
      ) {
        throw err;
      }
      if (err instanceof NodeNotConnectedError) {
        throw new GuardrailError("NODE_OFFLINE", err.message);
      }
      return {
        status: "error",
        payload: null,
        error: redactLiteralSecrets(
          err instanceof Error ? err.message : String(err),
          literalSecrets,
        ),
        durationMs: Math.max(0, finishedAt - startedAt),
      };
    }
  }

  private buildPluginActionSubprocessEnv(
    entry: DiscoveredValidPlugin,
    actionId: string,
    args: Record<string, string>,
  ): Record<string, string | undefined> {
    const env = this.buildPluginSubprocessEnv(entry, "", "");
    env.NOUS_PLUGIN_ACTION_ID = actionId;
    env.NOUS_PLUGIN_ACTION_ARGS_JSON = JSON.stringify(args);
    return env;
  }

  private async executeCommandAction(
    entry: DiscoveredValidPlugin,
    action: PluginCommandAction,
    args: Record<string, string>,
  ): Promise<unknown> {
    const target = resolveActionTarget(action);
    const resolvedArgs = (action.args ?? []).map((a) =>
      interpolatePluginActionTemplate(a, args),
    );
    const timeoutMs = action.timeoutMs ?? 15_000;
    const maxPayloadBytes = action.maxPayloadBytes ?? PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES;

    if (target.scope === "node") {
      const nodeId = target.nodeId!;
      if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
        throw new NodeNotConnectedError(nodeId);
      }
      const rpcParams = HostExecParamsSchema.parse({
        execId: `plg_act_${randomUUID().slice(0, 10)}`,
        command: action.command,
        args: resolvedArgs,
        cwd: this.resolveRemoteExecCwd(nodeId, action.cwd),
        timeoutMs,
        useSandbox: false,
      });
      const res = await this.ctx.nodeBridge.callNodeRpc<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        timedOut?: boolean;
      }>(nodeId, "host.exec", rpcParams, {
        priority: "normal",
        timeoutMs: timeoutMs + 5_000,
      });
      return this.parseCommandStdout(
        typeof res?.stdout === "string" ? res.stdout : "",
        typeof res?.stderr === "string" ? res.stderr : "",
        res?.exitCode ?? null,
        Boolean(res?.timedOut),
        maxPayloadBytes,
      );
    }

    const res = await hostExec({
      command: action.command,
      args: resolvedArgs,
      cwd: action.cwd ?? entry.realPluginDir,
      timeoutMs,
      maxOutputBytes: maxPayloadBytes,
      env: this.buildPluginActionSubprocessEnv(entry, action.id, args),
    });
    return this.parseCommandStdout(
      res.stdout,
      res.stderr,
      res.exitCode,
      res.timedOut,
      maxPayloadBytes,
    );
  }

  private async executeCollectorAction(
    entry: DiscoveredValidPlugin,
    action: PluginCollectorAction,
    args: Record<string, string>,
  ): Promise<unknown> {
    const resolved = resolvePluginFileSafely(
      entry.realPluginDir,
      action.script,
      `collector action "${action.id}" script`,
    );
    if (!resolved.ok) {
      throw new GuardrailError("PLUGIN_PERMISSION_DENIED", resolved.error);
    }

    const target = resolveActionTarget(action);
    const resolvedArgs = (action.args ?? []).map((a) =>
      interpolatePluginActionTemplate(a, args),
    );
    const timeoutMs = action.timeoutMs ?? 15_000;
    const maxPayloadBytes = action.maxPayloadBytes ?? PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES;

    if (target.scope === "node") {
      const nodeId = target.nodeId!;
      if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
        throw new NodeNotConnectedError(nodeId);
      }
      const st = statSync(resolved.realPath);
      if (st.size > PLUGIN_MAX_COLLECTOR_SCRIPT_BYTES) {
        throw new Error(
          `Collector script "${action.script}" exceeds remote execution limit (${PLUGIN_MAX_COLLECTOR_SCRIPT_BYTES} bytes)`,
        );
      }
      const scriptBody = readFileSync(resolved.realPath, "utf-8");
      const flag = action.runtime === "node" ? "-e" : "-c";
      const rpcParams = HostExecParamsSchema.parse({
        execId: `plg_act_${randomUUID().slice(0, 10)}`,
        command: action.runtime,
        args: [flag, scriptBody, ...resolvedArgs],
        cwd: this.resolveRemoteExecCwd(nodeId),
        timeoutMs,
        useSandbox: false,
      });
      const res = await this.ctx.nodeBridge.callNodeRpc<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        timedOut?: boolean;
      }>(nodeId, "host.exec", rpcParams, {
        priority: "normal",
        timeoutMs: timeoutMs + 5_000,
      });
      return this.parseCommandStdout(
        typeof res?.stdout === "string" ? res.stdout : "",
        typeof res?.stderr === "string" ? res.stderr : "",
        res?.exitCode ?? null,
        Boolean(res?.timedOut),
        maxPayloadBytes,
      );
    }

    const executable = action.runtime === "node" ? process.execPath : "python3";
    const res = await hostExec({
      command: executable,
      args: [resolved.realPath, ...resolvedArgs],
      cwd: entry.realPluginDir,
      timeoutMs,
      maxOutputBytes: maxPayloadBytes,
      env: this.buildPluginActionSubprocessEnv(entry, action.id, args),
    });
    return this.parseCommandStdout(
      res.stdout,
      res.stderr,
      res.exitCode,
      res.timedOut,
      maxPayloadBytes,
    );
  }

  private async executeHttpJsonAction(
    entry: DiscoveredValidPlugin,
    action: PluginHttpJsonAction,
    args: Record<string, string>,
    literalSecrets: string[],
  ): Promise<unknown> {
    const resolvedUrl = interpolatePluginActionTemplate(action.url, args);
    const resolvedBody =
      action.body !== undefined
        ? interpolatePluginActionTemplate(action.body, args)
        : undefined;
    const syntheticSource: PluginHttpJsonDataSource = {
      id: action.id,
      kind: "http_json",
      target: resolveActionTarget(action),
      url: resolvedUrl,
      ...(action.method !== undefined ? { method: action.method } : {}),
      ...(action.headers !== undefined ? { headers: action.headers } : {}),
      ...(resolvedBody !== undefined ? { body: resolvedBody } : {}),
      ...(action.auth !== undefined ? { auth: action.auth } : {}),
      ...(action.timeoutMs !== undefined ? { timeoutMs: action.timeoutMs } : {}),
      ...(action.maxPayloadBytes !== undefined
        ? { maxPayloadBytes: action.maxPayloadBytes }
        : {}),
    };
    return await this.executeHttpJsonSource(entry, syntheticSource, literalSecrets);
  }

  // ---------- Plugin Private KV ----------

  public getKv(pluginId: string, key: string): PluginKvResponse {
    this.requireValidPlugin(pluginId);
    const rec = this.ctx.orchestrator.getPluginKv(pluginId, key);
    return {
      pluginId,
      key,
      found: Boolean(rec),
      value: rec ? rec.value : null,
      updatedAt: rec ? rec.updatedAt : null,
    };
  }

  public setKv(pluginId: string, key: string, value: unknown): PluginKvResponse {
    this.requireValidPlugin(pluginId);
    const redactedValue = redactJsonValue(value, []);
    const rec = this.ctx.orchestrator.setPluginKv(pluginId, key, redactedValue, this.nowFn());
    return {
      pluginId,
      key: rec.key,
      found: true,
      value: rec.value,
      updatedAt: rec.updatedAt,
    };
  }

  public deleteKv(pluginId: string, key: string): { ok: true; deleted: boolean } {
    this.requireValidPlugin(pluginId);
    const deleted = this.ctx.orchestrator.deletePluginKv(pluginId, key);
    return { ok: true, deleted };
  }

  // ---------- DataSource SWR Read & Test ----------

  public async getSnapshot(
    pluginId: string,
    sourceId: string,
    opts?: { refresh?: boolean; scopeKey?: string },
  ): Promise<PluginSnapshotResponse> {
    const entry = this.requireValidPlugin(pluginId);
    this.assertPluginApproved(entry);
    const source = this.requireDataSource(entry, sourceId);
    const scopeKey = (opts?.scopeKey ?? "").trim().slice(0, 128);
    const now = this.nowFn();

    const cached = this.ctx.orchestrator.getPluginSnapshot(pluginId, sourceId, scopeKey);
    const isExpired =
      !cached || (cached.expiresAt !== null && now >= cached.expiresAt);
    const targetNodeOffline = this.isSourceTargetNodeOffline(source);

    if (opts?.refresh) {
      if (targetNodeOffline) {
        if (cached) {
          return {
            ...cached,
            stale: true,
            staleReason: "node_offline",
            refreshing: false,
          };
        }
        return this.buildOfflineFallbackResponse(pluginId, sourceId, scopeKey, source, now);
      }
      return await this.runSingleFlightRefresh(entry, source, scopeKey);
    }

    if (cached && !isExpired) {
      return {
        ...cached,
        stale: false,
        staleReason: null,
        refreshing: false,
      };
    }

    if (cached && isExpired) {
      if (targetNodeOffline) {
        return {
          ...cached,
          stale: true,
          staleReason: "node_offline",
          refreshing: false,
        };
      }
      // SWR: immediately return cached snapshot and trigger deduplicated background refresh
      void this.runSingleFlightRefresh(entry, source, scopeKey).catch(() => undefined);
      return {
        ...cached,
        stale: true,
        staleReason: "expired",
        refreshing: true,
      };
    }

    // No cached snapshot yet
    if (targetNodeOffline) {
      return this.buildOfflineFallbackResponse(pluginId, sourceId, scopeKey, source, now);
    }
    return await this.runSingleFlightRefresh(entry, source, scopeKey);
  }

  public async testSource(
    pluginId: string,
    sourceId: string,
    opts?: { scopeKey?: string; allowUnapprovedByAdmin?: boolean },
  ): Promise<PluginSourceTestResponse> {
    const entry = this.requireValidPlugin(pluginId);
    const state = this.ctx.orchestrator.getPluginState(pluginId);
    const approved = state?.approvedPermissionsHash === entry.permissionsHash;
    if (!approved && !opts?.allowUnapprovedByAdmin) {
      throw new GuardrailError(
        "PLUGIN_NOT_APPROVED",
        `Plugin "${pluginId}" is not approved; owner approval or admin control-plane authorization is required to test data sources`,
      );
    }

    const source = this.requireDataSource(entry, sourceId);
    const scopeKey = (opts?.scopeKey ?? "").trim().slice(0, 128);
    const result = await this.executeDataSource(entry, source, scopeKey);
    return {
      ok: result.status === "ok",
      pluginId,
      sourceId,
      scopeKey,
      status: result.status,
      payload: result.payload,
      summary: result.summary,
      error: result.error,
      durationMs: result.durationMs,
      fetchedAt: result.fetchedAt,
    };
  }

  // ---------- Scheduler & Single-Flight Refresh ----------

  private runSchedulerTick(): void {
    if (this.disposed) return;
    const now = this.nowFn();
    for (const entry of this.discovered.values()) {
      if (!entry.valid) continue;
      const state = this.safeGetState(entry.id);
      if (!state || !state.enabled || state.approvedPermissionsHash !== entry.permissionsHash) {
        continue;
      }
      for (const source of entry.manifest.dataSources) {
        const intervalSec = source.refreshIntervalSec;
        if (intervalSec === undefined || intervalSec < PLUGIN_MIN_BACKGROUND_REFRESH_SEC) {
          continue;
        }
        const key = this.refreshKey(entry.id, source.id, "");
        if (this.inFlightRefreshes.has(key)) continue;
        const backoff = this.failureBackoff.get(key);
        if (backoff && now < backoff.nextAllowedAttemptAt) continue;
        if (this.isSourceTargetNodeOffline(source)) continue;

        const existing = this.ctx.orchestrator.getPluginSnapshot(entry.id, source.id, "");
        const intervalMs = intervalSec * 1000;
        if (!existing || now - existing.fetchedAt >= intervalMs) {
          void this.runSingleFlightRefresh(entry, source, "").catch(() => undefined);
        }
      }
    }
  }

  private refreshKey(pluginId: string, sourceId: string, scopeKey: string): string {
    return `${pluginId}:${sourceId}:${scopeKey}`;
  }

  private runSingleFlightRefresh(
    entry: DiscoveredValidPlugin,
    source: PluginDataSource,
    scopeKey: string,
  ): Promise<PluginSnapshotResponse> {
    const key = this.refreshKey(entry.id, source.id, scopeKey);
    const existingPromise = this.inFlightRefreshes.get(key);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = (async (): Promise<PluginSnapshotResponse> => {
      const execResult = await this.executeDataSource(entry, source, scopeKey);
      const ttlSec =
        source.staleTtlSec ??
        source.refreshIntervalSec ??
        DEFAULT_PLUGIN_STALE_TTL_SEC;
      const expiresAt = ttlSec > 0 ? execResult.fetchedAt + ttlSec * 1000 : execResult.fetchedAt;

      if (execResult.status === "ok") {
        this.failureBackoff.delete(key);
      } else {
        const prev = this.failureBackoff.get(key);
        const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
        const backoffMs = Math.min(
          PLUGIN_FAILURE_BACKOFF_MAX_MS,
          PLUGIN_FAILURE_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1),
        );
        this.failureBackoff.set(key, {
          consecutiveFailures,
          nextAllowedAttemptAt: execResult.fetchedAt + backoffMs,
        });
      }

      if (execResult.nodeOffline) {
        const cached = this.ctx.orchestrator.getPluginSnapshot(entry.id, source.id, scopeKey);
        if (cached) {
          return {
            ...cached,
            stale: true,
            staleReason: "node_offline",
            refreshing: false,
          };
        }
        return {
          pluginId: entry.id,
          sourceId: source.id,
          scopeKey,
          status: "error",
          payload: null,
          summary: null,
          error: execResult.error,
          fetchedAt: execResult.fetchedAt,
          expiresAt: null,
          durationMs: execResult.durationMs,
          stale: true,
          staleReason: "node_offline",
          refreshing: false,
        };
      }

      const persisted = this.ctx.orchestrator.upsertPluginSnapshot({
        pluginId: entry.id,
        sourceId: source.id,
        scopeKey,
        status: execResult.status,
        payload: execResult.payload,
        summary: execResult.summary,
        error: execResult.error,
        fetchedAt: execResult.fetchedAt,
        expiresAt,
        durationMs: execResult.durationMs,
      });

      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "plugin_snapshot_updated",
          payload: {
            pluginId: entry.id,
            sourceId: source.id,
            scopeKey,
            status: persisted.status,
            fetchedAt: persisted.fetchedAt,
            expiresAt: persisted.expiresAt,
            durationMs: persisted.durationMs,
            summary: persisted.summary,
          },
          createdAt: persisted.fetchedAt,
        },
      });

      return {
        ...persisted,
        stale: false,
        staleReason: null,
        refreshing: false,
      };
    })().finally(() => {
      this.inFlightRefreshes.delete(key);
    });

    this.inFlightRefreshes.set(key, promise);
    return promise;
  }

  // ---------- DataSource Execution Backends ----------

  private async executeDataSource(
    entry: DiscoveredValidPlugin,
    source: PluginDataSource,
    scopeKey: string,
  ): Promise<{
    status: "ok" | "error";
    payload: unknown | null;
    summary: PluginSummaryBadge[] | null;
    error: string | null;
    durationMs: number;
    fetchedAt: number;
    nodeOffline?: boolean;
  }> {
    const startedAt = this.nowFn();
    const literalSecrets: string[] = [];

    try {
      let rawPayload: unknown;
      if (source.kind === "nous_query") {
        rawPayload = this.executeNousQuery(source);
      } else if (source.kind === "command") {
        rawPayload = await this.executeCommandSource(entry, source, scopeKey);
      } else if (source.kind === "collector") {
        rawPayload = await this.executeCollectorSource(entry, source, scopeKey);
      } else {
        rawPayload = await this.executeHttpJsonSource(entry, source, literalSecrets);
      }

      const redactedPayload = redactJsonValue(rawPayload, literalSecrets);
      const summary = extractSummaryBadgesFromPayload(redactedPayload, literalSecrets);
      const fetchedAt = this.nowFn();
      return {
        status: "ok",
        payload: redactedPayload,
        summary,
        error: null,
        durationMs: Math.max(0, fetchedAt - startedAt),
        fetchedAt,
      };
    } catch (err) {
      const fetchedAt = this.nowFn();
      if (err instanceof GuardrailError && err.code === "PLUGIN_PERMISSION_DENIED") {
        throw err;
      }
      if (err instanceof GuardrailError && err.code === "SSRF_URL_BLOCKED") {
        throw err;
      }
      if (err instanceof GuardrailError && err.code === "INVALID_TOKEN_FILE_PATH") {
        throw err;
      }
      if (err instanceof NodeNotConnectedError || (err instanceof GuardrailError && err.code === "NODE_OFFLINE")) {
        return {
          status: "error",
          payload: null,
          summary: null,
          error: redactLiteralSecrets(
            err instanceof Error ? err.message : String(err),
            literalSecrets,
          ),
          durationMs: Math.max(0, fetchedAt - startedAt),
          fetchedAt,
          nodeOffline: true,
        };
      }
      return {
        status: "error",
        payload: null,
        summary: null,
        error: redactLiteralSecrets(
          err instanceof Error ? err.message : String(err),
          literalSecrets,
        ),
        durationMs: Math.max(0, fetchedAt - startedAt),
        fetchedAt,
      };
    }
  }

  private executeNousQuery(source: PluginNousQueryDataSource): Record<string, unknown> {
    const generatedAt = this.nowFn();

    switch (source.query) {
      case "workstreams.active_with_sessions": {
        const workstreams = this.ctx.orchestrator.listWorkstreams({ status: "active" });
        const sessions = this.ctx.orchestrator
          .listSessions()
          .filter((s) => !s.archived && s.status !== "closed");
        const sessionsByWs = new Map<string, typeof sessions>();
        for (const s of sessions) {
          if (!s.workstreamId) continue;
          const bucket = sessionsByWs.get(s.workstreamId) ?? [];
          bucket.push(s);
          sessionsByWs.set(s.workstreamId, bucket);
        }
        const items = workstreams.map((ws) => ({
          id: ws.id,
          title: ws.title,
          status: ws.status,
          phase: ws.phase,
          coordinatorBotId: ws.coordinatorBotId,
          tags: ws.tags,
          updatedAt: ws.updatedAt,
          sessions: (sessionsByWs.get(ws.id) ?? []).map((s) => ({
            id: s.id,
            title: s.title,
            botId: s.botId,
            nodeId: s.nodeId,
            status: s.status,
            stageTag: s.stageTag,
            turnCount: s.turnCount,
            updatedAt: s.updatedAt,
          })),
        }));
        return {
          query: source.query,
          generatedAt,
          workstreams: items,
          summaryBadges: [{ label: "Workstreams", count: items.length, tone: "accent" }],
        };
      }

      case "workstreams.all": {
        const workstreams = this.ctx.orchestrator.listWorkstreams({ status: "all" }).map((ws) => ({
          id: ws.id,
          title: ws.title,
          status: ws.status,
          phase: ws.phase,
          coordinatorBotId: ws.coordinatorBotId,
          tags: ws.tags,
          createdAt: ws.createdAt,
          updatedAt: ws.updatedAt,
          archivedAt: ws.archivedAt,
        }));
        return {
          query: source.query,
          generatedAt,
          workstreams,
          summaryBadges: [{ label: "Workstreams", count: workstreams.length, tone: "neutral" }],
        };
      }

      case "sessions.active": {
        const sessions = this.ctx.orchestrator
          .listSessions()
          .filter((s) => !s.archived && s.status !== "closed")
          .map((s) => ({
            id: s.id,
            title: s.title,
            botId: s.botId,
            nodeId: s.nodeId,
            workstreamId: s.workstreamId,
            stageTag: s.stageTag,
            status: s.status,
            provider: s.provider,
            model: s.model,
            turnCount: s.turnCount,
            updatedAt: s.updatedAt,
          }));
        const runningCount = sessions.filter((s) => s.status === "running").length;
        return {
          query: source.query,
          generatedAt,
          sessions,
          summaryBadges: [
            { label: "Active", count: sessions.length, tone: "neutral" },
            ...(runningCount > 0 ? [{ label: "Running", count: runningCount, tone: "accent" as const }] : []),
          ],
        };
      }

      case "state_boards.active": {
        const boards = this.ctx.orchestrator
          .listLiveStateBoards({ includeExpired: false, now: generatedAt })
          .map((b) => ({
            scope: b.scope,
            scopeId: b.scopeId,
            key: b.key,
            summary: b.summary,
            content: b.content,
            updatedAt: b.updatedAt,
            expiresAt: b.expiresAt,
          }));
        return {
          query: source.query,
          generatedAt,
          boards,
          summaryBadges: [{ label: "Boards", count: boards.length, tone: "neutral" }],
        };
      }

      case "inbox.summary": {
        const inbox = buildInboxPayload(this.ctx);
        return {
          query: source.query,
          generatedAt: inbox.generatedAt,
          actionableCount: inbox.actionableCount,
          totalCount: inbox.totalCount,
          counts: {
            pendingApprovals: inbox.pendingApprovals.length,
            pendingDecisions: inbox.pendingDecisions.length,
            pendingDrafts: inbox.pendingDrafts.length,
            pendingTakeovers: inbox.pendingTakeovers.length,
            pendingTerminalAttention: inbox.pendingTerminalAttention.length,
            offlineNodes: inbox.offlineNodes.length,
            failedJobs: inbox.failedJobs.length,
          },
          summaryBadges: [
            {
              label: "Needs You",
              count: inbox.actionableCount,
              tone: inbox.actionableCount > 0 ? "warn" : "ok",
            },
          ],
        };
      }

      case "nodes.summary": {
        const nodes = this.ctx.orchestrator.listNodes().map((n) => ({
          id: n.id,
          name: n.name,
          platform: n.platform,
          arch: n.arch,
          status: n.status,
          lastHeartbeat: n.lastHeartbeat,
          cpuLoadPct: n.cpuLoadPct ?? null,
          memoryUsedMb: n.memoryUsedMb ?? null,
          agentVersion: n.agentVersion ?? null,
        }));
        const onlineCount = nodes.filter((n) => n.status === "online").length;
        return {
          query: source.query,
          generatedAt,
          nodes,
          summaryBadges: [
            {
              label: "Nodes Online",
              count: onlineCount,
              tone: onlineCount > 0 ? "ok" : "warn",
            },
          ],
        };
      }

      case "bots.summary": {
        const bots = this.ctx.orchestrator.listBots().map((b) => ({
          id: b.id,
          name: b.name,
          slug: b.slug,
          description: b.description ?? null,
          defaultNodeId: b.defaultNodeId,
          defaultProvider: b.defaultProvider,
          defaultModel: b.defaultModel,
          permissionPolicy: b.permissionPolicy,
          defaultProjectId: b.defaultProjectId ?? null,
        }));
        return {
          query: source.query,
          generatedAt,
          bots,
          summaryBadges: [{ label: "Bots", count: bots.length, tone: "neutral" }],
        };
      }
    }
  }

  private buildPluginSubprocessEnv(
    entry: DiscoveredValidPlugin,
    sourceId: string,
    scopeKey: string,
  ): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      NOUS_PLUGIN_ID: entry.id,
      NOUS_PLUGIN_DIR: entry.realPluginDir,
      NOUS_PLUGIN_SOURCE_ID: sourceId,
      NOUS_PLUGIN_SCOPE_KEY: scopeKey,
    };
    for (const key of SENSITIVE_SUBPROCESS_ENV_KEYS) {
      env[key] = undefined;
    }
    return env;
  }

  private parseCommandStdout(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    timedOut: boolean,
    maxPayloadBytes: number,
  ): unknown {
    if (timedOut) {
      throw new Error("Command timed out");
    }
    if (exitCode !== 0) {
      const detail = (stderr || stdout).trim().slice(0, 500);
      throw new Error(
        `Command exited with code ${exitCode ?? "null"}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (Buffer.byteLength(stdout, "utf-8") > maxPayloadBytes) {
      throw new Error(`Command output exceeds maxPayloadBytes (${maxPayloadBytes} bytes)`);
    }
    const trimmed = stdout.trim();
    if (!trimmed) {
      return {};
    }
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return { text: stdout };
    }
  }

  private resolveRemoteExecCwd(nodeId: string, explicitCwd?: string): string {
    if (explicitCwd && explicitCwd.trim()) return explicitCwd.trim();
    const node = this.ctx.orchestrator.getNode(nodeId);
    if (node?.allowedRoots && node.allowedRoots.length > 0 && node.allowedRoots[0]) {
      return node.allowedRoots[0];
    }
    return node?.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp";
  }

  private async executeCommandSource(
    entry: DiscoveredValidPlugin,
    source: PluginCommandDataSource,
    scopeKey: string,
  ): Promise<unknown> {
    if (
      !isCommandAllowedByPluginPermissions(source.command, entry.manifest.permissions.execCommands)
    ) {
      throw new GuardrailError(
        "PLUGIN_PERMISSION_DENIED",
        `Command "${source.command}" is not declared in plugin "${entry.id}" permissions.execCommands`,
      );
    }

    const timeoutMs = source.timeoutMs ?? 15_000;
    const maxPayloadBytes = source.maxPayloadBytes ?? PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES;

    if (source.target.scope === "node") {
      const nodeId = source.target.nodeId!;
      if (!isNodeAllowedByPluginPermissions(nodeId, entry.manifest.permissions.execNodes)) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Node "${nodeId}" is not declared in plugin "${entry.id}" permissions.execNodes`,
        );
      }
      if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
        throw new NodeNotConnectedError(nodeId);
      }
      const rpcParams = HostExecParamsSchema.parse({
        execId: `plg_${randomUUID().slice(0, 10)}`,
        command: source.command,
        args: source.args ?? [],
        cwd: this.resolveRemoteExecCwd(nodeId, source.cwd),
        timeoutMs,
        useSandbox: false,
      });
      const res = await this.ctx.nodeBridge.callNodeRpc<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        timedOut?: boolean;
      }>(nodeId, "host.exec", rpcParams, {
        priority: "normal",
        timeoutMs: timeoutMs + 5_000,
      });
      return this.parseCommandStdout(
        typeof res?.stdout === "string" ? res.stdout : "",
        typeof res?.stderr === "string" ? res.stderr : "",
        res?.exitCode ?? null,
        Boolean(res?.timedOut),
        maxPayloadBytes,
      );
    }

    const res = await hostExec({
      command: source.command,
      args: source.args ?? [],
      cwd: source.cwd ?? entry.realPluginDir,
      timeoutMs,
      maxOutputBytes: maxPayloadBytes,
      env: this.buildPluginSubprocessEnv(entry, source.id, scopeKey),
    });
    return this.parseCommandStdout(
      res.stdout,
      res.stderr,
      res.exitCode,
      res.timedOut,
      maxPayloadBytes,
    );
  }

  private async executeCollectorSource(
    entry: DiscoveredValidPlugin,
    source: PluginCollectorDataSource,
    scopeKey: string,
  ): Promise<unknown> {
    if (
      !isCommandAllowedByPluginPermissions(source.runtime, entry.manifest.permissions.execCommands)
    ) {
      throw new GuardrailError(
        "PLUGIN_PERMISSION_DENIED",
        `Collector runtime "${source.runtime}" is not declared in plugin "${entry.id}" permissions.execCommands`,
      );
    }

    // Anti-TOCTOU re-validation of script path inside plugin root
    const resolved = resolvePluginFileSafely(
      entry.realPluginDir,
      source.script,
      `collector "${source.id}" script`,
    );
    if (!resolved.ok) {
      throw new GuardrailError("PLUGIN_PERMISSION_DENIED", resolved.error);
    }

    const timeoutMs = source.timeoutMs ?? 15_000;
    const maxPayloadBytes = source.maxPayloadBytes ?? PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES;

    if (source.target.scope === "node") {
      const nodeId = source.target.nodeId!;
      if (!isNodeAllowedByPluginPermissions(nodeId, entry.manifest.permissions.execNodes)) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Node "${nodeId}" is not declared in plugin "${entry.id}" permissions.execNodes`,
        );
      }
      if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
        throw new NodeNotConnectedError(nodeId);
      }
      const st = statSync(resolved.realPath);
      if (st.size > PLUGIN_MAX_COLLECTOR_SCRIPT_BYTES) {
        throw new Error(
          `Collector script "${source.script}" exceeds remote execution limit (${PLUGIN_MAX_COLLECTOR_SCRIPT_BYTES} bytes)`,
        );
      }
      const scriptBody = readFileSync(resolved.realPath, "utf-8");
      const flag = source.runtime === "node" ? "-e" : "-c";
      const rpcParams = HostExecParamsSchema.parse({
        execId: `plg_${randomUUID().slice(0, 10)}`,
        command: source.runtime,
        args: [flag, scriptBody, ...(source.args ?? [])],
        cwd: this.resolveRemoteExecCwd(nodeId),
        timeoutMs,
        useSandbox: false,
      });
      const res = await this.ctx.nodeBridge.callNodeRpc<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        timedOut?: boolean;
      }>(nodeId, "host.exec", rpcParams, {
        priority: "normal",
        timeoutMs: timeoutMs + 5_000,
      });
      return this.parseCommandStdout(
        typeof res?.stdout === "string" ? res.stdout : "",
        typeof res?.stderr === "string" ? res.stderr : "",
        res?.exitCode ?? null,
        Boolean(res?.timedOut),
        maxPayloadBytes,
      );
    }

    const executable = source.runtime === "node" ? process.execPath : "python3";
    const res = await hostExec({
      command: executable,
      args: [resolved.realPath, ...(source.args ?? [])],
      cwd: entry.realPluginDir,
      timeoutMs,
      maxOutputBytes: maxPayloadBytes,
      env: this.buildPluginSubprocessEnv(entry, source.id, scopeKey),
    });
    return this.parseCommandStdout(
      res.stdout,
      res.stderr,
      res.exitCode,
      res.timedOut,
      maxPayloadBytes,
    );
  }

  private resolveSafePluginTokenFilePath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      throw new GuardrailError("INVALID_TOKEN_FILE_PATH", "auth.tokenFilePath must be non-empty");
    }
    if (trimmed.includes("\0")) {
      throw new GuardrailError("INVALID_TOKEN_FILE_PATH", "auth.tokenFilePath must not contain NUL bytes");
    }
    const rawSegments = trimmed.replace(/\\/g, "/").split("/");
    if (rawSegments.includes("..")) {
      throw new GuardrailError(
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must not contain '..' path traversal segments",
      );
    }
    const rawForbidden = isForbiddenSystemOrSensitivePath(trimmed);
    if (rawForbidden) {
      throw new GuardrailError(
        "INVALID_TOKEN_FILE_PATH",
        `auth.tokenFilePath is blocked (${rawForbidden})`,
      );
    }
    const expanded = trimmed.startsWith("~/")
      ? join(homedir(), trimmed.slice(2))
      : trimmed;
    if (!isAbsolute(expanded)) {
      throw new GuardrailError(
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must be an absolute path or start with '~/'",
      );
    }
    const canonical = canonicalizePathPreservingMissingTail(expanded);
    const canonicalForbidden = isForbiddenSystemOrSensitivePath(canonical);
    if (canonicalForbidden) {
      throw new GuardrailError(
        "INVALID_TOKEN_FILE_PATH",
        `auth.tokenFilePath resolves to a blocked location (${canonicalForbidden})`,
      );
    }
    for (const internalPath of this.hubInternalPaths) {
      if (canonical === internalPath || isUnderCanonicalDir(canonical, internalPath)) {
        throw new GuardrailError(
          "INVALID_TOKEN_FILE_PATH",
          "auth.tokenFilePath cannot reference Hub internal storage paths",
        );
      }
    }
    const allowedDirs = [...buildDefaultAllowedTokenDirs(), ...this.extraAllowedTokenDirs];
    if (!allowedDirs.some((dir) => isUnderCanonicalDir(canonical, dir))) {
      throw new GuardrailError(
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must reside under an allowed user config directory",
      );
    }
    return canonical;
  }

  private resolveHttpAuthHeader(
    auth: PluginHttpAuth | undefined,
    literalSecrets: string[],
  ): { headerName: string; headerValue: string } | null {
    if (!auth || auth.type === "none") return null;

    let token = "";
    if (auth.type === "bearer_env" || auth.type === "header_env") {
      const envKey = auth.envKey?.trim() ?? "";
      if (!envKey || isForbiddenPluginEnvKey(envKey)) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Access to protected Hub secret env key "${envKey}" is forbidden for plugins`,
        );
      }
      token = (this.credentials[envKey] ?? process.env[envKey] ?? "").trim();
      if (!token) {
        throw new Error(`Missing environment credential "${envKey}"`);
      }
    } else if (auth.type === "bearer_file" || auth.type === "header_file") {
      const safePath = this.resolveSafePluginTokenFilePath(auth.tokenFilePath ?? "");
      if (!existsSync(safePath) || !statSync(safePath).isFile()) {
        throw new Error("Configured auth token file does not exist");
      }
      token = readFileSync(safePath, "utf-8").trim();
      if (!token) {
        throw new Error("Configured auth token file is empty");
      }
    }

    if (token) {
      literalSecrets.push(token);
    }

    if (auth.type === "bearer_env" || auth.type === "bearer_file") {
      return { headerName: "Authorization", headerValue: `Bearer ${token}` };
    }
    const headerName = auth.headerName?.trim() ?? "";
    if (!headerName) {
      throw new Error("auth.headerName is required");
    }
    return { headerName, headerValue: token };
  }

  private async executeHttpJsonSource(
    entry: DiscoveredValidPlugin,
    source: PluginHttpJsonDataSource,
    literalSecrets: string[],
  ): Promise<unknown> {
    const safeUrl = await assertSafeOutboundUrlWithDns(source.url, {
      networkBoundary: this.ctx.networkBoundary,
      label: `Plugin "${entry.id}" dataSource "${source.id}" URL`,
      errorCode: "SSRF_URL_BLOCKED",
      dnsLookup: this.dnsLookup,
    });

    const parsedUrl = new URL(safeUrl);
    if (
      !isDomainAllowedByPluginPermissions(parsedUrl.hostname, entry.manifest.permissions.httpDomains)
    ) {
      throw new GuardrailError(
        "PLUGIN_PERMISSION_DENIED",
        `HTTP domain "${parsedUrl.hostname}" is not declared in plugin "${entry.id}" permissions.httpDomains`,
      );
    }

    const timeoutMs = source.timeoutMs ?? 15_000;
    const maxPayloadBytes = source.maxPayloadBytes ?? PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES;

    if (source.target.scope === "node") {
      const nodeId = source.target.nodeId!;
      if (!isNodeAllowedByPluginPermissions(nodeId, entry.manifest.permissions.execNodes)) {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          `Node "${nodeId}" is not declared in plugin "${entry.id}" permissions.execNodes`,
        );
      }
      if (source.auth && source.auth.type !== "none") {
        throw new GuardrailError(
          "PLUGIN_PERMISSION_DENIED",
          'Remote node http_json dataSources cannot inject Hub-side secrets; use target.scope="hub" or auth.type="none"',
        );
      }
      if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
        throw new NodeNotConnectedError(nodeId);
      }
      const script = [
        "const [url, method, headersJson, bodyStr] = process.argv.slice(1);",
        "const headers = JSON.parse(headersJson || '{}');",
        "fetch(url, { method, headers, body: method === 'POST' && bodyStr ? bodyStr : undefined, redirect: 'error' })",
        "  .then(async (r) => { const t = await r.text(); if (!r.ok) { console.error('HTTP ' + r.status + ': ' + t.slice(0, 300)); process.exit(1); } process.stdout.write(t); })",
        "  .catch((e) => { console.error(String(e)); process.exit(1); });",
      ].join("\n");
      const rpcParams = HostExecParamsSchema.parse({
        execId: `plg_${randomUUID().slice(0, 10)}`,
        command: "node",
        args: [
          "-e",
          script,
          safeUrl,
          source.method ?? "GET",
          JSON.stringify(source.headers ?? {}),
          source.body ?? "",
        ],
        cwd: this.resolveRemoteExecCwd(nodeId),
        timeoutMs,
        useSandbox: false,
      });
      const res = await this.ctx.nodeBridge.callNodeRpc<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        timedOut?: boolean;
      }>(nodeId, "host.exec", rpcParams, {
        priority: "normal",
        timeoutMs: timeoutMs + 5_000,
      });
      return this.parseCommandStdout(
        typeof res?.stdout === "string" ? res.stdout : "",
        typeof res?.stderr === "string" ? res.stderr : "",
        res?.exitCode ?? null,
        Boolean(res?.timedOut),
        maxPayloadBytes,
      );
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(source.headers ?? {}),
    };
    const authHeader = this.resolveHttpAuthHeader(source.auth, literalSecrets);
    if (authHeader) {
      headers[authHeader.headerName] = authHeader.headerValue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(safeUrl, {
        method: source.method ?? "GET",
        headers,
        ...(source.method === "POST" && source.body !== undefined ? { body: source.body } : {}),
        redirect: "error",
        signal: controller.signal,
      });
      const { text } = await readResponseWithByteLimit(response, maxPayloadBytes);
      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}: ${text.slice(0, 300)}`,
        );
      }
      return JSON.parse(text) as unknown;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- Helpers ----------

  private isSourceTargetNodeOffline(source: PluginDataSource): boolean {
    if (source.kind === "nous_query") return false;
    if (source.target.scope !== "node") return false;
    const nodeId = source.target.nodeId;
    if (!nodeId) return true;
    return !this.ctx.nodeBridge.isNodeConnected(nodeId);
  }

  private buildOfflineFallbackResponse(
    pluginId: string,
    sourceId: string,
    scopeKey: string,
    source: PluginDataSource,
    now: number,
  ): PluginSnapshotResponse {
    const nodeId = source.kind !== "nous_query" ? source.target.nodeId : undefined;
    return {
      pluginId,
      sourceId,
      scopeKey,
      status: "error",
      payload: null,
      summary: null,
      error: `Target node "${nodeId ?? "unknown"}" is offline`,
      fetchedAt: now,
      expiresAt: null,
      durationMs: 0,
      stale: true,
      staleReason: "node_offline",
      refreshing: false,
    };
  }

  private requireValidPlugin(pluginId: string): DiscoveredValidPlugin {
    const entry = this.discovered.get(pluginId);
    if (!entry) {
      throw new GuardrailError("PLUGIN_NOT_FOUND", `Unknown plugin: ${pluginId}`);
    }
    if (!entry.valid) {
      throw new GuardrailError("PLUGIN_INVALID", `Plugin "${pluginId}" is invalid: ${entry.error}`);
    }
    return entry;
  }

  private assertPluginApproved(entry: DiscoveredValidPlugin): void {
    const state = this.ctx.orchestrator.getPluginState(entry.id);
    if (!state || state.approvedPermissionsHash !== entry.permissionsHash) {
      throw new GuardrailError(
        "PLUGIN_NOT_APPROVED",
        `Plugin "${entry.id}" requires owner approval before executing data sources (status: pending_approval)`,
      );
    }
  }

  private requireDataSource(entry: DiscoveredValidPlugin, sourceId: string): PluginDataSource {
    const source = entry.manifest.dataSources.find((ds) => ds.id === sourceId);
    if (!source) {
      throw new GuardrailError(
        "PLUGIN_SOURCE_NOT_FOUND",
        `Unknown dataSource "${sourceId}" on plugin "${entry.id}"`,
      );
    }
    return source;
  }

  private safeGetState(pluginId: string): PluginStateRecord | null {
    if (!PluginIdSchema.safeParse(pluginId).success) return null;
    try {
      return this.ctx.orchestrator.getPluginState(pluginId);
    } catch {
      return null;
    }
  }

  private safeListSnapshots(pluginId: string): PluginSnapshotRecord[] {
    if (!PluginIdSchema.safeParse(pluginId).success) return [];
    try {
      return this.ctx.orchestrator.listPluginSnapshots(pluginId);
    } catch {
      return [];
    }
  }

  private buildPluginSummaryList(): PluginSummaryItem[] {
    const statesById = new Map(
      this.ctx.orchestrator.listPluginStates().map((s) => [s.pluginId, s]),
    );
    const snapshotsByPlugin = new Map<string, PluginSnapshotRecord[]>();
    for (const snap of this.ctx.orchestrator.listPluginSnapshots()) {
      const list = snapshotsByPlugin.get(snap.pluginId) ?? [];
      list.push(snap);
      snapshotsByPlugin.set(snap.pluginId, list);
    }

    const out: PluginSummaryItem[] = [];
    for (const id of [...this.discovered.keys()].sort()) {
      const entry = this.discovered.get(id)!;
      out.push(
        this.buildPluginSummaryItem(
          entry,
          statesById.get(id) ?? null,
          snapshotsByPlugin.get(id) ?? [],
        ),
      );
    }
    return out;
  }

  private buildPluginSummaryItem(
    entry: DiscoveredPlugin,
    state: PluginStateRecord | null,
    snapshots: PluginSnapshotRecord[],
  ): PluginSummaryItem {
    if (!entry.valid) {
      return {
        id: entry.id,
        name: entry.id,
        version: null,
        description: null,
        icon: null,
        status: "invalid",
        error: entry.error,
        enabled: false,
        approved: false,
        permissionsHash: null,
        approvedPermissionsHash: state?.approvedPermissionsHash ?? null,
        permissions: null,
        surfaces: [],
        dataSources: [],
        actions: [],
        config: state?.config ?? {},
        slotDefaults: state?.slotDefaults ?? {},
        summaryBadges: [],
        configSchema: null,
        installedAt: state?.installedAt ?? null,
        updatedAt: state?.updatedAt ?? null,
      };
    }

    const approved = Boolean(
      state?.approvedPermissionsHash && state.approvedPermissionsHash === entry.permissionsHash,
    );
    const enabled = Boolean(approved && state?.enabled);
    const status: PluginStatus = !approved
      ? "pending_approval"
      : enabled
        ? "enabled"
        : "disabled";

    const summaryBadges: PluginSummaryBadge[] = [];
    for (const snap of snapshots) {
      if (snap.status === "ok" && snap.summary && snap.summary.length > 0) {
        summaryBadges.push(...snap.summary);
      }
    }

    return {
      id: entry.manifest.id,
      name: entry.manifest.name,
      version: entry.manifest.version,
      description: entry.manifest.description ?? null,
      icon: entry.manifest.icon ?? null,
      status,
      error: null,
      enabled,
      approved,
      permissionsHash: entry.permissionsHash,
      approvedPermissionsHash: state?.approvedPermissionsHash ?? null,
      permissions: entry.manifest.permissions,
      surfaces: entry.manifest.surfaces,
      dataSources: entry.manifest.dataSources,
      actions: entry.manifest.actions ?? [],
      config: state?.config ?? {},
      slotDefaults: state?.slotDefaults ?? {},
      summaryBadges,
      configSchema: entry.manifest.configSchema ?? null,
      installedAt: state?.installedAt ?? null,
      updatedAt: state?.updatedAt ?? null,
    };
  }
}
