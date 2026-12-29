import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent, McpServerConfig } from "@nous/protocol";
import {
  AcpProviderAdapter,
  extractDelegationMetaFromToolInput,
  extractDelegationMetaFromToolOutput,
  extractHubSessionIdFromMcpServers,
  extractSubagentIdFromOutput,
  extractSubagentSpawnInputMeta,
  waitForHubMcpToolsReady,
} from "./acp-adapter.js";

describe("Wave A2 provider-acp subagent, delegation & MCP readiness", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });
  it("never extracts delegatedSessionId from nous_schedule_wakeup targetSessionId or self-references", () => {
    const wakeupOutput = JSON.stringify({
      ok: true,
      wakeupId: "cron_abc123",
      runAt: "2026-12-27T03:00:00.000Z",
      runAtMs: 1_798_340_400_000,
      targetSessionId: "sess_parent_001",
      mode: "once",
    });

    expect(
      extractDelegationMetaFromToolOutput(wakeupOutput, {
        toolName: "nous_schedule_wakeup",
        toolCategory: "mcp",
        currentSessionId: "sess_parent_001",
      }),
    ).toEqual({});

    // Even if toolName is omitted or generic, targetSessionId in output is NEVER treated as delegatedSessionId
    expect(
      extractDelegationMetaFromToolOutput(wakeupOutput, {
        currentSessionId: "sess_parent_001",
      }),
    ).toEqual({});

    expect(
      extractDelegationMetaFromToolInput(
        { prompt: "Check CI", delaySeconds: 60, targetSessionId: "sess_parent_001" },
        { toolName: "nous_schedule_wakeup", currentSessionId: "sess_parent_001" },
      ),
    ).toEqual({});

    // Genuine delegation tool DOES extract childSessionId / delegatedSessionId, while blocking self-refs
    expect(
      extractDelegationMetaFromToolOutput(
        JSON.stringify({
          toolCategory: "delegate",
          delegatedSessionId: "sess_child_002",
          childSessionId: "sess_child_002",
        }),
        { toolName: "nous_bot_delegate", toolCategory: "delegate", currentSessionId: "sess_parent_001" },
      ),
    ).toEqual({ delegatedSessionId: "sess_child_002" });

    expect(
      extractDelegationMetaFromToolOutput(
        JSON.stringify({
          toolCategory: "delegate",
          delegatedSessionId: "sess_parent_001",
        }),
        { toolName: "nous_bot_delegate", toolCategory: "delegate", currentSessionId: "sess_parent_001" },
      ),
    ).toEqual({});
  });

  it("extracts subagent role, prompt preview, and conversationId from spawn tools", () => {
    const spawnMeta = extractSubagentSpawnInputMeta("invoke_subagent", undefined, {
      TypeName: "research",
      Role: "Codebase Researcher",
      Prompt: "Audit ACP adapter\nand Hub MCP setup",
    });
    expect(spawnMeta.role).toBe("Codebase Researcher");
    expect(spawnMeta.agentType).toBe("research");
    expect(spawnMeta.promptPreview).toBe("Audit ACP adapter and Hub MCP setup");
    expect(spawnMeta.isAsyncLauncher).toBe(true);

    const claudeMeta = extractSubagentSpawnInputMeta("Agent", undefined, {
      subagent_type: "Explore",
      description: "Find rollover race",
      prompt: "Locate MCP init flow",
    });
    expect(claudeMeta.role).toBe("Find rollover race");
    expect(claudeMeta.isAsyncLauncher).toBe(false);

    expect(
      extractSubagentIdFromOutput({
        conversationId: "11111111-2222-4333-8444-555555555555",
        status: "launched",
      }),
    ).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("extracts hub sessionId from both legacy nous-hub and deterministic session-scoped Hub MCP configs", () => {
    const legacyServers: McpServerConfig[] = [
      {
        type: "http",
        name: "nous-hub",
        url: "http://127.0.0.1:8787/mcp/v1/sessions/sess_rollover_42",
        headers: [{ name: "authorization", value: "Bearer tok" }],
      },
    ];
    expect(extractHubSessionIdFromMcpServers(legacyServers)).toBe("sess_rollover_42");

    const scopedServers: McpServerConfig[] = [
      {
        type: "http",
        name: "nous-hub_deadbeef",
        url: "http://127.0.0.1:8787/mcp/v1/sessions/sess_scoped_99",
        headers: [{ name: "authorization", value: "Bearer tok" }],
      },
    ];
    expect(extractHubSessionIdFromMcpServers(scopedServers)).toBe("sess_scoped_99");
  });

  it("waits cleanly for async HTTP MCP tools/list readiness with sinceMs staleness guard and older-Hub fallback", async () => {
    const servers: McpServerConfig[] = [
      {
        type: "http",
        name: "nous-hub_a1b2c3d4",
        url: "http://127.0.0.1:8787/mcp/v1/sessions/sess_fresh_1",
        headers: [{ name: "authorization", value: "Bearer tok" }],
      },
    ];

    // 1. Poll 1: stale handshake (t1 < sinceMs) even if older Hub returns toolsListed=true;
    //    Poll 2: fresh initialize at t2 >= sinceMs;
    //    Poll 3: fresh tools/list at t3 >= sinceMs -> resolves ready
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 5_000;
    const t3 = t2 + 25;
    let calls = 0;
    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      calls += 1;
      requestedUrls.push(String(url));
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            initialized: true,
            toolsListed: true,
            initializedAt: t1,
            toolsListedAt: t1,
            toolCount: 15,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (calls === 2) {
        return new Response(
          JSON.stringify({
            ok: true,
            initialized: true,
            toolsListed: false,
            initializedAt: t2,
            toolsListedAt: t1,
            toolCount: 15,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          initialized: true,
          toolsListed: true,
          initializedAt: t2,
          toolsListedAt: t3,
          toolCount: 15,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const res = await waitForHubMcpToolsReady(servers, {
      fetchImpl: mockFetch,
      sinceMs: t2,
      pollIntervalMs: 10,
      initGraceMs: 80,
      readyTimeoutMs: 500,
    });
    expect(calls).toBe(3);
    expect(requestedUrls[0]).toBe(
      `http://127.0.0.1:8787/mcp/v1/sessions/sess_fresh_1/ready?since=${t2}`,
    );
    expect(res).toEqual({ waited: true, toolsListed: true, initialized: true });

    // 2. Graceful fallback for older Hub omitting timestamp fields
    let noTsCalls = 0;
    const noTsFetch = (async () => {
      noTsCalls += 1;
      return new Response(
        JSON.stringify({ ok: true, initialized: true, toolsListed: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const noTsRes = await waitForHubMcpToolsReady(servers, {
      fetchImpl: noTsFetch,
      sinceMs: t2,
      pollIntervalMs: 10,
      initGraceMs: 40,
      readyTimeoutMs: 500,
    });
    expect(noTsCalls).toBe(1);
    expect(noTsRes).toEqual({ waited: false, toolsListed: true, initialized: true });

    // 3. Lazy ACP client (never initializes after sinceMs) bounds out at initGraceMs without hanging
    const lazyStart = Date.now();
    const lazyFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          initialized: false,
          toolsListed: false,
          initializedAt: t1,
          toolsListedAt: t1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const lazyRes = await waitForHubMcpToolsReady(servers, {
      fetchImpl: lazyFetch,
      sinceMs: t2,
      pollIntervalMs: 10,
      initGraceMs: 35,
      readyTimeoutMs: 2_000,
    });
    expect(lazyRes).toEqual({ waited: true, toolsListed: false, initialized: false });
    expect(Date.now() - lazyStart).toBeLessThan(1_000);

    // 4. 404 on older Hub returns immediately without polling
    let fallbackCalls = 0;
    const oldHubFetch = (async () => {
      fallbackCalls += 1;
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const oldRes = await waitForHubMcpToolsReady(servers, {
      fetchImpl: oldHubFetch,
      pollIntervalMs: 10,
      initGraceMs: 40,
      readyTimeoutMs: 500,
    });
    expect(fallbackCalls).toBe(1);
    expect(oldRes).toEqual({ waited: false, toolsListed: false, initialized: false });
  });

  it("streams structured subagent_spawn/tool_start(isSubagentTool)/subagent_done over real ACP stdio and omits delegatedSessionId on nous_schedule_wakeup", async () => {
    const dir = join(tmpdir(), `nous-acp-subagent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const subUuid = "11111111-2222-4333-8444-555555555555";
    const mockScript = join(dir, "mock-subagent-acp.mjs");
    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: false } },
      },
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_sub_1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    // 1. Spawn native subagent
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_spawn_1",
          name: "invoke_subagent",
          title: "invoke_subagent",
          rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Check ACP parser" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_spawn_1",
          status: "completed",
          rawOutput: JSON.stringify({ conversationId: "${subUuid}", status: "running" }),
        },
      },
    });
    // 2. Subagent child tool call with <uuid>:<innerCallId>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "${subUuid}:read_1",
          name: "read_file",
          title: "read_file",
          rawInput: { path: "src/acp-adapter.ts" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "${subUuid}:read_1",
          status: "completed",
          rawOutput: "file content",
        },
      },
    });
    // 3. nous_schedule_wakeup returning targetSessionId === self Hub session
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_wakeup_1",
          name: "nous_schedule_wakeup",
          title: "nous_schedule_wakeup",
          rawInput: { delaySeconds: 60, prompt: "Re-check", targetSessionId: "sess_self_99" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_wakeup_1",
          status: "completed",
          rawOutput: JSON.stringify({ ok: true, wakeupId: "wk_1", targetSessionId: "sess_self_99" }),
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done!" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "mock-subagent-acp",
      command: process.execPath,
      args: [mockScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "Run parallel subagent and schedule wakeup",
      mcpServers: [
        {
          type: "http",
          name: "nous-hub",
          url: "http://127.0.0.1:8787/mcp/v1/sessions/sess_self_99",
          headers: [{ name: "authorization", value: "Bearer tok" }],
        },
      ],
      onEvent: (e) => events.push(e),
    });

    expect(res.finalText).toBe("Done!");

    const spawnEvt = events.find((e) => e.type === "subagent_spawn");
    expect(spawnEvt).toMatchObject({
      type: "subagent_spawn",
      subagentId: subUuid,
      parentCallId: "call_spawn_1",
      role: "Codebase Researcher",
      promptPreview: "Check ACP parser",
    });

    const childStart = events.find((e) => e.type === "tool_start" && e.callId === `${subUuid}:read_1`);
    expect(childStart).toMatchObject({
      type: "tool_start",
      isSubagentTool: true,
      subagentId: subUuid,
      subagentRole: "Codebase Researcher",
    });

    const childEnd = events.find((e) => e.type === "tool_end" && e.callId === `${subUuid}:read_1`);
    expect(childEnd).toMatchObject({
      type: "tool_end",
      isSubagentTool: true,
      subagentId: subUuid,
      subagentRole: "Codebase Researcher",
    });

    const doneEvt = events.find((e) => e.type === "subagent_done");
    expect(doneEvt).toMatchObject({
      type: "subagent_done",
      subagentId: subUuid,
      status: "completed",
    });

    const wakeupStart = events.find((e) => e.type === "tool_start" && e.callId === "call_wakeup_1");
    const wakeupEnd = events.find((e) => e.type === "tool_end" && e.callId === "call_wakeup_1");
    expect(wakeupStart && "delegatedSessionId" in wakeupStart ? wakeupStart.delegatedSessionId : undefined).toBeUndefined();
    expect(wakeupEnd && "delegatedSessionId" in wakeupEnd ? wakeupEnd.delegatedSessionId : undefined).toBeUndefined();
  });
});
