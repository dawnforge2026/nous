import { randomUUID } from "node:crypto";
import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { EffortLevel, PiRoleName } from "@nous/protocol";
import {
  BudgetExceededError,
  DEFAULT_SUBAGENT_MAX_CONCURRENT,
  type SubagentBudgetHook,
  type SubagentManager,
  type SubagentPreset,
  type SubagentTaskInput,
  type SubagentWorkspaceMode,
} from "./subagents.js";

export { BudgetExceededError };

export interface WorkflowBudgetLimits {
  maxTokens?: number;
  maxAgents?: number;
  maxSeconds?: number;
}

interface ActiveBudgetScope {
  scopeId: string;
  parentScopeId?: string;
  maxTokens?: number;
  maxAgents?: number;
  maxSeconds?: number;
  startedAt: number;
  tokensUsed: number;
  agentsSpawned: number;
  abortController: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  breach: BudgetExceededError | null;
  childAbortFns: Set<() => void>;
  closed: boolean;
}

const CODEMODE_OPTIONS_LINE_RE = /^\s*\/\/\s*@options\s*:/;

/**
 * Host-side scoped budget tracker for QuickJS `codemode` / `workflow_run` scripts.
 * Enforces `maxTokens`, `maxAgents`, and real host wall-clock `maxSeconds` timers
 * (necessary because QuickJS sandboxes intentionally omit timers), cancelling all
 * running sibling subagents immediately upon budget breach or abort.
 */
export class WorkflowBudgetManager {
  private readonly scopes = new Map<string, ActiveBudgetScope>();

