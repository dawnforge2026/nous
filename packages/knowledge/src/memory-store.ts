import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runGit } from "@nous/git-workspace";
import {
  DEFAULT_MEMORY_QUOTAS,
  isSafeMemoryPathGlob,
  isSafeRegexPattern,
  MEMORY_CARD_CATEGORIES,
  MEMORY_CARD_DEFAULT_CONFIDENCE,
  MEMORY_CARD_DEFAULT_STALE_DAYS,
  MEMORY_CARD_MAX_BODY_BYTES,
  MEMORY_CARD_MAX_ENTITIES,
  MEMORY_CARD_MAX_ERROR_REGEX,
  MEMORY_CARD_MAX_EVIDENCE,
  MEMORY_CARD_MAX_PATH_GLOBS,
  MEMORY_CARD_MAX_STAGE_TAGS,
  MEMORY_CARD_MAX_SUMMARY_CHARS,
  MEMORY_CARD_MAX_SUPERSEDES,
  MEMORY_CARD_MAX_TRIGGER_ITEMS,
  MEMORY_CARD_SCOPES,
  MEMORY_CARD_STAGE_TAG_REGEX,
  MEMORY_CARD_TRIGGER_MAX_CHARS,
  MEMORY_L4_INDEX_MAX_BYTES,
  MemoryCardCategorySchema,
  MemoryCardKeyRegex,
  MemoryCardScopeSchema,
  MemoryQuotasConfigSchema,
  type KnowledgeMemoryDiagnostics,
  type MemoryCardCategory,
  type MemoryCardDetail,
  type MemoryCardEvidenceEntry,
  type MemoryCardRecord,
  type MemoryCardScope,
  type MemoryCardTriggers,
  type MemoryQuotasConfig,
  type MemoryQuotasSnapshot,
} from "@nous/protocol";
import { withGitRepoLock } from "./git-repo-lock.js";
import { computeBilingualTokenSimilarity, normalizeMemoryEntities } from "./hybrid-search.js";
import { parseAndValidateInvariants } from "./invariants.js";
import { assertNoSecrets, KnowledgeGuardError, redactSecrets } from "./secret-guard.js";
import { parseAndValidateSkillMarkdown } from "./skills-loader.js";

const GIT_NULL_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";

const GIT_INTERNAL_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Nous Knowledge",
  GIT_AUTHOR_EMAIL: "knowledge@nous.local",
  GIT_COMMITTER_NAME: "Nous Knowledge",
  GIT_COMMITTER_EMAIL: "knowledge@nous.local",
  GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
};

const SAFE_SCOPE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

export interface MemoryStoreOptions {
  quotas?: Partial<MemoryQuotasConfig>;
}

export interface MemoryCardLocation {
  scope: MemoryCardScope;
  scopeSlug?: string | null;
  category: MemoryCardCategory;
  key: string;
}

export interface MemoryCardUpsertParams extends MemoryCardLocation {
  summary: string;
  content: string;
  ttlDays?: number | null;
  verifiedAt?: string;
  updatedAt?: string;
  sourceSession?: string | null;
  pinned?: boolean;
  triggers?: MemoryCardTriggers;
  pathGlobs?: string[];
  stageTags?: string[];
  confidence?: number;
  entities?: string[];
  evidence?: MemoryCardEvidenceEntry[];
  supersedes?: string[];
  commitMessage?: string;
  now?: Date;
}

export interface MemoryCardCorroborateParams extends MemoryCardLocation {
  sessionId: string;
  turnIndex?: number;
  date?: string;
  now?: Date;
}

export interface MemoryCorroborateResult {
  card: MemoryCardDetail;
  commitOid: string;
  changed: boolean;
  previousConfidence: number;
  confidence: number;
}

export interface SimilarMemoryCardWarning {
  scope: MemoryCardScope;
  scopeId: string | null;
  category: MemoryCardCategory;
  key: string;
  summary: string;
  similarity: number;
}

export interface MemoryCardDeleteParams extends MemoryCardLocation {
  reason?: string;
}

export interface MemoryCardListFilter {
  scope?: "all" | MemoryCardScope;
  projectSlug?: string | null;
  packSlug?: string | null;
  packSlugs?: readonly string[] | null;
  botSlug?: string | null;
  category?: MemoryCardCategory;
  includeExpired?: boolean;
  now?: Date;
  staleDays?: number;
}

export interface ParsedMemoryCardFrontmatter {
  key: string;
  category: MemoryCardCategory;
  summary: string;
  updatedAt: string;
  verifiedAt: string;
  ttlDays: number | null;
  sourceSession: string | null;
  pinned?: boolean;
  triggers?: MemoryCardTriggers;
  pathGlobs?: string[];
  stageTags?: string[];
  confidence?: number;
  entities?: string[];
  evidence?: MemoryCardEvidenceEntry[];
  supersedes?: string[];
  content: string;
  byteSize: number;
}

export interface SelectedMemoryCardMatch {
  card: MemoryCardDetail;
  score: number;
  matchedPathGlobs: string[];
  matchedStageTag: string | null;
}

export interface SelectRelevantMemoryCardsParams {
  projectSlug?: string | null;
  packSlugs?: readonly string[] | null;
  botSlug?: string | null;
  stageTag?: string | null;
  targetPaths?: readonly string[];
  categories?: readonly MemoryCardCategory[];
  maxCards?: number;
  maxBytes?: number;
  now?: Date;
  staleDays?: number;
}

export interface SelectedRelevantMemoryCardsResult {
  matches: SelectedMemoryCardMatch[];
  cards: MemoryCardDetail[];
  totalBytes: number;
  totalCandidates: number;
}

export interface MemoryUpsertResult {
  card: MemoryCardDetail;
  commitOid: string;
  changed: boolean;
}

export interface MemoryDeleteResult {
  ok: true;
  commitOid: string;
  relativePath: string;
}

export interface CompiledL4MemoryIndex {
  section: string;
  cards: MemoryCardRecord[];
  omittedCount: number;
  byteSize: number;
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

export function formatIsoUtcDay(date: Date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseIsoUtcDayMs(dateStr: string): number | null {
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

/**
 * Generates a safe lowercase ASCII directory slug for any Project name/ID
 * (including pure non-ASCII names), with deterministic `proj_<sha256>` fallback.
 */
export function toProjectSlug(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii.length >= 2 && SAFE_SCOPE_SLUG_RE.test(ascii)) return ascii;
  const hash = createHash("sha256").update(raw.trim() || "project", "utf-8").digest("hex").slice(0, 8);
  return `proj_${hash}`;
}

export function assertSafeMemoryScopeSlug(slug: string, scope: "project" | "pack" | "bot"): string {
  const trimmed = slug.trim();
  if (!SAFE_SCOPE_SLUG_RE.test(trimmed)) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_SCOPE",
      `Invalid ${scope} slug "${slug}": must match ${SAFE_SCOPE_SLUG_RE.source}`,
    );
  }
  return trimmed;
}

export function assertSafeMemoryKey(key: string): string {
  const trimmed = key.trim();
  if (
    !MemoryCardKeyRegex.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_KEY",
      `Invalid memory card key "${key}": must match ${MemoryCardKeyRegex.source} without ".." or path separators`,
    );
  }
  return trimmed;
}

export function assertSafeMemoryCategory(category: string): MemoryCardCategory {
  const parsed = MemoryCardCategorySchema.safeParse(category);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_CATEGORY",
      `Invalid memory card category "${category}": must be one of ${MEMORY_CARD_CATEGORIES.join(", ")}`,
    );
  }
  return parsed.data;
}

export function assertSafeMemoryScope(scope: string): MemoryCardScope {
  const parsed = MemoryCardScopeSchema.safeParse(scope);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_SCOPE",
      `Invalid memory card scope "${scope}": must be one of ${MEMORY_CARD_SCOPES.join(", ")}`,
    );
  }
  return parsed.data;
}

/**
 * Pure helper computing TTL expiry and staleness (> staleDays unverified) for a memory card.
 */
export function computeMemoryCardStatus(params: {
  updatedAt: string;
  verifiedAt: string;
  ttlDays: number | null;
  now?: Date;
  staleDays?: number;
}): {
  expiresAt: string | null;
  isExpired: boolean;
  isStale: boolean;
  ageDays: number;
} {
  const nowDate = params.now ?? new Date();
  const nowUtcDayMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  const staleThreshold = Math.max(1, Math.floor(params.staleDays ?? MEMORY_CARD_DEFAULT_STALE_DAYS));

  let expiresAt: string | null = null;
  let isExpired = false;
  if (params.ttlDays !== null && Number.isInteger(params.ttlDays) && params.ttlDays > 0) {
    const baseMs = parseIsoUtcDayMs(params.updatedAt) ?? parseIsoUtcDayMs(params.verifiedAt);
    if (baseMs !== null) {
      const expMs = baseMs + params.ttlDays * MS_PER_DAY;
      expiresAt = formatIsoUtcDay(new Date(expMs));
      isExpired = nowUtcDayMs >= expMs;
    }
  }

  const verifiedMs = parseIsoUtcDayMs(params.verifiedAt) ?? parseIsoUtcDayMs(params.updatedAt);
  const ageDays =
    verifiedMs !== null ? Math.max(0, Math.floor((nowUtcDayMs - verifiedMs) / MS_PER_DAY)) : 0;
  const isStale = ageDays > staleThreshold;

  return { expiresAt, isExpired, isStale, ageDays };
}

/**
 * Validates and deduplicates optional `triggers` frontmatter metadata on memory cards.
 * Rejects invalid or catastrophic regexes in strict mode; skips invalid entries in non-strict mode.
 */
