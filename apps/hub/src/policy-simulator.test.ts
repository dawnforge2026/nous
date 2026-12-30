import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function createTestHub() {
  const dir = join(
    tmpdir(),
    `nous-hub-policy-sim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "hub.sqlite"),
    artifactDir: join(dir, "artifacts"),
    knowledgeDir: join(dir, "knowledge"),
    apiToken: "test-policy-sim-token",
    outboxPollMs: 30,
    cronTickMs: 60_000,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });
  const info = await hub.start();
  cleanups.push(() => hub.stop());

  hub.orchestrator.upsertNode({
    id: "node-sim",
    name: "Sim Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_sim",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
    allowedRoots: [dir],
  });

  return {
    hub,
    dir,
    baseUrl: info.baseUrl,
    headers: {
      authorization: "Bearer test-policy-sim-token",
      "content-type": "application/json",
    },
  };
}

describe("@nous/hub POST /api/v1/bots/:id/policy/simulate", () => {
  it("evaluates L0/L1/L2, INVARIANTS.md guards, Lifecycle Hooks, approvalRules, and active approval grants with zero side effects", async () => {
    const { hub, dir, baseUrl, headers } = await createTestHub();

    const l0Bot = hub.orchestrator.createBot({
      name: "ReadOnlyBot",
      slug: "readonly-bot",
      defaultNodeId: "node-sim",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L0",
      homeDir: dir,
    });

    const devBot = hub.orchestrator.createBot({
      name: "DevBot",
      slug: "dev-bot",
      defaultNodeId: "node-sim",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      acpPermissionPolicy: "auto_l1",
      homeDir: dir,
    });

    const bypassBot = hub.orchestrator.createBot({
      name: "BypassBot",
      slug: "bypass-bot",
      defaultNodeId: "node-sim",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      acpPermissionPolicy: "bypass",
      homeDir: dir,
    });

    // Write global INVARIANTS.md with declarative `deny` path guard and `escalate_l2` cmd guard
    await hub.knowledge.writeKnowledgeFile(
      "global/INVARIANTS.md",
      [
        "# INVARIANTS",
        "",
        "- [no-env-write] (verified_at: 2026-12-28) Never modify .env files [guard:deny:path=.env]",
        "- [kube-apply-l2] (verified_at: 2026-12-28) Production apply needs L2 [guard:escalate_l2:cmd=kubectl apply]",
        "",
      ].join("\n"),
      {
        confirmGlobal: true,
        commitMessage: "test: add invariant guards",
      },
    );

    // Register a declarative guard hook on `before_tool_call`
    const hookRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "guard-deny-prod-drop",
        name: "Deny prod wipe",
        kind: "guard",
        events: ["before_tool_call"],
        decision: "deny",
        toolPattern: "run_command",
        inputPattern: "wipe-prod-db",
        reason: "Production wipe is forbidden by guard hook",
      }),
    });
    expect(hookRes.status).toBe(201);

    // 1. L0 bot: blocks write/exec, allows read_file
    const l0WriteRes = await fetch(`${baseUrl}/api/v1/bots/${l0Bot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "write_file", filePath: "src/app.ts" }),
    });
    expect(l0WriteRes.status).toBe(200);
    const l0Write = (await l0WriteRes.json()) as {
      verdict: string;
      effectiveLevel: string;
      winningLayer: string;
    };
    expect(l0Write.verdict).toBe("deny");
    expect(l0Write.effectiveLevel).toBe("L0");
    expect(l0Write.winningLayer).toBe("permission_policy");

    const l0ReadRes = await fetch(`${baseUrl}/api/v1/bots/${l0Bot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "read_file", filePath: "README.md" }),
    });
    expect(l0ReadRes.status).toBe(200);
    expect(((await l0ReadRes.json()) as { verdict: string }).verdict).toBe("allow");

    // 2. INVARIANTS.md guard overrides even `bypass` ACP policy
    const invDenyRes = await fetch(`${baseUrl}/api/v1/bots/${bypassBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "write_file", filePath: ".env" }),
    });
    expect(invDenyRes.status).toBe(200);
    const invDeny = (await invDenyRes.json()) as {
      verdict: string;
      winningLayer: string;
      matchedRules: Array<{ ruleId: string; layer: string }>;
    };
    expect(invDeny.verdict).toBe("deny");
    expect(invDeny.winningLayer).toBe("invariant_guard");
    expect(invDeny.matchedRules.some((r) => r.ruleId === "invariant_guard:no-env-write")).toBe(true);

    const invEscRes = await fetch(`${baseUrl}/api/v1/bots/${bypassBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "run_command", command: "kubectl apply -f deploy.yaml" }),
    });
    expect(invEscRes.status).toBe(200);
    const invEsc = (await invEscRes.json()) as {
      verdict: string;
      effectiveLevel: string;
      winningLayer: string;
    };
    expect(invEsc.verdict).toBe("ask_l2");
    expect(invEsc.effectiveLevel).toBe("L2");
    expect(invEsc.winningLayer).toBe("invariant_guard");

    // 3. Lifecycle hook dry-run denies without writing any audit records
    const hookDenyRes = await fetch(`${baseUrl}/api/v1/bots/${devBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "run_command", command: "wipe-prod-db --yes" }),
    });
    expect(hookDenyRes.status).toBe(200);
    const hookDeny = (await hookDenyRes.json()) as {
      verdict: string;
      winningLayer: string;
    };
    expect(hookDeny.verdict).toBe("deny");
    expect(hookDeny.winningLayer).toBe("lifecycle_hook");

    // 4. High-risk command: Hard L2 vs Soft L2 + active approval grant bypass
    const hardL2Res = await fetch(`${baseUrl}/api/v1/bots/${devBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "run_command", command: "git push origin main" }),
    });
    expect(hardL2Res.status).toBe(200);
    const hardL2 = (await hardL2Res.json()) as {
      verdict: string;
      effectiveLevel: string;
      winningLayer: string;
      matchedRules: Array<{ ruleId: string; riskTier?: string }>;
    };
    expect(hardL2.verdict).toBe("ask_l2");
    expect(hardL2.effectiveLevel).toBe("L2");
    expect(hardL2.matchedRules.some((r) => r.ruleId === "git_push_dangerous" && r.riskTier === "hard_l2")).toBe(true);

    // Create a session and test Soft L2 `rm -rf ./dist` before & after granting lane approval
    const sess = hub.orchestrator.createSession({
      botId: devBot.id,
      title: "Grant Sim Session",
    });

    const beforeGrantRes = await fetch(`${baseUrl}/api/v1/bots/${devBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: "rm -rf ./dist",
        sessionId: sess.id,
      }),
    });
    expect(beforeGrantRes.status).toBe(200);
    const beforeGrant = (await beforeGrantRes.json()) as { verdict: string; winningLayer: string };
    expect(beforeGrant.verdict).toBe("ask_l2");
    expect(beforeGrant.winningLayer).toBe("approval_rules");

    const grant = hub.orchestrator.grantApproval({
      scopeKind: "lane",
      scopeId: sess.logicalLaneId || sess.id,
      botId: devBot.id,
      matchedRule: "rm_recursive_force",
      targetScope: "*",
      grantedBy: "owner",
    });

    const afterGrantRes = await fetch(`${baseUrl}/api/v1/bots/${devBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: "rm -rf ./dist",
        sessionId: sess.id,
      }),
    });
    expect(afterGrantRes.status).toBe(200);
    const afterGrant = (await afterGrantRes.json()) as {
      verdict: string;
      winningLayer: string;
      matchedGrant?: { id: string; matchedRule: string };
    };
    expect(afterGrant.verdict).toBe("allow");
    expect(afterGrant.winningLayer).toBe("approval_grant");
    expect(afterGrant.matchedGrant?.id).toBe(grant.id);

    // 5. Verify ZERO side effects: zero hook audit rows, zero approval requests created
    const hookRunsRes = await fetch(`${baseUrl}/api/v1/hooks/runs`, { headers });
    const hookRunsJson = (await hookRunsRes.json()) as { runs: unknown[] };
    expect(hookRunsJson.runs).toHaveLength(0);

    const approvalsRes = await fetch(`${baseUrl}/api/v1/approvals`, { headers });
    const approvalsJson = (await approvalsRes.json()) as { approvals: unknown[] };
    expect(approvalsJson.approvals).toHaveLength(0);

    // 6. Verify 404 on unknown bot & unknown sessionId
    const missingBotRes = await fetch(`${baseUrl}/api/v1/bots/nonexistent/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "run_command" }),
    });
    expect(missingBotRes.status).toBe(404);

    const missingSessRes = await fetch(`${baseUrl}/api/v1/bots/${devBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName: "run_command", sessionId: "sess_missing" }),
    });
    expect(missingSessRes.status).toBe(404);
  });

  it("enforces node.readOnlyRoots (even under bypass) and merges Node-level approvalRules with Bot-level approvalRules", async () => {
    const { hub, dir, baseUrl, headers } = await createTestHub();
    const roDir = join(dir, "immutable-repo");
    const safeBuildDir = join(dir, "safe-build");
    mkdirSync(roDir, { recursive: true });
    mkdirSync(safeBuildDir, { recursive: true });

    // Register a live WS node carrying both `readOnlyRoots` and Node-level `approvalRules`
    const keyPair = generateEd25519KeyPair();
    const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws/node";
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Node WS handshake timeout")), 5000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, "node-ro-rules", keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-node-ro-rules",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-ro-rules",
                name: "RO & Rules Node",
                platform: "linux",
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: [dir],
                readOnlyRoots: [roDir],
                approvalRules: {
                  safeCleanRoots: [safeBuildDir],
                  protectedBranchPatterns: ["main", "release/*"],
                  ruleOverrides: {
                    git_push_feature: "allow_l1",
                    "hub_tool:nous_worktree_remove": "allow_l1",
                  },
                },
                activeRuns: [],
                activeBrowserLeases: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-node-ro-rules" && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const bypassBot = hub.orchestrator.createBot({
      name: "RoBypassBot",
      slug: "ro-bypass-bot",
      defaultNodeId: "node-ro-rules",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      acpPermissionPolicy: "bypass",
      homeDir: dir,
    });

    const autoBot = hub.orchestrator.createBot({
      name: "NodeRulesBot",
      slug: "node-rules-bot",
      defaultNodeId: "node-ro-rules",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      acpPermissionPolicy: "auto_l1",
      homeDir: dir,
      approvalRules: {
        safeCleanRoots: [],
        protectedBranchPatterns: ["main", "prod/*"],
        ruleOverrides: {},
      },
    });

    // 1. Write tool targeting `readOnlyRoots` is HARD-DENIED even under `bypass`
    const roWriteRes = await fetch(`${baseUrl}/api/v1/bots/${bypassBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "write_file",
        filePath: join(roDir, "README.md"),
      }),
    });
    expect(roWriteRes.status).toBe(200);
    const roWrite = (await roWriteRes.json()) as {
      verdict: string;
      winningLayer: string;
      matchedRules: Array<{ layer: string; ruleId: string }>;
    };
    expect(roWrite.verdict).toBe("deny");
    expect(roWrite.winningLayer).toBe("read_only_root");
    expect(roWrite.matchedRules.some((r) => r.ruleId === "read_only_root")).toBe(true);

    // 2. Mutating shell command targeting `readOnlyRoots` is HARD-DENIED even under `bypass`
    const roCmdRes = await fetch(`${baseUrl}/api/v1/bots/${bypassBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: `rm -rf ${join(roDir, "dist")}`,
      }),
    });
    expect(roCmdRes.status).toBe(200);
    const roCmd = (await roCmdRes.json()) as { verdict: string; winningLayer: string };
    expect(roCmd.verdict).toBe("deny");
    expect(roCmd.winningLayer).toBe("read_only_root");

    // 3. Read-only file tool & read-only shell command inside `readOnlyRoots` remain ALLOWED
    const roReadRes = await fetch(`${baseUrl}/api/v1/bots/${bypassBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "read_file",
        filePath: join(roDir, "README.md"),
      }),
    });
    expect(roReadRes.status).toBe(200);
    expect(((await roReadRes.json()) as { verdict: string }).verdict).toBe("allow");

    const roCatRes = await fetch(`${baseUrl}/api/v1/bots/${bypassBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: `cat ${join(roDir, "README.md")}`,
      }),
    });
    expect(roCatRes.status).toBe(200);
    expect(((await roCatRes.json()) as { verdict: string }).verdict).toBe("allow");

    // 4. Node-level `safeCleanRoots` is merged with Bot-level `approvalRules` -> `rm -rf <safeBuildDir>/out` allowed!
    const safeCleanRes = await fetch(`${baseUrl}/api/v1/bots/${autoBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: `rm -rf ${join(safeBuildDir, "out")}`,
      }),
    });
    expect(safeCleanRes.status).toBe(200);
    expect(((await safeCleanRes.json()) as { verdict: string }).verdict).toBe("allow");

    // 5. Node-level `ruleOverrides` (`git_push_feature: "allow_l1"`) is respected in simulation
    const nodeOverrideRes = await fetch(`${baseUrl}/api/v1/bots/${autoBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: "git push origin feat/demo",
      }),
    });
    expect(nodeOverrideRes.status).toBe(200);
    const nodeOverride = (await nodeOverrideRes.json()) as {
      verdict: string;
      winningLayer: string;
    };
    expect(nodeOverride.verdict).toBe("allow");
    expect(nodeOverride.winningLayer).toBe("approval_rules");

    // 6. Node-level `protectedBranchPatterns` (`release/*`) still triggers Hard L2 `git_push_dangerous`
    const nodeProtectedRes = await fetch(`${baseUrl}/api/v1/bots/${autoBot.id}/policy/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toolName: "run_command",
        command: "git push origin release/v2",
      }),
    });
    expect(nodeProtectedRes.status).toBe(200);
    const nodeProtected = (await nodeProtectedRes.json()) as {
      verdict: string;
      effectiveLevel: string;
      matchedRules: Array<{ ruleId: string; riskTier?: string }>;
    };
    expect(nodeProtected.verdict).toBe("ask_l2");
    expect(nodeProtected.effectiveLevel).toBe("L2");
    expect(
      nodeProtected.matchedRules.some(
        (r) => r.ruleId === "git_push_dangerous" && r.riskTier === "hard_l2",
      ),
    ).toBe(true);
  });
});
