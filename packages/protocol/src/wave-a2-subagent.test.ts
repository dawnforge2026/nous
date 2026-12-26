import { describe, expect, it } from "vitest";
import {
  CanonicalTurnEventSchema,
  isGenuineDelegationToolName,
  isNativeSubagentSpawnTool,
  parseSubagentCallId,
} from "./index.js";

describe("Wave A2 protocol subagent & delegation helpers", () => {
  it("parses <uuid>:<innerCallId>, <hex32>:<innerCallId>, and named subagent prefixed call IDs", () => {
    expect(parseSubagentCallId("11111111-2222-4333-8444-555555555555:call_read_1")).toEqual({
      subagentId: "11111111-2222-4333-8444-555555555555",
      innerCallId: "call_read_1",
    });
    expect(parseSubagentCallId("11111111222243338444555555555555:toolu_01abc")).toEqual({
      subagentId: "11111111222243338444555555555555",
      innerCallId: "toolu_01abc",
    });
    expect(parseSubagentCallId("subagent_research_1:grep_42")).toEqual({
      subagentId: "subagent_research_1",
      innerCallId: "grep_42",
    });

    // Ordinary parent tool call IDs must NOT match
    expect(parseSubagentCallId("call_123")).toBeNull();
    expect(parseSubagentCallId("toolu_01XYZ")).toBeNull();
    expect(parseSubagentCallId("mcp:nous-hub:nous_schedule_wakeup")).toBeNull();
    expect(parseSubagentCallId("")).toBeNull();
  });

  it("distinguishes genuine cross-bot delegation tools from scheduling, status, and native subagent tools", () => {
    expect(isGenuineDelegationToolName("nous_bot_delegate")).toBe(true);
    expect(isGenuineDelegationToolName("nous_bot_delegate_batch")).toBe(true);
    expect(isGenuineDelegationToolName("mcp__nous-hub__nous_bot_delegate")).toBe(true);

    expect(isGenuineDelegationToolName("nous_schedule_wakeup")).toBe(false);
    expect(isGenuineDelegationToolName("nous_schedule_list")).toBe(false);
    expect(isGenuineDelegationToolName("nous_session_status")).toBe(false);
    expect(isGenuineDelegationToolName("nous_session_send")).toBe(false);
    expect(isGenuineDelegationToolName("invoke_subagent")).toBe(false);
    expect(isGenuineDelegationToolName("Agent")).toBe(false);
  });

  it("detects native provider subagent spawn tools accurately", () => {
    expect(isNativeSubagentSpawnTool("invoke_subagent", undefined, { Role: "Researcher" })).toBe(true);
    expect(isNativeSubagentSpawnTool("swarm", undefined, { action: "add", name: "worker" })).toBe(true);
    expect(isNativeSubagentSpawnTool("swarm", undefined, { action: "status" })).toBe(false);
    expect(isNativeSubagentSpawnTool("Agent", undefined, { prompt: "Check tests" })).toBe(true);
    expect(isNativeSubagentSpawnTool("Task", undefined, { subagent_type: "Explore" })).toBe(true);
    expect(isNativeSubagentSpawnTool("nous_bot_delegate")).toBe(false);
    expect(isNativeSubagentSpawnTool("read_file")).toBe(false);
  });

  it("validates enriched subagent tool events and subagent_spawn/subagent_done canonical events", () => {
    const start = CanonicalTurnEventSchema.parse({
      type: "tool_start",
      callId: "11111111-2222-4333-8444-555555555555:read_1",
      name: "read_file",
      input: { path: "src/index.ts" },
      toolCategory: "file_read",
      isSubagentTool: true,
      subagentId: "11111111-2222-4333-8444-555555555555",
      subagentRole: "Codebase Researcher",
    });
    expect(start.type).toBe("tool_start");

    const spawn = CanonicalTurnEventSchema.parse({
      type: "subagent_spawn",
      subagentId: "11111111-2222-4333-8444-555555555555",
      parentCallId: "call_spawn_1",
      role: "Codebase Researcher",
      agentType: "research",
      promptPreview: "Audit auth module",
    });
    expect(spawn.type).toBe("subagent_spawn");

    const done = CanonicalTurnEventSchema.parse({
      type: "subagent_done",
      subagentId: "11111111-2222-4333-8444-555555555555",
      parentCallId: "call_spawn_1",
      role: "Codebase Researcher",
      status: "completed",
      durationMs: 4200,
    });
    expect(done.type).toBe("subagent_done");
  });
});
