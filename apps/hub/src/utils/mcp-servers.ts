import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { GuardrailError, type BotRecord } from "@nous/core-engine";
import {
  isBlockedMcpIpAddress,
  isReservedMcpServerName,
  MASKED_MCP_SECRET_VALUE,
  maskMcpServerSecrets,
  McpServerConfigSchema,
  validateMcpServerUrl,
  validateStdioMcpCommand,
  type McpServerConfig,
  type McpServerProbeResult,
  type SanitizedMcpServerConfig,
} from "@nous/protocol";

export type SanitizedBotRecord = Omit<BotRecord, "mcpServers"> & {
  mcpServers: SanitizedMcpServerConfig[];
};

/**
 * Returns a safe API representation of a Bot where sensitive external MCP `env` / `headers`
 * values are masked and accompanied by `maskedEnvKeys` / `maskedHeaderKeys`.
 */
export function sanitizeBotForApiResponse(bot: BotRecord): SanitizedBotRecord {
  return {
    ...bot,
    mcpServers: (bot.mcpServers ?? []).map((srv) => maskMcpServerSecrets(srv)),
  };
}

/**
 * Restores stored secret values for incoming MCP server `env` / `headers` entries whose value
 * equals the masked sentinel (`MASKED_MCP_SECRET_VALUE`), so editing unrelated fields in UI
 * never clobbers persisted secrets.
 */
export function hydrateMaskedMcpServer(
  incoming: McpServerConfig,
  existingServers: readonly McpServerConfig[],
): McpServerConfig {
  const match = existingServers.find(
    (s) =>
      s.type === incoming.type &&
      s.name.trim().toLowerCase() === incoming.name.trim().toLowerCase(),
  );
  if (!match) return incoming;

  if (
    (incoming.type === "http" || incoming.type === "sse") &&
    (match.type === "http" || match.type === "sse")
  ) {
    const existingByKey = new Map(match.headers.map((h) => [h.name, h.value]));
    return {
      ...incoming,
      headers: incoming.headers.map((h) =>
        h.value === MASKED_MCP_SECRET_VALUE && existingByKey.has(h.name)
          ? { name: h.name, value: existingByKey.get(h.name)! }
          : h,
      ),
    };
  }

  if (incoming.type === "stdio" && match.type === "stdio") {
    const existingByKey = new Map(match.env.map((e) => [e.name, e.value]));
    return {
      ...incoming,
      env: incoming.env.map((e) =>
        e.value === MASKED_MCP_SECRET_VALUE && existingByKey.has(e.name)
          ? { name: e.name, value: existingByKey.get(e.name)! }
          : e,
      ),
    };
  }

  return incoming;
}

