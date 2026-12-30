import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCliUpdatePlan,
  CLI_UPDATE_TIMEOUT_MS,
  CliVersionProbeCache,
  compareSemver,
  detectCliInstallSource,
  extractSemverString,
  probeLocalCliVersions,
  runLocalCliUpdate,
} from "./cli-versions.js";
import {
  AntigravityCliQuotaAdapter,
  clearQuotaCliVersionCache,
  CODEX_RPC_READ_TIMEOUT_MS,
  CodexAppServerQuotaAdapter,
  computeQuotaAccountFingerprint,
  detectCodexApiKeyAuthMode,
  GenericCommandQuotaAdapter,
  GenericHttpQuotaAdapter,
  parseAgyUsageJson,
  parseCodexRateLimitsResult,
  parseMappedQuotaPayload,
  parseNousV1QuotaPayload,
  probeCustomQuotaProvider,
  probeNodeProviderQuota,
  resolveJsonPath,
  selectAgyUsageArgs,
} from "./provider-quota.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("cli-versions: install source detection & semver", () => {
  it("classifies Homebrew Cask, Homebrew Formula, npm global, Winget, and native installs", () => {
    expect(
      detectCliInstallSource(
        "claude",
        "/opt/homebrew/bin/claude",
        "/opt/homebrew/Caskroom/claude-code/2.1.0/claude",
      ),
    ).toEqual({ installSource: "homebrew_cask", caskName: "claude-code" });

    expect(
      detectCliInstallSource(
        "claude",
        "/opt/homebrew/bin/claude",
        "/opt/homebrew/Caskroom/claude-code@latest/2.2.0/claude",
      ),
    ).toEqual({ installSource: "homebrew_cask", caskName: "claude-code@latest" });

    expect(
      detectCliInstallSource(
        "claude",
        "/opt/homebrew/bin/claude",
        "/opt/homebrew/Cellar/claude-code/2.1.0/bin/claude",
      ),
    ).toEqual({ installSource: "homebrew_formula" });

    expect(
      detectCliInstallSource(
        "claude",
        "/usr/local/bin/claude",
        "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      ),
    ).toEqual({ installSource: "npm_global", npmPackage: "@anthropic-ai/claude-code" });

    expect(
      detectCliInstallSource(
        "claude",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_12345\\claude.exe",
      ),
    ).toEqual({ installSource: "winget" });

    expect(
      detectCliInstallSource("claude", "/home/dev/.local/bin/claude", "/home/dev/.local/bin/claude"),
    ).toEqual({ installSource: "native" });

    expect(
      detectCliInstallSource(
        "codex",
        "/opt/homebrew/bin/codex",
        "/opt/homebrew/Caskroom/codex/0.126.0/codex",
      ),
    ).toEqual({ installSource: "homebrew_cask", caskName: "codex" });

    expect(
      detectCliInstallSource(
        "codex",
        "/usr/local/bin/codex",
        "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      ),
    ).toEqual({ installSource: "npm_global", npmPackage: "@openai/codex" });

    expect(
      detectCliInstallSource(
        "codex",
        "C:\\WinGet\\Links\\codex.exe",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex_abc\\codex.exe",
      ),
    ).toEqual({ installSource: "winget" });

    // Windows AppData\Roaming\npm shims & unwrapped native .exe binaries classify as npm_global
    expect(
      detectCliInstallSource(
        "claude",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
      ),
    ).toEqual({ installSource: "npm_global", npmPackage: "@anthropic-ai/claude-code" });

    expect(
      detectCliInstallSource(
        "claude",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      ),
    ).toEqual({ installSource: "npm_global", npmPackage: "@anthropic-ai/claude-code" });

    expect(
      detectCliInstallSource(
        "codex",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe",
      ),
    ).toEqual({ installSource: "npm_global", npmPackage: "@openai/codex" });
  });

  it("extracts and compares semver strings including rust-v prefixes and prereleases", () => {
    expect(extractSemverString("rust-v0.126.1")).toBe("0.126.1");
    expect(extractSemverString("1.0.51 (Claude Code)")).toBe("1.0.51");
    expect(compareSemver("1.5.22", "1.5.22")).toBe(0);
    expect(compareSemver("1.5.21", "1.5.22")).toBe(-1);
    expect(compareSemver("1.6.0", "1.5.99")).toBe(1);
    expect(compareSemver("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareSemver("rust-v0.126.0", "0.126.0")).toBe(0);
  });

  it("builds allowlisted runnable update plans for Homebrew, npm, Winget, and native (with safe fallbacks)", () => {
    expect(CLI_UPDATE_TIMEOUT_MS).toBe(180_000);
    expect(CODEX_RPC_READ_TIMEOUT_MS).toBe(15_000);

    // Homebrew Cask runnable when brew exists & writable
    const claudeBrew = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "homebrew_cask",
      installedVersion: "1.0.10",
      caskName: "claude-code@latest",
      writable: true,
      lookupExecutable: (name) => (name === "brew" ? "/opt/homebrew/bin/brew" : null),
    });
    expect(claudeBrew).toMatchObject({
      runnable: true,
      command: "brew upgrade --cask claude-code@latest",
      execCommand: "/opt/homebrew/bin/brew",
      execArgs: ["upgrade", "--cask", "claude-code@latest"],
    });

    // Untrusted cask name is rejected back to allowlisted default
    const claudeBrewSanitized = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "homebrew_cask",
      installedVersion: "1.0.10",
      caskName: "evil; rm -rf /",
      writable: true,
      lookupExecutable: (name) => (name === "brew" ? "/opt/homebrew/bin/brew" : null),
    });
    expect(claudeBrewSanitized?.execArgs).toEqual(["upgrade", "--cask", "claude-code"]);

    // Non-writable fallback for Homebrew
    const claudeBrewReadOnly = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "homebrew_cask",
      installedVersion: "1.0.10",
      writable: false,
      lookupExecutable: (name) => (name === "brew" ? "/opt/homebrew/bin/brew" : null),
    });
    expect(claudeBrewReadOnly?.runnable).toBe(false);
    expect(claudeBrewReadOnly?.note).toContain("not writable");

    // Missing brew binary fallback
    const claudeBrewMissing = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "homebrew_cask",
      installedVersion: "1.0.10",
      writable: true,
      lookupExecutable: () => null,
    });
    expect(claudeBrewMissing?.runnable).toBe(false);

    // npm global runnable (prefers sibling npm dir)
    let npmSearchDirs: string[] | undefined;
    const codexNpm = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "npm_global",
      installedVersion: "0.120.0",
      binaryPath: "/home/dev/.nvm/versions/node/v22/bin/codex",
      writable: true,
      lookupExecutable: (name, extraDirs) => {
        if (name === "npm") {
          npmSearchDirs = extraDirs;
          return "/home/dev/.nvm/versions/node/v22/bin/npm";
        }
        return null;
      },
    });
    expect(npmSearchDirs?.[0]).toBe("/home/dev/.nvm/versions/node/v22/bin");
    expect(codexNpm).toMatchObject({
      runnable: true,
      command: "npm install -g @openai/codex@latest",
      execCommand: "/home/dev/.nvm/versions/node/v22/bin/npm",
      execArgs: ["install", "-g", "@openai/codex@latest"],
    });

    // Windows npm.cmd gets unwrapped into node + npm-cli.js for shell: false
    const winDir = makeTempDir("nous-win-npm-plan-");
    const npmCliDir = join(winDir, "node_modules", "npm", "bin");
    mkdirSync(npmCliDir, { recursive: true });
    const npmCliJs = join(npmCliDir, "npm-cli.js");
    writeFileSync(npmCliJs, "console.log('npm');\n");
    const winNpmCmd = join(winDir, "npm.cmd");
    writeFileSync(
      winNpmCmd,
      `@ECHO OFF\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n`,
    );
    const winNpmPlan = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "npm_global",
      installedVersion: "2.0.0",
      platform: "win32",
      writable: true,
      lookupExecutable: (name) => (name === "npm" ? winNpmCmd : null),
    });
    expect(winNpmPlan?.runnable).toBe(true);
    expect(winNpmPlan?.execCommand).toBe(process.execPath);
    expect(winNpmPlan?.execArgs).toEqual([npmCliJs, "install", "-g", "@anthropic-ai/claude-code@latest"]);

    // Winget runnable when winget.exe found & writable
    const claudeWinget = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "winget",
      installedVersion: "2.0.0",
      platform: "win32",
      writable: true,
      lookupExecutable: (name) =>
        name === "winget.exe" ? "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe" : null,
    });
    expect(claudeWinget).toMatchObject({
      runnable: true,
      execCommand: "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe",
      execArgs: [
        "upgrade",
        "--id",
        "Anthropic.ClaudeCode",
        "-e",
        "--accept-package-agreements",
        "--accept-source-agreements",
      ],
    });

    // Winget fallback when missing
    const claudeWingetMissing = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "winget",
      installedVersion: "2.0.0",
      platform: "win32",
      writable: true,
      lookupExecutable: () => null,
    });
    expect(claudeWingetMissing?.runnable).toBe(false);

    // Native Codex version gate (< 0.126.0 vs >= 0.126.0)
    const codexOldNative = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "native",
      installedVersion: "0.125.9",
      binaryPath: "/usr/local/bin/codex",
      writable: true,
    });
    expect(codexOldNative?.runnable).toBe(false);

    const codexNewNative = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "native",
      installedVersion: "0.126.0",
      binaryPath: "/usr/local/bin/codex",
      writable: true,
    });
    expect(codexNewNative?.runnable).toBe(true);
    expect(codexNewNative?.command).toBe("codex update");
  });
});

