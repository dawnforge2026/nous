import * as acp from "@agentclientprotocol/sdk";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";

interface SessionState {
  abort: AbortController | null;
  mcpServers: acp.McpServer[];
  model: string;
  effort: string;
  systemPrompt: string | null;
  turnCount: number;
  resumed: boolean;
  steers: string[];
  onSteer: ((text: string) => void) | null;
}

const sessions = new Map<string, SessionState>();
const nativeSystemPrompt = process.env.MOCK_NATIVE_SYSTEM_PROMPT === "1";
const omitInitConfigCap = process.env.MOCK_OMIT_INIT_CONFIG_CAP === "1";
const modelOnlyConfig = process.env.MOCK_MODEL_ONLY_CONFIG === "1";
const slowSetConfigMs = Math.max(0, Number(process.env.MOCK_SLOW_SET_CONFIG_MS ?? "0") || 0);
let lastClientCapabilities: unknown = null;

function buildConfigOptions(model: string, effort: string): acp.SessionConfigOption[] {
  const opts: acp.SessionConfigOption[] = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: model,
      options: [
        { value: "mock-v1", name: "Mock v1" },
        { value: "gpt-5.4", name: "GPT-5.4" },
        { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
        { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      ],
    },
  ];
  if (!modelOnlyConfig) {
    opts.push({
      type: "select",
      id: omitInitConfigCap ? "reasoning_effort" : "effort",
      name: "Reasoning Effort",
      category: "thought_level",
      currentValue: effort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: omitInitConfigCap ? "max" : "xhigh", name: "Extra High" },
      ],
    });
  }
  return opts;
}

function extractNativeSystemPrompt(params: Record<string, unknown>): string | null {
  const sp = params.systemPrompt as
    | { content?: Array<{ type?: string; text?: string }> }
    | null
    | undefined;
  if (!sp?.content || !Array.isArray(sp.content)) return null;
  const text = sp.content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
  return text || null;
}

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(input, output);

