import type * as acp from "@agentclientprotocol/sdk";
import type { McpExposure, McpServerConfig } from "@earendil-works/pi-coding-agent";
import type { PiMcpExposure } from "@nous/protocol";

export const DEFAULT_DEFERRED_DIRECT_MCP_TOOLS: readonly string[] = [
  "nous_memory_read",
  "nous_knowledge_load_skill",
  "nous_ask_decision",
  "nous_knowledge_search",
];

export const DEFAULT_CODEMODE_DIRECT_MCP_TOOLS: readonly string[] = [
  "nous_ask_decision",
  "nous_browser_request_takeover",
];

export interface PiMcpBridgeOptions {
  mcpExposure: PiMcpExposure;
  directMcpTools?: readonly string[];
}

export function normalizeDirectMcpTools(
  mcpExposure: PiMcpExposure,
  directMcpTools?: readonly string[],
): string[] {
  if (mcpExposure === "direct") return [];
  const custom = (directMcpTools ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (custom.length > 0) {
    return [...new Set(custom)];
  }
  return mcpExposure === "codemode"
    ? [...DEFAULT_CODEMODE_DIRECT_MCP_TOOLS]
    : [...DEFAULT_DEFERRED_DIRECT_MCP_TOOLS];
}

function buildToolExposureMap(
  mcpExposure: PiMcpExposure,
  directMcpTools?: readonly string[],
): Record<string, McpExposure> | undefined {
  const directList = normalizeDirectMcpTools(mcpExposure, directMcpTools);
  if (directList.length === 0) return undefined;
  const map: Record<string, McpExposure> = {};
  for (const name of directList) {
    map[name] = "direct";
  }
  return map;
}

/**
 * Converts an ACP `McpServer` entry into a Pi 1.12 in-memory `McpServerConfig`.
 *
 * Security invariant:
 * - Credentials (`Authorization: Bearer ...` headers, env vars) stay strictly in memory.
 * - NEVER writes `mcp.json` or temporary credential files to disk.
 */
export function convertAcpMcpServerToPiConfig(
  srv: acp.McpServer,
  opts: PiMcpBridgeOptions,
): { name: string; config: McpServerConfig } | null {
  const raw = srv as unknown as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;

  const exposure: McpExposure = opts.mcpExposure;
  const toolExposure = buildToolExposureMap(opts.mcpExposure, opts.directMcpTools);

  if (typeof raw.url === "string" && raw.url.trim().length > 0) {
    const headers: Record<string, string> = {};
    if (Array.isArray(raw.headers)) {
      for (const h of raw.headers) {
        if (
          h &&
          typeof h === "object" &&
          typeof (h as { name?: unknown }).name === "string" &&
          typeof (h as { value?: unknown }).value === "string"
        ) {
          const hName = (h as { name: string }).name.trim();
          if (hName) {
            headers[hName] = (h as { value: string }).value;
          }
        }
      }
    } else if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
      for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
        if (typeof v === "string") headers[k] = v;
      }
    }

    const config: McpServerConfig = {
      type: "http",
      url: raw.url.trim(),
      enabled: true,
      exposure,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(toolExposure ? { toolExposure } : {}),
    };
    return { name, config };
  }

  if (typeof raw.command === "string" && raw.command.trim().length > 0) {
    const args = Array.isArray(raw.args)
      ? raw.args.filter((a): a is string => typeof a === "string")
      : [];
    const env: Record<string, string> = {};
    if (Array.isArray(raw.env)) {
      for (const e of raw.env) {
        if (
          e &&
          typeof e === "object" &&
          typeof (e as { name?: unknown }).name === "string" &&
          typeof (e as { value?: unknown }).value === "string"
        ) {
          const eName = (e as { name: string }).name.trim();
          if (eName) env[eName] = (e as { value: string }).value;
        }
      }
    } else if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = v;
      }
    }

    const config: McpServerConfig = {
      type: "stdio",
      command: raw.command.trim(),
      args,
      enabled: true,
      exposure,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(toolExposure ? { toolExposure } : {}),
    };
    return { name, config };
  }

  return null;
}
