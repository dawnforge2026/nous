import type {
  KnowledgeHealthGrade,
  KnowledgeHealthKpis,
  KnowledgeHealthReport,
} from "@nous/protocol";

export interface KnowledgeHealthScoreInput {
  invalidSkillsCount: number;
  shadowedSkillsCount: number;
  staleInvariantsCount: number;
  expiredCardsCount: number;
  quotaWarningsCount: number;
  totalMemoryCards: number;
  activeMemoryCards14d: number;
  totalManagedSkills: number;
  activeSkills14d: number;
  appliedDrafts: number;
  rejectedDrafts: number;
  consolidatorRuns7d: number;
  consolidatorNoopRuns7d: number;
  l4TruncationBots: number;
  bloatedSkills: number;
  openSkillSeeds: number;
  activeStateBoards: number;
}

export function gradeFromHealthScore(score: number): KnowledgeHealthGrade {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  if (score >= 40) return "D";
  return "F";
}

/**
 * Computes an honest 0-100 Knowledge Health Score, grade (A-F), 8 KPIs, and actionable warnings.
 * Replaces blindly optimistic `healthy: true` checks when utilization, draft yield, bloat, or truncation degrade.
 */
export function computeKnowledgeHealthReport(
  input: KnowledgeHealthScoreInput,
): KnowledgeHealthReport {
  const reviewedDrafts = input.appliedDrafts + input.rejectedDrafts;
  const draftApprovalYield =
    reviewedDrafts > 0
      ? Math.round((input.appliedDrafts / reviewedDrafts) * 1000) / 1000
      : null;

  const memoryActiveUtilizationRate =
    input.totalMemoryCards > 0
      ? Math.round(
          (Math.min(input.activeMemoryCards14d, input.totalMemoryCards) / input.totalMemoryCards) *
            1000,
        ) / 1000
      : 1;

  const skillTriggerCoverageRate =
    input.totalManagedSkills > 0
      ? Math.round(
          (Math.min(input.activeSkills14d, input.totalManagedSkills) / input.totalManagedSkills) *
            1000,
        ) / 1000
      : 1;

  const consolidatorSignalRate =
    input.consolidatorRuns7d > 0
      ? Math.round(
          (Math.max(0, input.consolidatorRuns7d - input.consolidatorNoopRuns7d) /
            input.consolidatorRuns7d) *
            1000,
        ) / 1000
      : null;

  const kpis: KnowledgeHealthKpis = {
    draftApprovalYield,
    memoryActiveUtilizationRate,
    skillTriggerCoverageRate,
    consolidatorSignalRate,
    l4TruncationBots: Math.max(0, Math.trunc(input.l4TruncationBots)),
    bloatedSkills: Math.max(0, Math.trunc(input.bloatedSkills)),
    openSkillSeeds: Math.max(0, Math.trunc(input.openSkillSeeds)),
    activeStateBoards: Math.max(0, Math.trunc(input.activeStateBoards)),
  };

  let score = 100;
  const warnings: string[] = [];

  if (input.invalidSkillsCount > 0) {
    score -= Math.min(40, input.invalidSkillsCount * 20);
    warnings.push(`${input.invalidSkillsCount} invalid skill file(s) failed YAML/frontmatter validation.`);
  }
  if (input.shadowedSkillsCount > 0) {
    score -= Math.min(15, input.shadowedSkillsCount * 5);
    warnings.push(`${input.shadowedSkillsCount} skill(s) are shadowed across knowledge layers.`);
  }
  if (input.staleInvariantsCount > 0) {
    score -= Math.min(16, input.staleInvariantsCount * 4);
    warnings.push(`${input.staleInvariantsCount} invariant(s) are overdue for verification.`);
  }
  if (input.expiredCardsCount > 0) {
    score -= Math.min(12, input.expiredCardsCount * 3);
    warnings.push(`${input.expiredCardsCount} expired memory card(s) pending GC cleanup.`);
  }
  if (input.quotaWarningsCount > 0) {
    score -= Math.min(18, input.quotaWarningsCount * 6);
    warnings.push(`${input.quotaWarningsCount} memory scope(s) are near or above quota.`);
  }
  if (kpis.l4TruncationBots > 0) {
    score -= Math.min(20, kpis.l4TruncationBots * 10);
    warnings.push(
      `${kpis.l4TruncationBots} bot(s) suffer L4 memory index truncation (>50% omitted or pinned card evicted).`,
    );
  }
  if (kpis.bloatedSkills > 0) {
    score -= Math.min(18, kpis.bloatedSkills * 6);
    warnings.push(
      `${kpis.bloatedSkills} managed skill(s) exceed 6144B without references/ progressive disclosure.`,
    );
  }
  if (draftApprovalYield !== null && reviewedDrafts >= 3 && draftApprovalYield < 0.3) {
    score -= 15;
    warnings.push(
      `Low draft approval yield (${Math.round(draftApprovalYield * 100)}% across ${reviewedDrafts} reviewed drafts).`,
    );
  }
  if (input.totalMemoryCards >= 5 && memoryActiveUtilizationRate < 0.2) {
    score -= 12;
    warnings.push(
      `Low 14d memory active utilization (${Math.round(memoryActiveUtilizationRate * 100)}% of ${input.totalMemoryCards} cards).`,
    );
  }
  if (input.totalManagedSkills >= 3 && skillTriggerCoverageRate < 0.15) {
    score -= 8;
    warnings.push(
      `Low 14d skill trigger coverage (${Math.round(skillTriggerCoverageRate * 100)}% of ${input.totalManagedSkills} managed skills).`,
    );
  }
  if (
    input.consolidatorRuns7d >= 5 &&
    consolidatorSignalRate !== null &&
    consolidatorSignalRate < 0.2
  ) {
    score -= 10;
    warnings.push(
      `High consolidator no-op rate (${Math.round((1 - consolidatorSignalRate) * 100)}% over last 7d).`,
    );
  }
  if (kpis.openSkillSeeds >= 10) {
    score -= 5;
    warnings.push(`${kpis.openSkillSeeds} open skill seeds awaiting sleep reflection.`);
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  return {
    score: clampedScore,
    grade: gradeFromHealthScore(clampedScore),
    kpis,
    warnings,
  };
}
