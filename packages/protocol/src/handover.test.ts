import { describe, expect, it } from "vitest";
import {
  NodeEnterDrainHandoverParamsSchema,
  NodeEnterDrainHandoverResultSchema,
  NodeHandoverStatusSchema,
  NodeRegisterParamsSchema,
  RpcMethodSchemas,
  WebBundleRefreshResponseSchema,
  WebBundleUpdatedPayloadSchema,
  WebBundleUpdatedWsEventSchema,
} from "./index.js";

describe("Dual-Generation NodeAgent Handover & Web-Bundle Refresh protocol schemas", () => {
  it("defaults handoverTakeover=false and handoverRole=primary on NodeRegisterParamsSchema for backward compatibility", () => {
    const legacyPayload = {
      nodeId: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      capabilities: {
        acpProviders: [],
        herdrCore: false,
        agentBrowser: false,
        chromiumAvailable: false,
        osSandbox: "none",
        cow: "none",
      },
      challengeSignature: "sig_abc",
    };

    const parsed = NodeRegisterParamsSchema.parse(legacyPayload);
    expect(parsed.handoverTakeover).toBe(false);
    expect(parsed.handoverRole).toBe("primary");

    const takeover = NodeRegisterParamsSchema.parse({
      ...legacyPayload,
      handoverTakeover: true,
    });
    expect(takeover.handoverTakeover).toBe(true);
    expect(takeover.handoverRole).toBe("primary");

    const draining = NodeRegisterParamsSchema.parse({
      ...legacyPayload,
      handoverRole: "draining",
    });
    expect(draining.handoverTakeover).toBe(false);
    expect(draining.handoverRole).toBe("draining");
  });

  it("validates drain handover params, result, status, and registers RPC method", () => {
    expect(RpcMethodSchemas["node.enter_drain_handover"]).toBe(NodeEnterDrainHandoverParamsSchema);

    expect(NodeEnterDrainHandoverParamsSchema.parse({})).toEqual({});
    expect(
      NodeEnterDrainHandoverParamsSchema.parse({ reason: "upgrade", drainTimeoutMs: 60_000 }),
    ).toEqual({ reason: "upgrade", drainTimeoutMs: 60_000 });

    const res = NodeEnterDrainHandoverResultSchema.parse({
      ok: true,
      draining: true,
      activeRunCount: 2,
      activeRunIds: ["run_1", "run_2"],
    });
    expect(res.activeRunCount).toBe(2);

    const status = NodeHandoverStatusSchema.parse({
      nodeId: "node-1",
      primaryConnected: true,
      drainingConnections: 1,
      drainingActiveRunCount: 1,
      primaryActiveRunCount: 2,
    });
    expect(status.drainingConnections).toBe(1);
  });

  it("validates web_bundle_updated UI WS notification and refresh response schemas", () => {
    const now = Date.now();
    const payload = WebBundleUpdatedPayloadSchema.parse({
      bundleId: "a".repeat(64),
      updatedAt: now,
    });
    expect(payload.bundleId).toBe("a".repeat(64));

    const wsEvent = WebBundleUpdatedWsEventSchema.parse({
      kind: "web_bundle_updated",
      payload: { bundleId: null, updatedAt: now },
      createdAt: now,
    });
    expect(wsEvent.kind).toBe("web_bundle_updated");
    expect(wsEvent.payload.bundleId).toBeNull();

    const refreshRes = WebBundleRefreshResponseSchema.parse({
      ok: true,
      available: true,
      bundleId: "b".repeat(64),
      updatedAt: now,
    });
    expect(refreshRes.ok).toBe(true);
  });
});
