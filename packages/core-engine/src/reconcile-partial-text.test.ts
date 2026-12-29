import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ERROR_PARTIAL_TEXT_CHARS, type JobStateEventPayload } from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "./index.js";

const cleanupDirs: string[] = [];
const cleanupDbs: CoreDatabase[] = [];

function createTestOrchestrator(opts?: { redactSecrets?: (text: string) => string }) {
  const dir = mkdtempSync(join(tmpdir(), "nous-reconcile-partial-"));
  cleanupDirs.push(dir);
  const coreDb = new CoreDatabase(join(dir, "core.db"));
  cleanupDbs.push(coreDb);
  const eventBus = new CoreEventBus();
  const orch = new CoreOrchestrator(coreDb, eventBus, opts);

  orch.upsertNode({
    id: "node-rec-1",
    name: "Reconcile Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pk-rec-1",
    status: "online",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: [dir],
  });

  const bot = orch.createBot({
    id: "bot-rec-1",
    name: "ReconcileBot",
    defaultNodeId: "node-rec-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: dir,
  });

  return { dir, coreDb, eventBus, orch, bot };
}

function moveRunToInflight(coreDb: CoreDatabase, runId: string) {
  coreDb.db
    .prepare("UPDATE jobs SET state = 'running' WHERE run_id = ?")
    .run(runId);
  coreDb.db
    .prepare(
      "UPDATE outbox_effects SET status = 'inflight' WHERE run_id = ? AND effect_type = 'node.run_turn'",
    )
    .run(runId);
}

