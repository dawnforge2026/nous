import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrowserBridge,
  BrowserGuardError,
  DesktopCuaBridge,
  HerdrPtyRuntime,
  hostExec,
  InteractivePtyManager,
  isInstallableArchiveBinary,
  NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS,
  readInstalledNpmPackageVersion,
  resolveDefaultManifestPath,
  runDoctor,
  syncManifestDependencies,
} from "./index.js";

describe("@nous/node-runtimes P0/P1 hardening", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("exports NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS and strips secrets in hostExec & HerdrPtyRuntime", async () => {
    expect(NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS.some((re) => re.test("NOUS_API_TOKEN"))).toBe(true);
    expect(NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS.some((re) => re.test("NOUS_NODE_ENROLL_TOKEN"))).toBe(true);
    expect(NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS.some((re) => re.test("NOUS_HUB_SECRET"))).toBe(true);
    expect(NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS.some((re) => re.test("NOUS_HMAC_KEY"))).toBe(true);
    expect(NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS.some((re) => re.test("NOUS_NODE_PRIVATE_KEY"))).toBe(true);

    const dir = join(tmpdir(), `nous-env-subproc-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    const prevToken = process.env.NOUS_API_TOKEN;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    process.env.NOUS_API_TOKEN = "nous_leak_check_token";
    process.env.OPENAI_API_KEY = "sk-leak-check-openai";
    try {
      const res = await hostExec({
        command: process.execPath,
        args: [
          "-e",
          "console.log(JSON.stringify({ nous: process.env.NOUS_API_TOKEN ?? null, openai: process.env.OPENAI_API_KEY ?? null, safe: process.env.SAFE_PASS ?? null }))",
        ],
        cwd: dir,
        env: { SAFE_PASS: "visible", NOUS_API_TOKEN: "even_extra_stripped" },
      });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as Record<string, string | null>;
      expect(parsed.nous).toBeNull();
      expect(parsed.openai).toBeNull();
      expect(parsed.safe).toBe("visible");

      // HerdrPtyRuntime strips secrets when invoking hc binary
      if (process.platform !== "win32") {
        const fakeHc = join(dir, "fake-hc.sh");
        writeFileSync(
          fakeHc,
          `#!/bin/sh\necho "NOUS=\${NOUS_API_TOKEN:-NONE} OPENAI=\${OPENAI_API_KEY:-NONE} SAFE=\${SAFE_HC:-NONE}"\n`,
          "utf-8",
        );
        chmodSync(fakeHc, 0o755);
        const herdr = new HerdrPtyRuntime({
          binaryPath: fakeHc,
          env: { SAFE_HC: "ok", NOUS_API_TOKEN: "stripped" },
        });
        const out = await herdr.version();
        expect(out).toBe("NOUS=NONE OPENAI=NONE SAFE=ok");
      }
    } finally {
      if (prevToken === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevToken;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
    }
  }, 15_000);

  it("hardens doctor: CWD-independent manifest, archive binary filter, sandbox-runtime up_to_date detection, drift warn & npm/python3 checks", async () => {
    // 1. Archive binary filter blocks docs/licenses/txt while keeping executables
    expect(isInstallableArchiveBinary("/tmp/extract/hc")).toBe(true);
    expect(isInstallableArchiveBinary("/tmp/extract/hc.exe")).toBe(true);
    expect(isInstallableArchiveBinary("/tmp/extract/README.md")).toBe(false);
    expect(isInstallableArchiveBinary("/tmp/extract/LICENSE")).toBe(false);
    expect(isInstallableArchiveBinary("/tmp/extract/LICENSE.txt")).toBe(false);
    expect(isInstallableArchiveBinary("/tmp/extract/CHANGELOG.md")).toBe(false);
    expect(isInstallableArchiveBinary("/tmp/extract/notes.txt")).toBe(false);
    expect(isInstallableArchiveBinary("/tmp/extract/.DS_Store")).toBe(false);

    // 2. resolveDefaultManifestPath resolves bundled manifest even when cwd is /tmp
    const resolvedManifest = resolveDefaultManifestPath({ cwd: tmpdir() });
    expect(resolvedManifest.endsWith("binary-manifest.json")).toBe(true);

    // 3. readInstalledNpmPackageVersion & syncManifestDependencies detect @anthropic-ai/sandbox-runtime up_to_date
    const dir = join(tmpdir(), `nous-doctor-sync-${Date.now()}`);
    const toolsDir = join(dir, "tools");
    const srtPkgDir = join(toolsDir, "node_modules", "@anthropic-ai", "sandbox-runtime");
    mkdirSync(srtPkgDir, { recursive: true });
    tempDirs.push(dir);

    writeFileSync(
      join(srtPkgDir, "package.json"),
      JSON.stringify({ name: "@anthropic-ai/sandbox-runtime", version: "0.0.44" }),
      "utf-8",
    );
    const readVer = readInstalledNpmPackageVersion("@anthropic-ai/sandbox-runtime", {
      npmToolsDir: toolsDir,
    });
    expect(readVer?.version).toBe("0.0.44");

    const customManifest = join(dir, "binary-manifest.json");
    writeFileSync(
      customManifest,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-28",
        standaloneBinaries: {},
        npmPackages: {
          "@anthropic-ai/sandbox-runtime": {
            version: "0.0.44",
            license: "Apache-2.0",
            role: "OS sandbox runtime",
          },
        },
      }),
      "utf-8",
    );

    const syncReport = await syncManifestDependencies({
      manifestPath: customManifest,
      npmToolsDir: toolsDir,
      dryRun: true,
    });
    const srtAction = syncReport.actions.find((a) => a.name === "@anthropic-ai/sandbox-runtime");
    expect(srtAction?.status).toBe("up_to_date");

    // 4. runDoctor includes npm (and python3 on Unix) checks
    const docReport = await runDoctor({ manifestPath: customManifest });
    expect(docReport.checks.some((c) => c.name === "npm")).toBe(true);
    if (process.platform !== "win32") {
      expect(docReport.checks.some((c) => c.name === "python3")).toBe(true);
    }
  }, 20_000);

  it("syncManifestDependencies reconciles package.json and uses --save (not --no-save), and readInstalledNpmPackageVersion falls back to global POSIX & Windows npm dirs", async () => {
    const dir = join(tmpdir(), `nous-doctor-save-global-${Date.now()}`);
    const toolsDir = join(dir, "tools");
    const siblingDir = join(toolsDir, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    const fakeBinDir = join(dir, "fake-bin");
    const argLogFile = join(dir, "npm-args.log");
    const pkgSeenFile = join(dir, "pkg-seen.json");
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });
    tempDirs.push(dir);

    // Pre-existing managed sibling package WITHOUT package.json
    writeFileSync(
      join(siblingDir, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.21.0" }),
      "utf-8",
    );

    // Mock npm executable that records argv and snapshots <toolsDir>/package.json at invocation time
    const fakeNpmPath = join(fakeBinDir, process.platform === "win32" ? "npm.cmd" : "npm");
    if (process.platform !== "win32") {
      writeFileSync(
        fakeNpmPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("10.9.0");
  process.exit(0);
}
if (args[0] === "install") {
  fs.writeFileSync(${JSON.stringify(argLogFile)}, JSON.stringify(args));
  const pkgPath = path.join(${JSON.stringify(toolsDir)}, "package.json");
  if (fs.existsSync(pkgPath)) {
    fs.writeFileSync(${JSON.stringify(pkgSeenFile)}, fs.readFileSync(pkgPath, "utf-8"));
  }
}
`,
        "utf-8",
      );
      chmodSync(fakeNpmPath, 0o755);
    }

    const customManifest = join(dir, "binary-manifest.json");
    writeFileSync(
      customManifest,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-29",
        standaloneBinaries: {},
        npmPackages: {
          "@agentclientprotocol/codex-acp": {
            version: "0.10.0",
            license: "Apache-2.0",
            role: "Codex ACP adapter",
          },
        },
      }),
      "utf-8",
    );

    // 1. Dry-run command MUST use --save (never --no-save)
    const dryReport = await syncManifestDependencies({
      manifestPath: customManifest,
      npmToolsDir: toolsDir,
      extraBinDirs: [fakeBinDir],
      dryRun: true,
      installNpmPackages: true,
    });
    const dryAction = dryReport.actions.find((a) => a.name === "@agentclientprotocol/codex-acp");
    expect(dryAction?.status).toBe("planned");
    expect(dryAction?.command).toContain("--save");
    expect(dryAction?.command).not.toContain("--no-save");

    // 2. Real install reconciles package.json BEFORE invoking npm --prefix <toolsDir> --save
    if (process.platform !== "win32") {
      const syncReport = await syncManifestDependencies({
        manifestPath: customManifest,
        npmToolsDir: toolsDir,
        extraBinDirs: [fakeBinDir],
        dryRun: false,
        installNpmPackages: true,
      });
      const installAction = syncReport.actions.find(
        (a) => a.name === "@agentclientprotocol/codex-acp",
      );
      expect(installAction?.status).toBe("installed");
      expect(installAction?.command).toContain("--save");
      expect(installAction?.command).not.toContain("--no-save");

      const capturedArgs = JSON.parse(readFileSync(argLogFile, "utf-8")) as string[];
      expect(capturedArgs).toEqual([
        "install",
        "--prefix",
        toolsDir,
        "--save",
        "@agentclientprotocol/codex-acp@0.10.0",
      ]);
      expect(existsSync(pkgSeenFile)).toBe(true);
      const manifestAtInvoke = JSON.parse(readFileSync(pkgSeenFile, "utf-8")) as {
        dependencies: Record<string, string>;
      };
      expect(manifestAtInvoke.dependencies["@agentclientprotocol/claude-agent-acp"]).toBe("0.21.0");
    }

    // 3. readInstalledNpmPackageVersion resolves global POSIX <binDir>/../lib/node_modules & Windows <binDir>/node_modules fallbacks
    const posixPrefix = join(dir, "posix-global");
    const posixBin = join(posixPrefix, "bin");
    const posixPkg = join(posixPrefix, "lib", "node_modules", "@agentclientprotocol", "codex-acp");
    mkdirSync(posixBin, { recursive: true });
    mkdirSync(posixPkg, { recursive: true });
    writeFileSync(
      join(posixPkg, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "0.9.5" }),
      "utf-8",
    );

    const posixHit = readInstalledNpmPackageVersion("@agentclientprotocol/codex-acp", {
      npmToolsDir: join(dir, "empty-tools"),
      extraBinDirs: [posixBin],
      pathEnv: "",
      execPath: join(dir, "no-node", "node"),
    });
    expect(posixHit).toEqual({ version: "0.9.5", path: posixPkg });

    const winGlobalDir = join(dir, "win-roaming-npm");
    const winPkg = join(winGlobalDir, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(winPkg, { recursive: true });
    writeFileSync(
      join(winPkg, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.20.4" }),
      "utf-8",
    );

    const winHit = readInstalledNpmPackageVersion("@agentclientprotocol/claude-agent-acp", {
      npmToolsDir: join(dir, "empty-tools"),
      extraBinDirs: [winGlobalDir],
      pathEnv: "",
      execPath: join(dir, "no-node", "node"),
    });
    expect(winHit).toEqual({ version: "0.20.4", path: winPkg });

    // Managed npmToolsDir still takes priority over global fallback when both exist
    const priorityHit = readInstalledNpmPackageVersion("@agentclientprotocol/claude-agent-acp", {
      npmToolsDir: toolsDir,
      extraBinDirs: [winGlobalDir],
      pathEnv: "",
      execPath: join(dir, "no-node", "node"),
    });
    expect(priorityHit).toEqual({ version: "0.21.0", path: siblingDir });
  }, 20_000);

  it("DesktopCuaBridge recycles wedged daemon on RPC timeout (preserving crash backoff) so next call spawns fresh PID", async () => {
    const dir = join(tmpdir(), `nous-cua-recycle-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    const counterFile = join(dir, "spawn-count.txt");
    const helperScript = join(dir, "wedged-helper.mjs");
    writeFileSync(
      helperScript,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";
const countFile = ${JSON.stringify(counterFile)};
const n = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) + 1 : 1;
writeFileSync(countFile, String(n), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "windows") {
    if (n === 1) {
      return; // Wedge first daemon instance!
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { windows: [] },
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\\n");
});
`,
      "utf-8",
    );

    const bridge = new DesktopCuaBridge({
      policy: { enabled: true },
      helperCommand: { command: process.execPath, args: [helperScript] },
      // Generous budget so cold-spawning Node.js + ESM parse + JSON-RPC roundtrip on call #2
      // never flakes under CI CPU contention, while call #1 still wedges until timeout & recycles.
      requestTimeoutMs: 1_500,
    });

    try {
      // First call wedges and times out -> recycles daemon immediately
      await expect(bridge.windows()).rejects.toMatchObject({
        name: "DesktopCuaError",
        code: "HELPER_UNAVAILABLE",
      });
      // Next call spawns fresh helper #2 and succeeds!
      const res = await bridge.windows();
      expect(res.windows).toEqual([]);
      expect(readFileSync(counterFile, "utf8").trim()).toBe("2");
      expect(bridge.getDaemonPid()).not.toBeNull();
    } finally {
      await bridge.dispose();
    }
  }, 15_000);

  it("BrowserBridge evicts dead leases (throwing BROWSER_LEASE_GONE), tracks touchedProfiles on dispose(), and invalidates activeTabBySession on navigateProfile without leaseId", async () => {
    const dir = join(tmpdir(), `nous-bb-hardening-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    let daemonAlive = true;
    const calls: string[][] = [];
    const bridge = new BrowserBridge({
      profilesDir: dir,
      executor: {
        async run(args) {
          calls.push(args);
          const cmdIdx = args.indexOf("--profile") >= 0 ? args.indexOf("--profile") + 2 : 2;
          const sub = args.slice(cmdIdx);
          if (sub[0] === "get" && sub[1] === "cdp-url") {
            if (!daemonAlive) {
              throw new Error("Browser not launched");
            }
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222" } }), stderr: "" };
          }
          if (sub[0] === "tab" && sub[1] === "list") {
            return { stdout: JSON.stringify({ success: true, data: { tabs: [] } }), stderr: "" };
          }
          if (sub[0] === "get" && sub[1] === "url") {
            if (!daemonAlive) throw new Error("Browser daemon disconnected");
            return { stdout: "https://example.com", stderr: "" };
          }
          if (!daemonAlive && sub[0] !== "close") {
            throw new Error("Browser daemon disconnected");
          }
          return { stdout: "ok", stderr: "" };
        },
      },
    });

    // 1. Acquire lease, then navigateProfile without leaseId -> invalidates activeTabBySession so next executeAction re-focuses tab
    const lease = await bridge.acquireTabLease({
      profileId: "work",
      sessionId: "sess_1",
      initialUrl: "https://example.com",
    });
    calls.length = 0;

    await bridge.navigateProfile({ profileId: "work", action: "open", url: "https://example.org" });
    calls.length = 0;

    await bridge.executeAction({ leaseId: lease.leaseId, action: "get_url" });
    // Must have re-focused the lease's tab because navigateProfile without leaseId invalidated activeTabBySession
    expect(calls.some((c) => c.includes("tab") && c.some((tok) => tok.startsWith("lease_")))).toBe(true);

    // 2. Kill Chrome daemon -> executeAction evicts dead leases and throws structured BROWSER_LEASE_GONE
    daemonAlive = false;
    let caught: unknown;
    try {
      await bridge.executeAction({ leaseId: lease.leaseId, action: "get_url" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrowserGuardError);
    expect((caught as BrowserGuardError).code).toBe("BROWSER_LEASE_GONE");
    expect(bridge.listLeases("work")).toHaveLength(0);

    // Subsequent call for the dead leaseId also throws BROWSER_LEASE_GONE
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "get_url" }),
    ).rejects.toMatchObject({ code: "BROWSER_LEASE_GONE" });

    // 3. Navigated-only profile (no lease) is tracked in touchedProfiles and closed on dispose()
    daemonAlive = true;
    await bridge.navigateProfile({ profileId: "nav-only", action: "open", url: "https://example.com" });
    calls.length = 0;
    await bridge.dispose();
    expect(
      calls.some((c) => c.includes("close") && c.some((tok) => tok.includes("nav-only"))),
    ).toBe(true);
  });

  it("InteractivePtyManager signals foreground process group with SIGWINCH on resize (Unix)", async (ctx) => {
    if (process.platform === "win32") {
      ctx.skip();
      return;
    }
    const ptyMgr = new InteractivePtyManager();
    const dir = join(tmpdir(), `nous-pty-winch-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    try {
      const info = ptyMgr.start({
        name: "winch-test",
        cwd: dir,
        command: [
          "python3",
          "-u",
          "-c",
          `import os, signal, sys, time
received = []
def handler(signum, frame):
    received.append(signum)
    print("GOT_SIGWINCH", flush=True)
signal.signal(signal.SIGWINCH, handler)
print("READY", flush=True)
deadline = time.monotonic() + 5
while time.monotonic() < deadline and not received:
    time.sleep(0.05)
`,
        ],
        cols: 80,
        rows: 24,
      });

      if (!info.isRealPty) {
        ctx.skip();
        return;
      }

      // Wait for READY
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !ptyMgr.getHistory("winch-test").includes("READY")) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(ptyMgr.getHistory("winch-test")).toContain("READY");

      ptyMgr.resize("winch-test", 120, 40);

      const winchDeadline = Date.now() + 4000;
      while (Date.now() < winchDeadline && !ptyMgr.getHistory("winch-test").includes("GOT_SIGWINCH")) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(ptyMgr.getHistory("winch-test")).toContain("GOT_SIGWINCH");
    } finally {
      await ptyMgr.dispose();
    }
  }, 15_000);
});
