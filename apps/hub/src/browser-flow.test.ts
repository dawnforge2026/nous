import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { BrowserFlow } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Hub BrowserFlow MCP & REST Lifecycle (PR-3)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRpc: (method: string, params: Record<string, unknown>) => unknown;
  }) {
    const keyPair = generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: true,
                  chromiumAvailable: true,
                  agentBrowserVersion: "0.45.1",
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
                activeBrowserLeases: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = await opts.onRpc(msg.method, params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", reject);
    });

    return { ws, calls };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data: unknown }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    if (body.error) {
      return { isError: true, text: body.error.message ?? "RPC error", data: body.error };
    }
    const text = body.result?.content?.[0]?.text ?? "";
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // keep raw
    }
    return { isError: Boolean(body.result?.isError), text, data };
  }

  const sampleCompiledFlow: BrowserFlow = {
    slug: "daily-report-flow",
    name: "Daily Report Flow",
    description: "Compiled test flow",
    version: 1,
    allowedDomains: ["127.0.0.1"],
    inputs: [{ key: "q", label: "Query", type: "string", required: true }],
    steps: [
      { id: "step-1", op: "open", url: "http://127.0.0.1:8080/?q={{inputs.q}}" },
      { id: "step-2", op: "click", locators: ["#old-submit"] },
      { id: "step-3", op: "text", locators: ["#summary"], saveAs: "summary" },
    ],
    assertions: [{ type: "url_contains", value: "127.0.0.1" }],
    tags: ["test"],
    selfHealCount: 0,
  };

  it("supports full nous_browser_flow MCP lifecycle, L0 block, secret rejection, pausedLeases & interactiveProfileLocks", async () => {
    const dir = makeDir("nous-hub-flow");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "hub-test-token",
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const baseUrl = info.baseUrl;
    const wsUrl = info.wsNodeUrl;

    let runCallCount = 0;
    const node = await connectMockNode({
      wsUrl,
      nodeId: "node-flow-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_flow_1",
              profileId: String(params.profileId ?? "work"),
              sessionId: String(params.sessionId ?? "sess"),
              tabIndex: 0,
              url: "http://127.0.0.1:8080/",
              createdAt: Date.now(),
              targetId: "t_1",
            },
            initialSnapshot: '- button "Apply" [ref=e1]',
          };
        }
        if (method === "browser.flow_compile") {
          return {
            flow: sampleCompiledFlow,
            recordedEntryCount: 3,
            compiledStepCount: 3,
            skippedUnstableSteps: 0,
            parameterizedInputs: [],
          };
        }
        if (method === "browser.flow_run") {
          runCallCount += 1;
          const flow = params.flow as BrowserFlow;
          const startIdx = Number(params.startStepIndex ?? 0);
          if (flow.version === 1) {
            return {
              status: "needs_heal",
              slug: flow.slug,
              version: flow.version,
              stepsExecuted: 1,
              outputs: {},
              failedStepIndex: 1,
              failedStep: flow.steps[1],
              triedLocators: ["#old-submit"],
              error: "Element not found: #old-submit",
              snapshot: '- button "Apply V2" [ref=e2]',
              stateSummary: { opsExecuted: 1, hotChannelOps: 1, cliFallbackOps: 0, durationMs: 12 },
            };
          }
          return {
            status: "completed",
            slug: flow.slug,
            version: flow.version,
            stepsExecuted: flow.steps.length - startIdx,
            outputs: { summary: `healed-start-${startIdx}` },
            assertionsPassed: 1,
            stateSummary: {
              currentUrl: "http://127.0.0.1:8080/?q=alpha",
              opsExecuted: flow.steps.length - startIdx,
              hotChannelOps: flow.steps.length - startIdx,
              cliFallbackOps: 0,
              durationMs: 15,
            },
          };
        }
        if (method === "browser.pause_lease" || method === "browser.resume_lease") {
          return { leaseId: params.leaseId, paused: method === "browser.pause_lease" };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    const botL1 = hub.orchestrator.createBot({
      name: "BrowserBot",
      defaultNodeId: "node-flow-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["browser"],
    });
    const sessL1 = hub.orchestrator.createSession({ botId: botL1.id, title: "Flow L1" });

    const botL0 = hub.orchestrator.createBot({
      name: "ReadOnlyBot",
      defaultNodeId: "node-flow-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L0",
      toolGroups: ["browser"],
    });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id, title: "Flow L0" });

    // 1. L0 session is blocked from nous_browser_flow
    const l0Res = await callMcpTool(baseUrl, hub, sessL0.id, "nous_browser_flow", {
      operation: "list",
    });
    expect(l0Res.isError).toBe(true);

    // 2. Open lease first, then compile + save
    const openRes = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_open", {
      profileId: "work",
      url: "http://127.0.0.1:8080/",
      allowedDomains: ["127.0.0.1"],
    });
    expect(openRes.isError).toBe(false);
    const leaseId = (openRes.data as { leaseId: string }).leaseId;

    const compileRes = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "compile",
      leaseId,
      slug: "daily-report-flow",
      name: "Daily Report Flow",
      save: true,
    });
    expect(compileRes.isError).toBe(false);
    expect((compileRes.data as { saved: boolean }).saved).toBe(true);

    // 3. list & get
    const listRes = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "list",
    });
    expect(listRes.isError).toBe(false);
    expect((listRes.data as { flows: BrowserFlow[] }).flows).toHaveLength(1);

    const getRes = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "get",
      slug: "daily-report-flow",
    });
    expect(getRes.isError).toBe(false);
    expect((getRes.data as { flow: BrowserFlow }).flow.version).toBe(1);

    // 4. Secret rejection on save & heal
    const syntheticGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const syntheticAnthropicKey = ["sk-ant-api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const secretSave = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "save",
      flow: {
        ...sampleCompiledFlow,
        description: `hardcoded ${syntheticGhToken}`,
      },
    });
    expect(secretSave.isError).toBe(true);

    const secretHeal = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "heal",
      slug: "daily-report-flow",
      stepIndex: 1,
      newLocators: [`[data-token="${syntheticAnthropicKey}"]`],
    });
    expect(secretHeal.isError).toBe(true);

    // 5. Run -> returns needs_heal
    const run1 = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "run",
      slug: "daily-report-flow",
      leaseId,
      inputs: { q: "alpha" },
    });
    expect(run1.isError).toBe(false);
    expect((run1.data as { status: string; failedStepIndex: number }).status).toBe("needs_heal");
    expect((run1.data as { failedStepIndex: number }).failedStepIndex).toBe(1);

    // 6. Heal with version bump + selfHealCount + replayRemaining=true
    const healRes = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "heal",
      slug: "daily-report-flow",
      stepIndex: 1,
      newLocators: ['[data-testid="submit-v2"]', "#submit-v2"],
      replayRemaining: true,
      leaseId,
      inputs: { q: "alpha" },
    });
    expect(healRes.isError).toBe(false);
    const healData = healRes.data as {
      healed: boolean;
      flow: BrowserFlow;
      replay: { status: string; outputs: { summary: string } };
    };
    expect(healData.healed).toBe(true);
    expect(healData.flow.version).toBe(2);
    expect(healData.flow.selfHealCount).toBe(1);
    expect(healData.replay.status).toBe("completed");
    expect(healData.replay.outputs.summary).toBe("healed-start-1");
    expect(runCallCount).toBe(2);

    // Verify browser.flow_run was called with startStepIndex: 1 on replayRemaining
    const lastRunCall = [...node.calls].reverse().find((c) => c.method === "browser.flow_run");
    expect(lastRunCall?.params.startStepIndex).toBe(1);

    const authHeaders = {
      authorization: "Bearer hub-test-token",
      "content-type": "application/json",
    };

    // 7. Paused lease & interactiveProfileLock (via real human_interrupt takeover)
    const countBeforePause = runCallCount;
    const takeoverCreateRes = await fetch(`${baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: sessL1.id,
        nodeId: "node-flow-1",
        profileId: "work",
        leaseId,
        origin: "human_interrupt",
        reason: "Human typing credentials",
      }),
    });
    expect(takeoverCreateRes.status).toBe(201);
    const createdTakeoverId = ((await takeoverCreateRes.json()) as { takeover: { id: string } })
      .takeover.id;

    // Lease owner sees paused status without hitting node
    const pausedRun = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "run",
      slug: "daily-report-flow",
      leaseId,
    });
    expect(pausedRun.isError).toBe(false);
    expect((pausedRun.data as { status: string; takeoverId: string }).status).toBe("paused");
    expect((pausedRun.data as { takeoverId: string }).takeoverId).toBe(createdTakeoverId);
    expect(runCallCount).toBe(countBeforePause);

    // Sibling session on the same profile is blocked by interactiveProfileLock
    const sessL1Sibling = hub.orchestrator.createSession({ botId: botL1.id, title: "Sibling L1" });
    const lockedRun = await callMcpTool(baseUrl, hub, sessL1Sibling.id, "nous_browser_flow", {
      operation: "run",
      slug: "daily-report-flow",
      profileId: "work",
    });
    expect(lockedRun.isError).toBe(true);
    expect(lockedRun.text).toContain("PROFILE_IN_HUMAN_TAKEOVER");

    // Cancel takeover to release paused lease & interactive profile lock
    const cancelRes = await fetch(
      `${baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(createdTakeoverId)}/cancel`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "Done testing lock" }),
      },
    );
    expect(cancelRes.status).toBe(200);

    // 8. REST endpoints verification (GET list/get, POST save/compile/run/heal, DELETE)

    const restList = await fetch(`${baseUrl}/api/v1/browser/flows`, { headers: authHeaders });
    expect(restList.status).toBe(200);
    expect(((await restList.json()) as { flows: BrowserFlow[] }).flows).toHaveLength(1);

    const restGet = await fetch(`${baseUrl}/api/v1/browser/flows/daily-report-flow`, {
      headers: authHeaders,
    });
    expect(restGet.status).toBe(200);
    expect(((await restGet.json()) as { flow: BrowserFlow }).flow.version).toBe(2);

    const restRun = await fetch(`${baseUrl}/api/v1/browser/flows/daily-report-flow/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ leaseId, inputs: { q: "alpha" } }),
    });
    expect(restRun.status).toBe(200);
    expect(((await restRun.json()) as { status: string }).status).toBe("completed");

    const restHeal = await fetch(`${baseUrl}/api/v1/browser/flows/daily-report-flow/heal`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        stepIndex: 1,
        newLocators: ["#submit-v3"],
        replayRemaining: false,
      }),
    });
    expect(restHeal.status).toBe(200);
    expect(((await restHeal.json()) as { flow: BrowserFlow }).flow.version).toBe(3);

    const restDelete = await fetch(`${baseUrl}/api/v1/browser/flows/daily-report-flow`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(restDelete.status).toBe(200);

    // 10. Confirm deleted
    const listAfterDel = await callMcpTool(baseUrl, hub, sessL1.id, "nous_browser_flow", {
      operation: "list",
    });
    expect((listAfterDel.data as { flows: BrowserFlow[] }).flows).toHaveLength(0);
  });
});
