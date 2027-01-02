#!/usr/bin/env node
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { PiRoleProfilesSchema, type PiMcpExposure, type PiRoleProfiles } from "@nous/protocol";

export const CLI_VERSION = "0.9.0";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

interface UndiciModuleLike {
  EnvHttpProxyAgent: new (opts?: Record<string, unknown>) => unknown;
  setGlobalDispatcher: (dispatcher: unknown) => void;
  install?: () => void;
}

const ignoreUndiciDispatcherError = (_error: unknown): void => {};

function findPackageJsonUpward(startDir: string, pkgName: string): string | null {
  let cur = resolve(startDir);
  const segments = pkgName.split("/");
  for (let depth = 0; depth < 12; depth++) {
    const candidate = join(cur, "node_modules", ...segments, "package.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolvePiUndiciModule(): UndiciModuleLike | null {
  // Primary: ESM resolution of `@earendil-works/pi-coding-agent` (strict pnpm + ESM-only exports).
  try {
    if (typeof import.meta.resolve === "function") {
      const piEntryUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
      const piReq = createRequire(fileURLToPath(piEntryUrl));
      const mod = piReq("undici") as Partial<UndiciModuleLike> | undefined;
      if (
        mod &&
        typeof mod.EnvHttpProxyAgent === "function" &&
        typeof mod.setGlobalDispatcher === "function"
      ) {
        return mod as UndiciModuleLike;
      }
    }
  } catch {
    // Fall through to filesystem/fallback resolution paths
  }

  // Fallback 1: locate `@earendil-works/pi-coding-agent/package.json` on disk (works under
  // Vitest SSR where `import.meta.resolve` is unavailable and packages omit `./package.json` from exports)
  try {
    const startDir = dirname(fileURLToPath(import.meta.url));
    const pkgPath = findPackageJsonUpward(startDir, "@earendil-works/pi-coding-agent");
    if (pkgPath) {
      const realPkgPath = realpathSync(pkgPath);
      const piReq = createRequire(realPkgPath);
      const mod = piReq("undici") as Partial<UndiciModuleLike> | undefined;
      if (
        mod &&
        typeof mod.EnvHttpProxyAgent === "function" &&
        typeof mod.setGlobalDispatcher === "function"
      ) {
        return mod as UndiciModuleLike;
      }
    }
  } catch {
    // Fall through to CJS package.json resolution
  }

  // Fallback 2: CJS package.json resolution (when `./package.json` is exported)
  try {
    const req = createRequire(import.meta.url);
    const piPkgPath = req.resolve("@earendil-works/pi-coding-agent/package.json");
    const piReq = createRequire(piPkgPath);
    const mod = piReq("undici") as Partial<UndiciModuleLike> | undefined;
    if (
      mod &&
      typeof mod.EnvHttpProxyAgent === "function" &&
      typeof mod.setGlobalDispatcher === "function"
    ) {
      return mod as UndiciModuleLike;
    }
  } catch {
    // Fall through to local undici resolution
  }

  // Fallback 3: direct resolution from import.meta.url
  try {
    const req = createRequire(import.meta.url);
    const mod = req("undici") as Partial<UndiciModuleLike> | undefined;
    if (
      mod &&
      typeof mod.EnvHttpProxyAgent === "function" &&
      typeof mod.setGlobalDispatcher === "function"
    ) {
      return mod as UndiciModuleLike;
    }
  } catch {
    // ignore
  }

  return null;
}

/**
 * Restores `undici`'s global dispatcher to `EnvHttpProxyAgent` when any proxy environment
 * variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, or lowercase variants) is configured.
 *
 * Importing `@earendil-works/pi-coding-agent` loads npm `undici@8`, which overwrites Node's
 * global dispatcher with a wrapper that ignores `HTTP_PROXY`/`NO_PROXY` (breaking OS sandboxes
 * such as Linux `bwrap` and macOS `seatbelt` that route egress through a local allowlist proxy).
 * Must be called AFTER importing `@earendil-works/pi-coding-agent` and BEFORE starting the ACP server.
 */
export function configurePiAcpHttpProxyDispatcher(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const hasProxy = PROXY_ENV_KEYS.some((key) => {
    const val = env[key];
    return typeof val === "string" && val.trim().length > 0;
  });
  if (!hasProxy) {
    return false;
  }

  try {
    const undici = resolvePiUndiciModule();
    if (!undici) {
      return false;
    }
    const httpProxy = env.http_proxy?.trim() || env.HTTP_PROXY?.trim() || undefined;
    const httpsProxy = env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || undefined;
    const allProxy = env.all_proxy?.trim() || env.ALL_PROXY?.trim() || undefined;
    const fallbackHttpProxy =
      !httpProxy && allProxy && /^https?:\/\//i.test(allProxy) ? allProxy : undefined;
    const noProxy = env.no_proxy ?? env.NO_PROXY;
    const effectiveHttpProxy = httpProxy ?? fallbackHttpProxy;
    const dispatcher = new undici.EnvHttpProxyAgent({
      allowH2: false,
      proxyTunnel: true,
      ...(effectiveHttpProxy ? { httpProxy: effectiveHttpProxy } : {}),
      ...(httpsProxy ? { httpsProxy } : {}),
      ...(noProxy !== undefined ? { noProxy } : {}),
    });
    if (dispatcher instanceof EventEmitter) {
      dispatcher.on("error", ignoreUndiciDispatcherError);
    }
    undici.setGlobalDispatcher(dispatcher);
    undici.install?.();
    return true;
  } catch {
    return false;
  }
}

export function readEmbeddedPiSdkVersion(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("@earendil-works/pi-coding-agent/package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // ignore
  }
  return null;
}

export interface ParsedPiAcpCliArgs {
  version: boolean;
  agentDir: string;
  sessionDir?: string;
  mcpExposure: PiMcpExposure;
  directMcpTools: string[];
  bypassPermissions: boolean;
  readOnly: boolean;
  roleProfiles?: PiRoleProfiles;
}

function parseRoleProfilesArg(raw: string): PiRoleProfiles | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let jsonText = trimmed;
  if (!trimmed.startsWith("{") && existsSync(trimmed)) {
    try {
      jsonText = readFileSync(trimmed, "utf-8").replace(/^\uFEFF/, "");
    } catch {
      return undefined;
    }
  }
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    const validated = PiRoleProfilesSchema.safeParse(parsed);
    return validated.success ? validated.data : undefined;
  } catch {
    return undefined;
  }
}

