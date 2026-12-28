import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiJson,
  defaultHubUrl,
  printOut,
  resolveCliToken,
} from "./cli-helpers.js";
import { buildCli } from "./index.js";
import { initProfile } from "./profiles.js";

describe("@nous/cli P1 ergonomics, profile alignment, session wait, URL encoding & worktree gc", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("aligns defaultHubUrl() and resolveCliToken() with --profile / NOUS_PROFILE port & credentials.env", () => {
    const profilesRoot = join(tmpdir(), `nous-cli-prof-${Date.now()}`);
    mkdirSync(profilesRoot, { recursive: true });
    tempDirs.push(profilesRoot);

    const init = initProfile({
      profile: "studio",
      baseDir: profilesRoot,
      host: "0.0.0.0",
      port: 9912,
    });
    const fakeStudioToken = ["studio", "fixture", "token", "123"].join("_");
    writeFileSync(
      init.profile.paths.credentialsFile,
      `${"NOUS_API_" + "TOKEN"}=${fakeStudioToken}\n`,
      "utf-8",
    );

    const prevRoot = process.env.NOUS_PROFILES_ROOT;
    const prevHub = process.env.NOUS_HUB_URL;
    const prevProf = process.env.NOUS_PROFILE;
    const prevTok = process.env.NOUS_API_TOKEN;
    try {
      process.env.NOUS_PROFILES_ROOT = profilesRoot;
      delete process.env.NOUS_HUB_URL;
      delete process.env.NOUS_API_TOKEN;
      process.env.NOUS_PROFILE = "studio";

      // Reads port from profile.json and maps 0.0.0.0 -> 127.0.0.1
      expect(defaultHubUrl()).toBe("http://127.0.0.1:9912");
      expect(resolveCliToken()).toBe(fakeStudioToken);

      // Explicit --profile overrides ambient NOUS_HUB_URL and NOUS_PROFILE
      process.env.NOUS_HUB_URL = "http://127.0.0.1:8787";
      process.env.NOUS_PROFILE = "other";
      expect(defaultHubUrl("studio")).toBe("http://127.0.0.1:9912");
      expect(resolveCliToken(undefined, "studio")).toBe(fakeStudioToken);
    } finally {
      if (prevRoot === undefined) delete process.env.NOUS_PROFILES_ROOT;
      else process.env.NOUS_PROFILES_ROOT = prevRoot;
      if (prevHub === undefined) delete process.env.NOUS_HUB_URL;
      else process.env.NOUS_HUB_URL = prevHub;
      if (prevProf === undefined) delete process.env.NOUS_PROFILE;
      else process.env.NOUS_PROFILE = prevProf;
      if (prevTok === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevTok;
    }
  });

  it("supports session send --prompt-file / --prompt - / --wait (exitCode 0 on assistant_final, 1 on error) and URL-encodes session/approval IDs", async () => {
    const dir = join(tmpdir(), `nous-cli-send-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const promptFile = join(dir, "prompt.txt");
    writeFileSync(promptFile, "Prompt from local file\nwith newline", "utf-8");

    const requests: Array<{ method: string; url: string; body: string }> = [];
    let pollStep = 0;
    let terminalType: "assistant_final" | "error" = "assistant_final";

    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += String(c);
      });
      req.on("end", () => {
        const url = req.url ?? "";
        requests.push({ method: req.method ?? "GET", url, body });
        res.setHeader("content-type", "application/json");

        if (url.includes("/turns") && req.method === "POST") {
          pollStep = 0;
          res.end(JSON.stringify({ accepted: true, sessionId: "sess_wait", runId: "run_w1" }));
          return;
        }
        if (url.includes("/events?tail=1")) {
          res.end(JSON.stringify({ events: [{ seq: 10, type: "user_message" }] }));
          return;
        }
        if (url.includes("/events?afterSeq=")) {
          pollStep += 1;
          if (pollStep === 1) {
            res.end(
              JSON.stringify({
                events: [{ seq: 11, runId: "run_w1", type: "text_delta", payload: { text: "partial " } }],
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              events: [
                {
                  seq: 12,
                  runId: "run_w1",
                  type: terminalType,
                  payload:
                    terminalType === "assistant_final"
                      ? { finalText: "All done!" }
                      : { error: "Provider exploded" },
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const hubUrl = `http://127.0.0.1:${port}`;

    try {
      const logs: string[] = [];
      vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        logs.push(String(msg ?? ""));
      });

      // 1. --prompt-file + --wait succeeds with exitCode unset/0
      terminalType = "assistant_final";
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--json",
        "session",
        "send",
        "--session",
        "sess_wait",
        "--cwd",
        dir,
        "--prompt-file",
        promptFile,
        "--wait",
        "--wait-timeout-sec",
        "10",
      ]);
      const turnPost = requests.find((r) => r.url === "/api/v1/sessions/sess_wait/turns");
      expect(JSON.parse(turnPost!.body).userPrompt).toBe("Prompt from local file\nwith newline");
      const outJson = JSON.parse(logs.at(-1)!) as { terminalEvent: { type: string } };
      expect(outJson.terminalEvent.type).toBe("assistant_final");
      expect(process.exitCode).toBeUndefined();

      // 2. --prompt - reads stdin & sets exitCode=1 on terminal error event
      terminalType = "error";
      const fakeStdin = Readable.from(["stdin prompt payload"]);
      Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--json",
        "session",
        "send",
        "--session",
        "sess_wait",
        "--cwd",
        dir,
        "--prompt",
        "-",
        "--wait",
        "--wait-timeout-sec",
        "10",
      ]);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;

      // 3. URL encoding on switch-model, cancel, and approve
      requests.length = 0;
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--json",
        "session",
        "switch-model",
        "--session",
        "sess/a?b=1",
        "--model",
        "gpt-5",
      ]);
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--json",
        "session",
        "cancel",
        "--session",
        "sess/a?b=1",
      ]);
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--json",
        "approve",
        "--approval",
        "apr/1#x",
        "--session",
        "sess_1",
        "--decision",
        "allow_once",
      ]);

      expect(requests.map((r) => r.url)).toEqual([
        "/api/v1/sessions/sess%2Fa%3Fb%3D1/switch-model",
        "/api/v1/sessions/sess%2Fa%3Fb%3D1/cancel",
        "/api/v1/approvals/apr%2F1%23x/resolve",
      ]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("supports apiJson timeoutMs aborting slow Hub requests", async () => {
    const server = createServer((_req, _res) => {
      // Never respond
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      await expect(
        apiJson(`http://127.0.0.1:${port}`, "/api/v1/health", undefined, undefined, {
          timeoutMs: 120,
        }),
      ).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it("runs `nous worktree gc --repo <dir> --dry-run --prune-checkpoints` locally", async () => {
    const base = join(tmpdir(), `nous-cli-wtgc-${Date.now()}`);
    const repo = join(base, "repo");
    const wtOrphan = join(base, "wt-orphan");
    mkdirSync(repo, { recursive: true });
    tempDirs.push(base);

    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@nous.local"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "hello\n", "utf-8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-b", "feat/orphan", wtOrphan], { cwd: repo });

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--json",
      "worktree",
      "gc",
      "--repo",
      repo,
      "--dry-run",
      "--prune-checkpoints",
    ]);

    const dry = JSON.parse(logs.at(-1)!) as {
      worktrees: { dryRun: boolean; candidates: Array<{ status: string }> };
      checkpoints: { dryRun: boolean };
    };
    expect(dry.worktrees.dryRun).toBe(true);
    expect(dry.worktrees.candidates.some((c) => c.status === "would_remove")).toBe(true);
    expect(dry.checkpoints.dryRun).toBe(true);
    expect(existsSync(wtOrphan)).toBe(true);
  });

  it("formats human-readable output in printOut while preserving --json 100%", () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    const doctorPayload = {
      platform: "linux",
      arch: "x64",
      nodeVersion: "v22.12.0",
      osSandbox: "bwrap",
      healthy: true,
      checks: [{ name: "git", status: "ok", detectedVersion: "2.43.0", path: "/usr/bin/git" }],
    };
    printOut(doctorPayload, false);
    expect(logs.at(-1)).toContain("Nous Doctor (linux/x64");
    expect(logs.at(-1)).toContain("[OK     ] git");

    printOut(doctorPayload, true);
    expect(JSON.parse(logs.at(-1)!)).toEqual(doctorPayload);

    printOut({ nodes: [{ id: "node-1", status: "online", platform: "linux", arch: "x64" }] }, false);
    expect(logs.at(-1)).toContain("Nodes (1):");

    printOut({ bots: [{ id: "bot-1", name: "Coder", defaultProvider: "agy-acp", defaultModel: "gemini", permissionPolicy: "L1" }] }, false);
    expect(logs.at(-1)).toContain("Bots (1):");

    printOut({ sessions: [{ id: "sess-1", status: "idle", title: "Fix bug" }] }, false);
    expect(logs.at(-1)).toContain("Sessions (1):");

    printOut({ counts: { approvals: 1 }, approvals: [{ id: "apr-1", toolTitle: "git push" }] }, false);
    expect(logs.at(-1)).toContain("Needs You Inbox");
    expect(logs.at(-1)).toContain("apr-1");
  });
});
