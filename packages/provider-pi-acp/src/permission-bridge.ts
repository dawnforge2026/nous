import * as acp from "@agentclientprotocol/sdk";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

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

const SUBAGENT_OR_WORKFLOW_TOOLS: ReadonlySet<string> = new Set([
  "subagent_run",
  "subagent_send",
  "subagent_manage",
  "workflow_run",
  "workflow_scope",
]);

const SWARM_TOOLS: ReadonlySet<string> = new Set([
  "swarm_roster",
  "swarm_post",
  "swarm_wait",
  "swarm_goal",
]);

/**
 * In-process Pi Swarm orchestration tools (`swarm_roster`, `swarm_post`, `swarm_wait`, `swarm_goal`).
 * Real file/shell tool calls executed inside spawned workers still enforce monotonic parent permissions.
 */
export function isSwarmTool(toolName: string): boolean {
  return SWARM_TOOLS.has(toolName.toLowerCase());
}

/**
 * In-process subagent and QuickJS workflow orchestration tools whose child sessions
 * strictly inherit the parent's permission ceiling and route every real child tool
 * call back through `permission-bridge.ts`.
 */
export function isSubagentOrWorkflowTool(toolName: string): boolean {
  return SUBAGENT_OR_WORKFLOW_TOOLS.has(toolName.toLowerCase());
}

export function isReadOnlySubagentManageAction(input: unknown): boolean {
  const rec = asRecord(input);
  const action = typeof rec.action === "string" ? rec.action.trim().toLowerCase() : "";
  return action === "list" || action === "status" || action === "wait";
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

export interface ResolvePiToolPathOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export const PI_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "update_plan",
  "web_fetch",
  "web_search",
  "read_document",
]);

export const PI_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "edit_batch",
]);

const FILE_TOOL_NAMES = new Set([
  "read",
  "edit",
  "edit_batch",
  "write",
  "grep",
  "find",
  "ls",
  "read_document",
]);

export function isPiFileToolName(toolName: string): boolean {
  return FILE_TOOL_NAMES.has(toolName.toLowerCase());
}

export function isReadOnlyTaskManageAction(input: unknown): boolean {
  const rec = asRecord(input);
  const action = typeof rec.action === "string" ? rec.action.trim().toLowerCase() : "";
  return action === "list" || action === "status";
}

/**
 * Converts Git-Bash, MSYS, Cygwin, and WSL drive paths (`/c/...`, `/mnt/c/...`, `/cygdrive/c/...`)
 * into native Windows paths (`C:\...`), matching Pi 1.12 SDK's `normalizeWindowsShellPath`.
 */
export function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
    return filePath;
  }
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match?.[1]) {
    return filePath;
  }
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

