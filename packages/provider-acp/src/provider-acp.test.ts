import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  buildAgyAcpLaunchConfig,
  buildClaudeAcpLaunchConfig,
  buildCodexAcpLaunchConfig,
  buildGeminiAcpLaunchConfig,
  buildOpenCodeAcpLaunchConfig,
  buildPiAcpLaunchConfig,
  buildCrossProviderHandoffPrompt,
  buildLiveStepUsageEvent,
  computePoolKey,
  discoverInstalledAcpProviders,
  extractPlanUpdateFromToolCall,
  mergeTurnUsageRounds,
  normalizeAcpUsage,
  normalizeAgyAppDataDir,
  normalizePlanEntries,
  normalizePlanId,
  parseMarkdownPlanEntries,
  resolveAcpToolCategory,
  resolveDirectExecutable,
  resolveEffectiveSpawnArgs,
  resolveTurnUsageMetrics,
  sanitizeAgentEnv,
  stripCliBypassFlags,
} from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

describe("@nous/provider-acp", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("strips Hub/IM/Git/Cloud secrets from agent child env while keeping allowlisted keys", () => {
    const clean = sanitizeAgentEnv(
      {
        PATH: "/usr/bin",
        FEISHU_APP_SECRET: "secret-feishu",
        TELEGRAM_BOT_TOKEN: "secret-tg",
        GITHUB_TOKEN: "ghp_secret",
        NOUS_HUB_TOKEN: "hub-secret",
        CUSTOM_API_SECRET: "bad",
        OPENAI_API_KEY: "sk-allowed",
      },
      { allowlistKeys: ["OPENAI_API_KEY"] },
    );

    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.OPENAI_API_KEY).toBe("sk-allowed");
    expect(clean.FEISHU_APP_SECRET).toBeUndefined();
    expect(clean.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.NOUS_HUB_TOKEN).toBeUndefined();
    expect(clean.CUSTOM_API_SECRET).toBeUndefined();
  });

  it("builds compact cross-provider handoff prompts", () => {
    const prompt = buildCrossProviderHandoffPrompt({
      continuityBrief: "Implementing Phase 1 core runtime.",
      recentTurns: [
        { turnIndex: 1, role: "user", text: "Add SQLite WAL" },
        { turnIndex: 1, role: "assistant", text: "Added 12 tables with trigram FTS5." },
      ],
      gitDiffSummary: "+export class CoreDatabase {}",
      nextUserPrompt: "Now write the OutboxWorker",
    });

    expect(prompt).toContain("Continuity Brief");
    expect(prompt).toContain("CoreDatabase");
    expect(prompt).toContain("Now write the OutboxWorker");
  });

  it("builds agy-acp/codex-acp/claude-acp launchers, keeps --app-data-dir relative on POSIX & Windows, rejects raw npx, and unwraps Windows .cmd shims", () => {
    expect(() => resolveDirectExecutable("npx")).toThrow(/Refusing to launch/);
    expect(() => resolveDirectExecutable("C:\\Program Files\\nodejs\\npx.cmd")).toThrow(
      /Refusing to launch/,
    );

    // Fix 1: normalizeAgyAppDataDir enforces relative paths on both POSIX and Windows
    expect(normalizeAgyAppDataDir("nous-work-agy")).toBe("nous-work-agy");
    expect(normalizeAgyAppDataDir("profiles/work/agy-data")).toBe("profiles/work/agy-data");
    expect(normalizeAgyAppDataDir("profiles\\work\\agy-data", { platform: "win32" })).toBe(
      "profiles\\work\\agy-data",
    );
    expect(
      normalizeAgyAppDataDir("/home/dev/.gemini/nous-work", { baseDir: "/home/dev/.gemini" }),
    ).toBe("nous-work");
    expect(
      normalizeAgyAppDataDir("C:\\Users\\dev\\.gemini\\nous-work", {
        baseDir: "C:\\Users\\dev\\.gemini",
        platform: "win32",
      }),
    ).toBe("nous-work");
    expect(() =>
      normalizeAgyAppDataDir("/tmp/outside-agy", { baseDir: "/home/dev/.gemini" }),
    ).toThrow(/must be a relative path/);
    expect(() =>
      normalizeAgyAppDataDir("D:\\other-drive\\agy", {
        baseDir: "C:\\Users\\dev\\.gemini",
        platform: "win32",
      }),
    ).toThrow(/must be a relative path/);

    // Simulate a Windows npm .cmd shim pointing to a real local JS entrypoint
    const dir = join(tmpdir(), `nous-shim-test-${Date.now()}`);
    tempDirs.push(dir);
    mkdirSync(join(dir, "node_modules", "fake-acp", "bin"), { recursive: true });
    const entryJs = join(dir, "node_modules", "fake-acp", "bin", "cli.js");
    writeFileSync(entryJs, "console.log('ok');\n", "utf-8");
    const cmdShim = join(dir, "fake-acp.cmd");
    writeFileSync(
      cmdShim,
      `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\fake-acp\\bin\\cli.js" %*\r\n`,
      "utf-8",
    );

    const unwrapped = resolveDirectExecutable(cmdShim, {
      platform: "win32",
      nodeExecPath: "/mock/node",
    });
    expect(unwrapped.command).toBe("/mock/node");
    expect(unwrapped.argsPrefix).toEqual([entryJs]);

    // Standard launchers: relative --app-data-dir is preserved verbatim (never resolved to absolute!)
    const agy = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      appDataDir: "nous-work-agy",
      geminiDir: join(dir, "gemini-dir"),
      permissionArgs: ["--permission-mode", "ask"],
    });
    expect(agy.id).toBe("agy-acp");
    expect(agy.command).toBe("/usr/local/bin/agy");
    expect(agy.args).toContain("acp");
    const appDataIdx = agy.args!.indexOf("--app-data-dir");
    expect(appDataIdx).toBeGreaterThan(-1);
    expect(agy.args![appDataIdx + 1]).toBe("nous-work-agy");
    expect(agy.args).toContain("--gemini-dir");
    expect(agy.args).toContain("--permission-mode");

    // Absolute appDataDir inside geminiDir is converted to a relative path automatically
    const agyNested = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      appDataDir: join(dir, "gemini-dir", "work-sub"),
      geminiDir: join(dir, "gemini-dir"),
    });
    const nestedIdx = agyNested.args!.indexOf("--app-data-dir");
    expect(agyNested.args![nestedIdx + 1]).toBe("work-sub");

    const codex = buildCodexAcpLaunchConfig({ executable: "/usr/local/bin/codex-acp" });
    expect(codex.id).toBe("codex-acp");

    const claude = buildClaudeAcpLaunchConfig({ executable: "/usr/local/bin/claude-agent-acp" });
    expect(claude.id).toBe("claude-acp");

    const gemini = buildGeminiAcpLaunchConfig({
      executable: "/usr/local/bin/gemini",
      extraArgs: ["--yolo", "--model", "gemini-2.5-pro"],
    });
    expect(gemini.id).toBe("gemini-cli");
    expect(gemini.command).toBe("/usr/local/bin/gemini");
    expect(gemini.args).toEqual(["--acp", "--model", "gemini-2.5-pro"]);
    expect(gemini.args).not.toContain("--yolo");
    expect(gemini.cliBypassArgs).toEqual(["--yolo"]);
    expect(gemini.sandboxAllowWriteDirs?.length).toBeGreaterThanOrEqual(1);
    expect(() => buildGeminiAcpLaunchConfig({ executable: "npx" })).toThrow(/Refusing to launch ACP provider/);

    const opencode = buildOpenCodeAcpLaunchConfig({
      executable: "/usr/local/bin/opencode",
      extraArgs: ["--dangerously-skip-permissions", "--print-logs"],
    });
    expect(opencode.id).toBe("opencode");
    expect(opencode.command).toBe("/usr/local/bin/opencode");
    expect(opencode.args).toEqual(["acp", "--print-logs"]);
    expect(opencode.args).not.toContain("--dangerously-skip-permissions");
    expect(opencode.cliBypassArgs).toEqual(["--dangerously-skip-permissions"]);
    expect(opencode.sandboxAllowWriteDirs?.length).toBeGreaterThanOrEqual(1);
    expect(() => buildOpenCodeAcpLaunchConfig({ executable: "npx" })).toThrow(/Refusing to launch ACP provider/);

    // Auto-discovery only discovers the 4 first-class providers (agy-acp, codex-acp, claude-acp, pi-acp)
    // and does NOT auto-discover gemini or opencode even when present on PATH; explicit customProviders still work.
    const discoveredNoCustom = discoverInstalledAcpProviders({
      appDataDir: "nous-discovered-agy",
      lookupExecutable: (name) => {
        if (name === "agy") return "/opt/bin/agy";
        if (name === "codex-acp") return "/opt/bin/codex-acp";
        if (name === "claude-agent-acp") return "/opt/bin/claude-agent-acp";
        if (name === "nous-pi-acp") return "/opt/bin/nous-pi-acp";
        if (name === "gemini") return "/opt/bin/gemini";
        if (name === "opencode") return "/opt/bin/opencode";
        return null;
      },
    });
    expect(discoveredNoCustom.map((p) => p.id)).toEqual([
      "agy-acp",
      "codex-acp",
      "claude-acp",
      "pi-acp",
    ]);

    const discovered = discoverInstalledAcpProviders({
      appDataDir: "nous-discovered-agy",
      lookupExecutable: (name) => {
        if (name === "agy") return "/opt/bin/agy";
        if (name === "codex-acp") return "/opt/bin/codex-acp";
        if (name === "gemini") return "/opt/bin/gemini";
        if (name === "opencode") return "/opt/bin/opencode";
        return null;
      },
      customProviders: [
        { id: "custom-acp", command: process.execPath, args: ["-v"] },
        { id: "gemini-cli", command: "/custom/bin/gemini", args: ["--acp", "--custom"] },
      ],
    });
    expect(discovered.map((p) => p.id)).toEqual([
      "agy-acp",
      "codex-acp",
      "custom-acp",
      "gemini-cli",
    ]);
    const discoveredGemini = discovered.find((p) => p.id === "gemini-cli")!;
    expect(discoveredGemini.command).toBe("/custom/bin/gemini");
    expect(discoveredGemini.args).toEqual(["--acp", "--custom"]);
    expect(discovered.find((p) => p.id === "opencode")).toBeUndefined();

    // Setup RPC timeout, cold-start retry, turnInactivityTimeoutMs & backgroundTaskHeartbeatMaxMs propagation
    expect(agy.setupRpcTimeoutMs).toBeUndefined();
    expect(agy.setupRpcColdStartRetries).toBeUndefined();
    expect(agy.turnInactivityTimeoutMs).toBeUndefined();
    expect(agy.backgroundTaskHeartbeatMaxMs).toBeUndefined();
    expect(codex.setupRpcTimeoutMs).toBeUndefined();
    expect(codex.setupRpcColdStartRetries).toBeUndefined();
    expect(codex.turnInactivityTimeoutMs).toBeUndefined();
    expect(codex.backgroundTaskHeartbeatMaxMs).toBeUndefined();
    expect(claude.setupRpcTimeoutMs).toBeUndefined();
    expect(claude.setupRpcColdStartRetries).toBeUndefined();
    expect(claude.turnInactivityTimeoutMs).toBeUndefined();
    expect(claude.backgroundTaskHeartbeatMaxMs).toBeUndefined();

    const agyTuned = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      setupRpcTimeoutMs: 90_000,
      setupRpcColdStartRetries: 2,
      turnInactivityTimeoutMs: 600_000,
      backgroundTaskHeartbeatMaxMs: 2_400_000,
    });
    expect(agyTuned.setupRpcTimeoutMs).toBe(90_000);
    expect(agyTuned.setupRpcColdStartRetries).toBe(2);
    expect(agyTuned.turnInactivityTimeoutMs).toBe(600_000);
    expect(agyTuned.backgroundTaskHeartbeatMaxMs).toBe(2_400_000);

    const codexTuned = buildCodexAcpLaunchConfig({
      executable: "/usr/local/bin/codex-acp",
      setupRpcTimeoutMs: 60_000,
      setupRpcColdStartRetries: 0,
      turnInactivityTimeoutMs: 450_000,
      backgroundTaskHeartbeatMaxMs: 0,
    });
    expect(codexTuned.setupRpcTimeoutMs).toBe(60_000);
    expect(codexTuned.setupRpcColdStartRetries).toBe(0);
    expect(codexTuned.turnInactivityTimeoutMs).toBe(450_000);
    expect(codexTuned.backgroundTaskHeartbeatMaxMs).toBe(0);

    const claudeTuned = buildClaudeAcpLaunchConfig({
      executable: "/usr/local/bin/claude-agent-acp",
      setupRpcTimeoutMs: 45_000,
      setupRpcColdStartRetries: 1,
      turnInactivityTimeoutMs: 0,
      backgroundTaskHeartbeatMaxMs: 900_000,
    });
    expect(claudeTuned.setupRpcTimeoutMs).toBe(45_000);
    expect(claudeTuned.setupRpcColdStartRetries).toBe(1);
    expect(claudeTuned.turnInactivityTimeoutMs).toBe(0);
    expect(claudeTuned.backgroundTaskHeartbeatMaxMs).toBe(900_000);

    const geminiTuned = buildGeminiAcpLaunchConfig({
      executable: "/usr/local/bin/gemini",
      turnInactivityTimeoutMs: 540_000,
      backgroundTaskHeartbeatMaxMs: 0,
    });
    expect(geminiTuned.turnInactivityTimeoutMs).toBe(540_000);
    expect(geminiTuned.backgroundTaskHeartbeatMaxMs).toBe(0);

    const openCodeTuned = buildOpenCodeAcpLaunchConfig({
      executable: "/usr/local/bin/opencode",
      turnInactivityTimeoutMs: 420_000,
      backgroundTaskHeartbeatMaxMs: 1_500_000,
    });
    expect(openCodeTuned.turnInactivityTimeoutMs).toBe(420_000);
    expect(openCodeTuned.backgroundTaskHeartbeatMaxMs).toBe(1_500_000);

    const piTuned = buildPiAcpLaunchConfig({
      executable: "/usr/local/bin/nous-pi-acp",
      turnInactivityTimeoutMs: 480_000,
      backgroundTaskHeartbeatMaxMs: 1_200_000,
    });
    expect(piTuned.turnInactivityTimeoutMs).toBe(480_000);
    expect(piTuned.backgroundTaskHeartbeatMaxMs).toBe(1_200_000);

    const customDiscovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "profile-tuned-acp",
          command: process.execPath,
          args: ["-v"],
          allowlistEnvKeys: [],
          extraEnv: {},
          setupRpcTimeoutMs: 75_000,
          setupRpcColdStartRetries: 0,
          turnInactivityTimeoutMs: 600_000,
          backgroundTaskHeartbeatMaxMs: 1_200_000,
        },
        {
          id: "profile-disabled-watchdog-acp",
          command: process.execPath,
          args: ["-v"],
          allowlistEnvKeys: [],
          extraEnv: {},
          turnInactivityTimeoutMs: 0,
          backgroundTaskHeartbeatMaxMs: 0,
        },
        {
          id: "profile-default-acp",
          command: process.execPath,
          args: ["-v"],
          allowlistEnvKeys: [],
          extraEnv: {},
        },
      ],
    });
    const tunedCustom = customDiscovered.find((p) => p.id === "profile-tuned-acp");
    expect(tunedCustom?.setupRpcTimeoutMs).toBe(75_000);
    expect(tunedCustom?.setupRpcColdStartRetries).toBe(0);
    expect(tunedCustom?.turnInactivityTimeoutMs).toBe(600_000);
    expect(tunedCustom?.backgroundTaskHeartbeatMaxMs).toBe(1_200_000);
    const disabledWatchdogCustom = customDiscovered.find(
      (p) => p.id === "profile-disabled-watchdog-acp",
    );
    expect(disabledWatchdogCustom?.turnInactivityTimeoutMs).toBe(0);
    expect(disabledWatchdogCustom?.backgroundTaskHeartbeatMaxMs).toBe(0);
    const defaultCustom = customDiscovered.find((p) => p.id === "profile-default-acp");
    expect(defaultCustom?.setupRpcTimeoutMs).toBeUndefined();
    expect(defaultCustom?.setupRpcColdStartRetries).toBeUndefined();
    expect(defaultCustom?.turnInactivityTimeoutMs).toBeUndefined();
    expect(defaultCustom?.backgroundTaskHeartbeatMaxMs).toBeUndefined();
  });

  it("drives a real stdio ACP turn with streaming events, L2 synchronous approve/reject, and abort cancel", async () => {
    const tsxCli = require.resolve("tsx/cli");
    const adapter = new AcpProviderAdapter({
      id: "mock-acp",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
    });

    try {
      // 1. L2 Approve path
      const approveEvents: CanonicalTurnEvent[] = [];
      const approveRes = await adapter.runTurn({
        cwd: process.cwd(),
        prompt: "Push feature branch",
        onEvent: (e) => approveEvents.push(e),
        onApprovalRequest: async (req) => {
          expect(req.title).toContain("git push");
          await new Promise((r) => setTimeout(r, 80));
          return "allow_once";
        },
      });
      expect(approveRes.stopReason).toBe("end_turn");
      expect(approveRes.finalText).toContain("Executed after L2 approval");
      expect(approveEvents.some((e) => e.type === "thinking_delta")).toBe(true);
      expect(approveEvents.some((e) => e.type === "tool_start")).toBe(true);
      expect(approveEvents.some((e) => e.type === "tool_end" && !e.isError)).toBe(true);
      expect(approveEvents.some((e) => e.type === "usage" && e.inputTokens > 0)).toBe(true);

      // 2. L2 Reject path
      const rejectEvents: CanonicalTurnEvent[] = [];
      const rejectRes = await adapter.runTurn({
        cwd: process.cwd(),
        prompt: "Please FORCE_PUSH main",
        onEvent: (e) => rejectEvents.push(e),
        onApprovalRequest: async () => "reject",
      });
      expect(rejectRes.finalText).toContain("Blocked by L2 rejection");
      expect(rejectEvents.some((e) => e.type === "tool_end" && e.isError)).toBe(true);

      // 3. Mid-turn Abort -> ACP session/cancel (fire right after first chunk arrives)
      const ac = new AbortController();
      const cancelRes = await adapter.runTurn({
        cwd: process.cwd(),
        prompt: "Run CANCEL_TEST",
        onEvent: (e) => {
          if (e.type === "text_delta" && !ac.signal.aborted) {
            ac.abort();
          }
        },
        signal: ac.signal,
      });
      expect(cancelRes.stopReason).toBe("cancelled");
    } finally {
      await adapter.dispose();
    }
  }, 25_000);

  it("reuses the same warm ACP child PID across turns and propagates systemPrompt, nativeSessionRef, model/effort, usage, and live steer", async () => {
    const tsxCli = require.resolve("tsx/cli");
    const adapter = new AcpProviderAdapter({
      id: "mock-acp-warm",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      idleTimeoutMs: 60_000,
    });

    try {
      // Turn 1: fresh session with systemPrompt, model, effort
      const turn1Events: CanonicalTurnEvent[] = [];
      const t1 = await adapter.runTurn({
        runId: "run-warm-1",
        cwd: process.cwd(),
        prompt: "[INSPECT_STATE]",
        systemPrompt: "You are Bot Alpha with strict workspace invariants.",
        model: "gpt-5.4",
        effort: "high",
        onEvent: (e) => turn1Events.push(e),
      });
      expect(t1.resumed).toBe(false);
      expect(t1.pid).toBeTypeOf("number");
      expect(t1.usage?.inputTokens).toBeGreaterThan(0);
      expect(turn1Events.some((e) => e.type === "usage")).toBe(true);

      const s1 = JSON.parse(t1.finalText) as {
        pid: number;
        sessionId: string;
        turnCount: number;
        model: string;
        effort: string;
        systemPrompt: string;
      };
      expect(s1.pid).toBeGreaterThan(0);
      expect(s1.turnCount).toBe(1);
      expect(s1.model).toBe("gpt-5.4");
      expect(s1.effort).toBe("high");
      expect(s1.systemPrompt).toContain("Bot Alpha");

      // Turn 2: SAME warm ACP child PID + nativeSessionRef resume + dynamic model/effort switch!
      const t2 = await adapter.runTurn({
        runId: "run-warm-2",
        cwd: process.cwd(),
        prompt: "[INSPECT_STATE]",
        nativeSessionRef: t1.sessionId,
        model: "claude-opus-4-6",
        effort: "xhigh",
        onEvent: () => undefined,
      });
      expect(t2.resumed).toBe(true);
      expect(t2.pid).toBe(t1.pid); // PROVEN: Zero cold restart! Same OS child process PID!
      expect(t2.sessionId).toBe(t1.sessionId);

      const s2 = JSON.parse(t2.finalText) as {
        pid: number;
        turnCount: number;
        model: string;
        effort: string;
      };
      expect(s2.pid).toBe(s1.pid);
      expect(s2.turnCount).toBe(2);
      expect(s2.model).toBe("claude-opus-4-6");
      expect(s2.effort).toBe("xhigh");

      // Turn 3: Live mid-turn session.steer!
      let steerResult: { delivered: boolean; mode: string } | undefined;
      let steerSent = false;
      const t3 = await adapter.runTurn({
        runId: "run-warm-steer",
        cwd: process.cwd(),
        prompt: "[STEER_TEST]",
        nativeSessionRef: t1.sessionId,
        onEvent: (e) => {
          if (e.type === "text_delta" && !steerSent) {
            steerSent = true;
            void adapter.steer("run-warm-steer", "Focus only on security checks").then((res) => {
              steerResult = res;
            });
          }
        },
      });
      expect(steerResult).toEqual({ delivered: true, mode: "native_steer" });
      expect(t3.finalText).toContain("STEER_APPLIED:Focus only on security checks");
      expect(t3.pid).toBe(t1.pid);
    } finally {
      await adapter.dispose();
      expect(adapter.warmProcessCount).toBe(0);
    }
  }, 25_000);

  it("discovers supportsEffort dynamically from session/new configOptions and maps xhigh aliases", async () => {
    const tsxCli = require.resolve("tsx/cli");
    const adapter = new AcpProviderAdapter({
      id: "mock-acp-dynamic-config",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      extraEnv: { MOCK_OMIT_INIT_CONFIG_CAP: "1" },
      idleTimeoutMs: 60_000,
    });

    try {
      const t1 = await adapter.runTurn({
        runId: "run-dyn-1",
        cwd: process.cwd(),
        prompt: "[INSPECT_STATE]",
        model: "gemini-2.5-pro",
        effort: "high",
        onEvent: () => undefined,
      });

      expect(t1.capabilities.supportsEffort).toBe(true);
      const s1 = JSON.parse(t1.finalText) as { model: string; effort: string };
      expect(s1.model).toBe("gemini-2.5-pro");
      expect(s1.effort).toBe("high");

      // xhigh should map cleanly to the provider's "max" option value
      const t2 = await adapter.runTurn({
        runId: "run-dyn-2",
        cwd: process.cwd(),
        prompt: "[INSPECT_STATE]",
        nativeSessionRef: t1.sessionId,
        effort: "xhigh",
        onEvent: () => undefined,
      });
      expect(t2.capabilities.supportsEffort).toBe(true);
      const s2 = JSON.parse(t2.finalText) as { model: string; effort: string };
      expect(s2.effort).toBe("max");
    } finally {
      await adapter.dispose();
    }
  }, 25_000);

  it("P1-1 & P1-2: advertises honest clientCapabilities=false, does not misreport supportsEffort on model-only configOptions, and drains unhealthy turns without killing sibling concurrent turns", async () => {
    const tsxCli = require.resolve("tsx/cli");

    // 1. Model-only configOptions MUST NOT falsely flip supportsEffort=true, and clientCapabilities MUST be honest false
    const modelOnlyAdapter = new AcpProviderAdapter({
      id: "mock-acp-model-only",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      extraEnv: { MOCK_MODEL_ONLY_CONFIG: "1" },
      idleTimeoutMs: 60_000,
    });
    try {
      const res = await modelOnlyAdapter.runTurn({
        runId: "run-model-only",
        cwd: process.cwd(),
        prompt: "[INSPECT_STATE]",
        model: "gpt-5.4",
        onEvent: () => undefined,
      });
      expect(res.capabilities.supportsEffort).toBe(false);
      const state = JSON.parse(res.finalText) as {
        model: string;
        clientCapabilities: { fs?: { readTextFile?: boolean; writeTextFile?: boolean }; terminal?: boolean };
      };
      expect(state.model).toBe("gpt-5.4");
      expect(state.clientCapabilities).toMatchObject({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
    } finally {
      await modelOnlyAdapter.dispose();
    }

    // 2. Concurrent turns sharing same cwd: Turn A hits cancel grace timeout -> process detaches/drains WITHOUT killing Turn B!
    const concurrentAdapter = new AcpProviderAdapter({
      id: "mock-acp-concurrent",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      idleTimeoutMs: 60_000,
    });
    try {
      const acA = new AbortController();
      const turnAPromise = concurrentAdapter.runTurn({
        runId: "run-conc-a",
        cwd: process.cwd(),
        prompt: "[IGNORE_CANCEL]",
        signal: acA.signal,
        onEvent: (e) => {
          if (e.type === "text_delta" && !acA.signal.aborted) {
            acA.abort();
          }
        },
      });
      // Give Turn A a tiny head start so Turn B shares the same warm process entry
      await new Promise((r) => setTimeout(r, 150));
      const turnBPromise = concurrentAdapter.runTurn({
        runId: "run-conc-b",
        cwd: process.cwd(),
        prompt: "[DELAYED_OK:3200]",
        onEvent: () => undefined,
      });

      const [resA, resB] = await Promise.all([turnAPromise, turnBPromise]);
      expect(resA.stopReason).toBe("cancelled");
      expect(resB.stopReason).toBe("end_turn");
      expect(resB.finalText).toContain("DELAYED_OK");
      expect(resB.pid).toBe(resA.pid);
    } finally {
      await concurrentAdapter.dispose();
    }

    // 3. Abort firing while session/set_config_option is in flight MUST cancel cleanly
    // instead of launching an un-cancellable 15s [SLOW_TASK] prompt!
    const slowConfigAdapter = new AcpProviderAdapter({
      id: "mock-acp-slow-config",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      extraEnv: { MOCK_SLOW_SET_CONFIG_MS: "250" },
      idleTimeoutMs: 60_000,
    });
    try {
      // Warm up the ACP process first so initialize completes deterministically before the test turn
      await slowConfigAdapter.runTurn({
        runId: "run-slow-cfg-warmup",
        cwd: process.cwd(),
        prompt: "[PLAIN_REPLY:warm]",
        onEvent: () => undefined,
      });

      const acCfg = new AbortController();
      const startedAt = Date.now();
      const abortTimer = setTimeout(() => acCfg.abort(), 80);
      const cancelDuringCfgRes = await slowConfigAdapter.runTurn({
        runId: "run-slow-cfg-abort",
        cwd: process.cwd(),
        prompt: "[SLOW_TASK]",
        model: "gpt-5.4",
        signal: acCfg.signal,
        onEvent: () => undefined,
      });
      clearTimeout(abortTimer);
      const elapsedMs = Date.now() - startedAt;
      expect(cancelDuringCfgRes.stopReason).toBe("cancelled");
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      await slowConfigAdapter.dispose();
    }
  }, 30_000);

  it("PR #15 P0-2/P1-2/P2-2: normalizes ACP usage across providers, wires agy bypass flag, and builds multimodal image/resource_link ContentBlocks", async () => {
    // 1. P1-2: Usage normalization across agy-acp (Gemini), codex-acp (OpenAI), and claude-acp (Anthropic)
    // agy-acp with explicit totalTokens = 311,573 + output 12,000 = 323,573 (inputTokens was uncached 155,396, cached 156,177)
    const agyWithTotal = normalizeAcpUsage(
      { inputTokens: 155_396, cachedReadTokens: 156_177, outputTokens: 12_000, totalTokens: 323_573 },
      "agy-acp",
    );
    expect(agyWithTotal).toEqual({
      inputTokens: 311_573,
      uncachedInputTokens: 155_396,
      cachedTokens: 156_177,
      outputTokens: 12_000,
    });

    // agy-acp WITHOUT totalTokens: cached > input proves uncached inputTokens semantics
    const agyWithoutTotal = normalizeAcpUsage(
      { inputTokens: 1000, cachedTokens: 3000, outputTokens: 200 },
      "agy-acp",
    );
    expect(agyWithoutTotal).toEqual({
      inputTokens: 4000,
      uncachedInputTokens: 1000,
      cachedTokens: 3000,
      outputTokens: 200,
    });

    // claude-acp (Anthropic): input_tokens is uncached, total = input + cache_read
    const claudeUsage = normalizeAcpUsage(
      { input_tokens: 2000, cache_read_input_tokens: 500, output_tokens: 150 },
      "claude-acp",
    );
    expect(claudeUsage).toEqual({
      inputTokens: 2500,
      uncachedInputTokens: 2000,
      cachedTokens: 500,
      outputTokens: 150,
    });

    // codex-acp (OpenAI): inputTokens is already inclusive of cachedTokens
    const codexUsage = normalizeAcpUsage(
      { inputTokens: 10_000, cachedTokens: 6_500, outputTokens: 1_200, totalTokens: 11_200 },
      "codex-acp",
    );
    expect(codexUsage).toEqual({
      inputTokens: 10_000,
      uncachedInputTokens: 3_500,
      cachedTokens: 6_500,
      outputTokens: 1_200,
    });

    // 2. [BE-P0-2] agy-acp launcher NEVER bakes --dangerously-skip-permissions into shared args;
    //    it preserves acpPermissionPolicy and defers CLI bypass strictly to isolated non-L0 pools
    const agyBypass = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      acpPermissionPolicy: "bypass",
    });
    expect(agyBypass.args).not.toContain("--dangerously-skip-permissions");
    expect(agyBypass.acpPermissionPolicy).toBe("bypass");
    expect(agyBypass.cliBypassArgs).toContain("--dangerously-skip-permissions");

    const agyAutoL1 = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      acpPermissionPolicy: "auto_l1",
    });
    expect(agyAutoL1.args).not.toContain("--dangerously-skip-permissions");

    const discoveredBypass = discoverInstalledAcpProviders({
      acpPermissionPolicy: "bypass",
      lookupExecutable: (name) => (name === "agy" ? "/opt/bin/agy" : null),
    });
    expect(discoveredBypass[0]?.args).not.toContain("--dangerously-skip-permissions");
    expect(discoveredBypass[0]?.acpPermissionPolicy).toBe("bypass");
    expect(discoveredBypass[0]?.cliBypassArgs).toContain("--dangerously-skip-permissions");

    // 3. P2-2: Multimodal artifacts -> ACP `image` (base64 + SHA-256 verified) & `resource_link` ContentBlocks
    const pngBytes = Buffer.from("fake-png-binary-content-for-multimodal-test");
    const pngSha = createHash("sha256").update(pngBytes).digest("hex");
    const pdfBytes = Buffer.from("%PDF-1.4 sample");
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");

    const server = createServer((req, res) => {
      if (req.url === "/img.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };
    const tsxCli = require.resolve("tsx/cli");

    const adapter = new AcpProviderAdapter({
      id: "mock-acp-mm",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
    });
    try {
      const res = await adapter.runTurn({
        runId: "run-mm-1",
        cwd: process.cwd(),
        prompt: "[INSPECT_PROMPT] Analyze this screenshot and spec.",
        artifacts: [
          {
            artifactId: "art_img_1",
            mime: "image/png",
            byteSize: pngBytes.byteLength,
            sha256: pngSha,
            filename: "screenshot.png",
            downloadUrl: `http://127.0.0.1:${addr.port}/img.png`,
          },
          {
            artifactId: "art_pdf_1",
            mime: "application/pdf",
            byteSize: pdfBytes.byteLength,
            sha256: pdfSha,
            filename: "spec.pdf",
            downloadUrl: `http://127.0.0.1:${addr.port}/spec.pdf`,
          },
        ],
        onEvent: () => undefined,
      });

      const inspected = JSON.parse(res.finalText) as {
        blocks: Array<{ type: string; mimeType?: string; dataLength?: number; name?: string }>;
      };
      expect(inspected.blocks.some((b) => b.type === "text")).toBe(true);
      const imgBlock = inspected.blocks.find((b) => b.type === "image");
      expect(imgBlock).toMatchObject({
        type: "image",
        mimeType: "image/png",
        dataLength: pngBytes.toString("base64").length,
      });
      const pdfBlock = inspected.blocks.find((b) => b.type === "resource_link");
      expect(pdfBlock).toMatchObject({
        type: "resource_link",
        name: "spec.pdf",
        mimeType: "application/pdf",
      });
    } finally {
      await adapter.dispose();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 25_000);

  it("PR #19 [BE-P0-2]: isolates L0 warm pool from L1+bypass, never injects --dangerously-skip-permissions for L0, and refreshes systemContextUpdate on Turn 2+ resume", async () => {
    const cwd = process.cwd();

    // 1. Pool key strictly separates 3 trust tiers: read_only (L0), interactive (strict_ask/auto_edit), full_access (L1/L2 + auto_l1/bypass)
    const keyL0Bypass = computePoolKey("agy-acp", cwd, null, "L0", "bypass");
    const keyL0Strict = computePoolKey("agy-acp", cwd, null, "L0", "strict_ask");
    const keyL1Bypass = computePoolKey("agy-acp", cwd, null, "L1", "bypass");
    const keyL1Auto = computePoolKey("agy-acp", cwd, null, "L1", "auto_l1");
    const keyL1Strict = computePoolKey("agy-acp", cwd, null, "L1", "strict_ask");
    const keyL2Bypass = computePoolKey("agy-acp", cwd, null, "L2", "bypass");
    const keyUnspecifiedBypass = computePoolKey("agy-acp", cwd, null, undefined, "bypass");

    expect(keyL0Bypass).not.toBe(keyL1Bypass);
    expect(keyL0Bypass).not.toBe(keyL2Bypass);
    expect(keyL0Bypass).toBe(keyL0Strict); // L0 clamps to isolated read_only tier
    expect(keyL1Auto).toBe(keyL1Bypass); // L1 + auto_l1 & L1 + bypass both map to full_access tier
    expect(keyL1Strict).not.toBe(keyL1Bypass); // strict_ask maps to interactive tier
    expect(keyL1Strict).not.toBe(keyL0Bypass); // interactive tier is distinct from read_only tier
    expect(keyUnspecifiedBypass).toBe(keyL1Bypass); // Owner default resolves to full_access tier

    // 2. Spawn args NEVER inject --dangerously-skip-permissions for L0, unspecified, or non-bypass;
    //    even if a legacy/manual config passes it inside args, it is stripped for L0!
    const agyBypassCfg = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      acpPermissionPolicy: "bypass",
      extraArgs: ["--dangerously-skip-permissions"],
    });
    expect(agyBypassCfg.args).not.toContain("--dangerously-skip-permissions");

    const rawLegacyCfg = {
      id: "agy-acp",
      command: "/usr/local/bin/agy",
      args: ["acp", "--dangerously-skip-permissions"],
      acpPermissionPolicy: "bypass" as const,
    };

    expect(resolveEffectiveSpawnArgs(agyBypassCfg, "L0", "bypass")).not.toContain(
      "--dangerously-skip-permissions",
    );
    expect(resolveEffectiveSpawnArgs(rawLegacyCfg, "L0", "bypass")).not.toContain(
      "--dangerously-skip-permissions",
    );
    expect(resolveEffectiveSpawnArgs(agyBypassCfg, "L1", "strict_ask")).not.toContain(
      "--dangerously-skip-permissions",
    );
    expect(
      resolveEffectiveSpawnArgs(agyBypassCfg, "L1", "auto_l1", undefined, {
        permissionMode: "auto_edit",
      }),
    ).not.toContain("--dangerously-skip-permissions");
    expect(resolveEffectiveSpawnArgs(agyBypassCfg, "L1", "bypass")).toContain(
      "--dangerously-skip-permissions",
    );
    expect(resolveEffectiveSpawnArgs(agyBypassCfg, "L2", "bypass")).toContain(
      "--dangerously-skip-permissions",
    );

    // 3. Real warm-pool PID isolation + Turn 2+ [SYSTEM_CONTEXT_UPDATE] delivery
    const tsxCli = require.resolve("tsx/cli");
    const adapter = new AcpProviderAdapter({
      id: "mock-acp-isolation",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      acpPermissionPolicy: "bypass",
      cliBypassArgs: ["--dangerously-skip-permissions"],
      idleTimeoutMs: 60_000,
    });

    try {
      const l0Turn1 = await adapter.runTurn({
        runId: "run-l0-1",
        cwd,
        prompt: "[ECHO_PROMPT] Read-only turn 1",
        systemPrompt: "Base read-only instructions.",
        systemContextUpdate: "Should not be prepended on fresh turn 1",
        permissionLevel: "L0",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      expect(l0Turn1.resumed).toBe(false);
      expect(l0Turn1.finalText).toContain("<system_instructions>");
      expect(l0Turn1.finalText).not.toContain("[SYSTEM_CONTEXT_UPDATE]");

      const l1BypassTurn1 = await adapter.runTurn({
        runId: "run-l1-bypass-1",
        cwd,
        prompt: "[ECHO_PROMPT] L1 bypass turn 1",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      // L0 and L1+bypass MUST NEVER share the same warm child PID
      expect(l0Turn1.pid).toBeTypeOf("number");
      expect(l1BypassTurn1.pid).toBeTypeOf("number");
      expect(l0Turn1.pid).not.toBe(l1BypassTurn1.pid);
      expect(adapter.warmProcessCount).toBe(2);

      // Turn 2 on L0 reuses the isolated L0 PID and prepends [SYSTEM_CONTEXT_UPDATE] on resume
      const l0Turn2 = await adapter.runTurn({
        runId: "run-l0-2",
        cwd,
        prompt: "[ECHO_PROMPT] Follow-up question",
        nativeSessionRef: l0Turn1.sessionId,
        permissionLevel: "L0",
        acpPermissionPolicy: "bypass",
        systemContextUpdate: "Workstream brief v2: target p99 < 120ms.",
        onEvent: () => undefined,
      });
      expect(l0Turn2.resumed).toBe(true);
      expect(l0Turn2.pid).toBe(l0Turn1.pid);
      expect(l0Turn2.finalText).toBe(
        "[SYSTEM_CONTEXT_UPDATE]\nWorkstream brief v2: target p99 < 120ms.\n[/SYSTEM_CONTEXT_UPDATE]\n\n[ECHO_PROMPT] Follow-up question",
      );

      // Turn 3 on L0 without systemContextUpdate sends the raw prompt cleanly
      const l0Turn3 = await adapter.runTurn({
        runId: "run-l0-3",
        cwd,
        prompt: "[ECHO_PROMPT] Plain follow-up",
        nativeSessionRef: l0Turn1.sessionId,
        permissionLevel: "L0",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      expect(l0Turn3.resumed).toBe(true);
      expect(l0Turn3.pid).toBe(l0Turn1.pid);
      expect(l0Turn3.finalText).toBe("[ECHO_PROMPT] Plain follow-up");

      // Turn 2 on L1+bypass reuses the isolated L1+bypass PID
      const l1BypassTurn2 = await adapter.runTurn({
        runId: "run-l1-bypass-2",
        cwd,
        prompt: "[ECHO_PROMPT] L1 bypass turn 2",
        nativeSessionRef: l1BypassTurn1.sessionId,
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      expect(l1BypassTurn2.resumed).toBe(true);
      expect(l1BypassTurn2.pid).toBe(l1BypassTurn1.pid);
    } finally {
      await adapter.dispose();
      expect(adapter.warmProcessCount).toBe(0);
    }
  }, 25_000);

  it("PR #19 [BE-NEW-P1-5]: strips all single, =value, and paired CLI bypass flag variants across Agy, Codex, Claude, custom providers, and resolveEffectiveSpawnArgs while preserving safe flags", () => {
    const safeArgs = [
      "--model",
      "gpt-5",
      "--permission-mode",
      "plan",
      "--permission-mode=acceptEdits",
      "--ask-for-approval",
      "on-request",
      "--ask-for-approval=on-failure",
      "-a",
      "untrusted",
      "-a=on-request",
      "--profile",
      "never",
      "--yolo-mode",
    ];
    const allBypassArgs = [
      "--dangerously-skip-permissions",
      "--dangerously-skip-permissions=true",
      "--allow-dangerously-skip-permissions",
      "--allow-dangerously-skip-permissions=1",
      "--dangerously-bypass-approvals-and-sandbox",
      "--dangerously-bypass-approvals-and-sandbox=true",
      "--yolo",
      "--yolo=true",
      "--full-auto",
      "--full-auto=1",
      "--permission-mode=bypassPermissions",
      "--permission-mode",
      "bypassPermissions",
      "--ask-for-approval=never",
      "-a=never",
      "--ask-for-approval",
      "never",
      "-a",
      "never",
    ];

    // 1. Direct stripCliBypassFlags strips every bypass variant and preserves every safe flag untouched
    const stripped = stripCliBypassFlags([
      safeArgs[0]!,
      safeArgs[1]!,
      ...allBypassArgs,
      ...safeArgs.slice(2),
    ]);
    expect(stripped.cleanArgs).toEqual(safeArgs);
    expect(stripped.extractedBypassArgs).toEqual(allBypassArgs);

    // 2. Agy launcher strips bypass flags from both permissionArgs and extraArgs
    const agyCfg = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      permissionArgs: ["--permission-mode", "bypassPermissions", "--yolo"],
      extraArgs: ["--dangerously-skip-permissions=true", "--profile", "never"],
      acpPermissionPolicy: "bypass",
    });
    expect(agyCfg.args).toEqual(["acp", "--profile", "never"]);
    expect(agyCfg.cliBypassArgs).toEqual([
      "--permission-mode",
      "bypassPermissions",
      "--yolo",
      "--dangerously-skip-permissions=true",
    ]);

    // 3. Codex launcher strips --dangerously-bypass-approvals-and-sandbox, --full-auto, --ask-for-approval never, -a never
    const codexCfg = buildCodexAcpLaunchConfig({
      executable: "/usr/local/bin/codex-acp",
      extraArgs: [
        "--model",
        "o3",
        "--dangerously-bypass-approvals-and-sandbox",
        "--full-auto",
        "--ask-for-approval",
        "never",
        "-a",
        "never",
        "--ask-for-approval=never",
        "-a=never",
        "--ask-for-approval",
        "on-request",
      ],
      acpPermissionPolicy: "bypass",
    });
    expect(codexCfg.args).toEqual(["--model", "o3", "--ask-for-approval", "on-request"]);
    expect(codexCfg.cliBypassArgs).toEqual([
      "--dangerously-bypass-approvals-and-sandbox",
      "--full-auto",
      "--ask-for-approval",
      "never",
      "-a",
      "never",
      "--ask-for-approval=never",
      "-a=never",
    ]);

    // 4. Claude launcher strips --dangerously-skip-permissions*, --allow-dangerously-skip-permissions*, --permission-mode=bypassPermissions, paired form
    const claudeCfg = buildClaudeAcpLaunchConfig({
      executable: "/usr/local/bin/claude-agent-acp",
      extraArgs: [
        "--permission-mode",
        "bypassPermissions",
        "--permission-mode=bypassPermissions",
        "--allow-dangerously-skip-permissions=true",
        "--permission-mode",
        "plan",
      ],
      acpPermissionPolicy: "bypass",
    });
    expect(claudeCfg.args).toEqual(["--permission-mode", "plan"]);
    expect(claudeCfg.cliBypassArgs).toEqual([
      "--permission-mode",
      "bypassPermissions",
      "--permission-mode=bypassPermissions",
      "--allow-dangerously-skip-permissions=true",
    ]);

    // 5. Custom provider discovery normalizes and strips all bypass variants while deduplicating pairs intact
    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "custom-agent",
          command: "/usr/local/bin/custom-acp",
          args: ["--profile", "never", "--yolo", "--ask-for-approval", "never", "-a", "never"],
          cliBypassArgs: ["--ask-for-approval", "never", "--full-auto"],
          acpPermissionPolicy: "bypass",
        },
      ],
    });
    const customCfg = discovered.find((p) => p.id === "custom-agent")!;
    expect(customCfg.args).toEqual(["--profile", "never"]);
    expect(customCfg.cliBypassArgs).toEqual([
      "--ask-for-approval",
      "never",
      "--full-auto",
      "--yolo",
      "-a",
      "never",
    ]);

    // 6. resolveEffectiveSpawnArgs NEVER leaks bypass flags on L0 / undefined / auto_l1 / strict_ask,
    //    even on un-normalized raw configs, and preserves 2-token pairs intact on L1/L2 + bypass
    const rawUnnormalized = {
      id: "raw-custom",
      command: "/usr/local/bin/raw-custom-acp",
      args: [
        "--profile",
        "never",
        "--yolo=true",
        "--full-auto",
        "--dangerously-bypass-approvals-and-sandbox",
        "--permission-mode",
        "bypassPermissions",
        "--ask-for-approval",
        "never",
        "-a",
        "never",
      ],
      acpPermissionPolicy: "bypass" as const,
    };

    for (const [perm, policy] of [
      ["L0", "bypass"],
      ["L1", "strict_ask"],
      ["L2", "strict_ask"],
    ] as const) {
      expect(resolveEffectiveSpawnArgs(rawUnnormalized, perm, policy)).toEqual(["--profile", "never"]);
      expect(resolveEffectiveSpawnArgs(codexCfg, perm, policy)).toEqual([
        "--model",
        "o3",
        "--ask-for-approval",
        "on-request",
      ]);
      expect(resolveEffectiveSpawnArgs(claudeCfg, perm, policy)).toEqual([
        "--permission-mode",
        "plan",
      ]);
      expect(resolveEffectiveSpawnArgs(customCfg, perm, policy)).toEqual(["--profile", "never"]);
    }

    // L1/L2 + bypass keeps --profile never AND appends paired ["--ask-for-approval", "never"] and ["-a", "never"] without dropping "never"!
    expect(resolveEffectiveSpawnArgs(customCfg, "L1", "bypass")).toEqual([
      "--profile",
      "never",
      "--ask-for-approval",
      "never",
      "--full-auto",
      "--yolo",
      "-a",
      "never",
    ]);
    expect(resolveEffectiveSpawnArgs(rawUnnormalized, "L2", "bypass")).toEqual([
      "--profile",
      "never",
      "--yolo=true",
      "--full-auto",
      "--dangerously-bypass-approvals-and-sandbox",
      "--permission-mode",
      "bypassPermissions",
      "--ask-for-approval",
      "never",
      "-a",
      "never",
    ]);
  });

  it("v0.7.2 [PR-A-P2]: fixed-point stripCliBypassFlags eliminates adversarial interleaved/nested bypass tokens", () => {
    // Interleaved single bypass token inside paired bypass flag: pass 1 strips --yolo, pass 2 strips --permission-mode bypassPermissions
    const interleaved = stripCliBypassFlags(["--permission-mode", "--yolo", "bypassPermissions"]);
    expect(interleaved.cleanArgs).toEqual([]);
    expect(interleaved.extractedBypassArgs).toEqual([
      "--yolo",
      "--permission-mode",
      "bypassPermissions",
    ]);

    // Multi-level nested pairs and single flags with surrounding safe args preserved intact
    const deeplyNested = stripCliBypassFlags([
      "--model",
      "gpt-5.4",
      "--ask-for-approval",
      "--permission-mode",
      "--full-auto",
      "bypassPermissions",
      "never",
      "-a",
      "--dangerously-skip-permissions",
      "-a=never",
      "never",
      "--profile",
      "never",
    ]);
    expect(deeplyNested.cleanArgs).toEqual(["--model", "gpt-5.4", "--profile", "never"]);
    expect(deeplyNested.cleanArgs).not.toContain("--permission-mode");
    expect(deeplyNested.cleanArgs).not.toContain("bypassPermissions");
    expect(deeplyNested.cleanArgs).not.toContain("--ask-for-approval");
    expect(deeplyNested.cleanArgs).not.toContain("-a");

    // Verify L0 never receives any surviving bypass flag even on adversarial raw configs
    const adversarialCfg = {
      id: "adversarial-acp",
      command: "/usr/local/bin/custom-acp",
      args: [
        "acp",
        "--permission-mode",
        "--yolo",
        "--dangerously-skip-permissions=true",
        "bypassPermissions",
        "--ask-for-approval",
        "--full-auto",
        "never",
      ],
      acpPermissionPolicy: "bypass" as const,
    };
    expect(resolveEffectiveSpawnArgs(adversarialCfg, "L0", "bypass")).toEqual(["acp"]);
    expect(resolveEffectiveSpawnArgs(adversarialCfg, "L1", "strict_ask")).toEqual(["acp"]);
  });

  it("v0.7.2 [PR-A-P0-3]: computes peakContextTokens accurately without inflating cumulative multi-step cached input", () => {
    // 1. Explicit ACP `used` / `contextTokens` / `peakContextTokens` extracted by normalizeAcpUsage
    expect(normalizeAcpUsage({ used: 62_500, size: 200_000 })).toEqual({
      inputTokens: 62_500,
      uncachedInputTokens: 62_500,
      cachedTokens: 0,
      outputTokens: 0,
      peakContextTokens: 62_500,
    });
    expect(
      normalizeAcpUsage(
        { inputTokens: 1_052_000, cachedTokens: 980_000, outputTokens: 12_000, contextTokens: 68_000 },
        "codex-acp",
      ),
    ).toEqual({
      inputTokens: 1_052_000,
      uncachedInputTokens: 72_000,
      cachedTokens: 980_000,
      outputTokens: 12_000,
      peakContextTokens: 68_000,
    });

    // 2. Multi-step turn with explicit per-step ACP `used` + large cumulative promptRes totals
    const withExplicitUsed = resolveTurnUsageMetrics({
      promptUsage: { inputTokens: 1_052_000, uncachedInputTokens: 72_000, cachedTokens: 980_000, outputTokens: 12_000 },
      usageUpdates: [
        { inputTokens: 42_000, uncachedInputTokens: 42_000, cachedTokens: 0, outputTokens: 0, peakContextTokens: 42_000 },
        { inputTokens: 71_000, uncachedInputTokens: 71_000, cachedTokens: 0, outputTokens: 0, peakContextTokens: 71_000 },
        { inputTokens: 66_000, uncachedInputTokens: 66_000, cachedTokens: 0, outputTokens: 0, peakContextTokens: 66_000 },
      ],
      explicitPeakContext: 71_000,
    });
    expect(withExplicitUsed).toEqual({
      inputTokens: 1_052_000,
      uncachedInputTokens: 72_000,
      cachedTokens: 980_000,
      outputTokens: 12_000,
      peakContextTokens: 71_000,
    });

    // 3. Multi-step turn with cumulative running-total usage_update notifications (no explicit `used`)
    const cumulativeUpdates = resolveTurnUsageMetrics({
      promptUsage: { inputTokens: 158_000, uncachedInputTokens: 18_000, cachedTokens: 140_000, outputTokens: 1_800 },
      usageUpdates: [
        { inputTokens: 50_000, uncachedInputTokens: 10_000, cachedTokens: 40_000, outputTokens: 500 },
        { inputTokens: 102_000, uncachedInputTokens: 14_000, cachedTokens: 88_000, outputTokens: 1_100 },
        { inputTokens: 158_000, uncachedInputTokens: 18_000, cachedTokens: 140_000, outputTokens: 1_800 },
      ],
    });
    // Step deltas: 50_500, 52_600, 56_700 -> peak = 56_700 (NOT cumulative 158_000!)
    expect(cumulativeUpdates).toEqual({
      inputTokens: 158_000,
      uncachedInputTokens: 18_000,
      cachedTokens: 140_000,
      outputTokens: 1_800,
      peakContextTokens: 56_700,
    });

    // 4. Multi-step turn with per-step usage_update notifications summing to promptUsage
    const perStepUpdates = resolveTurnUsageMetrics({
      promptUsage: { inputTokens: 158_000, uncachedInputTokens: 18_000, cachedTokens: 140_000, outputTokens: 1_800 },
      usageUpdates: [
        { inputTokens: 50_000, uncachedInputTokens: 10_000, cachedTokens: 40_000, outputTokens: 500 },
        { inputTokens: 52_000, uncachedInputTokens: 4_000, cachedTokens: 48_000, outputTokens: 600 },
        { inputTokens: 56_000, uncachedInputTokens: 4_000, cachedTokens: 52_000, outputTokens: 700 },
      ],
    });
    expect(perStepUpdates).toEqual({
      inputTokens: 158_000,
      uncachedInputTokens: 18_000,
      cachedTokens: 140_000,
      outputTokens: 1_800,
      peakContextTokens: 56_700,
    });

    // 5. Single end-of-turn cumulative usage without per-step deltas -> conservative single-call estimate
    const singleEndOfTurn = resolveTurnUsageMetrics({
      promptUsage: { inputTokens: 1_052_000, uncachedInputTokens: 72_000, cachedTokens: 980_000, outputTokens: 12_000 },
      usageUpdates: [],
    });
    expect(singleEndOfTurn).toEqual({
      inputTokens: 1_052_000,
      uncachedInputTokens: 72_000,
      cachedTokens: 980_000,
      outputTokens: 12_000,
      peakContextTokens: 84_000,
    });
  });

  it("v0.7.2 [PR-B-1]: normalizes native ACP plan/plan_update/plan_removed, parses markdown checklists, enforces hasNativePlan suppression, and handles all tool fallbacks over real stdio ACP", async () => {
    // 1. Unit checks for normalizePlanEntries, parseMarkdownPlanEntries, and fallback tool extractors
    expect(
      normalizePlanEntries([
        { content: "Step 1", status: "completed", priority: "high" },
        { content: "  ", status: "pending" },
        { task: "Step 2", status: "in-progress", activeForm: "Working on Step 2" },
        { title: "Step 3", status: "done", priority: "low" },
      ]),
    ).toEqual([
      { content: "Step 1", status: "completed", priority: "high" },
      { content: "Step 2", status: "in_progress", priority: "medium", activeForm: "Working on Step 2" },
      { content: "Step 3", status: "completed", priority: "low" },
    ]);

    const mdEntries = parseMarkdownPlanEntries([
      "# Execution Plan",
      "- [x] Inspect schemas",
      "* [X] Verify protocol contracts",
      "- [~] Implement ACP plan handler",
      "+ [-] Wire node-agent priority",
      "1. [ ] [in_progress] Add comprehensive tests",
      "2. [ ] Run CI checks (in_progress)",
      "- [ ] 🔄 Stream final report",
      "- [ ] Update docs",
      "```markdown",
      "- [ ] Ignored checklist inside fenced code block",
      "```",
    ].join("\n"));
    expect(mdEntries).toEqual([
      { content: "Inspect schemas", status: "completed", priority: "medium" },
      { content: "Verify protocol contracts", status: "completed", priority: "medium" },
      { content: "Implement ACP plan handler", status: "in_progress", priority: "medium" },
      { content: "Wire node-agent priority", status: "in_progress", priority: "medium" },
      { content: "Add comprehensive tests", status: "in_progress", priority: "medium" },
      { content: "Run CI checks", status: "in_progress", priority: "medium" },
      { content: "Stream final report", status: "in_progress", priority: "medium" },
      { content: "Update docs", status: "pending", priority: "medium" },
    ]);

    // TodoWrite fallback
    expect(
      extractPlanUpdateFromToolCall({
        name: "TodoWrite",
        rawInput: {
          todos: [
            { content: "Audit parser", status: "completed", priority: "high" },
            { task: "Patch adapter", status: "in_progress", activeForm: "Patching adapter" },
          ],
        },
      }),
    ).toEqual({
      type: "plan_update",
      source: "tool",
      entries: [
        { content: "Audit parser", status: "completed", priority: "high" },
        { content: "Patch adapter", status: "in_progress", priority: "medium", activeForm: "Patching adapter" },
      ],
    });

    // write_todos fallback (JSON-stringified rawInput)
    expect(
      extractPlanUpdateFromToolCall({
        title: "write_todos",
        rawInput: JSON.stringify({
          todos: [{ content: "Verify write_todos", status: "pending", priority: "low" }],
        }),
      }),
    ).toEqual({
      type: "plan_update",
      source: "tool",
      entries: [{ content: "Verify write_todos", status: "pending", priority: "low" }],
    });

    // Codex update_plan fallback
    expect(
      extractPlanUpdateFromToolCall({
        name: "update_plan",
        rawInput: {
          plan: [
            { step: "Clone repo", status: "completed" },
            { step: "Run test suite", status: "in_progress" },
            { step: "Open PR", status: "pending" },
          ],
        },
      }),
    ).toEqual({
      type: "plan_update",
      source: "tool",
      entries: [
        { content: "Clone repo", status: "completed", priority: "medium" },
        { content: "Run test suite", status: "in_progress", priority: "medium" },
        { content: "Open PR", status: "pending", priority: "medium" },
      ],
    });

    // Antigravity update_steps fallback (done -> completed, skipped omitted, failed -> pending)
    expect(
      extractPlanUpdateFromToolCall({
        name: "update_steps",
        rawInput: {
          steps: [
            { title: "Read spec", status: "done" },
            { title: "Optional lint", status: "skipped" },
            { title: "Build workspace", status: "in_progress" },
            { title: "Retry flaky step", status: "failed" },
            { title: "Ship release", status: "pending" },
          ],
        },
      }),
    ).toEqual({
      type: "plan_update",
      source: "tool",
      entries: [
        { content: "Read spec", status: "completed", priority: "medium" },
        { content: "Build workspace", status: "in_progress", priority: "medium" },
        { content: "Retry flaky step", status: "pending", priority: "medium" },
        { content: "Ship release", status: "pending", priority: "medium" },
      ],
    });

    // 2. Real stdio ACP integration test with a lightweight mock NDJSON ACP server
    const dir = join(tmpdir(), `nous-acp-plan-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const mockServerPath = join(dir, "plan-usage-mock-acp.mjs");
    writeFileSync(
      mockServerPath,
      `import { createInterface } from "node:readline";
let initClientCaps = null;
let sessSeq = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    initClientCaps = msg.params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: false },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "plan-sess-" + sessSeq } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text === "NATIVE_PLAN_FLOW") {
      // 1. Native plan
      notifyUpdate(sid, {
        sessionUpdate: "plan",
        entries: [
          { content: "Design schema", status: "completed", priority: "high" },
          { content: "Implement handler", status: "in_progress", priority: "medium" },
        ],
      });
      // 2. Duplicate TodoWrite tool_call MUST be suppressed because hasNativePlan is true!
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-dup-todo",
        name: "TodoWrite",
        title: "TodoWrite",
        rawInput: { todos: [{ content: "Should be suppressed", status: "pending" }] },
      });
      // 3. Native plan_update (items)
      notifyUpdate(sid, {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "plan-1",
          entries: [
            { content: "Design schema", status: "completed", priority: "high" },
            { content: "Implement handler", status: "completed", priority: "medium" },
            { content: "Write tests", status: "in_progress", priority: "low" },
          ],
        },
      });
      // 4. Native plan_update (markdown)
      notifyUpdate(sid, {
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: "plan-md",
          content: "## Checklist\\n- [x] Done step\\n- [~] Active step\\n- [ ] Next step",
        },
      });
      // 5. Native plan_removed
      notifyUpdate(sid, {
        sessionUpdate: "plan_removed",
        planId: "plan-md",
      });
      // 6. Multi-step ACP usage_update with explicit used + final cumulative prompt usage
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 48000, size: 200000 });
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 74500, size: 200000 });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ planCap: initClientCaps?.plan ?? null }) },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 1052000, cachedTokens: 980000, outputTokens: 12000, totalTokens: 1064000 },
        },
      });
      return;
    }
    if (text === "TOOL_FALLBACK_FLOW") {
      // TodoWrite with rawInput arriving on tool_call_update + duplicate repeat on completed
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-1",
        name: "TodoWrite",
        title: "TodoWrite",
      });
      notifyUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-todo-1",
        status: "in_progress",
        rawInput: { todos: [{ content: "From tool_call_update", status: "in_progress", priority: "high" }] },
      });
      notifyUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-todo-1",
        status: "completed",
        rawInput: { todos: [{ content: "From tool_call_update", status: "in_progress", priority: "high" }] },
        rawOutput: "ok",
      });
      // Codex update_plan on tool_call
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-codex-1",
        name: "update_plan",
        title: "update_plan",
        rawInput: { plan: [{ step: "Codex step", status: "completed" }] },
      });
      // Antigravity update_steps on tool_call
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-agy-1",
        name: "update_steps",
        title: "update_steps",
        rawInput: {
          steps: [
            { title: "Agy done", status: "done" },
            { title: "Agy skipped", status: "skipped" },
            { title: "Agy active", status: "in_progress" },
          ],
        },
      });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fallback-ok" },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [mockServerPath],
      idleTimeoutMs: 60_000,
    });

    try {
      // Turn 1: Native plan + plan_update (items & markdown) + plan_removed + duplicate TodoWrite suppressed + peakContextTokens
      const nativeEvents: CanonicalTurnEvent[] = [];
      const r1 = await adapter.runTurn({
        runId: "run-plan-native",
        cwd: dir,
        prompt: "NATIVE_PLAN_FLOW",
        onEvent: (e) => nativeEvents.push(e),
      });
      expect(JSON.parse(r1.finalText)).toEqual({ planCap: {} });

      const nativePlanEvents = nativeEvents.filter((e) => e.type === "plan_update");
      expect(nativePlanEvents).toEqual([
        {
          type: "plan_update",
          source: "acp",
          entries: [
            { content: "Design schema", status: "completed", priority: "high" },
            { content: "Implement handler", status: "in_progress", priority: "medium" },
          ],
        },
        {
          type: "plan_update",
          planId: "plan-1",
          source: "acp",
          entries: [
            { content: "Design schema", status: "completed", priority: "high" },
            { content: "Implement handler", status: "completed", priority: "medium" },
            { content: "Write tests", status: "in_progress", priority: "low" },
          ],
        },
        {
          type: "plan_update",
          planId: "plan-md",
          source: "acp",
          markdown: "## Checklist\n- [x] Done step\n- [~] Active step\n- [ ] Next step",
          entries: [
            { content: "Done step", status: "completed", priority: "medium" },
            { content: "Active step", status: "in_progress", priority: "medium" },
            { content: "Next step", status: "pending", priority: "medium" },
          ],
        },
        {
          type: "plan_update",
          planId: "plan-md",
          source: "acp",
          entries: [],
          removed: true,
        },
      ]);

      // Verify usage event carries BOTH cumulative billing totals AND single-call peakContextTokens!
      const usageEvent = nativeEvents.find((e) => e.type === "usage");
      expect(usageEvent).toMatchObject({
        type: "usage",
        inputTokens: 1_052_000,
        uncachedInputTokens: 72_000,
        cachedTokens: 980_000,
        outputTokens: 12_000,
        peakContextTokens: 74_500,
      });
      expect(r1.usage?.peakContextTokens).toBe(74_500);

      // Turn 2: Tool fallbacks when no native plan was emitted (plus dedup on repeated rawInput in tool_call_update)
      const fallbackEvents: CanonicalTurnEvent[] = [];
      const r2 = await adapter.runTurn({
        runId: "run-plan-fallback",
        cwd: dir,
        prompt: "TOOL_FALLBACK_FLOW",
        onEvent: (e) => fallbackEvents.push(e),
      });
      expect(r2.finalText).toBe("fallback-ok");
      const fallbackPlanEvents = fallbackEvents.filter((e) => e.type === "plan_update");
      expect(fallbackPlanEvents).toEqual([
        {
          type: "plan_update",
          source: "tool",
          entries: [{ content: "From tool_call_update", status: "in_progress", priority: "high" }],
        },
        {
          type: "plan_update",
          source: "tool",
          entries: [{ content: "Codex step", status: "completed", priority: "medium" }],
        },
        {
          type: "plan_update",
          source: "tool",
          entries: [
            { content: "Agy done", status: "completed", priority: "medium" },
            { content: "Agy active", status: "in_progress", priority: "medium" },
          ],
        },
      ]);
    } finally {
      await adapter.dispose();
    }
  }, 25_000);

  it("v0.7.2 [Wave 2a]: tags tool_start/tool_end with toolCategory & delegation metadata and emits live streaming step_usage across multi-step tool loops", async () => {
    // 1. Unit checks for resolveAcpToolCategory & buildLiveStepUsageEvent
    expect(resolveAcpToolCategory("bash", "Run test suite")).toBe("shell");
    expect(resolveAcpToolCategory(undefined, "git status && pnpm test")).toBe("shell");
    expect(resolveAcpToolCategory("read_file", "Inspect config")).toBe("file_read");
    expect(resolveAcpToolCategory("edit_file", "Patch adapter")).toBe("file_edit");
    expect(resolveAcpToolCategory("nous_bot_delegate", "Delegate work")).toBe("delegate");
    expect(resolveAcpToolCategory("mcp__nous-hub__nous_bot_delegate_batch", "Fan out")).toBe("delegate");
    expect(resolveAcpToolCategory("nous_browser_action", "Open page")).toBe("browser");
    expect(resolveAcpToolCategory("mcp__docs__query", "Query docs")).toBe("mcp");
    expect(resolveAcpToolCategory("custom_noop", "Unclassified step")).toBe("other");

    // Per-step usage updates -> running totals + accurate single-call currentContextTokens
    const step1Parsed = { inputTokens: 50_000, uncachedInputTokens: 10_000, cachedTokens: 40_000, outputTokens: 500 };
    const step2Parsed = { inputTokens: 52_000, uncachedInputTokens: 4_000, cachedTokens: 48_000, outputTokens: 600 };
    expect(
      buildLiveStepUsageEvent({
        parsed: step1Parsed,
        prevUpdate: null,
        usageUpdates: [step1Parsed],
        explicitPeakContext: null,
        stepIndex: 1,
      }),
    ).toEqual({
      type: "step_usage",
      inputTokens: 50_000,
      cachedTokens: 40_000,
      uncachedInputTokens: 10_000,
      outputTokens: 500,
      currentContextTokens: 50_500,
      stepIndex: 1,
    });
    expect(
      buildLiveStepUsageEvent({
        parsed: step2Parsed,
        prevUpdate: step1Parsed,
        usageUpdates: [step1Parsed, step2Parsed],
        explicitPeakContext: null,
        stepIndex: 2,
      }),
    ).toEqual({
      type: "step_usage",
      inputTokens: 102_000,
      cachedTokens: 88_000,
      uncachedInputTokens: 14_000,
      outputTokens: 1_100,
      currentContextTokens: 52_600,
      stepIndex: 2,
    });

    // 2. Real stdio ACP multi-step tool loop verifying toolCategory + delegation metadata + live step_usage
    const dir = join(
      tmpdir(),
      `nous-acp-step-usage-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const mockServerPath = join(dir, "step-usage-mock-acp.mjs");
    writeFileSync(
      mockServerPath,
      `import { createInterface } from "node:readline";
let sessSeq = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: { loadSession: false } },
    });
    return;
  }
  if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "su-sess-" + sessSeq } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text === "MULTI_STEP_LOOP") {
      // Step 1: file_read + per-step usage_update
      notifyUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "read_file", title: "Read package.json", rawInput: { path: "package.json" } });
      notifyUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "{}" });
      notifyUpdate(sid, {
        sessionUpdate: "usage_update",
        used: 32500,
        size: 200000,
        _meta: { inputTokens: 32000, cachedTokens: 24000, outputTokens: 500 },
      });

      // Step 2: shell + per-step usage_update
      notifyUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "tc-2", name: "bash", title: "pnpm test", rawInput: { cmd: "pnpm test" } });
      notifyUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "completed", rawOutput: "ok" });
      notifyUpdate(sid, {
        sessionUpdate: "usage_update",
        used: 38700,
        size: 200000,
        _meta: { inputTokens: 38000, cachedTokens: 31000, outputTokens: 700 },
      });

      // Step 3: delegate tool returning childSessionId + batchId + final step usage_update
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-3",
        name: "mcp__nous-hub__nous_bot_delegate",
        title: "Delegate subtask",
        rawInput: { targetBot: "worker-bot", prompt: "Inspect build" },
      });
      notifyUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-3",
        status: "completed",
        rawOutput: JSON.stringify({ childSessionId: "sess_child_abc", batchId: "batch_xyz", toolCategory: "delegate" }),
      });
      notifyUpdate(sid, {
        sessionUpdate: "usage_update",
        used: 44900,
        size: 200000,
        _meta: { inputTokens: 44000, cachedTokens: 39000, outputTokens: 900 },
      });

      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "multi-step-done" } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 114000, cachedTokens: 94000, outputTokens: 2100, totalTokens: 116100 },
        },
      });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [mockServerPath],
      idleTimeoutMs: 60_000,
    });

    try {
      const events: CanonicalTurnEvent[] = [];
      const res = await adapter.runTurn({
        runId: "run-step-usage-1",
        cwd: dir,
        prompt: "MULTI_STEP_LOOP",
        onEvent: (e) => events.push(e),
      });
      expect(res.finalText).toBe("multi-step-done");

      // Verify tool_start and tool_end categories + delegation linkage
      const toolStarts = events.filter((e) => e.type === "tool_start");
      const toolEnds = events.filter((e) => e.type === "tool_end");
      expect(toolStarts.map((e) => ({ callId: e.callId, toolCategory: e.toolCategory }))).toEqual([
        { callId: "tc-1", toolCategory: "file_read" },
        { callId: "tc-2", toolCategory: "shell" },
        { callId: "tc-3", toolCategory: "delegate" },
      ]);
      expect(toolEnds.map((e) => ({
        callId: e.callId,
        toolCategory: e.toolCategory,
        delegatedSessionId: e.delegatedSessionId,
        batchId: e.batchId,
      }))).toEqual([
        { callId: "tc-1", toolCategory: "file_read", delegatedSessionId: undefined, batchId: undefined },
        { callId: "tc-2", toolCategory: "shell", delegatedSessionId: undefined, batchId: undefined },
        { callId: "tc-3", toolCategory: "delegate", delegatedSessionId: "sess_child_abc", batchId: "batch_xyz" },
      ]);

      // Verify live streaming step_usage sequence (cumulative totals + single-call currentContextTokens)
      const stepUsages = events.filter((e) => e.type === "step_usage");
      expect(stepUsages).toEqual([
        {
          type: "step_usage",
          inputTokens: 32_000,
          cachedTokens: 24_000,
          uncachedInputTokens: 8_000,
          outputTokens: 500,
          currentContextTokens: 32_500,
          stepIndex: 1,
        },
        {
          type: "step_usage",
          inputTokens: 70_000,
          cachedTokens: 55_000,
          uncachedInputTokens: 15_000,
          outputTokens: 1_200,
          currentContextTokens: 38_700,
          stepIndex: 2,
        },
        {
          type: "step_usage",
          inputTokens: 114_000,
          cachedTokens: 94_000,
          uncachedInputTokens: 20_000,
          outputTokens: 2_100,
          currentContextTokens: 44_900,
          stepIndex: 3,
        },
      ]);

      // Verify final durable usage keeps cumulative billing totals + accurate single-call peakContextTokens
      const finalUsage = events.find((e) => e.type === "usage");
      expect(finalUsage).toMatchObject({
        type: "usage",
        inputTokens: 114_000,
        uncachedInputTokens: 20_000,
        cachedTokens: 94_000,
        outputTokens: 2_100,
        peakContextTokens: 44_900,
      });
    } finally {
      await adapter.dispose();
    }
  }, 25_000);

  it("v0.7.2 [BE-P1-2 & BE-P1-6 #3]: preserves single-step high-cache context, accumulates 2-step per-step growth without promptUsage, accumulates queued steer rounds, and enforces plan length caps", async () => {
    // 1. Single-step call (`toolCalls === 0` or only 1 `usage_update`) without explicit `used`/`contextTokens`:
    //    prompt cache still consumes context window -> peakContextTokens = inputTokens + outputTokens (NEVER subtract cachedTokens!)
    const singleStepZeroTools = resolveTurnUsageMetrics({
      promptUsage: {
        inputTokens: 190_000,
        uncachedInputTokens: 4_000,
        cachedTokens: 186_000,
        outputTokens: 1_000,
      },
      usageUpdates: [],
      toolCalls: 0,
    });
    expect(singleStepZeroTools).toEqual({
      inputTokens: 190_000,
      uncachedInputTokens: 4_000,
      cachedTokens: 186_000,
      outputTokens: 1_000,
      peakContextTokens: 191_000,
    });

    const singleUsageUpdateOnly = resolveTurnUsageMetrics({
      promptUsage: null,
      usageUpdates: [
        {
          inputTokens: 190_000,
          uncachedInputTokens: 4_000,
          cachedTokens: 186_000,
          outputTokens: 1_000,
        },
      ],
    });
    expect(singleUsageUpdateOnly).toEqual({
      inputTokens: 190_000,
      uncachedInputTokens: 4_000,
      cachedTokens: 186_000,
      outputTokens: 1_000,
      peakContextTokens: 191_000,
    });

    // Multi-step without usage_updates (e.g. toolCalls=1 -> 2 LLM calls) applies pigeonhole floor so high-cache 2-step doesn't collapse to 12k
    const twoStepNoUpdates = resolveTurnUsageMetrics({
      promptUsage: {
        inputTokens: 380_000,
        uncachedInputTokens: 10_000,
        cachedTokens: 370_000,
        outputTokens: 2_000,
      },
      usageUpdates: [],
      toolCalls: 1,
    });
    expect(twoStepNoUpdates?.peakContextTokens).toBe(191_000);

    // 2. 2-step / multi-step call without `promptUsage` where step 2 > step 1 (e.g. 10k -> 30k after reading a large file):
    //    MUST accumulate billing totals across steps (40k total) without falsely treating 30k as cumulative and dropping step 1!
    const twoStepGrowth = resolveTurnUsageMetrics({
      promptUsage: null,
      usageUpdates: [
        { inputTokens: 10_000, uncachedInputTokens: 10_000, cachedTokens: 0, outputTokens: 500 },
        { inputTokens: 30_000, uncachedInputTokens: 22_000, cachedTokens: 8_000, outputTokens: 800 },
      ],
    });
    expect(twoStepGrowth).toEqual({
      inputTokens: 40_000,
      uncachedInputTokens: 32_000,
      cachedTokens: 8_000,
      outputTokens: 1_300,
      peakContextTokens: 30_800,
    });

    const threeStepGrowth = resolveTurnUsageMetrics({
      promptUsage: null,
      usageUpdates: [
        { inputTokens: 10_000, uncachedInputTokens: 10_000, cachedTokens: 0, outputTokens: 500 },
        { inputTokens: 30_000, uncachedInputTokens: 21_000, cachedTokens: 9_000, outputTokens: 800 },
        { inputTokens: 50_000, uncachedInputTokens: 22_000, cachedTokens: 28_000, outputTokens: 1_000 },
      ],
    });
    expect(threeStepGrowth).toEqual({
      inputTokens: 90_000,
      uncachedInputTokens: 53_000,
      cachedTokens: 37_000,
      outputTokens: 2_300,
      peakContextTokens: 51_000,
    });

    // Live step_usage on 10k -> 30k per-step growth also accumulates accurately
    const stepA = { inputTokens: 10_000, uncachedInputTokens: 10_000, cachedTokens: 0, outputTokens: 500 };
    const stepB = { inputTokens: 30_000, uncachedInputTokens: 22_000, cachedTokens: 8_000, outputTokens: 800 };
    expect(
      buildLiveStepUsageEvent({
        parsed: stepB,
        prevUpdate: stepA,
        usageUpdates: [stepA, stepB],
        explicitPeakContext: null,
        stepIndex: 2,
      }),
    ).toEqual({
      type: "step_usage",
      inputTokens: 40_000,
      cachedTokens: 8_000,
      uncachedInputTokens: 32_000,
      outputTokens: 1_300,
      currentContextTokens: 30_800,
      stepIndex: 2,
    });

    // True cumulative stream without promptUsage (cachedTokens > prev context) is still detected as cumulative
    const trueCumulativeNoPrompt = resolveTurnUsageMetrics({
      promptUsage: null,
      usageUpdates: [
        { inputTokens: 50_000, uncachedInputTokens: 10_000, cachedTokens: 40_000, outputTokens: 500 },
        { inputTokens: 102_000, uncachedInputTokens: 14_000, cachedTokens: 88_000, outputTokens: 1_100 },
      ],
    });
    expect(trueCumulativeNoPrompt).toEqual({
      inputTokens: 102_000,
      uncachedInputTokens: 14_000,
      cachedTokens: 88_000,
      outputTokens: 1_100,
      peakContextTokens: 52_600,
    });

    // 3. Direct unit check for mergeTurnUsageRounds (sum billing totals, max peakContextTokens)
    expect(
      mergeTurnUsageRounds([
        { inputTokens: 10_000, uncachedInputTokens: 4_000, cachedTokens: 6_000, outputTokens: 500, peakContextTokens: 10_500 },
        { inputTokens: 14_000, uncachedInputTokens: 4_000, cachedTokens: 10_000, outputTokens: 700, peakContextTokens: 14_700 },
        { inputTokens: 12_000, uncachedInputTokens: 2_000, cachedTokens: 10_000, outputTokens: 400, peakContextTokens: 12_400 },
      ]),
    ).toEqual({
      inputTokens: 36_000,
      uncachedInputTokens: 10_000,
      cachedTokens: 26_000,
      outputTokens: 1_600,
      peakContextTokens: 14_700,
    });

    // 4. [BE-P1-6 #3] Plan truncation unit checks (`content <= 512`, `activeForm <= 256`, `planId <= 128`)
    const longContent = "C".repeat(700);
    const longActiveForm = "A".repeat(400);
    const longPlanId = "P".repeat(250);
    const normalizedEntries = normalizePlanEntries([
      { content: longContent, status: "in_progress", priority: "high", activeForm: longActiveForm },
    ]);
    expect(normalizedEntries).toHaveLength(1);
    expect(normalizedEntries[0]!.content).toHaveLength(512);
    expect(normalizedEntries[0]!.activeForm).toHaveLength(256);

    const normalizedMdEntries = parseMarkdownPlanEntries(`- [ ] ${"M".repeat(700)}`);
    expect(normalizedMdEntries).toHaveLength(1);
    expect(normalizedMdEntries[0]!.content).toHaveLength(512);

    expect(normalizePlanId(longPlanId)).toHaveLength(128);
    expect(normalizePlanId("   ")).toBeUndefined();

    // 5. Real stdio ACP integration test for:
    //    - queued steer loop billing accumulation + max peakContextTokens
    //    - single-step high-cache turn peakContextTokens (0 tool calls, no `used`)
    //    - overlong planId / content / activeForm truncation over live ACP notifications
    const dir = join(
      tmpdir(),
      `nous-acp-steer-plan-bounds-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const mockServerPath = join(dir, "steer-bounds-mock-acp.mjs");
    writeFileSync(
      mockServerPath,
      `import { createInterface } from "node:readline";
let sessSeq = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    // Advertise supportsSteer = false so adapter uses queued prompt_followup steer loop
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: { loadSession: false } },
    });
    return;
  }
  if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sb-sess-" + sessSeq } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text === "QUEUED_STEER_ROUND_1") {
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "round1;" } });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 10000, cachedTokens: 6000, outputTokens: 500, totalTokens: 10500 },
          },
        });
      }, 60);
      return;
    }
    if (text === "STEER_FOLLOWUP_1") {
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "round2;" } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 14000, cachedTokens: 10000, outputTokens: 700, totalTokens: 14700 },
        },
      });
      return;
    }
    if (text === "SINGLE_STEP_HIGH_CACHE") {
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cached-ok" } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 190000, cachedTokens: 186000, outputTokens: 1000, totalTokens: 191000 },
        },
      });
      return;
    }
    if (text === "LONG_PLAN_PAYLOAD") {
      notifyUpdate(sid, {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "p".repeat(220),
          entries: [
            { content: "x".repeat(750), status: "in_progress", priority: "high" },
          ],
        },
      });
      notifyUpdate(sid, {
        sessionUpdate: "plan_removed",
        planId: "r".repeat(220),
      });
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plan-capped" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "LONG_TOOL_PLAN_PAYLOAD") {
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-long-todo",
        name: "TodoWrite",
        title: "TodoWrite",
        rawInput: {
          todos: [
            { content: "t".repeat(750), status: "in_progress", priority: "high", activeForm: "a".repeat(380) },
          ],
        },
      });
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tool-plan-capped" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [mockServerPath],
      idleTimeoutMs: 60_000,
    });

    try {
      // Queued steer loop accumulates BOTH promptRes rounds!
      const steerEvents: CanonicalTurnEvent[] = [];
      let steerQueued = false;
      let steerRes: { delivered: boolean; mode: string } | undefined;
      const rSteer = await adapter.runTurn({
        runId: "run-queued-steer-usage",
        cwd: dir,
        prompt: "QUEUED_STEER_ROUND_1",
        onEvent: (e) => {
          steerEvents.push(e);
          if (e.type === "text_delta" && !steerQueued) {
            steerQueued = true;
            void adapter.steer("run-queued-steer-usage", "STEER_FOLLOWUP_1").then((r) => {
              steerRes = r;
            });
          }
        },
      });
      expect(steerRes).toEqual({ delivered: true, mode: "prompt_followup" });
      expect(rSteer.finalText).toBe("round1;round2;");
      expect(rSteer.usage).toMatchObject({
        inputTokens: 24_000,
        uncachedInputTokens: 8_000,
        cachedTokens: 16_000,
        outputTokens: 1_200,
        peakContextTokens: 14_700,
      });
      const steerUsageEvent = steerEvents.find((e) => e.type === "usage");
      expect(steerUsageEvent).toMatchObject({
        type: "usage",
        inputTokens: 24_000,
        uncachedInputTokens: 8_000,
        cachedTokens: 16_000,
        outputTokens: 1_200,
        peakContextTokens: 14_700,
      });
      // Verify steer_consumed was emitted when queuedSteers drained
      expect(steerEvents.some((e) => e.type === "steer_consumed")).toBe(true);

      // Single-step high-cache turn (0 tool calls, no explicit `used`) reports full 191_000 peakContextTokens!
      const rSingle = await adapter.runTurn({
        runId: "run-single-high-cache",
        cwd: dir,
        prompt: "SINGLE_STEP_HIGH_CACHE",
        onEvent: () => undefined,
      });
      expect(rSingle.usage).toMatchObject({
        inputTokens: 190_000,
        uncachedInputTokens: 4_000,
        cachedTokens: 186_000,
        outputTokens: 1_000,
        peakContextTokens: 191_000,
      });

      // Overlong planId & content on native plan_update/plan_removed are truncated cleanly to 128 / 512 chars!
      const planEvents: CanonicalTurnEvent[] = [];
      await adapter.runTurn({
        runId: "run-long-plan",
        cwd: dir,
        prompt: "LONG_PLAN_PAYLOAD",
        onEvent: (e) => planEvents.push(e),
      });
      const updates = planEvents.filter((e) => e.type === "plan_update");
      expect(updates).toHaveLength(2);
      expect(updates[0]!.planId).toHaveLength(128);
      expect(updates[0]!.entries[0]!.content).toHaveLength(512);
      expect(updates[1]!.planId).toHaveLength(128);
      expect(updates[1]!.removed).toBe(true);

      // Overlong content & activeForm on TodoWrite tool fallback are truncated cleanly to 512 / 256 chars!
      const toolPlanEvents: CanonicalTurnEvent[] = [];
      await adapter.runTurn({
        runId: "run-long-tool-plan",
        cwd: dir,
        prompt: "LONG_TOOL_PLAN_PAYLOAD",
        onEvent: (e) => toolPlanEvents.push(e),
      });
      const toolUpdates = toolPlanEvents.filter((e) => e.type === "plan_update");
      expect(toolUpdates).toHaveLength(1);
      expect(toolUpdates[0]!.entries[0]!.content).toHaveLength(512);
      expect(toolUpdates[0]!.entries[0]!.activeForm).toHaveLength(256);
    } finally {
      await adapter.dispose();
    }
  }, 25_000);

  it("v0.7.2 [BE-R2-P1-5]: detects cold-cache Turn 1 cumulative usage streams without used/_meta.cumulative and honors explicitCumulative provider config", async () => {
    // 1. Cold-cache Turn 1 cumulative stream [10k/out 100, 22k/out 250, 36k/out 420] without promptUsage/used/_meta.cumulative:
    //    MUST resolve to 36k total input (NOT 68k double-counted!) and peakContextTokens = max(10_100, 12_150, 14_170) = 14_170.
    const coldStep1 = { inputTokens: 10_000, uncachedInputTokens: 10_000, cachedTokens: 0, outputTokens: 100 };
    const coldStep2 = { inputTokens: 22_000, uncachedInputTokens: 22_000, cachedTokens: 0, outputTokens: 250 };
    const coldStep3 = { inputTokens: 36_000, uncachedInputTokens: 36_000, cachedTokens: 0, outputTokens: 420 };

    expect(
      resolveTurnUsageMetrics({
        promptUsage: null,
        usageUpdates: [coldStep1, coldStep2, coldStep3],
      }),
    ).toEqual({
      inputTokens: 36_000,
      uncachedInputTokens: 36_000,
      cachedTokens: 0,
      outputTokens: 420,
      peakContextTokens: 14_170,
    });

    // Live step_usage at step 3 also recognizes cumulative running totals (36k, NOT 68k)
    expect(
      buildLiveStepUsageEvent({
        parsed: coldStep3,
        prevUpdate: coldStep2,
        usageUpdates: [coldStep1, coldStep2, coldStep3],
        explicitPeakContext: null,
        stepIndex: 3,
      }),
    ).toEqual({
      type: "step_usage",
      inputTokens: 36_000,
      cachedTokens: 0,
      uncachedInputTokens: 36_000,
      outputTokens: 420,
      currentContextTokens: 14_170,
      stepIndex: 3,
    });

    // 2. Turn 1 cold-start (cached=0 on step 1) with warming cache on steps 2 & 3 (where Proof B is mathematically impossible):
    //    [10k/cached 0/out 100, 22k/cached 9k/out 250, 36k/cached 20k/out 420] -> cumulative 36k (NOT 68k!)
    const warmingCumulative = resolveTurnUsageMetrics({
      promptUsage: null,
      usageUpdates: [
        { inputTokens: 10_000, uncachedInputTokens: 10_000, cachedTokens: 0, outputTokens: 100 },
        { inputTokens: 22_000, uncachedInputTokens: 13_000, cachedTokens: 9_000, outputTokens: 250 },
        { inputTokens: 36_000, uncachedInputTokens: 16_000, cachedTokens: 20_000, outputTokens: 420 },
      ],
    });
    expect(warmingCumulative).toEqual({
      inputTokens: 36_000,
      uncachedInputTokens: 16_000,
      cachedTokens: 20_000,
      outputTokens: 420,
      peakContextTokens: 14_170,
    });

    // 3. When explicit `used` (peakContextTokens) matches each update's inputTokens, Proof C MUST NOT override authoritative per-step `used`
    const explicitUsedPerStep = resolveTurnUsageMetrics({
      promptUsage: null,
      usageUpdates: [
        { inputTokens: 10_000, uncachedInputTokens: 10_000, cachedTokens: 0, outputTokens: 100, peakContextTokens: 10_100 },
        { inputTokens: 22_000, uncachedInputTokens: 22_000, cachedTokens: 0, outputTokens: 250, peakContextTokens: 22_250 },
        { inputTokens: 36_000, uncachedInputTokens: 36_000, cachedTokens: 0, outputTokens: 420, peakContextTokens: 36_420 },
      ],
    });
    expect(explicitUsedPerStep).toEqual({
      inputTokens: 68_000,
      uncachedInputTokens: 68_000,
      cachedTokens: 0,
      outputTokens: 770,
      peakContextTokens: 36_420,
    });

    // 4. Real stdio ACP integration test: auto-detected 3-step cold-cache cumulative AND config.explicitCumulative=true on 2-step stream
    const dir = join(
      tmpdir(),
      `nous-acp-cold-cumulative-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const mockServerPath = join(dir, "cold-cumulative-mock-acp.mjs");
    writeFileSync(
      mockServerPath,
      `import { createInterface } from "node:readline";
let sessSeq = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: { loadSession: false } },
    });
    return;
  }
  if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cc-sess-" + sessSeq } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text === "COLD_CUMULATIVE_3_STEP") {
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 0, size: 200000, _meta: { inputTokens: 10000, cachedTokens: 0, outputTokens: 100 } });
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 0, size: 200000, _meta: { inputTokens: 22000, cachedTokens: 0, outputTokens: 250 } });
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 0, size: 200000, _meta: { inputTokens: 36000, cachedTokens: 0, outputTokens: 420 } });
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cold-3-done" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "COLD_CUMULATIVE_2_STEP") {
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 0, size: 200000, _meta: { inputTokens: 10000, cachedTokens: 0, outputTokens: 100 } });
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 0, size: 200000, _meta: { inputTokens: 22000, cachedTokens: 0, outputTokens: 250 } });
      notifyUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cold-2-done" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const autoAdapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [mockServerPath],
      idleTimeoutMs: 60_000,
    });
    const explicitAdapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [mockServerPath],
      explicitCumulative: true,
      idleTimeoutMs: 60_000,
    });

    try {
      const autoEvents: CanonicalTurnEvent[] = [];
      const autoRes = await autoAdapter.runTurn({
        runId: "run-cold-3",
        cwd: dir,
        prompt: "COLD_CUMULATIVE_3_STEP",
        onEvent: (e) => autoEvents.push(e),
      });
      expect(autoRes.usage).toMatchObject({
        inputTokens: 36_000,
        uncachedInputTokens: 36_000,
        cachedTokens: 0,
        outputTokens: 420,
        peakContextTokens: 14_170,
      });
      const autoStepUsages = autoEvents.filter((e) => e.type === "step_usage");
      expect(autoStepUsages).toHaveLength(3);
      expect(autoStepUsages[2]).toEqual({
        type: "step_usage",
        inputTokens: 36_000,
        cachedTokens: 0,
        uncachedInputTokens: 36_000,
        outputTokens: 420,
        currentContextTokens: 14_170,
        stepIndex: 3,
      });

      const explicitEvents: CanonicalTurnEvent[] = [];
      const explicitRes = await explicitAdapter.runTurn({
        runId: "run-cold-2-explicit",
        cwd: dir,
        prompt: "COLD_CUMULATIVE_2_STEP",
        onEvent: (e) => explicitEvents.push(e),
      });
      expect(explicitRes.usage).toMatchObject({
        inputTokens: 22_000,
        uncachedInputTokens: 22_000,
        cachedTokens: 0,
        outputTokens: 250,
        peakContextTokens: 12_150,
      });
      const explicitStepUsages = explicitEvents.filter((e) => e.type === "step_usage");
      expect(explicitStepUsages).toEqual([
        {
          type: "step_usage",
          inputTokens: 10_000,
          cachedTokens: 0,
          uncachedInputTokens: 10_000,
          outputTokens: 100,
          currentContextTokens: 10_100,
          stepIndex: 1,
        },
        {
          type: "step_usage",
          inputTokens: 22_000,
          cachedTokens: 0,
          uncachedInputTokens: 22_000,
          outputTokens: 250,
          currentContextTokens: 12_150,
          stepIndex: 2,
        },
      ]);
    } finally {
      await autoAdapter.dispose();
      await explicitAdapter.dispose();
    }
  }, 25_000);

  it("handles missing ACP executable spawn ENOENT cleanly without emitting an uncaught error event", async () => {
    const dir = join(tmpdir(), `nous-acp-missing-bin-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);

    const missingCommand = join(dir, "nonexistent-acp-binary-that-never-exists");
    const adapter = new AcpProviderAdapter({
      id: "missing-acp",
      command: missingCommand,
      args: [],
      initializeTimeoutMs: 10_000,
    });

    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);

    try {
      const startedAt = Date.now();
      let caught: unknown;
      try {
        await adapter.runTurn({
          runId: "run-missing-bin",
          cwd: dir,
          prompt: "hello",
          onEvent: () => undefined,
        });
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startedAt;

      expect(caught).toBeInstanceOf(Error);
      const err = caught as NodeJS.ErrnoException;
      expect(err.message).toContain('Failed to spawn ACP provider "missing-acp"');
      expect(err.message).toMatch(/ENOENT/i);
      expect(err.code).toBe("ENOENT");
      // Must fail promptly on spawn error without hanging on childClosed (2s) or initTimeout (10s)
      expect(elapsedMs).toBeLessThan(1_800);
      expect(adapter.warmProcessCount).toBe(0);

      // Give event loop a brief tick to verify zero delayed uncaught/unhandled rejections
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
      await adapter.dispose();
    }
  }, 15_000);

  it("P1: closes tool_call arriving already completed/failed without duplicate tool_end on late update, and closes dangling tool_start before done and on error", async () => {
    const dir = join(tmpdir(), `nous-acp-tool-closure-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mockScript = join(dir, "mock-acp-tool-closure.mjs");
    writeFileSync(
      mockScript,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let sSeq = 1;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-tc-" + (sSeq++) } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text.includes("DONE_CASE")) {
      // 1. tool_call arriving already completed + duplicate late tool_call_update
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-imm-ok",
            name: "read_file",
            title: "Read File",
            status: "completed",
            rawInput: { path: "a.ts" },
            rawOutput: { content: "hello" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-imm-ok",
            status: "completed",
            rawOutput: { content: "duplicate" },
          },
        },
      });
      // 2. tool_call arriving already failed
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-imm-fail",
            name: "read_file",
            title: "Read Missing",
            status: "failed",
            rawOutput: { error: "ENOENT" },
          },
        },
      });
      // 3. Dangling tool_call with no terminal tool_call_update before done
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-dangling-ok",
            name: "update_steps",
            title: "Update Steps",
            status: "in_progress",
            rawInput: { steps: [] },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("ERROR_CASE")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-dangling-err",
            name: "run_command",
            title: "Run Command",
            status: "in_progress",
            rawInput: { command: "echo hi" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Simulated provider failure" } });
      return;
    }
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "mock-tool-closure",
      command: process.execPath,
      args: [mockScript],
      idleTimeoutMs: 60_000,
    });

    try {
      const doneEvents: CanonicalTurnEvent[] = [];
      const res = await adapter.runTurn({
        runId: "run-tc-done",
        cwd: dir,
        prompt: "DONE_CASE",
        onEvent: (ev) => doneEvents.push(ev),
      });
      expect(res.finalText).toBe("All done");

      const toolStarts = doneEvents.filter((e) => e.type === "tool_start");
      const toolEnds = doneEvents.filter((e) => e.type === "tool_end");
      expect(toolStarts.map((e) => (e.type === "tool_start" ? e.callId : ""))).toEqual([
        "tc-imm-ok",
        "tc-imm-fail",
        "tc-dangling-ok",
      ]);
      // Exactly 1 tool_end per tool_start (no duplicate for tc-imm-ok!)
      expect(toolEnds.map((e) => (e.type === "tool_end" ? e.callId : ""))).toEqual([
        "tc-imm-ok",
        "tc-imm-fail",
        "tc-dangling-ok",
      ]);

      const endImmOk = toolEnds.find((e) => e.type === "tool_end" && e.callId === "tc-imm-ok");
      expect(endImmOk).toMatchObject({
        type: "tool_end",
        callId: "tc-imm-ok",
        isError: false,
        durationMs: 0,
      });
      if (endImmOk?.type === "tool_end") {
        expect(endImmOk.output).toContain("hello");
        expect(endImmOk.output).not.toContain("duplicate");
      }

      const endImmFail = toolEnds.find((e) => e.type === "tool_end" && e.callId === "tc-imm-fail");
      expect(endImmFail).toMatchObject({
        type: "tool_end",
        callId: "tc-imm-fail",
        isError: true,
        durationMs: 0,
      });

      const endDanglingIdx = doneEvents.findIndex(
        (e) => e.type === "tool_end" && e.callId === "tc-dangling-ok",
      );
      const doneIdx = doneEvents.findIndex((e) => e.type === "done");
      expect(endDanglingIdx).toBeGreaterThan(-1);
      expect(doneIdx).toBeGreaterThan(endDanglingIdx);
      expect(doneEvents[endDanglingIdx]).toMatchObject({
        type: "tool_end",
        callId: "tc-dangling-ok",
        output: "",
        isError: false,
      });

      // Error case: dangling tool_call is closed with isError: true before rejection
      const errEvents: CanonicalTurnEvent[] = [];
      await expect(
        adapter.runTurn({
          runId: "run-tc-err",
          cwd: dir,
          prompt: "ERROR_CASE",
          onEvent: (ev) => errEvents.push(ev),
        }),
      ).rejects.toThrow();
      const errEnd = errEvents.find(
        (e) => e.type === "tool_end" && e.callId === "tc-dangling-err",
      );
      expect(errEnd).toMatchObject({
        type: "tool_end",
        callId: "tc-dangling-err",
        output: "",
        isError: true,
      });
    } finally {
      await adapter.dispose();
    }
  }, 20_000);
});
