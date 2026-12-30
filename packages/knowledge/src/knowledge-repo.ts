import { createHash } from "node:crypto";
import {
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
import { withGitRepoLock } from "./git-repo-lock.js";
import {
  KNOWLEDGE_COMMIT_SHA_REGEX,
  SKILL_SLUG_REGEX,
  type BrowserFlowInput,
  type BrowserFlowRecord,
  type DesktopCuaFlowInput,
  type DesktopCuaFlowRecord,
  type MobileCuaFlowInput,
  type MobileCuaFlowRecord,
  type EffortLevel,
  type InvariantEntry,
  type InvariantGuardRule,
  type InvariantsBudget,
  type KnowledgeCombinedInvariantsWarning,
  type KnowledgeCommitDiff,
  type KnowledgeCommitSummary,
  type KnowledgeDiagnosticsResponse,
  type KnowledgeDiagnosticsResult,
  type KnowledgeFileKind,
  type KnowledgeFileNode,
  type KnowledgeFileReadResult,
  type KnowledgeFileScope,
  type KnowledgeFileWriteResult,
  type KnowledgeHistoryEntry,
  type KnowledgeInvalidSkillDiagnostic,
  type KnowledgeMalformedGuardDiagnostic,
  type KnowledgeMemoryDiagnostics,
  type KnowledgeRevertResult,
  type KnowledgeShadowedSkillDiagnostic,
  type KnowledgeStaleInvariantDiagnostic,
  type KnowledgeTreeResponse,
  type KnowledgeVerifyInvariantResult,
  type MemoryCardDetail,
  type MemoryCardRecord,
  type MemoryQuotasConfig,
  type MemoryQuotasSnapshot,
  type PermissionLevel,
  type PromptTemplate,
  type PromptTemplateScope,
  type PromptTemplateUpsertInput,
  type SkillDraft,
  type SkillIndexEntry,
  type WorkflowRecipeInput,
  type WorkflowRecipeRecord,
} from "@nous/protocol";
import {
  extractInvariantGuards,
  MAX_INVARIANTS_BYTES,
  MAX_INVARIANTS_COUNT,
  mergeInvariantLayers,
  mergeInvariantSnippet,
  parseAndValidateInvariants,
  type ExtractedInvariantGuards,
} from "./invariants.js";
import { assertNoSecrets, KnowledgeGuardError, redactSecrets } from "./secret-guard.js";
import { isSafeAutoApplicableSkillPatch } from "./draft-quality-gate.js";
import {
  extractMarkdownHeadings,
  searchKnowledgeIndex as runBilingualKnowledgeSearch,
  type KnowledgeSearchDocument,
  type KnowledgeSearchHit,
} from "./search.js";
import {
  listSkillsInDir,
  loadSkillFromDir,
  loadSkillReferenceFromDir,
  parseAndValidateSkillMarkdown,
  scanSkillsWithDiagnostics,
  type InvalidSkillDiagnostic,
  type LoadedSkill,
  type LoadedSkillReference,
  type SkillLayerSource,
} from "./skills-loader.js";
import {
  assertValidTemplateSlug,
  BUILTIN_PROMPT_TEMPLATES,
  getBuiltinPromptTemplate,
  isBuiltinPromptTemplateSlug,
  parsePromptTemplateMarkdown,
  serializePromptTemplateMarkdown,
} from "./templates.js";
import {
  assertValidRecipeSlug,
  BUILTIN_WORKFLOW_RECIPES,
  getBuiltinWorkflowRecipe,
  isBuiltinWorkflowRecipeSlug,
  parseWorkflowRecipeJson,
  serializeWorkflowRecipeJson,
} from "./recipes.js";
import {
  assertValidBrowserFlowSlug,
  parseBrowserFlowJson,
  serializeBrowserFlowJson,
} from "./browser-flows.js";
import {
  assertValidDesktopFlowSlug,
  parseDesktopFlowJson,
  serializeDesktopFlowJson,
} from "./desktop-flows.js";
import {
  assertValidMobileFlowSlug,
  parseMobileFlowJson,
  serializeMobileFlowJson,
} from "./mobile-flows.js";
import {
  MemoryStore,
  toProjectSlug,
  type MemoryCardCorroborateParams,
  type MemoryCardDeleteParams,
  type MemoryCardListFilter,
  type MemoryCardLocation,
  type MemoryCardUpsertParams,
  type MemoryCorroborateResult,
  type MemoryDeleteResult,
  type MemoryUpsertResult,
} from "./memory-store.js";

const GIT_NULL_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";

const GIT_INTERNAL_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Nous Knowledge",
  GIT_AUTHOR_EMAIL: "knowledge@nous.local",
  GIT_COMMITTER_NAME: "Nous Knowledge",
  GIT_COMMITTER_EMAIL: "knowledge@nous.local",
  GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
};

const MAX_COMMIT_DIFF_BYTES = 1024 * 1024;
const INVARIANT_VERIFY_LINE_RE =
  /^(\s*-\s+\[)([a-zA-Z0-9._-]+)(\]\s+\(verified_at:\s*)(\d{4}-\d{2}-\d{2})(\)\s+(.+))$/;

function parseIsoUtcDayMs(dateStr: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.getTime();
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // Back off UTF-8 continuation bytes so we never split a multi-byte character
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: `${buf.subarray(0, end).toString("utf-8")}\n\n... [diff truncated at 1 MiB]\n`,
    truncated: true,
  };
}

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

