import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

const HOST_PLATFORM: "win32" | "darwin" | "linux" =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface UiFrame {
  scope: string;
  event: Record<string, unknown>;
}

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 20_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

/**
 * Writes a self-contained ESM NDJSON mock ACP server executed directly via `process.execPath`
 * (fast & 100% cross-platform Linux/macOS/Windows).
 *
 * Directives supported inside prompt text:
 * - `[LIVE_STEP_HOLD_APPROVAL]` : emits `read_file` + `usage_update` #1, `bash` + `usage_update` #2,
 *   then blocks on synchronous ACP `session/request_permission` L2 gate before finalizing turn usage.
 * - `[MCP_DELEGATE:<targetBot>|<childPrompt>]` : calls Hub MCP `nous_bot_delegate` over HTTP, emits
 *   matching `tool_call`/`tool_call_update`, and optionally reports high `used` context occupancy if
 *   `[HIGH_CONTEXT:<tokens>]` is also present in the prompt.
 * - `[HIGH_CONTEXT:<tokens>]` : emits `usage_update` with `used: <tokens>` and matching cumulative usage.
 * - `[OBS_TOOL_MIX]` : executes `read_file`, `edit_file`, passing `bash`, failing `bash`, and an L2
 *   approval gate so Observatory `toolLatencyByCategory` records realistic latencies & error rates.
 */
