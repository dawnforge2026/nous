import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export type SkillInstallTarget = "claude" | "codex" | "antigravity" | "cursor" | "agents" | "all";

export interface BundledSkillSummary {
  name: string;
  description: string;
  sourceDir: string;
  skillFile: string;
}

export interface SkillInstallResult {
  target: SkillInstallTarget;
  installedDirs: string[];
  skills: string[];
  copiedFiles: number;
}

/**
 * Resolves the repository/package `skills/` directory containing all bundled agentskills.io skills.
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

export function listBundledSkills(skillsDir?: string): BundledSkillSummary[] {
  const root = resolveBundledSkillsDir(skillsDir);
  if (!existsSync(root)) return [];

  const results: BundledSkillSummary[] = [];
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    const skillFile = join(dir, "SKILL.md");
    if (!statSync(dir).isDirectory() || !existsSync(skillFile)) continue;
    const raw = readFileSync(skillFile, "utf-8");
    const fm = parseFrontmatter(raw);
    results.push({
      name: fm.name || entry,
      description: fm.description || "",
      sourceDir: dir,
      skillFile,
    });
  }
  return results;
}

export function readBundledSkill(name: string, skillsDir?: string): {
  name: string;
  description: string;
  markdown: string;
} | null {
  const found = listBundledSkills(skillsDir).find((s) => s.name === name);
  if (!found) return null;
  return {
    name: found.name,
    description: found.description,
    markdown: readFileSync(found.skillFile, "utf-8"),
  };
}

export function resolveTargetSkillDirs(opts: {
  target: SkillInstallTarget;
  homeDir?: string;
  projectDir?: string;
  customDir?: string;
}): string[] {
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

  if (opts.target === "all") {
    return [map.claude, map.codex, map.antigravity, map.cursor, map.agents];
  }
  return [map[opts.target]];
}

function copyDirRecursive(srcDir: string, dstDir: string, force: boolean): number {
  mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const entry of readdirSync(srcDir)) {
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
 * Installs all bundled `agentskills.io` Nous skills into external AI agent discovery directories
 * (Claude Code, Codex, Antigravity, Cursor, or project `.agents/skills`).
 */
export function installBundledSkills(opts: {
  target: SkillInstallTarget;
  skillsDir?: string;
  homeDir?: string;
  projectDir?: string;
  customDir?: string;
  force?: boolean;
}): SkillInstallResult {
  const skills = listBundledSkills(opts.skillsDir);
  const destRoots = resolveTargetSkillDirs({
    target: opts.target,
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
    target: opts.target,
    installedDirs: destRoots,
    skills: skills.map((s) => s.name),
    copiedFiles,
  };
}
