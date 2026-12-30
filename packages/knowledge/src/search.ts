import type { SkillLayerSource } from "./skills-loader.js";

export interface KnowledgeSearchTriggers {
  keywords?: string[];
  commands?: string[];
  negativeKeywords?: string[];
}

export interface KnowledgeSearchDocument {
  kind: "skill" | "invariant" | "memory";
  name: string;
  source?: SkillLayerSource | "global" | "bot" | "project" | "pack";
  path?: string;
  description?: string;
  headings?: string[];
  references?: string[];
  body?: string;
  triggers?: KnowledgeSearchTriggers;
}

export interface KnowledgeSearchHit {
  kind: "skill" | "invariant" | "memory";
  name: string;
  score: number;
  source?: SkillLayerSource | "global" | "bot" | "project" | "pack";
  path?: string;
  description?: string;
  matchedTerms: string[];
  snippet: string;
  referenceCount?: number;
  matchedReferences?: string[];
}

export interface BilingualTokens {
  tokens: string[];
  asciiTokens: string[];
  cjkShingles: string[];
}

const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_.-]*/g;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
const QUERY_BOOLEAN_OPERATOR_RE = /\b(?:OR|AND|NOT)\b/g;

export const QUERY_CONNECTOR_STOPWORDS = new Set([
  "or",
  "and",
  "not",
  "an",
  "to",
  "in",
  "of",
  "on",
  "at",
  "by",
  "is",
  "as",
]);

export interface QueryTokens extends BilingualTokens {
  cleanedQuery: string;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const WEIGHT_NAME = 4.0;
const WEIGHT_DESCRIPTION = 2.5;
const WEIGHT_HEADINGS = 1.8;
const WEIGHT_REFERENCES = 1.5;
const WEIGHT_BODY = 1.0;

/**
 * Pure bilingual tokenizer extracting ASCII word tokens (plus split sub-tokens for
 * hyphen/underscore/dot identifiers) and CJK 2-gram shingles (or 1-gram for single CJK chars).
 */
export function tokenizeBilingualText(text: string): BilingualTokens {
  const lower = text.toLowerCase();
  const asciiSet = new Set<string>();
  const cjkSet = new Set<string>();

  for (const m of lower.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0];
    if (!tok) continue;
    asciiSet.add(tok);
    if (/[-_.]/.test(tok)) {
      for (const part of tok.split(/[-_.]+/)) {
        if (part.length >= 2) {
          asciiSet.add(part);
        }
      }
    }
  }

  for (const m of lower.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (!run) continue;
    if (run.length === 1) {
      cjkSet.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        cjkSet.add(run.slice(i, i + 2));
      }
    }
  }

  const asciiTokens = [...asciiSet];
  const cjkShingles = [...cjkSet];
  return {
    tokens: [...asciiTokens, ...cjkShingles],
    asciiTokens,
    cjkShingles,
  };
}

/**
 * Extracts search query tokens after stripping standalone uppercase boolean search operators
 * (`OR`, `AND`, `NOT`) and pipe separators (`|`), and filtering common 2-letter English connector
 * stopwords (`or`, `and`, `not`, `an`, `to`, `in`, `of`, `on`, `at`, `by`, `is`, `as`) when other
 * meaningful query tokens exist (single-token queries are preserved cleanly).
 */
export function extractQueryTokens(query: string): QueryTokens {
  const trimmed = query.trim();
  if (!trimmed) {
    return { cleanedQuery: "", tokens: [], asciiTokens: [], cjkShingles: [] };
  }

  const stripped = trimmed
    .replace(QUERY_BOOLEAN_OPERATOR_RE, " ")
    .replace(/\|+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped) {
    return { cleanedQuery: "", tokens: [], asciiTokens: [], cjkShingles: [] };
  }

  const raw = tokenizeBilingualText(stripped);
  if (raw.tokens.length <= 1) {
    return {
      cleanedQuery: stripped,
      tokens: raw.tokens,
      asciiTokens: raw.asciiTokens,
      cjkShingles: raw.cjkShingles,
    };
  }

  const filteredAscii = raw.asciiTokens.filter((t) => !QUERY_CONNECTOR_STOPWORDS.has(t));
  const filteredTokens = [...filteredAscii, ...raw.cjkShingles];
  if (filteredTokens.length === 0) {
    return {
      cleanedQuery: stripped,
      tokens: raw.tokens,
      asciiTokens: raw.asciiTokens,
      cjkShingles: raw.cjkShingles,
    };
  }

  return {
    cleanedQuery: stripped,
    tokens: filteredTokens,
    asciiTokens: filteredAscii,
    cjkShingles: raw.cjkShingles,
  };
}

