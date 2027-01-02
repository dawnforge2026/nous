import * as acp from "@agentclientprotocol/sdk";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionFactory,
  ModelRuntime,
  type PromptOptions,
  SessionManager,
  SettingsManager,
  VERSION as PI_SDK_VERSION,
} from "@earendil-works/pi-coding-agent";
import type { PiMcpExposure, PiRoleProfiles, SessionPermissionMode } from "@nous/protocol";
import { discoverPiModelsFromDir } from "@nous/provider-acp";
import { BackgroundTaskRegistry, createBackgroundTasksExtension } from "./extensions/background-tasks.js";
import {
  createCodemodeWorkflowExtension,
  WorkflowBudgetManager,
} from "./extensions/codemode-workflow.js";
import {
  createCoreErgonomicsExtension,
  PI_ACP_HARNESS_PROMPT,
  type PiCompactionTelemetryPayload,
} from "./extensions/core-ergonomics.js";
import {
  createSubagentsExtension,
  SubagentManager,
} from "./extensions/subagents.js";
import {
  buildSwarmCoordinatorActivationPrompt,
  createSwarmExtension,
  parseLeadingSwarmSlashCommand,
  PiSwarmCoordinator,
  SWARM_TOOL_NAMES,
} from "./extensions/swarm.js";
import { createWebAndDocsExtension } from "./extensions/web-and-docs.js";
import { convertAcpMcpServerToPiConfig, wrapMcpExtensionFactory } from "./mcp-bridge.js";
import {
  buildStructuredToolMeta,
  extractEditPairs,
  isHubControlledMcpTool,
  isInternalDiscoveryTool,
  isPiFileToolName,
  isReadOnlyPlanShellCommand,
  isReadOnlyTaskManageAction,
  isSubagentOrWorkflowTool,
  isSwarmTool,
  isVerifiedHubMcpServer,
  normalizeMcpServerNamespace,
  PI_EDIT_TOOLS,
  PI_READ_ONLY_TOOLS,
  requestAcpToolPermission,
  resolvePiToolPath,
} from "./permission-bridge.js";

type PiThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];
type PiModel = NonNullable<AgentSession["model"]>;
type PiImageContent = NonNullable<PromptOptions["images"]>[number];
interface PiAssistantMessageLike {
  role: "assistant";
  stopReason?: string;
  errorMessage?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: {
      total?: number;
    };
  };
}

export const PI_ACP_SERVER_VERSION = "0.9.0";
export { PI_SDK_VERSION };

const VALID_THINKING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

const MAX_WRITE_DIFF_SNAPSHOT_BYTES = 512 * 1024;
const MCP_CONNECT_WAIT_TIMEOUT_MS = 15_000;
const MAX_CODEMODE_FORWARDED_IMAGES = 6;

function imageBlockFingerprint(block: { data: string; mimeType: string }): string {
  return `${block.mimeType}:${block.data.length}:${block.data.slice(0, 64)}:${block.data.slice(-64)}`;
}

function scrubForwardedBase64FromText(
  text: string,
  forwardedImages: readonly PiImageContent[],
): string {
  let out = text;
  for (const img of forwardedImages) {
    if (img.data.length >= 32 && out.includes(img.data)) {
      out = out.split(img.data).join(`[image forwarded: ${img.mimeType}]`);
    }
  }
  return out;
}

export type PiSessionModeId =
  | "default"
  | "plan"
  | "full_access"
  | "auto_edit"
  | "ask"
  | "read_only";

const PI_PERMISSION_MODES = new Set<string>(["full_access", "auto_edit", "ask", "read_only"]);

const PI_BUILTIN_NORMAL_TOOLS: readonly string[] = [
  "+read",
  "+write",
  "+edit",
  "+bash",
  "+grep",
  "+find",
  "+ls",
];

const PI_BUILTIN_READ_ONLY_TOOLS: readonly string[] = [
  "-bash",
  "-edit",
  "-write",
  "-powershell",
  "+read",
  "+grep",
  "+find",
  "+ls",
];

const PI_READ_ONLY_EXCLUDED_TOOLS: readonly string[] = [
  "write",
  "edit",
  "edit_batch",
  "bash",
  "bash_bg",
  "powershell",
  "task_manage",
];

/**
 * Deterministic resting tool order frozen per session to maximize Prefix KV Prompt Cache hit rates.
 */
export const CANONICAL_PI_TOOL_ORDER: readonly string[] = [
  "read",
  "write",
  "edit",
  "edit_batch",
  "bash",
  "bash_bg",
  "task_manage",
  "grep",
  "find",
  "ls",
  "update_plan",
  "web_fetch",
  "web_search",
  "read_document",
  "subagent_run",
  "subagent_send",
  "subagent_manage",
  "workflow_run",
  "tool_search",
  "codemode",
];

function computeDeterministicToolOrder(activeToolNames: readonly string[]): string[] {
  const rank = new Map<string, number>();
  CANONICAL_PI_TOOL_ORDER.forEach((name, idx) => rank.set(name, idx));
  const unique = [...new Set(activeToolNames)];
  return unique.sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });
}

export const PI_ACP_AVAILABLE_MODES: readonly acp.SessionMode[] = [
  {
    id: "default",
    name: "Default",
    description: "Standard interactive mode (disables plan mode)",
  },
  {
    id: "plan",
    name: "Plan",
    description: "Read-only planning and design mode before making edits (orthogonal to permission mode)",
  },
  {
    id: "full_access",
    name: "Full Access",
    description: "Auto-allow all read, edit, and shell tools",
  },
  {
    id: "auto_edit",
    name: "Auto Edit",
    description: "Auto-allow file reads and edits; ask before executing shell commands",
  },
  {
    id: "ask",
    name: "Ask",
    description: "Auto-allow reads; ask before edits and shell execution",
  },
  {
    id: "read_only",
    name: "Read-Only",
    description: "Hard-deny all file mutations and shell execution in-process",
  },
];

export const PI_ACP_AVAILABLE_COMMANDS: readonly acp.AvailableCommand[] = [
  {
    name: "plan",
    description: "Switch to read-only planning mode",
  },
  {
    name: "compact",
    description: "Compact conversation history to free context window",
    input: { hint: "[instructions]" },
  },
  {
    name: "context",
    description: "Inspect current context window usage breakdown",
  },
  {
    name: "mcp",
    description: "List connected MCP servers and tools",
  },
  {
    name: "swarm",
    description: "Coordinate a multi-agent swarm on a shared board",
    input: { hint: "<goal>" },
  },
  {
    name: "teamwork",
    description: "Launch a team of autonomous agents on a large task",
    input: { hint: "<goal>" },
  },
];

function buildSessionModes(currentModeId: PiSessionModeId): acp.SessionModeState {
  return {
    availableModes: PI_ACP_AVAILABLE_MODES.map((m) => ({ ...m })),
    currentModeId,
  };
}

function scheduleAvailableCommandsUpdate(client: acp.AgentContext, sessionId: string): void {
  queueMicrotask(() => {
    void client
      .notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: PI_ACP_AVAILABLE_COMMANDS.map((c) => ({
            ...c,
            ...(c.input ? { input: { ...c.input } } : {}),
          })),
        },
      })
      .catch(() => undefined);
  });
}

function parseLeadingNativeSlashCommand(
  blocks: readonly acp.ContentBlock[] | undefined,
): { command: "compact" | "context" | "mcp"; args: string } | null {
  for (const block of blocks ?? []) {
    if (!block || typeof block !== "object") continue;
    const rec = block as unknown as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      // Strictly inspect only the first text block (Two-Block Slash Protection Invariant)
      const trimmed = rec.text.trim();
      const match = /^\/(compact|context|mcp)(?:\s+([\s\S]*))?$/i.exec(trimmed);
      if (!match?.[1]) return null;
      return {
        command: match[1].toLowerCase() as "compact" | "context" | "mcp",
        args: (match[2] ?? "").trim(),
      };
    }
  }
  return null;
}

export interface PiAcpServerOptions {
  /** Isolated Pi agent directory (`models.json`, `auth.json`, `settings.json`, `sessions/`). */
  agentDir: string;
  /** Optional explicit session JSONL directory (defaults to `<agentDir>/sessions`). */
  sessionDir?: string;
  /** MCP exposure mode for ACP-injected servers (`deferred` | `direct` | `codemode`). Default: `deferred`. */
  mcpExposure?: PiMcpExposure;
  /** Optional explicit list of MCP tool names exposed directly under `deferred` / `codemode`. */
  directMcpTools?: string[];
  /**
   * When true, bypasses local ACP `session/request_permission` interception.
   * NEVER enabled by default — strictly reserved for Nous isolated non-L0 `full_access` worker pools.
   */
  bypassPermissions?: boolean;
  /**
   * When true, locks the Pi process into standalone read-only mode (decoupled from `plan`),
   * hard-denying all write/mutating/shell tools in-process and rejecting any mode escalation.
   */
  readOnly?: boolean;
  /** Optional MCP connection readiness timeout in ms (defaults to 15000ms). */
  mcpConnectTimeoutMs?: number;
  /** Optional per-tool timeout in seconds for provenance-verified Hub MCP servers (defaults to 1800s). */
  hubMcpTimeoutSeconds?: number;
  /**
   * Append the concise modular Pi operational harness prompt without replacing Bot SOUL.
   * Defaults to `true`; can be set to `false` for tests that assert exact raw system prompts.
   */
  enableHarnessPrompt?: boolean;
  /** Optional declarative heterogeneous model role profiles overriding `<agentDir>/settings.json`. */
  roleProfiles?: PiRoleProfiles;
  /** Optional subagent recursion depth cap (default 2). */
  subagentMaxDepth?: number;
  /** Optional subagent concurrency semaphore cap (default 6). */
  subagentMaxConcurrent?: number;
  /** Optional subagent spawn cap per parent turn (default 16). */
  subagentMaxTotalSpawnsPerTurn?: number;
  /** Optional per-turn cumulative subagent token cap. */
  subagentTurnMaxTokens?: number;
  /** Optional per-turn subagent wall-clock cap in ms. */
  subagentTurnMaxWallClockMs?: number;
  /** Optional Swarm worker concurrency semaphore cap (default 6). */
  swarmMaxConcurrent?: number;
  /** Optional Swarm 0-LLM stall watchdog threshold in ms (default 180000). */
  swarmStallThresholdMs?: number;
  /** Optional Swarm 0-LLM stall watchdog check interval in ms. */
  swarmWatchdogIntervalMs?: number;
}

