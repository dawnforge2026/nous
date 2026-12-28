import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub REST subagent pagination decoupling & drill-down APIs", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("decouples GET /events?tail=50 from 500+ subagent events and serves /subagents & /subagents/:id/events?onlyErrors=1 with redaction & artifact re-signing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-subagent-api-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      host: "127.0.0.1",
      port: 0,
      apiToken: "test-token-subagent-api",
    });
    const addr = await hub.start();
    cleanups.push(() => hub.stop());
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const headers = {
      authorization: "Bearer test-token-subagent-api",
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-hub-sub",
      name: "Hub Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-hub-sub",
      capabilities: { acpProviders: ["agy-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "online",
    });

    // Create bot with additionalReadDirs via REST API
    const createBotRes = await fetch(`${baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "SubagentApiBot",
        defaultNodeId: "node-hub-sub",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-2.5-pro",
        homeDir: dir,
        additionalReadDirs: ["/tmp/extra-a", "/tmp/extra-b"],
        tokenBudgetPerRoot: 0,
      }),
    });
    expect(createBotRes.status).toBe(201);
    const botJson = (await createBotRes.json()) as { bot: { id: string; additionalReadDirs?: string[] } };
    expect(botJson.bot.additionalReadDirs).toEqual(["/tmp/extra-a", "/tmp/extra-b"]);

    const sess = hub.orchestrator.createSession({ botId: botJson.bot.id, title: "Subagent Pagination API" });
    const turn = hub.orchestrator.submitTurn({
      callerId: "web",
      requestId: "hub-sub-turn-1",
      sessionId: sess.id,
      userPrompt: "Run 250-step subagent audit",
    });

    const storedArtifact = hub.artifacts.put({
      sessionId: sess.id,
      mimeType: "text/plain",
      data: Buffer.from("subagent trace log"),
    });

    const subId = "33333333-4444-4555-8666-777777777777";
    const secretToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "subagent_spawn",
        subagentId: subId,
        role: "Security Auditor",
        agentType: "research",
        promptPreview: `Check leaks like ${secretToken}`,
        prompt: `Full prompt with ${secretToken}`,
        workspaceUris: ["file:///repo/target"],
        startedAt: Date.now() - 8_000,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "subagent_progress",
        subagentId: subId,
        status: "running",
        stepCount: 5,
        successCount: 0,
        errorCount: 5,
        currentAction: `curl -H "Authorization: Bearer ${secretToken}"`,
        thinkingPreview: `Saw token ${secretToken}`,
        errorGroups: [
          {
            key: `read_file: leaked ${secretToken}`,
            toolName: "read_file",
            count: 5,
            sampleMessage: `ENOENT ${secretToken}`,
          },
        ],
        updatedAt: Date.now() - 4_000,
      },
    });

    // 260 tool_start + 260 tool_end = 520 internal subagent rows (12 errors, 248 ok)
    for (let i = 0; i < 260; i++) {
      const callId = `${subId}:step_${i}`;
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId,
          name: "read_file",
          input: { Path: `src/file_${i}.ts` },
          isSubagentTool: true,
          subagentId: subId,
          subagentRole: "Security Auditor",
        },
      });
      const isErr = i < 12;
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_end",
          callId,
          output: isErr
            ? `ENOENT: file does not exist (leaked=${secretToken})`
            : `ok step ${i}`,
          isError: isErr,
          durationMs: 10,
          isSubagentTool: true,
          subagentId: subId,
          subagentRole: "Security Auditor",
        },
      });
    }

    // Attach an artifact ref to one internal row to verify URL re-signing on subagent events endpoint
    hub.coreDb.db
      .prepare(
        `UPDATE session_events
         SET payload_json = json_set(payload_json, '$.artifacts', json(?))
         WHERE session_id = ? AND subagent_id = ? AND kind = 'tool_result'
           AND seq = (SELECT MIN(seq) FROM session_events WHERE session_id = ? AND subagent_id = ? AND kind = 'tool_result')`,
      )
      .run(
        JSON.stringify([
          {
            artifactId: storedArtifact.id,
            mime: "text/plain",
            byteSize: storedArtifact.byteSize,
            sha256: storedArtifact.sha256,
            downloadUrl: "http://stale.local/expired",
          },
        ]),
        sess.id,
        subId,
        sess.id,
        subId,
      );

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: {
        type: "subagent_done",
        subagentId: subId,
        role: "Security Auditor",
        status: "completed",
        completedAt: Date.now(),
        durationMs: 8_000,
        summaryPreview: `Done checking ${secretToken}`,
        finalReport: `Report body containing ${secretToken}`,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "Audit finished cleanly." },
    });

    // 1. Default GET /events?tail=50 excludes all 520 subagent internal rows and returns subagentSummaries!
    const evRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/events?tail=50`, { headers });
    expect(evRes.status).toBe(200);
    const evBody = (await evRes.json()) as {
      events: Array<{ kind: string; payload: Record<string, unknown> }>;
      subagentSummaries: Array<Record<string, unknown>>;
      hasMore: boolean;
    };
    expect(evBody.events.map((e) => e.kind)).toEqual([
      "user_msg",
      "subagent_spawn",
      "subagent_progress",
      "subagent_done",
      "assistant_final",
    ]);
    expect(evBody.hasMore).toBe(false);
    expect(evBody.subagentSummaries).toHaveLength(1);
    expect(evBody.subagentSummaries[0]).toMatchObject({
      subagentId: subId,
      turnIndex: 1,
      role: "Security Auditor",
      status: "completed",
      stepCount: 260,
      successCount: 248,
      errorCount: 12,
      highErrorRate: true,
      workspaceUris: ["file:///repo/target"],
    });
    expect(JSON.stringify(evBody.subagentSummaries)).not.toContain(secretToken);
    // Secrets MUST also be redacted on main timeline lifecycle events AND raw SQLite rows!
    expect(JSON.stringify(evBody.events)).not.toContain(secretToken);
    const persistedLifecycle = hub.coreDb.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id = ? AND kind IN ('subagent_spawn', 'subagent_progress', 'subagent_done')`,
      )
      .all(sess.id) as Array<{ payload_json: string }>;
    expect(JSON.stringify(persistedLifecycle)).not.toContain(secretToken);

    // 1b. GET /events?turnsLimit=2 (iOS turn-based pagination) ALSO excludes subagent internal rows
    // by default while populating subagentSummaries for the returned turns!
    const turnsLimitRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/events?turnsLimit=2`, {
      headers,
    });
    expect(turnsLimitRes.status).toBe(200);
    const turnsLimitBody = (await turnsLimitRes.json()) as {
      events: Array<{ kind: string }>;
      subagentSummaries: Array<Record<string, unknown>>;
    };
    expect(turnsLimitBody.events.map((e) => e.kind)).toEqual([
      "user_msg",
      "subagent_spawn",
      "subagent_progress",
      "subagent_done",
      "assistant_final",
    ]);
    expect(turnsLimitBody.subagentSummaries).toHaveLength(1);
    expect(JSON.stringify(turnsLimitBody.subagentSummaries)).not.toContain(secretToken);

    // 2. includeSubagentDetails=1 returns raw internal rows AND never leaks secrets
    const rawEvRes = await fetch(
      `${baseUrl}/api/v1/sessions/${sess.id}/events?tail=50&includeSubagentDetails=1`,
      { headers },
    );
    expect(rawEvRes.status).toBe(200);
    const rawEvBody = (await rawEvRes.json()) as { events: Array<{ kind: string }>; hasMore: boolean };
    expect(rawEvBody.events).toHaveLength(50);
    expect(rawEvBody.hasMore).toBe(true);
    expect(JSON.stringify(rawEvBody.events)).not.toContain(secretToken);

    // 3. GET /api/v1/sessions/:id/subagents & ?turnIndex=1 & 400 validation
    const listRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/subagents?turnIndex=1`, { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { sessionId: string; subagents: Array<Record<string, unknown>> };
    expect(listBody.sessionId).toBe(sess.id);
    expect(listBody.subagents).toHaveLength(1);

    const badTurnRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/subagents?turnIndex=-1`, { headers });
    expect(badTurnRes.status).toBe(400);

    // 4. GET /api/v1/sessions/:id/subagents/:subagentId/events?onlyErrors=1&limit=5
    const errRes = await fetch(
      `${baseUrl}/api/v1/sessions/${sess.id}/subagents/${subId}/events?onlyErrors=1&limit=5`,
      { headers },
    );
    expect(errRes.status).toBe(200);
    const errBody = (await errRes.json()) as {
      sessionId: string;
      subagentId: string;
      summary: Record<string, unknown> | null;
      events: Array<{ seq: number; kind: string; payload: Record<string, unknown> }>;
      hasMore: boolean;
      totalCount: number;
      errorCount: number;
    };
    expect(errBody.sessionId).toBe(sess.id);
    expect(errBody.subagentId).toBe(subId);
    expect(errBody.totalCount).toBe(520);
    expect(errBody.errorCount).toBe(12);
    expect(errBody.events).toHaveLength(5);
    expect(errBody.hasMore).toBe(true);
    expect(errBody.summary).toMatchObject({
      subagentId: subId,
      errorCount: 12,
      highErrorRate: true,
    });
    // Secret redacted, paired tool name/input enriched on onlyErrors=1, AND artifact downloadUrl re-signed!
    expect(JSON.stringify(errBody.events)).not.toContain(secretToken);
    expect(errBody.events[0]?.payload.name).toBe("read_file");
    expect(errBody.events[0]?.payload.input).toBeDefined();
    const firstArtifacts = errBody.events[0]?.payload.artifacts as Array<{ downloadUrl?: string }> | undefined;
    expect(firstArtifacts?.[0]?.downloadUrl).toContain(`${baseUrl}/api/v1/artifacts/${storedArtifact.id}?token=`);

    // 5. Pre-existing unredacted legacy rows in SQLite (including subagent_thought & subagent_message) are redacted at HTTP read time
    const legacySecret = ["ghp", "LegacyPreUpgradeSecretToken0987654321abcd"].join("_");
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at, subagent_id)
         VALUES ('evt_legacy_secret', ?, 1, 1, 'subagent_done', ?, ?, NULL)`,
      )
      .run(
        sess.id,
        JSON.stringify({
          type: "subagent_done",
          subagentId: "legacy_sub_secret",
          status: "completed",
          summaryPreview: `Legacy leak ${legacySecret}`,
          finalReport: `Legacy report ${legacySecret}`,
        }),
        Date.now(),
      );
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at, subagent_id)
         VALUES ('evt_thought_secret', ?, 1, 1, 'subagent_thought', ?, ?, ?),
                ('evt_msg_secret', ?, 1, 1, 'subagent_message', ?, ?, ?)`,
      )
      .run(
        sess.id,
        JSON.stringify({ type: "subagent_thought", subagentId: "legacy_sub_secret", text: `Thinking ${legacySecret}` }),
        Date.now(),
        "legacy_sub_secret",
        sess.id,
        JSON.stringify({ type: "subagent_message", subagentId: "legacy_sub_secret", text: `Report ${legacySecret}`, isFinalReport: true }),
        Date.now() + 1,
        "legacy_sub_secret",
      );
    const legacyEvRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/events?tail=50`, { headers });
    expect(legacyEvRes.status).toBe(200);
    const legacyEvBody = (await legacyEvRes.json()) as { events: unknown[]; subagentSummaries: unknown[] };
    expect(JSON.stringify(legacyEvBody.events)).not.toContain(legacySecret);
    expect(JSON.stringify(legacyEvBody.subagentSummaries)).not.toContain(legacySecret);

    const thoughtMsgRes = await fetch(
      `${baseUrl}/api/v1/sessions/${sess.id}/subagents/legacy_sub_secret/events?tail=50`,
      { headers },
    );
    expect(thoughtMsgRes.status).toBe(200);
    const thoughtMsgBody = (await thoughtMsgRes.json()) as {
      events: Array<{ kind: string; payload: { text?: string } }>;
      totalCount: number;
    };
    expect(thoughtMsgBody.events.map((e) => e.kind)).toEqual(["subagent_thought", "subagent_message"]);
    expect(thoughtMsgBody.totalCount).toBe(0);
    expect(JSON.stringify(thoughtMsgBody.events)).not.toContain(legacySecret);
  });
});