afterEach(() => {
  for (const db of cleanupDbs.splice(0)) {
    db.close();
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("reconcileNodeRuns partialText preservation", () => {
  it("rescues matching (sessionId, runId, generation) partial text, redacts secrets before SQLite persistence, and preserves reconcile safety semantics", () => {
    const syntheticCustomSecret = ["CUSTOM", "KEY", "987654321ABCDEF"].join("_");
    const syntheticGhToken = ["ghp", "A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8"].join("_");

    const { dir, coreDb, orch, bot } = createTestOrchestrator({
      redactSecrets: (txt) => txt.replaceAll(syntheticCustomSecret, "[REDACTED_CUSTOM]"),
    });

    const session = orch.createSession({ botId: bot.id, title: "Partial Rescue Session" });
    const turn = orch.submitTurn({
      callerId: "owner",
      requestId: "req-rescue-1",
      sessionId: session.id,
      cwd: dir,
      userPrompt: "Analyze failing build",
    });
    moveRunToInflight(coreDb, turn.runId);

    // Attach a pending approval to confirm reconcile still supersedes it
    orch.recordApprovalRequest({
      approvalId: "appr_rec_1",
      sessionId: session.id,
      runId: turn.runId,
      generation: turn.generation,
      source: "acp_permission_request",
      toolName: "shell",
      level: "L2",
      summary: "Run deploy script",
      createdAt: Date.now(),
    });

    const lookupCalls: Array<{ sessionId: string; runId: string; generation: number }> = [];
    const summary = orch.reconcileNodeRuns("node-rec-1", [], {
      getPartialText: (params) => {
        lookupCalls.push(params);
        if (
          params.sessionId === session.id &&
          params.runId === turn.runId &&
          params.generation === turn.generation
        ) {
          return `## Findings\n\nToken=${syntheticGhToken} Custom=${syntheticCustomSecret}\nStep 1 complete.`;
        }
        return null;
      },
    });

    expect(summary.retiredRunIds).toEqual([turn.runId]);
    expect(lookupCalls).toEqual([
      { sessionId: session.id, runId: turn.runId, generation: turn.generation },
    ]);

    // Session & job safety invariants remain intact
    const updatedSession = orch.getSession(session.id)!;
    expect(updatedSession.status).toBe("interrupted_unknown");
    expect(updatedSession.generation).toBe(turn.generation + 1);

    const jobRow = coreDb.db
      .prepare("SELECT state, error_text FROM jobs WHERE run_id = ?")
      .get(turn.runId) as { state: string; error_text: string };
    expect(jobRow.state).toBe("interrupted_unknown");
    expect(jobRow.error_text).toBe(
      "Node reconnected without active run; retired without blind replay",
    );

    const outboxRow = coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE run_id = ? AND effect_type = 'node.run_turn'")
      .get(turn.runId) as { status: string };
    expect(outboxRow.status).toBe("retired");

    const apprRow = coreDb.db
      .prepare("SELECT status FROM approval_requests WHERE approval_id = ?")
      .get("appr_rec_1") as { status: string };
    expect(apprRow.status).toBe("superseded");

    // Durable job_state event persisted with redacted partialText
    const events = orch.listSessionEvents(session.id, 50);
    const jobStateEvt = events.find((e) => e.kind === "job_state");
    expect(jobStateEvt).toBeDefined();
    const payload = jobStateEvt!.payload as JobStateEventPayload;
    expect(payload.runId).toBe(turn.runId);
    expect(payload.state).toBe("interrupted_unknown");
    expect(payload.reason).toBe("node_reconcile_missing");
    expect(payload.message).toBe(
      "Node reconnected without active run; retired without blind replay",
    );
    expect(payload.partialText).toContain("## Findings");
    expect(payload.partialText).toContain("Step 1 complete.");
    expect(payload.partialText).not.toContain(syntheticGhToken);
    expect(payload.partialText).not.toContain(syntheticCustomSecret);
    expect(payload.partialText).toContain("[REDACTED_CUSTOM]");
  });

  it("ignores mismatched runId/generation or blank partial text and caps oversized text to MAX_ERROR_PARTIAL_TEXT_CHARS", () => {
    const { dir, coreDb, orch, bot } = createTestOrchestrator();

    const sMismatch = orch.createSession({ botId: bot.id, title: "Mismatch Session" });
    const tMismatch = orch.submitTurn({
      callerId: "owner",
      requestId: "req-mismatch-1",
      sessionId: sMismatch.id,
      cwd: dir,
      userPrompt: "Turn A",
    });
    moveRunToInflight(coreDb, tMismatch.runId);

    const sBlank = orch.createSession({ botId: bot.id, title: "Blank Session" });
    const tBlank = orch.submitTurn({
      callerId: "owner",
      requestId: "req-blank-1",
      sessionId: sBlank.id,
      cwd: dir,
      userPrompt: "Turn B",
    });
    moveRunToInflight(coreDb, tBlank.runId);

    const sOversized = orch.createSession({ botId: bot.id, title: "Oversized Session" });
    const tOversized = orch.submitTurn({
      callerId: "owner",
      requestId: "req-oversized-1",
      sessionId: sOversized.id,
      cwd: dir,
      userPrompt: "Turn C",
    });
    moveRunToInflight(coreDb, tOversized.runId);

    // Simulated live snapshot store holding mismatched metadata for sMismatch
    const liveStore = new Map<string, { runId: string; generation: number; text: string }>([
      [
        sMismatch.id,
        { runId: "other_run_id", generation: tMismatch.generation + 99, text: "LEAKED_TEXT" },
      ],
      [
        sBlank.id,
        { runId: tBlank.runId, generation: tBlank.generation, text: "   \n\t  " },
      ],
      [
        sOversized.id,
        {
          runId: tOversized.runId,
          generation: tOversized.generation,
          text: "A".repeat(MAX_ERROR_PARTIAL_TEXT_CHARS + 5_000),
        },
      ],
    ]);

    orch.reconcileNodeRuns("node-rec-1", [], {
      getPartialText: ({ sessionId, runId, generation }) => {
        const snap = liveStore.get(sessionId);
        if (!snap) return null;
        if (snap.generation !== generation || snap.runId !== runId) return null;
        return snap.text;
      },
    });

    const mismatchEvt = orch
      .listSessionEvents(sMismatch.id, 20)
      .find((e) => e.kind === "job_state");
    expect((mismatchEvt?.payload as JobStateEventPayload).partialText).toBeUndefined();

    const blankEvt = orch
      .listSessionEvents(sBlank.id, 20)
      .find((e) => e.kind === "job_state");
    expect((blankEvt?.payload as JobStateEventPayload).partialText).toBeUndefined();

    const oversizedEvt = orch
      .listSessionEvents(sOversized.id, 20)
      .find((e) => e.kind === "job_state");
    const oversizedPartial = (oversizedEvt?.payload as JobStateEventPayload).partialText ?? "";
    expect(oversizedPartial.length).toBeLessThanOrEqual(MAX_ERROR_PARTIAL_TEXT_CHARS);
    expect(oversizedPartial.endsWith("\n\n…[truncated]")).toBe(true);
  });
});
