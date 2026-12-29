import { randomUUID } from "node:crypto";
import {
  RecipeStageKindSchema,
  WorkflowRecipeSchema,
  WorkflowRunOriginSchema,
  WorkflowRunStatusSchema,
  WorkflowStageRunStatusSchema,
  type RecipeStageKind,
  type WorkflowRecipe,
  type WorkflowRecipeInput,
  type WorkflowRun,
  type WorkflowRunOrigin,
  type WorkflowRunStatus,
  type WorkflowStageRun,
  type WorkflowStageRunStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError } from "./types.js";

export interface CreateWorkflowRunParams {
  id?: string;
  recipe: WorkflowRecipeInput;
  workstreamId: string;
  origin?: WorkflowRunOrigin;
  triggerHookId?: string | null;
  sharedWorktreeId?: string | null;
  sharedWorktreePath?: string | null;
  parentSessionId?: string | null;
  wakeParentOnComplete?: boolean;
  inputs?: Record<string, unknown>;
  createdAt?: number;
}

export interface ListWorkflowRunsFilter {
  recipeSlug?: string;
  workstreamId?: string;
  status?: WorkflowRunStatus | "all";
  limit?: number;
}

export interface UpdateWorkflowStageRunPatch {
  status?: WorkflowStageRunStatus;
  sessionId?: string | null;
  botId?: string | null;
  decisionId?: string | null;
  retryCount?: number;
  iterationCount?: number;
  outputs?: Record<string, unknown> | null;
  summaryText?: string | null;
  errorText?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  runStatus?: WorkflowRunStatus;
  currentStageId?: string | null;
  runErrorText?: string | null;
  now?: number;
}

export interface ResetStagesForLoopBackResult {
  run: WorkflowRun;
  resetStageIds: string[];
  iterationCount: number;
}

export interface WorkflowRunWithSnapshot {
  run: WorkflowRun;
  recipe: WorkflowRecipe;
}

export interface WorkflowRunStageMatch {
  run: WorkflowRun;
  stage: WorkflowStageRun;
  recipe: WorkflowRecipe;
}

export interface HookCooldownAcquireResult {
  allowed: boolean;
  lastTriggeredAt: number | null;
  remainingMs: number;
}

interface RawWorkflowRunRow {
  id: string;
  recipe_slug: string;
  recipe_name: string;
  recipe_snapshot_json: string;
  workstream_id: string;
  status: WorkflowRunStatus;
  origin: WorkflowRunOrigin;
  trigger_hook_id: string | null;
  shared_worktree_id: string | null;
  shared_worktree_path: string | null;
  parent_session_id: string | null;
  wake_parent_on_complete: number;
  inputs_json: string;
  current_stage_id: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  error_text: string | null;
}

interface RawWorkflowStageRunRow {
  run_id: string;
  stage_id: string;
  stage_name: string;
  stage_index: number;
  kind: string | null;
  status: WorkflowStageRunStatus;
  session_id: string | null;
  bot_id: string | null;
  decision_id: string | null;
  approval_gate: number;
  depends_on_json: string;
  retry_count: number;
  max_retries: number;
  iteration_count: number;
  outputs_json: string | null;
  summary_text: string | null;
  error_text: string | null;
  started_at: number | null;
  finished_at: number | null;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

function parseNullableJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return null;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}

function parseStageKind(raw: string | null | undefined): RecipeStageKind {
  const parsed = RecipeStageKindSchema.safeParse(raw);
  return parsed.success ? parsed.data : "bot";
}

function mapStageRow(row: RawWorkflowStageRunRow): WorkflowStageRun {
  return {
    stageId: row.stage_id,
    stageName: row.stage_name,
    stageIndex: Number(row.stage_index),
    kind: parseStageKind(row.kind),
    status: row.status,
    sessionId: row.session_id ?? null,
    botId: row.bot_id ?? null,
    decisionId: row.decision_id ?? null,
    approvalGate: Number(row.approval_gate) === 1,
    dependsOn: parseStringArray(row.depends_on_json),
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 0),
    iterationCount: Number(row.iteration_count ?? 0),
    outputs: parseNullableJsonObject(row.outputs_json),
    summaryText: row.summary_text ?? null,
    errorText: row.error_text ?? null,
    startedAt: row.started_at !== null && row.started_at !== undefined ? Number(row.started_at) : null,
    finishedAt:
      row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : null,
  };
}

