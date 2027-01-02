import {
  assertNoSecrets,
  redactSecrets,
  tokenizeBilingualText,
  type KnowledgeSearchHit,
  type LoadedSkill,
} from "@nous/knowledge";
import type { SessionRecord, SessionSearchHit } from "@nous/core-engine";
import type { HubContext } from "../context.js";
import { extractFirstNonHeadingParagraph, truncateToUtf8Bytes } from "../utils/http-helpers.js";
import { normalizeOptionalString } from "./input-normalize.js";

const KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES = 6144;
const SKILL_SLICE_MAX_BYTES = 8192;

interface CompactSearchSkillItem {
  name: string;
  description: string;
  path: string;
  source?: string;
  referenceCount?: number;
  matchedReferences?: string[];
  score: number;
  matchedTerms: string[];
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return maxChars <= 3 ? text.slice(0, maxChars) : `${text.slice(0, maxChars - 3)}...`;
}

function compactKnowledgeSearchPayload(input: {
  scope: "bot" | "workstream" | "all";
  hits: SessionSearchHit[];
  skills: CompactSearchSkillItem[];
  knowledgeHits: KnowledgeSearchHit[];
}): {
  scope: "bot" | "workstream" | "all";
  hits: SessionSearchHit[];
  skills: CompactSearchSkillItem[];
  knowledgeHits: KnowledgeSearchHit[];
  truncated?: boolean;
} {
  let hits = input.hits.map((h) => ({ ...h }));
  let skills = input.skills.map((s) => ({ ...s }));
  let knowledgeHits = input.knowledgeHits.map((k) => ({ ...k }));

  const measure = (truncated?: boolean) =>
    Buffer.byteLength(
      JSON.stringify({
        scope: input.scope,
        hits,
        skills,
        knowledgeHits,
        ...(truncated ? { truncated: true } : {}),
      }),
      "utf-8",
    );

  if (measure() <= KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES) {
    return { scope: input.scope, hits, skills, knowledgeHits };
  }

  // Pass 1: trim verbose session hit content & snippets while preserving all top-ranked hits
  const passLimits: Array<{
    hitContent: number;
    hitSnippet: number;
    khSnippet: number;
    skillDesc: number;
    dropKhDesc: boolean;
  }> = [
    { hitContent: 220, hitSnippet: 180, khSnippet: 160, skillDesc: 160, dropKhDesc: false },
    { hitContent: 120, hitSnippet: 120, khSnippet: 110, skillDesc: 110, dropKhDesc: true },
    { hitContent: 64, hitSnippet: 80, khSnippet: 80, skillDesc: 80, dropKhDesc: true },
  ];

  for (const cfg of passLimits) {
    hits = hits.map((h) => ({
      ...h,
      content: truncateChars(h.content, cfg.hitContent),
      snippet: truncateChars(h.snippet, cfg.hitSnippet),
    }));
    knowledgeHits = knowledgeHits.map((k) => {
      const next: KnowledgeSearchHit = {
        ...k,
        snippet: truncateChars(k.snippet, cfg.khSnippet),
        matchedTerms: k.matchedTerms.slice(0, 6),
      };
      if (cfg.dropKhDesc) {
        delete next.description;
      } else if (next.description) {
        next.description = truncateChars(next.description, cfg.khSnippet);
      }
      return next;
    });
    skills = skills.map((s) => ({
      ...s,
      description: truncateChars(s.description, cfg.skillDesc),
      matchedTerms: s.matchedTerms.slice(0, 6),
    }));
    if (measure(true) <= KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES) {
      return { scope: input.scope, hits, skills, knowledgeHits, truncated: true };
    }
  }

  // Pass 2: trim lowest-ranked tail entries cleanly until strictly <= 6144 UTF-8 bytes
  while (measure(true) > KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES) {
    const largest = Math.max(hits.length, knowledgeHits.length, skills.length);
    if (largest === 0) break;
    if (hits.length >= knowledgeHits.length && hits.length >= skills.length && hits.length > 0) {
      hits.pop();
    } else if (knowledgeHits.length >= skills.length && knowledgeHits.length > 0) {
      knowledgeHits.pop();
    } else if (skills.length > 0) {
      skills.pop();
    } else {
      break;
    }
  }

  return { scope: input.scope, hits, skills, knowledgeHits, truncated: true };
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j]!;
  }
  return prev[n]!;
}

