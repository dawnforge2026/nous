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
  MEMORY_CARD_CATEGORIES,
  MEMORY_CARD_DEFAULT_STALE_DAYS,
  MEMORY_CARD_MAX_BODY_BYTES,
  MEMORY_CARD_MAX_SUMMARY_CHARS,
  MEMORY_CARD_SCOPES,
  MEMORY_L4_INDEX_MAX_BYTES,
  MemoryCardCategorySchema,
  MemoryCardKeyRegex,
  MemoryCardScopeSchema,
  MemoryQuotasConfigSchema,
  type KnowledgeMemoryDiagnostics,
  type MemoryCardCategory,
  type MemoryCardDetail,
  type MemoryCardRecord,
  type MemoryCardScope,
  type MemoryQuotasConfig,
  type MemoryQuotasSnapshot,
} from "@nous/protocol";
import { withGitRepoLock } from "./git-repo-lock.js";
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
  commitMessage?: string;
  now?: Date;
}

export interface MemoryCardDeleteParams extends MemoryCardLocation {
  reason?: string;
}

export interface MemoryCardListFilter {
  scope?: "all" | MemoryCardScope;
  projectSlug?: string | null;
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
  content: string;
  byteSize: number;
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

export function assertSafeMemoryScopeSlug(slug: string, scope: "project" | "bot"): string {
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
 * Pure serializer & validator for bounded state memory cards.
 * Enforces:
 * - Strict key, category, summary (<= 160 chars), body (<= 2048 UTF-8 bytes)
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
  content: string;
}): { markdown: string; byteSize: number; normalizedContent: string; normalizedSummary: string } {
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

  assertNoSecrets(normalizedSummary);
  assertNoSecrets(normalizedContent);

  const fmObj: Record<string, unknown> = {
    key,
    category,
    summary: normalizedSummary,
    updated_at: input.updatedAt,
    verified_at: input.verifiedAt,
    ...(ttlDays !== null ? { ttl_days: ttlDays } : {}),
    ...(input.sourceSession?.trim() ? { source_session: input.sourceSession.trim() } : {}),
  };

  const yamlBlock = stringifyYaml(fmObj, { lineWidth: 0 }).trimEnd();
  const markdown = `---\n${yamlBlock}\n---\n${normalizedContent}\n`;
  assertNoSecrets(markdown);

  return { markdown, byteSize, normalizedContent, normalizedSummary };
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

  private listScopeSubdirs(containerRel: "projects" | "bots"): string[] {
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
      content: parsed.content,
    };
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
      ...(scope === "bot" ? { botSlug: scopeSlug } : {}),
      includeExpired: true,
    });
    const limit =
      scope === "global"
        ? this.quotas.global
        : scope === "project"
          ? this.quotas.project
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
    const bots: MemoryQuotasSnapshot["bots"] = {};
    for (const slug of this.listScopeSubdirs("bots")) {
      const usage = this.getScopeQuotaUsage("bot", slug);
      if (usage.used > 0) {
        bots[slug] = { label: slug, ...usage };
      }
    }
    return { global, projects, bots };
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

    const { markdown, byteSize, normalizedContent, normalizedSummary } =
      serializeMemoryCardMarkdown({
        key: resolved.key,
        category: resolved.category,
        summary: params.summary,
        updatedAt,
        verifiedAt,
        ttlDays: params.ttlDays ?? null,
        sourceSession: params.sourceSession ?? null,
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
      content: normalizedContent,
    };

    return { card, commitOid, changed };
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
   * Priority order: `bot > project > global`, then `updatedAt DESC`, then `key ASC`.
   * Enforces strict `maxBytes` (default 2048 UTF-8 bytes) and returns empty section when 0 cards exist.
   */
  public compileL4IndexSection(
    target?: { botSlug?: string | null; projectSlug?: string | null },
    opts?: { maxBytes?: number; now?: Date },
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

    const scopeRank: Record<MemoryCardScope, number> = { bot: 0, project: 1, global: 2 };
    cards.sort((a, b) => {
      const sr = scopeRank[a.scope] - scopeRank[b.scope];
      if (sr !== 0) return sr;
      const dt = b.updatedAt.localeCompare(a.updatedAt);
      if (dt !== 0) return dt;
      const cat = a.category.localeCompare(b.category);
      if (cat !== 0) return cat;
      return a.key.localeCompare(b.key);
    });

    const header = "## L4 · Active Memory Index (Read on Demand)";
    const renderedLines = cards.map(
      (c) => `- [${c.scope}:${c.category}/${c.key}] ${c.summary} (updated: ${c.updatedAt})`,
    );

    const fullSection = `${header}\n${renderedLines.join("\n")}`;
    const fullBytes = Buffer.byteLength(fullSection, "utf-8");
    const stripContent = (c: MemoryCardDetail): MemoryCardRecord => {
      const { content: _content, ...rec } = c;
      return rec;
    };

    if (fullBytes <= maxBytes) {
      return {
        section: fullSection,
        cards: cards.map(stripContent),
        omittedCount: 0,
        byteSize: fullBytes,
      };
    }

    const makeFooter = (omitted: number) =>
      `- _(${omitted} more memory ${omitted === 1 ? "card" : "cards"} omitted to stay within ${maxBytes}-byte L4 budget; call nous_memory_read or nous_knowledge_search)_`;

    const keptLines: string[] = [];
    const keptCards: MemoryCardRecord[] = [];
    let currentBytes = Buffer.byteLength(header, "utf-8");

    for (let i = 0; i < renderedLines.length; i++) {
      const line = renderedLines[i]!;
      const lineBytes = Buffer.byteLength(`\n${line}`, "utf-8");
      const remainingAfterThis = renderedLines.length - (i + 1);
      const footerBytes =
        remainingAfterThis > 0 ? Buffer.byteLength(`\n${makeFooter(remainingAfterThis)}`, "utf-8") : 0;

      if (currentBytes + lineBytes + footerBytes <= maxBytes) {
        keptLines.push(line);
        keptCards.push(stripContent(cards[i]!));
        currentBytes += lineBytes;
      } else {
        break;
      }
    }

    const omittedCount = renderedLines.length - keptLines.length;
    if (omittedCount > 0) {
      keptLines.push(makeFooter(omittedCount));
    }

    const section = `${header}\n${keptLines.join("\n")}`;
    return {
      section,
      cards: keptCards,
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
