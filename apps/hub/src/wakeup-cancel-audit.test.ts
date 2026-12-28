import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { WAKEUP_CANCELLED_EVENT_KIND, WakeupCancelledEventPayloadSchema } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface UiFrame {
  scope?: string;
  event?: {
    kind?: string;
    sessionId?: string;
    payload?: Record<string, unknown>;
  };
}

describe("Hub MCP & REST one-shot wakeup cancellation audit + cross-session timeline notice", () => {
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
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startHub() {
    const dir = makeTempDir("nous-hub-wkp-cancel");
    const token = "wkp-cancel-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    const wsUiUrl = `${started.baseUrl.replace(/^http/, "ws")}/ws/ui`;
    return { hub, baseUrl: started.baseUrl, wsUiUrl, dir, token };
  }

  async function connectUiWs(wsUiUrl: string, token: string): Promise<{ ws: WebSocket; frames: UiFrame[] }> {
    const frames: UiFrame[] = [];
    const ws = new WebSocket(`${wsUiUrl}?token=${encodeURIComponent(token)}`);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });
    // Attach message handler BEFORE open to prevent immediate-frame race
    ws.on("message", (raw) => {
      try {
        frames.push(JSON.parse(raw.toString()) as UiFrame);
      } catch {
        // ignore malformed frames
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return { ws, frames };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
    const mcpToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const json = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const text = json.result?.content?.[0]?.text ?? "";
    let data: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // plain text error
    }
    return { isError: Boolean(json.result?.isError), text, data };
  }

  async function waitForFrame(
    frames: UiFrame[],
    predicate: (f: UiFrame) => boolean,
    timeoutMs = 3_000,
  ): Promise<UiFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = frames.find(predicate);
      if (match) return match;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for matching UI WS frame (seen: ${frames.length})`);
  }

  it("forwards reason in MCP nous_schedule_cancel, returns audit + crossSessionNotified, and broadcasts wakeup_cancelled + cron_updated over /ws/ui", async () => {
    const { hub, baseUrl, wsUiUrl, dir, token } = await startHub();
    const { frames } = await connectUiWs(wsUiUrl, token);

    hub.orchestrator.upsertNode({
      id: "node-wkp",
      name: "Node WKP",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pub_wkp",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "wakeup-audit-bot",
      defaultNodeId: "node-wkp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    const sessA = hub.orchestrator.createSession({ botId: bot.id, title: "CI Monitor A" });
    const sessB = hub.orchestrator.createSession({ botId: bot.id, title: "Release Coordinator B" });

    // Schedule two wakeups on Session A
    const sched1 = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_wakeup", {
      delaySeconds: 120,
      title: "Check CI Pipeline",
      prompt: "Check CI run status",
      autoDelete: false,
    });
    expect(sched1.isError).toBe(false);
    const wakeupId1 = String(sched1.data?.wakeupId);

    const sched2 = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_wakeup", {
      delaySeconds: 180,
      title: "Self Cancel Check",
      prompt: "Check build artifacts",
      autoDelete: false,
    });
    expect(sched2.isError).toBe(false);
    const wakeupId2 = String(sched2.data?.wakeupId);

    // 1. Cross-session cancel by sibling Session B with reason
    const crossCancel = await callMcpTool(baseUrl, hub, sessB.id, "nous_schedule_cancel", {
      wakeupId: wakeupId1,
      reason: "Merged duplicate CI check into Release Coordinator B",
    });
    expect(crossCancel.isError).toBe(false);
    expect(crossCancel.data).toMatchObject({
      ok: true,
      wakeupId: wakeupId1,
      cancelled: true,
      cancelledBySessionId: sessB.id,
      cancelReason: "Merged duplicate CI check into Release Coordinator B",
      targetSessionId: sessA.id,
      crossSessionNotified: true,
    });
    expect(typeof crossCancel.data?.cancelledAt).toBe("number");

    // Verify both wakeup_cancelled durable session event and cron_updated UI event broadcast over /ws/ui
    const noticeFrame = await waitForFrame(
      frames,
      (f) =>
        f.scope === "durable" &&
        f.event?.kind === WAKEUP_CANCELLED_EVENT_KIND &&
        f.event?.sessionId === sessA.id,
    );
    expect(WakeupCancelledEventPayloadSchema.parse(noticeFrame.event?.payload)).toMatchObject({
      wakeupId: wakeupId1,
      wakeupName: "Check CI Pipeline",
      cancelledBySessionId: sessB.id,
      cancelledBySessionTitle: "Release Coordinator B",
      reason: "Merged duplicate CI check into Release Coordinator B",
    });

    const cronUpdatedFrame = await waitForFrame(
      frames,
      (f) =>
        f.scope === "durable" &&
        f.event?.kind === "cron_updated" &&
        f.event?.payload?.action === "cancelled" &&
        f.event?.payload?.cronJobId === wakeupId1,
    );
    expect(cronUpdatedFrame.event?.payload?.cancelReason).toBe(
      "Merged duplicate CI check into Release Coordinator B",
    );

    // 2. Same-session cancel by Session A sets audit fields without cross-session notice
    const sameCancel = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_cancel", {
      wakeupId: wakeupId2,
      reason: "Completed manually in current turn",
    });
    expect(sameCancel.isError).toBe(false);
    expect(sameCancel.data).toMatchObject({
      ok: true,
      wakeupId: wakeupId2,
      cancelled: true,
      cancelledBySessionId: sessA.id,
      cancelReason: "Completed manually in current turn",
      targetSessionId: sessA.id,
      crossSessionNotified: false,
    });

    // Only 1 wakeup_cancelled event persisted on Session A (from cross-session cancel)
    const eventsA = hub.orchestrator
      .listSessionEvents(sessA.id, 50)
      .filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND);
    expect(eventsA).toHaveLength(1);
    expect((eventsA[0]!.payload as { wakeupId?: string }).wakeupId).toBe(wakeupId1);

    // nous_schedule_list with includeCompleted returns cancellation audit fields
    const listed = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_list", {
      includeCompleted: true,
    });
    expect(listed.isError).toBe(false);
    const items = listed.data?.wakeups as Array<Record<string, unknown>>;
    const w1Item = items.find((w) => w.wakeupId === wakeupId1);
    expect(w1Item?.cancelledBySessionId).toBe(sessB.id);
    expect(w1Item?.cancelReason).toBe("Merged duplicate CI check into Release Coordinator B");
    expect(typeof w1Item?.cancelledAtMs).toBe("number");

    // 3. Rejects reason > 500 chars cleanly
    const tooLong = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_cancel", {
      wakeupId: wakeupId1,
      reason: "r".repeat(501),
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain("INVALID_ARGUMENT");
  });

  it("supports REST POST /api/v1/cron/:id/cancel with optional reason and notifies target session", async () => {
    const { hub, baseUrl, dir, token } = await startHub();
    hub.orchestrator.upsertNode({
      id: "node-rest",
      name: "Node REST",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pub_rest",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "rest-cancel-bot",
      defaultNodeId: "node-rest",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Target REST Session" });

    const job = hub.orchestrator.createCronJob({
      name: "REST Cancel Target",
      scheduleMode: "once",
      runAt: Date.now() + 120_000,
      botId: bot.id,
      sessionId: sess.id,
      prompt: "Run followup",
    });

    // Verify waiting_wakeup before REST cancel
    expect(hub.orchestrator.computeSessionDerivedState(sess.id)?.derivedState).toBe("waiting_wakeup");

    const cancelRes = await fetch(`${baseUrl}/api/v1/cron/${encodeURIComponent(job.id)}/cancel`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        reason: "Cancelled by operator via REST API",
      }),
    });
    expect(cancelRes.status).toBe(200);
    const body = (await cancelRes.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      wakeupId: job.id,
      cancelled: true,
      cancelReason: "Cancelled by operator via REST API",
      targetSessionId: sess.id,
      crossSessionNotified: true,
    });
    expect(typeof body.cancelledAt).toBe("number");

    // Verify GET /api/v1/cron?includeCompleted=true exposes cancellation audit metadata
    const listRes = await fetch(`${baseUrl}/api/v1/cron?mode=once&includeCompleted=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { jobs: Array<Record<string, unknown>> };
    const stored = listJson.jobs.find((j) => j.id === job.id);
    expect(stored?.cancelledAt).toBe(body.cancelledAt);
    expect(stored?.cancelReason).toBe("Cancelled by operator via REST API");
    expect(stored?.cancelledBySessionId).toBeNull();

    // Target session left waiting_wakeup and received read-only notice
    expect(hub.orchestrator.computeSessionDerivedState(sess.id)?.derivedState).toBe("idle");
    const notices = hub.orchestrator
      .listSessionEvents(sess.id, 20)
      .filter((e) => e.kind === WAKEUP_CANCELLED_EVENT_KIND);
    expect(notices).toHaveLength(1);

    // 404 on unknown wakeup ID
    const missingRes = await fetch(`${baseUrl}/api/v1/cron/wkp_missing/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(missingRes.status).toBe(404);
  });
});
