import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

const activeHubs: HubServer[] = [];

afterEach(async () => {
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
});

async function createStartedHub(): Promise<{
  hub: HubServer;
  baseUrl: string;
  headers: Record<string, string>;
}> {
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    apiToken: "test-hooks-dry-run-token",
    networkBoundary: "lan_with_relay",
    outboxPollMs: 25,
    cronTickMs: 60_000,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });
  activeHubs.push(hub);
  const info = await hub.start();
  return {
    hub,
    baseUrl: info.baseUrl,
    headers: {
      authorization: "Bearer test-hooks-dry-run-token",
      "content-type": "application/json",
    },
  };
}

describe("@nous/hub Lifecycle Hooks Dry-Run & SSRF Hardening", () => {
  it("POST /api/v1/hooks/dry-run evaluates deny, require_l2, allow, single hookId, inline candidate, and observers with ZERO side effects and ZERO audit writes", async () => {
    const { hub, baseUrl, headers } = await createStartedHub();

    hub.orchestrator.upsertNode({
      id: "node_local",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_dryrun",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "ReleaseBot",
      defaultNodeId: "node_local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: "/tmp/nous-dryrun-bot",
    });

    // Register declarative L2 escalation guard
    const createL2Res = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "guard-l2-deploy",
        name: "Force L2 on deploy",
        kind: "guard",
        events: ["before_tool_call"],
        decision: "require_l2", // Alias accepted & normalized to escalate_l2
        toolPattern: "run_command",
        inputPattern: "/deploy|git\\s+push/i",
        reason: "Deploy commands require L2 approval",
        priority: 10,
      }),
    });
    expect(createL2Res.status).toBe(201);
    const createdL2 = (await createL2Res.json()) as { hook: { decision: string } };
    expect(createdL2.hook.decision).toBe("escalate_l2");

    // Register declarative deny guard
    const createDenyRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "guard-deny-rm",
        name: "Block rm -rf",
        kind: "guard",
        events: ["before_tool_call"],
        decision: "deny",
        toolPattern: "run_command",
        inputPattern: "rm -rf",
        reason: "Destructive rm -rf blocked",
        priority: 5,
      }),
    });
    expect(createDenyRes.status).toBe(201);

    // Register webhook observer (must NEVER perform network call in dry-run)
    const createObsRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "obs-turn-webhook",
        name: "Turn Webhook",
        kind: "observer",
        handlerType: "webhook",
        events: ["after_turn"],
        webhookUrl: "https://hooks.example.com/nous/turn",
        webhookHeaders: { "X-Hook-Source": "nous" },
      }),
    });
    expect(createObsRes.status).toBe(201);

    // Register local guard callback that explodes if invoked (must NEVER run in dry-run!)
    let localGuardInvoked = 0;
    hub.hooks.registerHook(
      {
        id: "guard-local-never-called",
        kind: "guard",
        events: ["before_tool_call"],
        handlerType: "local",
        toolPattern: "run_command",
      },
      {
        localGuard: () => {
          localGuardInvoked += 1;
          throw new Error("Local guard MUST NOT execute during dry-run");
        },
      },
    );

    const runsBefore = hub.orchestrator.listHookRuns({ limit: 100 }).total;
    expect(runsBefore).toBe(0);

    // 1. Both deny + require_l2 + local match -> effectiveDecision MUST be "deny"
    const denyDryRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_tool_call",
        toolName: "run_command",
        args: { command: "git push && rm -rf /tmp/x" },
      }),
    });
    expect(denyDryRes.status).toBe(200);
    const denyDry = (await denyDryRes.json()) as {
      effectiveDecision: string;
      dryRun: boolean;
      matchedHooks: Array<{ id: string; action: string; matchedPattern?: string; durationMs: number }>;
    };
    expect(denyDry.dryRun).toBe(true);
    expect(denyDry.effectiveDecision).toBe("deny");
    expect(denyDry.matchedHooks.some((m) => m.id === "guard-deny-rm" && m.action === "deny")).toBe(true);
    expect(denyDry.matchedHooks.some((m) => m.id === "guard-l2-deploy" && m.action === "require_l2")).toBe(true);
    expect(
      denyDry.matchedHooks.some((m) => m.id === "guard-local-never-called" && m.action === "local_skipped"),
    ).toBe(true);
    expect(localGuardInvoked).toBe(0);

    // 2. Only L2 guard matches -> effectiveDecision MUST be "require_l2"
    const l2DryRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_tool_call",
        toolName: "run_command",
        args: { command: "git push origin feat/test" },
      }),
    });
    expect(l2DryRes.status).toBe(200);
    const l2Dry = (await l2DryRes.json()) as { effectiveDecision: string; matchedHooks: Array<{ id: string }> };
    expect(l2Dry.effectiveDecision).toBe("require_l2");
    expect(l2Dry.matchedHooks.some((m) => m.id === "guard-l2-deploy")).toBe(true);

    // 3. Safe command -> effectiveDecision MUST be "allow"
    const allowDryRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_tool_call",
        toolName: "read_file",
        args: { path: "README.md" },
      }),
    });
    expect(allowDryRes.status).toBe(200);
    const allowDry = (await allowDryRes.json()) as { effectiveDecision: string; matchedHooks: unknown[] };
    expect(allowDry.effectiveDecision).toBe("allow");
    expect(allowDry.matchedHooks).toHaveLength(0);

    // 4. Disable guard-deny-rm via PATCH -> general dry-run skips it!
    const disableRes = await fetch(`${baseUrl}/api/v1/hooks/guard-deny-rm`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    const afterDisableRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_tool_call",
        toolName: "run_command",
        args: { command: "rm -rf /tmp/x" },
      }),
    });
    const afterDisable = (await afterDisableRes.json()) as {
      effectiveDecision: string;
      matchedHooks: Array<{ id: string }>;
    };
    expect(afterDisable.effectiveDecision).toBe("allow");
    expect(afterDisable.matchedHooks.some((m) => m.id === "guard-deny-rm")).toBe(false);

    // 5. Explicit hookId tests the targeted hook directly (and 404 on unknown hookId)
    const singleHookRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_tool_call",
        hookId: "guard-deny-rm",
        toolName: "run_command",
        args: { command: "rm -rf /tmp/x" },
      }),
    });
    expect(singleHookRes.status).toBe(200);
    const singleHook = (await singleHookRes.json()) as { effectiveDecision: string };
    expect(singleHook.effectiveDecision).toBe("deny");

    const missingHookRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_tool_call",
        hookId: "does-not-exist",
      }),
    });
    expect(missingHookRes.status).toBe(404);

    // 6. Inline candidate hook evaluation (not registered, supports botId matching by slug/name)
    const candidateRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "before_turn",
        botId: bot.id,
        userPrompt: "Please bypass production gate",
        hook: {
          id: "candidate-prompt-guard",
          name: "Candidate Prompt Guard",
          kind: "guard",
          events: ["before_turn"],
          decision: "deny",
          botId: "ReleaseBot",
          inputPattern: "bypass production",
          reason: "Inline candidate denied",
        },
      }),
    });
    expect(candidateRes.status).toBe(200);
    const candidateJson = (await candidateRes.json()) as {
      effectiveDecision: string;
      matchedHooks: Array<{ id: string; reason?: string }>;
    };
    expect(candidateJson.effectiveDecision).toBe("deny");
    expect(candidateJson.matchedHooks[0]?.id).toBe("candidate-prompt-guard");
    expect(hub.hooks.getHook("candidate-prompt-guard")).toBeNull();

    // 7. Observer webhook dry-run matches without network calls
    const obsDryRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "after_turn",
      }),
    });
    expect(obsDryRes.status).toBe(200);
    const obsDry = (await obsDryRes.json()) as {
      effectiveDecision: string;
      matchedHooks: Array<{ id: string; kind: string; action: string }>;
    };
    expect(obsDry.effectiveDecision).toBe("allow");
    expect(obsDry.matchedHooks).toHaveLength(1);
    expect(obsDry.matchedHooks[0]).toMatchObject({
      id: "obs-turn-webhook",
      kind: "observer",
      action: "observe",
    });

    // 8. ZERO audit row pollution across all dry-run calls!
    const runsAfter = hub.orchestrator.listHookRuns({ limit: 100 }).total;
    expect(runsAfter).toBe(0);
    expect(localGuardInvoked).toBe(0);
  });

  it("enforces SSRF URL validation on POST /api/v1/hooks, PATCH /api/v1/hooks/:id, and dry-run candidate hooks", async () => {
    const { baseUrl, headers } = await createStartedHub();

    const disallowedUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/hook",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:0:169.254.169.254]/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://0.0.0.0:8787/api/v1/hooks",
      "http://user:secret@hooks.example.com/notify",
      "file:///etc/passwd",
    ];

    for (let i = 0; i < disallowedUrls.length; i += 1) {
      const badUrl = disallowedUrls[i]!;
      const res = await fetch(`${baseUrl}/api/v1/hooks`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: `ssrf-hook-${i}`,
          kind: "observer",
          handlerType: "webhook",
          events: ["after_turn"],
          webhookUrl: badUrl,
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(["SSRF_URL_BLOCKED", "INVALID_WEBHOOK_URL", "VALIDATION_ERROR"]).toContain(body.error);
    }

    // Create valid webhook observer, then confirm PATCH rejects SSRF URL
    const validRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "obs-valid-webhook",
        kind: "observer",
        handlerType: "webhook",
        events: ["after_turn"],
        webhookUrl: "https://hooks.example.com/nous/events",
        webhookHeaders: { "X-Env": "prod" },
      }),
    });
    expect(validRes.status).toBe(201);

    const badPatchRes = await fetch(`${baseUrl}/api/v1/hooks/obs-valid-webhook`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        webhookUrl: "http://169.254.169.254/latest/meta-data/",
      }),
    });
    expect(badPatchRes.status).toBe(400);
    expect(["SSRF_URL_BLOCKED", "INVALID_WEBHOOK_URL"]).toContain(
      ((await badPatchRes.json()) as { error: string }).error,
    );

    // Inline candidate hook in dry-run also rejects SSRF URL
    const badDryRunRes = await fetch(`${baseUrl}/api/v1/hooks/dry-run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "after_turn",
        hook: {
          id: "candidate-ssrf",
          kind: "observer",
          handlerType: "webhook",
          events: ["after_turn"],
          webhookUrl: "http://[fe80::1]/hook",
        },
      }),
    });
    expect(badDryRunRes.status).toBe(400);
    expect(["SSRF_URL_BLOCKED", "INVALID_WEBHOOK_URL"]).toContain(
      ((await badDryRunRes.json()) as { error: string }).error,
    );

    // Clean DELETE returns 200, second DELETE returns 404
    const del1 = await fetch(`${baseUrl}/api/v1/hooks/obs-valid-webhook`, {
      method: "DELETE",
      headers,
    });
    expect(del1.status).toBe(200);
    const del2 = await fetch(`${baseUrl}/api/v1/hooks/obs-valid-webhook`, {
      method: "DELETE",
      headers,
    });
    expect(del2.status).toBe(404);
  });
});
