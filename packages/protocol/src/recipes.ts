import { z } from "zod";
import { EffortLevelSchema } from "./common.js";
import { SessionRaceIsolationModeSchema, SessionRaceTargetSchema } from "./session-race.js";

export const RECIPE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const RECIPE_STAGE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const RECIPE_INPUT_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

export const RecipeInputFieldTypeSchema = z.enum(["string", "number", "boolean", "select"]);
export type RecipeInputFieldType = z.infer<typeof RecipeInputFieldTypeSchema>;

export const RecipeInputFieldSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(64)
      .regex(
        RECIPE_INPUT_KEY_REGEX,
        "Input key must start with a letter or underscore and contain only letters, digits, _, or -",
      ),
    label: z.string().min(1).max(160),
    type: RecipeInputFieldTypeSchema,
    required: z.boolean().optional(),
    defaultValue: z.string().max(4_000).optional(),
    options: z.array(z.string().min(1).max(200)).max(64).optional(),
    description: z.string().max(500).optional(),
  })
  .superRefine((field, ctx) => {
    if (field.type === "select" && (!field.options || field.options.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: `Select input "${field.key}" requires at least one option`,
      });
    }
    if (
      field.type === "select" &&
      field.defaultValue !== undefined &&
      field.options &&
      !field.options.includes(field.defaultValue)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["defaultValue"],
        message: `Default value "${field.defaultValue}" for select input "${field.key}" must be one of its options`,
      });
    }
  });
export type RecipeInputField = z.infer<typeof RecipeInputFieldSchema>;

export const RecipeStageContextModeSchema = z.enum(["standard", "minimal"]);
export type RecipeStageContextMode = z.infer<typeof RecipeStageContextModeSchema>;

export const RecipeStageKindSchema = z.enum([
  "bot",
  "shell",
  "cua_flow",
  "federation",
  "race",
]);
export type RecipeStageKind = z.infer<typeof RecipeStageKindSchema>;

export const RecipeStageWorktreePolicySchema = z.enum([
  "inherit_run",
  "new_worktree",
  "readonly_main",
]);
export type RecipeStageWorktreePolicy = z.infer<typeof RecipeStageWorktreePolicySchema>;

