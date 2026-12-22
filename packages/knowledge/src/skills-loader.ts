import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SkillIndexEntrySchema, type SkillIndexEntry } from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface ParsedSkillDocument {
  name: string;
  description: string;
  body: string;
  raw: string;
}

export interface LoadedSkill extends ParsedSkillDocument {
  skillDir: string;
  skillFile: string;
  scripts: string[];
}

/**
 * Parses and validates an `agentskills.io`-compliant SKILL.md document.
 * Requires YAML frontmatter with `name` and `description`, plus zero secrets.
 */
export function parseAndValidateSkillMarkdown(markdown: string): ParsedSkillDocument {
  assertNoSecrets(markdown);

  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(markdown);
  if (!match) {
    throw new KnowledgeGuardError(
      "INVALID_SKILL_FRONTMATTER",
      "SKILL.md must begin with YAML frontmatter delimited by --- lines.",
    );
  }

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();

  const meta: Record<string, string> = {};
  for (const line of frontmatter.split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1]!;
    let value = kv[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }

  const name = meta.name?.trim() ?? "";
  const description = meta.description?.trim() ?? "";

  if (!SKILL_NAME_RE.test(name)) {
    throw new KnowledgeGuardError(
      "INVALID_SKILL_NAME",
      `Skill name "${name}" must match ${SKILL_NAME_RE.source}`,
    );
  }
  if (!description) {
    throw new KnowledgeGuardError(
      "INVALID_SKILL_FRONTMATTER",
      `Skill "${name}" is missing required frontmatter field "description".`,
    );
  }

  return { name, description, body, raw: markdown };
}

/**
 * Progressive disclosure index: scans `skills/<name>/SKILL.md` and exposes ONLY
 * name + one-line description so idle skills have zero resident body token overhead.
 */
export function listSkillIndex(knowledgeRootDir: string): SkillIndexEntry[] {
  const skillsDir = join(knowledgeRootDir, "skills");
  if (!existsSync(skillsDir)) return [];

  const entries: SkillIndexEntry[] = [];
  for (const dirName of readdirSync(skillsDir).sort()) {
    const skillDir = join(skillsDir, dirName);
    const skillFile = join(skillDir, "SKILL.md");
    if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;

    try {
      const parsed = parseAndValidateSkillMarkdown(readFileSync(skillFile, "utf-8"));
      entries.push(
        SkillIndexEntrySchema.parse({
          name: parsed.name,
          description: parsed.description,
          path: `skills/${dirName}/SKILL.md`,
        }),
      );
    } catch {
      // Skip malformed external skill files without crashing index compilation
    }
  }
  return entries;
}

/**
 * On-demand full skill loader (returns body + companion script filenames under `scripts/`).
 */
export function loadSkill(knowledgeRootDir: string, skillName: string): LoadedSkill | null {
  if (!SKILL_NAME_RE.test(skillName)) return null;
  const skillDir = join(knowledgeRootDir, "skills", skillName);
  const skillFile = join(skillDir, "SKILL.md");
  if (!existsSync(skillFile)) return null;

  const parsed = parseAndValidateSkillMarkdown(readFileSync(skillFile, "utf-8"));
  const scriptsDir = join(skillDir, "scripts");
  const scripts = existsSync(scriptsDir)
    ? readdirSync(scriptsDir)
        .filter((f) => statSync(join(scriptsDir, f)).isFile())
        .sort()
    : [];

  return {
    ...parsed,
    skillDir,
    skillFile,
    scripts,
  };
}
