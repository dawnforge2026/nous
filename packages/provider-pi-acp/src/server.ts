import * as acp from "@agentclientprotocol/sdk";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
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
import type { PiMcpExposure } from "@nous/protocol";
import { discoverPiModelsFromDir } from "@nous/provider-acp";
import { convertAcpMcpServerToPiConfig } from "./mcp-bridge.js";
import {
  buildStructuredToolMeta,
  extractEditPairs,
  isHubControlledMcpTool,
  isInternalDiscoveryTool,
  isVerifiedHubMcpServer,
  normalizeMcpServerNamespace,
  requestAcpToolPermission,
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
   * NEVER enabled by default — strictly reserved for Nous isolated non-L0 `bypass` worker pools.
   */
  bypassPermissions?: boolean;
  /** Optional MCP connection readiness timeout in ms (defaults to 15000ms). */
  mcpConnectTimeoutMs?: number;
}

interface ManagedPiSession {
  sessionId: string;
  cwd: string;
  session: AgentSession;
  sessionManager: SessionManager;
  modelRuntime: ModelRuntime;
  mcpExtensionApi: ExtensionAPI | null;
  registeredMcpSignature: string;
  verifiedHubMcpServerNames: Set<string>;
  isPrompting: boolean;
  activeTurnToken: symbol | null;
  cancelRequested: boolean;
  activeClient: acp.AgentContext | null;
  preWriteSnapshots: Map<string, string | null>;
  toolArgsByCallId: Map<string, { toolName: string; args: Record<string, unknown> }>;
  systemPromptText?: string;
  systemPromptMode?: "append" | "replace";
}

function normalizeThinkingLevel(raw: string | undefined): PiThinkingLevel | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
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

  const currentEffort = session.thinkingLevel ?? "medium";

  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModelValue,
      options: modelOptions,
    },
    {
      id: "effort",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: VALID_THINKING_LEVELS.map((lvl) => ({
        value: lvl,
        name: lvl,
      })),
    },
  ];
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