export const RecipeStageFlowRefSchema = z.object({
  domain: z.enum(["browser", "desktop", "mobile"]),
  slug: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type RecipeStageFlowRef = z.infer<typeof RecipeStageFlowRefSchema>;

export const RecipeStageFederationSpecSchema = z.object({
  peerId: z.string().min(1).max(128),
  targetBot: z.string().min(1).max(128).optional(),
  titleTemplate: z.string().min(1).max(200).optional(),
  branchTemplate: z.string().min(1).max(128).optional(),
});
export type RecipeStageFederationSpec = z.infer<typeof RecipeStageFederationSpecSchema>;

export const RecipeStageRaceSpecSchema = z.object({
  targets: z.array(SessionRaceTargetSchema).min(2).max(6),
  isolationMode: SessionRaceIsolationModeSchema.optional(),
  blindMode: z.boolean().optional(),
  baseRef: z.string().min(1).max(120).optional(),
});
export type RecipeStageRaceSpec = z.infer<typeof RecipeStageRaceSpecSchema>;

export const RECIPE_LOOPBACK_MAX_ITERATIONS = 3;

export const RecipeStageLoopBackSchema = z.object({
  targetStageId: z.string().min(1).max(64),
  whenField: z.string().min(1).max(64),
  equals: z.union([z.string(), z.boolean(), z.number()]),
  maxIterations: z.number().int().min(1).max(RECIPE_LOOPBACK_MAX_ITERATIONS).default(2),
});
export type RecipeStageLoopBack = z.infer<typeof RecipeStageLoopBackSchema>;

export const RecipeStageSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(
        RECIPE_STAGE_ID_REGEX,
        "Stage id must start with alphanumeric and contain only letters, digits, _, or -",
      ),
    name: z.string().min(1).max(160),
    kind: RecipeStageKindSchema.default("bot"),
    botId: z.string().min(1).max(128).optional(),
    botSlug: z.string().min(1).max(128).optional(),
    promptTemplate: z.string().min(1).max(64_000).optional(),
    contextMode: RecipeStageContextModeSchema.optional(),
    approvalGate: z.boolean().optional(),
    approvalPrompt: z.string().max(1_000).optional(),
    dependsOn: z.array(z.string().min(1).max(64)).max(12).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
    // Workflow Engine v2 polymorphic stage fields
    nodeId: z.string().min(1).max(128).optional(),
    command: z.string().min(1).max(32_000).optional(),
    cwd: z.string().min(1).max(2_000).optional(),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    flowRef: RecipeStageFlowRefSchema.optional(),
    federationSpec: RecipeStageFederationSpecSchema.optional(),
    raceSpec: RecipeStageRaceSpecSchema.optional(),
    provider: z.string().min(1).max(128).optional(),
    model: z.string().min(1).max(160).optional(),
    effort: EffortLevelSchema.optional(),
    worktreePolicy: RecipeStageWorktreePolicySchema.optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    loopBack: RecipeStageLoopBackSchema.optional(),
  })
  .superRefine((stage, ctx) => {
    if (stage.kind === "bot" && (!stage.promptTemplate || !stage.promptTemplate.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["promptTemplate"],
        message: `Bot stage "${stage.id}" requires a non-empty promptTemplate`,
      });
    }
    if (stage.kind === "shell" && (!stage.command || !stage.command.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["command"],
        message: `Shell stage "${stage.id}" requires a non-empty command`,
      });
    }
    if (stage.kind === "cua_flow" && !stage.flowRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["flowRef"],
        message: `CUA flow stage "${stage.id}" requires a flowRef`,
      });
    }
    if (stage.kind === "federation" && !stage.federationSpec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["federationSpec"],
        message: `Federation stage "${stage.id}" requires a federationSpec`,
      });
    }
    if (stage.kind === "race" && !stage.raceSpec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["raceSpec"],
        message: `Race stage "${stage.id}" requires a raceSpec`,
      });
    }
  });
export type RecipeStage = z.infer<typeof RecipeStageSchema>;
export type RecipeStageInput = z.input<typeof RecipeStageSchema>;

export interface RecipeDagValidationIssue {
  path: Array<string | number>;
  message: string;
}

/**
 * Validates that a list of recipe stages forms a valid Directed Acyclic Graph (DAG):
 * - Unique stage IDs
 * - Every `dependsOn` target exists and is not a self-dependency
 * - No dependency cycles (3-color DFS)
 * - Every `loopBack.targetStageId` exists, is not self, is a strict ancestor in `dependsOn`
 *   transitive closure (never downstream or unrelated), and satisfies `maxIterations <= 3`.
 */
