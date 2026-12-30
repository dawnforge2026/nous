import { describe, expect, it } from "vitest";
import type { MemoryCardDetail, SkillDraft, SkillIndexEntry } from "@nous/protocol";
import {
  evaluateDraftQualityGate,
  hasCrossLingualTechnicalOverlap,
  isLowInformationErrorFingerprint,
  mineReflectionClusters,
  normalizeErrorFingerprint,
} from "./index.js";

function makePitfallCard(overrides: Partial<MemoryCardDetail> = {}): MemoryCardDetail {
  return {
    scope: "project",
    scopeId: "demo-repo",
    scopeLabel: "demo-repo",
    category: "pitfall",
    key: "sqlite-wal-busy-timeout",
    relativePath: "projects/demo-repo/memory/pitfall/sqlite-wal-busy-timeout.md",
    summary: "并发写入 SQLite 前必须设置 PRAGMA busy_timeout 和 WAL 模式",
    content: "多进程写入 SQLite 时若未开启 WAL 与 busy_timeout 会触发 SQLITE_BUSY。",
    updatedAt: "2026-12-28",
    verifiedAt: "2026-12-28",
    ttlDays: null,
    expiresAt: null,
    isExpired: false,
    isStale: false,
    sourceSession: "sess_real_1",
    byteSize: 180,
    hitCount: 5,
    lastHitAt: Date.UTC(2026, 11, 29),
    ...overrides,
  };
}

