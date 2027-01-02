import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const SKILL_INSTALL_TARGETS = [
  "claude",
  "codex",
  "antigravity",
  "cursor",
  "agents",
  "all",
] as const;
export type SkillInstallTarget = (typeof SKILL_INSTALL_TARGETS)[number];

export function parseSkillInstallTarget(raw: string): SkillInstallTarget {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if ((SKILL_INSTALL_TARGETS as readonly string[]).includes(normalized)) {
    return normalized as SkillInstallTarget;
  }
  throw new Error(
    `Invalid --target "${raw}": expected ${SKILL_INSTALL_TARGETS.join("|")}.`,
  );
}

/** Internal Nous platform meta-skills (excluded from external AI installs unless `--include-meta`). */
const INTERNAL_META_SKILLS = new Set(["bot-architect", "plugin-builder", "skill-distiller"]);

export interface BundledSkillSummary {
  name: string;
  description: string;
  scope: "external_cli" | "internal_meta";
  references: string[];
  sourceDir: string;
  skillFile: string;
}

export interface SkillInstallResult {
  target: SkillInstallTarget;
  includeMeta: boolean;
  installedDirs: string[];
  skills: string[];
  copiedFiles: number;
}

/**
 * Resolves the repository/package `skills/` directory containing bundled agentskills.io skills.
 */
export function resolveBundledSkillsDir(explicitDir?: string): string {
  if (explicitDir && existsSync(resolve(explicitDir))) {
    return resolve(explicitDir);
  }
  const candidates = [
    resolve(__dirname, "..", "..", "..", "skills"), // monorepo root from apps/cli/dist or src
    resolve(process.cwd(), "skills"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

function parseFrontmatter(md: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  if (!match) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2]!.replace(/^["']|["']$/g, "").trim();
    if (key === "name") out.name = val;
    if (key === "description") out.description = val;
  }
  return out;
}

function listReferenceFiles(skillDir: string): string[] {
  const refsDir = join(skillDir, "references");
  if (!existsSync(refsDir) || !statSync(refsDir).isDirectory()) return [];
  return readdirSync(refsDir)
    .filter((f) => !f.startsWith(".") && f.endsWith(".md"))
    .sort()
    .map((f) => `references/${f}`);
}

export function listBundledSkills(skillsDir?: string): BundledSkillSummary[] {
  const root = resolveBundledSkillsDir(skillsDir);
  if (!existsSync(root)) return [];

  const results: BundledSkillSummary[] = [];
  for (const entry of readdirSync(root).sort()) {
    if (entry.startsWith(".")) continue;
    const dir = join(root, entry);
    const skillFile = join(dir, "SKILL.md");
    if (!statSync(dir).isDirectory() || !existsSync(skillFile)) continue;
    const raw = readFileSync(skillFile, "utf-8");
    const fm = parseFrontmatter(raw);
    const name = fm.name || entry;
    results.push({
      name,
      description: fm.description || "",
      scope: INTERNAL_META_SKILLS.has(name) ? "internal_meta" : "external_cli",
      references: listReferenceFiles(dir),
      sourceDir: dir,
      skillFile,
    });
  }
  return results;
}

/**
 * Reads either a skill's `SKILL.md` (`nous`) or a nested reference doc (`nous/browser` or `nous/references/browser.md`).
 */
export function readBundledSkill(nameOrRef: string, skillsDir?: string): {
  name: string;
  description: string;
  references: string[];
  markdown: string;
} | null {
  const all = listBundledSkills(skillsDir);
  const direct = all.find((s) => s.name === nameOrRef);
  if (direct) {
    return {
      name: direct.name,
      description: direct.description,
      references: direct.references,
      markdown: readFileSync(direct.skillFile, "utf-8"),
    };
  }

  // Support `<skill>/<ref>` shorthand, e.g. `nous/browser` or `nous/references/browser.md`
  const slashIdx = nameOrRef.indexOf("/");
  if (slashIdx > 0) {
    const skillName = nameOrRef.slice(0, slashIdx);
    const refPart = nameOrRef.slice(slashIdx + 1).replace(/^references\//, "").replace(/\.md$/, "");
    const skill = all.find((s) => s.name === skillName);
    if (skill) {
      const refFile = join(skill.sourceDir, "references", `${refPart}.md`);
      if (existsSync(refFile)) {
        return {
          name: `${skill.name}/${refPart}`,
          description: `Reference doc for ${skill.name}: references/${refPart}.md`,
          references: skill.references,
          markdown: readFileSync(refFile, "utf-8"),
        };
      }
    }
  }
  return null;
}

export function resolveTargetSkillDirs(opts: {
  target: SkillInstallTarget;
  homeDir?: string;
  projectDir?: string;
  customDir?: string;
}): string[] {
  const validatedTarget = parseSkillInstallTarget(opts.target);
  if (opts.customDir) {
    return [resolve(opts.customDir)];
  }
  const home = resolve(opts.homeDir ?? homedir());
  const project = resolve(opts.projectDir ?? process.cwd());

  const map: Record<Exclude<SkillInstallTarget, "all">, string> = {
    claude: join(home, ".claude", "skills"),
    codex: join(home, ".codex", "skills"),
    antigravity: join(home, ".gemini", "antigravity", "skills"),
    cursor: join(home, ".cursor", "skills"),
    agents: join(project, ".agents", "skills"),
  };

  if (validatedTarget === "all") {
    return [map.claude, map.codex, map.antigravity, map.cursor, map.agents];
  }
  return [map[validatedTarget]];
}

function copyDirRecursive(srcDir: string, dstDir: string, force: boolean): number {
  mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const entry of readdirSync(srcDir)) {
    if (entry.startsWith(".")) continue;
    const src = join(srcDir, entry);
    const dst = join(dstDir, entry);
    const st = statSync(src);
    if (st.isDirectory()) {
      count += copyDirRecursive(src, dst, force);
    } else if (st.isFile()) {
      if (force || !existsSync(dst)) {
        copyFileSync(src, dst);
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Installs Nous `agentskills.io` skills into external AI discovery directories.
 * By default installs ONLY the single mainstream entrypoint skill (`nous/` + `references/*.md`, ~55 tokens always-loaded).
 * Pass `includeMeta: true` to also install internal Nous platform meta-skills (`bot-architect`, `plugin-builder`, `skill-distiller`).
 */
export function installBundledSkills(opts: {
  target: SkillInstallTarget;
  includeMeta?: boolean;
  skillsDir?: string;
  homeDir?: string;
  projectDir?: string;
  customDir?: string;
  force?: boolean;
}): SkillInstallResult {
  const target = parseSkillInstallTarget(opts.target);
  const includeMeta = opts.includeMeta ?? false;
  const skills = listBundledSkills(opts.skillsDir).filter(
    (s) => includeMeta || s.scope === "external_cli",
  );
  const destRoots = resolveTargetSkillDirs({
    target,
    homeDir: opts.homeDir,
    projectDir: opts.projectDir,
    customDir: opts.customDir,
  });

  let copiedFiles = 0;
  const force = opts.force ?? true;

  for (const destRoot of destRoots) {
    mkdirSync(destRoot, { recursive: true });
    for (const sk of skills) {
      copiedFiles += copyDirRecursive(sk.sourceDir, join(destRoot, sk.name), force);
    }
  }

  return {
    target,
    includeMeta,
    installedDirs: destRoots,
    skills: skills.map((s) => s.name),
    copiedFiles,
  };
}
