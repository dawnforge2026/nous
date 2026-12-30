import {
  extractQueryTokens,
  QUERY_CONNECTOR_STOPWORDS,
  tokenizeBilingualText,
} from "./search.js";

/**
 * Compact built-in generic technical bilingual synonym/alias groups.
 * Merged with user-configured `knowledge.search.aliasGroups` during query expansion.
 */
export const BUILTIN_TECHNICAL_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["auth", "authentication", "login", "sso", "oauth", "鉴权", "登录", "认证"],
  ["db", "database", "sqlite", "sql", "migration", "schema", "数据库", "迁移"],
  ["cache", "caching", "kv", "缓存"],
  ["deploy", "deployment", "release", "publish", "rollout", "部署", "发布"],
  ["test", "tests", "testing", "vitest", "e2e", "qa", "测试", "验收"],
  ["error", "bug", "failure", "crash", "pitfall", "exception", "报错", "错误", "坑", "故障"],
  ["config", "configuration", "settings", "profile", "配置", "设置"],
  ["git", "worktree", "branch", "commit", "pr", "merge", "分支", "提交", "合并"],
  ["memory", "remember", "recall", "记忆", "召回"],
  ["browser", "playwright", "cdp", "chrome", "chromium", "浏览器"],
  ["sandbox", "bwrap", "container", "docker", "沙箱", "容器"],
  ["build", "compile", "bundle", "typecheck", "tsc", "构建", "编译"],
  ["perf", "performance", "latency", "slow", "optimize", "性能", "延迟", "优化"],
  ["security", "secret", "token", "permission", "policy", "安全", "权限", "密钥"],
  ["windows", "win32", "powershell", "ebusy"],
  ["macos", "darwin", "launchagent", "dmg", "xcode", "ios"],
  ["linux", "systemd", "ubuntu", "apparmor"],
];

export interface ExpandedQueryResult {
  cleanedQuery: string;
  originalTokens: string[];
  expandedTokens: string[];
  aliasTerms: string[];
  expandedQueryText: string;
}

/**
 * Expands a search query using configured `aliasGroups` merged with `BUILTIN_TECHNICAL_ALIAS_GROUPS`.
 * Matching any term in a group adds its sibling aliases so cross-language / synonym queries recall
 * relevant chunks even with zero direct lexical overlap.
 */