interface ManagedPiSession {
  sessionId: string;
  cwd: string;
  currentModeId: PiSessionModeId;
  permissionMode: SessionPermissionMode;
  permissionModeExplicit: boolean;
  planMode: boolean;
  session: AgentSession;
  sessionManager: SessionManager;
  modelRuntime: ModelRuntime;
  backgroundTasks: BackgroundTaskRegistry;
  subagents: SubagentManager;
  swarm: PiSwarmCoordinator;
  restingActiveTools: string[];
  workflowBudgets: WorkflowBudgetManager;
  mcpExtensionApi: ExtensionAPI | null;
  registeredMcpSignature: string;
  verifiedHubMcpServerNames: Set<string>;
  isPrompting: boolean;
  activeTurnToken: symbol | null;
  cancelRequested: boolean;
  activeClient: acp.AgentContext | null;
  lastClient: acp.AgentContext | null;
  preWriteSnapshots: Map<string, string | null>;
  toolArgsByCallId: Map<string, { toolName: string; args: Record<string, unknown> }>;
  codemodePendingImages: Map<string, PiImageContent[]>;
  systemPromptText?: string;
  systemPromptMode?: "append" | "replace";
}

function normalizeThinkingLevel(raw: string | undefined): PiThinkingLevel | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "none") return "off";
  if (lower === "max") return "xhigh";
  if ((VALID_THINKING_LEVELS as readonly string[]).includes(lower)) {
    return lower as PiThinkingLevel;
  }
  return null;
}

function extractNativeSystemPrompt(
  params: Record<string, unknown>,
): { mode: "append" | "replace"; text: string } | null {
  const sp = params.systemPrompt;
  if (!sp) return null;
  if (typeof sp === "string") {
    const trimmed = sp.trim();
    return trimmed ? { mode: "append", text: trimmed } : null;
  }
  if (typeof sp === "object" && !Array.isArray(sp)) {
    const rec = sp as Record<string, unknown>;
    const mode = rec.mode === "replace" ? "replace" : "append";
    if (typeof rec.text === "string" && rec.text.trim()) {
      return { mode, text: rec.text.trim() };
    }
    if (Array.isArray(rec.content)) {
      const text = rec.content
        .filter(
          (b): b is { type?: string; text?: string } =>
            Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"),
        )
        .map((b) => (typeof b.text === "string" ? b.text : ""))
        .filter(Boolean)
        .join("\n\n")
        .trim();
      if (text) return { mode, text };
    }
  }
  return null;
}

function readCustomProviderIdsFromModelsJson(agentDir: string): string[] {
  const modelsPath = join(resolve(agentDir), "models.json");
  if (!existsSync(modelsPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(modelsPath, "utf-8").replace(/^\uFEFF/, "")) as {
      providers?: Record<string, unknown>;
    };
    if (!parsed?.providers || typeof parsed.providers !== "object") return [];
    return Object.keys(parsed.providers).map((k) => k.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Resolves a model identifier (either qualified `<provider>/<modelId>` or bare `<modelId>`)
 * against the session's `ModelRuntime`, preferring custom providers declared in `models.json`
 * before Pi's built-in registry.
 */
export function resolvePiModelById(
  modelRuntime: ModelRuntime,
  agentDir: string,
  rawModelId: string,
): PiModel | undefined {
  const trimmed = rawModelId.trim();
  if (!trimmed) return undefined;

  const customProviderIds = readCustomProviderIdsFromModelsJson(agentDir);
  const customSet = new Set(customProviderIds);

  // 1. Qualified `<provider>/<modelId>` (splitting at first `/`, supporting nested OpenRouter IDs)
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const provider = trimmed.slice(0, slashIdx);
    const id = trimmed.slice(slashIdx + 1);
    const direct = modelRuntime.getModel(provider, id);
    if (direct) return direct;
  }

  // 2. Custom providers declared in `<agentDir>/models.json` (both bare ID and nested ID)
  for (const providerId of customProviderIds) {
    const found = modelRuntime.getModel(providerId, trimmed);
    if (found) return found;
  }

  // 3. Available snapshot models (providers with configured auth), preferring custom providers
  const available = modelRuntime.getAvailableSnapshot();
  const availCustom = available.find((m) => customSet.has(m.provider) && m.id === trimmed);
  if (availCustom) return availCustom;
  const availMatch = available.find((m) => m.id === trimmed || `${m.provider}/${m.id}` === trimmed);
  if (availMatch) return availMatch;

  // 4. Full catalog fallback
  const all = modelRuntime.getModels();
  return all.find((m) => m.id === trimmed || `${m.provider}/${m.id}` === trimmed);
}

function buildConfigOptions(
  session: AgentSession,
  modelRuntime: ModelRuntime,
  agentDir: string,
): acp.SessionConfigOption[] {
  const seenModelValues = new Set<string>();
  const modelOptions: acp.SessionConfigSelectOption[] = [];

  // Custom models from `<agentDir>/models.json` first (sanitized metadata only)
  for (const discovered of discoverPiModelsFromDir(agentDir)) {
    if (seenModelValues.has(discovered.id)) continue;
    seenModelValues.add(discovered.id);
    modelOptions.push({
      value: discovered.id,
      name: discovered.label,
    });
  }

  // Available models from ModelRuntime snapshot
  for (const m of modelRuntime.getAvailableSnapshot()) {
    const value = `${m.provider}/${m.id}`;
    if (seenModelValues.has(value)) continue;
    seenModelValues.add(value);
    modelOptions.push({
      value,
      name: m.name ? `${m.name} (${m.provider})` : value,
    });
  }

  const currentModel = session.model;
  const currentModelValue = currentModel
    ? `${currentModel.provider}/${currentModel.id}`
    : (modelOptions[0]?.value ?? "default");
  if (currentModel && !seenModelValues.has(currentModelValue)) {
    modelOptions.unshift({
      value: currentModelValue,
      name: currentModel.name ? `${currentModel.name} (${currentModel.provider})` : currentModelValue,
    });
  }

  const options: acp.SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModelValue,
      options: modelOptions,
    },
  ];

  // Expose model-aware thinking levels from Pi SDK; omit `thought_level` completely
  // when the active model does not support reasoning (`supportsThinking() === false`).
  const supportsThinking = currentModel ? Boolean(session.supportsThinking()) : true;
  if (supportsThinking) {
    const rawLevels =
      typeof session.getAvailableThinkingLevels === "function"
        ? session.getAvailableThinkingLevels()
        : [...VALID_THINKING_LEVELS];
    const availableLevels = rawLevels.filter((lvl) =>
      (VALID_THINKING_LEVELS as readonly string[]).includes(String(lvl)),
    );
    if (availableLevels.length > 0) {
      const currentThinking = session.thinkingLevel ?? "medium";
      const effectiveEffort = availableLevels.includes(currentThinking)
        ? currentThinking
        : availableLevels.includes("medium")
          ? "medium"
          : availableLevels[0]!;
      options.push({
        id: "effort",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: effectiveEffort,
        options: availableLevels.map((lvl) => ({
          value: lvl,
          name: lvl,
        })),
      });
    }
  }

  return options;
}

function hasExactSessionHeader(filePath: string, sessionId: string): boolean {
  try {
    const firstLine = readFileSync(filePath, "utf-8").split("\n", 1)[0];
    if (!firstLine) return false;
    const header = JSON.parse(firstLine) as { type?: string; id?: string };
    return header.type === "session" && header.id === sessionId;
  } catch {
    return false;
  }
}

/**
 * Finds an existing persisted Pi session JSONL file inside `sessionDir` by exact session ID.
 * Searches both `SessionManager.findById` and a bounded scan of `sessionDir` (in case cwd changed),
 * ALWAYS verifying the JSONL header `header.type === "session" && header.id === sessionId`.
 */
export function findPersistedSessionFile(
  sessionDir: string,
  cwd: string,
  sessionId: string,
): string | undefined {
  const direct = SessionManager.findById(cwd, sessionId, sessionDir);
  if (direct && existsSync(direct) && hasExactSessionHeader(direct, sessionId)) {
    return direct;
  }

  if (!existsSync(sessionDir)) return undefined;

  const matchingNameCandidates: string[] = [];
  const otherCandidates: string[] = [];

  const collect = (dir: string, depth: number): void => {
    if (depth > 2) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        collect(full, depth + 1);
      } else if (st.isFile() && name.endsWith(".jsonl")) {
        if (name.includes(sessionId)) {
          matchingNameCandidates.push(full);
        } else {
          otherCandidates.push(full);
        }
      }
    }
  };

  collect(sessionDir, 0);

  for (const candidate of matchingNameCandidates) {
    if (hasExactSessionHeader(candidate, sessionId)) return candidate;
  }
  for (const candidate of otherCandidates) {
    if (hasExactSessionHeader(candidate, sessionId)) return candidate;
  }
  return undefined;
}

const PI_RESOURCE_LINK_SENSITIVE_QUERY_RE =
  /^(?:token|sig|signature|auth|key|api[_-]?key|secret|access[_-]?token|refresh[_-]?token|password|passwd|credential|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

function redactResourceLinkUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username) parsed.username = "[REDACTED]";
    if (parsed.password) parsed.password = "[REDACTED]";
    for (const key of [...parsed.searchParams.keys()]) {
      if (PI_RESOURCE_LINK_SENSITIVE_QUERY_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    return parsed.toString();
  } catch {
    return trimmed.replace(
      /([?&](?:token|sig|signature|auth|key|api[_-]?key|secret|access[_-]?token|password|passwd|credential)=)[^&\s]+/gi,
      "$1REDACTED",
    );
  }
}

export function extractPromptInput(
  blocks: readonly acp.ContentBlock[] | undefined,
): { text: string; images: PiImageContent[] } {
  const textParts: string[] = [];
  const images: PiImageContent[] = [];

  for (const block of blocks ?? []) {
    if (!block || typeof block !== "object") continue;
    const rec = block as unknown as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      textParts.push(rec.text);
    } else if (
      rec.type === "image" &&
      typeof rec.data === "string" &&
      typeof rec.mimeType === "string"
    ) {
      images.push({
        type: "image",
        data: rec.data,
        mimeType: rec.mimeType,
      });
    } else if (rec.type === "resource" && rec.resource && typeof rec.resource === "object") {
      const res = rec.resource as Record<string, unknown>;
      const uri = typeof res.uri === "string" ? redactResourceLinkUri(res.uri) : "";
      if (typeof res.text === "string") {
        textParts.push(uri ? `[Embedded Resource: ${uri}]\n${res.text}` : res.text);
      }
    } else if (rec.type === "resource_link") {
      const uri = typeof rec.uri === "string" ? redactResourceLinkUri(rec.uri) : "";
      const name = typeof rec.name === "string" ? rec.name : uri;
      if (uri || name) {
        textParts.push(`[Resource Link: ${name} (${uri})]`);
      }
    }
  }

  return {
    text: textParts.join("\n"),
    images,
  };
}

