import { describe, expect, it } from "vitest";
import {
  deriveSidechatTitle,
  RunTurnParamsSchema,
  SessionEdgeKindSchema,
  SidechatCreateInputSchema,
  SidechatSummarySchema,
  SidechatUpdateInputSchema,
} from "./index.js";

describe("sidechat protocol schemas & helpers", () => {
  it("accepts 'sidechat' in SessionEdgeKindSchema", () => {
    expect(SessionEdgeKindSchema.parse("sidechat")).toBe("sidechat");
  });

  it("accepts ephemeralContext in RunTurnParamsSchema", () => {
    const parsed = RunTurnParamsSchema.parse({
      runId: "run_1",
      sessionId: "side_1",
      generation: 1,
      provider: "codex-acp",
      model: "gpt-5.4",
      cwd: "/tmp",
      userPrompt: "What changed?",
      ephemeralContext: "<parent_session id=\"sess_1\">hello</parent_session>",
    });
    expect(parsed.ephemeralContext).toContain("<parent_session");
  });

  it("validates SidechatCreateInputSchema, SidechatUpdateInputSchema, and SidechatSummarySchema", () => {
    const created = SidechatCreateInputSchema.parse({
      firstQuestion: "# Explain the diff\nSecond line",
      canRun: false,
      model: "gpt-5.4",
      effort: "high",
    });
    expect(created.canRun).toBe(false);
    expect(created.effort).toBe("high");

    const updated = SidechatUpdateInputSchema.parse({
      canRun: true,
      closed: true,
      title: "Architecture Audit",
    });
    expect(updated).toEqual({ canRun: true, closed: true, title: "Architecture Audit" });

    const summary = SidechatSummarySchema.parse({
      id: "side_abc123",
      parentSessionId: "sess_parent1",
      botId: "bot_1",
      nodeId: "node_1",
      title: "Explain the diff",
      provider: "codex-acp",
      model: "gpt-5.4",
      effort: "medium",
      canRun: false,
      closed: false,
      status: "idle",
      turnCount: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
    });
    expect(summary.id).toBe("side_abc123");
  });

  it("derives clean single-line titles stripped of markdown prefixes and clipped to 60 chars", () => {
    expect(deriveSidechatTitle("\n\n  ##   Why did the build fail? \nMore details")).toBe(
      "Why did the build fail?",
    );
    expect(deriveSidechatTitle("> - **Check** migration v29")).toBe("**Check** migration v29");
    expect(deriveSidechatTitle("1. Inspect SQLite triggers")).toBe("Inspect SQLite triggers");
    expect(deriveSidechatTitle("   \n  ")).toBe("新旁聊");

    const long = "这是一个非常非常长的测试问题用于验证旁聊标题自动截取功能不会超过六十个字符并且会以省略号优雅收尾而不破坏单行布局额外追加一些字符确保长度超过六十";
    const clipped = deriveSidechatTitle(long, 60);
    expect(clipped.length).toBeLessThanOrEqual(60);
    expect(clipped.endsWith("…")).toBe(true);
  });
});
