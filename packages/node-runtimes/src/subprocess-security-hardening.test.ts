import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

const processTreeMocks = vi.hoisted(() => ({
  unwrapWindowsCommandShim: vi.fn(),
  findExecutableOnPath: vi.fn(),
}));

const sandboxMocks = vi.hoisted(() => ({
  prepareSandboxedCommand: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: childProcessMocks.execFile,
    spawn: childProcessMocks.spawn,
    spawnSync: childProcessMocks.spawnSync,
  };
});

vi.mock("./platform/process-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./platform/process-tree.js")>();
  return {
    ...actual,
    unwrapWindowsCommandShim: (...args: Parameters<typeof actual.unwrapWindowsCommandShim>) =>
      processTreeMocks.unwrapWindowsCommandShim(...args),
    findExecutableOnPath: (...args: Parameters<typeof actual.findExecutableOnPath>) =>
      processTreeMocks.findExecutableOnPath(...args),
  };
});

vi.mock("./sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sandbox.js")>();
  return {
    ...actual,
    prepareSandboxedCommand: (...args: Parameters<typeof actual.prepareSandboxedCommand>) =>
      sandboxMocks.prepareSandboxedCommand(...args),
  };
});

import * as actualProcessTree from "./platform/process-tree.js";
import { BrowserBridge } from "./browser-bridge.js";
import { invalidateCliVersionCache, probeLocalCliVersions } from "./cli-versions.js";
import { runDoctor, syncManifestDependencies } from "./doctor.js";
import { hostExec } from "./host-exec.js";
import { runSafeMobileSubprocess } from "./mobile-hot-driver.js";
import { probeLinuxUserSystemdAvailable } from "./platform/lifecycle.js";
import { probeClaudeManualOAuthQuota, probeNodeProviderQuota } from "./provider-quota.js";

const SECRET_ENV_FIXTURE = {
  FEISHU_APP_SECRET: "feishu-secret-do-not-leak",
  TELEGRAM_BOT_TOKEN: "tg-token-do-not-leak",
  GITHUB_TOKEN: "ghp_secret_do_not_leak",
  NOUS_API_TOKEN: "nous_api_secret_do_not_leak",
  OPENAI_API_KEY: "sk-openai-do-not-leak",
} as const;

function makeFakeChild(stdoutText = "", exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = 42424;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();

  queueMicrotask(() => {
    if (stdoutText) {
      child.stdout.write(stdoutText);
    }
    child.stdout.end();
    child.stderr.end();
    child.emit("close", exitCode, null);
  });
  return child;
}

function expectSecretsStripped(env: NodeJS.ProcessEnv | undefined): void {
  expect(env).toBeDefined();
  for (const key of Object.keys(SECRET_ENV_FIXTURE)) {
    expect(env?.[key], `secret ${key} must be stripped from subprocess env`).toBeUndefined();
  }
}

