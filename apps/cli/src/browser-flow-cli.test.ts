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

describe("CLI Browser Efficiency PR-3 (nous browser flow list|get|save|compile|run|heal|delete & skills-doc sync)", () => {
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
        env: { ...process.env, NOUS_API_TOKEN: "test-token", NOUS_PROFILE: "" },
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

  it("routes all `nous browser flow` subcommands and keeps skills-doc & browser.md in sync", async () => {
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

    // 1. list
    const listRes = await runCli(["browser", "flow", "list", "--json"], { hubUrl });
    expect(listRes.exitCode).toBe(0);
    expect(requests[0]).toMatchObject({ method: "GET", url: "/api/v1/browser/flows" });

    // 2. get
    requests.length = 0;
    const getRes = await runCli(["browser", "flow", "get", "my-flow", "--json"], { hubUrl });
    expect(getRes.exitCode).toBe(0);
    expect(requests[0]).toMatchObject({ method: "GET", url: "/api/v1/browser/flows/my-flow" });

    // 3. save --file
    const tmpDir = join(tmpdir(), `nous-cli-flow-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const flowPath = join(tmpDir, "my-flow.json");
    writeFileSync(
      flowPath,
      JSON.stringify({
        slug: "my-flow",
        name: "My Flow",
        steps: [{ op: "url" }],
      }),
      "utf-8",
    );
    requests.length = 0;
    const saveRes = await runCli(["browser", "flow", "save", "--file", flowPath, "--json"], {
      hubUrl,
    });
    expect(saveRes.exitCode).toBe(0);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("/api/v1/browser/flows");
    expect(requests[0]?.body).toMatchObject({ slug: "my-flow", name: "My Flow" });

    // 4. compile
    requests.length = 0;
    const compileRes = await runCli(
      [
        "browser",
        "flow",
        "compile",
        "--slug",
        "my-flow",
        "--name",
        "My Flow",
        "--lease",
        "lease_1",
        "--node",
        "node-1",
        "--save",
        "--json",
      ],
      { hubUrl },
    );
    expect(compileRes.exitCode).toBe(0);
    expect(requests[0]?.url).toBe("/api/v1/browser/flows/compile");
    expect(requests[0]?.body).toMatchObject({
      slug: "my-flow",
      name: "My Flow",
      leaseId: "lease_1",
      nodeId: "node-1",
      save: true,
    });

    // 5. run
    requests.length = 0;
    const runRes = await runCli(
      [
        "browser",
        "flow",
        "run",
        "my-flow",
        "--lease",
        "lease_1",
        "--node",
        "node-1",
        "--inputs-json",
        '{"query":"alpha"}',
        "--final-observe",
        "url",
        "--json",
      ],
      { hubUrl },
    );
    expect(runRes.exitCode).toBe(0);
    expect(requests[0]?.url).toBe("/api/v1/browser/flows/my-flow/run");
    expect(requests[0]?.body).toMatchObject({
      leaseId: "lease_1",
      nodeId: "node-1",
      inputs: { query: "alpha" },
      finalObserve: "url",
    });

    // 6. heal
    requests.length = 0;
    const healRes = await runCli(
      [
        "browser",
        "flow",
        "heal",
        "my-flow",
        "--step-index",
        "2",
        "--locators",
        '[data-testid="submit-v2"]',
        "--locators",
        "#submit-v2",
        "--replay-remaining",
        "--lease",
        "lease_1",
        "--json",
      ],
      { hubUrl },
    );
    expect(healRes.exitCode).toBe(0);
    expect(requests[0]?.url).toBe("/api/v1/browser/flows/my-flow/heal");
    expect(requests[0]?.body).toMatchObject({
      stepIndex: 2,
      newLocators: ['[data-testid="submit-v2"]', "#submit-v2"],
      replayRemaining: true,
      leaseId: "lease_1",
    });

    // 7. delete
    requests.length = 0;
    const delRes = await runCli(["browser", "flow", "delete", "my-flow", "--json"], { hubUrl });
    expect(delRes.exitCode).toBe(0);
    expect(requests[0]).toMatchObject({ method: "DELETE", url: "/api/v1/browser/flows/my-flow" });

    // 8. Skills doc & bundled browser reference parity
    expect(CLI_SKILLS_MANUAL).toContain("nous_browser_flow");
    expect(CLI_SKILLS_MANUAL).toContain("nous browser flow list|get|save|compile|run|heal|delete");

    const browserRef = readFileSync(
      join(REPO_ROOT, "skills", "nous", "references", "browser.md"),
      "utf-8",
    );
    expect(browserRef).toContain("nous_browser_flow");
    expect(browserRef).toContain("nous browser flow run");
    expect(browserRef).toContain("needs_heal");
  });
});
