import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { SkillIndexEntrySchema, type SkillIndexEntry } from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type SkillLayerSource = "bot" | "global" | "external";

export interface ParsedSkillDocument {
  name: string;
  description: string;
  body: string;
  raw: string;
  frontmatter: Record<string, unknown>;
}

export interface LoadedSkill extends ParsedSkillDocument {
  skillDir: string;
  skillFile: string;
  scripts: string[];
  references: string[];
  source: SkillLayerSource;
}

export interface LoadedSkillReference {
  skillName: string;
  path: string;
  content: string;
}

/**
 * Parses and validates an `agentskills.io`-compliant SKILL.md document using a full YAML 1.2 parser
 * (supporting multiline block scalars `>-` / `|`, quoted strings, lists, and nested metadata).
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

  const frontmatterRaw = match[1] ?? "";
  const body = (match[2] ?? "").trim();

  let parsedMeta: unknown;
  try {
    parsedMeta = parseYaml(frontmatterRaw);
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_SKILL_FRONTMATTER",
      `Invalid YAML frontmatter in SKILL.md: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
    throw new KnowledgeGuardError(
      "INVALID_SKILL_FRONTMATTER",
      "SKILL.md YAML frontmatter must be a key-value mapping.",
    );
  }

  const frontmatter = parsedMeta as Record<string, unknown>;
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const description =
    typeof frontmatter.description === "string"
      ? frontmatter.description.replace(/\s+/g, " ").trim()
      : "";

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

  return { name, description, body, raw: markdown, frontmatter };
}

function scanRelativeFiles(rootDir: string, currentDir: string, extFilter?: string): string[] {
  if (!existsSync(currentDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(currentDir).sort()) {
    const full = join(currentDir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...scanRelativeFiles(rootDir, full, extFilter));
    } else if (st.isFile()) {
      if (!extFilter || entry.toLowerCase().endsWith(extFilter)) {
        results.push(relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  }
  return results;
}

export function scanSkillReferences(skillDir: string): string[] {
  const refsDir = join(skillDir, "references");
  return scanRelativeFiles(skillDir, refsDir, ".md");
}

export function scanSkillScripts(skillDir: string): string[] {
  const scriptsDir = join(skillDir, "scripts");
  if (!existsSync(scriptsDir)) return [];
  return readdirSync(scriptsDir)
    .filter((f) => statSync(join(scriptsDir, f)).isFile())
    .sort();
}

/**
 * Scans a single skills directory (`<dir>/<skillName>/SKILL.md`) and returns progressive-disclosure
 * one-line index entries with their available `references/*.md` paths.
 */
export function listSkillsInDir(
  skillsDir: string,
  source: SkillLayerSource = "global",
  pathPrefix = "skills",
): SkillIndexEntry[] {
  if (!existsSync(skillsDir)) return [];
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(skillsDir);
  } catch {
    return [];
  }
  if (!st.isDirectory()) return [];

  const entries: SkillIndexEntry[] = [];
  for (const dirName of readdirSync(skillsDir).sort()) {
    const skillDir = join(skillsDir, dirName);
    const skillFile = join(skillDir, "SKILL.md");
    if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;

    try {
      const parsed = parseAndValidateSkillMarkdown(readFileSync(skillFile, "utf-8"));
      const references = scanSkillReferences(skillDir);
      entries.push(
        SkillIndexEntrySchema.parse({
          name: parsed.name,
          description: parsed.description,
          path: `${pathPrefix}/${dirName}/SKILL.md`,
          source,
          ...(references.length > 0 ? { references } : {}),
        }),
      );
    } catch {
      // Skip malformed skill files without crashing index compilation
    }
  }
  return entries;
}

/**
 * Backward-compatible helper scanning `<knowledgeRootDir>/skills`.
 */
export function listSkillIndex(knowledgeRootDir: string): SkillIndexEntry[] {
  return listSkillsInDir(join(knowledgeRootDir, "skills"), "global", "skills");
}

/**
 * Loads a full skill (body + companion `scripts/` + `references/*.md`) from a specific skills directory.
 */
export function loadSkillFromDir(
  skillsDir: string,
  skillName: string,
  source: SkillLayerSource = "global",
): LoadedSkill | null {
  if (!SKILL_NAME_RE.test(skillName) || !existsSync(skillsDir)) return null;

  // Fast path: folder name matches skillName
  const directDir = join(skillsDir, skillName);
  const directFile = join(directDir, "SKILL.md");
  if (existsSync(directFile) && statSync(directFile).isFile()) {
    const parsed = parseAndValidateSkillMarkdown(readFileSync(directFile, "utf-8"));
    if (parsed.name === skillName) {
      return {
        ...parsed,
        skillDir: directDir,
        skillFile: directFile,
        scripts: scanSkillScripts(directDir),
        references: scanSkillReferences(directDir),
        source,
      };
    }
  }

  // Fallback scan in case directory name differs from frontmatter `name`
  for (const dirName of readdirSync(skillsDir).sort()) {
    const candidateDir = join(skillsDir, dirName);
    const candidateFile = join(candidateDir, "SKILL.md");
    if (!existsSync(candidateFile) || !statSync(candidateFile).isFile()) continue;
    try {
      const parsed = parseAndValidateSkillMarkdown(readFileSync(candidateFile, "utf-8"));
      if (parsed.name === skillName) {
        return {
          ...parsed,
          skillDir: candidateDir,
          skillFile: candidateFile,
          scripts: scanSkillScripts(candidateDir),
          references: scanSkillReferences(candidateDir),
          source,
        };
      }
    } catch {
      // skip invalid skill
    }
  }
  return null;
}

/**
 * Backward-compatible on-demand loader scanning `<knowledgeRootDir>/skills/<skillName>/SKILL.md`.
 */
export function loadSkill(knowledgeRootDir: string, skillName: string): LoadedSkill | null {
  return loadSkillFromDir(join(knowledgeRootDir, "skills"), skillName, "global");
}

/**
 * Loads an on-demand reference markdown document under `<skillDir>/references/` with strict
 * path-traversal confinement and secret-guard verification.
 */
export function loadSkillReferenceFromDir(
  skillDir: string,
  skillName: string,
  refPath: string,
): LoadedSkillReference | null {
  const refsRoot = resolve(skillDir, "references");
  if (!existsSync(refsRoot)) return null;

  let normalized = refPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.startsWith("references/")) {
    normalized = normalized.slice("references/".length);
  }
  if (!normalized) return null;

  const candidates = normalized.endsWith(".md") ? [normalized] : [normalized, `${normalized}.md`];
  for (const cand of candidates) {
    const absTarget = resolve(refsRoot, cand);
    const rel = relative(refsRoot, absTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      continue;
    }
    if (existsSync(absTarget) && statSync(absTarget).isFile()) {
      const content = readFileSync(absTarget, "utf-8");
      assertNoSecrets(content);
      return {
        skillName,
        path: `references/${rel.replaceAll("\\", "/")}`,
        content,
      };
    }
  }
  return null;
}
