import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  BotMcpServersCard,
  buildMcpServerFromDraft,
  buildNextMcpServersList,
  formatMcpTargetSummary,
  MASKED_SECRET_PLACEHOLDER,
  validateMcpEditorDraft,
  type McpEditorDraft,
} from "./components/BotMcpServersCard.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  buildCronSavePayload,
  CRON_STUDIO_PRESETS,
  CronStudioPanel,
  formatCronPreviewTimestamp,
  getCronRunStateMeta,
} from "./components/CronStudioPanel.js";
import type { BotSummary, CronJobRecord, CronRunHistoryItem } from "./lib/api.js";

const SAMPLE_BOT: BotSummary = {
  id: "bot_demo",
  name: "Dev Bot",
  slug: "dev-bot",
  defaultNodeId: "node_local",
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5-codex",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  homeDir: "/workspace",
  mcpServers: [
    {
      type: "http",
      name: "docs-mcp",
      url: "https://mcp.example.com/docs",
      headers: [
        { name: "Authorization", value: MASKED_SECRET_PLACEHOLDER },
        { name: "X-Client", value: "nous" },
      ],
      maskedHeaderKeys: ["Authorization"],
    },
    {
      type: "stdio",
      name: "fs-mcp",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
      env: [{ name: "API_KEY", value: MASKED_SECRET_PLACEHOLDER }],
      maskedEnvKeys: ["API_KEY"],
    },
  ],
};

const SAMPLE_CRON: CronJobRecord = {
  id: "cron_morning",
  name: "工作日晨会简报",
  scheduleMode: "recurring",
  cronExpr: "30 9 * * 1-5",
  timezone: "Asia/Shanghai",
  kind: "turn",
  botId: "bot_demo",
  prompt: "汇总过去 24 小时关键进度与阻塞项",
  enabled: true,
  lastRunAt: Date.parse("2026-12-25T01:30:00.000Z"),
  createdAt: Date.parse("2026-12-20T01:00:00.000Z"),
};

const SAMPLE_RUNS: CronRunHistoryItem[] = [
  {
    jobId: "job_ok",
    runId: "run_ok",
    sessionId: "sess_ok",
    state: "succeeded",
    createdAt: Date.parse("2026-12-25T01:30:00.000Z"),
    startedAt: Date.parse("2026-12-25T01:30:00.000Z"),
    finishedAt: Date.parse("2026-12-25T01:30:12.000Z"),
    durationMs: 12_000,
    errorText: null,
  },
  {
    jobId: "job_fail",
    runId: "run_fail",
    sessionId: "sess_fail",
    state: "failed",
    createdAt: Date.parse("2026-12-24T01:30:00.000Z"),
    startedAt: Date.parse("2026-12-24T01:30:00.000Z"),
    finishedAt: Date.parse("2026-12-24T01:30:04.000Z"),
    durationMs: 4_000,
    errorText: "Provider 503 service unavailable",
  },
];

