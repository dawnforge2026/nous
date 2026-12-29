import { readFileSync } from "node:fs";
import type { WorkflowRecipeRecord, WorkflowRun } from "@nous/protocol";
import { printOut, type CliContext } from "../cli-helpers.js";

function collectRepeatableOption(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

export function parseRecipeInputArgs(rawPairs: readonly string[]): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const pair of rawPairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid --input "${pair}": expected key=value format`);
    }
    const key = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1);
    if (!key) {
      throw new Error(`Invalid --input "${pair}": key cannot be empty`);
    }
    inputs[key] = val;
  }
  return inputs;
}

export function formatRecipeSummaryHuman(recipe: WorkflowRecipeRecord): string {
  const sourceTag = recipe.builtin
    ? "builtin"
    : recipe.overridesBuiltin
      ? "custom (overrides builtin)"
      : "custom";
  const stages = recipe.stages
    .map((s) => {
      const kindTag = s.kind && s.kind !== "bot" ? `[${s.kind}]` : "";
      const gateTag = s.approvalGate ? " [gate]" : "";
      const loopTag = s.loopBack ? ` [loop->${s.loopBack.targetStageId}<=x${s.loopBack.maxIterations}]` : "";
      return `${s.id}${kindTag}${gateTag}${loopTag}`;
    })
    .join(" -> ");
  return `${recipe.slug} (${recipe.name}) [${sourceTag}] · ${recipe.stages.length} stage(s): ${stages}`;
}

export function formatWorkflowRunHuman(run: WorkflowRun): string {
  const meta = [
    `status=${run.status}`,
    `origin=${run.origin}`,
    `workstream=${run.workstreamId}`,
    ...(run.sharedWorktreePath ? [`worktree=${run.sharedWorktreePath}`] : []),
  ];
  const lines = [
    `Run ${run.id}: ${run.recipeName} (${run.recipeSlug}) [${meta.join(", ")}]`,
    ...run.stages.flatMap((st) => {
      const kindLabel = st.kind ?? "bot";
      const iterTag =
        typeof st.iterationCount === "number" && st.iterationCount > 0
          ? ` · iter=${st.iterationCount}`
          : "";
      const mainLine = `  [${st.stageIndex + 1}] ${st.stageId} (${st.stageName}) <${kindLabel}> · ${st.status}${iterTag}${
        st.approvalGate ? " [gate]" : ""
      }${st.sessionId ? ` · session=${st.sessionId}` : ""}${
        st.decisionId ? ` · decision=${st.decisionId}` : ""
      }`;
      const extraLines: string[] = [];
      if (st.outputs && Object.keys(st.outputs).length > 0) {
        const serialized = JSON.stringify(st.outputs);
        extraLines.push(
          `      outputs: ${serialized.length > 240 ? `${serialized.slice(0, 237)}...` : serialized}`,
        );
      }
      return [mainLine, ...extraLines];
    }),
  ];
  if (run.errorText) {
    lines.push(`  error: ${run.errorText}`);
  }
  return lines.join("\n");
}

export function registerRecipeCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const recipesCmd = program
    .command("recipes")
    .alias("recipe")
    .description("Manage and run executable multi-step Workflow Recipes");

  recipesCmd
    .command("list")
    .description("List available built-in and Knowledge Git-backed workflow recipes")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi("/api/v1/recipes")) as { recipes: WorkflowRecipeRecord[] };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.recipes || res.recipes.length === 0) {
        printOut("No workflow recipes found.", false);
        return;
      }
      printOut(res.recipes.map(formatRecipeSummaryHuman).join("\n"), false);
    });

  recipesCmd
    .command("show <slug>")
    .description("Show full definition of a workflow recipe")
    .action(async (slug: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/recipes/${encodeURIComponent(slug)}`)) as {
        recipe: WorkflowRecipeRecord;
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(JSON.stringify(res.recipe, null, 2), false);
    });

  recipesCmd
    .command("save <slug>")
    .description("Save a custom workflow recipe JSON file to the Knowledge Git repo")
    .requiredOption("--file <jsonPath>", "Path to workflow recipe JSON file")
    .option("--message <text>", "Optional Git commit message")
    .action(async (slug: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const rawText = readFileSync(String(opts.file), "utf-8");
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const res = (await hubApi(`/api/v1/recipes/${encodeURIComponent(slug)}`, {
        method: "PUT",
        body: JSON.stringify({
          ...parsed,
          slug,
          ...(opts.message ? { commitMessage: String(opts.message) } : {}),
        }),
      })) as { recipe: WorkflowRecipeRecord; path: string; commitOid: string; changed: boolean };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Saved recipe "${res.recipe.slug}" to ${res.path} (commit ${res.commitOid.slice(0, 7)})`, false);
    });

  recipesCmd
    .command("delete <slug>")
    .description("Delete a custom Git-backed workflow recipe")
    .action(async (slug: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/recipes/${encodeURIComponent(slug)}`, {
        method: "DELETE",
      })) as { ok: true; slug: string; path: string; commitOid: string };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Deleted recipe "${res.slug}" (${res.path})`, false);
    });

  recipesCmd
    .command("run <slug>")
    .description("Launch an executable multi-step workflow recipe run")
    .option("--input <key=val>", "Repeatable typed recipe input (key=value)", collectRepeatableOption, [])
    .option("--workstream <id>", "Bind run to an existing Workstream ID")
    .option("--title <title>", "Optional Workstream title when creating a new Workstream")
    .option("--worktree-path <path>", "Optional shared Git worktree path for run stages")
    .option("--worktree-id <id>", "Optional shared Git worktree ID for run stages")
    .action(async (slug: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const inputs = parseRecipeInputArgs(Array.isArray(opts.input) ? opts.input : []);
      const res = (await hubApi(`/api/v1/recipes/${encodeURIComponent(slug)}/run`, {
        method: "POST",
        body: JSON.stringify({
          inputs,
          ...(opts.workstream ? { workstreamId: String(opts.workstream).trim() } : {}),
          ...(opts.title ? { title: String(opts.title).trim() } : {}),
          ...(opts.worktreePath ? { sharedWorktreePath: String(opts.worktreePath).trim() } : {}),
          ...(opts.worktreeId ? { sharedWorktreeId: String(opts.worktreeId).trim() } : {}),
          origin: "cli",
        }),
      })) as { run: WorkflowRun };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatWorkflowRunHuman(res.run), false);
    });

  recipesCmd
    .command("runs")
    .description("List workflow recipe execution runs")
    .option("--recipe <slug>", "Filter by recipe slug")
    .option("--workstream <id>", "Filter by workstream ID")
    .option("--status <status>", "Filter by status: running|waiting_gate|completed|failed|cancelled|all")
    .option("--limit <n>", "Max runs to return", "30")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.recipe) qs.set("recipe", String(opts.recipe).trim());
      if (opts.workstream) qs.set("workstreamId", String(opts.workstream).trim());
      if (opts.status) qs.set("status", String(opts.status).trim());
      if (opts.limit) qs.set("limit", String(opts.limit).trim());
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(`/api/v1/recipe-runs${suffix}`)) as { runs: WorkflowRun[] };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.runs || res.runs.length === 0) {
        printOut("No workflow recipe runs found.", false);
        return;
      }
      printOut(res.runs.map(formatWorkflowRunHuman).join("\n\n"), false);
    });

  recipesCmd
    .command("approve-gate <runId>")
    .description("Approve a waiting_gate stage and advance the workflow run to dependent stages")
    .option("--stage <stageId>", "Optional explicit waiting_gate stage ID")
    .option("--note <text>", "Optional approval note")
    .action(async (runId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(
        `/api/v1/recipe-runs/${encodeURIComponent(runId)}/approve-gate`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(opts.stage ? { stageId: String(opts.stage).trim() } : {}),
            ...(opts.note ? { note: String(opts.note).trim() } : {}),
          }),
        },
      )) as { run: WorkflowRun };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatWorkflowRunHuman(res.run), false);
    });

  recipesCmd
    .command("cancel <runId>")
    .description("Cancel an active workflow recipe run and any running stage sessions")
    .option("--reason <text>", "Optional cancellation reason")
    .action(async (runId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(
        `/api/v1/recipe-runs/${encodeURIComponent(runId)}/cancel`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(opts.reason ? { reason: String(opts.reason).trim() } : {}),
          }),
        },
      )) as { run: WorkflowRun };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatWorkflowRunHuman(res.run), false);
    });
}
