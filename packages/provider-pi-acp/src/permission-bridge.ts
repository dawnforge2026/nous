import * as acp from "@agentclientprotocol/sdk";
import { resolve } from "node:path";

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export interface StructuredToolMeta {
  kind: AcpToolKind;
  title: string;
  rawInput: Record<string, unknown>;
  locations?: Array<{ path: string; line?: number }>;
}

const HUB_MCP_SERVER_NAME_RE = /^nous[_-]hub(?:_[a-f0-9]+)?$/i;
const HUB_MCP_SESSION_PATH_RE = /\/mcp\/v1\/sessions\/[^/?#]+\/?$/;

/**
 * Normalizes an MCP server name into Pi's `mcp__<namespace>__<tool>` server segment
 * (matching `@earendil-works/pi-mcp` `createMcpToolName`).
 */
export function normalizeMcpServerNamespace(serverName: string): string {
  return serverName.trim().replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();
}

/**
 * Extracts the normalized server namespace segment from a Pi MCP tool name (`mcp__<server>__<tool>`).
 */
export function extractMcpToolServerNamespace(toolName: string): string | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (!match?.[1]) return null;
  return match[1].toLowerCase();
}

/**
 * Verifies provenance of an incoming ACP MCP server config as a genuine Nous Hub
 * ControlledToolGateway session endpoint:
 * - HTTP transport with parseable `http:`/`https:` URL
 * - Reserved Hub server name pattern (`nous_hub`, `nous-hub`, or `nous-hub_<hex>`)
 * - URL pathname matches `/mcp/v1/sessions/<sessionId>`
 * - Includes an `Authorization: Bearer <token>` header
 */
export function isVerifiedHubMcpServer(
  serverName: string,
  config: { type?: string; url?: string; headers?: Record<string, string> },
): boolean {
  const trimmedName = serverName.trim();
  if (!HUB_MCP_SERVER_NAME_RE.test(trimmedName)) return false;
  if (config.type !== "http" || typeof config.url !== "string" || !config.url.trim()) {
    return false;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.url.trim());
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return false;
  }
  if (!HUB_MCP_SESSION_PATH_RE.test(parsedUrl.pathname)) {
    return false;
  }
  const headers = config.headers ?? {};
  const authValue = Object.entries(headers).find(
    ([k]) => k.toLowerCase() === "authorization",
  )?.[1];
  return typeof authValue === "string" && /^Bearer\s+\S+/i.test(authValue.trim());
}

/**
 * Matches Pi-registered MCP tools belonging to Nous Hub's ControlledToolGateway
 * (e.g. `mcp__nous_hub__nous_memory_read` or `mcp__nous_hub_a1b2c3__...`).
 * When `verifiedHubServerNamespaces` is supplied, strictly requires the tool's server
 * namespace to belong to a provenance-verified Hub session MCP server.
 */
export function isHubControlledMcpTool(
  toolName: string,
  verifiedHubServerNamespaces?: ReadonlySet<string>,
): boolean {
  const ns = extractMcpToolServerNamespace(toolName);
  if (!ns) return false;
  if (verifiedHubServerNamespaces) {
    return verifiedHubServerNamespaces.has(ns);
  }
  return HUB_MCP_SERVER_NAME_RE.test(ns);
}

/**
 * Internal Pi meta-discovery tools whose sandboxed execution delegates all real
 * tool invocations back through Pi's `tool_call` hook (so nested `bash`/`edit`/`write`/`read`
 * calls are still individually intercepted by ACP `requestPermission`).
 */
export function isInternalDiscoveryTool(toolName: string): boolean {
  return toolName === "tool_search" || toolName === "codemode";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function extractEditPairs(
  input: Record<string, unknown>,
): Array<{ oldText: string; newText: string }> {
  const out: Array<{ oldText: string; newText: string }> = [];
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { oldText?: unknown }).oldText === "string" &&
        typeof (item as { newText?: unknown }).newText === "string"
      ) {
        out.push({
          oldText: (item as { oldText: string }).oldText,
          newText: (item as { newText: string }).newText,
        });
      }
    }
  }
  if (typeof input.oldText === "string" && typeof input.newText === "string") {
    out.push({ oldText: input.oldText, newText: input.newText });
  }
  return out;
}

/**
 * Normalizes Pi tool invocations into exact structured ACP `kind`, `title`,
 * `locations`, and `rawInput` payloads for both `session/request_permission`
 * and `session/update` (`tool_call` / `tool_call_update`).
 */