const VALID_EXPOSURES = new Set<string>(["deferred", "direct", "codemode"]);

export function parsePiAcpCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedPiAcpCliArgs {
  let version = false;
  let agentDir = env.PI_CODING_AGENT_DIR?.trim() || "";
  let sessionDir: string | undefined;
  let mcpExposure: PiMcpExposure = "deferred";
  const directMcpTools: string[] = [];
  let bypassPermissions = false;
  let readOnly = false;
  let roleProfiles: PiRoleProfiles | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--version" || arg === "-v") {
      version = true;
      continue;
    }
    if (arg === "--bypass-permissions") {
      bypassPermissions = true;
      continue;
    }
    if (arg === "--read-only") {
      readOnly = true;
      continue;
    }
    if (arg === "--agent-dir" && i + 1 < argv.length) {
      agentDir = argv[++i]!.trim();
      continue;
    }
    if (arg.startsWith("--agent-dir=")) {
      agentDir = arg.slice("--agent-dir=".length).trim();
      continue;
    }
    if (arg === "--session-dir" && i + 1 < argv.length) {
      sessionDir = argv[++i]!.trim();
      continue;
    }
    if (arg.startsWith("--session-dir=")) {
      sessionDir = arg.slice("--session-dir=".length).trim();
      continue;
    }
    if (arg === "--mcp-exposure" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (VALID_EXPOSURES.has(val)) {
        mcpExposure = val as PiMcpExposure;
      }
      continue;
    }
    if (arg.startsWith("--mcp-exposure=")) {
      const val = arg.slice("--mcp-exposure=".length).trim().toLowerCase();
      if (VALID_EXPOSURES.has(val)) {
        mcpExposure = val as PiMcpExposure;
      }
      continue;
    }
    if (arg === "--mcp-direct-tools" && i + 1 < argv.length) {
      for (const item of argv[++i]!.split(",")) {
        const trimmed = item.trim();
        if (trimmed) directMcpTools.push(trimmed);
      }
      continue;
    }
    if (arg.startsWith("--mcp-direct-tools=")) {
      for (const item of arg.slice("--mcp-direct-tools=".length).split(",")) {
        const trimmed = item.trim();
        if (trimmed) directMcpTools.push(trimmed);
      }
      continue;
    }
    if (arg === "--role-profiles" && i + 1 < argv.length) {
      roleProfiles = parseRoleProfilesArg(argv[++i]!);
      continue;
    }
    if (arg.startsWith("--role-profiles=")) {
      roleProfiles = parseRoleProfilesArg(arg.slice("--role-profiles=".length));
      continue;
    }
  }

  const resolvedAgentDir = agentDir
    ? resolve(agentDir)
    : resolve(join(homedir(), ".nous", "providers", "pi"));

  return {
    version,
    agentDir: resolvedAgentDir,
    ...(sessionDir ? { sessionDir: resolve(sessionDir) } : {}),
    mcpExposure,
    directMcpTools: [...new Set(directMcpTools)],
    // Fail-closed: --read-only always takes precedence over --bypass-permissions
    bypassPermissions: readOnly ? false : bypassPermissions,
    readOnly,
    ...(roleProfiles ? { roleProfiles } : {}),
  };
}

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(argv1);
    if (selfPath === entryPath) return true;
  } catch {
    // Fall back to basename check
  }
  const base = basename(argv1).toLowerCase();
  return base === "cli.js" || base === "cli.ts" || base === "nous-pi-acp" || base === "nous-pi-acp.cmd";
}

