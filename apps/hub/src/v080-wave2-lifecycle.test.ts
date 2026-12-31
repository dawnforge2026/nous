import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateEd25519KeyPair,
  HubServer,
  signChallenge,
  type HubLifecycleLaunchRequest,
} from "./index.js";

const cleanupHubs: HubServer[] = [];
const cleanupSockets: WebSocket[] = [];
const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const ws of cleanupSockets.splice(0, cleanupSockets.length)) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  for (const hub of cleanupHubs.splice(0, cleanupHubs.length)) {
    await hub.stop().catch(() => undefined);
  }
  for (const dir of cleanupDirs.splice(0, cleanupDirs.length)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function connectMockNode(opts: {
  wsUrl: string;
  nodeId: string;
  allowedRoots: string[];
  agentVersion?: string;
  keys?: { publicKeyPem: string; privateKeyPem: string };
  onTurn?: (params: Record<string, unknown>) => void;
}): Promise<WebSocket> {
  const keys = opts.keys ?? generateEd25519KeyPair();
  const ws = new WebSocket(opts.wsUrl);
  cleanupSockets.push(ws);

  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("Mock node handshake timeout")), 5_000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf-8")) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
        result?: { ok?: boolean };
        error?: { message?: string };
      };
      if (frame.method === "node.challenge" && frame.params?.nonce) {
        const sig = signChallenge(String(frame.params.nonce), opts.nodeId, keys.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg_1",
            priority: "control",
            method: "node.register",
            params: {
              nodeId: opts.nodeId,
              name: opts.nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: keys.publicKeyPem,
              challengeSignature: sig,
              allowedRoots: opts.allowedRoots,
              agentVersion: opts.agentVersion ?? "0.8.0",
              capabilities: {
                acpProviders: ["codex-acp"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "none",
              },
              activeRuns: [],
            },
          }),
        );
        return;
      }
      if (frame.id === "reg_1") {
        clearTimeout(timer);
        if (frame.error) {
          rejectReady(new Error(frame.error.message ?? "node.register rejected"));
        } else {
          resolveReady();
        }
        return;
      }
      if (frame.method && frame.id !== undefined) {
        if (frame.method === "session.run_turn") {
          opts.onTurn?.(frame.params ?? {});
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));
      }
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });
  });

  return ws;
}

async function mcpRequest(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; parsed?: unknown }> {
  const { json } = await mcpRequest(baseUrl, hub, sessionId, "tools/call", {
    name,
    arguments: args,
  });
  const result = json.result as
    | { isError?: boolean; content?: Array<{ text?: string }> }
    | undefined;
  const text = result?.content?.[0]?.text ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { isError: Boolean(result?.isError), text, parsed };
}