describe("Sleep Reflection Precision — Layer Discipline, Cross-Lingual Immunity & Error Denoising (@nous/knowledge)", () => {
  it("L4 -> L2 discipline: skips working L4 pitfall cards with no matching skill, patches matching managed skills, and only promotes to invariant when userCorrected >= 2 across >= 3 real sessions", () => {
    const nowMs = Date.UTC(2026, 11, 30);

    // 1. Working L4 pitfall card (high helped + evidence, userCorrected=0, no matching skill) -> 0 clusters
    const workingCard = makePitfallCard({
      key: "bwrap-apparmor-probe",
      summary: "Probe bwrap --unshare-user live on Ubuntu 24.04 AppArmor hosts",
      content: "Never assume bwrap works merely because the binary exists.",
      evidence: [
        { session: "s1", date: "2026-12-25" },
        { session: "s2", date: "2026-12-26" },
        { session: "s3", date: "2026-12-27" },
      ],
    });
    const resWorkingNoSkill = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: workingCard,
          totalInjections: 8,
          helped: 6,
          errorPrevented: 2,
          userCorrected: 0,
          lastUsedAt: nowMs - 1000,
          sessionIds: ["s1", "s2", "s3", "s4"],
        },
      ],
      existingSkills: [],
      rejectedDrafts: [],
    });
    expect(resWorkingNoSkill.countsByKind.mature_pitfall_promotion).toBe(0);

    // 2. Working L4 pitfall card matching a MANAGED skill -> emits skill patch (NOT invariant!)
    const managedK8sSkill: SkillIndexEntry = {
      name: "k8s-canary-rollout",
      description: "Kubernetes canary rollout traffic splitting and ImagePullBackOff diagnostics.",
      path: "global/skills/k8s-canary-rollout/SKILL.md",
      source: "global",
      triggers: {
        keywords: ["k8s canary", "canary rollout", "ImagePullBackOff"],
        commands: ["kubectl rollout status"],
      },
    };
    const externalK8sSkill: SkillIndexEntry = {
      ...managedK8sSkill,
      name: "external-k8s-helper",
      source: "external",
      path: "/ext/k8s/SKILL.md",
    };
    const k8sPitfall = makePitfallCard({
      key: "k8s-canary-rollout-pullsecret",
      summary: "Check namespace pullSecret during k8s canary rollout ImagePullBackOff",
      content: "Run kubectl rollout status and inspect pullSecret when canary rollout fails.",
      triggers: { keywords: ["k8s canary", "canary rollout", "ImagePullBackOff"] },
      evidence: [
        { session: "s1", date: "2026-12-25" },
        { session: "s2", date: "2026-12-26" },
        { session: "s3", date: "2026-12-27" },
      ],
    });

    // External-only skill MUST NOT be patched
    const resExternalOnly = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: k8sPitfall,
          totalInjections: 5,
          helped: 4,
          errorPrevented: 1,
          userCorrected: 0,
          lastUsedAt: nowMs - 1000,
        },
      ],
      existingSkills: [externalK8sSkill],
      rejectedDrafts: [],
    });
    expect(resExternalOnly.countsByKind.mature_pitfall_promotion).toBe(0);

    // Managed skill -> skill patch!
    const resManagedSkill = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: k8sPitfall,
          totalInjections: 5,
          helped: 4,
          errorPrevented: 1,
          userCorrected: 0,
          lastUsedAt: nowMs - 1000,
        },
      ],
      existingSkills: [managedK8sSkill],
      rejectedDrafts: [],
    });
    expect(resManagedSkill.countsByKind.mature_pitfall_promotion).toBe(1);
    const patchCluster = resManagedSkill.clusters[0]!;
    expect(patchCluster.suggestedDraftKind).toBe("skill");
    expect(patchCluster.suggestedDraftMode).toBe("patch");
    expect(patchCluster.targetSkillName).toBe("k8s-canary-rollout");
    expect(patchCluster.sourceMemoryCardKey).toBe(
      "project:demo-repo:pitfall:k8s-canary-rollout-pullsecret",
    );

    // 3. Synthetic "memory_promotion" session does NOT count toward distinctRealSessions >= 3
    const insufficientRealSessionsCard = makePitfallCard({
      key: "under-threshold-pitfall",
      summary: "Always pass --frozen-lockfile in CI",
      sourceSession: "memory_promotion",
      evidence: [
        { session: "sess_real_a", date: "2026-12-26" },
        { session: "sess_real_b", date: "2026-12-27" },
        { session: "memory_promotion", date: "2026-12-28" },
      ],
    });
    const resUnderSessions = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: insufficientRealSessionsCard,
          totalInjections: 4,
          helped: 1,
          errorPrevented: 0,
          userCorrected: 3,
          lastUsedAt: nowMs - 1000,
        },
      ],
      existingSkills: [],
      rejectedDrafts: [],
    });
    expect(resUnderSessions.countsByKind.mature_pitfall_promotion).toBe(0);

    // 4. userCorrected >= 2 AND distinctRealSessions >= 3 -> promotes to L2 invariant!
    const failingL4Card = makePitfallCard({
      key: "windows-ebusy-teardown",
      summary: "Await child close after killProcessTree before deleting temp cwd",
      sourceSession: "sess_real_1",
      evidence: [
        { session: "sess_real_1", date: "2026-12-25" },
        { session: "sess_real_2", date: "2026-12-26" },
      ],
    });
    const resPromoteInv = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: failingL4Card,
          totalInjections: 5,
          helped: 1,
          errorPrevented: 0,
          userCorrected: 2,
          lastUsedAt: nowMs - 1000,
          sessionIds: ["sess_real_3"],
        },
      ],
      existingSkills: [],
      rejectedDrafts: [],
    });
    expect(resPromoteInv.countsByKind.mature_pitfall_promotion).toBe(1);
    const invCluster = resPromoteInv.clusters[0]!;
    expect(invCluster.suggestedDraftKind).toBe("invariant");
    expect(invCluster.sessionIds).toEqual(["sess_real_1", "sess_real_2", "sess_real_3"]);
    expect(invCluster.sourceMemoryCardKey).toBe(
      "project:demo-repo:pitfall:windows-ebusy-teardown",
    );
  });

  it("blocks cross-lingual Chinese <-> English rejected drafts via clusterFingerprint, sourceMemoryCardKey, and legacy technical slug overlap", () => {
    const zhCard = makePitfallCard({
      evidence: [
        { session: "s1", date: "2026-12-25" },
        { session: "s2", date: "2026-12-26" },
        { session: "s3", date: "2026-12-27" },
      ],
    });

    // Case A: Rejected English draft WITH qualityReport.clusterFingerprint & sourceMemoryCardKey
    const rejectedWithReport: Pick<
      SkillDraft,
      "id" | "title" | "contentMd" | "status" | "kind" | "qualityReport"
    > = {
      id: "draft_rej_en_1",
      kind: "invariant",
      status: "rejected",
      title: "Enable SQLite busy timeout before writes",
      contentMd:
        "- [inv-sqlite-busy] (verified_at: 2026-12-29) Configure busy timeout before concurrent writes.\n",
      qualityReport: {
        passed: true,
        hygienePassed: true,
        budgetPassed: true,
        dedupPassed: true,
        sourceSessions: ["s1", "s2", "s3"],
        rejectionReasons: [],
        clusterFingerprint: "project:demo-repo:pitfall/sqlite-wal-busy-timeout",
        sourceMemoryCardKey: "project:demo-repo:pitfall:sqlite-wal-busy-timeout",
      },
    };

    const minedWithReport = mineReflectionClusters({
      minClusterSessions: 2,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: zhCard,
          totalInjections: 6,
          helped: 1,
          errorPrevented: 0,
          userCorrected: 3,
          lastUsedAt: Date.UTC(2026, 11, 29),
        },
      ],
      existingSkills: [],
      rejectedDrafts: [rejectedWithReport],
    });
    expect(minedWithReport.countsByKind.mature_pitfall_promotion).toBe(0);

    // Gate 3 ALSO rejects replay via clusterFingerprint / sourceMemoryCardKey even if text differs completely
    const gateByKey = evaluateDraftQualityGate({
      kind: "invariant",
      title: "Totally rephrased title",
      contentMd:
        "- [inv-rephrased-rule] (verified_at: 2026-12-30) Always serialize writes carefully.\n",
      existingDrafts: [rejectedWithReport],
      clusterFingerprint: "project:demo-repo:pitfall/sqlite-wal-busy-timeout",
      sourceMemoryCardKey: "project:demo-repo:pitfall:sqlite-wal-busy-timeout",
      allowMemoryPromotionInvariant: true,
    });
    expect(gateByKey.passed).toBe(false);
    expect(gateByKey.dedupPassed).toBe(false);
    expect(gateByKey.rejectionReasons.join(" ")).toContain("dedup_rejected_fingerprint");
    expect(gateByKey.clusterFingerprint).toBe("project:demo-repo:pitfall/sqlite-wal-busy-timeout");
    expect(gateByKey.sourceMemoryCardKey).toBe(
      "project:demo-repo:pitfall:sqlite-wal-busy-timeout",
    );

    // Case B: Legacy rejected English draft WITHOUT qualityReport still blocks Chinese card via canonical technical slug overlap
    const legacyRejected: Pick<
      SkillDraft,
      "id" | "title" | "contentMd" | "status" | "kind" | "qualityReport"
    > = {
      id: "draft_rej_legacy",
      kind: "invariant",
      status: "rejected",
      title: "Configure SQLite WAL busy_timeout",
      contentMd:
        "- [inv-sqlite-wal-busy-timeout] (verified_at: 2026-12-28) Always set PRAGMA busy_timeout and WAL mode before concurrent SQLite writes.\n",
      qualityReport: null,
    };
    expect(
      hasCrossLingualTechnicalOverlap(
        `${zhCard.key} ${zhCard.summary}`,
        `${legacyRejected.title} ${legacyRejected.contentMd}`,
      ),
    ).toBe(true);

    const minedLegacy = mineReflectionClusters({
      minClusterSessions: 2,
      skillSeeds: [],
      toolErrorsBySession: [],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [
        {
          card: zhCard,
          totalInjections: 6,
          helped: 1,
          errorPrevented: 0,
          userCorrected: 3,
          lastUsedAt: Date.UTC(2026, 11, 29),
        },
      ],
      existingSkills: [],
      rejectedDrafts: [legacyRejected],
    });
    expect(minedLegacy.countsByKind.mature_pitfall_promotion).toBe(0);
  });

  it("Gate 3 deduplicates invariants against existingInvariants, vector thresholds, and L4 pitfall restatements (unless [guard:deny:...] or allowMemoryPromotionInvariant)", () => {
    const existingInvariants = [
      {
        id: "inv-nodenext-js-ext",
        rule: "Always append .js extensions to relative TypeScript imports under NodeNext ESM.",
        scope: "global",
      },
    ];
    const existingMemoryCards = [
      {
        scope: "project",
        scopeId: "demo-repo",
        category: "pitfall",
        key: "bwrap-apparmor-probe",
        summary: "Probe bwrap --unshare-user live on Ubuntu 24.04 AppArmor hosts",
      },
    ];

    // 1. Duplicates existing invariant by normalized ID
    const dupInvId = evaluateDraftQualityGate({
      kind: "invariant",
      title: "ESM extension rule",
      contentMd:
        "- [inv-nodenext-js-ext] (verified_at: 2026-12-30) Keep relative imports explicit.\n",
      existingInvariants,
    });
    expect(dupInvId.passed).toBe(false);
    expect(dupInvId.rejectionReasons.join(" ")).toContain("dedup_existing_invariant");

    // 2. Duplicates existing invariant via vector cosine >= 0.80
    const dupInvVec = evaluateDraftQualityGate({
      kind: "invariant",
      title: "Novel wording invariant",
      contentMd:
        "- [inv-completely-new-slug] (verified_at: 2026-12-30) Ensure every module specifier compiles cleanly.\n",
      existingInvariants,
      maxExistingInvariantSimilarity: 0.84,
    });
    expect(dupInvVec.passed).toBe(false);
    expect(dupInvVec.rejectionReasons.join(" ")).toContain("dedup_existing_invariant_vector");

    // 3. Vector rejected-draft immunity >= 0.80
    const dupRejVec = evaluateDraftQualityGate({
      kind: "invariant",
      title: "Translated rejected rule",
      contentMd:
        "- [inv-translated-rule] (verified_at: 2026-12-30) Prefer explicit verification commands.\n",
      maxRejectedDraftSimilarity: 0.82,
    });
    expect(dupRejVec.passed).toBe(false);
    expect(dupRejVec.rejectionReasons.join(" ")).toContain("dedup_rejected_vector_immunity");

    // 4. Merely restates existing L4 pitfall card without [guard:deny:...] or allowMemoryPromotionInvariant -> REJECTED
    const pitfallRestatement = evaluateDraftQualityGate({
      kind: "invariant",
      title: "Probe bwrap AppArmor",
      contentMd:
        "- [inv-probe-bwrap] (verified_at: 2026-12-30) Probe bwrap --unshare-user live on Ubuntu 24.04 AppArmor hosts.\n",
      existingMemoryCards,
      sourceMemoryCardKey: "project:demo-repo:pitfall:bwrap-apparmor-probe",
    });
    expect(pitfallRestatement.passed).toBe(false);
    expect(pitfallRestatement.rejectionReasons.join(" ")).toContain("dedup_l4_pitfall_restatement");

    // 5. Same pitfall with hard [guard:deny:...] -> ALLOWED
    const pitfallWithGuard = evaluateDraftQualityGate({
      kind: "invariant",
      title: "Block unverified bwrap flag",
      contentMd:
        "- [inv-deny-unsafe-bwrap] (verified_at: 2026-12-30) Never bypass bwrap probe [guard:deny:cmd=bwrap --force-skip-probe]\n",
      existingMemoryCards,
      sourceMemoryCardKey: "project:demo-repo:pitfall:bwrap-apparmor-probe",
    });
    expect(pitfallWithGuard.passed).toBe(true);

    // 6. Same pitfall with allowMemoryPromotionInvariant: true (verified by miner) -> ALLOWED
    const pitfallPromoted = evaluateDraftQualityGate({
      kind: "invariant",
      title: "Probe bwrap AppArmor",
      contentMd:
        "- [inv-probe-bwrap] (verified_at: 2026-12-30) Probe bwrap --unshare-user live on Ubuntu 24.04 AppArmor hosts.\n",
      existingMemoryCards,
      sourceMemoryCardKey: "project:demo-repo:pitfall:bwrap-apparmor-probe",
      allowMemoryPromotionInvariant: true,
    });
    expect(pitfallPromoted.passed).toBe(true);
  });

  it("filters generic low-information tool errors while retaining specific actionable recurring errors with enriched sample context", () => {
    const noisyErrors = [
      { toolName: "read_file", errorText: "file does not exist" },
      { toolName: "read_file", errorText: "ENOENT: no such file or directory, open '/home/alice/a.ts'" },
      { toolName: "run_command", errorText: "Command exited with code 1" },
      { toolName: "run_command", errorText: "exit code 1" },
      { toolName: "run_command", errorText: "timeout" },
      { toolName: "run_command", errorText: "aborted" },
      { toolName: "run_command", errorText: "permission denied" },
    ];
    for (const item of noisyErrors) {
      const fp = normalizeErrorFingerprint(item.errorText, item.toolName);
      expect(isLowInformationErrorFingerprint(fp), `${item.toolName}: ${item.errorText}`).toBe(true);
    }

    const nowMs = Date.UTC(2026, 11, 30);
    const mined = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: [],
      toolErrorsBySession: [
        // Noisy errors across 3 sessions -> MUST produce 0 clusters
        ...noisyErrors.flatMap((ne, idx) => [
          { sessionId: `s_noise_a_${idx}`, toolName: ne.toolName, errorText: ne.errorText, createdAt: nowMs - 2000 },
          { sessionId: `s_noise_b_${idx}`, toolName: ne.toolName, errorText: ne.errorText, createdAt: nowMs - 1000 },
        ]),
        // Actionable specific error across 2 sessions -> MUST produce 1 cluster with enriched context
        {
          sessionId: "s_real_err_1",
          toolName: "run_command",
          errorText: "SqliteError: SQLITE_BUSY: database is locked during schema migration",
          contextCue: "pnpm --filter @nous/core-engine test",
          recoveredInTurn: true,
          createdAt: nowMs - 5000,
        },
        {
          sessionId: "s_real_err_2",
          toolName: "run_command",
          errorText: "SqliteError: SQLITE_BUSY: database is locked during schema migration",
          contextCue: "pnpm --filter @nous/hub test",
          recoveredInTurn: false,
          createdAt: nowMs - 3000,
        },
      ],
      userCorrectionsBySession: [],
      memoryCardsWithUtility: [],
      existingSkills: [],
      rejectedDrafts: [],
    });

    expect(mined.countsByKind.recurring_error).toBe(1);
    const errCluster = mined.clusters[0]!;
    expect(errCluster.fingerprint).toContain("sqlite_busy");
    expect(errCluster.samples[0]).toContain("tool=run_command");
    expect(errCluster.samples[0]).toContain("recovered=yes");
  });
});
