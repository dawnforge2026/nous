import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  isSensitiveEnvKey,
  MAX_PTY_BUFFER_BYTES,
  probeBrowserCapabilities,
  resolveAgentBrowserBinary,
  resolveBundledToolBinDirs,
  resolveDefaultManifestPath,
  resolveManifestTargetKey,
  resolveNpmPackageBin,
  runDoctor,
  sanitizeSubprocessEnv,
  sliceTrailingUtf8Bytes,
  syncManifestDependencies,
  unwrapWindowsCommandShim,
  Utf8ByteRingBuffer,
} from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");

describe("@nous/node-runtimes", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
    const spikeTmp = join(REPO_ROOT, ".spike-tmp");
    try {
      if (existsSync(spikeTmp) && readdirSync(spikeTmp).length === 0) {
        rmSync(spikeTmp, { recursive: true, force: true });
      }
    } catch {
      // ignore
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
      timeoutMs: 400,
    });
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).not.toBe(0);
  }, 15_000);

  it("enforces OS sandbox write confinement via srt when bwrap/seatbelt is available", async (ctx) => {
    const kind = detectOsSandboxKind();
    if (kind === "none") {
      ctx.skip();
      return;
    }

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
  }, 25_000);

  it("runs HerdrPtyRuntime isolated background session when hc is installed", async (ctx) => {
    const hcBin = findExecutableOnPath("hc");
    if (!hcBin) {
      ctx.skip();
      return;
    }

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
    // Doctor checks only the 4 first-class ACP providers (no gemini-cli / opencode defaults)
    const checkNames = report.checks.map((c) => c.name);
    expect(checkNames).toContain("agy-acp");
    expect(checkNames).toContain("codex-acp");
    expect(checkNames).toContain("claude-acp");
    expect(checkNames).toContain("pi-acp");
    expect(checkNames).not.toContain("gemini-cli");
    expect(checkNames).not.toContain("opencode");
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
  }, 60_000);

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

  it("v0.7.3: keeps packages/node-runtimes agent-browser dependency pinned identically to binary-manifest.json", () => {
    const pkgJson = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages", "node-runtimes", "package.json"), "utf-8"),
    ) as { dependencies?: Record<string, string> };
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "binary-manifest.json"), "utf-8"),
    ) as { npmPackages?: Record<string, { version: string }> };

    const pkgVer = pkgJson.dependencies?.["agent-browser"];
    const manifestVer = manifest.npmPackages?.["agent-browser"]?.version;
    expect(pkgVer).toBe("0.45.1");
    expect(manifestVer).toBe("0.45.1");
    expect(pkgVer).toBe(manifestVer);
  });

  it("v0.7.3: resolves bundled tool bin dirs in priority order, resolves npm package bin, and probes browser capabilities", async () => {
    const fakeHome = join(tmpdir(), `nous-home-${Date.now()}`);
    const binDirs = resolveBundledToolBinDirs({ homeDir: fakeHome });

    const pkgBin = join(REPO_ROOT, "packages", "node-runtimes", "node_modules", ".bin");
    const rootBin = join(REPO_ROOT, "node_modules", ".bin");
    const toolsBin = join(fakeHome, ".nous", "tools", "node_modules", ".bin");
    const nousBin = join(fakeHome, ".nous", "bin");
    const localBin = join(fakeHome, ".local", "bin");

    const idxPkg = binDirs.indexOf(pkgBin);
    const idxRoot = binDirs.indexOf(rootBin);
    const idxTools = binDirs.indexOf(toolsBin);
    const idxNous = binDirs.indexOf(nousBin);
    const idxLocal = binDirs.indexOf(localBin);

    expect(idxPkg).toBeGreaterThanOrEqual(0);
    expect(idxRoot).toBeGreaterThan(idxPkg);
    expect(idxTools).toBeGreaterThan(idxRoot);
    expect(idxNous).toBeGreaterThan(idxTools);
    expect(idxLocal).toBeGreaterThan(idxNous);

    // resolveNpmPackageBin resolves pinned agent-browser/bin/agent-browser.js
    const pkgBinEntry = resolveNpmPackageBin("agent-browser", "agent-browser");
    expect(pkgBinEntry).toBeTruthy();
    expect(pkgBinEntry!.endsWith(join("bin", "agent-browser.js"))).toBe(true);
    expect(existsSync(pkgBinEntry!)).toBe(true);
    expect(resolveNpmPackageBin("@nous/nonexistent-pkg-xyz")).toBeNull();

    // Single source of truth resolveAgentBrowserBinary() & probeBrowserCapabilities()
    const abBin = resolveAgentBrowserBinary();
    expect(abBin).toBeTruthy();
    expect(existsSync(abBin!)).toBe(true);

    const caps = await probeBrowserCapabilities();
    expect(caps.agentBrowser).toBe(true);
    expect(caps.agentBrowserVersion).toBe("0.45.1");
    expect(typeof caps.chromiumAvailable).toBe("boolean");

    const doc = await runDoctor({ manifestPath: join(REPO_ROOT, "binary-manifest.json") });
    expect(doc.capabilities.agentBrowser).toBe(true);
    expect(doc.capabilities.agentBrowserVersion).toBe("0.45.1");
    expect(doc.capabilities.chromiumAvailable).toBe(caps.chromiumAvailable);
  }, 15_000);

  it("v0.7.3: unwraps .js/.mjs/.cjs scripts and npm/pnpm .cmd shims to process.execPath while rejecting raw .bat", () => {
    const work = join(tmpdir(), `nous-shim-${Date.now()}`);
    mkdirSync(join(work, "pkg", "bin"), { recursive: true });
    dirs.push(work);

    const jsEntry = join(work, "pkg", "bin", "cli.js");
    const mjsEntry = join(work, "pkg", "bin", "cli.mjs");
    const cjsEntry = join(work, "pkg", "bin", "cli.cjs");
    writeFileSync(jsEntry, "console.log('js');\n");
    writeFileSync(mjsEntry, "console.log('mjs');\n");
    writeFileSync(cjsEntry, "console.log('cjs');\n");

    // Direct .js / .mjs / .cjs wrapping on Windows and Unix
    for (const script of [jsEntry, mjsEntry, cjsEntry]) {
      const winRes = unwrapWindowsCommandShim(script, {
        platform: "win32",
        nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
        rejectUnwrappedBatch: true,
      });
      expect(winRes).toEqual({
        command: "C:\\Program Files\\nodejs\\node.exe",
        argsPrefix: [script],
      });

      const unixRes = unwrapWindowsCommandShim(script, {
        platform: "linux",
        nodeExecPath: process.execPath,
        rejectUnwrappedBatch: true,
      });
      expect(unixRes).toEqual({
        command: process.execPath,
        argsPrefix: [script],
      });
    }

    // npm `%dp0%\...` and pnpm `%~dp0\...` .cmd shims
    const npmCmd = join(work, "npm-style.cmd");
    writeFileSync(npmCmd, `@ECHO off\r\n"%_prog%" "%dp0%\\pkg\\bin\\cli.js" %*\r\n`);
    expect(
      unwrapWindowsCommandShim(npmCmd, { platform: "win32", nodeExecPath: process.execPath, rejectUnwrappedBatch: true }),
    ).toEqual({ command: process.execPath, argsPrefix: [jsEntry] });

    const pnpmCmd = join(work, "pnpm-style.cmd");
    writeFileSync(pnpmCmd, `@ECHO off\r\n"%_prog%" "%~dp0\\pkg\\bin\\cli.mjs" %*\r\n`);
    expect(
      unwrapWindowsCommandShim(pnpmCmd, { platform: "win32", nodeExecPath: process.execPath, rejectUnwrappedBatch: true }),
    ).toEqual({ command: process.execPath, argsPrefix: [mjsEntry] });

    // Windows npm native .exe .cmd shim (e.g. @anthropic-ai/claude-code)
    const nativeExeDir = join(work, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(nativeExeDir, { recursive: true });
    const nativeExe = join(nativeExeDir, "claude.exe");
    writeFileSync(nativeExe, "MZ");
    const nativeExeCmd = join(work, "claude.cmd");
    writeFileSync(
      nativeExeCmd,
      `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`,
    );
    expect(
      unwrapWindowsCommandShim(nativeExeCmd, {
        platform: "win32",
        nodeExecPath: process.execPath,
        rejectUnwrappedBatch: true,
      }),
    ).toEqual({ command: nativeExe, argsPrefix: [] });

    // Official Windows npm.cmd shim (defines NPM_PREFIX_JS before NPM_CLI_JS)
    const npmBinDir = join(work, "node_modules", "npm", "bin");
    mkdirSync(npmBinDir, { recursive: true });
    const npmPrefixJs = join(npmBinDir, "npm-prefix.js");
    const npmCliJs = join(npmBinDir, "npm-cli.js");
    writeFileSync(npmPrefixJs, "console.log('prefix');\n");
    writeFileSync(npmCliJs, "console.log('cli');\n");
    const realNpmCmd = join(work, "npm.cmd");
    writeFileSync(
      realNpmCmd,
      [
        "@ECHO OFF",
        "SETLOCAL",
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
        '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
      ].join("\r\n"),
    );
    expect(
      unwrapWindowsCommandShim(realNpmCmd, {
        platform: "win32",
        nodeExecPath: process.execPath,
        rejectUnwrappedBatch: true,
      }),
    ).toEqual({ command: process.execPath, argsPrefix: [npmCliJs] });

    // Non-Node .bat rejected
    const rawBat = join(work, "raw.bat");
    writeFileSync(rawBat, "@echo off\r\necho nope\r\n");
    expect(() =>
      unwrapWindowsCommandShim(rawBat, { platform: "win32", rejectUnwrappedBatch: true }),
    ).toThrow(/Refusing to execute non-Node Windows batch shim/);

    // Electron-style Windows .cmd shim (e.g. Antigravity / VS Code invoking Electron .exe with cli.js)
    // MUST NOT mistakenly unwrap cli.js to plain system node.
    const electronRoot = join(work, "electron-app");
    const electronBinDir = join(electronRoot, "bin");
    const electronCliDir = join(electronRoot, "resources", "app", "out");
    mkdirSync(electronBinDir, { recursive: true });
    mkdirSync(electronCliDir, { recursive: true });
    const electronExe = join(electronRoot, "Antigravity.exe");
    const electronCliJs = join(electronCliDir, "cli.js");
    writeFileSync(electronExe, "MZ");
    writeFileSync(electronCliJs, "console.log('electron-cli');\n");
    const electronCmd = join(electronBinDir, "agy.cmd");
    writeFileSync(
      electronCmd,
      [
        "@echo off",
        "setlocal",
        "set VSCODE_DEV=",
        "set ELECTRON_RUN_AS_NODE=1",
        '"%~dp0..\\Antigravity.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*',
        "endlocal",
      ].join("\r\n"),
    );
    expect(
      unwrapWindowsCommandShim(electronCmd, {
        platform: "win32",
        nodeExecPath: process.execPath,
        rejectUnwrappedBatch: true,
      }),
    ).toEqual({
      command: electronExe,
      argsPrefix: [electronCliJs],
      extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
    });

    // Electron-style shim with dynamic/missing exe variable MUST NOT fall back to plain node on cli.js
    const dynamicElectronCmd = join(electronBinDir, "agy-dynamic.cmd");
    writeFileSync(
      dynamicElectronCmd,
      [
        "@echo off",
        "setlocal",
        "set ELECTRON_RUN_AS_NODE=1",
        '"%ELECTRON_EXE%" "%~dp0..\\resources\\app\\out\\cli.js" %*',
        "endlocal",
      ].join("\r\n"),
    );
    expect(() =>
      unwrapWindowsCommandShim(dynamicElectronCmd, {
        platform: "win32",
        nodeExecPath: process.execPath,
        rejectUnwrappedBatch: true,
      }),
    ).toThrow(/Refusing to execute non-Node Windows batch shim/);
    expect(
      unwrapWindowsCommandShim(dynamicElectronCmd, {
        platform: "win32",
        nodeExecPath: process.execPath,
      }),
    ).toEqual({ command: dynamicElectronCmd, argsPrefix: [] });
  });

  it("v0.7.3: sanitizeSubprocessEnv strips union of Nous, IM, Git, LLM, Cloud, and generic secret keys while preserving runtime and proxy vars", () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/dev",
      USERPROFILE: "C:\\Users\\dev",
      LANG: "en_US.UTF-8",
      DISPLAY: ":0",
      TEMP: "/tmp",
      TMP: "/tmp",
      NODE_ENV: "production",
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      ALL_PROXY: "socks5://127.0.0.1:7891",
      NO_PROXY: "localhost,127.0.0.1",
      http_proxy: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      all_proxy: "socks5://127.0.0.1:7891",
      no_proxy: "localhost,127.0.0.1",
      // Sensitive keys to strip:
      NOUS_API_TOKEN: "nous_secret_1",
      NOUS_NODE_ENROLL_TOKEN: "nous_enroll_2",
      NOUS_HUB_KEY: "hub_key",
      NOUS_HMAC_KEY: "hmac_key",
      NOUS_NODE_PRIVATE_KEY: "priv_key",
      FEISHU_APP_SECRET: "feishu_sec",
      LARK_APP_ID: "lark_id",
      TELEGRAM_BOT_TOKEN: "123456:tg_tok",
      WEBHOOK_SECRET: "wh_sec",
      GITHUB_TOKEN: "ghp_1234567890abcdef",
      GH_TOKEN: "ghp_abcdef1234567890",
      GITLAB_TOKEN: "glpat-123",
      OPENAI_API_KEY: "sk-openai123",
      ANTHROPIC_API_KEY: "sk-ant-123",
      GEMINI_API_KEY: "AIza-123",
      GOOGLE_API_KEY: "AIza-456",
      AWS_SECRET_ACCESS_KEY: "aws-sec",
      AWS_SESSION_TOKEN: "aws-sess",
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      DATABASE_URL: "postgres://u:p@host/db",
      MY_CUSTOM_SECRET: "s1",
      SERVICE_AUTH_TOKEN: "t1",
      DB_PASSWORD: "p1",
      VENDOR_API_KEY: "k1",
      SIGNING_PRIVATE_KEY: "pk1",
    };

    const clean = sanitizeSubprocessEnv(dirtyEnv, {
      AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
      AGENT_BROWSER_MAX_OUTPUT: "24000",
      // Even extraEnv must not smuggle sensitive secrets
      NOUS_API_TOKEN: "smuggled",
      EXTRA_SECRET: "smuggled2",
    });

    // Safe vars preserved
    expect(clean.PATH).toBe("/usr/bin:/bin");
    expect(clean.HOME).toBe("/home/dev");
    expect(clean.USERPROFILE).toBe("C:\\Users\\dev");
    expect(clean.LANG).toBe("en_US.UTF-8");
    expect(clean.DISPLAY).toBe(":0");
    expect(clean.TEMP).toBe("/tmp");
    expect(clean.TMP).toBe("/tmp");
    expect(clean.NODE_ENV).toBe("production");
    expect(clean.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
    expect(clean.AGENT_BROWSER_CONTENT_BOUNDARIES).toBe("1");
    expect(clean.AGENT_BROWSER_MAX_OUTPUT).toBe("24000");
    // Proxy vars preserved for codex app-server / agy usage behind corporate or local proxies
    expect(clean.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(clean.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(clean.ALL_PROXY).toBe("socks5://127.0.0.1:7891");
    expect(clean.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(clean.http_proxy).toBe("http://127.0.0.1:7890");
    expect(clean.https_proxy).toBe("http://127.0.0.1:7890");
    expect(clean.all_proxy).toBe("socks5://127.0.0.1:7891");
    expect(clean.no_proxy).toBe("localhost,127.0.0.1");

    // Secrets stripped
    for (const key of [
      "NOUS_API_TOKEN",
      "NOUS_NODE_ENROLL_TOKEN",
      "NOUS_HUB_KEY",
      "NOUS_HMAC_KEY",
      "NOUS_NODE_PRIVATE_KEY",
      "FEISHU_APP_SECRET",
      "LARK_APP_ID",
      "TELEGRAM_BOT_TOKEN",
      "WEBHOOK_SECRET",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "GITLAB_TOKEN",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_ACCESS_KEY_ID",
      "DATABASE_URL",
      "MY_CUSTOM_SECRET",
      "SERVICE_AUTH_TOKEN",
      "DB_PASSWORD",
      "VENDOR_API_KEY",
      "SIGNING_PRIVATE_KEY",
      "EXTRA_SECRET",
    ]) {
      expect(isSensitiveEnvKey(key)).toBe(true);
      expect(clean[key]).toBeUndefined();
    }
  });

  it("v0.7.3: Windows onboarding scripts enforce InteractiveLogon, WorkingDirectory, and reject fnm_multishells", () => {
    const bootstrapPs1 = readFileSync(
      join(REPO_ROOT, "deploy", "windows", "bootstrap-nous-node.ps1"),
      "utf-8",
    );
    const registerPs1 = readFileSync(
      join(REPO_ROOT, "deploy", "windows", "register-nous-task.ps1"),
      "utf-8",
    );

    expect(registerPs1).toContain("fnm_multishells");
    expect(registerPs1).toContain("-WorkingDirectory");
    expect(registerPs1).toContain("-LogonType Interactive");
    expect(registerPs1).toContain("-RunLevel Limited");
    expect(registerPs1).not.toMatch(/New-Service|sc\.exe\s+create/i);

    expect(bootstrapPs1).toContain("fnm_multishells");
    expect(bootstrapPs1).toContain("doctor");
    expect(bootstrapPs1).toContain("--json");
    expect(bootstrapPs1).toContain("agent-browser");
    expect(bootstrapPs1).toContain("chrome.exe");
    expect(bootstrapPs1).toContain("msedge.exe");
    expect(bootstrapPs1).toContain("register-nous-task.ps1");
    expect(bootstrapPs1).not.toMatch(/New-Service|sc\.exe\s+create/i);

    // Verify fnm root priority ($env:FNM_DIR -> $env:APPDATA\fnm -> $env:LOCALAPPDATA\fnm)
    // and numeric SemVer filtering/sorting (not lexical Sort-Object Name -Descending).
    const fnmDirIdx = bootstrapPs1.indexOf("$env:FNM_DIR");
    const appDataFnmIdx = bootstrapPs1.indexOf("Join-Path $env:APPDATA 'fnm'");
    const localAppDataFnmIdx = bootstrapPs1.indexOf("Join-Path $env:LOCALAPPDATA 'fnm'");
    expect(fnmDirIdx).toBeGreaterThan(-1);
    expect(appDataFnmIdx).toBeGreaterThan(fnmDirIdx);
    expect(localAppDataFnmIdx).toBeGreaterThan(appDataFnmIdx);
    expect(bootstrapPs1).toContain("HashSet[string]");
    expect(bootstrapPs1).toContain("-Filter 'v*'");
    expect(bootstrapPs1).toContain("^v(\\d+)\\.(\\d+)\\.(\\d+)(?:-(.+))?$");
    expect(bootstrapPs1).toContain("[int]$Matches[1]");
    expect(bootstrapPs1).toContain("[int]$Matches[2]");
    expect(bootstrapPs1).toContain("[int]$Matches[3]");
    expect(bootstrapPs1).not.toContain("Sort-Object Name -Descending");
  });

  it("v0.7.3 PR-2: resolveDefaultManifestPath works from arbitrary cwd and syncManifestDependencies({ scope: 'browser', dryRun: true }) targets only agent-browser", async () => {
    const expectedManifest = join(REPO_ROOT, "binary-manifest.json");
    expect(resolveDefaultManifestPath({ cwd: tmpdir() })).toBe(expectedManifest);

    // Even when process.cwd() is an arbitrary directory (e.g. LaunchAgent / Task Scheduler cwd),
    // resolveDefaultManifestPath and syncManifestDependencies locate binary-manifest.json reliably.
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpdir());
      expect(resolveDefaultManifestPath()).toBe(expectedManifest);

      const scopedDry = await syncManifestDependencies({
        scope: "browser",
        dryRun: true,
      });
      expect(scopedDry.scope).toBe("browser");
      expect(scopedDry.dryRun).toBe(true);
      expect(scopedDry.actions).toHaveLength(1);
      expect(scopedDry.actions[0]?.name).toBe("agent-browser");
      expect(scopedDry.actions[0]?.kind).toBe("npm_package");
      expect(scopedDry.actions.some((a) => a.name === "herdr-core")).toBe(false);
      expect(scopedDry.actions.some((a) => a.name === "@agentclientprotocol/codex-acp")).toBe(false);
    } finally {
      process.chdir(prevCwd);
    }

    // With a manifest requiring an uninstalled agent-browser version + standalone binary + other npm packages,
    // scope="browser" skips standalone binaries & unrelated npm packages and plans ONLY agent-browser
    // (defaulting installNpmPackages=true).
    const scratch = join(tmpdir(), `nous-sync-scope-${Date.now()}`);
    mkdirSync(scratch, { recursive: true });
    dirs.push(scratch);
    const customManifest = join(scratch, "binary-manifest.json");
    writeFileSync(
      customManifest,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-25T00:00:00Z",
        standaloneBinaries: {
          "herdr-core": {
            version: "9.9.9",
            license: "MIT",
            role: "pty",
            targets: {
              [resolveManifestTargetKey()]: {
                url: "https://example.invalid/hc.tar.gz",
                sha256: "0".repeat(64),
              },
            },
          },
        },
        npmPackages: {
          "agent-browser": {
            version: "9.9.9-test",
            license: "Apache-2.0",
            role: "browser",
          },
          "@agentclientprotocol/codex-acp": {
            version: "9.9.9-test",
            license: "Apache-2.0",
            role: "acp",
          },
        },
      }),
    );

    const browserScoped = await syncManifestDependencies({
      manifestPath: customManifest,
      scope: "browser",
      dryRun: true,
    });
    expect(browserScoped.scope).toBe("browser");
    expect(browserScoped.actions).toHaveLength(1);
    expect(browserScoped.actions[0]).toMatchObject({
      name: "agent-browser",
      kind: "npm_package",
      version: "9.9.9-test",
      status: "planned",
    });

    const allScoped = await syncManifestDependencies({
      manifestPath: customManifest,
      scope: "all",
      dryRun: true,
    });
    expect(allScoped.scope).toBe("all");
    expect(allScoped.actions.map((a) => a.name).sort()).toEqual([
      "@agentclientprotocol/codex-acp",
      "agent-browser",
      "herdr-core",
    ]);
  }, 15_000);
});