function extractPromptInput(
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
      const uri = typeof res.uri === "string" ? res.uri : "";
      if (typeof res.text === "string") {
        textParts.push(uri ? `[Embedded Resource: ${uri}]\n${res.text}` : res.text);
      }
    } else if (rec.type === "resource_link") {
      const uri = typeof rec.uri === "string" ? rec.uri : "";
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

function formatToolResultText(result: unknown): string {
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
    // Always return unwrapped text for Pi's `{ content: [...], structuredContent?, details? }`
    // envelope (including `""` on empty output) — never fall through to `JSON.stringify(result)`.
    return texts.join("\n");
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
  if (lower === "edit") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath) return [];
    const absPath = resolve(cwd, rawPath);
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
    const absPath = resolve(cwd, rawPath);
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
  const bypassPermissions = options.bypassPermissions === true;
  const mcpConnectTimeoutMs =
    typeof options.mcpConnectTimeoutMs === "number" &&
    Number.isFinite(options.mcpConnectTimeoutMs) &&
    options.mcpConnectTimeoutMs > 0
      ? Math.trunc(options.mcpConnectTimeoutMs)
      : MCP_CONNECT_WAIT_TIMEOUT_MS;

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
        api.registerMcpServer(item.name, item.config);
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

    const bridgeExtension: ExtensionFactory = (pi) => {
      capturedMcpApi = pi;

      pi.on("tool_call", async (event, ctx) => {
        const managed = managedRef;
        if (!managed) return undefined;

        const inputObj =
          event.input && typeof event.input === "object" && !Array.isArray(event.input)
            ? (event.input as Record<string, unknown>)
            : {};

        // Capture pre-write file snapshot for structured diff output on `write`
        if (event.toolName === "write" && typeof inputObj.path === "string" && inputObj.path) {
          const absTarget = resolve(managed.cwd, inputObj.path);
          try {
            if (existsSync(absTarget)) {
              const st = statSync(absTarget);
              if (st.isFile() && st.size <= MAX_WRITE_DIFF_SNAPSHOT_BYTES) {
                managed.preWriteSnapshots.set(event.toolCallId, readFileSync(absTarget, "utf-8"));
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

        if (bypassPermissions) {
          return undefined;
        }
        if (isHubControlledMcpTool(event.toolName, managed.verifiedHubMcpServerNames)) {
          // Provenance-verified Hub ControlledToolGateway already enforces L0/L1/L2 & owner approval cards.
          return undefined;
        }
        if (isInternalDiscoveryTool(event.toolName)) {
          // `tool_search` and `codemode` itself are sandboxed; every real tool invoked inside
          // `codemode` re-enters this `tool_call` hook with `parentToolCallId` set.
          return undefined;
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
    };

    const mcpExtension = createMcpExtension({
      loadConfig: () => ({
        servers: [],
        errors: [],
        autoEnableCodemode: mcpExposure === "codemode",
      }),
      logPath: join(agentDir, "mcp.log"),
      startupWaitMs: mcpConnectTimeoutMs,
    });

    const extensionFactories: Array<{ name: string; factory: ExtensionFactory; hidden: boolean }> = [
      { name: "nous-pi-acp-bridge", factory: bridgeExtension, hidden: true },
      { name: "mcp", factory: mcpExtension, hidden: true },
    ];
    if (mcpExposure === "codemode") {
      extensionFactories.push({
        name: "codemode",
        factory: createCodemodeExtension({ mode: "on", models: false }),
        hidden: true,
      });
    } else if (mcpExposure === "deferred") {
      extensionFactories.push({
        name: "tool-search",
        factory: createToolSearchExtension(),
        hidden: true,
      });
    }

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      ...(params.systemPrompt?.mode === "replace"
        ? { systemPrompt: params.systemPrompt.text }
        : params.systemPrompt?.mode === "append"
          ? { appendSystemPrompt: [params.systemPrompt.text] }
          : {}),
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
      ...(initialModel ? { model: initialModel } : {}),
      ...(params.initialThinkingLevel ? { thinkingLevel: params.initialThinkingLevel } : {}),
    });

    await session.bindExtensions({
      mode: "rpc",
    });

    const managed: ManagedPiSession = {
      sessionId: params.sessionManager.getSessionId(),
      cwd,
      session,
      sessionManager: params.sessionManager,
      modelRuntime,
      mcpExtensionApi: capturedMcpApi,
      registeredMcpSignature: "",
      verifiedHubMcpServerNames: new Set(),
      isPrompting: false,
      activeTurnToken: null,
      cancelRequested: false,
      activeClient: null,
      preWriteSnapshots: new Map(),
      toolArgsByCallId: new Map(),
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
    });
  }

  async function disposeManagedSession(managed: ManagedPiSession): Promise<void> {
    sessions.delete(managed.sessionId);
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
      return {
        sessionId: managed.sessionId,
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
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
      return {
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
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
      return {
        configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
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
        });

        return {
          sessionId: managed.sessionId,
          configOptions: buildConfigOptions(managed.session, managed.modelRuntime, agentDir),
        };
      },
    )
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
        managed.session.setThinkingLevel(level);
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

      const { text, images } = extractPromptInput(ctx.params.prompt);
      const activeModel = managed.session.model;
      const modelInputModalities = Array.isArray((activeModel as { input?: unknown } | undefined)?.input)
        ? ((activeModel as { input: unknown[] }).input)
        : null;
      const modelSupportsImage =
        modelInputModalities === null || modelInputModalities.includes("image");
      const effectiveImages = modelSupportsImage ? images : [];
      const effectiveText =
        images.length > 0 && !modelSupportsImage
          ? `${text}${text ? "\n\n" : ""}[Image attachment${images.length > 1 ? `s (${images.length})` : ""} omitted: active model "${activeModel ? `${activeModel.provider}/${activeModel.id}` : "unknown"}" does not support image input]`
          : text;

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
          const argsObj =
            event.args && typeof event.args === "object" && !Array.isArray(event.args)
              ? (event.args as Record<string, unknown>)
              : {};
          managed.toolArgsByCallId.set(event.toolCallId, {
            toolName: event.toolName,
            args: argsObj,
          });
          const meta = buildStructuredToolMeta(event.toolName, argsObj, managed.cwd);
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
          const tracked = managed.toolArgsByCallId.get(event.toolCallId);
          managed.toolArgsByCallId.delete(event.toolCallId);
          const preWrite = managed.preWriteSnapshots.get(event.toolCallId);
          managed.preWriteSnapshots.delete(event.toolCallId);

          const argsObj = tracked?.args ?? {};
          const meta = buildStructuredToolMeta(event.toolName, argsObj, managed.cwd);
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
        await Promise.allSettled(pendingNotifies);
        if (managed.activeTurnToken === myTurnToken) {
          managed.isPrompting = false;
          managed.activeTurnToken = null;
          managed.activeClient = null;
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
      await managed.session.abort();
    });

  return { app, disposeAll };
}