interface FieldFrequencyStats {
  counts: Map<string, number>;
  length: number;
  lowerText: string;
}

function tokenizeFieldOccurrences(text: string): FieldFrequencyStats {
  const lowerText = text.toLowerCase();
  const counts = new Map<string, number>();
  let length = 0;

  const bump = (tok: string) => {
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
    length += 1;
  };

  for (const m of lowerText.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0];
    if (!tok) continue;
    bump(tok);
    if (/[-_.]/.test(tok)) {
      for (const part of tok.split(/[-_.]+/)) {
        if (part.length >= 2) {
          bump(part);
        }
      }
    }
  }

  for (const m of lowerText.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (!run) continue;
    if (run.length === 1) {
      bump(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        bump(run.slice(i, i + 2));
      }
    }
  }

  return { counts, length, lowerText };
}

export function extractMarkdownHeadings(markdown: string): string[] {
  const headings: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim());
    if (m?.[1]) {
      headings.push(m[1].trim());
    }
  }
  return headings;
}

function computeBm25TermScore(tf: number, dl: number, avgdl: number, idf: number): number {
  if (tf <= 0 || idf <= 0) return 0;
  const safeAvg = Math.max(1, avgdl);
  const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / safeAvg));
  if (denom <= 0) return 0;
  return idf * ((tf * (BM25_K1 + 1)) / denom);
}

interface IndexedSearchDoc {
  doc: KnowledgeSearchDocument;
  name: FieldFrequencyStats;
  desc: FieldFrequencyStats;
  headings: FieldFrequencyStats;
  body: FieldFrequencyStats;
  references: readonly string[];
  refTokenHits: Map<string, number>;
  matchedReferences: string[];
  refEffectiveLen: number;
}

function matchReferencesForQuery(
  references: readonly string[],
  queryTokens: readonly string[],
  normalizedQuery: string,
): { refTokenHits: Map<string, number>; matchedReferences: string[] } {
  const refTokenHits = new Map<string, number>();
  if (references.length === 0) {
    return { refTokenHits, matchedReferences: [] };
  }

  const scoredRefs: Array<{ path: string; score: number }> = [];
  for (const refPath of references) {
    const lower = refPath.toLowerCase();
    let refScore = 0;
    let distinctMatched = 0;
    for (const qt of queryTokens) {
      if (lower.includes(qt)) {
        refTokenHits.set(qt, (refTokenHits.get(qt) ?? 0) + 1);
        distinctMatched += 1;
        refScore += qt.length >= 4 ? 2 : 1;
      }
    }
    if (normalizedQuery.length >= 2 && lower.includes(normalizedQuery)) {
      refScore += 5;
    }
    if (distinctMatched > 0 || refScore > 0) {
      scoredRefs.push({ path: refPath, score: refScore + distinctMatched * 2 });
    }
  }

  scoredRefs.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const matchedReferences = scoredRefs.slice(0, 3).map((r) => r.path);
  return { refTokenHits, matchedReferences };
}

/**
 * Calibrated bilingual BM25 search (`k1 = 1.2`, `b = 0.75`) with IDF, field-length normalization
 * across `name` (4.0), `description` (2.5), `headings` (1.8), `references` (1.5, normalized by
 * reference count so mega-skills do not overwhelm concise memory cards), and `body` (1.0),
 * plus trigger-keyword boosts and top-3 `matchedReferences` extraction.
 */
