import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const CLI_ENTRY = join(__dirname, "..", "dist", "index.js");

describe("CLI Browser Efficiency PR-1 (--script, --script-stdin, --extract-*, --include-initial-snapshot, skills-doc)", () => {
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
    opts: { stdin?: string; hubUrl?: string } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const fullArgs = [...(opts.hubUrl ? ["--hub", opts.hubUrl] : []), ...args];
      const child = spawn(process.execPath, [CLI_ENTRY, ...fullArgs], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NOUS_API_TOKEN: "test-token", NOUS_PROFILE: "" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf-8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf-8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
      if (opts.stdin !== undefined) {
        child.stdin.end(opts.stdin, "utf-8");
      } else {
        child.stdin.end();
      }
    });
  }

  it("routes --include-initial-snapshot, --action script (--script-stdin & --script @file), and --action extract cleanly", async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, echoed: body }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const hubUrl = `http://127.0.0.1:${port}`;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    // 1. lease --include-initial-snapshot
    const leaseRes = await runCli(
      [
        "browser",
        "lease",
        "--node",
        "node-1",
        "--profile",
        "work",
        "--session",
        "sess-1",
        "--url",
        "https://example.com",
        "--include-initial-snapshot",
        "--json",
      ],
      { hubUrl },
    );
    expect(leaseRes.exitCode).toBe(0);
    expect(requests[0]?.url).toBe("/api/v1/nodes/node-1/browser/lease");
    expect(requests[0]?.body).toMatchObject({
      profileId: "work",
      sessionId: "sess-1",
      initialUrl: "https://example.com",
      includeInitialSnapshot: true,
    });

    // 2. action --action script --script-stdin
    requests.length = 0;
    const scriptBody = 'await page.click("#ok");\nreturn await page.url();';
    const stdinRes = await runCli(
      [
        "browser",
        "action",
        "--node",
        "node-1",
        "--lease",
        "lease_1",
        "--action",
        "script",
        "--script-stdin",
        "--max-ops",
        "25",
        "--final-observe",
        "delta_snapshot",
        "--timeout-ms",
        "45000",
        "--json",
      ],
      { hubUrl, stdin: scriptBody },
    );
    expect(stdinRes.exitCode).toBe(0);
    expect(requests[0]?.url).toBe("/api/v1/nodes/node-1/browser/action");
    expect(requests[0]?.body).toMatchObject({
      leaseId: "lease_1",
      action: "script",
      script: scriptBody,
      maxOps: 25,
      finalObserve: "delta_snapshot",
      timeoutMs: 45_000,
    });

    // 3. action --action script --script @file
    const tmpDir = join(tmpdir(), `nous-cli-script-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const scriptFile = join(tmpDir, "flow.js");
    writeFileSync(scriptFile, 'log("from-file"); return 42;', "utf-8");

    requests.length = 0;
    const fileRes = await runCli(
      [
        "browser",
        "action",
        "--node",
        "node-1",
        "--lease",
        "lease_1",
        "--action",
        "script",
        "--script",
        `@${scriptFile}`,
        "--final-observe",
        "none",
        "--json",
      ],
      { hubUrl },
    );
    expect(fileRes.exitCode).toBe(0);
    expect(requests[0]?.body).toMatchObject({
      action: "script",
      script: 'log("from-file"); return 42;',
      finalObserve: "none",
    });

    // 4. action --action extract
    requests.length = 0;
    const extractRes = await runCli(
      [
        "browser",
        "action",
        "--node",
        "node-1",
        "--lease",
        "lease_1",
        "--action",
        "extract",
        "--extract-selector",
        "table tbody tr",
        "--extract-fields",
        "text,href,ariaLabel",
        "--extract-limit",
        "15",
        "--extract-max-field-chars",
        "500",
        "--json",
      ],
      { hubUrl },
    );
    expect(extractRes.exitCode).toBe(0);
    expect(requests[0]?.body).toMatchObject({
      leaseId: "lease_1",
      action: "extract",
      extract: {
        selector: "table tbody tr",
        fields: ["text", "href", "ariaLabel"],
        limit: 15,
        maxFieldChars: 500,
      },
    });

    // 5. Skills doc & bundled browser reference parity
    expect(CLI_SKILLS_MANUAL).toContain("--include-initial-snapshot");
    expect(CLI_SKILLS_MANUAL).toContain("--script-stdin");
    expect(CLI_SKILLS_MANUAL).toContain("--extract-selector");
    expect(CLI_SKILLS_MANUAL).toContain("stateSummary");

    const browserRef = readFileSync(join(REPO_ROOT, "skills", "nous", "references", "browser.md"), "utf-8");
    expect(browserRef).toContain("action: \"script\"");
    expect(browserRef).toContain("action: \"extract\"");
    expect(browserRef).toContain("stateSummary");
    expect(browserRef).toContain("--include-initial-snapshot");
  });
});
