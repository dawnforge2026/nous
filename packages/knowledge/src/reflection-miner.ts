import { createHash } from "node:crypto";
import {
  compileSafeRegex,
  type MemoryCardDetail,
  type SkillDraft,
  type SkillIndexEntry,
  type SkillSeed,
} from "@nous/protocol";
import { computeBilingualTokenSimilarity } from "./hybrid-search.js";
import { tokenizeBilingualText } from "./search.js";

const MS_PER_DAY = 86_400_000;
const SEED_SIMILARITY_THRESHOLD = 0.35;
const CORRECTION_SIMILARITY_THRESHOLD = 0.35;
const DEAD_WEIGHT_MIN_INJECTIONS = 10;
const DEAD_WEIGHT_STALE_DAYS = 30;

export interface ReflectionToolErrorEntry {
  sessionId: string;
  botId?: string | null;
  toolName?: string;
  errorText: string;
  createdAt: number;
}

export interface ReflectionUserCorrectionEntry {
  sessionId: string;
  botId?: string | null;
  promptText: string;
  turnIndex?: number;
  createdAt: number;
}

export interface ReflectionMemoryUtilityEntry {
  card: MemoryCardDetail;
  totalInjections: number;
  helped: number;
  errorPrevented: number;
  userCorrected: number;
  lastUsedAt: number | null;
}

export type ReflectionClusterKind =
  | "recurring_error"
  | "skill_seed_cluster"
  | "repeated_correction"
  | "mature_pitfall_promotion"
  | "dead_weight_memory";

export interface ReflectionCluster {
  id: string;
  kind: ReflectionClusterKind;
  title: string;
  summary: string;
  fingerprint: string;
  sessionIds: string[];
  botIds: string[];
  suggestedDraftKind: "skill" | "invariant" | "prune";
  suggestedDraftMode: "new" | "patch";
  targetSkillName?: string;
  seedIds?: string[];
  samples: string[];
  memoryCardRef?: {
    scope: MemoryCardDetail["scope"];
    scopeId: string | null;
    category: MemoryCardDetail["category"];
    key: string;
  };
}

export interface ReflectionMiningInput {
  minClusterSessions?: number;
  nowMs?: number;
  skillSeeds: readonly SkillSeed[];
  toolErrorsBySession: readonly ReflectionToolErrorEntry[];
  userCorrectionsBySession: readonly ReflectionUserCorrectionEntry[];
  memoryCardsWithUtility: readonly ReflectionMemoryUtilityEntry[];
  existingSkills: readonly SkillIndexEntry[];
  existingPitfalls?: readonly MemoryCardDetail[];
  rejectedDrafts?: readonly Pick<SkillDraft, "id" | "title" | "contentMd" | "status" | "kind">[];
}

export interface ReflectionMiningResult {
  clusters: ReflectionCluster[];
  countsByKind: Record<ReflectionClusterKind, number>;
}

/**
 * Deterministically normalizes an error message into a cross-session fingerprint by removing
 * volatile paths, UUIDs, session IDs, hex addresses, line numbers, and timestamps.
 */
