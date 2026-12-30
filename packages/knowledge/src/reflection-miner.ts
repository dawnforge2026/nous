import { createHash } from "node:crypto";
import {
  compileSafeRegex,
  type MemoryCardDetail,
  type SkillDraft,
  type SkillIndexEntry,
  type SkillSeed,
} from "@nous/protocol";
import { computeBilingualTokenSimilarity, extractCanonicalEntities } from "./hybrid-search.js";
import { tokenizeBilingualText } from "./search.js";

const MS_PER_DAY = 86_400_000;
const SEED_SIMILARITY_THRESHOLD = 0.35;
const CORRECTION_SIMILARITY_THRESHOLD = 0.35;
const DEAD_WEIGHT_MIN_INJECTIONS = 10;
const DEAD_WEIGHT_STALE_DAYS = 30;

const EXCEPTION_CLASS_PREFIXES = new Set([
  "error",
  "err",
  "typeerror",
  "syntaxerror",
  "referenceerror",
  "rangeerror",
  "sqliteerror",
  "fetcherror",
  "parsererror",
  "rpcerror",
  "guardrailerror",
]);

const LOW_INFO_ERROR_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "file",
  "path",
  "does",
  "not",
  "no",
  "such",
  "or",
  "error",
  "err",
  "failed",
  "failure",
  "code",
  "exit",
  "exited",
  "command",
  "process",
  "found",
  "exist",
  "exists",
  "open",
  "stat",
  "lstat",
  "read",
  "access",
  "scandir",
  "directory",
  "cannot",
  "could",
  "unable",
  "line",
  "at",
  "in",
  "on",
  "of",
  "to",
  "by",
  "is",
  "was",
  "be",
  "a",
  "an",
  "it",
]);

