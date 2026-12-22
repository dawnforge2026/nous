import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  buildCrossProviderHandoffPrompt,
  sanitizeAgentEnv,
} from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

describe("@nous/provider-acp", () => {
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

  it("drives a real stdio ACP turn with streaming events, L2 synchronous approve/reject, and abort cancel", async () => {
    const tsxCli = require.resolve("tsx/cli");
    const adapter = new AcpProviderAdapter({
      id: "mock-acp",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
    });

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
  }, 20_000);
});