function normalizePiPathSegment(
  input: string,
  platform: NodeJS.Platform,
  home: string,
): string {
  if (input.includes("\0")) {
    throw new Error("Path contains NUL byte");
  }
  let normalized = input;
  const pathApi = platform === "win32" ? win32 : posix;

  if (platform === "win32") {
    normalized = normalizeWindowsShellPath(normalized);
  }

  if (normalized === "~") {
    return home;
  }
  if (normalized.startsWith("~/") || (platform === "win32" && normalized.startsWith("~\\"))) {
    return pathApi.join(home, normalized.slice(2));
  }

  if (/^file:\/\//i.test(normalized)) {
    try {
      const decoded = fileURLToPath(normalized, { windows: platform === "win32" });
      if (decoded.includes("\0")) {
        throw new Error("Decoded file:// path contains NUL byte");
      }
      return decoded;
    } catch (err) {
      throw new Error(
        `Malformed file:// URL "${normalized}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return normalized;
}

/**
 * Cross-platform path resolver matching Pi 1.12 SDK's `resolvePath()` normalization:
 * - Decodes `file://` URLs via `fileURLToPath` (failing closed on malformed URLs)
 * - Expands `~`, `~/...`, and on Windows `~\...` via `homedir()`
 * - On Windows, normalizes Git-Bash/MSYS/Cygwin/WSL `/c/...`, `/mnt/c/...`, `/cygdrive/c/...`
 *   drive paths to `C:\...`
 * - Resolves relative paths against `cwd`
 */
export function resolvePiToolPath(
  rawPath: string,
  cwd: string,
  opts?: ResolvePiToolPathOptions,
): string {
  const platform = opts?.platform ?? process.platform;
  const home = opts?.homeDir ?? homedir();
  const pathApi = platform === "win32" ? win32 : posix;

  const normalizedTarget = normalizePiPathSegment(rawPath, platform, home);
  const normalizedBase = normalizePiPathSegment(cwd, platform, home);

  return pathApi.isAbsolute(normalizedTarget)
    ? pathApi.resolve(normalizedTarget)
    : pathApi.resolve(normalizedBase, normalizedTarget);
}

const PLAN_SHELL_FORBIDDEN_META_RE = /[;&|<>`$\r\n(){}\\\0]/;
const PLAN_READONLY_VERBS = new Set([
  "pwd",
  "ls",
  "dir",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "which",
  "where",
  "whoami",
  "uname",
  "date",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "fd",
  "tree",
  "diff",
  "echo",
  "find",
]);
const PLAN_GIT_READONLY_SUBCMDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "cat-file",
]);
const PLAN_GIT_SAFE_GLOBAL_FLAGS = new Set([
  "-P",
  "--no-pager",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--bare",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);
const PLAN_GIT_DANGEROUS_FLAGS = new Set([
  "--config-env",
  "--exec-path",
  "--upload-pack",
  "--ext-diff",
  "--textconv",
  "--output",
  "--git-dir",
  "--work-tree",
]);
const PLAN_GIT_BRANCH_MUTATING_FLAGS = new Set([
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "-f",
  "--delete",
  "--move",
  "--copy",
  "--force",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
]);
const PLAN_RG_DANGEROUS_FLAGS = new Set(["--pre", "--pre-glob"]);
const PLAN_FD_DANGEROUS_FLAGS = new Set(["-x", "-X", "--exec", "--exec-batch"]);
const PLAN_FIND_MUTATING_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

/**
 * Quote-aware shell word splitter for Plan-mode commands (backslash and shell
 * metacharacters are already rejected beforehand). Returns `null` on unbalanced
 * quotes so callers fail closed.
 */
function tokenizePlanShellCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let idx = 0; idx < command.length; idx += 1) {
    const ch = command[idx]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return null;
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function matchesFlagWithOptionalEquals(token: string, flags: ReadonlySet<string>): boolean {
  const lower = token.toLowerCase();
  if (flags.has(lower)) return true;
  const eqIdx = lower.indexOf("=");
  if (eqIdx > 0 && flags.has(lower.slice(0, eqIdx))) return true;
  return false;
}

function isGitBranchMutatingArg(arg: string): boolean {
  const eqIdx = arg.indexOf("=");
  const flagName = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
  if (PLAN_GIT_BRANCH_MUTATING_FLAGS.has(flagName)) return true;
  if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
    for (const ch of arg.slice(1)) {
      if (PLAN_GIT_BRANCH_MUTATING_FLAGS.has(`-${ch}`)) return true;
    }
  }
  return false;
}

/**
 * Strict fail-closed check for shell commands permitted during Plan mode (`currentModeId === "plan"`).
 * Rejects any shell metacharacters, redirections, pipes, expansions, or mutating commands;
 * permits only plain read-only inspection commands (e.g. `git status`, `git diff`, `ls`, `cat`, `rg`).
 */
export function isReadOnlyPlanShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (PLAN_SHELL_FORBIDDEN_META_RE.test(trimmed)) return false;

  const tokens = tokenizePlanShellCommand(trimmed);
  if (!tokens || tokens.length === 0) return false;

  const firstRaw = tokens[0]!;
  if (!firstRaw) return false;
  const verb = (firstRaw.split("/").pop() ?? firstRaw).toLowerCase();

  if (verb === "git") {
    for (const tok of tokens.slice(1)) {
      if (matchesFlagWithOptionalEquals(tok, PLAN_GIT_DANGEROUS_FLAGS)) {
        return false;
      }
    }

    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === "-C") {
        const dirArg = tokens[i + 1];
        if (!dirArg || dirArg.startsWith("-")) {
          return false;
        }
        i += 2;
        continue;
      }
      if (tok === "-c" || tok.startsWith("-c")) {
        return false;
      }
      if (tok.startsWith("-")) {
        if (!PLAN_GIT_SAFE_GLOBAL_FLAGS.has(tok)) {
          return false;
        }
        i += 1;
        continue;
      }
      break;
    }

    const subcmd = tokens[i]?.toLowerCase();
    if (!subcmd) return false;
    if (PLAN_GIT_READONLY_SUBCMDS.has(subcmd)) return true;
    if (subcmd === "branch") {
      const rest = tokens.slice(i + 1);
      if (rest.length === 0) return true;
      for (const arg of rest) {
        if (isGitBranchMutatingArg(arg)) return false;
        if (!arg.startsWith("-")) return false;
      }
      return true;
    }
    return false;
  }

  if (!PLAN_READONLY_VERBS.has(verb)) {
    return false;
  }

  if (verb === "rg") {
    for (const tok of tokens.slice(1)) {
      if (matchesFlagWithOptionalEquals(tok, PLAN_RG_DANGEROUS_FLAGS)) {
        return false;
      }
    }
  }

  if (verb === "fd") {
    for (const tok of tokens.slice(1)) {
      if (
        matchesFlagWithOptionalEquals(tok, PLAN_FD_DANGEROUS_FLAGS) ||
        (tok.startsWith("-") && !tok.startsWith("--") && (tok.includes("x") || tok.includes("X")))
      ) {
        return false;
      }
    }
  }

  if (verb === "find") {
    for (const tok of tokens.slice(1)) {
      if (PLAN_FIND_MUTATING_FLAGS.has(tok.toLowerCase())) {
        return false;
      }
    }
  }

  return true;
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
  pathOpts?: ResolvePiToolPathOptions,
): StructuredToolMeta {
  const input = asRecord(rawInputValue);
  const lower = toolName.toLowerCase();

  if (lower === "bash" || lower === "powershell" || lower === "bash_bg") {
    const command = typeof input.command === "string" ? input.command : "";
    const shortCmd = command.replace(/\s+/g, " ").trim().slice(0, 80);
    const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    const absCwd = rawCwd ? resolvePiToolPath(rawCwd, cwd, pathOpts) : "";
    return {
      kind: "execute",
      title: shortCmd ? `${toolName}: ${shortCmd}` : toolName,
      rawInput: {
        command,
        ...(absCwd ? { cwd: absCwd } : {}),
        ...(typeof input.timeout === "number" ? { timeout: input.timeout } : {}),
        ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
        ...(typeof input.waitMsBeforeAsync === "number"
          ? { waitMsBeforeAsync: input.waitMsBeforeAsync }
          : {}),
        ...(typeof input.isDaemon === "boolean" ? { isDaemon: input.isDaemon } : {}),
      },
    };
  }

  if (lower === "task_manage") {
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
    const isReadOnlyAction = action === "list" || action === "status";
    const suffix = [action, taskId].filter(Boolean).join(" ");
    return {
      kind: isReadOnlyAction ? "read" : "execute",
      title: suffix ? `task_manage: ${suffix}` : "task_manage",
      rawInput: input,
    };
  }

  if (lower === "edit" || lower === "edit_batch") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolvePiToolPath(rawPath, cwd, pathOpts) : "";
    const edits = extractEditPairs(input);
    const first = edits[0];
    return {
      kind: "edit",
      title: rawPath ? `${lower} ${rawPath}` : lower,
      rawInput: {
        path: absPath || rawPath,
        oldText: first?.oldText ?? (typeof input.oldText === "string" ? input.oldText : ""),
        newText: first?.newText ?? (typeof input.newText === "string" ? input.newText : ""),
        ...(edits.length > 0 ? { edits } : {}),
      },
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  if (lower === "write") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolvePiToolPath(rawPath, cwd, pathOpts) : "";
    const content = typeof input.content === "string" ? input.content : "";
    return {
      kind: "edit",
      title: rawPath ? `write ${rawPath}` : "write",
      rawInput: {
        path: absPath || rawPath,
        content,
      },
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  if (lower === "read") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolvePiToolPath(rawPath, cwd, pathOpts) : "";
    return {
      kind: "read",
      title: rawPath ? `read ${rawPath}` : "read",
      rawInput: {
        path: absPath || rawPath,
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

  if (lower === "grep" || lower === "find" || lower === "ls") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolvePiToolPath(rawPath, cwd, pathOpts) : "";
    return {
      kind: "search",
      title: rawPath ? `${toolName} ${rawPath}` : toolName,
      rawInput: absPath ? { ...input, path: absPath } : input,
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  if (lower === "read_document") {
    const rawPath = typeof input.path === "string" ? input.path : "";
    const absPath = rawPath ? resolvePiToolPath(rawPath, cwd, pathOpts) : "";
    return {
      kind: "read",
      title: rawPath ? `read_document ${rawPath}` : "read_document",
      rawInput: {
        path: absPath || rawPath,
        ...(typeof input.startPage === "number" ? { startPage: input.startPage } : {}),
        ...(typeof input.endPage === "number" ? { endPage: input.endPage } : {}),
        ...(typeof input.sheet === "string" ? { sheet: input.sheet } : {}),
        ...(typeof input.maxChars === "number" ? { maxChars: input.maxChars } : {}),
      },
      ...(absPath ? { locations: [{ path: absPath }] } : {}),
    };
  }

  if (lower === "web_fetch") {
    const url = typeof input.url === "string" ? input.url.trim() : "";
    return {
      kind: "fetch",
      title: url ? `web_fetch ${url.slice(0, 80)}` : "web_fetch",
      rawInput: {
        url,
        ...(typeof input.maxChars === "number" ? { maxChars: input.maxChars } : {}),
        ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
      },
    };
  }

  if (lower === "web_search") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    return {
      kind: "search",
      title: query ? `web_search: ${query.slice(0, 80)}` : "web_search",
      rawInput: {
        query,
        ...(typeof input.maxResults === "number" ? { maxResults: input.maxResults } : {}),
      },
    };
  }

  if (lower === "update_plan") {
    return {
      kind: "think",
      title: "update_plan",
      rawInput: input,
    };
  }

  if (lower === "tool_search") {
    return {
      kind: "search",
      title: toolName,
      rawInput: input,
    };
  }

  if (lower === "subagent_run") {
    const tasks = Array.isArray(input.tasks) ? input.tasks : null;
    const role = typeof input.role === "string" ? input.role.trim() : "";
    const title = tasks
      ? `subagent_run (${tasks.length} task${tasks.length === 1 ? "" : "s"})`
      : role
        ? `subagent_run: ${role.slice(0, 64)}`
        : "subagent_run";
    return {
      kind: "other",
      title,
      rawInput: input,
    };
  }

  if (lower === "subagent_send") {
    const subId = typeof input.subagentId === "string" ? input.subagentId.trim() : "";
    return {
      kind: "other",
      title: subId ? `subagent_send: ${subId}` : "subagent_send",
      rawInput: input,
    };
  }

  if (lower === "subagent_manage") {
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    const subId = typeof input.subagentId === "string" ? input.subagentId.trim() : "";
    const suffix = [action, subId].filter(Boolean).join(" ");
    return {
      kind: isReadOnlySubagentManageAction(input) ? "read" : "other",
      title: suffix ? `subagent_manage: ${suffix}` : "subagent_manage",
      rawInput: input,
    };
  }

  if (lower === "workflow_run") {
    return {
      kind: "execute",
      title: "workflow_run",
      rawInput: input,
    };
  }

  if (lower === "swarm_roster") {
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    const handle = typeof input.handle === "string" ? input.handle.trim() : "";
    const suffix = [action, handle ? `@${handle}` : ""].filter(Boolean).join(" ");
    return {
      kind: action === "list" || action === "status" ? "read" : "other",
      title: suffix ? `swarm_roster: ${suffix}` : "swarm_roster",
      rawInput: input,
    };
  }

  if (lower === "swarm_post") {
    const channel = typeof input.channel === "string" ? input.channel.trim() : "main";
    const kind = typeof input.kind === "string" ? input.kind.trim() : "chat";
    return {
      kind: "other",
      title: `swarm_post (#${channel}/${kind})`,
      rawInput: input,
    };
  }

  if (lower === "swarm_wait") {
    return {
      kind: "read",
      title: "swarm_wait",
      rawInput: input,
    };
  }

  if (lower === "swarm_goal") {
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    return {
      kind: "think",
      title: action ? `swarm_goal: ${action}` : "swarm_goal",
      rawInput: input,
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

  let onAbort: (() => void) | undefined;
  try {
    const meta = buildStructuredToolMeta(params.toolName, params.input, params.cwd);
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