describe("Subprocess security & cross-OS correctness hardening", () => {
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const originalPlatform = process.platform;
  const originalFetch = globalThis.fetch;

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function setPlatform(plat: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { value: plat, configurable: true });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateCliVersionCache();

    for (const [key, val] of Object.entries(SECRET_ENV_FIXTURE)) {
      savedEnv[key] = process.env[key];
      process.env[key] = val;
    }

    processTreeMocks.unwrapWindowsCommandShim.mockImplementation((binPath: string) => ({
      command: binPath,
      argsPrefix: [],
    }));
    processTreeMocks.findExecutableOnPath.mockImplementation((name: string) => `/usr/bin/${name}`);
    childProcessMocks.execFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: Record<string, unknown>,
        cb?: (err: Error | null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const res = { stdout: "1.0.0\n", stderr: "" };
        if (typeof _opts === "function") {
          (_opts as unknown as (err: Error | null, result: { stdout: string; stderr: string }) => void)(
            null,
            res,
          );
        } else {
          cb?.(null, res);
        }
      },
    );
    childProcessMocks.spawnSync.mockReturnValue({
      status: 0,
      stdout: "running\n",
      stderr: "",
    });
    childProcessMocks.spawn.mockImplementation(() => makeFakeChild("ok\n", 0));
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(SECRET_ENV_FIXTURE)) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Task 1.1: doctor syncManifestDependencies strips secrets and sets shell:false + windowsHide:true for tar, unzip, and Windows powershell", async () => {
    const dir = makeTempDir("nous-doc-env-");
    const installBinDir = join(dir, "bin");
    mkdirSync(installBinDir, { recursive: true });

    const payload = Buffer.from("fake-archive-bytes", "utf-8");
    const sha256 = createHash("sha256").update(payload).digest("hex");

    const runArchiveCase = async (
      archiveName: string,
      platform: NodeJS.Platform,
      expectedCmd: string,
    ) => {
      childProcessMocks.execFile.mockClear();
      setPlatform(platform);
      const targetKey = platform === "win32" ? "windows-x86_64" : "linux-x86_64";
      const manifestPath = join(dir, `manifest-${archiveName}.json`);
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-12-22T05:18:00Z",
          standaloneBinaries: {
            "herdr-core": {
              version: "1.2.3",
              license: "Apache-2.0",
              role: "Test binary",
              targets: {
                [targetKey]: {
                  url: `https://example.invalid/releases/${archiveName}`,
                  sha256,
                },
              },
            },
          },
          npmPackages: {},
        }),
        "utf-8",
      );

      globalThis.fetch = vi.fn(async () => new Response(payload, { status: 200 })) as unknown as typeof fetch;

      await syncManifestDependencies({
        manifestPath,
        installBinDir,
        platformOverride: platform === "win32" ? "win32" : "linux",
        archOverride: "x64",
      });

      const call = childProcessMocks.execFile.mock.calls.find((c) => c[0] === expectedCmd);
      expect(call, `expected execFile call for ${expectedCmd}`).toBeDefined();
      const opts = call![2] as { env?: NodeJS.ProcessEnv; shell?: boolean; windowsHide?: boolean };
      expect(opts.shell).toBe(false);
      expect(opts.windowsHide).toBe(true);
      expectSecretsStripped(opts.env);
    };

    await runArchiveCase("tool.tar.gz", "linux", "tar");
    await runArchiveCase("tool.zip", "linux", "unzip");
    await runArchiveCase("tool-win.zip", "win32", "powershell");
  });

  it("Task 1.2: probeLinuxUserSystemdAvailable strips secrets and sets shell:false + windowsHide:true on systemctl", () => {
    setPlatform("linux");
    const ok = probeLinuxUserSystemdAvailable();
    expect(ok).toBe(true);

    expect(childProcessMocks.spawnSync).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = childProcessMocks.spawnSync.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; shell?: boolean; windowsHide?: boolean },
    ];
    expect(cmd).toContain("systemctl");
    expect(args).toEqual(["--user", "is-system-running"]);
    expect(opts.shell).toBe(false);
    expect(opts.windowsHide).toBe(true);
    expectSecretsStripped(opts.env);
  });

  it("Task 1.3: readLocalClaudeOAuthCredential strips secrets and sets shell:false + windowsHide:true on macOS security lookup", async () => {
    setPlatform("darwin");
    const fakeHome = makeTempDir("nous-claude-keychain-");
    childProcessMocks.execFile.mockImplementation(
      (
        cmd: string,
        _args: string[],
        _opts: Record<string, unknown>,
        cb?: (err: Error | null, result: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === "security") {
          cb?.(null, {
            stdout: JSON.stringify({ claudeAiOauth: { accessToken: "oauth-test-token" } }),
            stderr: "",
          });
          return;
        }
        cb?.(null, { stdout: "", stderr: "" });
      },
    );

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          five_hour: { utilization: 10, resets_at: "2027-01-01T05:00:00Z" },
        }),
        { status: 200 },
      ),
    );

    const reading = await probeClaudeManualOAuthQuota({
      nodeId: "node-mac-1",
      now: () => 1_700_000_000_000,
      lookupExecutable: () => null,
      execCli: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
      spawnProcess: childProcessMocks.spawn as unknown as typeof import("node:child_process").spawn,
      fetchImpl: fetchMock as unknown as typeof fetch,
      homeDir: fakeHome,
    });

    expect(reading.status).toBe("ok");
    const securityCall = childProcessMocks.execFile.mock.calls.find((c) => c[0] === "security");
    expect(securityCall).toBeDefined();
    const opts = securityCall![2] as { env?: NodeJS.ProcessEnv; shell?: boolean; windowsHide?: boolean };
    expect(opts.shell).toBe(false);
    expect(opts.windowsHide).toBe(true);
    expectSecretsStripped(opts.env);
  });

  it("Task 3.1/3.2: hostExec forwards unwrapWindowsCommandShim().extraEnv (with caller override precedence) and runs prepared.cleanup() on synchronous spawn throw", async () => {
    const cwd = makeTempDir("nous-hostexec-");
    processTreeMocks.unwrapWindowsCommandShim.mockReturnValue({
      command: "C:\\Apps\\ElectronApp.exe",
      argsPrefix: ["C:\\Apps\\resources\\cli.js"],
      extraEnv: { ELECTRON_RUN_AS_NODE: "1", SHIM_FLAG: "from-shim" },
    });

    await hostExec({
      command: "C:\\Apps\\agy.cmd",
      args: ["--version"],
      cwd,
      env: { SHIM_FLAG: "from-caller" },
    });

    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1);
    const [spawnCmd, spawnArgs, spawnOpts] = childProcessMocks.spawn.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; windowsHide?: boolean; shell?: boolean },
    ];
    expect(spawnCmd).toBe("C:\\Apps\\ElectronApp.exe");
    expect(spawnArgs).toEqual(["C:\\Apps\\resources\\cli.js", "--version"]);
    expect(spawnOpts.shell).toBe(false);
    expect(spawnOpts.windowsHide).toBe(true);
    expect(spawnOpts.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(spawnOpts.env?.SHIM_FLAG).toBe("from-caller");
    expectSecretsStripped(spawnOpts.env);

    // Synchronous spawn() throw MUST call prepared.cleanup() before rethrowing!
    const cleanupSpy = vi.fn();
    sandboxMocks.prepareSandboxedCommand.mockReturnValue({
      executable: "C:\\Apps\\agy.cmd",
      args: ["--version"],
      cleanup: cleanupSpy,
      sandboxed: true,
    });
    childProcessMocks.spawn.mockImplementationOnce(() => {
      throw new Error("synthetic synchronous spawn EINVAL");
    });

    await expect(
      hostExec({
        command: "C:\\Apps\\agy.cmd",
        args: ["--version"],
        cwd,
        sandbox: { allowWriteDirs: [cwd], cwd },
      }),
    ).rejects.toThrow(/synthetic synchronous spawn EINVAL/);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it("Task 3.2: forwards unwrapWindowsCommandShim().extraEnv in browser-bridge, doctor, cli-versions, and provider-quota", async () => {
    processTreeMocks.unwrapWindowsCommandShim.mockImplementation((binPath: string) => ({
      command: binPath,
      argsPrefix: ["shim-entry.js"],
      extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
    }));

    // 1. BrowserBridge.runAgentBrowserProcess
    const profilesDir = makeTempDir("nous-browser-shim-");
    childProcessMocks.spawn.mockImplementationOnce(() => makeFakeChild('{"ok":true}\n', 0));
    const bridge = new BrowserBridge({
      profilesDir,
      binaryPath: "/fake/agent-browser.cmd",
    });
    await (
      bridge as unknown as {
        runAgentBrowserProcess: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
      }
    ).runAgentBrowserProcess(["--version"]);
    const browserSpawnOpts = childProcessMocks.spawn.mock.calls.at(-1)?.[2] as {
      env?: NodeJS.ProcessEnv;
      windowsHide?: boolean;
    };
    expect(browserSpawnOpts.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(browserSpawnOpts.windowsHide).toBe(true);
    expectSecretsStripped(browserSpawnOpts.env);

    // 2. doctor probeVersion (via runDoctor)
    childProcessMocks.execFile.mockClear();
    const docDir = makeTempDir("nous-doctor-shim-");
    const manifestPath = join(docDir, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-22T05:18:00Z",
        standaloneBinaries: {
          "herdr-core": {
            version: "1.0.0",
            license: "Apache-2.0",
            role: "Test binary",
            targets: {},
          },
        },
        npmPackages: {},
      }),
      "utf-8",
    );
    await runDoctor({ manifestPath });
    const doctorCall = childProcessMocks.execFile.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes("shim-entry.js"),
    );
    expect(doctorCall).toBeDefined();
    const doctorOpts = doctorCall![2] as { env?: NodeJS.ProcessEnv; windowsHide?: boolean };
    expect(doctorOpts.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(doctorOpts.windowsHide).toBe(true);
    expectSecretsStripped(doctorOpts.env);

    // 3. cli-versions defaultExecCli (via probeLocalCliVersions)
    childProcessMocks.execFile.mockClear();
    await probeLocalCliVersions({
      force: true,
      lookupExecutable: (name: string) => (name === "agy" ? "/fake/agy.cmd" : null),
      resolveRealPath: (p: string) => p,
      statFile: () => ({ mtimeMs: 1000, size: 100 }),
    });
    const cliCall = childProcessMocks.execFile.mock.calls.find((c) => c[0] === "/fake/agy.cmd");
    expect(cliCall).toBeDefined();
    const cliOpts = cliCall![2] as { env?: NodeJS.ProcessEnv; windowsHide?: boolean };
    expect(cliOpts.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(cliOpts.windowsHide).toBe(true);
    expectSecretsStripped(cliOpts.env);

    // 4. provider-quota defaultExecQuotaCli (via probeNodeProviderQuota with Agy adapter)
    childProcessMocks.execFile.mockClear();
    childProcessMocks.execFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: Record<string, unknown>,
        cb?: (err: Error | null, result: { stdout: string; stderr: string }) => void,
      ) => {
        cb?.(null, { stdout: JSON.stringify({ planType: "Pro", buckets: [] }), stderr: "" });
      },
    );
    await probeNodeProviderQuota({
      nodeId: "node-quota-shim",
      lookupExecutable: (name) => (name === "agy" ? "/fake/agy-quota.cmd" : null),
      resolveRealPath: (p) => p,
      statBinary: () => ({ mtimeMs: 1000, size: 100 }),
    });
    const quotaCall = childProcessMocks.execFile.mock.calls.find(
      (c) => c[0] === "/fake/agy-quota.cmd",
    );
    expect(quotaCall).toBeDefined();
    const quotaOpts = quotaCall![2] as { env?: NodeJS.ProcessEnv; windowsHide?: boolean };
    expect(quotaOpts.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(quotaOpts.windowsHide).toBe(true);
    expectSecretsStripped(quotaOpts.env);
  });

  it("Task 3.3: runSafeMobileSubprocess sets detached: (platform !== 'win32') and windowsHide: true", async () => {
    setPlatform("linux");
    childProcessMocks.spawn.mockImplementationOnce(() => makeFakeChild("ok\n", 0));
    await runSafeMobileSubprocess("adb", ["devices"]);
    const posixOpts = childProcessMocks.spawn.mock.calls.at(-1)?.[2] as {
      detached?: boolean;
      windowsHide?: boolean;
      shell?: boolean;
    };
    expect(posixOpts.detached).toBe(true);
    expect(posixOpts.windowsHide).toBe(true);
    expect(posixOpts.shell).toBe(false);

    setPlatform("win32");
    childProcessMocks.spawn.mockImplementationOnce(() => makeFakeChild("ok\n", 0));
    await runSafeMobileSubprocess("adb.exe", ["devices"]);
    const winOpts = childProcessMocks.spawn.mock.calls.at(-1)?.[2] as {
      detached?: boolean;
      windowsHide?: boolean;
      shell?: boolean;
    };
    expect(winOpts.detached).toBe(false);
    expect(winOpts.windowsHide).toBe(true);
    expect(winOpts.shell).toBe(false);

    // Ensure real sanitizeSubprocessEnv export remains intact
    expect(actualProcessTree.sanitizeSubprocessEnv(SECRET_ENV_FIXTURE)).toEqual({});
  });
});
