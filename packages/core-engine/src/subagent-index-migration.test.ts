import { describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { applyMigrationV30 } from "./migrations/v30-subagent-event-index.js";
import { CoreOrchestrator } from "./orchestrator.js";
import { classifyObservatoryToolCategory, normalizeObservatoryToolName } from "./orchestrator/helpers.js";

function setupCore() {
  const db = new CoreDatabase(":memory:");
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(db, bus);
  orch.upsertNode({
    id: "node-v29",
    name: "Local Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-v29",
    capabilities: { acpProviders: ["agy-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    status: "online",
  });
  const bot = orch.createBot({
    name: "AuditorBot",
    defaultNodeId: "node-v29",
    defaultProvider: "agy-acp",
    defaultModel: "gemini-2.5-pro",
    homeDir: "/tmp/auditor-home",
    additionalReadDirs: ["/tmp/shared-docs", "/tmp/shared-docs"],
    tokenBudgetPerRoot: 0,
  });
  return { db, bus, orch, bot };
}

describe("v30 subagent_id indexing, legacy backfill, pagination decoupling & effective workspace cwd", () => {
  it("applies v30 migration idempotently, backfills legacy subagent rows, and keeps lifecycle/parent rows unindexed", () => {
    const { db, orch, bot } = setupCore();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(30);

    const sess = orch.createSession({ botId: bot.id, title: "Legacy pre-v30 session" });
    const now = Date.now();
    const legacySubId = "11111111-2222-4333-8444-555555555555";

    // Simulate pre-v29 legacy rows where subagent_id is NULL on every row
    const insertRaw = db.db.prepare(
      `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at, subagent_id)
       VALUES (?, ?, 1, 1, ?, ?, ?, ?, NULL)`,
    );
    insertRaw.run("ev_user", sess.id, "user_msg", JSON.stringify({ text: "Audit repo" }), null, now - 10_000);
    insertRaw.run(
      "ev_parent_spawn_call",
      sess.id,
      "tool_call",
      JSON.stringify({
        callId: "parent_spawn_1",
        name: "invoke_subagent",
        input: { TypeName: "research", Role: "Legacy Auditor", Prompt: "Check files" },
        subagentId: legacySubId,
      }),
      null,
      now - 9_500,
    );
    insertRaw.run(
      "ev_parent_spawn_res",
      sess.id,
      "tool_result",
      JSON.stringify({
        callId: "parent_spawn_1",
        output: JSON.stringify({ conversationId: legacySubId }),
        isError: false,
        durationMs: 20,
        subagentId: legacySubId,
      }),
      20,
      now - 9_480,
    );
    insertRaw.run(
      "ev_lifecycle_spawn",
      sess.id,
      "subagent_spawn",
      JSON.stringify({ type: "subagent_spawn", subagentId: legacySubId, role: "Legacy Auditor" }),
      null,
      now - 9_470,
    );
    // 10 legacy prefixed subagent tool_call + tool_result pairs (6 ENOENT errors, 4 successes)
    for (let i = 0; i < 10; i++) {
      const callId = `${legacySubId}:read_${i}`;
      insertRaw.run(
        `ev_sub_call_${i}`,
        sess.id,
        "tool_call",
        JSON.stringify({ callId, name: "read_file", input: { Path: `/repo/f${i}.ts` } }),
        null,
        now - 9_000 + i * 200,
      );
      const isErr = i < 6;
      insertRaw.run(
        `ev_sub_res_${i}`,
        sess.id,
        "tool_result",
        JSON.stringify({
          callId,
          output: isErr ? `ENOENT: file does not exist /repo/f${i}.ts` : "ok",
          isError: isErr,
          durationMs: 15,
        }),
        15,
        now - 8_950 + i * 200,
      );
    }
    insertRaw.run(
      "ev_sub_think",
      sess.id,
      "thinking",
      JSON.stringify({ text: "Checking fallback paths", subagentId: legacySubId }),
      null,
      now - 6_500,
    );
    insertRaw.run("ev_final", sess.id, "assistant_final", JSON.stringify({ finalText: "Done" }), null, now - 5_000);

    // Run v30 backfill twice as a v29 -> v30 upgrade -> first backfills 21 internal rows, second is 0 (idempotent)
    const first = applyMigrationV30(db.db, { prevSchemaVersion: 29 });
    expect(first.backfilledRows).toBe(21);
    const second = applyMigrationV30(db.db, { prevSchemaVersion: 29 });
    expect(second.backfilledRows).toBe(0);

    // Main timeline excludes all 21 internal subagent rows, keeping user_msg, parent invoke_subagent, subagent_spawn, assistant_final!
    const mainEvents = orch.listSessionEvents(sess.id, { tail: 50, excludeSubagentDetails: true });
    expect(mainEvents.map((e) => e.kind)).toEqual([
      "user_msg",
      "tool_call",
      "tool_result",
      "subagent_spawn",
      "assistant_final",
    ]);

    // Rollup recovers complete summary even with NO historical subagent_done event!
    const summaries = orch.listSubagentSummaries(sess.id);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      subagentId: legacySubId,
      turnIndex: 1,
      role: "Legacy Auditor",
      status: "completed",
      stepCount: 10,
      successCount: 4,
      errorCount: 6,
      highErrorRate: true,
    });
    expect(summaries[0]!.errorGroups[0]).toMatchObject({
      key: "read_file: file does not exist",
      toolName: "read_file",
      count: 6,
    });
    expect(summaries[0]!.durationMs).toBeGreaterThan(0);

    // Subagent trace query with onlyErrors=true & pagination enriches tool name/input from paired tool_call
    const errTrace = orch.listSubagentEvents(sess.id, legacySubId, { onlyErrors: true, limit: 4 });
    expect(errTrace.totalCount).toBe(21);
    expect(errTrace.errorCount).toBe(6);
    expect(errTrace.events).toHaveLength(4);
    expect(errTrace.hasMore).toBe(true);
    expect(errTrace.events.every((e) => e.kind === "tool_result" && (e.payload as { isError?: boolean }).isError === true)).toBe(true);
    expect(errTrace.events[0]!.payload).toMatchObject({
      name: "read_file",
      input: { Path: "/repo/f0.ts" },
    });

    // Backward pagination (`tail` -> `beforeSeq`) walks cleanly across all events
    const tailPage = orch.listSubagentEvents(sess.id, legacySubId, { tail: 10 });
    expect(tailPage.events).toHaveLength(10);
    expect(tailPage.hasMore).toBe(true);
    const earlierPage = orch.listSubagentEvents(sess.id, legacySubId, {
      beforeSeq: tailPage.events[0]!.seq,
      limit: 12,
    });
    expect(earlierPage.events).toHaveLength(11);
    expect(earlierPage.hasMore).toBe(false);

    // Observatory tool normalization classifies native subagent launchers as "Subagent" (never "Shell")
    expect(normalizeObservatoryToolName("Run invoke_subagent")).toBe("Subagent");
    expect(normalizeObservatoryToolName("manage_subagents")).toBe("Subagent");
    expect(classifyObservatoryToolCategory("Subagent")).toBe("Subagent");

    db.close();
  });

  it("decouples main timeline pagination from 500+ subagent tool events and forwards effective project cwd + additionalReadDirs", () => {
    const { db, orch, bot } = setupCore();
    expect(bot.additionalReadDirs).toEqual(["/tmp/shared-docs"]);

    const project = orch.createProject({
      name: "TargetRepo",
      nodeId: "node-v29",
      repoPath: "/tmp/target-repo",
      defaultBranch: "main",
    });

    // Session bound to project without explicit worktreePath -> submitTurn uses project.repoPath as effective cwd
    const sess = orch.createSession({
      botId: bot.id,
      projectId: project.id,
      title: "Massive subagent run",
    });
    const turn = orch.submitTurn({
      callerId: "web",
      requestId: "mass-turn-1",
      sessionId: sess.id,
      userPrompt: "Run massive parallel audit",
      additionalReadDirs: ["/tmp/extra-lib"],
    });

    const outboxRow = db.db
      .prepare("SELECT payload_json FROM outbox_effects WHERE run_id = ? AND effect_type = 'node.run_turn'")
      .get(turn.runId) as { payload_json: string };
    const outboxPayload = JSON.parse(outboxRow.payload_json) as {
      cwd: string;
      additionalReadDirs?: string[];
    };
    expect(outboxPayload.cwd).toBe("/tmp/target-repo");
    expect(outboxPayload.additionalReadDirs).toEqual(["/tmp/shared-docs", "/tmp/extra-lib"]);

    const subId = "22222222-3333-4444-8555-666666666666";
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "subagent_spawn",
        subagentId: subId,
        role: "Heavy Researcher",
        agentType: "research",
        workspaceUris: ["file:///tmp/target-repo"],
        startedAt: Date.now() - 5_000,
      },
    });

    // Ingest 300 subagent tool_start + 300 tool_end = 600 internal subagent events
    for (let i = 0; i < 300; i++) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId: `${subId}:call_${i}`,
          name: "read_file",
          input: { path: `src/f_${i}.ts` },
          isSubagentTool: true,
          subagentId: subId,
          subagentRole: "Heavy Researcher",
        },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_end",
          callId: `${subId}:call_${i}`,
          output: i < 10 ? "Permission denied" : "ok",
          isError: i < 10,
          durationMs: 5,
          isSubagentTool: true,
          subagentId: subId,
          subagentRole: "Heavy Researcher",
        },
      });
    }

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "subagent_done",
        subagentId: subId,
        role: "Heavy Researcher",
        status: "completed",
        completedAt: Date.now(),
        durationMs: 5_000,
        summaryPreview: "Audited 300 files",
        finalReport: "# Full Audit\nAudited 300 files cleanly.",
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "All 300 files checked" },
    });

    // tail=50 with excludeSubagentDetails=true preserves EVERY main event (zero truncation!)
    const mainTail = orch.listSessionEvents(sess.id, { tail: 50, excludeSubagentDetails: true });
    expect(mainTail.map((e) => e.kind)).toEqual([
      "user_msg",
      "subagent_spawn",
      "subagent_done",
      "assistant_final",
    ]);
    expect(
      orch.countSessionEventsBefore(sess.id, mainTail[0]!.seq, { excludeSubagentDetails: true }),
    ).toBe(0);

    // Subagent summary has exact 300 steps / 290 ok / 10 errors / highErrorRate=true (10 consecutive errors >= 5)
    const summaries = orch.listSubagentSummaries(sess.id, { turnIndex: 1 });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      subagentId: subId,
      role: "Heavy Researcher",
      stepCount: 300,
      successCount: 290,
      errorCount: 10,
      highErrorRate: true,
      workspaceUris: ["file:///tmp/target-repo"],
      summaryPreview: "Audited 300 files",
      finalReport: "# Full Audit\nAudited 300 files cleanly.",
    });

    // Subagent conversational events (`subagent_thought`, `subagent_message`) + `File <path>` error normalization
    const convSubId = "33333333-4444-4555-8666-777777777777";
    const turn2 = orch.submitTurn({
      callerId: "web",
      requestId: "conv-sub-turn-2",
      sessionId: sess.id,
      userPrompt: "Run conversational subagent",
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "subagent_spawn", subagentId: convSubId, role: "Conversational Auditor" },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: {
        type: "subagent_thought",
        subagentId: convSubId,
        text: "Inspecting Foo.swift and Bar.swift",
        stepIndex: 1,
      },
    });
    for (const fname of ["Foo.swift", "Bar.swift"]) {
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn2.runId,
        generation: turn2.generation,
        event: {
          type: "tool_start",
          callId: `${convSubId}:f_${fname}`,
          name: `File ../../../apps/ios/${fname}`,
          input: { path: fname },
          isSubagentTool: true,
          subagentId: convSubId,
        },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn2.runId,
        generation: turn2.generation,
        event: {
          type: "tool_end",
          callId: `${convSubId}:f_${fname}`,
          output: `ENOENT: file does not exist ../../../apps/ios/${fname}`,
          isError: true,
          durationMs: 4,
          isSubagentTool: true,
          subagentId: convSubId,
        },
      });
    }
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: {
        type: "subagent_message",
        subagentId: convSubId,
        text: "### Final Markdown Summary\nBoth Swift files were moved.",
        role: "assistant",
        isFinalReport: true,
        stepIndex: 2,
      },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "subagent_done", subagentId: convSubId, status: "completed" },
    });
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: { type: "done", finalText: "Done" },
    });

    // Main timeline excludes subagent_thought & subagent_message
    const turn2Main = orch
      .listSessionEvents(sess.id, { tail: 50, excludeSubagentDetails: true })
      .filter((e) => e.turnIndex === 2);
    expect(turn2Main.map((e) => e.kind)).toEqual([
      "user_msg",
      "subagent_spawn",
      "subagent_done",
      "assistant_final",
    ]);

    // Summary recovers finalReport from subagent_message AND collapses both File <path> errors into read_file x 2!
    const turn2Summary = orch.listSubagentSummaries(sess.id, { turnIndex: 2 })[0]!;
    expect(turn2Summary.stepCount).toBe(2);
    expect(turn2Summary.errorCount).toBe(2);
    expect(turn2Summary.finalReport).toContain("Final Markdown Summary");
    expect(turn2Summary.thinkingPreview).toContain("Inspecting Foo.swift");
    expect(turn2Summary.errorGroups).toEqual([
      expect.objectContaining({
        key: "read_file: file does not exist",
        toolName: "read_file",
        count: 2,
      }),
    ]);

    // Default subagent trace returns interleaved thoughts + tools + messages; totalCount excludes thoughts/messages!
    const convAll = orch.listSubagentEvents(sess.id, convSubId, { onlyErrors: false });
    expect(convAll.events.map((e) => e.kind)).toEqual([
      "subagent_thought",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "subagent_message",
    ]);
    expect(convAll.totalCount).toBe(4);
    expect(convAll.errorCount).toBe(2);

    // onlyErrors=true excludes subagent_thought & subagent_message
    const convErrOnly = orch.listSubagentEvents(sess.id, convSubId, { onlyErrors: true });
    expect(convErrOnly.events).toHaveLength(2);
    expect(convErrOnly.events.every((e) => e.kind === "tool_result")).toBe(true);

    db.close();
  });
});
