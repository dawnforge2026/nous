import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { runGit } from "@nous/git-workspace";
import {
  SKILL_SLUG_REGEX,
  type EffortLevel,
  type InvariantEntry,
  type InvariantsBudget,
  type KnowledgeCommitSummary,
  type KnowledgeFileKind,
  type KnowledgeFileNode,
  type KnowledgeFileReadResult,
  type KnowledgeFileScope,
  type KnowledgeFileWriteResult,
  type KnowledgeTreeResponse,
  type PermissionLevel,
  type SkillDraft,
  type SkillIndexEntry,
} from "@nous/protocol";
import {
  MAX_INVARIANTS_BYTES,
  MAX_INVARIANTS_COUNT,
  mergeInvariantLayers,
  mergeInvariantSnippet,
  parseAndValidateInvariants,
} from "./invariants.js";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";
import {
  listSkillsInDir,
  loadSkillFromDir,
  loadSkillReferenceFromDir,
  parseAndValidateSkillMarkdown,
  type LoadedSkill,
  type LoadedSkillReference,
} from "./skills-loader.js";

const GIT_NULL_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";

const GIT_INTERNAL_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Nous Knowledge",
  GIT_AUTHOR_EMAIL: "knowledge@nous.local",
  GIT_COMMITTER_NAME: "Nous Knowledge",
  GIT_COMMITTER_EMAIL: "knowledge@nous.local",
  GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
};

function safeLstat(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

const DEFAULT_SOUL_MD = `# SOUL

You are a Nous workspace engineering agent.
- Operate strictly within your assigned permission boundary (L0/L1/L2).
- Never print, log, or persist secrets, tokens, or private credentials.
- When resolving a tricky failure, append a concise \`## Friction\` block (Symptom / Root Cause / Fix) so reusable knowledge can be distilled after owner approval.
`;

const DEFAULT_INVARIANTS_MD = `# INVARIANTS

- [inv-no-secrets] (verified_at: 2026-12-22) Never store tokens, API keys, or secrets in knowledge files, git commits, or agent logs.
`;

export interface BotKnowledgeTarget {
  botId?: string;
  slug?: string;
  name?: string;
  homeDir?: string;
  enabledSkills?: string[];
  skillPacks?: string[];
}

export interface ParsedBotBlueprint {
  slug: string;
  name: string;
  soulMd: string;
  invariantsMd?: string;
  defaultNodeId?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  permissionPolicy?: PermissionLevel;
  enabledSkills?: string[];
  skillPacks?: string[];
  maxDelegationDepth?: number;
  tokenBudgetPerRoot?: number;
}

export interface ApplyDraftResult {
  filePath: string;
  relativePath: string;
  commitOid: string;
  botBlueprint?: ParsedBotBlueprint;
}

export const DEFAULT_TURN_CONTEXT_SOFT_CAP_BYTES = 32 * 1024;

export interface CompiledKnowledgeContext {
  soulMd: string;
  invariantsMd: string;
  invariants: InvariantEntry[];
  skillIndex: SkillIndexEntry[];
  systemPromptSection: string;
  byteSize: number;
  truncated: boolean;
  warnings: string[];
}

export interface KnowledgeRegistryOptions {
  /** Optional read-only external skill directories (e.g. `~/.agents/skills`) scanned into the skill pool. */
  externalSkillDirs?: string[];
  /** Auto-include `~/.agents/skills` when present (default true). */
  includeDefaultExternalSkills?: boolean;
  /** Optional override for the default external skills directory (`~/.agents/skills`), mainly for deterministic tests. */
  defaultExternalSkillsDir?: string;
  /** Soft byte budget for `compileTurnContext().systemPromptSection` (default 32 KB). */
  maxTurnContextBytes?: number;
}

const SAFE_BOT_SLUG_RE = SKILL_SLUG_REGEX;

/**
 * Validates that a bot directory slug contains only safe lowercase ASCII characters
 * (`^[a-z0-9][a-z0-9_-]{0,63}$`), preventing path traversal or separator injection.
 */
export function assertSafeBotSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!SAFE_BOT_SLUG_RE.test(trimmed)) {
    throw new Error(
      `Invalid bot slug "${slug}": must match ${SAFE_BOT_SLUG_RE.source} (no path separators or traversal)`,
    );
  }
  return trimmed;
}

/**
 * Generates a safe ASCII directory slug for any Bot name/title (including pure-Chinese titles).
 * Never throws on non-ASCII titles: falls back deterministically to `bot_<sha256-prefix>`.
 */
export function toBotSlug(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii.length >= 2) return ascii;
  const hash = createHash("sha256").update(raw.trim() || "bot", "utf-8").digest("hex").slice(0, 8);
  return `bot_${hash}`;
}

/**
 * Parses a `bot_blueprint` draft (supporting optional YAML frontmatter metadata + SOUL body).
 * Safely handles pure-Chinese titles without throwing `INVALID_SKILL_NAME`.
 */
