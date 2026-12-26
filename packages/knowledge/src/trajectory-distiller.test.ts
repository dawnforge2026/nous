import type { SkillDraft, SkillIndexEntry } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  assertNoSecrets,
  distillTrajectoryFriction,
  extractTrajectoryRecoveryArcs,
  parseAndValidateSkillMarkdown,
  TrajectoryDistillError,
  type TrajectoryEventInput,
} from "./index.js";

describe("@nous/knowledge Wave 2C: Trajectory Friction Distiller", () => {
  const sampleRecoveryTrajectory: TrajectoryEventInput[] = [
    {
      seq: 1,
      turnIndex: 1,
      kind: "tool_call",
      payload: {
        callId: "c1",
        name: "bash",
        input: { command: "git worktree add -b feat/demo /tmp/wt origin/local-only-branch" },
      },
      createdAt: 1_000,
    },
    {
      seq: 2,
      turnIndex: 1,
      kind: "tool_result",
      payload: {
        callId: "c1",
        output: "fatal: invalid reference: origin/local-only-branch",
        isError: true,
        durationMs: 120,
      },
      createdAt: 1_120,
    },
    {
      seq: 3,
      turnIndex: 1,
      kind: "tool_call",
      payload: {
        callId: "c2",
        name: "read_file",
        input: { path: ".git/refs/heads/local-only-branch" },
      },
      createdAt: 1_200,
    },
    {
      seq: 4,
      turnIndex: 1,
      kind: "tool_result",
      payload: {
        callId: "c2",
        output: "c213c5a",
        isError: false,
        durationMs: 15,
      },
      createdAt: 1_215,
    },
    {
      seq: 5,
      turnIndex: 1,
      kind: "tool_call",
      payload: {
        callId: "c3",
        name: "bash",
        input: { command: "git worktree add -b feat/demo /tmp/wt local-only-branch" },
      },
      createdAt: 1_300,
    },
    {
      seq: 6,
      turnIndex: 1,
      kind: "tool_result",
      payload: {
        callId: "c3",
        output: "Preparing worktree (new branch 'feat/demo')",
        isError: false,
        durationMs: 240,
      },
      createdAt: 1_540,
    },
    {
      seq: 7,
      turnIndex: 1,
      kind: "assistant_final",
      payload: {
        type: "done",
        // Deliberately NO explicit `## Friction` heading!
        finalText: "Created the isolated worktree from the local branch cleanly.",
      },
      createdAt: 1_600,
    },
  ];

  it("extracts verified Error -> Investigation -> Recovery arcs without an explicit ## Friction heading", () => {
    const arcs = extractTrajectoryRecoveryArcs(sampleRecoveryTrajectory);
    expect(arcs).toHaveLength(1);
    expect(arcs[0]!.failedSteps).toHaveLength(1);
    expect(arcs[0]!.investigationSteps).toHaveLength(1);
    expect(arcs[0]!.recoveryStep.toolName).toBe("bash");
    expect(arcs[0]!.recoveryStep.inputPreview).toContain("local-only-branch");

    const res = distillTrajectoryFriction({
      sessionId: "sess_traj_1",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      anomalyId: "anom_loop_01",
      anomalySummary: "Repeated git worktree reference failures",
      verifiedDate: "2026-12-26",
    });

    expect(res.arcsDetected).toBe(1);
    expect(res.proposals).toHaveLength(1);
    const prop = res.proposals[0]!;
    expect(prop.kind).toBe("skill_new");
    expect(prop.draftKind).toBe("skill");
    expect(prop.sourceKind).toBe("trajectory_distill");
    expect(prop.anomalyId).toBe("anom_loop_01");
    expect(prop.contentMd).toContain("## Symptom");
    expect(prop.contentMd).toContain("## Root Cause");
    expect(prop.contentMd).toContain("## Verified Recovery Steps");
    expect(prop.contentMd).toContain("anom_loop_01");

    // Must be valid agentskills.io frontmatter and zero secrets
    const parsed = parseAndValidateSkillMarkdown(prop.contentMd);
    expect(parsed.name).toBe(prop.title);
    expect(() => assertNoSecrets(prop.contentMd)).not.toThrow();
  });

  it("captures multi-step bash(fail) -> edit_file -> bash(ok) recovery arcs and ignores unrecovered failures", () => {
    const editRecoveryEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "t1", name: "bash", input: { command: "pnpm test" } },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "t1", output: "TypeError: Cannot read properties of undefined", isError: true, durationMs: 300 },
        createdAt: 400,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "t2", name: "edit_file", input: { path: "src/parser.ts" } },
        createdAt: 500,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "t2", output: "Updated src/parser.ts", isError: false, durationMs: 40 },
        createdAt: 540,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "t3", name: "bash", input: { command: "pnpm test" } },
        createdAt: 600,
      },
      {
        seq: 6,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "t3", output: "12 passed", isError: false, durationMs: 280 },
        createdAt: 880,
      },
      {
        seq: 7,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "All tests pass." },
        createdAt: 950,
      },
    ];

    const arcs = extractTrajectoryRecoveryArcs(editRecoveryEvents);
    expect(arcs).toHaveLength(1);
    expect(arcs[0]!.remediationSteps).toHaveLength(1);
    expect(arcs[0]!.remediationSteps[0]!.toolName).toBe("edit_file");
    expect(arcs[0]!.recoveryStep.toolName).toBe("bash");

    // Unrecovered failure (turn ended in error) produces 0 arcs
    const unrecovered: TrajectoryEventInput[] = [
      editRecoveryEvents[0]!,
      editRecoveryEvents[1]!,
      {
        seq: 3,
        turnIndex: 1,
        kind: "error",
        payload: { code: "TURN_FAILED", message: "Stopped" },
        createdAt: 500,
      },
    ];
    expect(extractTrajectoryRecoveryArcs(unrecovered)).toHaveLength(0);
  });

  it("hard-blocks L0 read-only and non-owner sessions with FORBIDDEN_L0_DISTILL", () => {
    expect(() =>
      distillTrajectoryFriction({
        sessionId: "sess_l0",
        events: sampleRecoveryTrajectory,
        permissionLevel: "L0",
      }),
    ).toThrow(TrajectoryDistillError);

    try {
      distillTrajectoryFriction({
        sessionId: "sess_l0",
        events: sampleRecoveryTrajectory,
        permissionLevel: "L0",
      });
    } catch (err) {
      expect(err).toBeInstanceOf(TrajectoryDistillError);
      expect((err as TrajectoryDistillError).code).toBe("FORBIDDEN_L0_DISTILL");
    }

    const skipped = distillTrajectoryFriction({
      sessionId: "sess_guest",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      isReadOnlyOrNonOwner: true,
      throwOnL0: false,
    });
    expect(skipped.blocked).toBe(true);
    expect(skipped.blockedReason).toBe("FORBIDDEN_L0_DISTILL");
    expect(skipped.proposals).toHaveLength(0);
    expect(skipped.skipped[0]?.reason).toBe("forbidden_l0");
  });

  it("redacts secrets from tool inputs/outputs before drafting and guarantees assertNoSecrets passes", () => {
    const secretEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: {
          callId: "s1",
          name: "bash",
          input: {
            command: `curl -H 'Authorization: Bearer ${["sk", "ant", "secretvalue1234567890"].join("-")}' https://api.example.com/v1?api_key=${["ghp", "1234567890abcdef1234"].join("_")}`,
          },
        },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_result",
        payload: {
          callId: "s1",
          output: `Error 401 with token ${["ghp", "1234567890abcdef1234"].join("_")} and api_key=${["sk", "live1234567890abcdef"].join("-")}`,
          isError: true,
          durationMs: 100,
        },
        createdAt: 200,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: {
          callId: "s2",
          name: "bash",
          input: { command: "curl -H 'X-API-Key: $API_TOKEN' https://api.example.com/v1/health" },
        },
        createdAt: 300,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "s2", output: "200 OK", isError: false, durationMs: 80 },
        createdAt: 380,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "Health check succeeded." },
        createdAt: 420,
      },
    ];

    const res = distillTrajectoryFriction({
      sessionId: "sess_sec_1",
      events: secretEvents,
      permissionLevel: "L1",
    });

    expect(res.proposals).toHaveLength(1);
    const md = res.proposals[0]!.contentMd;
    expect(md).not.toContain(["sk", "ant", "secretvalue1234567890"].join("-"));
    expect(md).not.toContain(["ghp", "1234567890abcdef1234"].join("_"));
    expect(md).not.toContain(["sk", "live1234567890abcdef"].join("-"));
    expect(md).toContain("[REDACTED_SECRET]");
    expect(() => assertNoSecrets(md)).not.toThrow();
  });

  it("enforces Jaccard >= 0.45 dedup: drops pending-draft clones and converts installed-skill overlaps into skill_update", () => {
    const first = distillTrajectoryFriction({
      sessionId: "sess_dedup_1",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
    });
    expect(first.proposals).toHaveLength(1);
    const baselineProp = first.proposals[0]!;

    // 1. Overlapping pending draft -> dropped cleanly
    const pendingDrafts: SkillDraft[] = [
      {
        id: "draft_existing_1",
        kind: "skill",
        sourceSession: "sess_other",
        title: baselineProp.title,
        contentMd: baselineProp.contentMd,
        status: "proposed",
        sourceKind: "trajectory_distill",
        createdAt: 5_000,
      },
    ];
    const dupRes = distillTrajectoryFriction({
      sessionId: "sess_dedup_2",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      pendingDrafts,
    });
    expect(dupRes.proposals).toHaveLength(0);
    expect(dupRes.skipped[0]?.reason).toBe("duplicate_pending_draft");
    expect((dupRes.skipped[0]?.similarity ?? 0)).toBeGreaterThanOrEqual(0.45);

    // 2. Overlapping installed skill -> converted into targeted `skill_update` proposal
    const existingSkills: SkillIndexEntry[] = [
      {
        name: "worktree-local-ref-fix",
        description:
          "git worktree add feat demo origin local only branch fatal invalid reference local only branch Preparing worktree",
        path: "bots/dev/skills/worktree-local-ref-fix/SKILL.md",
      },
    ];
    const updateRes = distillTrajectoryFriction({
      sessionId: "sess_dedup_3",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      existingSkills,
    });
    expect(updateRes.proposals).toHaveLength(1);
    expect(updateRes.proposals[0]!.kind).toBe("skill_update");
    expect(updateRes.proposals[0]!.updateTargetSkill).toBe("worktree-local-ref-fix");
    expect(updateRes.proposals[0]!.title).toBe("worktree-local-ref-fix");
    expect(updateRes.proposals[0]!.contentMd).toContain("name: worktree-local-ref-fix");
  });
});
