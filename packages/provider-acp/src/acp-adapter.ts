import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  killProcessTree,
  prepareSandboxedCommand,
  type SandboxSpec,
} from "@nous/node-runtimes";
import type {
  ApprovalDecision,
  CanonicalTurnEvent,
  McpServerConfig,
  ProviderCapabilities,
} from "@nous/protocol";
import { sanitizeAgentEnv } from "./env-sanitizer.js";

export interface AcpServerLaunchConfig {
  id: string;
  command: string;
  args?: string[];
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  /** Codex cold-start takes 10-15s; Phase 0 locked default >= 35s. */
  initializeTimeoutMs?: number;
}

export interface AcpApprovalPrompt {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AcpRunTurnOptions {
  cwd: string;
  prompt: string;
  nativeSessionRef?: string;
  sandbox?: SandboxSpec | null;
  mcpServers?: McpServerConfig[];
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
  signal?: AbortSignal;
}

export interface AcpTurnResult {
  stopReason: string;
  finalText: string;
  sessionId: string;
  capabilities: ProviderCapabilities;
}

export function extractHonestCapabilities(init: acp.InitializeResponse): ProviderCapabilities {
  const caps = init.agentCapabilities as Record<string, unknown> | undefined;
  const meta = (init as Record<string, unknown>)._meta as Record<string, unknown> | undefined;
  const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
  const mcpCaps = caps?.mcpCapabilities as Record<string, unknown> | undefined;
  const steeringMeta = meta?.steering as { supported?: boolean } | undefined;

  return {
    supportsSteer: Boolean(steeringMeta?.supported),
    supportsEffort: Boolean(sessCaps?.options),
    supportsNativeResume: Boolean(caps?.loadSession || sessCaps?.resume),
    supportsToolInterception: true, // Standard ACP client handles session/request_permission
    supportsNativeRollback: Boolean(sessCaps?.rewind || (meta as Record<string, unknown> | undefined)?.sessionRewind),
    supportsMcpOverAcp: Boolean(mcpCaps?.acp),
  };
}

function mapDecisionToAcpOption(
  decision: ApprovalDecision,
  options: Array<{ optionId: string; name: string; kind: string }>,
): string {
  if (decision === "allow_session") {
    return (
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  if (decision === "allow_once") {
    return (
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  return (
    options.find((o) => o.kind === "reject_once")?.optionId ??
    options.find((o) => o.kind === "reject_always")?.optionId ??
    options[options.length - 1]?.optionId ??
    "reject_once"
  );
}

/**
 * Unified ACP-First Provider Adapter (`@agentclientprotocol/sdk@2.15.0`).
 * Drives agy acp, codex-acp, claude-agent-acp, and any standards-compliant ACP server.
 */
export class AcpProviderAdapter {
  private readonly initTimeoutMs: number;

  constructor(private readonly config: AcpServerLaunchConfig) {
    this.initTimeoutMs = config.initializeTimeoutMs ?? 35_000;
  }

  public get id(): string {
    return this.config.id;
  }

  public async runTurn(opts: AcpRunTurnOptions): Promise<AcpTurnResult> {
    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...this.config.extraEnv },
    });

    const prepared = opts.sandbox
      ? prepareSandboxedCommand(this.config.command, this.config.args ?? [], opts.sandbox)
      : {
          executable: this.config.command,
          args: this.config.args ?? [],
          cleanup: () => undefined,
          sandboxed: false,
        };

    const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(
      prepared.executable,
      prepared.args,
      {
        cwd: opts.cwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanEnv,
      },
    );

    const childClosed = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once("close", () => resolve());
      }
    });

