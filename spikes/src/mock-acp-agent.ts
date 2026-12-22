import * as acp from "@agentclientprotocol/sdk";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";

interface SessionState {
  abort: AbortController | null;
}

const sessions = new Map<string, SessionState>();

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(input, output);

await acp
  .agent({ name: "nous-spike-mock-agent", version: "0.1.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
    },
    agentInfo: {
      name: "nous-spike-mock-agent",
      version: "0.1.0",
    },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    if (!isAbsolute(ctx.params.cwd)) {
      throw acp.RequestError.invalidParams({ cwd: ctx.params.cwd }, "cwd must be absolute");
    }
    const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    sessions.set(sessionId, { abort: null });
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