const BARE_GENERIC_ERROR_RE =
  /^(?:error:\s*)?(?:enoent(?:[:,\s-]+(?:no such file or directory|file does not exist))?|file does not exist|no such file or directory|(?:file |path |directory |command )?not found|(?:command |process )?exited with code \d+|exit code \d+|(?:request |operation )?(?:timeout|timed out)|(?:operation |request )?aborted|(?:eacces[:,\s-]+)?permission denied)(?:[.,;:\s]+(?:open|stat|lstat|access|read|scandir)\b)?(?:\s*['"`]?<[^>]+>['"`]?)?\.?$/i;

const GENERIC_TECH_STOPWORDS = new Set([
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
  "memory",
  "skill",
  "skills",
  "draft",
  "rule",
  "rules",
  "invariant",
  "invariants",
  "pitfall",
  "pitfalls",
  "verified",
  "verified_at",
  "config",
  "check",
  "build",
  "test",
  "tests",
  "script",
  "file",
  "files",
  "command",
  "commands",
  "session",
  "sessions",
  "default",
  "defaults",
  "update",
  "status",
  "token",
  "system",
  "prompt",
  "local",
  "remote",
  "output",
  "input",
  "value",
  "return",
  "please",
  "remember",
  "note",
  "notes",
  "step",
  "steps",
  "guide",
  "usage",
  "description",
  "name",
  "triggers",
  "keywords",
  "http",
  "https",
  "json",
  "yaml",
  "markdown",
  "inv",
  "run",
  "use",
  "set",
  "add",
  "fix",
  "new",
  "patch",
  "all",
  "any",
  "only",
  "instead",
  "avoid",
  "keep",
  "ensure",
]);

const ISO_DATE_SLUG_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPOUND_SLUG_RE = /\b[a-z][a-z0-9]*(?:[-_./:][a-z0-9]+)+\b/gi;

export interface ReflectionToolErrorEntry {
  sessionId: string;
  botId?: string | null;
  toolName?: string;
  errorText: string;
  contextCue?: string;
  recoveredInTurn?: boolean;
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
  /** Optional distinct real session IDs observed via attribution events for this memory card. */
  sessionIds?: readonly string[];
}

export interface ReflectionExistingInvariantRef {
  id: string;
  rule: string;
  scope?: string;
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
  sourceMemoryCardKey?: string;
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
  existingInvariants?: readonly ReflectionExistingInvariantRef[];
  rejectedDrafts?: readonly Pick<
    SkillDraft,
    "id" | "title" | "contentMd" | "status" | "kind" | "qualityReport"
  >[];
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

/**
 * Returns `true` when a normalized error fingerprint lacks actionable diagnostic signal
 * (e.g. bare "file does not exist", "enoent", "command exited with code 1", "timeout",
 * "aborted", bare "permission denied", or < 3 informative non-stopword/non-placeholder tokens).
 */
export function isLowInformationErrorFingerprint(fingerprint: string): boolean {
  let body = fingerprint.trim().toLowerCase();
  if (!body) return true;

  // Strip optional leading `toolName:` prefix (keeping exception class prefixes like `sqliteerror:`)
  const prefixMatch = /^([a-z0-9_.-]+):(.*)$/.exec(body);
  if (prefixMatch?.[1] && prefixMatch[2] !== undefined && !EXCEPTION_CLASS_PREFIXES.has(prefixMatch[1])) {
    body = prefixMatch[2].trim();
  }
  if (!body) return true;

  if (BARE_GENERIC_ERROR_RE.test(body)) {
    return true;
  }

  // Strip `<placeholder>` tokens and count remaining informative non-stopword tokens
  const withoutPlaceholders = body.replace(/<[a-z0-9_]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!withoutPlaceholders || BARE_GENERIC_ERROR_RE.test(withoutPlaceholders)) {
    return true;
  }

  const { asciiTokens, cjkShingles } = tokenizeBilingualText(withoutPlaceholders);
  const informative = new Set<string>();
  for (const tok of asciiTokens) {
    const clean = tok.trim().toLowerCase();
    if (clean.length < 2) continue;
    if (/^\d+$/.test(clean)) continue;
    if (LOW_INFO_ERROR_STOPWORDS.has(clean)) continue;
    informative.add(clean);
  }
  for (const cjk of cjkShingles) {
    if (cjk.length >= 2) informative.add(cjk);
  }

  return informative.size < 3;
}

function extractDistinctiveTechnicalEntities(text: string): {
  tokens: Set<string>;
  compoundSlugs: Set<string>;
} {
  const tokens = new Set<string>();
  const compoundSlugs = new Set<string>();
  const lower = text.toLowerCase();

  // Extract compound technical slugs (hyphenated/underscored/dotted/slashed identifiers)
  const matches = lower.matchAll(COMPOUND_SLUG_RE);
  for (const m of matches) {
    const raw = m[0];
    if (!raw || ISO_DATE_SLUG_RE.test(raw)) continue;
    const slug = raw.startsWith("inv-") && raw.length > 6 ? raw.slice(4) : raw;
    if (GENERIC_TECH_STOPWORDS.has(slug)) continue;
    if (slug.length >= 5) {
      compoundSlugs.add(slug);
      tokens.add(slug);
    }
    for (const part of slug.split(/[-_./:]+/)) {
      if (part.length >= 3 && !/^\d+$/.test(part) && !GENERIC_TECH_STOPWORDS.has(part)) {
        tokens.add(part);
      }
    }
  }

  // Extract canonical ASCII technical entities (excluding CJK shingles and generic stopwords)
  for (const ent of extractCanonicalEntities(text, 32)) {
    if (!/^[a-z0-9._:/-]+$/.test(ent)) continue;
    if (/^\d+$/.test(ent) || ISO_DATE_SLUG_RE.test(ent)) continue;
    const norm = ent.startsWith("inv-") && ent.length > 6 ? ent.slice(4) : ent;
    if (norm.length < 3 || GENERIC_TECH_STOPWORDS.has(norm)) continue;
    tokens.add(norm);
    if (norm.length >= 5 && /[-_./:]/.test(norm)) {
      compoundSlugs.add(norm);
    }
  }

  return { tokens, compoundSlugs };
}

/**
 * Cross-lingual canonical technical entity/slug overlap check (e.g. Chinese memory card vs
 * English draft sharing technical identifiers like `sqlite-wal-lock`, `busy_timeout`, `buildx`, `qemu`).
 */
export function hasCrossLingualTechnicalOverlap(textA: string, textB: string): boolean {
  const a = extractDistinctiveTechnicalEntities(textA);
  const b = extractDistinctiveTechnicalEntities(textB);
  if (a.tokens.size === 0 || b.tokens.size === 0) return false;

  let sharedTokens = 0;
  for (const tok of a.tokens) {
    if (b.tokens.has(tok)) sharedTokens += 1;
  }
  if (sharedTokens === 0) return false;

  let sharedSpecificCompound = false;
  for (const slug of a.compoundSlugs) {
    if (b.compoundSlugs.has(slug) && slug.length >= 10) {
      sharedSpecificCompound = true;
      break;
    }
  }
  if (sharedSpecificCompound && sharedTokens >= 2) {
    return true;
  }

  const minSize = Math.min(a.tokens.size, b.tokens.size);
  return sharedTokens >= 2 && sharedTokens / minSize >= 0.5;
}

function isRealSessionId(raw: string | null | undefined): boolean {
  const clean = (raw ?? "").trim();
  if (!clean) return false;
  if (
    clean === "memory_promotion" ||
    clean === "sleep_reflection" ||
    clean === "manual" ||
    clean.startsWith("ephem_")
  ) {
    return false;
  }
  return true;
}

function buildCanonicalMemoryCardKey(card: MemoryCardDetail): string {
  const scopeId = card.scope === "global" ? "" : (card.scopeId ?? "").trim();
  return `${card.scope}:${scopeId}:${card.category}:${card.key}`;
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
  const textLower = text.toLowerCase();
  let best: { skill: SkillIndexEntry; score: number } | null = null;
  for (const sk of existingSkills) {
    if (sk.source === "external") continue;
    const skText = [
      sk.name,
      sk.description,
      ...(sk.triggers?.keywords ?? []),
      ...(sk.triggers?.commands ?? []),
    ].join(" ");
    const sim = computeBilingualTokenSimilarity(text, skText);
    const nameMatched = sk.name.length >= 6 && textLower.includes(sk.name.toLowerCase());
    let triggerHits = 0;
    for (const kw of sk.triggers?.keywords ?? []) {
      const clean = kw.trim().toLowerCase();
      if (clean.length >= 4 && textLower.includes(clean)) triggerHits += 1;
    }
    for (const cmd of sk.triggers?.commands ?? []) {
      const clean = cmd.trim().toLowerCase();
      if (clean.length >= 4 && textLower.includes(clean)) triggerHits += 1;
    }
    const score = Math.max(
      sim,
      nameMatched ? 0.55 + sim * 0.2 : 0,
      triggerHits >= 2 ? 0.5 + Math.min(0.3, triggerHits * 0.05) + sim * 0.2 : 0,
    );
    if (score >= 0.45 && (!best || score > best.score)) {
      best = { skill: sk, score };
    }
  }
  return best?.skill ?? null;
}

function isAlreadyCoveredByDraft(
  candidate: {
    text: string;
    fingerprint?: string;
    sourceMemoryCardKey?: string;
  },
  drafts: readonly Pick<
    SkillDraft,
    "id" | "title" | "contentMd" | "status" | "kind" | "qualityReport"
  >[],
): boolean {
  for (const d of drafts) {
    if (d.status !== "rejected" && d.status !== "proposed") continue;
    if (
      candidate.fingerprint &&
      d.qualityReport?.clusterFingerprint &&
      d.qualityReport.clusterFingerprint === candidate.fingerprint
    ) {
      return true;
    }
    if (
      candidate.sourceMemoryCardKey &&
      d.qualityReport?.sourceMemoryCardKey &&
      d.qualityReport.sourceMemoryCardKey === candidate.sourceMemoryCardKey
    ) {
      return true;
    }
    const draftText = `${d.title} ${d.contentMd.slice(0, 300)}`;
    const sim = computeBilingualTokenSimilarity(candidate.text, draftText);
    if (sim >= 0.72) return true;
    if (hasCrossLingualTechnicalOverlap(candidate.text, draftText)) return true;
  }
  return false;
}

function isAlreadyCoveredByInvariant(
  text: string,
  existingInvariants: readonly ReflectionExistingInvariantRef[],
  candidateSlug?: string,
): boolean {
  const normCandidateSlug = (candidateSlug ?? "").trim().toLowerCase().replace(/^inv-/, "");
  for (const inv of existingInvariants) {
    const normInvId = inv.id.trim().toLowerCase();
    const normInvSlug = normInvId.replace(/^inv-/, "");
    if (
      normCandidateSlug &&
      normCandidateSlug.length >= 3 &&
      (normCandidateSlug === normInvId || normCandidateSlug === normInvSlug)
    ) {
      return true;
    }
    const invText = `${inv.id} ${inv.rule}`;
    if (computeBilingualTokenSimilarity(text, invText) >= 0.72) {
      return true;
    }
    if (hasCrossLingualTechnicalOverlap(text, invText)) {
      return true;
    }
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
  const existingInvariants = input.existingInvariants ?? [];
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
    if (!fp || fp.length < 8 || isLowInformationErrorFingerprint(fp)) continue;
    let group = errorGroups.get(fp);
    if (!group) {
      group = { sessions: new Set(), bots: new Set(), samples: [], toolName: err.toolName };
      errorGroups.set(fp, group);
    }
    group.sessions.add(err.sessionId);
    if (err.botId?.trim()) group.bots.add(err.botId.trim());
    if (group.samples.length < 5) {
      const ctxParts: string[] = [];
      if (err.toolName?.trim()) ctxParts.push(`tool=${err.toolName.trim()}`);
      if (err.contextCue?.trim()) ctxParts.push(`target=${err.contextCue.trim().slice(0, 100)}`);
      if (err.recoveredInTurn !== undefined) {
        ctxParts.push(`recovered=${err.recoveredInTurn ? "yes" : "no"}`);
      }
      const sample =
        ctxParts.length > 0
          ? `[${ctxParts.join(" ")}] ${raw.slice(0, 320)}`
          : raw.slice(0, 400);
      group.samples.push(sample);
    }
  }

  for (const [fp, group] of errorGroups) {
    if (group.sessions.size < minSessions) continue;
    const firstSample = group.samples[0] ?? fp;
    if (matchesExistingPitfallOrSkill(firstSample, fp, existingPitfalls, input.existingSkills)) {
      continue;
    }
    if (isAlreadyCoveredByDraft({ text: fp, fingerprint: fp }, rejectedDrafts)) {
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
    const fp = tokenizeBilingualText(lead.title).tokens.slice(0, 8).join("-") || lead.id;
    if (isAlreadyCoveredByDraft({ text: combinedText, fingerprint: fp }, rejectedDrafts)) continue;
    const targetSkill = findBestMatchingExistingSkill(combinedText, input.existingSkills);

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
    const fp = tokenizeBilingualText(lead).tokens.slice(0, 8).join("-") || "correction";
    if (isAlreadyCoveredByDraft({ text: lead, fingerprint: fp }, rejectedDrafts)) continue;
    if (isAlreadyCoveredByInvariant(lead, existingInvariants)) continue;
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
  const invariantPromotionMinSessions = Math.max(3, minSessions);
  for (const item of input.memoryCardsWithUtility) {
    const { card } = item;
    const cardRef = {
      scope: card.scope,
      scopeId: card.scopeId,
      category: card.category,
      key: card.key,
    };
    const cardIdent = `${card.scope}:${card.scopeId ?? ""}:${card.category}/${card.key}`;
    const sourceMemoryCardKey = buildCanonicalMemoryCardKey(card);

    if (card.category === "pitfall") {
      const provenHelp = item.helped + item.errorPrevented;
      const evidenceCount = card.evidence?.length ?? 0;
      const realSessions = [
        ...new Set(
          [
            ...(item.sessionIds ?? []),
            ...(card.evidence ?? []).map((e) => e.session),
            ...(card.sourceSession ? [card.sourceSession] : []),
          ].filter((sid) => isRealSessionId(sid)),
        ),
      ].sort();
      const distinctRealSessions = realSessions.length;

      const cardText = [
        card.key,
        card.summary,
        ...(card.entities ?? []),
        ...(card.triggers?.keywords ?? []),
        ...(card.triggers?.commands ?? []),
        card.content.slice(0, 260),
      ].join(" ");

      const alreadyDrafted = isAlreadyCoveredByDraft(
        { text: cardText, fingerprint: cardIdent, sourceMemoryCardKey },
        rejectedDrafts,
      );

      if (!alreadyDrafted) {
        if (item.userCorrected >= 2 && distinctRealSessions >= invariantPromotionMinSessions) {
          // L4 failed to prevent repeated mistakes across real sessions -> eligible for L2 invariant promotion
          if (!isAlreadyCoveredByInvariant(cardText, existingInvariants, card.key)) {
            clusters.push({
              id: stableClusterId("mature_pitfall_promotion", cardIdent),
              kind: "mature_pitfall_promotion",
              title: `Promote pitfall: ${card.key}`,
              summary: `Pitfall card "${card.key}" required repeated user correction (userCorrected=${item.userCorrected}) across ${distinctRealSessions} distinct real sessions.`,
              fingerprint: cardIdent,
              sourceMemoryCardKey,
              sessionIds: realSessions,
              botIds: card.scope === "bot" && card.scopeId ? [card.scopeId] : [],
              suggestedDraftKind: "invariant",
              suggestedDraftMode: "new",
              samples: [`${card.summary}\n${card.content.slice(0, 400)}`],
              memoryCardRef: cardRef,
            });
          }
        } else if (provenHelp >= 3 || evidenceCount >= 3) {
          // Working L4 pitfall: only enrich a matching managed skill via patch; otherwise skip cleanly (L4 is already working!)
          const matchedSkill = findBestMatchingExistingSkill(cardText, input.existingSkills);
          if (matchedSkill) {
            clusters.push({
              id: stableClusterId("mature_pitfall_promotion", cardIdent),
              kind: "mature_pitfall_promotion",
              title: `Enrich skill ${matchedSkill.name} with pitfall: ${card.key}`,
              summary: `Mature pitfall card "${card.key}" (helped=${item.helped}, prevented=${item.errorPrevented}, evidence=${evidenceCount}) aligns with managed skill "${matchedSkill.name}".`,
              fingerprint: cardIdent,
              sourceMemoryCardKey,
              sessionIds: realSessions,
              botIds: card.scope === "bot" && card.scopeId ? [card.scopeId] : [],
              suggestedDraftKind: "skill",
              suggestedDraftMode: "patch",
              targetSkillName: matchedSkill.name,
              samples: [`${card.summary}\n${card.content.slice(0, 400)}`],
              memoryCardRef: cardRef,
            });
          }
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
