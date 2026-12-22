import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runGit } from "@nous/git-workspace";
import type { InvariantEntry, SkillDraft, SkillIndexEntry } from "@nous/protocol";
import { mergeInvariantSnippet, parseAndValidateInvariants } from "./invariants.js";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";
import {
  listSkillIndex,
  loadSkill,
  parseAndValidateSkillMarkdown,
  type LoadedSkill,
} from "./skills-loader.js";

const GIT_AUTHOR_ENV = {
  GIT_AUTHOR_NAME: "Nous Knowledge",
  GIT_AUTHOR_EMAIL: "knowledge@nous.local",
  GIT_COMMITTER_NAME: "Nous Knowledge",
  GIT_COMMITTER_EMAIL: "knowledge@nous.local",
};

const DEFAULT_SOUL_MD = `# SOUL

You are a Nous workspace engineering agent.
- Operate strictly within your assigned permission boundary (L0/L1/L2).
- Never print, log, or persist secrets, tokens, or private credentials.
- When resolving a tricky failure, append a concise \`## Friction\` block (Symptom / Root Cause / Fix) so reusable knowledge can be distilled after owner approval.
`;

const DEFAULT_INVARIANTS_MD = `# INVARIANTS

- [inv-no-secrets] (verified_at: 2026-12-22) Never store tokens, API keys, or secrets in knowledge files, git commits, or agent logs.
`;

export interface ApplyDraftResult {
  filePath: string;
  relativePath: string;
  commitOid: string;
}

export interface CompiledKnowledgeContext {
  soulMd: string;
  invariantsMd: string;
  invariants: InvariantEntry[];
  skillIndex: SkillIndexEntry[];
  systemPromptSection: string;
}

/**
 * Manages the dedicated, isolated Knowledge Git Repository (physically separate from
 * business code repositories). Only Hub-side controlled promotion writes into this repo,
 * creating an auditable Git commit with one-click `revertCommit` support.
 */
export class KnowledgeRepository {
  public readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  public async init(opts: { soulMd?: string; invariantsMd?: string } = {}): Promise<void> {
    mkdirSync(this.rootDir, { recursive: true });
    mkdirSync(join(this.rootDir, "skills"), { recursive: true });
    mkdirSync(join(this.rootDir, "bots"), { recursive: true });

    const isGitRepo = existsSync(join(this.rootDir, ".git"));
    if (!isGitRepo) {
      await runGit(this.rootDir, ["init", "-b", "main"], GIT_AUTHOR_ENV);
    }

    let changed = false;
    const soulPath = join(this.rootDir, "SOUL.md");
    if (!existsSync(soulPath)) {
      const content = opts.soulMd ?? DEFAULT_SOUL_MD;
      assertNoSecrets(content);
      writeFileSync(soulPath, content, "utf-8");
      changed = true;
    }

    const invariantsPath = join(this.rootDir, "INVARIANTS.md");
    if (!existsSync(invariantsPath)) {
      const content = opts.invariantsMd ?? DEFAULT_INVARIANTS_MD;
      parseAndValidateInvariants(content);
      writeFileSync(invariantsPath, content, "utf-8");
      changed = true;
    }

    if (!isGitRepo || changed) {
      await runGit(this.rootDir, ["add", "SOUL.md", "INVARIANTS.md"], GIT_AUTHOR_ENV);
      const status = (await runGit(this.rootDir, ["status", "--porcelain"])).stdout.trim();
      if (status) {
        await runGit(
          this.rootDir,
          ["commit", "-m", "chore(knowledge): initialize four-layer knowledge repository"],
          GIT_AUTHOR_ENV,
        );
      }
    }
  }

  public readSoul(): string {
    const p = join(this.rootDir, "SOUL.md");
    return existsSync(p) ? readFileSync(p, "utf-8") : DEFAULT_SOUL_MD;
  }

  public readInvariants(): { markdown: string; entries: InvariantEntry[]; byteSize: number } {
    const p = join(this.rootDir, "INVARIANTS.md");
    const markdown = existsSync(p) ? readFileSync(p, "utf-8") : DEFAULT_INVARIANTS_MD;
    const parsed = parseAndValidateInvariants(markdown);
    return { markdown, entries: parsed.entries, byteSize: parsed.byteSize };
  }