export function hydrateMaskedMcpServers(
  incoming: readonly McpServerConfig[],
  existingServers: readonly McpServerConfig[],
): McpServerConfig[] {
  return incoming.map((srv) => hydrateMaskedMcpServer(srv, existingServers));
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === "win32") {
      accessSync(filePath, fsConstants.F_OK);
    } else {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform executable resolver using `PATH` (and `PATHEXT` on Windows) with zero shell spawning.
 */
export function resolveExecutableOnPath(command: string): string | null {
  const clean = command.trim();
  if (!clean) return null;

  const isWin = process.platform === "win32";
  const pathExts = isWin
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim())
        .filter(Boolean)
    : [""];

  const hasExplicitDir = clean.includes("/") || clean.includes("\\") || isAbsolute(clean);
  if (hasExplicitDir) {
    if (isExecutableFile(clean)) return clean;
    if (isWin && !extname(clean)) {
      for (const ext of pathExts) {
        const candidate = `${clean}${ext.toLowerCase()}`;
        if (isExecutableFile(candidate)) return candidate;
      }
    }
    return null;
  }

  const rawPath = process.env.PATH ?? "";
  const dirs = rawPath.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const direct = join(dir, clean);
    if (isExecutableFile(direct)) return direct;
    if (isWin && !extname(clean)) {
      for (const ext of pathExts) {
        const candidate = join(dir, `${clean}${ext}`);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

async function assertUrlSafeForProbe(urlStr: string): Promise<URL> {
  const check = validateMcpServerUrl(urlStr);
  if (!check.ok) {
    throw new GuardrailError("UNSAFE_MCP_SERVER_URL", check.error);
  }
  const hostname = check.url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(hostname) === 0 && hostname !== "localhost") {
    try {
      const records = await dnsLookup(hostname, { all: true });
      for (const rec of records) {
        if (isBlockedMcpIpAddress(rec.address)) {
          throw new GuardrailError(
            "UNSAFE_MCP_SERVER_URL",
            `Hostname "${hostname}" resolved to blocked link-local or cloud metadata IP "${rec.address}"`,
          );
        }
      }
    } catch (err) {
      if (err instanceof GuardrailError) throw err;
      // Let actual fetch surface DNS resolution failure cleanly in probe result
    }
  }
  return check.url;
}

function buildCustomHeaders(entries: ReadonlyArray<{ name: string; value: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of entries) {
    const k = h.name.trim();
    if (!k) continue;
    out[k] = h.value;
  }
  return out;
}

/**
 * Safely validates and probes an external MCP server (`http`, `sse`, or `stdio`).
 * Throws `GuardrailError` on policy violations (reserved `"nous-hub"`, SSRF URL, shell injection);
 * returns `{ ok: false, ... }` for reachability / auth / missing-binary issues.
 */
export async function probeMcpServer(
  rawServer: McpServerConfig,
  opts?: { timeoutMs?: number; nodeOnline?: boolean; targetNodeId?: string },
): Promise<McpServerProbeResult> {
  const parsed = McpServerConfigSchema.safeParse(rawServer);
  if (!parsed.success) {
    throw new GuardrailError(
      "INVALID_MCP_SERVERS",
      parsed.error.issues.map((i) => `${i.path.join(".") || "server"}: ${i.message}`).join("; "),
    );
  }
  const server = parsed.data;
  const cleanName = server.name.trim();
  if (isReservedMcpServerName(cleanName)) {
    throw new GuardrailError(
      "RESERVED_MCP_SERVER_NAME",
      `MCP server name "${cleanName}" is reserved for Nous Hub built-in tools (names matching "nous-hub", "nous-hub-*", or "nous-hub_*" are reserved)`,
    );
  }

  const startedAt = Date.now();
  const timeoutMs = opts?.timeoutMs ?? 5_000;

  if (server.type === "stdio") {
    const cmdCheck = validateStdioMcpCommand(server.command);
    if (!cmdCheck.ok) {
      throw new GuardrailError("UNSAFE_MCP_COMMAND", cmdCheck.error);
    }
    const resolvedPath = resolveExecutableOnPath(cmdCheck.command);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (resolvedPath) {
      return {
        ok: true,
        type: "stdio",
        name: cleanName,
        latencyMs,
        resolvedPath,
        message: `Executable resolved at ${resolvedPath}`,
      };
    }
    const nodeNote =
      opts?.targetNodeId && opts.nodeOnline === false
        ? ` (target node "${opts.targetNodeId}" is currently offline)`
        : "";
    return {
      ok: false,
      type: "stdio",
      name: cleanName,
      latencyMs,
      message: `Executable "${cmdCheck.command}" was not found in PATH${nodeNote}`,
    };
  }

  // HTTP / SSE probe
  const safeUrl = await assertUrlSafeForProbe(server.url);
  const customHeaders = buildCustomHeaders(server.headers);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const checkRedirectSafety = async (res: Response) => {
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (loc) {
        const resolvedRedirect = new URL(loc, safeUrl).toString();
        await assertUrlSafeForProbe(resolvedRedirect);
      }
    }
  };

  try {
    let res: Response;
    let serverInfoLabel = "";

    if (server.type === "http") {
      res = await fetch(safeUrl.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...customHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "nous-probe",
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "nous-hub-probe", version: "1.0.0" },
          },
        }),
        redirect: "manual",
        signal: controller.signal,
      });
      await checkRedirectSafety(res);

      // If endpoint does not accept MCP POST initialize (e.g. simple health/HEAD endpoint), try HEAD
      if (res.status === 404 || res.status === 405 || res.status === 406 || res.status === 501) {
        await res.body?.cancel().catch(() => undefined);
        res = await fetch(safeUrl.toString(), {
          method: "HEAD",
          headers: customHeaders,
          redirect: "manual",
          signal: controller.signal,
        });
        await checkRedirectSafety(res);
      } else if (res.ok) {
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("application/json")) {
          try {
            const json = (await res.json()) as {
              result?: { serverInfo?: { name?: string; version?: string } };
            };
            const info = json?.result?.serverInfo;
            if (info?.name) {
              serverInfoLabel = info.version ? ` (${info.name} ${info.version})` : ` (${info.name})`;
            }
          } catch {
            // Non-JSON 2xx body is still reachable
          }
        } else {
          await res.body?.cancel().catch(() => undefined);
        }
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
    } else {
      // SSE endpoint: try HEAD first, fallback to GET with immediate body cancel once headers arrive
      res = await fetch(safeUrl.toString(), {
        method: "HEAD",
        headers: {
          accept: "text/event-stream",
          ...customHeaders,
        },
        redirect: "manual",
        signal: controller.signal,
      });
      await checkRedirectSafety(res);
      await res.body?.cancel().catch(() => undefined);

      if (res.status === 405 || res.status === 501) {
        res = await fetch(safeUrl.toString(), {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            ...customHeaders,
          },
          redirect: "manual",
          signal: controller.signal,
        });
        await checkRedirectSafety(res);
        await res.body?.cancel().catch(() => undefined);
      }
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const statusCode = res.status;

    if (statusCode >= 200 && statusCode < 300) {
      return {
        ok: true,
        type: server.type,
        name: cleanName,
        latencyMs,
        statusCode,
        message: `Connected (HTTP ${statusCode})${serverInfoLabel}`,
      };
    }
    if (statusCode === 401 || statusCode === 403) {
      return {
        ok: false,
        type: server.type,
        name: cleanName,
        latencyMs,
        statusCode,
        message: `Authentication required or forbidden (HTTP ${statusCode})`,
      };
    }
    return {
      ok: false,
      type: server.type,
      name: cleanName,
      latencyMs,
      statusCode,
      message: `Endpoint returned HTTP ${statusCode}`,
    };
  } catch (err) {
    if (err instanceof GuardrailError) throw err;
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      type: server.type,
      name: cleanName,
      latencyMs,
      message: isAbort
        ? `Probe timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