export function normalizeErrorFingerprint(rawError: string, toolName?: string): string {
  const cleaned = rawError
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" ")
    .replace(/(?:\/Users\/|\/home\/)[^\s:'"`]+/gi, "<user_path>")
    .replace(/[A-Za-z]:\\Users\\[^\s:'"`]+/gi, "<user_path>")
    .replace(/\/tmp\/[^\s:'"`]+/gi, "<tmp_path>")
    .replace(/\bsess_[a-f0-9]{4,}\b/gi, "<session>")
    .replace(/\bbrain\/[0-9a-f-]{8,}\b/gi, "<brain_dir>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]{4,}\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hash>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<ts>")
    .replace(/:\d+(?::\d+)?\b/g, ":<line>")
    .replace(/\b\d{4,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  const prefix = toolName?.trim() ? `${toolName.trim().toLowerCase()}:` : "";
  return `${prefix}${cleaned}`.slice(0, 220);
}

function stableClusterId(kind: ReflectionClusterKind, fingerprint: string): string {
  const hash = createHash("sha256").update(`${kind}:${fingerprint}`).digest("hex").slice(0, 10);
  return `cl_${kind.slice(0, 6)}_${hash}`;
}

function matchesExistingPitfallOrSkill(
  sampleError: string,
  fingerprint: string,
  existingPitfalls: readonly MemoryCardDetail[],
  existingSkills: readonly SkillIndexEntry[],
): boolean {
  for (const card of existingPitfalls) {
    for (const pat of card.triggers?.errorRegex ?? []) {
      const re = compileSafeRegex(pat, "i");
      if (re && re.test(sampleError)) return true;
    }
    const sim = computeBilingualTokenSimilarity(
      fingerprint,
      `${card.key} ${card.summary} ${card.content.slice(0, 200)}`,
    );
    if (sim >= 0.55) return true;
  }

  for (const skill of existingSkills) {
    for (const pat of skill.triggers?.errorPatterns ?? []) {
      const re = compileSafeRegex(pat, "i");
      if (re && re.test(sampleError)) return true;
    }
    const sim = computeBilingualTokenSimilarity(
      fingerprint,
      `${skill.name} ${skill.description}`,
    );
    if (sim >= 0.65) return true;
  }

  return false;
}

function findBestMatchingExistingSkill(
  text: string,
  existingSkills: readonly SkillIndexEntry[],
): SkillIndexEntry | null {
  let best: { skill: SkillIndexEntry; sim: number } | null = null;
  for (const sk of existingSkills) {
    if (sk.source === "external") continue;
    const skText = [
      sk.name,
      sk.description,
      ...(sk.triggers?.keywords ?? []),
      ...(sk.triggers?.commands ?? []),
    ].join(" ");
    const sim = computeBilingualTokenSimilarity(text, skText);
    if (sim >= 0.45 && (!best || sim > best.sim)) {
      best = { skill: sk, sim };
    }
  }
  return best?.skill ?? null;
}

function isAlreadyCoveredByDraft(
  text: string,
  drafts: readonly Pick<SkillDraft, "id" | "title" | "contentMd" | "status" | "kind">[],
): boolean {
  for (const d of drafts) {
    const sim = computeBilingualTokenSimilarity(text, `${d.title} ${d.contentMd.slice(0, 300)}`);
    if (sim >= 0.72) return true;
  }
  return false;
}

function parseYmdToMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure 0-LLM deterministic Cross-Session Reflection Miner (Engine 4B):
 * Mines high-signal cross-session patterns from bounded lookback evidence across 5 categories:
 * 1. `recurring_error`: normalized error fingerprint across >= minClusterSessions with no existing pitfall/skill.
 * 2. `skill_seed_cluster`: open `skill_seeds` clustering across >= minClusterSessions (bilingual similarity >= 0.35).
 * 3. `repeated_correction`: user-correction cues clustering across >= minClusterSessions.
 * 4. `mature_pitfall_promotion`: existing pitfall cards with high proven utility or >= 3 corroborating evidences.
 * 5. `dead_weight_memory`: injected >= 10 times with 0 helped, or zero-hit stale (>30d) non-pinned cards.
 */
export function mineReflectionClusters(input: ReflectionMiningInput): ReflectionMiningResult {
  const minSessions = Math.max(2, Math.trunc(input.minClusterSessions ?? 2));
  const nowMs = input.nowMs ?? Date.now();
  const existingPitfalls =
    input.existingPitfalls ??
    input.memoryCardsWithUtility
      .map((m) => m.card)
      .filter((c) => c.category === "pitfall");
  const rejectedDrafts = input.rejectedDrafts ?? [];

  const clusters: ReflectionCluster[] = [];

  // 1. recurring_error
  const errorGroups = new Map<
    string,
    {
      sessions: Set<string>;
      bots: Set<string>;
      samples: string[];
      toolName?: string;
    }
  >();
  for (const err of input.toolErrorsBySession) {
    const raw = err.errorText.trim();
    if (!raw) continue;
    const fp = normalizeErrorFingerprint(raw, err.toolName);
    if (!fp || fp.length < 8) continue;
    let group = errorGroups.get(fp);
    if (!group) {
      group = { sessions: new Set(), bots: new Set(), samples: [], toolName: err.toolName };
      errorGroups.set(fp, group);
    }
    group.sessions.add(err.sessionId);
    if (err.botId?.trim()) group.bots.add(err.botId.trim());
    if (group.samples.length < 5) {
      group.samples.push(raw.slice(0, 400));
    }
  }

  for (const [fp, group] of errorGroups) {
    if (group.sessions.size < minSessions) continue;
    const firstSample = group.samples[0] ?? fp;
    if (matchesExistingPitfallOrSkill(firstSample, fp, existingPitfalls, input.existingSkills)) {
      continue;
    }
    if (isAlreadyCoveredByDraft(fp, rejectedDrafts)) {
      continue;
    }
    const targetSkill = findBestMatchingExistingSkill(fp, input.existingSkills);
    clusters.push({
      id: stableClusterId("recurring_error", fp),
      kind: "recurring_error",
      title: `Recurring error: ${fp.slice(0, 72)}`,
      summary: `Observed across ${group.sessions.size} distinct sessions without an existing pitfall or skill guard.`,
      fingerprint: fp,
      sessionIds: [...group.sessions].sort(),
      botIds: [...group.bots].sort(),
      suggestedDraftKind: "skill",
      suggestedDraftMode: targetSkill ? "patch" : "new",
      ...(targetSkill ? { targetSkillName: targetSkill.name } : {}),
      samples: group.samples,
    });
  }

  // 2. skill_seed_cluster (open seeds clustering across >= minClusterSessions)
  const openSeeds = input.skillSeeds.filter((s) => s.status === "open");
  const seedBuckets: Array<{
    seeds: SkillSeed[];
    repText: string;
    sessions: Set<string>;
    bots: Set<string>;
  }> = [];

  for (const seed of openSeeds) {
    const seedText = [
      seed.title,
      seed.problem,
      ...seed.domainTags,
      ...seed.steps.slice(0, 4),
    ].join(" ");
    let matchedBucket: (typeof seedBuckets)[number] | null = null;
    let bestSim = 0;

    for (const bucket of seedBuckets) {
      const sim = computeBilingualTokenSimilarity(seedText, bucket.repText);
      const tagOverlap = seed.domainTags.some((t) =>
        bucket.seeds.some((bs) => bs.domainTags.includes(t)),
      );
      const effectiveSim = tagOverlap ? Math.min(1, sim + 0.12) : sim;
      if (effectiveSim >= SEED_SIMILARITY_THRESHOLD && effectiveSim > bestSim) {
        bestSim = effectiveSim;
        matchedBucket = bucket;
      }
    }

    if (matchedBucket) {
      matchedBucket.seeds.push(seed);
      matchedBucket.sessions.add(seed.sourceSession);
      if (seed.botId?.trim()) matchedBucket.bots.add(seed.botId.trim());
    } else {
      const bots = new Set<string>();
      if (seed.botId?.trim()) bots.add(seed.botId.trim());
      seedBuckets.push({
        seeds: [seed],
        repText: seedText,
        sessions: new Set([seed.sourceSession]),
        bots,
      });
    }
  }

  for (const bucket of seedBuckets) {
    if (bucket.sessions.size < minSessions) continue;
    const lead = bucket.seeds[0]!;
    const combinedText = bucket.seeds
      .map((s) => `${s.title} ${s.problem} ${s.domainTags.join(" ")}`)
      .join(" ");
    if (isAlreadyCoveredByDraft(combinedText, rejectedDrafts)) continue;
    const targetSkill = findBestMatchingExistingSkill(combinedText, input.existingSkills);
    const fp = tokenizeBilingualText(lead.title).tokens.slice(0, 8).join("-") || lead.id;

    clusters.push({
      id: stableClusterId("skill_seed_cluster", fp),
      kind: "skill_seed_cluster",
      title: lead.title,
      summary: `${bucket.seeds.length} reusable procedure seeds across ${bucket.sessions.size} sessions.`,
      fingerprint: fp,
      sessionIds: [...bucket.sessions].sort(),
      botIds: [...bucket.bots].sort(),
      suggestedDraftKind: "skill",
      suggestedDraftMode: targetSkill ? "patch" : "new",
      ...(targetSkill ? { targetSkillName: targetSkill.name } : {}),
      seedIds: bucket.seeds.map((s) => s.id),
      samples: bucket.seeds.slice(0, 5).map(
        (s) => `${s.title}: ${s.problem} | Steps: ${s.steps.join(" -> ")}`,
      ),
    });
  }

  // 3. repeated_correction
  const correctionBuckets: Array<{
    entries: ReflectionUserCorrectionEntry[];
    repText: string;
    sessions: Set<string>;
    bots: Set<string>;
  }> = [];

  for (const corr of input.userCorrectionsBySession) {
    const clean = corr.promptText.trim();
    if (clean.length < 6) continue;
    let matched: (typeof correctionBuckets)[number] | null = null;
    let bestSim = 0;

    for (const bucket of correctionBuckets) {
      const sim = computeBilingualTokenSimilarity(clean, bucket.repText);
      if (sim >= CORRECTION_SIMILARITY_THRESHOLD && sim > bestSim) {
        bestSim = sim;
        matched = bucket;
      }
    }

    if (matched) {
      matched.entries.push(corr);
      matched.sessions.add(corr.sessionId);
      if (corr.botId?.trim()) matched.bots.add(corr.botId.trim());
    } else {
      const bots = new Set<string>();
      if (corr.botId?.trim()) bots.add(corr.botId.trim());
      correctionBuckets.push({
        entries: [corr],
        repText: clean,
        sessions: new Set([corr.sessionId]),
        bots,
      });
    }
  }

  for (const bucket of correctionBuckets) {
    if (bucket.sessions.size < minSessions) continue;
    const lead = bucket.entries[0]!.promptText.trim();
    if (isAlreadyCoveredByDraft(lead, rejectedDrafts)) continue;
    const fp = tokenizeBilingualText(lead).tokens.slice(0, 8).join("-") || "correction";
    clusters.push({
      id: stableClusterId("repeated_correction", fp),
      kind: "repeated_correction",
      title: `Repeated correction: ${lead.slice(0, 72)}`,
      summary: `User repeated similar guidance/correction across ${bucket.sessions.size} sessions.`,
      fingerprint: fp,
      sessionIds: [...bucket.sessions].sort(),
      botIds: [...bucket.bots].sort(),
      suggestedDraftKind: "invariant",
      suggestedDraftMode: "new",
      samples: bucket.entries.slice(0, 5).map((e) => e.promptText.trim().slice(0, 300)),
    });
  }

  // 4. mature_pitfall_promotion & 5. dead_weight_memory
  for (const item of input.memoryCardsWithUtility) {
    const { card } = item;
    const cardRef = {
      scope: card.scope,
      scopeId: card.scopeId,
      category: card.category,
      key: card.key,
    };
    const cardIdent = `${card.scope}:${card.scopeId ?? ""}:${card.category}/${card.key}`;

    if (card.category === "pitfall") {
      const provenHelp = item.helped + item.errorPrevented;
      const evidenceCount = card.evidence?.length ?? 0;
      if (provenHelp >= 3 || evidenceCount >= 3) {
        const cardText = `${card.key} ${card.summary} ${card.content.slice(0, 260)}`;
        const alreadyDrafted = isAlreadyCoveredByDraft(cardText, rejectedDrafts);
        const alreadySkill = input.existingSkills.some(
          (sk) =>
            computeBilingualTokenSimilarity(cardText, `${sk.name} ${sk.description}`) >= 0.72,
        );
        if (!alreadyDrafted && !alreadySkill) {
          const sessions = [
            ...new Set(
              [
                ...(card.evidence ?? []).map((e) => e.session),
                ...(card.sourceSession ? [card.sourceSession] : []),
              ].filter(Boolean),
            ),
          ];
          clusters.push({
            id: stableClusterId("mature_pitfall_promotion", cardIdent),
            kind: "mature_pitfall_promotion",
            title: `Promote pitfall: ${card.key}`,
            summary: `Pitfall card "${card.key}" has proven utility (helped=${item.helped}, prevented=${item.errorPrevented}, evidence=${evidenceCount}).`,
            fingerprint: cardIdent,
            sessionIds: sessions.length > 0 ? sessions : ["memory_promotion"],
            botIds: card.scope === "bot" && card.scopeId ? [card.scopeId] : [],
            suggestedDraftKind: "invariant",
            suggestedDraftMode: "new",
            samples: [`${card.summary}\n${card.content.slice(0, 400)}`],
            memoryCardRef: cardRef,
          });
        }
      }
    }

    // Dead-weight detection (never prune pinned cards)
    if (!card.pinned) {
      const highInjectZeroHelp =
        item.totalInjections >= DEAD_WEIGHT_MIN_INJECTIONS && item.helped === 0;
      const updatedMs = parseYmdToMs(card.updatedAt);
      const ageDays =
        updatedMs !== null ? Math.floor((nowMs - updatedMs) / MS_PER_DAY) : 0;
      const zeroHitStale =
        card.hitCount === 0 && item.totalInjections === 0 && ageDays > DEAD_WEIGHT_STALE_DAYS;

      if (highInjectZeroHelp || zeroHitStale) {
        clusters.push({
          id: stableClusterId("dead_weight_memory", cardIdent),
          kind: "dead_weight_memory",
          title: `Dead-weight memory: ${card.category}/${card.key}`,
          summary: highInjectZeroHelp
            ? `Injected ${item.totalInjections} times with 0 helped outcomes.`
            : `Zero hits and unreferenced for ${ageDays} days.`,
          fingerprint: cardIdent,
          sessionIds: card.sourceSession ? [card.sourceSession] : [],
          botIds: card.scope === "bot" && card.scopeId ? [card.scopeId] : [],
          suggestedDraftKind: "prune",
          suggestedDraftMode: "new",
          samples: [card.summary],
          memoryCardRef: cardRef,
        });
      }
    }
  }

  // Sort deterministically: actionable clusters first (seeds, recurring errors, mature pitfalls, repeated corrections, dead weight)
  const kindOrder: Record<ReflectionClusterKind, number> = {
    skill_seed_cluster: 0,
    recurring_error: 1,
    mature_pitfall_promotion: 2,
    repeated_correction: 3,
    dead_weight_memory: 4,
  };
  clusters.sort(
    (a, b) =>
      kindOrder[a.kind] - kindOrder[b.kind] ||
      b.sessionIds.length - a.sessionIds.length ||
      a.id.localeCompare(b.id),
  );

  const countsByKind: Record<ReflectionClusterKind, number> = {
    recurring_error: 0,
    skill_seed_cluster: 0,
    repeated_correction: 0,
    mature_pitfall_promotion: 0,
    dead_weight_memory: 0,
  };
  for (const cl of clusters) {
    countsByKind[cl.kind] += 1;
  }

  return { clusters, countsByKind };
}