  public listSkillIndex(): SkillIndexEntry[] {
    return listSkillIndex(this.rootDir);
  }

  public loadSkill(skillName: string): LoadedSkill | null {
    return loadSkill(this.rootDir, skillName);
  }

  /**
   * Compiles the L1 (SOUL.md) + L2 (INVARIANTS.md) + L3 (one-line skill index ONLY) prompt block.
   */
  public compileTurnContext(): CompiledKnowledgeContext {
    const soulMd = this.readSoul();
    const { markdown: invariantsMd, entries: invariants } = this.readInvariants();
    const skillIndex = this.listSkillIndex();

    const indexLines =
      skillIndex.length > 0
        ? skillIndex.map((s) => `- \`${s.name}\`: ${s.description} (${s.path})`).join("\n")
        : "_(no skills installed yet)_";

    const systemPromptSection = [
      "## L1 · Soul",
      soulMd.trim(),
      "",
      "## L2 · Hard Invariants",
      invariantsMd.trim(),
      "",
      "## L3 · Available Skills (Load on Demand)",
      indexLines,
    ].join("\n");

    return {
      soulMd,
      invariantsMd,
      invariants,
      skillIndex,
      systemPromptSection,
    };
  }

  /**
   * Hub-side controlled promotion of an owner-approved SkillDraft into the isolated
   * Knowledge Git repository. Enforces all hard caps & secret guards before writing.
   */
  public async applyApprovedDraft(
    draft: SkillDraft,
    opts: { removeInvariantIds?: string[] } = {},
  ): Promise<ApplyDraftResult> {
    assertNoSecrets(draft.contentMd);

    let relativePath: string;
    let filePath: string;

    if (draft.kind === "invariant") {
      const existing = this.readInvariants().markdown;
      const merged = mergeInvariantSnippet(existing, draft.contentMd, opts.removeInvariantIds);
      relativePath = "INVARIANTS.md";
      filePath = join(this.rootDir, relativePath);
      writeFileSync(filePath, merged.markdown, "utf-8");
    } else if (draft.kind === "skill") {
      const parsed = parseAndValidateSkillMarkdown(draft.contentMd);
      relativePath = join("skills", parsed.name, "SKILL.md").replaceAll("\\", "/");
      filePath = join(this.rootDir, "skills", parsed.name, "SKILL.md");
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, draft.contentMd.endsWith("\n") ? draft.contentMd : `${draft.contentMd}\n`, "utf-8");
    } else {
      const safeName = draft.title.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!safeName) {
        throw new KnowledgeGuardError("INVALID_SKILL_NAME", `Invalid bot blueprint title: ${draft.title}`);
      }
      relativePath = `bots/${safeName}.md`;
      filePath = join(this.rootDir, "bots", `${safeName}.md`);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, draft.contentMd.endsWith("\n") ? draft.contentMd : `${draft.contentMd}\n`, "utf-8");
    }

    await runGit(this.rootDir, ["add", "--", relativePath], GIT_AUTHOR_ENV);
    const status = (await runGit(this.rootDir, ["status", "--porcelain"])).stdout.trim();
    if (status) {
      await runGit(
        this.rootDir,
        ["commit", "-m", `knowledge(${draft.kind}): apply draft ${draft.id} (${draft.title})`],
        GIT_AUTHOR_ENV,
      );
    }

    const commitOid = (await runGit(this.rootDir, ["rev-parse", "HEAD"])).stdout.trim();
    return { filePath, relativePath, commitOid };
  }

  public async revertCommit(commitOid: string): Promise<string> {
    await runGit(this.rootDir, ["revert", "--no-edit", commitOid], GIT_AUTHOR_ENV);
    return (await runGit(this.rootDir, ["rev-parse", "HEAD"])).stdout.trim();
  }

  public async logCommits(limit = 10): Promise<Array<{ oid: string; subject: string }>> {
    const { stdout } = await runGit(this.rootDir, [
      "log",
      `-${limit}`,
      "--format=%H %s",
    ]);
    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(" ");
        return { oid: line.slice(0, sp), subject: line.slice(sp + 1) };
      });
  }
}
