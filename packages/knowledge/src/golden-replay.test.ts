import { describe, expect, it } from "vitest";
import type { MemoryCardDetail, SkillDraft, SkillIndexEntry, SkillSeed } from "@nous/protocol";
import {
  buildUnifiedDiff,
  checkDraftHygiene,
  computeKnowledgeHealthReport,
  evaluateDraftQualityGate,
  isSafeAutoApplicableSkillPatch,
  mineReflectionClusters,
  normalizeErrorFingerprint,
} from "./index.js";

function makeSkillMd(params: {
  name: string;
  description: string;
  keywords?: string[];
  commands?: string[];
  errorPatterns?: string[];
  body: string;
}): string {
  const triggerLines: string[] = [];
  if (params.keywords?.length || params.commands?.length || params.errorPatterns?.length) {
    triggerLines.push("triggers:");
    if (params.keywords?.length) {
      triggerLines.push("  keywords:");
      for (const kw of params.keywords) triggerLines.push(`    - ${JSON.stringify(kw)}`);
    }
    if (params.commands?.length) {
      triggerLines.push("  commands:");
      for (const cmd of params.commands) triggerLines.push(`    - ${JSON.stringify(cmd)}`);
    }
    if (params.errorPatterns?.length) {
      triggerLines.push("  errorPatterns:");
      for (const pat of params.errorPatterns) triggerLines.push(`    - ${JSON.stringify(pat)}`);
    }
  }
  return [
    "---",
    `name: ${params.name}`,
    `description: ${JSON.stringify(params.description)}`,
    ...triggerLines,
    "---",
    "",
    params.body,
    "",
  ].join("\n");
}

function makeMemoryCard(overrides: Partial<MemoryCardDetail> = {}): MemoryCardDetail {
  return {
    scope: "project",
    scopeId: "demo-repo",
    scopeLabel: "demo-repo",
    category: "pitfall",
    key: "sqlite-wal-lock",
    relativePath: "projects/demo-repo/memory/pitfall/sqlite-wal-lock.md",
    summary: "Run PRAGMA busy_timeout before concurrent SQLite writes.",
    content: "Always configure PRAGMA busy_timeout=5000 before opening a second SQLite writer.",
    updatedAt: "2026-12-20",
    verifiedAt: "2026-12-20",
    ttlDays: null,
    expiresAt: null,
    isExpired: false,
    isStale: false,
    sourceSession: "sess_demo_1",
    byteSize: 120,
    hitCount: 0,
    lastHitAt: null,
    ...overrides,
  };
}

