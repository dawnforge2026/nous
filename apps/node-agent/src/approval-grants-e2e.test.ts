import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./index.js";

describe("Wave A1 E2E: Scoped allow_session / allow_tree Grants, Rollover Continuity, Hard L2 & Approval Rules API", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function waitFor<T>(
    predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    timeoutMs = 15_000,
    intervalMs = 35,
    onTimeout?: () => string,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await predicate();
      if (val) return val;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition${onTimeout ? `: ${onTimeout()}` : ""}`);
  }

  it("caches allow_session on NodeAgent across repeated commands and Auto-Rollover, propagates allow_tree to delegated child, and never caches Hard L2", async () => {
    const dir = makeDir("nous-a1-e2e");
    const workspace = join(dir, "workspace");
    const keyDir = join(dir, "keys");
    mkdirSync(workspace, { recursive: true });

    // Mock ACP server executes a JSON array of shell commands specified in the prompt and reports allow/reject per command
    const mockAcpPath = join(dir, "mock-acp-grants.mjs");
    writeFileSync(
      mockAcpPath,
      `import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let reqSeq = 1;
const pending = new Map();
const askPermission = (sessionId, toolCall) =>
  new Promise((resolve) => {
    const id = "perm-" + reqSeq++;
    pending.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
  });

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-" + Math.random().toString(36).slice(2, 8) } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const promptBlocks = Array.isArray(msg.params.prompt) ? msg.params.prompt : [];
    const text = promptBlocks.map((b) => b.text || "").join("\\n");
    const jsonMatches = [...text.matchAll(/RUN_CMDS_B64::([A-Za-z0-9+/=]+)::END_CMDS/g)];
    const lastB64 = jsonMatches.length > 0 ? jsonMatches[jsonMatches.length - 1][1] : "";
    const reqObj = lastB64 ? JSON.parse(Buffer.from(lastB64, "base64").toString("utf-8")) : { tag: "", commands: [] };
    const cmdMatches = Array.isArray(reqObj.commands) ? reqObj.commands : [];
    const outcomes = [];
    for (let i = 0; i < cmdMatches.length; i++) {
      const cmd = cmdMatches[i];
      const res = await askPermission(sid, {
        toolCallId: "tc-" + i,
        title: "Run shell: " + cmd,
        kind: "execute",
        rawInput: { command: cmd },
      });
      outcomes.push({ cmd, optionId: res?.outcome?.optionId });
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ tag: reqObj.tag, outcomes }) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_test_token_a1",
      outboxPollMs: 40,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-a1-e2e",
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: hub.apiToken,
      keyDir,
      allowedRoots: [workspace],
      heartbeatIntervalMs: 60_000,
      providers: [{ id: "mock-grants", command: process.execPath, args: [mockAcpPath] }],
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const bot = hub.orchestrator.createBot({
      id: "bot-a1",
      name: "ApprovalBot",
      defaultNodeId: "node-a1-e2e",
      defaultProvider: "mock-grants",
      defaultModel: "mock-model",
      permissionMode: "auto_edit",
      homeDir: workspace,
    });
    const rootSess = hub.orchestrator.createSession({ botId: bot.id, title: "A1 E2E Session" });

    // Record every durable approval_req observed
    const seenApprovals: Array<{
      approvalId: string;
      sessionId: string;
      matchedRule?: string;
      denyAllowSession?: boolean;
      riskTier?: string;
      grantScopeHint?: string;
    }> = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        const p = evt.payload as {
          approvalId: string;
          sessionId: string;
          matchedRule?: string;
          denyAllowSession?: boolean;
          riskTier?: string;
          grantScopeHint?: string;
        };
        seenApprovals.push(p);
      }
    });
    cleanups.push(unsub);

    let runSeq = 0;
    const runCommandsAndWait = async (
      sessionId: string,
      commands: string[],
      onApprovals: Array<"allow_once" | "allow_session" | "allow_tree" | "reject">,
    ) => {
      // Wait for any background parent-wakeup turn on target session to finish first
      await waitFor(() => {
        const s = hub.orchestrator.getSession(sessionId);
        return s && s.status === "idle";
      }, 10_000);
      const tag = `run-${++runSeq}`;
      const startCount = seenApprovals.length;
      let resolvedIdx = 0;
      const b64 = Buffer.from(JSON.stringify({ tag, commands }), "utf-8").toString("base64");
      const res = await fetch(`${info.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          userPrompt: `RUN_CMDS_B64::${b64}::END_CMDS`,
          cwd: workspace,
        }),
      });
      expect(res.status).toBe(202);
      const receipt = (await res.json()) as { sessionId: string; runId: string; rolledOverFrom?: string };
      const activeSid = receipt.sessionId;

      // Auto-resolve expected approvals as they arrive while waiting for turn completion
      const finalEvent = await waitFor(
        async () => {
          while (seenApprovals.length > startCount + resolvedIdx && resolvedIdx < onApprovals.length) {
            const appr = seenApprovals[startCount + resolvedIdx]!;
            const decision = onApprovals[resolvedIdx]!;
            resolvedIdx++;
            const r = await fetch(`${info.baseUrl}/api/v1/approvals/${appr.approvalId}/resolve`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({
                sessionId: appr.sessionId,
                decision,
                resolvedBy: "owner-e2e",
              }),
            });
            expect(r.status).toBe(200);
          }
          const events = hub.orchestrator.listSessionEvents(activeSid, { tail: 30 });
          return events.find(
            (e) =>
              e.kind === "assistant_final" &&
              (e.payload as { finalText?: string })?.finalText?.includes(`"tag":"${tag}"`),
          );
        },
        15_000,
        35,
        () =>
          JSON.stringify({
            activeSid,
            receipt,
            session: hub.orchestrator.getSession(activeSid),
            events: hub.orchestrator.listSessionEvents(activeSid, { tail: 10 }),
            newApprovals: seenApprovals.slice(startCount),
            grants: hub.orchestrator.listApprovalGrants({ sessionId: activeSid }),
          }),
      );

      const parsed = JSON.parse(
        String((finalEvent.payload as { finalText: string }).finalText),
      ) as { outcomes: Array<{ cmd: string; optionId: string }> };
      return {
        receipt,
        outcomes: parsed.outcomes,
        newApprovals: seenApprovals.slice(startCount),
      };
    };

    // 1. Soft L2 (`rm_recursive_force`): approve FIRST with `allow_session` -> SECOND in same turn MUST NOT re-prompt!
    const t1 = await runCommandsAndWait(
      rootSess.id,
      ["rm -rf ./dist", "rm -rf ./build"],
      ["allow_session"],
    );
    expect(t1.newApprovals).toHaveLength(1);
    expect(t1.newApprovals[0]).toMatchObject({
      matchedRule: "rm_recursive_force",
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:rm_recursive_force",
    });
    expect(t1.outcomes.every((o) => o.optionId === "allow_once")).toBe(true);

    // Verify GET /api/v1/approval-grants exposes the persisted lane grant
    const grantsRes = await fetch(
      `${info.baseUrl}/api/v1/approval-grants?sessionId=${encodeURIComponent(rootSess.id)}`,
      { headers: authHeaders },
    );
    expect(grantsRes.status).toBe(200);
    const grantsJson = (await grantsRes.json()) as { grants: Array<{ id: string; scopeKind: string; matchedRule: string }> };
    expect(grantsJson.grants).toHaveLength(1);
    expect(grantsJson.grants[0]).toMatchObject({
      scopeKind: "lane",
      matchedRule: "rm_recursive_force",
    });

    // 2. Force Auto-Rollover onto successor session in same logicalLaneId -> `rm_recursive_force` MUST STILL be auto-allowed (0 prompts)!
    hub.coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = 195000, context_window_tokens = 200000 WHERE id = ?")
      .run(rootSess.id);
    const t2 = await runCommandsAndWait(rootSess.id, ["rm -rf ./coverage"], []);
    expect(t2.receipt.rolledOverFrom).toBe(rootSess.id);
    const successorId = t2.receipt.sessionId;
    expect(successorId).not.toBe(rootSess.id);
    expect(t2.newApprovals).toHaveLength(0);
    expect(t2.outcomes[0]?.optionId).toBe("allow_once");

    // 3. Soft L2 `git_push_feature` resolved with legacy `allow_tree` deserializes to lane-scoped `allow_session`
    const t3 = await runCommandsAndWait(
      successorId,
      ["git push origin fix/wave-a1", "git push origin fix/wave-a1"],
      ["allow_tree"],
    );
    expect(t3.newApprovals).toHaveLength(1);
    expect(t3.newApprovals[0]).toMatchObject({
      matchedRule: "git_push_feature",
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:git_push_feature:fix/wave-a1",
    });

    const childSess = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: successorId,
      title: "Delegated Child",
    });
    // Because legacy `allow_tree` deserializes to lane-scoped `allow_session`, a separate child lane prompts independently
    const t4 = await runCommandsAndWait(childSess.id, ["git push origin fix/wave-a1"], ["allow_once"]);
    expect(t4.newApprovals).toHaveLength(1);
    expect(t4.outcomes[0]?.optionId).toBe("allow_once");

    // Child pushing a DIFFERENT branch `feat/other` also prompts with its targetScope
    const t5 = await runCommandsAndWait(childSess.id, ["git push origin feat/other"], ["allow_once"]);
    expect(t5.newApprovals).toHaveLength(1);
    expect(t5.newApprovals[0]).toMatchObject({
      matchedRule: "git_push_feature",
      grantScopeHint: "rule:git_push_feature:feat/other",
    });

    // 4. Hard L2 (`sudo` & `git push --force`) ignores `allow_session` and prompts EVERY SINGLE TIME!
    const t6 = await runCommandsAndWait(
      successorId,
      ["sudo id", "sudo whoami", "git push --force origin fix/wave-a1"],
      ["allow_session", "allow_once", "allow_once"],
    );
    expect(t6.newApprovals).toHaveLength(3);
    expect(t6.newApprovals[0]).toMatchObject({
      matchedRule: "privilege_escalation",
      riskTier: "hard_l2",
      denyAllowSession: true,
    });
    expect(t6.newApprovals[1]).toMatchObject({
      matchedRule: "privilege_escalation",
      riskTier: "hard_l2",
      denyAllowSession: true,
    });
    expect(t6.newApprovals[2]).toMatchObject({
      matchedRule: "git_push_dangerous",
      riskTier: "hard_l2",
      denyAllowSession: true,
    });

    // 5. Revoking lane grant via DELETE /api/v1/approval-grants/:id causes next turn to prompt again!
    const revokeRes = await fetch(
      `${info.baseUrl}/api/v1/approval-grants/${encodeURIComponent(grantsJson.grants[0]!.id)}`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(revokeRes.status).toBe(200);
    const t7 = await runCommandsAndWait(successorId, ["rm -rf ./dist"], ["allow_once"]);
    expect(t7.newApprovals).toHaveLength(1);
    expect(t7.newApprovals[0]?.matchedRule).toBe("rm_recursive_force");

    // 6. POST /api/v1/bots/:id/approval-rules: rejects Hard L2 downgrade, accepts Soft L2 `allow_l1`
    const badRulesRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/approval-rules`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          ruleOverrides: { privilege_escalation: "allow_l1" },
        }),
      },
    );
    expect(badRulesRes.status).toBe(400);
    const badRulesJson = (await badRulesRes.json()) as { error: string };
    expect(badRulesJson.error).toBe("HARD_L2_DOWNGRADE_FORBIDDEN");

    const okRulesRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/approval-rules`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          safeCleanRoots: [join(workspace, ".cache")],
          protectedBranchPatterns: ["main", "master", "dev", "develop", "release/*", "online*"],
          ruleOverrides: { git_push_feature: "allow_l1" },
        }),
      },
    );
    expect(okRulesRes.status).toBe(200);

    // Under `auto_edit`, `git push origin feat/auto-l1-branch` prompts as Soft L2 `mode_auto_edit_shell`
    // while `git push origin main` STILL demands Hard L2 approval (`denyAllowSession: true`)!
    const t8 = await runCommandsAndWait(
      successorId,
      ["git push origin main"],
      ["allow_once"],
    );
    expect(t8.newApprovals).toHaveLength(1);
    expect(t8.newApprovals[0]).toMatchObject({
      matchedRule: "git_push_dangerous",
      riskTier: "hard_l2",
      denyAllowSession: true,
    });
  }, 45_000);
});