describe("@nous/hub v0.8.0 Wave 2 — Self-Lifecycle API, L2 MCP Guard & Post-Restart Resume", () => {
  it("enforces auth on /api/v1/health & /api/v1/lifecycle/* and strict L0/L2/toolGroups isolation on nous_lifecycle_manage", async () => {
    const dir = makeTempDir("nous-wave2-hub-");
    const launched: HubLifecycleLaunchRequest[] = [];

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      profileName: "work",
      profileLogsDir: join(dir, "logs"),
      hubVersion: "0.7.5",
      lifecycleResumeDelayMs: 0,
      apiToken: "nous_wave2_owner_token",
      outboxPollMs: 30,
      approvalTimeoutMs: 5_000,
      lifecycleLauncher: async (req) => {
        launched.push(req);
        return {
          detached: true,
          runnerPid: 99999,
          strategy: "systemd-run",
          logPath: join(dir, "logs", `lifecycle-${req.operationId}.log`),
          statusPath: join(dir, "logs", `lifecycle-${req.operationId}.status.json`),
        };
      },
    });
    cleanupHubs.push(hub);
    const { baseUrl } = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      status: "online",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
    });

    // 1. /api/v1/health requires Bearer auth and returns rich telemetry
    expect((await fetch(`${baseUrl}/api/v1/health`)).status).toBe(401);
    const healthRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      profile: string;
      nodes: { total: number; online: number; onlineIds: string[] };
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.version).toBe("0.7.5");
    expect(healthJson.profile).toBe("work");
    expect(healthJson.nodes).toEqual({ total: 1, online: 1, onlineIds: ["node-1"] });

    // 2. Bots: regular default bot, L0 lifecycle-opted bot, legacy null session, and L1 maintenance bot
    const regularBot = hub.orchestrator.createBot({
      id: "bot_regular",
      name: "regular-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const l0OptedBot = hub.orchestrator.createBot({
      id: "bot_l0_maint",
      name: "l0-maint",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L0",
      toolGroups: ["core", "lifecycle"],
    });
    const maintBot = hub.orchestrator.createBot({
      id: "bot_maint",
      name: "maint-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["core", "lifecycle"],
    });

    const regularSess = hub.orchestrator.createSession({ botId: regularBot.id });
    const legacyNullSess = hub.orchestrator.createSession({ botId: regularBot.id });
    hub.coreDb.db
      .prepare("UPDATE sessions SET effective_tool_groups_json = NULL WHERE id = ?")
      .run(legacyNullSess.id);
    const l0Sess = hub.orchestrator.createSession({ botId: l0OptedBot.id });
    const maintSess = hub.orchestrator.createSession({ botId: maintBot.id });

    // 2a. Regular bot MUST NOT see or invoke nous_lifecycle_manage
    const regTools = (
      (await mcpRequest(baseUrl, hub, regularSess.id, "tools/list")).json.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(regTools).not.toContain("nous_lifecycle_manage");
    const regCall = await callMcpTool(baseUrl, hub, regularSess.id, "nous_lifecycle_manage", {
      action: "status",
    });
    expect(regCall.isError).toBe(true);
    expect(regCall.text).toContain("TOOL_NOT_ENABLED_FOR_SESSION");

    // 2b. Legacy null session MUST NOT see or invoke nous_lifecycle_manage
    const legacyTools = (
      (await mcpRequest(baseUrl, hub, legacyNullSess.id, "tools/list")).json.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(legacyTools).not.toContain("nous_lifecycle_manage");
    const legacyCall = await callMcpTool(baseUrl, hub, legacyNullSess.id, "nous_lifecycle_manage", {
      action: "status",
    });
    expect(legacyCall.isError).toBe(true);
    expect(legacyCall.text).toContain("TOOL_NOT_ENABLED_FOR_SESSION");

    // 2c. L0 session even with `lifecycle` group MUST be hard-blocked at invokeTool (and hidden for non-owner-locked guests)!
    const guestLockedL0 = hub.orchestrator.createSession({
      botId: l0Sess.botId,
      title: "Guest Locked Lifecycle",
      ownerLockedReadonly: true,
    });
    const guestL0Tools = (
      (await mcpRequest(baseUrl, hub, guestLockedL0.id, "tools/list")).json.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(guestL0Tools).not.toContain("nous_lifecycle_manage");
    const l0Call = await callMcpTool(baseUrl, hub, l0Sess.id, "nous_lifecycle_manage", {
      action: "restart",
    });
    expect(l0Call.isError).toBe(true);
    expect(l0Call.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // 2d. Opted-in L1 maintenance bot sees nous_lifecycle_manage
    const maintTools = (
      (await mcpRequest(baseUrl, hub, maintSess.id, "tools/list")).json.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(maintTools).toContain("nous_lifecycle_manage");

    // `status` is read-only (no L2 approval required)
    const statusRes = await callMcpTool(baseUrl, hub, maintSess.id, "nous_lifecycle_manage", {
      action: "status",
    });
    expect(statusRes.isError).toBe(false);
    expect((statusRes.parsed as { currentVersion: string }).currentVersion).toBe("0.7.5");

    // `restart` requires explicit L2 Owner approval — rejecting blocks execution!
    const rejectPromise = callMcpTool(baseUrl, hub, maintSess.id, "nous_lifecycle_manage", {
      action: "restart",
      target: "hub",
    });
    // Wait briefly for approval_req to appear
    let pendingAppr = hub.orchestrator.listPendingApprovals(10);
    for (let i = 0; i < 30 && pendingAppr.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      pendingAppr = hub.orchestrator.listPendingApprovals(10);
    }
    expect(pendingAppr).toHaveLength(1);
    expect(pendingAppr[0]?.toolName).toBe("nous_lifecycle_manage");
    expect(pendingAppr[0]?.matchedRule).toBe("hub_tool:nous_lifecycle_manage:restart");

    hub.orchestrator.resolveApproval({
      approvalId: pendingAppr[0]!.approvalId,
      sessionId: maintSess.id,
      decision: "reject",
      resolvedBy: "owner",
    });
    const rejectedOutcome = await rejectPromise;
    expect(rejectedOutcome.isError).toBe(true);
    expect(rejectedOutcome.text).toContain("L2_APPROVAL_REJECTED");
    expect(launched).toHaveLength(0);

    // Approving with `allow_session` runs `upgrade`, returns async_handoff, and caches Soft L2 grant
    // for the same action within the session (`denyAllowSession: false`)!
    const upgradePromise = callMcpTool(baseUrl, hub, maintSess.id, "nous_lifecycle_manage", {
      action: "upgrade",
      fromRelease: "v0.8.0",
      target: "all",
    });
    let pendingAppr2 = hub.orchestrator.listPendingApprovals(10);
    for (let i = 0; i < 30 && pendingAppr2.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      pendingAppr2 = hub.orchestrator.listPendingApprovals(10);
    }
    expect(pendingAppr2).toHaveLength(1);
    expect(pendingAppr2[0]?.denyAllowSession).toBe(false);
    expect(pendingAppr2[0]?.riskTier).toBe("soft_l2");
    hub.orchestrator.resolveApproval({
      approvalId: pendingAppr2[0]!.approvalId,
      sessionId: maintSess.id,
      decision: "allow_session",
      resolvedBy: "owner",
    });
    const upgradeOutcome = await upgradePromise;
    expect(upgradeOutcome.isError).toBe(false);
    const receipt = upgradeOutcome.parsed as {
      ok: boolean;
      mode: string;
      operationId: string;
      instruction: string;
    };
    expect(receipt.ok).toBe(true);
    expect(receipt.mode).toBe("async_handoff");
    expect(receipt.operationId.startsWith("lcr_")).toBe(true);
    expect(receipt.instruction).toContain("end your turn");
    expect(launched).toHaveLength(1);
    expect(launched[0]?.reportSessionId).toBe(maintSess.id);
    expect(launched[0]?.fromRelease).toBe("v0.8.0");

    // A second `upgrade` in the same session reuses the cached Soft L2 `allow_session` grant cleanly
    const secondUpgradeOutcome = await callMcpTool(baseUrl, hub, maintSess.id, "nous_lifecycle_manage", {
      action: "upgrade",
      fromRelease: "v0.8.1",
    });
    expect(secondUpgradeOutcome.isError).toBe(false);
    expect(launched).toHaveLength(2);
    expect(launched[1]?.fromRelease).toBe("v0.8.1");

    // Different action (`restart`) was NOT granted by `upgrade`'s scoped grant -> still asks Soft L2
    const restartAgain = callMcpTool(baseUrl, hub, maintSess.id, "nous_lifecycle_manage", {
      action: "restart",
      target: "hub",
    });
    let pendingAppr3 = hub.orchestrator.listPendingApprovals(10);
    for (let i = 0; i < 30 && pendingAppr3.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      pendingAppr3 = hub.orchestrator.listPendingApprovals(10);
    }
    expect(pendingAppr3).toHaveLength(1);
    expect(pendingAppr3[0]?.matchedRule).toBe("hub_tool:nous_lifecycle_manage:restart");
    expect(pendingAppr3[0]?.denyAllowSession).toBe(false);
    hub.orchestrator.resolveApproval({
      approvalId: pendingAppr3[0]!.approvalId,
      sessionId: maintSess.id,
      decision: "reject",
      resolvedBy: "owner",
    });
    expect((await restartAgain).text).toContain("L2_APPROVAL_REJECTED");

    // Settle the simulated MCP-only `maintSess` turn back to idle before testing another session's
    // `allow_l1` upgrade override (so the active-sibling-session guard doesn't block `autoUpgradeSess`).
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(maintSess.id);

    // 2e. Opted-in Bot with `ruleOverrides: { "hub_tool:nous_lifecycle_manage": "allow_l1" }` executes directly at L1!
    const autoUpgradeBot = hub.orchestrator.createBot({
      name: "MaintAutoUpgradeBot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["core", "lifecycle"],
      approvalRules: {
        ruleOverrides: {
          "hub_tool:nous_lifecycle_manage": "allow_l1",
        },
      },
    });
    const autoUpgradeSess = hub.orchestrator.createSession({ botId: autoUpgradeBot.id });
    const autoUpgradeOutcome = await callMcpTool(baseUrl, hub, autoUpgradeSess.id, "nous_lifecycle_manage", {
      action: "upgrade",
      fromRelease: "v0.9.1",
      target: "all",
    });
    expect(autoUpgradeOutcome.isError).toBe(false);
    expect(hub.orchestrator.listPendingApprovals(10)).toHaveLength(0);
    expect(launched).toHaveLength(3);
    expect(launched[2]?.fromRelease).toBe("v0.9.1");

    // L0 session MUST STILL be hard-blocked even if its Bot has `ruleOverrides["hub_tool:nous_lifecycle_manage"] = "allow_l1"`!
    const l0AutoBot = hub.orchestrator.createBot({
      name: "MaintL0AutoBot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L0",
      toolGroups: ["core", "lifecycle"],
      approvalRules: {
        ruleOverrides: {
          "hub_tool:nous_lifecycle_manage": "allow_l1",
        },
      },
    });
    const l0AutoSess = hub.orchestrator.createSession({ botId: l0AutoBot.id });
    const l0AutoRes = await callMcpTool(baseUrl, hub, l0AutoSess.id, "nous_lifecycle_manage", {
      action: "upgrade",
      fromRelease: "v0.9.1",
    });
    expect(l0AutoRes.isError).toBe(true);
    expect(l0AutoRes.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // 3. REST API endpoints enforce auth & validation
    expect(
      (await fetch(`${baseUrl}/api/v1/lifecycle/restart`, { method: "POST" })).status,
    ).toBe(401);
    const badUpgrade = await fetch(`${baseUrl}/api/v1/lifecycle/upgrade`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ fromRelease: "v0.8.0", fromLocal: "/tmp/dist" }),
    });
    expect(badUpgrade.status).toBe(400);

    const restRestart = await fetch(`${baseUrl}/api/v1/lifecycle/restart`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ target: "hub", reportSessionId: maintSess.id }),
    });
    expect(restRestart.status).toBe(202);
    const restReceipt = (await restRestart.json()) as { operationId: string; mode: string };
    expect(restReceipt.mode).toBe("async_handoff");

    const restStatus = await fetch(
      `${baseUrl}/api/v1/lifecycle/status?operationId=${encodeURIComponent(restReceipt.operationId)}`,
      { headers: { authorization: `Bearer ${hub.apiToken}` } },
    );
    expect(restStatus.status).toBe(200);
    const restStatusBody = (await restStatus.json()) as {
      ok: boolean;
      operation: { id: string; status: string; originSessionId: string };
    };
    expect(restStatusBody.operation.id).toBe(restReceipt.operationId);
    expect(restStatusBody.operation.status).toBe("pending");
    expect(restStatusBody.operation.originSessionId).toBe(maintSess.id);
  });

  it("atomically consumes pending_lifecycle_reports on Hub startup and automatically resumes origin_session_id for both succeeded and rolled_back outcomes", async () => {
    const dir = makeTempDir("nous-wave2-resume-");
    const dbPath = join(dir, "hub.sqlite");
    const logsDir = join(dir, "logs");

    // Step 1: Boot Hub #1 (v0.7.5) and persist pending lifecycle reports for active + closed sessions
    const hub1 = new HubServer({
      dbPath,
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      profileName: "work",
      profileLogsDir: logsDir,
      hubVersion: "0.7.5",
      lifecycleResumeDelayMs: 0,
      apiToken: "nous_resume_token",
    });
    cleanupHubs.push(hub1);
    await hub1.start();

    const nodeKeys = generateEd25519KeyPair();
    hub1.orchestrator.upsertNode({
      id: "node-resume-1",
      name: "Resume Node",
      platform: "linux",
      arch: "x64",
      publicKey: nodeKeys.publicKeyPem,
      status: "offline",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
    });
    const bot = hub1.orchestrator.createBot({
      id: "bot_ops",
      name: "ops-bot",
      defaultNodeId: "node-resume-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["core", "lifecycle"],
    });
    const originSess = hub1.orchestrator.createSession({ botId: bot.id, title: "Upgrade Session" });
    const closedSess = hub1.orchestrator.createSession({ botId: bot.id, title: "Closed Session" });
    hub1.coreDb.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(closedSess.id);

    // Write a lifecycle log containing a synthetic secret constructed at runtime to verify secret redaction in resume prompt!
    const syntheticEnvKey = ["NOUS", "API", "TOKEN"].join("_");
    const syntheticSecret = ["nous", "sample", "redacted", "12345"].join("_");
    const logFile = join(dir, "lifecycle-lcr_rolledback1.log");
    writeFileSync(
      logFile,
      [
        "[2026-12-26T10:00:00Z] Health check failed: HTTP 503",
        `[2026-12-26T10:00:01Z] Debug header leak check: ${syntheticEnvKey}=${syntheticSecret}`,
        "[2026-12-26T10:00:02Z] Restored v0.7.5 and verified /api/v1/health green.",
      ].join("\n"),
      "utf-8",
    );

    hub1.orchestrator.createPendingLifecycleReport({
      id: "lcr_rolledback1",
      action: "upgrade",
      profile: "work",
      sourceKind: "local_dist",
      fromVersion: "0.7.5",
      targetRef: "v0.8.0-faulty",
      originSessionId: originSess.id,
      originBotId: bot.id,
      status: "rolled_back",
      summaryMd: "Anti-brick watchdog rolled back faulty v0.8.0-faulty to v0.7.5.",
      logPath: logFile,
      completedAt: Date.now(),
    });
    hub1.orchestrator.createPendingLifecycleReport({
      id: "lcr_closedskip1",
      action: "restart",
      profile: "work",
      sourceKind: "restart_only",
      fromVersion: "0.7.5",
      targetRef: "0.7.5",
      originSessionId: closedSess.id,
      originBotId: bot.id,
      status: "succeeded",
      summaryMd: "Restart complete.",
      completedAt: Date.now(),
    });

    await hub1.stop();

    // Step 2: Boot Hub #2 on SAME SQLite DB with short startup grace window (60ms) + connected mock Node!
    const receivedTurns: Array<{ sessionId: string; userPrompt: string }> = [];
    const hub2 = new HubServer({
      dbPath,
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      profileName: "work",
      profileLogsDir: logsDir,
      hubVersion: "0.7.5",
      lifecycleResumeDelayMs: 60,
      apiToken: "nous_resume_token",
      outboxPollMs: 25,
    });
    cleanupHubs.push(hub2);
    const info2 = await hub2.start();

    await connectMockNode({
      wsUrl: info2.localWsNodeUrl,
      nodeId: "node-resume-1",
      allowedRoots: [dir],
      agentVersion: "0.7.5",
      keys: nodeKeys,
      onTurn: (params) => {
        receivedTurns.push({
          sessionId: String(params.sessionId ?? ""),
          userPrompt: String(params.userPrompt ?? ""),
        });
      },
    });

    // Wait for startup grace window + outbox turn delivery
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && receivedTurns.length === 0) {
      await new Promise((r) => setTimeout(r, 30));
    }

    // Origin active session received exactly ONE resume turn with rollback diagnostics & redacted secret!
    expect(receivedTurns).toHaveLength(1);
    expect(receivedTurns[0]?.sessionId).toBe(originSess.id);
    expect(receivedTurns[0]?.userPrompt).toContain(
      "[LIFECYCLE_REPORT operationId=lcr_rolledback1 action=upgrade status=rolled_back]",
    );
    expect(receivedTurns[0]?.userPrompt).toContain("0.7.5 -> 0.7.5");
    expect(receivedTurns[0]?.userPrompt).toContain("ROLLED_BACK");
    expect(receivedTurns[0]?.userPrompt).toContain("node-resume-1");
    expect(receivedTurns[0]?.userPrompt).not.toContain(syntheticSecret);

    // Both reports marked consumed atomically; closed session did NOT receive a turn
    const r1 = hub2.orchestrator.getPendingLifecycleReport("lcr_rolledback1");
    const r2 = hub2.orchestrator.getPendingLifecycleReport("lcr_closedskip1");
    expect(r1?.consumedAt).not.toBeNull();
    expect(r1?.status).toBe("rolled_back");
    expect(r2?.consumedAt).not.toBeNull();

    // Re-running reconciliation MUST be a strict no-op (zero duplicate turns!)
    const secondPass = await hub2.reconcileAndConsumePendingLifecycleReports();
    expect(secondPass.processed).toBe(0);
    expect(secondPass.resumedSessionIds).toHaveLength(0);

    // Step 3: Verify reconciling an in-flight `pending` report after Hub upgrades to 0.8.0!
    hub2.orchestrator.createPendingLifecycleReport({
      id: "lcr_inflight_ok",
      action: "upgrade",
      profile: "work",
      sourceKind: "release",
      fromVersion: "0.7.5",
      targetRef: "v0.8.0",
      originSessionId: originSess.id,
      originBotId: bot.id,
      status: "pending",
    });
    await hub2.stop();

    const turnsV080: Array<{ sessionId: string; userPrompt: string }> = [];
    const hub3 = new HubServer({
      dbPath,
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      profileName: "work",
      profileLogsDir: logsDir,
      hubVersion: "0.8.0",
      lifecycleResumeDelayMs: 50,
      apiToken: "nous_resume_token",
      outboxPollMs: 25,
    });
    cleanupHubs.push(hub3);
    const info3 = await hub3.start();
    await connectMockNode({
      wsUrl: info3.localWsNodeUrl,
      nodeId: "node-resume-1",
      allowedRoots: [dir],
      agentVersion: "0.8.0",
      keys: nodeKeys,
      onTurn: (params) => {
        turnsV080.push({
          sessionId: String(params.sessionId ?? ""),
          userPrompt: String(params.userPrompt ?? ""),
        });
      },
    });

    const deadline3 = Date.now() + 4_000;
    while (Date.now() < deadline3 && turnsV080.length === 0) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(turnsV080).toHaveLength(1);
    expect(turnsV080[0]?.userPrompt).toContain("status=succeeded");
    expect(turnsV080[0]?.userPrompt).toContain("0.7.5 -> 0.8.0");
    expect(hub3.orchestrator.getPendingLifecycleReport("lcr_inflight_ok")?.status).toBe("succeeded");
    expect(hub3.orchestrator.getPendingLifecycleReport("lcr_inflight_ok")?.consumedAt).not.toBeNull();
  });
});