export function buildStructuredToolMeta(
  toolName: string,
  rawInputValue: unknown,
  cwd: string,
): StructuredToolMeta {
  const input = asRecord(rawInputValue);
  const lower = toolName.toLowerCase();

  if (lower === "bash" || lower === "powershell") {
    const command = typeof input.command === "string" ? input.command : "";
    const shortCmd = command.replace(/\s+/g, " ").trim().slice(0, 80);
    return {
      kind: "execute",
      title: shortCmd ? `${toolName}: ${shortCmd}` : toolName,
      rawInput: {
        command,
        ...(typeof input.timeout === "number" ? { timeout: input.timeout } : {}),
      },
    };
  }

  if (lower === "edit") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolve(cwd, rawPath) : "";
    const edits = extractEditPairs(input);
    const first = edits[0];
    return {
      kind: "edit",
      title: rawPath ? `edit ${rawPath}` : "edit",
      rawInput: {
        path: rawPath,
        oldText: first?.oldText ?? (typeof input.oldText === "string" ? input.oldText : ""),
        newText: first?.newText ?? (typeof input.newText === "string" ? input.newText : ""),
        ...(edits.length > 0 ? { edits } : {}),
      },
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  if (lower === "write") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolve(cwd, rawPath) : "";
    const content = typeof input.content === "string" ? input.content : "";
    return {
      kind: "edit",
      title: rawPath ? `write ${rawPath}` : "write",
      rawInput: {
        path: rawPath,
        content,
      },
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  if (lower === "read") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolve(cwd, rawPath) : "";
    return {
      kind: "read",
      title: rawPath ? `read ${rawPath}` : "read",
      rawInput: {
        path: rawPath,
        ...(typeof input.offset === "number" ? { offset: input.offset } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
      },
      ...(absPath
        ? {
            locations: [
              {
                path: absPath,
                ...(typeof input.offset === "number" ? { line: input.offset } : {}),
              },
            ],
          }
        : {}),
    };
  }

  if (lower === "grep" || lower === "find" || lower === "ls" || lower === "tool_search") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolve(cwd, rawPath) : "";
    return {
      kind: "search",
      title: rawPath ? `${toolName} ${rawPath}` : toolName,
      rawInput: input,
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  return {
    kind: "other",
    title: toolName,
    rawInput: input,
  };
}

export interface PermissionRequestResult {
  allowed: boolean;
  reason?: string;
}

const DEFAULT_PERMISSION_OPTIONS: acp.PermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];

/**
 * Requests interactive/policy permission from the ACP client (`session/request_permission`)
 * before Pi executes a tool call. Any rejection, cancellation, or error blocks execution.
 */
export async function requestAcpToolPermission(params: {
  client: acp.AgentContext;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  cwd: string;
  signal?: AbortSignal;
}): Promise<PermissionRequestResult> {
  if (params.signal?.aborted) {
    return { allowed: false, reason: "Turn aborted before tool permission was granted" };
  }

  const meta = buildStructuredToolMeta(params.toolName, params.input, params.cwd);

  let onAbort: (() => void) | undefined;
  try {
    const reqPromise: Promise<acp.RequestPermissionResponse> = params.client.request(
      acp.methods.client.session.requestPermission,
      {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: params.toolCallId,
          title: meta.title,
          kind: meta.kind,
          status: "pending",
          rawInput: meta.rawInput,
          ...(meta.locations ? { locations: meta.locations } : {}),
        },
        options: DEFAULT_PERMISSION_OPTIONS,
      },
    );
    const resp = params.signal
      ? await Promise.race([
          reqPromise,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("Turn aborted while awaiting tool permission"));
            if (params.signal!.aborted) {
              onAbort();
            } else {
              params.signal!.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ])
      : await reqPromise;

    const outcome = resp?.outcome;
    if (
      outcome &&
      outcome.outcome === "selected" &&
      (outcome.optionId === "allow_once" || outcome.optionId === "allow_always")
    ) {
      return { allowed: true };
    }

    if (outcome?.outcome === "cancelled") {
      return { allowed: false, reason: `Permission cancelled for ${params.toolName}` };
    }

    return { allowed: false, reason: `Permission rejected for ${params.toolName}` };
  } catch (err) {
    return {
      allowed: false,
      reason: `Permission request failed for ${params.toolName}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  } finally {
    if (onAbort && params.signal) {
      params.signal.removeEventListener("abort", onAbort);
    }
  }
}
