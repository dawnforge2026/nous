import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  isSafeMemoryPathGlob,
  isSafeRegexPattern,
  SkillIndexEntrySchema,
  SkillInjectModeSchema,
  type KnowledgeInvalidSkillDiagnostic,
  type SkillIndexEntry,
  type SkillInjectMode,
  type SkillTriggers,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type SkillLayerSource = "bot" | "global" | "external";

export interface ParsedSkillDocument {
  name: string;
  description: string;
  body: string;
  raw: string;
  frontmatter: Record<string, unknown>;
  triggers?: SkillTriggers;
  triggerWarnings?: string[];
}

function parseSkillTriggersBlock(raw: unknown): {
  triggers?: SkillTriggers;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { warnings };
  }
  const obj = raw as Record<string, unknown>;

  const collectStrings = (val: unknown, maxItems: number, maxChars: number): string[] | undefined => {
    if (!Array.isArray(val)) return undefined;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of val) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > maxChars) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
      if (out.length >= maxItems) break;
    }
    return out.length > 0 ? out : undefined;
  };

  const keywords = collectStrings(obj.keywords, 32, 128);
  const commands = collectStrings(obj.commands, 16, 128);
  const negativeKeywords = collectStrings(
    obj.negativeKeywords ?? obj.negative_keywords,
    16,
    128,
  );

  let fileGlobs: string[] | undefined;
  const rawGlobs = obj.fileGlobs ?? obj.file_globs;
  if (Array.isArray(rawGlobs)) {
    const validGlobs: string[] = [];
    const seen = new Set<string>();
    for (const item of rawGlobs) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().replace(/^\.\//, "");
      if (!trimmed) continue;
      if (!isSafeMemoryPathGlob(trimmed)) {
        warnings.push(`Ignored unsafe trigger fileGlob "${trimmed}"`);
        continue;
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      validGlobs.push(trimmed);
      if (validGlobs.length >= 16) break;
    }
    if (validGlobs.length > 0) fileGlobs = validGlobs;
  }

  let errorPatterns: string[] | undefined;
  const rawPatterns = obj.errorPatterns ?? obj.error_patterns;
  if (Array.isArray(rawPatterns)) {
    const validPatterns: string[] = [];
    const seen = new Set<string>();
    for (const item of rawPatterns) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (!isSafeRegexPattern(trimmed)) {
        warnings.push(`Ignored invalid or unsafe trigger errorPattern "${trimmed}"`);
        continue;
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      validPatterns.push(trimmed);
      if (validPatterns.length >= 16) break;
    }
    if (validPatterns.length > 0) errorPatterns = validPatterns;
  }

  let injectMode: SkillInjectMode | undefined;
  const rawMode = obj.injectMode ?? obj.inject_mode;
  if (typeof rawMode === "string" && rawMode.trim()) {
    const parsedMode = SkillInjectModeSchema.safeParse(rawMode.trim().toLowerCase());
    if (parsedMode.success) {
      injectMode = parsedMode.data;
    } else {
      warnings.push(`Ignored invalid trigger injectMode "${rawMode}"`);
    }
  }

  const hasAny =
    Boolean(keywords) ||
    Boolean(fileGlobs) ||
    Boolean(errorPatterns) ||
    Boolean(commands) ||
    Boolean(negativeKeywords) ||
    Boolean(injectMode);
  if (!hasAny) {
    return { warnings };
  }

  return {
    triggers: {
      ...(keywords ? { keywords } : {}),
      ...(fileGlobs ? { fileGlobs } : {}),
      ...(errorPatterns ? { errorPatterns } : {}),
      ...(commands ? { commands } : {}),
      ...(negativeKeywords ? { negativeKeywords } : {}),
      injectMode: injectMode ?? "hint",
    },
    warnings,
  };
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

  const { triggers, warnings: triggerWarnings } = parseSkillTriggersBlock(frontmatter.triggers);

  return {
    name,
    description,
    body,
    raw: markdown,
    frontmatter,
    ...(triggers ? { triggers } : {}),
    ...(triggerWarnings.length > 0 ? { triggerWarnings } : {}),
  };
}

