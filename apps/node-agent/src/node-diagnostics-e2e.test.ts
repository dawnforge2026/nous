import { mkdirSync, rmSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

describe("NodeAgent E2E: real memoryTotalMb, readOnlyRoots & remote node.doctor RPC", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("emits real os.totalmem()-derived memoryTotalMb and readOnlyRoots into Hub /api/v1/nodes and runs remote doctor", async () => {
    const dir = join(
      tmpdir(),
      `nous-node-diag-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const workspaceDir = join(dir, "workspace");
    const roDir = join(workspaceDir, "protected");
    mkdirSync(roDir, { recursive: true });

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "e2e-diag-token",
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-real-diag",
      name: "Real Diag Node",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [workspaceDir],
      readOnlyRoots: [roDir],
      heartbeatIntervalMs: 60_000,
      herdrStatusWatcherOptions: { enabled: false },
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    const expectedTotalMb = Math.round(totalmem() / (1024 * 1024));
    const headers = { authorization: "Bearer e2e-diag-token" };

    // Poll briefly for initial heartbeat to settle
    let foundNode: {
      id: string;
      memoryUsedMb: number | null;
      memoryTotalMb: number | null;
      readOnlyRoots: string[];
    } | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${hubInfo.baseUrl}/api/v1/nodes`, { headers });
      const data = (await res.json()) as {
        nodes: Array<{
          id: string;
          memoryUsedMb: number | null;
          memoryTotalMb: number | null;
          readOnlyRoots: string[];
        }>;
      };
      const candidate = data.nodes.find((n) => n.id === "node-real-diag") ?? null;
      if (candidate && candidate.memoryUsedMb !== null && candidate.memoryTotalMb !== null) {
        foundNode = candidate;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(foundNode).not.toBeNull();
    expect(foundNode?.memoryTotalMb).toBe(expectedTotalMb);
    expect(foundNode?.readOnlyRoots).toEqual([roDir]);

    // Invoke remote POST /api/v1/nodes/:nodeId/doctor against live NodeAgent
    const docRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-real-diag/doctor`, {
      method: "POST",
      headers,
    });
    expect(docRes.status).toBe(200);
    const docData = (await docRes.json()) as {
      ok: boolean;
      report: {
        platform: string;
        nodeVersion: string;
        checks: Array<{ name: string; status: string }>;
      };
    };
    expect(docData.ok).toBe(true);
    expect(docData.report.nodeVersion).toBe(process.version);
    const nodeCheck = docData.report.checks.find((c) => c.name === "node");
    expect(nodeCheck?.status).toBe("ok");
  });
});
