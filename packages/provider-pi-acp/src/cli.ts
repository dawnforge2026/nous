#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { PiMcpExposure } from "@nous/protocol";

export const CLI_VERSION = "0.9.0";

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
    bypassPermissions,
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

  const { app, disposeAll } = createPiAcpServer({
    agentDir: parsed.agentDir,
    sessionDir: parsed.sessionDir,
    mcpExposure: parsed.mcpExposure,
    directMcpTools: parsed.directMcpTools,
    bypassPermissions: parsed.bypassPermissions,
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
