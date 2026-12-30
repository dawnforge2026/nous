import { createHash } from "node:crypto";
import {
  compileSafeRegex,
  type SkillDraft,
  type SkillDraftCriticScores,
  type SkillDraftKind,
  type SkillDraftMode,
  type SkillDraftQualityReport,
  type SkillDraftShadowReplay,
  type SkillIndexEntry,
  type SkillTriggers,
} from "@nous/protocol";
import { computeBilingualTokenSimilarity } from "./hybrid-search.js";
import { parseAndValidateInvariants } from "./invariants.js";
import { hasCrossLingualTechnicalOverlap } from "./reflection-miner.js";
import { searchKnowledgeIndex, tokenizeBilingualText, type KnowledgeSearchDocument } from "./search.js";
import { assertNoSecrets } from "./secret-guard.js";
import { parseAndValidateSkillMarkdown, type ParsedSkillDocument } from "./skills-loader.js";

export const DRAFT_SKILL_BODY_MAX_BYTES = 6144;
export const DRAFT_SKILL_BODY_WARN_BYTES = 4096;
export const DRAFT_DEDUP_SIMILARITY_THRESHOLD = 0.78;
export const DRAFT_INVARIANT_DEDUP_SIMILARITY_THRESHOLD = 0.72;
export const DRAFT_VECTOR_REJECTED_IMMUNITY_THRESHOLD = 0.8;
export const DRAFT_VECTOR_INVARIANT_DEDUP_THRESHOLD = 0.8;
export const DRAFT_VECTOR_MEMORY_RESTATEMENT_THRESHOLD = 0.82;
export const SHADOW_REPLAY_MIN_TP_RECALL = 0.5;
export const SHADOW_REPLAY_MAX_FP_RATE = 0.08;
export const SHADOW_REPLAY_MIN_UNRELATED = 10;
export const SAFE_SKILL_PATCH_MAX_DELTA_BYTES = 600;

const HARD_DENY_GUARD_TAG_RE = /\[guard:deny:(?:cmd|cmd_regex|path)=[^\]]+\]/i;
const INVARIANT_ENTRY_LINE_RE =
  /^-\s+\[([a-zA-Z0-9._-]+)\]\s+\(verified_at:\s*\d{4}-\d{2}-\d{2}\)\s+(.+)$/;