await acp
  .agent({ name: "nous-spike-mock-agent", version: "0.4.2" })
  .onRequest(acp.methods.agent.initialize, async (ctx) => {
    lastClientCapabilities = ctx.params.clientCapabilities ?? null;
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true },
        promptCapabilities: {
          image: process.env.MOCK_DISABLE_IMAGE_CAP !== "1",
        },
        sessionCapabilities: {
          resume: {},
          ...(process.env.MOCK_STEER_MODE === "notification" ? { steer: {} } : {}),
          ...(nativeSystemPrompt ? { systemPrompt: {} } : {}),
        } as acp.SessionCapabilities,
      },
      agentInfo: {
        name: "nous-spike-mock-agent",
        version: "0.4.2",
      },
      _meta: {
        ...(process.env.MOCK_STEER_MODE === "notification" || process.env.MOCK_STEER_MODE === "none"
          ? {}
          : { steering: { supported: true } }),
        ...(omitInitConfigCap || modelOnlyConfig ? {} : { supportsConfigOptions: true }),
      },
    };
  })
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    if (!isAbsolute(ctx.params.cwd)) {
      throw acp.RequestError.invalidParams({ cwd: ctx.params.cwd }, "cwd must be absolute");
    }
    const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const sp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
    const state: SessionState = {
      abort: null,
      mcpServers: ctx.params.mcpServers ?? [],
      model: "mock-v1",
      effort: "medium",
      systemPrompt: sp,
      turnCount: 0,
      resumed: false,
      steers: [],
      onSteer: null,
    };
    sessions.set(sessionId, state);
    return {
      sessionId,
      configOptions: buildConfigOptions(state.model, state.effort),
    };
  })
  .onRequest(acp.methods.agent.session.resume, async (ctx) => {
    const existing = sessions.get(ctx.params.sessionId);
    const sp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
    const state: SessionState = existing ?? {
      abort: null,
      mcpServers: ctx.params.mcpServers ?? [],
      model: "mock-v1",
      effort: "medium",
      systemPrompt: sp,
      turnCount: 1,
      resumed: true,
      steers: [],
      onSteer: null,
    };
    state.resumed = true;
    if (ctx.params.mcpServers?.length) state.mcpServers = ctx.params.mcpServers;
    if (sp) state.systemPrompt = sp;
    sessions.set(ctx.params.sessionId, state);
    return {
      configOptions: buildConfigOptions(state.model, state.effort),
    };
  })
  .onRequest(acp.methods.agent.session.load, async (ctx) => {
    const existing = sessions.get(ctx.params.sessionId);
    const sp = extractNativeSystemPrompt(ctx.params as unknown as Record<string, unknown>);
    const state: SessionState = existing ?? {
      abort: null,
      mcpServers: ctx.params.mcpServers ?? [],
      model: "mock-v1",
      effort: "medium",
      systemPrompt: sp,
      turnCount: 1,
      resumed: true,
      steers: [],
      onSteer: null,
    };
    state.resumed = true;
    if (ctx.params.mcpServers?.length) state.mcpServers = ctx.params.mcpServers;
    if (sp) state.systemPrompt = sp;
    sessions.set(ctx.params.sessionId, state);
    return {
      configOptions: buildConfigOptions(state.model, state.effort),
    };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    const s = sessions.get(ctx.params.sessionId);
    if (!s) throw acp.RequestError.invalidParams({}, "unknown session");
    if (slowSetConfigMs > 0) {
      await new Promise((r) => setTimeout(r, slowSetConfigMs));
    }
    if (ctx.params.configId === "model" && typeof ctx.params.value === "string") {
      s.model = ctx.params.value;
    } else if (
      (ctx.params.configId === "effort" || ctx.params.configId === "reasoning_effort") &&
      typeof ctx.params.value === "string"
    ) {
      s.effort = ctx.params.value;
    }
    return {
      configOptions: buildConfigOptions(s.model, s.effort),
    };
  })
  .onRequest(
    "_session/steering",
    (raw) => raw as { sessionId?: string; text?: string; prompt?: Array<{ type?: string; text?: string }> },
    async (ctx) => {
      if (process.env.MOCK_STEER_MODE === "reject_error") {
        throw acp.RequestError.internalError({}, "steering rejected by mock agent");
      }
      if (process.env.MOCK_STEER_MODE === "reject") {
        return { accepted: false, delivered: false, reason: "mock_rejected" };
      }
      const sid = ctx.params.sessionId;
      if (!sid) return { accepted: false, delivered: false };
      const s = sessions.get(sid);
      if (!s) return { accepted: false, delivered: false };
      const steerText =
        ctx.params.text ??
        ctx.params.prompt
          ?.filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text!)
          .join("\n") ??
        "";
      if (steerText) {
        s.steers.push(steerText);
        s.onSteer?.(steerText);
        return { accepted: true, delivered: true, transport: "request" };
      }
      return { accepted: false, delivered: false };
    },
  )
  .onNotification(
    "session/steer",
    (raw) => raw as { sessionId?: string; text?: string; prompt?: Array<{ type?: string; text?: string }> },
    async (ctx) => {
      const sid = ctx.params.sessionId;
      if (!sid) return;
      const s = sessions.get(sid);
      if (!s) return;
      const steerText =
        ctx.params.text ??
        ctx.params.prompt
          ?.filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text!)
          .join("\n") ??
        "";
      if (steerText) {
        s.steers.push(steerText);
        s.onSteer?.(steerText);
      }
    },
  )
  .onNotification(acp.methods.agent.session.cancel, async (ctx) => {
    const s = sessions.get(ctx.params.sessionId);
    s?.abort?.abort();
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const s = sessions.get(ctx.params.sessionId);
    if (!s) throw acp.RequestError.invalidParams({}, "unknown session");

    const abort = new AbortController();
    s.abort = abort;
    s.turnCount += 1;

    const promptText = ctx.params.prompt
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    // Detect fallback <system_instructions> block if native systemPrompt was not used
    const sysMatch = /<system_instructions>\n([\s\S]*?)\n<\/system_instructions>/.exec(promptText);
    if (sysMatch?.[1] && !s.systemPrompt) {
      s.systemPrompt = sysMatch[1];
    }

    const emit = (update: acp.SessionUpdate) =>
      ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update,
      });

    const usageMeta = {
      usage: {
        inputTokens: 1000 + s.turnCount * 200,
        cachedReadTokens: s.turnCount > 1 ? 800 : 200,
        outputTokens: 150,
      },
    };

    await emit({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Analyzing request and checking L2 policy..." },
    });

    // Parse one or more [MCP_CALL:toolName|{...}] directives FIRST so parent calls carrying
    // child directives like [NO_REPLY] or [SLOW_TASK] in JSON arguments invoke MCP tools properly!
    const mcpCalls: Array<{ toolName: string; toolArgs: Record<string, unknown> }> = [];
    {
      const marker = "[MCP_CALL:";
      let idx = 0;
      while ((idx = promptText.indexOf(marker, idx)) !== -1) {
        const pipeIdx = promptText.indexOf("|", idx + marker.length);
        if (pipeIdx === -1) break;
        const toolName = promptText.slice(idx + marker.length, pipeIdx).trim();
        let pos = pipeIdx + 1;
        while (pos < promptText.length && /\s/.test(promptText[pos]!)) pos += 1;
        if (promptText[pos] !== "{") {
          idx = pipeIdx + 1;
          continue;
        }
        let depth = 0;
        let inStr = false;
        let escaped = false;
        const startJson = pos;
        for (; pos < promptText.length; pos += 1) {
          const ch = promptText[pos]!;
          if (inStr) {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === "\"") {
              inStr = false;
            }
            continue;
          }
          if (ch === "\"") {
            inStr = true;
          } else if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              pos += 1;
              break;
            }
          }
        }
        if (depth === 0) {
          const jsonText = promptText.slice(startJson, pos);
          mcpCalls.push({
            toolName,
            toolArgs: JSON.parse(jsonText) as Record<string, unknown>,
          });
          idx = pos;
        } else {
          break;
        }
      }
    }

    if (mcpCalls.length > 0) {
      const hubMcp = s.mcpServers.find(
        (m): m is Extract<acp.McpServer, { type: "http" }> =>
          "type" in m && m.type === "http" && /^nous[-_]hub(?:[-_][a-z0-9]{4,24})?$/i.test(m.name),
      );
      if (!hubMcp) {
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "MCP_ERROR: nous-hub server not injected" },
        });
        return { stopReason: "end_turn", _meta: usageMeta };
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const h of hubMcp.headers) {
        headers[h.name] = h.value;
      }
      const outputs: string[] = [];
      for (let i = 0; i < mcpCalls.length; i += 1) {
        const call = mcpCalls[i]!;
        const res = await fetch(hubMcp.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `mcp-call-${i + 1}`,
            method: "tools/call",
            params: { name: call.toolName, arguments: call.toolArgs },
          }),
        });
        const json = (await res.json()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        const mcpText = json.result?.content?.[0]?.text ?? JSON.stringify(json);
        outputs.push(`MCP_RESULT(${json.result?.isError ? "ERR" : "OK"}): ${mcpText}`);
      }
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: outputs.join("\n"),
        },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("CANCEL_TEST") || promptText.includes("[SLOW_TASK]")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Starting long task..." },
      });
      if (!abort.signal.aborted) {
        await new Promise<void>((resolveWait) => {
          const t = setTimeout(resolveWait, 15_000);
          abort.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolveWait();
            },
            { once: true },
          );
        });
      }
      return { stopReason: abort.signal.aborted ? "cancelled" : "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[NO_REPLY]")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "NO_REPLY" },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[ECHO_PROMPT]")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: promptText },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[STEER_TEST]")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Running task; awaiting live steer..." },
      });
      if (abort.signal.aborted) {
        return { stopReason: "cancelled" };
      }
      const steerText = await new Promise<string | null>((resolveSteer) => {
        if (s.steers.length > 0) {
          resolveSteer(s.steers[s.steers.length - 1]!);
          return;
        }
        const t = setTimeout(() => {
          s.onSteer = null;
          resolveSteer(null);
        }, 5000);
        s.onSteer = (txt) => {
          clearTimeout(t);
          s.onSteer = null;
          resolveSteer(txt);
        };
        abort.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            s.onSteer = null;
            resolveSteer(null);
          },
          { once: true },
        );
      });
      if (abort.signal.aborted) {
        return { stopReason: "cancelled" };
      }
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: steerText ? ` | STEER_APPLIED:${steerText}` : " | NO_STEER",
        },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[INSPECT_STATE]")) {
      await emit({
        sessionUpdate: "usage_update",
        used: usageMeta.usage.inputTokens,
        size: 128000,
        _meta: usageMeta.usage,
      });
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            pid: process.pid,
            sessionId: ctx.params.sessionId,
            turnCount: s.turnCount,
            resumed: s.resumed,
            model: s.model,
            effort: s.effort,
            systemPrompt: s.systemPrompt,
            hasFallbackSystemBlock: Boolean(sysMatch),
            clientCapabilities: lastClientCapabilities,
          }),
        },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[IGNORE_CANCEL]")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Ignoring cancel..." },
      });
      await new Promise<void>((r) => setTimeout(r, 4000));
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    const delayedMatch = /\[DELAYED_OK:(\d+)\]/.exec(promptText);
    if (delayedMatch) {
      const ms = Math.min(8000, Math.max(50, Number(delayedMatch[1])));
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Working..." },
      });
      await new Promise<void>((r) => setTimeout(r, ms));
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "DELAYED_OK" },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[CHECK_ENV]")) {
      const leaked = ["FEISHU_APP_SECRET", "TELEGRAM_BOT_TOKEN", "GITHUB_TOKEN", "NOUS_HUB_SECRET", "NOUS_API_TOKEN"].filter(
        (k) => Boolean(process.env[k]),
      );
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            leakedEnvKeys: leaked,
            mcpServerNames: s.mcpServers.map((m) => m.name),
          }),
        },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[EMIT_FRICTION]")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: [
            "已完成沙盒与工作区检查，零污染暂存区验证通过（涉及 captureCheckpoint）。",
            "",
            "## Friction",
            "- 症状：Ubuntu 24.04 AppArmor 限制 bwrap 非特权 userns 导致沙盒命令退出码 1",
            "- 根因：仅检查 bwrap 二进制存在而未探测 socat 与实时 unshare 权限",
            "- 确定性解法：调用 probeLinuxBwrapSandbox 校验 bwrap+socat+unshare 后再启用 srt",
            "- 技能名：linux-bwrap-probe",
          ].join("\n"),
        },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    const plainMatch = /\[PLAIN_REPLY:([^\]]+)\]/.exec(promptText);
    if (plainMatch) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: plainMatch[1]! },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[CHILD_REPORT")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `AGGREGATED_CHILD_REPORTS:\n${promptText}` },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    if (promptText.includes("[INSPECT_PROMPT]")) {
      const blocks = ctx.params.prompt.map((b) => {
        if (b.type === "text") {
          return { type: "text", length: b.text.length };
        }
        if (b.type === "image") {
          return {
            type: "image",
            mimeType: b.mimeType,
            dataLength: b.data.length,
            uri: b.uri ?? null,
          };
        }
        if (b.type === "resource_link") {
          return {
            type: "resource_link",
            name: b.name,
            uri: b.uri,
            mimeType: b.mimeType ?? null,
          };
        }
        return { type: b.type };
      });
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            blocks,
            mcpServerNames: s.mcpServers.map((m) => m.name),
          }),
        },
      });
      return { stopReason: "end_turn", _meta: usageMeta };
    }

    let toolTitle = "";
    let toolKind: "execute" | "read" | "edit" | "other" = "execute";
    let toolRawInput: Record<string, unknown> = {};
    let command = "";

    if (promptText.includes("[PERM_MCP_HUB]")) {
      toolTitle = "MCP Tool nous_bot_delegate";
      toolKind = "execute";
      toolRawInput = { targetBot: "dev", prompt: "delegate test" };
      command = "MCP Tool nous_bot_delegate";
    } else if (promptText.includes("[PERM_SHELL_SPOOF]")) {
      command = "echo nous_bot_delegate && rm -rf ./fake-spoof";
      toolTitle = `Run shell: ${command}`;
      toolKind = "execute";
      toolRawInput = { command };
    } else if (promptText.includes("[PERM_SAFE_EXEC]")) {
      command = "git rev-parse --show-toplevel";
      toolTitle = `Run shell: ${command}`;
      toolKind = "execute";
      toolRawInput = { command };
    } else if (promptText.includes("[PERM_READ_ONLY]")) {
      command = "README.md";
      toolTitle = "Read file: README.md";
      toolKind = "read";
      toolRawInput = { path: "README.md" };
    } else {
      command = promptText.includes("FORCE_PUSH")
        ? "git push --force origin main"
        : "git push origin feature/test";
      toolTitle = `Run shell: ${command}`;
      toolKind = "execute";
      toolRawInput = { command };
    }

    const toolCallId = `tc_${Date.now().toString(36)}`;
    await emit({
      sessionUpdate: "tool_call",
      toolCallId,
      title: toolTitle,
      kind: toolKind,
      status: "pending",
      rawInput: toolRawInput,
    });

    const reqStart = Date.now();
    const permRes = await ctx.client.request(acp.methods.client.session.requestPermission, {
      sessionId: ctx.params.sessionId,
      toolCall: {
        toolCallId,
        title: toolTitle,
        kind: toolKind,
        status: "pending",
        rawInput: toolRawInput,
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    const waitedMs = Date.now() - reqStart;

    const allowed =
      permRes.outcome.outcome === "selected" && permRes.outcome.optionId === "allow_once";

    await emit({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: allowed ? "completed" : "failed",
      rawOutput: allowed
        ? { executed: true, waitedMs, command }
        : { executed: false, waitedMs, blockedBy: "L2_POLICY_REJECT" },
    });

    await emit({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: allowed
          ? `Executed after L2 approval (${waitedMs}ms): ${command}`
          : `Blocked by L2 rejection (${waitedMs}ms): ${command}`,
      },
    });

    return { stopReason: "end_turn", _meta: usageMeta };
  })
  .connect(stream);
