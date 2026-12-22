import * as acp from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

interface ProbeSummary {
  name: string;
  ok: boolean;
  details: Record<string, unknown>;
}

async function probeRealBinaryInitialize(
  label: string,
  command: string,
  args: string[],
): Promise<ProbeSummary> {
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NO_BROWSER: "1" },
  });

  let stderrBuf = "";
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });

  try {
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const initResult = await Promise.race([
      acp
        .client({ name: "nous-phase0-spike", version: "0.1.0" })
        .connectWith(stream, async (ctx) => {
          return ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: true, writeTextFile: true },
              terminal: true,
            },
            clientInfo: { name: "nous-phase0-spike", version: "0.1.0" },
          });
        }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timeout after 25s. stderr=${stderrBuf.slice(0, 400)}`)), 25000),
      ),
    ]);

    return {
      name: label,
      ok: true,
      details: {
        protocolVersion: initResult.protocolVersion,
        agentInfo: initResult.agentInfo,
        agentCapabilities: initResult.agentCapabilities,
        authMethodsCount: initResult.authMethods?.length ?? 0,
        authMethods: initResult.authMethods?.map((m) => ({ id: m.id, name: m.name })),
        _meta: (initResult as Record<string, unknown>)._meta,
      },
    };
  } catch (err) {
    return {
      name: label,
      ok: false,
      details: { error: String(err), stderr: stderrBuf.slice(0, 500) },
    };
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill("SIGKILL");
  }
}

async function probeL2SyncApprovalAndCancel(): Promise<ProbeSummary> {
  const tsxCli = require.resolve("tsx/cli");
  const mockAgent = join(__dirname, "mock-acp-agent.ts");
  const child = spawn(process.execPath, [tsxCli, mockAgent], {
    stdio: ["pipe", "pipe", "inherit"],
  });

  const events: string[] = [];
  const approvals: Array<{ title: string; decision: string }> = [];

  try {
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const results = await acp
      .client({ name: "nous-l2-test", version: "0.1.0" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        const title = ctx.params.toolCall.title ?? "";
        // Simulate Hub -> Channel L2 human approval latency (200ms)
        await new Promise((r) => setTimeout(r, 200));
        const reject = title.includes("--force");
        const optionId = reject ? "reject_once" : "allow_once";
        approvals.push({ title, decision: optionId });
        return { outcome: { outcome: "selected", optionId } };
      })
      .connectWith(stream, async (ctx) => {
        const init = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });

        return ctx.buildSession(process.cwd()).withSession(async (session) => {
          const runPrompt = async (text: string, cancelAfterMs?: number) => {
            const chunks: string[] = [];
            let toolFinalOutput: unknown;
            session.prompt(text);
            if (cancelAfterMs) {
              setTimeout(() => {
                void ctx.notify(acp.methods.agent.session.cancel, {
                  sessionId: session.sessionId,
                });
              }, cancelAfterMs);
            }
            for (;;) {
              const msg = await session.nextUpdate();
              if (msg.kind === "stop") {
                return { stopReason: msg.response.stopReason, text: chunks.join(""), toolFinalOutput };
              }
              const u = msg.notification.update;
              events.push(u.sessionUpdate);
              if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
                chunks.push(u.content.text);
              }
              if (u.sessionUpdate === "tool_call_update" && u.rawOutput) {
                toolFinalOutput = u.rawOutput;
              }
            }
          };

          const approveRes = await runPrompt("Please push feature branch");
          const rejectRes = await runPrompt("Please FORCE_PUSH main");
          const cancelRes = await runPrompt("Please run CANCEL_TEST", 120);

          return {
            protocolVersion: init.protocolVersion,
            approveRes,
            rejectRes,
            cancelRes,
          };
        });
      });

    const approveOk =
      (results.approveRes.toolFinalOutput as { executed?: boolean; waitedMs?: number })?.executed === true &&
      ((results.approveRes.toolFinalOutput as { waitedMs?: number })?.waitedMs ?? 0) >= 180;
    const rejectOk =
      (results.rejectRes.toolFinalOutput as { executed?: boolean; waitedMs?: number })?.executed === false &&
      ((results.rejectRes.toolFinalOutput as { waitedMs?: number })?.waitedMs ?? 0) >= 180;
    const cancelOk = results.cancelRes.stopReason === "cancelled";

    return {
      name: "L2 Sync Interception + Streaming + Cancel (Mock ACP)",
      ok: approveOk && rejectOk && cancelOk,
      details: {
        approveOk,
        rejectOk,
        cancelOk,
        approvals,
        eventKindsSeen: [...new Set(events)],
        results,
      },
    };
  } finally {
    child.kill("SIGTERM");
  }
}

async function main() {
  console.log("=== SPIKE 1: ACP SDK v2.15 + Real Binary Handshakes + L2 Interception ===");
  const codexBin = join(__dirname, "..", "node_modules", ".bin", "codex-acp");
  const claudeBin = join(__dirname, "..", "node_modules", ".bin", "claude-agent-acp");

  const summaries: ProbeSummary[] = [];
  summaries.push(await probeL2SyncApprovalAndCancel());
  summaries.push(await probeRealBinaryInitialize("Real @agentclientprotocol/codex-acp initialize", codexBin, []));
  summaries.push(
    await probeRealBinaryInitialize("Real @agentclientprotocol/claude-agent-acp initialize", claudeBin, []),
  );

  for (const s of summaries) {
    console.log(`\n[${s.ok ? "PASS" : "FAIL"}] ${s.name}`);
    console.log(JSON.stringify(s.details, null, 2));
  }

  if (summaries.some((s) => !s.ok)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