const HARDCODED_UNIX_USER_PATH_RE = /(?:^|[\s"'`(\[{=:])\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\]}]*)?/i;
const HARDCODED_WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s"'`)\]}]*)?/i;
const HARDCODED_TMP_PATH_RE = /(?:^|[\s"'`(\[{=:])\/tmp\/[^\s"'`)\]}]+/i;
const SESSION_ID_RE = /\bsess_[a-f0-9]{6,}\b/i;
const BRAIN_UUID_PATH_RE = /\bbrain\/[0-9a-f-]{8,}\b/i;
const RAW_CMD_SLUG_RE = /\brecover-(?:scratch|python3|python|tmp)-[a-z0-9_-]*/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REFLECTION_INVARIANT_MAX_RULE_CHARS = 320;
const REFLECTION_INVARIANT_MAX_ID_CHARS = 40;

function hasHygieneViolationText(text: string): boolean {
  return (
    HARDCODED_UNIX_USER_PATH_RE.test(text) ||
    HARDCODED_WIN_USER_PATH_RE.test(text) ||
    HARDCODED_TMP_PATH_RE.test(text) ||
    SESSION_ID_RE.test(text) ||
    BRAIN_UUID_PATH_RE.test(text) ||
    RAW_CMD_SLUG_RE.test(text)
  );
}

/**
 * Pure deterministic auto-normalizer for Sleep Reflection `invariant` candidates:
 * - Preserves already-valid `INVARIANTS.md` entries untouched.
 * - Preserves any text containing secrets or out-of-window hygiene violations untouched so
 *   Gate 1 (`evaluateDraftQualityGate` / `checkDraftHygiene`) STILL hard-rejects them.
 * - Otherwise strips leading markdown bullet/heading markers, collapses to a single-line rule
 *   (<= 320 chars), derives a safe kebab-case `inv-<slug>` ID (<= 40 chars, lowercase ASCII),
 *   and formats strictly as `- [${invId}] (verified_at: ${verifiedDate}) ${rule}\n`.
 */
export function normalizeReflectionInvariantMarkdown(
  rawContentMd: string,
  title: string,
  verifiedDate?: string,
): string {
  const raw = rawContentMd ?? "";
  if (!raw.trim()) return raw;

  // Never modify or truncate content that fails secret guard; let Gate 1 hard-reject it intact.
  try {
    assertNoSecrets(raw);
  } catch {
    return raw;
  }

  // If already valid canonical INVARIANTS.md markdown with >= 1 entry, keep as-is.
  try {
    const parsed = parseAndValidateInvariants(raw);
    if (parsed.entries.length > 0) {
      return raw;
    }
  } catch {
    // Needs deterministic normalization below.
  }

  const safeDate =
    verifiedDate && ISO_DATE_RE.test(verifiedDate.trim())
      ? verifiedDate.trim()
      : new Date().toISOString().slice(0, 10);

  const rawLines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const contentLines =
    rawLines.length > 1
      ? rawLines.filter((line) => !/^#{1,6}\s+invariants\s*$/i.test(line))
      : rawLines;

  const strippedLines = contentLines
    .map((line) => line.replace(/^(?:>\s*|#{1,6}\s+|[-*+•]\s+|\d+[.)]\s+)+/, "").trim())
    .filter(Boolean);

  const collapsed = (strippedLines.join(" ") || (title ?? "")).replace(/\s+/g, " ").trim();
  if (!collapsed) return raw;

  // Never silently truncate away a hygiene violation past the 320-char boundary.
  if (
    collapsed.length > REFLECTION_INVARIANT_MAX_RULE_CHARS &&
    hasHygieneViolationText(collapsed.slice(REFLECTION_INVARIANT_MAX_RULE_CHARS - 16))
  ) {
    return raw;
  }

  const rule =
    collapsed.length > REFLECTION_INVARIANT_MAX_RULE_CHARS
      ? `${collapsed.slice(0, REFLECTION_INVARIANT_MAX_RULE_CHARS - 3).trimEnd()}...`
      : collapsed;

  const maxSlugChars = REFLECTION_INVARIANT_MAX_ID_CHARS - "inv-".length;
  const rawSlug = (title ?? "")
    .toLowerCase()
    .replace(/^inv[-_\s]+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const slugPart = rawSlug.slice(0, maxSlugChars).replace(/-+$/, "");
  const invId = slugPart
    ? `inv-${slugPart}`
    : `inv-${createHash("sha256").update(`${title}\n${rule}`).digest("hex").slice(0, 10)}`;

  return `- [${invId}] (verified_at: ${safeDate}) ${rule}\n`;
}

export interface DraftHygieneCheckResult {
  passed: boolean;
  reasons: string[];
  parsedSkill?: ParsedSkillDocument;
}

/**
 * Gate 1 (Hygiene & Secret Guard):
 * Validates SKILL.md YAML frontmatter (or INVARIANTS.md format), secret-freedom,
 * and HARD REJECTS hardcoded local user paths, `/tmp/` temp paths, session IDs,
 * brain UUID directories, and raw un-parameterized command slugs (`recover-scratch-*`, `recover-python3-*`).
 */
export function checkDraftHygiene(params: {
  kind: SkillDraftKind;
  title: string;
  contentMd: string;
}): DraftHygieneCheckResult {
  const reasons: string[] = [];
  const title = (params.title ?? "").trim();
  const contentMd = params.contentMd ?? "";

  try {
    assertNoSecrets(title);
    assertNoSecrets(contentMd);
  } catch (err) {
    reasons.push(`secret_guard: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsedSkill: ParsedSkillDocument | undefined;
  if (params.kind === "skill") {
    try {
      parsedSkill = parseAndValidateSkillMarkdown(contentMd);
    } catch (err) {
      reasons.push(`invalid_skill_markdown: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (params.kind === "invariant") {
    try {
      const parsed = parseAndValidateInvariants(contentMd);
      if (parsed.entries.length === 0) {
        reasons.push("invalid_invariant: must contain at least one '- [id] (verified_at: YYYY-MM-DD) ...' entry");
      }
    } catch (err) {
      reasons.push(`invalid_invariant: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const combined = `${title}\n${contentMd}`;
  if (HARDCODED_UNIX_USER_PATH_RE.test(combined) || HARDCODED_WIN_USER_PATH_RE.test(combined)) {
    reasons.push("hygiene_hardcoded_user_path: replace host-specific user paths with parameterized placeholders");
  }
  if (HARDCODED_TMP_PATH_RE.test(combined)) {
    reasons.push("hygiene_hardcoded_tmp_path: remove ephemeral /tmp/ paths");
  }
  if (SESSION_ID_RE.test(combined)) {
    reasons.push("hygiene_session_id: remove ephemeral sess_* identifiers");
  }
  if (BRAIN_UUID_PATH_RE.test(combined)) {
    reasons.push("hygiene_brain_uuid_path: remove ephemeral brain/<uuid> artifact paths");
  }
  if (
    RAW_CMD_SLUG_RE.test(title) ||
    RAW_CMD_SLUG_RE.test(contentMd) ||
    (parsedSkill && RAW_CMD_SLUG_RE.test(parsedSkill.name))
  ) {
    reasons.push("hygiene_raw_command_slug: skill title/name must be parameterized, not recover-scratch-* or recover-python3-*");
  }

  return {
    passed: reasons.length === 0,
    reasons,
    ...(parsedSkill ? { parsedSkill } : {}),
  };
}

/**
 * Pure line-level unified diff generator for Skill Patch preview & review UI.
 */
export function buildUnifiedDiff(
  beforeText: string,
  afterText: string,
  pathLabel = "SKILL.md",
): string {
  const beforeLines = beforeText.replace(/\r\n/g, "\n").split("\n");
  const afterLines = afterText.replace(/\r\n/g, "\n").split("\n");

  const n = beforeLines.length;
  const m = afterLines.length;
  // Simple LCS DP for bounded SKILL.md files (<= ~300 lines)
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (beforeLines[i] === afterLines[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const diffBody: string[] = [];
  let i = 0;
  let j = 0;
  let hasChanges = false;
  while (i < n || j < m) {
    if (i < n && j < m && beforeLines[i] === afterLines[j]) {
      diffBody.push(` ${beforeLines[i]}`);
      i += 1;
      j += 1;
    } else if (j < m && (i === n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      diffBody.push(`+${afterLines[j]}`);
      hasChanges = true;
      j += 1;
    } else if (i < n) {
      diffBody.push(`-${beforeLines[i]}`);
      hasChanges = true;
      i += 1;
    }
  }

  if (!hasChanges) return "";
  return [
    `--- a/${pathLabel}`,
    `+++ b/${pathLabel}`,
    `@@ -1,${n} +1,${m} @@`,
    ...diffBody,
  ].join("\n");
}

const SHADOW_REPLAY_STOPWORDS = new Set([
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
  "how",
  "can",
  "use",
  "using",
  "all",
  "any",
  "are",
  "was",
  "were",
  "have",
  "has",
  "not",
  "but",
  "our",
  "your",
  "their",
  "about",
  "over",
  "under",
  "after",
  "before",
]);

function promptMatchesCandidateSkill(
  prompt: string,
  candidateDoc: KnowledgeSearchDocument,
  triggers?: SkillTriggers,
  corpusDocs: readonly KnowledgeSearchDocument[] = [],
): boolean {
  const queryLower = prompt.trim().toLowerCase();
  if (!queryLower) return false;

  if (
    triggers?.negativeKeywords?.some((nk) => {
      const clean = nk.trim().toLowerCase();
      return clean.length > 0 && queryLower.includes(clean);
    })
  ) {
    return false;
  }

  const queryTokens = new Set(tokenizeBilingualText(prompt).tokens);
  let explicitHit = false;
  let score = 0;

  if (triggers?.keywords?.length) {
    for (const kw of triggers.keywords) {
      const clean = kw.trim().toLowerCase();
      if (!clean) continue;
      if (queryLower.includes(clean)) {
        score += 5.0;
        explicitHit = true;
      } else {
        const kwToks = tokenizeBilingualText(clean).tokens;
        if (kwToks.length > 0 && kwToks.every((t) => queryTokens.has(t))) {
          score += 5.0;
          explicitHit = true;
        }
      }
    }
  }

  if (triggers?.commands?.length) {
    for (const cmd of triggers.commands) {
      const clean = cmd.trim().toLowerCase();
      if (clean && queryLower.includes(clean)) {
        score += 6.0;
        explicitHit = true;
      }
    }
  }

  if (triggers?.errorPatterns?.length) {
    for (const pat of triggers.errorPatterns) {
      const re = compileSafeRegex(pat, "i");
      if (re && re.test(prompt)) {
        score += 8.0;
        explicitHit = true;
      }
    }
  }

  if (explicitHit && score >= 5.0) {
    return true;
  }

  const docs = [candidateDoc, ...corpusDocs.filter((d) => d.name !== candidateDoc.name)];
  const hits = searchKnowledgeIndex(prompt, docs, { limit: 3 });
  const matched = hits.find((h) => h.name === candidateDoc.name);
  if (!matched) return false;
  const specificMatchedTerms = matched.matchedTerms.filter(
    (t) => !SHADOW_REPLAY_STOPWORDS.has(t.toLowerCase()) && (t.length >= 3 || /[\u4e00-\u9fff]/.test(t)),
  );
  return matched.score >= 5.0 && specificMatchedTerms.length >= 2;
}

export interface ExistingInvariantSummary {
  id: string;
  rule: string;
  scope?: string;
}

export interface ExistingMemoryCardSummary {
  scope: string;
  scopeId?: string | null;
  category: string;
  key: string;
  summary: string;
}

export interface EvaluateDraftQualityGateParams {
  kind: SkillDraftKind;
  title: string;
  contentMd: string;
  draftMode?: SkillDraftMode;
  targetSkillName?: string | null;
  existingSkillMd?: string | null;
  existingSkills?: readonly SkillIndexEntry[];
  existingDrafts?: readonly Pick<
    SkillDraft,
    "id" | "title" | "contentMd" | "status" | "kind" | "qualityReport"
  >[];
  existingInvariants?: readonly ExistingInvariantSummary[];
  existingMemoryCards?: readonly ExistingMemoryCardSummary[];
  clusterFingerprint?: string;
  sourceMemoryCardKey?: string;
  /** Passed true ONLY when the miner verified userCorrected >= 2 across >= 3 distinct real sessions. */
  allowMemoryPromotionInvariant?: boolean;
  /** Optional vector cosine similarity against existing invariants (computed when embeddings enabled). */
  maxExistingInvariantSimilarity?: number;
  /** Optional vector cosine similarity against rejected drafts (computed when embeddings enabled). */
  maxRejectedDraftSimilarity?: number;
  /** Optional vector cosine similarity against existing memory cards (computed when embeddings enabled). */
  maxExistingMemorySimilarity?: number;
  sourceSessions?: readonly string[];
  sourcePrompts?: readonly string[];
  unrelatedPrompts?: readonly string[];
  criticScores?: SkillDraftCriticScores;
}

/**
 * Pure 6-Gate Automated Draft Quality & Shadow Replay Gate (Engine 4C):
 * - Gate 1: Hygiene & Secret Guard
 * - Gate 2: Progressive Disclosure Budget (<= 6144B hard cap; > 4096B warning)
 * - Gate 3: Semantic Dedup & Rejected-Draft Immunity (>= 0.78 rejected; new vs existing skill requires patch)
 * - Gate 4: Actionable Structure & Critic Rubric (>= 4/5 across all 3 dimensions when provided)
 * - Gate 5: Shadow Replay Trigger Eval (TP Recall >= 0.5, FP Rate < 0.08 on >= 10 unrelated prompts)
 * - Gate 6: Safe Skill Patch Classifier (via `isSafeAutoApplicableSkillPatch`)
 */
export function evaluateDraftQualityGate(
  params: EvaluateDraftQualityGateParams,
): SkillDraftQualityReport {
  const draftMode: SkillDraftMode = params.draftMode === "patch" ? "patch" : "new";
  const rejectionReasons: string[] = [];

  // Gate 1: Hygiene & Secret Guard
  const hygiene = checkDraftHygiene({
    kind: params.kind,
    title: params.title,
    contentMd: params.contentMd,
  });
  const hygienePassed = hygiene.passed;
  if (!hygienePassed) {
    rejectionReasons.push(...hygiene.reasons);
  }

  // Gate 2: Progressive Disclosure Budget
  let budgetPassed = true;
  if (params.kind === "skill") {
    const bodyBytes = Buffer.byteLength(hygiene.parsedSkill?.body ?? params.contentMd, "utf-8");
    if (bodyBytes > DRAFT_SKILL_BODY_MAX_BYTES) {
      budgetPassed = false;
      rejectionReasons.push(
        `budget_exceeded: SKILL.md body (${bodyBytes} bytes) exceeds hard cap of ${DRAFT_SKILL_BODY_MAX_BYTES} bytes`,
      );
    }
  }

  // Gate 3: Semantic Dedup & Rejected-Draft Immunity
  let dedupPassed = true;
  const candidateText = `${params.title} ${hygiene.parsedSkill?.description ?? ""} ${hygiene.parsedSkill?.body ?? params.contentMd}`.trim();
  const normalizedTitle = params.title.trim().toLowerCase();
  const clusterFingerprint = params.clusterFingerprint?.trim() || undefined;
  const sourceMemoryCardKey = params.sourceMemoryCardKey?.trim() || undefined;

  for (const draft of params.existingDrafts ?? []) {
    if (draft.status !== "rejected" && draft.status !== "proposed") continue;

    // Cross-lingual stable immunity via clusterFingerprint / sourceMemoryCardKey (regardless of draft kind)
    if (
      clusterFingerprint &&
      draft.qualityReport?.clusterFingerprint &&
      draft.qualityReport.clusterFingerprint === clusterFingerprint
    ) {
      dedupPassed = false;
      rejectionReasons.push(
        draft.status === "rejected"
          ? `dedup_rejected_fingerprint: clusterFingerprint "${clusterFingerprint}" matches previously rejected draft "${draft.title}"`
          : `dedup_proposed_fingerprint: clusterFingerprint "${clusterFingerprint}" duplicates active proposed draft "${draft.title}"`,
      );
      break;
    }
    if (
      sourceMemoryCardKey &&
      draft.qualityReport?.sourceMemoryCardKey &&
      draft.qualityReport.sourceMemoryCardKey === sourceMemoryCardKey
    ) {
      dedupPassed = false;
      rejectionReasons.push(
        draft.status === "rejected"
          ? `dedup_rejected_source_memory: sourceMemoryCardKey "${sourceMemoryCardKey}" matches previously rejected draft "${draft.title}"`
          : `dedup_proposed_source_memory: sourceMemoryCardKey "${sourceMemoryCardKey}" duplicates active proposed draft "${draft.title}"`,
      );
      break;
    }

    if (draft.kind !== params.kind) continue;
    const draftText = `${draft.title} ${draft.contentMd}`.trim();
    const sim = computeBilingualTokenSimilarity(candidateText, draftText);
    const sameTitle = draft.title.trim().toLowerCase() === normalizedTitle;
    const crossLingualOverlap = hasCrossLingualTechnicalOverlap(candidateText, draftText);
    if (sim >= DRAFT_DEDUP_SIMILARITY_THRESHOLD || sameTitle || crossLingualOverlap) {
      dedupPassed = false;
      rejectionReasons.push(
        draft.status === "rejected"
          ? `dedup_rejected_immunity: candidate matches previously rejected draft "${draft.title}" (sim=${sim.toFixed(2)}${crossLingualOverlap ? ", cross_lingual_entity_match" : ""})`
          : `dedup_proposed_duplicate: candidate duplicates active proposed draft "${draft.title}" (sim=${sim.toFixed(2)}${crossLingualOverlap ? ", cross_lingual_entity_match" : ""})`,
      );
      break;
    }
  }

  if (
    dedupPassed &&
    typeof params.maxRejectedDraftSimilarity === "number" &&
    Number.isFinite(params.maxRejectedDraftSimilarity) &&
    params.maxRejectedDraftSimilarity >= DRAFT_VECTOR_REJECTED_IMMUNITY_THRESHOLD
  ) {
    dedupPassed = false;
    rejectionReasons.push(
      `dedup_rejected_vector_immunity: vector cosine similarity to rejected draft (${params.maxRejectedDraftSimilarity.toFixed(2)} >= ${DRAFT_VECTOR_REJECTED_IMMUNITY_THRESHOLD})`,
    );
  }

  if (dedupPassed && params.kind === "invariant") {
    const candidateInvariantIds = new Set<string>();
    const candidateRules: string[] = [];
    for (const rawLine of params.contentMd.split(/\r?\n/)) {
      const m = INVARIANT_ENTRY_LINE_RE.exec(rawLine.trim());
      if (m?.[1] && m[2]) {
        const rawId = m[1].trim().toLowerCase();
        candidateInvariantIds.add(rawId);
        const stripped = rawId.replace(/^inv-/, "");
        if (stripped.length >= 3) candidateInvariantIds.add(stripped);
        candidateRules.push(m[2].trim());
      }
    }
    const candidateRuleText =
      candidateRules.length > 0 ? `${params.title} ${candidateRules.join(" ")}` : candidateText;

    for (const inv of params.existingInvariants ?? []) {
      const invIdLower = inv.id.trim().toLowerCase();
      const invSlug = invIdLower.replace(/^inv-/, "");
      const idMatched =
        candidateInvariantIds.has(invIdLower) ||
        (invSlug.length >= 3 && candidateInvariantIds.has(invSlug));
      const invText = `${inv.id} ${inv.rule}`;
      const sim = Math.max(
        computeBilingualTokenSimilarity(candidateRuleText, invText),
        computeBilingualTokenSimilarity(candidateText, invText),
      );
      const crossLingualOverlap = hasCrossLingualTechnicalOverlap(candidateRuleText, invText);
      if (idMatched || sim >= DRAFT_INVARIANT_DEDUP_SIMILARITY_THRESHOLD || crossLingualOverlap) {
        dedupPassed = false;
        rejectionReasons.push(
          `dedup_existing_invariant: duplicates existing invariant "${inv.id}" (sim=${sim.toFixed(2)}${idMatched ? ", id_match" : ""})`,
        );
        break;
      }
    }

    if (
      dedupPassed &&
      typeof params.maxExistingInvariantSimilarity === "number" &&
      Number.isFinite(params.maxExistingInvariantSimilarity) &&
      params.maxExistingInvariantSimilarity >= DRAFT_VECTOR_INVARIANT_DEDUP_THRESHOLD
    ) {
      dedupPassed = false;
      rejectionReasons.push(
        `dedup_existing_invariant_vector: vector cosine similarity to existing invariant (${params.maxExistingInvariantSimilarity.toFixed(2)} >= ${DRAFT_VECTOR_INVARIANT_DEDUP_THRESHOLD})`,
      );
    }

    if (dedupPassed) {
      const hasHardDenyGuard = HARD_DENY_GUARD_TAG_RE.test(params.contentMd);
      if (!hasHardDenyGuard && !params.allowMemoryPromotionInvariant) {
        const restatesBySourceKey = Boolean(sourceMemoryCardKey);
        const restatesByVector =
          typeof params.maxExistingMemorySimilarity === "number" &&
          Number.isFinite(params.maxExistingMemorySimilarity) &&
          params.maxExistingMemorySimilarity >= DRAFT_VECTOR_MEMORY_RESTATEMENT_THRESHOLD;
        const matchedPitfallCard = (params.existingMemoryCards ?? []).find((mc) => {
          if (mc.category !== "pitfall") return false;
          const mcText = `${mc.key} ${mc.summary}`;
          return (
            computeBilingualTokenSimilarity(candidateRuleText, mcText) >=
              DRAFT_DEDUP_SIMILARITY_THRESHOLD ||
            hasCrossLingualTechnicalOverlap(candidateRuleText, mcText)
          );
        });
        if (restatesBySourceKey || restatesByVector || matchedPitfallCard) {
          dedupPassed = false;
          const refLabel =
            sourceMemoryCardKey ??
            (matchedPitfallCard
              ? `${matchedPitfallCard.category}/${matchedPitfallCard.key}`
              : `vector_sim=${params.maxExistingMemorySimilarity?.toFixed(2)}`);
          rejectionReasons.push(
            `dedup_l4_pitfall_restatement: invariant restates existing L4 pitfall memory (${refLabel}) without [guard:deny:...] or cross-session correction justification`,
          );
        }
      }
    }
  }

  if (dedupPassed && params.kind === "skill" && draftMode === "new") {
    const parsedName = hygiene.parsedSkill?.name?.toLowerCase() ?? "";
    for (const sk of params.existingSkills ?? []) {
      const skText = `${sk.name} ${sk.description} ${(sk.triggers?.keywords ?? []).join(" ")}`.trim();
      const sim = computeBilingualTokenSimilarity(candidateText, skText);
      if ((parsedName && sk.name.toLowerCase() === parsedName) || sim >= DRAFT_DEDUP_SIMILARITY_THRESHOLD) {
        dedupPassed = false;
        rejectionReasons.push(
          `dedup_existing_skill: closely matches existing skill "${sk.name}" (sim=${sim.toFixed(2)}); use draftMode="patch" instead`,
        );
        break;
      }
    }
  }

  // Gate 4: Structure & Critic Rubric
  if (params.kind === "skill" && hygiene.parsedSkill) {
    const desc = hygiene.parsedSkill.description.trim();
    const body = hygiene.parsedSkill.body.trim();
    if (desc.length < 12) {
      rejectionReasons.push("structure_weak_description: SKILL.md description must be concise and descriptive (>= 12 chars)");
    }
    const hasHeading = /^#{1,3}\s+\S/m.test(body);
    const stepMatches = body.match(/^(?:[-*]|\d+\.)\s+\S/gm) ?? [];
    const hasCodeBlock = /```[\s\S]+?```/.test(body);
    if (body.length < 40 || (!hasHeading && stepMatches.length < 2 && !hasCodeBlock)) {
      rejectionReasons.push(
        "structure_not_actionable: SKILL.md body must provide concrete headings, numbered/bullet steps, or verification commands",
      );
    }
  }

  if (params.criticScores) {
    const { generalizability, actionability, nonRedundancy } = params.criticScores;
    if (generalizability < 4) {
      rejectionReasons.push(`critic_low_generalizability: ${generalizability}/5 (min 4)`);
    }
    if (actionability < 4) {
      rejectionReasons.push(`critic_low_actionability: ${actionability}/5 (min 4)`);
    }
    if (nonRedundancy < 4) {
      rejectionReasons.push(`critic_low_non_redundancy: ${nonRedundancy}/5 (min 4)`);
    }
  }

  // Gate 5: Shadow Replay Trigger Eval (only for skills with valid parsed frontmatter)
  let shadowReplay: SkillDraftShadowReplay | undefined;
  const sourcePrompts = (params.sourcePrompts ?? []).map((p) => p.trim()).filter(Boolean);
  const unrelatedPrompts = (params.unrelatedPrompts ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 100);

  if (
    params.kind === "skill" &&
    hygiene.parsedSkill &&
    (sourcePrompts.length > 0 || unrelatedPrompts.length > 0)
  ) {
    const sk = hygiene.parsedSkill;
    // Mirror production Skill Auto-Router: match against name + description + triggers (not body)
    const candidateDoc: KnowledgeSearchDocument = {
      kind: "skill",
      name: sk.name,
      description: sk.description,
      ...(sk.triggers ? { triggers: sk.triggers } : {}),
    };
    const corpusDocs: KnowledgeSearchDocument[] = (params.existingSkills ?? []).map((s) => ({
      kind: "skill",
      name: s.name,
      source: s.source,
      path: s.path,
      description: s.description,
      references: s.references ?? [],
      ...(s.triggers ? { triggers: s.triggers } : {}),
    }));

    let sourceMatches = 0;
    for (const prompt of sourcePrompts) {
      if (promptMatchesCandidateSkill(prompt, candidateDoc, sk.triggers, corpusDocs)) {
        sourceMatches += 1;
      }
    }
    let fpCount = 0;
    for (const prompt of unrelatedPrompts) {
      if (promptMatchesCandidateSkill(prompt, candidateDoc, sk.triggers, corpusDocs)) {
        fpCount += 1;
      }
    }

    const tpRecall =
      sourcePrompts.length > 0
        ? Math.round((sourceMatches / sourcePrompts.length) * 1000) / 1000
        : 1;
    const fpRate =
      unrelatedPrompts.length > 0
        ? Math.round((fpCount / unrelatedPrompts.length) * 1000) / 1000
        : 0;

    shadowReplay = {
      sourceMatches,
      sourceTotal: sourcePrompts.length,
      tpRecall,
      unrelatedChecked: unrelatedPrompts.length,
      fpCount,
      fpRate,
    };

    if (sourcePrompts.length > 0 && tpRecall < SHADOW_REPLAY_MIN_TP_RECALL) {
      rejectionReasons.push(
        `shadow_replay_low_tp_recall: matched ${sourceMatches}/${sourcePrompts.length} source prompts (tpRecall=${tpRecall} < ${SHADOW_REPLAY_MIN_TP_RECALL})`,
      );
    }
    if (unrelatedPrompts.length >= SHADOW_REPLAY_MIN_UNRELATED && fpRate >= SHADOW_REPLAY_MAX_FP_RATE) {
      rejectionReasons.push(
        `shadow_replay_high_fp_rate: triggered on ${fpCount}/${unrelatedPrompts.length} unrelated prompts (fpRate=${fpRate} >= ${SHADOW_REPLAY_MAX_FP_RATE})`,
      );
    }
  }

  const unifiedDiff =
    draftMode === "patch" && params.existingSkillMd
      ? buildUnifiedDiff(
          params.existingSkillMd,
          params.contentMd,
          params.targetSkillName ? `skills/${params.targetSkillName}/SKILL.md` : "SKILL.md",
        )
      : undefined;

  return {
    passed: hygienePassed && budgetPassed && dedupPassed && rejectionReasons.length === 0,
    hygienePassed,
    budgetPassed,
    dedupPassed,
    ...(params.criticScores ? { criticScores: params.criticScores } : {}),
    ...(shadowReplay ? { shadowReplay } : {}),
    sourceSessions: [...new Set((params.sourceSessions ?? []).map((s) => s.trim()).filter(Boolean))],
    ...(unifiedDiff ? { unifiedDiff } : {}),
    rejectionReasons,
    ...(clusterFingerprint ? { clusterFingerprint } : {}),
    ...(sourceMemoryCardKey ? { sourceMemoryCardKey } : {}),
  };
}

export interface SafeSkillPatchCheckResult {
  safe: boolean;
  reason?: string;
  netByteDelta: number;
  deletedLineCount: number;
}

function isStringArraySuperset(
  existing: readonly string[] | undefined,
  patched: readonly string[] | undefined,
): boolean {
  const prev = existing ?? [];
  if (prev.length === 0) return true;
  const nextSet = new Set((patched ?? []).map((s) => s.trim().toLowerCase()));
  return prev.every((item) => nextSet.has(item.trim().toLowerCase()));
}

/**
 * Gate 6 (Safe Skill Patch Classifier):
 * Returns `safe: true` ONLY when a patch targeting an existing managed skill:
 * 1. Preserves valid YAML frontmatter & exact skill `name` & description;
 * 2. Deletes ZERO existing non-empty body lines or existing trigger entries;
 * 3. Adds total net bytes <= 600B;
 * 4. Changes ONLY add `triggers` (`keywords`/`errorPatterns`/`commands`) and/or append concise pitfall/tip bullets;
 * 5. Passes `assertNoSecrets` and `parseAndValidateSkillMarkdown`.
 */
export function isSafeAutoApplicableSkillPatch(params: {
  existingSkillMd: string;
  patchedSkillMd: string;
  draftMode?: SkillDraftMode;
  targetSkillName?: string | null;
}): SafeSkillPatchCheckResult {
  if (params.draftMode && params.draftMode !== "patch") {
    return { safe: false, reason: "not_patch_mode", netByteDelta: 0, deletedLineCount: 0 };
  }
  const existingBytes = Buffer.byteLength(params.existingSkillMd, "utf-8");
  const patchedBytes = Buffer.byteLength(params.patchedSkillMd, "utf-8");
  const netByteDelta = patchedBytes - existingBytes;

  let existing: ParsedSkillDocument;
  let patched: ParsedSkillDocument;
  try {
    assertNoSecrets(params.existingSkillMd);
    assertNoSecrets(params.patchedSkillMd);
    existing = parseAndValidateSkillMarkdown(params.existingSkillMd);
    patched = parseAndValidateSkillMarkdown(params.patchedSkillMd);
  } catch (err) {
    return {
      safe: false,
      reason: `validation_failed: ${err instanceof Error ? err.message : String(err)}`,
      netByteDelta,
      deletedLineCount: 0,
    };
  }

  if (existing.name !== patched.name) {
    return { safe: false, reason: "skill_name_changed", netByteDelta, deletedLineCount: 0 };
  }
  if (params.targetSkillName && params.targetSkillName.trim() !== existing.name) {
    return { safe: false, reason: "target_skill_name_mismatch", netByteDelta, deletedLineCount: 0 };
  }
  if (existing.description.trim() !== patched.description.trim()) {
    return { safe: false, reason: "description_modified", netByteDelta, deletedLineCount: 0 };
  }

  // Verify existing triggers are strictly preserved (additive-only)
  const prevTrig = existing.triggers;
  const nextTrig = patched.triggers;
  if (
    !isStringArraySuperset(prevTrig?.keywords, nextTrig?.keywords) ||
    !isStringArraySuperset(prevTrig?.commands, nextTrig?.commands) ||
    !isStringArraySuperset(prevTrig?.errorPatterns, nextTrig?.errorPatterns) ||
    !isStringArraySuperset(prevTrig?.fileGlobs, nextTrig?.fileGlobs) ||
    !isStringArraySuperset(prevTrig?.negativeKeywords, nextTrig?.negativeKeywords)
  ) {
    return { safe: false, reason: "existing_triggers_removed", netByteDelta, deletedLineCount: 0 };
  }

  // Verify existing body lines are preserved in order with zero deletions
  const existingBodyLines = existing.body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const patchedBodyLines = patched.body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let cursor = 0;
  let missingCount = 0;
  const matchedPatchedIndices = new Set<number>();
  for (const line of existingBodyLines) {
    let foundIdx = -1;
    for (let j = cursor; j < patchedBodyLines.length; j += 1) {
      if (patchedBodyLines[j] === line) {
        foundIdx = j;
        break;
      }
    }
    if (foundIdx === -1) {
      missingCount += 1;
    } else {
      matchedPatchedIndices.add(foundIdx);
      cursor = foundIdx + 1;
    }
  }

  if (missingCount > 0) {
    return {
      safe: false,
      reason: `existing_content_deleted (${missingCount} line(s))`,
      netByteDelta,
      deletedLineCount: missingCount,
    };
  }

  if (netByteDelta < 0 || netByteDelta > SAFE_SKILL_PATCH_MAX_DELTA_BYTES) {
    return {
      safe: false,
      reason: `byte_delta_exceeds_limit (${netByteDelta} > ${SAFE_SKILL_PATCH_MAX_DELTA_BYTES})`,
      netByteDelta,
      deletedLineCount: 0,
    };
  }

  // Inspect newly added body lines: allow ONLY concise pitfall/tip/note bullets or a pitfalls/tips heading
  const addedBodyLines: string[] = [];
  for (let j = 0; j < patchedBodyLines.length; j += 1) {
    if (!matchedPatchedIndices.has(j)) {
      addedBodyLines.push(patchedBodyLines[j]!);
    }
  }

  const SAFE_ADDED_HEADING_RE = /^#{2,3}\s+(?:pitfalls?|tips?|notes?|known\s+pitfalls?|troubleshooting|注意事项|踩坑|避坑)/i;
  const SAFE_ADDED_BULLET_RE = /^[-*]\s+\S/;
  for (const line of addedBodyLines) {
    if (!SAFE_ADDED_BULLET_RE.test(line) && !SAFE_ADDED_HEADING_RE.test(line)) {
      return {
        safe: false,
        reason: `substantive_body_rewrite: added line "${line.slice(0, 60)}" is not a concise pitfall/tip bullet`,
        netByteDelta,
        deletedLineCount: 0,
      };
    }
  }

  const addedTriggerCount =
    ((nextTrig?.keywords?.length ?? 0) - (prevTrig?.keywords?.length ?? 0)) +
    ((nextTrig?.commands?.length ?? 0) - (prevTrig?.commands?.length ?? 0)) +
    ((nextTrig?.errorPatterns?.length ?? 0) - (prevTrig?.errorPatterns?.length ?? 0));

  if (addedTriggerCount <= 0 && addedBodyLines.length === 0) {
    return { safe: false, reason: "no_effective_additive_change", netByteDelta, deletedLineCount: 0 };
  }

  // Reject any disallowed frontmatter modifications outside `triggers`
  const prevKeys = Object.keys(existing.frontmatter).filter((k) => k !== "triggers");
  const nextKeys = Object.keys(patched.frontmatter).filter((k) => k !== "triggers");
  if (
    prevKeys.length !== nextKeys.length ||
    prevKeys.some((k) => JSON.stringify(existing.frontmatter[k]) !== JSON.stringify(patched.frontmatter[k]))
  ) {
    return {
      safe: false,
      reason: "non_trigger_frontmatter_modified",
      netByteDelta,
      deletedLineCount: 0,
    };
  }

  return { safe: true, netByteDelta, deletedLineCount: 0 };
}