function writeTraceRolloverMockAcpServer(dir: string): string {
  const scriptPath = join(dir, "trace-rollover-mock-acp.mjs");
  writeFileSync(
    scriptPath,
    `import { createInterface } from "node:readline";

let sessSeq = 0;
let reqSeq = 0;
const sessionMcpById = new Map();
const pendingClientRequests = new Map();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

function requestClient(method, params) {
  const id = "srv_" + ++reqSeq;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function callHubMcpTool(sessionId, toolName, args) {
  const mcp = sessionMcpById.get(sessionId);
  if (!mcp) throw new Error("Missing nous-hub MCP config for session " + sessionId);
  const headers = { "content-type": "application/json" };
  for (const h of mcp.headers || []) {
    headers[h.name] = h.value;
  }
  const res = await fetch(mcp.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "mcp_" + ++reqSeq,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const json = await res.json();
  const text = json?.result?.content?.[0]?.text ?? JSON.stringify(json?.result ?? {});
  return { isError: Boolean(json?.result?.isError), text };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && !msg.method) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || "Client error"));
      else pending.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessSeq += 1;
    const sid = "tr-acp-" + sessSeq;
    const servers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    const hubSrv = servers.find((s) => /^nous[-_]hub(?:[-_][a-z0-9]{4,24})?$/i.test(s.name) && s.type === "http");
    if (hubSrv) sessionMcpById.set(sid, hubSrv);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\\n");

    void (async () => {
      try {
        // Ignore any quoted directives from prior turns inside a rollover continuity handoff
        const activeText = (() => {
          const markers = ["## Next User Request", "## Current User Request", "Next user message:", "USER:"];
          let pos = -1;
          for (const m of markers) {
            const idx = text.lastIndexOf(m);
            if (idx > pos) pos = idx + m.length;
          }
          return pos >= 0 ? text.slice(pos) : text;
        })();

        const delMatch = /<<MCP_DELEGATE:([^|>]+)\\|([^>]+)>>/.exec(activeText);
        if (delMatch) {
          const targetBot = delMatch[1].trim();
          const childPrompt = delMatch[2].trim();
          const callId = "tc-del-" + ++reqSeq;
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: callId,
            name: "mcp__nous-hub__nous_bot_delegate",
            title: "Delegate to " + targetBot,
            rawInput: { targetBot, prompt: childPrompt },
          });
          const out = await callHubMcpTool(sid, "nous_bot_delegate", {
            targetBot,
            prompt: childPrompt,
          });
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            status: out.isError ? "failed" : "completed",
            rawOutput: out.text,
          });

          const highCtxMatch = /\\[HIGH_CONTEXT:(\\d+)\\]/.exec(activeText);
          if (highCtxMatch) {
            const used = Number(highCtxMatch[1]);
            const cached = Math.floor(used * 0.75);
            notifyUpdate(sid, {
              sessionUpdate: "usage_update",
              used,
              size: 200000,
              _meta: { inputTokens: used, cachedTokens: cached, outputTokens: 1500 },
            });
            notifyUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Delegated and finished high-context turn (" + used + ")" },
            });
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                stopReason: "end_turn",
                usage: { inputTokens: used, cachedTokens: cached, outputTokens: 1500, totalTokens: used + 1500 },
              },
            });
            return;
          }

          notifyUpdate(sid, {
            sessionUpdate: "usage_update",
            used: 18500,
            size: 200000,
            _meta: { inputTokens: 18000, cachedTokens: 12000, outputTokens: 500 },
          });
          notifyUpdate(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Delegated to " + targetBot },
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 18000, cachedTokens: 12000, outputTokens: 500, totalTokens: 18500 },
            },
          });
          return;
        }

        if (activeText.includes("[LIVE_STEP_HOLD_APPROVAL]")) {
          // Step 1: file_read + usage_update #1
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-live-1",
            name: "read_file",
            title: "Read service config",
            rawInput: { path: "src/config.ts" },
          });
          await new Promise((r) => setTimeout(r, 20));
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-live-1",
            status: "completed",
            rawOutput: "export const ok = true;",
          });
          notifyUpdate(sid, {
            sessionUpdate: "usage_update",
            used: 38500,
            size: 272000,
            _meta: { inputTokens: 38000, cachedTokens: 28000, outputTokens: 500 },
          });

          // Step 2: shell + usage_update #2
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-live-2",
            name: "bash",
            title: "pnpm test",
            rawInput: { command: "pnpm test" },
          });
          await new Promise((r) => setTimeout(r, 20));
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-live-2",
            status: "completed",
            rawOutput: "all tests passed",
          });
          notifyUpdate(sid, {
            sessionUpdate: "usage_update",
            used: 46700,
            size: 272000,
            _meta: { inputTokens: 46000, cachedTokens: 36000, outputTokens: 700 },
          });

          // Hold synchronously on an L2 permission request so caller can inspect live step_usage mid-run!
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-live-l2",
            name: "bash",
            title: "git push origin feat/trace-verify",
            rawInput: { command: "git push origin feat/trace-verify" },
          });
          const permRes = await requestClient("session/request_permission", {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-live-l2",
              title: "git push origin feat/trace-verify",
              kind: "execute",
              rawInput: { command: "git push origin feat/trace-verify" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          });
          const approved = permRes?.outcome?.optionId === "allow_once";
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-live-l2",
            status: approved ? "completed" : "failed",
            rawOutput: approved ? "pushed ok" : "rejected",
          });
          notifyUpdate(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: approved ? "Worker verification passed" : "Worker push rejected" },
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 84000, cachedTokens: 64000, outputTokens: 1200, totalTokens: 85200 },
            },
          });
          return;
        }

        if (activeText.includes("[OBS_TOOL_MIX]")) {
          // file_read
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-obs-read",
            name: "read_file",
            title: "Read index.ts",
            rawInput: { path: "src/index.ts" },
          });
          await new Promise((r) => setTimeout(r, 25));
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-obs-read",
            status: "completed",
            rawOutput: "ok",
          });

          // file_edit
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-obs-edit",
            name: "edit_file",
            title: "Patch index.ts",
            rawInput: { path: "src/index.ts" },
          });
          await new Promise((r) => setTimeout(r, 30));
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-obs-edit",
            status: "completed",
            rawOutput: "patched",
          });

          // shell ok
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-obs-sh-ok",
            name: "bash",
            title: "pnpm build",
            rawInput: { command: "pnpm build" },
          });
          await new Promise((r) => setTimeout(r, 20));
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-obs-sh-ok",
            status: "completed",
            rawOutput: "built",
          });

          // shell error (so shell errorRate > 0)
          notifyUpdate(sid, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-obs-sh-err",
            name: "bash",
            title: "pnpm lint",
            rawInput: { command: "pnpm lint" },
          });
          await new Promise((r) => setTimeout(r, 15));
          notifyUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-obs-sh-err",
            status: "failed",
            rawOutput: "lint failed",
          });

          // L2 approval gate -> approval_wait latency category
          await requestClient("session/request_permission", {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-obs-l2",
              title: "git push origin feat/obs",
              kind: "execute",
              rawInput: { command: "git push origin feat/obs" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          });

          notifyUpdate(sid, {
            sessionUpdate: "usage_update",
            used: 32000,
            size: 200000,
            _meta: { inputTokens: 31000, cachedTokens: 21000, outputTokens: 1000 },
          });
          notifyUpdate(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Observatory tool mix complete" },
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 31000, cachedTokens: 21000, outputTokens: 1000, totalTokens: 32000 },
            },
          });
          return;
        }

        const highCtxMatch = /\\[HIGH_CONTEXT:(\\d+)\\]/.exec(activeText);
        if (highCtxMatch) {
          const used = Number(highCtxMatch[1]);
          const cached = Math.floor(used * 0.75);
          notifyUpdate(sid, {
            sessionUpdate: "usage_update",
            used,
            size: 200000,
            _meta: { inputTokens: used, cachedTokens: cached, outputTokens: 1500 },
          });
          notifyUpdate(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Completed high-context turn (" + used + ")" },
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: used, cachedTokens: cached, outputTokens: 1500, totalTokens: used + 1500 },
            },
          });
          return;
        }

        notifyUpdate(sid, {
          sessionUpdate: "usage_update",
          used: 18500,
          size: 200000,
          _meta: { inputTokens: 18000, cachedTokens: 12000, outputTokens: 500 },
        });
        notifyUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done: " + text.slice(0, 60) },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 18000, cachedTokens: 12000, outputTokens: 500, totalTokens: 18500 },
          },
        });
      } catch (err) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
    })();
  }
});
`,
    "utf-8",
  );
  return scriptPath;
}

