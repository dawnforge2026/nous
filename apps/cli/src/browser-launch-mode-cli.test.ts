import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const CLI_ENTRY = join(__dirname, "..", "dist", "index.js");

describe("CLI Browser Launch Modes, Hot Escalation, Focus-Window & Native-Window Takeover", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore
      }
    }
  });

  async function runCli(
    args: string[],
    opts: { hubUrl?: string } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const fullArgs = [...(opts.hubUrl ? ["--hub", opts.hubUrl] : []), ...args];
      const child = spawn(process.execPath, [CLI_ENTRY, ...fullArgs], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NOUS_API_TOKEN: "test-token", NOUS_PROFILE: "", NOUS_NODE_ID: "" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf-8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf-8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
      child.stdin.end();
    });
  }

  async function startStubHub() {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        if (req.method === "GET" && req.url === "/api/v1/nodes") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              nodes: [
                {
                  id: "node-auto",
                  status: "online",
                  capabilities: { agentBrowser: true },
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, echoed: body }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const hubUrl = `http://127.0.0.1:${port}`;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    return { hubUrl, requests };
  }

  it("routes lease launch/input modes, attach cdpUrl, and rejects invalid options cleanly", async () => {
    const { hubUrl, requests } = await startStubHub();

    // 1. lease with headed + human + auto-escalate-headed
    const headedRes = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
        "--session",
        "sess-1",
        "--url",
        "https://example.com",
        "--launch-mode",
        "headed",
        "--input-mode",
        "human",
        "--auto-escalate-headed",
        "--json",
      ],
      { hubUrl },
    );
    expect(headedRes.exitCode).toBe(0);
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/api/v1/nodes/node-1/browser/lease",
      body: {
        profileId: "work-sso",
        sessionId: "sess-1",
        initialUrl: "https://example.com",
        allowedDomains: [],
        launchMode: "headed",
        inputMode: "human",
        autoEscalateHeaded: true,
      },
    });

    // 2. lease with attach + loopback cdp-url
    requests.length = 0;
    const attachRes = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "user-chrome",
        "--session",
        "sess-2",
        "--launch-mode",
        "attach",
        "--cdp-url",
        "http://127.0.0.1:9222",
        "--input-mode",
        "smooth",
        "--json",
      ],
      { hubUrl },
    );
    expect(attachRes.exitCode).toBe(0);
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/api/v1/nodes/node-1/browser/lease",
      body: {
        profileId: "user-chrome",
        sessionId: "sess-2",
        allowedDomains: [],
        launchMode: "attach",
        inputMode: "smooth",
        cdpUrl: "http://127.0.0.1:9222",
      },
    });

    // 3. Invalid --launch-mode fails cleanly without hitting Hub
    requests.length = 0;
    const badLaunch = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
        "--session",
        "sess-1",
        "--launch-mode",
        "remote",
        "--json",
      ],
      { hubUrl },
    );
    expect(badLaunch.exitCode).not.toBe(0);
    expect(badLaunch.stderr).toContain("Invalid --launch-mode");
    expect(requests).toHaveLength(0);

    // 4. Invalid --input-mode fails cleanly
    const badInput = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
        "--session",
        "sess-1",
        "--input-mode",
        "turbo",
        "--json",
      ],
      { hubUrl },
    );
    expect(badInput.exitCode).not.toBe(0);
    expect(badInput.stderr).toContain("Invalid --input-mode");
    expect(requests).toHaveLength(0);

    // 5. Non-loopback --cdp-url fails cleanly
    const nonLoopback = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "user-chrome",
        "--session",
        "sess-1",
        "--launch-mode",
        "attach",
        "--cdp-url",
        "http://10.0.0.5:9222",
        "--json",
      ],
      { hubUrl },
    );
    expect(nonLoopback.exitCode).not.toBe(0);
    expect(nonLoopback.stderr).toContain("non-loopback");
    expect(requests).toHaveLength(0);

    // 6. Combining --launch-mode attach with --ephemeral fails cleanly
    const attachEphemeral = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "user-chrome",
        "--session",
        "sess-1",
        "--launch-mode",
        "attach",
        "--ephemeral",
        "--json",
      ],
      { hubUrl },
    );
    expect(attachEphemeral.exitCode).not.toBe(0);
    expect(attachEphemeral.stderr).toContain("cannot combine --launch-mode attach with --ephemeral");
    expect(requests).toHaveLength(0);
  });

  it("routes `nous browser escalate` and `nous browser focus-window` (explicit & auto-resolved node)", async () => {
    const { hubUrl, requests } = await startStubHub();

    // 1. escalate with explicit --node, --lease, --input-mode, --focus-window
    const escRes = await runCli(
      [
        "browser",
        "escalate",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
        "--lease",
        "lease_42",
        "--input-mode",
        "human",
        "--focus-window",
        "--json",
      ],
      { hubUrl },
    );
    expect(escRes.exitCode).toBe(0);
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/api/v1/nodes/node-1/browser/profiles/work-sso/escalate",
      body: {
        targetMode: "headed",
        leaseId: "lease_42",
        inputMode: "human",
        focusWindow: true,
      },
    });

    // 2. escalate with auto-resolved node & minimal options
    requests.length = 0;
    const escAutoRes = await runCli(
      ["browser", "escalate", "--profile", "work-sso", "--json"],
      { hubUrl },
    );
    expect(escAutoRes.exitCode).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /api/v1/nodes",
      "POST /api/v1/nodes/node-auto/browser/profiles/work-sso/escalate",
    ]);
    expect(requests[1]?.body).toEqual({ targetMode: "headed" });

    // 3. escalate rejects invalid --input-mode
    requests.length = 0;
    const escBad = await runCli(
      ["browser", "escalate", "--node", "node-1", "--profile", "work-sso", "--input-mode", "fast", "--json"],
      { hubUrl },
    );
    expect(escBad.exitCode).not.toBe(0);
    expect(escBad.stderr).toContain("Invalid --input-mode");
    expect(requests).toHaveLength(0);

    // 4. focus-window with --lease
    requests.length = 0;
    const focusRes = await runCli(
      [
        "browser",
        "focus-window",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
        "--lease",
        "lease_42",
        "--json",
      ],
      { hubUrl },
    );
    expect(focusRes.exitCode).toBe(0);
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/api/v1/nodes/node-1/browser/profiles/work-sso/focus-window",
      body: { leaseId: "lease_42" },
    });

    // 5. focus-window without --lease and with auto-resolved node
    requests.length = 0;
    const focusAutoRes = await runCli(
      ["browser", "focus-window", "--profile", "work-sso", "--json"],
      { hubUrl },
    );
    expect(focusAutoRes.exitCode).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /api/v1/nodes",
      "POST /api/v1/nodes/node-auto/browser/profiles/work-sso/focus-window",
    ]);
    expect(requests[1]?.body).toEqual({});
  });

  it("routes `nous browser takeovers request` with --handoff-kind and --auto-resume-on-clear, and validates skills docs", async () => {
    const { hubUrl, requests } = await startStubHub();

    const reqRes = await runCli(
      [
        "browser",
        "takeover",
        "request",
        "--session",
        "sess-1",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
        "--lease",
        "lease_9",
        "--reason",
        "Complete Cloudflare verification",
        "--hint-url",
        "https://app.example.com/login",
        "--handoff-kind",
        "native_window",
        "--launch-mode",
        "headed",
        "--auto-resume-on-clear",
        "--json",
      ],
      { hubUrl },
    );
    expect(reqRes.exitCode).toBe(0);
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/api/v1/browser/takeovers",
      body: {
        sessionId: "sess-1",
        nodeId: "node-1",
        profileId: "work-sso",
        leaseId: "lease_9",
        reason: "Complete Cloudflare verification",
        hintUrl: "https://app.example.com/login",
        handoffKind: "native_window",
        launchMode: "headed",
        autoResumeOnClear: true,
      },
    });

    // Reject invalid --handoff-kind
    requests.length = 0;
    const badHandoff = await runCli(
      [
        "browser",
        "takeovers",
        "request",
        "--session",
        "sess-1",
        "--profile",
        "work-sso",
        "--reason",
        "Solve challenge",
        "--handoff-kind",
        "vnc_stream",
        "--json",
      ],
      { hubUrl },
    );
    expect(badHandoff.exitCode).not.toBe(0);
    expect(badHandoff.stderr).toContain("Invalid --handoff-kind");
    expect(requests).toHaveLength(0);

    // Skills doc & bundled browser reference parity
    for (const expected of [
      "--launch-mode",
      "--input-mode",
      "--auto-escalate-headed",
      "--cdp-url",
      "nous browser escalate",
      "nous browser focus-window",
      "--handoff-kind",
      "--auto-resume-on-clear",
      "stateSummary.challenge",
      "native_window",
      "canvas_stream",
    ]) {
      expect(CLI_SKILLS_MANUAL).toContain(expected);
    }

    const browserRef = readFileSync(
      join(REPO_ROOT, "skills", "nous", "references", "browser.md"),
      "utf-8",
    );
    for (const expected of [
      "--launch-mode",
      "--input-mode",
      "--auto-escalate-headed",
      "--cdp-url",
      "nous browser escalate",
      "nous browser focus-window",
      "nous browser takeovers request",
      "stateSummary.challenge",
      "handoffKind",
      "native_window",
      "canvas_stream",
      "autoResumeOnClear",
      "Attach Safety Invariants",
    ]) {
      expect(browserRef).toContain(expected);
    }

    const rootSkill = readFileSync(join(REPO_ROOT, "skills", "nous", "SKILL.md"), "utf-8");
    expect(rootSkill.split(/\r?\n/).length).toBeLessThanOrEqual(45);
  });
});