export function normalizeMemoryTriggers(
  raw: unknown,
  opts: { strict?: boolean } = {},
): MemoryCardTriggers | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    if (opts.strict) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_FRONTMATTER",
        "Memory card triggers must be a key-value object.",
      );
    }
    return undefined;
  }

  const obj = raw as Record<string, unknown>;
  const normalizeList = (
    fieldVal: unknown,
    fieldName: string,
    maxItems: number,
    maxChars: number,
  ): string[] | undefined => {
    if (fieldVal === undefined || fieldVal === null) return undefined;
    if (!Array.isArray(fieldVal)) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          `Memory card triggers.${fieldName} must be an array of strings.`,
        );
      }
      return undefined;
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of fieldVal) {
      if (typeof item !== "string") {
        if (opts.strict) {
          throw new KnowledgeGuardError(
            "INVALID_MEMORY_FRONTMATTER",
            `Each triggers.${fieldName} entry must be a string.`,
          );
        }
        continue;
      }
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.length > maxChars) {
        if (opts.strict) {
          throw new KnowledgeGuardError(
            "INVALID_MEMORY_FRONTMATTER",
            `Memory card triggers.${fieldName} entry exceeds maximum length of ${maxChars} chars.`,
          );
        }
        continue;
      }
      const dedupKey = trimmed.toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push(trimmed);
      if (out.length > maxItems) {
        if (opts.strict) {
          throw new KnowledgeGuardError(
            "INVALID_MEMORY_FRONTMATTER",
            `Memory card triggers.${fieldName} count exceeds maximum of ${maxItems}.`,
          );
        }
        out.length = maxItems;
        break;
      }
    }
    return out.length > 0 ? out : undefined;
  };

  const keywords = normalizeList(
    obj.keywords,
    "keywords",
    MEMORY_CARD_MAX_TRIGGER_ITEMS,
    MEMORY_CARD_TRIGGER_MAX_CHARS,
  );
  const commands = normalizeList(
    obj.commands,
    "commands",
    MEMORY_CARD_MAX_TRIGGER_ITEMS,
    MEMORY_CARD_TRIGGER_MAX_CHARS,
  );
  const negativeKeywords = normalizeList(
    obj.negativeKeywords ?? obj.negative_keywords,
    "negativeKeywords",
    MEMORY_CARD_MAX_TRIGGER_ITEMS,
    MEMORY_CARD_TRIGGER_MAX_CHARS,
  );

  let errorRegex: string[] | undefined;
  const rawErrorRegex = obj.errorRegex ?? obj.error_regex;
  if (rawErrorRegex !== undefined && rawErrorRegex !== null) {
    if (!Array.isArray(rawErrorRegex)) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          "Memory card triggers.errorRegex must be an array of regex strings.",
        );
      }
    } else {
      const valid: string[] = [];
      const seen = new Set<string>();
      for (const item of rawErrorRegex) {
        if (typeof item !== "string") {
          if (opts.strict) {
            throw new KnowledgeGuardError(
              "INVALID_MEMORY_FRONTMATTER",
              "Each triggers.errorRegex entry must be a string.",
            );
          }
          continue;
        }
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (!isSafeRegexPattern(trimmed)) {
          if (opts.strict) {
            throw new KnowledgeGuardError(
              "INVALID_MEMORY_FRONTMATTER",
              `Invalid or unsafe triggers.errorRegex pattern "${item}".`,
            );
          }
          continue;
        }
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        valid.push(trimmed);
        if (valid.length > MEMORY_CARD_MAX_ERROR_REGEX) {
          if (opts.strict) {
            throw new KnowledgeGuardError(
              "INVALID_MEMORY_FRONTMATTER",
              `Memory card triggers.errorRegex count exceeds maximum of ${MEMORY_CARD_MAX_ERROR_REGEX}.`,
            );
          }
          valid.length = MEMORY_CARD_MAX_ERROR_REGEX;
          break;
        }
      }
      if (valid.length > 0) errorRegex = valid;
    }
  }

  if (!keywords && !errorRegex && !commands && !negativeKeywords) {
    return undefined;
  }
  return {
    ...(keywords ? { keywords } : {}),
    ...(errorRegex ? { errorRegex } : {}),
    ...(commands ? { commands } : {}),
    ...(negativeKeywords ? { negativeKeywords } : {}),
  };
}

/**
 * Validates and deduplicates optional `pathGlobs` frontmatter entries (up to 16 safe relative globs).
 */
export function normalizeMemoryPathGlobs(
  raw: readonly unknown[] | null | undefined,
  opts: { strict?: boolean } = {},
): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          "Each pathGlobs entry must be a string.",
        );
      }
      continue;
    }
    const normalized = item.trim().replace(/^\.\//, "");
    if (!normalized) continue;
    if (!isSafeMemoryPathGlob(normalized)) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          `Invalid memory card pathGlob "${item}": must be a safe relative glob without '..' or absolute prefix.`,
        );
      }
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length > MEMORY_CARD_MAX_PATH_GLOBS) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          `Memory card pathGlobs count exceeds maximum of ${MEMORY_CARD_MAX_PATH_GLOBS}.`,
        );
      }
      out.length = MEMORY_CARD_MAX_PATH_GLOBS;
      break;
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Validates and deduplicates optional `stageTags` frontmatter entries (up to 8 lowercase labels).
 */
export function normalizeMemoryStageTags(
  raw: readonly unknown[] | null | undefined,
  opts: { strict?: boolean } = {},
): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          "Each stageTags entry must be a string.",
        );
      }
      continue;
    }
    const normalized = item.trim().toLowerCase();
    if (!normalized) continue;
    if (!MEMORY_CARD_STAGE_TAG_REGEX.test(normalized)) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          `Invalid memory card stageTag "${item}": must match ${MEMORY_CARD_STAGE_TAG_REGEX.source}.`,
        );
      }
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length > MEMORY_CARD_MAX_STAGE_TAGS) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          `Memory card stageTags count exceeds maximum of ${MEMORY_CARD_MAX_STAGE_TAGS}.`,
        );
      }
      out.length = MEMORY_CARD_MAX_STAGE_TAGS;
      break;
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Linear-time single-segment wildcard matcher (`*` matches 0+ chars, `?` matches 1 char).
 */
function matchGlobSegment(segment: string, pattern: string): boolean {
  let s = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (s < segment.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === segment[s])) {
      s += 1;
      p += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

/**
 * ReDoS-safe segment-level glob matcher supporting `*`, `?`, and `**` across `/` boundaries.
 */
function matchPathSegments(pathSegs: readonly string[], globSegs: readonly string[]): boolean {
  const m = pathSegs.length;
  const n = globSegs.length;
  const dp: boolean[] = new Array<boolean>(n + 1).fill(false);
  dp[0] = true;
  for (let j = 1; j <= n; j += 1) {
    if (globSegs[j - 1] === "**") {
      dp[j] = dp[j - 1]!;
    }
  }
  for (let i = 1; i <= m; i += 1) {
    const next: boolean[] = new Array<boolean>(n + 1).fill(false);
    for (let j = 1; j <= n; j += 1) {
      const g = globSegs[j - 1]!;
      if (g === "**") {
        // `**` matches 0 segments (next[j - 1]) OR consumes current segment (dp[j])
        next[j] = Boolean(next[j - 1] || dp[j]);
      } else if (dp[j - 1] && matchGlobSegment(pathSegs[i - 1]!, g)) {
        next[j] = true;
      }
    }
    for (let j = 0; j <= n; j += 1) {
      dp[j] = next[j]!;
    }
  }
  return Boolean(dp[n]);
}

function normalizeMatchTargetPath(raw: string): { normalized: string; isAbsolutePath: boolean } {
  const slashed = raw.trim().replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  const isAbsolutePath = slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed);
  const stripped = slashed
    .replace(/^[A-Za-z]:\//, "")
    .replace(/^\/+/, "")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  return { normalized: stripped, isAbsolutePath };
}

/**
 * Pure deterministic matcher checking whether `targetPath` matches a safe relative `glob`
 * (e.g. `apps/web/**`, `packages/protocol/src/*.ts`, `apps/hub/src/context.ts`).
 * When `targetPath` is absolute (e.g. `/repo/apps/web/src/App.tsx`), tests any segment suffix.
 */
export function matchesMemoryPathGlob(targetPath: string, glob: string): boolean {
  const cleanGlob = glob.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!cleanGlob || !isSafeMemoryPathGlob(cleanGlob)) return false;
  const { normalized, isAbsolutePath } = normalizeMatchTargetPath(targetPath);
  if (!normalized) return false;

  const globSegs = cleanGlob.split("/").filter(Boolean);
  const pathSegs = normalized.split("/").filter(Boolean);
  if (globSegs.length === 0 || pathSegs.length === 0) return false;

  if (matchPathSegments(pathSegs, globSegs)) {
    return true;
  }
  if (isAbsolutePath) {
    for (let start = 1; start < pathSegs.length; start += 1) {
      if (matchPathSegments(pathSegs.slice(start), globSegs)) {
        return true;
      }
    }
  }
  return false;
}

function isExactPathGlob(glob: string): boolean {
  return !/[*?[\]{}]/.test(glob);
}

function scoreCardScopeCategory(scope: MemoryCardScope, category: MemoryCardCategory): number {
  if (scope === "project") {
    if (category === "pitfall") return 90;
    if (category === "map") return 85;
    if (category === "decision") return 75;
    if (category === "env") return 40;
    return 15;
  }
  if (scope === "bot") {
    if (category === "pitfall") return 70;
    if (category === "map") return 65;
    if (category === "decision") return 55;
    if (category === "env") return 35;
    return 12;
  }
  if (scope === "pack") {
    if (category === "pitfall") return 60;
    if (category === "map") return 55;
    if (category === "decision") return 45;
    if (category === "env") return 30;
    return 12;
  }
  if (category === "pitfall") return 50;
  if (category === "decision") return 35;
  if (category === "map") return 30;
  if (category === "env") return 25;
  return 10;
}

function estimateCardSelectionBytes(card: MemoryCardDetail): number {
  const header = `[${card.scope}:${card.category}/${card.key}] ${card.summary}\n`;
  return Buffer.byteLength(header, "utf-8") + Math.min(card.byteSize, Buffer.byteLength(card.content, "utf-8"));
}

/**
 * Pure deterministic scorer and budget selector over an in-memory list of memory cards.
 * Strict scoring hierarchy:
 * `pathGlobs` match (exact > wildcard) > `stageTags` match > `project` pitfall/map > `bot` pitfall/map > `global` pitfall > other.
 */
