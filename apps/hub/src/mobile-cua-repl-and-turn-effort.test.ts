import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactRefSchema } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM: "macos" | "windows" | "linux" =
  process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

const SMALL_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8jQAAAAASUVORK5CYII=",
  "base64",
);
const SMALL_PNG_BASE64 = SMALL_PNG_BYTES.toString("base64");

interface McpRawCallResult {
  isError: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  text: string;
  data?: Record<string, unknown>;
}

async function callMcpRaw(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<McpRawCallResult> {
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
  const json = (await res.json()) as {
    result: {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  const content = json.result.content ?? [];
  const text = content[0]?.text ?? "";
  let data: Record<string, unknown> | undefined;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = undefined;
  }
  return {
    isError: Boolean(json.result.isError),
    content,
    text,
    data,
  };
}

async function listMcpTools(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>> {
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
      method: "tools/list",
      params: {},
    }),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as {
    result: {
      tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    };
  };
  return json.result.tools ?? [];
}

describe("Hub Mobile CUA REPL MCP & Per-Turn Effort / Fast Override", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue teardown
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function setupHubAndNode(
    onRpc: (
      method: string,
      params: Record<string, unknown>,
      helpers: { emitTurnDone: (sessionId: string, runId: string, generation: number) => void },
    ) => unknown | Promise<unknown>,
  ) {
    const dir = makeDir("nous-mobile-repl-turn-effort");
    const apiToken = "test-mobile-repl-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 15,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    const keyPair = generateEd25519KeyPair();
    const ws = new WebSocket(started.wsNodeUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    const emitTurnDone = (sessionId: string, runId: string, generation: number) => {
      setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session.event",
            params: {
              sessionId,
              runId,
              generation,
              seq: 1,
              event: { type: "done", finalText: "ok", stopReason: "end_turn" },
            },
          }),
        );
      }, 10);
    };

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5_000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, "node-mob-1", keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-node-mob-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-mob-1",
                name: "node-mob-1",
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  providerModels: {
                    "codex-acp": [
                      {
                        id: "gpt-5.4",
                        label: "GPT-5.4",
                        supportedEfforts: ["low", "medium", "high"],
                        supportsEffort: true,
                      },
                    ],
                  },
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                  mobileCua: {
                    available: true,
                    androidAvailable: true,
                    iosAvailable: false,
                    harmonyAvailable: false,
                    adbWireAvailable: true,
                    simctlAvailable: false,
                    devicectlAvailable: false,
                    idbAvailable: false,
                    hdcAvailable: false,
                  },
                },
                allowedRoots: [dir],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-node-mob-1" && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.id && msg.method) {
          try {
            const result = await onRpc(msg.method, msg.params ?? {}, { emitTurnDone });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err),
                },
              }),
            );
          }
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const bot = hub.orchestrator.createBot({
      name: "Mobile Runner",
      slug: "mobile-runner",
      homeDir: dir,
      defaultNodeId: "node-mob-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
      toolGroups: ["core", "mobile", "delegation"],
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-mob-1",
      provider: "codex-acp",
      model: "gpt-5.4",
      effort: "high",
    });

    return { hub, baseUrl: started.baseUrl, apiToken, bot, session, dir };
  }

  it("embeds dev.* cheat sheet in nous_mobile_script, nudges batch-first on nous_mobile_act, materializes keyframe inline images, and scopes replSessionId", async () => {
    const receivedScriptParams: Array<Record<string, unknown>> = [];

    const { hub, baseUrl, session } = await setupHubAndNode((method, params) => {
      if (method === "mobile.preflight") {
        return {
          allowed: true,
          policyDecision: "allow_l1",
          denyAllowSession: false,
          device: {
            deviceId: "emulator-5554",
            name: "Pixel 8",
            platform: "android",
            kind: "emulator",
            state: "online",
            driver: "adb_wire",
          },
          sensitiveCategory: "none",
          policyRevision: "mpol_1_abc",
        };
      }
      if (method === "mobile.script") {
        receivedScriptParams.push(params);
        const makeShot = (id: string) => ({
          screenshotId: id,
          deviceId: "emulator-5554",
          platform: "android",
          mimeType: "image/png",
          base64: SMALL_PNG_BASE64,
          byteSize: SMALL_PNG_BYTES.byteLength,
          driverUsed: "adb_wire",
        });
        if (String(params.script ?? "").includes("FAIL_PARTIAL")) {
          return {
            ok: false,
            error: "ASSERTION_FAILED: button not found",
            failedOp: "assertVisible",
            deviceId: "emulator-5554",
            platform: "android",
            kind: "emulator",
            logs: ["step-1"],
            opsExecuted: 2,
            lastSnapshotId: "msnap_rec_1",
            stateSummary: {
              deviceId: "emulator-5554",
              platform: "android",
              kind: "emulator",
              driverUsed: "adb_wire",
              opsExecuted: 2,
              driverCalls: 2,
              durationMs: 42,
              lastSnapshotId: "msnap_rec_1",
            },
            finalSnapshot: {
              snapshotId: "msnap_rec_1",
              deviceId: "emulator-5554",
              platform: "android",
              driverUsed: "adb_wire",
              tree: [],
              redactedPasswordCount: 0,
              nodeCount: 0,
            },
          };
        }
        return {
          ok: true,
          deviceId: "emulator-5554",
          platform: "android",
          kind: "emulator",
          result: { done: true },
          logs: ["captured 2 keyframes"],
          opsExecuted: 3,
          lastSnapshotId: "msnap_1",
          replSessionId: params.replSessionId,
          replReused: false,
          stateSummary: {
            deviceId: "emulator-5554",
            platform: "android",
            kind: "emulator",
            driverUsed: "adb_wire",
            opsExecuted: 3,
            driverCalls: 3,
            durationMs: 55,
            lastSnapshotId: "msnap_1",
          },
          keyframes: [
            { label: "before", screenshot: makeShot("mshot_kf1") },
            { label: "after", screenshot: makeShot("mshot_kf2") },
          ],
          finalScreenshot: makeShot("mshot_final"),
        };
      }
      return { ok: true };
    });

    const tools = await listMcpTools(baseUrl, hub, session.id);
    const scriptTool = tools.find((t) => t.name === "nous_mobile_script");
    const actTool = tools.find((t) => t.name === "nous_mobile_act");
    expect(scriptTool?.description).toContain("dev.find(q) -> node[]");
    expect(scriptTool?.description).toContain("dev.scrollUntil");
    expect(scriptTool?.description).toContain("dev.launchApp");
    expect(scriptTool?.description).toContain("Example:");
    expect(actTool?.description).toContain("nous_mobile_script");

    const scriptCall = await callMcpRaw(baseUrl, hub, session.id, "nous_mobile_script", {
      deviceId: "emulator-5554",
      script: 'await dev.screenshot({ label: "before" }); return { done: true };',
      finalObserve: "screenshot",
      replSessionId: "my-repl",
      resetRepl: true,
    });
    expect(scriptCall.isError).toBe(false);
    // Node received session-scoped replSessionId while Hub echoed caller's replSessionId
    expect(receivedScriptParams[0]?.replSessionId).toBe(`${session.id}:my-repl`);
    expect(receivedScriptParams[0]?.resetRepl).toBe(true);
    expect(scriptCall.data?.replSessionId).toBe("my-repl");
    // Zero raw base64 in JSON text block!
    expect(scriptCall.text).not.toContain(SMALL_PNG_BASE64);
    // 1 text block + 3 native MCP image blocks (2 keyframes + 1 finalScreenshot)
    expect(scriptCall.content).toHaveLength(4);
    expect(scriptCall.content.slice(1).every((b) => b.type === "image" && b.data === SMALL_PNG_BASE64)).toBe(true);
    const keyframes = scriptCall.data?.keyframes as Array<{ label: string; screenshot: { artifact: unknown } }>;
    expect(keyframes).toHaveLength(2);
    expect(ArtifactRefSchema.safeParse(keyframes[0]!.screenshot.artifact).success).toBe(true);

    // Structured partial-failure output preserved cleanly
    const partialCall = await callMcpRaw(baseUrl, hub, session.id, "nous_mobile_script", {
      deviceId: "emulator-5554",
      script: "FAIL_PARTIAL",
    });
    expect(partialCall.isError).toBe(false);
    expect(partialCall.data).toMatchObject({
      ok: false,
      error: "ASSERTION_FAILED: button not found",
      failedOp: "assertVisible",
      logs: ["step-1"],
      opsExecuted: 2,
      lastSnapshotId: "msnap_rec_1",
    });
  }, 20_000);

  it("applies optional per-turn effort & fast override without mutating sticky session defaults and restores baseline on subsequent turns", async () => {
    const dispatchedTurns: Array<{
      sessionId: string;
      runId: string;
      effort?: string;
      extraConfigOptions?: Record<string, string>;
    }> = [];

    const { hub, baseUrl, apiToken, bot, session, dir } = await setupHubAndNode(
      (method, params, { emitTurnDone }) => {
        if (method === "session.run_turn") {
          const sessionId = String(params.sessionId ?? "");
          const runId = String(params.runId ?? "");
          const generation = Number(params.generation ?? 1);
          dispatchedTurns.push({
            sessionId,
            runId,
            effort: typeof params.effort === "string" ? params.effort : undefined,
            extraConfigOptions:
              params.extraConfigOptions && typeof params.extraConfigOptions === "object"
                ? { ...(params.extraConfigOptions as Record<string, string>) }
                : undefined,
          });
          emitTurnDone(sessionId, runId, generation);
          return { accepted: true };
        }
        return { ok: true };
      },
    );

    const waitForDispatchedCount = async (expected: number) => {
      const deadline = Date.now() + 4_000;
      while (dispatchedTurns.length < expected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(dispatchedTurns.length).toBeGreaterThanOrEqual(expected);
      // Wait briefly for done event to settle session idle
      await new Promise((r) => setTimeout(r, 40));
    };

    // Turn 1 via HTTP POST /api/v1/sessions/:id/turns with per-turn effort="low" & fast=true
    const res1 = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(session.id)}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userPrompt: "Tap settings button",
        cwd: dir,
        effort: "low",
        fast: true,
      }),
    });
    expect(res1.status).toBe(202);
    await waitForDispatchedCount(1);

    expect(dispatchedTurns[0]).toMatchObject({
      sessionId: session.id,
      effort: "low",
      extraConfigOptions: { fast: "on" },
    });
    // Sticky session defaults MUST NOT be mutated!
    const sessAfterT1 = hub.orchestrator.getSession(session.id)!;
    expect(sessAfterT1.effort).toBe("high");
    expect(sessAfterT1.extraConfigOptions).toEqual({});

    // Turn 2 WITHOUT overrides: effort returns to "high" AND fast explicitly resets to "off" for warm ACP process!
    const res2 = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(session.id)}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userPrompt: "Normal deep reasoning turn",
        cwd: dir,
      }),
    });
    expect(res2.status).toBe(202);
    await waitForDispatchedCount(2);

    expect(dispatchedTurns[1]).toMatchObject({
      sessionId: session.id,
      effort: "high",
      extraConfigOptions: { fast: "off" },
    });

    // Turn 3 WITHOUT overrides: extraConfigOptions omitted once baseline has been restored
    const res3 = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(session.id)}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userPrompt: "Second normal turn",
        cwd: dir,
      }),
    });
    expect(res3.status).toBe(202);
    await waitForDispatchedCount(3);
    expect(dispatchedTurns[2]?.effort).toBe("high");
    expect(dispatchedTurns[2]?.extraConfigOptions).toBeUndefined();

    // Turn 4: effort="xhigh" is clamped against model supportedEfforts (["low","medium","high"]) -> "high"
    const res4 = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(session.id)}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userPrompt: "Clamped effort turn",
        cwd: dir,
        effort: "xhigh",
      }),
    });
    expect(res4.status).toBe(202);
    await waitForDispatchedCount(4);
    expect(dispatchedTurns[3]?.effort).toBe("high");

    // Child session reused via nous_session_send & nous_bot_delegate with per-turn effort/fast override
    const childSess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-mob-1",
      parentSessionId: session.id,
      provider: "codex-acp",
      model: "gpt-5.4",
      effort: "high",
    });

    const waitForSessionDispatchedCount = async (targetSessionId: string, expected: number) => {
      const deadline = Date.now() + 4_000;
      while (
        dispatchedTurns.filter((t) => t.sessionId === targetSessionId).length < expected &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const list = dispatchedTurns.filter((t) => t.sessionId === targetSessionId);
      expect(list.length).toBeGreaterThanOrEqual(expected);
      await new Promise((r) => setTimeout(r, 40));
      return list;
    };

    const sendCall = await callMcpRaw(baseUrl, hub, session.id, "nous_session_send", {
      sessionId: childSess.id,
      text: "Quick check",
      cwd: dir,
      effort: "low",
      fast: true,
    });
    expect(sendCall.isError).toBe(false);
    const childTurns1 = await waitForSessionDispatchedCount(childSess.id, 1);
    expect(childTurns1[0]).toMatchObject({
      sessionId: childSess.id,
      effort: "low",
      extraConfigOptions: { fast: "on" },
    });
    expect(hub.orchestrator.getSession(childSess.id)?.effort).toBe("high");
    expect(hub.orchestrator.getSession(childSess.id)?.extraConfigOptions).toEqual({});

    const delegateReuse = await callMcpRaw(baseUrl, hub, session.id, "nous_bot_delegate", {
      targetBot: bot.slug,
      targetSessionId: childSess.id,
      prompt: "Quick delegated check",
      cwd: dir,
      effort: "medium",
      fast: false,
    });
    expect(delegateReuse.isError).toBe(false);
    const childTurns2 = await waitForSessionDispatchedCount(childSess.id, 2);
    expect(childTurns2[1]).toMatchObject({
      sessionId: childSess.id,
      effort: "medium",
      extraConfigOptions: { fast: "off" },
    });
    expect(hub.orchestrator.getSession(childSess.id)?.effort).toBe("high");
  }, 20_000);
});
