import * as acp from "@agentclientprotocol/sdk";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";

interface SessionState {
  abort: AbortController | null;
  mcpServers: acp.McpServer[];
}

const sessions = new Map<string, SessionState>();

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(input, output);

await acp
  .agent({ name: "nous-spike-mock-agent", version: "0.2.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: true },
    },
    agentInfo: {
      name: "nous-spike-mock-agent",
      version: "0.2.0",
    },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    if (!isAbsolute(ctx.params.cwd)) {
      throw acp.RequestError.invalidParams({ cwd: ctx.params.cwd }, "cwd must be absolute");
    }
    const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    sessions.set(sessionId, { abort: null, mcpServers: ctx.params.mcpServers ?? [] });
    return { sessionId };
  })
  .onNotification(acp.methods.agent.session.cancel, async (ctx) => {
    const s = sessions.get(ctx.params.sessionId);
    s?.abort?.abort();
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const s = sessions.get(ctx.params.sessionId);
    if (!s) throw acp.RequestError.invalidParams({}, "unknown session");

    const abort = new AbortController();
    s.abort = abort;

    const promptText = ctx.params.prompt
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    const emit = (update: acp.SessionUpdate) =>
      ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update,
      });

    await emit({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Analyzing request and checking L2 policy..." },
    });

    if (promptText.includes("CANCEL_TEST")) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Starting long task..." },
      });
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 5000);
        abort.signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        });
      });
      return { stopReason: abort.signal.aborted ? "cancelled" : "end_turn" };
    }

    if (promptText.includes("[CHECK_ENV]")) {
      const leaked = ["FEISHU_APP_SECRET", "TELEGRAM_BOT_TOKEN", "GITHUB_TOKEN", "NOUS_HUB_SECRET"].filter(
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
      return { stopReason: "end_turn" };
    }

    const mcpMatch = /\[MCP_CALL:([^|\]]+)\|([^\]]+)\]/.exec(promptText);
    if (mcpMatch) {
      const toolName = mcpMatch[1]!.trim();
      const toolArgs = JSON.parse(mcpMatch[2]!.trim()) as Record<string, unknown>;
      const hubMcp = s.mcpServers.find(
        (m): m is Extract<acp.McpServer, { type: "http" }> => "type" in m && m.type === "http" && m.name === "nous-hub",
      );
      if (!hubMcp) {
        await emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "MCP_ERROR: nous-hub server not injected" },
        });
        return { stopReason: "end_turn" };
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const h of hubMcp.headers) {
        headers[h.name] = h.value;
      }
      const res = await fetch(hubMcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "mcp-call-1",
          method: "tools/call",
          params: { name: toolName, arguments: toolArgs },
        }),
      });
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      const mcpText = json.result?.content?.[0]?.text ?? JSON.stringify(json);
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `MCP_RESULT(${json.result?.isError ? "ERR" : "OK"}): ${mcpText}`,
        },
      });
      return { stopReason: "end_turn" };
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
      return { stopReason: "end_turn" };
    }

    const plainMatch = /\[PLAIN_REPLY:([^\]]+)\]/.exec(promptText);
    if (plainMatch) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: plainMatch[1]! },
      });
      return { stopReason: "end_turn" };
    }

    const command = promptText.includes("FORCE_PUSH")
      ? "git push --force origin main"
      : "git push origin feature/test";

    const toolCallId = `tc_${Date.now().toString(36)}`;
    await emit({
      sessionUpdate: "tool_call",
      toolCallId,
      title: `Run shell: ${command}`,
      kind: "execute",
      status: "pending",
      rawInput: { command },
    });

    const reqStart = Date.now();
    const permRes = await ctx.client.request(acp.methods.client.session.requestPermission, {
      sessionId: ctx.params.sessionId,
      toolCall: {
        toolCallId,
        title: `Run shell: ${command}`,
        kind: "execute",
        status: "pending",
        rawInput: { command },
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

    return { stopReason: "end_turn" };
  })
  .connect(stream);
