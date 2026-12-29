import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli Git Ship Studio commands (commit, discard, checkout, push, pr-status) & Rule 6 sync", () => {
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
        res.end(JSON.stringify({ nodes: [{ id: "node-auto-1", status: "online" }] }));
        return;
      }
      if (url.endsWith("/worktrees/commit")) {
        res.end(
          JSON.stringify({
            commitSha: "1111111222222233333334444444555555566666",
            shortSha: "1111111",
            branch: "feat/cli-ship",
            summary: "[feat/cli-ship 1111111] feat: cli commit",
          }),
        );
        return;
      }
      if (url.endsWith("/worktrees/discard")) {
        res.end(
          JSON.stringify({
            discardedPaths: ["src/a.ts"],
            safetyCheckpointRef: "refs/agentos/checkpoints/discard-safety-99/turn/0",
            safetyCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          }),
        );
        return;
      }
      if (url.endsWith("/worktrees/checkout")) {
        res.end(
          JSON.stringify({
            branch: "feat/new-one",
            headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            created: true,
          }),
        );
        return;
      }
      if (url.endsWith("/worktrees/push")) {
        res.end(
          JSON.stringify({
            remote: "origin",
            branch: "feat/new-one",
            summary: "Pushed feat/new-one to origin",
          }),
        );
        return;
      }
      if (url.includes("/worktrees/pr-status")) {
        res.end(
          JSON.stringify({
            available: true,
            number: 42,
            url: "https://github.com/dawnforge2026/nous/pull/42",
            state: "OPEN",
            title: "feat: ship studio",
            isDraft: false,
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

  it("executes nous worktree commit|discard|checkout|push|pr-status --json with optional --node auto-resolution", async () => {
    const { baseUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });

    // 1. commit (auto-resolves single online node when --node omitted)
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "commit",
      "--worktree",
      "/repo/wt1",
      "-m",
      "feat: cli commit",
      "--stage-all",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ shortSha: "1111111", branch: "feat/cli-ship" });

    // 2. discard (explicit --node)
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "discard",
      "--node",
      "node-explicit",
      "--worktree",
      "/repo/wt1",
      "--paths",
      "src/a.ts,src/b.ts",
      "--include-untracked",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      safetyCheckpointRef: "refs/agentos/checkpoints/discard-safety-99/turn/0",
    });

    // 3. checkout
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "checkout",
      "--worktree",
      "/repo/wt1",
      "--branch",
      "feat/new-one",
      "--create",
      "--base",
      "main",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ branch: "feat/new-one", created: true });

    // 4. push
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "push",
      "--worktree",
      "/repo/wt1",
      "--remote",
      "origin",
      "--branch",
      "feat/new-one",
      "--set-upstream",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ remote: "origin", branch: "feat/new-one" });

    // 5. pr-status
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      baseUrl,
      "worktree",
      "pr-status",
      "--worktree",
      "/repo/wt1",
      "--json",
    ]);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ available: true, number: 42, state: "OPEN" });

    // Verify wire payloads
    const commitReq = requests.find((r) => r.url === "/api/v1/nodes/node-auto-1/worktrees/commit");
    expect(commitReq?.body).toEqual({
      worktreePath: "/repo/wt1",
      message: "feat: cli commit",
      stageAll: true,
    });

    const discardReq = requests.find((r) => r.url === "/api/v1/nodes/node-explicit/worktrees/discard");
    expect(discardReq?.body).toEqual({
      worktreePath: "/repo/wt1",
      paths: ["src/a.ts", "src/b.ts"],
      includeUntracked: true,
    });

    const checkoutReq = requests.find((r) => r.url === "/api/v1/nodes/node-auto-1/worktrees/checkout");
    expect(checkoutReq?.body).toEqual({
      worktreePath: "/repo/wt1",
      branch: "feat/new-one",
      create: true,
      baseRef: "main",
    });

    const pushReq = requests.find((r) => r.url === "/api/v1/nodes/node-auto-1/worktrees/push");
    expect(pushReq?.body).toEqual({
      worktreePath: "/repo/wt1",
      remote: "origin",
      branch: "feat/new-one",
      setUpstream: true,
    });
  });

  it("keeps Rule 6 skills docs synced with all 5 Git Ship Studio subcommands", () => {
    for (const sub of ["commit", "discard", "checkout", "push", "pr-status"]) {
      expect(CLI_SKILLS_MANUAL).toContain(sub);
    }
    const tmRef = readBundledSkill("nous/timemachine");
    expect(tmRef?.markdown).toContain("nous worktree commit");
    expect(tmRef?.markdown).toContain("nous worktree discard");
    expect(tmRef?.markdown).toContain("nous worktree checkout");
    expect(tmRef?.markdown).toContain("nous worktree push");
    expect(tmRef?.markdown).toContain("nous worktree pr-status");
  });
});
