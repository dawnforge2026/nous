import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  filterHookAuditRuns,
  formatEffectiveDecisionBadge,
  guardActionToProtocolDecision,
  HOOK_STARTER_PRESETS,
  LifecycleHooksStudio,
  parseWebhookHeadersInput,
  protocolDecisionToGuardAction,
  validateWebhookUrlClient,
} from "./components/LifecycleHooksStudio.js";
import {
  createHubHook,
  deleteHubHook,
  dryRunHubHooks,
  updateHubHook,
  type HubHookRecord,
  type HubHookRunRecord,
} from "./lib/api.js";

const SAMPLE_HOOKS: HubHookRecord[] = [
  {
    id: "guard-block-rm",
    name: "高危工具拦截 Guard",
    kind: "guard",
    events: ["before_tool_call"],
    handlerType: "declarative",
    decision: "deny",
    toolPattern: "run_command",
    inputPattern: "rm -rf",
    reason: "Blocked destructive command",
    timeoutMs: 2000,
    failPolicy: "fail_closed",
    enabled: true,
    priority: 0,
  },
  {
    id: "obs-turn-done",
    name: "Turn 完成 Webhook 通知 Observer",
    kind: "observer",
    events: ["after_turn"],
    handlerType: "webhook",
    webhookUrl: "https://hooks.example.com/nous/turn",
    webhookHeaders: { "X-Nous-Source": "lifecycle" },
    timeoutMs: 2000,
    failPolicy: "fail_open",
    enabled: false,
    priority: 10,
  },
];

