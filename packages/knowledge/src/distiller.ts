import { FrictionEntrySchema, type FrictionEntry, type SkillDraftKind } from "@nous/protocol";
import { assertNoSecrets, redactSecrets } from "./secret-guard.js";

export interface DistilledDraftProposal {
  kind: SkillDraftKind;
  title: string;
  contentMd: string;
  sourceSession: string;
}

function slugifySkillName(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return ascii.length >= 2 ? ascii : `skill-${Date.now().toString(36)}`;
}

/**
 * Extracts structured `## Friction` blocks emitted by an Agent at turn completion.
 * Supports both Chinese (`症状 / 根因 / 确定性解法`) and English (`Symptom / Root Cause / Fix`) keys.
 */
export function extractFrictionEntries(text: string, sourceSessionId: string): FrictionEntry[] {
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
  opts: { kind?: "skill" | "invariant"; verifiedDate?: string } = {},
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

  const skillName = slugifySkillName(entry.suggestedSkillName ?? entry.rootCause);
  const description = redactSecrets(
    `Fix: ${entry.symptom.slice(0, 100)} (${entry.fix.slice(0, 100)})`,
  ).replaceAll('"', "'");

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
    `_Distilled from session \`${entry.sourceSessionId}\` on ${today}._`,
    "",
  ].join("\n");

  assertNoSecrets(contentMd);
  return {
    kind: "skill",
    title: skillName,
    contentMd,
    sourceSession: entry.sourceSessionId,
  };
}