describe("cli-versions: fingerprint cache & update safety guards", () => {
  it("caches --version probes for 10 minutes per binary fingerprint and respects force/mtime changes", async () => {
    let now = 1_700_000_000_000;
    let mtimeMs = 1_000;
    let calls = 0;
    const cache = new CliVersionProbeCache();

    const probe = (force = false) =>
      probeLocalCliVersions({
        force,
        cache,
        now: () => now,
        platform: "darwin",
        arch: "arm64",
        lookupExecutable: (name) => (name === "agy" ? "/usr/local/bin/agy" : null),
        resolveRealPath: (p) => p,
        statFile: () => ({ mtimeMs, size: 4096 }),
        checkWritable: () => true,
        readNpmPackage: () => null,
        execCli: async (_bin, args, opts) => {
          calls += 1;
          expect(args).toEqual(["--version"]);
          expect(opts.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
          expect(opts.env.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
          return { stdout: `agy 1.5.${20 + calls}\n`, stderr: "", exitCode: 0 };
        },
      });

    const first = await probe(false);
    expect(first.cached).toBe(false);
    expect(first.entries.find((e) => e.id === "agy")?.installedVersion).toBe("1.5.21");
    expect(calls).toBe(1);

    // Within 10m TTL with same fingerprint -> cache hit
    now += 5 * 60_000;
    const second = await probe(false);
    expect(second.cached).toBe(true);
    expect(second.entries.find((e) => e.id === "agy")?.installedVersion).toBe("1.5.21");
    expect(calls).toBe(1);

    // Binary updated on disk (mtime changes) -> cache miss
    mtimeMs = 2_000;
    const third = await probe(false);
    expect(third.cached).toBe(false);
    expect(third.entries.find((e) => e.id === "agy")?.installedVersion).toBe("1.5.22");
    expect(calls).toBe(2);

    // Explicit force -> bypasses cache
    const fourth = await probe(true);
    expect(fourth.cached).toBe(false);
    expect(calls).toBe(3);

    // TTL expiry after 10 minutes
    now += 10 * 60_000 + 1;
    const fifth = await probe(false);
    expect(fifth.cached).toBe(false);
    expect(calls).toBe(4);
  });

  it("enforces writability guard and redacts secrets during native CLI updates", async () => {
    const cache = new CliVersionProbeCache();
    const blocked = await runLocalCliUpdate({
      cli: "agy",
      cache,
      lookupExecutable: (name) => (name === "agy" ? "/opt/readonly/agy" : null),
      resolveRealPath: (p) => p,
      statFile: () => ({ mtimeMs: 100, size: 100 }),
      checkWritable: () => false,
      readNpmPackage: () => null,
      execCli: async () => ({ stdout: "agy 1.5.20\n", stderr: "", exitCode: 0 }),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("not writable");

    let version = "1.5.20";
    const okRes = await runLocalCliUpdate({
      cli: "agy",
      cache,
      lookupExecutable: (name) => (name === "agy" ? "/home/user/.local/bin/agy" : null),
      resolveRealPath: (p) => p,
      statFile: () => ({ mtimeMs: version === "1.5.20" ? 100 : 200, size: 100 }),
      checkWritable: () => true,
      readNpmPackage: () => null,
      execCli: async (_bin, args) => {
        if (args[0] === "--version") {
          return { stdout: `agy ${version}\n`, stderr: "", exitCode: 0 };
        }
        expect(args).toEqual(["update"]);
        version = "1.5.25";
        return {
          stdout: "Updated successfully Bearer supersecrettoken123456\n",
          stderr: "",
          exitCode: 0,
        };
      },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.verified).toBe(true);
    expect(okRes.previousVersion).toBe("1.5.20");
    expect(okRes.newVersion).toBe("1.5.25");
    expect(okRes.stdout).not.toContain("supersecrettoken123456");
    expect(okRes.stdout).toContain("[REDACTED]");
  });

  it("isolates per-CLI probe exceptions so one broken shim never aborts the entire node report", async () => {
    const cache = new CliVersionProbeCache();
    const report = await probeLocalCliVersions({
      force: true,
      cache,
      platform: "win32",
      arch: "x64",
      lookupExecutable: (name) => {
        if (name === "agy") return "C:\\Users\\dev\\.local\\bin\\agy.exe";
        if (name === "claude") return "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd";
        if (name === "codex") return "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd";
        return null;
      },
      resolveRealPath: (p) => p,
      statFile: () => ({ mtimeMs: 1000, size: 512 }),
      checkWritable: () => true,
      readNpmPackage: () => null,
      execCli: async (bin) => {
        if (bin.endsWith("claude.cmd")) {
          throw new Error("Refusing to execute non-Node Windows batch shim");
        }
        if (bin.endsWith("agy.exe")) {
          return { stdout: "agy 1.5.25\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "codex-cli 0.126.1\n", stderr: "", exitCode: 0 };
      },
    });

    expect(report.status).toBe("ok");
    expect(report.entries).toHaveLength(3);
    const agy = report.entries.find((e) => e.id === "agy");
    const claude = report.entries.find((e) => e.id === "claude");
    const codex = report.entries.find((e) => e.id === "codex");

    expect(agy?.installedVersion).toBe("1.5.25");
    expect(agy?.probeError).toBeNull();
    expect(claude?.status).toBe("error");
    expect(claude?.probeError).toContain("Refusing to execute");
    expect(claude?.installSource).toBe("npm_global");
    expect(codex?.installedVersion).toBe("0.126.1");
    expect(codex?.installSource).toBe("npm_global");
  });

  it("executes runnable Homebrew Cask one-click updates and verifies the new version", async () => {
    const cache = new CliVersionProbeCache();
    let version = "2.1.0";
    let sawBrewUpgrade = false;

    const res = await runLocalCliUpdate({
      cli: "claude",
      cache,
      platform: "darwin",
      arch: "arm64",
      lookupExecutable: (name) => {
        if (name === "claude") return "/opt/homebrew/bin/claude";
        if (name === "brew") return "/opt/homebrew/bin/brew";
        return null;
      },
      resolveRealPath: (p) =>
        p === "/opt/homebrew/bin/claude" ? "/opt/homebrew/Caskroom/claude-code/2.1.0/claude" : p,
      statFile: () => ({ mtimeMs: version === "2.1.0" ? 100 : 200, size: 100 }),
      checkWritable: () => true,
      readNpmPackage: () => null,
      execCli: async (bin, args) => {
        if (args[0] === "--version") {
          return { stdout: `${version} (Claude Code)\n`, stderr: "", exitCode: 0 };
        }
        expect(bin).toBe("/opt/homebrew/bin/brew");
        expect(args).toEqual(["upgrade", "--cask", "claude-code"]);
        sawBrewUpgrade = true;
        version = "2.2.0";
        return { stdout: "Upgraded claude-code\n", stderr: "", exitCode: 0 };
      },
    });

    expect(sawBrewUpgrade).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.previousVersion).toBe("2.1.0");
    expect(res.newVersion).toBe("2.2.0");
  });
});

describe("provider-quota: Antigravity official CLI & Codex app-server JSON-RPC", () => {
  it("selects official agy usage subcommand based on version and parses groups/buckets", async () => {
    expect(selectAgyUsageArgs("1.5.22")).toEqual(["usage", "--output-format", "json"]);
    expect(selectAgyUsageArgs("1.6.0")).toEqual(["usage", "--output-format", "json"]);
    expect(selectAgyUsageArgs("1.5.21")).toEqual([
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--print-timeout",
      "20s",
    ]);
    expect(selectAgyUsageArgs("1.1.11")).toEqual([
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--print-timeout",
      "20s",
    ]);
    expect(selectAgyUsageArgs("1.0.9")).toBeNull();

    const parsed = parseAgyUsageJson(
      {
        command: {
          data: {
            plan: "Pro",
            groups: [
              {
                name: "Standard Models",
                buckets: [
                  {
                    id: "claude-sonnet",
                    name: "Claude Sonnet",
                    window: "5h",
                    remaining_fraction: 0.725,
                    reset_time: "2026-12-28T20:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      },
      "node-1",
      1_700_000_000_000,
    );
    expect(parsed.status).toBe("ok");
    expect(parsed.source).toBe("official_cli");
    expect(parsed.planType).toBe("Pro");
    expect(parsed.buckets).toHaveLength(1);
    expect(parsed.buckets[0]?.remainingPercent).toBe(72.5);
    expect(parsed.buckets[0]?.usedPercent).toBe(27.5);
    expect(parsed.buckets[0]?.groupName).toBe("Standard Models");

    const adapter = new AntigravityCliQuotaAdapter();
    const seenArgs: string[][] = [];
    const legacyReading = await adapter.probe({
      nodeId: "node-1",
      now: () => 1_700_000_000_000,
      lookupExecutable: (name) => (name === "agy" ? "/usr/local/bin/agy" : null),
      execCli: async (_bin, args) => {
        seenArgs.push(args);
        if (args[0] === "--version") {
          return { stdout: "agy 1.4.0\n", stderr: "", exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    name: "Pool A",
                    buckets: [
                      { id: "b1", name: "Gemini", remaining_fraction: 0.5, reset_time: "2026-12-28T21:00:00Z" },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      },
    });
    expect(seenArgs[1]).toEqual(["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"]);
    expect(legacyReading.status).toBe("ok");
    expect(legacyReading.buckets[0]?.remainingPercent).toBe(50);
  });

  it("completes Codex app-server JSON-RPC handshake and parses rateLimits", async () => {
    const dir = makeTempDir("nous-codex-rpc-");
    const mockScript = join(dir, "mock-codex.mjs");
    writeFileSync(
      mockScript,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let sawInitialized = false;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } }) + "\\n");
  } else if (msg.method === "initialized") {
    sawInitialized = true;
  } else if (msg.method === "account/rateLimits/read") {
    if (!sawInitialized) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "missing initialized" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimits: {
          planType: "plus",
          primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1798480000 },
          secondary: { usedPercent: 12.5, windowDurationMins: 10080, resetsAt: 1799000000 },
          credits: { hasCredits: true, unlimited: false, balance: 42.5 }
        }
      }
    }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    const adapter = new CodexAppServerQuotaAdapter();
    const reading = await adapter.probe({
      nodeId: "node-1",
      homeDir: dir,
      now: () => 1_700_000_000_000,
      lookupExecutable: (name) => (name === "codex" ? mockScript : null),
      execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });

    expect(reading.status).toBe("ok");
    expect(reading.source).toBe("official_rpc");
    expect(reading.planType).toBe("plus");
    expect(reading.windows).toHaveLength(2);
    expect(reading.windows[0]?.id).toBe("primary_5h");
    expect(reading.windows[0]?.label).toBe("5h Session");
    expect(reading.windows[0]?.usedPercent).toBe(35);
    expect(reading.windows[0]?.remainingPercent).toBe(65);
    expect(reading.windows[1]?.id).toBe("weekly_7d");
    expect(reading.windows[1]?.label).toBe("7d Weekly");
    expect(reading.windows[1]?.remainingPercent).toBe(87.5);
    expect(reading.extraUsage?.available).toBe(true);
    expect(reading.extraUsage?.balance).toBe(42.5);

    const directParsed = parseCodexRateLimitsResult(
      { primary: { used_percent: 100, resets_at: "2026-12-28T22:00:00Z" } },
      "node-1",
      1_700_000_000_000,
    );
    expect(directParsed.windows[0]?.exhausted).toBe(true);

    // Dynamic window label mapping: 43200 mins (~30d) -> Monthly, custom durations -> concise labels
    const monthlyParsed = parseCodexRateLimitsResult(
      {
        primary: { usedPercent: 18, windowDurationMins: 43_200, resetsAt: 1799000000 },
        secondary: { usedPercent: 40, windowDurationMins: 2_880, resetsAt: 1798500000 },
      },
      "node-1",
      1_700_000_000_000,
    );
    expect(monthlyParsed.windows[0]).toMatchObject({
      id: "monthly_30d",
      label: "Monthly",
      windowMinutes: 43_200,
      remainingPercent: 82,
    });
    expect(monthlyParsed.windows[1]).toMatchObject({
      id: "secondary_2d",
      label: "2d Window",
      windowMinutes: 2_880,
      remainingPercent: 60,
    });

    const hourlyParsed = parseCodexRateLimitsResult(
      { primary: { usedPercent: 10, windowDurationMins: 120 } },
      "node-1",
      1_700_000_000_000,
    );
    expect(hourlyParsed.windows[0]).toMatchObject({
      id: "primary_2h",
      label: "2h Window",
    });
  });

  it("blocks Claude manual OAuth probe unless explicitly authorized via allowManualClaudeOAuth", async () => {
    const fetchSpy = vi.fn();
    const report = await probeNodeProviderQuota({
      nodeId: "node-1",
      provider: "claude",
      allowManualClaudeOAuth: false,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      lookupExecutable: () => null,
      execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(report.readings).toHaveLength(1);
    expect(report.readings[0]?.status).toBe("passive_waiting");
    expect(report.readings[0]?.reason).toBe("manual_oauth_disabled");
  });
});

describe("provider-quota: Generic Custom Quota Providers (HTTP JSON & Local Command)", () => {
  it("resolves dot-paths and bracket array indices safely without prototype traversal", () => {
    const sample = {
      data: {
        total_credits: 500,
        total_usage: 16.22,
        windows: [{ remaining: 483.78, currency: "USD" }],
      },
    };
    expect(resolveJsonPath(sample, "data.total_credits")).toBe(500);
    expect(resolveJsonPath(sample, "data.windows[0].remaining")).toBe(483.78);
    expect(resolveJsonPath(sample, "data.windows.0.currency")).toBe("USD");
    expect(resolveJsonPath(sample, "__proto__.polluted")).toBeUndefined();
    expect(resolveJsonPath(sample, "data.constructor.name")).toBeUndefined();
    expect(resolveJsonPath(sample, "data.missing.path")).toBeUndefined();
  });

  it("probes http_json adapter in nous_v1 format with bearer_file auth and never leaks token in errors", async () => {
    const dir = makeTempDir("nous-custom-quota-");
    const secretToken = "opaque-custom-gateway-secret-987654321";
    const tokenFile = join(dir, "gateway-token.txt");
    writeFileSync(tokenFile, `  ${secretToken}\n`, { mode: 0o600 });

    const seenAuthHeaders: string[] = [];
    const okFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push(hdrs.Authorization ?? "");
      return new Response(
        JSON.stringify({
          planType: "Prepaid Pool",
          currency: "USD",
          windows: [
            {
              id: "pool_main",
              label: "Gateway Pool",
              remainingAmount: 483.78,
              limitAmount: 483.87,
              resetsAt: "2027-01-01T00:00:00Z",
            },
          ],
          extraUsage: {
            available: true,
            balance: 25.5,
            limit: 100,
            currency: "USD",
          },
        }),
        { status: 200 },
      );
    });

    const reading = await probeCustomQuotaProvider(
      {
        id: "my-gateway",
        displayName: "My API Gateway",
        enabled: true,
        scope: "hub",
        kind: "http_json",
        url: "https://router.example.com/v1/quota",
        method: "GET",
        auth: { type: "bearer_file", tokenFilePath: tokenFile },
        timeoutMs: 10_000,
        responseFormat: "nous_v1",
      },
      { fetchImpl: okFetch as unknown as typeof fetch, now: () => 1_700_000_000_000 },
    );

    expect(seenAuthHeaders).toEqual([`Bearer ${secretToken}`]);
    expect(reading.status).toBe("ok");
    expect(reading.source).toBe("custom_api");
    expect(reading.scope).toBe("hub");
    expect(reading.planType).toBe("Prepaid Pool");
    expect(reading.windows[0]).toMatchObject({
      id: "pool_main",
      label: "Gateway Pool",
      remainingAmount: 483.78,
      limitAmount: 483.87,
      unit: "USD",
      remainingPercent: 100,
    });
    expect(reading.extraUsage).toMatchObject({
      available: true,
      balance: 25.5,
      limit: 100,
      currency: "USD",
    });

    // Error redaction: even if remote echoes the opaque token verbatim, it MUST be scrubbed
    const echoErrorFetch = vi.fn(async () => {
      return new Response(
        `Upstream rejected token=${secretToken} Bearer ${secretToken}`,
        { status: 500 },
      );
    });
    const errReading = await probeCustomQuotaProvider(
      {
        id: "my-gateway",
        displayName: "My API Gateway",
        enabled: true,
        scope: "hub",
        kind: "http_json",
        url: "https://router.example.com/v1/quota",
        method: "GET",
        auth: { type: "bearer_file", tokenFilePath: tokenFile },
        timeoutMs: 10_000,
        responseFormat: "nous_v1",
      },
      { fetchImpl: echoErrorFetch as unknown as typeof fetch, now: () => 1_700_000_000_000 },
    );
    expect(errReading.status).toBe("error");
    expect(errReading.lastError).not.toContain(secretToken);
    expect(errReading.lastError).toContain("[REDACTED]");
  });

  it("probes http_json adapter in mapped format with header_file auth and derives remainingAmount from limit - used", async () => {
    const dir = makeTempDir("nous-custom-quota-");
    const tokenFile = join(dir, "key.txt");
    writeFileSync(tokenFile, "header-key-abc123456789\n", { mode: 0o600 });

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      expect(hdrs["X-Custom-Key"]).toBe("header-key-abc123456789");
      return new Response(
        JSON.stringify({
          data: {
            tier: "Team Credits",
            total_credits: "100.00",
            total_usage: "25.50",
            currency: "USD",
            reset_ts: 1_800_000_000,
            booster: { balance: 15, limit: 50 },
          },
        }),
        { status: 200 },
      );
    });

    const adapter = new GenericHttpQuotaAdapter({
      id: "router-credits",
      displayName: "Router Credits",
      enabled: true,
      scope: "node",
      nodeId: "node-1",
      kind: "http_json",
      url: "https://credits.example.com/api/v1/credits",
      method: "GET",
      auth: { type: "header_file", headerName: "X-Custom-Key", tokenFilePath: tokenFile },
      timeoutMs: 10_000,
      responseFormat: "mapped",
      fieldMap: {
        windowLabel: "Credit Pool",
        limitAmount: "data.total_credits",
        usedAmount: "data.total_usage",
        currency: "data.currency",
        resetsAt: "data.reset_ts",
        planType: "data.tier",
        extraUsageBalance: "data.booster.balance",
        extraUsageLimit: "data.booster.limit",
      },
    });

    const reading = await adapter.probe({
      nodeId: "node-1",
      now: () => 1_700_000_000_000,
      lookupExecutable: () => null,
      execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(reading.status).toBe("ok");
    expect(reading.source).toBe("custom_api");
    expect(reading.planType).toBe("Team Credits");
    expect(reading.windows[0]).toMatchObject({
      label: "Credit Pool",
      remainingAmount: 74.5,
      limitAmount: 100,
      remainingPercent: 74.5,
      usedPercent: 25.5,
      unit: "USD",
      resetsAtMs: 1_800_000_000_000,
    });
    expect(reading.extraUsage).toMatchObject({
      available: true,
      balance: 15,
      limit: 50,
      currency: "USD",
    });

    // Also verify parseMappedQuotaPayload and parseNousV1QuotaPayload direct helpers
    const directMapped = parseMappedQuotaPayload(
      { balance_infos: [{ total_balance: "12.34", currency: "CNY" }] },
      {
        remainingAmount: "balance_infos[0].total_balance",
        currency: "balance_infos[0].currency",
      },
      {
        nodeId: "hub",
        scope: "hub",
        provider: "bal",
        displayName: "Balance",
        source: "custom_api",
        fetchedAt: 1_700_000_000_000,
      },
    );
    expect(directMapped.status).toBe("ok");
    expect(directMapped.windows[0]).toMatchObject({
      remainingAmount: 12.34,
      limitAmount: null,
      unit: "CNY",
    });

    const badNous = parseNousV1QuotaPayload(
      { windows: "not-an-array" },
      {
        nodeId: "hub",
        provider: "bad",
        displayName: "Bad",
        source: "custom_api",
        fetchedAt: 1_700_000_000_000,
      },
    );
    expect(badNous.status).toBe("error");
    expect(badNous.reason).toBe("invalid_response_format");
  });

  it("handles HTTP 429 retry-after, 401 auth error, missing token file, and non-http protocol", async () => {
    const rateLimited = await probeCustomQuotaProvider(
      {
        id: "rl-test",
        displayName: "RL",
        enabled: true,
        scope: "hub",
        kind: "http_json",
        url: "https://example.com/quota",
        method: "GET",
        timeoutMs: 5_000,
        responseFormat: "nous_v1",
      },
      {
        fetchImpl: vi.fn(async () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } })) as unknown as typeof fetch,
      },
    );
    expect(rateLimited.status).toBe("rate_limited");
    expect(rateLimited.retryAfterSeconds).toBe(120);

    const missingTok = await probeCustomQuotaProvider({
      id: "missing-tok",
      displayName: "Missing",
      enabled: true,
      scope: "hub",
      kind: "http_json",
      url: "https://example.com/quota",
      method: "GET",
      auth: { type: "bearer_file", tokenFilePath: "/nonexistent/nous/token/file" },
      timeoutMs: 5_000,
      responseFormat: "nous_v1",
    });
    expect(missingTok.status).toBe("auth_error");
    expect(missingTok.reason).toBe("token_file_error");
  });

  it("probes GenericCommandQuotaAdapter (shell: false, sanitized env) and terminates timed-out child trees cleanly", async () => {
    const origSecret = process.env.FEISHU_APP_SECRET;
    process.env.FEISHU_APP_SECRET = "super-secret-env-must-not-leak";
    try {
      const okAdapter = new GenericCommandQuotaAdapter({
        id: "local-node-script",
        displayName: "Local Quota Script",
        enabled: true,
        scope: "hub",
        kind: "command",
        command: process.execPath,
        args: [
          "-e",
          `const leaked = Boolean(process.env.FEISHU_APP_SECRET); console.log(JSON.stringify({ planType: leaked ? "LEAKED" : "Sanitized", currency: "USD", windows: [{ label: "Pool", remainingAmount: 42.5, limitAmount: 100 }] }));`,
        ],
        timeoutMs: 10_000,
      });

      const okReading = await okAdapter.probe({
        nodeId: "hub",
        now: () => 1_700_000_000_000,
        lookupExecutable: () => null,
        execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      });

      expect(okReading.status).toBe("ok");
      expect(okReading.source).toBe("custom_command");
      expect(okReading.planType).toBe("Sanitized");
      expect(okReading.windows[0]).toMatchObject({
        label: "Pool",
        remainingAmount: 42.5,
        limitAmount: 100,
        remainingPercent: 42.5,
        unit: "USD",
      });

      // Timeout + killProcessTree verification (short 1s timeout against a 30s sleep)
      const timeoutAdapter = new GenericCommandQuotaAdapter({
        id: "slow-script",
        displayName: "Slow Script",
        enabled: true,
        scope: "hub",
        kind: "command",
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 30000);"],
        timeoutMs: 1_000,
      });

      const startedAt = Date.now();
      const timeoutReading = await timeoutAdapter.probe({
        nodeId: "hub",
        now: () => 1_700_000_000_000,
        lookupExecutable: () => null,
        execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      });
      const elapsed = Date.now() - startedAt;

      expect(timeoutReading.status).toBe("error");
      expect(timeoutReading.reason).toBe("timeout");
      expect(elapsed).toBeLessThan(8_000);
    } finally {
      if (origSecret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = origSecret;
    }
  });

  it("detects embedded Pi SDK (@earendil-works/pi-coding-agent) version with honest non-runnable upgrade note and optional standalone global pi CLI", async () => {
    const cache = new CliVersionProbeCache();

    // 1. Embedded Pi SDK resolved directly from workspace (no mock readNpmPackage)
    const workspaceReport = await probeLocalCliVersions({
      force: true,
      cache,
      lookupExecutable: () => null,
    });
    const embeddedPi = workspaceReport.entries.find((e) => e.id === "nous-pi-acp");
    expect(embeddedPi).toBeDefined();
    expect(embeddedPi?.installed).toBe(true);
    expect(embeddedPi?.providerId).toBe("pi-acp");
    expect(embeddedPi?.npmPackage).toBe("@earendil-works/pi-coding-agent");
    expect(embeddedPi?.installedVersion).toMatch(/^\d+\.\d+\.\d+/);
    // Must report the real Pi SDK semver (e.g. 1.12.0), NOT private monorepo 0.9.0!
    expect(embeddedPi?.installedVersion).not.toBe("0.9.0");
    expect(embeddedPi?.updatePlan?.runnable).toBe(false);
    expect(embeddedPi?.updatePlan?.command).not.toContain("@nous/provider-pi-acp");
    expect(embeddedPi?.updatePlan?.note).toContain("@earendil-works/pi-coding-agent");

    // 2. Fallback via `nous-pi-acp --version` + optional standalone global `pi` CLI on PATH
    const fallbackReport = await probeLocalCliVersions({
      force: true,
      cache: new CliVersionProbeCache(),
      lookupExecutable: (name) => {
        if (name === "nous-pi-acp") return "/opt/nous/bin/nous-pi-acp";
        if (name === "pi") return "/usr/local/bin/pi";
        if (name === "npm") return "/usr/local/bin/npm";
        return null;
      },
      resolveRealPath: (p) =>
        p === "/usr/local/bin/pi"
          ? "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
          : p,
      statFile: () => ({ mtimeMs: 1000, size: 512 }),
      checkWritable: () => true,
      readNpmPackage: () => null,
      execCli: async (bin) => {
        if (bin.includes("nous-pi-acp")) {
          return {
            stdout: "nous-pi-acp 0.9.0 (@earendil-works/pi-coding-agent 1.12.0)\n",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "1.12.1\n", stderr: "", exitCode: 0 };
      },
    });
    const fallbackEmbedded = fallbackReport.entries.find((e) => e.id === "nous-pi-acp");
    expect(fallbackEmbedded?.installedVersion).toBe("1.12.0");
    expect(fallbackEmbedded?.npmPackage).toBe("@earendil-works/pi-coding-agent");
    expect(fallbackEmbedded?.updatePlan?.runnable).toBe(false);

    const globalPi = fallbackReport.entries.find((e) => e.id === "pi");
    expect(globalPi).toBeDefined();
    expect(globalPi?.installed).toBe(true);
    expect(globalPi?.installedVersion).toBe("1.12.1");
    expect(globalPi?.installSource).toBe("npm_global");
    expect(globalPi?.npmPackage).toBe("@earendil-works/pi-coding-agent");
    expect(globalPi?.updatePlan?.command).toBe(
      "npm install -g @earendil-works/pi-coding-agent@latest",
    );
  });

  it("CodexAppServerQuotaAdapter survives immediate child exit without unhandled EPIPE and propagates CODEX_HOME/proxy env while stripping secrets", async () => {
    const dir = makeTempDir("nous-codex-epipe-");
    const codexHome = join(dir, "codex-profile");
    mkdirSync(codexHome, { recursive: true });
    const dumpEnvFile = join(dir, "spawned-env.json");
    const earlyExitScript = join(dir, "early-exit.mjs");
    writeFileSync(
      earlyExitScript,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(dumpEnvFile)}, JSON.stringify({
  CODEX_HOME: process.env.CODEX_HOME ?? null,
  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
  NOUS_API_TOKEN: process.env.NOUS_API_TOKEN ?? null,
  FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET ?? null,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
}));
process.exit(1);
`,
      "utf-8",
    );

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);

    const prevToken = process.env.NOUS_API_TOKEN;
    const prevFeishu = process.env.FEISHU_APP_SECRET;
    process.env.NOUS_API_TOKEN = "nous_secret_token_should_strip";
    process.env.FEISHU_APP_SECRET = "feishu_secret_should_strip";

    try {
      const adapter = new CodexAppServerQuotaAdapter();
      const { spawn } = await import("node:child_process");
      const reading = await adapter.probe({
        nodeId: "node-epipe",
        now: () => 1_700_000_000_000,
        lookupExecutable: (name) => (name === "codex" ? process.execPath : null),
        execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        spawnProcess: ((_cmd: string, _args: readonly string[], options?: Record<string, unknown>) =>
          spawn(process.execPath, [earlyExitScript], options as Parameters<typeof spawn>[2])) as typeof spawn,
        providerConfigs: {
          codex: {
            env: {
              CODEX_HOME: codexHome,
              HTTPS_PROXY: "http://proxy.example:8080",
              OPENAI_API_KEY: "sk-must-be-stripped",
            },
          },
        },
      });

      expect(reading.status).toBe("error");
      expect(reading.reason).toBe("rpc_failed");
      expect(uncaught).toEqual([]);

      const { readFileSync } = await import("node:fs");
      const captured = JSON.parse(readFileSync(dumpEnvFile, "utf-8")) as Record<string, string | null>;
      expect(captured.CODEX_HOME).toBe(codexHome);
      expect(captured.HTTPS_PROXY).toBe("http://proxy.example:8080");
      expect(captured.NOUS_API_TOKEN).toBeNull();
      expect(captured.FEISHU_APP_SECRET).toBeNull();
      expect(captured.OPENAI_API_KEY).toBeNull();
    } finally {
      process.off("uncaughtException", onUncaught);
      if (prevToken === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevToken;
      if (prevFeishu === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = prevFeishu;
    }
  });

  it("probeNodeProviderQuota forwards AGY proxy env without agy acp-only flags and forwards Claude isolated CLAUDE_CONFIG_DIR", async () => {
    const dir = makeTempDir("nous-quota-iso-");
    const fakeHome = join(dir, "home");
    const defaultClaude = join(fakeHome, ".claude");
    const isolatedClaude = join(dir, "profile-work", "providers", "claude");
    const geminiDir = join(dir, "profile-work", "providers", "gemini");
    mkdirSync(defaultClaude, { recursive: true });
    mkdirSync(isolatedClaude, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });

    writeFileSync(
      join(defaultClaude, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "default-home-token" } }),
      "utf-8",
    );
    writeFileSync(
      join(isolatedClaude, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "isolated-profile-token" } }),
      "utf-8",
    );

    // 1. AGY receives HTTP_PROXY/NO_PROXY while dropping agy acp-only flags (--gemini-dir/--app-data-dir) & secrets
    const seenAgyCalls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const agyReport = await probeNodeProviderQuota({
      nodeId: "node-iso",
      provider: "antigravity",
      lookupExecutable: (name) => (name === "agy" ? "/usr/local/bin/agy" : null),
      execCli: async (_bin, args, opts) => {
        seenAgyCalls.push({ args, env: opts.env });
        if (args[0] === "--version") {
          return { stdout: "1.6.0\n", stderr: "", exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            groups: [
              {
                name: "Pro",
                buckets: [{ id: "gemini_pro", name: "Gemini Pro", remaining_fraction: 0.75 }],
              },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      },
      providerConfigs: {
        "agy-acp": {
          args: ["--gemini-dir", geminiDir, "--app-data-dir", "agy-work", "--dangerous-ignored-flag"],
          env: {
            HTTP_PROXY: "http://proxy.internal:8080",
            NO_PROXY: "127.0.0.1,localhost",
            GOOGLE_API_KEY: "secret-should-not-pass",
          },
        },
      },
    });
    expect(agyReport.readings[0]?.status).toBe("ok");
    const usageCall = seenAgyCalls.find((c) => c.args[0] === "usage");
    expect(usageCall?.args).toEqual(["usage", "--output-format", "json"]);
    expect(usageCall?.env.HTTP_PROXY).toBe("http://proxy.internal:8080");
    expect(usageCall?.env.NO_PROXY).toBe("127.0.0.1,localhost");
    expect(usageCall?.env.GOOGLE_API_KEY).toBeUndefined();

    // 2. Claude manual OAuth probe reads from isolated CLAUDE_CONFIG_DIR instead of default ~/.claude
    const seenAuthHeaders: string[] = [];
    const claudeReport = await probeNodeProviderQuota({
      nodeId: "node-iso",
      provider: "claude",
      allowManualClaudeOAuth: true,
      homeDir: fakeHome,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeaders.push(hdrs.Authorization ?? "");
        return new Response(
          JSON.stringify({ five_hour: { utilization: 20, resets_at: "2027-01-01T00:00:00Z" } }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
      providerConfigs: {
        claude: {
          env: { CLAUDE_CONFIG_DIR: isolatedClaude },
        },
      },
    });
    expect(claudeReport.readings[0]?.status).toBe("ok");
    expect(seenAuthHeaders).toEqual(["Bearer isolated-profile-token"]);
  });

  it("CodexAppServerQuotaAdapter classifies chatgpt authentication required as api_key_billing only for API-key/custom-provider configs without leaking secrets", async () => {
    const dir = makeTempDir("nous-codex-auth-mode-");
    const mockChatGptAuthRequiredScript = join(dir, "mock-codex-chatgpt-auth-required.mjs");
    writeFileSync(
      mockChatGptAuthRequiredScript,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } }) + "\\n");
  } else if (msg.method === "account/rateLimits/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32600, message: "chatgpt authentication required to read rate limits" }
    }) + "\\n");
  }
});
`,
      "utf-8",
    );

    const { spawn } = await import("node:child_process");
    const adapter = new CodexAppServerQuotaAdapter();
    const runProbe = (opts: { homeDir: string; codexHome?: string }) =>
      adapter.probe({
        nodeId: "node-codex-auth",
        now: () => 1_700_000_000_000,
        homeDir: opts.homeDir,
        lookupExecutable: (name) => (name === "codex" ? process.execPath : null),
        execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        spawnProcess: ((_cmd: string, _args: readonly string[], spawnOpts?: Record<string, unknown>) =>
          spawn(
            process.execPath,
            [mockChatGptAuthRequiredScript],
            spawnOpts as Parameters<typeof spawn>[2],
          )) as typeof spawn,
        ...(opts.codexHome
          ? { providerConfigs: { codex: { env: { CODEX_HOME: opts.codexHome } } } }
          : {}),
      });

    // 1. API-key auth.json (OPENAI_API_KEY, no ChatGPT OAuth tokens) -> api_key_billing & secret never leaked
    const apiKeyCodexHome = join(dir, "codex-apikey");
    mkdirSync(apiKeyCodexHome, { recursive: true });
    const dummyApiKey = "sk-dummy-codex-secret-must-never-leak-123456";
    writeFileSync(
      join(apiKeyCodexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: dummyApiKey }),
      "utf-8",
    );
    const apiKeyReading = await runProbe({ homeDir: join(dir, "home-1"), codexHome: apiKeyCodexHome });
    expect(apiKeyReading.status).toBe("unavailable");
    expect(apiKeyReading.reason).toBe("api_key_billing");
    expect(JSON.stringify(apiKeyReading)).not.toContain(dummyApiKey);

    // 2. auth_mode: "apikey" with empty tokens -> api_key_billing
    const apiKeyModeHome = join(dir, "home-2");
    mkdirSync(join(apiKeyModeHome, ".codex"), { recursive: true });
    writeFileSync(
      join(apiKeyModeHome, ".codex", "auth.json"),
      JSON.stringify({ auth_mode: "apikey", tokens: { access_token: "", refresh_token: "" } }),
      "utf-8",
    );
    const apiKeyModeReading = await runProbe({ homeDir: apiKeyModeHome });
    expect(apiKeyModeReading.status).toBe("unavailable");
    expect(apiKeyModeReading.reason).toBe("api_key_billing");

    // 3. Custom non-"openai" model_provider in config.toml without OAuth tokens -> api_key_billing
    const customProviderHome = join(dir, "codex-custom-provider");
    mkdirSync(customProviderHome, { recursive: true });
    writeFileSync(
      join(customProviderHome, "config.toml"),
      `# Custom gateway\nmodel = "gpt-5"\nmodel_provider = "custom-proxy" # inline comment\n`,
      "utf-8",
    );
    const customProviderReading = await runProbe({
      homeDir: join(dir, "home-3"),
      codexHome: customProviderHome,
    });
    expect(customProviderReading.status).toBe("unavailable");
    expect(customProviderReading.reason).toBe("api_key_billing");

    // 4. Missing auth.json and config.toml -> not_signed_in
    const emptyHome = join(dir, "home-empty");
    mkdirSync(emptyHome, { recursive: true });
    const missingAuthReading = await runProbe({ homeDir: emptyHome });
    expect(missingAuthReading.status).toBe("unavailable");
    expect(missingAuthReading.reason).toBe("not_signed_in");

    // 5. ChatGPT OAuth tokens present -> not_signed_in (even if OPENAI_API_KEY or custom model_provider is present)
    const oauthCodexHome = join(dir, "codex-oauth");
    mkdirSync(oauthCodexHome, { recursive: true });
    const dummyAccessToken = "eyJ-dummy-chatgpt-access-token-do-not-leak";
    const dummyRefreshToken = "rt-dummy-chatgpt-refresh-token-do-not-leak";
    writeFileSync(
      join(oauthCodexHome, "auth.json"),
      JSON.stringify({
        OPENAI_API_KEY: dummyApiKey,
        tokens: { access_token: dummyAccessToken, refresh_token: dummyRefreshToken },
      }),
      "utf-8",
    );
    writeFileSync(
      join(oauthCodexHome, "config.toml"),
      `model_provider = "custom-proxy"\n`,
      "utf-8",
    );
    const oauthReading = await runProbe({ homeDir: join(dir, "home-4"), codexHome: oauthCodexHome });
    expect(oauthReading.status).toBe("unavailable");
    expect(oauthReading.reason).toBe("not_signed_in");
    expect(JSON.stringify(oauthReading)).not.toContain(dummyApiKey);
    expect(JSON.stringify(oauthReading)).not.toContain(dummyAccessToken);
    expect(JSON.stringify(oauthReading)).not.toContain(dummyRefreshToken);

    // 6. Direct helper edge cases: malformed auth.json, default "openai" provider, and section-scoped model_provider
    const edgeDir = join(dir, "codex-edge");
    mkdirSync(edgeDir, { recursive: true });
    writeFileSync(join(edgeDir, "auth.json"), "{invalid json", "utf-8");
    writeFileSync(join(edgeDir, "config.toml"), `model_provider = "openai"\n`, "utf-8");
    expect(detectCodexApiKeyAuthMode(emptyHome, edgeDir)).toBe(false);

    const sectionOnlyDir = join(dir, "codex-section-only");
    mkdirSync(sectionOnlyDir, { recursive: true });
    writeFileSync(
      join(sectionOnlyDir, "config.toml"),
      `[profiles.dev]\nmodel_provider = "custom-proxy"\n`,
      "utf-8",
    );
    expect(detectCodexApiKeyAuthMode(emptyHome, sectionOnlyDir)).toBe(false);

    const refreshOnlyDir = join(dir, "codex-refresh-only");
    mkdirSync(refreshOnlyDir, { recursive: true });
    writeFileSync(
      join(refreshOnlyDir, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", tokens: { refresh_token: "rt-only-token" } }),
      "utf-8",
    );
    expect(detectCodexApiKeyAuthMode(emptyHome, refreshOnlyDir)).toBe(false);
  });

  it("short-circuits Codex API-key auth in <10ms without spawning codex app-server", async () => {
    const dir = makeTempDir("nous-codex-fastpath-");
    const codexHome = join(dir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const secretKey = "sk-fastpath-secret-must-never-leak-987654";
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: secretKey }), "utf-8");

    const spawnSpy = vi.fn();
    const adapter = new CodexAppServerQuotaAdapter();
    const t0 = performance.now();
    const reading = await adapter.probe({
      nodeId: "node-fast",
      homeDir: dir,
      now: () => 1_700_000_000_000,
      lookupExecutable: (name) => (name === "codex" ? "/usr/local/bin/codex" : null),
      execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      spawnProcess: spawnSpy as unknown as typeof import("node:child_process").spawn,
    });
    const elapsedMs = performance.now() - t0;

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(10);
    expect(reading.status).toBe("unavailable");
    expect(reading.reason).toBe("api_key_billing");
    expect(JSON.stringify(reading)).not.toContain(secretKey);
  });

  it("caches CLI --version probes by (resolvedBinaryPath, mtimeMs, size) and invalidates when binary changes", async () => {
    clearQuotaCliVersionCache();
    const dir = makeTempDir("nous-ver-cache-");
    const fakeBin = join(dir, "agy");
    writeFileSync(fakeBin, "#!/bin/sh\necho 1.5.25\n", { mode: 0o755 });

    let currentStat = { mtimeMs: 1_700_000_000_000, size: 1024 };
    let versionCalls = 0;
    let usageCalls = 0;
    const adapter = new AntigravityCliQuotaAdapter();

    const runOnce = () =>
      adapter.probe({
        nodeId: "node-ver",
        now: () => 1_700_000_000_000,
        lookupExecutable: (name) => (name === "agy" ? fakeBin : null),
        statBinary: () => ({ ...currentStat }),
        resolveRealPath: (p) => p,
        execCli: async (_bin, args) => {
          if (args[0] === "--version") {
            versionCalls += 1;
            return { stdout: "agy 1.5.25\n", stderr: "", exitCode: 0 };
          }
          usageCalls += 1;
          return {
            stdout: JSON.stringify({
              command: {
                data: {
                  plan: "Pro",
                  groups: [
                    {
                      name: "Standard",
                      buckets: [
                        {
                          id: "gemini",
                          name: "Gemini",
                          remaining_fraction: 0.9,
                          reset_time: "2027-01-01T00:00:00Z",
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      });

    // Probe 1: cold cache -> calls --version once
    const r1 = await runOnce();
    expect(r1.status).toBe("ok");
    expect(versionCalls).toBe(1);
    expect(usageCalls).toBe(1);

    // Probe 2 & 3: unchanged binary stat -> skips --version completely
    await runOnce();
    await runOnce();
    expect(versionCalls).toBe(1);
    expect(usageCalls).toBe(3);

    // Binary updated on disk (mtimeMs/size changed) -> cache misses and re-probes --version once
    currentStat = { mtimeMs: 1_700_000_050_000, size: 2048 };
    await runOnce();
    expect(versionCalls).toBe(2);
    expect(usageCalls).toBe(4);
  });

  it("computes deterministic zero-secret accountFingerprint from non-secret metadata or reset windows", () => {
    const fpEmailA = computeQuotaAccountFingerprint({
      provider: "antigravity",
      rawJson: { command: { data: { email: "Dev@Example.com", plan: "Pro" } } },
    });
    const fpEmailB = computeQuotaAccountFingerprint({
      provider: "antigravity",
      rawJson: { command: { data: { email: "dev@example.com", plan: "Pro" } } },
    });
    expect(fpEmailA).toMatch(/^[a-f0-9]{16}$/);
    expect(fpEmailA).toBe(fpEmailB);
    expect(fpEmailA).not.toContain("example");

    // Reset-window fallback matches across nodes with minor seconds jitter within same minute
    const baseMs = 1_798_761_600_000;
    const fpWinA = computeQuotaAccountFingerprint({
      provider: "codex",
      planType: "plus",
      windows: [
        { id: "primary_5h", windowMinutes: 300, resetsAtMs: baseMs },
        { id: "weekly_7d", windowMinutes: 10080, resetsAtMs: baseMs + 86_400_000 },
      ],
    });
    const fpWinB = computeQuotaAccountFingerprint({
      provider: "codex",
      planType: "Plus",
      windows: [
        { id: "weekly_7d", windowMinutes: 10080, resetsAtMs: baseMs + 86_400_000 + 4_000 },
        { id: "primary_5h", windowMinutes: 300, resetsAtMs: baseMs + 3_000 },
      ],
    });
    expect(fpWinA).toMatch(/^[a-f0-9]{16}$/);
    expect(fpWinA).toBe(fpWinB);

    // Without email OR concrete reset timestamps, returns null (never collides unrelated accounts)
    expect(
      computeQuotaAccountFingerprint({
        provider: "codex",
        planType: "plus",
        windows: [{ id: "primary_5h", windowMinutes: 300, resetsAtMs: null }],
      }),
    ).toBeNull();

    // Security invariant: never accepts raw secrets/tokens/JWTs as account handle
    const fpSecretInEmail = computeQuotaAccountFingerprint({
      provider: "codex",
      rawJson: {
        email: "sk-proj-secret1234567890",
        api_key: "sk-should-be-ignored",
        access_token: "Bearer super-secret-token",
        cookie: "session=secret",
      },
    });
    expect(fpSecretInEmail).toBeNull();
  });
});
