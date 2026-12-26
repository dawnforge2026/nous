import { z } from "zod";

export const TerminalAgentStateSchema = z.enum([
  "running",
  "waiting_input",
  "needs_approval",
  "idle",
  "errored",
  "exited",
  "unknown",
]);
export type TerminalAgentState = z.infer<typeof TerminalAgentStateSchema>;

export const TERMINAL_ATTENTION_STATES = [
  "waiting_input",
  "needs_approval",
  "errored",
] as const;
export type TerminalAttentionTriggerState = (typeof TERMINAL_ATTENTION_STATES)[number];

const TERMINAL_ATTENTION_STATE_SET = new Set<string>(TERMINAL_ATTENTION_STATES);

/**
 * Returns true when a normalized terminal agent state requires human intervention
 * in the unified Needs You inbox.
 */
export function isAttentionTerminalState(
  state: string | null | undefined,
): state is TerminalAttentionTriggerState {
  return typeof state === "string" && TERMINAL_ATTENTION_STATE_SET.has(state);
}

export const TerminalAttentionStatusSchema = z.enum([
  "open",
  "replied",
  "dismissed",
  "resolved",
]);
export type TerminalAttentionStatus = z.infer<typeof TerminalAttentionStatusSchema>;

/**
 * Schema for a single terminal entry returned by `pty.list` RPC & REST endpoint,
 * preserving `herdr-core` (`hc`) agent detection metadata (`agent`, `state`, `turn`).
 */
export const PtyTerminalEntrySchema = z.object({
  name: z.string().min(1),
  address: z.string().min(1),
  cwd: z.string().optional(),
  command: z.string().optional(),
  pid: z.number().int().positive().optional(),
  agent: z.string().min(1).optional(),
  state: TerminalAgentStateSchema.optional(),
  status: z.string().min(1).optional(),
  turn: z.number().int().nonnegative().optional(),
  backend: z.enum(["herdr", "builtin"]).optional(),
});
export type PtyTerminalEntry = z.infer<typeof PtyTerminalEntrySchema>;

/**
 * Schema for a single terminal status entry pushed from NodeAgent -> Hub
 * in `pty.status_snapshot`.
 */
export const TerminalStatusEntrySchema = z.object({
  address: z.string().min(1),
  name: z.string().min(1).optional(),
  agent: z.string().min(1).optional(),
  state: TerminalAgentStateSchema,
  rawState: z.string().optional(),
  status: z.string().optional(),
  turn: z.number().int().nonnegative().optional(),
  cwd: z.string().optional(),
  snippet: z.string().max(1024).optional(),
  fingerprint: z.string().min(1).max(128).optional(),
});
export type TerminalStatusEntry = z.infer<typeof TerminalStatusEntrySchema>;

/**
 * Node-to-Hub push notification (`pty.status_snapshot`) carrying tracked terminal
 * status snapshots (full authoritative sync when `delta` is falsy, or incremental
 * delta update when `delta === true`).
 */
export const PtyStatusSnapshotParamsSchema = z.object({
  nodeId: z.string().min(1),
  timestamp: z.number().int().positive(),
  terminals: z.array(TerminalStatusEntrySchema),
  delta: z.boolean().optional(),
});
export type PtyStatusSnapshotParams = z.infer<typeof PtyStatusSnapshotParamsSchema>;

/**
 * Persisted Hub record representing a terminal agent waiting for human input,
 * approval, or error recovery (SQLite v17 `terminal_attention`).
 */
export const TerminalAttentionRecordSchema = z.object({
  id: z.string().min(1),
  nodeId: z.string().min(1),
  nodeName: z.string().optional(),
  terminalAddress: z.string().min(1),
  terminalName: z.string().nullable().optional(),
  agentKind: z.string().nullable().optional(),
  state: TerminalAgentStateSchema,
  turn: z.number().int().nonnegative().nullable().optional(),
  cwd: z.string().nullable().optional(),
  snippet: z.string().max(1024).nullable().optional(),
  fingerprint: z.string().min(1),
  status: TerminalAttentionStatusSchema,
  firstSeenAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
  resolvedAt: z.number().int().nonnegative().nullable().optional(),
});
export type TerminalAttentionRecord = z.infer<typeof TerminalAttentionRecordSchema>;

/**
 * Request body schema for `POST /api/v1/terminal-attention/:id/reply`.
 */
export const TerminalAttentionReplyParamsSchema = z.object({
  text: z.string().refine((v) => v.trim().length > 0, "Reply text must not be empty"),
  appendNewline: z.boolean().optional().default(true),
});
export type TerminalAttentionReplyParams = z.infer<typeof TerminalAttentionReplyParamsSchema>;
