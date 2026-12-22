import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  buildCrossProviderHandoffPrompt,
  discoverInstalledAcpProviders,
  normalizeAgyAppDataDir,
  resolveDirectExecutable,
  sanitizeAgentEnv,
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

    // Auto-discovery + custom override
    const discovered = discoverInstalledAcpProviders({
      appDataDir: "nous-discovered-agy",
      lookupExecutable: (name) => {
        if (name === "agy") return "/opt/bin/agy";
        if (name === "codex-acp") return "/opt/bin/codex-acp";
        return null;
      },
      customProviders: [{ id: "custom-acp", command: process.execPath, args: ["-v"] }],
    });
    expect(discovered.map((p) => p.id)).toEqual(["agy-acp", "codex-acp", "custom-acp"]);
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
});
