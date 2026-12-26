import { describe, expect, it } from "vitest";
import {
  isAttentionTerminalState,
  PtyStatusSnapshotParamsSchema,
  PtyTerminalEntrySchema,
  RpcMethodSchemas,
  TerminalAttentionRecordSchema,
  TerminalAttentionReplyParamsSchema,
} from "./index.js";

describe("@nous/protocol Wave 3A: Terminal Attention schemas", () => {
  it("identifies attention-requiring terminal agent states accurately", () => {
    expect(isAttentionTerminalState("waiting_input")).toBe(true);
    expect(isAttentionTerminalState("needs_approval")).toBe(true);
    expect(isAttentionTerminalState("errored")).toBe(true);
    expect(isAttentionTerminalState("running")).toBe(false);
    expect(isAttentionTerminalState("idle")).toBe(false);
    expect(isAttentionTerminalState("exited")).toBe(false);
    expect(isAttentionTerminalState("unknown")).toBe(false);
  });

  it("preserves agent, state, turn, status, cwd, and name in PtyTerminalEntrySchema", () => {
    const parsed = PtyTerminalEntrySchema.parse({
      name: "claude-dev",
      address: "main/0",
      cwd: "/workspace/repo",
      agent: "claude",
      state: "waiting_input",
      status: "blocked",
      turn: 4,
      backend: "herdr",
    });
    expect(parsed.agent).toBe("claude");
    expect(parsed.state).toBe("waiting_input");
    expect(parsed.turn).toBe(4);
    expect(parsed.status).toBe("blocked");
  });

  it("validates pty.status_snapshot RPC frame and TerminalAttentionRecordSchema", () => {
    expect(RpcMethodSchemas["pty.status_snapshot"]).toBe(PtyStatusSnapshotParamsSchema);
    const snap = PtyStatusSnapshotParamsSchema.parse({
      nodeId: "node-1",
      timestamp: Date.now(),
      delta: true,
      terminals: [
        {
          address: "main/0",
          name: "codex-work",
          agent: "codex",
          state: "needs_approval",
          turn: 2,
          cwd: "/workspace/app",
          snippet: "Approve running rm -rf dist? [y/N]",
          fingerprint: "fp_abc123",
        },
      ],
    });
    expect(snap.delta).toBe(true);
    expect(snap.terminals[0]?.state).toBe("needs_approval");

    const rec = TerminalAttentionRecordSchema.parse({
      id: "ta_01",
      nodeId: "node-1",
      nodeName: "Mac Mini",
      terminalAddress: "main/0",
      terminalName: "codex-work",
      agentKind: "codex",
      state: "needs_approval",
      turn: 2,
      cwd: "/workspace/app",
      snippet: "Approve running rm -rf dist? [y/N]",
      fingerprint: "fp_abc123",
      status: "open",
      firstSeenAt: 1000,
      lastSeenAt: 2000,
      resolvedAt: null,
    });
    expect(rec.status).toBe("open");
  });

  it("rejects empty reply text and defaults appendNewline to true", () => {
    expect(() => TerminalAttentionReplyParamsSchema.parse({ text: "   " })).toThrow();
    const ok = TerminalAttentionReplyParamsSchema.parse({ text: "yes" });
    expect(ok).toEqual({ text: "yes", appendNewline: true });
  });
});
