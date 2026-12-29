import { randomUUID } from "node:crypto";
import { GuardrailError, type BotRecord, type DurableEventBroadcast } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  WorkflowRecipeSchema,
  type RecipeInputField,
  type RecipeStage,
  type WorkflowRecipe,
  type WorkflowRun,
  type WorkflowRunOrigin,
  type WorkflowStageRun,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

const MAX_SUMMARY_CHARS = 8_000;

export interface StartRecipeRunParams {
  slug: string;
  inputs?: Record<string, unknown>;
  workstreamId?: string;
  title?: string;
  origin?: WorkflowRunOrigin;
  triggerHookId?: string | null;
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

/**
 * Pure, safe template interpolation for recipe stage prompts.
 * Supports:
 * - `{{inputs.<key>}}`
 * - `{{prev.summary}}`
 * - `{{stages.<stageId>.summary}}`
 */
export function interpolateRecipePrompt(
  template: string,
  ctx: {
    inputs: Record<string, unknown>;
    prevSummary: string;
    stageSummaries: Record<string, string>;
  },
): string {
  return template.replace(
    /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
    (fullMatch, rawExpr: string) => {
      const expr = rawExpr.trim();
      if (expr === "prev.summary") {
        return ctx.prevSummary;
      }
      if (expr.startsWith("inputs.")) {
        const key = expr.slice("inputs.".length);
        const val = ctx.inputs[key];
        if (val === undefined || val === null) return "";
        return String(val);
      }
      if (expr.startsWith("stages.") && expr.endsWith(".summary")) {
        const stageId = expr.slice("stages.".length, -".summary".length);
        return ctx.stageSummaries[stageId] ?? "";
      }
      return fullMatch;
    },
  );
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
 * Event-driven Multi-Step Workflow Recipe execution engine:
 * - Validates recipe DAG & typed inputs, binds/creates a Workstream, and executes DAG stages
 * - Advances dependent stages on `assistant_final` with safe `{{inputs.*}}` / `{{prev.summary}}` interpolation
 * - Pauses cleanly in `waiting_gate` with a real Needs You `decision_request` when `approvalGate: true`
 * - Supports retries (`maxRetries`), cancellation, and observer `run_recipe` hook triggers (`origin: "hook_recipe"`)
 */
export class RecipeRunnerService {
  private readonly advancingRuns = new Set<string>();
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

  private resolveStageBot(stage: RecipeStage, workstreamCoordinatorBotId?: string | null): BotRecord | null {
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

  private async launchStage(runId: string, stageDef: RecipeStage): Promise<WorkflowRun> {
    const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(runId);
    if (!loaded) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    const { run, recipe } = loaded;
    const ws = this.ctx.orchestrator.getWorkstream(run.workstreamId);
    const bot = this.resolveStageBot(stageDef, ws?.coordinatorBotId);
    if (!bot) {
      const failed = this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
        status: "failed",
        errorText: `No available Bot found to run stage "${stageDef.name}"`,
        finishedAt: Date.now(),
        runStatus: "failed",
        currentStageId: stageDef.id,
        runErrorText: `No available Bot found to run stage "${stageDef.name}"`,
      });
      const finalized = this.ctx.orchestrator.completeWorkflowRun(runId, {
        status: "failed",
        errorText: failed.errorText,
      });
      this.broadcastRunUpdated("failed", finalized);
      return finalized;
    }

    const stageSummaries: Record<string, string> = {};
    for (const st of run.stages) {
      if (st.summaryText) stageSummaries[st.stageId] = st.summaryText;
    }
    const prevSummary = this.computePrevSummary(stageDef, run.stages);
    const prompt = interpolateRecipePrompt(stageDef.promptTemplate, {
      inputs: run.inputs,
      prevSummary,
      stageSummaries,
    });

    const stageSession = this.ctx.orchestrator.createSession({
      botId: bot.id,
      nodeId: bot.defaultNodeId,
      title: `[${recipe.name}] ${stageDef.name}`,
      workstreamId: run.workstreamId,
      contextMode: stageDef.contextMode ?? "standard",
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

    const cwd = bot.homeDir?.trim() || this.ctx.defaultCwd || process.cwd();
    try {
      await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: `hub:recipe:${recipe.slug}`,
        requestId: `wfrun_${runId}_${stageDef.id}_${randomUUID().slice(0, 8)}`,
        sessionId: stageSession.id,
        userPrompt: prompt,
        cwd,
        useSandbox: this.ctx.defaultUseSandbox,
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.ctx.orchestrator.updateWorkflowStageRun(runId, stageDef.id, {
        status: "failed",
        errorText: errMsg,
        finishedAt: Date.now(),
        currentStageId: stageDef.id,
      });
      const finalized = this.ctx.orchestrator.completeWorkflowRun(runId, {
        status: "failed",
        errorText: `Stage "${stageDef.name}" failed to launch: ${errMsg}`,
      });
      this.broadcastRunUpdated("failed", finalized);
      return finalized;
    }

    this.broadcastRunUpdated("stage_started", updated);
    return this.ctx.orchestrator.getWorkflowRun(runId) ?? updated;
  }

  private async launchReadyStages(runId: string): Promise<WorkflowRun> {
    if (this.advancingRuns.has(runId)) {
      return this.ctx.orchestrator.getWorkflowRun(runId)!;
    }
    this.advancingRuns.add(runId);
    try {
      const loaded = this.ctx.orchestrator.getWorkflowRunWithSnapshot(runId);
      if (!loaded) {
        throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
      }
      const { run, recipe } = loaded;
      if (run.status === "cancelled" || run.status === "failed" || run.status === "completed") {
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
        let latest = run;
        for (const stageDef of readyStageDefs) {
          latest = await this.launchStage(runId, stageDef);
          if (latest.status === "failed" || latest.status === "cancelled") {
            return latest;
          }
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
        return completed;
      }

      return refreshed;
    } finally {
      this.advancingRuns.delete(runId);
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
        tags: [...new Set(["recipe", validatedRecipe.slug, ...(validatedRecipe.tags ?? [])])].slice(
          0,
          10,
        ),
      });
      workstreamId = createdWs.id;
      this.ctx.broadcastWorkstreamUpdate(createdWs.id, "created");
    }

    const run = this.ctx.orchestrator.createWorkflowRun({
      recipe: validatedRecipe,
      workstreamId,
      origin: params.origin ?? "manual",
      triggerHookId: params.triggerHookId ?? null,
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
    return cancelled;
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

    // 2. React to stage session completion / error / cancellation
    if (evt.kind !== "assistant_final" && evt.kind !== "error" && evt.kind !== "cancelled") {
      return;
    }

    const match = this.ctx.orchestrator.findWorkflowRunBySessionId(evt.sessionId);
    if (!match) return;
    const { run, stage, recipe } = match;
    if (run.status === "cancelled" || run.status === "completed" || run.status === "failed") {
      return;
    }
    if (stage.status !== "running") return;

    const stageDef = recipe.stages.find((s) => s.id === stage.stageId);
    if (!stageDef) return;

    if (evt.kind === "assistant_final") {
      const rawText = extractTextFromEventPayload(evt.payload);
      const summaryText = redactSecrets(rawText).slice(0, MAX_SUMMARY_CHARS) || "Stage completed.";
      const now = Date.now();

      if (stageDef.approvalGate) {
        let decisionId: string | null = null;
        try {
          const decision = this.ctx.orchestrator.createDecisionRequest({
            sessionId: evt.sessionId,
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
              summaryText.slice(0, 6_000),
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

        const waitingRun = this.ctx.orchestrator.updateWorkflowStageRun(run.id, stage.stageId, {
          status: "waiting_gate",
          summaryText,
          decisionId,
          finishedAt: now,
          runStatus: "waiting_gate",
          currentStageId: stage.stageId,
          now,
        });
        this.broadcastRunUpdated("waiting_gate", waitingRun);
        return;
      }

      const completedStageRun = this.ctx.orchestrator.updateWorkflowStageRun(
        run.id,
        stage.stageId,
        {
          status: "completed",
          summaryText,
          finishedAt: now,
          now,
        },
      );
      this.broadcastRunUpdated("stage_completed", completedStageRun);
      void this.launchReadyStages(run.id).catch(() => {});
      return;
    }

    if (evt.kind === "error") {
      const errText =
        redactSecrets(extractTextFromEventPayload(evt.payload)) || "Stage execution failed";
      if (stage.retryCount < stage.maxRetries) {
        const nextRetry = stage.retryCount + 1;
        this.ctx.orchestrator.updateWorkflowStageRun(run.id, stage.stageId, {
          retryCount: nextRetry,
          errorText: `Retry ${nextRetry}/${stage.maxRetries}: ${errText}`,
        });
        void this.launchStage(run.id, stageDef).catch(() => {});
        return;
      }
      const now = Date.now();
      this.ctx.orchestrator.updateWorkflowStageRun(run.id, stage.stageId, {
        status: "failed",
        errorText: errText,
        finishedAt: now,
        currentStageId: stage.stageId,
        now,
      });
      const failed = this.ctx.orchestrator.completeWorkflowRun(run.id, {
        status: "failed",
        errorText: `Stage "${stageDef.name}" failed: ${errText}`,
        finishedAt: now,
      });
      this.broadcastRunUpdated("failed", failed);
      return;
    }

    if (evt.kind === "cancelled") {
      const cancelled = this.ctx.orchestrator.cancelWorkflowRun(run.id, {
        reason: `Stage "${stageDef.name}" session was cancelled`,
      });
      this.broadcastRunUpdated("cancelled", cancelled);
    }
  }
}
