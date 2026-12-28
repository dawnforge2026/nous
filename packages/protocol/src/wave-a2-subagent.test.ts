import { describe, expect, it } from "vitest";
import {
  CanonicalTurnEventSchema,
  classifyToolCategory,
  isGenuineDelegationToolName,
  isNativeSubagentSpawnTool,
  normalizeSubagentErrorToolName,
  parseSubagentCallId,
  SubagentDoneEventSchema,
  SubagentMessageEventSchema,
  SubagentProgressEventSchema,
  SubagentSummaryRecordSchema,
  SubagentThoughtEventSchema,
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

  it("classifies native subagent tools as 'subagent' (never 'delegate' or 'shell') while keeping cross-bot delegation as 'delegate'", () => {
    expect(classifyToolCategory("invoke_subagent")).toBe("subagent");
    expect(classifyToolCategory("Run invoke_subagent")).toBe("subagent");
    expect(classifyToolCategory("spawn_subagent")).toBe("subagent");
    expect(classifyToolCategory("launch_subagent")).toBe("subagent");
    expect(classifyToolCategory("manage_subagents")).toBe("subagent");
    expect(classifyToolCategory("Run manage_subagents")).toBe("subagent");
    expect(classifyToolCategory("Run manage_subagents(list)")).toBe("subagent");
    expect(classifyToolCategory("define_subagent")).toBe("subagent");
    expect(classifyToolCategory("swarm")).toBe("subagent");
    expect(classifyToolCategory("Agent")).toBe("subagent");
    expect(classifyToolCategory("Task")).toBe("subagent");
    expect(classifyToolCategory("agent", { subagent_type: "Explore", prompt: "Audit" })).toBe("subagent");

    // Genuine cross-bot delegation stays strictly "delegate"
    expect(classifyToolCategory("nous_bot_delegate")).toBe("delegate");
    expect(classifyToolCategory("nous_bot_delegate_batch")).toBe("delegate");
    expect(classifyToolCategory("nous_federation_delegate")).toBe("delegate");
    expect(classifyToolCategory("mcp__nous-hub__nous_bot_delegate")).toBe("delegate");
    expect(isGenuineDelegationToolName("nous_federation_delegate")).toBe(true);
  });

  it("validates subagent_progress, enriched subagent_done, legacy failed->error normalization, and SubagentSummaryRecord", () => {
    const progress = SubagentProgressEventSchema.parse({
      type: "subagent_progress",
      subagentId: "sub_1",
      stepCount: 8,
      successCount: 5,
      errorCount: 3,
      consecutiveErrorCount: 2,
      currentAction: "read_file src/index.ts",
      errorGroups: [{ key: "read_file: file does not exist", toolName: "read_file", count: 3 }],
      updatedAt: 1_700_000_005_000,
    });
    expect(progress.status).toBe("running");

    const legacyDone = SubagentDoneEventSchema.parse({
      type: "subagent_done",
      subagentId: "sub_1",
      status: "failed",
      errorMessage: "timed out",
    });
    expect(legacyDone.status).toBe("error");

    const summary = SubagentSummaryRecordSchema.parse({
      subagentId: "sub_1",
      turnIndex: 1,
      role: "Codebase Researcher",
      agentType: "research",
      model: "gemini-2.5-pro",
      status: "completed",
      promptPreview: "Inspect backend",
      prompt: "Inspect backend thoroughly",
      summaryPreview: "Found 4 findings",
      finalReport: "# Report\nFound 4 findings",
      workspaceUris: ["file:///repo/a"],
      startedAt: 1_700_000_000_000,
      completedAt: 1_700_000_010_000,
      durationMs: 10_000,
      stepCount: 10,
      successCount: 7,
      errorCount: 3,
      highErrorRate: true,
      errorGroups: [{ key: "read_file: file does not exist", toolName: "read_file", count: 3, sampleMessage: "ENOENT" }],
      usage: { inputTokens: 1200, outputTokens: 300, cachedTokens: 800 },
    });
    expect(summary.highErrorRate).toBe(true);

    const thought = SubagentThoughtEventSchema.parse({
      type: "subagent_thought",
      subagentId: "sub_1",
      text: "Checking routes before editing.",
      stepIndex: 2,
      createdAt: 1_700_000_002_000,
    });
    expect(CanonicalTurnEventSchema.parse(thought).type).toBe("subagent_thought");

    const msg = SubagentMessageEventSchema.parse({
      type: "subagent_message",
      subagentId: "sub_1",
      text: "## Done\nVerified everything.",
      role: "assistant",
      isFinalReport: true,
      stepIndex: 3,
    });
    expect(CanonicalTurnEventSchema.parse(msg).type).toBe("subagent_message");

    expect(normalizeSubagentErrorToolName("File ../../../apps/ios/Foo.swift")).toBe("read_file");
    expect(normalizeSubagentErrorToolName("Read src/index.ts")).toBe("read_file");
    expect(normalizeSubagentErrorToolName("Edit src/index.ts")).toBe("write_file");
    expect(normalizeSubagentErrorToolName("Run bash ls -la")).toBe("run_command");
  });
});
