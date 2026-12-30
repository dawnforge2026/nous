import { describe, expect, it } from "vitest";
import {
  CliUpdateResultSchema,
  CustomQuotaProviderConfigSchema,
  CustomQuotaProviderViewSchema,
  FleetCliVersionsResponseSchema,
  HUB_QUOTA_NODE_ID,
  NodeCliUpdateParamsSchema,
  NodeCliVersionsParamsSchema,
  NodeProviderQuotaParamsSchema,
  NousV1QuotaPayloadSchema,
  ProviderQuotaPolicySchema,
  ProviderQuotaResponseSchema,
  QuotaDataSourceSchema,
  RpcMethodSchemas,
} from "./index.js";

describe("cli-quota protocol schemas", () => {
  it("registers node.cli_versions, node.cli_update, and node.provider_quota RPC methods", () => {
    expect(RpcMethodSchemas["node.cli_versions"]).toBe(NodeCliVersionsParamsSchema);
    expect(RpcMethodSchemas["node.cli_update"]).toBe(NodeCliUpdateParamsSchema);
    expect(RpcMethodSchemas["node.provider_quota"]).toBe(NodeProviderQuotaParamsSchema);

    expect(NodeCliVersionsParamsSchema.parse({})).toEqual({ force: false });
    expect(NodeCliUpdateParamsSchema.parse({ cli: "agy" })).toEqual({
      cli: "agy",
      forceIfBusy: false,
    });
    expect(NodeProviderQuotaParamsSchema.parse({})).toEqual({
      force: false,
      allowManualClaudeOAuth: false,
    });
  });

  it("defaults ProviderQuotaPolicySchema safely with claudeOAuthManualCheckEnabled=false", () => {
    const policy = ProviderQuotaPolicySchema.parse({});
    expect(policy.claudeOAuthManualCheckEnabled).toBe(false);
    expect(policy.backgroundRefreshMinIntervalMs).toBeGreaterThanOrEqual(15 * 60_000);
    expect(policy.freshnessTtlMs).toBeGreaterThanOrEqual(60_000);
  });

  it("parses FleetCliVersionsResponseSchema and CliUpdateResultSchema", () => {
    const fleet = FleetCliVersionsResponseSchema.parse({
      generatedAt: 1700000000000,
      totalOutdated: 1,
      nodes: [
        {
          nodeId: "node-1",
          nodeName: "mac-studio",
          platform: "darwin",
          arch: "arm64",
          status: "ok",
          checkedAt: 1700000000000,
          entries: [
            {
              id: "agy",
              displayName: "Antigravity CLI",
              category: "agent_cli",
              providerId: "agy-acp",
              installed: true,
              installedVersion: "1.5.20",
              latestVersion: "1.5.24",
              status: "outdated",
              installSource: "native",
              writable: true,
              updatePlan: {
                runnable: true,
                command: "agy update",
                execCommand: "/usr/local/bin/agy",
                execArgs: ["update"],
              },
              checkedAt: 1700000000000,
            },
          ],
          outdatedCount: 1,
        },
      ],
    });
    expect(fleet.totalOutdated).toBe(1);
    expect(fleet.nodes[0]?.entries[0]?.updatePlan?.runnable).toBe(true);

    const update = CliUpdateResultSchema.parse({
      ok: true,
      nodeId: "node-1",
      cli: "agy",
      previousVersion: "1.5.20",
      newVersion: "1.5.24",
      verified: true,
      updatedAt: 1700000001000,
    });
    expect(update.verified).toBe(true);
  });

  it("parses ProviderQuotaResponseSchema with windows, buckets, and unsupported node status", () => {
    const res = ProviderQuotaResponseSchema.parse({
      generatedAt: 1700000000000,
      policy: {},
      readings: [
        {
          nodeId: "node-1",
          provider: "antigravity",
          displayName: "Antigravity",
          status: "ok",
          source: "official_cli",
          buckets: [
            {
              id: "claude",
              name: "Claude / Sonnet",
              groupName: "Standard",
              window: "5h",
              remainingPercent: 82.5,
              usedPercent: 17.5,
              resetsAt: "2026-12-28T20:00:00Z",
              exhausted: false,
            },
          ],
          fetchedAt: 1700000000000,
        },
      ],
      nodeStatuses: [
        {
          nodeId: "node-old",
          status: "unsupported_by_node",
          error: "Unknown RPC method: node.provider_quota",
        },
      ],
    });
    expect(res.policy.claudeOAuthManualCheckEnabled).toBe(false);
    expect(res.readings[0]?.buckets[0]?.remainingPercent).toBe(82.5);
    expect(res.nodeStatuses[0]?.status).toBe("unsupported_by_node");
  });

  it("validates CustomQuotaProviderConfigSchema for http_json (nous_v1 & mapped) and command adapters", () => {
    expect(HUB_QUOTA_NODE_ID).toBe("hub");
    expect(QuotaDataSourceSchema.parse("custom_api")).toBe("custom_api");
    expect(QuotaDataSourceSchema.parse("custom_command")).toBe("custom_command");

    const httpNousV1 = CustomQuotaProviderConfigSchema.parse({
      id: "gateway-pool",
      displayName: "API Gateway Pool",
      kind: "http_json",
      url: "https://gateway.example.com/v1/quota",
      auth: { type: "bearer_file", tokenFilePath: "/etc/nous/gateway.token" },
      responseFormat: "nous_v1",
    });
    expect(httpNousV1.scope).toBe("hub");
    expect(httpNousV1.enabled).toBe(true);
    expect(httpNousV1.kind).toBe("http_json");
    if (httpNousV1.kind === "http_json") {
      expect(httpNousV1.method).toBe("GET");
    }
    expect(httpNousV1.timeoutMs).toBe(15_000);

    const httpMapped = CustomQuotaProviderConfigSchema.parse({
      id: "credit-pool",
      displayName: "Prepaid Credit Pool",
      scope: "node",
      nodeId: "node-1",
      kind: "http_json",
      url: "https://router.example.com/api/v1/credits",
      auth: {
        type: "header_file",
        headerName: "X-API-Key",
        tokenFilePath: "/home/dev/.secrets/router-key",
      },
      responseFormat: "mapped",
      fieldMap: {
        usedAmount: "data.total_usage",
        limitAmount: "data.total_credits",
        defaultCurrency: "USD",
      },
    });
    expect(httpMapped.scope).toBe("node");
    expect(httpMapped.nodeId).toBe("node-1");

    const cmdCfg = CustomQuotaProviderConfigSchema.parse({
      id: "local-quota-script",
      displayName: "Local Quota CLI",
      kind: "command",
      command: "/usr/local/bin/quota-check",
      args: ["--json"],
    });
    expect(cmdCfg.kind).toBe("command");
    if (cmdCfg.kind === "command") {
      expect(cmdCfg.args).toEqual(["--json"]);
    }

    // Rejects non-http(s) URLs
    expect(() =>
      CustomQuotaProviderConfigSchema.parse({
        id: "bad-proto",
        displayName: "Bad Proto",
        kind: "http_json",
        url: "file:///etc/passwd",
      }),
    ).toThrow();

    // Rejects reserved built-in provider IDs
    expect(() =>
      CustomQuotaProviderConfigSchema.parse({
        id: "claude",
        displayName: "Fake Claude",
        kind: "http_json",
        url: "https://example.com/quota",
      }),
    ).toThrow();

    // Rejects scope=node without nodeId
    expect(() =>
      CustomQuotaProviderConfigSchema.parse({
        id: "missing-node",
        displayName: "Missing Node",
        scope: "node",
        kind: "command",
        command: "quota-cli",
      }),
    ).toThrow();

    // Rejects responseFormat=mapped without fieldMap
    expect(() =>
      CustomQuotaProviderConfigSchema.parse({
        id: "missing-map",
        displayName: "Missing Map",
        kind: "http_json",
        url: "https://example.com/quota",
        responseFormat: "mapped",
      }),
    ).toThrow();

    // Rejects bearer_file without tokenFilePath and header_file without headerName
    expect(() =>
      CustomQuotaProviderConfigSchema.parse({
        id: "missing-token-file",
        displayName: "Missing Token File",
        kind: "http_json",
        url: "https://example.com/quota",
        auth: { type: "bearer_file" },
      }),
    ).toThrow();
    expect(() =>
      CustomQuotaProviderConfigSchema.parse({
        id: "missing-header-name",
        displayName: "Missing Header Name",
        kind: "http_json",
        url: "https://example.com/quota",
        auth: { type: "header_file", tokenFilePath: "/tmp/key" },
      }),
    ).toThrow();

    // Validates NousV1QuotaPayloadSchema and redacted CustomQuotaProviderViewSchema
    const payload = NousV1QuotaPayloadSchema.parse({
      planType: "Prepaid Pool",
      currency: "USD",
      windows: [
        {
          label: "Monthly Pool",
          remainingAmount: 483.78,
          limitAmount: 483.87,
          unit: "USD",
        },
      ],
      extraUsage: {
        available: true,
        balance: 50,
        limit: 100,
        currency: "USD",
      },
    });
    expect(payload.windows[0]?.remainingAmount).toBe(483.78);

    const view = CustomQuotaProviderViewSchema.parse({
      id: "gateway-pool",
      displayName: "API Gateway Pool",
      enabled: true,
      scope: "hub",
      kind: "http_json",
      url: "https://gateway.example.com/v1/quota",
      method: "GET",
      headers: { Authorization: "[REDACTED]", "X-Tenant": "team-a" },
      redactedHeaderNames: ["Authorization"],
      auth: {
        type: "bearer_file",
        hasTokenFile: true,
        tokenFilePathMasked: ".../gateway.token",
      },
      timeoutMs: 15_000,
      responseFormat: "nous_v1",
    });
    expect(view.kind).toBe("http_json");
    if (view.kind === "http_json") {
      expect(view.auth?.hasTokenFile).toBe(true);
      expect(view.headers?.Authorization).toBe("[REDACTED]");
    }
  });

  it("validates SWR metadata (refreshing/stale) and non-sensitive accountFingerprint/sharedNodeIds", () => {
    const valid = ProviderQuotaResponseSchema.parse({
      generatedAt: 1_700_000_000_000,
      policy: {},
      refreshing: true,
      stale: true,
      nodeStatuses: [
        { nodeId: "node-1", nodeName: "Mac A", status: "ok" },
        { nodeId: "node-2", nodeName: "Mac B", status: "ok" },
      ],
      readings: [
        {
          nodeId: "node-1",
          provider: "codex",
          displayName: "Codex",
          status: "ok",
          source: "official_rpc",
          fetchedAt: 1_700_000_000_000,
          stale: true,
          accountFingerprint: "a1b2c3d4e5f60718",
          sharedNodeIds: ["node-2"],
        },
      ],
    });
    expect(valid.refreshing).toBe(true);
    expect(valid.stale).toBe(true);
    expect(valid.readings[0]?.accountFingerprint).toBe("a1b2c3d4e5f60718");
    expect(valid.readings[0]?.sharedNodeIds).toEqual(["node-2"]);

    // Rejects raw API keys / emails / non-hex strings as accountFingerprint
    for (const badFp of [
      "sk-proj-secret-token-value",
      "user@example.com",
      "Bearer secret",
      "shorthex",
    ]) {
      expect(() =>
        ProviderQuotaResponseSchema.parse({
          generatedAt: 1_700_000_000_000,
          policy: {},
          readings: [
            {
              nodeId: "node-1",
              provider: "codex",
              displayName: "Codex",
              status: "ok",
              source: "official_rpc",
              fetchedAt: 1_700_000_000_000,
              accountFingerprint: badFp,
            },
          ],
        }),
      ).toThrow();
    }
  });
});