function extractSteerInput(rawParams: unknown): {
  sessionId: string;
  text: string;
  images: PiImageContent[];
} {
  const rec =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};
  const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
  if (Array.isArray(rec.prompt)) {
    const extracted = extractPromptInput(rec.prompt as acp.ContentBlock[]);
    if (extracted.text.trim() || extracted.images.length > 0) {
      return { sessionId, text: extracted.text, images: extracted.images };
    }
  }
  const text = typeof rec.text === "string" ? rec.text : "";
  return { sessionId, text, images: [] };
}

export function formatToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    const texts = rec.content
      .filter(
        (b): b is { type?: string; text?: string } =>
          Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"),
      )
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .filter(Boolean);
    if (texts.length > 0) {
      return texts.join("\n");
    }
    const imagePlaceholders = rec.content
      .filter(
        (b): b is { type?: string; mimeType?: unknown } =>
          Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "image"),
      )
      .map((b) => {
        const mime =
          typeof b.mimeType === "string" && b.mimeType.trim().length > 0
            ? b.mimeType.trim()
            : "unknown";
        return `[image: ${mime}]`;
      });
    // Always return unwrapped text (or compact image placeholder) for Pi's
    // `{ content: [...], structuredContent?, details? }` envelope — never dump raw base64
    // or fall through to `JSON.stringify(result)`.
    return imagePlaceholders.join("\n");
  }
  if (typeof rec.message === "string") return rec.message;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function parsePlainStructuredJsonResult(resultText: string): Record<string, unknown> | undefined {
  const trimmed = resultText.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    // Never pass Pi's internal `{ content: [{ type: "text", ... }] }` envelope as rawOutput
    if (Array.isArray(rec.content) && Object.keys(rec).every((k) => k === "content" || k === "details" || k === "structuredContent" || k === "isError")) {
      return undefined;
    }
    return rec;
  } catch {
    return undefined;
  }
}

function buildToolCallDiffBlocks(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  preWriteSnapshot: string | null | undefined,
): acp.ToolCallContent[] {
  const lower = toolName.toLowerCase();
  if (lower === "edit" || lower === "edit_batch") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath) return [];
    let absPath: string;
    try {
      absPath = resolvePiToolPath(rawPath, cwd);
    } catch {
      return [];
    }
    const pairs = extractEditPairs(args);
    return pairs.map((p) => ({
      type: "diff" as const,
      path: absPath,
      oldText: p.oldText,
      newText: p.newText,
    }));
  }
  if (lower === "write") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath) return [];
    let absPath: string;
    try {
      absPath = resolvePiToolPath(rawPath, cwd);
    } catch {
      return [];
    }
    const newText = typeof args.content === "string" ? args.content : "";
    return [
      {
        type: "diff" as const,
        path: absPath,
        oldText: preWriteSnapshot ?? null,
        newText,
      },
    ];
  }
  return [];
}

function buildStructuredToolMetaSafe(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
) {
  try {
    return buildStructuredToolMeta(toolName, args, cwd);
  } catch {
    return {
      kind: "other" as const,
      title: toolName,
      rawInput: args,
    };
  }
}

/**
 * Builds the first-party embedded Pi 1.12 SDK ACP server (`AgentApp`).
 */