function mapRunRow(row: RawWorkflowRunRow, stages: WorkflowStageRun[]): WorkflowRun {
  return {
    id: row.id,
    recipeSlug: row.recipe_slug,
    recipeName: row.recipe_name,
    workstreamId: row.workstream_id,
    status: row.status,
    origin: row.origin,
    triggerHookId: row.trigger_hook_id ?? null,
    sharedWorktreeId: row.shared_worktree_id ?? null,
    sharedWorktreePath: row.shared_worktree_path ?? null,
    parentSessionId: row.parent_session_id ?? null,
    wakeParentOnComplete: Number(row.wake_parent_on_complete ?? 0) === 1,
    inputs: parseJsonObject(row.inputs_json),
    currentStageId: row.current_stage_id ?? null,
    stages,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt:
      row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : null,
    errorText: row.error_text ?? null,
  };
}

function parseSnapshot(raw: string): WorkflowRecipe {
  return WorkflowRecipeSchema.parse(JSON.parse(raw));
}

const WORKFLOW_RUN_SELECT_COLS = `id, recipe_slug, recipe_name, recipe_snapshot_json, workstream_id,
  status, origin, trigger_hook_id, shared_worktree_id, shared_worktree_path,
  parent_session_id, wake_parent_on_complete, inputs_json, current_stage_id,
  created_at, updated_at, finished_at, error_text`;

const WORKFLOW_STAGE_SELECT_COLS = `run_id, stage_id, stage_name, stage_index, kind, status, session_id, bot_id,
  decision_id, approval_gate, depends_on_json, retry_count, max_retries,
  iteration_count, outputs_json, summary_text, error_text, started_at, finished_at`;

/**
 * Persistence & state transition store for SQLite v38/v39 `workflow_runs`, `workflow_stage_runs`,
 * and `workflow_hook_cooldowns`. Zero OS/IM platform conditionals (Rule 3).
 */
export class WorkflowRunService {
  constructor(private readonly ctx: OrchestratorContext) {}

  private redactText(text: string | null | undefined): string | null {
    if (!text) return null;
    return this.ctx.options.redactSecrets ? this.ctx.options.redactSecrets(text) : text;
  }

