import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeSha256,
  detectOsSandboxKind,
  findBrowserExecutable,
  findExecutableOnPath,
  getDefaultPtyShell,
  HerdrPtyRuntime,
  hostExec,
  InteractivePtyManager,
  isProcessAlive,
  MAX_PTY_BUFFER_BYTES,
  resolveManifestTargetKey,
  runDoctor,
  sliceTrailingUtf8Bytes,
  syncManifestDependencies,
  Utf8ByteRingBuffer,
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
  }, 15_000);

  it("produces structured doctor report against binary-manifest.json", async () => {
    const report = await runDoctor({
      manifestPath: join(REPO_ROOT, "binary-manifest.json"),
      extraBinDirs: [join(REPO_ROOT, "spikes", "node_modules", ".bin")],
    });
    expect(report.healthy).toBe(true);
    expect(report.checks.find((c) => c.name === "node")?.status).toBe("ok");
    expect(report.checks.find((c) => c.name === "git")?.status).toBe("ok");
    expect(report.capabilities.acpProviders.length).toBeGreaterThanOrEqual(2);
  }, 15_000);

  it("detects standard Windows Chrome and Edge paths even when absent from PATH", () => {
    const winEnv = {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    };

    const chromeFound = findBrowserExecutable({
      platform: "win32",
      env: winEnv,
      lookupOnPath: () => null,
      exists: (p) => p === "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    });
    expect(chromeFound).toBe("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");

    const edgeFound = findBrowserExecutable({
      platform: "win32",
      env: winEnv,
      lookupOnPath: () => null,
      exists: (p) => p === "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    });
    expect(edgeFound).toBe("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
  });

  it("plans doctor --sync dry-run and strictly verifies SHA-256 before installing standalone binaries", async () => {
    const dry = await syncManifestDependencies({
      manifestPath: join(REPO_ROOT, "binary-manifest.json"),
      dryRun: true,
      platformOverride: "win32",
      archOverride: "x64",
    });
    expect(dry.targetKey).toBe("windows-x86_64");
    expect(dry.actions.some((a) => a.name === "herdr-core")).toBe(true);

    // Local HTTP fixture server for real SHA-256 match & tamper rejection
    const goodPayload = Buffer.from("#!/bin/sh\necho fake-tool 9.9.9\n");
    const goodSha = computeSha256(goodPayload);
    const badPayload = Buffer.from("TAMPERED_MALICIOUS_BYTES");

    const srv = createServer((req, res) => {
      if (req.url === "/good-tool.bin") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(goodPayload);
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(badPayload);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const scratch = join(tmpdir(), `nous-sync-test-${Date.now()}`);
    const binDir = join(scratch, "bin");
    mkdirSync(scratch, { recursive: true });
    dirs.push(scratch);

    try {
      const targetKey = resolveManifestTargetKey();
      const goodManifest = join(scratch, "good-manifest.json");
      writeFileSync(
        goodManifest,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-12-22T00:00:00Z",
          npmPackages: {},
          standaloneBinaries: {
            "fake-tool": {
              version: "9.9.9",
              license: "Apache-2.0",
              role: "test",
              targets: {
                [targetKey]: {
                  url: `http://127.0.0.1:${port}/good-tool.bin`,
                  sha256: goodSha,
                },
              },
            },
          },
        }),
      );

      const okRes = await syncManifestDependencies({
        manifestPath: goodManifest,
        installBinDir: binDir,
        dryRun: false,
      });
      expect(okRes.allSynced).toBe(true);
      expect(okRes.actions[0]?.status).toBe("installed");
      expect(readFileSync(join(binDir, "good-tool.bin")).equals(goodPayload)).toBe(true);

      // Tampered payload MUST fail SHA-256 verification and NOT write to binDir
      const badManifest = join(scratch, "bad-manifest.json");
      writeFileSync(
        badManifest,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-12-22T00:00:00Z",
          npmPackages: {},
          standaloneBinaries: {
            "tampered-tool": {
              version: "9.9.9",
              license: "Apache-2.0",
              role: "test",
              targets: {
                [targetKey]: {
                  url: `http://127.0.0.1:${port}/tampered-tool.bin`,
                  sha256: goodSha,
                },
              },
            },
          },
        }),
      );

      const failRes = await syncManifestDependencies({
        manifestPath: badManifest,
        installBinDir: binDir,
        dryRun: false,
      });
      expect(failRes.allSynced).toBe(false);
      expect(failRes.actions[0]?.status).toBe("failed");
      expect(failRes.actions[0]?.note).toContain("SHA-256 mismatch");
      expect(existsSync(join(binDir, "tampered-tool.bin"))).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("PR #17: runs built-in cross-platform InteractivePtyManager with live streaming, resize, secret stripping, and clean kill", async () => {
    const shell = getDefaultPtyShell();
    expect(shell.length).toBeGreaterThanOrEqual(1);

    const mgr = new InteractivePtyManager();
    const prevSecret = process.env.NOUS_API_TOKEN;
    process.env.NOUS_API_TOKEN = "nous_super_secret_should_not_leak";
    try {
      const info = mgr.start({
        name: "test-pty",
        cwd: tmpdir(),
        command: process.platform === "win32" ? ["cmd.exe"] : ["/bin/sh"],
        cols: 80,
        rows: 24,
      });
      expect(info.backend).toBe("builtin");
      expect(info.status).toBe("running");

      let streamed = "";
      const unsub = mgr.subscribe("test-pty", {
        onData: (chunk) => {
          streamed += chunk;
        },
      });

      mgr.resize("test-pty", 120, 40);
      expect(mgr.get("test-pty")?.cols).toBe(120);
      expect(mgr.get("test-pty")?.rows).toBe(40);

      mgr.write("test-pty", "echo PR17_PTY_READY && echo SECRET=$NOUS_API_TOKEN");

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !streamed.includes("PR17_PTY_READY")) {
        await new Promise((r) => setTimeout(r, 50));
      }
      unsub();

      const snap = mgr.read("test-pty", 50);
      expect(streamed).toContain("PR17_PTY_READY");
      expect(snap).toContain("PR17_PTY_READY");
      expect(snap).not.toContain("nous_super_secret_should_not_leak");

      await mgr.kill("test-pty");
      expect(mgr.list()).toEqual([]);
    } finally {
      if (prevSecret === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevSecret;
      await mgr.dispose();
    }
  }, 15_000);

  it("PR #19 [BE-P1-5]: decodes split multi-byte UTF-8 CJK chunks without U+FFFD, enforces byte-accurate 256KiB ring buffer, evicts exited sessions, and kills Unix PTY child process groups", async () => {
    // 1. Byte-accurate 256 KiB ring buffer on 3-byte CJK & 4-byte emoji characters
    expect(MAX_PTY_BUFFER_BYTES).toBe(256 * 1024);
    expect(sliceTrailingUtf8Bytes("中🚀文", 5)).toBe("文"); // skips 3 continuation bytes of 🚀 cleanly
    expect(sliceTrailingUtf8Bytes("中🚀文", 7)).toBe("🚀文"); // exact 4 + 3 = 7 bytes

    const ring = new Utf8ByteRingBuffer(MAX_PTY_BUFFER_BYTES);
    const cjkChunk = "中文测试🚀".repeat(500); // 16 UTF-8 bytes * 500 = 8000 bytes per chunk
    for (let i = 0; i < 45; i++) {
      ring.push(`[${String(i).padStart(2, "0")}]${cjkChunk}\n`);
    }
    const text = ring.toString();
    const byteLen = Buffer.byteLength(text, "utf8");
    expect(byteLen).toBeLessThanOrEqual(MAX_PTY_BUFFER_BYTES);
    expect(byteLen).toBeGreaterThan(MAX_PTY_BUFFER_BYTES - 16);
    expect(ring.byteLength).toBe(byteLen);
    expect(text).not.toContain("\uFFFD");
    expect(text).toContain("[44]中文测试🚀");
    expect(text).not.toContain("[00]中文测试🚀");

    // Single oversized chunk (> maxBytes) also trims cleanly on UTF-8 boundary
    const smallRing = new Utf8ByteRingBuffer(17);
    smallRing.push("你好世界和平🚀终");
    const smallText = smallRing.toString();
    expect(Buffer.byteLength(smallText, "utf8")).toBeLessThanOrEqual(17);
    expect(smallText).not.toContain("\uFFFD");
    expect(smallText.endsWith("🚀终")).toBe(true);

    // 2. Real InteractivePtyManager streaming split multi-byte UTF-8 CJK + emoji bytes across chunks
    const mgr = new InteractivePtyManager({ maxExitedSessions: 2, exitedSessionTtlMs: 60_000 });
    try {
      let streamed = "";
      let exited = false;
      const splitScript = [
        "const buf = Buffer.from('CJK_START:你好世界🚀测试:CJK_END\\n', 'utf8');",
        "let i = 0;",
        "const timer = setInterval(() => {",
        "  if (i >= buf.length) { clearInterval(timer); process.exit(0); return; }",
        "  process.stdout.write(buf.subarray(i, i + 1));",
        "  i += 1;",
        "}, 4);",
      ].join(" ");

      mgr.start({
        name: "utf8-split",
        cwd: tmpdir(),
        command: [process.execPath, "-e", splitScript],
      });
      mgr.subscribe("utf8-split", {
        onData: (chunk) => {
          streamed += chunk;
        },
        onExit: () => {
          exited = true;
        },
      });

      const utf8Deadline = Date.now() + 8000;
      while (Date.now() < utf8Deadline && !exited) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(exited).toBe(true);
      expect(streamed).toContain("CJK_START:你好世界🚀测试:CJK_END");
      expect(streamed).not.toContain("\uFFFD");
      const history = mgr.getHistory("utf8-split");
      expect(history).toContain("CJK_START:你好世界🚀测试:CJK_END");
      expect(history).not.toContain("\uFFFD");

      // 3. Exited PTY session eviction caps retained exited sessions at maxExitedSessions (2)
      for (const name of ["short-1", "short-2", "short-3"]) {
        let done = false;
        mgr.start({
          name,
          cwd: tmpdir(),
          command: [process.execPath, "-e", `console.log(${JSON.stringify(name)})`],
        });
        mgr.subscribe(name, {
          onData: () => undefined,
          onExit: () => {
            done = true;
          },
        });
        const d = Date.now() + 5000;
        while (Date.now() < d && !done) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(done).toBe(true);
        // Ensure distinct exitedAt timestamps
        await new Promise((r) => setTimeout(r, 15));
      }
      const remaining = mgr.list().map((s) => s.name);
      expect(remaining.length).toBeLessThanOrEqual(2);
      expect(remaining).toContain("short-3");
      expect(remaining).not.toContain("utf8-split");

      // 4. Unix PTY bridge SIGTERM/EOF kills the entire spawned child process group (zero orphan escape!)
      if (process.platform !== "win32") {
        let pgOutput = "";
        const pgInfo = mgr.start({
          name: "pg-cleanup",
          cwd: tmpdir(),
          command: ["/bin/sh"],
        });
        expect(pgInfo.isRealPty).toBe(true);
        mgr.subscribe("pg-cleanup", {
          onData: (chunk) => {
            pgOutput += chunk;
          },
        });

        mgr.write("pg-cleanup", "sleep 60 & echo BG_PID=$!");
        let bgPid = 0;
        const pidDeadline = Date.now() + 5000;
        while (Date.now() < pidDeadline) {
          const m = /BG_PID=(\d+)/.exec(pgOutput);
          if (m?.[1]) {
            bgPid = Number(m[1]);
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        expect(bgPid).toBeGreaterThan(0);
        expect(isProcessAlive(bgPid)).toBe(true);

        try {
          await mgr.kill("pg-cleanup");
          const deadDeadline = Date.now() + 2000;
          while (Date.now() < deadDeadline && isProcessAlive(bgPid)) {
            await new Promise((r) => setTimeout(r, 40));
          }
          expect(isProcessAlive(bgPid)).toBe(false);
        } finally {
          if (isProcessAlive(bgPid)) {
            try {
              process.kill(bgPid, "SIGKILL");
            } catch {
              // already exited
            }
          }
        }
      }
    } finally {
      await mgr.dispose();
    }
  }, 25_000);
});
