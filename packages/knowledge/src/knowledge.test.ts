import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNoSecrets,
  distillSkillDraftFromFriction,
  extractFrictionEntries,
  extractInvariantGuards,
  findSimilarSkillOrDraft,
  formatInvariantGuardTag,
  hasExplicitFrictionHeading,
  KnowledgeGuardError,
  KnowledgeRegistry,
  KnowledgeRepository,
  listSkillsInDir,
  loadSkillFromDir,
  loadSkillReferenceFromDir,
  MAX_INVARIANTS_BYTES,
  MAX_INVARIANTS_COUNT,
  parseAndValidateInvariants,
  parseAndValidateSkillMarkdown,
  redactSecrets,
  redactUnknownPayload,
  redactUrlSecrets,
  scanSkillScripts,
  toBotSlug,
  validateInvariantGuardRegex,
} from "./index.js";

describe("@nous/knowledge three-layer anti-entropy system", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeRepoDir(prefix = "nous-know"): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(d);
    return d;
  }

  it("enforces INVARIANTS.md hard caps (<=30 entries, <=4096 UTF-8 bytes for Chinese, verified_at required, zero secrets)", () => {
    expect(MAX_INVARIANTS_BYTES).toBe(4096);

    // Missing verified_at rejected
    expect(() =>
      parseAndValidateInvariants("# INVARIANTS\n\n- Always run tests before push\n"),
    ).toThrow(KnowledgeGuardError);

    // 25 Chinese entries fit comfortably within 4096 bytes
    const chinese25 = Array.from(
      { length: 25 },
      (_, i) => `- [inv-cn-${i}] (verified_at: 2026-12-22) 中文铁律第${i}条：严禁把私钥写入仓库日志。`,
    ).join("\n");
    const parsedCn = parseAndValidateInvariants(`# INVARIANTS\n\n${chinese25}\n`);
    expect(parsedCn.entries).toHaveLength(25);
    expect(parsedCn.byteSize).toBeGreaterThan(2048);
    expect(parsedCn.byteSize).toBeLessThanOrEqual(4096);

    // >30 entries rejected
    const lines31 = Array.from(
      { length: MAX_INVARIANTS_COUNT + 1 },
      (_, i) => `- [inv-${i}] (verified_at: 2026-12-22) Rule ${i}`,
    ).join("\n");
    expect(() => parseAndValidateInvariants(`# INVARIANTS\n\n${lines31}\n`)).toThrow(
      /exceeding hard cap of 30/,
    );

    // >4096 bytes rejected
    const bigLine = `- [inv-huge] (verified_at: 2026-12-22) ${"x".repeat(4150)}\n`;
    expect(() => parseAndValidateInvariants(`# INVARIANTS\n\n${bigLine}`)).toThrow(
      /exceeds hard cap of 4096 bytes/,
    );

    // Secret leaked into invariant rejected
    expect(() =>
      parseAndValidateInvariants(
        "# INVARIANTS\n\n- [inv-sec] (verified_at: 2026-12-22) Use token ghp_1234567890abcdef1234\n",
      ),
    ).toThrow(/potential secret/i);
  });

  it("parses multiline YAML frontmatter (>- and |), scans references/*.md, and isolates per-bot SOUL/INVARIANTS/filtered skills", async () => {
    const repoDir = makeRepoDir("nous-3layer");
    const extSkillsDir = makeRepoDir("nous-ext-skills");
    mkdirSync(join(extSkillsDir, "ext-shared", "references"), { recursive: true });
    mkdirSync(join(extSkillsDir, "override-me"), { recursive: true });

    // Multiline folded block scalar `>-` + references/*.md in external read-only skill dir
    writeFileSync(
      join(extSkillsDir, "ext-shared", "SKILL.md"),
      [
        "---",
        "name: ext-shared",
        "description: >-",
        "  Control external CI pipelines",
        "  and inspect build artifacts safely.",
        "---",
        "# External Shared Skill",
        "Body content here.",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(extSkillsDir, "ext-shared", "references", "ci.md"),
      "# CI Reference\nAlways verify exit codes.\n",
      "utf-8",
    );
    writeFileSync(
      join(extSkillsDir, "override-me", "SKILL.md"),
      "---\nname: override-me\ndescription: |\n  External version\n  line 2\n---\nExternal body\n",
      "utf-8",
    );

    const parsedFolded = parseAndValidateSkillMarkdown(
      [
        "---",
        "name: folded-test",
        "description: >-",
        "  First line of description",
        "  second line folded cleanly.",
        "---",
        "Body",
      ].join("\n"),
    );
    expect(parsedFolded.name).toBe("folded-test");
    expect(parsedFolded.description).toBe("First line of description second line folded cleanly.");

    const registry = new KnowledgeRegistry(repoDir, { externalSkillDirs: [extSkillsDir] });
    await registry.init();

    // Global managed skill + pack
    mkdirSync(join(repoDir, "global", "skills", "global-ops"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "global-ops", "SKILL.md"),
      "---\nname: global-ops\ndescription: Global ops health check\n---\nOps body\n",
      "utf-8",
    );
    mkdirSync(join(repoDir, "global", "skills", "override-me"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "override-me", "SKILL.md"),
      "---\nname: override-me\ndescription: Global override version\n---\nGlobal body\n",
      "utf-8",
    );
    registry.writeSkillPack("dev-pack", ["ext-shared", "override-me"]);

    // Bot A: developer bot with private SOUL, private invariant overriding global, and dev-pack
    registry.ensureBotKnowledgeDir("dev-bot", {
      soulMd: "# SOUL\nYou are Dev Bot Alpha.\n",
      invariantsMd:
        "# INVARIANTS\n\n- [inv-no-secrets] (verified_at: 2026-12-22) Bot Alpha stricter secret policy.\n- [inv-dev] (verified_at: 2026-12-22) Always run typecheck.\n",
    });
    mkdirSync(join(repoDir, "bots", "dev-bot", "skills", "override-me"), { recursive: true });
    writeFileSync(
      join(repoDir, "bots", "dev-bot", "skills", "override-me", "SKILL.md"),
      "---\nname: override-me\ndescription: Bot Alpha private version\n---\nBot private body\n",
      "utf-8",
    );

    // Bot B: ops bot with completely different SOUL and ONLY global-ops skill
    registry.ensureBotKnowledgeDir("ops-bot", {
      soulMd: "# SOUL\nYou are Ops Bot Beta.\n",
    });

    const ctxA = registry.compileTurnContext({
      slug: "dev-bot",
      skillPacks: ["dev-pack"],
      enabledSkills: [],
    });
    const ctxB = registry.compileTurnContext({
      slug: "ops-bot",
      enabledSkills: ["global-ops"],
    });

    // Strict per-Bot SOUL isolation
    expect(ctxA.soulMd).toContain("Dev Bot Alpha");
    expect(ctxA.soulMd).not.toContain("Ops Bot Beta");
    expect(ctxB.soulMd).toContain("Ops Bot Beta");
    expect(ctxB.soulMd).not.toContain("Dev Bot Alpha");

    // Merged INVARIANTS with Bot overriding Global matching ID
    expect(ctxA.invariants.find((e) => e.id === "inv-no-secrets")?.rule).toContain("Bot Alpha stricter");
    expect(ctxA.invariants.some((e) => e.id === "inv-dev")).toBe(true);
    expect(ctxB.invariants.some((e) => e.id === "inv-dev")).toBe(false);

    // Filtered skill indices + precedence (Bot Private > Global > External)
    expect(ctxA.skillIndex.map((s) => s.name)).toEqual(["ext-shared", "override-me"]);
    expect(ctxA.skillIndex.find((s) => s.name === "override-me")?.source).toBe("bot");
    expect(ctxA.skillIndex.find((s) => s.name === "ext-shared")?.references).toEqual([
      "references/ci.md",
    ]);
    expect(ctxB.skillIndex.map((s) => s.name)).toEqual(["global-ops"]);

    // On-demand skill + references/*.md loading + path traversal rejection
    const loadedExt = registry.loadSkill("ext-shared", { slug: "dev-bot" });
    expect(loadedExt?.references).toEqual(["references/ci.md"]);
    const loadedRef = registry.loadSkillReference("ext-shared", "references/ci.md", { slug: "dev-bot" });
    expect(loadedRef?.content).toContain("Always verify exit codes");
    expect(registry.loadSkillReference("ext-shared", "../../etc/passwd", { slug: "dev-bot" })).toBeNull();

    // Pure-Chinese bot_blueprint draft does NOT crash with INVALID_SKILL_NAME
    const cnSlug = toBotSlug("架构评审专家");
    expect(cnSlug).toMatch(/^bot_[a-f0-9]{8}$/);
    const appliedBp = await registry.applyApprovedDraft({
      id: "draft-cn-bp",
      kind: "bot_blueprint",
      sourceSession: "sess-1",
      title: "架构评审专家",
      contentMd: [
        "---",
        "name: 架构评审专家",
        "permissionPolicy: L0",
        "skillPacks:",
        "  - dev-pack",
        "---",
        "# SOUL",
        "你是一名只读架构评审专家。",
      ].join("\n"),
      status: "approved",
      createdAt: Date.now(),
    });
    expect(appliedBp.relativePath).toBe(`bots/${cnSlug}/SOUL.md`);
    expect(appliedBp.botBlueprint?.name).toBe("架构评审专家");
    expect(appliedBp.botBlueprint?.permissionPolicy).toBe("L0");
    expect(existsSync(appliedBp.filePath)).toBe(true);
  });

  it("extracts explicit ## Friction blocks only, deduplicates similar proposals, promotes with Git commit, and supports git revert", async () => {
    const dir = makeRepoDir();
    const repo = new KnowledgeRepository(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    // Ordinary prose mentioning "Friction" without explicit `## Friction` heading MUST NOT trigger
    expect(hasExplicitFrictionHeading("Let's reduce developer Friction in onboarding.")).toBe(false);
    expect(extractFrictionEntries("Discussion about Friction without heading", "sess-0")).toEqual([]);

    const turnOutput = [
      "任务已完成，以下是经验总结：",
      "",
      "## Friction",
      "- 症状：Ubuntu 24.04 上复制临时 Git index 跨秒边界导致等长文件修改漏检",
      "- 根因：copyFileSync 重置了 tmpIndex 的 mtime，破坏了 Git racy-git 校验",
      "- 确定性解法：使用 utimesSync 保留真实 index 的 mtime（顺便脱敏测试 sk-testsecretvalue123456789）",
      "- 技能名：git-racy-index-fix",
    ].join("\n");

    const frictions = extractFrictionEntries(turnOutput, "sess-42");
    expect(frictions).toHaveLength(1);
    expect(frictions[0]?.fix).toContain("[REDACTED_SECRET]");
    expect(frictions[0]?.fix).not.toContain("sk-testsecretvalue123456789");

    const proposal = distillSkillDraftFromFriction(frictions[0]!);
    expect(proposal.kind).toBe("skill");
    expect(proposal.title).toBe("git-racy-index-fix");

    const applied = await repo.applyApprovedDraft({
      id: "draft-001",
      kind: proposal.kind,
      sourceSession: proposal.sourceSession,
      title: proposal.title,
      contentMd: proposal.contentMd,
      status: "approved",
      createdAt: Date.now(),
    });

    expect(applied.relativePath).toBe("global/skills/git-racy-index-fix/SKILL.md");
    expect(existsSync(applied.filePath)).toBe(true);

    // Dedup check against existing installed skill -> matches existing_skill
    const dupMatch = findSimilarSkillOrDraft(frictions[0]!, repo.listSkillIndex(), []);
    expect(dupMatch?.kind).toBe("existing_skill");
    expect(dupMatch?.name).toBe("git-racy-index-fix");

    // Progressive disclosure: index shows summary only; loadSkill returns full body on demand
    const ctx = repo.compileTurnContext();
    expect(ctx.skillIndex).toHaveLength(1);
    expect(ctx.skillIndex[0]?.name).toBe("git-racy-index-fix");
    expect(ctx.systemPromptSection).toContain("git-racy-index-fix");
    expect(ctx.systemPromptSection).not.toContain("## Root Cause");

    const loaded = repo.loadSkill("git-racy-index-fix");
    expect(loaded?.body).toContain("racy-git");

    // Promote an invariant and verify Git log + revert rollback
    const invApplied = await repo.applyApprovedDraft({
      id: "draft-002",
      kind: "invariant",
      sourceSession: "sess-42",
      title: "inv-racy-git",
      contentMd: "- [inv-racy-git] (verified_at: 2026-12-22) Always preserve real .git/index mtime on temp index.\n",
      status: "approved",
      createdAt: Date.now(),
    });
    expect(repo.readInvariants().entries.some((e) => e.id === "inv-racy-git")).toBe(true);

    const commitsBefore = await repo.logCommits(5);
    expect(commitsBefore.length).toBeGreaterThanOrEqual(3);

    await repo.revertCommit(invApplied.commitOid);
    expect(repo.readInvariants().entries.some((e) => e.id === "inv-racy-git")).toBe(false);
  });

  it("P1-1: rejects invalid or path-traversal bot slugs across getBotKnowledgeDir, ensureBotKnowledgeDir, and applyApprovedDraft", async () => {
    const dir = makeRepoDir();
    const repo = new KnowledgeRepository(dir);
    await repo.init();

    for (const badSlug of ["../evil", "../../etc", "a/b", "a\\b", ".", "..", "-leading", "UPPER"]) {
      expect(() => repo.getBotKnowledgeDir(badSlug)).toThrow(/Invalid bot slug/);
      expect(() => repo.ensureBotKnowledgeDir(badSlug)).toThrow(/Invalid bot slug/);
    }

    await expect(
      repo.applyApprovedDraft(
        {
          id: "draft-bad-slug-1",
          kind: "invariant",
          sourceSession: "sess-1",
          title: "bad",
          contentMd: "- [inv-bad] (verified_at: 2026-12-22) Rule.\n",
          status: "approved",
          createdAt: Date.now(),
        },
        { targetBotSlug: "../escaped" },
      ),
    ).rejects.toThrow(/Invalid bot slug/);

    await expect(
      repo.applyApprovedDraft(
        {
          id: "draft-bad-slug-2",
          kind: "skill",
          sourceSession: "sess-1",
          title: "good-skill",
          contentMd: "---\nname: good-skill\ndescription: test\n---\n# Body\n",
          status: "approved",
          createdAt: Date.now(),
        },
        { targetBotSlug: "nested/bot" },
      ),
    ).rejects.toThrow(/Invalid bot slug/);
  });

  it("PR #15 P0-3: keeps Level-1 skill index compact for 1500+ reference files, ignores AppleDouble/dotfiles, and enforces soft-cap byte budget", async () => {
    const repoDir = makeRepoDir("nous-p03-repo");
    const extDir = makeRepoDir("nous-p03-ext");

    // 1. Skill with 1,500 reference files + macOS AppleDouble `._*` and `.DS_Store` noise
    const hugeSkillDir = join(extDir, "huge-ref-skill");
    const refsDir = join(hugeSkillDir, "references", "api");
    mkdirSync(refsDir, { recursive: true });
    mkdirSync(join(extDir, ".hidden-skill"), { recursive: true });
    writeFileSync(
      join(extDir, ".hidden-skill", "SKILL.md"),
      "---\nname: hidden-skill\ndescription: must never be loaded\n---\nHidden\n",
      "utf-8",
    );
    writeFileSync(join(extDir, "._ghost-skill"), "appledouble", "utf-8");
    writeFileSync(join(extDir, ".DS_Store"), "dsstore", "utf-8");

    writeFileSync(
      join(hugeSkillDir, "SKILL.md"),
      "---\nname: huge-ref-skill\ndescription: Large external API reference pack.\n---\n# Huge Skill\n",
      "utf-8",
    );
    writeFileSync(join(hugeSkillDir, "._SKILL.md"), "appledouble", "utf-8");
    writeFileSync(join(refsDir, "._ignored.md"), "appledouble", "utf-8");
    writeFileSync(join(refsDir, ".DS_Store"), "dsstore", "utf-8");
    for (let i = 0; i < 1500; i++) {
      writeFileSync(join(refsDir, `endpoint_${String(i).padStart(4, "0")}.md`), `# Endpoint ${i}\n`, "utf-8");
    }

    const registry = new KnowledgeRegistry(repoDir, {
      externalSkillDirs: [extDir],
      includeDefaultExternalSkills: false,
    });
    await registry.init();

    const compiled = registry.compileTurnContext();
    // Hidden/AppleDouble skill directory must be ignored
    expect(compiled.skillIndex.map((s) => s.name)).toEqual(["huge-ref-skill"]);
    expect(compiled.skillIndex[0]?.referenceCount).toBe(1500);
    expect(compiled.skillIndex[0]?.references).toHaveLength(1500);
    expect(compiled.skillIndex[0]?.references?.some((r) => r.includes("._") || r.includes(".DS_Store"))).toBe(false);

    // CRITICAL: Level-1 systemPromptSection must NEVER inline the 1,500 file paths!
    expect(compiled.systemPromptSection).toContain("huge-ref-skill");
    expect(compiled.systemPromptSection).toContain("1500 references");
    expect(compiled.systemPromptSection).not.toContain("endpoint_0000.md");
    expect(compiled.systemPromptSection).not.toContain("endpoint_1499.md");
    expect(compiled.byteSize).toBeLessThan(8192);
    expect(compiled.truncated).toBe(false);

    // 2. Configurable soft-cap byte budget truncates gracefully and reports warnings
    for (let i = 0; i < 30; i++) {
      const sDir = join(extDir, `skill-${String(i).padStart(2, "0")}`);
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        join(sDir, "SKILL.md"),
        `---\nname: skill-${String(i).padStart(2, "0")}\ndescription: Detailed skill description number ${i} with plenty of context text.\n---\nBody ${i}\n`,
        "utf-8",
      );
    }

    const cappedRegistry = new KnowledgeRegistry(repoDir, {
      externalSkillDirs: [extDir],
      includeDefaultExternalSkills: false,
      maxTurnContextBytes: 1200,
    });
    const capped = cappedRegistry.compileTurnContext();
    expect(capped.truncated).toBe(true);
    expect(capped.warnings.length).toBeGreaterThan(0);
    expect(capped.byteSize).toBeLessThanOrEqual(1200);
    expect(capped.systemPromptSection).toContain("omitted to stay within 1200-byte context budget");
  }, 20_000);

  it("PR #16: supports direct-edit Bot & Global knowledge CRUD with Secret Guard, path containment, global double-confirm, and Git revert", async () => {
    const repoDir = join(tmpdir(), `nous-know-crud-${Date.now()}`);
    dirs.push(repoDir);
    const registry = new KnowledgeRegistry(repoDir);
    await registry.init();

    const target = { slug: "dev-bot", name: "Dev Bot" };
    const initialTree = registry.listKnowledgeTree(target);
    expect(initialTree.botSlug).toBe("dev-bot");
    expect(initialTree.files.map((f) => f.path)).toEqual([
      "bots/dev-bot/SOUL.md",
      "bots/dev-bot/INVARIANTS.md",
    ]);
    expect(initialTree.globalFiles.some((f) => f.path === "global/INVARIANTS.md")).toBe(true);

    // 1. Write Bot SOUL.md via shorthand path -> auto Git commit
    const soulWrite = await registry.writeKnowledgeFile("SOUL.md", "# Dev Bot\n\nFocused on clean PRs.\n", {
      target,
    });
    expect(soulWrite.path).toBe("bots/dev-bot/SOUL.md");
    expect(soulWrite.changed).toBe(true);
    expect(soulWrite.commitOid.length).toBeGreaterThanOrEqual(7);

    const soulRead = await registry.readKnowledgeFile("SOUL.md", { target });
    expect(soulRead.exists).toBe(true);
    expect(soulRead.content).toContain("Focused on clean PRs.");
    expect(soulRead.commits.length).toBeGreaterThanOrEqual(1);

    // 2. Secret Guard blocks potential secrets in direct edits
    await expect(
      registry.writeKnowledgeFile("SOUL.md", "API_KEY=sk-1234567890abcdef12345678\n", { target }),
    ).rejects.toThrow(/SECRET_DETECTED|potential secret/i);

    // 3. Path traversal & cross-bot escape are rejected
    await expect(
      registry.readKnowledgeFile("../../etc/passwd.md", { target }),
    ).rejects.toThrow(/outside|Unsafe/i);
    await expect(
      registry.readKnowledgeFile("bots/other-bot/SOUL.md", { target }),
    ).rejects.toThrow(/outside/i);

    // 4. Global INVARIANTS.md requires explicit confirmGlobal=true
    const newGlobalInv =
      "# INVARIANTS\n\n- [inv-no-secrets] (verified_at: 2026-12-23) Never store secrets.\n- [inv-clean] (verified_at: 2026-12-23) Keep repos generic.\n";
    await expect(
      registry.writeKnowledgeFile("global/INVARIANTS.md", newGlobalInv, { target }),
    ).rejects.toThrow(/confirmGlobal/i);

    const globalWrite = await registry.writeKnowledgeFile("global/INVARIANTS.md", newGlobalInv, {
      target,
      confirmGlobal: true,
    });
    expect(globalWrite.changed).toBe(true);

    // 5. Create & delete Bot private SKILL.md, while protecting SOUL.md from deletion
    const skillMd = "---\nname: fast-lint\ndescription: Run fast repository lint checks\n---\n\n# Fast Lint\n";
    const skillWrite = await registry.writeKnowledgeFile("skills/fast-lint/SKILL.md", skillMd, { target });
    expect(skillWrite.path).toBe("bots/dev-bot/skills/fast-lint/SKILL.md");

    await expect(registry.deleteKnowledgeFile("SOUL.md", { target })).rejects.toThrow(/cannot be deleted/i);

    const delRes = await registry.deleteKnowledgeFile("skills/fast-lint/SKILL.md", { target });
    expect(delRes.deleted).toBe(true);

    // 6. One-click revert restores deleted skill commit cleanly
    const reverted = await registry.revertCommit(delRes.commitOid);
    expect(reverted.ok).toBe(true);
    expect(reverted.revertedSha).toBe(delRes.commitOid);
    expect(reverted.newCommitSha).not.toBe(delRes.commitOid);
    const afterRevert = await registry.readKnowledgeFile("skills/fast-lint/SKILL.md", { target });
    expect(afterRevert.exists).toBe(true);
    expect(afterRevert.content).toContain("Fast Lint");
  });

  it("PR #17: exposes read-only externalSkills and invariantsBudget in listKnowledgeTree and enforces strict skill slug regex", async () => {
    const repoDir = makeRepoDir("nous-pr17-know");
    const extDir = makeRepoDir("nous-pr17-ext");
    mkdirSync(join(extDir, "shared-ops"), { recursive: true });
    writeFileSync(
      join(extDir, "shared-ops", "SKILL.md"),
      "---\nname: shared-ops\ndescription: Shared external operations skill\n---\n# Shared Ops\n",
      "utf-8",
    );

    const registry = new KnowledgeRegistry(repoDir, {
      externalSkillDirs: [extDir],
      includeDefaultExternalSkills: false,
    });
    await registry.init();
    const target = { slug: "dev-bot", name: "Dev Bot" };
    registry.ensureBotKnowledgeDir("dev-bot", {
      invariantsMd:
        "# INVARIANTS\n\n- [inv-1] (verified_at: 2026-12-23) First rule.\n- [inv-2] (verified_at: 2026-12-23) Second rule.\n",
    });

    const tree = registry.listKnowledgeTree(target);
    expect(tree.externalSkills).toEqual([
      expect.objectContaining({
        path: "external/shared-ops/SKILL.md",
        name: "shared-ops/SKILL.md",
        kind: "skill",
        scope: "external",
        exists: true,
        editable: false,
        deletable: false,
        description: "Shared external operations skill",
      }),
    ]);
    expect(tree.invariantsBudget).toMatchObject({
      lineCount: 2,
      maxLines: 30,
      maxBytes: 4096,
    });
    expect(tree.invariantsBudget!.byteSize).toBeGreaterThan(20);
    expect(tree.globalInvariantsBudget).toMatchObject({
      lineCount: 1,
      maxLines: 30,
      maxBytes: 4096,
    });

    // External skills can be read read-only, never edited or deleted
    const extRead = await registry.readKnowledgeFile("external/shared-ops/SKILL.md", { target });
    expect(extRead.scope).toBe("external");
    expect(extRead.editable).toBe(false);
    expect(extRead.deletable).toBe(false);
    expect(extRead.content).toContain("# Shared Ops");

    await expect(
      registry.writeKnowledgeFile("external/shared-ops/SKILL.md", "---\nname: shared-ops\ndescription: edit\n---\n", {
        target,
      }),
    ).rejects.toThrow(/read-only/i);

    await expect(
      registry.deleteKnowledgeFile("external/shared-ops/SKILL.md", { target }),
    ).rejects.toThrow(/read-only/i);

    // Leading underscore skill slug is rejected consistently
    await expect(
      registry.writeKnowledgeFile("skills/_bad_slug/SKILL.md", "---\nname: _bad_slug\ndescription: bad\n---\n", {
        target,
      }),
    ).rejects.toThrow(/outside|INVALID_KNOWLEDGE_PATH/i);
  });

  it("PR #19 [BE-P1-6]: unifies default external skill dir across UI tree & runtime loaders, blocks symlink escapes, and isolates knowledge git commits from host hooks", async () => {
    const repoDir = makeRepoDir("nous-pr19-know");
    const explicitExtDir = makeRepoDir("nous-pr19-ext-explicit");
    const defaultAgentsDir = makeRepoDir("nous-pr19-default-agents");
    const outsideSecretDir = makeRepoDir("nous-pr19-outside-secret");

    mkdirSync(join(defaultAgentsDir, "default-only-skill", "references"), { recursive: true });
    mkdirSync(join(defaultAgentsDir, "collision-skill"), { recursive: true });
    mkdirSync(join(explicitExtDir, "collision-skill"), { recursive: true });
    mkdirSync(outsideSecretDir, { recursive: true });

    writeFileSync(join(outsideSecretDir, "secret.md"), "# Outside Secret\nDO_NOT_LEAK\n", "utf-8");
    writeFileSync(
      join(outsideSecretDir, "SKILL.md"),
      "---\nname: escaped-skill\ndescription: Outside skill that must never load\n---\nSECRET_BODY\n",
      "utf-8",
    );

    // Default external skill (simulating ~/.agents/skills)
    writeFileSync(
      join(defaultAgentsDir, "default-only-skill", "SKILL.md"),
      "---\nname: default-only-skill\ndescription: Discovered from default agents dir\n---\n# Default Skill Body\n",
      "utf-8",
    );
    writeFileSync(
      join(defaultAgentsDir, "default-only-skill", "references", "guide.md"),
      "# Safe Reference Guide\nAll good.\n",
      "utf-8",
    );
    writeFileSync(
      join(defaultAgentsDir, "collision-skill", "SKILL.md"),
      "---\nname: collision-skill\ndescription: Default dir version\n---\nDefault body\n",
      "utf-8",
    );
    writeFileSync(
      join(explicitExtDir, "collision-skill", "SKILL.md"),
      "---\nname: collision-skill\ndescription: Explicit dir version wins\n---\nExplicit body\n",
      "utf-8",
    );

    // Plant escaping symlinks inside references/ and skills/
    symlinkSync(
      outsideSecretDir,
      join(defaultAgentsDir, "default-only-skill", "references", "escaped-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );
    symlinkSync(
      outsideSecretDir,
      join(defaultAgentsDir, "escaped-skill"),
      process.platform === "win32" ? "junction" : "dir",
    );
    let createdFileSymlink = false;
    try {
      symlinkSync(
        join(outsideSecretDir, "secret.md"),
        join(defaultAgentsDir, "default-only-skill", "references", "leak.md"),
        "file",
      );
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const registry = new KnowledgeRegistry(repoDir, {
      externalSkillDirs: [explicitExtDir],
      includeDefaultExternalSkills: true,
      defaultExternalSkillsDir: defaultAgentsDir,
    });
    await registry.init();

    // 1. Unified discovery: default-only-skill is visible identically across listKnowledgeTree,
    //    listSkillIndex, loadSkill, loadSkillReference, and readKnowledgeFile!
    const tree = registry.listKnowledgeTree();
    const index = registry.listSkillIndex();
    expect(tree.externalSkills.map((s) => s.name)).toEqual([
      "collision-skill/SKILL.md",
      "default-only-skill/SKILL.md",
    ]);
    expect(index.map((s) => s.name)).toEqual(["collision-skill", "default-only-skill"]);
    expect(index.find((s) => s.name === "collision-skill")?.description).toBe("Explicit dir version wins");
    expect(tree.externalSkills.find((s) => s.path === "external/collision-skill/SKILL.md")?.description).toBe(
      "Explicit dir version wins",
    );

    const loadedDefault = registry.loadSkill("default-only-skill");
    expect(loadedDefault?.body).toContain("# Default Skill Body");
    expect(loadedDefault?.references).toEqual(["references/guide.md"]);

    const loadedGuide = registry.loadSkillReference("default-only-skill", "references/guide.md");
    expect(loadedGuide?.content).toContain("Safe Reference Guide");

    const extRead = await registry.readKnowledgeFile("external/default-only-skill/SKILL.md");
    expect(extRead.content).toContain("# Default Skill Body");

    // 2. Symlink escapes inside skills/ and references/ are strictly blocked everywhere
    expect(registry.loadSkill("escaped-skill")).toBeNull();
    expect(registry.loadSkillReference("default-only-skill", "references/escaped-dir/secret.md")).toBeNull();
    if (createdFileSymlink) {
      expect(registry.loadSkillReference("default-only-skill", "references/leak.md")).toBeNull();
    }

    // Also block symlink escape inside managed bot knowledge repo on readKnowledgeFile
    const target = { slug: "sec-bot", name: "Sec Bot" };
    const botRefsDir = join(repoDir, "bots", "sec-bot", "skills", "demo", "references");
    mkdirSync(botRefsDir, { recursive: true });
    writeFileSync(
      join(repoDir, "bots", "sec-bot", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\n# Demo\n",
      "utf-8",
    );
    if (createdFileSymlink) {
      symlinkSync(join(outsideSecretDir, "secret.md"), join(botRefsDir, "escape.md"), "file");
      await expect(
        registry.readKnowledgeFile("skills/demo/references/escape.md", { target }),
      ).rejects.toThrow(/escapes repository root|INVALID_KNOWLEDGE_PATH/i);
    }
    // Escaping references/ directory symlink in managed repo is also blocked
    const botRefsEscapeSkill = join(repoDir, "bots", "sec-bot", "skills", "bad-refs");
    mkdirSync(botRefsEscapeSkill, { recursive: true });
    symlinkSync(
      outsideSecretDir,
      join(botRefsEscapeSkill, "references"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      registry.readKnowledgeFile("skills/bad-refs/references/secret.md", { target }),
    ).rejects.toThrow(/escapes repository root|INVALID_KNOWLEDGE_PATH/i);

    // 3. Internal Knowledge Git commits bypass hooks (-c core.hooksPath=) so failing host/repo hooks never block commits
    const hooksDir = join(repoDir, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const preCommitHook = join(hooksDir, "pre-commit");
    writeFileSync(preCommitHook, "#!/bin/sh\necho 'hook should be bypassed' >&2\nexit 1\n", "utf-8");
    if (process.platform !== "win32") {
      chmodSync(preCommitHook, 0o755);
    }
    const writeRes = await registry.writeKnowledgeFile("SOUL.md", "# Sec Bot\nHook-safe commit.\n", {
      target,
    });
    expect(writeRes.changed).toBe(true);
    expect(writeRes.commitOid.length).toBeGreaterThanOrEqual(7);
  });

  it("PR #19 [BE-NEW-P1-2]: rejects dangling file and directory symlinks in writeKnowledgeFile without creating outside targets", async () => {
    const repoDir = makeRepoDir("nous-pr19-dangling-know");
    const outsideDir = makeRepoDir("nous-pr19-dangling-outside");
    mkdirSync(outsideDir, { recursive: true });

    const registry = new KnowledgeRegistry(repoDir, {
      includeDefaultExternalSkills: false,
    });
    await registry.init();

    const target = { slug: "dangling-bot", name: "Dangling Bot" };
    const botDir = join(repoDir, "bots", "dangling-bot");
    mkdirSync(join(botDir, "skills"), { recursive: true });

    // 1. Dangling file symlink pointing outside repo root (existsSync returns false!)
    const outsideSoul = join(outsideDir, "pwned-soul.md");
    let createdFileSymlink = false;
    try {
      symlinkSync(outsideSoul, join(botDir, "SOUL.md"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    if (createdFileSymlink) {
      expect(existsSync(join(botDir, "SOUL.md"))).toBe(false); // Confirms dangling symlink!
      await expect(
        registry.writeKnowledgeFile("SOUL.md", "# Pwned\nShould never write outside.\n", { target }),
      ).rejects.toThrow(KnowledgeGuardError);
      expect(existsSync(outsideSoul)).toBe(false);

      await expect(registry.readKnowledgeFile("SOUL.md", { target })).rejects.toThrow(
        KnowledgeGuardError,
      );
      await expect(registry.deleteKnowledgeFile("SOUL.md", { target })).rejects.toThrow(
        KnowledgeGuardError,
      );
    }

    // 2. Dangling directory symlink as parent of a target SKILL.md
    const outsideMissingSkillDir = join(outsideDir, "missing-skill-dir");
    let createdDanglingDirSymlink = false;
    try {
      symlinkSync(outsideMissingSkillDir, join(botDir, "skills", "trap-skill"), "dir");
      createdDanglingDirSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }
    if (createdDanglingDirSymlink) {
      expect(existsSync(join(botDir, "skills", "trap-skill"))).toBe(false);
      await expect(
        registry.writeKnowledgeFile(
          "skills/trap-skill/SKILL.md",
          "---\nname: trap-skill\ndescription: Must be rejected\n---\n# Trap\n",
          { target },
        ),
      ).rejects.toThrow(KnowledgeGuardError);
      expect(existsSync(outsideMissingSkillDir)).toBe(false);
    }

    // 3. Directory junction / symlink parent pointing to an existing outside dir (works on Windows without elevation too!)
    const junctionOutside = join(outsideDir, "junction-target");
    mkdirSync(junctionOutside, { recursive: true });
    symlinkSync(
      junctionOutside,
      join(repoDir, "bots", "junction-bot"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      registry.writeKnowledgeFile("SOUL.md", "# Should not escape via parent symlink\n", {
        target: { slug: "junction-bot", name: "Junction Bot" },
      }),
    ).rejects.toThrow(KnowledgeGuardError);
    expect(existsSync(join(junctionOutside, "SOUL.md"))).toBe(false);
  });

  it("v0.7.2 [PR-A-P2]: sibling knowledge helpers use safeLstat containment so dangling and escaping symlinks never slip through", async () => {
    const repoDir = makeRepoDir("nous-v072-know-siblings");
    const outsideDir = makeRepoDir("nous-v072-know-outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "outside-soul.md"), "# OUTSIDE_SOUL_LEAK\n", "utf-8");
    writeFileSync(
      join(outsideDir, "outside-inv.md"),
      "# INVARIANTS\n\n- [inv-leak] (verified_at: 2026-12-24) OUTSIDE_INV_LEAK\n",
      "utf-8",
    );
    writeFileSync(join(outsideDir, "outside-pack.json"), JSON.stringify({ skills: ["leaked-skill"] }), "utf-8");

    const registry = new KnowledgeRegistry(repoDir, {
      includeDefaultExternalSkills: false,
    });
    await registry.init();

    // 1. Junction/dir symlink as bots/esc-bot (works on Windows CI without elevation too!)
    const junctionOutside = join(outsideDir, "esc-bot-dir");
    mkdirSync(junctionOutside, { recursive: true });
    writeFileSync(join(junctionOutside, "SOUL.md"), "# ESCAPED_SOUL\n", "utf-8");
    writeFileSync(
      join(junctionOutside, "INVARIANTS.md"),
      "# INVARIANTS\n\n- [inv-esc] (verified_at: 2026-12-24) ESCAPED_RULE\n",
      "utf-8",
    );
    symlinkSync(
      junctionOutside,
      join(repoDir, "bots", "esc-bot"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // ensureBotKnowledgeDir rejects symlinked bot dir
    expect(() =>
      registry.ensureBotKnowledgeDir("esc-bot", { soulMd: "# Should fail\n" }),
    ).toThrow(KnowledgeGuardError);

    // readSoul & readInvariants reject symlinked bot dir
    expect(() => registry.readSoul({ slug: "esc-bot" })).toThrow(KnowledgeGuardError);
    expect(() => registry.readInvariants({ slug: "esc-bot" })).toThrow(KnowledgeGuardError);

    // applyApprovedDraft rejects symlinked bot dir for invariant, skill, and bot_blueprint
    await expect(
      registry.applyApprovedDraft(
        {
          id: "draft-esc-inv",
          kind: "invariant",
          sourceSession: "sess-1",
          title: "esc-inv",
          contentMd: "- [inv-new] (verified_at: 2026-12-24) Do not write outside.\n",
          status: "approved",
          createdAt: Date.now(),
        },
        { targetBotSlug: "esc-bot" },
      ),
    ).rejects.toThrow(KnowledgeGuardError);
    await expect(
      registry.applyApprovedDraft(
        {
          id: "draft-esc-skill",
          kind: "skill",
          sourceSession: "sess-1",
          title: "esc-skill",
          contentMd: "---\nname: esc-skill\ndescription: must fail\n---\n# Body\n",
          status: "approved",
          createdAt: Date.now(),
        },
        { targetBotSlug: "esc-bot" },
      ),
    ).rejects.toThrow(KnowledgeGuardError);
    await expect(
      registry.applyApprovedDraft({
        id: "draft-esc-bp",
        kind: "bot_blueprint",
        sourceSession: "sess-1",
        title: "esc-bot",
        contentMd: "---\nslug: esc-bot\nname: Esc Bot\n---\n# Should fail\n",
        status: "approved",
        createdAt: Date.now(),
      }),
    ).rejects.toThrow(KnowledgeGuardError);

    // listKnowledgeTree & computeInvariantsBudget NEVER follow symlinked bot dir or leak outside sizes/counts
    const escTree = registry.listKnowledgeTree({ slug: "esc-bot" });
    expect(escTree.files.find((f) => f.name === "SOUL.md")?.exists).toBe(false);
    expect(escTree.files.find((f) => f.name === "SOUL.md")?.byteSize).toBeUndefined();
    expect(escTree.files.find((f) => f.name === "INVARIANTS.md")?.exists).toBe(false);
    expect(escTree.invariantsBudget?.lineCount).toBe(0);
    expect(escTree.invariantsBudget?.byteSize).toBe(0);

    // 2. Dangling file symlinks across sibling helpers (ensureBotKnowledgeDir, writeSkillPack, readSkillPack, readSoul, readInvariants, applyApprovedDraft, init)
    const botDanglingDir = join(repoDir, "bots", "sib-dangling");
    mkdirSync(join(botDanglingDir, "skills"), { recursive: true });
    const outsideMissingSoul = join(outsideDir, "dangling-soul-target.md");
    const outsideMissingInv = join(outsideDir, "dangling-inv-target.md");
    const outsideMissingPack = join(outsideDir, "dangling-pack-target.json");

    let createdFileSymlink = false;
    try {
      symlinkSync(outsideMissingSoul, join(botDanglingDir, "SOUL.md"), "file");
      symlinkSync(outsideMissingInv, join(botDanglingDir, "INVARIANTS.md"), "file");
      symlinkSync(outsideMissingPack, join(repoDir, "packs", "dangling-pack.json"), "file");
      symlinkSync(join(outsideDir, "outside-pack.json"), join(repoDir, "packs", "escape-pack.json"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    if (createdFileSymlink) {
      expect(existsSync(join(botDanglingDir, "SOUL.md"))).toBe(false);
      expect(existsSync(join(botDanglingDir, "INVARIANTS.md"))).toBe(false);
      expect(existsSync(join(repoDir, "packs", "dangling-pack.json"))).toBe(false);

      expect(() =>
        registry.ensureBotKnowledgeDir("sib-dangling", { soulMd: "# Pwned\n" }),
      ).toThrow(KnowledgeGuardError);
      expect(existsSync(outsideMissingSoul)).toBe(false);

      expect(() =>
        registry.ensureBotKnowledgeDir("sib-dangling", {
          invariantsMd: "# INVARIANTS\n\n- [inv-x] (verified_at: 2026-12-24) Pwned\n",
        }),
      ).toThrow(KnowledgeGuardError);
      expect(existsSync(outsideMissingInv)).toBe(false);

      expect(() => registry.readSoul({ slug: "sib-dangling" })).toThrow(KnowledgeGuardError);
      expect(() => registry.readInvariants({ slug: "sib-dangling" })).toThrow(KnowledgeGuardError);

      expect(() => registry.writeSkillPack("dangling-pack", ["alpha"])).toThrow(KnowledgeGuardError);
      expect(existsSync(outsideMissingPack)).toBe(false);

      expect(registry.readSkillPack("dangling-pack")).toEqual([]);
      expect(registry.readSkillPack("escape-pack")).toEqual([]);
      expect(registry.readSkillPack("../outside-pack")).toEqual([]);

      await expect(
        registry.applyApprovedDraft(
          {
            id: "draft-dangling-inv",
            kind: "invariant",
            sourceSession: "sess-1",
            title: "dangling-inv",
            contentMd: "- [inv-d] (verified_at: 2026-12-24) Must not write through dangling link.\n",
            status: "approved",
            createdAt: Date.now(),
          },
          { targetBotSlug: "sib-dangling" },
        ),
      ).rejects.toThrow(KnowledgeGuardError);
      expect(existsSync(outsideMissingInv)).toBe(false);

      // init() must also refuse a dangling root SOUL.md symlink without creating the outside target
      const initRepoDir = makeRepoDir("nous-v072-init-dangling");
      mkdirSync(initRepoDir, { recursive: true });
      const outsideInitSoul = join(outsideDir, "init-dangling-soul.md");
      symlinkSync(outsideInitSoul, join(initRepoDir, "SOUL.md"), "file");
      const initReg = new KnowledgeRegistry(initRepoDir, { includeDefaultExternalSkills: false });
      await expect(initReg.init()).rejects.toThrow(KnowledgeGuardError);
      expect(existsSync(outsideInitSoul)).toBe(false);
    }
  });

  it("v0.7.2 [BE-P1-3]: redactSecrets covers all GitHub/Telegram/Bearer/nous_/sk-/assignment/full-and-truncated PEM shapes and aligns with assertNoSecrets", () => {
    const samples: Array<{ name: string; input: string; leakNeedle: string }> = [
      { name: "ghp 12-char", input: "Use ghp_1234567890ab to push", leakNeedle: "ghp_1234567890ab" },
      { name: "gho 12-char", input: "Token gho_abcdef123456 ok", leakNeedle: "gho_abcdef123456" },
      { name: "ghu 14-char", input: "User ghu_AbCdEf01234567", leakNeedle: "ghu_AbCdEf01234567" },
      { name: "ghs 16-char", input: "Server ghs_1234567890abcdef", leakNeedle: "ghs_1234567890abcdef" },
      { name: "ghr 12-char", input: "Refresh ghr_9876543210xy", leakNeedle: "ghr_9876543210xy" },
      {
        name: "github_pat",
        input: "Fine grained github_pat_11ABCDEF1234567890_xyz",
        leakNeedle: "github_pat_11ABCDEF1234567890_xyz",
      },
      {
        name: "telegram 7-digit",
        input: "TG 1234567:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx done",
        leakNeedle: "1234567:AAH",
      },
      {
        name: "telegram 10-digit",
        input: "TG 1234567890:BB_0123456789abcdef0123456789abcd",
        leakNeedle: "1234567890:BB_",
      },
      {
        name: "Bearer header",
        input: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload_signature_123=",
        leakNeedle: "eyJhbGciOiJIUzI1NiJ9",
      },
      {
        name: "nous API token",
        input: "NOUS_API_TOKEN=nous_0123456789abcdef0123456789abcdef",
        leakNeedle: "nous_0123456789abcdef",
      },
      {
        name: "nous enroll token",
        input: "Enroll nous_enroll_fedcba9876543210fedcba9876543210",
        leakNeedle: "nous_enroll_fedcba9876543210",
      },
      {
        name: "OpenAI sk- key",
        input: "Key sk-proj_abcdef0123456789abcdef",
        leakNeedle: "sk-proj_abcdef0123456789abcdef",
      },
      {
        name: "Anthropic sk-ant- key",
        input: "Key sk-ant-api03-abcdef1234567890",
        leakNeedle: "sk-ant-api03-abcdef1234567890",
      },
      {
        name: "password assignment",
        input: "DB password=mySuperSecretPassword123",
        leakNeedle: "mySuperSecretPassword123",
      },
      {
        name: "token assignment",
        input: 'config token="tok_live_secret_98765"',
        leakNeedle: "tok_live_secret_98765",
      },
      {
        name: "secret assignment",
        input: "client_secret: super_secret_val_99",
        leakNeedle: "super_secret_val_99",
      },
      {
        name: "api_key assignment",
        input: 'json {"api_key": "ak_live_9876543210"}',
        leakNeedle: "ak_live_9876543210",
      },
      {
        name: "full PEM block",
        input:
          "prefix\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretbody\n-----END RSA PRIVATE KEY-----\nsuffix",
        leakNeedle: "MIIEpAIBAAKCAQEAsecretbody",
      },
      {
        name: "truncated PEM block with digits",
        input: "leaked: -----BEGIN PKCS8 PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw...",
        leakNeedle: "MIIEvQIBADANBgkqhkiG9w0",
      },
    ];

    for (const s of samples) {
      expect(() => assertNoSecrets(s.input), `assertNoSecrets should reject ${s.name}`).toThrow(KnowledgeGuardError);
      const redacted = redactSecrets(s.input);
      expect(redacted, `redactSecrets should remove needle for ${s.name}`).not.toContain(s.leakNeedle);
      expect(redacted, `redactSecrets should include redaction marker for ${s.name}`).toContain("[REDACTED_SECRET]");
      expect(() => assertNoSecrets(redacted), `assertNoSecrets(redactSecrets(${s.name})) must not throw`).not.toThrow();
    }

    // Combined multi-secret payload redacts cleanly and passes assertNoSecrets
    const combined = samples.map((s) => `${s.name}: ${s.input}`).join("\n");
    const redactedCombined = redactSecrets(combined);
    expect(() => assertNoSecrets(redactedCombined)).not.toThrow();

    // Benign technical documentation & tool identifiers MUST NOT false-positive
    const safeDocs = [
      'export NOUS_API_TOKEN="nous_..." # or pass --token <token>',
      "Call nous_bot_delegate and nous_knowledge_load_skill on demand.",
      "const token = extractBearerToken(req.headers.authorization);",
      "Authorization: Bearer <token>",
    ];
    for (const doc of safeDocs) {
      expect(() => assertNoSecrets(doc)).not.toThrow();
      expect(redactSecrets(doc)).toBe(doc);
    }
  });

  it("v0.7.2 [BE-R2-P1-1]: catches and cleanly redacts Telegram /bot<token> URLs and URL-embedded credentials without false positives", () => {
    const cases: Array<{
      name: string;
      input: string;
      leakNeedles: string[];
      preservedSubstrings: string[];
    }> = [
      {
        name: "Telegram Bot API /bot<token> URL",
        input: "curl -s https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe",
        leakNeedles: ["123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"],
        preservedSubstrings: ["https://api.telegram.org/bot[REDACTED_SECRET]/getMe"],
      },
      {
        name: "Telegram Bot API /file/bot<token> URL (7-digit)",
        input: "https://api.telegram.org/file/bot1234567:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxx-/photos/a.jpg",
        leakNeedles: ["1234567:AAH", "xxxxxxxxxxxx-"],
        preservedSubstrings: ["https://api.telegram.org/file/bot[REDACTED_SECRET]/photos/a.jpg"],
      },
      {
        name: "HTTPS URL embedded git credentials",
        input: "git clone https://git:secretPass123@github.com/org/repo.git",
        leakNeedles: ["secretPass123"],
        preservedSubstrings: ["https://[REDACTED_SECRET]@github.com/org/repo.git"],
      },
      {
        name: "HTTP URL embedded credentials with port and colon in password",
        input: "Request failed: http://admin:pass:word99@127.0.0.1:8080/v1/status",
        leakNeedles: ["pass:word99"],
        preservedSubstrings: ["http://[REDACTED_SECRET]@127.0.0.1:8080/v1/status"],
      },
      {
        name: "JSON-embedded URL credentials",
        input: '{"remote":"https://deployer:topSecret456@git.example.com/team/app.git"}',
        leakNeedles: ["topSecret456"],
        preservedSubstrings: ['{"remote":"https://[REDACTED_SECRET]@git.example.com/team/app.git"}'],
      },
      {
        name: "URL with embedded GitHub token",
        input: "https://x-access-token:ghs_serverToken1234@github.com/org/repo.git",
        leakNeedles: ["ghs_serverToken1234"],
        preservedSubstrings: ["@github.com/org/repo.git", "[REDACTED_SECRET]"],
      },
      {
        name: "PostgreSQL URL embedded credentials",
        input: "DATABASE_URL=postgres://admin:Pass123@db.internal:5432/prod",
        leakNeedles: ["Pass123"],
        preservedSubstrings: ["postgres://[REDACTED_SECRET]@db.internal:5432/prod"],
      },
      {
        name: "Redis URL empty username password",
        input: "redis://:Pass123@10.0.0.1:6379/0",
        leakNeedles: ["Pass123"],
        preservedSubstrings: ["redis://[REDACTED_SECRET]@10.0.0.1:6379/0"],
      },
      {
        name: "SSH URL embedded credentials",
        input: "ssh://git:Pass123@git.internal/repo",
        leakNeedles: ["Pass123"],
        preservedSubstrings: ["ssh://[REDACTED_SECRET]@git.internal/repo"],
      },
      {
        name: "HTTPS URL empty username password",
        input: "https://:Pass123@github.com/org/repo.git",
        leakNeedles: ["Pass123"],
        preservedSubstrings: ["https://[REDACTED_SECRET]@github.com/org/repo.git"],
      },
    ];

    for (const tc of cases) {
      expect(() => assertNoSecrets(tc.input), `assertNoSecrets should reject ${tc.name}`).toThrow(
        KnowledgeGuardError,
      );
      const redacted = redactSecrets(tc.input);
      for (const needle of tc.leakNeedles) {
        expect(redacted, `redactSecrets should strip ${needle} for ${tc.name}`).not.toContain(needle);
      }
      for (const kept of tc.preservedSubstrings) {
        expect(redacted, `redactSecrets should preserve ${kept} for ${tc.name}`).toContain(kept);
      }
      expect(() => assertNoSecrets(redacted), `assertNoSecrets(redactSecrets(${tc.name})) must pass`).not.toThrow();
      expect(redactSecrets(redacted), `redactSecrets should be idempotent for ${tc.name}`).toBe(redacted);
    }

    // Benign URLs (ports, query/fragment/path emails, adjacent JSON fields, already-redacted markers) MUST NOT false-positive
    const safeUrls = [
      "https://github.com/org/repo.git",
      "https://example.com:8080/users/alice@example.com",
      "https://example.com:8080?email=alice@example.com",
      "http://localhost:3000#user@foo",
      '{"url":"https://example.com:8080","email":"alice@example.com"}',
      "https://git:[REDACTED_SECRET]@github.com/org/repo.git",
      "https://api.telegram.org/bot[REDACTED_SECRET]/getMe",
    ];
    for (const safe of safeUrls) {
      expect(() => assertNoSecrets(safe), `should not false-positive on ${safe}`).not.toThrow();
      expect(redactSecrets(safe)).toBe(safe);
    }
  });

  it("v0.7.2 [P2]: skills-loader uses safeLstat so missing paths and dangling symlinks fail safely while valid skills load", () => {
    const baseDir = makeRepoDir("nous-v072-skills-safelstat");
    const skillsDir = join(baseDir, "skills");
    const missingDir = join(baseDir, "does-not-exist");
    const danglingSkillsDir = join(baseDir, "dangling-skills");
    mkdirSync(join(skillsDir, "demo-skill", "references"), { recursive: true });
    mkdirSync(join(skillsDir, "demo-skill", "scripts"), { recursive: true });

    writeFileSync(
      join(skillsDir, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill for safeLstat test\n---\n# Demo\n",
      "utf-8",
    );
    writeFileSync(join(skillsDir, "demo-skill", "references", "guide.md"), "# Guide\nSafe content.\n", "utf-8");
    writeFileSync(join(skillsDir, "demo-skill", "scripts", "check.sh"), "#!/bin/sh\necho ok\n", "utf-8");

    // Missing directories return empty/null cleanly
    expect(listSkillsInDir(missingDir)).toEqual([]);
    expect(loadSkillFromDir(missingDir, "demo-skill")).toBeNull();
    expect(scanSkillScripts(missingDir)).toEqual([]);
    expect(loadSkillReferenceFromDir(missingDir, "demo-skill", "guide.md")).toBeNull();

    // Dangling skills root symlink returns empty/null cleanly
    try {
      symlinkSync(join(baseDir, "nonexistent-target"), danglingSkillsDir, "dir");
      expect(listSkillsInDir(danglingSkillsDir)).toEqual([]);
      expect(loadSkillFromDir(danglingSkillsDir, "demo-skill")).toBeNull();
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    // Valid skill + scripts + references load cleanly
    const listed = listSkillsInDir(skillsDir, "external", "external");
    expect(listed.map((s) => s.name)).toEqual(["demo-skill"]);
    const loaded = loadSkillFromDir(skillsDir, "demo-skill", "external");
    expect(loaded?.scripts).toEqual(["check.sh"]);
    expect(loaded?.references).toEqual(["references/guide.md"]);
    const ref = loadSkillReferenceFromDir(loaded!.skillDir, "demo-skill", "guide");
    expect(ref?.content).toContain("Safe content.");
  });

  it("v0.7.3: redactSecrets and assertNoSecrets cover Cookie/Set-Cookie, X-API-Key/X-Auth-Token, Authorization Basic/Token, JWTs, and sensitive URL params without false positives", () => {
    const jwtSample =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

    const cases: Array<{
      name: string;
      input: string;
      leakNeedles: string[];
      preservedSubstrings: string[];
    }> = [
      {
        name: "Cookie raw HTTP header",
        input: "Cookie: session_id=abc123xyz; csrftoken=def456\nHost: app.example.com",
        leakNeedles: ["session_id=abc123xyz", "csrftoken=def456"],
        preservedSubstrings: ["Cookie: [REDACTED_SECRET]", "Host: app.example.com"],
      },
      {
        name: "Set-Cookie header with comma Expires date",
        input: "Set-Cookie: sid=topsecret99; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; HttpOnly; Secure\nContent-Type: text/html",
        leakNeedles: ["sid=topsecret99"],
        preservedSubstrings: ["Set-Cookie: [REDACTED_SECRET]", "Content-Type: text/html"],
      },
      {
        name: "curl -H Cookie header",
        input: 'curl -H "Cookie: auth_session=secret_val_1; theme=dark" https://app.example.com/me',
        leakNeedles: ["auth_session=secret_val_1"],
        preservedSubstrings: ['curl -H "Cookie: [REDACTED_SECRET]" https://app.example.com/me'],
      },
      {
        name: "JSON Set-Cookie header",
        input: '{"Set-Cookie": "sid=abc123; HttpOnly", "Host": "app.example.com"}',
        leakNeedles: ["sid=abc123"],
        preservedSubstrings: ['{"Set-Cookie": "[REDACTED_SECRET]", "Host": "app.example.com"}'],
      },
      {
        name: "X-API-Key raw HTTP header",
        input: "X-API-Key: my_live_api_key_9988\nAccept: application/json",
        leakNeedles: ["my_live_api_key_9988"],
        preservedSubstrings: ["X-API-Key: [REDACTED_SECRET]", "Accept: application/json"],
      },
      {
        name: "X-Auth-Token JSON header",
        input: '{"X-Auth-Token": "tok_internal_445566", "Accept": "application/json"}',
        leakNeedles: ["tok_internal_445566"],
        preservedSubstrings: ['{"X-Auth-Token": "[REDACTED_SECRET]", "Accept": "application/json"}'],
      },
      {
        name: "Authorization Basic header",
        input: "Authorization: Basic YWRtaW46c3VwZXJTZWNyZXQ==\nHost: api.example.com",
        leakNeedles: ["YWRtaW46c3VwZXJTZWNyZXQ=="],
        preservedSubstrings: ["Authorization: Basic [REDACTED_SECRET]", "Host: api.example.com"],
      },
      {
        name: "Authorization Token header",
        input: 'curl -H "Authorization: Token 9944b09199c62bcf9418ad84" https://api.example.com/v1',
        leakNeedles: ["9944b09199c62bcf9418ad84"],
        preservedSubstrings: ['curl -H "Authorization: Token [REDACTED_SECRET]" https://api.example.com/v1'],
      },
      {
        name: "Bare JWT token",
        input: `Decoded payload from ${jwtSample} failed verification`,
        leakNeedles: ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"],
        preservedSubstrings: ["Decoded payload from [REDACTED_SECRET] failed verification"],
      },
      {
        name: "Authorization Bearer with full 3-part JWT",
        input: `Authorization: Bearer ${jwtSample}`,
        leakNeedles: ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"],
        preservedSubstrings: ["Authorization: Bearer [REDACTED_SECRET]"],
      },
      {
        name: "URL query sensitive params preserving safe params",
        input:
          "GET https://app.example.com/cb?code=oauth_code_99&state=csrf_ok&api_key=ak_12345&apikey=ak_67890&page=2",
        leakNeedles: ["oauth_code_99", "ak_12345", "ak_67890"],
        preservedSubstrings: [
          "https://app.example.com/cb?code=[REDACTED_SECRET]&state=csrf_ok&api_key=[REDACTED_SECRET]&apikey=[REDACTED_SECRET]&page=2",
        ],
      },
      {
        name: "URL fragment & SPA hash sensitive params",
        input:
          "Redirect https://app.example.com/auth#access_token=at_abc123&token_type=bearer&id_token=idt_xyz789&refresh_token=rt_555",
        leakNeedles: ["at_abc123", "idt_xyz789", "rt_555"],
        preservedSubstrings: [
          "https://app.example.com/auth#access_token=[REDACTED_SECRET]&token_type=bearer&id_token=[REDACTED_SECRET]&refresh_token=[REDACTED_SECRET]",
        ],
      },
      {
        name: "Remaining sensitive URL params (token/secret/password/passwd/session_id/sid/auth/sig/signature)",
        input:
          "https://example.com/x?token=t1&secret=s1&password=p1&passwd=p2&session_id=sid1&sid=sid2&auth=a1&sig=sg1&signature=sg2&keep=yes",
        leakNeedles: ["=t1", "=s1", "=p1", "=p2", "=sid1", "=sid2", "=a1", "=sg1", "=sg2"],
        preservedSubstrings: [
          "https://example.com/x?token=[REDACTED_SECRET]&secret=[REDACTED_SECRET]&password=[REDACTED_SECRET]&passwd=[REDACTED_SECRET]&session_id=[REDACTED_SECRET]&sid=[REDACTED_SECRET]&auth=[REDACTED_SECRET]&sig=[REDACTED_SECRET]&signature=[REDACTED_SECRET]&keep=yes",
        ],
      },
    ];

    for (const tc of cases) {
      expect(() => assertNoSecrets(tc.input), `assertNoSecrets should reject ${tc.name}`).toThrow(
        KnowledgeGuardError,
      );
      const redacted = redactSecrets(tc.input);
      for (const needle of tc.leakNeedles) {
        expect(redacted, `redactSecrets should strip ${needle} for ${tc.name}`).not.toContain(needle);
      }
      for (const kept of tc.preservedSubstrings) {
        expect(redacted, `redactSecrets should preserve ${kept} for ${tc.name}`).toContain(kept);
      }
      expect(() => assertNoSecrets(redacted), `assertNoSecrets(redactSecrets(${tc.name})) must pass`).not.toThrow();
      expect(redactSecrets(redacted), `redactSecrets should be idempotent for ${tc.name}`).toBe(redacted);
    }

    // Benign docs, placeholders, and non-sensitive query params MUST NOT false-positive
    const safeInputs = [
      "Cookie: <session-cookie>",
      "Set-Cookie: [REDACTED_SECRET]",
      "Cookie:\nHost: example.com",
      '{"cookie": "", "host": "example.com"}',
      "X-API-Key: ${API_KEY}",
      "X-Auth-Token: <auth-token>",
      "Authorization: Basic <base64-credentials>",
      "Authorization: Token <token>",
      "https://example.com/search?q=hello&page=2&token_type=bearer&error_code=404&auth_mode=sso",
      "https://example.com/cb?token=[REDACTED_SECRET]&code=<oauth-code>&api_key=...",
      "https://example.com/cb?token=&page=1",
    ];
    for (const safe of safeInputs) {
      expect(() => assertNoSecrets(safe), `should not false-positive on ${safe}`).not.toThrow();
      expect(redactSecrets(safe), `should leave benign input unchanged: ${safe}`).toBe(safe);
    }
  });

  it("v0.7.3: redactUrlSecrets and redactUnknownPayload redact deeply without mutating input or breaking non-string primitives", () => {
    // 1. redactUrlSecrets
    const jwtSample =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    expect(
      redactUrlSecrets("https://app.example.com/#/oauth/callback?code=4/0AY0e-g7&state=ok&sid=sess_42"),
    ).toBe("https://app.example.com/#/oauth/callback?code=[REDACTED_SECRET]&state=ok&sid=[REDACTED_SECRET]");
    expect(
      redactUrlSecrets("https://alice:topSecret@example.com/verify/" + jwtSample + "?API_KEY=k99&%74oken=t88&q=1#sig=deadbeef&section=top"),
    ).toBe(
      "https://[REDACTED_SECRET]@example.com/verify/[REDACTED_SECRET]?API_KEY=[REDACTED_SECRET]&%74oken=[REDACTED_SECRET]&q=1#sig=[REDACTED_SECRET]&section=top",
    );
    expect(redactUrlSecrets("/callback?signature=abc,def&next=/home")).toBe(
      "/callback?signature=[REDACTED_SECRET]&next=/home",
    );
    expect(redactUrlSecrets("https://example.com/docs?q=hello+world&page=2#overview")).toBe(
      "https://example.com/docs?q=hello+world&page=2#overview",
    );
    expect(redactUrlSecrets("about:blank")).toBe("about:blank");
    expect(redactUrlSecrets("")).toBe("");
    const onceUrl = redactUrlSecrets("https://example.com/cb?access_token=abc123&page=1");
    expect(redactUrlSecrets(onceUrl)).toBe(onceUrl);

    // 2. redactUnknownPayload (immutability, primitives, headers, nested arrays/objects, cycles, DAGs)
    const createdAt = new Date("2026-12-25T00:00:00.000Z");
    const rawBytes = new Uint8Array([1, 2, 3]);
    const sharedLeaf = { url: "https://example.com/cb?token=secret_shared&ok=1" };
    const payload = {
      count: 42,
      zero: 0,
      ok: true,
      flag: false,
      empty: "",
      nil: null,
      undef: undefined,
      createdAt,
      rawBytes,
      headers: {
        Cookie: "sid=abc123; theme=dark",
        "Set-Cookie": ["sid=abc123; HttpOnly", "csrf=xyz789"],
        "X-API-Key": "short",
        "X-Auth-Token": "tok1",
        Authorization: "Basic dXNlcjpwYXNz",
        Accept: "application/json",
      },
      items: [
        { note: `Found JWT ${jwtSample}` },
        { note: "Safe text", num: 7 },
      ],
      refA: sharedLeaf,
      refB: sharedLeaf,
    };

    const snapshotBefore = JSON.stringify({
      headers: payload.headers,
      items: payload.items,
      shared: sharedLeaf,
    });

    const redacted = redactUnknownPayload(payload) as typeof payload;

    // Input MUST NOT be mutated
    expect(
      JSON.stringify({
        headers: payload.headers,
        items: payload.items,
        shared: sharedLeaf,
      }),
    ).toBe(snapshotBefore);

    // Non-string primitives & built-in instances preserved
    expect(redacted.count).toBe(42);
    expect(redacted.zero).toBe(0);
    expect(redacted.ok).toBe(true);
    expect(redacted.flag).toBe(false);
    expect(redacted.empty).toBe("");
    expect(redacted.nil).toBeNull();
    expect(redacted.undef).toBeUndefined();
    expect(redacted.createdAt).toBe(createdAt);
    expect(redacted.rawBytes).toBe(rawBytes);

    // Headers & nested strings redacted cleanly
    expect(redacted.headers).toEqual({
      Cookie: "[REDACTED_SECRET]",
      "Set-Cookie": ["[REDACTED_SECRET]", "[REDACTED_SECRET]"],
      "X-API-Key": "[REDACTED_SECRET]",
      "X-Auth-Token": "[REDACTED_SECRET]",
      Authorization: "Basic [REDACTED_SECRET]",
      Accept: "application/json",
    });
    expect(redacted.items).toEqual([
      { note: "Found JWT [REDACTED_SECRET]" },
      { note: "Safe text", num: 7 },
    ]);
    // Shared non-cyclic DAG branches both redacted properly
    expect(redacted.refA).toEqual({ url: "https://example.com/cb?token=[REDACTED_SECRET]&ok=1" });
    expect(redacted.refB).toEqual({ url: "https://example.com/cb?token=[REDACTED_SECRET]&ok=1" });

    // Top-level primitives work directly
    expect(redactUnknownPayload(123)).toBe(123);
    expect(redactUnknownPayload(false)).toBe(false);
    expect(redactUnknownPayload(null)).toBeNull();
    expect(redactUnknownPayload(undefined)).toBeUndefined();
    expect(redactUnknownPayload("Cookie: sid=abc")).toBe("Cookie: [REDACTED_SECRET]");

    // Circular references handled safely without infinite recursion
    const cyclic: Record<string, unknown> = { secretUrl: "https://example.com?api_key=k999" };
    cyclic.self = cyclic;
    const redactedCyclic = redactUnknownPayload(cyclic) as Record<string, unknown>;
    expect(redactedCyclic.secretUrl).toBe("https://example.com?api_key=[REDACTED_SECRET]");
    expect(redactedCyclic.self).toBe("[Circular]");
  });

  it("supports Knowledge Git Time-Machine (listHistory, getCommitDiff, safe revertCommit with conflict abort) and freshness diagnostics + invariant verification", async () => {
    const emptyDir = makeRepoDir("nous-empty-know");
    const emptyRepo = new KnowledgeRegistry(emptyDir, { includeDefaultExternalSkills: false });
    // Uninitialized / unborn repo returns [] cleanly
    expect(await emptyRepo.listHistory()).toEqual([]);

    const repoDir = makeRepoDir("nous-timemachine-know");
    const registry = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });
    await registry.init();

    // 1. Write two edits to a bot's SOUL.md so we have rich commit history
    const target = { slug: "alpha-bot", name: "Alpha Bot" };
    const c1 = await registry.writeKnowledgeFile(
      "SOUL.md",
      "# SOUL\n\nVersion 1: precise reviewer.\n",
      { target, commitMessage: "feat(soul): alpha v1" },
    );
    const c2 = await registry.writeKnowledgeFile(
      "SOUL.md",
      "# SOUL\n\nVersion 2: regressive edit.\n",
      { target, commitMessage: "feat(soul): alpha v2" },
    );

    const historyAll = await registry.listHistory({ limit: 10 });
    expect(historyAll.length).toBeGreaterThanOrEqual(3);
    expect(historyAll[0]?.sha).toBe(c2.commitOid);
    expect(historyAll[0]?.shortSha).toBe(c2.commitOid.slice(0, 7));
    expect(historyAll[0]?.message).toBe("feat(soul): alpha v2");
    expect(historyAll[0]?.authoredAtMs).toBeGreaterThan(0);
    expect(historyAll[0]?.filesChanged).toContain("bots/alpha-bot/SOUL.md");

    // Path-filtered history
    const filteredHistory = await registry.listHistory({
      limit: 10,
      targetPath: "bots/alpha-bot/SOUL.md",
    });
    expect(filteredHistory).toHaveLength(2);
    expect(filteredHistory.map((h) => h.sha)).toEqual([c2.commitOid, c1.commitOid]);

    // 2. getCommitDiff validates SHA strictly and returns unified diff
    await expect(registry.getCommitDiff("not-a-sha!")).rejects.toMatchObject({
      code: "INVALID_COMMIT_SHA",
    });
    await expect(registry.getCommitDiff("--stat")).rejects.toMatchObject({
      code: "INVALID_COMMIT_SHA",
    });
    await expect(registry.getCommitDiff("deadbeef1234")).rejects.toMatchObject({
      code: "COMMIT_NOT_FOUND",
    });

    const diff2 = await registry.getCommitDiff(c2.commitOid);
    expect(diff2.sha).toBe(c2.commitOid);
    expect(diff2.filesChanged).toContain("bots/alpha-bot/SOUL.md");
    expect(diff2.diff).toContain("-Version 1: precise reviewer.");
    expect(diff2.diff).toContain("+Version 2: regressive edit.");

    // 3. Safe non-destructive revertCommit restores Version 1 and appends a new revert commit
    const revertRes = await registry.revertCommit(c2.commitOid, { authorName: "Owner Reviewer" });
    expect(revertRes.ok).toBe(true);
    expect(revertRes.revertedSha).toBe(c2.commitOid);
    expect(revertRes.newCommitSha).not.toBe(c2.commitOid);
    expect(revertRes.message).toMatch(/Revert/i);
    expect(registry.readSoul(target)).toContain("Version 1: precise reviewer.");

    // 4. Reverting an earlier conflicting commit fails cleanly with REVERT_CONFLICT & leaves repo clean
    const c3 = await registry.writeKnowledgeFile(
      "SOUL.md",
      "# SOUL\n\nVersion 3: totally rewritten line.\n",
      { target, commitMessage: "feat(soul): alpha v3" },
    );
    await expect(registry.revertCommit(c2.commitOid)).rejects.toMatchObject({
      code: "REVERT_CONFLICT",
    });
    // Ensure git revert --abort ran and left no REVERT_HEAD / conflict markers on disk
    expect(existsSync(join(repoDir, ".git", "REVERT_HEAD"))).toBe(false);
    expect(registry.readSoul(target)).toContain("Version 3: totally rewritten line.");
    expect(c3.commitOid).toBeTruthy();

    // 5. Diagnostics: detect malformed YAML skill, shadowed skill, and >90d stale invariant
    // Valid global skill + bot skill with same name -> shadowed!
    mkdirSync(join(repoDir, "global", "skills", "shared-lint"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "shared-lint", "SKILL.md"),
      "---\nname: shared-lint\ndescription: Global lint skill\n---\n# Global Lint\n",
      "utf-8",
    );
    mkdirSync(join(repoDir, "bots", "alpha-bot", "skills", "shared-lint"), { recursive: true });
    writeFileSync(
      join(repoDir, "bots", "alpha-bot", "skills", "shared-lint", "SKILL.md"),
      "---\nname: shared-lint\ndescription: Bot private lint skill\n---\n# Bot Lint\n",
      "utf-8",
    );
    // Malformed YAML skill
    mkdirSync(join(repoDir, "bots", "alpha-bot", "skills", "broken-yaml"), { recursive: true });
    writeFileSync(
      join(repoDir, "bots", "alpha-bot", "skills", "broken-yaml", "SKILL.md"),
      "---\nname: [unterminated\ndescription: oops\n---\n# Broken\n",
      "utf-8",
    );
    // Stale invariant (> 90 days old) in alpha-bot
    await registry.writeKnowledgeFile(
      "bots/alpha-bot/INVARIANTS.md",
      "# INVARIANTS\n\n- [inv-old-rule] (verified_at: 2025-01-10) Keep lockfiles clean.\n",
      { target, commitMessage: "chore(inv): seed stale invariant" },
    );

    const fixedNow = new Date("2026-12-28T00:00:00Z");
    const diagBefore = registry.diagnose({ staleInvariantDays: 90, now: fixedNow });
    expect(diagBefore.healthy).toBe(false);
    expect(diagBefore.totalSkills).toBe(2);
    expect(diagBefore.totalInvariants).toBeGreaterThanOrEqual(2);
    expect(diagBefore.invalidSkills).toEqual([
      expect.objectContaining({
        scope: "bot:alpha-bot",
        path: "bots/alpha-bot/skills/broken-yaml/SKILL.md",
        errorCode: "INVALID_SKILL_FRONTMATTER",
      }),
    ]);
    expect(diagBefore.shadowedSkills).toEqual([
      {
        name: "shared-lint",
        winnerScope: "bot:alpha-bot",
        shadowedScope: "global",
      },
    ]);
    expect(diagBefore.staleInvariants).toEqual([
      expect.objectContaining({
        scope: "bot:alpha-bot",
        id: "inv-old-rule",
        verifiedAt: "2025-01-10",
        text: "Keep lockfiles clean.",
      }),
    ]);
    expect(diagBefore.staleInvariants[0]!.ageDays).toBeGreaterThan(90);

    // 6. refreshInvariantVerifiedAt updates date & commits cleanly to Git
    const verified = await registry.refreshInvariantVerifiedAt({
      scope: "bot:alpha-bot",
      invariantId: "inv-old-rule",
      date: "2026-12-28",
    });
    expect(verified).toMatchObject({
      ok: true,
      scope: "bot:alpha-bot",
      invariantId: "inv-old-rule",
      verifiedAt: "2026-12-28",
      path: "bots/alpha-bot/INVARIANTS.md",
      changed: true,
    });

    const diagAfterVerify = registry.diagnose({ staleInvariantDays: 90, now: fixedNow });
    expect(diagAfterVerify.staleInvariants).toHaveLength(0);
    // Missing invariant returns INVARIANT_NOT_FOUND
    await expect(
      registry.refreshInvariantVerifiedAt({
        scope: "bot:alpha-bot",
        invariantId: "nonexistent-inv",
      }),
    ).rejects.toMatchObject({ code: "INVARIANT_NOT_FOUND" });
  });

  it("always exposes Bot-private skills in listSkillIndex and hasBotPrivateSkill regardless of enabledSkills/skillPacks allowlist", async () => {
    const repoDir = makeRepoDir("nous-bot-priv-auto");
    const extDir = makeRepoDir("nous-bot-priv-ext");
    mkdirSync(join(extDir, "ext-allowed"), { recursive: true });
    mkdirSync(join(extDir, "ext-hidden"), { recursive: true });
    writeFileSync(
      join(extDir, "ext-allowed", "SKILL.md"),
      "---\nname: ext-allowed\ndescription: Allowed external skill\n---\nAllowed ext body\n",
      "utf-8",
    );
    writeFileSync(
      join(extDir, "ext-hidden", "SKILL.md"),
      "---\nname: ext-hidden\ndescription: Hidden external skill\n---\nHidden ext body\n",
      "utf-8",
    );

    const registry = new KnowledgeRegistry(repoDir, {
      externalSkillDirs: [extDir],
      includeDefaultExternalSkills: false,
    });
    await registry.init();

    // Global skill not in pack -> should remain hidden for restricted bot
    mkdirSync(join(repoDir, "global", "skills", "global-hidden"), { recursive: true });
    writeFileSync(
      join(repoDir, "global", "skills", "global-hidden", "SKILL.md"),
      "---\nname: global-hidden\ndescription: Hidden global skill\n---\nHidden global body\n",
      "utf-8",
    );
    registry.writeSkillPack("minimal-pack", ["ext-allowed"]);

    // Bot-private skill NOT listed in enabledSkills or skillPacks -> MUST still be visible!
    registry.ensureBotKnowledgeDir("qa-bot", { soulMd: "# QA Bot\n" });
    mkdirSync(join(repoDir, "bots", "qa-bot", "skills", "bot-private-playbook"), { recursive: true });
    writeFileSync(
      join(repoDir, "bots", "qa-bot", "skills", "bot-private-playbook", "SKILL.md"),
      "---\nname: bot-private-playbook\ndescription: Bot-owned private skill\n---\nPrivate playbook body\n",
      "utf-8",
    );

    const target = {
      slug: "qa-bot",
      enabledSkills: [],
      skillPacks: ["minimal-pack"],
    };

    const indexed = registry.listSkillIndex(target);
    expect(indexed.map((s) => s.name)).toEqual(["bot-private-playbook", "ext-allowed"]);
    expect(indexed.find((s) => s.name === "bot-private-playbook")?.source).toBe("bot");
    expect(registry.hasBotPrivateSkill("bot-private-playbook", target)).toBe(true);
    expect(registry.hasBotPrivateSkill("global-hidden", target)).toBe(false);
    expect(registry.hasBotPrivateSkill("ext-allowed", target)).toBe(false);
  });

  it("extracts declarative inline L2 invariant guards with backward compatibility, bot override, ReDoS protection, and non-blocking Doctor warnings", async () => {
    const plainMd = [
      "# INVARIANTS",
      "",
      "- [plain-rule] (verified_at: 2026-12-28) Always write concise commit messages.",
    ].join("\n");
    const parsedPlain = parseAndValidateInvariants(plainMd);
    expect(parsedPlain.entries).toHaveLength(1);
    const plainGuards = extractInvariantGuards(parsedPlain.entries);
    expect(plainGuards.guards).toEqual([]);
    expect(plainGuards.warnings).toEqual([]);

    const guardedMd = [
      "# INVARIANTS",
      "",
      "- [global-git-hygiene] (verified_at: 2026-12-28) Never bypass git hooks. [guard:deny:cmd=--no-verify]",
      "- [global-protected-cfg] (verified_at: 2026-12-28) Always confirm before editing /etc/ configs. [guard:escalate_l2:path=/etc/]",
      String.raw`- [global-no-force-push] (verified_at: 2026-12-28) Never force push. [guard:deny:cmd_regex=git\s+push\s+.*(--force|-[a-z]*f)\b]`,
      "- [multi-guard] (verified_at: 2026-12-28) Guard env flags. [guard:deny:cmd=--env=prod] [guard:escalate_l2:path=infra/prod/]",
    ].join("\n");
    const parsedGuarded = parseAndValidateInvariants(guardedMd);
    expect(parsedGuarded.entries).toHaveLength(4);

    const extracted = extractInvariantGuards(parsedGuarded.entries);
    expect(extracted.warnings).toEqual([]);
    expect(extracted.guards).toEqual([
      {
        invariantId: "global-git-hygiene",
        rule: "Never bypass git hooks.",
        action: "deny",
        matchKind: "cmd",
        pattern: "--no-verify",
      },
      {
        invariantId: "global-protected-cfg",
        rule: "Always confirm before editing /etc/ configs.",
        action: "escalate_l2",
        matchKind: "path",
        pattern: "/etc/",
      },
      {
        invariantId: "global-no-force-push",
        rule: "Never force push.",
        action: "deny",
        matchKind: "cmd_regex",
        pattern: String.raw`git\s+push\s+.*(--force|-[a-z]*f)\b`,
      },
      {
        invariantId: "multi-guard",
        rule: "Guard env flags.",
        action: "deny",
        matchKind: "cmd",
        pattern: "--env=prod",
      },
      {
        invariantId: "multi-guard",
        rule: "Guard env flags.",
        action: "escalate_l2",
        matchKind: "path",
        pattern: "infra/prod/",
      },
    ]);

    expect(
      formatInvariantGuardTag({ action: "deny", matchKind: "cmd", pattern: "--no-verify" }),
    ).toBe("[guard:deny:cmd=--no-verify]");

    // ReDoS / length / invalid regex checks
    expect(validateInvariantGuardRegex(String.raw`git\s+push\s+.*(--force|-f)\b`).ok).toBe(true);
    expect(validateInvariantGuardRegex("(a+)+").ok).toBe(false);
    expect(validateInvariantGuardRegex("([a-z]+)*").ok).toBe(false);
    expect(validateInvariantGuardRegex("((foo+))+").ok).toBe(false);
    expect(validateInvariantGuardRegex("a++").ok).toBe(false);
    expect(validateInvariantGuardRegex("(foo)\\1").ok).toBe(false);
    expect(validateInvariantGuardRegex("[unclosed").ok).toBe(false);
    expect(validateInvariantGuardRegex("x".repeat(257)).ok).toBe(false);

    // Malformed guard tags NEVER crash parseAndValidateInvariants or extractInvariantGuards
    const malformedMd = [
      "# INVARIANTS",
      "",
      "- [bad-action] (verified_at: 2026-12-28) Bad action. [guard:block:cmd=rm]",
      "- [bad-kind] (verified_at: 2026-12-28) Bad kind. [guard:deny:glob=*.env]",
      "- [empty-pat] (verified_at: 2026-12-28) Empty pat. [guard:deny:cmd=]",
      "- [redos-pat] (verified_at: 2026-12-28) Unsafe regex. [guard:deny:cmd_regex=(a+)+$]",
      "- [unclosed-tag] (verified_at: 2026-12-28) Unclosed. [guard:deny:cmd=--no-verify",
      "- [valid-survivor] (verified_at: 2026-12-28) Still works. [guard:deny:cmd=--no-verify]",
    ].join("\n");
    const parsedMalformed = parseAndValidateInvariants(malformedMd);
    expect(parsedMalformed.entries).toHaveLength(6);
    const extractedMalformed = extractInvariantGuards(parsedMalformed.entries, { scope: "global" });
    expect(extractedMalformed.guards).toHaveLength(1);
    expect(extractedMalformed.guards[0]?.invariantId).toBe("valid-survivor");
    expect(extractedMalformed.warnings).toHaveLength(5);

    // KnowledgeRegistry.readInvariantGuards(target): bot overrides global by invariantId + diagnose() surfaces warnings
    const repoDir = makeRepoDir("nous-inv-guards");
    const registry = new KnowledgeRegistry(repoDir, { includeDefaultExternalSkills: false });
    await registry.init({
      invariantsMd: [
        "# INVARIANTS",
        "",
        "- [shared-hook] (verified_at: 2026-12-28) Never skip hooks. [guard:deny:cmd=--no-verify]",
        "- [global-etc] (verified_at: 2026-12-28) Confirm /etc edits. [guard:escalate_l2:path=/etc/]",
        "- [global-bad] (verified_at: 2026-12-28) Broken tag. [guard:invalid:cmd=foo]",
      ].join("\n") + "\n",
    });

    registry.ensureBotKnowledgeDir("dev-bot", {
      invariantsMd: [
        "# INVARIANTS",
        "",
        "- [shared-hook] (verified_at: 2026-12-28) Escalate hook skip for dev-bot. [guard:escalate_l2:cmd=--no-verify]",
        "- [bot-prod] (verified_at: 2026-12-28) Never deploy to prod. [guard:deny:cmd=deploy --prod]",
      ].join("\n") + "\n",
    });

    const globalGuards = registry.readInvariantGuards();
    expect(globalGuards.map((g) => `${g.invariantId}:${g.action}:${g.pattern}`)).toEqual([
      "shared-hook:deny:--no-verify",
      "global-etc:escalate_l2:/etc/",
    ]);

    const botGuards = registry.readInvariantGuards({ slug: "dev-bot" });
    expect(botGuards.map((g) => `${g.invariantId}:${g.action}:${g.pattern}`)).toEqual([
      "shared-hook:escalate_l2:--no-verify",
      "global-etc:escalate_l2:/etc/",
      "bot-prod:deny:deploy --prod",
    ]);

    const diag = registry.diagnose({ now: new Date("2026-12-28T00:00:00Z") });
    expect(diag.malformedInvariantGuards).toEqual([
      expect.objectContaining({
        scope: "global",
        invariantId: "global-bad",
        rawTag: "[guard:invalid:cmd=foo]",
      }),
    ]);
    expect(diag.warnings.some((w) => w.includes("global-bad"))).toBe(true);
  });
});
