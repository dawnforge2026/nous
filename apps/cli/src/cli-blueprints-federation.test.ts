import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";

describe("@nous/cli Workstream Blueprints & Federation Observability Commands", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function runCliJson(args: string[]): Promise<unknown> {
    const chunks: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      chunks.push(String(msg ?? ""));
    });
    try {
      const cli = buildCli();
      cli.exitOverride();
      await cli.parseAsync(["node", "nous", ...args]);
    } finally {
      logSpy.mockRestore();
    }
    return JSON.parse(chunks.join("\n"));
  }

  it("executes `nous workstreams blueprints`, `nous workstreams create --blueprint`, and `nous federation overview/delegations`", async () => {
    const dir = makeTempDir("nous-cli-bp-fed");
    const token = "cli-bp-fed-token-123456";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationPeers: [
        {
          id: "upstream-oss",
          label: "Upstream OSS Hub",
          targetProfile: "oss",
          hubUrl: "http://127.0.0.1:9787",
          allowedBots: ["maintainer"],
          allowedCallerBots: [],
          dlp: { enabled: true },
        },
      ],
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    // 1. nous workstreams blueprints --json
    const bpOut = (await runCliJson([
      "--hub",
      started.baseUrl,
      "--token",
      token,
      "--json",
      "workstreams",
      "blueprints",
    ])) as { blueprints: Array<{ id: string }> };
    expect(bpOut.blueprints.map((b) => b.id)).toEqual([
      "feature-delivery",
      "bug-investigation",
      "rfc-architecture",
      "release-train",
    ]);

    // 2. nous workstreams create --title ... --blueprint feature-delivery --json
    const createdOut = (await runCliJson([
      "--hub",
      started.baseUrl,
      "--token",
      token,
      "--json",
      "workstreams",
      "create",
      "--title",
      "CLI Blueprint Feature",
      "--blueprint",
      "feature-delivery",
    ])) as { workstream: { id: string; title: string }; seededDocs: string[] };
    expect(createdOut.workstream.title).toBe("CLI Blueprint Feature");
    expect(createdOut.seededDocs).toEqual(["prd.md", "design.md", "verification.md"]);

    // 3. nous federation overview --json
    const fedOut = (await runCliJson([
      "--hub",
      started.baseUrl,
      "--token",
      token,
      "--json",
      "federation",
      "overview",
    ])) as {
      peers: Array<{ id: string; dlpEnabled: boolean }>;
      summary: { totalCount: number };
      delegations: unknown[];
    };
    expect(fedOut.peers).toHaveLength(1);
    expect(fedOut.peers[0]).toMatchObject({ id: "upstream-oss", dlpEnabled: true });
    expect(fedOut.summary.totalCount).toBe(0);
    expect(fedOut.delegations).toEqual([]);
  });
});
