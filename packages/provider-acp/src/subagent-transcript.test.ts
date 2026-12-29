import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, classifySubagentErrorGroup } from "./acp-adapter.js";
import {
  deriveAgySessionTasksDir,
  deriveAgySubagentLogUri,
  readSubagentInitialPromptFromTranscript,
  resolveSubagentTranscriptPath,
  SubagentTranscriptReader,
  unwrapJsonQuotedString,
} from "./subagent-transcript.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("SubagentTranscriptReader, error-group tool normalization & ACP live transcript tailing", () => {
  it("normalizes AGY File/Edit/Run tool titles so missing-file errors collapse cleanly into read_file", () => {
    const g1 = classifySubagentErrorGroup(
      "File ../../../apps/ios/Packages/NousCore/Sources/Foo.swift",
      "ENOENT: no such file or directory",
    );
    const g2 = classifySubagentErrorGroup(
      "File ../../../apps/ios/Packages/NousCore/Sources/Bar.swift",
      "Error: file does not exist",
    );
    const g3 = classifySubagentErrorGroup("view_file", "path not found");
    expect(g1).toMatchObject({ key: "read_file: file does not exist", toolName: "read_file" });
    expect(g2).toMatchObject({ key: "read_file: file does not exist", toolName: "read_file" });
    expect(g3).toMatchObject({ key: "read_file: file does not exist", toolName: "read_file" });

    expect(classifySubagentErrorGroup("Edit src/index.ts", "EACCES permission denied")).toMatchObject({
      key: "write_file: permission denied",
      toolName: "write_file",
    });
    expect(classifySubagentErrorGroup("Run bash ls -la", "command not found")).toMatchObject({
      key: "run_command: command not found",
      toolName: "run_command",
    });
  });

  it("parses PLANNER_RESPONSE thoughts/prose/model/usage, unwraps JSON-quoted send_message, prefers transcript_full.jsonl, and deduplicates by step_index", () => {
    const dir = join(tmpdir(), `nous-transcript-unit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    // URI validation
    expect(resolveSubagentTranscriptPath("https://example.com/transcript.jsonl")).toBeNull();
    expect(resolveSubagentTranscriptPath("file:///tmp/not-jsonl.txt")).toBeNull();

    // Unwrap double-encoded JSON string
    expect(unwrapJsonQuotedString(JSON.stringify("# Report\n- Item 1"))).toBe("# Report\n- Item 1");
    expect(unwrapJsonQuotedString("Plain text")).toBe("Plain text");

    const compactPath = join(dir, "transcript.jsonl");
    const fullPath = join(dir, "transcript_full.jsonl");
    const uri = pathToFileURL(compactPath).href;

    const step1 = {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      step_index: 1,
      model: "gemini-2.5-pro",
      input_tokens: 1200,
      cache_read_tokens: 400,
      output_tokens: 180,
      thinking: "Need to inspect the iOS views first.",
      content: "Starting audit of iOS views.",
      created_at: "2026-12-28T10:00:05.000Z",
    };
    // Write step1 + an incomplete trailing line to compact transcript.jsonl
    writeFileSync(compactPath, `${JSON.stringify(step1)}\n{"type":"PLANNER_RESPO`, "utf-8");

    const subId = "sub_unit_1";
    const peerSubId = "sub_peer_2";
    const reader = new SubagentTranscriptReader(subId, uri);

    const p1 = reader.poll({ peerSubagentIds: new Set([subId, peerSubId]) });
    expect(p1.model).toBe("gemini-2.5-pro");
    expect(p1.usage).toEqual({ inputTokens: 1200, cachedTokens: 400, outputTokens: 180 });
    expect(p1.events).toHaveLength(2);
    expect(p1.events[0]).toMatchObject({
      type: "subagent_thought",
      subagentId: subId,
      stepIndex: 1,
      text: "Need to inspect the iOS views first.",
    });
    expect(p1.events[1]).toMatchObject({
      type: "subagent_message",
      subagentId: subId,
      stepIndex: 1,
      text: "Starting audit of iOS views.",
    });
    expect(p1.reportCompletedAt).toBeUndefined();

    // Now sibling transcript_full.jsonl appears with step 1 (same step_index -> MUST NOT double-count!),
    // step 2 (peer send_message -> ignored as final report), step 3 (parent send_message with double-quoted JSON),
    // and step 4 (GENERIC completion step with later created_at).
    const step2Peer = {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      step_index: 2,
      model: "gemini-2.5-pro",
      input_tokens: 800,
      cache_read_tokens: 600,
      output_tokens: 90,
      tool_calls: [
        {
          name: "send_message",
          args: { Recipient: peerSubId, Message: "Hey peer, check file B" },
        },
      ],
      created_at: "2026-12-28T10:00:10.000Z",
    };
    const fullMarkdownReport = "## Audit Findings\n- Fixed **2** critical issues in `SubagentDetailDrawer.tsx`.";
    const step3Parent = {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      step_index: 3,
      model: "gemini-2.5-pro",
      input_tokens: 1500,
      cache_read_tokens: 1000,
      output_tokens: 320,
      thinking: "Ready to summarize findings for coordinator.",
      tool_calls: [
        {
          name: "send_message",
          args: {
            Recipient: "parent_conv_root",
            Message: JSON.stringify(fullMarkdownReport),
          },
        },
      ],
      created_at: "2026-12-28T10:00:18.000Z",
    };
    const step4Generic = {
      type: "GENERIC",
      step_index: 4,
      created_at: "2026-12-28T10:00:19.500Z",
    };
    writeFileSync(
      fullPath,
      [step1, step2Peer, step3Parent, step4Generic].map((x) => JSON.stringify(x)).join("\n") + "\n",
      "utf-8",
    );

    expect(resolveSubagentTranscriptPath(uri)?.preferredPath).toBe(fullPath);

    const p2 = reader.poll({ peerSubagentIds: new Set([subId, peerSubId]) });
    // Exact sum of step 1 + step 2 + step 3 (ZERO double counting of step 1!)
    expect(p2.usage).toEqual({
      inputTokens: 1200 + 800 + 1500,
      cachedTokens: 400 + 600 + 1000,
      outputTokens: 180 + 90 + 320,
    });
    expect(p2.finalReport).toBe(fullMarkdownReport);
    expect(p2.summaryPreview).toContain("Audit Findings");
    expect(p2.reportCompletedAt).toBe(Date.parse("2026-12-28T10:00:19.500Z"));
    // Emitted ONLY step 3's thought + final report message (step 1 NOT re-emitted!)
    expect(p2.events).toHaveLength(2);
    expect(p2.events[0]).toMatchObject({ type: "subagent_thought", stepIndex: 3 });
    expect(p2.events[1]).toMatchObject({
      type: "subagent_message",
      stepIndex: 3,
      isFinalReport: true,
      text: fullMarkdownReport,
    });

    // Polling again with no new data emits nothing and keeps usage unchanged
    const p3 = reader.poll({ peerSubagentIds: new Set([subId, peerSubId]), flushFinal: true });
    expect(p3.events).toHaveLength(0);
    expect(p3.usage).toEqual(p2.usage);

    // Appending a corrupt line never throws
    appendFileSync(fullPath, "{corrupt json\n", "utf-8");
    expect(() => reader.poll({ peerSubagentIds: new Set([subId, peerSubId]) })).not.toThrow();
  });

  it("AcpProviderAdapter tails logAbsoluteUri for agy-acp subagents and routes subagent-scoped text/thought chunks cleanly", async () => {
    const dir = join(tmpdir(), `nous-acp-transcript-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const sub1 = "eeeeeeee-1111-4222-8333-444444444444";
    const sub2 = "ffffffff-1111-4222-8333-444444444444";
    const transcriptDir = join(dir, "brain", sub1, ".system_generated", "logs");
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, "transcript.jsonl");
    const transcriptFullPath = join(transcriptDir, "transcript_full.jsonl");
    const logUri = pathToFileURL(transcriptPath).href;

    const finalMd = "### Transcript Report\n- Verified `transcript_full.jsonl` hydration.\n- Token usage captured.";
    writeFileSync(
      transcriptFullPath,
      [
        {
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          step_index: 1,
          model: "gemini-2.5-flash",
          input_tokens: 900,
          cache_read_tokens: 300,
          output_tokens: 120,
          thinking: "Examining files across workspace.",
          content: "Inspecting repository structure.",
          created_at: new Date(Date.now() - 4_000).toISOString(),
        },
        {
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          step_index: 2,
          model: "gemini-2.5-flash",
          input_tokens: 1100,
          cache_read_tokens: 700,
          output_tokens: 210,
          tool_calls: [
            {
              name: "send_message",
              args: { Recipient: "parent-conv", Message: JSON.stringify(finalMd) },
            },
          ],
          created_at: new Date(Date.now() - 1_000).toISOString(),
        },
      ]
        .map((x) => JSON.stringify(x))
        .join("\n") + "\n",
      "utf-8",
    );

    const mockScript = join(dir, "mock-agy-transcript.mjs");
    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_tr_1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "spawn_tr_1",
          name: "invoke_subagent",
          title: "invoke_subagent",
          rawInput: { TypeName: "research", Role: "Transcript Auditor", Prompt: "Audit transcript flow" },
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
          toolCallId: "spawn_tr_1",
          status: "completed",
          rawOutput: {},
          content: [{ type: "content", content: { type: "text", text: JSON.stringify({ conversationId: "${sub1}", logAbsoluteUri: ${JSON.stringify(logUri)}, workspaceUris: ["file:///repo"] }) } }],
        },
      },
    });
    // Also emit subagent-scoped thought/message chunks for sub2 (claude-agent-acp style)
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          _meta: { subagentId: "${sub2}" },
          content: { type: "text", text: "Sub2 private reasoning" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          _meta: { subagentId: "${sub2}" },
          content: { type: "text", text: "Sub2 prose update" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent summary done." } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "mock-agy-transcript",
      command: process.execPath,
      args: [mockScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "Run audit",
      onEvent: (e) => events.push(e),
    });

    // Sub2 scoped chunks MUST NOT pollute parent finalText!
    expect(res.finalText).toBe("Parent summary done.");
    expect(events.some((e) => e.type === "subagent_thought" && e.subagentId === sub2 && e.text === "Sub2 private reasoning")).toBe(true);
    expect(events.some((e) => e.type === "subagent_message" && e.subagentId === sub2 && e.text === "Sub2 prose update")).toBe(true);

    // Sub1 hydrated cleanly from sibling transcript_full.jsonl
    expect(events.some((e) => e.type === "subagent_thought" && e.subagentId === sub1 && e.text.includes("Examining files"))).toBe(true);
    expect(events.some((e) => e.type === "subagent_message" && e.subagentId === sub1 && e.isFinalReport === true && e.text === finalMd)).toBe(true);
    const done1 = events.find((e) => e.type === "subagent_done" && e.subagentId === sub1) as
      | Extract<CanonicalTurnEvent, { type: "subagent_done" }>
      | undefined;
    expect(done1).toMatchObject({
      type: "subagent_done",
      subagentId: sub1,
      status: "completed",
      model: "gemini-2.5-flash",
      finalReport: finalMd,
      usage: { inputTokens: 2000, cachedTokens: 1000, outputTokens: 330 },
    });
  });

  it("derives AGY logAbsoluteUri from --gemini-dir/--app-data-dir, matches racing concurrent subagents via L1 prompt (zero swap), and flushes completed status before manage_subagents(kill_all)", async () => {
    const dir = join(tmpdir(), `nous-agy-wire-omit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const geminiDir = join(dir, "gemini-home");
    const appDataDir = "custom-agy-profile";
    mkdirSync(geminiDir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const subA = "11111111-aaaa-4111-8111-111111111111";
    const subB = "22222222-bbbb-4222-8222-222222222222";
    const subC = "33333333-cccc-4333-8333-333333333333";

    // 1. Unit checks for deriveAgySubagentLogUri (relative appDataDir, non-AGY rejection, path traversal rejection)
    const agyCfg = {
      id: "agy-acp",
      command: process.execPath,
      args: ["mock.mjs", "--gemini-dir", geminiDir, "--app-data-dir", appDataDir],
    };
    const derivedA = deriveAgySubagentLogUri(agyCfg, subA);
    expect(derivedA).toBe(
      pathToFileURL(join(geminiDir, appDataDir, "brain", subA, ".system_generated", "logs", "transcript.jsonl")).href,
    );
    expect(deriveAgySubagentLogUri({ id: "claude-agent-acp", command: "claude", args: [] }, subA)).toBeUndefined();
    expect(deriveAgySubagentLogUri(agyCfg, "../etc/passwd")).toBeUndefined();
    expect(deriveAgySubagentLogUri(agyCfg, "foo/bar/baz")).toBeUndefined();
    expect(deriveAgySubagentLogUri(agyCfg, "foo\\bar")).toBeUndefined();

    // 2. Seed transcripts for SubA (finishes via send_message), SubB (finishes via PLANNER_RESPONSE status=DONE), SubC (still running)
    const promptA = "Audit backend Hub SQLite migration v30 and verify indexes.";
    const promptB = "Inspect SwiftUI SubagentDetailSheetView for Liquid Glass parity.";
    const promptC = "Run long-lived background stress probe until stopped.";

    const writeTranscript = (subId: string, lines: unknown[]) => {
      const tDir = join(geminiDir, appDataDir, "brain", subId, ".system_generated", "logs");
      mkdirSync(tDir, { recursive: true });
      writeFileSync(
        join(tDir, "transcript_full.jsonl"),
        lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
        "utf-8",
      );
    };

    const nowMs = Date.now();
    writeTranscript(subA, [
      {
        type: "SYSTEM_MESSAGE",
        step_index: 0,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T12:00:00Z sender=parent content=${promptA}\n</SYSTEM_MESSAGE>`,
        created_at: new Date(nowMs - 5_000).toISOString(),
      },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        step_index: 1,
        model: "gemini-2.5-pro",
        input_tokens: 1500,
        cache_read_tokens: 500,
        output_tokens: 240,
        thinking: "Checking SQLite index definition in v30.",
        content: "Verified v30 index.",
        tool_calls: [
          {
            name: "send_message",
            args: {
              Recipient: "parent-conv",
              Message: JSON.stringify("## SubA Report\nAll v30 indexes verified."),
            },
          },
        ],
        created_at: new Date(nowMs - 2_000).toISOString(),
      },
    ]);

    writeTranscript(subB, [
      {
        type: "SYSTEM_MESSAGE",
        step_index: 0,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T12:00:00Z sender=parent content=${promptB}\n</SYSTEM_MESSAGE>`,
        created_at: new Date(nowMs - 5_000).toISOString(),
      },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        step_index: 1,
        model: "gemini-2.5-flash",
        status: "DONE",
        input_tokens: 900,
        cache_read_tokens: 300,
        output_tokens: 160,
        thinking: "Checking SwiftUI layout spacing.",
        content: "## SubB Report\nSwiftUI Liquid Glass parity confirmed.",
        created_at: new Date(nowMs - 1_500).toISOString(),
      },
    ]);

    writeTranscript(subC, [
      {
        type: "SYSTEM_MESSAGE",
        step_index: 0,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T12:00:00Z sender=parent content=${promptC}\n</SYSTEM_MESSAGE>`,
        created_at: new Date(nowMs - 5_000).toISOString(),
      },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        step_index: 1,
        model: "gemini-2.5-flash",
        thinking: "Still probing...",
        created_at: new Date(nowMs - 1_000).toISOString(),
      },
    ]);

    expect(readSubagentInitialPromptFromTranscript(derivedA!)).toBe(promptA);

    // 3. Mock agy-acp script where invoke_subagent returns empty `{}` (NO conversationId, NO logAbsoluteUri),
    //    Subagent B's tool arrives BEFORE Subagent A's tool (race!), and parent calls manage_subagents(kill_all).
    const mockScript = join(dir, "mock-agy-empty-output.mjs");
    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_omit_1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const spawns = [
      { id: "spawn_A", role: "SQLite Auditor", prompt: ${JSON.stringify(promptA)} },
      { id: "spawn_B", role: "iOS UI Reviewer", prompt: ${JSON.stringify(promptB)} },
      { id: "spawn_C", role: "Stress Prober", prompt: ${JSON.stringify(promptC)} },
    ];
    for (const sp of spawns) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: sp.id,
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            rawInput: { TypeName: "research", Role: sp.role, Prompt: sp.prompt },
          },
        },
      });
      // Empty wire output (omitting conversationId and logAbsoluteUri!)
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: sp.id,
            status: "completed",
            rawOutput: {},
          },
        },
      });
    }

    // Racing arrival order: SubB arrives FIRST, then SubC, then SubA!
    for (const subId of [${JSON.stringify(subB)}, ${JSON.stringify(subC)}, ${JSON.stringify(subA)}]) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: subId + ":read_0",
            name: "read_file",
            title: "File src/a.ts",
            rawInput: { Path: "src/a.ts" },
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
            toolCallId: subId + ":read_0",
            status: "completed",
            rawOutput: "ok",
          },
        },
      });
    }

    // Parent cleans up via manage_subagents(kill_all) with empty output!
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "manage_kill_all",
          name: "manage_subagents",
          title: "Run manage_subagents",
          rawInput: { Action: "kill_all" },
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
          toolCallId: "manage_kill_all",
          status: "completed",
          rawOutput: {},
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Synthesis complete." } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [mockScript, "--gemini-dir", geminiDir, "--app-data-dir", appDataDir],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "Run 3 parallel audits",
      onEvent: (e) => events.push(e),
    });
    expect(res.finalText).toBe("Synthesis complete.");

    // Exact prompt-matched Role/Prompt binding (ZERO swap even though SubB arrived before SubA!)
    const spawnA = events.find((e) => e.type === "subagent_spawn" && e.subagentId === subA);
    const spawnB = events.find((e) => e.type === "subagent_spawn" && e.subagentId === subB);
    const spawnC = events.find((e) => e.type === "subagent_spawn" && e.subagentId === subC);
    expect(spawnA).toMatchObject({ role: "SQLite Auditor", prompt: promptA, parentCallId: "spawn_A" });
    expect(spawnB).toMatchObject({ role: "iOS UI Reviewer", prompt: promptB, parentCallId: "spawn_B" });
    expect(spawnC).toMatchObject({ role: "Stress Prober", prompt: promptC, parentCallId: "spawn_C" });

    // Transcript thoughts & messages emitted for SubA & SubB despite empty ACP wire output!
    expect(events.some((e) => e.type === "subagent_thought" && e.subagentId === subA && e.text.includes("SQLite index"))).toBe(true);
    expect(events.some((e) => e.type === "subagent_thought" && e.subagentId === subB && e.text.includes("SwiftUI layout"))).toBe(true);
    expect(events.some((e) => e.type === "subagent_message" && e.subagentId === subA && e.isFinalReport === true)).toBe(true);
    expect(events.some((e) => e.type === "subagent_message" && e.subagentId === subB && e.text.includes("SubB Report"))).toBe(true);

    // Pre-kill transcript flush preserves `completed` (NOT `cancelled`!) for finished SubA & SubB,
    // while genuinely unfinished SubC is marked `cancelled`!
    const doneA = events.find((e) => e.type === "subagent_done" && e.subagentId === subA) as Extract<CanonicalTurnEvent, { type: "subagent_done" }>;
    const doneB = events.find((e) => e.type === "subagent_done" && e.subagentId === subB) as Extract<CanonicalTurnEvent, { type: "subagent_done" }>;
    const doneC = events.find((e) => e.type === "subagent_done" && e.subagentId === subC) as Extract<CanonicalTurnEvent, { type: "subagent_done" }>;

    expect(doneA).toMatchObject({
      status: "completed",
      role: "SQLite Auditor",
      model: "gemini-2.5-pro",
      finalReport: "## SubA Report\nAll v30 indexes verified.",
      usage: { inputTokens: 1500, cachedTokens: 500, outputTokens: 240 },
    });
    expect(doneB).toMatchObject({
      status: "completed",
      role: "iOS UI Reviewer",
      model: "gemini-2.5-flash",
      finalReport: "## SubB Report\nSwiftUI Liquid Glass parity confirmed.",
      usage: { inputTokens: 900, cachedTokens: 300, outputTokens: 160 },
    });
    expect(doneC).toMatchObject({
      status: "cancelled",
      role: "Stress Prober",
      model: "gemini-2.5-flash",
    });
  });

  it("derives AGY session tasks directories safely and rejects non-AGY configs and path traversal", () => {
    const dir = join(tmpdir(), `nous-agy-tasks-dir-${Date.now()}`);
    const geminiDir = join(dir, "gemini-root");
    const absAppDataDir = join(dir, "abs-app-data");
    const sessionUuid = "d7a7df6e-2e28-4e30-bf45-d853b3c9ffc7";

    // Relative --app-data-dir resolved under --gemini-dir
    const agyRelCfg = {
      id: "agy-acp",
      command: "/usr/local/bin/agy",
      args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "nous-work-agy"],
    };
    expect(deriveAgySessionTasksDir(agyRelCfg, sessionUuid)).toBe(
      resolve(geminiDir, "nous-work-agy", "brain", sessionUuid, ".system_generated", "tasks"),
    );
    expect(deriveAgySessionTasksDir(agyRelCfg, "sess_12345_1")).toBe(
      resolve(geminiDir, "nous-work-agy", "brain", "sess_12345_1", ".system_generated", "tasks"),
    );

    // Equals-form flags with absolute --app-data-dir
    const agyAbsCfg = {
      id: "custom-agy",
      command: "/usr/local/bin/agy",
      args: ["acp", `--gemini-dir=${geminiDir}`, `--app-data-dir=${absAppDataDir}`],
    };
    expect(deriveAgySessionTasksDir(agyAbsCfg, sessionUuid)).toBe(
      resolve(absAppDataDir, "brain", sessionUuid, ".system_generated", "tasks"),
    );

    // Default AGY roots when flags omitted
    const agyDefaultCfg = {
      id: "agy-acp",
      command: "agy",
      args: ["acp"],
    };
    expect(deriveAgySessionTasksDir(agyDefaultCfg, sessionUuid)).toBe(
      resolve(homedir(), ".gemini", "antigravity-cli", "brain", sessionUuid, ".system_generated", "tasks"),
    );

    // Rejects non-AGY launch configs
    expect(
      deriveAgySessionTasksDir({ id: "codex-acp", command: "codex-acp", args: [] }, sessionUuid),
    ).toBeUndefined();
    expect(
      deriveAgySessionTasksDir(
        { id: "claude-acp", command: "claude-agent-acp", args: [] },
        sessionUuid,
      ),
    ).toBeUndefined();
    expect(
      deriveAgySessionTasksDir({ id: "custom-tool", command: process.execPath, args: ["server.mjs"] }, sessionUuid),
    ).toBeUndefined();

    // Blocks path traversal, slashes, dots, null bytes, and empty strings
    for (const badId of [
      "",
      "   ",
      ".",
      "..",
      "../etc/passwd",
      "..\\windows\\system32",
      "foo/bar",
      "foo\\bar",
      "sess..id",
      `${sessionUuid}\0suffix`,
      "sess with spaces",
    ]) {
      expect(deriveAgySessionTasksDir(agyRelCfg, badId)).toBeUndefined();
    }
  });
});