export function selectRelevantMemoryCards(
  params: SelectRelevantMemoryCardsParams & {
    cards?: readonly MemoryCardDetail[];
    store?: MemoryStore;
    rootDir?: string;
  },
): SelectedRelevantMemoryCardsResult {
  const maxCards = Math.max(1, Math.trunc(params.maxCards ?? 6));
  const maxBytes = Math.max(128, Math.trunc(params.maxBytes ?? 1536));
  const normalizedStage = params.stageTag?.trim().toLowerCase() || null;
  const targetPaths = (params.targetPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const categorySet =
    params.categories && params.categories.length > 0 ? new Set(params.categories) : null;

  let candidates: MemoryCardDetail[];
  const allowedPackSlugs = params.packSlugs
    ? new Set(params.packSlugs.map((s) => s.trim()).filter(Boolean))
    : null;
  if (params.cards) {
    candidates = params.cards.filter((c) => {
      if (c.isExpired) return false;
      if (c.scope === "project") {
        if (!params.projectSlug?.trim()) return false;
        if (c.scopeId !== params.projectSlug.trim()) return false;
      } else if (c.scope === "pack") {
        if (!allowedPackSlugs || allowedPackSlugs.size === 0) return false;
        if (!c.scopeId || !allowedPackSlugs.has(c.scopeId)) return false;
      } else if (c.scope === "bot") {
        if (!params.botSlug?.trim()) return false;
        if (c.scopeId !== params.botSlug.trim()) return false;
      }
      return true;
    });
  } else {
    const store = params.store ?? (params.rootDir ? new MemoryStore(params.rootDir) : null);
    if (!store) {
      return { matches: [], cards: [], totalBytes: 0, totalCandidates: 0 };
    }
    candidates = [];
    if (params.projectSlug?.trim()) {
      candidates.push(
        ...store.listCards({
          scope: "project",
          projectSlug: params.projectSlug.trim(),
          includeExpired: false,
          now: params.now,
          staleDays: params.staleDays,
        }),
      );
    }
    if (allowedPackSlugs && allowedPackSlugs.size > 0) {
      candidates.push(
        ...store.listCards({
          scope: "pack",
          packSlugs: [...allowedPackSlugs],
          includeExpired: false,
          now: params.now,
          staleDays: params.staleDays,
        }),
      );
    }
    if (params.botSlug?.trim()) {
      candidates.push(
        ...store.listCards({
          scope: "bot",
          botSlug: params.botSlug.trim(),
          includeExpired: false,
          now: params.now,
          staleDays: params.staleDays,
        }),
      );
    }
    candidates.push(
      ...store.listCards({
        scope: "global",
        includeExpired: false,
        now: params.now,
        staleDays: params.staleDays,
      }),
    );
  }

  if (categorySet) {
    candidates = candidates.filter((c) => categorySet.has(c.category));
  }

  const scored: SelectedMemoryCardMatch[] = candidates.map((card) => {
    const matchedPathGlobs: string[] = [];
    let hasExactPathMatch = false;
    if (targetPaths.length > 0 && card.pathGlobs && card.pathGlobs.length > 0) {
      for (const glob of card.pathGlobs) {
        if (targetPaths.some((tp) => matchesMemoryPathGlob(tp, glob))) {
          matchedPathGlobs.push(glob);
          if (isExactPathGlob(glob)) {
            hasExactPathMatch = true;
          }
        }
      }
    }

    const matchedStageTag =
      normalizedStage && card.stageTags && card.stageTags.includes(normalizedStage)
        ? normalizedStage
        : null;

    let score = scoreCardScopeCategory(card.scope, card.category);
    if (matchedPathGlobs.length > 0) {
      score += 1000;
      if (hasExactPathMatch) {
        score += 100;
      }
      score += Math.min(40, matchedPathGlobs.length * 10);
    }
    if (matchedStageTag) {
      score += 400;
    }
    if (card.isStale) {
      score -= 5;
    }

    return {
      card,
      score,
      matchedPathGlobs,
      matchedStageTag,
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dt = b.card.updatedAt.localeCompare(a.card.updatedAt);
    if (dt !== 0) return dt;
    const sc = a.card.scope.localeCompare(b.card.scope);
    if (sc !== 0) return sc;
    const cat = a.card.category.localeCompare(b.card.category);
    if (cat !== 0) return cat;
    return a.card.key.localeCompare(b.card.key);
  });

  const selected: SelectedMemoryCardMatch[] = [];
  let totalBytes = 0;

  for (const item of scored) {
    if (selected.length >= maxCards) break;
    const cardBytes = estimateCardSelectionBytes(item.card);
    if (totalBytes + cardBytes <= maxBytes) {
      selected.push(item);
      totalBytes += cardBytes;
    } else if (selected.length === 0) {
      // Always allow at least the top matched card when its summary fits within maxBytes
      const minHeaderBytes = Buffer.byteLength(
        `[${item.card.scope}:${item.card.category}/${item.card.key}] ${item.card.summary}\n`,
        "utf-8",
      );
      if (minHeaderBytes <= maxBytes) {
        selected.push(item);
        totalBytes += Math.min(cardBytes, maxBytes);
      }
    }
  }

  return {
    matches: selected,
    cards: selected.map((m) => m.card),
    totalBytes,
    totalCandidates: candidates.length,
  };
}

export function normalizeMemoryEvidence(
  raw: readonly unknown[] | null | undefined,
  opts: { strict?: boolean } = {},
): MemoryCardEvidenceEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: MemoryCardEvidenceEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          "Each evidence entry must be an object with { session, date, turn? }.",
        );
      }
      continue;
    }
    const obj = item as Record<string, unknown>;
    const session = typeof obj.session === "string" ? obj.session.trim().slice(0, 128) : "";
    const rawDate = obj.date;
    let date = "";
    if (typeof rawDate === "string" && ISO_DAY_RE.test(rawDate.trim()) && parseIsoUtcDayMs(rawDate.trim()) !== null) {
      date = rawDate.trim();
    } else if (rawDate instanceof Date && Number.isFinite(rawDate.getTime())) {
      date = formatIsoUtcDay(rawDate);
    }
    if (!session || !date) {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          "Each evidence entry requires non-empty session and YYYY-MM-DD date.",
        );
      }
      continue;
    }
    let turn: number | undefined;
    if (obj.turn !== undefined && obj.turn !== null && obj.turn !== "") {
      const n = Number(obj.turn);
      if (Number.isInteger(n) && n >= 0) {
        turn = n;
      } else if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          `Invalid evidence.turn "${String(obj.turn)}": expected non-negative integer.`,
        );
      }
    }
    const dedupKey = `${session}|${date}|${turn ?? ""}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ session, date, ...(turn !== undefined ? { turn } : {}) });
  }
  if (out.length === 0) return undefined;
  return out.length > MEMORY_CARD_MAX_EVIDENCE
    ? out.slice(out.length - MEMORY_CARD_MAX_EVIDENCE)
    : out;
}

export function normalizeMemorySupersedes(
  raw: readonly unknown[] | null | undefined,
  opts: { strict?: boolean } = {},
): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      if (opts.strict) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_FRONTMATTER",
          "Each supersedes entry must be a string.",
        );
      }
      continue;
    }
    const clean = item.trim().slice(0, 128);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MEMORY_CARD_MAX_SUPERSEDES) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Finds existing memory cards in the same scope/category with high token similarity
 * to surface duplicate/contradiction hints on `upsertCard`.
 */
export function findSimilarMemoryCards(
  target: { key: string; summary: string; content: string },
  existingCards: readonly MemoryCardDetail[],
  opts: { threshold?: number; limit?: number } = {},
): SimilarMemoryCardWarning[] {
  const threshold = opts.threshold ?? 0.48;
  const limit = Math.max(1, Math.min(5, opts.limit ?? 3));
  const targetText = `${target.summary}\n${target.content}`;
  const warnings: SimilarMemoryCardWarning[] = [];

  for (const card of existingCards) {
    if (card.key === target.key) continue;
    const sim = computeBilingualTokenSimilarity(targetText, `${card.summary}\n${card.content}`);
    if (sim >= threshold) {
      warnings.push({
        scope: card.scope,
        scopeId: card.scopeId,
        category: card.category,
        key: card.key,
        summary: card.summary,
        similarity: Math.round(sim * 1000) / 1000,
      });
    }
  }

  warnings.sort((a, b) => b.similarity - a.similarity || a.key.localeCompare(b.key));
  return warnings.slice(0, limit);
}

/**
 * Pure serializer & validator for bounded state memory cards.
 * Enforces:
 * - Strict key, category, summary (<= 160 chars), body (<= 2048 UTF-8 bytes)
 * - Optional safe relative `pathGlobs` (<= 16) and lowercase `stageTags` (<= 8)
 * - Optional Cognitive Memory v2 provenance (`confidence`, `entities`, `evidence`, `supersedes`)
 * - Zero secrets across summary, body, and serialized frontmatter
 */
export function serializeMemoryCardMarkdown(input: {
  key: string;
  category: MemoryCardCategory;
  summary: string;
  updatedAt: string;
  verifiedAt: string;
  ttlDays?: number | null;
  sourceSession?: string | null;
  pinned?: boolean;
  triggers?: MemoryCardTriggers;
  pathGlobs?: string[];
  stageTags?: string[];
  confidence?: number;
  entities?: string[];
  evidence?: MemoryCardEvidenceEntry[];
  supersedes?: string[];
  content: string;
}): {
  markdown: string;
  byteSize: number;
  normalizedContent: string;
  normalizedSummary: string;
  normalizedPinned?: boolean;
  normalizedTriggers?: MemoryCardTriggers;
  normalizedPathGlobs?: string[];
  normalizedStageTags?: string[];
  normalizedConfidence?: number;
  normalizedEntities?: string[];
  normalizedEvidence?: MemoryCardEvidenceEntry[];
  normalizedSupersedes?: string[];
} {
  const key = assertSafeMemoryKey(input.key);
  const category = assertSafeMemoryCategory(input.category);

  const normalizedSummary = input.summary.replace(/[\r\n]+/g, " ").trim();
  if (!normalizedSummary) {
    throw new KnowledgeGuardError("INVALID_MEMORY_SUMMARY", "Memory card summary must not be empty.");
  }
  if (normalizedSummary.length > MEMORY_CARD_MAX_SUMMARY_CHARS) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_SUMMARY",
      `Memory card summary length (${normalizedSummary.length}) exceeds ${MEMORY_CARD_MAX_SUMMARY_CHARS} characters.`,
    );
  }

  if (!ISO_DAY_RE.test(input.updatedAt) || parseIsoUtcDayMs(input.updatedAt) === null) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_FRONTMATTER",
      `Invalid updated_at date "${input.updatedAt}": expected YYYY-MM-DD`,
    );
  }
  if (!ISO_DAY_RE.test(input.verifiedAt) || parseIsoUtcDayMs(input.verifiedAt) === null) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_FRONTMATTER",
      `Invalid verified_at date "${input.verifiedAt}": expected YYYY-MM-DD`,
    );
  }

  let ttlDays: number | null = null;
  if (input.ttlDays !== undefined && input.ttlDays !== null) {
    if (!Number.isInteger(input.ttlDays) || input.ttlDays < 1 || input.ttlDays > 3650) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_FRONTMATTER",
        `Invalid ttl_days (${String(input.ttlDays)}): expected positive integer 1..3650 or null`,
      );
    }
    ttlDays = input.ttlDays;
  }

  let normalizedConfidence: number | undefined;
  if (input.confidence !== undefined && input.confidence !== null) {
    if (
      typeof input.confidence !== "number" ||
      !Number.isFinite(input.confidence) ||
      input.confidence < 0 ||
      input.confidence > 1
    ) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_FRONTMATTER",
        `Invalid confidence (${String(input.confidence)}): expected number in [0, 1]`,
      );
    }
    normalizedConfidence = Math.round(input.confidence * 100) / 100;
  }

  const normalizedContent = input.content.replace(/\r\n/g, "\n").trim();
  if (!normalizedContent) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_FRONTMATTER",
      "Memory card content body must not be empty.",
    );
  }

  const byteSize = Buffer.byteLength(normalizedContent, "utf-8");
  if (byteSize > MEMORY_CARD_MAX_BODY_BYTES) {
    throw new KnowledgeGuardError(
      "MEMORY_CARD_BYTES_EXCEEDED",
      `Memory card "${key}" body (${byteSize} bytes) exceeds hard cap of ${MEMORY_CARD_MAX_BODY_BYTES} UTF-8 bytes. Condense or replace stale details instead of appending.`,
    );
  }

  const normalizedPinned = input.pinned === true ? true : undefined;
  const normalizedTriggers = normalizeMemoryTriggers(input.triggers, { strict: true });
  const normalizedPathGlobs = normalizeMemoryPathGlobs(input.pathGlobs, { strict: true });
  const normalizedStageTags = normalizeMemoryStageTags(input.stageTags, { strict: true });
  const normalizedEntities =
    input.entities !== undefined
      ? normalizeMemoryEntities(input.entities)?.slice(0, MEMORY_CARD_MAX_ENTITIES)
      : undefined;
  const normalizedEvidence = normalizeMemoryEvidence(input.evidence, { strict: true });
  const normalizedSupersedes = normalizeMemorySupersedes(input.supersedes, { strict: true });

  assertNoSecrets(normalizedSummary);
  assertNoSecrets(normalizedContent);

  const fmTriggers = normalizedTriggers
    ? {
        ...(normalizedTriggers.keywords ? { keywords: normalizedTriggers.keywords } : {}),
        ...(normalizedTriggers.errorRegex ? { error_regex: normalizedTriggers.errorRegex } : {}),
        ...(normalizedTriggers.commands ? { commands: normalizedTriggers.commands } : {}),
        ...(normalizedTriggers.negativeKeywords
          ? { negative_keywords: normalizedTriggers.negativeKeywords }
          : {}),
      }
    : undefined;

  const fmObj: Record<string, unknown> = {
    key,
    category,
    summary: normalizedSummary,
    updated_at: input.updatedAt,
    verified_at: input.verifiedAt,
    ...(ttlDays !== null ? { ttl_days: ttlDays } : {}),
    ...(input.sourceSession?.trim() ? { source_session: input.sourceSession.trim() } : {}),
    ...(normalizedPinned ? { pinned: true } : {}),
    ...(fmTriggers ? { triggers: fmTriggers } : {}),
    ...(normalizedPathGlobs ? { path_globs: normalizedPathGlobs } : {}),
    ...(normalizedStageTags ? { stage_tags: normalizedStageTags } : {}),
    ...(normalizedConfidence !== undefined ? { confidence: normalizedConfidence } : {}),
    ...(normalizedEntities ? { entities: normalizedEntities } : {}),
    ...(normalizedEvidence ? { evidence: normalizedEvidence } : {}),
    ...(normalizedSupersedes ? { supersedes: normalizedSupersedes } : {}),
  };

  const yamlBlock = stringifyYaml(fmObj, { lineWidth: 0 }).trimEnd();
  const markdown = `---\n${yamlBlock}\n---\n${normalizedContent}\n`;
  assertNoSecrets(markdown);

  return {
    markdown,
    byteSize,
    normalizedContent,
    normalizedSummary,
    ...(normalizedPinned ? { normalizedPinned } : {}),
    ...(normalizedTriggers ? { normalizedTriggers } : {}),
    ...(normalizedPathGlobs ? { normalizedPathGlobs } : {}),
    ...(normalizedStageTags ? { normalizedStageTags } : {}),
    ...(normalizedConfidence !== undefined ? { normalizedConfidence } : {}),
    ...(normalizedEntities ? { normalizedEntities } : {}),
    ...(normalizedEvidence ? { normalizedEvidence } : {}),
    ...(normalizedSupersedes ? { normalizedSupersedes } : {}),
  };
}

/**
 * Pure parser for bounded state memory cards stored as YAML frontmatter + Markdown body.
 */
export function parseMemoryCardMarkdown(
  raw: string,
  fallback?: { key?: string; category?: MemoryCardCategory },
): ParsedMemoryCardFrontmatter {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!fmMatch) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_FRONTMATTER",
      "Memory card is missing YAML frontmatter delimited by ---.",
    );
  }

  let meta: Record<string, unknown>;
  try {
    const parsed = parseYaml(fmMatch[1] ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Frontmatter must be a YAML mapping");
    }
    meta = parsed as Record<string, unknown>;
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_FRONTMATTER",
      `Invalid memory card YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawKey = typeof meta.key === "string" && meta.key.trim() ? meta.key.trim() : fallback?.key ?? "";
  const key = assertSafeMemoryKey(rawKey);
  const rawCategory =
    typeof meta.category === "string" && meta.category.trim()
      ? meta.category.trim()
      : fallback?.category ?? "";
  const category = assertSafeMemoryCategory(rawCategory);

  const summary =
    typeof meta.summary === "string" ? meta.summary.replace(/[\r\n]+/g, " ").trim() : "";
  if (!summary || summary.length > MEMORY_CARD_MAX_SUMMARY_CHARS) {
    throw new KnowledgeGuardError(
      "INVALID_MEMORY_SUMMARY",
      `Memory card "${key}" has missing or oversized summary (max ${MEMORY_CARD_MAX_SUMMARY_CHARS} chars).`,
    );
  }

  const normalizeDateField = (val: unknown): string | null => {
    if (typeof val === "string" && ISO_DAY_RE.test(val.trim())) {
      return parseIsoUtcDayMs(val.trim()) !== null ? val.trim() : null;
    }
    if (val instanceof Date && Number.isFinite(val.getTime())) {
      return formatIsoUtcDay(val);
    }
    return null;
  };

  const today = formatIsoUtcDay();
  const updatedAt = normalizeDateField(meta.updated_at ?? meta.updatedAt) ?? today;
  const verifiedAt = normalizeDateField(meta.verified_at ?? meta.verifiedAt) ?? updatedAt;

  let ttlDays: number | null = null;
  const rawTtl = meta.ttl_days ?? meta.ttlDays;
  if (rawTtl !== undefined && rawTtl !== null && rawTtl !== "") {
    const num = Number(rawTtl);
    if (Number.isInteger(num) && num >= 1 && num <= 3650) {
      ttlDays = num;
    }
  }

  const rawSourceSession = meta.source_session ?? meta.sourceSession;
  const sourceSession =
    typeof rawSourceSession === "string" && rawSourceSession.trim().length > 0
      ? rawSourceSession.trim()
      : null;

  const pinned = meta.pinned === true ? true : undefined;
  const triggers =
    meta.triggers !== undefined
      ? normalizeMemoryTriggers(meta.triggers, { strict: false })
      : undefined;

  const rawPathGlobs = meta.path_globs ?? meta.pathGlobs;
  const pathGlobs = Array.isArray(rawPathGlobs)
    ? normalizeMemoryPathGlobs(rawPathGlobs, { strict: false })
    : undefined;

  const rawStageTags = meta.stage_tags ?? meta.stageTags;
  const stageTags = Array.isArray(rawStageTags)
    ? normalizeMemoryStageTags(rawStageTags, { strict: false })
    : undefined;

  let confidence: number | undefined;
  if (meta.confidence !== undefined && meta.confidence !== null && meta.confidence !== "") {
    const num = Number(meta.confidence);
    if (Number.isFinite(num) && num >= 0 && num <= 1) {
      confidence = Math.round(num * 100) / 100;
    }
  }
  const entities = Array.isArray(meta.entities)
    ? normalizeMemoryEntities(meta.entities)
    : undefined;
  const evidence = Array.isArray(meta.evidence)
    ? normalizeMemoryEvidence(meta.evidence, { strict: false })
    : undefined;
  const supersedes = Array.isArray(meta.supersedes)
    ? normalizeMemorySupersedes(meta.supersedes, { strict: false })
    : undefined;

  const content = (fmMatch[2] ?? "").replace(/\r\n/g, "\n").trim();
  const byteSize = Buffer.byteLength(content, "utf-8");

  return {
    key,
    category,
    summary,
    updatedAt,
    verifiedAt,
    ttlDays,
    sourceSession,
    ...(pinned ? { pinned } : {}),
    ...(triggers ? { triggers } : {}),
    ...(pathGlobs ? { pathGlobs } : {}),
    ...(stageTags ? { stageTags } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(entities ? { entities } : {}),
    ...(evidence ? { evidence } : {}),
    ...(supersedes ? { supersedes } : {}),
    content,
    byteSize,
  };
}