function isHiddenEntry(name: string): boolean {
  return name.startsWith(".");
}

function safeLstat(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function resolveContainedRealPath(realRoot: string, targetPath: string): string | null {
  const realTarget = safeRealpath(targetPath);
  if (!realTarget) return null;
  const rel = relative(realRoot, realTarget);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  return realTarget;
}

function compareNames(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function scanRelativeFiles(
  rootDir: string,
  currentDir: string,
  extFilter?: string,
  realRootOverride?: string,
  realCurrentOverride?: string,
  visitedRealDirs = new Set<string>(),
): string[] {
  if (!safeLstat(currentDir)) return [];
  const realRoot = realRootOverride ?? safeRealpath(rootDir);
  if (!realRoot) return [];
  const realCurrent = realCurrentOverride ?? safeRealpath(currentDir);
  if (!realCurrent) return [];
  if (!realCurrentOverride && realCurrent !== realRoot && !resolveContainedRealPath(realRoot, realCurrent)) {
    return [];
  }
  if (!safeLstat(realCurrent)?.isDirectory()) return [];
  if (visitedRealDirs.has(realCurrent)) return [];
  visitedRealDirs.add(realCurrent);

  const results: string[] = [];
  const dirents = readdirSync(realCurrent, { withFileTypes: true }).sort(compareNames);
  for (const entry of dirents) {
    if (isHiddenEntry(entry.name)) continue;
    const full = join(currentDir, entry.name);

    // Fast path: `realCurrent` is already verified inside `realRoot`, so regular non-symlink
    // entries cannot escape via symlinks or Windows NTFS junctions/reparse points.
    if (!entry.isSymbolicLink()) {
      if (entry.isDirectory()) {
        const nextRealDir = join(realCurrent, entry.name);
        results.push(
          ...scanRelativeFiles(rootDir, full, extFilter, realRoot, nextRealDir, visitedRealDirs),
        );
        continue;
      }
      if (entry.isFile()) {
        if (!extFilter || entry.name.toLowerCase().endsWith(extFilter)) {
          results.push(relative(rootDir, full).replaceAll("\\", "/"));
        }
        continue;
      }
    }

    // Symlink, Windows NTFS junction/reparse point, or unknown dirent: enforce full realpath containment.
    const realFull = resolveContainedRealPath(realRoot, full);
    if (!realFull) continue;
    const st = safeLstat(realFull);
    if (!st) continue;
    if (st.isDirectory()) {
      results.push(
        ...scanRelativeFiles(rootDir, full, extFilter, realRoot, realFull, visitedRealDirs),
      );
    } else if (st.isFile()) {
      if (!extFilter || entry.name.toLowerCase().endsWith(extFilter)) {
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
  if (!safeLstat(scriptsDir)) return [];
  const realSkillDir = safeRealpath(skillDir);
  if (!realSkillDir) return [];
  const realScriptsDir = resolveContainedRealPath(realSkillDir, scriptsDir);
  if (!realScriptsDir || !safeLstat(realScriptsDir)?.isDirectory()) return [];

  const scripts: string[] = [];
  for (const entry of readdirSync(realScriptsDir, { withFileTypes: true }).sort(compareNames)) {
    if (isHiddenEntry(entry.name)) continue;
    if (!entry.isSymbolicLink()) {
      if (entry.isFile()) {
        scripts.push(entry.name);
        continue;
      }
      if (entry.isDirectory()) {
        continue;
      }
    }
    const realFile = resolveContainedRealPath(realScriptsDir, join(realScriptsDir, entry.name));
    if (!realFile) continue;
    const st = safeLstat(realFile);
    if (st?.isFile()) {
      scripts.push(entry.name);
    }
  }
  return scripts;
}

export interface InvalidSkillDiagnostic {
  path: string;
  dirName: string;
  source: SkillLayerSource;
  code: string;
  reason: string;
}

/**
 * Scans a skills directory returning BOTH valid `SkillIndexEntry[]` and any invalid/rejected
 * skill files (`malformed YAML`, `invalid slug`, `secret contamination`, `escaping symlink`)
 * that `listSkillsInDir` normally skips.
 */
export function scanSkillsWithDiagnostics(
  skillsDir: string,
  source: SkillLayerSource = "global",
  pathPrefix = "skills",
): { valid: SkillIndexEntry[]; invalid: InvalidSkillDiagnostic[] } {
  const valid: SkillIndexEntry[] = [];
  const invalid: InvalidSkillDiagnostic[] = [];

  if (!safeLstat(skillsDir)) return { valid, invalid };
  const realSkillsDir = safeRealpath(skillsDir);
  if (!realSkillsDir) return { valid, invalid };
  const st = safeLstat(realSkillsDir);
  if (!st || !st.isDirectory()) return { valid, invalid };

  for (const dirEnt of readdirSync(realSkillsDir, { withFileTypes: true }).sort(compareNames)) {
    if (isHiddenEntry(dirEnt.name)) continue;
    const skillDir = join(realSkillsDir, dirEnt.name);
    let realSkillDir: string | null;
    if (!dirEnt.isSymbolicLink() && dirEnt.isDirectory()) {
      realSkillDir = skillDir;
    } else if (!dirEnt.isSymbolicLink() && dirEnt.isFile()) {
      continue;
    } else {
      realSkillDir = resolveContainedRealPath(realSkillsDir, skillDir);
      if (!realSkillDir) {
        invalid.push({
          path: `${pathPrefix}/${dirEnt.name}`,
          dirName: dirEnt.name,
          source,
          code: "UNSAFE_SYMLINK",
          reason: `Skill directory "${dirEnt.name}" is a dangling or escaping symlink`,
        });
        continue;
      }
      if (!safeLstat(realSkillDir)?.isDirectory()) continue;
    }

    const skillFile = join(realSkillDir, "SKILL.md");
    const skillFileLstat = safeLstat(skillFile);
    if (!skillFileLstat) continue;
    const realSkillFile = resolveContainedRealPath(realSkillDir, skillFile);
    if (!realSkillFile) {
      invalid.push({
        path: `${pathPrefix}/${dirEnt.name}/SKILL.md`,
        dirName: dirEnt.name,
        source,
        code: "UNSAFE_SYMLINK",
        reason: `SKILL.md in "${dirEnt.name}" escapes its skill directory via symlink`,
      });
      continue;
    }
    const fileStat = safeLstat(realSkillFile);
    if (!fileStat?.isFile()) continue;

    try {
      const parsed = parseAndValidateSkillMarkdown(readFileSync(realSkillFile, "utf-8"));
      const references = scanSkillReferences(realSkillDir);
      valid.push(
        SkillIndexEntrySchema.parse({
          name: parsed.name,
          description: parsed.description,
          path: `${pathPrefix}/${dirEnt.name}/SKILL.md`,
          source,
          ...(references.length > 0 ? { references, referenceCount: references.length } : {}),
          ...(parsed.triggers ? { triggers: parsed.triggers } : {}),
        }),
      );
    } catch (err) {
      const code =
        err instanceof KnowledgeGuardError
          ? err.code
          : err instanceof Error
            ? err.name
            : "INVALID_SKILL";
      const reason = err instanceof Error ? err.message : String(err);
      invalid.push({
        path: `${pathPrefix}/${dirEnt.name}/SKILL.md`,
        dirName: dirEnt.name,
        source,
        code,
        reason,
      });
    }
  }

  return { valid, invalid };
}

/**
 * Scans a single skills directory (`<dir>/<skillName>/SKILL.md`) and returns progressive-disclosure
 * one-line index entries with their available `references/*.md` counts/paths.
 * Automatically ignores hidden dotfiles/directories (e.g. macOS AppleDouble `._*`, `.DS_Store`, `.git`)
 * and rejects symlinks escaping `skillsDir`.
 */
export function listSkillsInDir(
  skillsDir: string,
  source: SkillLayerSource = "global",
  pathPrefix = "skills",
): SkillIndexEntry[] {
  return scanSkillsWithDiagnostics(skillsDir, source, pathPrefix).valid;
}

/**
 * Scans a single skills directory and returns both valid entries and invalid skill diagnostics
 * (missing/malformed YAML frontmatter, invalid name, secret violation, etc.).
 */
export function diagnoseSkillsInDir(
  skillsDir: string,
  source: SkillLayerSource = "global",
  pathPrefix = "skills",
): { valid: SkillIndexEntry[]; invalid: KnowledgeInvalidSkillDiagnostic[] } {
  if (!safeLstat(skillsDir)) return { valid: [], invalid: [] };
  const realSkillsDir = safeRealpath(skillsDir);
  if (!realSkillsDir) return { valid: [], invalid: [] };
  const st = safeLstat(realSkillsDir);
  if (!st || !st.isDirectory()) return { valid: [], invalid: [] };

  const valid: SkillIndexEntry[] = [];
  const invalid: KnowledgeInvalidSkillDiagnostic[] = [];
  for (const dirEnt of readdirSync(realSkillsDir, { withFileTypes: true }).sort(compareNames)) {
    if (isHiddenEntry(dirEnt.name)) continue;
    const skillDir = join(realSkillsDir, dirEnt.name);
    let realSkillDir: string | null;
    if (!dirEnt.isSymbolicLink() && dirEnt.isDirectory()) {
      realSkillDir = skillDir;
    } else if (!dirEnt.isSymbolicLink() && dirEnt.isFile()) {
      continue;
    } else {
      realSkillDir = resolveContainedRealPath(realSkillsDir, skillDir);
      if (!realSkillDir || !safeLstat(realSkillDir)?.isDirectory()) continue;
    }

    const skillFile = join(realSkillDir, "SKILL.md");
    const realSkillFile = resolveContainedRealPath(realSkillDir, skillFile);
    if (!realSkillFile) continue;
    const fileStat = safeLstat(realSkillFile);
    if (!fileStat?.isFile()) continue;

    const relPath = `${pathPrefix}/${dirEnt.name}/SKILL.md`;
    try {
      const parsed = parseAndValidateSkillMarkdown(readFileSync(realSkillFile, "utf-8"));
      const references = scanSkillReferences(realSkillDir);
      valid.push(
        SkillIndexEntrySchema.parse({
          name: parsed.name,
          description: parsed.description,
          path: relPath,
          source,
          ...(references.length > 0 ? { references, referenceCount: references.length } : {}),
          ...(parsed.triggers ? { triggers: parsed.triggers } : {}),
        }),
      );
    } catch (err) {
      const errorCode =
        err instanceof KnowledgeGuardError ? err.code : "INVALID_SKILL";
      const errorMessage = err instanceof Error ? err.message : String(err);
      invalid.push({
        scope: source,
        path: relPath,
        errorCode,
        message: errorMessage,
      });
    }
  }
  return { valid, invalid };
}

/**
 * Backward-compatible helper scanning `<knowledgeRootDir>/skills`.
 */
export function listSkillIndex(knowledgeRootDir: string): SkillIndexEntry[] {
  return listSkillsInDir(join(knowledgeRootDir, "skills"), "global", "skills");
}

/**
 * Loads a full skill (body + companion `scripts/` + `references/*.md`) from a specific skills directory.
 * Strictly verifies via `realpathSync` + `relative` that neither the skill directory nor `SKILL.md`
 * escapes `skillsDir` through symlinks.
 */
export function loadSkillFromDir(
  skillsDir: string,
  skillName: string,
  source: SkillLayerSource = "global",
): LoadedSkill | null {
  if (!SKILL_NAME_RE.test(skillName) || !safeLstat(skillsDir)) return null;
  const realSkillsDir = safeRealpath(skillsDir);
  if (!realSkillsDir || !safeLstat(realSkillsDir)?.isDirectory()) return null;

  // Fast path: folder name matches skillName
  const directDir = join(realSkillsDir, skillName);
  const directFile = join(directDir, "SKILL.md");
  const realDirectDir = resolveContainedRealPath(realSkillsDir, directDir);
  const realDirectFile = realDirectDir
    ? resolveContainedRealPath(realDirectDir, directFile)
    : null;
  if (realDirectDir && realDirectFile && safeLstat(realDirectFile)?.isFile()) {
    const parsed = parseAndValidateSkillMarkdown(readFileSync(realDirectFile, "utf-8"));
    if (parsed.name === skillName) {
      return {
        ...parsed,
        skillDir: realDirectDir,
        skillFile: realDirectFile,
        scripts: scanSkillScripts(realDirectDir),
        references: scanSkillReferences(realDirectDir),
        source,
      };
    }
  }

  // Fallback scan in case directory name differs from frontmatter `name`
  for (const dirEnt of readdirSync(realSkillsDir, { withFileTypes: true }).sort(compareNames)) {
    if (isHiddenEntry(dirEnt.name)) continue;
    const candidateDir = join(realSkillsDir, dirEnt.name);
    let realCandidateDir: string | null;
    if (!dirEnt.isSymbolicLink() && dirEnt.isDirectory()) {
      realCandidateDir = candidateDir;
    } else if (!dirEnt.isSymbolicLink() && dirEnt.isFile()) {
      continue;
    } else {
      realCandidateDir = resolveContainedRealPath(realSkillsDir, candidateDir);
      if (!realCandidateDir || !safeLstat(realCandidateDir)?.isDirectory()) continue;
    }

    const candidateFile = join(realCandidateDir, "SKILL.md");
    const realCandidateFile = resolveContainedRealPath(realCandidateDir, candidateFile);
    if (!realCandidateFile || !safeLstat(realCandidateFile)?.isFile()) continue;
    try {
      const parsed = parseAndValidateSkillMarkdown(readFileSync(realCandidateFile, "utf-8"));
      if (parsed.name === skillName) {
        return {
          ...parsed,
          skillDir: realCandidateDir,
          skillFile: realCandidateFile,
          scripts: scanSkillScripts(realCandidateDir),
          references: scanSkillReferences(realCandidateDir),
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
 * lexical + `realpathSync` symlink confinement, hidden-file filtering, and secret-guard verification.
 */
export function loadSkillReferenceFromDir(
  skillDir: string,
  skillName: string,
  refPath: string,
): LoadedSkillReference | null {
  const realSkillDir = safeRealpath(skillDir);
  if (!realSkillDir) return null;
  const refsRoot = resolve(realSkillDir, "references");
  if (!safeLstat(refsRoot)) return null;
  const realRefsRoot = resolveContainedRealPath(realSkillDir, refsRoot);
  if (!realRefsRoot || !safeLstat(realRefsRoot)?.isDirectory()) return null;

  let normalized = refPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.startsWith("references/")) {
    normalized = normalized.slice("references/".length);
  }
  if (!normalized || normalized.includes("\0")) return null;

  const candidates = normalized.endsWith(".md") ? [normalized] : [normalized, `${normalized}.md`];
  for (const cand of candidates) {
    const absTarget = resolve(realRefsRoot, cand);
    const rel = relative(realRefsRoot, absTarget);
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
      continue;
    }
    const segments = rel.replaceAll("\\", "/").split("/");
    if (segments.some(isHiddenEntry)) {
      continue;
    }
    const realTarget = resolveContainedRealPath(realRefsRoot, absTarget);
    if (!realTarget) {
      continue;
    }
    if (safeLstat(realTarget)?.isFile()) {
      const content = readFileSync(realTarget, "utf-8");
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
