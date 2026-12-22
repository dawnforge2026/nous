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

  it("builds agy-acp/codex-acp/claude-acp launchers, rejects raw npx, and unwraps Windows .cmd shims", () => {
    expect(() => resolveDirectExecutable("npx")).toThrow(/Refusing to launch/);
    expect(() => resolveDirectExecutable("C:\\Program Files\\nodejs\\npx.cmd")).toThrow(
      /Refusing to launch/,
    );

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

    // Standard launchers
    const agy = buildAgyAcpLaunchConfig({
      executable: "/usr/local/bin/agy",
      appDataDir: join(dir, "agy-data"),
      geminiDir: join(dir, "gemini-dir"),
      permissionArgs: ["--permission-mode", "ask"],
    });
    expect(agy.id).toBe("agy-acp");
    expect(agy.command).toBe("/usr/local/bin/agy");
    expect(agy.args).toContain("acp");
    expect(agy.args).toContain("--app-data-dir");
    expect(agy.args).toContain("--gemini-dir");
    expect(agy.args).toContain("--permission-mode");

    const codex = buildCodexAcpLaunchConfig({ executable: "/usr/local/bin/codex-acp" });
    expect(codex.id).toBe("codex-acp");

    const claude = buildClaudeAcpLaunchConfig({ executable: "/usr/local/bin/claude-agent-acp" });
    expect(claude.id).toBe("claude-acp");

    // Auto-discovery + custom override
    const discovered = discoverInstalledAcpProviders({
      appDataDir: join(dir, "agy-data"),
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
});