export function expandQueryWithAliases(
  query: string,
  customAliasGroups: readonly (readonly string[])[] = [],
): ExpandedQueryResult {
  const trimmed = query.trim();
  if (!trimmed) {
    return {
      cleanedQuery: "",
      originalTokens: [],
      expandedTokens: [],
      aliasTerms: [],
      expandedQueryText: "",
    };
  }

  const originalTokObj = extractQueryTokens(trimmed);
  if (originalTokObj.tokens.length === 0) {
    return {
      cleanedQuery: "",
      originalTokens: [],
      expandedTokens: [],
      aliasTerms: [],
      expandedQueryText: "",
    };
  }

  const cleanedQuery = originalTokObj.cleanedQuery;
  const lowerQuery = cleanedQuery.toLowerCase();
  const originalSet = new Set(originalTokObj.tokens);
  const expandedSet = new Set(originalTokObj.tokens);
  const aliasTerms = new Set<string>();

  const allGroups = [...BUILTIN_TECHNICAL_ALIAS_GROUPS, ...customAliasGroups];
  for (const group of allGroups) {
    const normalizedGroup = group
      .map((term) => term.trim().toLowerCase())
      .filter((term) => term.length > 0);
    if (normalizedGroup.length < 2) continue;

    let matched = false;
    for (const term of normalizedGroup) {
      if (originalSet.has(term) || (term.length >= 2 && lowerQuery.includes(term))) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    for (const term of normalizedGroup) {
      if (!originalSet.has(term)) {
        aliasTerms.add(term);
      }
      for (const tok of tokenizeBilingualText(term).tokens) {
        expandedSet.add(tok);
      }
      expandedSet.add(term);
    }
  }

  const aliasList = [...aliasTerms];
  const expandedQueryText =
    aliasList.length > 0 ? `${cleanedQuery} ${aliasList.join(" ")}` : cleanedQuery;

  return {
    cleanedQuery,
    originalTokens: originalTokObj.tokens,
    expandedTokens: [...expandedSet],
    aliasTerms: aliasList,
    expandedQueryText,
  };
}

const CANONICAL_ENTITY_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{1,63}$/;
const STOP_ENTITIES = new Set([
  ...QUERY_CONNECTOR_STOPWORDS,
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "when",
  "what",
  "where",
  "which",
  "should",
  "must",
  "never",
  "always",
  "using",
  "after",
  "before",
  "about",
  "error",
  "true",
  "false",
  "null",
  "none",
  "global",
  "project",
  "pack",
  "bot",
]);

/**
 * Normalizes explicit entity strings into deduplicated lowercase slugs (max 16, <= 64 chars).
 */
export function normalizeMemoryEntities(raw: readonly unknown[] | null | undefined): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Extracts canonical lowercase entity slugs from text for 1-hop entity graph matching.
 */
export function extractCanonicalEntities(text: string, maxEntities = 16): string[] {
  const { asciiTokens, cjkShingles } = tokenizeBilingualText(text);
  const out: string[] = [];
  const seen = new Set<string>();

  for (const tok of asciiTokens) {
    const clean = tok.trim().toLowerCase();
    if (clean.length < 2 || STOP_ENTITIES.has(clean)) continue;
    if (!CANONICAL_ENTITY_SLUG_RE.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxEntities) return out;
  }

  for (const cjk of cjkShingles) {
    if (cjk.length < 2 || seen.has(cjk)) continue;
    seen.add(cjk);
    out.push(cjk);
    if (out.length >= maxEntities) return out;
  }

  return out;
}

/**
 * Computes bilingual token Jaccard similarity in [0, 1] between two texts.
 * Used for:
 * - Anti-churn semantic guard (`>= 0.94` downgrades trivial consolidator rewrites to `corroborate`)
 * - Duplicate/contradiction similarity hints on `upsertCard`
 */
export function computeBilingualTokenSimilarity(a: string, b: string): number {
  const cleanPunct = (s: string) =>
    s
      .replace(/[.,;:!?。，；：！？]+(?=\s|$)/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const normA = cleanPunct(a);
  const normB = cleanPunct(b);
  if (!normA && !normB) return 1;
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const setA = new Set(tokenizeBilingualText(normA).tokens);
  const setB = new Set(tokenizeBilingualText(normB).tokens);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export const HYBRID_RRF_K = 60;

export interface RrfSignalInput {
  id: string;
  lexicalRank?: number; // 1-indexed
  vectorRank?: number; // 1-indexed
  entityRank?: number; // 1-indexed
  scopeAffinity?: number; // e.g. bot=1.12, project=1.08, pack=1.04, global=1.0
  confidence?: number; // [0, 1], default 0.85
  utilityBoost?: number; // >= 0, e.g. from hitCount & recency
}

/**
 * Reciprocal Rank Fusion (`1 / (60 + rank)`) across lexical BM25, dense vector cosine,
 * and entity 1-hop graph signals, modulated by scope affinity, confidence, and utility boost.
 */
export function computeHybridRrfScore(input: RrfSignalInput): number {
  let rrf = 0;
  if (input.lexicalRank !== undefined && input.lexicalRank >= 1) {
    rrf += 1.0 / (HYBRID_RRF_K + input.lexicalRank);
  }
  if (input.vectorRank !== undefined && input.vectorRank >= 1) {
    rrf += 0.95 / (HYBRID_RRF_K + input.vectorRank);
  }
  if (input.entityRank !== undefined && input.entityRank >= 1) {
    rrf += 0.75 / (HYBRID_RRF_K + input.entityRank);
  }
  if (rrf <= 0) return 0;

  const scopeAffinity = input.scopeAffinity ?? 1.0;
  const conf = Math.max(0.2, Math.min(1.0, input.confidence ?? 0.85));
  const confidenceMultiplier = 0.7 + 0.35 * conf; // 0.85 -> ~0.9975, 1.0 -> 1.05, 0.5 -> 0.875
  const utilityMultiplier = 1 + Math.min(0.25, Math.max(0, input.utilityBoost ?? 0));

  // Scale into readable positive range (~1..25)
  return Math.round(rrf * 600 * scopeAffinity * confidenceMultiplier * utilityMultiplier * 1000) / 1000;
}
