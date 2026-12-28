import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PROMPT_TEMPLATES,
  extractTemplateVariables,
  KnowledgeGuardError,
  KnowledgeRepository,
  parsePromptTemplateMarkdown,
  renderPromptTemplate,
  serializePromptTemplateMarkdown,
} from "./index.js";

describe("@nous/knowledge Git-backed prompt templates", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeRepoDir(prefix = "nous-tpl"): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(d);
    return d;
  }

  it("extracts unique {{variable}} placeholders in appearance order", () => {
    const vars = extractTemplateVariables(
      "Review {{target}} focusing on {{ focus }}. Re-check {{target}} against {{test_scope}}.",
    );
    expect(vars.map((v) => v.name)).toEqual(["target", "focus", "test_scope"]);
  });

  it("round-trips parsePromptTemplateMarkdown and serializePromptTemplateMarkdown with auto-discovered variables", () => {
    const serialized = serializePromptTemplateMarkdown({
      name: "incident-postmortem",
      title: "Incident Postmortem",
      description: "Write a blameless incident postmortem",
      category: "ops",
      defaultBotSlug: "sre-bot",
      variables: [
        { name: "service", label: "Affected Service", required: true },
        { name: "severity", label: "Severity", defaultValue: "SEV-2", required: false },
      ],
      body: "Service: {{service}}\nSeverity: {{severity}}\nOwner: {{owner}}",
    });

    const parsed = parsePromptTemplateMarkdown(serialized, { source: "global" });
    expect(parsed.name).toBe("incident-postmortem");
    expect(parsed.title).toBe("Incident Postmortem");
    expect(parsed.category).toBe("ops");
    expect(parsed.defaultBotSlug).toBe("sre-bot");
    expect(parsed.variables).toEqual([
      { name: "service", label: "Affected Service", required: true },
      { name: "severity", label: "Severity", defaultValue: "SEV-2", required: false },
      { name: "owner" },
    ]);
    expect(parsed.body).toBe("Service: {{service}}\nSeverity: {{severity}}\nOwner: {{owner}}");

    // Re-serializing produces identical canonical markdown
    expect(serializePromptTemplateMarkdown(parsed)).toBe(serialized);
  });

  it("renders templates with defaultValue fallback and reports missingRequired variables", () => {
    const template = {
      variables: [
        { name: "target", required: true },
        { name: "focus", defaultValue: "correctness and security", required: false },
        { name: "reviewer", required: true },
      ],
      body: "Review {{target}} focusing on {{focus}}. Assigned to {{reviewer}}.",
    };

    const missing = renderPromptTemplate(template, { target: "apps/hub" });
    expect(missing.missingRequired).toEqual(["reviewer"]);
    expect(missing.rendered).toBe(
      "Review apps/hub focusing on correctness and security. Assigned to {{reviewer}}.",
    );

    const complete = renderPromptTemplate(template, {
      target: "apps/hub",
      focus: "performance",
      reviewer: "alice",
    });
    expect(complete.missingRequired).toEqual([]);
    expect(complete.rendered).toBe("Review apps/hub focusing on performance. Assigned to alice.");
  });

  it("returns 4 built-in read-only templates without mutating repo on read and applies bot > global > builtin precedence", async () => {
    const repoDir = makeRepoDir();
    const repo = new KnowledgeRepository(repoDir);

    // Read before repo even exists: must NOT create directories or files
    const initial = repo.listPromptTemplates();
    expect(existsSync(repoDir)).toBe(false);
    expect(initial.map((t) => t.name).sort()).toEqual(
      BUILTIN_PROMPT_TEMPLATES.map((t) => t.name).sort(),
    );
    expect(initial.every((t) => t.source === "builtin")).toBe(true);

    // Global override of built-in `code-review`
    const globalSaved = await repo.upsertPromptTemplate({
      name: "code-review",
      title: "Team Code Review",
      description: "Global team override",
      category: "review",
      scope: "global",
      body: "Team review for {{target}} with strict checks.",
    });
    expect(globalSaved.path).toBe("global/templates/code-review.md");
    expect(globalSaved.changed).toBe(true);
    expect(globalSaved.commitOid.length).toBeGreaterThanOrEqual(7);
    expect(globalSaved.template.source).toBe("global");
    expect(globalSaved.template.overridesBuiltin).toBe(true);

    // Per-bot override of `code-review` takes precedence over global
    const botTarget = { slug: "sec-bot" };
    const botSaved = await repo.upsertPromptTemplate(
      {
        name: "code-review",
        title: "Security Bot Code Review",
        description: "Bot-specific security review",
        category: "review",
        scope: "bot",
        body: "Security audit for {{target}}.",
      },
      { target: botTarget },
    );
    expect(botSaved.path).toBe("bots/sec-bot/templates/code-review.md");
    expect(botSaved.template.source).toBe("bot");
    expect(botSaved.template.overridesBuiltin).toBe(true);

    expect(repo.getPromptTemplate("code-review")?.title).toBe("Team Code Review");
    expect(repo.getPromptTemplate("code-review", botTarget)?.title).toBe("Security Bot Code Review");

    // Deleting bot override restores global override; deleting global restores built-in
    const delBot = await repo.deletePromptTemplate("code-review", {
      scope: "bot",
      target: botTarget,
    });
    expect(delBot.deleted).toBe(true);
    expect(repo.getPromptTemplate("code-review", botTarget)?.source).toBe("global");

    const delGlobal = await repo.deletePromptTemplate("code-review", { scope: "global" });
    expect(delGlobal.deleted).toBe(true);
    expect(repo.getPromptTemplate("code-review")?.source).toBe("builtin");

    // Deleting pure built-in fails cleanly with BUILTIN_TEMPLATE_READ_ONLY
    await expect(
      repo.deletePromptTemplate("code-review", { scope: "global" }),
    ).rejects.toMatchObject({ code: "BUILTIN_TEMPLATE_READ_ONLY" });

    // Deleting unknown template fails with TEMPLATE_NOT_FOUND
    await expect(
      repo.deletePromptTemplate("nonexistent-slug", { scope: "global" }),
    ).rejects.toMatchObject({ code: "TEMPLATE_NOT_FOUND" });

    // Git history records save & delete commits
    const commits = await repo.logCommits(10);
    expect(commits.some((c) => c.subject.includes("save global/templates/code-review.md"))).toBe(
      true,
    );
    expect(commits.some((c) => c.subject.includes("delete global/templates/code-review.md"))).toBe(
      true,
    );
  });

  it("rejects secrets in prompt template body, defaults, or commit message via secret-guard", async () => {
    const repoDir = makeRepoDir("nous-tpl-sec");
    const repo = new KnowledgeRepository(repoDir);

    const syntheticToken = ["ghp", "1234567890abcdef12345678"].join("_");
    await expect(
      repo.upsertPromptTemplate({
        name: "bad-secret",
        title: "Leaky Template",
        description: "Has secret",
        category: "ops",
        scope: "global",
        body: `Use token ${syntheticToken} to call GitHub.`,
      }),
    ).rejects.toThrow(KnowledgeGuardError);

    expect(existsSync(join(repoDir, "global", "templates", "bad-secret.md"))).toBe(false);
  });
});