  public enterScope(
    limits: WorkflowBudgetLimits,
    parentScopeId?: string,
    externalSignal?: AbortSignal,
  ): string {
    const scopeId = `wfscope_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const ac = new AbortController();

    const scope: ActiveBudgetScope = {
      scopeId,
      ...(parentScopeId ? { parentScopeId } : {}),
      ...(typeof limits.maxTokens === "number" && Number.isFinite(limits.maxTokens) && limits.maxTokens >= 0
        ? { maxTokens: Math.trunc(limits.maxTokens) }
        : {}),
      ...(typeof limits.maxAgents === "number" && Number.isFinite(limits.maxAgents) && limits.maxAgents >= 0
        ? { maxAgents: Math.trunc(limits.maxAgents) }
        : {}),
      ...(typeof limits.maxSeconds === "number" && Number.isFinite(limits.maxSeconds) && limits.maxSeconds > 0
        ? { maxSeconds: limits.maxSeconds }
        : {}),
      startedAt: Date.now(),
      tokensUsed: 0,
      agentsSpawned: 0,
      abortController: ac,
      breach: null,
      childAbortFns: new Set(),
      closed: false,
    };

    // Link parent scope abort into child scope
    if (parentScopeId) {
      const parent = this.scopes.get(parentScopeId);
      if (parent) {
        if (parent.breach) {
          scope.breach = parent.breach;
          ac.abort(parent.breach);
        } else if (parent.abortController.signal.aborted) {
          ac.abort(parent.abortController.signal.reason);
        } else {
          const onParentAbort = () => {
            if (parent.breach && !scope.breach) {
              scope.breach = parent.breach;
            }
            this.abortScopeChildren(scope, parent.breach ?? new Error("Parent workflow scope aborted"));
          };
          parent.abortController.signal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
    }

    if (externalSignal) {
      if (externalSignal.aborted) {
        ac.abort(externalSignal.reason);
      } else {
        const onExtAbort = () => {
          this.abortScopeChildren(
            scope,
            externalSignal.reason instanceof Error
              ? externalSignal.reason
              : new Error("Workflow execution aborted"),
          );
        };
        externalSignal.addEventListener("abort", onExtAbort, { once: true });
      }
    }

    if (scope.maxSeconds !== undefined && !ac.signal.aborted) {
      const ms = Math.max(1, Math.round(scope.maxSeconds * 1000));
      scope.timer = setTimeout(() => {
        if (scope.closed || scope.breach) return;
        const elapsedSec = (Date.now() - scope.startedAt) / 1000;
        const err = new BudgetExceededError({
          metric: "wallClock",
          limit: scope.maxSeconds!,
          actual: elapsedSec,
          scopeId: scope.scopeId,
        });
        scope.breach = err;
        this.abortScopeChildren(scope, err);
      }, ms);
      scope.timer.unref?.();
    }

    this.scopes.set(scopeId, scope);
    return scopeId;
  }

  public cancelScopeChildren(scopeId: string, reason?: string): void {
    const scope = this.scopes.get(scopeId);
    if (!scope) return;
    this.abortScopeChildren(scope, new Error(reason ?? "Parallel workflow cancelled sibling tasks"));
  }

  public exitScope(scopeId: string, abortRemaining = false): {
    tokensUsed: number;
    agentsSpawned: number;
    elapsedSeconds: number;
    breach: ReturnType<BudgetExceededError["toJSON"]> | null;
  } {
    const scope = this.scopes.get(scopeId);
    if (!scope) {
      return { tokensUsed: 0, agentsSpawned: 0, elapsedSeconds: 0, breach: null };
    }
    scope.closed = true;
    if (scope.timer) {
      clearTimeout(scope.timer);
      scope.timer = undefined;
    }
    if (abortRemaining) {
      this.abortScopeChildren(scope, scope.breach ?? new Error("Workflow scope exited"));
    }
    const summary = {
      tokensUsed: scope.tokensUsed,
      agentsSpawned: scope.agentsSpawned,
      elapsedSeconds: (Date.now() - scope.startedAt) / 1000,
      breach: scope.breach ? scope.breach.toJSON() : null,
    };
    this.scopes.delete(scopeId);
    return summary;
  }

  public createBudgetHook(scopeId: string): SubagentBudgetHook | undefined {
    const leaf = this.scopes.get(scopeId);
    if (!leaf) return undefined;

    const getChain = (): ActiveBudgetScope[] => {
      const chain: ActiveBudgetScope[] = [];
      let cur: ActiveBudgetScope | undefined = leaf;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.scopeId)) {
        seen.add(cur.scopeId);
        chain.push(cur);
        cur = cur.parentScopeId ? this.scopes.get(cur.parentScopeId) : undefined;
      }
      return chain;
    };

    const findBreach = (): BudgetExceededError | null => {
      for (const s of getChain()) {
        if (s.breach) return s.breach;
        if (s.maxSeconds !== undefined) {
          const elapsed = (Date.now() - s.startedAt) / 1000;
          if (elapsed >= s.maxSeconds) {
            const err = new BudgetExceededError({
              metric: "wallClock",
              limit: s.maxSeconds,
              actual: elapsed,
              scopeId: s.scopeId,
            });
            s.breach = err;
            this.abortScopeChildren(s, err);
            return err;
          }
        }
      }
      return null;
    };

    return {
      scopeId: leaf.scopeId,
      signal: leaf.abortController.signal,
      beforeSpawn: () => {
        const existingBreach = findBreach();
        if (existingBreach) throw existingBreach;

        const chain = getChain();
        for (const s of chain) {
          if (s.maxTokens !== undefined && s.tokensUsed >= s.maxTokens) {
            const err = new BudgetExceededError({
              metric: "tokens",
              limit: s.maxTokens,
              actual: s.tokensUsed,
              scopeId: s.scopeId,
            });
            s.breach = err;
            this.abortScopeChildren(s, err);
            throw err;
          }
          if (s.maxAgents !== undefined && s.agentsSpawned + 1 > s.maxAgents) {
            const err = new BudgetExceededError({
              metric: "agents",
              limit: s.maxAgents,
              actual: s.agentsSpawned + 1,
              scopeId: s.scopeId,
            });
            s.breach = err;
            this.abortScopeChildren(s, err);
            throw err;
          }
        }
        for (const s of chain) {
          s.agentsSpawned += 1;
        }
      },
      recordTokens: (deltaTotalTokens: number) => {
        const chain = getChain();
        let triggered: BudgetExceededError | null = null;
        for (const s of chain) {
          s.tokensUsed += Math.max(0, Math.trunc(deltaTotalTokens));
          if (s.maxTokens !== undefined && s.tokensUsed > s.maxTokens && !s.breach) {
            const err = new BudgetExceededError({
              metric: "tokens",
              limit: s.maxTokens,
              actual: s.tokensUsed,
              scopeId: s.scopeId,
            });
            s.breach = err;
            this.abortScopeChildren(s, err);
            if (!triggered) triggered = err;
          }
        }
        if (triggered) {
          throw triggered;
        }
      },
      registerChildAbort: (abortFn: () => void) => {
        const chain = getChain();
        for (const s of chain) {
          s.childAbortFns.add(abortFn);
        }
        return () => {
          for (const s of chain) {
            s.childAbortFns.delete(abortFn);
          }
        };
      },
      getBreach: () => findBreach(),
    };
  }

  public disposeAll(): void {
    for (const scope of [...this.scopes.values()]) {
      this.exitScope(scope.scopeId, true);
    }
    this.scopes.clear();
  }

  private abortScopeChildren(scope: ActiveBudgetScope, reason: Error): void {
    if (!scope.abortController.signal.aborted) {
      scope.abortController.abort(reason);
    }
    for (const fn of [...scope.childAbortFns]) {
      try {
        fn();
      } catch {
        // ignore child abort callback errors
      }
    }
  }
}

/**
 * Wraps a QuickJS `codemode` or `workflow_run` script with the 4 sandboxed async workflow
 * primitives (`agent`, `parallel`, `pipeline`, `withBudget`) plus `BudgetExceededError`,
 * preserving any leading `// @options:` header line on line 1.
 */
export function wrapCodemodeScriptWithWorkflowPrelude(
  rawCode: string,
  options?: {
    maxConcurrent?: number;
    defaultBudget?: WorkflowBudgetLimits;
  },
): string {
  const maxConcurrent = Math.max(
    1,
    Math.min(32, Math.trunc(options?.maxConcurrent ?? DEFAULT_SUBAGENT_MAX_CONCURRENT)),
  );
  const lines = rawCode.split(/\r?\n/);
  let optionsLine = "";
  let bodyCode = rawCode;
  if (lines.length > 0 && CODEMODE_OPTIONS_LINE_RE.test(lines[0]!)) {
    optionsLine = `${lines[0]!}\n`;
    bodyCode = lines.slice(1).join("\n");
  }

  const defaultBudget = options?.defaultBudget;
  const hasDefaultBudget = Boolean(
    defaultBudget &&
      (defaultBudget.maxTokens !== undefined ||
        defaultBudget.maxAgents !== undefined ||
        defaultBudget.maxSeconds !== undefined),
  );

  const prelude = `const { BudgetExceededError, agent, parallel, pipeline, withBudget, __cleanupRootScopes } = (() => {
  const MAX_CONCURRENT = ${maxConcurrent};
  let activeScopeId = undefined;
  const openScopeIds = [];

  class BudgetExceededError extends Error {
    constructor(message, details) {
      super(message || "Workflow budget exceeded");
      this.name = "BudgetExceededError";
      this.code = "BUDGET_EXCEEDED";
      this.metric = details && details.metric ? details.metric : "unknown";
      this.limit = details ? details.limit : undefined;
      this.actual = details ? details.actual : undefined;
      if (details && details.scopeId !== undefined) this.scopeId = details.scopeId;
    }
  }

  async function callWorkflowScope(payload) {
    const raw = await tools.workflow_scope(payload);
    if (typeof raw === "string") {
      try { return JSON.parse(raw); } catch { return { ok: false, error: raw }; }
    }
    return raw;
  }

  function throwIfBudgetError(res) {
    if (res && res.budgetExceeded) {
      const b = res.budgetExceeded;
      throw new BudgetExceededError(b.message || "Workflow budget exceeded", b);
    }
  }

  async function agent(task) {
    if (!task || typeof task !== "object" || typeof task.prompt !== "string" || !task.prompt.trim()) {
      throw new Error("agent({ prompt, ... }) requires a non-empty prompt string");
    }
    const scopeId = activeScopeId;
    const res = await callWorkflowScope({
      action: "agent",
      ...(scopeId ? { scopeId } : {}),
      prompt: task.prompt,
      ...(typeof task.role === "string" ? { role: task.role } : {}),
      ...(typeof task.preset === "string" ? { preset: task.preset } : {}),
      ...(typeof task.modelRole === "string" ? { modelRole: task.modelRole } : {}),
      ...(typeof task.model === "string" ? { model: task.model } : {}),
      ...(typeof task.effort === "string" ? { effort: task.effort } : {}),
      ...(typeof task.workspace === "string" ? { workspace: task.workspace } : {}),
      ...(task.schema && typeof task.schema === "object" ? { outputSchema: task.schema } : {}),
      ...(task.outputSchema && typeof task.outputSchema === "object" ? { outputSchema: task.outputSchema } : {}),
      ...(typeof task.maxTokens === "number" ? { maxTokens: task.maxTokens } : {}),
      ...(typeof task.timeoutMs === "number" ? { timeoutMs: task.timeoutMs } : {}),
    });
    throwIfBudgetError(res);
    if (!res || res.ok === false) {
      throw new Error((res && res.error) || "Subagent execution failed");
    }
    return res.result;
  }

  async function withBudget(limits, fn) {
    if (typeof fn !== "function") {
      throw new Error("withBudget(limits, fn) requires an async callback function");
    }
    const parentScopeId = activeScopeId;
    const entered = await callWorkflowScope({
      action: "enter",
      ...(parentScopeId ? { parentScopeId } : {}),
      ...(limits && typeof limits.maxTokens === "number" ? { maxTokens: limits.maxTokens } : {}),
      ...(limits && typeof limits.maxAgents === "number" ? { maxAgents: limits.maxAgents } : {}),
      ...(limits && typeof limits.maxSeconds === "number" ? { maxSeconds: limits.maxSeconds } : {}),
    });
    const scopeId = entered && entered.scopeId;
    if (scopeId) openScopeIds.push(scopeId);
    let threw = false;
    const prevScopeId = activeScopeId;
    activeScopeId = scopeId;
    try {
      const value = await fn();
      return value;
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      activeScopeId = prevScopeId;
      if (scopeId) {
        const idx = openScopeIds.lastIndexOf(scopeId);
        if (idx >= 0) openScopeIds.splice(idx, 1);
        const exitRes = await callWorkflowScope({
          action: "exit",
          scopeId,
          abortRemaining: threw,
        }).catch(() => undefined);
        if (!threw && exitRes && exitRes.breach) {
          throw new BudgetExceededError(exitRes.breach.message, exitRes.breach);
        }
      }
    }
  }

  async function parallel(items, fn, opts) {
    if (!items || typeof items[Symbol.iterator] !== "function") {
      throw new Error("parallel(items, fn, opts?) requires an iterable items collection");
    }
    if (typeof fn !== "function") {
      throw new Error("parallel(items, fn, opts?) requires a worker function");
    }
    const list = Array.from(items);
    if (list.length === 0) return [];

    const reqConc = opts && typeof opts.concurrency === "number" && Number.isFinite(opts.concurrency)
      ? Math.trunc(opts.concurrency)
      : MAX_CONCURRENT;
    const concurrency = Math.max(1, Math.min(MAX_CONCURRENT, reqConc, list.length));

    const parentScopeId = activeScopeId;
    const entered = await callWorkflowScope({
      action: "enter",
      ...(parentScopeId ? { parentScopeId } : {}),
    });
    const parallelScopeId = entered && entered.scopeId;
    if (parallelScopeId) openScopeIds.push(parallelScopeId);

    const prevScopeId = activeScopeId;
    activeScopeId = parallelScopeId;
    const results = new Array(list.length);
    let nextIndex = 0;
    let firstError = null;
    let hasError = false;

    const runWorker = async () => {
      while (!hasError) {
        const idx = nextIndex++;
        if (idx >= list.length) break;
        activeScopeId = parallelScopeId;
        try {
          results[idx] = await fn(list[idx], idx);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
            if (parallelScopeId) {
              await callWorkflowScope({
                action: "cancel_scope_children",
                scopeId: parallelScopeId,
                reason: err && err.message ? String(err.message) : "parallel sibling failed",
              }).catch(() => undefined);
            }
          }
          break;
        }
      }
    };

    try {
      const workers = [];
      for (let i = 0; i < concurrency; i += 1) {
        workers.push(runWorker());
      }
      await Promise.allSettled(workers);
      if (hasError) throw firstError;
      return results;
    } finally {
      activeScopeId = prevScopeId;
      if (parallelScopeId) {
        const idx = openScopeIds.lastIndexOf(parallelScopeId);
        if (idx >= 0) openScopeIds.splice(idx, 1);
        await callWorkflowScope({
          action: "exit",
          scopeId: parallelScopeId,
          abortRemaining: hasError,
        }).catch(() => undefined);
      }
    }
  }

  async function pipeline(items, fn) {
    if (!items || typeof items[Symbol.iterator] !== "function") {
      throw new Error("pipeline(items, fn) requires an iterable collection");
    }
    const list = Array.from(items);
    if (list.length === 0) return undefined;

    if (typeof fn === "function") {
      let acc = undefined;
      for (let i = 0; i < list.length; i += 1) {
        acc = await fn(list[i], acc, i);
      }
      return acc;
    }

    if (list.every((step) => typeof step === "function")) {
      let acc = fn;
      for (let i = 0; i < list.length; i += 1) {
        acc = await list[i](acc, i);
      }
      return acc;
    }

    throw new Error("pipeline(items, fn) requires either a stage function or an array of stage functions");
  }

  async function __cleanupRootScopes() {
    while (openScopeIds.length > 0) {
      const sid = openScopeIds.pop();
      await callWorkflowScope({ action: "exit", scopeId: sid, abortRemaining: true }).catch(() => undefined);
    }
  }

  return { BudgetExceededError, agent, parallel, pipeline, withBudget, __cleanupRootScopes };
})();
`;

  const userRunner = hasDefaultBudget
    ? `return await withBudget(${JSON.stringify(defaultBudget)}, async () => {\n${bodyCode}\n});`
    : `return await (async () => {\n${bodyCode}\n})();`;

  return `${optionsLine}${prelude}try {\n${userRunner}\n} finally {\n  await __cleanupRootScopes();\n}`;
}

const WORKFLOW_SCOPE_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["enter", "exit", "cancel_scope_children", "agent"],
    },
    scopeId: { type: "string" },
    parentScopeId: { type: "string" },
    abortRemaining: { type: "boolean" },
    reason: { type: "string" },
    maxTokens: { type: "number" },
    maxAgents: { type: "number" },
    maxSeconds: { type: "number" },
    prompt: { type: "string" },
    role: { type: "string" },
    preset: { type: "string", enum: ["research", "coder", "reviewer", "custom"] },
    modelRole: { type: "string", enum: ["coordinator", "coder", "research", "reviewer", "fast"] },
    model: { type: "string" },
    effort: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
    workspace: { type: "string", enum: ["inherit", "worktree"] },
    outputSchema: { type: "object" },
    timeoutMs: { type: "number" },
  },
  required: ["action"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const WORKFLOW_RUN_SCHEMA = {
  type: "object",
  properties: {
    code: {
      type: "string",
      description:
        "Async JavaScript workflow script executed in a QuickJS sandbox with `agent`, `parallel`, `pipeline`, `withBudget`, `BudgetExceededError`, and `tools.*` globals.",
    },
    maxTokens: {
      type: "number",
      description: "Optional top-level token budget cap across all subagents in this workflow.",
    },
    maxAgents: {
      type: "number",
      description: "Optional top-level maximum number of subagent spawns in this workflow.",
    },
    maxSeconds: {
      type: "number",
      description: "Optional top-level wall-clock cap in seconds for this workflow.",
    },
    timeoutMs: {
      type: "number",
      description: "Optional overall QuickJS sandbox deadline in milliseconds.",
    },
  },
  required: ["code"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

export interface CodemodeWorkflowExtensionOptions {
  subagentManager: SubagentManager;
  budgetManager: WorkflowBudgetManager;
  /** When true (i.e. `mcpExposure === "codemode"`), registers Pi's `codemode` tool enhanced with workflow primitives. */
  exposeCodemodeTool: boolean;
  /** When true (default), registers the `workflow_run` QuickJS workflow tool. */
  enableWorkflowTool?: boolean;
  depth?: number;
  cwd?: string;
}

/**
 * Extension 4: QuickJS `codemode` programmable workflow orchestration (`agent`, `parallel`,
 * `pipeline`, `withBudget`, `BudgetExceededError`).
 *
 * Uses Pi 1.12's official `createCodemodeExtension` via an `ExtensionAPI` wrapper — zero
 * private internal monkey-patching, zero Python dependency, identical QuickJS WASM sandbox
 * across macOS, Windows, and Linux.
 */
export function createCodemodeWorkflowExtension(
  options: CodemodeWorkflowExtensionOptions,
): ExtensionFactory {
  const depth = options.depth ?? 1;
  const enableWorkflowTool = options.enableWorkflowTool !== false;

  return (pi) => {
    let capturedCodemodeTool: ToolDefinition | null = null;

    // Intercept Pi's official `createCodemodeExtension` through the public ExtensionAPI
    // so we reuse Pi's exact QuickJS worker pool, WASM loader, output truncation, and store.
    const proxyPi = new Proxy(pi, {
      get(target, prop, receiver) {
        if (prop === "registerTool") {
          return (tool: ToolDefinition) => {
            if (tool.name === "codemode") {
              capturedCodemodeTool = tool;
              if (options.exposeCodemodeTool) {
                const wrappedCodemode: ToolDefinition = {
                  ...tool,
                  defaultActive: true,
                  description: `${tool.description}\n\nWorkflow primitives available in scripts: \`agent({ prompt, role?, preset?, modelRole?, model?, workspace?, schema? })\`, \`parallel(items, fn, { concurrency? })\`, \`pipeline(items, fn)\`, \`withBudget({ maxTokens?, maxAgents?, maxSeconds? }, fn)\`, and \`BudgetExceededError\`.`,
                  execute: async (toolCallId, rawParams, signal, onUpdate, ctx) => {
                    const rec = (rawParams ?? {}) as { code?: unknown };
                    const code = typeof rec.code === "string" ? rec.code : "";
                    const wrappedCode = wrapCodemodeScriptWithWorkflowPrelude(code, {
                      maxConcurrent: options.subagentManager.maxConcurrent,
                    });
                    return await tool.execute(
                      toolCallId,
                      { ...rec, code: wrappedCode },
                      signal,
                      onUpdate,
                      ctx,
                    );
                  },
                };
                return target.registerTool(wrappedCodemode);
              }
              return;
            }
            return target.registerTool(tool);
          };
        }
        if (prop === "on" && !options.exposeCodemodeTool) {
          // Do not inject the `codemode` prompt section when `codemode` is not exposed directly
          return () => undefined;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ExtensionAPI;

    createCodemodeExtension({ mode: "on", models: false })(proxyPi);

    // Internal QuickJS-only host bridge (`exposure: "codemode"` => 0 tokens in direct LLM schema)
    pi.registerTool({
      name: "workflow_scope",
      label: "workflow_scope",
      description: "Internal host bridge for QuickJS workflow primitives (agent, parallel, pipeline, withBudget).",
      exposure: "codemode",
      parameters: WORKFLOW_SCOPE_SCHEMA,
      outputSchema: { type: "object" },
      async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const action = typeof params.action === "string" ? params.action : "";

        if (action === "enter") {
          const scopeId = options.budgetManager.enterScope(
            {
              ...(typeof params.maxTokens === "number" ? { maxTokens: params.maxTokens } : {}),
              ...(typeof params.maxAgents === "number" ? { maxAgents: params.maxAgents } : {}),
              ...(typeof params.maxSeconds === "number" ? { maxSeconds: params.maxSeconds } : {}),
            },
            typeof params.parentScopeId === "string" ? params.parentScopeId : undefined,
            signal,
          );
          const payload = { ok: true, scopeId };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            details: payload,
          };
        }

        if (action === "cancel_scope_children") {
          const scopeId = typeof params.scopeId === "string" ? params.scopeId : "";
          options.budgetManager.cancelScopeChildren(
            scopeId,
            typeof params.reason === "string" ? params.reason : undefined,
          );
          const payload = { ok: true };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            details: payload,
          };
        }

        if (action === "exit") {
          const scopeId = typeof params.scopeId === "string" ? params.scopeId : "";
          const summary = options.budgetManager.exitScope(scopeId, params.abortRemaining === true);
          const payload = { ok: true, ...summary };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            details: payload,
          };
        }

        if (action === "agent") {
          const scopeId = typeof params.scopeId === "string" ? params.scopeId : undefined;
          const budgetHook = scopeId ? options.budgetManager.createBudgetHook(scopeId) : undefined;
          const task: SubagentTaskInput = {
            prompt: typeof params.prompt === "string" ? params.prompt : "",
            role: typeof params.role === "string" ? params.role : undefined,
            preset: typeof params.preset === "string" ? (params.preset as SubagentPreset) : undefined,
            modelRole: typeof params.modelRole === "string" ? (params.modelRole as PiRoleName) : undefined,
            model: typeof params.model === "string" ? params.model : undefined,
            effort: typeof params.effort === "string" ? (params.effort as EffortLevel) : undefined,
            workspace:
              typeof params.workspace === "string"
                ? (params.workspace as SubagentWorkspaceMode)
                : undefined,
            outputSchema:
              params.outputSchema &&
              typeof params.outputSchema === "object" &&
              !Array.isArray(params.outputSchema)
                ? (params.outputSchema as Record<string, unknown>)
                : undefined,
            maxTokens: typeof params.maxTokens === "number" ? params.maxTokens : undefined,
            timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          };

          try {
            const result = await options.subagentManager.runSingleTask({
              task,
              parentToolCallId: toolCallId,
              depth,
              parentCwd: ctx?.cwd || options.cwd,
              background: false,
              signal,
              budgetHook,
            });
            if (result.status === "error" && result.errorCode === "OUTPUT_SCHEMA_VALIDATION_FAILED") {
              const payload = { ok: false, error: result.error, result };
              return {
                content: [{ type: "text", text: JSON.stringify(payload) }],
                structuredContent: payload,
                details: payload,
              };
            }
            const payload = { ok: true, result };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              details: payload,
            };
          } catch (err) {
            if (err instanceof BudgetExceededError) {
              const payload = {
                ok: false,
                budgetExceeded: err.toJSON(),
                error: err.message,
              };
              return {
                content: [{ type: "text", text: JSON.stringify(payload) }],
                structuredContent: payload,
                details: payload,
              };
            }
            const payload = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              details: payload,
            };
          }
        }

        const errPayload = { ok: false, error: `Unknown workflow_scope action "${action}"` };
        return {
          content: [{ type: "text", text: JSON.stringify(errPayload) }],
          structuredContent: errPayload,
          details: errPayload,
        };
      },
    });

    if (enableWorkflowTool) {
      pi.registerTool({
        name: "workflow_run",
        label: "workflow_run",
        description:
          "Execute an async JavaScript workflow script in a sandboxed QuickJS runtime with `agent({ prompt, role?, preset?, modelRole?, model?, workspace?, schema? })`, `parallel(items, fn, { concurrency? })`, `pipeline(items, fn)`, `withBudget({ maxTokens?, maxAgents?, maxSeconds? }, fn)`, `BudgetExceededError`, and `tools.*`.",
        promptSnippet: "Run a sandboxed QuickJS multi-agent workflow with agent/parallel/pipeline/withBudget",
        exposure: "model-only",
        parameters: WORKFLOW_RUN_SCHEMA,
        async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
          if (!capturedCodemodeTool) {
            throw new Error("QuickJS codemode runtime is not initialized");
          }
          const params = (rawParams ?? {}) as Record<string, unknown>;
          const rawCode = typeof params.code === "string" ? params.code : "";
          if (!rawCode.trim()) {
            throw new Error("workflow_run requires a non-empty JavaScript `code` string");
          }

          const defaultBudget: WorkflowBudgetLimits = {
            ...(typeof params.maxTokens === "number" ? { maxTokens: params.maxTokens } : {}),
            ...(typeof params.maxAgents === "number" ? { maxAgents: params.maxAgents } : {}),
            ...(typeof params.maxSeconds === "number" ? { maxSeconds: params.maxSeconds } : {}),
          };

          let effectiveCode = rawCode;
          if (
            typeof params.timeoutMs === "number" &&
            Number.isFinite(params.timeoutMs) &&
            params.timeoutMs > 0 &&
            !CODEMODE_OPTIONS_LINE_RE.test(rawCode)
          ) {
            effectiveCode = `// @options: ${JSON.stringify({ timeout_ms: Math.trunc(params.timeoutMs) })}\n${rawCode}`;
          }

          const wrappedCode = wrapCodemodeScriptWithWorkflowPrelude(effectiveCode, {
            maxConcurrent: options.subagentManager.maxConcurrent,
            defaultBudget,
          });

          return await capturedCodemodeTool.execute(
            toolCallId,
            { code: wrappedCode },
            signal,
            onUpdate,
            ctx,
          );
        },
      });
    }
  };
}