function toSafeSlugFragment(raw: string, maxLen = 48): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  if (slug.length >= 2 && /^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
    return slug;
  }
  const hash = createHash("sha256").update(raw || "memory", "utf-8").digest("hex").slice(0, 8);
  return `mem-${hash}`;
}

/**
 * Pure helper generating a valid `skill` (YAML frontmatter `SKILL.md`) or `invariant`
 * (`- [inv-...] (verified_at: YYYY-MM-DD) ...`) draft markdown from a mature Memory Card.
 */
export function buildMemoryPromoteDraftContent(
  card: Pick<MemoryCardDetail, "scope" | "scopeId" | "scopeLabel" | "category" | "key" | "summary" | "content" | "verifiedAt">,
  targetKind: "skill" | "invariant",
  opts: { title?: string; today?: string } = {},
): { title: string; contentMd: string } {
  const today = opts.today ?? formatIsoUtcDay();
  const title =
    opts.title?.trim() ||
    (targetKind === "skill" ? toSafeSlugFragment(`${card.category}-${card.key}`) : `Invariant: ${card.key}`);

  assertNoSecrets(title);
  assertNoSecrets(card.summary);
  assertNoSecrets(card.content);

  if (targetKind === "skill") {
    const skillName = toSafeSlugFragment(opts.title?.trim() || `${card.category}-${card.key}`, 60);
    const desc = card.summary.replace(/[\r\n]+/g, " ").trim();
    const yamlHeader = stringifyYaml({ name: skillName, description: desc }, { lineWidth: 0 }).trimEnd();
    const contentMd = [
      "---",
      yamlHeader,
      "---",
      "",
      `# ${skillName}`,
      "",
      `> Promoted from L4 memory card \`${card.scope}${card.scopeId ? `:${card.scopeId}` : ""}/${card.category}/${card.key}\` (verified ${card.verifiedAt}).`,
      "",
      card.content.trim(),
      "",
    ].join("\n");
    parseAndValidateSkillMarkdown(contentMd);
    return { title: opts.title?.trim() || skillName, contentMd };
  }

  const invSlug = toSafeSlugFragment(card.key, 40);
  const invId = invSlug.startsWith("inv-") ? invSlug : `inv-${invSlug}`;
  const singleLineBody = card.content
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const combinedRule =
    singleLineBody && !singleLineBody.toLowerCase().startsWith(card.summary.toLowerCase())
      ? `${card.summary} — ${singleLineBody}`
      : card.summary;
  const compactRule = combinedRule.length > 320 ? `${combinedRule.slice(0, 317).trimEnd()}...` : combinedRule;
  const contentMd = `- [${invId}] (verified_at: ${today}) ${compactRule}\n`;
  parseAndValidateInvariants(contentMd);
  return { title, contentMd };
}

