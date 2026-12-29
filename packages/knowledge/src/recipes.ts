import {
  RECIPE_SLUG_REGEX,
  WorkflowRecipeSchema,
  type WorkflowRecipe,
  type WorkflowRecipeInput,
  type WorkflowRecipeRecord,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

export function assertValidRecipeSlug(slug: string): string {
  const clean = slug.trim();
  if (!RECIPE_SLUG_REGEX.test(clean)) {
    throw new KnowledgeGuardError(
      "INVALID_RECIPE_SLUG",
      `Invalid recipe slug "${slug}": must match ${RECIPE_SLUG_REGEX.source}`,
    );
  }
  return clean;
}

export interface ParseWorkflowRecipeOptions {
  fallbackSlug?: string;
  builtin?: boolean;
  overridesBuiltin?: boolean;
  path?: string;
}

/**
 * Parses a JSON-serialized workflow recipe and validates both schema fields and DAG acyclicity.
 */
export function parseWorkflowRecipeJson(
  raw: string,
  opts: ParseWorkflowRecipeOptions = {},
): WorkflowRecipeRecord {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_RECIPE_DEFINITION",
      `Failed to parse workflow recipe JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new KnowledgeGuardError(
      "INVALID_RECIPE_DEFINITION",
      "Workflow recipe JSON must be an object",
    );
  }
  const candidate = { ...(obj as Record<string, unknown>) };
  if (candidate.slug === undefined && opts.fallbackSlug) {
    candidate.slug = opts.fallbackSlug;
  }
  const parsed = WorkflowRecipeSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_RECIPE_DEFINITION",
      parsed.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`).join("; "),
    );
  }
  return {
    ...parsed.data,
    ...(opts.builtin !== undefined ? { builtin: opts.builtin } : {}),
    ...(opts.overridesBuiltin ? { overridesBuiltin: true } : {}),
    ...(opts.path ? { path: opts.path } : {}),
  };
}

/**
 * Validates a workflow recipe (including DAG acyclicity), serializes to canonical JSON,
 * and strictly enforces `assertNoSecrets(...)` before any write or Git commit.
 */