export function parseBotBlueprintDraft(draft: SkillDraft): ParsedBotBlueprint {
  assertNoSecrets(draft.contentMd);
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(draft.contentMd);
  let meta: Record<string, unknown> = {};
  let body = draft.contentMd.trim();

  if (fmMatch) {
    try {
      const parsed = parseYaml(fmMatch[1] ?? "");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
      body = (fmMatch[2] ?? "").trim() || draft.contentMd.trim();
    } catch {
      // Treat as plain SOUL markdown if frontmatter is non-YAML
    }
  }

  const displayName =
    typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : draft.title.trim();
  const explicitSlug =
    typeof meta.slug === "string" && meta.slug.trim() ? toBotSlug(meta.slug) : null;
  const slug = explicitSlug ?? toBotSlug(displayName);

  const toStrArray = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
  const pickStr = (...vals: unknown[]): string | undefined => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  const pickNum = (...vals: unknown[]): number | undefined => {
    for (const v of vals) {
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return undefined;
  };

  const perm = meta.permissionPolicy ?? meta.permission_policy;
  const effort = meta.defaultEffort ?? meta.default_effort;

  return {
    slug,
    name: displayName,
    soulMd: body.endsWith("\n") ? body : `${body}\n`,
    invariantsMd: pickStr(meta.invariantsMd, meta.invariants_md),
    defaultNodeId: pickStr(meta.defaultNodeId, meta.default_node_id),
    defaultProvider: pickStr(meta.defaultProvider, meta.default_provider),
    defaultModel: pickStr(meta.defaultModel, meta.default_model),
    defaultEffort:
      effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh"
        ? effort
        : undefined,
    permissionPolicy: perm === "L0" || perm === "L1" || perm === "L2" ? perm : undefined,
    enabledSkills: toStrArray(meta.enabledSkills ?? meta.enabled_skills),
    skillPacks: toStrArray(meta.skillPacks ?? meta.skill_packs),
    maxDelegationDepth: pickNum(meta.maxDelegationDepth, meta.max_delegation_depth),
    tokenBudgetPerRoot: pickNum(meta.tokenBudgetPerRoot, meta.token_budget_per_root),
  };
}

/**
 * Three-Layer Knowledge Registry (Global + Skill Packs + Per-Bot Overlay + Read-Only External Skills):
 * - Physical Git isolation under `rootDir`:
 *   - `global/INVARIANTS.md` & `global/skills/` (backward-compatible with legacy root `SOUL.md`/`INVARIANTS.md`/`skills/`)
 *   - `packs/<packName>.json` (reusable role skill pack manifests)
 *   - `bots/<botSlug>/{SOUL.md, INVARIANTS.md, skills/}` (per-Bot isolated brain)
 * - External read-only skill dirs (configured in `profile.json`) scanned without mutating or committing them.
 * - Precedence on name collisions: `Bot Private > Global Managed > External Read-Only`.
 */
export class KnowledgeRegistry {
  public readonly rootDir: string;
  private readonly externalSkillDirs: string[];
  private readonly includeDefaultExternalSkills: boolean;
  private readonly defaultExternalSkillsDir?: string;
  private readonly maxTurnContextBytes: number;

  constructor(rootDir: string, opts: KnowledgeRegistryOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.externalSkillDirs = (opts.externalSkillDirs ?? []).map((d) => resolve(d));
    this.includeDefaultExternalSkills = opts.includeDefaultExternalSkills ?? true;
    this.defaultExternalSkillsDir = opts.defaultExternalSkillsDir
      ? resolve(opts.defaultExternalSkillsDir)
      : undefined;
    this.maxTurnContextBytes = Math.max(
      1024,
      opts.maxTurnContextBytes ?? DEFAULT_TURN_CONTEXT_SOFT_CAP_BYTES,
    );
  }

  /**
   * Executes internal Knowledge Git commands isolated from host global/system hooks and GPG signing
   * so enterprise hooks can never block or stall Knowledge commits or tests.
   */
  private runKnowledgeGit(args: string[]) {
    return runGit(
      this.rootDir,
      ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args],
      GIT_INTERNAL_ENV,
    );
  }

  /**
   * Single unified external skill directory resolver used identically by `listKnowledgeTree`,
   * `listSkillIndex`, `loadSkill`, `loadSkillReference`, and `readKnowledgeFile`.
   */
  public resolveExternalSkillDirs(): string[] {
    const dirs: string[] = [];
    const seen = new Set<string>();
    for (const dir of this.externalSkillDirs) {
      const abs = resolve(dir);
      if (!seen.has(abs)) {
        seen.add(abs);
        dirs.push(abs);
      }
    }
    if (this.includeDefaultExternalSkills) {
      const defaultDir =
        this.defaultExternalSkillsDir ?? resolve(join(homedir(), ".agents", "skills"));
      if (existsSync(defaultDir) && !seen.has(defaultDir)) {
        seen.add(defaultDir);
        dirs.push(defaultDir);
      }
    }
    return dirs;
  }

  private assertRealPathContained(absPath: string, rawPath: string): void {
    let rootStat: Stats | null;
    try {
      rootStat = safeLstat(this.rootDir);
    } catch {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" resolves against an unreadable repository root.`,
      );
    }
    if (rootStat === null) {
      return;
    }

    let realRoot: string;
    try {
      realRoot = realpathSync(this.rootDir);
    } catch {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" resolves against a broken repository root symlink.`,
      );
    }

    const logicalRoot = resolve(this.rootDir);
    const relFromLogical = relative(logicalRoot, resolve(absPath));
    if (
      !relFromLogical ||
      relFromLogical === "." ||
      relFromLogical.startsWith("..") ||
      isAbsolute(relFromLogical)
    ) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" escapes repository root.`,
      );
    }

    const canonicalTarget = resolve(realRoot, relFromLogical);
    const relFromReal = relative(realRoot, canonicalTarget);
    if (
      !relFromReal ||
      relFromReal === "." ||
      relFromReal.startsWith("..") ||
      isAbsolute(relFromReal)
    ) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" escapes repository root.`,
      );
    }

    const segments = relFromReal.split(/[\\/]+/).filter(Boolean);
    let cursor = realRoot;
    let deepestExisting = realRoot;
    for (const seg of segments) {
      cursor = join(cursor, seg);
      let st: Stats | null;
      try {
        st = safeLstat(cursor);
      } catch {
        throw new KnowledgeGuardError(
          "INVALID_KNOWLEDGE_PATH",
          `Knowledge path "${rawPath}" contains an unreadable or invalid path segment.`,
        );
      }
      if (st === null) {
        break;
      }
      if (st.isSymbolicLink()) {
        throw new KnowledgeGuardError(
          "INVALID_KNOWLEDGE_PATH",
          `Knowledge path "${rawPath}" contains a symlink and escapes repository root containment.`,
        );
      }
      deepestExisting = cursor;
    }

    let realDeepest: string;
    try {
      realDeepest = realpathSync(deepestExisting);
    } catch {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" resolves to an unreadable or broken symlink.`,
      );
    }
    const relDeepest = relative(realRoot, realDeepest);
    if (
      (deepestExisting === canonicalTarget && (!relDeepest || relDeepest === ".")) ||
      relDeepest.startsWith("..") ||
      isAbsolute(relDeepest)
    ) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" escapes repository root via symlink.`,
      );
    }
  }

  public async init(opts: { soulMd?: string; invariantsMd?: string } = {}): Promise<void> {
    mkdirSync(this.rootDir, { recursive: true });
    mkdirSync(join(this.rootDir, "global", "skills"), { recursive: true });
    mkdirSync(join(this.rootDir, "skills"), { recursive: true });
    mkdirSync(join(this.rootDir, "packs"), { recursive: true });
    mkdirSync(join(this.rootDir, "bots"), { recursive: true });

    const isGitRepo = existsSync(join(this.rootDir, ".git"));
    if (!isGitRepo) {
      await this.runKnowledgeGit(["init", "-b", "main"]);
    }

    const toStage: string[] = [];
    const soulPath = join(this.rootDir, "SOUL.md");
    if (!existsSync(soulPath)) {
      const content = opts.soulMd ?? DEFAULT_SOUL_MD;
      assertNoSecrets(content);
      writeFileSync(soulPath, content, "utf-8");
      toStage.push("SOUL.md");
    }

    const legacyInvPath = join(this.rootDir, "INVARIANTS.md");
    const globalInvPath = join(this.rootDir, "global", "INVARIANTS.md");
    if (!existsSync(globalInvPath) && !existsSync(legacyInvPath)) {
      const content = opts.invariantsMd ?? DEFAULT_INVARIANTS_MD;
      parseAndValidateInvariants(content);
      writeFileSync(globalInvPath, content, "utf-8");
      toStage.push("global/INVARIANTS.md");
    } else if (!existsSync(globalInvPath) && existsSync(legacyInvPath)) {
      // Keep legacy INVARIANTS.md untouched for backward compatibility; readGlobalInvariants reads either
      if (!isGitRepo) toStage.push("INVARIANTS.md");
    }

    if (!isGitRepo || toStage.length > 0) {
      const addList = toStage.length > 0 ? toStage : ["SOUL.md"];
      await this.runKnowledgeGit(["add", "--", ...addList]);
      const status = (await this.runKnowledgeGit(["status", "--porcelain"])).stdout.trim();
      if (status) {
        await this.runKnowledgeGit([
          "commit",
          "-m",
          "chore(knowledge): initialize three-layer knowledge registry",
        ]);
      }
    }
  }

  private resolveSafeBotDir(slug: string): string {
    const safeSlug = assertSafeBotSlug(slug);
    const botsRoot = resolve(this.rootDir, "bots");
    const targetDir = resolve(botsRoot, safeSlug);
    const rel = relative(botsRoot, targetDir);
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Bot slug "${slug}" escapes bots directory "${botsRoot}"`);
    }
    return targetDir;
  }

  public getBotKnowledgeDir(slugOrTarget: string | BotKnowledgeTarget): string {
    const slug =
      typeof slugOrTarget === "string"
        ? slugOrTarget
        : slugOrTarget.slug ?? toBotSlug(slugOrTarget.name ?? slugOrTarget.botId ?? "default");
    return this.resolveSafeBotDir(slug);
  }

  public ensureBotKnowledgeDir(
    slug: string,
    opts: { soulMd?: string; invariantsMd?: string } = {},
  ): string {
    const botDir = this.getBotKnowledgeDir(slug);
    mkdirSync(join(botDir, "skills"), { recursive: true });
    if (opts.soulMd !== undefined) {
      assertNoSecrets(opts.soulMd);
      writeFileSync(
        join(botDir, "SOUL.md"),
        opts.soulMd.endsWith("\n") ? opts.soulMd : `${opts.soulMd}\n`,
        "utf-8",
      );
    }
    if (opts.invariantsMd !== undefined) {
      parseAndValidateInvariants(opts.invariantsMd);
      writeFileSync(
        join(botDir, "INVARIANTS.md"),
        opts.invariantsMd.endsWith("\n") ? opts.invariantsMd : `${opts.invariantsMd}\n`,
        "utf-8",
      );
    }
    return botDir;
  }

  public writeSkillPack(packName: string, skills: string[]): string {
    const safePack = toBotSlug(packName);
    const packPath = join(this.rootDir, "packs", `${safePack}.json`);
    mkdirSync(dirname(packPath), { recursive: true });
    writeFileSync(packPath, `${JSON.stringify({ name: safePack, skills }, null, 2)}\n`, "utf-8");
    return packPath;
  }

  public readSkillPack(packName: string): string[] {
    const candidates = [
      join(this.rootDir, "packs", `${packName}.json`),
      join(this.rootDir, "packs", `${toBotSlug(packName)}.json`),
    ];
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf-8")) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter((x): x is string => typeof x === "string");
        }
        if (parsed && typeof parsed === "object" && Array.isArray((parsed as { skills?: unknown }).skills)) {
          return ((parsed as { skills: unknown[] }).skills).filter((x): x is string => typeof x === "string");
        }
      } catch {
        // ignore malformed pack
      }
    }
    return [];
  }

  private resolveBotDirs(target?: BotKnowledgeTarget): string[] {
    if (!target) return [];
    const dirs: string[] = [];
    const slug = target.slug ?? (target.name ? toBotSlug(target.name) : target.botId ? toBotSlug(target.botId) : null);
    if (slug) {
      dirs.push(this.resolveSafeBotDir(slug));
    }
    if (target.homeDir) {
      const absHome = resolve(target.homeDir);
      if (!dirs.includes(absHome)) {
        dirs.push(absHome);
      }
    }
    return dirs;
  }

  public readSoul(target?: BotKnowledgeTarget): string {
    for (const dir of this.resolveBotDirs(target)) {
      const p = join(dir, "SOUL.md");
      if (existsSync(p)) {
        const content = readFileSync(p, "utf-8");
        assertNoSecrets(content);
        return content;
      }
    }
    const rootSoul = join(this.rootDir, "SOUL.md");
    return existsSync(rootSoul) ? readFileSync(rootSoul, "utf-8") : DEFAULT_SOUL_MD;
  }

  private globalInvariantsPath(): string {
    const layered = join(this.rootDir, "global", "INVARIANTS.md");
    if (existsSync(layered)) return layered;
    const legacy = join(this.rootDir, "INVARIANTS.md");
    if (existsSync(legacy)) return legacy;
    return layered;
  }

  public readInvariants(target?: BotKnowledgeTarget): {
    markdown: string;
    entries: InvariantEntry[];
    byteSize: number;
  } {
    const globalPath = this.globalInvariantsPath();
    const globalMd = existsSync(globalPath) ? readFileSync(globalPath, "utf-8") : DEFAULT_INVARIANTS_MD;
    const globalParsed = parseAndValidateInvariants(globalMd);

    let botEntries: InvariantEntry[] = [];
    for (const dir of this.resolveBotDirs(target)) {
      const p = join(dir, "INVARIANTS.md");
      if (existsSync(p)) {
        botEntries = parseAndValidateInvariants(readFileSync(p, "utf-8")).entries;
        break;
      }
    }

    if (botEntries.length === 0) {
      return { markdown: globalMd, entries: globalParsed.entries, byteSize: globalParsed.byteSize };
    }

    const merged = mergeInvariantLayers(globalParsed.entries, botEntries);
    return {
      markdown: merged.markdown,
      entries: merged.entries,
      byteSize: Buffer.byteLength(merged.markdown, "utf-8"),
    };
  }

  /**
   * Lists available skills with strict layering (`Bot Private > Global Managed > External Read-Only`)
   * and optional per-Bot allowlist filtering (`skillPacks` + `enabledSkills`, supporting `"*"`).
   */
  public listSkillIndex(target?: BotKnowledgeTarget): SkillIndexEntry[] {
    const byName = new Map<string, SkillIndexEntry>();

    // Layer 3 (lowest precedence): External read-only skill dirs (explicit dirs take precedence over default)
    for (const extDir of this.resolveExternalSkillDirs()) {
      for (const entry of listSkillsInDir(extDir, "external", "external")) {
        if (!byName.has(entry.name)) {
          byName.set(entry.name, entry);
        }
      }
    }

    // Layer 2: Global managed skills (legacy `skills/` then `global/skills/`)
    for (const entry of listSkillsInDir(join(this.rootDir, "skills"), "global", "skills")) {
      byName.set(entry.name, entry);
    }
    for (const entry of listSkillsInDir(join(this.rootDir, "global", "skills"), "global", "global/skills")) {
      byName.set(entry.name, entry);
    }

    // Layer 1 (highest precedence): Per-Bot private skills
    const botSlug =
      target?.slug ??
      (target?.name ? toBotSlug(target.name) : target?.botId ? toBotSlug(target.botId) : null);
    for (const dir of this.resolveBotDirs(target)) {
      const prefix = botSlug ? `bots/${botSlug}/skills` : "bot/skills";
      for (const entry of listSkillsInDir(join(dir, "skills"), "bot", prefix)) {
        byName.set(entry.name, entry);
      }
    }

    const all = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (!target) return all;

    const enabled = target.enabledSkills ?? [];
    const packs = target.skillPacks ?? [];

    // Legacy / wildcard behavior: if neither filter is specified or `"*"` is included, expose all
    if ((enabled.length === 0 && packs.length === 0) || enabled.includes("*")) {
      return all;
    }

    const allowed = new Set<string>(enabled);
    for (const pack of packs) {
      for (const skillName of this.readSkillPack(pack)) {
        allowed.add(skillName);
      }
    }

    return all.filter((entry) => allowed.has(entry.name));
  }

  /**
   * Resolves a skill on demand with precedence `Bot Private > Global Managed > External Read-Only`.
   */
  public loadSkill(skillName: string, target?: BotKnowledgeTarget): LoadedSkill | null {
    for (const dir of this.resolveBotDirs(target)) {
      const botSkill = loadSkillFromDir(join(dir, "skills"), skillName, "bot");
      if (botSkill) return botSkill;
    }

    const globalLayered = loadSkillFromDir(join(this.rootDir, "global", "skills"), skillName, "global");
    if (globalLayered) return globalLayered;

    const globalLegacy = loadSkillFromDir(join(this.rootDir, "skills"), skillName, "global");
    if (globalLegacy) return globalLegacy;

    for (const extDir of this.resolveExternalSkillDirs()) {
      const extSkill = loadSkillFromDir(extDir, skillName, "external");
      if (extSkill) return extSkill;
    }

    return null;
  }

  /**
   * Loads an on-demand reference file (`references/*.md`) from a resolved skill.
   */
  public loadSkillReference(
    skillName: string,
    refPath: string,
    target?: BotKnowledgeTarget,
  ): LoadedSkillReference | null {
    const skill = this.loadSkill(skillName, target);
    if (!skill) return null;
    return loadSkillReferenceFromDir(skill.skillDir, skill.name, refPath);
  }

  /**
   * Compiles the isolated per-Bot L1 (SOUL.md) + L2 (merged INVARIANTS.md) + L3 (filtered skill index) prompt block.
   * Level-1 Skill Index NEVER inlines `references/*.md` file paths — only emits `name`, compact `description`,
   * and reference count (models inspect full `references[]` on demand via `nous_knowledge_load_skill`).
   * Enforces a soft byte budget (default 32 KB) with observable warnings when exceeded.
   */
  public compileTurnContext(
    target?: BotKnowledgeTarget,
    opts?: { maxBytes?: number },
  ): CompiledKnowledgeContext {
    const soulMd = this.readSoul(target);
    const { markdown: invariantsMd, entries: invariants } = this.readInvariants(target);
    const skillIndex = this.listSkillIndex(target);
    const maxBytes = Math.max(1024, opts?.maxBytes ?? this.maxTurnContextBytes);
    const warnings: string[] = [];

    const headerLines = [
      "## L1 · Soul",
      soulMd.trim(),
      "",
      "## L2 · Hard Invariants",
      invariantsMd.trim(),
      "",
      "## L3 · Available Skills (Load on Demand)",
    ];
    const headerBlock = headerLines.join("\n");

    const renderedSkillLines = skillIndex.map((s) => {
      const refCount = s.referenceCount ?? s.references?.length ?? 0;
      const refHint =
        refCount > 0
          ? ` (${refCount} ${refCount === 1 ? "reference" : "references"}; load via nous_knowledge_load_skill)`
          : "";
      const compactDesc =
        s.description.length > 240 ? `${s.description.slice(0, 237)}...` : s.description;
      return `- \`${s.name}\`: ${compactDesc}${refHint}`;
    });

    let truncated = false;
    let bodyLines: string[];

    if (renderedSkillLines.length === 0) {
      bodyLines = ["_(no skills enabled)_"];
    } else {
      const fullSection = `${headerBlock}\n${renderedSkillLines.join("\n")}`;
      const fullBytes = Buffer.byteLength(fullSection, "utf-8");
      if (fullBytes <= maxBytes) {
        bodyLines = renderedSkillLines;
      } else {
        truncated = true;
        const headerBytes = Buffer.byteLength(`${headerBlock}\n`, "utf-8");
        const reserveFooterBytes = 160;
        const kept: string[] = [];
        let usedBytes = headerBytes;

        for (const line of renderedSkillLines) {
          const lineBytes = Buffer.byteLength(`${line}\n`, "utf-8");
          if (usedBytes + lineBytes + reserveFooterBytes <= maxBytes) {
            kept.push(line);
            usedBytes += lineBytes;
          } else {
            break;
          }
        }

        const omitted = renderedSkillLines.length - kept.length;
        kept.push(
          `- _(${omitted} more ${omitted === 1 ? "skill" : "skills"} omitted to stay within ${maxBytes}-byte context budget; call nous_knowledge_search to discover them)_`,
        );
        bodyLines = kept;
        warnings.push(
          `Turn context (${fullBytes} bytes) exceeded soft cap (${maxBytes} bytes); omitted ${omitted} of ${renderedSkillLines.length} skill index entries.`,
        );
      }
    }

    const systemPromptSection = `${headerBlock}\n${bodyLines.join("\n")}`;
    const byteSize = Buffer.byteLength(systemPromptSection, "utf-8");
    if (byteSize > maxBytes && !truncated) {
      warnings.push(
        `Turn context (${byteSize} bytes) exceeded soft cap (${maxBytes} bytes) from L1 SOUL + L2 INVARIANTS alone.`,
      );
    }

    return {
      soulMd,
      invariantsMd,
      invariants,
      skillIndex,
      systemPromptSection,
      byteSize,
      truncated,
      warnings,
    };
  }

  /**
   * Hub-side controlled promotion of an owner-approved SkillDraft into the isolated
   * Knowledge Git repository. Enforces all hard caps & secret guards before writing.
   */
  public async applyApprovedDraft(
    draft: SkillDraft,
    opts: { removeInvariantIds?: string[]; targetBotSlug?: string } = {},
  ): Promise<ApplyDraftResult> {
    assertNoSecrets(draft.contentMd);

    let relativePath: string;
    let filePath: string;
    let botBlueprint: ParsedBotBlueprint | undefined;
    const filesToStage: string[] = [];

    if (draft.kind === "invariant") {
      if (opts.targetBotSlug) {
        const safeSlug = assertSafeBotSlug(opts.targetBotSlug);
        const botDir = this.resolveSafeBotDir(safeSlug);
        const botInvPath = join(botDir, "INVARIANTS.md");
        const existing = existsSync(botInvPath) ? readFileSync(botInvPath, "utf-8") : "# INVARIANTS\n\n";
        const merged = mergeInvariantSnippet(existing, draft.contentMd, opts.removeInvariantIds);
        relativePath = `bots/${safeSlug}/INVARIANTS.md`;
        filePath = botInvPath;
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, merged.markdown, "utf-8");
      } else {
        const targetInvPath = this.globalInvariantsPath();
        const existing = existsSync(targetInvPath)
          ? readFileSync(targetInvPath, "utf-8")
          : DEFAULT_INVARIANTS_MD;
        const merged = mergeInvariantSnippet(existing, draft.contentMd, opts.removeInvariantIds);
        relativePath = targetInvPath.endsWith(join("global", "INVARIANTS.md"))
          ? "global/INVARIANTS.md"
          : "INVARIANTS.md";
        filePath = targetInvPath;
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, merged.markdown, "utf-8");
      }
      filesToStage.push(relativePath);
    } else if (draft.kind === "skill") {
      const parsed = parseAndValidateSkillMarkdown(draft.contentMd);
      if (opts.targetBotSlug) {
        const safeSlug = assertSafeBotSlug(opts.targetBotSlug);
        const botDir = this.resolveSafeBotDir(safeSlug);
        relativePath = `bots/${safeSlug}/skills/${parsed.name}/SKILL.md`;
        filePath = join(botDir, "skills", parsed.name, "SKILL.md");
      } else {
        relativePath = `global/skills/${parsed.name}/SKILL.md`;
        filePath = join(this.rootDir, "global", "skills", parsed.name, "SKILL.md");
      }
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(
        filePath,
        draft.contentMd.endsWith("\n") ? draft.contentMd : `${draft.contentMd}\n`,
        "utf-8",
      );
      filesToStage.push(relativePath);
    } else {
      botBlueprint = parseBotBlueprintDraft(draft);
      const safeSlug = assertSafeBotSlug(botBlueprint.slug);
      const botDir = this.resolveSafeBotDir(safeSlug);
      mkdirSync(join(botDir, "skills"), { recursive: true });
      relativePath = `bots/${safeSlug}/SOUL.md`;
      filePath = join(botDir, "SOUL.md");
      writeFileSync(filePath, botBlueprint.soulMd, "utf-8");
      filesToStage.push(relativePath);

      if (botBlueprint.invariantsMd) {
        parseAndValidateInvariants(botBlueprint.invariantsMd);
        const botInvRel = `bots/${safeSlug}/INVARIANTS.md`;
        writeFileSync(join(botDir, "INVARIANTS.md"), botBlueprint.invariantsMd, "utf-8");
        filesToStage.push(botInvRel);
      }
    }

    await this.runKnowledgeGit(["add", "--", ...filesToStage]);
    const status = (await this.runKnowledgeGit(["status", "--porcelain"])).stdout.trim();
    if (status) {
      await this.runKnowledgeGit([
        "commit",
        "-m",
        `knowledge(${draft.kind}): apply draft ${draft.id} (${draft.title})`,
      ]);
    }

    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    return { filePath, relativePath, commitOid, ...(botBlueprint ? { botBlueprint } : {}) };
  }

  public async revertCommit(commitOid: string): Promise<string> {
    const clean = commitOid.trim();
    if (!/^[0-9a-f]{7,40}$/i.test(clean)) {
      throw new KnowledgeGuardError("INVALID_KNOWLEDGE_PATH", `Invalid commit SHA: "${commitOid}"`);
    }
    await this.runKnowledgeGit(["revert", "--no-edit", clean]);
    return (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
  }

  public async logCommits(limit = 10): Promise<Array<{ oid: string; subject: string }>> {
    const { stdout } = await this.runKnowledgeGit(["log", `-${limit}`, "--format=%H %s"]);
    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(" ");
        return { oid: line.slice(0, sp), subject: line.slice(sp + 1) };
      });
  }

  // ---------- Direct-Edit Knowledge CRUD (Cockpit UI / REST / CLI) ----------

  private resolveTargetSlug(target?: BotKnowledgeTarget): string | null {
    if (!target) return null;
    const raw = target.slug ?? (target.name ? toBotSlug(target.name) : target.botId ? toBotSlug(target.botId) : null);
    return raw ? assertSafeBotSlug(raw) : null;
  }

  private normalizeAndValidateKnowledgePath(
    rawPath: string,
    target?: BotKnowledgeTarget,
  ): {
    relPath: string;
    absPath: string;
    scope: KnowledgeFileScope;
    kind: KnowledgeFileKind;
    deletable: boolean;
  } {
    const trimmed = rawPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!trimmed || trimmed.includes("\0") || !trimmed.endsWith(".md")) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path must be a non-empty .md relative path: "${rawPath}"`,
      );
    }

    const botSlug = this.resolveTargetSlug(target);
    let candidate = trimmed;

    // Support concise bot-relative shorthand paths (SOUL.md, INVARIANTS.md, skills/...)
    if (botSlug && !candidate.startsWith("bots/") && !candidate.startsWith("global/") && candidate !== "INVARIANTS.md") {
      candidate = `bots/${botSlug}/${candidate}`;
    }

    const segments = candidate.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((seg) => seg === "." || seg === ".." || seg.startsWith("."))
    ) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Unsafe or hidden segment in knowledge path: "${rawPath}"`,
      );
    }

    const normalizedRel = segments.join("/");
    let scope: KnowledgeFileScope;
    let kind: KnowledgeFileKind;
    let deletable = false;

    if (normalizedRel === "global/INVARIANTS.md" || normalizedRel === "INVARIANTS.md") {
      scope = "global";
      kind = "invariants";
      deletable = false;
    } else if (/^global\/skills\/[a-z0-9][a-z0-9_-]{0,63}\/SKILL\.md$/.test(normalizedRel)) {
      scope = "global";
      kind = "skill";
      deletable = true;
    } else if (/^global\/skills\/[a-z0-9][a-z0-9_-]{0,63}\/references\/[^/]+\.md$/.test(normalizedRel)) {
      scope = "global";
      kind = "reference";
      deletable = true;
    } else if (botSlug && normalizedRel === `bots/${botSlug}/SOUL.md`) {
      scope = "bot";
      kind = "soul";
      deletable = false;
    } else if (botSlug && normalizedRel === `bots/${botSlug}/INVARIANTS.md`) {
      scope = "bot";
      kind = "invariants";
      deletable = false;
    } else if (
      botSlug &&
      new RegExp(`^bots/${botSlug}/skills/[a-z0-9][a-z0-9_-]{0,63}/SKILL\\.md$`).test(normalizedRel)
    ) {
      scope = "bot";
      kind = "skill";
      deletable = true;
    } else if (
      botSlug &&
      new RegExp(`^bots/${botSlug}/skills/[a-z0-9][a-z0-9_-]{0,63}/references/[^/]+\\.md$`).test(normalizedRel)
    ) {
      scope = "bot";
      kind = "reference";
      deletable = true;
    } else {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" is outside the permitted Bot/Global markdown locations.`,
      );
    }

    const absPath = resolve(this.rootDir, ...segments);
    const relCheck = relative(this.rootDir, absPath);
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Knowledge path "${rawPath}" escapes repository root.`,
      );
    }

    return { relPath: normalizedRel, absPath, scope, kind, deletable };
  }

  private collectSkillFiles(baseDir: string, relPrefix: string, scope: KnowledgeFileScope): KnowledgeFileNode[] {
    if (!existsSync(baseDir)) return [];
    let realRoot: string;
    let realBaseDir: string;
    try {
      realRoot = realpathSync(this.rootDir);
      realBaseDir = realpathSync(baseDir);
    } catch {
      return [];
    }
    const baseRel = relative(realRoot, realBaseDir);
    if (!baseRel || baseRel === "." || baseRel.startsWith("..") || isAbsolute(baseRel)) {
      return [];
    }

    const isInside = (parentReal: string, candidate: string): string | null => {
      try {
        const realCand = realpathSync(candidate);
        const rel = relative(parentReal, realCand);
        if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return null;
        return realCand;
      } catch {
        return null;
      }
    };

    const nodes: KnowledgeFileNode[] = [];
    for (const entry of readdirSync(realBaseDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (!SAFE_BOT_SLUG_RE.test(entry.name)) continue;
      const skillDir = join(realBaseDir, entry.name);
      let realSkillDir: string | null;
      if (!entry.isSymbolicLink() && entry.isDirectory()) {
        realSkillDir = skillDir;
      } else if (!entry.isSymbolicLink() && entry.isFile()) {
        continue;
      } else {
        realSkillDir = isInside(realBaseDir, skillDir);
        if (!realSkillDir) continue;
        try {
          if (!statSync(realSkillDir).isDirectory()) continue;
        } catch {
          continue;
        }
      }
      const skillMd = join(realSkillDir, "SKILL.md");
      const realSkillMd = isInside(realSkillDir, skillMd);
      if (realSkillMd) {
        try {
          const st = statSync(realSkillMd);
          if (st.isFile()) {
            nodes.push({
              path: `${relPrefix}/${entry.name}/SKILL.md`,
              name: `${entry.name}/SKILL.md`,
              kind: "skill",
              scope,
              exists: true,
              editable: true,
              deletable: true,
              byteSize: st.size,
            });
          }
        } catch {
          // ignore
        }
      }
      const refsDir = join(realSkillDir, "references");
      const realRefsDir = isInside(realSkillDir, refsDir);
      if (realRefsDir) {
        for (const refEnt of readdirSync(realRefsDir, { withFileTypes: true })) {
          if (refEnt.name.startsWith(".") || !refEnt.name.endsWith(".md")) continue;
          const refPath = join(realRefsDir, refEnt.name);
          let realRefPath: string | null;
          if (!refEnt.isSymbolicLink() && refEnt.isFile()) {
            realRefPath = refPath;
          } else if (!refEnt.isSymbolicLink() && refEnt.isDirectory()) {
            continue;
          } else {
            realRefPath = isInside(realRefsDir, refPath);
          }
          if (!realRefPath) continue;
          try {
            const st = statSync(realRefPath);
            if (!st.isFile()) continue;
            nodes.push({
              path: `${relPrefix}/${entry.name}/references/${refEnt.name}`,
              name: `${entry.name}/references/${refEnt.name}`,
              kind: "reference",
              scope,
              exists: true,
              editable: true,
              deletable: true,
              byteSize: st.size,
            });
          } catch {
            // ignore
          }
        }
      }
    }
    return nodes.sort((a, b) => a.path.localeCompare(b.path));
  }

  private collectExternalSkillNodes(): KnowledgeFileNode[] {
    const byName = new Map<string, KnowledgeFileNode>();
    for (const extDir of this.resolveExternalSkillDirs()) {
      if (!existsSync(extDir)) continue;
      for (const entry of listSkillsInDir(extDir, "external", "external")) {
        if (!SKILL_SLUG_REGEX.test(entry.name) || byName.has(entry.name)) continue;
        const loaded = loadSkillFromDir(extDir, entry.name, "external");
        const byteSize = loaded && existsSync(loaded.skillFile) ? statSync(loaded.skillFile).size : undefined;
        byName.set(entry.name, {
          path: `external/${entry.name}/SKILL.md`,
          name: `${entry.name}/SKILL.md`,
          kind: "skill",
          scope: "external",
          exists: true,
          editable: false,
          deletable: false,
          ...(byteSize !== undefined ? { byteSize } : {}),
          ...(entry.description ? { description: entry.description } : {}),
        });
      }
    }
    return [...byName.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  private computeInvariantsBudget(absPath: string): InvariantsBudget {
    if (!existsSync(absPath)) {
      return {
        lineCount: 0,
        maxLines: MAX_INVARIANTS_COUNT,
        byteSize: 0,
        maxBytes: MAX_INVARIANTS_BYTES,
      };
    }
    const content = readFileSync(absPath, "utf-8");
    const byteSize = Buffer.byteLength(content, "utf-8");
    let lineCount = 0;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/^-\s+/.test(line)) {
        lineCount += 1;
      }
    }
    return {
      lineCount,
      maxLines: MAX_INVARIANTS_COUNT,
      byteSize,
      maxBytes: MAX_INVARIANTS_BYTES,
    };
  }

  private parseExternalSkillPath(rawPath: string): string | null {
    const trimmed = rawPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    const m = /^external\/([a-z0-9][a-z0-9_-]{0,63})\/SKILL\.md$/.exec(trimmed);
    return m?.[1] ?? null;
  }

  public listKnowledgeTree(target?: BotKnowledgeTarget): KnowledgeTreeResponse {
    const botSlug = this.resolveTargetSlug(target);
    const files: KnowledgeFileNode[] = [];
    let botInvAbs: string | null = null;

    if (botSlug) {
      const botDir = this.resolveSafeBotDir(botSlug);
      const soulPath = join(botDir, "SOUL.md");
      const soulExists = existsSync(soulPath);
      files.push({
        path: `bots/${botSlug}/SOUL.md`,
        name: "SOUL.md",
        kind: "soul",
        scope: "bot",
        exists: soulExists,
        editable: true,
        deletable: false,
        ...(soulExists ? { byteSize: statSync(soulPath).size } : {}),
      });

      const invPath = join(botDir, "INVARIANTS.md");
      botInvAbs = invPath;
      const invExists = existsSync(invPath);
      files.push({
        path: `bots/${botSlug}/INVARIANTS.md`,
        name: "INVARIANTS.md",
        kind: "invariants",
        scope: "bot",
        exists: invExists,
        editable: true,
        deletable: false,
        ...(invExists ? { byteSize: statSync(invPath).size } : {}),
      });

      files.push(...this.collectSkillFiles(join(botDir, "skills"), `bots/${botSlug}/skills`, "bot"));
    }

    const globalFiles: KnowledgeFileNode[] = [];
    const globalInvAbs = this.globalInvariantsPath();
    const globalInvRel = globalInvAbs.endsWith(join("global", "INVARIANTS.md"))
      ? "global/INVARIANTS.md"
      : "INVARIANTS.md";
    const globalInvExists = existsSync(globalInvAbs);
    globalFiles.push({
      path: globalInvRel,
      name: globalInvRel,
      kind: "invariants",
      scope: "global",
      exists: globalInvExists,
      editable: true,
      deletable: false,
      ...(globalInvExists ? { byteSize: statSync(globalInvAbs).size } : {}),
    });
    globalFiles.push(
      ...this.collectSkillFiles(join(this.rootDir, "global", "skills"), "global/skills", "global"),
    );

    const externalSkills = this.collectExternalSkillNodes();
    const globalInvariantsBudget = this.computeInvariantsBudget(globalInvAbs);
    const invariantsBudget = botInvAbs ? this.computeInvariantsBudget(botInvAbs) : globalInvariantsBudget;

    return {
      ...(botSlug ? { botSlug } : {}),
      files,
      globalFiles,
      externalSkills,
      invariantsBudget,
      globalInvariantsBudget,
    };
  }

  private async logFileCommits(relPath: string, limit = 5): Promise<KnowledgeCommitSummary[]> {
    if (!existsSync(join(this.rootDir, ".git"))) return [];
    try {
      const { stdout } = await this.runKnowledgeGit([
        "log",
        `-${limit}`,
        "--format=%H%x1f%h%x1f%aI%x1f%s",
        "--",
        relPath,
      ]);
      return stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [oid = "", shortOid = "", authoredAt = "", subject = ""] = line.split("\x1f");
          return { oid, shortOid, authoredAt, subject };
        })
        .filter((c) => c.oid.length >= 7);
    } catch {
      return [];
    }
  }

  public async readKnowledgeFile(
    rawPath: string,
    opts?: { target?: BotKnowledgeTarget },
  ): Promise<KnowledgeFileReadResult> {
    const extSkillName = this.parseExternalSkillPath(rawPath);
    if (extSkillName) {
      for (const extDir of this.resolveExternalSkillDirs()) {
        const loaded = loadSkillFromDir(extDir, extSkillName, "external");
        if (loaded) {
          return {
            path: `external/${extSkillName}/SKILL.md`,
            content: loaded.raw,
            exists: true,
            scope: "external",
            kind: "skill",
            editable: false,
            deletable: false,
            commits: [],
          };
        }
      }
      throw new KnowledgeGuardError(
        "KNOWLEDGE_FILE_NOT_FOUND",
        `External skill not found: "${extSkillName}"`,
      );
    }

    const resolved = this.normalizeAndValidateKnowledgePath(rawPath, opts?.target);
    this.assertRealPathContained(resolved.absPath, rawPath);
    const exists = existsSync(resolved.absPath);
    let content = "";
    if (exists) {
      content = readFileSync(resolved.absPath, "utf-8");
    } else if (resolved.kind === "soul") {
      content = DEFAULT_SOUL_MD;
    } else if (resolved.kind === "invariants") {
      content = "# INVARIANTS\n\n";
    }
    const commits = await this.logFileCommits(resolved.relPath, 5);
    return {
      path: resolved.relPath,
      content,
      exists,
      scope: resolved.scope,
      kind: resolved.kind,
      editable: true,
      deletable: resolved.deletable,
      commits,
    };
  }

  public async writeKnowledgeFile(
    rawPath: string,
    content: string,
    opts?: { target?: BotKnowledgeTarget; commitMessage?: string; confirmGlobal?: boolean },
  ): Promise<KnowledgeFileWriteResult> {
    if (rawPath.trim().replaceAll("\\", "/").replace(/^\/+/, "").startsWith("external/")) {
      throw new KnowledgeGuardError(
        "EXTERNAL_SKILL_READ_ONLY",
        `External shared skill "${rawPath}" is read-only and cannot be edited.`,
      );
    }

    const resolved = this.normalizeAndValidateKnowledgePath(rawPath, opts?.target);
    this.assertRealPathContained(resolved.absPath, rawPath);
    if (resolved.scope === "global" && !opts?.confirmGlobal) {
      throw new KnowledgeGuardError(
        "GLOBAL_EDIT_CONFIRM_REQUIRED",
        `Editing global knowledge file "${resolved.relPath}" requires explicit confirmation (confirmGlobal: true).`,
      );
    }

    assertNoSecrets(content);
    if (resolved.kind === "invariants") {
      parseAndValidateInvariants(content);
    } else if (resolved.kind === "skill") {
      parseAndValidateSkillMarkdown(content);
    }

    const normalizedContent = content.endsWith("\n") ? content : `${content}\n`;
    mkdirSync(dirname(resolved.absPath), { recursive: true });
    this.assertRealPathContained(resolved.absPath, rawPath);
    writeFileSync(resolved.absPath, normalizedContent, "utf-8");

    if (!existsSync(join(this.rootDir, ".git"))) {
      await this.init();
    }

    await this.runKnowledgeGit(["add", "--", resolved.relPath]);
    const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", resolved.relPath])).stdout.trim();
    const changed = status.length > 0;
    if (changed) {
      const msg =
        opts?.commitMessage?.trim() ||
        `knowledge(${resolved.scope}): update ${resolved.relPath}`;
      await this.runKnowledgeGit(["commit", "-m", msg, "--", resolved.relPath]);
    }

    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    return {
      path: resolved.relPath,
      commitOid,
      byteSize: Buffer.byteLength(normalizedContent, "utf-8"),
      changed,
    };
  }

  public async deleteKnowledgeFile(
    rawPath: string,
    opts?: { target?: BotKnowledgeTarget; confirmGlobal?: boolean },
  ): Promise<{ path: string; commitOid: string; deleted: true }> {
    if (rawPath.trim().replaceAll("\\", "/").replace(/^\/+/, "").startsWith("external/")) {
      throw new KnowledgeGuardError(
        "EXTERNAL_SKILL_READ_ONLY",
        `External shared skill "${rawPath}" is read-only and cannot be deleted.`,
      );
    }

    const resolved = this.normalizeAndValidateKnowledgePath(rawPath, opts?.target);
    this.assertRealPathContained(resolved.absPath, rawPath);
    if (!resolved.deletable) {
      throw new KnowledgeGuardError(
        "PROTECTED_KNOWLEDGE_FILE",
        `Core knowledge file "${resolved.relPath}" cannot be deleted.`,
      );
    }
    if (resolved.scope === "global" && !opts?.confirmGlobal) {
      throw new KnowledgeGuardError(
        "GLOBAL_EDIT_CONFIRM_REQUIRED",
        `Deleting global knowledge file "${resolved.relPath}" requires explicit confirmation (confirmGlobal: true).`,
      );
    }
    if (!existsSync(resolved.absPath)) {
      throw new KnowledgeGuardError(
        "KNOWLEDGE_FILE_NOT_FOUND",
        `Knowledge file not found: "${resolved.relPath}"`,
      );
    }

    rmSync(resolved.absPath, { force: true });
    // Prune empty skill parent directory if empty
    const parent = dirname(resolved.absPath);
    try {
      if (existsSync(parent) && readdirSync(parent).length === 0) {
        rmSync(parent, { recursive: true, force: true });
      }
    } catch {
      // ignore non-empty dir
    }

    await this.runKnowledgeGit(["add", "-A", "--", resolved.relPath]);
    const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", resolved.relPath])).stdout.trim();
    if (status) {
      await this.runKnowledgeGit([
        "commit",
        "-m",
        `knowledge(${resolved.scope}): delete ${resolved.relPath}`,
        "--",
        resolved.relPath,
      ]);
    }

    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    return { path: resolved.relPath, commitOid, deleted: true };
  }
}

/** Backward-compatible alias for `KnowledgeRegistry`. */
export { KnowledgeRegistry as KnowledgeRepository };