    let stderrBuf = "";
    child.stderr.on("data", (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString("utf-8")).slice(-2000);
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const textChunks: string[] = [];
    const toolStartTimes = new Map<string, number>();

    try {
      if (opts.signal?.aborted) {
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId: "",
          capabilities: {
            supportsSteer: false,
            supportsEffort: false,
            supportsNativeResume: false,
            supportsToolInterception: true,
            supportsNativeRollback: false,
            supportsMcpOverAcp: false,
          },
        };
      }

      const result = await acp
        .client({ name: "nous-node-agent" })
        .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
          const p = ctx.params;
          const decision: ApprovalDecision = opts.onApprovalRequest
            ? await opts.onApprovalRequest({
                toolCallId: p.toolCall.toolCallId,
                title: p.toolCall.title ?? "Tool call",
                kind: p.toolCall.kind ?? undefined,
                rawInput: p.toolCall.rawInput,
                options: p.options.map((o) => ({
                  optionId: o.optionId,
                  name: o.name,
                  kind: o.kind,
                })),
              })
            : "reject";

          const optionId = mapDecisionToAcpOption(
            decision,
            p.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
          );
          return { outcome: { outcome: "selected", optionId } };
        })
        .connectWith(stream, async (ctx) => {
          let initTimer: ReturnType<typeof setTimeout> | undefined;
          let onInitAbort: (() => void) | undefined;
          const init = await Promise.race([
            ctx.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientCapabilities: {
                fs: { readTextFile: true, writeTextFile: true },
                terminal: true,
              },
              clientInfo: { name: "nous-node-agent", version: "0.1.0" },
            }),
            new Promise<never>((_, reject) => {
              initTimer = setTimeout(
                () =>
                  reject(
                    new Error(
                      `ACP initialize timeout (${this.initTimeoutMs}ms) for ${this.config.id}: ${stderrBuf}`,
                    ),
                  ),
                this.initTimeoutMs,
              );
              onInitAbort = () => {
                child.stdin.destroy();
                child.stdout.destroy();
                reject(new Error(`ACP turn aborted during initialize for ${this.config.id}`));
              };
              if (opts.signal?.aborted) {
                onInitAbort();
              } else {
                opts.signal?.addEventListener("abort", onInitAbort, { once: true });
              }
            }),
          ]).finally(() => {
            if (initTimer) clearTimeout(initTimer);
            if (onInitAbort) opts.signal?.removeEventListener("abort", onInitAbort);
          });

          const capabilities = extractHonestCapabilities(init);

          let sessionBuilder = ctx.buildSession(opts.cwd);
          for (const srv of opts.mcpServers ?? []) {
            if (srv.type === "http") {
              sessionBuilder = sessionBuilder.withMcpServer({
                type: "http",
                name: srv.name,
                url: srv.url,
                headers: srv.headers.map((h) => ({ name: h.name, value: h.value })),
              });
            } else {
              sessionBuilder = sessionBuilder.withMcpServer({
                name: srv.name,
                command: srv.command,
                args: srv.args,
                env: srv.env.map((e) => ({ name: e.name, value: e.value })),
              });
            }
          }

          return sessionBuilder.withSession(async (session) => {
            if (opts.signal?.aborted) {
              return {
                stopReason: "cancelled",
                finalText: "",
                sessionId: session.sessionId,
                capabilities,
              };
            }
            const onAbort = () => {
              void ctx.notify(acp.methods.agent.session.cancel, {
                sessionId: session.sessionId,
              });
            };
            opts.signal?.addEventListener("abort", onAbort, { once: true });

            try {
              session.prompt(opts.prompt);
              for (;;) {
                const msg = await session.nextUpdate();
                if (msg.kind === "stop") {
                  const finalText = textChunks.join("");
                  opts.onEvent({
                    type: "done",
                    finalText,
                    nativeSessionRef: session.sessionId,
                  });
                  return {
                    stopReason: msg.response.stopReason,
                    finalText,
                    sessionId: session.sessionId,
                    capabilities,
                  };
                }

                const u = msg.notification.update;
                switch (u.sessionUpdate) {
                  case "agent_message_chunk":
                    if (u.content.type === "text") {
                      textChunks.push(u.content.text);
                      opts.onEvent({ type: "text_delta", text: u.content.text });
                    }
                    break;
                  case "agent_thought_chunk":
                    if (u.content.type === "text") {
                      opts.onEvent({ type: "thinking_delta", text: u.content.text });
                    }
                    break;
                  case "tool_call":
                    toolStartTimes.set(u.toolCallId, Date.now());
                    opts.onEvent({
                      type: "tool_start",
                      callId: u.toolCallId,
                      name: u.title ?? "tool",
                      input: u.rawInput ?? {},
                    });
                    break;
                  case "tool_call_update":
                    if (u.status === "completed" || u.status === "failed") {
                      const started = toolStartTimes.get(u.toolCallId) ?? Date.now();
                      opts.onEvent({
                        type: "tool_end",
                        callId: u.toolCallId,
                        output:
                          typeof u.rawOutput === "string"
                            ? u.rawOutput
                            : JSON.stringify(u.rawOutput ?? {}),
                        isError: u.status === "failed",
                        durationMs: Math.max(0, Date.now() - started),
                      });
                    }
                    break;
                  default:
                    break;
                }
              }
            } finally {
              opts.signal?.removeEventListener("abort", onAbort);
            }
          });
        });

      return result;
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.pid) {
        await killProcessTree(child.pid, 500);
      }
      await Promise.race([childClosed, new Promise<void>((r) => setTimeout(r, 2000))]);
      prepared.cleanup();
    }
  }
}