export function serializeWorkflowRecipeJson(recipe: WorkflowRecipeInput): string {
  const parsed = WorkflowRecipeSchema.safeParse(recipe);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_RECIPE_DEFINITION",
      parsed.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`).join("; "),
    );
  }
  assertValidRecipeSlug(parsed.data.slug);
  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;
  assertNoSecrets(serialized);
  return serialized;
}

/**
 * Two clean, generic, business-agnostic starter workflow recipes bundled with Nous.
 * Exposed read-only via `listRecipes()` with `builtin: true` unless overridden by `recipes/<slug>.json`.
 */
export const BUILTIN_WORKFLOW_RECIPES: readonly WorkflowRecipeRecord[] = Object.freeze([
  {
    slug: "pr-audit-pipeline",
    name: "PR Audit & Verification Pipeline",
    description:
      "Multi-stage Pull Request review pipeline: diff inspection, owner security/release gate, and final verification summary.",
    version: 1,
    inputs: [
      {
        key: "target",
        label: "Branch or PR target",
        type: "string",
        required: true,
        description: "Branch name, commit range, or PR reference to audit",
      },
      {
        key: "focus",
        label: "Audit focus areas",
        type: "string",
        required: false,
        defaultValue: "correctness, security invariants, edge cases, and test coverage",
      },
    ],
    stages: [
      {
        id: "diff-review",
        name: "Diff & Code Review",
        promptTemplate: [
          "Review the changes for target: {{inputs.target}}.",
          "Focus areas: {{inputs.focus}}.",
          "Summarize modified areas, key risks, and any blocking issues concisely.",
        ].join("\n"),
        contextMode: "standard",
      },
      {
        id: "security-gate",
        name: "Security & Quality Gate",
        dependsOn: ["diff-review"],
        approvalGate: true,
        approvalPrompt:
          "Review the security & quality findings from the previous stage and approve to generate the final verification sign-off.",
        promptTemplate: [
          "Audit security invariants, secret hygiene, and regression risks for {{inputs.target}}.",
          "",
          "Previous stage summary:",
          "{{prev.summary}}",
        ].join("\n"),
        contextMode: "standard",
      },
      {
        id: "verification-summary",
        name: "Final Sign-Off Summary",
        dependsOn: ["security-gate"],
        promptTemplate: [
          "Produce a concise final release readiness summary for {{inputs.target}} based on approved audit results:",
          "",
          "{{prev.summary}}",
        ].join("\n"),
        contextMode: "minimal",
      },
    ],
    tags: ["engineering", "review", "ci"],
    builtin: true,
  },
  {
    slug: "incident-triage-playbook",
    name: "Incident Triage Playbook",
    description:
      "Structured incident response workflow: collect diagnostic signals, isolate root cause, and prepare a gated mitigation plan.",
    version: 1,
    inputs: [
      {
        key: "symptom",
        label: "Observed symptom or alert",
        type: "string",
        required: true,
        description: "Error message, degraded metric, or anomaly description",
      },
      {
        key: "severity",
        label: "Incident severity",
        type: "select",
        required: false,
        defaultValue: "sev2",
        options: ["sev1", "sev2", "sev3"],
      },
    ],
    stages: [
      {
        id: "collect-signals",
        name: "Collect Diagnostic Signals",
        promptTemplate: [
          "Triage incident [{{inputs.severity}}]: {{inputs.symptom}}.",
          "Gather relevant logs, recent changes, and failure timelines without making destructive modifications.",
        ].join("\n"),
        contextMode: "standard",
      },
      {
        id: "root-cause-analysis",
        name: "Root Cause Analysis",
        dependsOn: ["collect-signals"],
        approvalGate: true,
        approvalPrompt:
          "Confirm the proposed root cause and approve proceeding to the mitigation & verification plan.",
        promptTemplate: [
          "Analyze root cause for [{{inputs.severity}}] incident: {{inputs.symptom}}.",
          "",
          "Collected diagnostic signals:",
          "{{prev.summary}}",
        ].join("\n"),
        contextMode: "standard",
      },
      {
        id: "mitigation-plan",
        name: "Mitigation & Prevention Plan",
        dependsOn: ["root-cause-analysis"],
        promptTemplate: [
          "Draft a safe step-by-step mitigation and regression-prevention checklist for {{inputs.symptom}}.",
          "",
          "Confirmed root cause:",
          "{{prev.summary}}",
        ].join("\n"),
        contextMode: "standard",
      },
    ],
    tags: ["ops", "incident", "triage"],
    builtin: true,
  },
]);

const BUILTIN_RECIPES_BY_SLUG = new Map<string, WorkflowRecipeRecord>(
  BUILTIN_WORKFLOW_RECIPES.map((r) => [r.slug, r]),
);

export function isBuiltinWorkflowRecipeSlug(slug: string): boolean {
  return BUILTIN_RECIPES_BY_SLUG.has(slug.trim());
}

function cloneRecipeRecord(recipe: WorkflowRecipeRecord): WorkflowRecipeRecord {
  return {
    ...recipe,
    inputs: recipe.inputs.map((inp) => ({
      ...inp,
      ...(inp.options ? { options: [...inp.options] } : {}),
    })),
    stages: recipe.stages.map((st) => ({
      ...st,
      ...(st.dependsOn ? { dependsOn: [...st.dependsOn] } : {}),
    })),
    ...(recipe.tags ? { tags: [...recipe.tags] } : {}),
  };
}

export function getBuiltinWorkflowRecipe(slug: string): WorkflowRecipeRecord | null {
  const found = BUILTIN_RECIPES_BY_SLUG.get(slug.trim());
  return found ? cloneRecipeRecord(found) : null;
}

export function normalizeRecipeForStorage(recipe: WorkflowRecipeInput): WorkflowRecipe {
  const parsed = WorkflowRecipeSchema.parse(recipe);
  return {
    slug: parsed.slug,
    name: parsed.name,
    description: parsed.description,
    ...(parsed.version !== undefined ? { version: parsed.version } : {}),
    inputs: parsed.inputs,
    stages: parsed.stages,
    ...(parsed.tags && parsed.tags.length > 0 ? { tags: parsed.tags } : {}),
  };
}