describe("@nous/web External MCP Server Manager & Visual Cron Studio", () => {
  it("BotMcpServersCard renders attached HTTP/Stdio servers, masked secret counts, probe badges, and actions", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(BotMcpServersCard, {
          hubUrl: "http://127.0.0.1:8787",
          bot: SAMPLE_BOT,
          onRefresh: () => {},
          initialProbeResults: {
            "docs-mcp": {
              ok: true,
              type: "http",
              name: "docs-mcp",
              latencyMs: 18,
              statusCode: 200,
              message: "Connected (HTTP 200)",
            },
          },
        }),
      ),
    );

    expect(html).toContain('data-testid="bot-mcp-servers-card"');
    expect(html).toContain("外部 MCP 工具服务");
    expect(html).toContain('data-testid="bot-mcp-add-btn"');
    expect(html).toContain("docs-mcp");
    expect(html).toContain("HTTP");
    expect(html).toContain("Headers: 2 (1 脱敏)");
    expect(html).toContain("OK · 18ms · 200");
    expect(html).toContain("fs-mcp");
    expect(html).toContain("Stdio");
    expect(html).toContain("Env: 1 (1 脱敏)");
    expect(html).toContain('data-testid="bot-mcp-probe-btn-docs-mcp"');
    expect(html).toContain('data-testid="bot-mcp-edit-btn-docs-mcp"');
    expect(html).toContain('data-testid="bot-mcp-remove-btn-docs-mcp"');
  });

  it("validates MCP drafts (blocks reserved nous-hub, SSRF metadata, duplicates, unsafe stdio) and builds add/edit lists", () => {
    const baseDraft: McpEditorDraft = {
      type: "http",
      name: "linear-mcp",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok" }],
      command: "",
      argsText: "",
      env: [],
    };
    expect(validateMcpEditorDraft(baseDraft, SAMPLE_BOT.mcpServers!, null)).toBeNull();

    // Reserved names blocked (legacy + session-scoped namespace)
    for (const reservedName of ["nous-hub", "NOUS-HUB", "nous_hub", "nous-hub_deadbeef", "nous-hub-1234"]) {
      expect(
        validateMcpEditorDraft({ ...baseDraft, name: reservedName }, SAMPLE_BOT.mcpServers!, null),
      ).toContain("nous-hub");
    }
    expect(
      validateMcpEditorDraft({ ...baseDraft, name: "my-nous-hub" }, SAMPLE_BOT.mcpServers!, null),
    ).toBeNull();

    // Duplicate name blocked on add, allowed when editing same server
    expect(
      validateMcpEditorDraft({ ...baseDraft, name: "docs-mcp" }, SAMPLE_BOT.mcpServers!, null),
    ).toContain("已存在同名");
    expect(
      validateMcpEditorDraft({ ...baseDraft, name: "docs-mcp" }, SAMPLE_BOT.mcpServers!, "docs-mcp"),
    ).toBeNull();

    // SSRF metadata blocked
    expect(
      validateMcpEditorDraft(
        { ...baseDraft, url: "http://169.254.169.254/latest/meta-data/" },
        SAMPLE_BOT.mcpServers!,
        null,
      ),
    ).toContain("169.254.169.254");
    expect(
      validateMcpEditorDraft(
        { ...baseDraft, type: "sse", url: "http://metadata.google.internal/" },
        SAMPLE_BOT.mcpServers!,
        null,
      ),
    ).toContain("metadata.google.internal");

    // Unsafe stdio command blocked
    expect(
      validateMcpEditorDraft(
        { ...baseDraft, type: "stdio", command: "npx;rm", argsText: "-y pkg" },
        SAMPLE_BOT.mcpServers!,
        null,
      ),
    ).toContain("禁止包含空格或 Shell 元字符");

    // Add & edit list mutations
    const added = buildMcpServerFromDraft(baseDraft);
    expect(formatMcpTargetSummary(added)).toBe("https://mcp.linear.app/mcp");
    const afterAdd = buildNextMcpServersList(SAMPLE_BOT.mcpServers!, added, null);
    expect(afterAdd.map((s) => s.name)).toEqual(["docs-mcp", "fs-mcp", "linear-mcp"]);

    const edited = buildMcpServerFromDraft({
      type: "sse",
      name: "docs-mcp-v2",
      url: "https://mcp.example.com/sse",
      headers: [],
      command: "",
      argsText: "",
      env: [],
    });
    const afterEdit = buildNextMcpServersList(SAMPLE_BOT.mcpServers!, edited, "docs-mcp");
    expect(afterEdit.map((s) => s.name)).toEqual(["fs-mcp", "docs-mcp-v2"]);
  });

  it("CronStudioPanel renders create/edit triggers, sparkline, expandable run history cards, jump-to-session, and retry on failed runs", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(CronStudioPanel, {
          hubUrl: "http://127.0.0.1:8787",
          cronJobs: [SAMPLE_CRON],
          bots: [SAMPLE_BOT],
          sessions: [],
          onOpenSession: () => {},
          onRefresh: () => {},
          initialExpandedRunIds: [SAMPLE_CRON.id],
          initialRunsByCronId: { [SAMPLE_CRON.id]: SAMPLE_RUNS },
        }),
      ),
    );

    expect(html).toContain('data-testid="cron-create-button"');
    expect(html).toContain('data-testid="observatory-cron-row"');
    expect(html).toContain(`data-testid="cron-edit-button-${SAMPLE_CRON.id}"`);
    expect(html).toContain(`data-testid="cron-history-toggle-${SAMPLE_CRON.id}"`);
    expect(html).toContain('data-testid="cron-run-history"');
    expect(html).toContain("succeeded");
    expect(html).toContain("failed");
    expect(html).toContain("Provider 503 service unavailable");
    expect(html).toContain('data-testid="cron-run-open-session-btn"');
    expect(html).toContain('data-testid="cron-run-retry-btn"');
    expect(html).toContain("打开会话");
    expect(html).toContain("重试");
  });

  it("exposes all 6 visual Cron presets, save payload builder, timezone preview formatter, and retryable run states", () => {
    expect(CRON_STUDIO_PRESETS.map((p) => p.label)).toEqual([
      "工作日 09:30",
      "每日 09:00",
      "每周五 18:00",
      "每小时整点",
      "每 15 分钟",
      "自定义 Cron",
    ]);

    const createPayload = buildCronSavePayload(
      {
        name: "每日巡检",
        botId: "bot_demo",
        cronExpr: "0 9 * * *",
        timezone: "Asia/Shanghai",
        prompt: "检查服务健康",
        enabled: true,
      },
      false,
    );
    expect(createPayload).toEqual({
      name: "每日巡检",
      botId: "bot_demo",
      cronExpr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      prompt: "检查服务健康",
      enabled: true,
      mode: "recurring",
      kind: "turn",
    });

    const editPayload = buildCronSavePayload(
      {
        name: "每日巡检 v2",
        botId: "bot_demo",
        cronExpr: "*/15 * * * *",
        timezone: "UTC",
        prompt: "每 15 分钟巡检",
        enabled: false,
      },
      true,
    );
    expect(editPayload).not.toHaveProperty("mode");
    expect(editPayload.enabled).toBe(false);

    expect(getCronRunStateMeta("succeeded").retryable).toBe(false);
    expect(getCronRunStateMeta("failed").retryable).toBe(true);
    expect(getCronRunStateMeta("cancelled").retryable).toBe(true);
    expect(getCronRunStateMeta("running").retryable).toBe(false);

    const formatted = formatCronPreviewTimestamp(
      Date.parse("2026-12-25T01:30:00.000Z"),
      "Asia/Shanghai",
    );
    expect(formatted).toContain("09:30");
  });
});
