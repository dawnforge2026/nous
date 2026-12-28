import {
  FrictionEntrySchema,
  type FrictionEntry,
  type SkillDraft,
  type SkillDraftKind,
  type SkillIndexEntry,
} from "@nous/protocol";
import { assertNoSecrets, redactSecrets } from "./secret-guard.js";

export interface DistilledDraftProposal {
  kind: SkillDraftKind;
  title: string;
  contentMd: string;
  sourceSession: string;
  updateTargetSkill?: string;
}

export interface FrictionDedupMatch {
  kind: "existing_skill" | "pending_draft";
  name: string;
  similarity: number;
  draftStatus?: SkillDraft["status"];
}

const EXPLICIT_FRICTION_HEADING_RE = /^##\s+Friction\b/im;

export function hasExplicitFrictionHeading(text: string): boolean {
  return EXPLICIT_FRICTION_HEADING_RE.test(text);
}

function slugifySkillName(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return ascii.length >= 2 ? ascii : `skill-${Date.now().toString(36)}`;
}

function tokenizeForSimilarity(text: string): Set<string> {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  // ASCII words >= 3 chars
  for (const m of lower.matchAll(/[a-z0-9_]{3,}/g)) {
    tokens.add(m[0]);
  }
  // CJK 2-char shingles for Chinese similarity
  const cjk = lower.replace(/[^\u4e00-\u9fff]+/g, "");
  for (let i = 0; i < cjk.length - 1; i++) {
    tokens.add(cjk.slice(i, i + 2));
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter++;
  }
  return inter / (a.size + b.size - inter);
}

