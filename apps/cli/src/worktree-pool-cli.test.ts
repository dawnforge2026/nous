import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli Pre-Warmed Worktree Pool commands & Rule 6 docs sync", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  async function startMockHub() {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf-8");
      const body = rawBody ? JSON.parse(rawBody) : undefined;
      const url = req.url ?? "/";
      requests.push({ method: req.method ?? "GET", url, body });

      res.setHeader("content-type", "application/json");
      if (url === "/api/v1/nodes") {
        res.end(JSON.stringify({ nodes: [{ id: "node-pool-auto", status: "online" }] }));
        return;
      }
      if (url === "/api/v1/worktrees/pool/warmup") {
        res.end(
          JSON.stringify({
            nodeId: "node-pool-auto",
            repoPath: "/work/repo",
            poolRoot: "/work/pool",
            maxSlots: 3,
            totalSlots: 3,
            idleSlots: 3,
            busySlots: 0,
            brokenSlots: 0,
            createdSlotIds: ["slot-1", "slot-2", "slot-3"],
            repairedSlotIds: [],
            preservedBusySlotIds: [],
            slots: [],
            durationMs: 35,
            updatedAt: Date.now(),
          }),
        );
        return;
      }
      if (url === "/api/v1/worktrees/pool/acquire") {
        res.end(
          JSON.stringify({
            nodeId: "node-pool-auto",
            worktreePath: "/work/pool/slot-1",
            branch: "feat/pool-cli",
            headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            baseRef: "main",
            expanded: false,
            preservedNodeModules: true,
            lockfileMatched: true,
            durationMs: 19,
            slot: {
              slotId: "slot-1",
              worktreePath: "/work/pool/slot-1",
              state: "busy",
            },
          }),
        );
        return;
      }
      if (url.startsWith("/api/v1/worktrees/pool/status?")) {
        res.end(
          JSON.stringify({
            nodeId: "node-pool-auto",
            repoPath: "/work/repo",
            poolRoot: "/work/pool",
            maxSlots: 3,
            totalSlots: 3,
            idleSlots: 2,
            busySlots: 1,
            brokenSlots: 0,
            slots: [],
            updatedAt: Date.now(),
          }),
        );
        return;
      }
      if (url === "/api/v1/projects" && req.method === "POST") {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            project: {
              id: "proj_cli_pool",
              ...(body as Record<string, unknown>),
            },
          }),
        );
        return;
      }
      if (url === "/api/v1/projects/proj_cli_pool" && req.method === "PATCH") {
        res.end(
          JSON.stringify({
            project: {
              id: "proj_cli_pool",
              ...(body as Record<string, unknown>),
            },
          }),
        );
        return;
      }
      if (url === "/api/v1/worktrees/pool/release") {
        res.end(
          JSON.stringify({
            nodeId: "node-pool-auto",
            released: true,
            deletedBranch: "feat/pool-cli",
            preservedNodeModules: true,
            durationMs: 11,
            slot: {
              slotId: "slot-1",
              worktreePath: "/work/pool/slot-1",
              state: "idle",
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "NOT_FOUND" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    return { baseUrl: `http://127.0.0.1:${port}`, requests };
  }

  it("executes nous worktree pool warmup|acquire|status|release --json end-to-end", async () => {
    const { baseUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });

    // 1. warmup (default omits hydrateInstall)
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "pool",
      "warmup",
      "--repo",
      "/work/repo",
      "--pool",
      "/work/pool",
      "--slots",
      "3",
      "--base",
      "main",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      totalSlots: 3,
      createdSlotIds: ["slot-1", "slot-2", "slot-3"],
    });

    // 1b. warmup --hydrate-deps sends hydrateInstall: true
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "pool",
      "warmup",
      "--repo",
      "/work/repo",
      "--pool",
      "/work/pool",
      "--slots",
      "3",
      "--base",
      "main",
      "--hydrate-deps",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      totalSlots: 3,
    });

    // 2. acquire
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "pool",
      "acquire",
      "--repo",
      "/work/repo",
      "--pool",
      "/work/pool",
      "--branch",
      "feat/pool-cli",
      "--base",
      "main",
      "--owner",
      "bot-cli",
      "--workstream",
      "ws-42",
      "--auto-expand-max",
      "4",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      worktreePath: "/work/pool/slot-1",
      branch: "feat/pool-cli",
      preservedNodeModules: true,
    });

    // 3. status (using --pool-root alias)
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "pool",
      "status",
      "--repo",
      "/work/repo",
      "--pool-root",
      "/work/pool",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      totalSlots: 3,
      idleSlots: 2,
      busySlots: 1,
    });

    // 4. release
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "pool",
      "release",
      "--node",
      "node-explicit",
      "--repo",
      "/work/repo",
      "--pool",
      "/work/pool",
      "--slot",
      "slot-1",
      "--delete-branch",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      released: true,
      deletedBranch: "feat/pool-cli",
      preservedNodeModules: true,
    });

    // Verify wire payloads
    const warmReqs = requests.filter((r) => r.url === "/api/v1/worktrees/pool/warmup");
    expect(warmReqs).toHaveLength(2);
    expect(warmReqs[0]?.body).toEqual({
      nodeId: "node-pool-auto",
      repoPath: "/work/repo",
      poolRoot: "/work/pool",
      slots: 3,
      baseRef: "main",
    });
    expect(warmReqs[1]?.body).toEqual({
      nodeId: "node-pool-auto",
      repoPath: "/work/repo",
      poolRoot: "/work/pool",
      slots: 3,
      baseRef: "main",
      hydrateInstall: true,
    });

    const acqReq = requests.find((r) => r.url === "/api/v1/worktrees/pool/acquire");
    expect(acqReq?.body).toEqual({
      nodeId: "node-pool-auto",
      repoPath: "/work/repo",
      poolRoot: "/work/pool",
      branch: "feat/pool-cli",
      baseRef: "main",
      ownerLabel: "bot-cli",
      workstreamId: "ws-42",
      autoExpandMax: 4,
    });

    const relReq = requests.find((r) => r.url === "/api/v1/worktrees/pool/release");
    expect(relReq?.body).toEqual({
      nodeId: "node-explicit",
      repoPath: "/work/repo",
      poolRoot: "/work/pool",
      slotIdOrPath: "slot-1",
      deleteBranch: true,
    });
  });

  it("exposes --worktree-pool-root on nous projects create|add|update --json", async () => {
    const { baseUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "projects",
      "create",
      "--name",
      "pooled-proj",
      "--node",
      "node-pool-auto",
      "--repo",
      "/work/repo",
      "--worktree-pool-root",
      "/work/pool",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      project: {
        name: "pooled-proj",
        worktreePoolRoot: "/work/pool",
      },
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "projects",
      "update",
      "proj_cli_pool",
      "--worktree-pool-root",
      "/work/pool-v2",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      project: {
        worktreePoolRoot: "/work/pool-v2",
      },
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "projects",
      "update",
      "proj_cli_pool",
      "--worktree-pool-root",
      "clear",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      project: {
        worktreePoolRoot: null,
      },
    });

    const createReq = requests.find((r) => r.method === "POST" && r.url === "/api/v1/projects");
    expect(createReq?.body).toMatchObject({
      name: "pooled-proj",
      nodeId: "node-pool-auto",
      repoPath: "/work/repo",
      worktreePoolRoot: "/work/pool",
    });
    const patchReqs = requests.filter(
      (r) => r.method === "PATCH" && r.url === "/api/v1/projects/proj_cli_pool",
    );
    expect(patchReqs.map((r) => r.body)).toEqual([
      { worktreePoolRoot: "/work/pool-v2" },
      { worktreePoolRoot: null },
    ]);
  });

  it("keeps Rule 6 skills docs synced with worktree pool subcommands", () => {
    expect(CLI_SKILLS_MANUAL).toContain("nous worktree pool status|warmup|acquire|release");
    expect(CLI_SKILLS_MANUAL).toContain("--worktree-pool-root");
    expect(CLI_SKILLS_MANUAL).toContain("--hydrate-deps");
    const tmRef = readBundledSkill("nous/timemachine");
    expect(tmRef?.markdown).toContain("nous worktree pool warmup");
    expect(tmRef?.markdown).toContain("--hydrate-deps");
    expect(tmRef?.markdown).toContain("nous worktree pool status");
    expect(tmRef?.markdown).toContain("nous worktree pool acquire");
    expect(tmRef?.markdown).toContain("nous worktree pool release");
    expect(tmRef?.markdown).toContain("--worktree-pool-root");
    const opsRef = readBundledSkill("nous/ops");
    expect(opsRef?.markdown).toContain("--hydrate-deps");
  });
});
