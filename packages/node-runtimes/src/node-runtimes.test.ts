import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectOsSandboxKind,
  findExecutableOnPath,
  HerdrPtyRuntime,
  hostExec,
  runDoctor,
} from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");

describe("@nous/node-runtimes", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("streams hostExec stdout/stderr and terminates timed-out commands cleanly", async () => {
    const chunks: string[] = [];
    const ok = await hostExec({
      command: process.execPath,
      args: ["-e", "console.log('hello-nous'); console.error('warn-line');"],
      cwd: REPO_ROOT,
      onStdout: (c) => chunks.push(c),
    });

    expect(ok.exitCode).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.stdout.trim()).toBe("hello-nous");
    expect(ok.stderr.trim()).toBe("warn-line");
    expect(chunks.join("")).toContain("hello-nous");

    const timedOut = await hostExec({
      command: process.execPath,
      args: ["-e", "setTimeout(() => console.log('never'), 30000)"],
      cwd: REPO_ROOT,
      timeoutMs: 200,
    });
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).not.toBe(0);
  });

  it("enforces OS sandbox write confinement via srt when bwrap/seatbelt is available", async () => {
    const kind = detectOsSandboxKind();
    if (kind === "none") return;

    const base = join(REPO_ROOT, ".spike-tmp", `nr-srt-${Date.now()}`);
    const worktree = join(base, "wt");
    const outside = join(base, "outside");
    const secrets = join(base, "secrets");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(secrets, { recursive: true });
    dirs.push(base);

    writeFileSync(join(secrets, "token.txt"), "SUPER_SECRET");

    const okInside = await hostExec({
      command: process.execPath,
      args: ["-e", `require('fs').writeFileSync(${JSON.stringify(join(worktree, "ok.txt"))}, 'yes')`],
      cwd: worktree,
      sandbox: { allowWriteDirs: [worktree], denyReadDirs: [secrets] },
    });
    expect(okInside.sandboxed).toBe(true);
    expect(okInside.exitCode).toBe(0);
    expect(existsSync(join(worktree, "ok.txt"))).toBe(true);

    const blockedOutside = await hostExec({
      command: process.execPath,
      args: ["-e", `require('fs').writeFileSync(${JSON.stringify(join(outside, "bad.txt"))}, 'no')`],
      cwd: worktree,
      sandbox: { allowWriteDirs: [worktree], denyReadDirs: [secrets] },
    });
    expect(blockedOutside.exitCode).not.toBe(0);
    expect(existsSync(join(outside, "bad.txt"))).toBe(false);
  });

  it("runs HerdrPtyRuntime isolated background session when hc is installed", async () => {
    const hcBin = findExecutableOnPath("hc");
    if (!hcBin) return;

    const scratch = join(tmpdir(), `nous-hc-test-${Date.now()}`);
    mkdirSync(join(scratch, "run"), { mode: 0o700, recursive: true });
    dirs.push(scratch);

    const pty = new HerdrPtyRuntime({
      binaryPath: hcBin,
      env: {
        HC_SESSION: `nous-test-${Date.now()}`,
        XDG_CONFIG_HOME: join(scratch, "cfg"),
        XDG_DATA_HOME: join(scratch, "data"),
        XDG_RUNTIME_DIR: join(scratch, "run"),
        XDG_STATE_HOME: join(scratch, "state"),
      },
    });

    try {
      const term = await pty.runBackground({
        name: "srv",
        cwd: REPO_ROOT,
        command: ["sh", "-c", "echo HERDR_BRIDGE_OK; sleep 10"],
      });
      expect(term.address).toBeTruthy();

      await new Promise((r) => setTimeout(r, 400));
      const output = await pty.read("srv", 20);
      expect(output).toContain("HERDR_BRIDGE_OK");

      const list = await pty.list();
      expect(list.some((t) => t.name === "srv")).toBe(true);
    } finally {
      await pty.stopServer();
    }
  });

  it("produces structured doctor report against binary-manifest.json", async () => {
    const report = await runDoctor({
      manifestPath: join(REPO_ROOT, "binary-manifest.json"),
      extraBinDirs: [join(REPO_ROOT, "spikes", "node_modules", ".bin")],
    });
    expect(report.healthy).toBe(true);
    expect(report.checks.find((c) => c.name === "node")?.status).toBe("ok");
    expect(report.checks.find((c) => c.name === "git")?.status).toBe("ok");
    expect(report.capabilities.acpProviders.length).toBeGreaterThanOrEqual(2);
  });
});
