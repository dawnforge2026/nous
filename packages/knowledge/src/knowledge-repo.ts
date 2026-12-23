import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { runGit } from "@nous/git-workspace";
import type {
  EffortLevel,
  InvariantEntry,
  PermissionLevel,
  SkillDraft,
  SkillIndexEntry,
} from "@nous/protocol";
import {
  mergeInvariantLayers,
  mergeInvariantSnippet,
  parseAndValidateInvariants,
} from "./invariants.js";
import { assertNoSecrets } from "./secret-guard.js";
import {
  listSkillsInDir,
  loadSkillFromDir,
  loadSkillReferenceFromDir,
  parseAndValidateSkillMarkdown,
  type LoadedSkill,
  type LoadedSkillReference,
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
  /** Soft byte budget for `compileTurnContext().systemPromptSection` (default 32 KB). */
  maxTurnContextBytes?: number;
}

const SAFE_BOT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
  private readonly maxTurnContextBytes: number;

  constructor(rootDir: string, opts: KnowledgeRegistryOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.externalSkillDirs = (opts.externalSkillDirs ?? []).map((d) => resolve(d));
    this.maxTurnContextBytes = Math.max(
      1024,
      opts.maxTurnContextBytes ?? DEFAULT_TURN_CONTEXT_SOFT_CAP_BYTES,
    );
  }

  public async init(opts: { soulMd?: string; invariantsMd?: string } = {}): Promise<void> {
    mkdirSync(this.rootDir, { recursive: true });
    mkdirSync(join(this.rootDir, "global", "skills"), { recursive: true });
    mkdirSync(join(this.rootDir, "skills"), { recursive: true });
    mkdirSync(join(this.rootDir, "packs"), { recursive: true });
    mkdirSync(join(this.rootDir, "bots"), { recursive: true });

    const isGitRepo = existsSync(join(this.rootDir, ".git"));
    if (!isGitRepo) {
      await runGit(this.rootDir, ["init", "-b", "main"], GIT_AUTHOR_ENV);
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
      await runGit(this.rootDir, ["add", ...addList], GIT_AUTHOR_ENV);
      const status = (await runGit(this.rootDir, ["status", "--porcelain"])).stdout.trim();
      if (status) {
        await runGit(
          this.rootDir,
          ["commit", "-m", "chore(knowledge): initialize three-layer knowledge registry"],
          GIT_AUTHOR_ENV,
        );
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

    // Layer 3 (lowest precedence): External read-only skill dirs
    for (const extDir of this.externalSkillDirs) {
      for (const entry of listSkillsInDir(extDir, "external", "external")) {
        byName.set(entry.name, entry);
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

    for (const extDir of this.externalSkillDirs) {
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

    await runGit(this.rootDir, ["add", "--", ...filesToStage], GIT_AUTHOR_ENV);
    const status = (await runGit(this.rootDir, ["status", "--porcelain"])).stdout.trim();
    if (status) {
      await runGit(
        this.rootDir,
        ["commit", "-m", `knowledge(${draft.kind}): apply draft ${draft.id} (${draft.title})`],
        GIT_AUTHOR_ENV,
      );
    }

    const commitOid = (await runGit(this.rootDir, ["rev-parse", "HEAD"])).stdout.trim();
    return { filePath, relativePath, commitOid, ...(botBlueprint ? { botBlueprint } : {}) };
  }

  public async revertCommit(commitOid: string): Promise<string> {
    await runGit(this.rootDir, ["revert", "--no-edit", commitOid], GIT_AUTHOR_ENV);
    return (await runGit(this.rootDir, ["rev-parse", "HEAD"])).stdout.trim();
  }

  public async logCommits(limit = 10): Promise<Array<{ oid: string; subject: string }>> {
    const { stdout } = await runGit(this.rootDir, ["log", `-${limit}`, "--format=%H %s"]);
    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(" ");
        return { oid: line.slice(0, sp), subject: line.slice(sp + 1) };
      });
  }
}

/** Backward-compatible alias for `KnowledgeRegistry`. */
export { KnowledgeRegistry as KnowledgeRepository };
