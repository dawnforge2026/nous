import type { SkillLayerSource } from "./skills-loader.js";

export interface KnowledgeSearchDocument {
  kind: "skill" | "invariant" | "memory";
  name: string;
  source?: SkillLayerSource | "global" | "bot" | "project";
  path?: string;
  description?: string;
  headings?: string[];
  references?: string[];
  body?: string;
}

export interface KnowledgeSearchHit {
  kind: "skill" | "invariant" | "memory";
  name: string;
  score: number;
  source?: SkillLayerSource | "global" | "bot" | "project";
  path?: string;
  description?: string;
  matchedTerms: string[];
  snippet: string;
}

export interface BilingualTokens {
  tokens: string[];
  asciiTokens: string[];
  cjkShingles: string[];
}

const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_.-]*/g;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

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

function scoreField(
  fieldText: string,
  fieldTokenSet: Set<string>,
  queryTokens: readonly string[],
  normalizedQuery: string,
  tokenWeight: number,
  substringBoost: number,
  matchedTerms: Set<string>,
): number {
  if (!fieldText) return 0;
  const lowerField = fieldText.toLowerCase();
  let score = 0;

  for (const qt of queryTokens) {
    if (fieldTokenSet.has(qt) || (qt.length >= 2 && lowerField.includes(qt))) {
      score += tokenWeight;
      matchedTerms.add(qt);
    }
  }

  if (normalizedQuery.length >= 2 && lowerField.includes(normalizedQuery)) {
    score += substringBoost;
  }

  return score;
}

/**
 * Pure bilingual token-scored search combining ASCII word tokens and CJK 2-gram shingles
 * with weighted scoring across `name` (10), `description` (5), `headings/references` (3),
 * and `body/invariants` (1.5), plus multi-token query coverage bonus.
 */
export function searchKnowledgeIndex(
  query: string,
  docs: readonly KnowledgeSearchDocument[],
  opts: { limit?: number } = {},
): KnowledgeSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const normalizedQuery = trimmed.toLowerCase();
  const { tokens: queryTokens } = tokenizeBilingualText(trimmed);
  if (queryTokens.length === 0) return [];

  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 20)));
  const hits: KnowledgeSearchHit[] = [];

  for (const doc of docs) {
    const matchedTerms = new Set<string>();

    const nameText = doc.name ?? "";
    const descText = doc.description ?? "";
    const headingRefText = [...(doc.headings ?? []), ...(doc.references ?? [])].join(" ");
    const bodyText = doc.body ?? "";

    const nameTokens = new Set(tokenizeBilingualText(nameText).tokens);
    const descTokens = new Set(tokenizeBilingualText(descText).tokens);
    const headingRefTokens = new Set(tokenizeBilingualText(headingRefText).tokens);
    const bodyTokens = new Set(tokenizeBilingualText(bodyText).tokens);

    let score = 0;
    score += scoreField(nameText, nameTokens, queryTokens, normalizedQuery, 10, 15, matchedTerms);
    score += scoreField(descText, descTokens, queryTokens, normalizedQuery, 5, 6, matchedTerms);
    score += scoreField(
      headingRefText,
      headingRefTokens,
      queryTokens,
      normalizedQuery,
      3,
      4,
      matchedTerms,
    );
    score += scoreField(bodyText, bodyTokens, queryTokens, normalizedQuery, 1.5, 2, matchedTerms);

    if (score <= 0 || matchedTerms.size === 0) continue;

    // Multi-token coverage bonus rewards documents matching more distinct query tokens
    const coverage = matchedTerms.size / queryTokens.length;
    score = Math.round((score + coverage * 4) * 100) / 100;

    const rawSnippet = descText || bodyText.replace(/\s+/g, " ").trim();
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
    });
  }

  return hits
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}
