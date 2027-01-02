import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunTurnParamsSchema } from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub MCP optional empty-string input normalization", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps still run
      }
    }
  });

  function setupHub() {
    const workRoot = join(tmpdir(), `nous-hub-mcp-empty-str-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    cleanups.push(() =>
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );
    const hub = new HubServer({
      dbPath: ":memory:",
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
      defaultCwd: workRoot,
      defaultUseSandbox: false,
    });
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "local-node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-local",
      capabilities: {
        acpProviders: ["pi-acp", "mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [workRoot],
    });

    const coordinatorBot = hub.orchestrator.createBot({
      name: "coordinator",
      defaultNodeId: "node-local",
      defaultProvider: "pi-acp",
      defaultModel: "gpt-5.4",
      homeDir: workRoot,
      allowLifecycleTools: true,
    });

    // Target bot explicitly has defaultProjectId: null (reproducing production bug)
    const targetBot = hub.orchestrator.createBot({
      name: "readonly-helper",
      defaultNodeId: "node-local",
      defaultProvider: "pi-acp",
      defaultModel: "gpt-5.4",
      defaultProjectId: null,
      homeDir: workRoot,
    });
    expect(targetBot.defaultProjectId).toBeNull();

    const ws = hub.orchestrator.createWorkstream({
      title: "Empty-String Normalization Test WS",
      coordinatorBotId: coordinatorBot.id,
    });

    const parentSess = hub.orchestrator.createSession({
      botId: coordinatorBot.id,
      workstreamId: ws.id,
    });

    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const resp = (await hub.tools.handleMcpJsonRpc(parentSess.id, {
        jsonrpc: "2.0",
        id: `call-${name}-${Date.now()}`,
        method: "tools/call",
        params: { name, arguments: args },
      })) as {
        result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      };
      const text = resp.result?.content?.[0]?.text ?? "";
      return {
        isError: Boolean(resp.result?.isError),
        text,
        json: (() => {
          try {
            return JSON.parse(text) as Record<string, unknown>;
          } catch {
            return null;
          }
        })(),
      };
    };

    const getOutboxTurnPayload = (sessionId: string): Record<string, unknown> => {
      const row = hub.coreDb.db
        .prepare(
          "SELECT payload_json FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.run_turn' ORDER BY created_at DESC LIMIT 1",
        )
        .get(sessionId) as { payload_json: string } | undefined;
      expect(row).toBeDefined();
      return JSON.parse(row!.payload_json) as Record<string, unknown>;
    };

    return { hub, workRoot, coordinatorBot, targetBot, ws, parentSess, callMcp, getOutboxTurnPayload };
  }

  it("handles nous_bot_delegate with all optional string params set to empty strings targeting a Bot with defaultProjectId: null", async () => {
    const { hub, targetBot, ws, callMcp, getOutboxTurnPayload } = setupHub();

    const resp = await callMcp("nous_bot_delegate", {
      targetBot: targetBot.name,
      prompt: "Run a read-only check without a worktree",
      cwd: "",
      nodeId: "",
      projectId: "",
      worktreeId: "",
      worktreePath: "",
      branch: "",
      baseRef: "",
      targetSessionId: "",
      provider: "",
      model: "",
      entityKey: "",
      workstreamId: "",
      stageTag: "",
      contextMode: "",
      worktreeMode: "",
      effort: "",
    });

    expect(resp.isError, resp.text).toBe(false);
    const childSessionId = String(resp.json?.childSessionId ?? "");
    expect(childSessionId).toMatch(/^sess_/);
    expect(resp.json?.worktreeId).toBeUndefined();
    expect(resp.json?.workstreamId).toBe(ws.id);

    // Persisted child session must have NULL worktree/project/branch/entity fields (zero empty strings)
    const childSess = hub.orchestrator.getSession(childSessionId);
    expect(childSess).not.toBeNull();
    expect(childSess!.worktreeId).toBeNull();
    expect(childSess!.worktreePath).toBeNull();
    expect(childSess!.branchName).toBeNull();
    expect(childSess!.projectId).toBeNull();
    expect(childSess!.entityKey).toBeNull();
    expect(childSess!.workstreamId).toBe(ws.id);

    // Outbox payload must omit worktreeId and pass full RunTurnParamsSchema Zod validation
    const outboxPayload = getOutboxTurnPayload(childSessionId);
    expect("worktreeId" in outboxPayload).toBe(false);
    const validated = RunTurnParamsSchema.parse(outboxPayload);
    expect(validated.worktreeId).toBeUndefined();
  });

  it("handles nous_bot_delegate_batch with empty wakePolicy and empty optional string fields on tasks targeting defaultProjectId: null", async () => {
    const { hub, targetBot, ws, callMcp, getOutboxTurnPayload } = setupHub();

    const resp = await callMcp("nous_bot_delegate_batch", {
      wakePolicy: "",
      tasks: [
        {
          targetBot: targetBot.name,
          prompt: "Batch read-only task 1",
          cwd: "",
          nodeId: "",
          projectId: "",
          worktreeId: "",
          worktreePath: "",
          branch: "",
          baseRef: "",
          targetSessionId: "",
          provider: "",
          model: "",
          entityKey: "",
          workstreamId: "",
          stageTag: "",
          contextMode: "",
          worktreeMode: "",
          effort: "",
        },
        {
          targetBot: targetBot.name,
          prompt: "Batch read-only task 2",
          cwd: "   ",
          worktreeId: "   ",
          effort: " ",
          worktreeMode: " ",
          contextMode: " ",
        },
      ],
    });

    expect(resp.isError, resp.text).toBe(false);
    expect(resp.json?.wakePolicy).toBe("wait_all_or_error");
    const ids = (resp.json?.delegatedSessionIds ?? []) as string[];
    expect(ids).toHaveLength(2);

    for (const sid of ids) {
      const childSess = hub.orchestrator.getSession(sid);
      expect(childSess).not.toBeNull();
      expect(childSess!.worktreeId).toBeNull();
      expect(childSess!.worktreePath).toBeNull();
      expect(childSess!.branchName).toBeNull();
      expect(childSess!.workstreamId).toBe(ws.id);

      const outboxPayload = getOutboxTurnPayload(sid);
      expect("worktreeId" in outboxPayload).toBe(false);
      const validated = RunTurnParamsSchema.parse(outboxPayload);
      expect(validated.worktreeId).toBeUndefined();
    }
  });

  it("normalizes empty optional string fields across session_send, schedule_wakeup, memory, workstream, race, and lifecycle MCP tools", async () => {
    const { targetBot, ws, callMcp } = setupHub();

    // 1. Create a child session and send a follow-up via nous_session_send with empty cwd & effort
    const delResp = await callMcp("nous_bot_delegate", {
      targetBot: targetBot.name,
      prompt: "Initial task",
    });
    expect(delResp.isError, delResp.text).toBe(false);
    const childSessionId = String(delResp.json?.childSessionId ?? "");

    const sendResp = await callMcp("nous_session_send", {
      sessionId: childSessionId,
      text: "Follow-up prompt",
      cwd: "",
      effort: "",
    });
    expect(sendResp.isError, sendResp.text).toBe(false);

    // 2. nous_schedule_wakeup with delaySeconds and empty runAt/title/targetSessionId
    const wakeupResp = await callMcp("nous_schedule_wakeup", {
      delaySeconds: 60,
      prompt: "Check CI status",
      runAt: "",
      title: "",
      targetSessionId: "",
    });
    expect(wakeupResp.isError, wakeupResp.text).toBe(false);
    const wakeupId = String(wakeupResp.json?.wakeupId ?? "");
    expect(wakeupId).toMatch(/^wkp_/);

    const cancelWakeupResp = await callMcp("nous_schedule_cancel", {
      wakeupId,
      reason: "",
    });
    expect(cancelWakeupResp.isError, cancelWakeupResp.text).toBe(false);

    // 3. nous_memory_upsert + nous_memory_read + nous_memory_promote with empty optional strings
    const memUpsert = await callMcp("nous_memory_upsert", {
      scope: "global",
      category: "env",
      key: "empty-str-card",
      summary: "Test summary",
      content: "Test memory body",
      projectId: "",
      packId: "",
      botId: "",
      verifiedAt: "",
      commitMessage: "",
    });
    expect(memUpsert.isError, memUpsert.text).toBe(false);

    const memRead = await callMcp("nous_memory_read", {
      scope: "",
      category: "",
      key: "",
      keys: [{ scope: "", category: "", key: "global:env/empty-str-card", projectId: "", packId: "", botId: "" }],
      projectId: "",
      packId: "",
      botId: "",
    });
    expect(memRead.isError, memRead.text).toBe(false);
    expect((memRead.json?.cards as unknown[])?.length).toBe(1);

    const memPromote = await callMcp("nous_memory_promote", {
      scope: "global",
      category: "env",
      key: "empty-str-card",
      targetKind: "invariant",
      projectId: "",
      packId: "",
      botId: "",
      title: "",
    });
    expect(memPromote.isError, memPromote.text).toBe(false);

    // 4. nous_workstream_update_brief with empty phase/title/workstreamId while preserving explicit empty briefMd
    const wsUpdate = await callMcp("nous_workstream_update_brief", {
      workstreamId: "",
      title: "",
      phase: "",
      briefMd: "",
    });
    expect(wsUpdate.isError, wsUpdate.text).toBe(false);
    expect((wsUpdate.json?.workstream as { id?: string; briefMd?: string })?.id).toBe(ws.id);
    expect((wsUpdate.json?.workstream as { briefMd?: string })?.briefMd).toBe("");

    // 5. nous_race_create with empty optional top-level and per-target string fields
    const raceResp = await callMcp("nous_race_create", {
      prompt: "Compare two approaches",
      title: "",
      projectId: "",
      workstreamId: "",
      isolationMode: "",
      baseRef: "",
      wakePolicy: "",
      targets: [
        {
          botId: targetBot.name,
          laneId: "",
          label: "",
          nodeId: "",
          provider: "",
          model: "",
          effort: "",
          worktreeMode: "",
          baseRef: "",
        },
        {
          botId: targetBot.name,
          laneId: "",
          label: "",
          nodeId: "",
          provider: "",
          model: "",
          effort: "",
          worktreeMode: "",
          baseRef: "",
        },
      ],
    });
    expect(raceResp.isError, raceResp.text).toBe(false);
    expect((raceResp.json?.delegatedSessionIds as unknown[])?.length).toBe(2);

    // 6. nous_lifecycle_manage status with empty optional strings
    const lifecycleResp = await callMcp("nous_lifecycle_manage", {
      action: "status",
      operationId: "",
      target: "",
      fromRelease: "",
      fromLocal: "",
    });
    expect(lifecycleResp.isError, lifecycleResp.text).toBe(false);
  });
});