const SAMPLE_RUNS: HubHookRunRecord[] = [
  {
    id: "hrun_deny",
    hookId: "guard-block-rm",
    hookKind: "guard",
    eventName: "before_tool_call",
    sessionId: "sess_1",
    botId: "bot_dev",
    toolName: "run_command",
    outcome: "deny",
    reason: "Blocked destructive command",
    durationMs: 2,
    createdAt: 1_700_000_001_000,
  },
  {
    id: "hrun_l2",
    hookId: "guard-l2-push",
    hookKind: "guard",
    eventName: "before_tool_call",
    sessionId: "sess_1",
    botId: "bot_dev",
    toolName: "run_command",
    outcome: "escalate_l2",
    reason: "Force L2 approval",
    durationMs: 3,
    createdAt: 1_700_000_002_000,
  },
  {
    id: "hrun_err",
    hookId: "obs-turn-done",
    hookKind: "observer",
    eventName: "after_turn",
    sessionId: "sess_2",
    botId: "bot_dev",
    toolName: null,
    outcome: "timeout",
    reason: "Timed out after 2000ms",
    durationMs: 2001,
    createdAt: 1_700_000_003_000,
  },
  {
    id: "hrun_ok",
    hookId: "obs-turn-done",
    hookKind: "observer",
    eventName: "after_turn",
    sessionId: "sess_2",
    botId: "bot_dev",
    toolName: null,
    outcome: "observed",
    reason: null,
    durationMs: 14,
    createdAt: 1_700_000_004_000,
  },
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("@nous/web LifecycleHooksStudio", () => {
  it("renders studio controls, active Guard/Observer hooks, Dry-Run panel, and filterable audit explorer", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(LifecycleHooksStudio, {
          hubUrl: "http://127.0.0.1:8787",
          hooks: SAMPLE_HOOKS,
          runs: SAMPLE_RUNS,
          loading: false,
          onRefresh: () => {},
          onHooksMutated: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="hub-hooks-panel"');
    expect(html).toContain('data-testid="lifecycle-hooks-studio"');
    expect(html).toContain('data-testid="hook-create-btn"');
    expect(html).toContain('data-testid="hook-dry-run-panel"');
    expect(html).toContain('data-testid="dry-run-submit-btn"');
    expect(html).toContain('data-testid="hook-audit-explorer"');
    expect(html).toContain('data-testid="hook-item-guard-block-rm"');
    expect(html).toContain('data-testid="hook-item-obs-turn-done"');
    expect(html).toContain('data-testid="hook-toggle-guard-block-rm"');
    expect(html).toContain('data-testid="hook-delete-guard-block-rm"');
    expect(html).toContain("高危工具拦截 Guard");
    expect(html).toContain("Turn 完成 Webhook 通知 Observer");
    expect(html).toContain("运行模拟评估");
    expect(html).toContain("全部 (4)");
    expect(html).toContain("拦截/拒绝 (2)");
    expect(html).toContain("报错 (1)");
    expect(html).toContain("放行 (1)");
  });

  it("ships all three required starter presets and maps require_l2 <-> escalate_l2 cleanly", () => {
    expect(HOOK_STARTER_PRESETS.map((p) => p.label)).toEqual([
      "高危工具拦截 Guard",
      "特定命令强制 L2 审批",
      "Turn 完成 Webhook 通知 Observer",
    ]);
    expect(guardActionToProtocolDecision("require_l2")).toBe("escalate_l2");
    expect(guardActionToProtocolDecision("deny")).toBe("deny");
    expect(protocolDecisionToGuardAction("escalate_l2")).toBe("require_l2");
    expect(formatEffectiveDecisionBadge("deny").label).toContain("拦截");
    expect(formatEffectiveDecisionBadge("require_l2").label).toContain("升级 L2");
    expect(formatEffectiveDecisionBadge("allow").label).toContain("允许");
  });

  it("validates webhook URLs (SSRF guard) and parses optional custom headers", () => {
    expect(validateWebhookUrlClient("https://hooks.example.com/nous/events")).toBeNull();
    expect(validateWebhookUrlClient("http://169.254.169.254/latest/meta-data/")).not.toBeNull();
    expect(validateWebhookUrlClient("http://[fe80::1]/hook")).not.toBeNull();
    expect(validateWebhookUrlClient("http://127.0.0.1:8787/api")).not.toBeNull();
    expect(validateWebhookUrlClient("http://localhost:8787/api")).not.toBeNull();
    expect(validateWebhookUrlClient("http://metadata.google.internal/v1")).not.toBeNull();
    expect(validateWebhookUrlClient("http://user:pass@hooks.example.com/a")).not.toBeNull();
    expect(validateWebhookUrlClient("ftp://hooks.example.com/a")).not.toBeNull();

    expect(parseWebhookHeadersInput("X-Hook-Source: nous\nX-Env: staging")).toEqual({
      headers: { "X-Hook-Source": "nous", "X-Env": "staging" },
    });
    expect(parseWebhookHeadersInput('{"X-Trace":"123"}')).toEqual({
      headers: { "X-Trace": "123" },
    });
    expect(parseWebhookHeadersInput("Host: evil.example.com").error).toBeDefined();
    expect(parseWebhookHeadersInput("Bad Header: val").error).toBeDefined();
  });

  it("filters audit runs accurately by category pill and hook ID/name/reason search", () => {
    const hooksById = new Map(SAMPLE_HOOKS.map((h) => [h.id, h]));

    expect(filterHookAuditRuns(SAMPLE_RUNS, hooksById, "all", "")).toHaveLength(4);
    expect(filterHookAuditRuns(SAMPLE_RUNS, hooksById, "blocked", "").map((r) => r.id)).toEqual([
      "hrun_deny",
      "hrun_l2",
    ]);
    expect(filterHookAuditRuns(SAMPLE_RUNS, hooksById, "error", "").map((r) => r.id)).toEqual([
      "hrun_err",
    ]);
    expect(filterHookAuditRuns(SAMPLE_RUNS, hooksById, "allow", "").map((r) => r.id)).toEqual([
      "hrun_ok",
    ]);
    // Search matches hook display name (via hooksById) and hookId
    expect(
      filterHookAuditRuns(SAMPLE_RUNS, hooksById, "all", "高危工具拦截").map((r) => r.id),
    ).toEqual(["hrun_deny"]);
    expect(
      filterHookAuditRuns(SAMPLE_RUNS, hooksById, "all", "guard-l2-push").map((r) => r.id),
    ).toEqual(["hrun_l2"]);
  });

  it("calls Hub REST APIs for create, toggle/update, dry-run, and delete hooks", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/api/v1/hooks") && method === "POST") {
        return new Response(JSON.stringify({ hook: SAMPLE_HOOKS[0] }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/v1/hooks/dry-run") && method === "POST") {
        return new Response(
          JSON.stringify({
            event: "before_tool_call",
            effectiveDecision: "deny",
            dryRun: true,
            matchedHooks: [
              {
                id: "guard-block-rm",
                name: "高危工具拦截 Guard",
                kind: "guard",
                action: "deny",
                matchedPattern: "tool:run_command & input:rm -rf",
                reason: "Blocked destructive command",
                durationMs: 0.4,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/hooks/guard-block-rm") && method === "PATCH") {
        return new Response(JSON.stringify({ hook: { ...SAMPLE_HOOKS[0], enabled: false } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v1/hooks/guard-block-rm") && method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, id: "guard-block-rm" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const created = await createHubHook("http://127.0.0.1:8787", {
      id: "guard-block-rm",
      name: "高危工具拦截 Guard",
      kind: "guard",
      handlerType: "declarative",
      events: ["before_tool_call"],
      decision: "deny",
      toolPattern: "run_command",
      inputPattern: "rm -rf",
      reason: "Blocked destructive command",
    });
    expect(created.hook.id).toBe("guard-block-rm");

    const dry = await dryRunHubHooks("http://127.0.0.1:8787", {
      event: "before_tool_call",
      toolName: "run_command",
      args: { command: "rm -rf /tmp/demo" },
    });
    expect(dry.effectiveDecision).toBe("deny");
    expect(dry.matchedHooks).toHaveLength(1);

    const toggled = await updateHubHook("http://127.0.0.1:8787", "guard-block-rm", {
      enabled: false,
    });
    expect(toggled.hook.enabled).toBe(false);

    const deleted = await deleteHubHook("http://127.0.0.1:8787", "guard-block-rm");
    expect(deleted.ok).toBe(true);

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/v1/hooks",
      "POST /api/v1/hooks/dry-run",
      "PATCH /api/v1/hooks/guard-block-rm",
      "DELETE /api/v1/hooks/guard-block-rm",
    ]);
  });

  it("uses Radix ConfirmDialog (never window.confirm/alert/prompt)", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const studioSrc = readFileSync(
      join(srcRoot, "components", "LifecycleHooksStudio.tsx"),
      "utf8",
    );
    expect(studioSrc).toContain("useConfirm()");
    expect(studioSrc).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\b/);
  });
});