describe("v0.7.2 Wave 2a E2E: live step_usage streaming, multi-bot delegation & rollover chain traces, and extended Observatory", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function connectUiSocket(
    baseUrl: string,
    apiToken: string,
  ): Promise<{
    ws: WebSocket;
    frames: UiFrame[];
    waitForFrame: (pred: (f: UiFrame) => boolean, timeoutMs?: number) => Promise<UiFrame>;
  }> {
    const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(apiToken)}`;
    const frames: UiFrame[] = [];
    const waiters: Array<{ pred: (f: UiFrame) => boolean; resolve: (f: UiFrame) => void }> = [];

    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    // Attach message listener BEFORE awaiting open (prevents immediate hello frame race)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("/ws/ui hello timeout")), 5000);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf-8")) as UiFrame;
        frames.push(parsed);
        if (parsed.scope === "system" && parsed.event?.type === "hello") {
          clearTimeout(timer);
          resolve();
        }
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      });
      ws.on("error", reject);
    });

    const waitForFrame = (pred: (f: UiFrame) => boolean, timeoutMs = 15_000): Promise<UiFrame> => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<UiFrame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for /ws/ui frame")), timeoutMs);
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolve(f);
          },
        });
      });
    };

    return { ws, frames, waitForFrame };
  }

  it("streams live step_usage from mock ACP -> NodeAgent -> Hub /ws/ui and exposes non-zero live tokens in GET /traces/:rootSessionId while child is still running (with 0 SQLite step_usage rows)", async () => {
    const dir = makeTempDir("nous-e2e-step-usage");
    const mockAcpScript = writeTraceRolloverMockAcpServer(dir);

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      port: 0,
      host: "127.0.0.1",
      outboxPollMs: 25,
      defaultCwd: dir,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-live-trace",
      name: `Live Trace Node (${HOST_PLATFORM})`,
      hubWsUrl: info.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      providers: [
        { id: "codex-acp", command: process.execPath, args: [mockAcpScript], idleTimeoutMs: 60_000 },
        { id: "claude-acp", command: process.execPath, args: [mockAcpScript], idleTimeoutMs: 60_000 },
      ],
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    await waitFor(() => hub.isNodeConnected("node-live-trace"), 10_000, "node online");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const leadBot = hub.orchestrator.createBot({
      name: "coord-live",
      defaultNodeId: "node-live-trace",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "worker-live",
      defaultNodeId: "node-live-trace",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionMode: "ask",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });

    const rootSess = hub.orchestrator.createSession({
      botId: leadBot.id,
      title: "Live Step Usage Root",
    });

    // Lead delegates to worker with [LIVE_STEP_HOLD_APPROVAL] via real MCP nous_bot_delegate
    const turnRes = await fetch(`${info.baseUrl}/api/v1/sessions/${rootSess.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "e2e-live-1" },
      body: JSON.stringify({
        userPrompt: `<<MCP_DELEGATE:${workerBot.id}|[LIVE_STEP_HOLD_APPROVAL]>>`,
        cwd: dir,
      }),
    });
    expect(turnRes.status).toBe(202);

    // Wait for child session to stream step_usage #2 over /ws/ui AND pause at its L2 approval gate
    const step2Frame = await ui.waitForFrame(
      (f) =>
        f.scope === "ephemeral" &&
        f.event.rootSessionId === rootSess.id &&
        f.event.sessionId !== rootSess.id &&
        (f.event.delta as { type?: string; stepIndex?: number } | undefined)?.type === "step_usage" &&
        (f.event.delta as { stepIndex?: number }).stepIndex === 2,
      15_000,
    );
    const childSessionId = String(step2Frame.event.sessionId);
    expect(step2Frame.event.rootSessionId).toBe(rootSess.id);
    expect(step2Frame.event.delta).toMatchObject({
      type: "step_usage",
      inputTokens: 84_000,
      cachedTokens: 64_000,
      uncachedInputTokens: 20_000,
      outputTokens: 1_200,
      currentContextTokens: 46_700,
      stepIndex: 2,
    });

    const pendingApproval = await waitFor(
      () => hub.orchestrator.listPendingApprovals(20).find((a) => a.sessionId === childSessionId),
      10_000,
      "child L2 approval pending",
    );

    // WHILE child is still actively running / awaiting approval:
    // 1. Verify ZERO step_usage rows written to SQLite session_events
    const stepUsageRowCount = hub.coreDb.db
      .prepare("SELECT COUNT(*) as cnt FROM session_events WHERE kind = 'step_usage'")
      .get() as { cnt: number };
    expect(stepUsageRowCount.cnt).toBe(0);

    // 2. Verify GET /api/v1/traces/:rootSessionId shows live non-zero tokens & weightedCostUnits!
    const liveTraceRes = await fetch(`${info.baseUrl}/api/v1/traces/${rootSess.id}`, { headers });
    expect(liveTraceRes.status).toBe(200);
    const liveTrace = (await liveTraceRes.json()) as {
      rootSessionId: string;
      bots: Array<{
        botId: string;
        sessions: Array<{
          sessionId: string;
          edgeKind: string;
          hasLiveUsage?: boolean;
          peakContextTokens: number;
          tokens: {
            grossInput: number;
            cachedInput: number;
            uncachedInput: number;
            output: number;
            weightedCostUnits: number;
          };
        }>;
      }>;
    };
    const workerTraceBot = liveTrace.bots.find((b) => b.botId === workerBot.id);
    const liveChildEntry = workerTraceBot?.sessions.find((s) => s.sessionId === childSessionId);
    expect(liveChildEntry).toMatchObject({
      sessionId: childSessionId,
      edgeKind: "delegation",
      hasLiveUsage: true,
      peakContextTokens: 46_700,
      tokens: {
        grossInput: 84_000,
        cachedInput: 64_000,
        uncachedInput: 20_000,
        output: 1_200,
        weightedCostUnits: 31_200,
      },
    });

    // 3. Verify GET /api/v1/sessions/:childId also merges live tokens while running
    const liveChildSessJson = (await (
      await fetch(`${info.baseUrl}/api/v1/sessions/${childSessionId}`, { headers })
    ).json()) as {
      session: { totalInputTokens: number; peakContextTokens: number; edgeKind: string; logicalLaneId: string };
    };
    expect(liveChildSessJson.session.totalInputTokens).toBe(84_000);
    expect(liveChildSessJson.session.peakContextTokens).toBe(46_700);
    expect(liveChildSessJson.session.edgeKind).toBe("delegation");
    expect(liveChildSessJson.session.logicalLaneId).toBe(childSessionId);

    // Wait briefly so approvalWaitMs is measurably > 0, then approve L2
    await new Promise((r) => setTimeout(r, 80));
    const approveRes = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(pendingApproval.approvalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: childSessionId, decision: "allow_once", resolvedBy: "owner" }),
      },
    );
    expect(approveRes.status).toBe(200);

    // Wait for child session to complete & durable usage to commit without double-counting
    await waitFor(
      () => hub.orchestrator.getSession(childSessionId)?.status === "idle",
      15_000,
      "child idle after approval",
    );

    const finalTrace = (await (
      await fetch(`${info.baseUrl}/api/v1/traces/${rootSess.id}`, { headers })
    ).json()) as {
      summary: { approvalWaitMs: number };
      bots: Array<{
        botId: string;
        approvalWaitMs: number;
        sessions: Array<{ sessionId: string; hasLiveUsage?: boolean; tokens: { grossInput: number } }>;
      }>;
    };
    const workerFinal = finalTrace.bots.find((b) => b.botId === workerBot.id);
    const finalChild = workerFinal?.sessions.find((s) => s.sessionId === childSessionId);
    expect(finalChild?.hasLiveUsage).toBeUndefined();
    expect(finalChild?.tokens.grossInput).toBe(84_000);
    expect(workerFinal!.approvalWaitMs).toBeGreaterThan(0);
    expect(finalTrace.summary.approvalWaitMs).toBeGreaterThan(0);

    // Still ZERO step_usage rows in SQLite after full turn completion!
    const finalStepRows = hub.coreDb.db
      .prepare("SELECT COUNT(*) as cnt FROM session_events WHERE kind = 'step_usage'")
      .get() as { cnt: number };
    expect(finalStepRows.cnt).toBe(0);
  }, 30_000);

  it("tracks multi-bot delegation + 2x rollover chain end-to-end across /traces/:root, /workstreams/:id/trace, /sessions/:id/rollover-chain, /ws/ui session_rolled_over, and POST /turns continuityBrief", async () => {
    const dir = makeTempDir("nous-e2e-rollover-trace");
    const mockAcpScript = writeTraceRolloverMockAcpServer(dir);
    let fastTierCalls = 0;
    let forceFallback = false;

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      port: 0,
      host: "127.0.0.1",
      outboxPollMs: 25,
      defaultCwd: dir,
      generateContinuityBrief: async (ctx) => {
        fastTierCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (forceFallback) {
          throw new Error("Fast-Tier unavailable");
        }
        return [
          "## Current Goal",
          `Deliver ${ctx.workstreamTitle ?? "task"} across multi-bot chain`,
          "## Completed Changes & Artifacts",
          `- Delegated specialist check finished (${ctx.rolloverReason ?? "hard_rollover"})`,
          "## Open Risks",
          "- Verify final integration checks",
          "## Next Action",
          "- Continue on successor generation",
        ].join("\n");
      },
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-rollover-e2e",
      name: `Rollover E2E Node (${HOST_PLATFORM})`,
      hubWsUrl: info.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      providers: [
        { id: "claude-acp", command: process.execPath, args: [mockAcpScript], idleTimeoutMs: 60_000 },
        { id: "codex-acp", command: process.execPath, args: [mockAcpScript], idleTimeoutMs: 60_000 },
      ],
    });
    cleanups.push(() => agent.stop());
    await agent.start();
    await waitFor(() => hub.isNodeConnected("node-rollover-e2e"), 10_000, "node online");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const coordBot = hub.orchestrator.createBot({
      name: "coord-rollover",
      defaultNodeId: "node-rollover-e2e",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const specBot = hub.orchestrator.createBot({
      name: "spec-rollover",
      defaultNodeId: "node-rollover-e2e",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionMode: "ask",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });

    const workstream = hub.orchestrator.createWorkstream({
      title: "Cross-Bot Rollover E2E",
      coordinatorBotId: coordBot.id,
      briefMd: "# Shared Contract\nKeep context continuity crisp across generations.",
    });

    const rootSess = hub.orchestrator.createSession({
      botId: coordBot.id,
      title: "Coordinator Lane",
      workstreamId: workstream.id,
    });

    // Turn 1: Root delegates to specialist (which hits L2 approval) AND reports high context (170k/200k = 85%)
    const t1Res = await fetch(`${info.baseUrl}/api/v1/sessions/${rootSess.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "e2e-ro-1" },
      body: JSON.stringify({
        userPrompt: `<<MCP_DELEGATE:${specBot.id}|[LIVE_STEP_HOLD_APPROVAL]>> [HIGH_CONTEXT:170000]`,
        cwd: dir,
      }),
    });
    expect(t1Res.status).toBe(202);

    // Wait for specialist L2 approval, approve it, and wait for both specialist and coordinator wakeup to finish!
    const specApproval = await waitFor(
      () => hub.orchestrator.listPendingApprovals(20).find((a) => a.sessionId !== rootSess.id),
      15_000,
      "specialist L2 approval",
    );
    const childSessionId = specApproval.sessionId;
    await new Promise((r) => setTimeout(r, 60));
    const specApproveRes = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(specApproval.approvalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: childSessionId, decision: "allow_once", resolvedBy: "owner" }),
      },
    );
    expect(specApproveRes.status).toBe(200);

    // Wait for child to finish AND coordinator wakeup rollover (Gen#1 -> Gen#2) to settle!
    // Note: Root finished Turn 1 at 170k/200k (85%), so when child reports back and wakes Root,
    // Hub's rollover-aware child wakeup rolls Gen#1 -> Gen#2 automatically with our async Fast-Tier brief!
    const gen1RolloverFrame = await ui.waitForFrame(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === rootSess.id,
      15_000,
    );
    const gen1Payload = gen1RolloverFrame.event.payload as {
      fromSessionId: string;
      toSessionId: string;
      logicalLaneId: string;
      generationIndex: number;
      rolloverCount: number;
      rootSessionId: string;
      rolloverReason: string;
      continuityBrief: string;
    };
    const gen2Id = gen1Payload.toSessionId;
    expect(gen1Payload.fromSessionId).toBe(rootSess.id);
    expect(gen1Payload.logicalLaneId).toBe(rootSess.id);
    expect(gen1Payload.generationIndex).toBe(2);
    expect(gen1Payload.rolloverCount).toBe(1);
    expect(gen1Payload.rootSessionId).toBe(rootSess.id);
    expect(gen1Payload.continuityBrief).toContain("## Current Goal");
    expect(fastTierCalls).toBeGreaterThanOrEqual(1);

    // Wait for Gen#2 wakeup turn to settle to idle
    await waitFor(
      () => hub.orchestrator.getSession(gen2Id)?.status === "idle",
      15_000,
      "gen2 idle after wakeup",
    );

    // Now run a high-context turn on Gen#2 (172k/200k = 86%)
    const t2Res = await fetch(`${info.baseUrl}/api/v1/sessions/${gen2Id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "e2e-ro-2" },
      body: JSON.stringify({ userPrompt: "Run heavy step [HIGH_CONTEXT:172000]", cwd: dir }),
    });
    expect(t2Res.status).toBe(202);
    await waitFor(
      () =>
        hub.orchestrator.getSession(gen2Id)?.status === "idle" &&
        (hub.orchestrator.getSession(gen2Id)?.peakContextTokens ?? 0) >= 170_000,
      15_000,
      "gen2 high context turn done",
    );

    // Trigger Rollover #2 directly via POST /api/v1/sessions/:gen2Id/turns (with deterministic fallback)
    forceFallback = true;
    const gen2RolloverPromise = ui.waitForFrame(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === gen2Id,
      15_000,
    );
    const t3Res = await fetch(`${info.baseUrl}/api/v1/sessions/${gen2Id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "e2e-ro-3" },
      body: JSON.stringify({ userPrompt: "Wrap up in Gen#3", cwd: dir }),
    });
    expect(t3Res.status).toBe(202);
    const t3Receipt = (await t3Res.json()) as {
      sessionId: string;
      rolledOverFrom?: string;
      rolloverReason?: string;
      continuityBrief?: string;
    };
    const gen3Id = t3Receipt.sessionId;
    expect(t3Receipt.rolledOverFrom).toBe(gen2Id);
    expect(t3Receipt.rolloverReason).toBeTruthy();
    expect(t3Receipt.continuityBrief).toBeTruthy();
    expect(t3Receipt.continuityBrief!.length).toBeGreaterThan(20);

    const gen2RolloverFrame = await gen2RolloverPromise;
    expect(gen2RolloverFrame.event.payload).toMatchObject({
      fromSessionId: gen2Id,
      toSessionId: gen3Id,
      logicalLaneId: rootSess.id,
      generationIndex: 3,
      rolloverCount: 2,
      rootSessionId: rootSess.id,
      rolloverReason: t3Receipt.rolloverReason,
      continuityBrief: t3Receipt.continuityBrief,
    });

    await waitFor(
      () => hub.orchestrator.getSession(gen3Id)?.status === "idle",
      15_000,
      "gen3 idle",
    );

    // Verify GET /api/v1/traces/:rootSessionId
    const traceRes = await fetch(`${info.baseUrl}/api/v1/traces/${rootSess.id}`, { headers });
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as {
      rootSessionId: string;
      workstreamId?: string;
      summary: {
        botCount: number;
        sessionCount: number;
        delegationCount: number;
        rolloverCount: number;
        approvalWaitMs: number;
        tokens: {
          grossInput: number;
          cachedInput: number;
          uncachedInput: number;
          output: number;
          weightedCostUnits: number;
        };
      };
      bots: Array<{
        botId: string;
        rolloverCount: number;
        approvalWaitMs: number;
        sessions: Array<{
          sessionId: string;
          edgeKind: string;
          logicalLaneId: string;
          generationIndex: number;
        }>;
      }>;
      edges: Array<{
        fromBotId: string;
        toBotId: string;
        kind: string;
        roundCount: number;
        reportCount: number;
      }>;
      anomalies: Array<{ code: string; botId: string; rolloverCount?: number }>;
    };

    expect(trace.rootSessionId).toBe(rootSess.id);
    expect(trace.workstreamId).toBe(workstream.id);
    expect(trace.summary.botCount).toBe(2);
    expect(trace.summary.sessionCount).toBe(4); // root + gen2 + gen3 + delegated child
    expect(trace.summary.delegationCount).toBe(1);
    expect(trace.summary.rolloverCount).toBe(2);
    expect(trace.summary.approvalWaitMs).toBeGreaterThan(0);
    expect(trace.summary.tokens.grossInput).toBeGreaterThan(400_000);
    expect(trace.summary.tokens.cachedInput).toBeGreaterThan(300_000);
    expect(trace.summary.tokens.uncachedInput).toBe(
      trace.summary.tokens.grossInput - trace.summary.tokens.cachedInput,
    );
    expect(trace.summary.tokens.weightedCostUnits).toBe(
      Math.round(
        trace.summary.tokens.uncachedInput * 1.0 +
          trace.summary.tokens.cachedInput * 0.1 +
          trace.summary.tokens.output * 4.0,
      ),
    );

    const coordTraceBot = trace.bots.find((b) => b.botId === coordBot.id);
    expect(coordTraceBot?.rolloverCount).toBe(2);
    expect(coordTraceBot?.sessions.map((s) => ({ edgeKind: s.edgeKind, logicalLaneId: s.logicalLaneId, gen: s.generationIndex }))).toEqual([
      { edgeKind: "root", logicalLaneId: rootSess.id, gen: 1 },
      { edgeKind: "rollover", logicalLaneId: rootSess.id, gen: 2 },
      { edgeKind: "rollover", logicalLaneId: rootSess.id, gen: 3 },
    ]);

    const specTraceBot = trace.bots.find((b) => b.botId === specBot.id);
    expect(specTraceBot?.approvalWaitMs).toBeGreaterThan(0);
    expect(specTraceBot?.sessions[0]).toMatchObject({
      sessionId: childSessionId,
      edgeKind: "delegation",
      logicalLaneId: childSessionId,
      generationIndex: 1,
    });

    expect(trace.edges).toEqual([
      expect.objectContaining({
        fromBotId: coordBot.id,
        toBotId: specBot.id,
        kind: "delegation",
        roundCount: 1,
      }),
    ]);
    expect(trace.edges[0]!.reportCount).toBeGreaterThanOrEqual(1);
    expect(trace.anomalies.some((a) => a.code === "HIGH_ROLLOVER" && a.botId === coordBot.id)).toBe(true);

    // Verify GET /api/v1/workstreams/:id/trace
    const wsTraceRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstream.id}/trace`, { headers });
    expect(wsTraceRes.status).toBe(200);
    const wsTrace = (await wsTraceRes.json()) as {
      workstreamId: string;
      summary: { botCount: number; sessionCount: number; rolloverCount: number; delegationCount: number };
    };
    expect(wsTrace.workstreamId).toBe(workstream.id);
    expect(wsTrace.summary.botCount).toBe(2);
    expect(wsTrace.summary.sessionCount).toBe(4);
    expect(wsTrace.summary.rolloverCount).toBe(2);
    expect(wsTrace.summary.delegationCount).toBe(1);

    // Verify GET /api/v1/sessions/:gen3Id/rollover-chain
    const chainRes = await fetch(`${info.baseUrl}/api/v1/sessions/${gen3Id}/rollover-chain`, { headers });
    expect(chainRes.status).toBe(200);
    const chain = (await chainRes.json()) as {
      logicalLaneId: string;
      currentSessionId: string;
      latestSessionId: string;
      rolloverCount: number;
      generations: Array<{
        generationIndex: number;
        sessionId: string;
        edgeKind: string;
        rolloverReason: string | null;
        continuityBrief: string | null;
      }>;
    };
    expect(chain.logicalLaneId).toBe(rootSess.id);
    expect(chain.currentSessionId).toBe(gen3Id);
    expect(chain.latestSessionId).toBe(gen3Id);
    expect(chain.rolloverCount).toBe(2);
    expect(chain.generations.map((g) => ({ gen: g.generationIndex, id: g.sessionId, edgeKind: g.edgeKind }))).toEqual([
      { gen: 1, id: rootSess.id, edgeKind: "root" },
      { gen: 2, id: gen2Id, edgeKind: "rollover" },
      { gen: 3, id: gen3Id, edgeKind: "rollover" },
    ]);
    expect(chain.generations[0]?.continuityBrief).toContain("## Current Goal");
    expect(chain.generations[0]?.rolloverReason).toBeTruthy();
    expect(chain.generations[1]?.continuityBrief).toBeTruthy();
    expect(chain.generations[1]?.rolloverReason).toBeTruthy();
  }, 40_000);

  it("serves GET /api/v1/observatory?range=today|7d|30d with dailyUsage, byBot, recentRuns, and protocol-generic toolLatencyByCategory including approval_wait P50/P95/errorRate", async () => {
    const dir = makeTempDir("nous-e2e-observatory");
    const mockAcpScript = writeTraceRolloverMockAcpServer(dir);

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      port: 0,
      host: "127.0.0.1",
      outboxPollMs: 25,
      defaultCwd: dir,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-obs-e2e",
      name: `Observatory E2E Node (${HOST_PLATFORM})`,
      hubWsUrl: info.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      providers: [
        { id: "claude-acp", command: process.execPath, args: [mockAcpScript], idleTimeoutMs: 60_000 },
        { id: "codex-acp", command: process.execPath, args: [mockAcpScript], idleTimeoutMs: 60_000 },
      ],
    });
    cleanups.push(() => agent.stop());
    await agent.start();
    await waitFor(() => hub.isNodeConnected("node-obs-e2e"), 10_000, "node online");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const botA = hub.orchestrator.createBot({
      name: "obs-bot-alpha",
      defaultNodeId: "node-obs-e2e",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      permissionMode: "ask",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const botB = hub.orchestrator.createBot({
      name: "obs-bot-beta",
      defaultNodeId: "node-obs-e2e",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionMode: "ask",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });

    const sessA = hub.orchestrator.createSession({ botId: botA.id, title: "Observatory Tool Mix Run" });
    const sessB = hub.orchestrator.createSession({ botId: botB.id, title: "Observatory Secondary Run" });

    // Run tool mix on Bot A (file_read, file_edit, shell pass, shell fail, L2 approval_wait)
    const runARes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessA.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "e2e-obs-a" },
      body: JSON.stringify({ userPrompt: "[OBS_TOOL_MIX]", cwd: dir }),
    });
    expect(runARes.status).toBe(202);

    const obsApproval = await waitFor(
      () => hub.orchestrator.listPendingApprovals(20).find((a) => a.sessionId === sessA.id),
      15_000,
      "obs L2 approval",
    );
    await new Promise((r) => setTimeout(r, 80));
    const obsApproveRes = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(obsApproval.approvalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: sessA.id, decision: "allow_once", resolvedBy: "owner" }),
      },
    );
    expect(obsApproveRes.status).toBe(200);

    // Run standard turn on Bot B
    const runBRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessB.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "e2e-obs-b" },
      body: JSON.stringify({ userPrompt: "Summarize diagnostics", cwd: dir }),
    });
    expect(runBRes.status).toBe(202);

    await waitFor(
      () =>
        hub.orchestrator.getSession(sessA.id)?.status === "idle" &&
        hub.orchestrator.getSession(sessB.id)?.status === "idle",
      15_000,
      "both observatory turns complete",
    );

    const allowedCategories = new Set([
      "shell",
      "file_read",
      "file_edit",
      "mcp",
      "delegate",
      "browser",
      "approval_wait",
      "other",
    ]);

    for (const range of ["today", "7d", "30d"] as const) {
      const obsRes = await fetch(`${info.baseUrl}/api/v1/observatory?range=${range}`, { headers });
      expect(obsRes.status).toBe(200);
      const obs = (await obsRes.json()) as {
        filters?: { range?: string };
        tokens: {
          totalInput: number;
          totalCached: number;
          totalOutput: number;
          uncachedInput: number;
          weightedCostUnits: number;
        };
        dailyUsage: Array<{
          date: string;
          uncachedInput: number;
          cachedInput: number;
          output: number;
          grossInput: number;
          steps: number;
          sessions: number;
        }>;
        byBot: Array<{
          botId: string;
          name: string;
          sessionCount: number;
          uncachedInput: number;
          cachedInput: number;
          output: number;
          cacheHitRatio: number;
        }>;
        recentRuns: Array<{
          rootSessionId: string;
          title: string | null;
          stepCount: number;
          uncachedInput: number;
        }>;
        toolLatencyByCategory: Array<{
          category: string;
          calls: number;
          p50Ms: number;
          p95Ms: number;
          avgMs: number;
          errorRate: number;
        }>;
      };

      expect(obs.filters?.range).toBe(range);
      expect(obs.tokens.totalInput).toBe(49_000);
      expect(obs.tokens.totalCached).toBe(33_000);
      expect(obs.tokens.uncachedInput).toBe(16_000);
      expect(obs.tokens.totalOutput).toBe(1_500);
      expect(obs.tokens.weightedCostUnits).toBeGreaterThan(0);

      expect(obs.dailyUsage.length).toBeGreaterThanOrEqual(1);
      expect(obs.dailyUsage[0]!.grossInput).toBe(49_000);
      expect(obs.dailyUsage[0]!.uncachedInput).toBe(16_000);
      expect(obs.dailyUsage[0]!.steps).toBeGreaterThanOrEqual(4);

      expect(obs.byBot.map((b) => b.botId).sort()).toEqual([botA.id, botB.id].sort());
      const botAStat = obs.byBot.find((b) => b.botId === botA.id);
      expect(botAStat?.uncachedInput).toBe(10_000);
      expect(botAStat?.cachedInput).toBe(21_000);
      expect(botAStat?.cacheHitRatio).toBeGreaterThan(0.6);

      expect(obs.recentRuns.some((r) => r.rootSessionId === sessA.id && r.stepCount >= 4)).toBe(true);
      expect(obs.recentRuns.some((r) => r.rootSessionId === sessB.id)).toBe(true);

      // Verify strictly protocol-generic latency categories including approval_wait P50/P95/errorRate
      expect(obs.toolLatencyByCategory.every((c) => allowedCategories.has(c.category))).toBe(true);

      const shellStat = obs.toolLatencyByCategory.find((c) => c.category === "shell");
      expect(shellStat).toBeDefined();
      expect(shellStat!.calls).toBe(2);
      expect(shellStat!.errorRate).toBeCloseTo(0.5, 2);
      expect(shellStat!.p95Ms).toBeGreaterThanOrEqual(shellStat!.p50Ms);

      const readStat = obs.toolLatencyByCategory.find((c) => c.category === "file_read");
      expect(readStat?.calls).toBe(1);
      expect(readStat?.errorRate).toBe(0);

      const editStat = obs.toolLatencyByCategory.find((c) => c.category === "file_edit");
      expect(editStat?.calls).toBe(1);
      expect(editStat?.errorRate).toBe(0);

      const approvalStat = obs.toolLatencyByCategory.find((c) => c.category === "approval_wait");
      expect(approvalStat).toBeDefined();
      expect(approvalStat!.calls).toBe(1);
      expect(approvalStat!.p50Ms).toBeGreaterThan(0);
      expect(approvalStat!.p95Ms).toBeGreaterThanOrEqual(approvalStat!.p50Ms);
      expect(approvalStat!.errorRate).toBe(0);
    }
  }, 30_000);
});