function stripDraftBoilerplate(contentMd: string): string {
  // Remove auto-generated evidence / footer boilerplate so Jaccard similarity measures
  // the actual symptom/root-cause/fix signal rather than template scaffolding.
  return contentMd
    .replace(/\n##\s+Trajectory Evidence[\s\S]*$/i, "")
    .replace(/^_(?:Distilled|Proposed update)[^\r\n]*_$/gim, "")
    .trim();
}

function computeDraftSimilarity(entryTokens: Set<string>, draft: SkillDraft): number {
  const draftTokens = tokenizeForSimilarity(
    `${draft.title} ${stripDraftBoilerplate(draft.contentMd)}`,
  );
  const jaccard = jaccardSimilarity(entryTokens, draftTokens);
  if (entryTokens.size >= 4 && draftTokens.size > 0) {
    let inter = 0;
    for (const item of entryTokens) {
      if (draftTokens.has(item)) inter++;
    }
    const containment = inter / entryTokens.size;
    if (containment >= 0.8) {
      return Math.max(jaccard, containment);
    }
  }
  return jaccard;
}

/**
 * Checks whether a captured friction entry duplicates an existing draft (`proposed`, `rejected`,
 * or already `applied`/`approved`) or overlaps an existing installed skill, preventing duplicate
 * approval spam, preventing owner-rejected drafts from resurrecting, and enabling targeted
 * skill-update proposals.
 */
export function findSimilarSkillOrDraft(
  entry: FrictionEntry,
  existingSkills: SkillIndexEntry[],
  pendingDrafts: SkillDraft[] = [],
  threshold = 0.45,
): FrictionDedupMatch | null {
  const proposedName = entry.suggestedSkillName
    ? slugifySkillName(entry.suggestedSkillName)
    : null;
  const entryTokens = tokenizeForSimilarity(
    `${entry.suggestedSkillName ?? ""} ${entry.symptom} ${entry.rootCause} ${entry.fix}`,
  );

  // 1. Check proposed, rejected, and applied/approved drafts first to avoid duplicate cards
  //    and ensure owner-rejected drafts never resurrect on subsequent turns or re-runs.
  for (const draft of pendingDrafts) {
    const isProposed = draft.status === "proposed";
    const isRejected = draft.status === "rejected";
    const isApplied = draft.status === "applied" || draft.status === "approved";
    if (!isProposed && !isRejected && !isApplied) continue;

    const sameSession =
      Boolean(entry.sourceSessionId) &&
      Boolean(draft.sourceSession) &&
      draft.sourceSession === entry.sourceSessionId;
    const normalizedDraftTitle = slugifySkillName(draft.title);
    const exactTitleMatch = Boolean(proposedName && normalizedDraftTitle === proposedName);
    const sim = exactTitleMatch ? 1 : computeDraftSimilarity(entryTokens, draft);

    if (isProposed || isRejected) {
      if (exactTitleMatch || sim >= threshold) {
        return {
          kind: "pending_draft",
          name: draft.title,
          similarity: sim,
          draftStatus: draft.status,
        };
      }
    } else if (isApplied) {
      if (sameSession && (exactTitleMatch || sim >= threshold)) {
        return {
          kind: "pending_draft",
          name: draft.title,
          similarity: sim,
          draftStatus: draft.status,
        };
      }
      if (!sameSession && (exactTitleMatch || sim >= threshold)) {
        // If an installed skill with this name exists, allow Step 2 to propose a targeted skill_update
        // from a new session; otherwise deduplicate against the already-applied draft.
        const hasInstalledSkill = existingSkills.some(
          (s) => s.name === normalizedDraftTitle || (proposedName !== null && s.name === proposedName),
        );
        if (!hasInstalledSkill) {
          return {
            kind: "pending_draft",
            name: draft.title,
            similarity: sim,
            draftStatus: draft.status,
          };
        }
      }
    }
  }

  // 2. Check existing installed skills -> propose updating that skill instead of spawning a clone
  let bestSkill: FrictionDedupMatch | null = null;
  for (const skill of existingSkills) {
    if (proposedName && skill.name === proposedName) {
      return { kind: "existing_skill", name: skill.name, similarity: 1 };
    }
    const sim = jaccardSimilarity(
      entryTokens,
      tokenizeForSimilarity(`${skill.name} ${skill.description}`),
    );
    if (sim >= threshold && (!bestSkill || sim > bestSkill.similarity)) {
      bestSkill = { kind: "existing_skill", name: skill.name, similarity: sim };
    }
  }

  return bestSkill;
}

/**
 * Extracts structured `## Friction` blocks emitted by an Agent at turn completion.
 * Strictly requires an explicit `## Friction` H2 heading AND all 3 structured fields
 * (`Symptom` / `Root Cause` / `Fix` in English or Chinese).
 */
export function extractFrictionEntries(text: string, sourceSessionId: string): FrictionEntry[] {
  if (!hasExplicitFrictionHeading(text)) {
    return [];
  }
  const sections = text.split(/^##\s+Friction\b[^\r\n]*/im).slice(1);
  const results: FrictionEntry[] = [];

  for (const rawSection of sections) {
    // Stop at the next H2 heading if present
    const body = rawSection.split(/\r?\n##\s+/)[0] ?? rawSection;

    const symptomMatch =
      /(?:^|\n)\s*[-*]?\s*(?:症状|Symptom)\s*[:：]\s*(.+)/i.exec(body);
    const rootCauseMatch =
      /(?:^|\n)\s*[-*]?\s*(?:根因|Root\s*Cause)\s*[:：]\s*(.+)/i.exec(body);
    const fixMatch =
      /(?:^|\n)\s*[-*]?\s*(?:确定性解法|解法|Fix|Resolution)\s*[:：]\s*(.+)/i.exec(body);
    const skillMatch =
      /(?:^|\n)\s*[-*]?\s*(?:技能名|Skill)\s*[:：]\s*([a-z0-9][a-z0-9_-]{1,63})/i.exec(body);

    const symptom = symptomMatch?.[1]?.trim();
    const rootCause = rootCauseMatch?.[1]?.trim();
    const fix = fixMatch?.[1]?.trim();

    if (symptom && rootCause && fix) {
      results.push(
        FrictionEntrySchema.parse({
          symptom: redactSecrets(symptom),
          rootCause: redactSecrets(rootCause),
          fix: redactSecrets(fix),
          sourceSessionId,
          suggestedSkillName: skillMatch?.[1]?.trim(),
        }),
      );
    }
  }

  return results;
}

/**
 * Distills a captured FrictionEntry into an `agentskills.io`-compliant SKILL.md draft proposal.
 * Secrets are redacted before drafting and double-checked by `assertNoSecrets`.
 */
export function distillSkillDraftFromFriction(
  entry: FrictionEntry,
  opts: { kind?: "skill" | "invariant"; verifiedDate?: string; updateSkillName?: string } = {},
): DistilledDraftProposal {
  const kind = opts.kind ?? "skill";
  const today = opts.verifiedDate ?? new Date().toISOString().slice(0, 10);

  if (kind === "invariant") {
    const id = `inv-${slugifySkillName(entry.suggestedSkillName ?? entry.symptom).slice(0, 24)}`;
    const rule = redactSecrets(`${entry.symptom} -> ${entry.fix}`);
    const contentMd = `- [${id}] (verified_at: ${today}) ${rule}\n`;
    assertNoSecrets(contentMd);
    return {
      kind: "invariant",
      title: id,
      contentMd,
      sourceSession: entry.sourceSessionId,
    };
  }

  const skillName = opts.updateSkillName
    ? slugifySkillName(opts.updateSkillName)
    : slugifySkillName(entry.suggestedSkillName ?? entry.rootCause);
  const description = redactSecrets(
    `Fix: ${entry.symptom.slice(0, 100)} (${entry.fix.slice(0, 100)})`,
  ).replaceAll('"', "'");

  const headingNote = opts.updateSkillName
    ? `_Proposed update to existing skill \`${skillName}\` from session \`${entry.sourceSessionId}\` on ${today}._`
    : `_Distilled from session \`${entry.sourceSessionId}\` on ${today}._`;

  const contentMd = [
    "---",
    `name: ${skillName}`,
    `description: "${description}"`,
    "---",
    "",
    `# ${skillName}`,
    "",
    "## Symptom",
    entry.symptom,
    "",
    "## Root Cause",
    entry.rootCause,
    "",
    "## Deterministic Fix",
    entry.fix,
    "",
    headingNote,
    "",
  ].join("\n");

  assertNoSecrets(contentMd);
  return {
    kind: "skill",
    title: skillName,
    contentMd,
    sourceSession: entry.sourceSessionId,
    ...(opts.updateSkillName ? { updateTargetSkill: skillName } : {}),
  };
}
