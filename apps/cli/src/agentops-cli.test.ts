import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("@nous/cli Wave 2C: AgentOps Anomalies & Trajectory Distillation commands", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startMockHub() {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        let body: unknown = undefined;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url?.startsWith("/api/v1/observatory/anomalies/scan")) {
          res.end(
            JSON.stringify({
              scannedSessions: 4,
              detectedCount: 1,
              created: [{ id: "anom_1", kind: "TOOL_ERROR_LOOP" }],
              updated: [],
              autoResolved: [],
              anomalies: [{ id: "anom_1", kind: "TOOL_ERROR_LOOP", status: "open" }],
              summary: { total: 1, open: 1, byStatus: { open: 1 }, bySeverity: { warning: 1 }, byKind: {} },
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/observatory/anomalies/anom_1/status")) {
          res.end(JSON.stringify({ ok: true, anomaly: { id: "anom_1", status: "acknowledged" } }));
          return;
        }
        if (req.url?.startsWith("/api/v1/observatory/anomalies")) {
          res.end(
            JSON.stringify({
              generatedAt: Date.now(),
              anomalies: [{ id: "anom_1", kind: "TOOL_ERROR_LOOP", severity: "warning", status: "open" }],
              summary: { total: 1, open: 1, byStatus: { open: 1 }, bySeverity: { warning: 1 }, byKind: {} },
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/sessions/sess_42/distill-trajectory")) {
          res.end(
            JSON.stringify({
              sessionId: "sess_42",
              anomalyId: "anom_1",
              arcsDetected: 1,
              createdDrafts: [{ id: "draft_traj_1", sourceKind: "trajectory_distill", anomalyId: "anom_1" }],
              skipped: [],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    );
    return { hubUrl: `http://127.0.0.1:${port}`, requests };
  }

  it("routes observatory anomalies, anomaly-status, and knowledge distill-trajectory subcommands cleanly", async () => {
    const { hubUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    // 1. nous observatory anomalies --status open --severity warning --bot dev --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "observatory",
      "anomalies",
      "--status",
      "open",
      "--severity",
      "warning",
      "--bot",
      "dev",
    ]);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe(
      "/api/v1/observatory/anomalies?status=open&severity=warning&botId=dev",
    );

    // 2. nous observatory anomalies --scan --bot dev --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "observatory",
      "anomalies",
      "--scan",
      "--bot",
      "dev",
    ]);
    expect(requests[1]?.method).toBe("POST");
    expect(requests[1]?.url).toBe("/api/v1/observatory/anomalies/scan");
    expect(requests[1]?.body).toEqual({ botId: "dev" });

    // 3. nous observatory anomaly-status anom_1 --status acknowledged --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "observatory",
      "anomaly-status",
      "anom_1",
      "--status",
      "acknowledged",
    ]);
    expect(requests[2]?.method).toBe("POST");
    expect(requests[2]?.url).toBe("/api/v1/observatory/anomalies/anom_1/status");
    expect(requests[2]?.body).toEqual({ status: "acknowledged" });

    // 4. nous knowledge distill-trajectory sess_42 --anomaly-id anom_1 --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "knowledge",
      "distill-trajectory",
      "sess_42",
      "--anomaly-id",
      "anom_1",
    ]);
    expect(requests[3]?.method).toBe("POST");
    expect(requests[3]?.url).toBe("/api/v1/sessions/sess_42/distill-trajectory");
    expect(requests[3]?.body).toEqual({ anomalyId: "anom_1" });

    expect(logs.length).toBe(4);
    expect(JSON.parse(logs[3]!).createdDrafts[0].sourceKind).toBe("trajectory_distill");
  });
});