export function validateRecipeStagesDag(
  stages: readonly Pick<RecipeStage, "id" | "dependsOn" | "loopBack">[],
): RecipeDagValidationIssue[] {
  const issues: RecipeDagValidationIssue[] = [];
  const indexById = new Map<string, number>();

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]!;
    if (indexById.has(stage.id)) {
      issues.push({
        path: ["stages", i, "id"],
        message: `Duplicate stage id "${stage.id}"`,
      });
    } else {
      indexById.set(stage.id, i);
    }
  }

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]!;
    const seenDeps = new Set<string>();
    for (let j = 0; j < (stage.dependsOn?.length ?? 0); j += 1) {
      const dep = stage.dependsOn![j]!;
      if (dep === stage.id) {
        issues.push({
          path: ["stages", i, "dependsOn", j],
          message: `Stage "${stage.id}" cannot depend on itself (cycle detected)`,
        });
        continue;
      }
      if (!indexById.has(dep)) {
        issues.push({
          path: ["stages", i, "dependsOn", j],
          message: `Stage "${stage.id}" depends on unknown stage "${dep}"`,
        });
        continue;
      }
      if (seenDeps.has(dep)) {
        issues.push({
          path: ["stages", i, "dependsOn", j],
          message: `Stage "${stage.id}" has duplicate dependency "${dep}"`,
        });
      }
      seenDeps.add(dep);
    }
  }

  if (issues.length > 0) {
    return issues;
  }

  // 3-color DFS cycle detection: 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const depsById = new Map<string, string[]>();
  for (const stage of stages) {
    color.set(stage.id, 0);
    depsById.set(stage.id, [...(stage.dependsOn ?? [])]);
  }

  const stack: string[] = [];
  let cycleFound = false;

  const visit = (id: string): void => {
    if (cycleFound) return;
    color.set(id, 1);
    stack.push(id);
    for (const dep of depsById.get(id) ?? []) {
      const state = color.get(dep) ?? 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(dep);
        const cyclePath = [...stack.slice(cycleStart), dep].join(" -> ");
        issues.push({
          path: ["stages"],
          message: `Workflow recipe stages contain a dependency cycle: ${cyclePath}`,
        });
        cycleFound = true;
        return;
      }
      if (state === 0) {
        visit(dep);
        if (cycleFound) return;
      }
    }
    stack.pop();
    color.set(id, 2);
  };

  for (const stage of stages) {
    if ((color.get(stage.id) ?? 0) === 0) {
      visit(stage.id);
      if (cycleFound) break;
    }
  }

  if (issues.length > 0) {
    return issues;
  }

  // Validate bounded loopBack targets: MUST be a strict ancestor in dependsOn transitive closure
  const getAncestors = (stageId: string): Set<string> => {
    const ancestors = new Set<string>();
    const queue = [...(depsById.get(stageId) ?? [])];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (ancestors.has(cur)) continue;
      ancestors.add(cur);
      for (const nextDep of depsById.get(cur) ?? []) {
        if (!ancestors.has(nextDep)) {
          queue.push(nextDep);
        }
      }
    }
    return ancestors;
  };

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]!;
    const lb = stage.loopBack;
    if (!lb) continue;

    if (lb.maxIterations > RECIPE_LOOPBACK_MAX_ITERATIONS || lb.maxIterations < 1) {
      issues.push({
        path: ["stages", i, "loopBack", "maxIterations"],
        message: `Stage "${stage.id}" loopBack maxIterations must be between 1 and ${RECIPE_LOOPBACK_MAX_ITERATIONS}`,
      });
    }

    if (lb.targetStageId === stage.id) {
      issues.push({
        path: ["stages", i, "loopBack", "targetStageId"],
        message: `Stage "${stage.id}" loopBack cannot target itself (cycle detected)`,
      });
      continue;
    }

    if (!indexById.has(lb.targetStageId)) {
      issues.push({
        path: ["stages", i, "loopBack", "targetStageId"],
        message: `Stage "${stage.id}" loopBack targets unknown stage "${lb.targetStageId}"`,
      });
      continue;
    }

    const ancestors = getAncestors(stage.id);
    if (!ancestors.has(lb.targetStageId)) {
      issues.push({
        path: ["stages", i, "loopBack", "targetStageId"],
        message: `Stage "${stage.id}" loopBack target "${lb.targetStageId}" must be a strict ancestor in dependsOn (never downstream or unrelated)`,
      });
    }
  }

  return issues;
}

export const WorkflowRecipeSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(63)
      .regex(
        RECIPE_SLUG_REGEX,
        "Recipe slug must be lowercase alphanumeric with hyphens (1-63 chars, starting with [a-z0-9])",
      ),
    name: z.string().min(1).max(160),
    description: z.string().max(1_000).default(""),
    version: z.number().int().min(1).optional(),
    inputs: z.array(RecipeInputFieldSchema).max(32).default([]),
    stages: z.array(RecipeStageSchema).min(1).max(12),
    tags: z.array(z.string().min(1).max(64)).max(16).optional(),
  })
  .superRefine((recipe, ctx) => {
    const seenInputKeys = new Set<string>();
    for (let i = 0; i < recipe.inputs.length; i += 1) {
      const key = recipe.inputs[i]!.key;
      if (seenInputKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", i, "key"],
          message: `Duplicate recipe input key "${key}"`,
        });
      }
      seenInputKeys.add(key);
    }

    for (const issue of validateRecipeStagesDag(recipe.stages)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issue.path,
        message: issue.message,
      });
    }
  });
export type WorkflowRecipe = z.infer<typeof WorkflowRecipeSchema>;
export type WorkflowRecipeInput = z.input<typeof WorkflowRecipeSchema>;