function safeStatDir(p: string): Stats | null {
  try {
    const st = statSync(p);
    return st.isDirectory() ? st : null;
  } catch {
    return null;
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
  projectId?: string;
  projectSlug?: string;
  projectName?: string;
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

export interface ShadowedSkillDiagnostic {
  name: string;
  activeSource: SkillLayerSource;
  activePath: string;
  shadowedSource: SkillLayerSource;
  shadowedPath: string;
}

export interface StaleInvariantDiagnostic {
  id: string;
  verifiedAt: string;
  ageDays: number;
  rule: string;
}

export interface ContextBudgetDiagnostic {
  byteSize: number;
  maxBytes: number;
  utilizationRatio: number;
  truncated: boolean;
  warnings: string[];
  skillCount: number;
  invariantCount: number;
}

export interface CombinedInvariantsBudgetWarning extends KnowledgeCombinedInvariantsWarning {
  entryCount: number;
  maxEntries: number;
  message: string;
}

export interface KnowledgeDiagnosticReport {
  invalidSkills: InvalidSkillDiagnostic[];
  shadowedSkills: ShadowedSkillDiagnostic[];
  staleInvariants: StaleInvariantDiagnostic[];
  contextBudget: ContextBudgetDiagnostic;
  combinedInvariantsWarnings: KnowledgeCombinedInvariantsWarning[];
  invariantsBudgetWarnings: CombinedInvariantsBudgetWarning[];
  malformedInvariantGuards: KnowledgeMalformedGuardDiagnostic[];
}

export type KnowledgeRepoDiagnosticReport = KnowledgeDiagnosticsResult & {
  warnings: string[];
  combinedInvariantsWarnings: KnowledgeCombinedInvariantsWarning[];
  invariantsBudgetWarnings: CombinedInvariantsBudgetWarning[];
  malformedInvariantGuards: KnowledgeMalformedGuardDiagnostic[];
};

export interface KnowledgeDiagnoseOptions {
  staleInvariantDays?: number;
  nowMs?: number;
  maxBytes?: number;
}

export interface CompiledKnowledgeContext {
  soulMd: string;
  invariantsMd: string;
  invariants: InvariantEntry[];
  skillIndex: SkillIndexEntry[];
  memoryIndex?: MemoryCardRecord[];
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
  /** Optional L4 bounded memory quotas override. */
  memoryQuotas?: Partial<MemoryQuotasConfig>;
  /** Enable L4 active memory index injection into `compileTurnContext` (default true). */
  memoryEnabled?: boolean;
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
  public readonly memory: MemoryStore;
  private readonly externalSkillDirs: string[];
  private readonly includeDefaultExternalSkills: boolean;
  private readonly defaultExternalSkillsDir?: string;
  private readonly maxTurnContextBytes: number;
  private readonly memoryEnabled: boolean;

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
    this.memoryEnabled = opts.memoryEnabled ?? true;
    this.memory = new MemoryStore(this.rootDir, {
      quotas: opts.memoryQuotas,
    });
  }

  public listMemoryCards(filter?: MemoryCardListFilter): MemoryCardDetail[] {
    return this.memory.listCards(filter);
  }

  public readMemoryCard(
    loc: MemoryCardLocation,
    opts?: { now?: Date; staleDays?: number },
  ): MemoryCardDetail | null {
    return this.memory.readCard(loc, opts);
  }

  public upsertMemoryCard(params: MemoryCardUpsertParams): Promise<MemoryUpsertResult> {
    return this.memory.upsertCard(params);
  }

  public corroborateMemoryCard(params: MemoryCardCorroborateParams): Promise<MemoryCorroborateResult> {
    return this.memory.corroborateCard(params);
  }

  public listAllIndexableKnowledgeEntries(opts?: { includeExternalSkills?: boolean }): {
    memoryCards: MemoryCardDetail[];
    skills: Array<{
      scope: "global" | "bot" | "external";
      scopeId: string;
      entry: SkillIndexEntry;
      loaded: LoadedSkill | null;
    }>;
    invariants: Array<{
      scope: "global" | "bot";
      scopeId: string;
      entry: InvariantEntry;
    }>;
  } {
    const includeExternalSkills = opts?.includeExternalSkills !== false;
    const memoryCards = this.memoryEnabled
      ? this.memory.listCards({ scope: "all", includeExpired: false })
      : [];

    const skills: Array<{
      scope: "global" | "bot" | "external";
      scopeId: string;
      entry: SkillIndexEntry;
      loaded: LoadedSkill | null;
    }> = [];
    const seenSkillKey = new Set<string>();

    const pushManagedGlobalDir = (dirAbs: string, relPrefix: string) => {
      for (const entry of listSkillsInDir(dirAbs, "global", relPrefix)) {
        const k = `global::${entry.name}`;
        if (seenSkillKey.has(k)) continue;
        seenSkillKey.add(k);
        const loaded = this.loadSkill(entry.name, undefined);
        skills.push({ scope: "global", scopeId: "", entry, loaded });
      }
    };

    if (includeExternalSkills) {
      for (const entry of this.listSkillIndex(undefined)) {
        const scope: "global" | "external" = entry.source === "external" ? "external" : "global";
        const k = `${scope}::${entry.name}`;
        if (seenSkillKey.has(k)) continue;
        seenSkillKey.add(k);
        // Only read full SKILL.md bodies for managed repo skills; external skills (which may contain
        // thousands of third-party files in ~/.agents/skills) are indexed via lightweight metadata
        // so Hub startup sync stays fast (< 15ms).
        const loaded = scope === "external" ? null : this.loadSkill(entry.name, undefined);
        skills.push({ scope, scopeId: "", entry, loaded });
      }
    } else {
      pushManagedGlobalDir(join(this.rootDir, "global", "skills"), "global/skills");
      pushManagedGlobalDir(join(this.rootDir, "skills"), "skills");
    }

    const invariants: Array<{
      scope: "global" | "bot";
      scopeId: string;
      entry: InvariantEntry;
    }> = [];
    const globalInvIds = new Set<string>();
    for (const inv of this.readInvariants(undefined).entries) {
      globalInvIds.add(inv.id);
      invariants.push({ scope: "global", scopeId: "", entry: inv });
    }

    const botsRoot = join(this.rootDir, "bots");
    const botsStat = safeLstat(botsRoot);
    if (botsStat && !botsStat.isSymbolicLink() && botsStat.isDirectory()) {
      for (const ent of readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (ent.name.startsWith(".") || !SAFE_BOT_SLUG_RE.test(ent.name)) continue;
        const botSlug = ent.name;
        const botTarget: BotKnowledgeTarget = { slug: botSlug };
        const botSkillsDir = join(botsRoot, botSlug, "skills");
        for (const entry of listSkillsInDir(botSkillsDir, "bot", `bots/${botSlug}/skills`)) {
          const k = `bot:${botSlug}:${entry.name}`;
          if (seenSkillKey.has(k)) continue;
          seenSkillKey.add(k);
          const loaded = this.loadSkill(entry.name, botTarget);
          skills.push({ scope: "bot", scopeId: botSlug, entry, loaded });
        }
        for (const inv of this.readInvariants(botTarget).entries) {
          if (globalInvIds.has(inv.id)) continue;
          invariants.push({ scope: "bot", scopeId: botSlug, entry: inv });
        }
      }
    }

    return { memoryCards, skills, invariants };
  }

  public deleteMemoryCard(params: MemoryCardDeleteParams): Promise<MemoryDeleteResult> {
    return this.memory.deleteCard(params);
  }

  public getMemoryQuotas(): MemoryQuotasSnapshot {
    return this.memory.getQuotas();
  }

  public diagnoseMemory(opts?: {
    now?: Date;
    staleDays?: number;
    quotaWarningRatio?: number;
  }): KnowledgeMemoryDiagnostics {
    return this.memory.diagnose(opts);
  }

  private resolveTargetMemorySlugs(target?: BotKnowledgeTarget): {
    botSlug: string | null;
    projectSlug: string | null;
    packSlugs: string[];
  } {
    const botSlug = target?.slug
      ? assertSafeBotSlug(target.slug)
      : target?.name
        ? toBotSlug(target.name)
        : target?.botId
          ? toBotSlug(target.botId)
          : null;
    const projectSlug = target?.projectSlug?.trim()
      ? target.projectSlug.trim()
      : target?.projectName?.trim()
        ? toProjectSlug(target.projectName)
        : target?.projectId?.trim()
          ? toProjectSlug(target.projectId)
          : null;
    const packSlugs = [
      ...new Set(
        (target?.skillPacks ?? [])
          .map((p) => p.trim())
          .filter(Boolean)
          .map((p) => toBotSlug(p)),
      ),
    ];
    return { botSlug, projectSlug, packSlugs };
  }

  /**
   * Executes internal Knowledge Git commands isolated from host global/system hooks and GPG signing
   * so enterprise hooks can never block or stall Knowledge commits or tests.
   */
  private runKnowledgeGit(args: string[], extraEnv?: Record<string, string>) {
    return runGit(
      this.rootDir,
      ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "core.quotepath=false", ...args],
      extraEnv ? { ...GIT_INTERNAL_ENV, ...extraEnv } : GIT_INTERNAL_ENV,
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
      if (safeStatDir(defaultDir) && !seen.has(defaultDir)) {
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

  private isInsideLogicalRoot(absPath: string): boolean {
    const rel = relative(this.rootDir, resolve(absPath));
    return Boolean(rel && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel));
  }

  private statContainedFile(absPath: string, rawPath: string): Stats | null {
    try {
      this.assertRealPathContained(absPath, rawPath);
      const st = safeLstat(absPath);
      if (!st || st.isSymbolicLink() || !st.isFile()) return null;
      return st;
    } catch {
      return null;
    }
  }

  private hasManagedGitDir(): boolean {
    try {
      const gitStat = safeLstat(join(this.rootDir, ".git"));
      return gitStat !== null && !gitStat.isSymbolicLink();
    } catch {
      return false;
    }
  }

  public async init(opts: { soulMd?: string; invariantsMd?: string } = {}): Promise<void> {
    return withGitRepoLock(this.rootDir, () => this.initUnlocked(opts));
  }

  private async initUnlocked(opts: { soulMd?: string; invariantsMd?: string } = {}): Promise<void> {
    mkdirSync(this.rootDir, { recursive: true });
    for (const sub of ["global", "global/skills", "skills", "packs", "bots"]) {
      const subAbs = join(this.rootDir, sub);
      this.assertRealPathContained(subAbs, sub);
      mkdirSync(subAbs, { recursive: true });
    }

    const gitStat = safeLstat(join(this.rootDir, ".git"));
    if (gitStat?.isSymbolicLink()) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        'Knowledge repository ".git" cannot be a symbolic link.',
      );
    }
    const isGitRepo = gitStat !== null;
    if (!isGitRepo) {
      await this.runKnowledgeGit(["init", "-b", "main"]);
    }

    const toStage: string[] = [];
    const soulPath = join(this.rootDir, "SOUL.md");
    this.assertRealPathContained(soulPath, "SOUL.md");
    if (safeLstat(soulPath) === null) {
      const content = opts.soulMd ?? DEFAULT_SOUL_MD;
      assertNoSecrets(content);
      writeFileSync(soulPath, content, "utf-8");
      toStage.push("SOUL.md");
    }

    const legacyInvPath = join(this.rootDir, "INVARIANTS.md");
    const globalInvPath = join(this.rootDir, "global", "INVARIANTS.md");
    this.assertRealPathContained(globalInvPath, "global/INVARIANTS.md");
    this.assertRealPathContained(legacyInvPath, "INVARIANTS.md");
    const hasGlobalInv = safeLstat(globalInvPath) !== null;
    const hasLegacyInv = safeLstat(legacyInvPath) !== null;
    if (!hasGlobalInv && !hasLegacyInv) {
      const content = opts.invariantsMd ?? DEFAULT_INVARIANTS_MD;
      parseAndValidateInvariants(content);
      writeFileSync(globalInvPath, content, "utf-8");
      toStage.push("global/INVARIANTS.md");
    } else if (!hasGlobalInv && hasLegacyInv) {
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
    const safeSlug = assertSafeBotSlug(slug);
    const botDir = this.resolveSafeBotDir(safeSlug);
    const skillsDir = join(botDir, "skills");
    this.assertRealPathContained(botDir, `bots/${safeSlug}`);
    this.assertRealPathContained(skillsDir, `bots/${safeSlug}/skills`);
    mkdirSync(skillsDir, { recursive: true });
    if (opts.soulMd !== undefined) {
      assertNoSecrets(opts.soulMd);
      const soulPath = join(botDir, "SOUL.md");
      this.assertRealPathContained(soulPath, `bots/${safeSlug}/SOUL.md`);
      writeFileSync(
        soulPath,
        opts.soulMd.endsWith("\n") ? opts.soulMd : `${opts.soulMd}\n`,
        "utf-8",
      );
    }
    if (opts.invariantsMd !== undefined) {
      parseAndValidateInvariants(opts.invariantsMd);
      const invPath = join(botDir, "INVARIANTS.md");
      this.assertRealPathContained(invPath, `bots/${safeSlug}/INVARIANTS.md`);
      writeFileSync(
        invPath,
        opts.invariantsMd.endsWith("\n") ? opts.invariantsMd : `${opts.invariantsMd}\n`,
        "utf-8",
      );
    }
    return botDir;
  }

  public writeSkillPack(packName: string, skills: string[]): string {
    const safePack = toBotSlug(packName);
    const packRel = `packs/${safePack}.json`;
    const packPath = join(this.rootDir, "packs", `${safePack}.json`);
    this.assertRealPathContained(packPath, packRel);
    mkdirSync(dirname(packPath), { recursive: true });
    this.assertRealPathContained(packPath, packRel);
    writeFileSync(packPath, `${JSON.stringify({ name: safePack, skills }, null, 2)}\n`, "utf-8");
    return packPath;
  }

  public readSkillPack(packName: string): string[] {
    const packsRoot = resolve(this.rootDir, "packs");
    const slugPack = toBotSlug(packName);
    const rawNames = [packName, slugPack];
    const seen = new Set<string>();
    for (const candidateName of rawNames) {
      if (
        !candidateName ||
        candidateName.includes("/") ||
        candidateName.includes("\\") ||
        candidateName.includes("..") ||
        candidateName.includes("\0")
      ) {
        continue;
      }
      const p = resolve(packsRoot, `${candidateName}.json`);
      if (seen.has(p)) continue;
      seen.add(p);
      const st = this.statContainedFile(p, `packs/${candidateName}.json`);
      if (!st) continue;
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
      if (this.isInsideLogicalRoot(p)) {
        this.assertRealPathContained(p, relative(this.rootDir, p).replaceAll("\\", "/"));
        const st = safeLstat(p);
        if (st?.isFile()) {
          const content = readFileSync(p, "utf-8");
          assertNoSecrets(content);
          return content;
        }
      } else {
        const st = safeLstat(p);
        if (st && !st.isSymbolicLink() && st.isFile()) {
          const content = readFileSync(p, "utf-8");
          assertNoSecrets(content);
          return content;
        }
      }
    }
    const rootSoul = join(this.rootDir, "SOUL.md");
    this.assertRealPathContained(rootSoul, "SOUL.md");
    const rootSoulStat = safeLstat(rootSoul);
    return rootSoulStat?.isFile() ? readFileSync(rootSoul, "utf-8") : DEFAULT_SOUL_MD;
  }

  private globalInvariantsPath(): string {
    const globalDir = join(this.rootDir, "global");
    const layered = join(globalDir, "INVARIANTS.md");
    try {
      if (safeLstat(globalDir)?.isSymbolicLink()) return layered;
    } catch {
      return layered;
    }
    try {
      if (safeLstat(layered) !== null) return layered;
    } catch {
      return layered;
    }
    const legacy = join(this.rootDir, "INVARIANTS.md");
    try {
      if (safeLstat(legacy) !== null) return legacy;
    } catch {
      return legacy;
    }
    return layered;
  }

  public readInvariants(target?: BotKnowledgeTarget): {
    markdown: string;
    entries: InvariantEntry[];
    byteSize: number;
  } {
    const globalPath = this.globalInvariantsPath();
    const globalRel = globalPath.endsWith(join("global", "INVARIANTS.md"))
      ? "global/INVARIANTS.md"
      : "INVARIANTS.md";
    this.assertRealPathContained(globalPath, globalRel);
    const globalStat = safeLstat(globalPath);
    const globalMd = globalStat?.isFile() ? readFileSync(globalPath, "utf-8") : DEFAULT_INVARIANTS_MD;
    const globalParsed = parseAndValidateInvariants(globalMd);

    let botEntries: InvariantEntry[] = [];
    for (const dir of this.resolveBotDirs(target)) {
      const p = join(dir, "INVARIANTS.md");
      if (this.isInsideLogicalRoot(p)) {
        this.assertRealPathContained(p, relative(this.rootDir, p).replaceAll("\\", "/"));
        const st = safeLstat(p);
        if (st?.isFile()) {
          botEntries = parseAndValidateInvariants(readFileSync(p, "utf-8")).entries;
          break;
        }
      } else {
        const st = safeLstat(p);
        if (st && !st.isSymbolicLink() && st.isFile()) {
          botEntries = parseAndValidateInvariants(readFileSync(p, "utf-8")).entries;
          break;
        }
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
   * Compiles merged `global + bot` declarative L2 invariant guard rules (with Bot entries
   * overriding Global entries by `invariantId`). Malformed guard tags are non-blocking and
   * silently ignored here (surfaced in `diagnose()` / `readInvariantGuardsWithDiagnostics()`).
   */
  public readInvariantGuards(target?: BotKnowledgeTarget): InvariantGuardRule[] {
    return this.readInvariantGuardsWithDiagnostics(target).guards;
  }

  public readInvariantGuardsWithDiagnostics(target?: BotKnowledgeTarget): ExtractedInvariantGuards {
    const botSlug = target
      ? target.slug ??
        (target.name ? toBotSlug(target.name) : target.botId ? toBotSlug(target.botId) : null)
      : null;
    const scope = botSlug ? `bot:${botSlug}` : "global";
    const { entries } = this.readInvariants(target);
    return extractInvariantGuards(entries, { scope });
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

    // Bot-private skills under bots/<slug>/skills/ are ALWAYS visible to their owning Bot
    return all.filter((entry) => entry.source === "bot" || allowed.has(entry.name));
  }

  /**
   * Returns true when `skillName` exists in the target Bot's private `skills/` directory.
   */
  public hasBotPrivateSkill(skillName: string, target?: BotKnowledgeTarget): boolean {
    const cleanName = skillName.trim();
    if (!target || !cleanName) return false;
    for (const dir of this.resolveBotDirs(target)) {
      if (loadSkillFromDir(join(dir, "skills"), cleanName, "bot")) {
        return true;
      }
    }
    return false;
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

    let systemPromptSection = `${headerBlock}\n${bodyLines.join("\n")}`;

    let memoryIndex: MemoryCardRecord[] | undefined;
    if (this.memoryEnabled) {
      const memSlugs = this.resolveTargetMemorySlugs(target);
      const l4 = this.memory.compileL4IndexSection(memSlugs);
      if (l4.section) {
        systemPromptSection = `${systemPromptSection}\n\n${l4.section}`;
        memoryIndex = l4.cards;
      }
    }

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
      ...(memoryIndex ? { memoryIndex } : {}),
      systemPromptSection,
      byteSize,
      truncated,
      warnings,
    };
  }

  private buildCombinedInvariantsWarning(
    scope: string,
    mergedMarkdown: string,
    entryCount: number,
  ): CombinedInvariantsBudgetWarning | null {
    const byteSize = Buffer.byteLength(mergedMarkdown, "utf-8");
    const overBytes = byteSize > MAX_INVARIANTS_BYTES;
    const overCount = entryCount > MAX_INVARIANTS_COUNT;
    if (!overBytes && !overCount) return null;

    const reasons: string[] = [];
    if (overBytes) {
      reasons.push(`${byteSize} bytes > ${MAX_INVARIANTS_BYTES}-byte soft budget`);
    }
    if (overCount) {
      reasons.push(`${entryCount} entries > ${MAX_INVARIANTS_COUNT}-entry soft budget`);
    }
    return {
      scope,
      byteSize,
      maxBytes: MAX_INVARIANTS_BYTES,
      count: entryCount,
      maxCount: MAX_INVARIANTS_COUNT,
      entryCount,
      maxEntries: MAX_INVARIANTS_COUNT,
      message: `Combined global + bot INVARIANTS.md for ${scope} exceeds soft budget (${reasons.join("; ")}).`,
    };
  }

  /**
   * Diagnostics across all active Knowledge layers:
   * - `invalidSkills`: malformed YAML, invalid slugs, secret-contaminated skills, or escaping symlinks
   * - `shadowedSkills`: lower-precedence skills shadowed by higher-precedence layers (`bot > global > external`)
   * - `staleInvariants`: invariants whose `verified_at` is older than `staleInvariantDays` (default 90)
   * - `contextBudget`: compiled L1+L2+L3 turn context size, ratio, truncation state, and warnings
   * - `invariantsBudgetWarnings`: non-blocking warnings when merged global + bot INVARIANTS exceed soft caps
   */
  public diagnose(opts?: { staleInvariantDays?: number; now?: Date }): KnowledgeRepoDiagnosticReport;
  public diagnose(
    target: BotKnowledgeTarget | undefined,
    opts: KnowledgeDiagnoseOptions,
  ): KnowledgeDiagnosticReport;
  public diagnose(
    arg1?: BotKnowledgeTarget | { staleInvariantDays?: number; now?: Date },
    arg2?: KnowledgeDiagnoseOptions,
  ): KnowledgeRepoDiagnosticReport | KnowledgeDiagnosticReport {
    if (
      arg2 !== undefined ||
      (arg1 !== undefined && ("slug" in arg1 || "name" in arg1 || "botId" in arg1))
    ) {
      return this.diagnoseLayerContext(arg1 as BotKnowledgeTarget | undefined, arg2 ?? {});
    }
    return this.diagnoseRepo(
      (arg1 as { staleInvariantDays?: number; now?: Date } | undefined) ?? {},
    );
  }

  private diagnoseLayerContext(
    target?: BotKnowledgeTarget,
    opts: KnowledgeDiagnoseOptions = {},
  ): KnowledgeDiagnosticReport {
    const staleInvariantDays = Math.max(0, opts.staleInvariantDays ?? 90);
    const nowMs = opts.nowMs ?? Date.now();
    const invalidSkills: InvalidSkillDiagnostic[] = [];
    const shadowedSkills: ShadowedSkillDiagnostic[] = [];

    // Scan layers in LOWEST -> HIGHEST precedence order to capture exact shadowing
    const layers: Array<{ dir: string; source: SkillLayerSource; prefix: string }> = [];
    const extDirs = this.resolveExternalSkillDirs();
    for (let i = extDirs.length - 1; i >= 0; i--) {
      layers.push({ dir: extDirs[i]!, source: "external", prefix: "external" });
    }
    layers.push({ dir: join(this.rootDir, "skills"), source: "global", prefix: "skills" });
    layers.push({
      dir: join(this.rootDir, "global", "skills"),
      source: "global",
      prefix: "global/skills",
    });

    const botSlug =
      target?.slug ??
      (target?.name ? toBotSlug(target.name) : target?.botId ? toBotSlug(target.botId) : null);
    const botDirs = this.resolveBotDirs(target);
    for (let i = botDirs.length - 1; i >= 0; i--) {
      const prefix = botSlug ? `bots/${botSlug}/skills` : "bot/skills";
      layers.push({ dir: join(botDirs[i]!, "skills"), source: "bot", prefix });
    }

    const activeByName = new Map<string, { source: SkillLayerSource; path: string }>();
    for (const layer of layers) {
      const scanned = scanSkillsWithDiagnostics(layer.dir, layer.source, layer.prefix);
      invalidSkills.push(...scanned.invalid);
      for (const entry of scanned.valid) {
        const prev = activeByName.get(entry.name);
        if (prev) {
          shadowedSkills.push({
            name: entry.name,
            activeSource: layer.source,
            activePath: entry.path,
            shadowedSource: prev.source,
            shadowedPath: prev.path,
          });
        }
        activeByName.set(entry.name, { source: layer.source, path: entry.path });
      }
    }

    const compiled = this.compileTurnContext(target, { maxBytes: opts.maxBytes });
    const staleInvariants: StaleInvariantDiagnostic[] = [];
    const msPerDay = 86_400_000;
    for (const inv of compiled.invariants) {
      const parsedMs = Date.parse(`${inv.verifiedAt}T00:00:00Z`);
      if (!Number.isFinite(parsedMs)) continue;
      const ageDays = Math.floor((nowMs - parsedMs) / msPerDay);
      if (ageDays > staleInvariantDays) {
        staleInvariants.push({
          id: inv.id,
          verifiedAt: inv.verifiedAt,
          ageDays,
          rule: inv.rule,
        });
      }
    }

    const maxBytes = Math.max(1024, opts.maxBytes ?? this.maxTurnContextBytes);
    const warnings = [...compiled.warnings];
    const scopeLabel = botSlug ? `bot:${botSlug}` : "global";
    const guardExtract = extractInvariantGuards(compiled.invariants, { scope: scopeLabel });
    for (const gw of guardExtract.warnings) {
      warnings.push(
        `Malformed invariant guard in ${gw.scope} [${gw.invariantId}]: ${gw.reason} (${redactSecrets(gw.rawTag)})`,
      );
    }
    const combinedInvWarning = this.buildCombinedInvariantsWarning(
      scopeLabel,
      compiled.invariantsMd,
      compiled.invariants.length,
    );
    const invariantsBudgetWarnings: CombinedInvariantsBudgetWarning[] = [];
    if (combinedInvWarning) {
      invariantsBudgetWarnings.push(combinedInvWarning);
      warnings.push(combinedInvWarning.message);
    }

    const contextBudget: ContextBudgetDiagnostic = {
      byteSize: compiled.byteSize,
      maxBytes,
      utilizationRatio: Math.round((compiled.byteSize / maxBytes) * 1000) / 1000,
      truncated: compiled.truncated,
      warnings,
      skillCount: compiled.skillIndex.length,
      invariantCount: compiled.invariants.length,
    };

    return {
      invalidSkills,
      shadowedSkills,
      staleInvariants,
      contextBudget,
      combinedInvariantsWarnings: invariantsBudgetWarnings.map(
        ({ scope, byteSize: bytes, maxBytes: mb, count, maxCount, message }) => ({
          scope,
          byteSize: bytes,
          maxBytes: mb,
          count,
          maxCount,
          message,
        }),
      ),
      invariantsBudgetWarnings,
      malformedInvariantGuards: guardExtract.warnings,
    };
  }

  /**
   * Calibrated bilingual BM25 search across visible skills (name, description, headings, references, body, triggers),
   * invariants (id, rule), and L4 bounded memory cards (bot, project, pack, global).
   * When `opts.scopeAll` is true (L1/L2 `scope="all"`), searches across ALL projects, ALL packs,
   * ALL bots' memory cards, global memory, and all global/external/bot skills.
   */
  public searchKnowledgeIndex(
    query: string,
    target?: BotKnowledgeTarget,
    opts?: { limit?: number; scopeAll?: boolean },
  ): KnowledgeSearchHit[] {
    const docs: KnowledgeSearchDocument[] = [];
    const seenSkillNames = new Set<string>();

    const pushSkillEntry = (entry: SkillIndexEntry, loadTarget?: BotKnowledgeTarget) => {
      if (seenSkillNames.has(entry.name)) return;
      seenSkillNames.add(entry.name);
      const loaded = this.loadSkill(entry.name, loadTarget);
      const body = loaded?.body ?? "";
      const triggers = loaded?.triggers ?? entry.triggers;
      docs.push({
        kind: "skill",
        name: entry.name,
        source: entry.source,
        path: entry.path,
        description: entry.description,
        headings: body ? extractMarkdownHeadings(body) : [],
        references: loaded?.references ?? entry.references ?? [],
        body,
        ...(triggers ? { triggers } : {}),
      });
    };

    if (opts?.scopeAll) {
      // Include all global + external skills first, plus any per-bot private skills
      for (const entry of this.listSkillIndex(undefined)) {
        pushSkillEntry(entry, undefined);
      }
      const botsRoot = join(this.rootDir, "bots");
      const botsStat = safeLstat(botsRoot);
      if (botsStat && !botsStat.isSymbolicLink() && botsStat.isDirectory()) {
        for (const ent of readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (ent.name.startsWith(".") || !SAFE_BOT_SLUG_RE.test(ent.name)) continue;
          const botTarget: BotKnowledgeTarget = { slug: ent.name };
          const botSkillsDir = join(botsRoot, ent.name, "skills");
          for (const entry of listSkillsInDir(botSkillsDir, "bot", `bots/${ent.name}/skills`)) {
            pushSkillEntry(entry, botTarget);
          }
        }
      }
    } else {
      for (const entry of this.listSkillIndex(target)) {
        pushSkillEntry(entry, target);
      }
    }

    const seenInvariants = new Set<string>();
    const pushInvariants = (entries: readonly InvariantEntry[], source: "global" | "bot") => {
      for (const inv of entries) {
        const key = `${source}:${inv.id}`;
        if (seenInvariants.has(key)) continue;
        seenInvariants.add(key);
        docs.push({
          kind: "invariant",
          name: inv.id,
          source,
          description: inv.rule,
          body: inv.rule,
        });
      }
    };

    if (opts?.scopeAll) {
      pushInvariants(this.readInvariants(undefined).entries, "global");
      const botsRoot = join(this.rootDir, "bots");
      const botsStat = safeLstat(botsRoot);
      if (botsStat && !botsStat.isSymbolicLink() && botsStat.isDirectory()) {
        for (const ent of readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (ent.name.startsWith(".") || !SAFE_BOT_SLUG_RE.test(ent.name)) continue;
          pushInvariants(this.readInvariants({ slug: ent.name }).entries, "bot");
        }
      }
    } else {
      pushInvariants(this.readInvariants(target).entries, "global");
    }

    if (this.memoryEnabled) {
      let memoryCards: MemoryCardDetail[];
      if (opts?.scopeAll) {
        memoryCards = this.memory.listCards({
          scope: "all",
          includeExpired: false,
        });
      } else {
        const memSlugs = this.resolveTargetMemorySlugs(target);
        memoryCards = [];
        if (memSlugs.botSlug) {
          memoryCards.push(
            ...this.memory.listCards({
              scope: "bot",
              botSlug: memSlugs.botSlug,
              includeExpired: false,
            }),
          );
        }
        if (memSlugs.projectSlug) {
          memoryCards.push(
            ...this.memory.listCards({
              scope: "project",
              projectSlug: memSlugs.projectSlug,
              includeExpired: false,
            }),
          );
        }
        if (memSlugs.packSlugs.length > 0) {
          memoryCards.push(
            ...this.memory.listCards({
              scope: "pack",
              packSlugs: memSlugs.packSlugs,
              includeExpired: false,
            }),
          );
        }
        memoryCards.push(
          ...this.memory.listCards({
            scope: "global",
            includeExpired: false,
          }),
        );
      }

      for (const card of memoryCards) {
        docs.push({
          kind: "memory",
          name: `${card.category}/${card.key}`,
          source: card.scope,
          path: card.relativePath,
          description: card.summary,
          headings: card.content ? extractMarkdownHeadings(card.content) : [],
          body: card.content,
          ...(card.triggers ? { triggers: card.triggers } : {}),
        });
      }
    }

    return runBilingualKnowledgeSearch(query, docs, opts);
  }

  /**
   * Hub-side controlled promotion of an owner-approved SkillDraft into the isolated
   * Knowledge Git repository. Enforces all hard caps & secret guards before writing.
   */
  public async applyApprovedDraft(
    draft: SkillDraft,
    opts: { removeInvariantIds?: string[]; targetBotSlug?: string } = {},
  ): Promise<ApplyDraftResult> {
    return withGitRepoLock(this.rootDir, () => this.applyApprovedDraftUnlocked(draft, opts));
  }

  private async applyApprovedDraftUnlocked(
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
        relativePath = `bots/${safeSlug}/INVARIANTS.md`;
        filePath = botInvPath;
        this.assertRealPathContained(filePath, relativePath);
        const existingStat = safeLstat(botInvPath);
        const existing = existingStat?.isFile() ? readFileSync(botInvPath, "utf-8") : "# INVARIANTS\n\n";
        const merged = mergeInvariantSnippet(existing, draft.contentMd, opts.removeInvariantIds);
        mkdirSync(dirname(filePath), { recursive: true });
        this.assertRealPathContained(filePath, relativePath);
        writeFileSync(filePath, merged.markdown, "utf-8");
      } else {
        const targetInvPath = this.globalInvariantsPath();
        relativePath = targetInvPath.endsWith(join("global", "INVARIANTS.md"))
          ? "global/INVARIANTS.md"
          : "INVARIANTS.md";
        filePath = targetInvPath;
        this.assertRealPathContained(filePath, relativePath);
        const existingStat = safeLstat(targetInvPath);
        const existing = existingStat?.isFile()
          ? readFileSync(targetInvPath, "utf-8")
          : DEFAULT_INVARIANTS_MD;
        const merged = mergeInvariantSnippet(existing, draft.contentMd, opts.removeInvariantIds);
        mkdirSync(dirname(filePath), { recursive: true });
        this.assertRealPathContained(filePath, relativePath);
        writeFileSync(filePath, merged.markdown, "utf-8");
      }
      filesToStage.push(relativePath);
    } else if (draft.kind === "skill") {
      const parsed = parseAndValidateSkillMarkdown(draft.contentMd);
      const patchTargetName =
        draft.draftMode === "patch" && draft.targetSkillName?.trim()
          ? draft.targetSkillName.trim()
          : null;
      const effectiveSkillName = patchTargetName ?? parsed.name;
      if (patchTargetName && parsed.name !== patchTargetName) {
        throw new KnowledgeGuardError(
          "INVALID_SKILL_PATCH",
          `Skill patch frontmatter name "${parsed.name}" does not match targetSkillName "${patchTargetName}".`,
        );
      }

      if (patchTargetName) {
        // Locate existing managed skill in-place (preferring bot scope when targetBotSlug has it,
        // otherwise global scope if it exists there, avoiding duplicate skill creation).
        let resolvedRel: string | null = null;
        let resolvedAbs: string | null = null;
        if (opts.targetBotSlug) {
          const safeSlug = assertSafeBotSlug(opts.targetBotSlug);
          const botDir = this.resolveSafeBotDir(safeSlug);
          const botSkillAbs = join(botDir, "skills", effectiveSkillName, "SKILL.md");
          if (safeLstat(botSkillAbs)?.isFile()) {
            resolvedRel = `bots/${safeSlug}/skills/${effectiveSkillName}/SKILL.md`;
            resolvedAbs = botSkillAbs;
          }
        }
        if (!resolvedAbs) {
          const globalSkillAbs = join(this.rootDir, "global", "skills", effectiveSkillName, "SKILL.md");
          const legacyGlobalAbs = join(this.rootDir, "skills", effectiveSkillName, "SKILL.md");
          if (safeLstat(globalSkillAbs)?.isFile()) {
            resolvedRel = `global/skills/${effectiveSkillName}/SKILL.md`;
            resolvedAbs = globalSkillAbs;
          } else if (safeLstat(legacyGlobalAbs)?.isFile()) {
            resolvedRel = `skills/${effectiveSkillName}/SKILL.md`;
            resolvedAbs = legacyGlobalAbs;
          }
        }
        if (resolvedRel && resolvedAbs) {
          relativePath = resolvedRel;
          filePath = resolvedAbs;
        } else if (opts.targetBotSlug) {
          const safeSlug = assertSafeBotSlug(opts.targetBotSlug);
          const botDir = this.resolveSafeBotDir(safeSlug);
          relativePath = `bots/${safeSlug}/skills/${effectiveSkillName}/SKILL.md`;
          filePath = join(botDir, "skills", effectiveSkillName, "SKILL.md");
        } else {
          relativePath = `global/skills/${effectiveSkillName}/SKILL.md`;
          filePath = join(this.rootDir, "global", "skills", effectiveSkillName, "SKILL.md");
        }
      } else if (opts.targetBotSlug) {
        const safeSlug = assertSafeBotSlug(opts.targetBotSlug);
        const botDir = this.resolveSafeBotDir(safeSlug);
        relativePath = `bots/${safeSlug}/skills/${effectiveSkillName}/SKILL.md`;
        filePath = join(botDir, "skills", effectiveSkillName, "SKILL.md");
      } else {
        relativePath = `global/skills/${effectiveSkillName}/SKILL.md`;
        filePath = join(this.rootDir, "global", "skills", effectiveSkillName, "SKILL.md");
      }
      this.assertRealPathContained(filePath, relativePath);
      mkdirSync(dirname(filePath), { recursive: true });
      this.assertRealPathContained(filePath, relativePath);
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
      relativePath = `bots/${safeSlug}/SOUL.md`;
      filePath = join(botDir, "SOUL.md");
      this.assertRealPathContained(join(botDir, "skills"), `bots/${safeSlug}/skills`);
      this.assertRealPathContained(filePath, relativePath);
      if (botBlueprint.invariantsMd) {
        parseAndValidateInvariants(botBlueprint.invariantsMd);
        this.assertRealPathContained(join(botDir, "INVARIANTS.md"), `bots/${safeSlug}/INVARIANTS.md`);
      }
      mkdirSync(join(botDir, "skills"), { recursive: true });
      this.assertRealPathContained(filePath, relativePath);
      writeFileSync(filePath, botBlueprint.soulMd, "utf-8");
      filesToStage.push(relativePath);

      if (botBlueprint.invariantsMd) {
        const botInvRel = `bots/${safeSlug}/INVARIANTS.md`;
        const botInvAbs = join(botDir, "INVARIANTS.md");
        this.assertRealPathContained(botInvAbs, botInvRel);
        writeFileSync(botInvAbs, botBlueprint.invariantsMd, "utf-8");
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

  /**
   * Atomically applies an opt-in L1 safe additive skill patch (Gate 6 verified) to an existing
   * managed skill with an isolated Git commit (`skill(reflection-patch): ...`) so it is 1-click revertible.
   */
  public async applySafeReflectionSkillPatch(params: {
    targetSkillName: string;
    patchedSkillMd: string;
    targetBotSlug?: string;
    commitMessage?: string;
  }): Promise<{
    filePath: string;
    relativePath: string;
    commitOid: string;
    changed: boolean;
  }> {
    return withGitRepoLock(this.rootDir, async () => {
      const skillName = params.targetSkillName.trim();
      assertNoSecrets(params.patchedSkillMd);

      let relativePath: string | null = null;
      let filePath: string | null = null;
      if (params.targetBotSlug) {
        const safeSlug = assertSafeBotSlug(params.targetBotSlug);
        const botDir = this.resolveSafeBotDir(safeSlug);
        const candidate = join(botDir, "skills", skillName, "SKILL.md");
        if (safeLstat(candidate)?.isFile()) {
          relativePath = `bots/${safeSlug}/skills/${skillName}/SKILL.md`;
          filePath = candidate;
        }
      }
      if (!filePath) {
        const globalCandidate = join(this.rootDir, "global", "skills", skillName, "SKILL.md");
        const legacyCandidate = join(this.rootDir, "skills", skillName, "SKILL.md");
        if (safeLstat(globalCandidate)?.isFile()) {
          relativePath = `global/skills/${skillName}/SKILL.md`;
          filePath = globalCandidate;
        } else if (safeLstat(legacyCandidate)?.isFile()) {
          relativePath = `skills/${skillName}/SKILL.md`;
          filePath = legacyCandidate;
        }
      }

      if (!filePath || !relativePath) {
        throw new KnowledgeGuardError(
          "KNOWLEDGE_FILE_NOT_FOUND",
          `Target managed skill "${skillName}" does not exist for safe reflection patch.`,
        );
      }

      this.assertRealPathContained(filePath, relativePath);
      const existingMd = readFileSync(filePath, "utf-8");
      const safety = isSafeAutoApplicableSkillPatch({
        existingSkillMd: existingMd,
        patchedSkillMd: params.patchedSkillMd,
        draftMode: "patch",
        targetSkillName: skillName,
      });
      if (!safety.safe) {
        throw new KnowledgeGuardError(
          "UNSAFE_SKILL_PATCH",
          `Refused to auto-apply unsafe skill patch to "${skillName}": ${safety.reason ?? "failed Gate 6"}`,
        );
      }

      const normalized = params.patchedSkillMd.endsWith("\n")
        ? params.patchedSkillMd
        : `${params.patchedSkillMd}\n`;
      if (normalized === existingMd) {
        const headOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
        return { filePath, relativePath, commitOid: headOid, changed: false };
      }

      writeFileSync(filePath, normalized, "utf-8");
      await this.runKnowledgeGit(["add", "--", relativePath]);
      const status = (await this.runKnowledgeGit(["status", "--porcelain"])).stdout.trim();
      if (status) {
        const msg =
          params.commitMessage?.trim() ||
          `skill(reflection-patch): add safe trigger/pitfall update to ${skillName}`;
        await this.runKnowledgeGit(["commit", "-m", msg]);
      }
      const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
      return { filePath, relativePath, commitOid, changed: Boolean(status) };
    });
  }

  private assertValidCommitSha(sha: string): string {
    const clean = typeof sha === "string" ? sha.trim() : "";
    if (!KNOWLEDGE_COMMIT_SHA_REGEX.test(clean)) {
      throw new KnowledgeGuardError(
        "INVALID_COMMIT_SHA",
        `Invalid commit SHA "${sha}": must match ${KNOWLEDGE_COMMIT_SHA_REGEX.source}`,
      );
    }
    return clean;
  }

  private sanitizeHistoryTargetPath(targetPath?: string): string | undefined {
    if (!targetPath) return undefined;
    const clean = targetPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!clean) return undefined;
    if (
      clean.includes("\0") ||
      clean.startsWith("-") ||
      clean.split("/").some((seg) => seg === "." || seg === ".." || seg.startsWith("."))
    ) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Invalid targetPath filter: "${targetPath}"`,
      );
    }
    return clean;
  }

  /**
   * Lists Git commit history for the Knowledge repository (newest first), optionally scoped
   * to a relative path. Handles empty or unborn repositories cleanly by returning `[]`.
   */
  public async listHistory(
    opts: { limit?: number; targetPath?: string } = {},
  ): Promise<KnowledgeHistoryEntry[]> {
    if (!this.hasManagedGitDir()) return [];
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)));
    const cleanPath = this.sanitizeHistoryTargetPath(opts.targetPath);

    const RECORD_SEP = "\x1e";
    const FIELD_SEP = "\x1f";
    const args = [
      "log",
      "-n",
      String(limit),
      `--format=${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%s`,
      "--name-only",
    ];
    if (cleanPath) {
      args.push("--", cleanPath);
    }

    let stdout: string;
    try {
      ({ stdout } = await this.runKnowledgeGit(args));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /does not have any commits yet|unknown revision|bad default revision|not a git repository/i.test(
          msg,
        )
      ) {
        return [];
      }
      throw err;
    }

    const entries: KnowledgeHistoryEntry[] = [];
    for (const chunk of stdout.split(RECORD_SEP)) {
      if (!chunk.trim()) continue;
      const lines = chunk.split(/\r?\n/);
      const header = lines.shift()?.trim() ?? "";
      if (!header) continue;
      const [sha = "", shortSha = "", authorName = "", authoredAtSec = "0", ...msgParts] =
        header.split(FIELD_SEP);
      if (!KNOWLEDGE_COMMIT_SHA_REGEX.test(sha)) continue;
      const parsedSec = Number.parseInt(authoredAtSec, 10);
      const authoredAtMs = Number.isFinite(parsedSec) && parsedSec >= 0 ? parsedSec * 1000 : 0;
      const filesChanged: string[] = [];
      const seenFiles = new Set<string>();
      for (const rawLine of lines) {
        const file = rawLine.trim();
        if (!file || seenFiles.has(file)) continue;
        seenFiles.add(file);
        filesChanged.push(file);
      }
      entries.push({
        sha,
        shortSha: shortSha || sha.slice(0, 7),
        message: redactSecrets(msgParts.join(FIELD_SEP).trim()),
        authorName: redactSecrets(authorName.trim() || "Nous Knowledge"),
        authoredAtMs,
        filesChanged,
      });
    }
    return entries;
  }

  /**
   * Returns metadata and redacted unified diff (bounded to 1 MiB) for a specific Knowledge commit.
   */
  public async getCommitDiff(sha: string): Promise<KnowledgeCommitDiff> {
    const cleanSha = this.assertValidCommitSha(sha);
    if (!this.hasManagedGitDir()) {
      throw new KnowledgeGuardError("COMMIT_NOT_FOUND", `Knowledge commit not found: ${cleanSha}`);
    }

    const FIELD_SEP = "\x1f";
    let metaStdout: string;
    try {
      ({ stdout: metaStdout } = await this.runKnowledgeGit([
        "show",
        `--format=%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%s`,
        "--name-only",
        cleanSha,
      ]));
    } catch {
      throw new KnowledgeGuardError("COMMIT_NOT_FOUND", `Knowledge commit not found: ${cleanSha}`);
    }

    const lines = metaStdout.split(/\r?\n/);
    const header = lines.shift()?.trim() ?? "";
    const [fullSha = "", shortSha = "", authorName = "", authoredAtSec = "0", ...msgParts] =
      header.split(FIELD_SEP);
    if (!KNOWLEDGE_COMMIT_SHA_REGEX.test(fullSha)) {
      throw new KnowledgeGuardError("COMMIT_NOT_FOUND", `Knowledge commit not found: ${cleanSha}`);
    }

    const filesChanged: string[] = [];
    const seenFiles = new Set<string>();
    for (const rawLine of lines) {
      const file = rawLine.trim();
      if (!file || seenFiles.has(file)) continue;
      seenFiles.add(file);
      filesChanged.push(file);
    }

    const { stdout: patchStdout } = await this.runKnowledgeGit([
      "show",
      "--format=",
      "--patch",
      "--no-color",
      fullSha,
    ]);
    const redactedDiff = redactSecrets(patchStdout);
    const bounded = truncateUtf8Bytes(redactedDiff, MAX_COMMIT_DIFF_BYTES);
    const parsedSec = Number.parseInt(authoredAtSec, 10);
    const authoredAtMs = Number.isFinite(parsedSec) && parsedSec >= 0 ? parsedSec * 1000 : 0;

    return {
      sha: fullSha,
      shortSha: shortSha || fullSha.slice(0, 7),
      message: redactSecrets(msgParts.join(FIELD_SEP).trim()),
      authorName: redactSecrets(authorName.trim() || "Nous Knowledge"),
      authoredAtMs,
      diff: bounded.text,
      filesChanged,
      ...(bounded.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * Safely reverts a Knowledge commit via non-destructive `git revert --no-edit <sha>`.
   * Never uses `reset --hard`. On merge conflict or empty revert, aborts cleanly via
   * `git revert --abort` and throws `KnowledgeGuardError("REVERT_CONFLICT", ...)`.
   */
  public async revertCommit(
    sha: string,
    opts: { authorName?: string } = {},
  ): Promise<KnowledgeRevertResult> {
    return withGitRepoLock(this.rootDir, () => this.revertCommitUnlocked(sha, opts));
  }

  private async revertCommitUnlocked(
    sha: string,
    opts: { authorName?: string } = {},
  ): Promise<KnowledgeRevertResult> {
    const cleanSha = this.assertValidCommitSha(sha);
    if (!this.hasManagedGitDir()) {
      throw new KnowledgeGuardError("COMMIT_NOT_FOUND", `Knowledge commit not found: ${cleanSha}`);
    }

    let revertedSha: string;
    try {
      revertedSha = (
        await this.runKnowledgeGit(["rev-parse", "--verify", `${cleanSha}^{commit}`])
      ).stdout.trim();
    } catch {
      throw new KnowledgeGuardError("COMMIT_NOT_FOUND", `Knowledge commit not found: ${cleanSha}`);
    }

    const cleanAuthor = opts.authorName?.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
    const authorEnv = cleanAuthor
      ? { GIT_AUTHOR_NAME: cleanAuthor, GIT_COMMITTER_NAME: cleanAuthor }
      : undefined;

    try {
      await this.runKnowledgeGit(["revert", "--no-edit", revertedSha], authorEnv);
    } catch (err) {
      // Always clean up any in-progress revert state so the Knowledge repo stays clean
      await this.runKnowledgeGit(["revert", "--abort"]).catch(() => undefined);
      const rawErr = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (rawErr.stderr || rawErr.stdout || rawErr.message || "Revert conflict")
        .trim()
        .slice(0, 400);
      throw new KnowledgeGuardError(
        "REVERT_CONFLICT",
        `Cannot cleanly revert commit ${revertedSha.slice(0, 7)}: ${redactSecrets(detail)}`,
      );
    }

    const newCommitSha = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    const message = redactSecrets(
      (await this.runKnowledgeGit(["log", "-1", "--format=%s", "HEAD"])).stdout.trim(),
    );
    return {
      ok: true,
      revertedSha,
      newCommitSha,
      commitOid: newCommitSha,
      message,
    };
  }

  /**
   * Scans global + all bots' SOUL.md, INVARIANTS.md, and skills/SKILL.md to diagnose
   * malformed skills, shadowed skills across scopes, and stale invariants (> staleInvariantDays).
   */
  private diagnoseRepo(opts: { staleInvariantDays?: number; now?: Date } = {}): KnowledgeRepoDiagnosticReport {
    const staleInvariantDays = Math.max(1, Math.floor(opts.staleInvariantDays ?? 90));
    const nowDate = opts.now ?? new Date();
    const nowUtcDayMs = Date.UTC(
      nowDate.getUTCFullYear(),
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
    );

    const invalidSkills: KnowledgeInvalidSkillDiagnostic[] = [];
    const shadowedSkills: KnowledgeShadowedSkillDiagnostic[] = [];
    const staleInvariants: KnowledgeStaleInvariantDiagnostic[] = [];
    const invariantsBudgetWarnings: CombinedInvariantsBudgetWarning[] = [];
    const malformedInvariantGuards: KnowledgeMalformedGuardDiagnostic[] = [];
    const warnings: string[] = [];
    let totalSkills = 0;
    let totalInvariants = 0;

    const scanSoulFile = (absPath: string, relPath: string) => {
      const st = this.statContainedFile(absPath, relPath);
      if (!st) return;
      try {
        readFileSync(absPath, "utf-8");
      } catch {
        // ignore unreadable soul file
      }
    };

    const scanInvariantsFile = (absPath: string, relPath: string, scope: string): InvariantEntry[] => {
      const entries: InvariantEntry[] = [];
      const st = this.statContainedFile(absPath, relPath);
      if (!st) return entries;
      let raw: string;
      try {
        raw = readFileSync(absPath, "utf-8");
      } catch {
        return entries;
      }
      for (const rawLine of raw.split(/\r?\n/)) {
        const match = INVARIANT_VERIFY_LINE_RE.exec(rawLine.trim());
        if (!match) continue;
        const id = match[2]!;
        const verifiedAt = match[4]!;
        const text = match[6]!.trim();
        entries.push({ id, verifiedAt, rule: text });
        const verifiedMs = parseIsoUtcDayMs(verifiedAt);
        totalInvariants += 1;
        if (verifiedMs === null) continue;
        const ageDays = Math.max(0, Math.floor((nowUtcDayMs - verifiedMs) / 86_400_000));
        if (ageDays > staleInvariantDays) {
          staleInvariants.push({
            scope,
            id,
            verifiedAt,
            ageDays,
            text: redactSecrets(text),
          });
        }
      }
      const extractedGuards = extractInvariantGuards(entries, { scope });
      for (const gw of extractedGuards.warnings) {
        const redactedWarn: KnowledgeMalformedGuardDiagnostic = {
          scope: gw.scope,
          invariantId: gw.invariantId,
          rawTag: redactSecrets(gw.rawTag),
          reason: redactSecrets(gw.reason),
        };
        malformedInvariantGuards.push(redactedWarn);
        warnings.push(
          `Malformed invariant guard in ${redactedWarn.scope} [${redactedWarn.invariantId}]: ${redactedWarn.reason} (${redactedWarn.rawTag})`,
        );
      }
      return entries;
    };

    const scanSkillsDir = (skillsDir: string, relPrefix: string, scope: string): Set<string> => {
      const validNames = new Set<string>();
      try {
        this.assertRealPathContained(skillsDir, relPrefix);
      } catch {
        return validNames;
      }
      const dirStat = safeLstat(skillsDir);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return validNames;

      const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const ent of entries) {
        if (ent.name.startsWith(".")) continue;
        const skillDirAbs = join(skillsDir, ent.name);
        const skillDirRel = `${relPrefix}/${ent.name}`;
        let skillDirStat: Stats | null;
        try {
          this.assertRealPathContained(skillDirAbs, skillDirRel);
          skillDirStat = safeLstat(skillDirAbs);
        } catch {
          continue;
        }
        if (!skillDirStat || skillDirStat.isSymbolicLink() || !skillDirStat.isDirectory()) continue;

        const skillMdAbs = join(skillDirAbs, "SKILL.md");
        const skillMdRel = `${skillDirRel}/SKILL.md`;
        const skillMdStat = this.statContainedFile(skillMdAbs, skillMdRel);
        if (!skillMdStat) continue;

        try {
          const raw = readFileSync(skillMdAbs, "utf-8");
          const parsed = parseAndValidateSkillMarkdown(raw);
          if (!SKILL_SLUG_REGEX.test(ent.name)) {
            invalidSkills.push({
              scope,
              path: skillMdRel,
              errorCode: "INVALID_SKILL_NAME",
              message: `Skill directory "${ent.name}" must match ${SKILL_SLUG_REGEX.source}`,
            });
            continue;
          }
          totalSkills += 1;
          validNames.add(parsed.name);
        } catch (err) {
          const errorCode =
            err instanceof KnowledgeGuardError ? err.code : "INVALID_SKILL_FRONTMATTER";
          const message = redactSecrets(err instanceof Error ? err.message : String(err));
          invalidSkills.push({
            scope,
            path: skillMdRel,
            errorCode,
            message,
          });
        }
      }
      return validNames;
    };

    // 1. Scan Global layer
    scanSoulFile(join(this.rootDir, "SOUL.md"), "SOUL.md");
    const globalInvAbs = this.globalInvariantsPath();
    const globalInvRel = globalInvAbs.endsWith(join("global", "INVARIANTS.md"))
      ? "global/INVARIANTS.md"
      : "INVARIANTS.md";
    const globalInvEntries = scanInvariantsFile(globalInvAbs, globalInvRel, "global");

    // Track explicitly configured external skills for shadowing checks
    const explicitExternalNames = new Set<string>();
    for (const extDir of this.externalSkillDirs) {
      if (!safeStatDir(extDir)) continue;
      for (const entry of listSkillsInDir(extDir, "external", "external")) {
        explicitExternalNames.add(entry.name);
      }
    }

    const legacyGlobalSkillNames = scanSkillsDir(join(this.rootDir, "skills"), "skills", "global");
    const layeredGlobalSkillNames = scanSkillsDir(
      join(this.rootDir, "global", "skills"),
      "global/skills",
      "global",
    );
    const globalSkillNames = new Set<string>([...legacyGlobalSkillNames, ...layeredGlobalSkillNames]);

    for (const name of layeredGlobalSkillNames) {
      if (legacyGlobalSkillNames.has(name)) {
        shadowedSkills.push({
          name,
          winnerScope: "global/skills",
          shadowedScope: "skills",
        });
      }
    }
    for (const name of globalSkillNames) {
      if (explicitExternalNames.has(name)) {
        shadowedSkills.push({
          name,
          winnerScope: "global",
          shadowedScope: "external",
        });
      }
    }

    // 2. Scan all Bot layers under bots/*
    const botsRoot = join(this.rootDir, "bots");
    const botsRootStat = safeLstat(botsRoot);
    if (botsRootStat && !botsRootStat.isSymbolicLink() && botsRootStat.isDirectory()) {
      const botEntries = readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const ent of botEntries) {
        if (ent.name.startsWith(".") || !SAFE_BOT_SLUG_RE.test(ent.name)) continue;
        const botDirAbs = join(botsRoot, ent.name);
        const botDirRel = `bots/${ent.name}`;
        let botDirStat: Stats | null;
        try {
          this.assertRealPathContained(botDirAbs, botDirRel);
          botDirStat = safeLstat(botDirAbs);
        } catch {
          continue;
        }
        if (!botDirStat || botDirStat.isSymbolicLink() || !botDirStat.isDirectory()) continue;

        const botScope = `bot:${ent.name}`;
        scanSoulFile(join(botDirAbs, "SOUL.md"), `${botDirRel}/SOUL.md`);
        const botInvEntries = scanInvariantsFile(
          join(botDirAbs, "INVARIANTS.md"),
          `${botDirRel}/INVARIANTS.md`,
          botScope,
        );
        if (botInvEntries.length > 0) {
          const mergedInv = mergeInvariantLayers(globalInvEntries, botInvEntries);
          const combinedWarn = this.buildCombinedInvariantsWarning(
            botScope,
            mergedInv.markdown,
            mergedInv.entries.length,
          );
          if (combinedWarn) {
            invariantsBudgetWarnings.push(combinedWarn);
            warnings.push(combinedWarn.message);
          }
        }
        const botSkillNames = scanSkillsDir(
          join(botDirAbs, "skills"),
          `${botDirRel}/skills`,
          botScope,
        );
        for (const name of botSkillNames) {
          if (globalSkillNames.has(name)) {
            shadowedSkills.push({
              name,
              winnerScope: botScope,
              shadowedScope: "global",
            });
          } else if (explicitExternalNames.has(name)) {
            shadowedSkills.push({
              name,
              winnerScope: botScope,
              shadowedScope: "external",
            });
          }
        }
      }
    }

    const healthy =
      invalidSkills.length === 0 && shadowedSkills.length === 0 && staleInvariants.length === 0;
    const checkedAt = nowDate.getTime();
    const memoryDiagnostics = this.memory.diagnose({ now: nowDate });

    return {
      invalidSkills,
      shadowedSkills,
      staleInvariants,
      totalSkills,
      totalInvariants,
      healthy,
      staleInvariantDays,
      checkedAt,
      staleDaysThreshold: staleInvariantDays,
      ok: invalidSkills.length === 0,
      summary: {
        invalidSkillsCount: invalidSkills.length,
        shadowedSkillsCount: shadowedSkills.length,
        staleInvariantsCount: staleInvariants.length,
      },
      warnings,
      combinedInvariantsWarnings: invariantsBudgetWarnings.map(
        ({ scope, byteSize, maxBytes, count, maxCount, message }) => ({
          scope,
          byteSize,
          maxBytes,
          count,
          maxCount,
          message,
        }),
      ),
      invariantsBudgetWarnings,
      malformedInvariantGuards,
      memoryDiagnostics,
    };
  }

  /**
   * Backward-compatible alias for `diagnose()` supporting optional `staleDays` / `now` ms timestamp.
   */
  public diagnoseKnowledge(
    _target?: BotKnowledgeTarget,
    opts?: { staleDays?: number; now?: number },
  ): KnowledgeDiagnosticsResponse {
    return this.diagnoseRepo({
      staleInvariantDays: opts?.staleDays,
      ...(opts?.now !== undefined ? { now: new Date(opts.now) } : {}),
    });
  }

  /**
   * Refreshes `(verified_at: YYYY-MM-DD)` for a specific invariant to today (or a supplied YYYY-MM-DD)
   * and commits the update cleanly to the Knowledge Git repository.
   */
  public async refreshInvariantVerifiedAt(opts: {
    scope: string;
    invariantId: string;
    date?: string;
  }): Promise<KnowledgeVerifyInvariantResult> {
    return withGitRepoLock(this.rootDir, () => this.refreshInvariantVerifiedAtUnlocked(opts));
  }

  private async refreshInvariantVerifiedAtUnlocked(opts: {
    scope: string;
    invariantId: string;
    date?: string;
  }): Promise<KnowledgeVerifyInvariantResult> {
    const rawScope = opts.scope.trim();
    const invariantId = opts.invariantId.trim();
    if (!invariantId) {
      throw new KnowledgeGuardError("INVARIANT_NOT_FOUND", "invariantId must not be empty.");
    }

    const targetDate = opts.date?.trim() || new Date().toISOString().slice(0, 10);
    if (parseIsoUtcDayMs(targetDate) === null) {
      throw new KnowledgeGuardError(
        "INVARIANT_MISSING_VERIFIED_AT",
        `Invalid verification date "${targetDate}": must be a valid YYYY-MM-DD date.`,
      );
    }

    let canonicalScope: string;
    let absPath: string;
    let relPath: string;
    if (rawScope === "global") {
      canonicalScope = "global";
      absPath = this.globalInvariantsPath();
      relPath = absPath.endsWith(join("global", "INVARIANTS.md"))
        ? "global/INVARIANTS.md"
        : "INVARIANTS.md";
    } else if (rawScope.startsWith("bot:") || rawScope.startsWith("bots/")) {
      const slug = rawScope.startsWith("bot:")
        ? rawScope.slice("bot:".length)
        : rawScope.slice("bots/".length);
      let safeSlug: string;
      try {
        safeSlug = assertSafeBotSlug(slug);
      } catch (err) {
        throw new KnowledgeGuardError(
          "INVALID_KNOWLEDGE_PATH",
          err instanceof Error ? err.message : `Invalid scope: "${rawScope}"`,
        );
      }
      canonicalScope = `bot:${safeSlug}`;
      absPath = join(this.resolveSafeBotDir(safeSlug), "INVARIANTS.md");
      relPath = `bots/${safeSlug}/INVARIANTS.md`;
    } else {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Unsupported invariant scope "${rawScope}": expected "global" or "bot:<slug>".`,
      );
    }

    this.assertRealPathContained(absPath, relPath);
    const st = safeLstat(absPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new KnowledgeGuardError(
        "KNOWLEDGE_FILE_NOT_FOUND",
        `INVARIANTS.md not found for scope "${canonicalScope}" (${relPath}).`,
      );
    }

    const original = readFileSync(absPath, "utf-8");
    let matched = false;
    const updatedLines = original.split(/\r?\n/).map((line) => {
      const m = INVARIANT_VERIFY_LINE_RE.exec(line);
      if (m && m[2] === invariantId) {
        matched = true;
        return `${m[1]}${m[2]}${m[3]}${targetDate}${m[5]}`;
      }
      return line;
    });

    if (!matched) {
      throw new KnowledgeGuardError(
        "INVARIANT_NOT_FOUND",
        `Invariant "${invariantId}" not found in ${relPath}.`,
      );
    }

    const rawUpdated = updatedLines.join("\n");
    const updatedContent = rawUpdated.endsWith("\n") ? rawUpdated : `${rawUpdated}\n`;
    parseAndValidateInvariants(updatedContent);

    writeFileSync(absPath, updatedContent, "utf-8");
    if (!this.hasManagedGitDir()) {
      await this.initUnlocked();
    }

    await this.runKnowledgeGit(["add", "--", relPath]);
    const status = (
      await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
    ).stdout.trim();
    const changed = status.length > 0;
    if (changed) {
      await this.runKnowledgeGit([
        "commit",
        "-m",
        `knowledge(${canonicalScope}): verify invariant ${invariantId} (${targetDate})`,
        "--",
        relPath,
      ]);
    }
    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();

    return {
      ok: true,
      scope: canonicalScope,
      invariantId,
      verifiedAt: targetDate,
      path: relPath,
      commitOid,
      changed,
    };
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
    try {
      this.assertRealPathContained(baseDir, relPrefix);
    } catch {
      return [];
    }
    let baseStat: Stats | null;
    try {
      baseStat = safeLstat(baseDir);
    } catch {
      return [];
    }
    if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return [];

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
      let skillDirLstat: Stats | null;
      try {
        skillDirLstat = safeLstat(skillDir);
      } catch {
        continue;
      }
      if (!skillDirLstat) continue;

      let realSkillDir: string | null;
      if (!skillDirLstat.isSymbolicLink() && skillDirLstat.isDirectory()) {
        realSkillDir = skillDir;
      } else if (!skillDirLstat.isSymbolicLink()) {
        continue;
      } else {
        realSkillDir = isInside(realBaseDir, skillDir);
        if (!realSkillDir) continue;
        try {
          if (!safeLstat(realSkillDir)?.isDirectory()) continue;
        } catch {
          continue;
        }
      }

      const skillMd = join(realSkillDir, "SKILL.md");
      let skillMdLstat: Stats | null;
      try {
        skillMdLstat = safeLstat(skillMd);
      } catch {
        skillMdLstat = null;
      }
      const realSkillMd =
        skillMdLstat && !skillMdLstat.isSymbolicLink() && skillMdLstat.isFile()
          ? skillMd
          : skillMdLstat?.isSymbolicLink()
            ? isInside(realSkillDir, skillMd)
            : null;
      if (realSkillMd) {
        try {
          const st = safeLstat(realSkillMd);
          if (st?.isFile()) {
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
      let refsDirLstat: Stats | null;
      try {
        refsDirLstat = safeLstat(refsDir);
      } catch {
        refsDirLstat = null;
      }
      const realRefsDir =
        refsDirLstat && !refsDirLstat.isSymbolicLink() && refsDirLstat.isDirectory()
          ? refsDir
          : refsDirLstat?.isSymbolicLink()
            ? isInside(realSkillDir, refsDir)
            : null;
      if (realRefsDir) {
        let realRefsStat: Stats | null;
        try {
          realRefsStat = safeLstat(realRefsDir);
        } catch {
          realRefsStat = null;
        }
        if (!realRefsStat?.isDirectory()) continue;
        for (const refEnt of readdirSync(realRefsDir, { withFileTypes: true })) {
          if (refEnt.name.startsWith(".") || !refEnt.name.endsWith(".md")) continue;
          const refPath = join(realRefsDir, refEnt.name);
          let refLstat: Stats | null;
          try {
            refLstat = safeLstat(refPath);
          } catch {
            continue;
          }
          if (!refLstat) continue;
          let realRefPath: string | null;
          if (!refLstat.isSymbolicLink() && refLstat.isFile()) {
            realRefPath = refPath;
          } else if (!refLstat.isSymbolicLink()) {
            continue;
          } else {
            realRefPath = isInside(realRefsDir, refPath);
          }
          if (!realRefPath) continue;
          try {
            const st = safeLstat(realRefPath);
            if (!st?.isFile()) continue;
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
      if (!safeStatDir(extDir)) continue;
      for (const entry of listSkillsInDir(extDir, "external", "external")) {
        if (!SKILL_SLUG_REGEX.test(entry.name) || byName.has(entry.name)) continue;
        const loaded = loadSkillFromDir(extDir, entry.name, "external");
        let byteSize: number | undefined;
        if (loaded) {
          try {
            const st = safeLstat(loaded.skillFile);
            if (st?.isFile()) byteSize = st.size;
          } catch {
            // ignore stat errors on external file
          }
        }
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

  private computeInvariantsBudget(absPath: string, rawPath: string): InvariantsBudget {
    const st = this.statContainedFile(absPath, rawPath);
    if (!st) {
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
    let botInvRel: string | null = null;

    if (botSlug) {
      const botDir = this.resolveSafeBotDir(botSlug);
      const soulRel = `bots/${botSlug}/SOUL.md`;
      const soulPath = join(botDir, "SOUL.md");
      const soulStat = this.statContainedFile(soulPath, soulRel);
      files.push({
        path: soulRel,
        name: "SOUL.md",
        kind: "soul",
        scope: "bot",
        exists: soulStat !== null,
        editable: true,
        deletable: false,
        ...(soulStat ? { byteSize: soulStat.size } : {}),
      });

      const invRel = `bots/${botSlug}/INVARIANTS.md`;
      const invPath = join(botDir, "INVARIANTS.md");
      botInvAbs = invPath;
      botInvRel = invRel;
      const invStat = this.statContainedFile(invPath, invRel);
      files.push({
        path: invRel,
        name: "INVARIANTS.md",
        kind: "invariants",
        scope: "bot",
        exists: invStat !== null,
        editable: true,
        deletable: false,
        ...(invStat ? { byteSize: invStat.size } : {}),
      });

      files.push(...this.collectSkillFiles(join(botDir, "skills"), `bots/${botSlug}/skills`, "bot"));
    }

    const globalFiles: KnowledgeFileNode[] = [];
    const globalInvAbs = this.globalInvariantsPath();
    const globalInvRel = globalInvAbs.endsWith(join("global", "INVARIANTS.md"))
      ? "global/INVARIANTS.md"
      : "INVARIANTS.md";
    const globalInvStat = this.statContainedFile(globalInvAbs, globalInvRel);
    globalFiles.push({
      path: globalInvRel,
      name: globalInvRel,
      kind: "invariants",
      scope: "global",
      exists: globalInvStat !== null,
      editable: true,
      deletable: false,
      ...(globalInvStat ? { byteSize: globalInvStat.size } : {}),
    });
    globalFiles.push(
      ...this.collectSkillFiles(join(this.rootDir, "global", "skills"), "global/skills", "global"),
    );

    const externalSkills = this.collectExternalSkillNodes();
    const globalInvariantsBudget = this.computeInvariantsBudget(globalInvAbs, globalInvRel);
    const invariantsBudget =
      botInvAbs && botInvRel
        ? this.computeInvariantsBudget(botInvAbs, botInvRel)
        : globalInvariantsBudget;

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
    if (!this.hasManagedGitDir()) return [];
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
    const fileStat = safeLstat(resolved.absPath);
    const exists = fileStat !== null && fileStat.isFile();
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
    return withGitRepoLock(this.rootDir, () => this.writeKnowledgeFileUnlocked(rawPath, content, opts));
  }

  private async writeKnowledgeFileUnlocked(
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

    if (!this.hasManagedGitDir()) {
      await this.initUnlocked();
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
    return withGitRepoLock(this.rootDir, () => this.deleteKnowledgeFileUnlocked(rawPath, opts));
  }

  private async deleteKnowledgeFileUnlocked(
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
    const fileStat = safeLstat(resolved.absPath);
    if (!fileStat || !fileStat.isFile()) {
      throw new KnowledgeGuardError(
        "KNOWLEDGE_FILE_NOT_FOUND",
        `Knowledge file not found: "${resolved.relPath}"`,
      );
    }

    rmSync(resolved.absPath, { force: true });
    // Prune empty skill parent directory if empty
    const parent = dirname(resolved.absPath);
    try {
      const parentStat = safeLstat(parent);
      if (
        parentStat &&
        !parentStat.isSymbolicLink() &&
        parentStat.isDirectory() &&
        readdirSync(parent).length === 0
      ) {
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

  // ---------- Git-Backed Prompt Templates CRUD (Global + Per-Bot + Built-In Fallback) ----------

  private readTemplatesFromDir(
    dirPath: string,
    relPrefix: string,
    source: "global" | "bot",
  ): PromptTemplate[] {
    try {
      this.assertRealPathContained(dirPath, relPrefix);
    } catch {
      return [];
    }
    const dirStat = safeLstat(dirPath);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];

    const out: PromptTemplate[] = [];
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
      const slugFromFile = entry.name.slice(0, -3);
      if (!SAFE_BOT_SLUG_RE.test(slugFromFile)) continue;
      const absPath = join(dirPath, entry.name);
      const relPath = `${relPrefix}/${entry.name}`;
      const st = this.statContainedFile(absPath, relPath);
      if (!st) continue;
      try {
        const raw = readFileSync(absPath, "utf-8");
        const parsed = parsePromptTemplateMarkdown(raw, {
          fallbackSlug: slugFromFile,
          source,
          path: relPath,
          overridesBuiltin: isBuiltinPromptTemplateSlug(slugFromFile),
        });
        out.push({
          ...parsed,
          overridesBuiltin: isBuiltinPromptTemplateSlug(parsed.name) || undefined,
        });
      } catch {
        // Skip malformed template files so one bad markdown file never breaks the picker
      }
    }
    return out;
  }

  /**
   * Lists merged prompt templates with strict precedence: `Bot Private > Global Managed > Built-In`.
   * Pure read-only: never creates files or mutates the Knowledge Git repository.
   */
  public listPromptTemplates(target?: BotKnowledgeTarget): PromptTemplate[] {
    const bySlug = new Map<string, PromptTemplate>();

    for (const builtin of BUILTIN_PROMPT_TEMPLATES) {
      bySlug.set(builtin.name, {
        ...builtin,
        variables: builtin.variables.map((v) => ({ ...v })),
      });
    }

    for (const tpl of this.readTemplatesFromDir(
      join(this.rootDir, "global", "templates"),
      "global/templates",
      "global",
    )) {
      bySlug.set(tpl.name, tpl);
    }

    const botSlug = this.resolveTargetSlug(target);
    if (botSlug) {
      const botDir = this.resolveSafeBotDir(botSlug);
      for (const tpl of this.readTemplatesFromDir(
        join(botDir, "templates"),
        `bots/${botSlug}/templates`,
        "bot",
      )) {
        bySlug.set(tpl.name, tpl);
      }
    }

    return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Resolves a single prompt template by slug with precedence: `Bot Private > Global Managed > Built-In`.
   */
  public getPromptTemplate(slug: string, target?: BotKnowledgeTarget): PromptTemplate | null {
    const safeSlug = assertValidTemplateSlug(slug);
    const botSlug = this.resolveTargetSlug(target);

    if (botSlug) {
      const botDir = this.resolveSafeBotDir(botSlug);
      const relPath = `bots/${botSlug}/templates/${safeSlug}.md`;
      const absPath = join(botDir, "templates", `${safeSlug}.md`);
      if (this.statContainedFile(absPath, relPath)) {
        return parsePromptTemplateMarkdown(readFileSync(absPath, "utf-8"), {
          fallbackSlug: safeSlug,
          source: "bot",
          path: relPath,
          overridesBuiltin: isBuiltinPromptTemplateSlug(safeSlug),
        });
      }
    }

    const globalRel = `global/templates/${safeSlug}.md`;
    const globalAbs = join(this.rootDir, "global", "templates", `${safeSlug}.md`);
    if (this.statContainedFile(globalAbs, globalRel)) {
      return parsePromptTemplateMarkdown(readFileSync(globalAbs, "utf-8"), {
        fallbackSlug: safeSlug,
        source: "global",
        path: globalRel,
        overridesBuiltin: isBuiltinPromptTemplateSlug(safeSlug),
      });
    }

    return getBuiltinPromptTemplate(safeSlug);
  }

  /**
   * Creates or updates a Git-backed prompt template under `global/templates/<slug>.md`
   * or `bots/<botSlug>/templates/<slug>.md`, enforcing secret guard and clean Git commits.
   */
  public async upsertPromptTemplate(
    input: PromptTemplateUpsertInput,
    opts?: { target?: BotKnowledgeTarget },
  ): Promise<{
    template: PromptTemplate;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    return withGitRepoLock(this.rootDir, () => this.upsertPromptTemplateUnlocked(input, opts));
  }

  private async upsertPromptTemplateUnlocked(
    input: PromptTemplateUpsertInput,
    opts?: { target?: BotKnowledgeTarget },
  ): Promise<{
    template: PromptTemplate;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    const safeSlug = assertValidTemplateSlug(input.name);
    const scope: PromptTemplateScope = input.scope === "bot" ? "bot" : "global";

    let relPath: string;
    let absPath: string;
    if (scope === "bot") {
      const botSlug = this.resolveTargetSlug(opts?.target);
      if (!botSlug) {
        throw new KnowledgeGuardError(
          "INVALID_KNOWLEDGE_PATH",
          "Bot-scoped prompt template requires a valid target bot.",
        );
      }
      const botDir = this.resolveSafeBotDir(botSlug);
      relPath = `bots/${botSlug}/templates/${safeSlug}.md`;
      absPath = join(botDir, "templates", `${safeSlug}.md`);
    } else {
      relPath = `global/templates/${safeSlug}.md`;
      absPath = join(this.rootDir, "global", "templates", `${safeSlug}.md`);
    }

    this.assertRealPathContained(absPath, relPath);
    if (input.commitMessage) {
      assertNoSecrets(input.commitMessage);
    }

    const markdown = serializePromptTemplateMarkdown({
      name: safeSlug,
      title: input.title,
      description: input.description ?? "",
      category: input.category ?? "custom",
      variables: input.variables ?? [],
      ...(input.defaultBotSlug ? { defaultBotSlug: input.defaultBotSlug } : {}),
      body: input.body,
    });
    assertNoSecrets(markdown);

    mkdirSync(dirname(absPath), { recursive: true });
    this.assertRealPathContained(absPath, relPath);
    writeFileSync(absPath, markdown, "utf-8");

    if (!this.hasManagedGitDir()) {
      await this.initUnlocked();
    }

    await this.runKnowledgeGit(["add", "--", relPath]);
    const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])).stdout.trim();
    const changed = status.length > 0;
    if (changed) {
      const msg =
        input.commitMessage?.trim() || `knowledge(template): save ${relPath}`;
      await this.runKnowledgeGit(["commit", "-m", msg, "--", relPath]);
    }

    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    const template = parsePromptTemplateMarkdown(markdown, {
      fallbackSlug: safeSlug,
      source: scope,
      path: relPath,
      overridesBuiltin: isBuiltinPromptTemplateSlug(safeSlug),
    });

    return { template, path: relPath, commitOid, changed };
  }

  /**
   * Deletes a custom Git-backed prompt template. Refuses deleting pure built-in templates.
   */
  public async deletePromptTemplate(
    slug: string,
    opts?: { scope?: PromptTemplateScope; target?: BotKnowledgeTarget },
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    return withGitRepoLock(this.rootDir, () => this.deletePromptTemplateUnlocked(slug, opts));
  }

  private async deletePromptTemplateUnlocked(
    slug: string,
    opts?: { scope?: PromptTemplateScope; target?: BotKnowledgeTarget },
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    const safeSlug = assertValidTemplateSlug(slug);
    const scope: PromptTemplateScope = opts?.scope === "bot" ? "bot" : "global";

    let relPath: string;
    let absPath: string;
    if (scope === "bot") {
      const botSlug = this.resolveTargetSlug(opts?.target);
      if (!botSlug) {
        throw new KnowledgeGuardError(
          "INVALID_KNOWLEDGE_PATH",
          "Bot-scoped prompt template deletion requires a valid target bot.",
        );
      }
      const botDir = this.resolveSafeBotDir(botSlug);
      relPath = `bots/${botSlug}/templates/${safeSlug}.md`;
      absPath = join(botDir, "templates", `${safeSlug}.md`);
    } else {
      relPath = `global/templates/${safeSlug}.md`;
      absPath = join(this.rootDir, "global", "templates", `${safeSlug}.md`);
    }

    this.assertRealPathContained(absPath, relPath);
    const fileStat = safeLstat(absPath);
    if (!fileStat || !fileStat.isFile()) {
      if (isBuiltinPromptTemplateSlug(safeSlug)) {
        throw new KnowledgeGuardError(
          "BUILTIN_TEMPLATE_READ_ONLY",
          `Built-in prompt template "${safeSlug}" is read-only and cannot be deleted.`,
        );
      }
      throw new KnowledgeGuardError(
        "TEMPLATE_NOT_FOUND",
        `Prompt template "${safeSlug}" not found in ${scope} scope.`,
      );
    }

    rmSync(absPath, { force: true });

    if (this.hasManagedGitDir()) {
      await this.runKnowledgeGit(["add", "-A", "--", relPath]);
      const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])).stdout.trim();
      if (status) {
        await this.runKnowledgeGit([
          "commit",
          "-m",
          `knowledge(template): delete ${relPath}`,
          "--",
          relPath,
        ]);
      }
      const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
      return { slug: safeSlug, path: relPath, commitOid, deleted: true };
    }

    return { slug: safeSlug, path: relPath, commitOid: "0000000", deleted: true };
  }

  // ---------- Git-Versioned Workflow Recipes (`recipes/<slug>.json`) ----------

  /**
   * Lists merged workflow recipes: custom Git-backed recipes under `recipes/<slug>.json`
   * override built-in starter recipes of the same slug; non-overridden built-ins carry `builtin: true`.
   */
  public listRecipes(): WorkflowRecipeRecord[] {
    const bySlug = new Map<string, WorkflowRecipeRecord>();
    for (const b of BUILTIN_WORKFLOW_RECIPES) {
      const cloned = getBuiltinWorkflowRecipe(b.slug);
      if (cloned) bySlug.set(b.slug, cloned);
    }

    const recipesDir = join(this.rootDir, "recipes");
    const dirStat = safeLstat(recipesDir);
    if (dirStat && dirStat.isDirectory()) {
      for (const entry of readdirSync(recipesDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const slugFromFile = entry.name.slice(0, -5);
        const relPath = `recipes/${entry.name}`;
        const absPath = join(recipesDir, entry.name);
        try {
          this.assertRealPathContained(absPath, relPath);
          const raw = readFileSync(absPath, "utf-8");
          const parsed = parseWorkflowRecipeJson(raw, {
            fallbackSlug: slugFromFile,
            builtin: false,
            overridesBuiltin: isBuiltinWorkflowRecipeSlug(slugFromFile),
            path: relPath,
          });
          bySlug.set(parsed.slug, {
            ...parsed,
            builtin: false,
            ...(isBuiltinWorkflowRecipeSlug(parsed.slug) ? { overridesBuiltin: true } : {}),
          });
        } catch {
          // Skip malformed or uncontained recipe files without breaking list
        }
      }
    }

    return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  public getRecipe(slug: string): WorkflowRecipeRecord | null {
    const safeSlug = assertValidRecipeSlug(slug);
    const relPath = `recipes/${safeSlug}.json`;
    const absPath = join(this.rootDir, "recipes", `${safeSlug}.json`);
    const fileStat = safeLstat(absPath);
    if (fileStat && fileStat.isFile()) {
      this.assertRealPathContained(absPath, relPath);
      return parseWorkflowRecipeJson(readFileSync(absPath, "utf-8"), {
        fallbackSlug: safeSlug,
        builtin: false,
        overridesBuiltin: isBuiltinWorkflowRecipeSlug(safeSlug),
        path: relPath,
      });
    }
    return getBuiltinWorkflowRecipe(safeSlug);
  }

  /**
   * Validates schema + DAG acyclicity + `assertNoSecrets(...)`, writes `recipes/<slug>.json`,
   * and commits cleanly to the Knowledge Git repository.
   */
  public async saveRecipe(
    input: WorkflowRecipeInput,
    opts?: { commitMessage?: string },
  ): Promise<{
    recipe: WorkflowRecipeRecord;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    const safeSlug = assertValidRecipeSlug(input.slug);
    const relPath = `recipes/${safeSlug}.json`;
    const absPath = join(this.rootDir, "recipes", `${safeSlug}.json`);

    this.assertRealPathContained(absPath, relPath);
    if (opts?.commitMessage) {
      assertNoSecrets(opts.commitMessage);
    }

    const serialized = serializeWorkflowRecipeJson({
      ...input,
      slug: safeSlug,
    });
    assertNoSecrets(serialized);

    mkdirSync(dirname(absPath), { recursive: true });
    this.assertRealPathContained(absPath, relPath);
    writeFileSync(absPath, serialized, "utf-8");

    if (!this.hasManagedGitDir()) {
      await this.init();
    }

    await this.runKnowledgeGit(["add", "--", relPath]);
    const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])).stdout.trim();
    const changed = status.length > 0;
    if (changed) {
      const msg = opts?.commitMessage?.trim() || `knowledge(recipe): save ${relPath}`;
      await this.runKnowledgeGit(["commit", "-m", msg, "--", relPath]);
    }

    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    const recipe = parseWorkflowRecipeJson(serialized, {
      fallbackSlug: safeSlug,
      builtin: false,
      overridesBuiltin: isBuiltinWorkflowRecipeSlug(safeSlug),
      path: relPath,
    });

    return { recipe, path: relPath, commitOid, changed };
  }

  /**
   * Deletes a custom Git-backed workflow recipe under `recipes/<slug>.json`.
   * Refuses deleting pure built-in recipes.
   */
  public async deleteRecipe(
    slug: string,
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    const safeSlug = assertValidRecipeSlug(slug);
    const relPath = `recipes/${safeSlug}.json`;
    const absPath = join(this.rootDir, "recipes", `${safeSlug}.json`);

    this.assertRealPathContained(absPath, relPath);
    const fileStat = safeLstat(absPath);
    if (!fileStat || !fileStat.isFile()) {
      if (isBuiltinWorkflowRecipeSlug(safeSlug)) {
        throw new KnowledgeGuardError(
          "BUILTIN_RECIPE_READ_ONLY",
          `Built-in workflow recipe "${safeSlug}" is read-only and cannot be deleted.`,
        );
      }
      throw new KnowledgeGuardError(
        "RECIPE_NOT_FOUND",
        `Workflow recipe "${safeSlug}" not found.`,
      );
    }

    rmSync(absPath, { force: true });

    if (this.hasManagedGitDir()) {
      await this.runKnowledgeGit(["add", "-A", "--", relPath]);
      const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])).stdout.trim();
      if (status) {
        await this.runKnowledgeGit([
          "commit",
          "-m",
          `knowledge(recipe): delete ${relPath}`,
          "--",
          relPath,
        ]);
      }
      const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
      return { slug: safeSlug, path: relPath, commitOid, deleted: true };
    }

    return { slug: safeSlug, path: relPath, commitOid: "0000000", deleted: true };
  }

  // ---------- Git-Versioned Deterministic Browser Flows (`browser-flows/<slug>.json`) ----------

  /**
   * Lists user-owned compiled browser flows stored under `browser-flows/<slug>.json`
   * in the isolated private Knowledge Git repository. Zero company/site flows are bundled.
   */
  public listBrowserFlows(): BrowserFlowRecord[] {
    const flowsDir = join(this.rootDir, "browser-flows");
    const dirStat = safeLstat(flowsDir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [];
    }

    const bySlug = new Map<string, BrowserFlowRecord>();
    for (const entry of readdirSync(flowsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const slugFromFile = entry.name.slice(0, -5);
      const relPath = `browser-flows/${entry.name}`;
      const absPath = join(flowsDir, entry.name);
      try {
        this.assertRealPathContained(absPath, relPath);
        const raw = readFileSync(absPath, "utf-8");
        const parsed = parseBrowserFlowJson(raw, {
          fallbackSlug: slugFromFile,
          path: relPath,
        });
        bySlug.set(parsed.slug, parsed);
      } catch {
        // Skip malformed or uncontained flow files without breaking list
      }
    }

    return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  public getBrowserFlow(slug: string): BrowserFlowRecord | null {
    const safeSlug = assertValidBrowserFlowSlug(slug);
    const relPath = `browser-flows/${safeSlug}.json`;
    const absPath = join(this.rootDir, "browser-flows", `${safeSlug}.json`);
    const fileStat = safeLstat(absPath);
    if (!fileStat || !fileStat.isFile()) {
      return null;
    }
    this.assertRealPathContained(absPath, relPath);
    return parseBrowserFlowJson(readFileSync(absPath, "utf-8"), {
      fallbackSlug: safeSlug,
      path: relPath,
    });
  }

  /**
   * Validates schema + stable locators + `assertNoSecrets(...)`, writes `browser-flows/<slug>.json`,
   * and commits cleanly to the Knowledge Git repository under `withGitRepoLock`.
   */
  public async saveBrowserFlow(
    input: BrowserFlowInput,
    opts?: { commitMessage?: string },
  ): Promise<{
    flow: BrowserFlowRecord;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    return withGitRepoLock(this.rootDir, () => this.saveBrowserFlowUnlocked(input, opts));
  }

  private async saveBrowserFlowUnlocked(
    input: BrowserFlowInput,
    opts?: { commitMessage?: string },
  ): Promise<{
    flow: BrowserFlowRecord;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    const safeSlug = assertValidBrowserFlowSlug(input.slug);
    const relPath = `browser-flows/${safeSlug}.json`;
    const absPath = join(this.rootDir, "browser-flows", `${safeSlug}.json`);

    this.assertRealPathContained(absPath, relPath);
    if (opts?.commitMessage) {
      assertNoSecrets(opts.commitMessage);
    }

    const serialized = serializeBrowserFlowJson({
      ...input,
      slug: safeSlug,
    });
    assertNoSecrets(serialized);

    mkdirSync(dirname(absPath), { recursive: true });
    this.assertRealPathContained(absPath, relPath);
    writeFileSync(absPath, serialized, "utf-8");

    if (!this.hasManagedGitDir()) {
      await this.initUnlocked();
    }

    await this.runKnowledgeGit(["add", "--", relPath]);
    const status = (
      await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
    ).stdout.trim();
    const changed = status.length > 0;
    if (changed) {
      const msg = opts?.commitMessage?.trim() || `knowledge(browser-flow): save ${relPath}`;
      await this.runKnowledgeGit(["commit", "-m", msg, "--", relPath]);
    }

    const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
    const flow = parseBrowserFlowJson(serialized, {
      fallbackSlug: safeSlug,
      path: relPath,
    });

    return { flow, path: relPath, commitOid, changed };
  }

  /**
   * Deletes a compiled browser flow under `browser-flows/<slug>.json`.
   */
  public async deleteBrowserFlow(
    slug: string,
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    return withGitRepoLock(this.rootDir, () => this.deleteBrowserFlowUnlocked(slug));
  }

  private async deleteBrowserFlowUnlocked(
    slug: string,
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    const safeSlug = assertValidBrowserFlowSlug(slug);
    const relPath = `browser-flows/${safeSlug}.json`;
    const absPath = join(this.rootDir, "browser-flows", `${safeSlug}.json`);

    this.assertRealPathContained(absPath, relPath);
    const fileStat = safeLstat(absPath);
    if (!fileStat || !fileStat.isFile()) {
      throw new KnowledgeGuardError(
        "BROWSER_FLOW_NOT_FOUND",
        `Browser flow "${safeSlug}" not found.`,
      );
    }

    rmSync(absPath, { force: true });

    if (this.hasManagedGitDir()) {
      await this.runKnowledgeGit(["add", "-A", "--", relPath]);
      const status = (
        await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
      ).stdout.trim();
      if (status) {
        await this.runKnowledgeGit([
          "commit",
          "-m",
          `knowledge(browser-flow): delete ${relPath}`,
          "--",
          relPath,
        ]);
      }
      const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
      return { slug: safeSlug, path: relPath, commitOid, deleted: true };
    }

    return { slug: safeSlug, path: relPath, commitOid: "0000000", deleted: true };
  }

  // ---------- Git-Versioned Compiled Desktop CUA Flows (`desktop-flows/<slug>.json`) ----------

  /**
   * Lists compiled Desktop CUA flows stored under `desktop-flows/<slug>.json` inside the
   * private Knowledge Git repository, sorted deterministically by slug.
   */
  public listDesktopFlows(): DesktopCuaFlowRecord[] {
    const flowsDir = join(this.rootDir, "desktop-flows");
    const dirStat = safeLstat(flowsDir);
    if (!dirStat || !dirStat.isDirectory()) {
      return [];
    }

    const flows: DesktopCuaFlowRecord[] = [];
    for (const entry of readdirSync(flowsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const slugFromFile = entry.name.slice(0, -5);
      const relPath = `desktop-flows/${entry.name}`;
      const absPath = join(flowsDir, entry.name);
      try {
        assertValidDesktopFlowSlug(slugFromFile);
        this.assertRealPathContained(absPath, relPath);
        const raw = readFileSync(absPath, "utf-8");
        const parsed = parseDesktopFlowJson(raw, {
          fallbackSlug: slugFromFile,
          path: relPath,
        });
        flows.push(parsed);
      } catch {
        // Skip malformed or uncontained files without breaking list
      }
    }

    return flows.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /**
   * Reads a single compiled Desktop CUA flow from `desktop-flows/<slug>.json`, or returns `null`
   * when absent. Validates slug strictly against `DESKTOP_CUA_FLOW_SLUG_REGEX`.
   */
  public getDesktopFlow(slug: string): DesktopCuaFlowRecord | null {
    const safeSlug = assertValidDesktopFlowSlug(slug);
    const relPath = `desktop-flows/${safeSlug}.json`;
    const absPath = join(this.rootDir, "desktop-flows", `${safeSlug}.json`);
    const fileStat = safeLstat(absPath);
    if (!fileStat || !fileStat.isFile()) {
      return null;
    }
    this.assertRealPathContained(absPath, relPath);
    return parseDesktopFlowJson(readFileSync(absPath, "utf-8"), {
      fallbackSlug: safeSlug,
      path: relPath,
    });
  }

  /**
   * Validates schema (including zero `@uN` refs) + `assertNoSecrets(...)`, checks optional
   * optimistic concurrency `expectedVersion`, persists `desktop-flows/<slug>.json`, and commits
   * cleanly under `withGitRepoLock`.
   */
  public async saveDesktopFlow(
    flow: DesktopCuaFlowInput,
    opts?: { expectedVersion?: number; commitMessage?: string },
  ): Promise<{
    flow: DesktopCuaFlowRecord;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    return withGitRepoLock(this.rootDir, async () => {
      const safeSlug = assertValidDesktopFlowSlug(flow.slug);
      const relPath = `desktop-flows/${safeSlug}.json`;
      const absPath = join(this.rootDir, "desktop-flows", `${safeSlug}.json`);

      this.assertRealPathContained(absPath, relPath);
      if (opts?.commitMessage) {
        assertNoSecrets(opts.commitMessage);
      }

      if (opts?.expectedVersion !== undefined) {
        const existingStat = safeLstat(absPath);
        if (!existingStat || !existingStat.isFile()) {
          throw new KnowledgeGuardError(
            "DESKTOP_FLOW_VERSION_CONFLICT",
            `Desktop flow "${safeSlug}" does not exist (expected version ${opts.expectedVersion}).`,
          );
        }
        const existing = parseDesktopFlowJson(readFileSync(absPath, "utf-8"), {
          fallbackSlug: safeSlug,
          path: relPath,
        });
        if (existing.version !== opts.expectedVersion) {
          throw new KnowledgeGuardError(
            "DESKTOP_FLOW_VERSION_CONFLICT",
            `Desktop flow "${safeSlug}" version conflict: expected v${opts.expectedVersion}, found v${existing.version}.`,
          );
        }
      }

      const serialized = serializeDesktopFlowJson({
        ...flow,
        slug: safeSlug,
      });
      assertNoSecrets(serialized);

      mkdirSync(dirname(absPath), { recursive: true });
      this.assertRealPathContained(absPath, relPath);
      writeFileSync(absPath, serialized, "utf-8");

      if (!this.hasManagedGitDir()) {
        await this.initUnlocked();
      }

      await this.runKnowledgeGit(["add", "--", relPath]);
      const status = (
        await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
      ).stdout.trim();
      const changed = status.length > 0;
      if (changed) {
        const msg = opts?.commitMessage?.trim() || `knowledge(desktop-flow): save ${relPath}`;
        await this.runKnowledgeGit(["commit", "-m", msg, "--", relPath]);
      }

      const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
      const saved = parseDesktopFlowJson(serialized, {
        fallbackSlug: safeSlug,
        path: relPath,
      });

      return { flow: saved, path: relPath, commitOid, changed };
    });
  }

  /**
   * Deletes a compiled Desktop CUA flow under `desktop-flows/<slug>.json` and commits the removal
   * under `withGitRepoLock`.
   */
  public async deleteDesktopFlow(
    slug: string,
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    return withGitRepoLock(this.rootDir, async () => {
      const safeSlug = assertValidDesktopFlowSlug(slug);
      const relPath = `desktop-flows/${safeSlug}.json`;
      const absPath = join(this.rootDir, "desktop-flows", `${safeSlug}.json`);

      this.assertRealPathContained(absPath, relPath);
      const fileStat = safeLstat(absPath);
      if (!fileStat || !fileStat.isFile()) {
        throw new KnowledgeGuardError(
          "DESKTOP_FLOW_NOT_FOUND",
          `Desktop flow "${safeSlug}" not found.`,
        );
      }

      rmSync(absPath, { force: true });

      if (this.hasManagedGitDir()) {
        await this.runKnowledgeGit(["add", "-A", "--", relPath]);
        const status = (
          await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
        ).stdout.trim();
        if (status) {
          await this.runKnowledgeGit([
            "commit",
            "-m",
            `knowledge(desktop-flow): delete ${relPath}`,
            "--",
            relPath,
          ]);
        }
        const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
        return { slug: safeSlug, path: relPath, commitOid, deleted: true };
      }

      return { slug: safeSlug, path: relPath, commitOid: "0000000", deleted: true };
    });
  }

  // ---------- Git-Versioned Compiled Mobile CUA Flows (`mobile-flows/<slug>.json`) ----------

  /**
   * Lists compiled Mobile CUA flows stored under `mobile-flows/<slug>.json` inside the
   * private Knowledge Git repository, sorted deterministically by slug.
   */
  public listMobileFlows(): MobileCuaFlowRecord[] {
    const flowsDir = join(this.rootDir, "mobile-flows");
    const dirStat = safeLstat(flowsDir);
    if (!dirStat || !dirStat.isDirectory()) {
      return [];
    }

    const flows: MobileCuaFlowRecord[] = [];
    for (const entry of readdirSync(flowsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const slugFromFile = entry.name.slice(0, -5);
      const relPath = `mobile-flows/${entry.name}`;
      const absPath = join(flowsDir, entry.name);
      try {
        assertValidMobileFlowSlug(slugFromFile);
        this.assertRealPathContained(absPath, relPath);
        const raw = readFileSync(absPath, "utf-8");
        const parsed = parseMobileFlowJson(raw, {
          fallbackSlug: slugFromFile,
          path: relPath,
        });
        flows.push(parsed);
      } catch {
        // Skip malformed or uncontained files without breaking list
      }
    }

    return flows.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /**
   * Reads a single compiled Mobile CUA flow from `mobile-flows/<slug>.json`, or returns `null`
   * when absent. Validates slug strictly against `MOBILE_CUA_FLOW_SLUG_REGEX`.
   */
  public getMobileFlow(slug: string): MobileCuaFlowRecord | null {
    const safeSlug = assertValidMobileFlowSlug(slug);
    const relPath = `mobile-flows/${safeSlug}.json`;
    const absPath = join(this.rootDir, "mobile-flows", `${safeSlug}.json`);
    const fileStat = safeLstat(absPath);
    if (!fileStat || !fileStat.isFile()) {
      return null;
    }
    this.assertRealPathContained(absPath, relPath);
    return parseMobileFlowJson(readFileSync(absPath, "utf-8"), {
      fallbackSlug: safeSlug,
      path: relPath,
    });
  }

  /**
   * Validates schema (including zero `@mN` refs) + `assertNoSecrets(...)`, checks optional
   * optimistic concurrency `expectedVersion`, persists `mobile-flows/<slug>.json`, and commits
   * cleanly under `withGitRepoLock`.
   */
  public async saveMobileFlow(
    flow: MobileCuaFlowInput,
    opts?: { expectedVersion?: number; commitMessage?: string },
  ): Promise<{
    flow: MobileCuaFlowRecord;
    path: string;
    commitOid: string;
    changed: boolean;
  }> {
    return withGitRepoLock(this.rootDir, async () => {
      const safeSlug = assertValidMobileFlowSlug(flow.slug);
      const relPath = `mobile-flows/${safeSlug}.json`;
      const absPath = join(this.rootDir, "mobile-flows", `${safeSlug}.json`);

      this.assertRealPathContained(absPath, relPath);
      if (opts?.commitMessage) {
        assertNoSecrets(opts.commitMessage);
      }

      if (opts?.expectedVersion !== undefined) {
        const existingStat = safeLstat(absPath);
        if (!existingStat || !existingStat.isFile()) {
          throw new KnowledgeGuardError(
            "MOBILE_FLOW_VERSION_CONFLICT",
            `Mobile flow "${safeSlug}" does not exist (expected version ${opts.expectedVersion}).`,
          );
        }
        const existing = parseMobileFlowJson(readFileSync(absPath, "utf-8"), {
          fallbackSlug: safeSlug,
          path: relPath,
        });
        if (existing.version !== opts.expectedVersion) {
          throw new KnowledgeGuardError(
            "MOBILE_FLOW_VERSION_CONFLICT",
            `Mobile flow "${safeSlug}" version conflict: expected v${opts.expectedVersion}, found v${existing.version}.`,
          );
        }
      }

      const serialized = serializeMobileFlowJson({
        ...flow,
        slug: safeSlug,
      });
      assertNoSecrets(serialized);

      mkdirSync(dirname(absPath), { recursive: true });
      this.assertRealPathContained(absPath, relPath);
      writeFileSync(absPath, serialized, "utf-8");

      if (!this.hasManagedGitDir()) {
        await this.initUnlocked();
      }

      await this.runKnowledgeGit(["add", "--", relPath]);
      const status = (
        await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
      ).stdout.trim();
      const changed = status.length > 0;
      if (changed) {
        const msg = opts?.commitMessage?.trim() || `knowledge(mobile-flow): save ${relPath}`;
        await this.runKnowledgeGit(["commit", "-m", msg, "--", relPath]);
      }

      const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
      const saved = parseMobileFlowJson(serialized, {
        fallbackSlug: safeSlug,
        path: relPath,
      });

      return { flow: saved, path: relPath, commitOid, changed };
    });
  }

  /**
   * Deletes a compiled Mobile CUA flow under `mobile-flows/<slug>.json` and commits the removal
   * under `withGitRepoLock`.
   */
  public async deleteMobileFlow(
    slug: string,
  ): Promise<{ slug: string; path: string; commitOid: string; deleted: true }> {
    return withGitRepoLock(this.rootDir, async () => {
      const safeSlug = assertValidMobileFlowSlug(slug);
      const relPath = `mobile-flows/${safeSlug}.json`;
      const absPath = join(this.rootDir, "mobile-flows", `${safeSlug}.json`);

      this.assertRealPathContained(absPath, relPath);
      const fileStat = safeLstat(absPath);
      if (!fileStat || !fileStat.isFile()) {
        throw new KnowledgeGuardError(
          "MOBILE_FLOW_NOT_FOUND",
          `Mobile flow "${safeSlug}" not found.`,
        );
      }

      rmSync(absPath, { force: true });

      if (this.hasManagedGitDir()) {
        await this.runKnowledgeGit(["add", "-A", "--", relPath]);
        const status = (
          await this.runKnowledgeGit(["status", "--porcelain", "--", relPath])
        ).stdout.trim();
        if (status) {
          await this.runKnowledgeGit([
            "commit",
            "-m",
            `knowledge(mobile-flow): delete ${relPath}`,
            "--",
            relPath,
          ]);
        }
        const commitOid = (await this.runKnowledgeGit(["rev-parse", "HEAD"])).stdout.trim();
        return { slug: safeSlug, path: relPath, commitOid, deleted: true };
      }

      return { slug: safeSlug, path: relPath, commitOid: "0000000", deleted: true };
    });
  }
}

/** Backward-compatible alias for `KnowledgeRegistry`. */
export { KnowledgeRegistry as KnowledgeRepository };