describe("Knowledge & Memory OS v2 — Phase 3 Pure Engines (Miner, 6-Gate Quality, Health Score)", () => {
  it("mines all 5 cross-session cluster kinds deterministically without LLM", () => {
    const nowMs = Date.UTC(2026, 11, 30);
    const seeds: SkillSeed[] = [
      {
        id: "seed_1",
        botId: "bot_dev",
        projectId: "proj_1",
        scope: "bot",
        domainTags: ["docker", "buildx"],
        title: "Multi-arch container buildx cache warmup",
        problem: "Cross-arch docker buildx fails when binfmt qemu is unregistered",
        steps: ["Check buildx builder", "Install qemu binfmt", "Run buildx build with cache"],
        verification: "docker buildx inspect returns linux/amd64 and linux/arm64",
        sourceSession: "s1",
        turnIndex: 2,
        status: "open",
        clusterId: null,
        createdAt: nowMs - 86_400_000,
        updatedAt: nowMs - 86_400_000,
      },
      {
        id: "seed_2",
        botId: "bot_dev",
        projectId: "proj_1",
        scope: "bot",
        domainTags: ["docker", "buildx"],
        title: "Container buildx multi-arch cache setup",
        problem: "Docker buildx cross-platform build fails without qemu binfmt",
        steps: ["Inspect buildx builder", "Register qemu binfmt", "Build with gha cache"],
        verification: "buildx build succeeds for amd64 and arm64",
        sourceSession: "s2",
        turnIndex: 4,
        status: "open",
        clusterId: null,
        createdAt: nowMs - 43_200_000,
        updatedAt: nowMs - 43_200_000,
      },
    ];

    const fp1 = normalizeErrorFingerprint(
      "Error: EACCES permission denied writing /home/alice/work/dist/out.js at 2026-12-29T10:11:12Z",
      "run_command",
    );
    const fp2 = normalizeErrorFingerprint(
      "Error: EACCES permission denied writing /home/bob/repo/dist/out.js at 2026-12-30T11:22:33Z",
      "run_command",
    );
    expect(fp1).toBe(fp2);

    const maturePitfall = makeMemoryCard({
      key: "windows-ebusy-teardown",
      summary: "Await child close after killProcessTree before deleting temp cwd",
      evidence: [
        { session: "s1", date: "2026-12-25" },
        { session: "s2", date: "2026-12-26" },
        { session: "s3", date: "2026-12-27" },
      ],
    });
    const deadWeightCard = makeMemoryCard({
      category: "map",
      key: "unused-legacy-module",
      summary: "Legacy module never helped",
      updatedAt: "2026-10-01",
      verifiedAt: "2026-10-01",
      hitCount: 0,
    });

    const mined = mineReflectionClusters({
      minClusterSessions: 2,
      nowMs,
      skillSeeds: seeds,
      toolErrorsBySession: [
        {
          sessionId: "s10",
          botId: "bot_dev",
          toolName: "run_command",
          errorText: "Error: EACCES permission denied writing /home/alice/work/dist/out.js",
          createdAt: nowMs - 10_000,
        },
        {
          sessionId: "s11",
          botId: "bot_dev",
          toolName: "run_command",
          errorText: "Error: EACCES permission denied writing /home/bob/work/dist/out.js",
          createdAt: nowMs - 5_000,
        },
      ],
      userCorrectionsBySession: [
        {
          sessionId: "s20",
          promptText: "Remember: always run pnpm typecheck before opening a pull request",
          createdAt: nowMs - 20_000,
        },
        {
          sessionId: "s21",
          promptText: "Remember to always run pnpm typecheck before opening any pull request",
          createdAt: nowMs - 10_000,
        },
      ],
      memoryCardsWithUtility: [
        {
          card: maturePitfall,
          totalInjections: 4,
          helped: 3,
          errorPrevented: 1,
          userCorrected: 2,
          lastUsedAt: nowMs - 1000,
        },
        {
          card: deadWeightCard,
          totalInjections: 12,
          helped: 0,
          errorPrevented: 0,
          userCorrected: 0,
          lastUsedAt: nowMs - 1000,
        },
      ],
      existingSkills: [],
      rejectedDrafts: [],
    });

    expect(mined.countsByKind.skill_seed_cluster).toBe(1);
    expect(mined.countsByKind.recurring_error).toBe(1);
    expect(mined.countsByKind.repeated_correction).toBe(1);
    expect(mined.countsByKind.mature_pitfall_promotion).toBe(1);
    expect(mined.countsByKind.dead_weight_memory).toBe(1);
  });

  it("10-Case Golden Draft Quality Gate & Shadow Replay: 100% rejects garbage drafts, 100% approves clean parameterized skills & safe patches", () => {
    const unrelatedPrompts = [
      "Summarize the quarterly roadmap document",
      "Check the status of staging deployment",
      "Refactor the CSS button border radius in web UI",
      "Explain how SQLite WAL checkpoints work",
      "Generate release notes for version 0.9.5",
      "Review the TypeScript schema changes in protocol",
      "List open pull requests in the repository",
      "Investigate high CPU usage on the Linux worker",
      "Compare two caching strategies for session queries",
      "Update the README installation section",
      "Verify dark mode contrast on the sidebar navigation",
      "Check cron job schedule next run times",
    ];

    const existingSkillMd = makeSkillMd({
      name: "k8s-canary-rollout",
      description: "Run phased Kubernetes canary rollouts with automated health verification.",
      keywords: ["canary rollout", "k8s canary"],
      commands: ["kubectl rollout status"],
      body: "## Workflow\n1. Apply canary manifest to `<namespace>`.\n2. Run `kubectl rollout status deployment/<app>`.\n3. Verify error budget before promoting to 100%.",
    });

    const existingSkills: SkillIndexEntry[] = [
      {
        name: "k8s-canary-rollout",
        description: "Run phased Kubernetes canary rollouts with automated health verification.",
        path: "global/skills/k8s-canary-rollout/SKILL.md",
        source: "global",
        triggers: { keywords: ["canary rollout", "k8s canary"], commands: ["kubectl rollout status"] },
      },
    ];

    const rejectedDrafts: Array<Pick<SkillDraft, "id" | "title" | "contentMd" | "status" | "kind">> = [
      {
        id: "draft_rej_1",
        kind: "skill",
        status: "rejected",
        title: "Legacy Redis Flush Playbook",
        contentMd: makeSkillMd({
          name: "legacy-redis-flush",
          description: "Flush all keys in a legacy Redis cluster during maintenance windows.",
          body: "## Steps\n1. Connect to `<redisHost>`.\n2. Execute `FLUSHALL` carefully.",
        }),
      },
    ];

    // ---- 5 Garbage Drafts (MUST be 100% REJECTED) ----
    const garbageCases: Array<{ label: string; report: ReturnType<typeof evaluateDraftQualityGate> }> = [
      {
        label: "G1: hardcoded /home/<user> path",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "Fix build script",
          contentMd: makeSkillMd({
            name: "fix-build-script",
            description: "Fix build failure in local checkout directory.",
            body: "## Steps\n1. Run `cd /home/alice/project && pnpm build`.\n2. Verify dist output.",
          }),
        }),
      },
      {
        label: "G2: /tmp/ + sess_* + recover-scratch-* raw command slug",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "recover-scratch-python3-script",
          contentMd: makeSkillMd({
            name: "recover-scratch-python3",
            description: "Recover scratch python script after error in sess_a1b2c3d4.",
            body: "## Steps\n1. Run `python3 /tmp/run_check.py` for sess_a1b2c3d4.",
          }),
        }),
      },
      {
        label: "G3: previously rejected draft resurrection (Gate 3)",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "Legacy Redis Flush Playbook",
          contentMd: makeSkillMd({
            name: "legacy-redis-flush",
            description: "Flush all keys in a legacy Redis cluster during maintenance windows.",
            body: "## Steps\n1. Connect to `<redisHost>`.\n2. Execute `FLUSHALL` carefully.",
          }),
          existingDrafts: rejectedDrafts,
        }),
      },
      {
        label: "G4: overly broad trigger failing Shadow Replay FP >= 8% (Gate 5)",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "Overly broad status helper",
          contentMd: makeSkillMd({
            name: "broad-status-helper",
            description: "Helper for inspecting generic status and repository updates.",
            keywords: ["the", "status", "check", "update"],
            body: "## Steps\n1. Check `<target>` status.\n2. Verify output.",
          }),
          sourcePrompts: ["Check status of widget"],
          unrelatedPrompts,
        }),
      },
      {
        label: "G5: oversized >6144B SKILL.md body failing Gate 2 + low critic score",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "Bloated monolith guide",
          contentMd: makeSkillMd({
            name: "bloated-monolith-guide",
            description: "A huge monolithic skill without progressive disclosure references.",
            body: `## Steps\n${"- Step detail line for verbose playbook\n".repeat(220)}`,
          }),
          criticScores: { generalizability: 3, actionability: 4, nonRedundancy: 4 },
        }),
      },
    ];

    for (const tc of garbageCases) {
      expect(tc.report.passed, tc.label).toBe(false);
      expect(tc.report.rejectionReasons.length, tc.label).toBeGreaterThan(0);
    }

    // ---- 5 Clean Parameterized Skills & Safe Patches (MUST be 100% APPROVED) ----
    const cleanCases = [
      {
        label: "C1: parameterized buildx skill",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "Multi-Arch Buildx Cache",
          contentMd: makeSkillMd({
            name: "multi-arch-buildx-cache",
            description: "Configure QEMU binfmt and BuildKit cache for multi-arch container builds.",
            keywords: ["buildx", "binfmt", "multi-arch"],
            commands: ["docker buildx build"],
            body: "## Steps\n1. Inspect builder with `docker buildx inspect <builder>`.\n2. Register QEMU binfmt handlers.\n3. Run `docker buildx build --platform linux/amd64,linux/arm64 <context>`.\n## Verification\n- Confirm manifest digest lists both architectures.",
          }),
          existingSkills,
          existingDrafts: rejectedDrafts,
          sourcePrompts: [
            "Fix docker buildx multi-arch build failure",
            "How to configure binfmt for docker buildx",
          ],
          unrelatedPrompts,
          criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 4 },
        }),
      },
      {
        label: "C2: parameterized gRPC deadline debugging skill",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "gRPC Deadline Propagation Audit",
          contentMd: makeSkillMd({
            name: "grpc-deadline-audit",
            description: "Diagnose DEADLINE_EXCEEDED cascades across upstream gRPC hops.",
            keywords: ["DEADLINE_EXCEEDED", "grpc deadline"],
            errorPatterns: ["DEADLINE_EXCEEDED"],
            body: "## Steps\n1. Capture upstream span deadlines for `<serviceName>`.\n2. Verify context timeout propagation.\n3. Add bounded retry budget with jitter.",
          }),
          existingSkills,
          sourcePrompts: ["Investigate gRPC DEADLINE_EXCEEDED in payment gateway"],
          unrelatedPrompts,
          criticScores: { generalizability: 4, actionability: 5, nonRedundancy: 5 },
        }),
      },
      {
        label: "C3: parameterized PostgreSQL lock triage skill",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "PostgreSQL Lock Wait Triage",
          contentMd: makeSkillMd({
            name: "postgres-lock-triage",
            description: "Identify blocking transactions via pg_locks and pg_stat_activity.",
            keywords: ["pg_locks", "postgres deadlock", "lock timeout"],
            body: "## Steps\n1. Query `pg_blocking_pids(pid)` against `<dbName>`.\n2. Inspect idle-in-transaction sessions.\n3. Apply `lock_timeout` before DDL migrations.",
          }),
          existingSkills,
          sourcePrompts: ["Diagnose postgres deadlock using pg_locks"],
          unrelatedPrompts,
          criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
        }),
      },
      {
        label: "C4: clean invariant proposal",
        report: evaluateDraftQualityGate({
          kind: "invariant",
          title: "Always run typecheck before PR",
          contentMd: "- [inv-typecheck-before-pr] (verified_at: 2026-12-30) Always run `pnpm typecheck` before opening any pull request.",
          existingDrafts: rejectedDrafts,
          criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 4 },
        }),
      },
      {
        label: "C5: safe additive skill patch to k8s-canary-rollout",
        report: evaluateDraftQualityGate({
          kind: "skill",
          title: "Patch k8s-canary-rollout with ImagePullBackOff pitfall",
          draftMode: "patch",
          targetSkillName: "k8s-canary-rollout",
          existingSkillMd,
          contentMd: makeSkillMd({
            name: "k8s-canary-rollout",
            description: "Run phased Kubernetes canary rollouts with automated health verification.",
            keywords: ["canary rollout", "k8s canary", "ImagePullBackOff"],
            commands: ["kubectl rollout status"],
            errorPatterns: ["ImagePullBackOff"],
            body: "## Workflow\n1. Apply canary manifest to `<namespace>`.\n2. Run `kubectl rollout status deployment/<app>`.\n3. Verify error budget before promoting to 100%.\n\n## Pitfalls\n- If pods hit `ImagePullBackOff`, verify the registry pullSecret in `<namespace>` before retrying.",
          }),
          existingSkills,
          sourcePrompts: ["Canary rollout hit ImagePullBackOff in cluster"],
          unrelatedPrompts,
          criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
        }),
      },
    ];

    for (const tc of cleanCases) {
      expect(tc.report.passed, `${tc.label}: ${tc.report.rejectionReasons.join("; ")}`).toBe(true);
    }
    expect(cleanCases[4]!.report.unifiedDiff).toContain("+");

    // Gate 6 Safe Patch Classifier checks
    const safePatchedMd = makeSkillMd({
      name: "k8s-canary-rollout",
      description: "Run phased Kubernetes canary rollouts with automated health verification.",
      keywords: ["canary rollout", "k8s canary", "ImagePullBackOff"],
      commands: ["kubectl rollout status"],
      errorPatterns: ["ImagePullBackOff"],
      body: "## Workflow\n1. Apply canary manifest to `<namespace>`.\n2. Run `kubectl rollout status deployment/<app>`.\n3. Verify error budget before promoting to 100%.\n\n## Pitfalls\n- If pods hit `ImagePullBackOff`, verify the registry pullSecret in `<namespace>` before retrying.",
    });
    expect(
      isSafeAutoApplicableSkillPatch({
        existingSkillMd,
        patchedSkillMd: safePatchedMd,
        draftMode: "patch",
        targetSkillName: "k8s-canary-rollout",
      }).safe,
    ).toBe(true);

    // Unsafe patch: deletes an existing workflow line -> MUST fail Gate 6
    const deletingPatchMd = makeSkillMd({
      name: "k8s-canary-rollout",
      description: "Run phased Kubernetes canary rollouts with automated health verification.",
      keywords: ["canary rollout", "k8s canary"],
      commands: ["kubectl rollout status"],
      body: "## Workflow\n1. Apply canary manifest to `<namespace>`.\n- Added tip bullet.",
    });
    expect(
      isSafeAutoApplicableSkillPatch({
        existingSkillMd,
        patchedSkillMd: deletingPatchMd,
        draftMode: "patch",
        targetSkillName: "k8s-canary-rollout",
      }).safe,
    ).toBe(false);

    // Unsafe patch: > 600B delta -> MUST fail Gate 6
    const hugePatchMd = makeSkillMd({
      name: "k8s-canary-rollout",
      description: "Run phased Kubernetes canary rollouts with automated health verification.",
      keywords: ["canary rollout", "k8s canary"],
      commands: ["kubectl rollout status"],
      body: `## Workflow\n1. Apply canary manifest to \`<namespace>\`.\n2. Run \`kubectl rollout status deployment/<app>\`.\n3. Verify error budget before promoting to 100%.\n\n## Pitfalls\n${"- Very verbose repeated pitfall advice line for budget overflow check.\n".repeat(15)}`,
    });
    expect(
      isSafeAutoApplicableSkillPatch({
        existingSkillMd,
        patchedSkillMd: hugePatchMd,
        draftMode: "patch",
        targetSkillName: "k8s-canary-rollout",
      }).safe,
    ).toBe(false);

    // Verify diff helper & hygiene helper directly
    expect(buildUnifiedDiff("a\nb", "a\nb\nc", "skills/demo/SKILL.md")).toContain("+c");
    expect(checkDraftHygiene({ kind: "skill", title: "brain/12345678-aaaa", contentMd: existingSkillMd }).passed).toBe(false);
  });

  it("computes honest 0-100 Knowledge Health Score & grades across clean vs degraded states", () => {
    const clean = computeKnowledgeHealthReport({
      invalidSkillsCount: 0,
      shadowedSkillsCount: 0,
      staleInvariantsCount: 0,
      expiredCardsCount: 0,
      quotaWarningsCount: 0,
      totalMemoryCards: 6,
      activeMemoryCards14d: 5,
      totalManagedSkills: 4,
      activeSkills14d: 3,
      appliedDrafts: 4,
      rejectedDrafts: 1,
      consolidatorRuns7d: 10,
      consolidatorNoopRuns7d: 2,
      l4TruncationBots: 0,
      bloatedSkills: 0,
      openSkillSeeds: 2,
      activeStateBoards: 1,
    });
    expect(clean.score).toBe(100);
    expect(clean.grade).toBe("A");
    expect(clean.warnings).toHaveLength(0);

    const degraded = computeKnowledgeHealthReport({
      invalidSkillsCount: 1,
      shadowedSkillsCount: 1,
      staleInvariantsCount: 2,
      expiredCardsCount: 2,
      quotaWarningsCount: 1,
      totalMemoryCards: 20,
      activeMemoryCards14d: 1,
      totalManagedSkills: 10,
      activeSkills14d: 0,
      appliedDrafts: 0,
      rejectedDrafts: 8,
      consolidatorRuns7d: 12,
      consolidatorNoopRuns7d: 11,
      l4TruncationBots: 1,
      bloatedSkills: 2,
      openSkillSeeds: 14,
      activeStateBoards: 0,
    });
    expect(degraded.score).toBeLessThan(40);
    expect(degraded.grade).toBe("F");
    expect(degraded.warnings.length).toBeGreaterThanOrEqual(6);
  });
});