export const WorkflowRecipeRecordSchema = WorkflowRecipeSchema.and(
  z.object({
    builtin: z.boolean().optional(),
    overridesBuiltin: z.boolean().optional(),
    path: z.string().optional(),
  }),
);
export type WorkflowRecipeRecord = Omit<WorkflowRecipe, "stages"> & {
  stages: Array<Omit<RecipeStage, "kind"> & { kind?: RecipeStageKind }>;
  builtin?: boolean;
  overridesBuiltin?: boolean;
  path?: string;
};

export const WorkflowRunStatusSchema = z.enum([
  "running",
  "waiting_gate",
  "completed",
  "failed",
  "cancelled",
]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

export const WorkflowStageRunStatusSchema = z.enum([
  "pending",
  "running",
  "waiting_gate",
  "completed",
  "failed",
  "cancelled",
]);
export type WorkflowStageRunStatus = z.infer<typeof WorkflowStageRunStatusSchema>;

export const WorkflowRunOriginSchema = z.enum(["manual", "hook_recipe", "cli"]);
export type WorkflowRunOrigin = z.infer<typeof WorkflowRunOriginSchema>;

export const WorkflowStageRunSchema = z.object({
  stageId: z.string().min(1),
  stageName: z.string().min(1),
  stageIndex: z.number().int().nonnegative(),
  kind: RecipeStageKindSchema.default("bot"),
  status: WorkflowStageRunStatusSchema,
  sessionId: z.string().nullable(),
  botId: z.string().nullable(),
  decisionId: z.string().nullable(),
  approvalGate: z.boolean(),
  dependsOn: z.array(z.string()),
  retryCount: z.number().int().nonnegative(),
  maxRetries: z.number().int().nonnegative(),
  iterationCount: z.number().int().nonnegative().default(0),
  outputs: z.record(z.string(), z.unknown()).nullable().default(null),
  summaryText: z.string().nullable(),
  errorText: z.string().nullable(),
  startedAt: z.number().int().positive().nullable(),
  finishedAt: z.number().int().positive().nullable(),
});
export type WorkflowStageRun = z.infer<typeof WorkflowStageRunSchema>;

export const WorkflowRunSchema = z.object({
  id: z.string().min(1),
  recipeSlug: z.string().min(1),
  recipeName: z.string().min(1),
  workstreamId: z.string().min(1),
  status: WorkflowRunStatusSchema,
  origin: WorkflowRunOriginSchema,
  triggerHookId: z.string().nullable().optional(),
  sharedWorktreeId: z.string().nullable().optional(),
  sharedWorktreePath: z.string().nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
  wakeParentOnComplete: z.boolean().optional(),
  inputs: z.record(z.string(), z.unknown()),
  currentStageId: z.string().nullable(),
  stages: z.array(WorkflowStageRunSchema),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  finishedAt: z.number().int().positive().nullable(),
  errorText: z.string().nullable(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

export const WorkflowRecipeRunRequestSchema = z.object({
  inputs: z.record(z.string(), z.unknown()).optional(),
  workstreamId: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(200).optional(),
  origin: WorkflowRunOriginSchema.optional(),
  sharedWorktreeId: z.string().min(1).max(128).optional(),
  sharedWorktreePath: z.string().min(1).max(2_000).optional(),
  parentSessionId: z.string().min(1).max(128).optional(),
  wakeParentOnComplete: z.boolean().optional(),
});
export type WorkflowRecipeRunRequest = z.infer<typeof WorkflowRecipeRunRequestSchema>;

export const WorkflowRecipeApproveGateRequestSchema = z.object({
  stageId: z.string().min(1).max(64).optional(),
  note: z.string().max(1_000).optional(),
});
export type WorkflowRecipeApproveGateRequest = z.infer<
  typeof WorkflowRecipeApproveGateRequestSchema
>;

export const WorkflowRecipeCancelRequestSchema = z.object({
  reason: z.string().max(1_000).optional(),
});
export type WorkflowRecipeCancelRequest = z.infer<typeof WorkflowRecipeCancelRequestSchema>;
