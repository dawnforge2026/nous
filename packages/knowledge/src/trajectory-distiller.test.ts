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

  it("ignores killed/canceled background task failures (exit_code -1 + signal or preceded by manage_task kill)", () => {
    // 1. Signal/cancel output with exit_code: -1 (even without manage_task) -> 0 arcs
    const signalCancelledEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "bg1", name: "run_command", input: { command: "pnpm dev --port 5173" } },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_result",
        payload: {
          callId: "bg1",
          output: '{"exit_code": -1, "output": "Command terminated by signal SIGTERM"}',
          isError: true,
          durationMs: 5000,
        },
        createdAt: 5100,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "bg2", name: "run_command", input: { command: "pnpm dev --port 5174" } },
        createdAt: 5200,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "bg2", output: "Listening on 5174", isError: false, durationMs: 200 },
        createdAt: 5400,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "Dev server restarted." },
        createdAt: 5500,
      },
    ];
    expect(extractTrajectoryRecoveryArcs(signalCancelledEvents)).toHaveLength(0);

    // 2. Failure immediately preceded (within 2 steps) by manage_task Action: "kill" -> 0 arcs
    const killedByManageTaskEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "t1", name: "run_command", input: { command: "pnpm --filter @nous/hub dev" } },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "k1", name: "manage_task", input: { Action: "kill", TaskId: "task-1" } },
        createdAt: 200,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "k1", output: "Task killed", isError: false, durationMs: 10 },
        createdAt: 210,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "t1", output: "Process exited unexpectedly", isError: true, durationMs: 120 },
        createdAt: 220,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "t2", name: "run_command", input: { command: "pnpm --filter @nous/hub test" } },
        createdAt: 300,
      },
      {
        seq: 6,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "t2", output: "All tests passed", isError: false, durationMs: 300 },
        createdAt: 600,
      },
      {
        seq: 7,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "Finished cleanly." },
        createdAt: 650,
      },
    ];
    expect(extractTrajectoryRecoveryArcs(killedByManageTaskEvents)).toHaveLength(0);
  });

  it("sanitizes raw-command toolName to semantic toolCategory without leaking temporary paths into slugs or descriptions", () => {
    const rawCommandEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: {
          callId: "rc1",
          name: "cd /tmp/nous-wt-9f8e7d && pnpm --filter @nous/hub test",
          input: {},
        },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_result",
        payload: {
          callId: "rc1",
          output: "Error: EADDRINUSE: address already in use 127.0.0.1:8787",
          isError: true,
          durationMs: 150,
        },
        createdAt: 250,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: {
          callId: "rc2",
          name: "cd /tmp/nous-wt-9f8e7d && PORT=0 pnpm --filter @nous/hub test",
          input: {},
        },
        createdAt: 300,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "rc2", output: "15 passed", isError: false, durationMs: 250 },
        createdAt: 550,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "Tests pass on ephemeral port." },
        createdAt: 600,
      },
    ];

    const res = distillTrajectoryFriction({
      sessionId: "sess_raw_cmd",
      events: rawCommandEvents,
      permissionLevel: "L1",
      verifiedDate: "2026-12-28",
    });

    expect(res.arcsDetected).toBe(1);
    expect(res.proposals).toHaveLength(1);
    const prop = res.proposals[0]!;
    expect(prop.arc.failedSteps[0]!.toolName).toBe("shell");
    expect(prop.arc.recoveryStep.toolName).toBe("shell");
    expect(prop.title).toMatch(/^recover-shell-/);
    expect(prop.title).not.toContain("tmp");
    expect(prop.title).not.toContain("9f8e7d");
    expect(prop.contentMd).toContain("Trajectory recovery for shell:");
    expect(prop.contentMd).not.toContain("/tmp/nous-wt-9f8e7d");
    expect(parseAndValidateSkillMarkdown(prop.contentMd).name).toBe(prop.title);
  });

  it("rejects unrelated follow-up commands as false-positive recoveries while preserving correlated config-fix recoveries", () => {
    // 1. Unrelated subsequent shell command with zero shared meaningful tokens -> 0 arcs
    const unrelatedShellEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "u1", name: "bash", input: { command: "cargo test --manifest-path apps/desktop/Cargo.toml" } },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "u1", output: "error[E0433]: failed to resolve crate", isError: true, durationMs: 400 },
        createdAt: 500,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "u2", name: "bash", input: { command: "git status --short" } },
        createdAt: 600,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "u2", output: "M README.md", isError: false, durationMs: 20 },
        createdAt: 620,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "Checked repository status." },
        createdAt: 700,
      },
    ];
    expect(extractTrajectoryRecoveryArcs(unrelatedShellEvents)).toHaveLength(0);

    // 2. Unrelated different-category tool call (update_steps) after bash failure -> 0 arcs
    const unrelatedOtherToolEvents: TrajectoryEventInput[] = [
      unrelatedShellEvents[0]!,
      unrelatedShellEvents[1]!,
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "u3", name: "update_steps", input: { steps: [] } },
        createdAt: 600,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "u3", output: "OK", isError: false, durationMs: 5 },
        createdAt: 605,
      },
      unrelatedShellEvents[4]!,
    ];
    expect(extractTrajectoryRecoveryArcs(unrelatedOtherToolEvents)).toHaveLength(0);

    // 3. Explicit shell config-fix remediation followed by correlated re-run -> 1 arc!
    const configFixEvents: TrajectoryEventInput[] = [
      {
        seq: 1,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "cf1", name: "bash", input: { command: "cargo test --manifest-path apps/desktop/Cargo.toml" } },
        createdAt: 100,
      },
      {
        seq: 2,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "cf1", output: "error: linker cc not found", isError: true, durationMs: 300 },
        createdAt: 400,
      },
      {
        seq: 3,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "cf2", name: "bash", input: { command: "rustup target add x86_64-unknown-linux-gnu" } },
        createdAt: 500,
      },
      {
        seq: 4,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "cf2", output: "info: component installed", isError: false, durationMs: 200 },
        createdAt: 700,
      },
      {
        seq: 5,
        turnIndex: 1,
        kind: "tool_call",
        payload: { callId: "cf3", name: "bash", input: { command: "cargo test --manifest-path apps/desktop/Cargo.toml" } },
        createdAt: 800,
      },
      {
        seq: 6,
        turnIndex: 1,
        kind: "tool_result",
        payload: { callId: "cf3", output: "test result: ok. 8 passed", isError: false, durationMs: 400 },
        createdAt: 1200,
      },
      {
        seq: 7,
        turnIndex: 1,
        kind: "assistant_final",
        payload: { type: "done", finalText: "Rust tests pass after adding target." },
        createdAt: 1250,
      },
    ];
    const cfArcs = extractTrajectoryRecoveryArcs(configFixEvents);
    expect(cfArcs).toHaveLength(1);
    expect(cfArcs[0]!.remediationSteps).toHaveLength(1);
    expect(cfArcs[0]!.remediationSteps[0]!.inputPreview).toContain("rustup");
    expect(cfArcs[0]!.recoveryStep.inputPreview).toContain("cargo test");
  });

  it("never resurrects owner-rejected drafts or re-distills same-session applied drafts", () => {
    const first = distillTrajectoryFriction({
      sessionId: "sess_reject_1",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
    });
    expect(first.proposals).toHaveLength(1);
    const prop = first.proposals[0]!;

    // 1. Owner-rejected draft (same session) blocks resurrection
    const rejectedSameSession: SkillDraft[] = [
      {
        id: "draft_rej_1",
        kind: "skill",
        sourceSession: "sess_reject_1",
        title: prop.title,
        contentMd: prop.contentMd,
        status: "rejected",
        sourceKind: "trajectory_distill",
        createdAt: 10_000,
      },
    ];
    const retrySame = distillTrajectoryFriction({
      sessionId: "sess_reject_1",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      pendingDrafts: rejectedSameSession,
    });
    expect(retrySame.proposals).toHaveLength(0);
    expect(retrySame.skipped[0]?.reason).toBe("duplicate_pending_draft");
    expect(retrySame.skipped[0]?.detail).toContain("rejected");

    // 2. Owner-rejected draft with slightly different title but high Jaccard similarity (even from another session) also blocks resurrection
    const rejectedSimilar: SkillDraft[] = [
      {
        id: "draft_rej_2",
        kind: "skill",
        sourceSession: "sess_other",
        title: "different-slug-name",
        contentMd: prop.contentMd,
        status: "rejected",
        sourceKind: "trajectory_distill",
        createdAt: 10_100,
      },
    ];
    const retryCross = distillTrajectoryFriction({
      sessionId: "sess_reject_2",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      pendingDrafts: rejectedSimilar,
    });
    expect(retryCross.proposals).toHaveLength(0);
    expect(retryCross.skipped[0]?.reason).toBe("duplicate_pending_draft");

    // 3. Already-applied draft from the SAME session is deduplicated on re-run
    const appliedSameSession: SkillDraft[] = [
      {
        id: "draft_app_1",
        kind: "skill",
        sourceSession: "sess_reject_1",
        title: prop.title,
        contentMd: prop.contentMd,
        status: "applied",
        sourceKind: "trajectory_distill",
        createdAt: 10_200,
      },
    ];
    const retryAppliedSame = distillTrajectoryFriction({
      sessionId: "sess_reject_1",
      events: sampleRecoveryTrajectory,
      permissionLevel: "L1",
      pendingDrafts: appliedSameSession,
    });
    expect(retryAppliedSame.proposals).toHaveLength(0);
    expect(retryAppliedSame.skipped[0]?.reason).toBe("duplicate_pending_draft");
    expect(retryAppliedSame.skipped[0]?.detail).toContain("applied");
  });
});
