import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  distillSkillDraftFromFriction,
  extractFrictionEntries,
  KnowledgeGuardError,
  KnowledgeRepository,
  MAX_INVARIANTS_COUNT,
  parseAndValidateInvariants,
} from "./index.js";

describe("@nous/knowledge four-layer anti-entropy system", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeRepoDir(): string {
    const d = join(tmpdir(), `nous-know-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(d);
    return d;
  }

  it("enforces INVARIANTS.md hard caps (<=30 entries, <=2KB, verified_at required, zero secrets)", () => {
    // Missing verified_at rejected
    expect(() =>
      parseAndValidateInvariants("# INVARIANTS\n\n- Always run tests before push\n"),
    ).toThrow(KnowledgeGuardError);

    // >30 entries rejected
    const lines31 = Array.from(
      { length: MAX_INVARIANTS_COUNT + 1 },
      (_, i) => `- [inv-${i}] (verified_at: 2026-12-22) Rule ${i}`,
    ).join("\n");
    expect(() => parseAndValidateInvariants(`# INVARIANTS\n\n${lines31}\n`)).toThrow(
      /exceeding hard cap of 30/,
    );

    // >2048 bytes rejected
    const bigLine = `- [inv-huge] (verified_at: 2026-12-22) ${"x".repeat(2100)}\n`;
    expect(() => parseAndValidateInvariants(`# INVARIANTS\n\n${bigLine}`)).toThrow(
      /exceeds hard cap of 2048 bytes/,
    );

    // Secret leaked into invariant rejected
    expect(() =>
      parseAndValidateInvariants(
        "# INVARIANTS\n\n- [inv-sec] (verified_at: 2026-12-22) Use token ghp_1234567890abcdef1234\n",
      ),
    ).toThrow(/potential secret/i);
  });

  it("extracts Chinese & English ## Friction blocks, redacts secrets, distills SKILL.md, promotes with Git commit, and supports git revert", async () => {
    const dir = makeRepoDir();
    const repo = new KnowledgeRepository(dir);
    await repo.init();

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

    expect(applied.relativePath).toBe("skills/git-racy-index-fix/SKILL.md");
    expect(existsSync(applied.filePath)).toBe(true);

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
});