/**
 * Bounded State Memory Store operating strictly inside the managed Knowledge Git repository:
 * - `global`:  `global/memory/<category>/<key>.md`
 * - `project`: `projects/<projectSlug>/memory/<category>/<key>.md`
 * - `bot`:     `bots/<botSlug>/memory/<category>/<key>.md`
 *
 * Strictly Upsert-only + Delete-only (ZERO `append` primitive). Enforces per-scope and per-scope
 * pitfall quotas, 2048-byte body limit, secret scanning, symlink containment, and isolated Git commits.
 */
export class MemoryStore {
  public readonly rootDir: string;
  public readonly quotas: MemoryQuotasConfig;

  constructor(rootDir: string, opts: MemoryStoreOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.quotas = MemoryQuotasConfigSchema.parse({
      ...DEFAULT_MEMORY_QUOTAS,
      ...(opts.quotas ?? {}),
    });
  }

  private runKnowledgeGit(args: string[], extraEnv?: Record<string, string>) {
    return runGit(
      this.rootDir,
      ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "core.quotepath=false", ...args],
      extraEnv ? { ...GIT_INTERNAL_ENV, ...extraEnv } : GIT_INTERNAL_ENV,
    );
  }

  private hasManagedGitDir(): boolean {
    try {
      const gitStat = safeLstat(join(this.rootDir, ".git"));
      return gitStat !== null && !gitStat.isSymbolicLink();
    } catch {
      return false;
    }
  }

  private async ensureGitRepo(): Promise<void> {
    mkdirSync(this.rootDir, { recursive: true });
    if (!this.hasManagedGitDir()) {
      try {
        await this.runKnowledgeGit(["init", "-b", "main"]);
      } catch {
        await this.runKnowledgeGit(["init"]);
      }
    }
  }

  /**
   * Strict path-containment and symlink-escape guard mirroring KnowledgeRegistry.
   */
  public assertRealPathContained(absPath: string, rawPath: string): void {
    let rootStat: Stats | null;
    try {
      rootStat = safeLstat(this.rootDir);
    } catch {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Memory path "${rawPath}" resolves against an unreadable repository root.`,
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
        `Memory path "${rawPath}" resolves against a broken repository root symlink.`,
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
        `Memory path "${rawPath}" escapes repository root.`,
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
        `Memory path "${rawPath}" escapes repository root.`,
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
          `Memory path "${rawPath}" contains an unreadable path segment.`,
        );
      }
      if (st === null) {
        break;
      }
      if (st.isSymbolicLink()) {
        throw new KnowledgeGuardError(
          "INVALID_KNOWLEDGE_PATH",
          `Memory path "${rawPath}" contains a symlink and escapes repository root containment.`,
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
        `Memory path "${rawPath}" resolves to an unreadable or broken symlink.`,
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
        `Memory path "${rawPath}" escapes repository root via symlink.`,
      );
    }
  }

  public resolveCardPath(loc: MemoryCardLocation): {
    scope: MemoryCardScope;
    scopeSlug: string | null;
    category: MemoryCardCategory;
    key: string;
    relativePath: string;
    absPath: string;
  } {
    const scope = assertSafeMemoryScope(loc.scope);
    const category = assertSafeMemoryCategory(loc.category);
    const key = assertSafeMemoryKey(loc.key);

    let scopeSlug: string | null = null;
    let relativePath: string;
    if (scope === "global") {
      relativePath = `global/memory/${category}/${key}.md`;
    } else if (scope === "project") {
      if (!loc.scopeSlug?.trim()) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "Project memory cards require a non-empty project slug.",
        );
      }
      scopeSlug = assertSafeMemoryScopeSlug(loc.scopeSlug, "project");
      relativePath = `projects/${scopeSlug}/memory/${category}/${key}.md`;
    } else if (scope === "pack") {
      if (!loc.scopeSlug?.trim()) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "Pack memory cards require a non-empty pack slug.",
        );
      }
      scopeSlug = assertSafeMemoryScopeSlug(loc.scopeSlug, "pack");
      relativePath = `packs/${scopeSlug}/memory/${category}/${key}.md`;
    } else {
      if (!loc.scopeSlug?.trim()) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "Bot memory cards require a non-empty bot slug.",
        );
      }
      scopeSlug = assertSafeMemoryScopeSlug(loc.scopeSlug, "bot");
      relativePath = `bots/${scopeSlug}/memory/${category}/${key}.md`;
    }

    const absPath = resolve(this.rootDir, relativePath);
    this.assertRealPathContained(absPath, relativePath);
    return { scope, scopeSlug, category, key, relativePath, absPath };
  }

  private scanScopeDir(
    scope: MemoryCardScope,
    scopeSlug: string | null,
    memoryRootAbs: string,
    memoryRootRel: string,
    opts: { category?: MemoryCardCategory; includeExpired?: boolean; now?: Date; staleDays?: number },
  ): MemoryCardDetail[] {
    try {
      this.assertRealPathContained(memoryRootAbs, memoryRootRel);
    } catch {
      return [];
    }
    const rootStat = safeLstat(memoryRootAbs);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return [];
    }

    const categories: readonly MemoryCardCategory[] = opts.category
      ? [opts.category]
      : MEMORY_CARD_CATEGORIES;
    const out: MemoryCardDetail[] = [];

    for (const cat of categories) {
      const catAbs = join(memoryRootAbs, cat);
      const catRel = `${memoryRootRel}/${cat}`;
      try {
        this.assertRealPathContained(catAbs, catRel);
      } catch {
        continue;
      }
      const catStat = safeLstat(catAbs);
      if (!catStat || catStat.isSymbolicLink() || !catStat.isDirectory()) {
        continue;
      }

      const files = readdirSync(catAbs, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const ent of files) {
        if (ent.name.startsWith(".") || !ent.name.endsWith(".md")) continue;
        const fileKey = ent.name.slice(0, -3);
        if (!MemoryCardKeyRegex.test(fileKey)) continue;

        const fileAbs = join(catAbs, ent.name);
        const fileRel = `${catRel}/${ent.name}`;
        let fileStat: Stats | null;
        try {
          this.assertRealPathContained(fileAbs, fileRel);
          fileStat = safeLstat(fileAbs);
        } catch {
          continue;
        }
        if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;

        try {
          const raw = readFileSync(fileAbs, "utf-8");
          const parsed = parseMemoryCardMarkdown(raw, { key: fileKey, category: cat });
          const status = computeMemoryCardStatus({
            updatedAt: parsed.updatedAt,
            verifiedAt: parsed.verifiedAt,
            ttlDays: parsed.ttlDays,
            now: opts.now,
            staleDays: opts.staleDays,
          });
          if (!opts.includeExpired && status.isExpired) {
            continue;
          }
          out.push({
            scope,
            scopeId: scopeSlug,
            scopeLabel: scopeSlug ?? "global",
            category: cat,
            key: fileKey,
            relativePath: fileRel,
            summary: parsed.summary,
            updatedAt: parsed.updatedAt,
            verifiedAt: parsed.verifiedAt,
            ttlDays: parsed.ttlDays,
            expiresAt: status.expiresAt,
            isExpired: status.isExpired,
            isStale: status.isStale,
            sourceSession: parsed.sourceSession,
            byteSize: parsed.byteSize,
            hitCount: 0,
            lastHitAt: null,
            ...(parsed.pinned ? { pinned: parsed.pinned } : {}),
            ...(parsed.triggers ? { triggers: parsed.triggers } : {}),
            ...(parsed.pathGlobs ? { pathGlobs: parsed.pathGlobs } : {}),
            ...(parsed.stageTags ? { stageTags: parsed.stageTags } : {}),
            ...(parsed.confidence !== undefined ? { confidence: parsed.confidence } : {}),
            ...(parsed.entities ? { entities: parsed.entities } : {}),
            ...(parsed.evidence ? { evidence: parsed.evidence } : {}),
            ...(parsed.supersedes ? { supersedes: parsed.supersedes } : {}),
            content: parsed.content,
          });
        } catch {
          // Skip malformed card files on scan; explicit reads surface errors cleanly
          continue;
        }
      }
    }

    return out;
  }

  private listScopeSubdirs(containerRel: "projects" | "packs" | "bots"): string[] {
    const abs = join(this.rootDir, containerRel);
    try {
      this.assertRealPathContained(abs, containerRel);
    } catch {
      return [];
    }
    const st = safeLstat(abs);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];

    const slugs: string[] = [];
    for (const ent of readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (ent.name.startsWith(".") || !SAFE_SCOPE_SLUG_RE.test(ent.name)) continue;
      const childAbs = join(abs, ent.name);
      const childRel = `${containerRel}/${ent.name}`;
      try {
        this.assertRealPathContained(childAbs, childRel);
        const childStat = safeLstat(childAbs);
        if (childStat && !childStat.isSymbolicLink() && childStat.isDirectory()) {
          slugs.push(ent.name);
        }
      } catch {
        continue;
      }
    }
    return slugs;
  }

  public listCards(filter: MemoryCardListFilter = {}): MemoryCardDetail[] {
    const scope = filter.scope ?? "all";
    const includeExpired = filter.includeExpired ?? false;
    const scanOpts = {
      category: filter.category,
      includeExpired,
      now: filter.now,
      staleDays: filter.staleDays,
    };

    const cards: MemoryCardDetail[] = [];

    if (scope === "all" || scope === "global") {
      cards.push(
        ...this.scanScopeDir(
          "global",
          null,
          join(this.rootDir, "global", "memory"),
          "global/memory",
          scanOpts,
        ),
      );
    }

    if (scope === "all" || scope === "project") {
      const projectSlugs = filter.projectSlug?.trim()
        ? [assertSafeMemoryScopeSlug(filter.projectSlug, "project")]
        : this.listScopeSubdirs("projects");
      for (const slug of projectSlugs) {
        cards.push(
          ...this.scanScopeDir(
            "project",
            slug,
            join(this.rootDir, "projects", slug, "memory"),
            `projects/${slug}/memory`,
            scanOpts,
          ),
        );
      }
    }

    if (scope === "all" || scope === "pack") {
      let packSlugs: string[];
      if (filter.packSlug?.trim()) {
        packSlugs = [assertSafeMemoryScopeSlug(filter.packSlug, "pack")];
      } else if (Array.isArray(filter.packSlugs)) {
        packSlugs = [
          ...new Set(
            filter.packSlugs
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => assertSafeMemoryScopeSlug(s, "pack")),
          ),
        ];
      } else {
        packSlugs = this.listScopeSubdirs("packs");
      }
      for (const slug of packSlugs) {
        cards.push(
          ...this.scanScopeDir(
            "pack",
            slug,
            join(this.rootDir, "packs", slug, "memory"),
            `packs/${slug}/memory`,
            scanOpts,
          ),
        );
      }
    }

    if (scope === "all" || scope === "bot") {
      const botSlugs = filter.botSlug?.trim()
        ? [assertSafeMemoryScopeSlug(filter.botSlug, "bot")]
        : this.listScopeSubdirs("bots");
      for (const slug of botSlugs) {
        cards.push(
          ...this.scanScopeDir(
            "bot",
            slug,
            join(this.rootDir, "bots", slug, "memory"),
            `bots/${slug}/memory`,
            scanOpts,
          ),
        );
      }
    }

    return cards;
  }

  public readCard(
    loc: MemoryCardLocation,
    opts?: { now?: Date; staleDays?: number },
  ): MemoryCardDetail | null {
    const resolved = this.resolveCardPath(loc);
    const st = safeLstat(resolved.absPath);
    if (!st) return null;
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Memory card path "${resolved.relativePath}" is not a regular file.`,
      );
    }
    const raw = readFileSync(resolved.absPath, "utf-8");
    const parsed = parseMemoryCardMarkdown(raw, {
      key: resolved.key,
      category: resolved.category,
    });
    const status = computeMemoryCardStatus({
      updatedAt: parsed.updatedAt,
      verifiedAt: parsed.verifiedAt,
      ttlDays: parsed.ttlDays,
      now: opts?.now,
      staleDays: opts?.staleDays,
    });
    return {
      scope: resolved.scope,
      scopeId: resolved.scopeSlug,
      scopeLabel: resolved.scopeSlug ?? "global",
      category: resolved.category,
      key: resolved.key,
      relativePath: resolved.relativePath,
      summary: parsed.summary,
      updatedAt: parsed.updatedAt,
      verifiedAt: parsed.verifiedAt,
      ttlDays: parsed.ttlDays,
      expiresAt: status.expiresAt,
      isExpired: status.isExpired,
      isStale: status.isStale,
      sourceSession: parsed.sourceSession,
      byteSize: parsed.byteSize,
      hitCount: 0,
      lastHitAt: null,
      ...(parsed.pinned ? { pinned: parsed.pinned } : {}),
      ...(parsed.triggers ? { triggers: parsed.triggers } : {}),
      ...(parsed.pathGlobs ? { pathGlobs: parsed.pathGlobs } : {}),
      ...(parsed.stageTags ? { stageTags: parsed.stageTags } : {}),
      ...(parsed.confidence !== undefined ? { confidence: parsed.confidence } : {}),
      ...(parsed.entities ? { entities: parsed.entities } : {}),
      ...(parsed.evidence ? { evidence: parsed.evidence } : {}),
      ...(parsed.supersedes ? { supersedes: parsed.supersedes } : {}),
      content: parsed.content,
    };
  }

  public selectRelevantMemoryCards(
    params: SelectRelevantMemoryCardsParams,
  ): SelectedRelevantMemoryCardsResult {
    return selectRelevantMemoryCards({
      ...params,
      store: this,
    });
  }

  public getScopeQuotaUsage(scope: MemoryCardScope, scopeSlug?: string | null): {
    used: number;
    limit: number;
    pitfallUsed: number;
    pitfallLimit: number;
  } {
    const cards = this.listCards({
      scope,
      ...(scope === "project" ? { projectSlug: scopeSlug } : {}),
      ...(scope === "pack" ? { packSlug: scopeSlug } : {}),
      ...(scope === "bot" ? { botSlug: scopeSlug } : {}),
      includeExpired: true,
    });
    const limit =
      scope === "global"
        ? this.quotas.global
        : scope === "project"
          ? this.quotas.project
          : scope === "pack"
            ? this.quotas.pack
            : this.quotas.bot;
    const pitfallUsed = cards.filter((c) => c.category === "pitfall").length;
    return {
      used: cards.length,
      limit,
      pitfallUsed,
      pitfallLimit: this.quotas.pitfallPerScope,
    };
  }

  public getQuotas(): MemoryQuotasSnapshot {
    const global = this.getScopeQuotaUsage("global");
    const projects: MemoryQuotasSnapshot["projects"] = {};
    for (const slug of this.listScopeSubdirs("projects")) {
      const usage = this.getScopeQuotaUsage("project", slug);
      if (usage.used > 0) {
        projects[slug] = { label: slug, ...usage };
      }
    }
    const packs: MemoryQuotasSnapshot["packs"] = {};
    for (const slug of this.listScopeSubdirs("packs")) {
      const usage = this.getScopeQuotaUsage("pack", slug);
      if (usage.used > 0) {
        packs[slug] = { label: slug, ...usage };
      }
    }
    const bots: MemoryQuotasSnapshot["bots"] = {};
    for (const slug of this.listScopeSubdirs("bots")) {
      const usage = this.getScopeQuotaUsage("bot", slug);
      if (usage.used > 0) {
        bots[slug] = { label: slug, ...usage };
      }
    }
    return { global, projects, packs, bots };
  }

  /**
   * Upsert-only write primitive (creates or replaces by key — NEVER appends).
   * Enforces hard quotas, 2048B body cap, secret scanning, symlink containment, and isolated Git commit.
   */
  public async upsertCard(params: MemoryCardUpsertParams): Promise<MemoryUpsertResult> {
    return withGitRepoLock(this.rootDir, () => this.upsertCardUnlocked(params));
  }

  private async upsertCardUnlocked(params: MemoryCardUpsertParams): Promise<MemoryUpsertResult> {
    const resolved = this.resolveCardPath(params);
    const today = formatIsoUtcDay(params.now ?? new Date());
    const updatedAt = params.updatedAt ?? today;
    const verifiedAt = params.verifiedAt ?? today;

    const {
      markdown,
      byteSize,
      normalizedContent,
      normalizedSummary,
      normalizedPinned,
      normalizedTriggers,
      normalizedPathGlobs,
      normalizedStageTags,
      normalizedConfidence,
      normalizedEntities,
      normalizedEvidence,
      normalizedSupersedes,
    } = serializeMemoryCardMarkdown({
      key: resolved.key,
      category: resolved.category,
      summary: params.summary,
      updatedAt,
      verifiedAt,
      ttlDays: params.ttlDays ?? null,
      sourceSession: params.sourceSession ?? null,
      pinned: params.pinned,
      triggers: params.triggers,
      pathGlobs: params.pathGlobs,
      stageTags: params.stageTags,
      confidence: params.confidence,
      entities: params.entities,
      evidence: params.evidence,
      supersedes: params.supersedes,
      content: params.content,
    });

    const existingStat = safeLstat(resolved.absPath);
    if (existingStat && existingStat.isSymbolicLink()) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Memory card path "${resolved.relativePath}" is a symlink and cannot be written.`,
      );
    }
    const isUpdateInPlace = Boolean(existingStat?.isFile());

    // Enforce hard anti-entropy quotas on creation of a new card
    if (!isUpdateInPlace) {
      const usage = this.getScopeQuotaUsage(resolved.scope, resolved.scopeSlug);
      if (usage.used >= usage.limit) {
        throw new KnowledgeGuardError(
          "MEMORY_QUOTA_EXCEEDED",
          `Memory quota exceeded for ${resolved.scope}${resolved.scopeSlug ? `:${resolved.scopeSlug}` : ""} (${usage.used}/${usage.limit}). Merge or delete obsolete cards before adding new ones.`,
        );
      }
      if (resolved.category === "pitfall" && usage.pitfallUsed >= usage.pitfallLimit) {
        throw new KnowledgeGuardError(
          "MEMORY_QUOTA_EXCEEDED",
          `Pitfall memory quota exceeded for ${resolved.scope}${resolved.scopeSlug ? `:${resolved.scopeSlug}` : ""} (${usage.pitfallUsed}/${usage.pitfallLimit}). Promote or delete resolved pitfalls before adding new ones.`,
        );
      }
    }

    await this.ensureGitRepo();

    const previousContent = isUpdateInPlace ? readFileSync(resolved.absPath, "utf-8") : null;
    const changed = previousContent !== markdown;

    if (changed) {
      mkdirSync(dirname(resolved.absPath), { recursive: true });
      // Re-verify containment after directory creation
      this.assertRealPathContained(resolved.absPath, resolved.relativePath);
      writeFileSync(resolved.absPath, markdown, "utf-8");
    }

    const scopeTag = resolved.scopeSlug ? `${resolved.scope}:${resolved.scopeSlug}` : resolved.scope;
    const commitMsg =
      params.commitMessage?.trim() ||
      `memory(upsert): ${scopeTag} ${resolved.category}/${resolved.key}`;
    const commitOid = await this.commitRelativePath(resolved.relativePath, commitMsg);

    const status = computeMemoryCardStatus({
      updatedAt,
      verifiedAt,
      ttlDays: params.ttlDays ?? null,
      now: params.now,
    });

    const card: MemoryCardDetail = {
      scope: resolved.scope,
      scopeId: resolved.scopeSlug,
      scopeLabel: resolved.scopeSlug ?? "global",
      category: resolved.category,
      key: resolved.key,
      relativePath: resolved.relativePath,
      summary: normalizedSummary,
      updatedAt,
      verifiedAt,
      ttlDays: params.ttlDays ?? null,
      expiresAt: status.expiresAt,
      isExpired: status.isExpired,
      isStale: status.isStale,
      sourceSession: params.sourceSession?.trim() || null,
      byteSize,
      hitCount: 0,
      lastHitAt: null,
      ...(normalizedPinned ? { pinned: normalizedPinned } : {}),
      ...(normalizedTriggers ? { triggers: normalizedTriggers } : {}),
      ...(normalizedPathGlobs ? { pathGlobs: normalizedPathGlobs } : {}),
      ...(normalizedStageTags ? { stageTags: normalizedStageTags } : {}),
      ...(normalizedConfidence !== undefined ? { confidence: normalizedConfidence } : {}),
      ...(normalizedEntities ? { entities: normalizedEntities } : {}),
      ...(normalizedEvidence ? { evidence: normalizedEvidence } : {}),
      ...(normalizedSupersedes ? { supersedes: normalizedSupersedes } : {}),
      content: normalizedContent,
    };

    return { card, commitOid, changed };
  }

  /**
   * Zero-churn corroboration primitive: appends deduplicated `evidence` (max 10, newest kept),
   * increments `confidence = min(1, +(cur + 0.05).toFixed(2))`, updates `verified_at`,
   * keeps body untouched, and commits ONLY if frontmatter actually changed.
   */
  public async corroborateCard(params: MemoryCardCorroborateParams): Promise<MemoryCorroborateResult> {
    return withGitRepoLock(this.rootDir, () => this.corroborateCardUnlocked(params));
  }

  private async corroborateCardUnlocked(
    params: MemoryCardCorroborateParams,
  ): Promise<MemoryCorroborateResult> {
    const resolved = this.resolveCardPath(params);
    const existing = this.readCard(params, { now: params.now });
    if (!existing) {
      throw new KnowledgeGuardError(
        "MEMORY_CARD_NOT_FOUND",
        `Memory card not found: ${resolved.relativePath}`,
      );
    }

    const sessionId = params.sessionId.trim();
    if (!sessionId) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_FRONTMATTER",
        "corroborateCard requires a non-empty sessionId.",
      );
    }

    const date = params.date?.trim() || formatIsoUtcDay(params.now ?? new Date());
    const prevConfidence = existing.confidence ?? MEMORY_CARD_DEFAULT_CONFIDENCE;
    const prevEvidence = existing.evidence ?? [];
    const newEntry: MemoryCardEvidenceEntry = {
      session: sessionId.slice(0, 128),
      date,
      ...(params.turnIndex !== undefined && Number.isInteger(params.turnIndex) && params.turnIndex >= 0
        ? { turn: params.turnIndex }
        : {}),
    };

    const alreadyRecorded = prevEvidence.some(
      (e) => e.session === newEntry.session && e.date === newEntry.date && e.turn === newEntry.turn,
    );
    const mergedEvidence = alreadyRecorded
      ? prevEvidence
      : [...prevEvidence, newEntry].slice(-MEMORY_CARD_MAX_EVIDENCE);

    const nextConfidence = alreadyRecorded
      ? prevConfidence
      : Math.min(1, Number((prevConfidence + 0.05).toFixed(2)));
    const nextVerifiedAt = date > existing.verifiedAt ? date : existing.verifiedAt;

    const { markdown, byteSize, normalizedContent, normalizedSummary } = serializeMemoryCardMarkdown({
      key: existing.key,
      category: existing.category,
      summary: existing.summary,
      updatedAt: existing.updatedAt,
      verifiedAt: nextVerifiedAt,
      ttlDays: existing.ttlDays,
      sourceSession: existing.sourceSession,
      pinned: existing.pinned,
      triggers: existing.triggers,
      pathGlobs: existing.pathGlobs,
      stageTags: existing.stageTags,
      confidence: nextConfidence,
      entities: existing.entities,
      evidence: mergedEvidence,
      supersedes: existing.supersedes,
      content: existing.content,
    });

    await this.ensureGitRepo();
    const previousRaw = readFileSync(resolved.absPath, "utf-8");
    const changed = previousRaw !== markdown;
    if (changed) {
      this.assertRealPathContained(resolved.absPath, resolved.relativePath);
      writeFileSync(resolved.absPath, markdown, "utf-8");
    }

    const scopeTag = resolved.scopeSlug ? `${resolved.scope}:${resolved.scopeSlug}` : resolved.scope;
    const commitMsg = `memory(corroborate): ${scopeTag} ${resolved.category}/${resolved.key} [${sessionId}]`;
    const commitOid = await this.commitRelativePath(resolved.relativePath, commitMsg);

    const status = computeMemoryCardStatus({
      updatedAt: existing.updatedAt,
      verifiedAt: nextVerifiedAt,
      ttlDays: existing.ttlDays,
      now: params.now,
    });

    const card: MemoryCardDetail = {
      ...existing,
      summary: normalizedSummary,
      verifiedAt: nextVerifiedAt,
      expiresAt: status.expiresAt,
      isExpired: status.isExpired,
      isStale: status.isStale,
      byteSize,
      confidence: nextConfidence,
      evidence: mergedEvidence,
      content: normalizedContent,
    };

    return {
      card,
      commitOid,
      changed,
      previousConfidence: prevConfidence,
      confidence: nextConfidence,
    };
  }

  public async deleteCard(params: MemoryCardDeleteParams): Promise<MemoryDeleteResult> {
    return withGitRepoLock(this.rootDir, () => this.deleteCardUnlocked(params));
  }

  private async deleteCardUnlocked(params: MemoryCardDeleteParams): Promise<MemoryDeleteResult> {
    const resolved = this.resolveCardPath(params);
    const st = safeLstat(resolved.absPath);
    if (!st) {
      throw new KnowledgeGuardError(
        "MEMORY_CARD_NOT_FOUND",
        `Memory card not found: ${resolved.relativePath}`,
      );
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new KnowledgeGuardError(
        "INVALID_KNOWLEDGE_PATH",
        `Memory card path "${resolved.relativePath}" is not a regular file.`,
      );
    }

    await this.ensureGitRepo();
    rmSync(resolved.absPath, { force: true });

    const scopeTag = resolved.scopeSlug ? `${resolved.scope}:${resolved.scopeSlug}` : resolved.scope;
    const reasonSuffix = params.reason?.trim() ? ` (${redactSecrets(params.reason.trim()).slice(0, 120)})` : "";
    const commitMsg = `memory(delete): ${scopeTag} ${resolved.category}/${resolved.key}${reasonSuffix}`;
    const commitOid = await this.commitRelativePath(resolved.relativePath, commitMsg);

    return {
      ok: true,
      commitOid,
      relativePath: resolved.relativePath,
    };
  }

  private async commitRelativePath(relativePath: string, message: string): Promise<string> {
    await this.runKnowledgeGit(["add", "-A", "--", relativePath]);

    const status = (await this.runKnowledgeGit(["status", "--porcelain", "--", relativePath])).stdout.trim();
    if (status) {
      await this.runKnowledgeGit(["commit", "-m", message, "--", relativePath]);
    }

    const revRes = await this.runKnowledgeGit(["rev-parse", "HEAD"]);
    if (!revRes.stdout.trim()) {
      throw new Error(`git rev-parse HEAD returned empty output: ${revRes.stderr}`);
    }
    return revRes.stdout.trim();
  }

  /**
   * Compiles the compact `## L4 · Active Memory Index (Read on Demand)` section for Turn 1.
   * Anti-starvation selection priority:
   * 1. `pinned === true` cards first (never evicted by churn)
   * 2. `category === "preference"` cards (reserved up to 40% of L4 budget so preference/routing cards are never alphabetically starved)
   * 3. Remaining cards ordered by `scopeRank(bot > project > pack > global) -> updatedAt DESC -> hitCount DESC -> category -> key`.
   * Enforces strict `maxBytes` (default 3072 UTF-8 bytes) and returns empty section when 0 cards exist.
   */
  public compileL4IndexSection(
    target?: {
      botSlug?: string | null;
      projectSlug?: string | null;
      packSlugs?: readonly string[] | null;
    },
    opts?: { maxBytes?: number; now?: Date; hitCounts?: ReadonlyMap<string, number> },
  ): CompiledL4MemoryIndex {
    const maxBytes = Math.max(256, opts?.maxBytes ?? MEMORY_L4_INDEX_MAX_BYTES);
    const cards: MemoryCardDetail[] = [];

    if (target?.botSlug?.trim()) {
      cards.push(
        ...this.listCards({
          scope: "bot",
          botSlug: target.botSlug,
          includeExpired: false,
          now: opts?.now,
        }),
      );
    }
    if (target?.projectSlug?.trim()) {
      cards.push(
        ...this.listCards({
          scope: "project",
          projectSlug: target.projectSlug,
          includeExpired: false,
          now: opts?.now,
        }),
      );
    }
    if (target?.packSlugs && target.packSlugs.length > 0) {
      const cleanPacks = [
        ...new Set(
          target.packSlugs
            .map((p) => p.trim())
            .filter((p) => p.length > 0 && SAFE_SCOPE_SLUG_RE.test(p)),
        ),
      ];
      if (cleanPacks.length > 0) {
        cards.push(
          ...this.listCards({
            scope: "pack",
            packSlugs: cleanPacks,
            includeExpired: false,
            now: opts?.now,
          }),
        );
      }
    }
    cards.push(
      ...this.listCards({
        scope: "global",
        includeExpired: false,
        now: opts?.now,
      }),
    );

    if (cards.length === 0) {
      return { section: "", cards: [], omittedCount: 0, byteSize: 0 };
    }

    const scopeRank: Record<MemoryCardScope, number> = {
      bot: 0,
      project: 1,
      pack: 2,
      global: 3,
    };
    const getHitCount = (c: MemoryCardDetail): number => {
      if (opts?.hitCounts) {
        const statKey = `${c.scope}:${c.scope === "global" ? "" : (c.scopeId ?? "")}:${c.category}:${c.key}`;
        const fromMap = opts.hitCounts.get(statKey);
        if (typeof fromMap === "number" && Number.isFinite(fromMap)) {
          return fromMap;
        }
      }
      return c.hitCount ?? 0;
    };

    const compareGeneral = (a: MemoryCardDetail, b: MemoryCardDetail): number => {
      const sr = scopeRank[a.scope] - scopeRank[b.scope];
      if (sr !== 0) return sr;
      const dt = b.updatedAt.localeCompare(a.updatedAt);
      if (dt !== 0) return dt;
      const hits = getHitCount(b) - getHitCount(a);
      if (hits !== 0) return hits;
      const cat = a.category.localeCompare(b.category);
      if (cat !== 0) return cat;
      const scId = (a.scopeId ?? "").localeCompare(b.scopeId ?? "");
      if (scId !== 0) return scId;
      return a.key.localeCompare(b.key);
    };

    const compareDisplay = (a: MemoryCardDetail, b: MemoryCardDetail): number => {
      const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      return compareGeneral(a, b);
    };

    const renderLine = (c: MemoryCardDetail): string => {
      const refPrefix =
        c.scope === "pack" && c.scopeId ? `pack:${c.scopeId}` : c.scope;
      const pinSuffix = c.pinned ? " [pinned]" : "";
      return `- [${refPrefix}:${c.category}/${c.key}] ${c.summary} (updated: ${c.updatedAt})${pinSuffix}`;
    };

    const stripContent = (c: MemoryCardDetail): MemoryCardRecord => {
      const { content: _content, ...rec } = c;
      return rec;
    };

    const header = "## L4 · Active Memory Index (Read on Demand)";
    const allSorted = [...cards].sort(compareDisplay);
    const fullSection = `${header}\n${allSorted.map(renderLine).join("\n")}`;
    const fullBytes = Buffer.byteLength(fullSection, "utf-8");

    if (fullBytes <= maxBytes) {
      return {
        section: fullSection,
        cards: allSorted.map(stripContent),
        omittedCount: 0,
        byteSize: fullBytes,
      };
    }

    const makeFooter = (omitted: number) =>
      `- _(${omitted} more memory ${omitted === 1 ? "card" : "cards"} omitted to stay within ${maxBytes}-byte L4 budget; call nous_memory_read or nous_knowledge_search)_`;

    const headerBytes = Buffer.byteLength(header, "utf-8");
    const maxFooterBytes = Buffer.byteLength(`\n${makeFooter(cards.length)}`, "utf-8");
    const bodyBudget = Math.max(0, maxBytes - headerBytes - maxFooterBytes);
    const prefReserveBytes = Math.floor(bodyBudget * 0.4);

    const pinnedCards = cards.filter((c) => c.pinned === true).sort(compareGeneral);
    const prefCards = cards
      .filter((c) => c.pinned !== true && c.category === "preference")
      .sort(compareGeneral);
    const otherCards = cards
      .filter((c) => c.pinned !== true && c.category !== "preference")
      .sort(compareGeneral);

    const selected: MemoryCardDetail[] = [];
    const selectedSet = new Set<MemoryCardDetail>();
    let usedBodyBytes = 0;

    // 1. Guaranteed priority for pinned cards
    for (const c of pinnedCards) {
      const lineBytes = Buffer.byteLength(`\n${renderLine(c)}`, "utf-8");
      if (usedBodyBytes + lineBytes <= bodyBudget) {
        selected.push(c);
        selectedSet.add(c);
        usedBodyBytes += lineBytes;
      }
    }

    // 2. Reserve up to 40% of L4 budget for preference cards so env/pitfall churn cannot starve them
    let usedPrefBytes = 0;
    const overflowPrefCards: MemoryCardDetail[] = [];
    for (const c of prefCards) {
      const lineBytes = Buffer.byteLength(`\n${renderLine(c)}`, "utf-8");
      if (
        usedPrefBytes + lineBytes <= prefReserveBytes &&
        usedBodyBytes + lineBytes <= bodyBudget
      ) {
        selected.push(c);
        selectedSet.add(c);
        usedPrefBytes += lineBytes;
        usedBodyBytes += lineBytes;
      } else {
        overflowPrefCards.push(c);
      }
    }

    // 3. Fill remaining budget with general cards (+ overflow preference cards) in canonical priority order
    const remainingPool = [...otherCards, ...overflowPrefCards].sort(compareGeneral);
    for (const c of remainingPool) {
      if (selectedSet.has(c)) continue;
      const lineBytes = Buffer.byteLength(`\n${renderLine(c)}`, "utf-8");
      const remainingOmitted = cards.length - (selected.length + 1);
      const exactFooterBytes =
        remainingOmitted > 0 ? Buffer.byteLength(`\n${makeFooter(remainingOmitted)}`, "utf-8") : 0;
      if (headerBytes + usedBodyBytes + lineBytes + exactFooterBytes <= maxBytes) {
        selected.push(c);
        selectedSet.add(c);
        usedBodyBytes += lineBytes;
      }
    }

    selected.sort(compareDisplay);
    const keptLines = selected.map(renderLine);
    const omittedCount = cards.length - selected.length;
    if (omittedCount > 0) {
      keptLines.push(makeFooter(omittedCount));
    }

    const section = `${header}\n${keptLines.join("\n")}`;
    return {
      section,
      cards: selected.map(stripContent),
      omittedCount,
      byteSize: Buffer.byteLength(section, "utf-8"),
    };
  }

  /**
   * Diagnoses memory health: expired cards, stale cards (> staleDays unverified),
   * and scopes approaching or at quota (>= 80% utilization).
   */
  public diagnose(opts?: {
    now?: Date;
    staleDays?: number;
    quotaWarningRatio?: number;
  }): KnowledgeMemoryDiagnostics {
    const staleDays = Math.max(1, Math.floor(opts?.staleDays ?? MEMORY_CARD_DEFAULT_STALE_DAYS));
    const warnRatio = opts?.quotaWarningRatio ?? 0.8;
    const allCards = this.listCards({
      scope: "all",
      includeExpired: true,
      now: opts?.now,
      staleDays,
    });

    const expiredCards: KnowledgeMemoryDiagnostics["expiredCards"] = [];
    const staleCards: KnowledgeMemoryDiagnostics["staleCards"] = [];

    for (const card of allCards) {
      if (card.isExpired && card.expiresAt) {
        expiredCards.push({
          scope: card.scope,
          scopeId: card.scopeId,
          category: card.category,
          key: card.key,
          expiresAt: card.expiresAt,
        });
      }
      const status = computeMemoryCardStatus({
        updatedAt: card.updatedAt,
        verifiedAt: card.verifiedAt,
        ttlDays: card.ttlDays,
        now: opts?.now,
        staleDays,
      });
      if (status.isStale) {
        staleCards.push({
          scope: card.scope,
          scopeId: card.scopeId,
          category: card.category,
          key: card.key,
          verifiedAt: card.verifiedAt,
          ageDays: status.ageDays,
          hitCount: 0,
        });
      }
    }

    const quotas = this.getQuotas();
    const quotaWarnings: KnowledgeMemoryDiagnostics["quotaWarnings"] = [];
    const maybeWarn = (
      scope: MemoryCardScope,
      scopeId: string | null,
      used: number,
      limit: number,
    ) => {
      if (limit > 0 && used / limit >= warnRatio) {
        quotaWarnings.push({ scope, scopeId, used, limit });
      }
    };
    maybeWarn("global", null, quotas.global.used, quotas.global.limit);
    for (const [slug, usage] of Object.entries(quotas.projects)) {
      maybeWarn("project", slug, usage.used, usage.limit);
    }
    for (const [slug, usage] of Object.entries(quotas.packs)) {
      maybeWarn("pack", slug, usage.used, usage.limit);
    }
    for (const [slug, usage] of Object.entries(quotas.bots)) {
      maybeWarn("bot", slug, usage.used, usage.limit);
    }

    return {
      totalCards: allCards.length,
      expiredCards,
      staleCards,
      quotaWarnings,
    };
  }
}
