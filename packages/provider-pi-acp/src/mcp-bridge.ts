import type * as acp from "@agentclientprotocol/sdk";
import type {
  ExtensionAPI,
  ExtensionFactory,
  McpExposure,
  McpServerConfig,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks whether a JSON Schema property accepts string values and should have
 * empty-string (`""`) placeholders stripped when the property is optional.
 *
 * Respects explicit `minLength === 0` opt-in so schemas that intentionally accept
 * empty strings on an optional property are left untouched.
 */
function isStrippableOptionalStringSchema(propSchema: Record<string, unknown>): boolean {
  if (propSchema.minLength === 0) {
    return false;
  }
  if (Array.isArray(propSchema.enum) && propSchema.enum.includes("")) {
    return false;
  }
  if (propSchema.type === "string") {
    return true;
  }
  if (Array.isArray(propSchema.type) && propSchema.type.includes("string")) {
    return true;
  }
  const unionBranches = Array.isArray(propSchema.anyOf)
    ? propSchema.anyOf
    : Array.isArray(propSchema.oneOf)
      ? propSchema.oneOf
      : undefined;
  if (unionBranches) {
    let hasStringBranch = false;
    for (const branch of unionBranches) {
      if (!isPlainRecord(branch)) continue;
      if (
        (branch.minLength === 0 || (Array.isArray(branch.enum) && branch.enum.includes(""))) &&
        (branch.type === "string" || (Array.isArray(branch.type) && branch.type.includes("string")))
      ) {
        return false;
      }
      if (isStrippableOptionalStringSchema(branch)) {
        hasStringBranch = true;
      }
    }
    if (hasStringBranch) return true;
  }
  if (
    Array.isArray(propSchema.enum) &&
    propSchema.enum.length > 0 &&
    propSchema.enum.some((entry) => typeof entry === "string")
  ) {
    return true;
  }
  return false;
}

function resolveObjectSchemaBranch(schema: Record<string, unknown>): Record<string, unknown> | null {
  if (isPlainRecord(schema.properties)) {
    return schema;
  }
  const unionBranches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (unionBranches) {
    for (const branch of unionBranches) {
      if (isPlainRecord(branch) && isPlainRecord(branch.properties)) {
        return branch;
      }
    }
  }
  return null;
}

/**
 * Strips empty-string (`""`) values for non-required string properties declared in an MCP
 * tool's JSON Schema (`inputSchema`), recursing into nested object properties and arrays of
 * objects (e.g. `tasks[]`, `targets[]`, `race`).
 *
 * Strict-schema tool callers (such as OpenAI Responses models) routinely populate every
 * optional string property with `""`, which can break downstream enum/minLength/Zod checks.
 *
 * Guarantees:
 * - Required properties are NEVER stripped (even if `""`).
 * - Non-empty strings and non-string values are NEVER stripped.
 * - Optional properties declaring explicit `minLength: 0` or `enum` containing `""` are preserved.
 * - Free-form object properties without declared `properties` (e.g. arbitrary `inputs` maps) are preserved.
 * - Returns the original reference unchanged when nothing is modified.
 */
export function sanitizeMcpToolParams(params: unknown, inputSchema: unknown): unknown {
  if (!isPlainRecord(inputSchema)) {
    return params;
  }

  if (Array.isArray(params)) {
    const itemSchema = isPlainRecord(inputSchema.items) ? inputSchema.items : null;
    if (!itemSchema) return params;
    let changed = false;
    const next = params.map((entry) => {
      const sanitized = sanitizeMcpToolParams(entry, itemSchema);
      if (sanitized !== entry) changed = true;
      return sanitized;
    });
    return changed ? next : params;
  }

  if (!isPlainRecord(params)) {
    return params;
  }

  const objectSchema = resolveObjectSchemaBranch(inputSchema);
  if (!objectSchema || !isPlainRecord(objectSchema.properties)) {
    return params;
  }

  const properties = objectSchema.properties as Record<string, unknown>;
  const required = new Set<string>(
    Array.isArray(objectSchema.required)
      ? objectSchema.required.filter((k): k is string => typeof k === "string")
      : [],
  );

  let changed = false;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(params)) {
    const propSchema = properties[key];
    if (
      !required.has(key) &&
      value === "" &&
      isPlainRecord(propSchema) &&
      isStrippableOptionalStringSchema(propSchema)
    ) {
      changed = true;
      continue;
    }
    const nextValue = isPlainRecord(propSchema) ? sanitizeMcpToolParams(value, propSchema) : value;
    if (nextValue !== value) {
      changed = true;
    }
    out[key] = nextValue;
  }

  return changed ? out : params;
}

const SANITIZED_MCP_TOOL_BRAND = Symbol("nous.sanitizedMcpTool");

/**
 * Wraps a Pi SDK MCP `ToolDefinition` so optional `""` string parameters are stripped both
 * before Pi's schema validation (`prepareArguments`) and before upstream MCP `tools/call`
 * execution (`execute`). Idempotent when an extension re-registers a tool definition.
 */
export function wrapMcpToolDefinition<T extends ToolDefinition<any, any, any>>(definition: T): T {
  if ((definition as unknown as Record<PropertyKey, unknown>)[SANITIZED_MCP_TOOL_BRAND] === true) {
    return definition;
  }
  const basePrepare = definition.prepareArguments;
  const baseExecute = definition.execute;
  const schema = definition.parameters;

  const wrapped: T = {
    ...definition,
    prepareArguments: (rawArgs: unknown) => {
      const prepared = basePrepare ? basePrepare(rawArgs) : rawArgs;
      return sanitizeMcpToolParams(prepared, schema) as typeof prepared;
    },
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      const sanitized = sanitizeMcpToolParams(params, schema) as typeof params;
      return baseExecute(toolCallId, sanitized, signal, onUpdate, ctx);
    },
  };
  Object.defineProperty(wrapped, SANITIZED_MCP_TOOL_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return wrapped;
}

/**
 * Wraps Pi SDK's MCP `ExtensionFactory` so every MCP tool registered via `pi.registerTool(...)`
 * automatically sanitizes optional empty-string (`""`) parameters against its MCP `inputSchema`
 * before validation and upstream `tools/call` dispatch.
 */
export function wrapMcpExtensionFactory(factory: ExtensionFactory): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const originalRegisterTool = pi.registerTool.bind(pi);
    const wrappedPi: ExtensionAPI = Object.create(pi, {
      registerTool: {
        value: ((tool: ToolDefinition<any, any, any>) =>
          originalRegisterTool(wrapMcpToolDefinition(tool))) as ExtensionAPI["registerTool"],
        configurable: true,
        writable: true,
      },
    });
    return factory(wrappedPi);
  };
}
