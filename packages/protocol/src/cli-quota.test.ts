import { describe, expect, it } from "vitest";
import {
  CliUpdateResultSchema,
  FleetCliVersionsResponseSchema,
  NodeCliUpdateParamsSchema,
  NodeCliVersionsParamsSchema,
  NodeProviderQuotaParamsSchema,
  ProviderQuotaPolicySchema,
  ProviderQuotaResponseSchema,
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
});
