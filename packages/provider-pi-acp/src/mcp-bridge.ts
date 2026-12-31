import type * as acp from "@agentclientprotocol/sdk";
import type { McpExposure, McpServerConfig } from "@earendil-works/pi-coding-agent";
import type { PiMcpExposure } from "@nous/protocol";
import { isVerifiedHubMcpServer } from "./permission-bridge.js";

/**
 * Default per-tool MCP timeout (seconds) for provenance-verified Nous Hub ControlledToolGateway
 * servers so long-running human L2 approvals and `nous_ask_decision` prompts do not abort at
 * Pi SDK's 60-second default.
 */
export const DEFAULT_HUB_MCP_TIMEOUT_SECONDS = 1800;

export const DEFAULT_DEFERRED_DIRECT_MCP_TOOLS: readonly string[] = [
  "nous_memory_read",
  "nous_knowledge_load_skill",
  "nous_ask_decision",
  "nous_knowledge_search",
  "nous_mobile_script",
  "nous_mobile_snapshot",
  "nous_mobile_screenshot",
  "nous_computer_script",
  "nous_computer_screenshot",
  "nous_browser_open",
  "nous_browser_act",
  "nous_browser_inspect",
  "nous_cua_ground_visual",
];

export const DEFAULT_CODEMODE_DIRECT_MCP_TOOLS: readonly string[] = [
  "nous_ask_decision",
  "nous_browser_request_takeover",
];

export interface PiMcpBridgeOptions {
  mcpExposure: PiMcpExposure;
  directMcpTools?: readonly string[];
  /** Optional override for provenance-verified Hub MCP server tool timeout (in seconds, default 1800). */
  hubMcpTimeoutSeconds?: number;
  /** Optional explicit per-tool timeout (in seconds) for non-Hub MCP servers; omitted keeps Pi SDK default. */
  defaultMcpTimeoutSeconds?: number;
}

/**
 * Escapes an ACP-supplied literal string so Pi 1.12 SDK's `resolveConfigValueOrThrow` /
 * `resolveHeadersOrThrow` evaluates it back to the exact original literal without executing
 * `!cmd` shell commands or expanding `$VAR` / `${VAR}` environment variables.
 *
 * Matches Pi's `parseConfigValueReference` / `parseConfigValueTemplate` escape syntax:
 * - Every `$` becomes `$$`
 * - A leading `!` becomes `$!`
 */
export function escapePiConfigLiteral(value: string): string {
  let escaped = value.replaceAll("$", () => "$$");
  if (escaped.startsWith("!")) {
    escaped = `$${escaped}`;
  }
  return escaped;
}

function resolvePositiveTimeoutSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  return undefined;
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

export type PiMcpServerConfig =
  | McpServerConfig
  | (Omit<Extract<McpServerConfig, { url: string }>, "type"> & { type: "sse" });

/**
 * Converts an ACP `McpServer` entry into a Pi 1.12 in-memory `McpServerConfig`.
 *
 * Security & reliability invariants:
 * - Credentials (`Authorization: Bearer ...` headers, env vars) stay strictly in memory.
 * - NEVER writes `mcp.json` or temporary credential files to disk.
 * - Escapes every header and env value via `escapePiConfigLiteral` so `!cmd` and `$VAR`
 *   in ACP-provided values can never execute commands or expand environment variables.
 * - Provenance-verified Nous Hub HTTP MCP servers receive a generous timeout (`>= 1800s` default)
 *   so human L2 approvals and `nous_ask_decision` waits do not time out at Pi's 60s default.
 * - Preserves `type: "sse"` when incoming ACP `McpServer` explicitly specifies `type === "sse"`.
 */
export function convertAcpMcpServerToPiConfig(
  srv: acp.McpServer,
  opts: PiMcpBridgeOptions,
): { name: string; config: PiMcpServerConfig } | null {
  const raw = srv as unknown as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;

  const exposure: McpExposure = opts.mcpExposure;
  const toolExposure = buildToolExposureMap(opts.mcpExposure, opts.directMcpTools);
  const explicitRawTimeout = resolvePositiveTimeoutSeconds(raw.timeout);

  if (typeof raw.url === "string" && raw.url.trim().length > 0) {
    const url = raw.url.trim();
    const transportType: "http" | "sse" =
      typeof raw.type === "string" && raw.type.trim().toLowerCase() === "sse" ? "sse" : "http";
    const rawHeaders: Record<string, string> = {};
    const escapedHeaders: Record<string, string> = {};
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
            const hVal = (h as { value: string }).value;
            rawHeaders[hName] = hVal;
            escapedHeaders[hName] = escapePiConfigLiteral(hVal);
          }
        }
      }
    } else if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
      for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
        if (typeof v === "string") {
          rawHeaders[k] = v;
          escapedHeaders[k] = escapePiConfigLiteral(v);
        }
      }
    }

    const isVerifiedHub = isVerifiedHubMcpServer(name, {
      type: transportType,
      url,
      headers: rawHeaders,
    });
    const timeout = isVerifiedHub
      ? (resolvePositiveTimeoutSeconds(opts.hubMcpTimeoutSeconds) ??
        explicitRawTimeout ??
        DEFAULT_HUB_MCP_TIMEOUT_SECONDS)
      : (explicitRawTimeout ?? resolvePositiveTimeoutSeconds(opts.defaultMcpTimeoutSeconds));

    const config: PiMcpServerConfig = {
      type: transportType,
      url,
      enabled: true,
      exposure,
      ...(timeout !== undefined ? { timeout } : {}),
      ...(Object.keys(escapedHeaders).length > 0 ? { headers: escapedHeaders } : {}),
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
          if (eName) env[eName] = escapePiConfigLiteral((e as { value: string }).value);
        }
      }
    } else if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = escapePiConfigLiteral(v);
      }
    }

    const timeout =
      explicitRawTimeout ?? resolvePositiveTimeoutSeconds(opts.defaultMcpTimeoutSeconds);

    const config: McpServerConfig = {
      type: "stdio",
      command: raw.command.trim(),
      args,
      enabled: true,
      exposure,
      ...(timeout !== undefined ? { timeout } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(toolExposure ? { toolExposure } : {}),
    };
    return { name, config };
  }

  return null;
}
