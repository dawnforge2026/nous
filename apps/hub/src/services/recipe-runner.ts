import { randomUUID } from "node:crypto";
import { GuardrailError, type BotRecord, type DurableEventBroadcast } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  WorkflowRecipeSchema,
  type ExternalDelegationRecord,
  type RecipeInputField,
  type RecipeStage,
  type WorkflowRecipe,
  type WorkflowRun,
  type WorkflowRunOrigin,
  type WorkflowStageRun,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  callMobileCuaRpcWithEscalation,
  scrubMobileFlowInputsFromErrorMessage,
} from "../mobile-cua-helpers.js";

const MAX_SUMMARY_CHARS = 8_000;
const MAX_STAGE_ADVANCE_STEPS = 48;

export interface StartRecipeRunParams {
  slug: string;
  inputs?: Record<string, unknown>;
  workstreamId?: string;
  title?: string;
  origin?: WorkflowRunOrigin;
  triggerHookId?: string | null;
  sharedWorktreeId?: string | null;
  sharedWorktreePath?: string | null;
  parentSessionId?: string | null;
  wakeParentOnComplete?: boolean;
}

export interface ApproveRecipeGateParams {
  stageId?: string;
  note?: string;
  skipDecisionSync?: boolean;
}

export interface CancelRecipeRunParams {
  reason?: string;
  skipDecisionSync?: boolean;
}

interface ShellExecRpcResult {
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  aborted?: boolean;
  durationMs?: number;
}

function redactUnknownDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownDeep(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknownDeep(v);
    }
    return out;
  }
  return value;
}

function resolveDotPath(obj: Record<string, unknown> | undefined, path: string): unknown {
  if (!obj || !path) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, path)) {
    return obj[path];
  }
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    const rec = cur as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, part)) return undefined;
    cur = rec[part];
  }
  return cur;
}

function formatInterpolatedValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

/**
 * Pure, safe template interpolation for recipe stage prompts, commands, cwd, and flow params.
 * Supports:
 * - `{{inputs.<key>}}`
 * - `{{prev.summary}}`
 * - `{{stages.<stageId>.summary}}`
 * - `{{stages.<stageId>.outputs.<key>}}` (and nested dotted paths)
 * - `{{run.worktreePath}}`
 * - `{{run.worktreeId}}`
 * - `{{run.workstreamId}}`
 */
export function interpolateRecipePrompt(
  template: string,
  ctx: {
    inputs: Record<string, unknown>;
    prevSummary: string;
    stageSummaries: Record<string, string>;
    stageOutputs?: Record<string, Record<string, unknown>>;
    runWorktreePath?: string | null;
    runWorktreeId?: string | null;
    runWorkstreamId?: string | null;
  },
): string {
  return template.replace(
    /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
    (fullMatch, rawExpr: string) => {
      const expr = rawExpr.trim();
      if (expr === "prev.summary") {
        return ctx.prevSummary;
      }
      if (expr === "run.worktreePath") {
        return ctx.runWorktreePath?.trim() ?? "";
      }
      if (expr === "run.worktreeId") {
        return ctx.runWorktreeId?.trim() ?? "";
      }
      if (expr === "run.workstreamId") {
        return ctx.runWorkstreamId?.trim() ?? "";
      }
      if (expr.startsWith("inputs.")) {
        const key = expr.slice("inputs.".length);
        return formatInterpolatedValue(resolveDotPath(ctx.inputs, key));
      }
      if (expr.startsWith("stages.")) {
        const rest = expr.slice("stages.".length);
        if (rest.endsWith(".summary")) {
          const stageId = rest.slice(0, -".summary".length);
          return ctx.stageSummaries[stageId] ?? "";
        }
        const outputsMarker = ".outputs.";
        const outputsIdx = rest.indexOf(outputsMarker);
        if (outputsIdx > 0) {
          const stageId = rest.slice(0, outputsIdx);
          const outputKey = rest.slice(outputsIdx + outputsMarker.length);
          const val = resolveDotPath(ctx.stageOutputs?.[stageId], outputKey);
          return formatInterpolatedValue(val);
        }
        if (rest.endsWith(".outputs")) {
          const stageId = rest.slice(0, -".outputs".length);
          const outObj = ctx.stageOutputs?.[stageId];
          return outObj ? formatInterpolatedValue(outObj) : "";
        }
      }
      return fullMatch;
    },
  );
}

function tryParsePlainJsonObject(candidate: string): Record<string, unknown> | null {
  const trimmed = candidate.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return redactUnknownDeep(parsed) as Record<string, unknown>;
    }
  } catch {
    // ignore parse failures
  }
  return null;
}

/**
 * Extracts a structured JSON object from stage output text (`shell` stdout or `bot` `assistant_final`):
 * - Always checks the last fenced ```json ... ``` block first.
 * - When `allowPlainJson` is true (default for `shell` stdout), also checks full trimmed stdout,
 *   the last JSON-object line, or the last balanced `{...}` object in the tail.
 * - Recursively redacts secrets via `redactSecrets`.
 */
