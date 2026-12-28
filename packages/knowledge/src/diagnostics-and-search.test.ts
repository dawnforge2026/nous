import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeRegistry, searchKnowledgeIndex, tokenizeBilingualText } from "./index.js";

describe("@nous/knowledge diagnostics & bilingual token-scored search", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("diagnoses invalid skills (bad YAML, invalid slug, secret contamination), shadowed skills, stale invariants, and contextBudget", async () => {
    const base = join(tmpdir(), `nous-know-diag-${Date.now()}`);
    const repoDir = join(base, "knowledge");
    const extDir = join(base, "ext-skills");
    tempDirs.push(base);

    const reg = new KnowledgeRegistry(repoDir, {
      externalSkillDirs: [extDir],
      includeDefaultExternalSkills: false,
    });
    await reg.init({
      invariantsMd: [
        "# INVARIANTS",
        "",
        "- [inv-fresh] (verified_at: 2026-12-20) Keep tests fast.",
        "- [inv-stale] (verified_at: 2026-01-01) Legacy rule needing review.",
        "",
      ].join("\n"),
    });

    // External valid skill (will be shadowed by global)
    mkdirSync(join(extDir, "deploy-flow"), { recursive: true });
    writeFileSync(
      join(extDir, "deploy-flow", "SKILL.md"),
      "---\nname: deploy-flow\ndescription: External deploy helper\n---\nExternal body\n",
      "utf-8",
    );

    // Global valid skill shadowing external
    mkdirSync(join(repoDir, "global", "skills", "deploy-flow"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "deploy-flow", "SKILL.md"),
      "---\nname: deploy-flow\ndescription: Global deploy helper\n---\nGlobal body\n",
      "utf-8",
    );

    // Invalid 1: malformed YAML
    mkdirSync(join(repoDir, "global", "skills", "bad-yaml"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "bad-yaml", "SKILL.md"),
      "---\nname: [unterminated\n---\nBroken\n",
      "utf-8",
    );

    // Invalid 2: invalid slug (uppercase)
    mkdirSync(join(repoDir, "global", "skills", "bad-slug"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "bad-slug", "SKILL.md"),
      "---\nname: BadSlug!\ndescription: Uppercase invalid slug\n---\nBody\n",
      "utf-8",
    );

    // Invalid 3: secret-contaminated skill (constructed dynamically so static DLP stays clean)
    const fakePat = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    mkdirSync(join(repoDir, "global", "skills", "leaky-skill"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "leaky-skill", "SKILL.md"),
      `---\nname: leaky-skill\ndescription: Secret leak\n---\nUse ${fakePat}\n`,
      "utf-8",
    );

    const diag = reg.diagnose(undefined, {
      staleInvariantDays: 90,
      nowMs: Date.parse("2026-12-28T00:00:00Z"),
    });

    expect(diag.invalidSkills.map((s) => s.dirName).sort()).toEqual([
      "bad-slug",
      "bad-yaml",
      "leaky-skill",
    ]);
    expect(diag.invalidSkills.find((s) => s.dirName === "bad-yaml")?.code).toBe(
      "INVALID_SKILL_FRONTMATTER",
    );
    expect(diag.invalidSkills.find((s) => s.dirName === "bad-slug")?.code).toBe(
      "INVALID_SKILL_NAME",
    );
    expect(diag.invalidSkills.find((s) => s.dirName === "leaky-skill")?.code).toBe(
      "SECRET_DETECTED",
    );

    expect(diag.shadowedSkills).toHaveLength(1);
    expect(diag.shadowedSkills[0]).toMatchObject({
      name: "deploy-flow",
      activeSource: "global",
      shadowedSource: "external",
    });

    expect(diag.staleInvariants.map((i) => i.id)).toEqual(["inv-stale"]);
    expect(diag.staleInvariants[0]!.ageDays).toBeGreaterThan(90);

    expect(diag.contextBudget.byteSize).toBeGreaterThan(0);
    expect(diag.contextBudget.skillCount).toBe(1);
    expect(diag.contextBudget.invariantCount).toBe(2);
    expect(diag.contextBudget.truncated).toBe(false);
  });

  it("ranks bilingual EN and CJK multi-word queries using ASCII tokens + CJK 2-gram shingles with weighted scoring", async () => {
    const tok = tokenizeBilingualText("飞书卡片部署 git-worktree");
    expect(tok.asciiTokens).toContain("git-worktree");
    expect(tok.asciiTokens).toContain("worktree");
    expect(tok.cjkShingles).toEqual(["飞书", "书卡", "卡片", "片部", "部署"]);

    const pureHits = searchKnowledgeIndex("飞书 审批流", [
      {
        kind: "skill",
        name: "lark-approval",
        description: "飞书审批流查询与发起指南",
        headings: ["发起审批", "查询待办"],
        body: "支持飞书原生审批流操作",
      },
      {
        kind: "skill",
        name: "generic-notes",
        description: "日常笔记工具",
        body: "偶尔记录飞书会议内容",
      },
    ]);
    expect(pureHits).toHaveLength(2);
    expect(pureHits[0]?.name).toBe("lark-approval");
    expect(pureHits[0]!.score).toBeGreaterThan(pureHits[1]!.score);

    // End-to-end registry.searchKnowledgeIndex across skills + invariants
    const base = join(tmpdir(), `nous-know-search-${Date.now()}`);
    const repoDir = join(base, "knowledge");
    tempDirs.push(base);

    const reg = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });
    await reg.init();

    mkdirSync(join(repoDir, "global", "skills", "browser-sso", "references"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "browser-sso", "SKILL.md"),
      [
        "---",
        "name: browser-sso",
        "description: Manage Chrome browser SSO takeover and cookie health checks",
        "---",
        "## 登录接管流程",
        "使用浏览器接管完成企业 SSO 登录。",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(repoDir, "global", "skills", "browser-sso", "references", "sso-troubleshoot.md"),
      "# SSO Troubleshoot\n",
      "utf-8",
    );

    const hitsEn = reg.searchKnowledgeIndex("browser sso takeover");
    expect(hitsEn[0]?.name).toBe("browser-sso");
    expect(hitsEn[0]?.kind).toBe("skill");

    const hitsZh = reg.searchKnowledgeIndex("企业登录接管");
    expect(hitsZh[0]?.name).toBe("browser-sso");
  });

  it("reports non-blocking combined global + bot invariants soft-budget warnings in both repo-level and layer-level diagnose()", async () => {
    const base = join(tmpdir(), `nous-know-inv-budget-${Date.now()}`);
    const repoDir = join(base, "knowledge");
    tempDirs.push(base);

    const reg = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });

    // Global: 18 valid entries (~2400 bytes, well within 30 entries & 4096 bytes)
    const globalLines = Array.from(
      { length: 18 },
      (_, i) =>
        `- [global-rule-${i}] (verified_at: 2026-12-22) Global platform rule number ${i} keeping workspace builds reproducible and deterministic across operating systems.`,
    );
    await reg.init({
      invariantsMd: `# INVARIANTS\n\n${globalLines.join("\n")}\n`,
    });

    // Bot: 16 distinct valid entries (~2150 bytes, also individually valid <= 30 & <= 4096)
    // Combined: 34 entries (> 30) and ~4550 bytes (> 4096)!
    const botLines = Array.from(
      { length: 16 },
      (_, i) =>
        `- [bot-rule-${i}] (verified_at: 2026-12-22) Bot-specific operational rule number ${i} verifying isolated worktree hygiene and clean diffs before review.`,
    );
    reg.ensureBotKnowledgeDir("dev-bot", {
      invariantsMd: `# INVARIANTS\n\n${botLines.join("\n")}\n`,
    });

    // Single-file validation and readInvariants() continue to succeed without throwing
    const merged = reg.readInvariants({ slug: "dev-bot" });
    expect(merged.entries).toHaveLength(34);
    expect(merged.byteSize).toBeGreaterThan(4096);

    // Repo-level diagnose() reports non-blocking combined budget warning under both canonical
    // `combinedInvariantsWarnings` (Web Doctor / protocol) and backward-compatible `invariantsBudgetWarnings`
    const repoDiag = reg.diagnose({ now: new Date("2026-12-28T00:00:00Z") });
    expect(repoDiag.ok).toBe(true);
    expect(repoDiag.combinedInvariantsWarnings).toHaveLength(1);
    expect(repoDiag.combinedInvariantsWarnings[0]).toMatchObject({
      scope: "bot:dev-bot",
      count: 34,
      maxCount: 30,
      maxBytes: 4096,
    });
    expect(repoDiag.combinedInvariantsWarnings[0]!.byteSize).toBeGreaterThan(4096);
    expect(repoDiag.invariantsBudgetWarnings).toHaveLength(1);
    expect(repoDiag.invariantsBudgetWarnings[0]).toMatchObject({
      scope: "bot:dev-bot",
      count: 34,
      maxCount: 30,
      entryCount: 34,
      maxEntries: 30,
      maxBytes: 4096,
    });
    expect(repoDiag.invariantsBudgetWarnings[0]!.byteSize).toBeGreaterThan(4096);
    expect(repoDiag.warnings.some((w) => w.includes("bot:dev-bot") && w.includes("soft budget"))).toBe(
      true,
    );

    // Layer-level diagnose(target, opts) also surfaces the warning in contextBudget.warnings
    const layerDiag = reg.diagnose(
      { slug: "dev-bot" },
      { nowMs: Date.parse("2026-12-28T00:00:00Z") },
    );
    expect(layerDiag.combinedInvariantsWarnings).toHaveLength(1);
    expect(layerDiag.combinedInvariantsWarnings[0]).toMatchObject({
      scope: "bot:dev-bot",
      count: 34,
      maxCount: 30,
      maxBytes: 4096,
    });
    expect(layerDiag.invariantsBudgetWarnings).toHaveLength(1);
    expect(
      layerDiag.contextBudget.warnings.some(
        (w) => w.includes("bot:dev-bot") && w.includes("soft budget"),
      ),
    ).toBe(true);
  });
});