export function createPiAcpServer(options: PiAcpServerOptions): {
  app: acp.AgentApp;
  disposeAll: () => Promise<void>;
} {
  const agentDir = resolve(options.agentDir);
  const sessionDir = resolve(options.sessionDir ?? join(agentDir, "sessions"));
  const mcpExposure: PiMcpExposure = options.mcpExposure ?? "deferred";
  const directMcpTools = options.directMcpTools ?? [];
  const readOnly = options.readOnly === true;
  const bypassPermissions = !readOnly && options.bypassPermissions === true;
  const mcpConnectTimeoutMs =
    typeof options.mcpConnectTimeoutMs === "number" &&
    Number.isFinite(options.mcpConnectTimeoutMs) &&
    options.mcpConnectTimeoutMs > 0
      ? Math.trunc(options.mcpConnectTimeoutMs)
      : MCP_CONNECT_WAIT_TIMEOUT_MS;
  const hubMcpTimeoutSeconds = options.hubMcpTimeoutSeconds;
  const enableHarnessPrompt = options.enableHarnessPrompt !== false;

  // Hard isolation invariant: ensure Pi's internal `getAgentDir()` ALWAYS points to our
  // isolated profile directory and NEVER falls back to `~/.pi/agent`.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SKIP_VERSION_CHECK ??= "1";

  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const sessions = new Map<string, ManagedPiSession>();
  const pendingLoads = new Map<string, Promise<ManagedPiSession>>();

  async function syncSessionMcpServers(
    managed: ManagedPiSession,
    acpMcpServers: readonly acp.McpServer[] | undefined,
  ): Promise<void> {
    const converted = (acpMcpServers ?? [])
      .map((srv) =>
        convertAcpMcpServerToPiConfig(srv, {
          mcpExposure,
          directMcpTools,
          ...(hubMcpTimeoutSeconds !== undefined ? { hubMcpTimeoutSeconds } : {}),
        }),
      )
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const nextVerifiedHubNames = new Set<string>();
    for (const item of converted) {
      if (
        isVerifiedHubMcpServer(
          item.name,
          item.config as { type?: string; url?: string; headers?: Record<string, string> },
        )
      ) {
        nextVerifiedHubNames.add(normalizeMcpServerNamespace(item.name));
      }
    }
    managed.verifiedHubMcpServerNames = nextVerifiedHubNames;

    const sig = JSON.stringify(converted);
    if (sig === managed.registeredMcpSignature) {
      return;
    }

    const api = managed.mcpExtensionApi;
    if (!api) return;

    const runtime = managed.session.resourceLoader.getExtensions().runtime;

    // Silence automatic fire-and-forget listener while batch-updating registrations,
    // then await `mcp_servers_change` directly so MCP `initialize` + `tools/list`
    // complete deterministically BEFORE turn 1!
    const existingNames = new Set(api.getMcpServers().map((s) => s.name));
    const nextNames = new Set(converted.map((c) => c.name));
    const retryingUncommittedSync =
      managed.registeredMcpSignature === "" && existingNames.size > 0;

    // Invalidate prior signature before mutating registrations; only commit `sig`
    // after `mcp_servers_change` settles cleanly without timeout or error.
    managed.registeredMcpSignature = "";

    if (retryingUncommittedSync) {
      // Pi's MCP extension skips reconnecting a server whose JSON config string is unchanged,
      // so explicitly drop stale/timed-out registrations first before re-registering.
      runtime.mcpServers.setChangeListener(undefined);
      try {
        for (const oldName of existingNames) {
          api.unregisterMcpServer(oldName);
        }
      } finally {
        runtime.mcpServers.setChangeListener(() => {
          void managed.session.extensionRunner.emit({
            type: "mcp_servers_change",
            servers: runtime.mcpServers.list(),
          });
        });
      }
      await managed.session.extensionRunner
        .emit({
          type: "mcp_servers_change",
          servers: runtime.mcpServers.list(),
        })
        .catch(() => undefined);
    }

    runtime.mcpServers.setChangeListener(undefined);
    try {
      if (!retryingUncommittedSync) {
        for (const oldName of existingNames) {
          if (!nextNames.has(oldName)) {
            api.unregisterMcpServer(oldName);
          }
        }
      }
      for (const item of converted) {
        try {
          api.registerMcpServer(item.name, item.config as Parameters<typeof api.registerMcpServer>[1]);
        } catch {
          // Ignore individual server registration rejections (e.g. legacy SSE on SDKs without SSE support)
          // so remaining valid MCP servers still attach cleanly.
        }
      }
    } finally {
      runtime.mcpServers.setChangeListener(() => {
        void managed.session.extensionRunner.emit({
          type: "mcp_servers_change",
          servers: runtime.mcpServers.list(),
        });
      });
    }

    if (converted.length === 0 && existingNames.size === 0) {
      managed.registeredMcpSignature = sig;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        managed.session.extensionRunner
          .emit({
            type: "mcp_servers_change",
            servers: runtime.mcpServers.list(),
          })
          .then(() => "settled" as const),
        new Promise<"timeout">((r) => {
          timer = setTimeout(() => r("timeout"), mcpConnectTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (outcome === "settled") {
        managed.registeredMcpSignature = sig;
      }
    } catch {
      // Leave signature uncommitted so subsequent calls retry cleanly
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function createManagedSession(params: {
    cwd: string;
    sessionManager: SessionManager;
    mcpServers?: acp.McpServer[];
    systemPrompt?: { mode: "append" | "replace"; text: string } | null;
    initialModel?: PiModel;
    initialThinkingLevel?: PiThinkingLevel;
    initialModeId?: PiSessionModeId;
    initialPlanMode?: boolean;
    initialPermissionMode?: SessionPermissionMode;
  }): Promise<ManagedPiSession> {
    const cwd = resolve(params.cwd);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });

    const settingsManager = SettingsManager.create(cwd, agentDir, {
      projectTrusted: false,
    });

    let managedRef: ManagedPiSession | null = null;
    let capturedMcpApi: ExtensionAPI | null = null;
    const backgroundTasks = new BackgroundTaskRegistry();
    const workflowBudgets = new WorkflowBudgetManager();
    const getSharedParentContext = () => {
      const m = managedRef;
      return {
        sessionId: m?.sessionId ?? params.sessionManager.getSessionId(),
        cwd: m?.cwd ?? cwd,
        readOnly,
        planMode: m?.planMode ?? false,
        currentModeId: m?.currentModeId ?? (readOnly ? "read_only" : "default"),
        permissionMode: m?.permissionMode ?? (readOnly ? "read_only" : "ask"),
        permissionModeExplicit: m?.permissionModeExplicit ?? (readOnly || bypassPermissions),
        bypassPermissions,
        verifiedHubMcpServerNames: m?.verifiedHubMcpServerNames ?? new Set<string>(),
        activeClient: m?.activeClient ?? null,
        lastClient: m?.lastClient ?? null,
        model: m?.session.model,
        thinkingLevel: m?.session.thinkingLevel,
        modelRuntime,
        settingsManager,
      };
    };
    const subagents = new SubagentManager({
      agentDir,
      roleProfiles: options.roleProfiles,
      maxDepth: options.subagentMaxDepth,
      maxConcurrent: options.subagentMaxConcurrent,
      maxTotalSpawnsPerTurn: options.subagentMaxTotalSpawnsPerTurn,
      turnMaxTokens: options.subagentTurnMaxTokens,
      turnMaxWallClockMs: options.subagentTurnMaxWallClockMs,
      resolveModelById: resolvePiModelById,
      orderToolNames: computeDeterministicToolOrder,
      formatToolResultText,
      getParentContext: getSharedParentContext,
    });
    const swarm = new PiSwarmCoordinator({
      agentDir,
      sessionDir,
      roleProfiles: options.roleProfiles,
      maxConcurrent: options.swarmMaxConcurrent,
      stallThresholdMs: options.swarmStallThresholdMs,
      watchdogIntervalMs: options.swarmWatchdogIntervalMs,
      resolveModelById: resolvePiModelById,
      orderToolNames: computeDeterministicToolOrder,
      formatToolResultText,
      getParentContext: () => ({
        ...getSharedParentContext(),
        steerCoordinator: async (text: string) => {
          const m = managedRef;
          if (!m) return;
          if (m.isPrompting || m.session.isStreaming) {
            await m.session.steer(text, undefined, { source: "rpc" });
          } else {
            await m.session.followUp(text, undefined, { source: "rpc" });
          }
        },
      }),
    });

    const notifySessionPlanUpdate = async (entries: acp.PlanEntry[]): Promise<void> => {
      const managed = managedRef;
      const client = managed?.activeClient ?? managed?.lastClient;
      if (!managed || !client) return;
      await client
        .notify(acp.methods.client.session.update, {
          sessionId: managed.sessionId,
          update: {
            sessionUpdate: "plan",
            entries,
          },
        })
        .catch(() => undefined);
    };

    const notifySessionCompaction = async (
      payload: PiCompactionTelemetryPayload,
    ): Promise<void> => {
      const managed = managedRef;
      const client = managed?.activeClient ?? managed?.lastClient;
      if (!managed || !client) return;
      // Emit standalone ACP `session/compaction_update` notification (handled natively by
      // AcpProviderAdapter -> extractAcpExtensionNotification) without violating ACP 2.15's
      // strict `session/update` union schema.
      await client
        .notify("session/compaction_update", {
          sessionId: managed.sessionId,
          status: payload.status,
          ...(payload.compactionId ? { compactionId: payload.compactionId } : {}),
          ...(payload.tokensBefore !== undefined ? { tokensBefore: payload.tokensBefore } : {}),
          ...(payload.tokensAfter !== undefined ? { tokensAfter: payload.tokensAfter } : {}),
          ...(payload.summary ? { summary: payload.summary } : {}),
          _meta: {
            reason: payload.reason,
            willRetry: payload.willRetry,
            fromExtension: payload.fromExtension,
            ...(payload.aborted !== undefined ? { aborted: payload.aborted } : {}),
          },
        })
        .catch(() => undefined);
    };

    const bridgeExtension: ExtensionFactory = (pi) => {
      capturedMcpApi = pi;

      pi.on("tool_call", async (event, ctx) => {
        const managed = managedRef;
        if (!managed) return undefined;

        const inputObj =
          event.input && typeof event.input === "object" && !Array.isArray(event.input)
            ? (event.input as Record<string, unknown>)
            : {};

        // Fail closed on malformed `file://` URLs for all file-targeting Pi tools
        let resolvedFileTarget: string | undefined;
        if (
          isPiFileToolName(event.toolName) &&
          typeof inputObj.path === "string" &&
          inputObj.path.length > 0
        ) {
          try {
            resolvedFileTarget = resolvePiToolPath(inputObj.path, managed.cwd);
          } catch (err) {
            return {
              block: true,
              reason: `Invalid path for ${event.toolName}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            };
          }
        }

        // Enforce standalone --read-only / read_only permission mode (decoupled from orthogonal `plan`)
        if (readOnly || managed.permissionMode === "read_only") {
          const lowerTool = event.toolName.toLowerCase();
          if (
            !PI_READ_ONLY_TOOLS.has(lowerTool) &&
            !isHubControlledMcpTool(event.toolName, managed.verifiedHubMcpServerNames) &&
            !isInternalDiscoveryTool(event.toolName) &&
            !isSubagentOrWorkflowTool(event.toolName) &&
            !isSwarmTool(event.toolName)
          ) {
            return {
              block: true,
              reason: `Read-only mode blocks mutating/execution tool "${event.toolName}".`,
            };
          }
          return undefined;
        }

        // Enforce orthogonal Plan mode read-only planning ceiling (even when bypassPermissions / full_access is enabled)
        if (managed.planMode || managed.currentModeId === "plan") {
          const lowerTool = event.toolName.toLowerCase();
          if (PI_EDIT_TOOLS.has(lowerTool)) {
            return {
              block: true,
              reason: `Plan mode is read-only: "${event.toolName}" is blocked until switched back to "default" mode.`,
            };
          }
          if (lowerTool === "bash" || lowerTool === "powershell" || lowerTool === "bash_bg") {
            const cmd = typeof inputObj.command === "string" ? inputObj.command : "";
            if (lowerTool === "bash_bg" && inputObj.isDaemon === true) {
              return {
                block: true,
                reason: `Plan mode is read-only: daemon processes via "${event.toolName}" are blocked until switched back to "default" mode.`,
              };
            }
            if (!isReadOnlyPlanShellCommand(cmd)) {
              return {
                block: true,
                reason: `Plan mode is read-only: mutating shell command via "${event.toolName}" is blocked until switched back to "default" mode.`,
              };
            }
          }
          if (lowerTool === "task_manage" && !isReadOnlyTaskManageAction(inputObj)) {
            return {
              block: true,
              reason: `Plan mode is read-only: mutating task_manage action is blocked until switched back to "default" mode.`,
            };
          }
        }

        // Capture pre-write file snapshot for structured diff output on `write`
        if (event.toolName === "write" && resolvedFileTarget) {
          try {
            if (existsSync(resolvedFileTarget)) {
              const st = statSync(resolvedFileTarget);
              if (st.isFile() && st.size <= MAX_WRITE_DIFF_SNAPSHOT_BYTES) {
                managed.preWriteSnapshots.set(
                  event.toolCallId,
                  readFileSync(resolvedFileTarget, "utf-8"),
                );
              } else {
                managed.preWriteSnapshots.set(event.toolCallId, null);
              }
            } else {
              managed.preWriteSnapshots.set(event.toolCallId, null);
            }
          } catch {
            managed.preWriteSnapshots.set(event.toolCallId, null);
          }
        }

        if (isHubControlledMcpTool(event.toolName, managed.verifiedHubMcpServerNames)) {
          // Provenance-verified Hub ControlledToolGateway already enforces L0/L1/L2 & owner approval cards.
          return undefined;
        }
        if (
          isInternalDiscoveryTool(event.toolName) ||
          isSubagentOrWorkflowTool(event.toolName) ||
          isSwarmTool(event.toolName)
        ) {
          // `tool_search`, `codemode`, `workflow_run`, `workflow_scope`, `subagent_*`, and `swarm_*` are
          // sandboxed/orchestration wrappers; every real child tool call re-enters `permission-bridge.ts`
          // with the parent's monotonic permission ceiling enforced in code.
          return undefined;
        }

        if (bypassPermissions || (managed.permissionModeExplicit && managed.permissionMode === "full_access")) {
          return undefined;
        }

        const lowerToolName = event.toolName.toLowerCase();
        const isReadOnlyCall =
          PI_READ_ONLY_TOOLS.has(lowerToolName) ||
          (lowerToolName === "task_manage" && isReadOnlyTaskManageAction(inputObj));

        if (managed.permissionModeExplicit && managed.permissionMode === "auto_edit") {
          if (isReadOnlyCall || PI_EDIT_TOOLS.has(lowerToolName)) {
            return undefined;
          }
        } else if (managed.permissionModeExplicit && managed.permissionMode === "ask") {
          if (isReadOnlyCall) {
            return undefined;
          }
        }

        const client = managed.activeClient;
        if (!client) {
          return { block: true, reason: "No active ACP client available to authorize tool call" };
        }

        const decision = await requestAcpToolPermission({
          client,
          sessionId: managed.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
          cwd: managed.cwd,
          signal: ctx.signal,
        });

        if (!decision.allowed) {
          return {
            block: true,
            reason: decision.reason ?? `Permission denied for ${event.toolName}`,
          };
        }
        return undefined;
      });

      // Preserve native MCP `image` content blocks produced by nested CUA/MCP tool calls inside
      // Pi `codemode` scripts so `pi-acp` maintains vision parity with `claude-acp`/`codex-acp`
      // without requiring scripts to manually pass raw base64 to `image(block)`.
      pi.on("tool_result", (event) => {
        const managed = managedRef;
        if (!managed) return undefined;

        const parentId =
          typeof event.parentToolCallId === "string" && event.parentToolCallId.length > 0
            ? event.parentToolCallId
            : undefined;

        if (parentId) {
          const images = (event.content ?? []).filter(
            (b): b is PiImageContent =>
              Boolean(
                b &&
                  typeof b === "object" &&
                  b.type === "image" &&
                  typeof b.data === "string" &&
                  b.data.length > 0 &&
                  typeof b.mimeType === "string" &&
                  b.mimeType.length > 0,
              ),
          );
          if (images.length > 0) {
            let bucket = managed.codemodePendingImages.get(parentId);
            if (!bucket) {
              bucket = [];
              managed.codemodePendingImages.set(parentId, bucket);
            }
            const seen = new Set(bucket.map(imageBlockFingerprint));
            for (const img of images) {
              if (bucket.length >= MAX_CODEMODE_FORWARDED_IMAGES) break;
              const fp = imageBlockFingerprint(img);
              if (seen.has(fp)) continue;
              seen.add(fp);
              bucket.push({ type: "image", data: img.data, mimeType: img.mimeType });
            }
          }
          return undefined;
        }

        if (event.toolName === "codemode") {
          const collected = managed.codemodePendingImages.get(event.toolCallId);
          managed.codemodePendingImages.delete(event.toolCallId);
          if (!collected || collected.length === 0) {
            return undefined;
          }
          const existingContent = Array.isArray(event.content) ? event.content : [];
          const existingFingerprints = new Set<string>();
          for (const b of existingContent) {
            if (
              b &&
              typeof b === "object" &&
              b.type === "image" &&
              typeof b.data === "string" &&
              typeof b.mimeType === "string"
            ) {
              existingFingerprints.add(imageBlockFingerprint(b));
            }
          }
          const missing = collected.filter(
            (img) => !existingFingerprints.has(imageBlockFingerprint(img)),
          );
          const allImages = [
            ...collected,
            ...existingContent.filter(
              (b): b is PiImageContent =>
                Boolean(
                  b &&
                    typeof b === "object" &&
                    b.type === "image" &&
                    typeof b.data === "string" &&
                    typeof b.mimeType === "string",
                ),
            ),
          ];
          let scrubbedAnyText = false;
          const sanitizedExisting = existingContent.map((block) => {
            if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
              const cleaned = scrubForwardedBase64FromText(block.text, allImages);
              if (cleaned !== block.text) {
                scrubbedAnyText = true;
                return { ...block, text: cleaned };
              }
            }
            return block;
          });
          if (missing.length === 0 && !scrubbedAnyText) {
            return undefined;
          }
          return {
            content: [...sanitizedExisting, ...missing],
          };
        }

        return undefined;
      });
    };

    const mcpExtension = wrapMcpExtensionFactory(
      createMcpExtension({
        loadConfig: () => ({
          servers: [],
          errors: [],
          autoEnableCodemode: mcpExposure === "codemode",
        }),
        logPath: join(agentDir, "mcp.log"),
        startupWaitMs: mcpConnectTimeoutMs,
      }),
    );

    const extensionFactories: Array<{ name: string; factory: ExtensionFactory; hidden: boolean }> = [
      { name: "nous-pi-acp-bridge", factory: bridgeExtension, hidden: true },
      {
        name: "nous-core-ergonomics",
        factory: createCoreErgonomicsExtension({
          cwd,
          readOnly,
          onPlanUpdate: notifySessionPlanUpdate,
          onCompactionEvent: notifySessionCompaction,
        }),
        hidden: true,
      },
      {
        name: "nous-background-tasks",
        factory: createBackgroundTasksExtension({
          cwd,
          registry: backgroundTasks,
        }),
        hidden: true,
      },
      {
        name: "nous-web-and-docs",
        factory: createWebAndDocsExtension({
          cwd,
          agentDir,
        }),
        hidden: true,
      },
      {
        name: "nous-subagents",
        factory: createSubagentsExtension({
          manager: subagents,
          depth: 1,
          cwd,
        }),
        hidden: true,
      },
      {
        name: "nous-swarm",
        factory: createSwarmExtension({
          coordinator: swarm,
        }),
        hidden: true,
      },
      {
        name: "nous-codemode-workflow",
        factory: createCodemodeWorkflowExtension({
          subagentManager: subagents,
          budgetManager: workflowBudgets,
          exposeCodemodeTool: mcpExposure === "codemode",
          enableWorkflowTool: true,
          depth: 1,
          cwd,
        }),
        hidden: true,
      },
      { name: "mcp", factory: mcpExtension, hidden: true },
    ];
    if (mcpExposure === "deferred") {
      extensionFactories.push({
        name: "tool-search",
        factory: createToolSearchExtension(),
        hidden: true,
      });
    }

    const systemPromptResourceOpts =
      params.systemPrompt?.mode === "replace"
        ? {
            systemPrompt: enableHarnessPrompt
              ? `${params.systemPrompt.text}\n\n${PI_ACP_HARNESS_PROMPT}`
              : params.systemPrompt.text,
          }
        : params.systemPrompt?.mode === "append"
          ? {
              appendSystemPrompt: enableHarnessPrompt
                ? [PI_ACP_HARNESS_PROMPT, params.systemPrompt.text]
                : [params.systemPrompt.text],
            }
          : enableHarnessPrompt
            ? { appendSystemPrompt: [PI_ACP_HARNESS_PROMPT] }
            : {};

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      ...systemPromptResourceOpts,
      extensionFactories,
    });
    await resourceLoader.reload();

    // Prefer explicit inherited model (e.g. from fork/reload), then first custom model from `models.json`
    const inheritedModel = params.initialModel
      ? (resolvePiModelById(
          modelRuntime,
          agentDir,
          `${params.initialModel.provider}/${params.initialModel.id}`,
        ) ?? params.initialModel)
      : undefined;
    const discoveredCustom = discoverPiModelsFromDir(agentDir);
    const initialModel =
      inheritedModel ??
      (discoveredCustom.length > 0
        ? resolvePiModelById(modelRuntime, agentDir, discoveredCustom[0]!.id)
        : undefined);

    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      settingsManager,
      sessionManager: params.sessionManager,
      resourceLoader,
      tools: readOnly ? [...PI_BUILTIN_READ_ONLY_TOOLS] : [...PI_BUILTIN_NORMAL_TOOLS],
      ...(readOnly ? { excludeTools: [...PI_READ_ONLY_EXCLUDED_TOOLS] } : {}),
      ...(initialModel ? { model: initialModel } : {}),
      ...(params.initialThinkingLevel ? { thinkingLevel: params.initialThinkingLevel } : {}),
    });

    await session.bindExtensions({
      mode: "rpc",
    });

    // Freeze deterministic resting tool order before turn 1 to protect Prefix KV Prompt Cache hit rates.
    // Zero Resting Tax: exclude Swarm tools at rest; they activate ONLY on `/swarm` or `/teamwork`.
    const swarmToolSet = new Set(SWARM_TOOL_NAMES);
    const currentActiveTools = session.getActiveToolNames();
    const restingTools = currentActiveTools.filter((name) => !swarmToolSet.has(name));
    const deterministicActiveTools = computeDeterministicToolOrder(restingTools);
    if (
      deterministicActiveTools.length !== currentActiveTools.length ||
      deterministicActiveTools.some((name, idx) => name !== currentActiveTools[idx])
    ) {
      session.setActiveToolsByName([]);
      session.setActiveToolsByName(deterministicActiveTools);
    }

    const initialPermissionMode: SessionPermissionMode = readOnly
      ? "read_only"
      : params.initialPermissionMode
        ? params.initialPermissionMode
        : bypassPermissions
          ? "full_access"
          : params.initialModeId && PI_PERMISSION_MODES.has(params.initialModeId)
            ? (params.initialModeId as SessionPermissionMode)
            : "ask";
    const initialPermissionModeExplicit =
      readOnly ||
      bypassPermissions ||
      Boolean(params.initialPermissionMode) ||
      Boolean(params.initialModeId && PI_PERMISSION_MODES.has(params.initialModeId));
    const initialPlanMode = params.initialPlanMode ?? params.initialModeId === "plan";
    const initialModeId: PiSessionModeId = initialPlanMode
      ? "plan"
      : readOnly
        ? "read_only"
        : (params.initialModeId ?? (bypassPermissions ? "full_access" : "default"));

    const managed: ManagedPiSession = {
      sessionId: params.sessionManager.getSessionId(),
      cwd,
      currentModeId: initialModeId,
      permissionMode: initialPermissionMode,
      permissionModeExplicit: initialPermissionModeExplicit,
      planMode: initialPlanMode,
      session,
      sessionManager: params.sessionManager,
      modelRuntime,
      backgroundTasks,
      subagents,
      swarm,
      restingActiveTools: deterministicActiveTools,
      workflowBudgets,
      mcpExtensionApi: capturedMcpApi,
      registeredMcpSignature: "",
      verifiedHubMcpServerNames: new Set(),
      isPrompting: false,
      activeTurnToken: null,
      cancelRequested: false,
      activeClient: null,
      lastClient: null,
      preWriteSnapshots: new Map(),
      toolArgsByCallId: new Map(),
      codemodePendingImages: new Map(),
      ...(params.systemPrompt?.text
        ? { systemPromptText: params.systemPrompt.text, systemPromptMode: params.systemPrompt.mode }
        : {}),
    };
    managedRef = managed;

    await syncSessionMcpServers(managed, params.mcpServers);

    const superseded = sessions.get(managed.sessionId);
    if (superseded && superseded !== managed) {
      await disposeManagedSession(superseded);
    }
    sessions.set(managed.sessionId, managed);
    return managed;
  }

  async function loadOrResumeSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: acp.McpServer[];
    systemPrompt: { mode: "append" | "replace"; text: string } | null;
  }): Promise<ManagedPiSession> {
    const { sessionId, cwd, mcpServers, systemPrompt: sp } = params;

    // Deduplicate concurrent load/resume requests for the same sessionId so duplicate
    // AgentSession instances are never spawned or leaked.
    const inflight = pendingLoads.get(sessionId);
    if (inflight) {
      const loaded = await inflight;
      if (sp && sp.text !== loaded.systemPromptText) {
        return loadOrResumeSession(params);
      }
      await syncSessionMcpServers(loaded, mcpServers);
      return loaded;
    }

    const loadTask = (async (): Promise<ManagedPiSession> => {
      const existing = sessions.get(sessionId);
      if (existing) {
        if (sp && sp.text !== existing.systemPromptText) {
          return reloadExistingSessionWithSystemPrompt(existing, cwd, sp, mcpServers);
        }
        await syncSessionMcpServers(existing, mcpServers);
        return existing;
      }
      const sessionFile = findPersistedSessionFile(sessionDir, cwd, sessionId);
      if (!sessionFile) {
        throw acp.RequestError.resourceNotFound(sessionId);
      }
      const sm = SessionManager.open(sessionFile, sessionDir, cwd);
      return createManagedSession({
        cwd,
        sessionManager: sm,
        mcpServers,
        systemPrompt: sp,
      });
    })();

    pendingLoads.set(sessionId, loadTask);
    try {
      return await loadTask;
    } finally {
      if (pendingLoads.get(sessionId) === loadTask) {
        pendingLoads.delete(sessionId);
      }
    }
  }

  async function reloadExistingSessionWithSystemPrompt(
    existing: ManagedPiSession,
    cwd: string,
    incomingSp: { mode: "append" | "replace"; text: string },
    mcpServers: acp.McpServer[] | undefined,
  ): Promise<ManagedPiSession> {
    const inheritedModel = existing.session.model;
    const inheritedThinking = existing.session.thinkingLevel;
    const inheritedModeId = existing.currentModeId;
    const sessionFile = existing.sessionManager.getSessionFile();
    const reusableSm =
      sessionFile && existsSync(sessionFile)
        ? SessionManager.open(sessionFile, sessionDir, cwd)
        : existing.sessionManager;

    await disposeManagedSession(existing);

    return createManagedSession({
      cwd,
      sessionManager: reusableSm,
      mcpServers,
      systemPrompt: incomingSp,
      ...(inheritedModel ? { initialModel: inheritedModel } : {}),
      ...(inheritedThinking ? { initialThinkingLevel: inheritedThinking } : {}),
      initialModeId: inheritedModeId,
    });
  }

  async function disposeManagedSession(managed: ManagedPiSession): Promise<void> {
    sessions.delete(managed.sessionId);
    managed.codemodePendingImages.clear();
    try {
      managed.workflowBudgets.disposeAll();
    } catch {
      // ignore workflow budget cleanup errors
    }
    try {
      await managed.swarm.dispose();
    } catch {
      // ignore swarm teardown errors
    }
    try {
      await managed.subagents.dispose();
    } catch {
      // ignore subagent teardown errors
    }
    try {
      await managed.backgroundTasks.dispose();
    } catch {
      // ignore background task teardown errors
    }
    try {
      await managed.session.abort();
    } catch {
      // ignore abort errors during shutdown
    }
    try {
      await managed.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } catch {
      // ignore shutdown hook errors
    }
    try {
      managed.session.dispose();
    } catch {
      // ignore
    }
    try {
      await managed.modelRuntime.dispose();
    } catch {
      // ignore
    }
  }

  async function disposeAll(): Promise<void> {
    const active = [...sessions.values()];
    await Promise.all(active.map((m) => disposeManagedSession(m)));
  }

  const app = acp
    .agent({ name: "nous-pi-acp" })
    .onRequest(acp.methods.agent.initialize, async () => {
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: true,
            embeddedContext: true,
          },
          mcpCapabilities: {
            http: true,
            sse: true,
          },
          sessionCapabilities: {
            fork: {},
            resume: {},
            close: {},
            systemPrompt: {},
          } as acp.SessionCapabilities,
        },
        agentInfo: {
          name: "nous-pi-acp",
          version: PI_ACP_SERVER_VERSION,
        },
        _meta: {
          steering: { supported: true },
          supportsConfigOptions: true,
        },
      };
    })
    .onRequest(acp.methods.agent.session.new, async (ctx) => {
      const cwd = ctx.params.cwd;
      if (!cwd || !isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be an absolute path");
      }
      const sp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
      const sm = SessionManager.create(cwd, sessionDir);
      const managed = await createManagedSession({
        cwd,
        sessionManager: sm,
        mcpServers: ctx.params.mcpServers,
        systemPrompt: sp,
      });
      scheduleAvailableCommandsUpdate(ctx.client, managed.sessionId);
      return {
        sessionId: managed.sessionId,
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
        modes: buildSessionModes(managed.currentModeId),
      };
    })
    .onRequest(acp.methods.agent.session.load, async (ctx) => {
      const sessionId = ctx.params.sessionId;
      const cwd = ctx.params.cwd;
      if (!sessionId) {
        throw acp.RequestError.invalidParams({ sessionId }, "sessionId is required");
      }
      if (!cwd || !isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be an absolute path");
      }
      const sp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
      const managed = await loadOrResumeSession({
        sessionId,
        cwd,
        mcpServers: ctx.params.mcpServers,
        systemPrompt: sp,
      });
      scheduleAvailableCommandsUpdate(ctx.client, managed.sessionId);
      return {
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
        modes: buildSessionModes(managed.currentModeId),
      };
    })
    .onRequest(acp.methods.agent.session.resume, async (ctx) => {
      const sessionId = ctx.params.sessionId;
      const cwd = ctx.params.cwd;
      if (!sessionId) {
        throw acp.RequestError.invalidParams({ sessionId }, "sessionId is required");
      }
      if (!cwd || !isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be an absolute path");
      }
      const sp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
      const managed = await loadOrResumeSession({
        sessionId,
        cwd,
        mcpServers: ctx.params.mcpServers,
        systemPrompt: sp,
      });
      scheduleAvailableCommandsUpdate(ctx.client, managed.sessionId);
      return {
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
        modes: buildSessionModes(managed.currentModeId),
      };
    })
    .onRequest(
      "session/fork",
      (raw) =>
        raw as {
          sessionId: string;
          cwd: string;
          mcpServers?: acp.McpServer[];
          systemPrompt?: unknown;
        },
      async (ctx) => {
        const sourceSessionId = ctx.params.sessionId;
        const targetCwd = ctx.params.cwd;
        if (!sourceSessionId) {
          throw acp.RequestError.invalidParams(
            { sessionId: sourceSessionId },
            "sessionId is required",
          );
        }
        if (!targetCwd || !isAbsolute(targetCwd)) {
          throw acp.RequestError.invalidParams({ cwd: targetCwd }, "cwd must be an absolute path");
        }

        const activeSource = sessions.get(sourceSessionId);
        let sourceFile = activeSource?.sessionManager.getSessionFile();
        if (!sourceFile || !existsSync(sourceFile)) {
          sourceFile = findPersistedSessionFile(
            sessionDir,
            activeSource?.cwd ?? targetCwd,
            sourceSessionId,
          );
        }

        let forkedSm: SessionManager;
        if (sourceFile && existsSync(sourceFile)) {
          forkedSm = SessionManager.forkFrom(sourceFile, targetCwd, sessionDir);
        } else if (activeSource) {
          forkedSm = SessionManager.create(targetCwd, sessionDir, {
            parentSession: sourceSessionId,
          });
        } else {
          throw acp.RequestError.resourceNotFound(sourceSessionId);
        }

        const incomingSp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
        const inheritedSp =
          incomingSp ??
          (activeSource?.systemPromptText
            ? {
                mode: activeSource.systemPromptMode ?? ("append" as const),
                text: activeSource.systemPromptText,
              }
            : null);

        const managed = await createManagedSession({
          cwd: targetCwd,
          sessionManager: forkedSm,
          mcpServers: ctx.params.mcpServers,
          systemPrompt: inheritedSp,
          ...(activeSource?.session.model ? { initialModel: activeSource.session.model } : {}),
          ...(activeSource?.session.thinkingLevel
            ? { initialThinkingLevel: activeSource.session.thinkingLevel }
            : {}),
          initialModeId: activeSource?.planMode ? "plan" : (activeSource?.currentModeId ?? "default"),
          initialPlanMode: activeSource?.planMode ?? (activeSource?.currentModeId === "plan"),
          ...(activeSource?.permissionMode ? { initialPermissionMode: activeSource.permissionMode } : {}),
        });

        scheduleAvailableCommandsUpdate(ctx.client, managed.sessionId);
        return {
          sessionId: managed.sessionId,
          configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
          modes: buildSessionModes(managed.currentModeId),
        };
      },
    )
    .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
      const managed = sessions.get(ctx.params.sessionId);
      if (!managed) {
        throw acp.RequestError.resourceNotFound(ctx.params.sessionId);
      }
      const rawModeId = String(ctx.params.modeId ?? "").trim().toLowerCase();
      if (
        rawModeId !== "default" &&
        rawModeId !== "plan" &&
        !PI_PERMISSION_MODES.has(rawModeId)
      ) {
        throw acp.RequestError.invalidParams(
          { modeId: ctx.params.modeId },
          `Unsupported Pi session mode "${ctx.params.modeId}" (expected "default", "plan", "full_access", "auto_edit", "ask", or "read_only")`,
        );
      }
      if (readOnly && rawModeId !== "read_only" && rawModeId !== "plan" && rawModeId !== "default") {
        throw acp.RequestError.invalidParams(
          { modeId: ctx.params.modeId },
          `Pi process started with --read-only cannot escalate to "${ctx.params.modeId}"`,
        );
      }
      if (rawModeId === "plan") {
        managed.planMode = true;
        managed.currentModeId = "plan";
      } else if (rawModeId === "default") {
        managed.planMode = false;
        managed.currentModeId = readOnly ? "read_only" : "default";
      } else {
        managed.permissionMode = rawModeId as SessionPermissionMode;
        managed.permissionModeExplicit = true;
        managed.currentModeId = managed.planMode ? "plan" : (rawModeId as PiSessionModeId);
      }
      await ctx.client
        .notify(acp.methods.client.session.update, {
          sessionId: managed.sessionId,
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: managed.currentModeId,
          },
        })
        .catch(() => undefined);
      return {};
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
      const managed = sessions.get(ctx.params.sessionId);
      if (!managed) {
        throw acp.RequestError.resourceNotFound(ctx.params.sessionId);
      }
      const configId = String(ctx.params.configId ?? "").trim().toLowerCase();
      const rawValue = typeof ctx.params.value === "string" ? ctx.params.value.trim() : "";

      if (configId === "model") {
        const resolved = resolvePiModelById(managed.modelRuntime, agentDir, rawValue);
        if (!resolved) {
          throw acp.RequestError.invalidParams(
            { configId: ctx.params.configId, value: ctx.params.value },
            `Unknown Pi model "${rawValue}"`,
          );
        }
        await managed.session.setModel(resolved);
        if (managed.session.supportsThinking()) {
          const availableLevels = managed.session.getAvailableThinkingLevels();
          if (
            availableLevels.length > 0 &&
            !availableLevels.includes(managed.session.thinkingLevel)
          ) {
            managed.session.setThinkingLevel(managed.session.thinkingLevel);
          }
        }
      } else if (
        configId === "effort" ||
        configId === "thought_level" ||
        configId === "reasoning_effort" ||
        configId === "thinking"
      ) {
        const level = normalizeThinkingLevel(rawValue);
        if (!level) {
          throw acp.RequestError.invalidParams(
            { configId: ctx.params.configId, value: ctx.params.value },
            `Unsupported thinking level "${rawValue}"`,
          );
        }
        if (!managed.session.model || managed.session.supportsThinking()) {
          managed.session.setThinkingLevel(level);
        }
      } else {
        throw acp.RequestError.invalidParams(
          { configId: ctx.params.configId },
          `Unsupported config option "${ctx.params.configId}"`,
        );
      }

      return {
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
      };
    })
    .onRequest(acp.methods.agent.session.close, async (ctx) => {
      const managed = sessions.get(ctx.params.sessionId);
      if (managed) {
        await disposeManagedSession(managed);
      }
      return {};
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const managed = sessions.get(ctx.params.sessionId);
      if (!managed) {
        throw acp.RequestError.resourceNotFound(ctx.params.sessionId);
      }
      if (managed.isPrompting) {
        throw acp.RequestError.invalidRequest(
          { sessionId: managed.sessionId },
          "Session already has an active prompt in flight",
        );
      }

      const myTurnToken = Symbol("pi-acp-turn");
      managed.isPrompting = true;
      managed.activeTurnToken = myTurnToken;
      managed.cancelRequested = false;
      managed.activeClient = ctx.client;
      managed.lastClient = ctx.client;
      managed.subagents.beginTurn();

      const nativeSlash = parseLeadingNativeSlashCommand(ctx.params.prompt);
      if (nativeSlash) {
        const pendingSlashNotifies: Promise<void>[] = [];
        const sendSlashUpdate = (update: acp.SessionUpdate) => {
          pendingSlashNotifies.push(
            ctx.client
              .notify(acp.methods.client.session.update, {
                sessionId: managed.sessionId,
                update,
              })
              .catch(() => undefined),
          );
        };
        const onSlashAbort = () => {
          if (managed.activeTurnToken !== myTurnToken) return;
          managed.cancelRequested = true;
          managed.session.abortCompaction();
          void managed.session.abort();
        };
        ctx.signal.addEventListener("abort", onSlashAbort, { once: true });

        try {
          if (nativeSlash.command === "compact") {
            try {
              const compaction = await managed.session.compact(
                nativeSlash.args.length > 0 ? nativeSlash.args : undefined,
              );
              const contextWindow = managed.session.model?.contextWindow ?? 200_000;
              const u = compaction.usage;
              let compactInput = 0;
              let compactCacheRead = 0;
              let compactCacheWrite = 0;
              let compactOutput = 0;
              let compactCostUsd = 0;

              if (u) {
                const uncached = Math.max(0, Math.trunc(u.input ?? 0));
                compactCacheRead = Math.max(0, Math.trunc(u.cacheRead ?? 0));
                compactCacheWrite = Math.max(0, Math.trunc(u.cacheWrite ?? 0));
                compactOutput = Math.max(0, Math.trunc(u.output ?? 0));
                compactInput = uncached + compactCacheRead + compactCacheWrite;
                compactCostUsd =
                  typeof u.cost?.total === "number" && Number.isFinite(u.cost.total)
                    ? u.cost.total
                    : 0;
              }

              const ctxAfter = managed.session.getContextUsage();
              const estimatedUsed =
                compaction.estimatedTokensAfter ?? ctxAfter?.tokens ?? (compactInput > 0 ? compactInput : undefined);
              if (estimatedUsed !== undefined || compactInput > 0 || compactOutput > 0) {
                const usedVal = Math.max(0, Math.trunc(estimatedUsed ?? 0));
                sendSlashUpdate({
                  sessionUpdate: "usage_update",
                  used: usedVal,
                  size: ctxAfter?.contextWindow ?? contextWindow,
                  ...(compactCostUsd > 0 ? { cost: { amount: compactCostUsd, currency: "USD" } } : {}),
                  ...(compactInput > 0 || compactOutput > 0
                    ? {
                        _meta: {
                          inputTokens: compactInput,
                          uncachedInputTokens: Math.max(
                            0,
                            compactInput - compactCacheRead - compactCacheWrite,
                          ),
                          cachedReadTokens: compactCacheRead,
                          cachedWriteTokens: compactCacheWrite,
                          outputTokens: compactOutput,
                          totalTokens: compactInput + compactOutput,
                          peakContextTokens: usedVal,
                          costUsd: compactCostUsd,
                        },
                      }
                    : {}),
                } as acp.SessionUpdate);
              }

              const afterFragment =
                typeof compaction.estimatedTokensAfter === "number"
                  ? `, after: ~${compaction.estimatedTokensAfter} tokens`
                  : "";
              const summaryBody = compaction.summary.trim();
              const msg = summaryBody
                ? `Compacted conversation context (before: ${compaction.tokensBefore} tokens${afterFragment}).\n\n${summaryBody}`
                : `Compacted conversation context (before: ${compaction.tokensBefore} tokens${afterFragment}).`;
              sendSlashUpdate({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: msg },
              });

              const compactTotal = compactInput + compactOutput;
              return {
                stopReason: "end_turn" as const,
                ...(compactTotal > 0
                  ? {
                      usage: {
                        inputTokens: compactInput,
                        cachedReadTokens: compactCacheRead,
                        cachedWriteTokens: compactCacheWrite,
                        outputTokens: compactOutput,
                        totalTokens: compactTotal,
                      },
                    }
                  : {}),
                ...(compactCostUsd > 0 ? { _meta: { costUsd: compactCostUsd } } : {}),
              };
            } catch (err) {
              if (managed.cancelRequested || ctx.signal.aborted) {
                return { stopReason: "cancelled" as const };
              }
              const errMsg = err instanceof Error ? err.message : String(err);
              if (/(?:nothing|already)\s+to\s+compact|already\s+compacted/i.test(errMsg)) {
                sendSlashUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Context compaction skipped: ${errMsg}` },
                });
                return { stopReason: "end_turn" as const };
              }
              throw err;
            }
          }

          if (nativeSlash.command === "context") {
            const ctxUsage = managed.session.getContextUsage();
            const stats = managed.session.getSessionStats();
            const activeModel = managed.session.model;
            const modelLabel = activeModel ? `${activeModel.provider}/${activeModel.id}` : "unset";
            const windowSize = ctxUsage?.contextWindow ?? activeModel?.contextWindow ?? 0;
            const usageLine =
              ctxUsage && ctxUsage.tokens !== null
                ? `${ctxUsage.tokens.toLocaleString()} / ${windowSize.toLocaleString()} tokens${
                    ctxUsage.percent !== null ? ` (${ctxUsage.percent.toFixed(1)}%)` : ""
                  }`
                : `unknown / ${windowSize.toLocaleString()} tokens`;
            const lines = [
              "**Context Usage**",
              `- Model: \`${modelLabel}\``,
              `- Mode: \`${managed.currentModeId}\``,
              `- Context Window: ${usageLine}`,
              `- Messages: ${stats.totalMessages} (user: ${stats.userMessages}, assistant: ${stats.assistantMessages})`,
              `- Session Tokens: input ${stats.tokens.input.toLocaleString()}, output ${stats.tokens.output.toLocaleString()}, cacheRead ${stats.tokens.cacheRead.toLocaleString()}`,
            ];
            sendSlashUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: lines.join("\n") },
            });
            return { stopReason: "end_turn" as const };
          }

          // `/mcp`: read-only inventory of registered MCP servers (never exposing headers/env secrets)
          const registeredServers = managed.mcpExtensionApi?.getMcpServers() ?? [];
          const lines =
            registeredServers.length === 0
              ? ["**MCP Servers**", "- No MCP servers registered for this session."]
              : [
                  "**MCP Servers**",
                  ...registeredServers.map((s) => {
                    const cfg = s.config as { type?: string; exposure?: string; timeout?: number };
                    const kind = cfg.type ?? "unknown";
                    const exp = cfg.exposure ?? mcpExposure;
                    const timeoutSuffix =
                      typeof cfg.timeout === "number" ? `, timeout=${cfg.timeout}s` : "";
                    const hubTag = managed.verifiedHubMcpServerNames.has(
                      normalizeMcpServerNamespace(s.name),
                    )
                      ? " [nous-hub]"
                      : "";
                    return `- \`${s.name}\` (${kind}, exposure=${exp}${timeoutSuffix})${hubTag}`;
                  }),
                ];
          sendSlashUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: lines.join("\n") },
          });
          return { stopReason: "end_turn" as const };
        } finally {
          ctx.signal.removeEventListener("abort", onSlashAbort);
          await Promise.allSettled(pendingSlashNotifies);
          if (managed.activeTurnToken === myTurnToken) {
            managed.isPrompting = false;
            managed.activeTurnToken = null;
            managed.activeClient = null;
          }
        }
      }

      const { text, images } = extractPromptInput(ctx.params.prompt);
      const swarmSlash = parseLeadingSwarmSlashCommand(ctx.params.prompt);
      let swarmActivatedInTurn = false;
      let preparedText = text;
      if (swarmSlash) {
        const { roomId } = managed.swarm.activateForTurn({
          command: swarmSlash.command,
          goal: swarmSlash.goal,
        });
        swarmActivatedInTurn = true;
        managed.session.setActiveToolsByName([...managed.restingActiveTools, ...SWARM_TOOL_NAMES]);
        const activationBanner = buildSwarmCoordinatorActivationPrompt({
          command: swarmSlash.command,
          roomId,
          goal: swarmSlash.goal,
        });
        const extraBlocks = text
          .replace(/^\/(?:swarm|teamwork)(?:\s+[^\n]*)?\n?/i, "")
          .trim();
        preparedText =
          extraBlocks && extraBlocks !== swarmSlash.goal
            ? `${activationBanner}\n\n${extraBlocks}`
            : activationBanner;
      }

      const activeModel = managed.session.model;
      const modelInputModalities = Array.isArray((activeModel as { input?: unknown } | undefined)?.input)
        ? ((activeModel as { input: unknown[] }).input)
        : null;
      const modelSupportsImage =
        modelInputModalities === null || modelInputModalities.includes("image");
      const effectiveImages = modelSupportsImage ? images : [];
      const effectiveText =
        images.length > 0 && !modelSupportsImage
          ? `${preparedText}${preparedText ? "\n\n" : ""}[Image attachment${images.length > 1 ? `s (${images.length})` : ""} omitted: active model "${activeModel ? `${activeModel.provider}/${activeModel.id}` : "unknown"}" does not support image input]`
          : preparedText;

      let turnUncachedInput = 0;
      let turnCacheRead = 0;
      let turnCacheWrite = 0;
      let turnOutput = 0;
      let turnCostUsd = 0;
      let lastAssistant: PiAssistantMessageLike | null = null;
      let hasEmittedTextInTurn = false;
      let pendingMessageParagraphBreak = false;
      let lastEmittedTextTail = "";
      const pendingNotifies: Promise<void>[] = [];

      const enqueueUpdate = (update: acp.SessionUpdate) => {
        const p = ctx.client
          .notify(acp.methods.client.session.update, {
            sessionId: managed.sessionId,
            update,
          })
          .catch(() => undefined);
        pendingNotifies.push(p);
      };

      const unsubscribe = managed.session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "message_start" && event.message.role === "assistant") {
          if (hasEmittedTextInTurn) {
            pendingMessageParagraphBreak = true;
          }
          return;
        }

        if (event.type === "message_update") {
          const ame = event.assistantMessageEvent;
          if (ame.type === "thinking_delta" && ame.delta) {
            enqueueUpdate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: ame.delta },
            });
          } else if (ame.type === "text_delta" && ame.delta) {
            let delta = ame.delta;
            if (pendingMessageParagraphBreak) {
              pendingMessageParagraphBreak = false;
              const endsWithWhitespace = /\s$/.test(lastEmittedTextTail);
              const startsWithNewline = /^\r?\n/.test(delta);
              if (!endsWithWhitespace && !startsWithNewline) {
                delta = `\n\n${delta}`;
              } else if (
                endsWithWhitespace &&
                !/\r?\n\r?\n$/.test(lastEmittedTextTail) &&
                !startsWithNewline
              ) {
                delta = /\r?\n$/.test(lastEmittedTextTail)
                  ? `\n${delta}`
                  : `\n\n${delta.trimStart()}`;
              }
            }
            hasEmittedTextInTurn = true;
            lastEmittedTextTail = (lastEmittedTextTail + delta).slice(-4);
            enqueueUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: delta },
            });
          }
          return;
        }

        if (event.type === "tool_execution_start") {
          if (event.toolName === "workflow_scope") {
            return;
          }
          const argsObj =
            event.args && typeof event.args === "object" && !Array.isArray(event.args)
              ? (event.args as Record<string, unknown>)
              : {};
          managed.toolArgsByCallId.set(event.toolCallId, {
            toolName: event.toolName,
            args: argsObj,
          });
          const meta = buildStructuredToolMetaSafe(event.toolName, argsObj, managed.cwd);
          enqueueUpdate({
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: meta.title,
            kind: meta.kind,
            status: "in_progress",
            rawInput: meta.rawInput,
            ...(meta.locations ? { locations: meta.locations } : {}),
            ...(event.toolName ? { name: event.toolName } : {}),
          } as acp.SessionUpdate);
          return;
        }

        if (event.type === "tool_execution_end") {
          if (event.toolName === "workflow_scope") {
            return;
          }
          const tracked = managed.toolArgsByCallId.get(event.toolCallId);
          managed.toolArgsByCallId.delete(event.toolCallId);
          const preWrite = managed.preWriteSnapshots.get(event.toolCallId);
          managed.preWriteSnapshots.delete(event.toolCallId);

          const argsObj = tracked?.args ?? {};
          const meta = buildStructuredToolMetaSafe(event.toolName, argsObj, managed.cwd);
          const resultText = formatToolResultText(event.result);
          const diffBlocks = event.isError
            ? []
            : buildToolCallDiffBlocks(event.toolName, argsObj, managed.cwd, preWrite);
          const content: acp.ToolCallContent[] = [
            ...diffBlocks,
            ...(resultText
              ? [{ type: "content" as const, content: { type: "text" as const, text: resultText } }]
              : []),
          ];
          const structuredJsonRawOutput =
            diffBlocks.length === 0 ? parsePlainStructuredJsonResult(resultText) : undefined;

          enqueueUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            title: meta.title,
            kind: meta.kind,
            status: event.isError ? "failed" : "completed",
            rawInput: meta.rawInput,
            ...(structuredJsonRawOutput !== undefined ? { rawOutput: structuredJsonRawOutput } : {}),
            ...(content.length > 0 ? { content } : {}),
            ...(meta.locations ? { locations: meta.locations } : {}),
            ...(event.toolName ? { name: event.toolName } : {}),
          } as acp.SessionUpdate);
          return;
        }

        if (event.type === "message_end" && event.message.role === "assistant") {
          if (hasEmittedTextInTurn) {
            pendingMessageParagraphBreak = true;
          }
          const assistantMsg = event.message as unknown as PiAssistantMessageLike;
          lastAssistant = assistantMsg;
          const u = assistantMsg.usage;
          if (u) {
            const stepUncached = Math.max(0, Math.trunc(u.input ?? 0));
            const stepCacheRead = Math.max(0, Math.trunc(u.cacheRead ?? 0));
            const stepCacheWrite = Math.max(0, Math.trunc(u.cacheWrite ?? 0));
            const stepOutput = Math.max(0, Math.trunc(u.output ?? 0));
            const stepTotalInput = stepUncached + stepCacheRead + stepCacheWrite;
            const stepTotal = stepTotalInput + stepOutput;
            const stepCost =
              typeof u.cost?.total === "number" && Number.isFinite(u.cost.total)
                ? u.cost.total
                : 0;

            turnUncachedInput += stepUncached;
            turnCacheRead += stepCacheRead;
            turnCacheWrite += stepCacheWrite;
            turnOutput += stepOutput;
            turnCostUsd += stepCost;

            const contextWindow = managed.session.model?.contextWindow ?? 200_000;
            enqueueUpdate({
              sessionUpdate: "usage_update",
              used: stepTotalInput,
              size: contextWindow,
              ...(stepCost > 0 ? { cost: { amount: stepCost, currency: "USD" } } : {}),
              _meta: {
                inputTokens: stepTotalInput,
                uncachedInputTokens: stepUncached,
                cachedReadTokens: stepCacheRead,
                cachedWriteTokens: stepCacheWrite,
                outputTokens: stepOutput,
                totalTokens: stepTotal,
                peakContextTokens: stepTotalInput,
                costUsd: stepCost,
              },
            } as acp.SessionUpdate);
          }
        }
      });

      const onSignalAbort = () => {
        if (managed.activeTurnToken !== myTurnToken) return;
        managed.cancelRequested = true;
        managed.workflowBudgets.disposeAll();
        void managed.swarm.cancelAll();
        void managed.subagents.cancelAllRunning();
        void managed.session.abort();
      };
      ctx.signal.addEventListener("abort", onSignalAbort, { once: true });

      try {
        await managed.session.prompt(effectiveText, {
          expandPromptTemplates: false,
          ...(effectiveImages.length > 0 ? { images: effectiveImages } : {}),
          source: "rpc",
        });
        await managed.session.waitForIdle();
      } catch (err) {
        if (!managed.cancelRequested && !ctx.signal.aborted) {
          throw err;
        }
      } finally {
        ctx.signal.removeEventListener("abort", onSignalAbort);
        unsubscribe();
        if (swarmActivatedInTurn) {
          await managed.swarm.deactivateAfterTurn({
            cancelled: managed.cancelRequested || ctx.signal.aborted,
          });
          managed.session.setActiveToolsByName([]);
          managed.session.setActiveToolsByName(managed.restingActiveTools);
        }
        await Promise.allSettled(pendingNotifies);
        if (managed.activeTurnToken === myTurnToken) {
          managed.isPrompting = false;
          managed.activeTurnToken = null;
          managed.activeClient = null;
          managed.codemodePendingImages.clear();
        }
      }

      const finalMsg = lastAssistant as PiAssistantMessageLike | null;
      if (
        !managed.cancelRequested &&
        !ctx.signal.aborted &&
        finalMsg?.stopReason === "error" &&
        finalMsg.errorMessage
      ) {
        throw new Error(finalMsg.errorMessage);
      }

      const stopReason: acp.StopReason =
        managed.cancelRequested || ctx.signal.aborted || finalMsg?.stopReason === "aborted"
          ? "cancelled"
          : finalMsg?.stopReason === "length"
            ? "max_tokens"
            : "end_turn";

      const turnTotalInput = turnUncachedInput + turnCacheRead + turnCacheWrite;
      const turnTotal = turnTotalInput + turnOutput;

      return {
        stopReason,
        ...(turnTotal > 0 || turnTotalInput > 0 || turnOutput > 0
          ? {
              usage: {
                inputTokens: turnTotalInput,
                cachedReadTokens: turnCacheRead,
                cachedWriteTokens: turnCacheWrite,
                outputTokens: turnOutput,
                totalTokens: turnTotal,
              },
            }
          : {}),
        ...(turnCostUsd > 0 ? { _meta: { costUsd: turnCostUsd } } : {}),
      };
    })
    .onRequest(
      "_session/collab_post",
      (raw) => raw,
      async (ctx) => {
        const rec =
          ctx.params && typeof ctx.params === "object" && !Array.isArray(ctx.params)
            ? (ctx.params as Record<string, unknown>)
            : {};
        const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
        const content = typeof rec.content === "string" ? rec.content.trim() : "";
        const channel = typeof rec.channel === "string" ? rec.channel.trim() : undefined;
        const kind = typeof rec.kind === "string" ? rec.kind.trim() : undefined;
        const mentions = Array.isArray(rec.mentions)
          ? rec.mentions.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          : undefined;
        const managed = sessions.get(sessionId);
        if (!managed) {
          return { accepted: false, reason: "session_not_found" };
        }
        if (!managed.swarm.isActive()) {
          return { accepted: false, reason: "no_active_swarm" };
        }
        if (!content) {
          return { accepted: false, reason: "empty_content" };
        }
        const injected = managed.swarm.injectOwnerPost({
          content,
          ...(channel ? { channel } : {}),
          ...(kind ? { kind: kind as never } : {}),
          ...(mentions && mentions.length > 0 ? { mentions } : {}),
        });
        await managed.swarm.flushPendingNotifications();
        return {
          accepted: injected.accepted,
          ...(injected.roomId ? { roomId: injected.roomId } : {}),
          ...(injected.post ? { seq: injected.post.seq, post: injected.post } : {}),
          wakeTargetHandles: injected.wakeTargetHandles,
        };
      },
    )
    .onNotification(
      "session/collab_post",
      (raw) => raw,
      async (ctx) => {
        const rec =
          ctx.params && typeof ctx.params === "object" && !Array.isArray(ctx.params)
            ? (ctx.params as Record<string, unknown>)
            : {};
        const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
        const content = typeof rec.content === "string" ? rec.content.trim() : "";
        const channel = typeof rec.channel === "string" ? rec.channel.trim() : undefined;
        const kind = typeof rec.kind === "string" ? rec.kind.trim() : undefined;
        const mentions = Array.isArray(rec.mentions)
          ? rec.mentions.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          : undefined;
        const managed = sessions.get(sessionId);
        if (!managed || !managed.swarm.isActive() || !content) return;
        managed.swarm.injectOwnerPost({
          content,
          ...(channel ? { channel } : {}),
          ...(kind ? { kind: kind as never } : {}),
          ...(mentions && mentions.length > 0 ? { mentions } : {}),
        });
        await managed.swarm.flushPendingNotifications();
      },
    )
    .onRequest(
      "_session/steering",
      (raw) => raw,
      async (ctx) => {
        const { sessionId, text, images } = extractSteerInput(ctx.params);
        const managed = sessions.get(sessionId);
        if (!managed) {
          return { accepted: false, delivered: false, reason: "session_not_found" };
        }
        if (!text.trim() && images.length === 0) {
          return { accepted: false, delivered: false, reason: "empty_steering_input" };
        }
        if (!managed.isPrompting && !managed.session.isStreaming) {
          return { accepted: false, delivered: false, reason: "not_running" };
        }
        if (managed.swarm.isActive() && text.trim()) {
          const injected = managed.swarm.injectOwnerPost({ content: text });
          await managed.swarm.flushPendingNotifications();
          return {
            accepted: injected.accepted,
            delivered: injected.accepted,
            mode: "collab_post",
            ...(injected.roomId ? { roomId: injected.roomId } : {}),
            ...(injected.post ? { seq: injected.post.seq } : {}),
          };
        }
        await managed.session.steer(text, images.length > 0 ? images : undefined, {
          source: "rpc",
        });
        return { accepted: true, delivered: true, mode: "steer" };
      },
    )
    .onNotification(
      "session/steer",
      (raw) => raw,
      async (ctx) => {
        const { sessionId, text, images } = extractSteerInput(ctx.params);
        const managed = sessions.get(sessionId);
        if (!managed || (!text.trim() && images.length === 0)) return;
        if (managed.swarm.isActive() && text.trim()) {
          managed.swarm.injectOwnerPost({ content: text });
          await managed.swarm.flushPendingNotifications();
          return;
        }
        if (managed.isPrompting || managed.session.isStreaming) {
          await managed.session.steer(text, images.length > 0 ? images : undefined, {
            source: "rpc",
          });
        } else {
          await managed.session.followUp(text, images.length > 0 ? images : undefined, {
            source: "rpc",
          });
        }
      },
    )
    .onNotification(acp.methods.agent.session.cancel, async (ctx) => {
      const managed = sessions.get(ctx.params.sessionId);
      if (!managed) return;
      managed.cancelRequested = true;
      managed.workflowBudgets.disposeAll();
      await Promise.allSettled([
        managed.swarm.cancelAll(),
        managed.subagents.cancelAllRunning(),
        managed.backgroundTasks.killAll(),
        managed.session.abort(),
      ]);
    });

  return { app, disposeAll };
}
