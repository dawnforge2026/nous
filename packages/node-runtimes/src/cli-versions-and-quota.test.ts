import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCliUpdatePlan,
  CliVersionProbeCache,
  compareSemver,
  detectCliInstallSource,
  extractSemverString,
  probeLocalCliVersions,
  runLocalCliUpdate,
} from "./cli-versions.js";
import {
  AntigravityCliQuotaAdapter,
  CodexAppServerQuotaAdapter,
  parseAgyUsageJson,
  parseCodexRateLimitsResult,
  probeNodeProviderQuota,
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

  it("builds safe update plans (runnable native vs copyable package manager)", () => {
    const claudeBrew = buildCliUpdatePlan({
      cliId: "claude",
      installSource: "homebrew_cask",
      installedVersion: "1.0.10",
      caskName: "claude-code@latest",
    });
    expect(claudeBrew?.runnable).toBe(false);
    expect(claudeBrew?.command).toBe("brew upgrade --cask claude-code@latest");

    const codexOldNative = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "native",
      installedVersion: "0.125.9",
      binaryPath: "/usr/local/bin/codex",
    });
    expect(codexOldNative?.runnable).toBe(false);

    const codexNewNative = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "native",
      installedVersion: "0.126.0",
      binaryPath: "/usr/local/bin/codex",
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
      now: () => 1_700_000_000_000,
      lookupExecutable: (name) => (name === "codex" ? mockScript : null),
      execCli: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });

    expect(reading.status).toBe("ok");
    expect(reading.source).toBe("official_rpc");
    expect(reading.planType).toBe("plus");
    expect(reading.windows).toHaveLength(2);
    expect(reading.windows[0]?.id).toBe("primary_5h");
    expect(reading.windows[0]?.usedPercent).toBe(35);
    expect(reading.windows[0]?.remainingPercent).toBe(65);
    expect(reading.windows[1]?.id).toBe("secondary_7d");
    expect(reading.windows[1]?.remainingPercent).toBe(87.5);
    expect(reading.extraUsage?.available).toBe(true);
    expect(reading.extraUsage?.balance).toBe(42.5);

    const directParsed = parseCodexRateLimitsResult(
      { primary: { used_percent: 100, resets_at: "2026-12-28T22:00:00Z" } },
      "node-1",
      1_700_000_000_000,
    );
    expect(directParsed.windows[0]?.exhausted).toBe(true);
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
