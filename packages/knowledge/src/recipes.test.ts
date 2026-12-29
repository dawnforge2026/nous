import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeGuardError, KnowledgeRegistry } from "./index.js";

const tempDirs: string[] = [];

function createTempKnowledgeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nous-knowledge-recipes-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("KnowledgeRegistry Workflow Recipes storage & secret guard", () => {
  it("lists built-in starter recipes and supports Git-backed save, override, and delete", async () => {
    const dir = createTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir);
    await repo.init();

    const initial = repo.listRecipes();
    expect(initial.map((r) => r.slug)).toEqual(
      expect.arrayContaining(["pr-audit-pipeline", "incident-triage-playbook"]),
    );
    expect(initial.find((r) => r.slug === "pr-audit-pipeline")?.builtin).toBe(true);

    // Save custom recipe
    const saved = await repo.saveRecipe({
      slug: "custom-qa-flow",
      name: "Custom QA Flow",
      description: "Two-stage custom QA recipe",
      inputs: [{ key: "target", label: "Target", type: "string", required: true }],
      stages: [
        { id: "inspect", name: "Inspect", promptTemplate: "Inspect {{inputs.target}}" },
        {
          id: "report",
          name: "Report",
          dependsOn: ["inspect"],
          approvalGate: true,
          promptTemplate: "Summarize {{prev.summary}}",
        },
      ],
    });
    expect(saved.path).toBe("recipes/custom-qa-flow.json");
    expect(saved.commitOid).toMatch(/^[a-f0-9]{40}$/);
    expect(saved.recipe.builtin).toBe(false);

    const fetched = repo.getRecipe("custom-qa-flow");
    expect(fetched?.name).toBe("Custom QA Flow");
    expect(fetched?.stages).toHaveLength(2);

    // Refuses deleting pure built-in recipe
    await expect(repo.deleteRecipe("pr-audit-pipeline")).rejects.toThrow(KnowledgeGuardError);

    // Delete custom recipe succeeds
    const deleted = await repo.deleteRecipe("custom-qa-flow");
    expect(deleted.deleted).toBe(true);
    expect(repo.getRecipe("custom-qa-flow")).toBeNull();
  });

  it("enforces assertNoSecrets and rejects any secret literal inside a saved recipe", async () => {
    const dir = createTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir);
    await repo.init();

    const syntheticToken = ["ghp", "_", "1234567890abcdef1234567890abcdef1234"].join("");
    await expect(
      repo.saveRecipe({
        slug: "leaky-recipe",
        name: "Leaky Recipe",
        description: "Contains a synthetic secret pattern",
        inputs: [],
        stages: [
          {
            id: "s1",
            name: "Leak",
            promptTemplate: `Use token ${syntheticToken}`,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "SECRET_DETECTED" });

    expect(repo.getRecipe("leaky-recipe")).toBeNull();
  });
});
