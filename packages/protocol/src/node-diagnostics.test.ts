import { describe, expect, it } from "vitest";
import {
  NodeDoctorParamsSchema,
  NodeHeartbeatParamsSchema,
  NodeRecordSchema,
  NodeRegisterParamsSchema,
  RpcMethodSchemas,
} from "./index.js";

describe("Node diagnostics, memoryTotalMb & readOnlyRoots protocol schemas", () => {
  it("accepts memoryTotalMb & readOnlyRoots in register, heartbeat, and NodeRecord while staying backward-compatible", () => {
    const modernRegister = NodeRegisterParamsSchema.parse({
      nodeId: "node-48g",
      name: "Workstation 48G",
      platform: "darwin",
      arch: "arm64",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "seatbelt",
        cow: "apfs",
      },
      allowedRoots: ["/workspace"],
      readOnlyRoots: ["/workspace/protected-ref"],
      memoryTotalMb: 49152,
      challengeSignature: "sig_modern",
      agentVersion: "0.9.0",
    });
    expect(modernRegister.memoryTotalMb).toBe(49152);
    expect(modernRegister.readOnlyRoots).toEqual(["/workspace/protected-ref"]);

    // Older nodes omitting memoryTotalMb and readOnlyRoots still parse cleanly
    const legacyRegister = NodeRegisterParamsSchema.parse({
      nodeId: "node-legacy",
      name: "Legacy Node",
      platform: "linux",
      arch: "x64",
      capabilities: {},
      challengeSignature: "sig_legacy",
    });
    expect(legacyRegister.memoryTotalMb).toBeUndefined();
    expect(legacyRegister.readOnlyRoots).toEqual([]);

    const modernHb = NodeHeartbeatParamsSchema.parse({
      nodeId: "node-48g",
      timestamp: Date.now(),
      cpuLoadPct: 24.5,
      memoryUsedMb: 24576,
      memoryTotalMb: 49152,
    });
    expect(modernHb.memoryTotalMb).toBe(49152);

    const legacyHb = NodeHeartbeatParamsSchema.parse({
      nodeId: "node-legacy",
      timestamp: Date.now(),
      memoryUsedMb: 8192,
    });
    expect(legacyHb.memoryTotalMb).toBeUndefined();

    const record = NodeRecordSchema.parse({
      id: "node-48g",
      name: "Workstation 48G",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pub",
      status: "online",
      capabilities: {},
      allowedRoots: ["/workspace"],
      readOnlyRoots: ["/workspace/protected-ref"],
      lastHeartbeat: Date.now(),
      memoryUsedMb: 24576,
      memoryTotalMb: 49152,
    });
    expect(record.memoryTotalMb).toBe(49152);
    expect(record.readOnlyRoots).toEqual(["/workspace/protected-ref"]);

    const legacyRecord = NodeRecordSchema.parse({
      id: "node-legacy",
      name: "Legacy Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub",
      status: "online",
      capabilities: {},
      allowedRoots: [],
      lastHeartbeat: Date.now(),
      memoryUsedMb: 8192,
    });
    expect(legacyRecord.memoryTotalMb).toBeUndefined();
    expect(legacyRecord.readOnlyRoots).toBeUndefined();
  });

  it("registers node.doctor in RpcMethodSchemas", () => {
    expect(NodeDoctorParamsSchema.parse(undefined)).toEqual({});
    expect(RpcMethodSchemas["node.doctor"].parse({})).toEqual({});
  });
});