  private redactUnknown(value: unknown): unknown {
    if (typeof value === "string") {
      return this.ctx.options.redactSecrets ? this.ctx.options.redactSecrets(value) : value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactUnknown(item));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redactUnknown(v);
      }
      return out;
    }
    return value;
  }

  private serializeOutputs(outputs: Record<string, unknown> | null | undefined): string | null {
    if (!outputs) return null;
    const sanitized = this.redactUnknown(outputs);
    return JSON.stringify(sanitized);
  }

  private getStageRows(runId: string): WorkflowStageRun[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT ${WORKFLOW_STAGE_SELECT_COLS}
         FROM workflow_stage_runs
         WHERE run_id = ?
         ORDER BY stage_index ASC`,
      )
      .all(runId) as unknown as RawWorkflowStageRunRow[];
    return rows.map(mapStageRow);
  }

  public createWorkflowRun(params: CreateWorkflowRunParams): WorkflowRun {
    const validatedRecipe = WorkflowRecipeSchema.parse(params.recipe);
    const id = params.id?.trim() || `wfrun_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
    const workstreamId = params.workstreamId.trim();
    if (!workstreamId) {
      throw new GuardrailError("INVALID_WORKFLOW_RUN", "workstreamId is required");
    }
    const origin = WorkflowRunOriginSchema.parse(params.origin ?? "manual");
    const triggerHookId = params.triggerHookId?.trim() || null;
    const sharedWorktreeId = params.sharedWorktreeId?.trim() || null;
    const sharedWorktreePath = params.sharedWorktreePath?.trim() || null;
    const parentSessionId = params.parentSessionId?.trim() || null;
    const wakeParentOnComplete = params.wakeParentOnComplete === true ? 1 : 0;
    const now = params.createdAt ?? Date.now();
    const inputsJson = JSON.stringify(params.inputs ?? {});
    const snapshotJson = JSON.stringify(validatedRecipe);
    const firstStageId = validatedRecipe.stages[0]?.id ?? null;

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO workflow_runs (
             id, recipe_slug, recipe_name, recipe_snapshot_json, workstream_id,
             status, origin, trigger_hook_id, shared_worktree_id, shared_worktree_path,
             parent_session_id, wake_parent_on_complete, inputs_json, current_stage_id,
             created_at, updated_at, finished_at, error_text
           ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          id,
          validatedRecipe.slug,
          validatedRecipe.name,
          snapshotJson,
          workstreamId,
          origin,
          triggerHookId,
          sharedWorktreeId,
          sharedWorktreePath,
          parentSessionId,
          wakeParentOnComplete,
          inputsJson,
          firstStageId,
          now,
          now,
        );

      const insStage = this.ctx.coreDb.db.prepare(
        `INSERT INTO workflow_stage_runs (
           run_id, stage_id, stage_name, stage_index, kind, status, session_id, bot_id,
           decision_id, approval_gate, depends_on_json, retry_count, max_retries,
           iteration_count, outputs_json, summary_text, error_text, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?, 0, ?, 0, NULL, NULL, NULL, NULL, NULL)`,
      );

      for (let idx = 0; idx < validatedRecipe.stages.length; idx += 1) {
        const st = validatedRecipe.stages[idx]!;
        insStage.run(
          id,
          st.id,
          st.name,
          idx,
          st.kind,
          st.approvalGate ? 1 : 0,
          JSON.stringify(st.dependsOn ?? []),
          st.maxRetries ?? 0,
        );
      }
    });

    const created = this.getWorkflowRun(id);
    if (!created) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Failed to load created workflow run ${id}`);
    }
    return created;
  }

  public getWorkflowRun(runId: string): WorkflowRun | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT ${WORKFLOW_RUN_SELECT_COLS}
         FROM workflow_runs
         WHERE id = ?`,
      )
      .get(runId) as RawWorkflowRunRow | undefined;
    if (!row) return null;
    return mapRunRow(row, this.getStageRows(row.id));
  }

  public getWorkflowRunWithSnapshot(runId: string): WorkflowRunWithSnapshot | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT ${WORKFLOW_RUN_SELECT_COLS}
         FROM workflow_runs
         WHERE id = ?`,
      )
      .get(runId) as RawWorkflowRunRow | undefined;
    if (!row) return null;
    return {
      run: mapRunRow(row, this.getStageRows(row.id)),
      recipe: parseSnapshot(row.recipe_snapshot_json),
    };
  }

  public listWorkflowRuns(filter: ListWorkflowRunsFilter = {}): WorkflowRun[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter.recipeSlug?.trim()) {
      clauses.push("recipe_slug = ?");
      args.push(filter.recipeSlug.trim());
    }
    if (filter.workstreamId?.trim()) {
      clauses.push("workstream_id = ?");
      args.push(filter.workstreamId.trim());
    }
    if (filter.status && filter.status !== "all") {
      clauses.push("status = ?");
      args.push(WorkflowRunStatusSchema.parse(filter.status));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT ${WORKFLOW_RUN_SELECT_COLS}
         FROM workflow_runs
         ${whereSql}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...args, limit) as unknown as RawWorkflowRunRow[];

    return rows.map((row) => mapRunRow(row, this.getStageRows(row.id)));
  }

  public findWorkflowRunBySessionId(sessionId: string): WorkflowRunStageMatch | null {
    const stageRow = this.ctx.coreDb.db
      .prepare(
        `SELECT run_id, stage_id
         FROM workflow_stage_runs
         WHERE session_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(sessionId) as { run_id: string; stage_id: string } | undefined;
    if (!stageRow) return null;
    const loaded = this.getWorkflowRunWithSnapshot(stageRow.run_id);
    if (!loaded) return null;
    const stage = loaded.run.stages.find((s) => s.stageId === stageRow.stage_id);
    if (!stage) return null;
    return { run: loaded.run, stage, recipe: loaded.recipe };
  }

  public findWorkflowRunByDecisionId(decisionId: string): WorkflowRunStageMatch | null {
    const stageRow = this.ctx.coreDb.db
      .prepare(
        `SELECT run_id, stage_id
         FROM workflow_stage_runs
         WHERE decision_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(decisionId) as { run_id: string; stage_id: string } | undefined;
    if (!stageRow) return null;
    const loaded = this.getWorkflowRunWithSnapshot(stageRow.run_id);
    if (!loaded) return null;
    const stage = loaded.run.stages.find((s) => s.stageId === stageRow.stage_id);
    if (!stage) return null;
    return { run: loaded.run, stage, recipe: loaded.recipe };
  }

  /**
   * Checks whether a session or workstream originates from an observer `run_recipe` hook
   * (`origin === "hook_recipe"`). Enforces the strict `maxDepth: 1` infinite-loop breaker.
   */
  public isHookRecipeOrigin(params: { sessionId?: string; workstreamId?: string }): boolean {
    if (params.sessionId?.trim()) {
      const sid = params.sessionId.trim();
      const direct = this.ctx.coreDb.db
        .prepare(
          `SELECT 1 AS found
           FROM workflow_stage_runs s
           JOIN workflow_runs r ON r.id = s.run_id
           WHERE s.session_id = ? AND r.origin = 'hook_recipe'
           LIMIT 1`,
        )
        .get(sid) as { found?: number } | undefined;
      if (direct?.found === 1) return true;

      const bySessionWs = this.ctx.coreDb.db
        .prepare(
          `SELECT 1 AS found
           FROM sessions sess
           JOIN workflow_runs r ON r.workstream_id = sess.workstream_id
           WHERE sess.id = ? AND r.origin = 'hook_recipe'
           LIMIT 1`,
        )
        .get(sid) as { found?: number } | undefined;
      if (bySessionWs?.found === 1) return true;
    }

    if (params.workstreamId?.trim()) {
      const wid = params.workstreamId.trim();
      const wsRow = this.ctx.coreDb.db
        .prepare(
          `SELECT 1 AS found
           FROM workflow_runs
           WHERE workstream_id = ? AND origin = 'hook_recipe'
           LIMIT 1`,
        )
        .get(wid) as { found?: number } | undefined;
      if (wsRow?.found === 1) return true;
    }

    return false;
  }

  public updateWorkflowStageRun(
    runId: string,
    stageId: string,
    patch: UpdateWorkflowStageRunPatch,
  ): WorkflowRun {
    const now = patch.now ?? Date.now();
    this.ctx.coreDb.transaction(() => {
      const existing = this.ctx.coreDb.db
        .prepare("SELECT status FROM workflow_stage_runs WHERE run_id = ? AND stage_id = ?")
        .get(runId, stageId) as { status: WorkflowStageRunStatus } | undefined;
      if (!existing) {
        throw new GuardrailError(
          "WORKFLOW_STAGE_NOT_FOUND",
          `Unknown stage "${stageId}" on workflow run "${runId}"`,
        );
      }

      const setClauses: string[] = [];
      const args: Array<string | number | null> = [];

      if (patch.status !== undefined) {
        setClauses.push("status = ?");
        args.push(WorkflowStageRunStatusSchema.parse(patch.status));
      }
      if (patch.sessionId !== undefined) {
        setClauses.push("session_id = ?");
        args.push(patch.sessionId);
      }
      if (patch.botId !== undefined) {
        setClauses.push("bot_id = ?");
        args.push(patch.botId);
      }
      if (patch.decisionId !== undefined) {
        setClauses.push("decision_id = ?");
        args.push(patch.decisionId);
      }
      if (patch.retryCount !== undefined) {
        setClauses.push("retry_count = ?");
        args.push(Math.max(0, Math.trunc(patch.retryCount)));
      }
      if (patch.iterationCount !== undefined) {
        setClauses.push("iteration_count = ?");
        args.push(Math.max(0, Math.trunc(patch.iterationCount)));
      }
      if (patch.outputs !== undefined) {
        setClauses.push("outputs_json = ?");
        args.push(this.serializeOutputs(patch.outputs));
      }
      if (patch.summaryText !== undefined) {
        setClauses.push("summary_text = ?");
        args.push(this.redactText(patch.summaryText));
      }
      if (patch.errorText !== undefined) {
        setClauses.push("error_text = ?");
        args.push(this.redactText(patch.errorText));
      }
      if (patch.startedAt !== undefined) {
        setClauses.push("started_at = ?");
        args.push(patch.startedAt);
      }
      if (patch.finishedAt !== undefined) {
        setClauses.push("finished_at = ?");
        args.push(patch.finishedAt);
      }

      if (setClauses.length > 0) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE workflow_stage_runs
             SET ${setClauses.join(", ")}
             WHERE run_id = ? AND stage_id = ?`,
          )
          .run(...args, runId, stageId);
      }

      const runClauses: string[] = ["updated_at = ?"];
      const runArgs: Array<string | number | null> = [now];
      if (patch.runStatus !== undefined) {
        runClauses.push("status = ?");
        runArgs.push(WorkflowRunStatusSchema.parse(patch.runStatus));
      }
      if (patch.currentStageId !== undefined) {
        runClauses.push("current_stage_id = ?");
        runArgs.push(patch.currentStageId);
      }
      if (patch.runErrorText !== undefined) {
        runClauses.push("error_text = ?");
        runArgs.push(this.redactText(patch.runErrorText));
      }
      this.ctx.coreDb.db
        .prepare(`UPDATE workflow_runs SET ${runClauses.join(", ")} WHERE id = ?`)
        .run(...runArgs, runId);
    });

    const updated = this.getWorkflowRun(runId);
    if (!updated) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    return updated;
  }

  /**
   * Atomically increments `iteration_count` on `currentStageId` (and `targetStageId` when distinct)
   * and resets `targetStageId` plus all intermediate/downstream stages reachable from `targetStageId`
   * back to `pending` inside a single SQLite transaction, leaving upstream stages untouched.
   */
  public resetStagesForLoopBack(
    runId: string,
    targetStageId: string,
    currentStageId: string,
    opts?: { now?: number },
  ): ResetStagesForLoopBackResult {
    const now = opts?.now ?? Date.now();
    let resetStageIds: string[] = [];
    let nextIterationCount = 0;

    this.ctx.coreDb.transaction(() => {
      const runRow = this.ctx.coreDb.db
        .prepare(`SELECT ${WORKFLOW_RUN_SELECT_COLS} FROM workflow_runs WHERE id = ?`)
        .get(runId) as RawWorkflowRunRow | undefined;
      if (!runRow) {
        throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
      }

      const stageRows = this.getStageRows(runId);
      const stageById = new Map(stageRows.map((s) => [s.stageId, s]));
      const targetStage = stageById.get(targetStageId);
      const currentStage = stageById.get(currentStageId);
      if (!targetStage) {
        throw new GuardrailError(
          "WORKFLOW_STAGE_NOT_FOUND",
          `Unknown loopBack target stage "${targetStageId}" on workflow run "${runId}"`,
        );
      }
      if (!currentStage) {
        throw new GuardrailError(
          "WORKFLOW_STAGE_NOT_FOUND",
          `Unknown loopBack source stage "${currentStageId}" on workflow run "${runId}"`,
        );
      }

      // Build forward adjacency (dep -> dependents) from stored stage dependsOn edges
      const dependentsById = new Map<string, string[]>();
      for (const st of stageRows) {
        for (const dep of st.dependsOn) {
          const list = dependentsById.get(dep) ?? [];
          list.push(st.stageId);
          dependentsById.set(dep, list);
        }
      }

      // BFS forward from targetStageId to collect target + all intermediate & downstream stages
      const toReset = new Set<string>([targetStageId]);
      const queue: string[] = [targetStageId];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const child of dependentsById.get(cur) ?? []) {
          if (!toReset.has(child)) {
            toReset.add(child);
            queue.push(child);
          }
        }
      }
      toReset.add(currentStageId);

      // Preserve canonical stageIndex order
      resetStageIds = stageRows
        .filter((s) => toReset.has(s.stageId))
        .map((s) => s.stageId);

      nextIterationCount = currentStage.iterationCount + 1;

      const resetStmt = this.ctx.coreDb.db.prepare(
        `UPDATE workflow_stage_runs
         SET status = 'pending',
             session_id = NULL,
             decision_id = NULL,
             retry_count = 0,
             outputs_json = NULL,
             summary_text = NULL,
             error_text = NULL,
             started_at = NULL,
             finished_at = NULL
         WHERE run_id = ? AND stage_id = ?`,
      );

      for (const sid of resetStageIds) {
        resetStmt.run(runId, sid);
      }

      // Increment iteration_count on currentStageId (and targetStageId when distinct)
      this.ctx.coreDb.db
        .prepare(
          `UPDATE workflow_stage_runs
           SET iteration_count = ?
           WHERE run_id = ? AND stage_id = ?`,
        )
        .run(nextIterationCount, runId, currentStageId);

      if (targetStageId !== currentStageId) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE workflow_stage_runs
             SET iteration_count = iteration_count + 1
             WHERE run_id = ? AND stage_id = ?`,
          )
          .run(runId, targetStageId);
      }

      this.ctx.coreDb.db
        .prepare(
          `UPDATE workflow_runs
           SET status = 'running',
               current_stage_id = ?,
               error_text = NULL,
               finished_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(targetStageId, now, runId);
    });

    const run = this.getWorkflowRun(runId);
    if (!run) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    return { run, resetStageIds, iterationCount: nextIterationCount };
  }

  public completeWorkflowRun(
    runId: string,
    opts?: { status?: "completed" | "failed"; errorText?: string | null; finishedAt?: number },
  ): WorkflowRun {
    const status = opts?.status ?? "completed";
    const finishedAt = opts?.finishedAt ?? Date.now();
    const errorText = opts?.errorText !== undefined ? this.redactText(opts.errorText) : null;

    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE workflow_runs
         SET status = ?, error_text = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(status, errorText, finishedAt, finishedAt, runId);
    if (Number(info.changes ?? 0) === 0) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }

    const updated = this.getWorkflowRun(runId);
    if (!updated) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    return updated;
  }

  public cancelWorkflowRun(
    runId: string,
    opts?: { reason?: string; finishedAt?: number },
  ): WorkflowRun {
    const finishedAt = opts?.finishedAt ?? Date.now();
    const reason = this.redactText(opts?.reason?.trim() || "Cancelled by owner");

    this.ctx.coreDb.transaction(() => {
      const existing = this.ctx.coreDb.db
        .prepare("SELECT status FROM workflow_runs WHERE id = ?")
        .get(runId) as { status: WorkflowRunStatus } | undefined;
      if (!existing) {
        throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
      }

      this.ctx.coreDb.db
        .prepare(
          `UPDATE workflow_stage_runs
           SET status = 'cancelled',
               finished_at = COALESCE(finished_at, ?),
               error_text = COALESCE(error_text, ?)
           WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_gate')`,
        )
        .run(finishedAt, reason, runId);

      this.ctx.coreDb.db
        .prepare(
          `UPDATE workflow_runs
           SET status = 'cancelled', error_text = ?, updated_at = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(reason, finishedAt, finishedAt, runId);
    });

    const updated = this.getWorkflowRun(runId);
    if (!updated) {
      throw new GuardrailError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run: ${runId}`);
    }
    return updated;
  }

  /**
   * Atomically checks and updates per-hook cooldown in SQLite `workflow_hook_cooldowns`.
   */
  public tryAcquireHookCooldown(
    hookId: string,
    cooldownMs: number,
    now = Date.now(),
  ): HookCooldownAcquireResult {
    const cleanHookId = hookId.trim();
    const safeCooldownMs = Math.max(0, Math.trunc(cooldownMs));
    return this.ctx.coreDb.transaction(() => {
      const row = this.ctx.coreDb.db
        .prepare("SELECT last_triggered_at FROM workflow_hook_cooldowns WHERE hook_id = ?")
        .get(cleanHookId) as { last_triggered_at: number } | undefined;
      const lastTriggeredAt = row ? Number(row.last_triggered_at) : null;
      if (lastTriggeredAt !== null) {
        const elapsed = now - lastTriggeredAt;
        if (elapsed < safeCooldownMs) {
          return {
            allowed: false,
            lastTriggeredAt,
            remainingMs: Math.max(1, safeCooldownMs - elapsed),
          };
        }
      }
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO workflow_hook_cooldowns (hook_id, last_triggered_at)
           VALUES (?, ?)
           ON CONFLICT(hook_id) DO UPDATE SET last_triggered_at = excluded.last_triggered_at`,
        )
        .run(cleanHookId, now);
      return {
        allowed: true,
        lastTriggeredAt,
        remainingMs: 0,
      };
    });
  }
}