export function searchKnowledgeIndex(
  query: string,
  docs: readonly KnowledgeSearchDocument[],
  opts: { limit?: number } = {},
): KnowledgeSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed || docs.length === 0) return [];

  const { cleanedQuery, tokens: queryTokens } = extractQueryTokens(trimmed);
  if (queryTokens.length === 0) return [];
  const normalizedQuery = cleanedQuery.toLowerCase();

  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 20)));
  const N = docs.length;

  // 1. Pre-index documents & compute corpus DF and average field lengths
  const indexed: IndexedSearchDoc[] = new Array<IndexedSearchDoc>(N);
  const df = new Map<string, number>();

  let sumNameLen = 0;
  let sumDescLen = 0;
  let sumHeadingsLen = 0;
  let sumBodyLen = 0;
  let sumRefLen = 0;
  let docsWithHeadings = 0;
  let docsWithRefs = 0;
  let docsWithBody = 0;

  for (let i = 0; i < N; i += 1) {
    const doc = docs[i]!;
    const name = tokenizeFieldOccurrences(doc.name ?? "");
    const desc = tokenizeFieldOccurrences(doc.description ?? "");
    const headings = tokenizeFieldOccurrences((doc.headings ?? []).join(" "));
    const body = tokenizeFieldOccurrences(doc.body ?? "");
    const references = doc.references ?? [];
    const { refTokenHits, matchedReferences } = matchReferencesForQuery(
      references,
      queryTokens,
      normalizedQuery,
    );
    // Logarithmic reference-count length scaling so 1,000+ refs strongly normalizes score
    const refEffectiveLen = references.length > 0 ? 1 + Math.log2(1 + references.length) : 0;

    indexed[i] = {
      doc,
      name,
      desc,
      headings,
      body,
      references,
      refTokenHits,
      matchedReferences,
      refEffectiveLen,
    };

    sumNameLen += name.length;
    sumDescLen += desc.length;
    if (headings.length > 0) {
      sumHeadingsLen += headings.length;
      docsWithHeadings += 1;
    }
    if (body.length > 0) {
      sumBodyLen += body.length;
      docsWithBody += 1;
    }
    if (refEffectiveLen > 0) {
      sumRefLen += refEffectiveLen;
      docsWithRefs += 1;
    }

    // Track document frequency for each query token across all fields
    for (const qt of queryTokens) {
      const hasToken =
        name.counts.has(qt) ||
        desc.counts.has(qt) ||
        headings.counts.has(qt) ||
        body.counts.has(qt) ||
        refTokenHits.has(qt) ||
        (qt.length >= 2 &&
          (name.lowerText.includes(qt) ||
            desc.lowerText.includes(qt) ||
            headings.lowerText.includes(qt) ||
            body.lowerText.includes(qt)));
      if (hasToken) {
        df.set(qt, (df.get(qt) ?? 0) + 1);
      }
    }
  }

  const avgNameLen = Math.max(1, sumNameLen / N);
  const avgDescLen = Math.max(1, sumDescLen / N);
  const avgHeadingsLen = Math.max(1, docsWithHeadings > 0 ? sumHeadingsLen / docsWithHeadings : 1);
  const avgBodyLen = Math.max(1, docsWithBody > 0 ? sumBodyLen / docsWithBody : 1);
  // Clamp baseline avg reference length so a single mega-skill in a small corpus cannot inflate avgdl
  const avgRefLen = Math.max(1, Math.min(4, docsWithRefs > 0 ? sumRefLen / docsWithRefs : 1));

  // Precompute smoothed BM25 IDF (always strictly positive even for N = 1)
  const idfMap = new Map<string, number>();
  for (const qt of queryTokens) {
    const docFreq = df.get(qt) ?? 0;
    idfMap.set(qt, Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)));
  }

  const hits: KnowledgeSearchHit[] = [];

  for (const item of indexed) {
    const { doc, name, desc, headings, body, references, refTokenHits, matchedReferences } = item;

    // Negative trigger keywords exclude mismatched docs cleanly
    const negKeywords = doc.triggers?.negativeKeywords ?? [];
    if (
      negKeywords.length > 0 &&
      negKeywords.some((nk) => {
        const clean = nk.trim().toLowerCase();
        return clean.length > 0 && normalizedQuery.includes(clean);
      })
    ) {
      continue;
    }

    const matchedTerms = new Set<string>();
    let score = 0;

    // Reference-count dilution factor prevents mega-skills (hundreds/thousands of refs) from
    // outranking concise exact memory cards or focused skills.
    const refCountDilution =
      references.length > 10
        ? 1 / (1 + 0.45 * Math.log2(references.length / 8))
        : 1;

    for (const qt of queryTokens) {
      const idf = idfMap.get(qt) ?? 0;
      if (idf <= 0) continue;

      const nameTf = name.counts.get(qt) ?? (qt.length >= 2 && name.lowerText.includes(qt) ? 1 : 0);
      if (nameTf > 0) {
        score += WEIGHT_NAME * computeBm25TermScore(nameTf, name.length || 1, avgNameLen, idf);
        matchedTerms.add(qt);
      }

      const descTf = desc.counts.get(qt) ?? (qt.length >= 2 && desc.lowerText.includes(qt) ? 1 : 0);
      if (descTf > 0) {
        score += WEIGHT_DESCRIPTION * computeBm25TermScore(descTf, desc.length || 1, avgDescLen, idf);
        matchedTerms.add(qt);
      }

      const headTf =
        headings.counts.get(qt) ?? (qt.length >= 2 && headings.lowerText.includes(qt) ? 1 : 0);
      if (headTf > 0) {
        score +=
          WEIGHT_HEADINGS * computeBm25TermScore(headTf, headings.length || 1, avgHeadingsLen, idf);
        matchedTerms.add(qt);
      }

      const rawRefTf = refTokenHits.get(qt) ?? 0;
      if (rawRefTf > 0) {
        const cappedRefTf = Math.min(rawRefTf, 3);
        score +=
          WEIGHT_REFERENCES *
          refCountDilution *
          computeBm25TermScore(cappedRefTf, item.refEffectiveLen, avgRefLen, idf);
        matchedTerms.add(qt);
      }

      const bodyTf = body.counts.get(qt) ?? (qt.length >= 2 && body.lowerText.includes(qt) ? 1 : 0);
      if (bodyTf > 0) {
        score += WEIGHT_BODY * computeBm25TermScore(bodyTf, body.length || 1, avgBodyLen, idf);
        matchedTerms.add(qt);
      }
    }

    // Explicit trigger keyword/command boost
    const triggerTerms = [
      ...(doc.triggers?.keywords ?? []),
      ...(doc.triggers?.commands ?? []),
    ];
    let triggerBoost = 0;
    for (const rawTrig of triggerTerms) {
      const trigLower = rawTrig.trim().toLowerCase();
      if (!trigLower) continue;
      if (normalizedQuery.includes(trigLower)) {
        triggerBoost += 2.5;
        matchedTerms.add(rawTrig.trim());
      } else {
        const trigTokens = tokenizeBilingualText(trigLower).tokens;
        if (trigTokens.length > 0 && trigTokens.every((tt) => queryTokens.includes(tt))) {
          triggerBoost += 2.0;
          matchedTerms.add(rawTrig.trim());
        }
      }
    }
    if (triggerBoost > 0) {
      score += Math.min(7.5, triggerBoost);
    }

    if (score <= 0 || matchedTerms.size === 0) continue;

    // Exact / phrase match calibration
    if (normalizedQuery.length >= 2) {
      if (name.lowerText === normalizedQuery) {
        score += 5.0;
      } else if (name.lowerText.includes(normalizedQuery)) {
        score += 3.0;
      }
      if (desc.lowerText.includes(normalizedQuery)) {
        score += 1.5;
      } else if (body.lowerText.includes(normalizedQuery)) {
        score += 0.5;
      }
    }

    // Multi-token coverage bonus rewards documents matching more distinct query tokens
    let matchedQueryTokenCount = 0;
    for (const qt of queryTokens) {
      if (matchedTerms.has(qt)) matchedQueryTokenCount += 1;
    }
    const coverage = matchedQueryTokenCount / queryTokens.length;
    score = Math.round((score + coverage * 2.0) * 1000) / 1000;

    const rawSnippet = (doc.description ?? "") || (doc.body ?? "").replace(/\s+/g, " ").trim();
    const snippet = rawSnippet.length > 200 ? `${rawSnippet.slice(0, 197)}...` : rawSnippet;

    hits.push({
      kind: doc.kind,
      name: doc.name,
      score,
      ...(doc.source ? { source: doc.source } : {}),
      ...(doc.path ? { path: doc.path } : {}),
      ...(doc.description ? { description: doc.description } : {}),
      matchedTerms: [...matchedTerms],
      snippet,
      ...(doc.kind === "skill" && references.length > 0
        ? {
            referenceCount: references.length,
            ...(matchedReferences.length > 0 ? { matchedReferences } : {}),
          }
        : {}),
    });
  }

  return hits
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}