export function extractStructuredStageOutputs(
  rawText: string,
  opts?: { allowPlainJson?: boolean },
): Record<string, unknown> | null {
  if (!rawText || !rawText.trim()) return null;

  // 1. Scan all fenced ```json ... ``` blocks and prefer the LAST valid plain JSON object
  const fencedMatches: string[] = [];
  const fenceRegex = /```json\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(rawText)) !== null) {
    if (match[1]) fencedMatches.push(match[1]);
  }
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const parsed = tryParsePlainJsonObject(fencedMatches[i]!);
    if (parsed) return parsed;
  }

  if (opts?.allowPlainJson === false) {
    return null;
  }

  // 2. Try parsing the entire trimmed text as a JSON object
  const whole = tryParsePlainJsonObject(rawText);
  if (whole) return whole;

  // 3. Scan non-empty lines from bottom to top for the last JSON object line
  const lines = rawText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    const parsed = tryParsePlainJsonObject(line);
    if (parsed) return parsed;
  }

  // 4. Fallback: find the last balanced `{ ... }` substring in the tail (up to 64 KiB)
  const tail = rawText.length > 65_536 ? rawText.slice(-65_536) : rawText;
  const lastClose = tail.lastIndexOf("}");
  if (lastClose > 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = lastClose; i >= 0; i -= 1) {
      const ch = tail[i]!;
      if (inString) {
        if (ch === '"' && !escaped) {
          inString = false;
        }
        escaped = ch === "\\" && !escaped;
        continue;
      }
      if (ch === '"') {
        // Count preceding backslashes to handle escaped quotes accurately when scanning backwards
        let bs = 0;
        for (let j = i - 1; j >= 0 && tail[j] === "\\"; j -= 1) bs += 1;
        if (bs % 2 === 0) {
          inString = true;
          escaped = false;
        }
        continue;
      }
      if (ch === "}") {
        depth += 1;
      } else if (ch === "{") {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParsePlainJsonObject(tail.slice(i, lastClose + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }

  return null;
}

/**
 * Validates and normalizes caller-supplied recipe inputs against `recipe.inputs`.
 */
export function validateAndNormalizeRecipeInputs(
  fields: readonly RecipeInputField[],
  rawInputs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const inputMap = rawInputs ?? {};
  const normalized: Record<string, unknown> = { ...inputMap };

  for (const field of fields) {
    let raw = inputMap[field.key];
    const hasProvided =
      raw !== undefined &&
      raw !== null &&
      !(typeof raw === "string" && raw.trim().length === 0);

    if (!hasProvided) {
      if (field.defaultValue !== undefined) {
        raw = field.defaultValue;
      } else if (field.required) {
        throw new GuardrailError(
          "MISSING_RECIPE_INPUT",
          `Missing required recipe input "${field.key}" (${field.label})`,
        );
      } else {
        continue;
      }
    }

    if (field.type === "string") {
      normalized[field.key] = String(raw);
    } else if (field.type === "number") {
      const num = typeof raw === "number" ? raw : Number(String(raw).trim());
      if (!Number.isFinite(num)) {
        throw new GuardrailError(
          "INVALID_RECIPE_INPUT",
          `Recipe input "${field.key}" must be a valid number`,
        );
      }
      normalized[field.key] = num;
    } else if (field.type === "boolean") {
      if (typeof raw === "boolean") {
        normalized[field.key] = raw;
      } else {
        const lower = String(raw).trim().toLowerCase();
        if (lower === "true" || lower === "1" || lower === "yes") {
          normalized[field.key] = true;
        } else if (lower === "false" || lower === "0" || lower === "no") {
          normalized[field.key] = false;
        } else {
          throw new GuardrailError(
            "INVALID_RECIPE_INPUT",
            `Recipe input "${field.key}" must be a boolean`,
          );
        }
      }
    } else if (field.type === "select") {
      const str = String(raw);
      if (field.options && !field.options.includes(str)) {
        throw new GuardrailError(
          "INVALID_RECIPE_INPUT",
          `Recipe input "${field.key}" must be one of: ${field.options.join(", ")}`,
        );
      }
      normalized[field.key] = str;
    }
  }

  return normalized;
}

function extractTextFromEventPayload(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const rec = payload as Record<string, unknown>;
  for (const key of ["text", "finalText", "summary", "content", "message", "error"]) {
    if (typeof rec[key] === "string" && rec[key].trim().length > 0) {
      return rec[key].trim();
    }
  }
  return "";
}

/**
 * Event-driven Multi-Step Workflow Recipe execution engine (v2):
 * - Validates recipe DAG & typed inputs, binds/creates a Workstream, and executes polymorphic stages:
 *   `bot` (LLM turn with provider/model/effort & worktreePolicy overrides),
 *   `shell` (0-LLM deterministic host.exec),
 *   `cua_flow` (0-LLM compiled browser/desktop/mobile flow runner),
 *   `federation` (cross-Hub peer delegation), and
 *   `race` (multi-lane Arena race).
 * - Extracts structured JSON outputs (`stage.outputs`) and interpolates `{{stages.<id>.outputs.<key>}}`,
 *   `{{run.worktreePath}}`, and `{{run.workstreamId}}`.
 * - Enforces bounded self-healing `loopBack` (hard cap `maxIterations <= 3`).
 * - Pauses cleanly in `waiting_gate` with a Needs You `decision_request` when `approvalGate: true`.
 * - Wakes `parentSessionId` with a concise redacted summary when `wakeParentOnComplete: true`.
 */
export class RecipeRunnerService {
  private readonly advancingRuns = new Set<string>();
  private readonly pendingReAdvanceRuns = new Set<string>();
  private readonly wokenParentRuns = new Set<string>();
  private readonly autoCreatedWorkstreamIds = new Set<string>();
  private readonly loopBackFeedback = new Map<string, string>();
  private readonly federationStageByDelegationId = new Map<
    string,
    { runId: string; stageId: string }
  >();
  private readonly raceStageByRaceId = new Map<string, { runId: string; stageId: string }>();
  private unsubscribeDurable: (() => void) | null = null;

  constructor(private readonly ctx: HubContext) {}

  public start(): void {
    if (this.unsubscribeDurable) return;
    this.unsubscribeDurable = this.ctx.eventBus.onDurable((evt) => {
      this.handleDurableEvent(evt);
    });
  }

  public stop(): void {
    if (this.unsubscribeDurable) {
      this.unsubscribeDurable();
      this.unsubscribeDurable = null;
    }
  }

  private broadcastRunUpdated(action: string, run: WorkflowRun): void {
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "workflow_run_updated",
        workstreamId: run.workstreamId,
        payload: {
          action,
          runId: run.id,
          recipeSlug: run.recipeSlug,
          workstreamId: run.workstreamId,
          status: run.status,
          currentStageId: run.currentStageId,
          run,
        },
        createdAt: Date.now(),
      },
    });
    this.ctx.broadcastWorkstreamUpdate(run.workstreamId, "workflow_run_updated", {
      runId: run.id,
      recipeSlug: run.recipeSlug,
      status: run.status,
    });
  }

  private resolveStageBot(
    stage: RecipeStage,
    workstreamCoordinatorBotId?: string | null,
  ): BotRecord | null {
    if (stage.botId?.trim()) {
      const byId = this.ctx.orchestrator.getBotByNameOrId(stage.botId.trim());
      if (byId) return byId;
    }
    if (stage.botSlug?.trim()) {
      const bySlug = this.ctx.orchestrator.getBotByNameOrId(stage.botSlug.trim());
      if (bySlug) return bySlug;
    }
    if (workstreamCoordinatorBotId?.trim()) {
      const byCoord = this.ctx.orchestrator.getBot(workstreamCoordinatorBotId.trim());
      if (byCoord) return byCoord;
    }
    if (this.ctx.defaultBotId?.trim()) {
      const byDefault = this.ctx.orchestrator.getBotByNameOrId(this.ctx.defaultBotId.trim());
      if (byDefault) return byDefault;
    }
    const allBots = this.ctx.orchestrator.listBots();
    return allBots[0] ?? null;
  }

  private resolveStageNodeId(
    stage: RecipeStage,
    workstreamCoordinatorBotId?: string | null,
  ): string | null {
    if (stage.nodeId?.trim()) {
      return stage.nodeId.trim();
    }
    const bot = this.resolveStageBot(stage, workstreamCoordinatorBotId);
    if (bot?.defaultNodeId?.trim()) {
      return bot.defaultNodeId.trim();
    }
    const nodes = this.ctx.orchestrator.listNodes();
    const online = nodes.find((n) => n.status === "online");
    return online?.id ?? nodes[0]?.id ?? null;
  }

  private buildInterpolationContext(stageDef: RecipeStage, run: WorkflowRun) {
    const stageSummaries: Record<string, string> = {};
    const stageOutputs: Record<string, Record<string, unknown>> = {};
    for (const st of run.stages) {
      if (st.summaryText) stageSummaries[st.stageId] = st.summaryText;
      if (st.outputs) stageOutputs[st.stageId] = st.outputs;
    }
    return {
      inputs: run.inputs,
      prevSummary: this.computePrevSummary(stageDef, run.stages),
      stageSummaries,
      stageOutputs,
      runWorktreePath: run.sharedWorktreePath ?? null,
      runWorktreeId: run.sharedWorktreeId ?? null,
      runWorkstreamId: run.workstreamId,
    };
  }

  private interpolateParamsDeep(
    value: unknown,
    interpCtx: ReturnType<RecipeRunnerService["buildInterpolationContext"]>,
  ): unknown {
    if (typeof value === "string") {
      return interpolateRecipePrompt(value, interpCtx);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.interpolateParamsDeep(item, interpCtx));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.interpolateParamsDeep(v, interpCtx);
      }
      return out;
    }
    return value;
  }

  private computePrevSummary(stage: RecipeStage, stages: readonly WorkflowStageRun[]): string {
    const byId = new Map(stages.map((s) => [s.stageId, s]));
    if (stage.dependsOn && stage.dependsOn.length > 0) {
      const parts: string[] = [];
      for (const depId of stage.dependsOn) {
        const dep = byId.get(depId);
        if (dep?.summaryText?.trim()) {
          parts.push(
            stage.dependsOn.length > 1
              ? `### ${dep.stageName} (${dep.stageId})\n${dep.summaryText.trim()}`
              : dep.summaryText.trim(),
          );
        }
      }
      return parts.join("\n\n");
    }
    const lastCompleted = [...stages]
      .reverse()
      .find((s) => s.status === "completed" && s.summaryText?.trim());
    return lastCompleted?.summaryText?.trim() ?? "";
  }

  private resolveActiveParentSessionForWakeup(parentSessionId: string) {
    let cursor = this.ctx.orchestrator.getSession(parentSessionId);
    const visited = new Set<string>();
    while (cursor && cursor.rolledOverTo && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      const next = this.ctx.orchestrator.getSession(cursor.rolledOverTo);
      if (!next) break;
      cursor = next;
    }
    if (!cursor || cursor.status === "closed") return null;
    return cursor;
  }

  private formatParentWakeupPrompt(run: WorkflowRun): string {
    const lines = [
      "[WORKFLOW_RUN_COMPLETE]",
      `Workflow recipe "${redactSecrets(run.recipeName)}" (\`${run.recipeSlug}\`, runId=${run.id}) finished with status "${run.status}".`,
      `- workstreamId: ${run.workstreamId}`,
    ];
    if (run.sharedWorktreePath) {
      lines.push(`- sharedWorktreePath: ${redactSecrets(run.sharedWorktreePath)}`);
    }
    if (run.errorText) {
      lines.push(`- error: ${redactSecrets(run.errorText).slice(0, 1_000)}`);
    }
    lines.push("", "### Stages");
    for (const st of run.stages) {
      const meta = [
        `kind=${st.kind}`,
        `status=${st.status}`,
        ...(st.iterationCount > 0 ? [`iterations=${st.iterationCount}`] : []),
      ];
      lines.push(`- ${st.stageId} (${redactSecrets(st.stageName)}): ${meta.join(", ")}`);
      if (st.outputs) {
        const outJson = redactSecrets(JSON.stringify(st.outputs)).slice(0, 800);
        lines.push(`  outputs: ${outJson}`);
      } else if (st.summaryText) {
        lines.push(`  summary: ${redactSecrets(st.summaryText).replace(/\s+/g, " ").slice(0, 300)}`);
      }
      if (st.errorText) {
        lines.push(`  error: ${redactSecrets(st.errorText).slice(0, 300)}`);
      }
    }
    return lines.join("\n");
  }

  private maybeWakeParentOnTerminalRun(run: WorkflowRun): void {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") {
      return;
    }
    if (!run.parentSessionId || !run.wakeParentOnComplete) {
      return;
    }
    if (this.wokenParentRuns.has(run.id)) {
      return;
    }
    this.wokenParentRuns.add(run.id);

    const activeParent = this.resolveActiveParentSessionForWakeup(run.parentSessionId);
    if (!activeParent) {
      return;
    }

    const prompt = this.formatParentWakeupPrompt(run);
    const parentBot = this.ctx.orchestrator.getBot(activeParent.botId);
    const cwd =
      this.ctx.sessionLastCwd.get(activeParent.id) ??
      (activeParent.worktreePath?.trim() || undefined) ??
      (run.sharedWorktreePath?.trim() || undefined) ??
      (parentBot?.homeDir?.trim() || undefined) ??
      this.ctx.defaultCwd ??
      process.cwd();

    if (activeParent.status === "idle") {
      void this.ctx.services.turnLifecycle
        .submitTurnWithBriefRefreshAsync({
          callerId: "hub:recipe_wakeup",
          requestId: `wfwake_${run.id}_${run.status}`,
          sessionId: activeParent.id,
          userPrompt: prompt,
          cwd,
          useSandbox: this.ctx.defaultUseSandbox,
          eventKind: "child_report",
          eventMeta: {
            source: "workflow_recipe",
            workflowRunId: run.id,
            recipeSlug: run.recipeSlug,
            status: run.status,
          },
        })
        .catch(() => {
          this.enqueueFallbackParentReport(activeParent.id, run, prompt);
        });
      return;
    }

    this.enqueueFallbackParentReport(activeParent.id, run, prompt);
  }

  private enqueueFallbackParentReport(
    parentSessionId: string,
    run: WorkflowRun,
    prompt: string,
  ): void {
    try {
      this.ctx.orchestrator.enqueuePendingChildReport({
        parentSessionId,
        childSessionId: `wfrun:${run.id}`,
        botName: `workflow:${run.recipeSlug}`,
        status: run.status === "completed" ? "succeeded" : "failed",
        summaryText: prompt,
        batchId: null,
      });
      this.ctx.services.delegation.flushQueuedChildReportsIfIdle(parentSessionId);
    } catch {
      // Best-effort wakeup
    }
  }

  /**
   * Automatically archives auto-created recipe tracking workstreams (`auto-recipe` tag or
   * tracked in `autoCreatedWorkstreamIds`) once a workflow run reaches a terminal state
   * (`completed` | `failed` | `cancelled`), provided no other active run shares that workstream.
   * Deliberately archives directly via `orchestrator.archiveWorkstream` without emitting
   * `workstream_archived` observer hooks so recursive archive-hook cascades can never occur.
   */
  private maybeAutoArchiveRecipeWorkstream(run: WorkflowRun): void {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") {
      return;
    }
    const ws = this.ctx.orchestrator.getWorkstream(run.workstreamId);
    if (!ws || ws.status !== "active") {
      this.autoCreatedWorkstreamIds.delete(run.workstreamId);
      return;
    }
    const isAutoRecipeWs =
      this.autoCreatedWorkstreamIds.has(ws.id) || (ws.tags ?? []).includes("auto-recipe");
    if (!isAutoRecipeWs) {
      return;
    }

    const siblingRuns = this.ctx.orchestrator.listWorkflowRuns({
      workstreamId: ws.id,
      limit: 20,
    });
    const hasOtherActiveRun = siblingRuns.some(
      (r) =>
        r.id !== run.id &&
        (r.status === "running" || r.status === "waiting_gate"),
    );
    if (hasOtherActiveRun) {
      return;
    }

    const closureSummary = redactSecrets(
      `Automated recipe "${run.recipeName}" (\`${run.recipeSlug}\`, run ${run.id}) finished with status: ${run.status}.${
        run.errorText ? ` Error: ${run.errorText}` : ""
      }`,
    ).slice(0, 1_000);

    try {
      const archived = this.ctx.orchestrator.archiveWorkstream(ws.id, {
        closureSummary,
        closeSessions: true,
      });
      this.autoCreatedWorkstreamIds.delete(ws.id);
      if (archived) {
        this.ctx.broadcastWorkstreamUpdate(ws.id, "archived", {
          autoArchivedByRecipeRunId: run.id,
          recipeSlug: run.recipeSlug,
          runStatus: run.status,
        });
      }
    } catch {
      // Best-effort auto-archive; never fail run completion
    }
  }

  private finalizeFailedRun(
    runId: string,
    stageId: string,
    stageName: string,
    stageError: string,
    opts?: { outputs?: Record<string, unknown> | null; summaryText?: string | null },
  ): WorkflowRun {
    const now = Date.now();
    const safeStageErr = redactSecrets(stageError);
    this.ctx.orchestrator.updateWorkflowStageRun(runId, stageId, {
      status: "failed",
      ...(opts?.outputs !== undefined ? { outputs: opts.outputs } : {}),
      ...(opts?.summaryText !== undefined ? { summaryText: opts.summaryText } : {}),
      errorText: safeStageErr,
      finishedAt: now,
      currentStageId: stageId,
      now,
    });
    const failed = this.ctx.orchestrator.completeWorkflowRun(runId, {
      status: "failed",
      errorText: `Stage "${stageName}" failed: ${safeStageErr}`,
      finishedAt: now,
    });
    this.broadcastRunUpdated("failed", failed);
    this.maybeAutoArchiveRecipeWorkstream(failed);
    this.maybeWakeParentOnTerminalRun(failed);
    return failed;
  }

  private evaluateStageOutcome(
    runId: string,
    stageDef: RecipeStage,
    outcome: {
      summaryText: string;
      outputs: Record<string, unknown> | null;
      failedError?: string | null;
      sessionIdForGate?: string | null;
    },
  ): { run: WorkflowRun; shouldContinueAdvancing: boolean } {
    const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(runId);
    if (!loaded) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    const { run, recipe } = loaded;
    const stageState = run.stages.find((s) => s.stageId === stageDef.id);
    if (!stageState) {
      return { run, shouldContinueAdvancing: false };
    }

    // 1. Evaluate bounded self-healing loopBack FIRST (even when a check script exits non-zero
    //    while emitting structured JSON matching `loopBack.whenField === loopBack.equals`)
    if (stageDef.loopBack && outcome.outputs) {
      const lb = stageDef.loopBack;
      const actualVal = resolveDotPath(outcome.outputs, lb.whenField);
      if (actualVal === lb.equals) {
        if (stageState.iterationCount < lb.maxIterations) {
          const feedbackParts = [
            `LoopBack triggered by stage "${stageDef.name}" (${stageDef.id}) [iteration ${stageState.iterationCount + 1}/${lb.maxIterations}]`,
            `Condition matched: ${lb.whenField} === ${JSON.stringify(lb.equals)}`,
            `Outputs: ${redactSecrets(JSON.stringify(outcome.outputs)).slice(0, 2_000)}`,
          ];
          if (outcome.summaryText.trim()) {
            feedbackParts.push(`Summary: ${redactSecrets(outcome.summaryText).slice(0, 2_000)}`);
          }
          if (outcome.failedError?.trim()) {
            feedbackParts.push(`Error: ${redactSecrets(outcome.failedError).slice(0, 1_000)}`);
          }
          this.loopBackFeedback.set(`${runId}:${lb.targetStageId}`, feedbackParts.join("\n"));

          const reset = this.ctx.orchestrator.resetStagesForLoopBack(
            runId,
            lb.targetStageId,
            stageDef.id,
          );
          this.broadcastRunUpdated("loop_back", reset.run);
          return { run: reset.run, shouldContinueAdvancing: true };
        }

        const capError = `LoopBack limit reached (${stageState.iterationCount}/${lb.maxIterations}) on stage "${stageDef.id}" -> "${lb.targetStageId}" (${lb.whenField}=${JSON.stringify(lb.equals)})`;
        const failed = this.finalizeFailedRun(runId, stageDef.id, stageDef.name, capError, {
          outputs: outcome.outputs,
          summaryText: outcome.summaryText,
        });
        return { run: failed, shouldContinueAdvancing: false };
      }
    }

    // 2. Handle unrecovered execution failure (with stage retry support)
    if (outcome.failedError) {
      const errText = redactSecrets(outcome.failedError);
      if (stageState.retryCount < stageState.maxRetries) {
        const nextRetry = stageState.retryCount + 1;
        const retried = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
          status: "pending",
          retryCount: nextRetry,
          outputs: outcome.outputs,
          errorText: `Retry ${nextRetry}/${stageState.maxRetries}: ${errText}`,
        });
        return { run: retried, shouldContinueAdvancing: true };
      }
      const failed = this.finalizeFailedRun(runId, stageDef.id, stageDef.name, errText, {
        outputs: outcome.outputs,
        summaryText: outcome.summaryText,
      });
      return { run: failed, shouldContinueAdvancing: false };
    }

    const now = Date.now();

    // 3. Optional human approval gate
    if (stageDef.approvalGate) {
      let decisionId: string | null = null;
      const gateSessionId = outcome.sessionIdForGate ?? stageState.sessionId;
      if (gateSessionId) {
        try {
          const decision = this.ctx.orchestrator.createDecisionRequest({
            sessionId: gateSessionId,
            title: `审批门禁 · ${recipe.name} / ${stageDef.name}`.slice(0, 160),
            question: (
              stageDef.approvalPrompt?.trim() ||
              `阶段「${stageDef.name}」已完成，是否批准并继续推进下一阶段？`
            ).slice(0, 300),
            contextMd: [
              `Workflow Recipe: \`${recipe.slug}\` (Run \`${run.id}\`)`,
              `Stage: **${stageDef.name}** (\`${stageDef.id}\`)`,
              "",
              "### Stage Summary",
              outcome.summaryText.slice(0, 6_000),
            ].join("\n"),
            options: [
              {
                id: "approve",
                label: "批准并继续下一阶段",
                description: "Approve this gate and automatically advance dependent stages",
                recommended: true,
              },
              {
                id: "cancel",
                label: "中止工作流",
                description: "Stop and cancel this workflow recipe run",
              },
            ],
            multiSelect: false,
            allowCustomText: true,
          });
          decisionId = decision.id;
          this.ctx.services.decisions.broadcastDecisionsUpdated("created", decision);
        } catch {
          decisionId = null;
        }
      }

      const waitingRun = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
        status: "waiting_gate",
        outputs: outcome.outputs,
        summaryText: outcome.summaryText,
        decisionId,
        finishedAt: now,
        runStatus: "waiting_gate",
        currentStageId: stageDef.id,
        now,
      });
      this.broadcastRunUpdated("waiting_gate", waitingRun);
      return { run: waitingRun, shouldContinueAdvancing: false };
    }

    // 4. Mark stage completed and continue DAG advancement
    const completedStageRun = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
      status: "completed",
      outputs: outcome.outputs,
      summaryText: outcome.summaryText,
      errorText: null,
      finishedAt: now,
      now,
    });
    this.broadcastRunUpdated("stage_completed", completedStageRun);
    return { run: completedStageRun, shouldContinueAdvancing: true };
  }

  private async launchShellStage(
    runId: string,
    run: WorkflowRun,
    stageDef: RecipeStage,
    wsCoordinatorBotId?: string | null,
  ): Promise<{ run: WorkflowRun; shouldContinueAdvancing: boolean }> {
    const nodeId = this.resolveStageNodeId(stageDef, wsCoordinatorBotId);
    if (!nodeId) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `No online execution node found for shell stage "${stageDef.name}"`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const interpCtx = this.buildInterpolationContext(stageDef, run);
    const interpolatedCmd = interpolateRecipePrompt(stageDef.command ?? "", interpCtx).trim();
    if (!interpolatedCmd) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `Shell stage "${stageDef.name}" resolved to an empty command`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const rawCwd = stageDef.cwd?.trim()
      ? interpolateRecipePrompt(stageDef.cwd.trim(), interpCtx).trim()
      : "";
    const cwd = rawCwd || run.sharedWorktreePath?.trim() || this.ctx.defaultCwd || process.cwd();
    const timeoutMs = stageDef.timeoutMs ?? 120_000;
    const node = this.ctx.orchestrator.getNode(nodeId);
    const isWin = node?.platform === "win32";

    const started = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
      status: "running",
      startedAt: Date.now(),
      errorText: null,
      runStatus: "running",
      currentStageId: stageDef.id,
    });
    this.broadcastRunUpdated("stage_started", started);

    try {
      const res = await this.ctx.nodeBridge.callNodeRpc<ShellExecRpcResult>(
        nodeId,
        "host.exec",
        {
          execId: `wfsh_${runId}_${stageDef.id}_${randomUUID().slice(0, 8)}`,
          command: isWin ? "cmd.exe" : "sh",
          args: isWin ? ["/c", interpolatedCmd] : ["-c", interpolatedCmd],
          cwd,
          timeoutMs,
          useSandbox: this.ctx.defaultUseSandbox,
        },
        { priority: "normal", timeoutMs: timeoutMs + 5_000 },
      );

      const stdout = typeof res?.stdout === "string" ? res.stdout : "";
      const stderr = typeof res?.stderr === "string" ? res.stderr : "";
      const exitCode = typeof res?.exitCode === "number" ? res.exitCode : 0;
      const timedOut = res?.timedOut === true;
      const aborted = res?.aborted === true;

      const parsedOutputs = extractStructuredStageOutputs(stdout, { allowPlainJson: true });
      const outputs: Record<string, unknown> = parsedOutputs ?? { exitCode };
      const summaryText =
        redactSecrets(stdout.trim() || stderr.trim() || `Exit code ${exitCode}`).slice(
          0,
          MAX_SUMMARY_CHARS,
        );

      const failedError = timedOut
        ? `Shell stage timed out after ${timeoutMs}ms`
        : aborted
          ? "Shell stage execution aborted"
          : exitCode !== 0
            ? `Shell exited with code ${exitCode}${stderr.trim() ? `: ${redactSecrets(stderr.trim()).slice(0, 500)}` : ""}`
            : null;

      return this.evaluateStageOutcome(runId, stageDef, {
        summaryText,
        outputs,
        failedError,
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      return this.evaluateStageOutcome(runId, stageDef, {
        summaryText: errMsg.slice(0, MAX_SUMMARY_CHARS),
        outputs: null,
        failedError: errMsg,
      });
    }
  }

  private resolveStageApprovalSessionId(run: WorkflowRun): string | null {
    if (run.parentSessionId) {
      const parent = this.resolveActiveParentSessionForWakeup(run.parentSessionId);
      if (parent) return parent.id;
    }
    for (let i = run.stages.length - 1; i >= 0; i -= 1) {
      const st = run.stages[i];
      if (st?.sessionId) {
        const sess = this.ctx.orchestrator.getSession(st.sessionId);
        if (sess && sess.status !== "closed") {
          return sess.id;
        }
      }
    }
    return null;
  }

  private async launchCuaFlowStage(
    runId: string,
    run: WorkflowRun,
    stageDef: RecipeStage,
    wsCoordinatorBotId?: string | null,
  ): Promise<{ run: WorkflowRun; shouldContinueAdvancing: boolean }> {
    const flowRef = stageDef.flowRef;
    if (!flowRef) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `CUA flow stage "${stageDef.name}" is missing flowRef`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const nodeId = this.resolveStageNodeId(stageDef, wsCoordinatorBotId);
    if (!nodeId) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `No execution node found for cua_flow stage "${stageDef.name}"`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const interpCtx = this.buildInterpolationContext(stageDef, run);
    const params = (this.interpolateParamsDeep(flowRef.params ?? {}, interpCtx) ??
      {}) as Record<string, unknown>;
    const timeoutMs = stageDef.timeoutMs ?? 45_000;

    const started = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
      status: "running",
      startedAt: Date.now(),
      errorText: null,
      runStatus: "running",
      currentStageId: stageDef.id,
    });
    this.broadcastRunUpdated("stage_started", started);

    let acquiredTempLeaseId: string | null = null;
    try {
      let rawRes: unknown;
      if (flowRef.domain === "browser") {
        const flow = this.ctx.knowledge.getBrowserFlow(flowRef.slug);
        if (!flow) {
          throw new GuardrailError(
            "BROWSER_FLOW_NOT_FOUND",
            `Unknown browser flow "${flowRef.slug}"`,
          );
        }
        let leaseId =
          typeof params.leaseId === "string" && params.leaseId.trim()
            ? params.leaseId.trim()
            : "";
        if (!leaseId) {
          const existingLease = this.ctx.browserLeases.listByNode(nodeId)[0];
          if (existingLease) {
            leaseId = existingLease.leaseId;
          } else if (typeof params.profileId === "string" && params.profileId.trim()) {
            const leaseRes = await this.ctx.nodeBridge.callNodeRpc<{ leaseId?: string }>(
              nodeId,
              "browser.acquire_lease",
              {
                profileId: params.profileId.trim(),
                sessionId: `wfrun_${runId}_${stageDef.id}`,
                ...(typeof params.url === "string" ? { url: params.url } : {}),
              },
              { timeoutMs: 30_000 },
            );
            if (!leaseRes?.leaseId) {
              throw new Error(`Failed to acquire browser lease for profile "${params.profileId}"`);
            }
            leaseId = leaseRes.leaseId;
            acquiredTempLeaseId = leaseId;
          } else {
            throw new GuardrailError(
              "BROWSER_LEASE_REQUIRED",
              `Browser flow stage "${stageDef.id}" requires params.leaseId or params.profileId (or an active lease on node "${nodeId}")`,
            );
          }
        }
        const flowInputs =
          params.inputs && typeof params.inputs === "object" && !Array.isArray(params.inputs)
            ? (params.inputs as Record<string, unknown>)
            : undefined;
        rawRes = await this.ctx.nodeBridge.callNodeRpc<unknown>(
          nodeId,
          "browser.flow_run",
          {
            leaseId,
            flow,
            ...(flowInputs ? { inputs: flowInputs } : {}),
            timeoutMs,
            ...(typeof params.finalObserve === "string"
              ? { finalObserve: params.finalObserve }
              : {}),
          },
          { timeoutMs: Math.max(45_000, timeoutMs + 15_000) },
        );
      } else if (flowRef.domain === "desktop") {
        const flow = this.ctx.knowledge.getDesktopFlow(flowRef.slug);
        if (!flow) {
          throw new GuardrailError(
            "DESKTOP_FLOW_NOT_FOUND",
            `Unknown desktop flow "${flowRef.slug}"`,
          );
        }
        const windowId =
          typeof params.windowId === "string" && params.windowId.trim()
            ? params.windowId.trim()
            : "";
        if (!windowId) {
          throw new GuardrailError(
            "DESKTOP_WINDOW_REQUIRED",
            `Desktop flow stage "${stageDef.id}" requires params.windowId`,
          );
        }
        const flowInputs =
          params.inputs && typeof params.inputs === "object" && !Array.isArray(params.inputs)
            ? (params.inputs as Record<string, unknown>)
            : undefined;
        rawRes = await this.ctx.nodeBridge.callDesktopCuaRpc<unknown>(
          nodeId,
          "computer.flow_run",
          {
            windowId,
            flow,
            ...(flowInputs ? { inputs: flowInputs } : {}),
            timeoutMs,
            ...(typeof params.focusPolicy === "string" ? { focusPolicy: params.focusPolicy } : {}),
            ...(typeof params.finalObserve === "string"
              ? { finalObserve: params.finalObserve }
              : {}),
          },
          { timeoutMs: Math.max(45_000, timeoutMs + 15_000) },
        );
      } else {
        // mobile domain: enforce CUA transport guard and Hub-side protectedDevices L2 escalation
        const flow = this.ctx.knowledge.getMobileFlow(flowRef.slug);
        const deviceId =
          typeof params.deviceId === "string" && params.deviceId.trim()
            ? params.deviceId.trim()
            : "";
        const flowInputs =
          params.inputs && typeof params.inputs === "object" && !Array.isArray(params.inputs)
            ? (params.inputs as Record<string, unknown>)
            : undefined;
        const escalationSessionId = this.resolveStageApprovalSessionId(run);
        const rpcParams: Record<string, unknown> = {
          ...(deviceId ? { deviceId } : {}),
          ...(flow ? { flow } : { slug: flowRef.slug }),
          ...(flowInputs ? { inputs: flowInputs } : {}),
          timeoutMs,
        };
        try {
          rawRes = await callMobileCuaRpcWithEscalation<unknown>(
            this.ctx,
            nodeId,
            "mobile.flow_run",
            rpcParams,
            {
              timeoutMs: Math.max(45_000, timeoutMs + 15_000),
              deviceId: deviceId || "unknown",
              operation: "write",
              toolName: "nous_mobile_flow",
              ...(escalationSessionId ? { sessionId: escalationSessionId } : {}),
              ...(flow?.appId ? { appId: flow.appId } : {}),
              detail: `recipe "${run.recipeSlug}" stage "${stageDef.id}" mobile flow "${flowRef.slug}"`,
            },
          );
        } catch (err) {
          if (flowInputs && err instanceof Error) {
            throw new Error(scrubMobileFlowInputsFromErrorMessage(err.message, flowInputs));
          }
          throw err;
        }
      }

      const redacted = (redactUnknownDeep(rawRes) ?? {}) as Record<string, unknown>;
      const flowStatus = typeof redacted.status === "string" ? redacted.status : "completed";
      const okFlag = redacted.ok !== false && flowStatus !== "failed" && flowStatus !== "needs_heal";
      const outputs: Record<string, unknown> =
        redacted && typeof redacted === "object" && !Array.isArray(redacted)
          ? redacted
          : { ok: okFlag, domain: flowRef.domain, slug: flowRef.slug };
      const summaryText = redactSecrets(
        `CUA flow ${flowRef.domain}:${flowRef.slug} finished (status=${flowStatus})`,
      ).slice(0, MAX_SUMMARY_CHARS);
      const failedError = okFlag
        ? null
        : typeof redacted.error === "string"
          ? redacted.error
          : `CUA flow ${flowRef.domain}:${flowRef.slug} ended with status "${flowStatus}"`;

      return this.evaluateStageOutcome(runId, stageDef, {
        summaryText,
        outputs,
        failedError,
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      return this.evaluateStageOutcome(runId, stageDef, {
        summaryText: errMsg.slice(0, MAX_SUMMARY_CHARS),
        outputs: null,
        failedError: errMsg,
      });
    } finally {
      if (acquiredTempLeaseId) {
        await this.ctx.nodeBridge
          .callNodeRpc(
            nodeId,
            "browser.release_lease",
            { leaseId: acquiredTempLeaseId },
            { timeoutMs: 10_000 },
          )
          .catch(() => undefined);
      }
    }
  }

  private async launchFederationStage(
    runId: string,
    run: WorkflowRun,
    recipe: WorkflowRecipe,
    stageDef: RecipeStage,
    wsCoordinatorBotId?: string | null,
  ): Promise<{ run: WorkflowRun; shouldContinueAdvancing: boolean }> {
    const spec = stageDef.federationSpec;
    if (!spec) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `Federation stage "${stageDef.name}" is missing federationSpec`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const bot = this.resolveStageBot(stageDef, wsCoordinatorBotId);
    if (!bot) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `No available Bot found to track federation stage "${stageDef.name}"`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const interpCtx = this.buildInterpolationContext(stageDef, run);
    const prompt = stageDef.promptTemplate?.trim()
      ? interpolateRecipePrompt(stageDef.promptTemplate, interpCtx)
      : interpolateRecipePrompt(
          `${stageDef.name}\n\n${interpCtx.prevSummary}`.trim(),
          interpCtx,
        );
    const title = spec.titleTemplate?.trim()
      ? interpolateRecipePrompt(spec.titleTemplate, interpCtx).slice(0, 200)
      : `[${recipe.name}] ${stageDef.name}`.slice(0, 200);
    const branchName = spec.branchTemplate?.trim()
      ? interpolateRecipePrompt(spec.branchTemplate, interpCtx).trim()
      : undefined;

    const stageSession = this.ctx.orchestrator.createSession({
      botId: bot.id,
      nodeId: bot.defaultNodeId,
      title,
      workstreamId: run.workstreamId,
      contextMode: stageDef.contextMode ?? "minimal",
    });

    const started = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
      status: "running",
      sessionId: stageSession.id,
      botId: bot.id,
      startedAt: Date.now(),
      errorText: null,
      runStatus: "running",
      currentStageId: stageDef.id,
    });

    try {
      const res = await this.ctx.services.federation.delegateToPeer({
        callerSessionId: stageSession.id,
        input: {
          peerId: spec.peerId,
          ...(spec.targetBot ? { targetBot: spec.targetBot } : {}),
          prompt,
          title,
          ...(branchName ? { branchName } : {}),
          workstreamId: run.workstreamId,
          wakePolicy: "immediate",
        },
      });

      this.federationStageByDelegationId.set(res.externalDelegationId, {
        runId,
        stageId: stageDef.id,
      });

      const updated = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
        outputs: {
          externalDelegationId: res.externalDelegationId,
          peerId: res.peerId,
          remoteSessionId: res.remoteSessionId,
          targetHubLabel: res.targetHubLabel,
        },
      });
      this.broadcastRunUpdated("stage_started", updated);
      return { run: updated, shouldContinueAdvancing: false };
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      return this.evaluateStageOutcome(runId, stageDef, {
        summaryText: errMsg.slice(0, MAX_SUMMARY_CHARS),
        outputs: null,
        failedError: `Federation stage "${stageDef.name}" failed to launch: ${errMsg}`,
      });
    }
  }

  private async launchRaceStage(
    runId: string,
    run: WorkflowRun,
    recipe: WorkflowRecipe,
    stageDef: RecipeStage,
  ): Promise<{ run: WorkflowRun; shouldContinueAdvancing: boolean }> {
    const spec = stageDef.raceSpec;
    if (!spec) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `Race stage "${stageDef.name}" is missing raceSpec`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const interpCtx = this.buildInterpolationContext(stageDef, run);
    const prompt = stageDef.promptTemplate?.trim()
      ? interpolateRecipePrompt(stageDef.promptTemplate, interpCtx)
      : interpolateRecipePrompt(
          `${stageDef.name}\n\n${interpCtx.prevSummary}`.trim(),
          interpCtx,
        );

    const started = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
      status: "running",
      startedAt: Date.now(),
      errorText: null,
      runStatus: "running",
      currentStageId: stageDef.id,
    });

    try {
      const res = await this.ctx.services.race.createRace(
        {
          targets: spec.targets,
          prompt,
          title: `[${recipe.name}] ${stageDef.name}`.slice(0, 160),
          workstreamId: run.workstreamId,
          ...(spec.isolationMode ? { isolationMode: spec.isolationMode } : {}),
          ...(spec.blindMode !== undefined ? { blindMode: spec.blindMode } : {}),
          ...(spec.baseRef ? { baseRef: spec.baseRef } : {}),
        },
        {
          callerId: `hub:recipe:${recipe.slug}`,
          source: "recipe:race",
        },
      );

      const raceId = res.raceId ?? res.race?.id;
      if (!raceId) {
        throw new Error(`Race stage "${stageDef.name}" did not return a raceId`);
      }

      this.raceStageByRaceId.set(raceId, {
        runId,
        stageId: stageDef.id,
      });

      const updated = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
        sessionId: res.created[0]?.sessionId ?? null,
        outputs: {
          raceId,
          broadcastId: res.broadcastId,
          laneSessionIds: res.created.map((c) => c.sessionId),
        },
      });
      this.broadcastRunUpdated("stage_started", updated);
      return { run: updated, shouldContinueAdvancing: false };
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      return this.evaluateStageOutcome(runId, stageDef, {
        summaryText: errMsg.slice(0, MAX_SUMMARY_CHARS),
        outputs: null,
        failedError: `Race stage "${stageDef.name}" failed to launch: ${errMsg}`,
      });
    }
  }

  private async launchBotStage(
    runId: string,
    run: WorkflowRun,
    recipe: WorkflowRecipe,
    stageDef: RecipeStage,
    wsCoordinatorBotId?: string | null,
  ): Promise<{ run: WorkflowRun; shouldContinueAdvancing: boolean }> {
    const bot = this.resolveStageBot(stageDef, wsCoordinatorBotId);
    if (!bot) {
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `No available Bot found to run stage "${stageDef.name}"`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    const interpCtx = this.buildInterpolationContext(stageDef, run);
    let prompt = interpolateRecipePrompt(stageDef.promptTemplate ?? "", interpCtx);

    const feedbackKey = `${runId}:${stageDef.id}`;
    const feedback = this.loopBackFeedback.get(feedbackKey);
    if (feedback) {
      this.loopBackFeedback.delete(feedbackKey);
      prompt = `${prompt}\n\n[LOOPBACK_FEEDBACK]\n${feedback}`;
    }

    if (stageDef.outputSchema) {
      prompt = `${prompt}\n\n[STRUCTURED_OUTPUT_REQUIREMENT]\nEnd your final response with a fenced \`\`\`json block matching schema: ${JSON.stringify(stageDef.outputSchema)}`;
    }

    const inheritWorktree =
      Boolean(run.sharedWorktreePath?.trim()) && stageDef.worktreePolicy !== "readonly_main";
    const resolvedNodeId = stageDef.nodeId?.trim() || bot.defaultNodeId;
    const targetProvider = stageDef.provider?.trim() || bot.defaultProvider;
    const targetModel = stageDef.model?.trim() || bot.defaultModel;
    const clampedEffort = this.ctx.services.turnLifecycle.clampEffortForModel({
      nodeId: resolvedNodeId,
      provider: targetProvider,
      model: targetModel,
      effort: stageDef.effort ?? bot.defaultEffort,
    });

    const stageSession = this.ctx.orchestrator.createSession({
      botId: bot.id,
      nodeId: resolvedNodeId,
      title: `[${recipe.name}] ${stageDef.name}`,
      workstreamId: run.workstreamId,
      contextMode: stageDef.contextMode ?? "standard",
      ...(stageDef.provider?.trim() ? { provider: stageDef.provider.trim() } : {}),
      ...(stageDef.model?.trim() ? { model: stageDef.model.trim() } : {}),
      effort: clampedEffort,
      ...(inheritWorktree && run.sharedWorktreeId ? { worktreeId: run.sharedWorktreeId } : {}),
      ...(inheritWorktree && run.sharedWorktreePath
        ? { worktreePath: run.sharedWorktreePath }
        : {}),
    });

    const startedAt = Date.now();
    const updated = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
      status: "running",
      sessionId: stageSession.id,
      botId: bot.id,
      startedAt,
      errorText: null,
      runStatus: "running",
      currentStageId: stageDef.id,
    });

    const interpolatedCwd = stageDef.cwd?.trim()
      ? interpolateRecipePrompt(stageDef.cwd.trim(), interpCtx).trim()
      : "";
    const cwd =
      interpolatedCwd ||
      (inheritWorktree && run.sharedWorktreePath?.trim() ? run.sharedWorktreePath.trim() : "") ||
      bot.homeDir?.trim() ||
      this.ctx.defaultCwd ||
      process.cwd();

    try {
      await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: `hub:recipe:${recipe.slug}`,
        requestId: `wfrun_${runId}_${stageDef.id}_${randomUUID().slice(0, 8)}`,
        sessionId: stageSession.id,
        userPrompt: prompt,
        cwd,
        useSandbox: this.ctx.defaultUseSandbox,
        ...(stageDef.worktreePolicy === "readonly_main" ? { permissionLevel: "L0" as const } : {}),
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      const failed = this.finalizeFailedRun(
        runId,
        stageDef.id,
        stageDef.name,
        `Stage "${stageDef.name}" failed to launch: ${errMsg}`,
      );
      return { run: failed, shouldContinueAdvancing: false };
    }

    this.broadcastRunUpdated("stage_started", updated);
    return {
      run: this.ctx.orchestrator.getWorkflowRun(runId) ?? updated,
      shouldContinueAdvancing: false,
    };
  }

  private async launchStage(
    runId: string,
    stageDef: RecipeStage,
  ): Promise<{ run: WorkflowRun; shouldContinueAdvancing: boolean }> {
    const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(runId);
    if (!loaded) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    const { run, recipe } = loaded;
    const ws = this.ctx.orchestrator.getWorkstream(run.workstreamId);

    switch (stageDef.kind) {
      case "shell":
        return await this.launchShellStage(runId, run, stageDef, ws?.coordinatorBotId);
      case "cua_flow":
        return await this.launchCuaFlowStage(runId, run, stageDef, ws?.coordinatorBotId);
      case "federation":
        return await this.launchFederationStage(runId, run, recipe, stageDef, ws?.coordinatorBotId);
      case "race":
        return await this.launchRaceStage(runId, run, recipe, stageDef);
      case "bot":
      default:
        return await this.launchBotStage(runId, run, recipe, stageDef, ws?.coordinatorBotId);
    }
  }

  private async launchReadyStages(runId: string): Promise<WorkflowRun> {
    if (this.advancingRuns.has(runId)) {
      this.pendingReAdvanceRuns.add(runId);
      return this.ctx.orchestrator.getWorkflowRun(runId)!;
    }
    this.advancingRuns.add(runId);
    try {
      let latest = this.ctx.orchestrator.getWorkflowRun(runId);
      if (!latest) {
        throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
      }

      for (let step = 0; step < MAX_STAGE_ADVANCE_STEPS; step += 1) {
        const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(runId);
        if (!loaded) {
          throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
        }
        const { run, recipe } = loaded;
        latest = run;
        if (
          run.status === "cancelled" ||
          run.status === "failed" ||
          run.status === "completed" ||
          run.status === "waiting_gate"
        ) {
          return run;
        }

        const stageStateById = new Map(run.stages.map((s) => [s.stageId, s]));
        const readyStageDefs: RecipeStage[] = [];
        for (const stageDef of recipe.stages) {
          const state = stageStateById.get(stageDef.id);
          if (!state || state.status !== "pending") continue;
          const deps = stageDef.dependsOn ?? [];
          const allDepsCompleted = deps.every(
            (depId) => stageStateById.get(depId)?.status === "completed",
          );
          if (allDepsCompleted) {
            readyStageDefs.push(stageDef);
          }
        }

        if (readyStageDefs.length > 0) {
          let continueLoop = false;
          for (const stageDef of readyStageDefs) {
            const res = await this.launchStage(runId, stageDef);
            latest = res.run;
            if (
              latest.status === "failed" ||
              latest.status === "cancelled" ||
              latest.status === "waiting_gate"
            ) {
              return latest;
            }
            if (res.shouldContinueAdvancing) {
              continueLoop = true;
            }
          }
          if (continueLoop) {
            continue;
          }
          return latest;
        }

        // If no pending stages are ready, check whether all stages are terminal completed
        const refreshed = this.ctx.orchestrator.getWorkflowRun(runId) ?? run;
        const allCompleted = refreshed.stages.every((s) => s.status === "completed");
        if (allCompleted) {
          const completed = this.ctx.orchestrator.completeWorkflowRun(runId, {
            status: "completed",
            errorText: null,
          });
          this.broadcastRunUpdated("completed", completed);
          this.maybeAutoArchiveRecipeWorkstream(completed);
          this.maybeWakeParentOnTerminalRun(completed);
          return completed;
        }

        return refreshed;
      }

      return latest;
    } finally {
      this.advancingRuns.delete(runId);
      if (this.pendingReAdvanceRuns.has(runId)) {
        this.pendingReAdvanceRuns.delete(runId);
        void this.launchReadyStages(runId).catch(() => {});
      }
    }
  }

  public async startRecipeRun(params: StartRecipeRunParams): Promise<WorkflowRun> {
    const recipeRecord = this.ctx.knowledge.getRecipe(params.slug);
    if (!recipeRecord) {
      throw new GuardrailError("RECIPE_NOT_FOUND", `Unknown workflow recipe: ${params.slug}`);
    }
    const validatedRecipe: WorkflowRecipe = WorkflowRecipeSchema.parse(recipeRecord);
    const normalizedInputs = validateAndNormalizeRecipeInputs(
      validatedRecipe.inputs,
      params.inputs,
    );

    let workstreamId = params.workstreamId?.trim();
    if (workstreamId) {
      const existingWs = this.ctx.orchestrator.getWorkstream(workstreamId);
      if (!existingWs) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${workstreamId}`);
      }
    } else {
      const defaultTitle = params.title?.trim() || `Recipe: ${validatedRecipe.name}`;
      const inputLines = Object.entries(normalizedInputs).map(
        ([k, v]) => `- \`${k}\`: ${redactSecrets(String(v))}`,
      );
      const briefMd = [
        `# ${defaultTitle}`,
        "",
        `Automated workflow recipe \`${validatedRecipe.slug}\`${params.origin === "hook_recipe" ? " (triggered by lifecycle hook)" : ""}.`,
        ...(validatedRecipe.description ? ["", validatedRecipe.description] : []),
        ...(inputLines.length > 0 ? ["", "## Inputs", ...inputLines] : []),
      ].join("\n");
      const createdWs = this.ctx.orchestrator.createWorkstream({
        title: defaultTitle.slice(0, 160),
        briefMd,
        tags: [
          ...new Set(["auto-recipe", "recipe", validatedRecipe.slug, ...(validatedRecipe.tags ?? [])]),
        ].slice(0, 10),
      });
      workstreamId = createdWs.id;
      this.autoCreatedWorkstreamIds.add(createdWs.id);
      this.ctx.broadcastWorkstreamUpdate(createdWs.id, "created");
    }

    const run = this.ctx.orchestrator.createWorkflowRun({
      recipe: validatedRecipe,
      workstreamId,
      origin: params.origin ?? "manual",
      triggerHookId: params.triggerHookId ?? null,
      sharedWorktreeId: params.sharedWorktreeId ?? null,
      sharedWorktreePath: params.sharedWorktreePath ?? null,
      parentSessionId: params.parentSessionId ?? null,
      wakeParentOnComplete: params.wakeParentOnComplete === true,
      inputs: normalizedInputs,
    });
    this.broadcastRunUpdated("created", run);

    return await this.launchReadyStages(run.id);
  }

  public async approveGate(
    runId: string,
    params: ApproveRecipeGateParams = {},
  ): Promise<WorkflowRun> {
    const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(runId);
    if (!loaded) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    const { run } = loaded;
    if (run.status === "cancelled" || run.status === "failed" || run.status === "completed") {
      throw new GuardrailError(
        "INVALID_WORKFLOW_RUN_STATE",
        `Cannot approve gate on workflow run "${runId}" in status "${run.status}"`,
      );
    }

    const waitingStage = params.stageId?.trim()
      ? run.stages.find(
          (s) => s.stageId === params.stageId!.trim() && s.status === "waiting_gate",
        )
      : run.stages.find((s) => s.status === "waiting_gate");

    if (!waitingStage) {
      throw new GuardrailError(
        "NO_WAITING_GATE",
        `Workflow run "${runId}" has no stage waiting for gate approval`,
      );
    }

    if (!params.skipDecisionSync && waitingStage.decisionId) {
      const dec = this.ctx.orchestrator.getDecisionRequest(waitingStage.decisionId);
      if (dec && dec.status === "pending") {
        try {
          const answered = this.ctx.orchestrator.answerDecisionRequest(dec.id, {
            selectedOptionIds: ["approve"],
            ...(params.note?.trim() ? { customText: params.note.trim() } : {}),
            answeredBy: "owner:recipe_gate",
          });
          // Prevent DecisionService from dispatching an extra turn to the completed stage session
          this.ctx.orchestrator.markDecisionResumeDispatched(dec.id);
          this.ctx.services.decisions.broadcastDecisionsUpdated("answered", answered.decision);
        } catch {
          // Ignore if already answered concurrently
        }
      }
    }

    const now = Date.now();
    const updated = this.ctx.orchestrator.updateWorkflowStageRun(runId, waitingStage.stageId, {
      status: "completed",
      finishedAt: waitingStage.finishedAt ?? now,
      runStatus: "running",
      now,
    });
    this.broadcastRunUpdated("gate_approved", updated);

    return await this.launchReadyStages(runId);
  }

  public async cancelRun(
    runId: string,
    params: CancelRecipeRunParams = {},
  ): Promise<WorkflowRun> {
    const existing = this.ctx.orchestrator.getWorkflowRun(runId);
    if (!existing) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    const reason = params.reason?.trim() || "Cancelled by owner";

    // Cancel any running stage sessions and dismiss any pending gate decisions
    for (const stage of existing.stages) {
      if (stage.status === "running" && stage.sessionId) {
        try {
          this.ctx.orchestrator.cancelSessionTree(stage.sessionId, `recipe_cancelled: ${reason}`);
        } catch {
          // Best-effort cancel
        }
      }
      if (!params.skipDecisionSync && stage.status === "waiting_gate" && stage.decisionId) {
        const dec = this.ctx.orchestrator.getDecisionRequest(stage.decisionId);
        if (dec && dec.status === "pending") {
          try {
            const dismissed = this.ctx.orchestrator.dismissDecisionRequest(dec.id, {
              reason,
              dismissedBy: "owner:recipe_cancel",
            });
            this.ctx.services.decisions.broadcastDecisionsUpdated("dismissed", dismissed);
          } catch {
            // Best-effort dismiss
          }
        }
      }
    }

    const cancelled = this.ctx.orchestrator.cancelWorkflowRun(runId, { reason });
    this.broadcastRunUpdated("cancelled", cancelled);
    this.maybeAutoArchiveRecipeWorkstream(cancelled);
    this.maybeWakeParentOnTerminalRun(cancelled);
    return cancelled;
  }

  /**
   * Resolves a running `federation` workflow stage when its backing `ExternalDelegationRecord`
   * reaches a terminal state (`completed` | `failed` | `cancelled`).
   */
  public handleExternalDelegationTerminal(delegation: ExternalDelegationRecord): void {
    if (
      delegation.status !== "completed" &&
      delegation.status !== "failed" &&
      delegation.status !== "cancelled"
    ) {
      return;
    }

    let target = this.federationStageByDelegationId.get(delegation.id);
    if (!target) {
      const bySession = this.ctx.orchestrator.findWorkflowRunBySessionId(
        delegation.parentSessionId,
      );
      if (bySession && bySession.stage.kind === "federation") {
        target = { runId: bySession.run.id, stageId: bySession.stage.stageId };
      }
    }
    if (!target) return;

    const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(target.runId);
    if (!loaded) return;
    const { run, recipe } = loaded;
    if (run.status === "cancelled" || run.status === "completed" || run.status === "failed") {
      return;
    }
    const stage = run.stages.find((s) => s.stageId === target!.stageId);
    const stageDef = recipe.stages.find((s) => s.id === target!.stageId);
    if (!stage || !stageDef || stage.status !== "running") return;

    this.federationStageByDelegationId.delete(delegation.id);

    // Avoid wasting a local LLM turn on the synthetic tracker session
    if (stage.sessionId) {
      try {
        this.ctx.orchestrator.cancelSessionTree(
          stage.sessionId,
          "workflow_federation_stage_resolved",
        );
      } catch {
        // best-effort
      }
    }

    const parsedSummaryJson = delegation.summary
      ? extractStructuredStageOutputs(delegation.summary, { allowPlainJson: false })
      : null;
    const outputs: Record<string, unknown> = {
      ...(parsedSummaryJson ?? {}),
      externalDelegationId: delegation.id,
      remoteSessionId: delegation.remoteSessionId,
      status: delegation.status,
      ...(delegation.branchName ? { branchName: redactSecrets(delegation.branchName) } : {}),
      ...(delegation.prUrl ? { prUrl: redactSecrets(delegation.prUrl) } : {}),
    };
    const summaryText =
      redactSecrets(
        delegation.summary?.trim() ||
          `External delegation ${delegation.id} finished with status ${delegation.status}`,
      ).slice(0, MAX_SUMMARY_CHARS);

    const res = this.evaluateStageOutcome(run.id, stageDef, {
      summaryText,
      outputs,
      failedError:
        delegation.status === "completed"
          ? null
          : `Federation delegation ${delegation.id} ended with status "${delegation.status}"`,
      sessionIdForGate: stage.sessionId,
    });
    if (res.shouldContinueAdvancing) {
      void this.launchReadyStages(run.id).catch(() => {});
    }
  }

  private findRaceStageTarget(raceId: string): { runId: string; stageId: string } | null {
    const cached = this.raceStageByRaceId.get(raceId);
    if (cached) return cached;
    const activeRuns = this.ctx.orchestrator.listWorkflowRuns({ status: "running", limit: 50 });
    for (const run of activeRuns) {
      for (const st of run.stages) {
        if (st.kind === "race" && st.status === "running" && st.outputs?.raceId === raceId) {
          const hit = { runId: run.id, stageId: st.stageId };
          this.raceStageByRaceId.set(raceId, hit);
          return hit;
        }
      }
    }
    return null;
  }

  private checkRaceStageProgress(raceId: string): void {
    const target = this.findRaceStageTarget(raceId);
    if (!target) return;
    const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(target.runId);
    if (!loaded) return;
    const { run, recipe } = loaded;
    if (run.status === "cancelled" || run.status === "completed" || run.status === "failed") {
      return;
    }
    const stage = run.stages.find((s) => s.stageId === target.stageId);
    const stageDef = recipe.stages.find((s) => s.id === target.stageId);
    if (!stage || !stageDef || stage.status !== "running") return;

    const race =
      this.ctx.orchestrator.recomputeRaceStatus(raceId) ?? this.ctx.orchestrator.getRace(raceId);
    if (!race || (race.status !== "completed" && race.status !== "decided")) {
      return;
    }

    this.raceStageByRaceId.delete(raceId);

    const allFailed =
      race.lanes.length > 0 && race.lanes.every((l) => l.status === "failed");
    const laneSummaries = race.lanes.map((l) => ({
      laneId: l.laneId,
      label: redactSecrets(l.label),
      status: l.status,
      sessionId: l.sessionId,
      provider: l.provider,
      model: l.model,
      preview: l.finalResponsePreview ? redactSecrets(l.finalResponsePreview).slice(0, 500) : null,
    }));
    const outputs: Record<string, unknown> = {
      raceId: race.id,
      status: race.status,
      winnerLaneId: race.winnerLaneId,
      lanes: laneSummaries,
    };
    const summaryText = redactSecrets(
      [
        `Race ${race.id} finished (${race.lanes.length} lanes, status=${race.status})`,
        ...laneSummaries.map(
          (l) => `- ${l.laneId} (${l.label}) [${l.status}]: ${l.preview ?? "(no preview)"}`,
        ),
      ].join("\n"),
    ).slice(0, MAX_SUMMARY_CHARS);

    const res = this.evaluateStageOutcome(run.id, stageDef, {
      summaryText,
      outputs,
      failedError: allFailed ? `All lanes failed in race ${race.id}` : null,
      sessionIdForGate: stage.sessionId,
    });
    if (res.shouldContinueAdvancing) {
      void this.launchReadyStages(run.id).catch(() => {});
    }
  }

  private handleDurableEvent(evt: DurableEventBroadcast): void {
    // 1. Sync Needs You decision answers directly to waiting_gate stages
    if (evt.kind === "decision_res") {
      const payload =
        evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
          ? (evt.payload as Record<string, unknown>)
          : null;
      const decisionId = typeof payload?.decisionId === "string" ? payload.decisionId : null;
      if (!decisionId) return;
      const match = this.ctx.orchestrator.findWorkflowRunByDecisionId(decisionId);
      if (!match || match.stage.status !== "waiting_gate") return;

      // Mark resume dispatched immediately so DecisionService won't re-prompt the completed stage session
      try {
        this.ctx.orchestrator.markDecisionResumeDispatched(decisionId);
      } catch {
        // ignore
      }
      const status = typeof payload?.status === "string" ? payload.status : "";
      const selected = Array.isArray(payload?.selectedOptionIds)
        ? (payload.selectedOptionIds as unknown[]).filter((x): x is string => typeof x === "string")
        : [];
      if (status === "dismissed" || selected.includes("cancel")) {
        void this.cancelRun(match.run.id, {
          reason: "Rejected at Needs You approval gate",
          skipDecisionSync: true,
        }).catch(() => {});
      } else if (status === "answered") {
        void this.approveGate(match.run.id, {
          stageId: match.stage.stageId,
          skipDecisionSync: true,
        }).catch(() => {});
      }
      return;
    }

    // 2. React to federation delegation updates (either direct durable event or child_report wakeup)
    if (evt.kind === "external_delegation_updated") {
      const payload =
        evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
          ? (evt.payload as Record<string, unknown>)
          : null;
      const delObj =
        payload?.delegation && typeof payload.delegation === "object"
          ? (payload.delegation as ExternalDelegationRecord)
          : null;
      const delId =
        typeof payload?.externalDelegationId === "string"
          ? payload.externalDelegationId
          : delObj?.id;
      const record = delObj ?? (delId ? this.ctx.orchestrator.getExternalDelegation(delId) : null);
      if (record) {
        this.handleExternalDelegationTerminal(record);
      }
      return;
    }

    if (evt.kind === "child_report") {
      const match = this.ctx.orchestrator.findWorkflowRunBySessionId(evt.sessionId);
      if (match && match.stage.kind === "federation" && match.stage.status === "running") {
        const extId =
          typeof match.stage.outputs?.externalDelegationId === "string"
            ? match.stage.outputs.externalDelegationId
            : null;
        if (extId) {
          const record = this.ctx.orchestrator.getExternalDelegation(extId);
          if (record) {
            this.handleExternalDelegationTerminal(record);
          }
        }
      }
      return;
    }

    // 3. React to stage session (or race lane session) completion / error / cancellation
    if (evt.kind !== "assistant_final" && evt.kind !== "error" && evt.kind !== "cancelled") {
      return;
    }

    // Check if this session belongs to a tracked multi-lane race stage
    const evtSession = this.ctx.orchestrator.getSession(evt.sessionId);
    if (evtSession?.raceId) {
      this.checkRaceStageProgress(evtSession.raceId);
    }

    const match = this.ctx.orchestrator.findWorkflowRunBySessionId(evt.sessionId);
    if (!match) return;
    const { run, stage, recipe } = match;
    if (run.status === "cancelled" || run.status === "completed" || run.status === "failed") {
      return;
    }
    if (stage.status !== "running") return;
    if (stage.kind === "federation" || stage.kind === "race") return;

    const stageDef = recipe.stages.find((s) => s.id === stage.stageId);
    if (!stageDef) return;

    if (evt.kind === "assistant_final") {
      const rawText = extractTextFromEventPayload(evt.payload);
      const summaryText = redactSecrets(rawText).slice(0, MAX_SUMMARY_CHARS) || "Stage completed.";
      const outputs = extractStructuredStageOutputs(rawText, { allowPlainJson: false });

      const res = this.evaluateStageOutcome(run.id, stageDef, {
        summaryText,
        outputs,
        sessionIdForGate: evt.sessionId,
      });
      if (res.shouldContinueAdvancing) {
        void this.launchReadyStages(run.id).catch(() => {});
      }
      return;
    }

    if (evt.kind === "error") {
      const errText =
        redactSecrets(extractTextFromEventPayload(evt.payload)) || "Stage execution failed";
      const res = this.evaluateStageOutcome(run.id, stageDef, {
        summaryText: errText.slice(0, MAX_SUMMARY_CHARS),
        outputs: null,
        failedError: errText,
      });
      if (res.shouldContinueAdvancing) {
        void this.launchReadyStages(run.id).catch(() => {});
      }
      return;
    }

    if (evt.kind === "cancelled") {
      const cancelled = this.ctx.orchestrator.cancelWorkflowRun(run.id, {
        reason: `Stage "${stageDef.name}" session was cancelled`,
      });
      this.broadcastRunUpdated("cancelled", cancelled);
      this.maybeAutoArchiveRecipeWorkstream(cancelled);
      this.maybeWakeParentOnTerminalRun(cancelled);
    }
  }
}