async function main(): Promise<void> {
  process.env.PI_SKIP_VERSION_CHECK ??= "1";
  const parsed = parsePiAcpCliArgs(process.argv.slice(2));

  if (parsed.version) {
    const piSdkVersion = readEmbeddedPiSdkVersion();
    const suffix = piSdkVersion ? ` (@earendil-works/pi-coding-agent ${piSdkVersion})` : "";
    process.stdout.write(`nous-pi-acp ${CLI_VERSION}${suffix}\n`);
    process.exit(0);
  }

  // Enforce profile physical isolation BEFORE any Pi SDK module calls getAgentDir()
  process.env.PI_CODING_AGENT_DIR = parsed.agentDir;

  const [acp, { createPiAcpServer }] = await Promise.all([
    import("@agentclientprotocol/sdk"),
    import("./server.js"),
  ]);

  // Restore undici EnvHttpProxyAgent AFTER importing `@earendil-works/pi-coding-agent`
  // (via `./server.js`) so HTTP(S)_PROXY / NO_PROXY routing works inside OS sandboxes.
  configurePiAcpHttpProxyDispatcher();

  const { app, disposeAll } = createPiAcpServer({
    agentDir: parsed.agentDir,
    sessionDir: parsed.sessionDir,
    mcpExposure: parsed.mcpExposure,
    directMcpTools: parsed.directMcpTools,
    bypassPermissions: parsed.bypassPermissions,
    readOnly: parsed.readOnly,
    ...(parsed.roleProfiles ? { roleProfiles: parsed.roleProfiles } : {}),
  });

  const output = Writable.toWeb(process.stdout);
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(output, input);
  const conn = app.connect(stream);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      conn.close();
    } catch {
      // ignore
    }
    await disposeAll();
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  await conn.closed;
  await shutdown();
}

if (isExecutedDirectly()) {
  void main().catch((err) => {
    process.stderr.write(
      `nous-pi-acp fatal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  });
}
