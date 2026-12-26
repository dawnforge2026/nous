import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("v0.9.0 Wave 2C: Hub AgentOps Anomaly REST API & Trajectory Friction Distillation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning remaining resources
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startHub() {
    const dir = makeTempDir("nous-v090-wave2c-hub");
    const token = "wave2c-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    return { hub, baseUrl: started.baseUrl, authHeaders };
  }

  function seedRecoveryEvents(hub: HubServer, sessionId: string, now: number) {
    const ins = hub.coreDb.db.prepare(
      `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
       VALUES (?, ?, 1, 1, ?, ?, ?, ?)`,
    );
    // 3 consecutive failing bash calls with an embedded secret -> triggers TOOL_ERROR_LOOP AND tests redaction
    const syntheticGhToken = ["ghp", "1234567890abcdef1234"].join("_");
    for (let i = 1; i <= 3; i++) {
      ins.run(
        `ev_${sessionId}_c_${i}`,
        sessionId,
        "tool_call",
        JSON.stringify({
          type: "tool_start",
          callId: `call_${i}`,
          name: "bash",
          input: { command: `pnpm test --token ${syntheticGhToken} --run ${i}` },
        }),
        null,
        now - 20_000 + i * 1000,
      );
      ins.run(
        `ev_${sessionId}_r_${i}`,
        sessionId,
        "tool_result",
        JSON.stringify({
          type: "tool_end",
          callId: `call_${i}`,
          output: `Error: Worker pool OOM with token ${syntheticGhToken}`,
          isError: true,
          durationMs: 400,
        }),
        400,
        now - 20_000 + i * 1000 + 400,
      );
    }
    // Recovery call with bounded maxWorkers -> succeeds!
    ins.run(
      `ev_${sessionId}_c_ok`,
      sessionId,
      "tool_call",
      JSON.stringify({
        type: "tool_start",
        callId: "call_ok",
        name: "bash",
        input: { command: "pnpm test -- --maxWorkers=2" },
      }),
      null,
      now - 10_000,
    );
    ins.run(
      `ev_${sessionId}_r_ok`,
      sessionId,
      "tool_result",
      JSON.stringify({
        type: "tool_end",
        callId: "call_ok",
        output: "All 42 tests passed",
        isError: false,
        durationMs: 850,
      }),
      850,
      now - 9_150,
    );
    ins.run(
      `ev_${sessionId}_done`,
      sessionId,
      "assistant_final",
      JSON.stringify({ type: "done", finalText: "Tests pass cleanly with bounded workers." }),
      null,
      now - 9_000,
    );
  }

  it("supports scan, filtered list, status updates, trajectory distillation, L0 hard-block, dedup, and mandatory Owner approval", async () => {
    const { hub, baseUrl, authHeaders } = await startHub();
    const now = Date.now();

    hub.orchestrator.upsertNode({
      id: "node-wave2c",
      name: "Wave2C Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-w2c",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/workspace"],
      status: "online",
    });

    const devBot = hub.orchestrator.createBot({
      name: "Dev Worker",
      defaultNodeId: "node-wave2c",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      permissionPolicy: "L1",
      homeDir: "/workspace/dev",
    });
    const l0Bot = hub.orchestrator.createBot({
      name: "ReadOnly Auditor",
      defaultNodeId: "node-wave2c",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      permissionPolicy: "L0",
      homeDir: "/workspace/auditor",
    });

    const devSess = hub.orchestrator.createSession({ botId: devBot.id, title: "Fix OOM tests" });
    const l0Sess = hub.orchestrator.createSession({ botId: l0Bot.id, title: "L0 audit run" });
    seedRecoveryEvents(hub, devSess.id, now);
    seedRecoveryEvents(hub, l0Sess.id, now);

    // 1. Scan anomalies via REST API
    const scanResp = await fetch(`${baseUrl}/api/v1/observatory/anomalies/scan`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ windowHours: 24 }),
    });
    expect(scanResp.status).toBe(200);
    const scanData = (await scanResp.json()) as {
      scannedSessions: number;
      created: Array<{ id: string; kind: string; sessionId: string; botName: string | null }>;
      summary: { open: number; byKind: Record<string, number> };
    };
    expect(scanData.scannedSessions).toBe(2);
    expect(scanData.created.filter((a) => a.kind === "TOOL_ERROR_LOOP")).toHaveLength(2);
    const devAnom = scanData.created.find((a) => a.sessionId === devSess.id)!;
    expect(devAnom.botName).toBe("Dev Worker");

    // 2. List with filters
    const listResp = await fetch(
      `${baseUrl}/api/v1/observatory/anomalies?status=open&kind=TOOL_ERROR_LOOP&botId=${encodeURIComponent(devBot.id)}`,
      { headers: authHeaders },
    );
    expect(listResp.status).toBe(200);
    const listData = (await listResp.json()) as {
      anomalies: Array<{ id: string; kind: string; sessionId: string }>;
      summary: { open: number };
    };
    expect(listData.anomalies).toHaveLength(1);
    expect(listData.anomalies[0]!.id).toBe(devAnom.id);

    // 3. Update status
    const statusResp = await fetch(
      `${baseUrl}/api/v1/observatory/anomalies/${encodeURIComponent(devAnom.id)}/status`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ status: "acknowledged" }),
      },
    );
    expect(statusResp.status).toBe(200);
    const statusData = (await statusResp.json()) as { ok: boolean; anomaly: { status: string } };
    expect(statusData.ok).toBe(true);
    expect(statusData.anomaly.status).toBe("acknowledged");

    // 404 for unknown anomaly
    const missingStatus = await fetch(`${baseUrl}/api/v1/observatory/anomalies/anom_missing/status`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ status: "resolved" }),
    });
    expect(missingStatus.status).toBe(404);

    // 4. L0 session hard-blocked on POST /api/v1/sessions/:id/distill-trajectory
    const l0DistillResp = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(l0Sess.id)}/distill-trajectory`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(l0DistillResp.status).toBe(403);
    const l0Err = (await l0DistillResp.json()) as { error: string };
    expect(l0Err.error).toBe("FORBIDDEN_L0_DISTILL");
    expect(hub.orchestrator.listSkillDrafts()).toHaveLength(0);

    // 5. L1 session distills trajectory -> enters skill_drafts as 'proposed', NEVER auto-committed!
    const distillResp = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(devSess.id)}/distill-trajectory`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ anomalyId: devAnom.id }),
      },
    );
    expect(distillResp.status).toBe(200);
    const distillData = (await distillResp.json()) as {
      arcsDetected: number;
      createdDrafts: Array<{
        id: string;
        title: string;
        status: string;
        sourceKind: string;
        anomalyId: string | null;
        contentMd: string;
      }>;
      proposals: Array<{ kind: string }>;
    };
    expect(distillData.arcsDetected).toBe(1);
    expect(distillData.createdDrafts).toHaveLength(1);
    const draft = distillData.createdDrafts[0]!;
    expect(draft.status).toBe("proposed");
    expect(draft.sourceKind).toBe("trajectory_distill");
    expect(draft.anomalyId).toBe(devAnom.id);
    expect(draft.contentMd).not.toContain(["ghp", "1234567890abcdef1234"].join("_"));
    expect(draft.contentMd).toContain("[REDACTED_SECRET]");

    // Mandatory Owner approval invariant: NOT yet installed in Knowledge Git repo!
    const botTarget = {
      botId: devBot.id,
      slug: devBot.slug,
      name: devBot.name,
      homeDir: devBot.homeDir,
      enabledSkills: devBot.enabledSkills,
      skillPacks: devBot.skillPacks,
    };
    expect(hub.knowledge.listSkillIndex(botTarget).some((s) => s.name === draft.title)).toBe(false);

    // Needs You inbox exposes sourceKind & anomalyId on pendingDrafts
    const inboxResp = await fetch(`${baseUrl}/api/v1/inbox`, { headers: authHeaders });
    expect(inboxResp.status).toBe(200);
    const inboxData = (await inboxResp.json()) as {
      pendingDrafts: Array<{ id: string; sourceKind?: string; anomalyId?: string | null }>;
    };
    expect(inboxData.pendingDrafts[0]).toMatchObject({
      id: draft.id,
      sourceKind: "trajectory_distill",
      anomalyId: devAnom.id,
    });

    // Re-distilling the same session is deduplicated (Jaccard >= 0.45) -> 0 new drafts!
    const dupDistillResp = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(devSess.id)}/distill-trajectory`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ anomalyId: devAnom.id }),
      },
    );
    expect(dupDistillResp.status).toBe(200);
    const dupData = (await dupDistillResp.json()) as {
      createdDrafts: unknown[];
      skipped: Array<{ reason: string }>;
    };
    expect(dupData.createdDrafts).toHaveLength(0);
    expect(dupData.skipped[0]?.reason).toBe("duplicate_pending_draft");

    // Owner approves the draft -> now written to bot knowledge Git repo
    const approveResp = await fetch(
      `${baseUrl}/api/v1/drafts/${encodeURIComponent(draft.id)}/review`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ approve: true, scope: "bot" }),
      },
    );
    expect(approveResp.status).toBe(200);
    expect(hub.knowledge.listSkillIndex(botTarget).some((s) => s.name === draft.title)).toBe(true);

    // autoDistill during scan safely skips L0 sessions without failing
    const autoScanResp = await fetch(`${baseUrl}/api/v1/observatory/anomalies/scan`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ windowHours: 24, autoDistill: true }),
    });
    expect(autoScanResp.status).toBe(200);
    const autoScanData = (await autoScanResp.json()) as {
      distilled?: {
        createdDrafts: unknown[];
        skipped: Array<{ reason: string; sessionId: string }>;
      };
    };
    expect(
      autoScanData.distilled?.skipped.some(
        (s) => s.sessionId === l0Sess.id && s.reason === "forbidden_l0",
      ),
    ).toBe(true);
  });
});