function findClosestSkillNames(
  queryName: string,
  candidates: ReadonlyArray<{ name: string; description: string }>,
  maxResults = 3,
): string[] {
  const qLower = queryName.trim().toLowerCase();
  if (!qLower || candidates.length === 0) return [];
  const qTokens = new Set(tokenizeBilingualText(qLower).tokens);

  const scored: Array<{ name: string; score: number }> = [];
  for (const cand of candidates) {
    const cLower = cand.name.toLowerCase();
    const dist = levenshteinDistance(qLower, cLower);
    const maxLen = Math.max(qLower.length, cLower.length, 1);
    const editSim = Math.max(0, 1 - dist / maxLen);

    const candTokens = tokenizeBilingualText(`${cand.name} ${cand.description}`).tokens;
    let overlap = 0;
    for (const tok of candTokens) {
      if (qTokens.has(tok)) overlap += 1;
    }
    const tokenSim = qTokens.size > 0 ? Math.min(1, overlap / qTokens.size) : 0;
    const prefixBonus =
      cLower.startsWith(qLower) || qLower.startsWith(cLower) || cLower.includes(qLower) ? 0.35 : 0;
    const score = editSim * 0.6 + tokenSim * 0.4 + prefixBonus;
    if (score >= 0.25) {
      scored.push({ name: cand.name, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored.slice(0, maxResults).map((s) => s.name);
}

interface MarkdownSection {
  heading: string;
  content: string;
}

function splitMarkdownSections(body: string): MarkdownSection[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const sections: MarkdownSection[] = [];
  let currentHeading = "";
  let currentLines: string[] = [];

  for (const line of lines) {
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim());
    if (headingMatch?.[1]) {
      if (currentLines.length > 0 || currentHeading) {
        sections.push({
          heading: currentHeading,
          content: currentLines.join("\n").trim(),
        });
      }
      currentHeading = headingMatch[1].trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.length > 0 || currentHeading) {
    sections.push({
      heading: currentHeading,
      content: currentLines.join("\n").trim(),
    });
  }
  return sections.filter((s) => s.content.length > 0);
}

function scoreTextForQuery(text: string, queryLower: string, queryTokens: readonly string[]): number {
  if (!text) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  const textTokens = new Set(tokenizeBilingualText(lower).tokens);
  for (const qt of queryTokens) {
    if (textTokens.has(qt) || (qt.length >= 2 && lower.includes(qt))) {
      score += 2;
    }
  }
  if (queryLower.length >= 2 && lower.includes(queryLower)) {
    score += 5;
  }
  return score;
}

function extractBestExcerpt(content: string, queryLower: string, queryTokens: readonly string[], maxBytes: number): string {
  const clean = content.replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  if (Buffer.byteLength(clean, "utf-8") <= maxBytes) return clean;

  const sections = splitMarkdownSections(clean);
  if (sections.length > 1) {
    const ranked = sections
      .map((sec, idx) => ({
        sec,
        idx,
        score:
          scoreTextForQuery(sec.heading, queryLower, queryTokens) * 2 +
          scoreTextForQuery(sec.content, queryLower, queryTokens),
      }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    const chosen: string[] = [];
    let used = 0;
    for (const item of ranked) {
      if (item.score <= 0 && chosen.length > 0) break;
      const piece =
        Buffer.byteLength(item.sec.content, "utf-8") <= maxBytes - used
          ? item.sec.content
          : truncateToUtf8Bytes(item.sec.content, Math.max(64, maxBytes - used));
      const pieceBytes = Buffer.byteLength(piece, "utf-8") + (chosen.length > 0 ? 2 : 0);
      if (used + pieceBytes <= maxBytes || chosen.length === 0) {
        chosen.push(piece);
        used += pieceBytes;
      }
      if (used >= maxBytes * 0.9) break;
    }
    if (chosen.length > 0) {
      return truncateToUtf8Bytes(chosen.join("\n\n"), maxBytes);
    }
  }

  return truncateToUtf8Bytes(clean, maxBytes);
}

function buildSlicedSkillPayload(
  skill: LoadedSkill,
  opts: {
    query?: string;
    section?: string;
    loadRef: (refPath: string) => { path: string; content: string } | null;
    maxBytes?: number;
  },
): {
  body: string;
  matchedReferences: Array<{ path: string; excerpt: string }>;
  referenceCount: number;
  sliced: true;
} {
  const maxBytes = Math.max(512, Math.min(SKILL_SLICE_MAX_BYTES, opts.maxBytes ?? SKILL_SLICE_MAX_BYTES));
  const queryText = (opts.query ?? "").trim();
  const sectionText = (opts.section ?? "").trim();
  const queryLower = queryText.toLowerCase();
  const queryTokens = queryText ? tokenizeBilingualText(queryText).tokens : [];
  const sectionLower = sectionText.toLowerCase();
  const sectionTokens = sectionText ? tokenizeBilingualText(sectionText).tokens : [];

  const sections = splitMarkdownSections(skill.body);
  let selectedSections: MarkdownSection[];

  if (sectionText) {
    const scored = sections
      .map((sec, idx) => ({
        sec,
        idx,
        score:
          (sec.heading.toLowerCase().includes(sectionLower) ? 20 : 0) +
          scoreTextForQuery(sec.heading, sectionLower, sectionTokens) * 3 +
          (queryText ? scoreTextForQuery(sec.content, queryLower, queryTokens) : 0),
      }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    selectedSections = scored.length > 0 ? scored.map((s) => s.sec) : sections.slice(0, 2);
  } else if (queryText) {
    const scored = sections
      .map((sec, idx) => ({
        sec,
        idx,
        score:
          scoreTextForQuery(sec.heading, queryLower, queryTokens) * 2.5 +
          scoreTextForQuery(sec.content, queryLower, queryTokens),
      }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    const matching = scored.filter((s) => s.score > 0);
    selectedSections = matching.length > 0 ? matching.map((s) => s.sec) : sections.slice(0, 2);
  } else {
    selectedSections = sections;
  }

  // Reserve room for up to 2 reference excerpts when `query` is provided and skill has references
  const matchedReferences: Array<{ path: string; excerpt: string }> = [];
  let refBudget = 0;
  if (queryText && skill.references.length > 0) {
    // Score reference paths first so 1,000+ ref skills never read every file on disk
    const pathCandidates = skill.references
      .map((refPath) => ({
        refPath,
        pathScore: scoreTextForQuery(refPath, queryLower, queryTokens),
      }))
      .sort((a, b) => b.pathScore - a.pathScore || a.refPath.localeCompare(b.refPath));

    const toInspect = pathCandidates.slice(0, 6);
    const scoredRefs: Array<{ path: string; content: string; score: number }> = [];
    for (const cand of toInspect) {
      try {
        const loaded = opts.loadRef(cand.refPath);
        if (!loaded || !loaded.content.trim()) continue;
        const contentScore = scoreTextForQuery(loaded.content, queryLower, queryTokens);
        const totalScore = cand.pathScore * 3 + contentScore;
        if (totalScore > 0) {
          scoredRefs.push({ path: loaded.path, content: loaded.content, score: totalScore });
        }
      } catch {
        // skip unreadable/secret-guarded reference
      }
    }
    scoredRefs.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    const topRefs = scoredRefs.slice(0, 2);
    if (topRefs.length > 0) {
      refBudget = Math.floor(maxBytes * 0.45);
      const perRefBudget = Math.max(256, Math.floor(refBudget / topRefs.length));
      for (const ref of topRefs) {
        matchedReferences.push({
          path: ref.path,
          excerpt: extractBestExcerpt(ref.content, queryLower, queryTokens, perRefBudget),
        });
      }
    }
  }

  const refBytesUsed = matchedReferences.reduce(
    (sum, r) => sum + Buffer.byteLength(r.path + r.excerpt, "utf-8") + 32,
    0,
  );
  const bodyBudget = Math.max(512, maxBytes - refBytesUsed);

  const keptBodyParts: string[] = [];
  let usedBodyBytes = 0;
  for (const sec of selectedSections) {
    const sepBytes = keptBodyParts.length > 0 ? 2 : 0;
    const remaining = bodyBudget - usedBodyBytes - sepBytes;
    if (remaining <= 48) break;
    const secBytes = Buffer.byteLength(sec.content, "utf-8");
    if (secBytes <= remaining) {
      keptBodyParts.push(sec.content);
      usedBodyBytes += sepBytes + secBytes;
    } else if (keptBodyParts.length === 0) {
      keptBodyParts.push(truncateToUtf8Bytes(sec.content, remaining));
      usedBodyBytes += sepBytes + remaining;
      break;
    } else {
      break;
    }
  }

  const body =
    keptBodyParts.length > 0
      ? keptBodyParts.join("\n\n")
      : truncateToUtf8Bytes(skill.body, bodyBudget);

  return {
    body,
    matchedReferences,
    referenceCount: skill.references.length,
    sliced: true,
  };
}

/**
 * Registers the 5 `core` MCP tools:
 * - `nous_knowledge_search`
 * - `nous_knowledge_load_skill`
 * - `nous_session_status`
 * - `nous_bot_list`
 * - `nous_knowledge_propose_draft`
 */
export function registerKnowledgeCoreMcpTools(ctx: HubContext): void {
  // L0: Read-only bilingual FTS5 + per-Bot filtered L3 skill index search (scoped by bot / workstream / all)
  ctx.tools.registerTool(
    {
      name: "nous_knowledge_search",
      description:
        "Search historical session_fts (Chinese/English/code) scoped to `bot` (default), `workstream`, or `all`, plus bilingual ranked search across L2 invariants, the Bot's enabled L3 skills (name, description, headings, references, body), and L4 bounded state memory cards (Bot + Project + Global).",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          botId: { type: "string" },
          scope: { type: "string", enum: ["bot", "workstream", "all"] },
          workstreamId: { type: "string" },
          includeArchived: { type: "boolean" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
    async (args, toolCtx) => {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const scope: "bot" | "workstream" | "all" =
        args.scope === "workstream" || args.scope === "all" || args.scope === "bot"
          ? args.scope
          : "bot";
      const includeArchived =
        typeof args.includeArchived === "boolean" ? args.includeArchived : true;

      const explicitBotRecord =
        typeof args.botId === "string" && args.botId.trim()
          ? ctx.orchestrator.getBotByNameOrId(args.botId.trim())
          : null;
      const explicitBotId =
        explicitBotRecord?.id ??
        (typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined);
      const explicitWorkstreamId =
        typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? args.workstreamId.trim()
          : undefined;

      const isL0 =
        toolCtx.permissionLevel === "L0" ||
        ctx.orchestrator.isReadOnlyOrNonOwnerSession(toolCtx.sessionId);

      // [BE-P0-5] Strict L0 / non-owner isolation: block scope="all" and any cross-bot / cross-workstream queries
      if (isL0) {
        if (scope === "all") {
          throw new Error(
            'FORBIDDEN_BY_L0_POLICY: nous_knowledge_search with scope="all" is blocked in L0 read-only sessions.',
          );
        }
        if (explicitBotId && explicitBotId !== callerSess.botId) {
          throw new Error(
            `FORBIDDEN_BY_L0_POLICY: Cross-bot knowledge search (botId="${explicitBotId}") is blocked in L0 read-only sessions.`,
          );
        }
        if (explicitWorkstreamId) {
          if (!callerSess.workstreamId || explicitWorkstreamId !== callerSess.workstreamId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Cross-workstream knowledge search (workstreamId="${explicitWorkstreamId}") is blocked in L0 read-only sessions.`,
            );
          }
        }
        if (scope === "workstream" && !callerSess.workstreamId) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot search workstream history.",
          );
        }
      }

      const skillBotTarget = isL0
        ? ctx.services.knowledge.resolveSessionBotTarget(toolCtx.sessionId)
        : explicitBotRecord && explicitBotRecord.id !== callerSess.botId
          ? ctx.services.knowledge.botKnowledgeTarget(explicitBotRecord)
          : ctx.services.knowledge.resolveSessionBotTarget(toolCtx.sessionId);

      let hits;
      if (scope === "workstream") {
        const targetWsId = isL0
          ? callerSess.workstreamId ?? undefined
          : explicitWorkstreamId ?? callerSess.workstreamId ?? undefined;
        hits = targetWsId
          ? ctx.orchestrator.searchHistory(query, limit, {
              workstreamId: targetWsId,
              ...(explicitBotId ? { botId: explicitBotId } : {}),
              includeArchived,
            })
          : [];
      } else if (scope === "all") {
        hits = ctx.orchestrator.searchHistory(query, limit, {
          ...(explicitBotId ? { botId: explicitBotId } : {}),
          ...(explicitWorkstreamId ? { workstreamId: explicitWorkstreamId } : {}),
          includeArchived,
        });
      } else if (isL0) {
        // [BE-NEW-P0-1] Strict L0 scope="bot" containment:
        // - Unbound L0 sessions may ONLY search their own non-archived root session tree (never owner DMs / workstreams / archived history)
        // - Workstream-bound L0 sessions are strictly locked to their own Bot + bound workstream
        if (!callerSess.workstreamId) {
          hits = ctx.orchestrator.searchHistory(query, limit, {
            botId: callerSess.botId,
            rootSessionId: callerSess.rootSessionId,
            includeArchived: false,
          });
        } else {
          hits = ctx.orchestrator.searchHistory(query, limit, {
            botId: callerSess.botId,
            workstreamId: callerSess.workstreamId,
            includeArchived,
          });
        }
      } else {
        const targetBotId = explicitBotId ?? callerSess.botId;
        hits = ctx.orchestrator.searchHistory(query, limit, {
          ...(targetBotId ? { botId: targetBotId } : {}),
          ...(explicitWorkstreamId ? { workstreamId: explicitWorkstreamId } : {}),
          includeArchived,
        });
      }

      const useScopeAll = !isL0 && scope === "all" && !explicitBotId;
      const rawHybridHits = await ctx.services.knowledgeIndex.hybridSearch(
        query,
        skillBotTarget,
        {
          limit,
          ...(useScopeAll ? { scopeAll: true } : {}),
        },
      );
      const knowledgeHits: KnowledgeSearchHit[] =
        rawHybridHits.length > 0
          ? rawHybridHits.map((h) => ({
              kind: h.kind,
              name: h.name,
              score: h.score,
              ...(h.source ? { source: h.source } : {}),
              ...(h.path ? { path: h.path } : {}),
              ...(h.description ? { description: h.description } : {}),
              matchedTerms: h.matchedTerms,
              snippet: h.snippet,
              ...(h.referenceCount !== undefined && h.referenceCount > 0
                ? {
                    referenceCount: h.referenceCount,
                    ...(h.matchedReferences && h.matchedReferences.length > 0
                      ? { matchedReferences: h.matchedReferences.slice(0, 3) }
                      : {}),
                  }
                : {}),
            }))
          : ctx.knowledge.searchKnowledgeIndex(query, skillBotTarget, {
              limit,
              ...(useScopeAll ? { scopeAll: true } : {}),
            });
      const skillIndexByName = new Map(
        ctx.knowledge.listSkillIndex(useScopeAll ? undefined : skillBotTarget).map((entry) => [
          entry.name,
          entry,
        ]),
      );
      const skills: CompactSearchSkillItem[] = knowledgeHits
        .filter((h) => h.kind === "skill")
        .map((h) => {
          const indexEntry = skillIndexByName.get(h.name);
          const resolvedSource = indexEntry?.source ?? h.source;
          const refCount = h.referenceCount ?? indexEntry?.referenceCount ?? indexEntry?.references?.length;
          return {
            name: h.name,
            description: indexEntry?.description ?? h.description ?? h.snippet,
            path: indexEntry?.path ?? h.path ?? "",
            ...(resolvedSource ? { source: resolvedSource } : {}),
            ...(refCount !== undefined && refCount > 0 ? { referenceCount: refCount } : {}),
            ...(h.matchedReferences && h.matchedReferences.length > 0
              ? { matchedReferences: h.matchedReferences.slice(0, 3) }
              : {}),
            score: h.score,
            matchedTerms: h.matchedTerms,
          };
        });
      return compactKnowledgeSearchPayload({ scope, hits, skills, knowledgeHits });
    },
  );

  // L0: Progressive on-demand L3 skill & reference loader (supports `references/*.md`, aliases, query/section slicing, didYouMean)
  ctx.tools.registerTool(
    {
      name: "nous_knowledge_load_skill",
      description:
        "Load full SKILL.md body (+ scripts[] and references[]), a specific on-demand reference file (`reference`), or query/section-sliced excerpts (`query`, `section`) for large skills. Accepts `name`, `skillName`, `skill`, `skill_name`, or `skillId`.",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          skillName: { type: "string", description: "Optional alias for `name`." },
          skill: { type: "string", description: "Optional alias for `name`." },
          skill_name: { type: "string", description: "Optional alias for `name`." },
          skillId: { type: "string", description: "Optional alias for `name`." },
          reference: { type: "string" },
          query: {
            type: "string",
            description:
              "Optional query to return only the most relevant SKILL.md sections plus up to 2 top-matching references/*.md excerpts (<= 8192 bytes).",
          },
          section: {
            type: "string",
            description: "Optional heading/section filter to slice SKILL.md.",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const name =
        normalizeOptionalString(args.name) ??
        normalizeOptionalString(args.skillName) ??
        normalizeOptionalString(args.skill) ??
        normalizeOptionalString(args.skill_name) ??
        normalizeOptionalString(args.skillId) ??
        "";
      if (!name) {
        throw new Error('INVALID_ARGUMENT: Parameter "name" is required.');
      }
      const refPath = typeof args.reference === "string" ? args.reference.trim() : "";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const section = typeof args.section === "string" ? args.section.trim() : "";
      const target = ctx.services.knowledge.resolveSessionBotTarget(toolCtx.sessionId);
      if (!ctx.services.knowledge.isSkillAllowedForBotTarget(name, target)) {
        let skillExistsUnfiltered = false;
        try {
          skillExistsUnfiltered = Boolean(ctx.knowledge.loadSkill(name));
        } catch {
          // Skill exists on disk (e.g. failed guard) — keep FORBIDDEN_SKILL security boundary
          skillExistsUnfiltered = true;
        }
        if (skillExistsUnfiltered) {
          throw new Error(
            `FORBIDDEN_SKILL: Skill "${name}" is not enabled for this Bot's skill allowlist.`,
          );
        }
        const available = ctx.knowledge.listSkillIndex(target);
        const didYouMean = findClosestSkillNames(name, available, 3);
        return {
          found: false,
          name,
          ...(refPath ? { reference: refPath } : {}),
          didYouMean,
        };
      }
      const recordSkillLoadAttribution = (loadedName: string) => {
        try {
          const sess = ctx.orchestrator.getSession(toolCtx.sessionId);
          ctx.orchestrator.recordKnowledgeAttributionEvent({
            sessionId: toolCtx.sessionId,
            turnIndex: Math.max(1, sess?.turnCount ?? 1),
            botId: sess?.botId ?? null,
            itemKind: "skill",
            itemKey: loadedName,
            injectionMode: "skill_load",
          });
        } catch {
          // Best-effort attribution
        }
      };

      if (refPath) {
        const ref = ctx.knowledge.loadSkillReference(name, refPath, target);
        if (!ref) return { found: false, name, reference: refPath };
        recordSkillLoadAttribution(ref.skillName);
        return { found: true, name: ref.skillName, path: ref.path, content: ref.content };
      }
      const skill = ctx.knowledge.loadSkill(name, target);
      if (!skill) {
        const available = ctx.knowledge.listSkillIndex(target);
        const didYouMean = findClosestSkillNames(name, available, 3);
        return { found: false, name, didYouMean };
      }
      recordSkillLoadAttribution(skill.name);
      if (query || section) {
        const sliced = buildSlicedSkillPayload(skill, {
          query: query || undefined,
          section: section || undefined,
          loadRef: (rp) => ctx.knowledge.loadSkillReference(skill.name, rp, target),
        });
        return {
          found: true,
          name: skill.name,
          description: skill.description,
          body: sliced.body,
          scripts: skill.scripts,
          referenceCount: sliced.referenceCount,
          matchedReferences: sliced.matchedReferences,
          sliced: sliced.sliced,
          source: skill.source,
        };
      }
      return {
        found: true,
        name: skill.name,
        description: skill.description,
        body: skill.body,
        scripts: skill.scripts,
        references: skill.references,
        referenceCount: skill.references.length,
        source: skill.source,
      };
    },
  );

  // L0: Read-only status/progress/result query for a session, full root tree (rollover-safe), workstream peers,
  // and compact safe progress snapshots for same-bot sibling sessions (L1+ callers only).
  ctx.tools.registerTool(
    {
      name: "nous_session_status",
      description:
        "Read-only status, token usage, and latest summary for a specific sessionId or all sessions in the current root tree (survives Auto-Rollover) and active workstream. For L1+ callers inspecting another sibling session of the same botId outside the current tree/workstream, returns a compact safe progress snapshot without transcripts.",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
        },
      },
    },
    async (args, toolCtx) => {
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!caller) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const summarizeSession = (sessId: string) => {
        const s = ctx.orchestrator.getSession(sessId);
        if (!s) return null;
        const b = ctx.orchestrator.getBot(s.botId);
        const evts = ctx.orchestrator.listSessionEvents(s.id, { tail: 200 });
        const lastFinal = [...evts].reverse().find((e) => e.kind === "assistant_final");
        const lastErr = [...evts].reverse().find((e) => e.kind === "error");
        const lastSummary = lastFinal
          ? String((lastFinal.payload as { finalText?: string }).finalText ?? "").slice(0, 800)
          : lastErr
            ? `ERROR: ${String((lastErr.payload as { message?: string }).message ?? "")}`
            : null;
        return {
          sessionId: s.id,
          title: s.title,
          botId: s.botId,
          botName: b?.name ?? s.botId,
          nodeId: s.nodeId,
          parentSessionId: s.parentSessionId,
          rootSessionId: s.rootSessionId,
          workstreamId: s.workstreamId,
          stageTag: s.stageTag,
          contextMode: s.contextMode,
          projectId: s.projectId,
          worktreePath: s.worktreePath,
          branchName: s.branchName,
          status: s.status,
          turnCount: s.turnCount,
          stepCount: s.stepCount,
          totalInputTokens: s.totalInputTokens,
          totalOutputTokens: s.totalOutputTokens,
          lastSummary,
        };
      };

      const summarizeSameBotSibling = (s: SessionRecord) => {
        const isActive =
          s.status === "running" ||
          s.status === "awaiting_approval" ||
          s.status === "checkpointing";
        const pendingAsync = ctx.orchestrator.hasPendingAsyncContinuation(s.id);
        let activeToolName: string | null = null;
        let lastErrorCode: string | null = null;

        const evts = ctx.orchestrator.listSessionEvents(s.id, {
          tail: 50,
          excludeSubagentDetails: true,
        });
        const completedCallIds = new Set<string>();
        let sawToolResultWithoutId = false;

        for (let i = evts.length - 1; i >= 0; i--) {
          const ev = evts[i]!;
          const p = (ev.payload ?? {}) as Record<string, unknown>;
          if (!lastErrorCode && ev.kind === "error") {
            const code =
              typeof p.errorCode === "string" && p.errorCode.trim()
                ? p.errorCode.trim()
                : typeof p.code === "string" && p.code.trim()
                  ? p.code.trim()
                  : null;
            if (code) {
              lastErrorCode = redactSecrets(code).slice(0, 80);
            }
          }
          if (!isActive || activeToolName !== null) continue;
          if (ev.turnIndex < s.turnCount) continue;
          if (
            ev.kind === "assistant_final" ||
            ev.kind === "done" ||
            ev.kind === "error" ||
            ev.kind === "cancelled"
          ) {
            break;
          }
          if (ev.kind === "tool_result" || ev.kind === "tool_end") {
            const cid =
              typeof p.callId === "string"
                ? p.callId
                : typeof p.toolCallId === "string"
                  ? p.toolCallId
                  : "";
            if (cid) completedCallIds.add(cid);
            else sawToolResultWithoutId = true;
            continue;
          }
          if (ev.kind === "tool_call" || ev.kind === "tool_start") {
            const cid =
              typeof p.callId === "string"
                ? p.callId
                : typeof p.toolCallId === "string"
                  ? p.toolCallId
                  : "";
            if (cid ? !completedCallIds.has(cid) : !sawToolResultWithoutId) {
              const rawTool =
                typeof p.toolName === "string" && p.toolName.trim()
                  ? p.toolName.trim()
                  : typeof p.name === "string" && p.name.trim()
                    ? p.name.trim()
                    : "";
              if (rawTool) {
                activeToolName = redactSecrets(rawTool).slice(0, 80);
              }
            }
          }
        }

        let progressSummary: string;
        if (s.rolledOverTo) {
          progressSummary = `Rolled over to ${s.rolledOverTo}`;
        } else if (activeToolName) {
          progressSummary = `Running ${activeToolName} (turn ${s.turnCount}, step ${s.stepCount})`;
        } else if (s.latestPlan && s.latestPlan.entries.length > 0) {
          const total = s.latestPlan.entries.length;
          const completed = s.latestPlan.entries.filter((e) => e.status === "completed").length;
          const inProgress = s.latestPlan.entries.find((e) => e.status === "in_progress");
          const currentLabel = inProgress?.content
            ? redactSecrets(inProgress.content).trim().slice(0, 100)
            : "";
          progressSummary = currentLabel
            ? `Plan ${completed}/${total} completed (in progress: ${currentLabel})`
            : `Plan ${completed}/${total} completed`;
        } else if (pendingAsync.waiting) {
          progressSummary = `Waiting on async continuation (${pendingAsync.reason ?? "pending"})`;
        } else if (s.status === "awaiting_approval") {
          progressSummary = `Awaiting approval (turn ${s.turnCount}, step ${s.stepCount})`;
        } else if (s.status === "interrupted_unknown") {
          progressSummary = lastErrorCode
            ? `Interrupted (${lastErrorCode}) at turn ${s.turnCount}, step ${s.stepCount}`
            : `Interrupted at turn ${s.turnCount}, step ${s.stepCount}`;
        } else {
          progressSummary = `${s.status} (turn ${s.turnCount}, step ${s.stepCount})`;
        }

        return {
          scope: "same_bot_sibling" as const,
          sessionId: s.id,
          title: s.title ? redactSecrets(s.title).slice(0, 160) : null,
          botId: s.botId,
          status: s.status,
          stepCount: s.stepCount,
          turnCount: s.turnCount,
          activeToolName,
          progressSummary,
          updatedAt: s.updatedAt,
          rolledOverTo: s.rolledOverTo ?? null,
          hasPendingAsyncContinuation: pendingAsync.waiting,
        };
      };

      if (typeof args.sessionId === "string" && args.sessionId.trim()) {
        const targetId = args.sessionId.trim();
        const target = ctx.orchestrator.getSession(targetId);
        if (!target) {
          return { found: false };
        }
        // [BE-P0-5] Strictly verify caller belongs to the same root tree OR same non-null workstream;
        // for read-only status only, allow L1+ callers to inspect a compact non-sensitive progress
        // snapshot of another sibling session owned by the exact same botId.
        const sameRootTree = caller.rootSessionId === target.rootSessionId;
        const sameWorkstream =
          Boolean(caller.workstreamId) &&
          Boolean(target.workstreamId) &&
          caller.workstreamId === target.workstreamId;
        if (!sameRootTree && !sameWorkstream) {
          const sameBotL1Caller = caller.botId === target.botId && !toolCtx.isReadOnlyL0;
          if (sameBotL1Caller) {
            return { found: true, session: summarizeSameBotSibling(target) };
          }
          throw new Error(
            `FORBIDDEN_SESSION_SCOPE: Target session "${targetId}" is outside the caller's session tree (root=${caller.rootSessionId}) and workstream (${caller.workstreamId ?? "none"}).`,
          );
        }
        const summary = summarizeSession(target.id);
        return summary ? { found: true, session: summary } : { found: false };
      }
      const rootId = caller.rootSessionId;
      const treeSessions = ctx.orchestrator
        .listSessionsByRoot(rootId)
        .filter((s) => s.id !== toolCtx.sessionId);
      const workstreamSessions = caller.workstreamId
        ? ctx.orchestrator
            .listSessionsByWorkstream(caller.workstreamId)
            .filter((s) => s.id !== toolCtx.sessionId)
            .map((s) => summarizeSession(s.id))
            .filter(Boolean)
        : undefined;
      return {
        parentSessionId: toolCtx.sessionId,
        rootSessionId: rootId,
        ...(caller.workstreamId ? { workstreamId: caller.workstreamId } : {}),
        children: treeSessions.map((c) => summarizeSession(c.id)).filter(Boolean),
        ...(workstreamSessions !== undefined ? { workstreamSessions } : {}),
      };
    },
  );

  // L0: List configured Bots and their default Node online status (for multi-bot discovery)
  ctx.tools.registerTool(
    {
      name: "nous_bot_list",
      description:
        "Read-only list of all configured Bots (id, name, slug, description, defaultProjectId, defaultNodeId, nodeStatus, defaultProvider, defaultModel, defaultEffort, permissionPolicy, acpPermissionPolicy, homeDir, enabledSkills, skillPacks).",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    async (_args, toolCtx) => {
      const nodesById = new Map(ctx.orchestrator.listNodes().map((n) => [n.id, n]));
      // [BE-NEW-P1-3] Strict L0 isolation: return ONLY caller's own Bot with minimal redacted fields
      if (toolCtx.permissionLevel === "L0") {
        const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
        const ownBot = caller ? ctx.orchestrator.getBot(caller.botId) : null;
        if (!ownBot) {
          return { bots: [] };
        }
        return {
          bots: [
            {
              id: ownBot.id,
              name: ownBot.name,
              slug: ownBot.slug,
              status: nodesById.get(ownBot.defaultNodeId)?.status ?? "unknown",
            },
          ],
        };
      }
      const bots = ctx.orchestrator.listBots().map((b) => {
        let description: string | null = b.description?.trim() || null;
        if (!description) {
          try {
            const soulMd = ctx.knowledge.readSoul(ctx.services.knowledge.botKnowledgeTarget(b));
            description = extractFirstNonHeadingParagraph(soulMd, 240);
          } catch {
            description = null;
          }
        } else if (description.length > 240) {
          description = `${description.slice(0, 239).trimEnd()}…`;
        }
        return {
          id: b.id,
          name: b.name,
          slug: b.slug,
          description,
          defaultProjectId: b.defaultProjectId ?? null,
          defaultNodeId: b.defaultNodeId,
          nodeStatus: nodesById.get(b.defaultNodeId)?.status ?? "unknown",
          defaultProvider: b.defaultProvider,
          defaultModel: b.defaultModel,
          defaultEffort: b.defaultEffort,
          permissionPolicy: b.permissionPolicy,
          acpPermissionPolicy: b.acpPermissionPolicy ?? null,
          homeDir: b.homeDir,
          enabledSkills: b.enabledSkills,
          skillPacks: b.skillPacks,
          toolGroups: b.toolGroups ?? null,
        };
      });
      return { bots };
    },
  );

  // L1: Propose a new skill/invariant draft (never writes to Knowledge repo without owner approval!)
  ctx.tools.registerTool(
    {
      name: "nous_knowledge_propose_draft",
      description:
        "Propose a skill_draft, invariant, or bot_blueprint draft for owner review and Git commit.",
      level: "L1",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["skill", "invariant", "bot_blueprint"] },
          title: { type: "string" },
          contentMd: { type: "string" },
        },
        required: ["kind", "title", "contentMd"],
      },
    },
    async (args, toolCtx) => {
      const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
      if (rawKind !== "skill" && rawKind !== "invariant" && rawKind !== "bot_blueprint") {
        throw new Error(
          `INVALID_DRAFT_KIND: kind must be one of "skill", "invariant", or "bot_blueprint" (got "${rawKind}")`,
        );
      }
      const title = String(args.title ?? "untitled").trim() || "untitled";
      const contentMd = String(args.contentMd ?? "");
      assertNoSecrets(title);
      assertNoSecrets(contentMd);
      const draft = ctx.orchestrator.createSkillDraft({
        kind: rawKind,
        sourceSession: toolCtx.sessionId,
        title,
        contentMd,
      });
      ctx.services.knowledge.pushDraftCardToBoundChannels(toolCtx.sessionId, draft);
      return { draftId: draft.id, status: draft.status };
    },
  );
}
