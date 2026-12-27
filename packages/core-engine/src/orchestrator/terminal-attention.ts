import { createHash, randomUUID } from "node:crypto";
import {
  isAttentionTerminalState,
  TerminalAgentStateSchema,
  type TerminalAgentState,
  type TerminalAttentionRecord,
  type TerminalAttentionStatus,
  type TerminalStatusEntry,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import type {
  ReconcileTerminalStatusOptions,
  ReconcileTerminalStatusResult,
  TerminalAttentionListFilter,
} from "./types.js";

const MAX_SNIPPET_CHARS = 1024;

function computeFallbackFingerprint(
  state: TerminalAgentState,
  turn: number | null,
  snippet: string | null,
): string {
  const normalizedTail = (snippet ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-8)
    .join("\n")
    .slice(-512);
  const canonical = JSON.stringify({
    state,
    turn,
    prompt: normalizedTail,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

function normalizeState(raw: string): TerminalAgentState {
  const parsed = TerminalAgentStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : "unknown";
}

export class TerminalAttentionService {
  constructor(private readonly ctx: OrchestratorContext) {}

  private sanitizeSnippet(raw: string | null | undefined): string | null {
    if (typeof raw !== "string") return null;
    let cleaned = raw.trim();
    if (!cleaned) return null;
    if (this.ctx.options.redactSecrets) {
      cleaned = this.ctx.options.redactSecrets(cleaned).trim();
    }
    if (!cleaned) return null;
    if (cleaned.length <= MAX_SNIPPET_CHARS) {
      return cleaned;
    }
    return `…${cleaned.slice(-(MAX_SNIPPET_CHARS - 1))}`;
  }

  private mapRow(row: Record<string, unknown>): TerminalAttentionRecord {
    return {
      id: String(row.id),
      nodeId: String(row.node_id),
      terminalAddress: String(row.terminal_address),
      terminalName: (row.terminal_name as string | null) ?? null,
      agentKind: (row.agent_kind as string | null) ?? null,
      state: normalizeState(String(row.state ?? "unknown")),
      turn: row.turn !== null && row.turn !== undefined ? Number(row.turn) : null,
      cwd: (row.cwd as string | null) ?? null,
      snippet: (row.snippet as string | null) ?? null,
      fingerprint: String(row.fingerprint),
      status: row.status as TerminalAttentionStatus,
      firstSeenAt: Number(row.first_seen_at),
      lastSeenAt: Number(row.last_seen_at),
      resolvedAt:
        row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
    };
  }

  public getTerminalAttention(id: string): TerminalAttentionRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM terminal_attention WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listTerminalAttention(
    filter: TerminalAttentionListFilter = {},
  ): TerminalAttentionRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.status && filter.status !== "all") {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    if (filter.nodeId?.trim()) {
      conditions.push("node_id = ?");
      params.push(filter.nodeId.trim());
    }

    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM terminal_attention
         ${whereClause}
         ORDER BY last_seen_at DESC, first_seen_at DESC, id ASC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Reconciles a node's `pty.status_snapshot` against `terminal_attention` using
   * fingerprint-based reopen semantics:
   * - New attention terminal -> insert `status = 'open'`.
   * - Existing `'open'` row -> update `snippet`, `turn`, `last_seen_at`, `fingerprint`, metadata.
   * - Existing `'dismissed'` / `'replied'` row with IDENTICAL `fingerprint` -> preserve status (zero spam!).
   * - Existing `'dismissed'` / `'replied'` row with CHANGED `fingerprint`, or `'resolved'` row
   *   re-entering an attention state -> reopen to `'open'`, refresh fields, clear `resolved_at`.
   * - Terminal returning to `running` / `idle` / `exited` / `unknown`, or disappearing from a full
   *   (`!delta`) snapshot -> auto-transition `'open'` rows to `'resolved'` (`resolved_at = now`).
   */
  public reconcileTerminalStatusSnapshot(
    nodeId: string,
    terminals: readonly TerminalStatusEntry[],
    now = Date.now(),
    opts: ReconcileTerminalStatusOptions = {},
  ): ReconcileTerminalStatusResult {
    const nodeExists = Boolean(
      this.ctx.coreDb.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(nodeId),
    );
    if (!nodeExists) {
      return {
        nodeId,
        opened: [],
        updated: [],
        resolved: [],
        unchanged: 0,
        changed: false,
        openItems: [],
      };
    }

    const isDelta = Boolean(opts.delta);
    const opened: TerminalAttentionRecord[] = [];
    const updated: TerminalAttentionRecord[] = [];
    const resolved: TerminalAttentionRecord[] = [];
    let unchanged = 0;

    // Deduplicate incoming entries by trimmed terminal address (last entry wins)
    const incomingByAddr = new Map<string, TerminalStatusEntry>();
    for (const entry of terminals) {
      const addr = entry.address?.trim();
      if (!addr) continue;
      incomingByAddr.set(addr, entry);
    }

    this.ctx.coreDb.transaction(() => {
      const existingRows = this.ctx.coreDb.db
        .prepare("SELECT * FROM terminal_attention WHERE node_id = ?")
        .all(nodeId) as Array<Record<string, unknown>>;
      const existingByAddr = new Map<string, TerminalAttentionRecord>();
      for (const row of existingRows) {
        const mapped = this.mapRow(row);
        existingByAddr.set(mapped.terminalAddress, mapped);
      }

      const insStmt = this.ctx.coreDb.db.prepare(
        `INSERT INTO terminal_attention (
           id, node_id, terminal_address, terminal_name, agent_kind,
           state, turn, cwd, snippet, fingerprint,
           status, first_seen_at, last_seen_at, resolved_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL)`,
      );

      const updOpenStmt = this.ctx.coreDb.db.prepare(
        `UPDATE terminal_attention
         SET terminal_name = ?,
             agent_kind = ?,
             state = ?,
             turn = ?,
             cwd = ?,
             snippet = ?,
             fingerprint = ?,
             status = 'open',
             last_seen_at = ?,
             resolved_at = NULL
         WHERE id = ?`,
      );

      const touchSameFpStmt = this.ctx.coreDb.db.prepare(
        `UPDATE terminal_attention
         SET terminal_name = COALESCE(?, terminal_name),
             agent_kind = COALESCE(?, agent_kind),
             cwd = COALESCE(?, cwd),
             last_seen_at = ?
         WHERE id = ?`,
      );

      const resolveStmt = this.ctx.coreDb.db.prepare(
        `UPDATE terminal_attention
         SET terminal_name = COALESCE(?, terminal_name),
             agent_kind = COALESCE(?, agent_kind),
             state = ?,
             turn = COALESCE(?, turn),
             cwd = COALESCE(?, cwd),
             status = 'resolved',
             last_seen_at = ?,
             resolved_at = ?
         WHERE id = ? AND status = 'open'`,
      );

      for (const [address, entry] of incomingByAddr.entries()) {
        const existing = existingByAddr.get(address);
        const state = normalizeState(entry.state);
        const terminalName = entry.name?.trim() || null;
        const agentKind = entry.agent?.trim() || null;
        const turn =
          typeof entry.turn === "number" && Number.isFinite(entry.turn) && entry.turn >= 0
            ? Math.trunc(entry.turn)
            : null;
        const cwd = entry.cwd?.trim() || null;

        if (isAttentionTerminalState(state)) {
          const snippet = this.sanitizeSnippet(entry.snippet);
          const fingerprint =
            entry.fingerprint?.trim() || computeFallbackFingerprint(state, turn, snippet);

          if (!existing) {
            const id = `ta_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            insStmt.run(
              id,
              nodeId,
              address,
              terminalName,
              agentKind,
              state,
              turn,
              cwd,
              snippet,
              fingerprint,
              now,
              now,
            );
            opened.push(this.getTerminalAttention(id)!);
            continue;
          }

          if (existing.status === "open") {
            const nextName = terminalName ?? existing.terminalName ?? null;
            const nextAgent = agentKind ?? existing.agentKind ?? null;
            const nextCwd = cwd ?? existing.cwd ?? null;
            const nextSnippet = snippet ?? existing.snippet ?? null;
            const changedFields =
              existing.state !== state ||
              existing.turn !== turn ||
              existing.fingerprint !== fingerprint ||
              existing.snippet !== nextSnippet ||
              existing.terminalName !== nextName ||
              existing.agentKind !== nextAgent ||
              existing.cwd !== nextCwd;

            updOpenStmt.run(
              nextName,
              nextAgent,
              state,
              turn,
              nextCwd,
              nextSnippet,
              fingerprint,
              now,
              existing.id,
            );
            if (changedFields) {
              updated.push(this.getTerminalAttention(existing.id)!);
            } else {
              unchanged += 1;
            }
            continue;
          }

          if (
            (existing.status === "dismissed" || existing.status === "replied") &&
            existing.fingerprint === fingerprint
          ) {
            touchSameFpStmt.run(terminalName, agentKind, cwd, now, existing.id);
            unchanged += 1;
            continue;
          }

          // Reopen on changed fingerprint (dismissed / replied / resolved) or re-entry after resolved
          const nextName = terminalName ?? existing.terminalName ?? null;
          const nextAgent = agentKind ?? existing.agentKind ?? null;
          const nextCwd = cwd ?? existing.cwd ?? null;
          updOpenStmt.run(
            nextName,
            nextAgent,
            state,
            turn,
            nextCwd,
            snippet,
            fingerprint,
            now,
            existing.id,
          );
          opened.push(this.getTerminalAttention(existing.id)!);
        } else if (existing && existing.status === "open") {
          resolveStmt.run(
            terminalName,
            agentKind,
            state,
            turn,
            cwd,
            now,
            now,
            existing.id,
          );
          resolved.push(this.getTerminalAttention(existing.id)!);
        } else {
          unchanged += 1;
        }
      }

      // Full authoritative snapshot: auto-resolve any open rows for terminals no longer listed
      if (!isDelta) {
        for (const [address, existing] of existingByAddr.entries()) {
          if (existing.status === "open" && !incomingByAddr.has(address)) {
            resolveStmt.run(null, null, "exited", null, null, now, now, existing.id);
            resolved.push(this.getTerminalAttention(existing.id)!);
          }
        }
      }

      for (const item of [...opened, ...updated, ...resolved]) {
        this.ctx.recordSyncChangeInTx("terminal_attention", item.id, "upsert", now);
      }
    });

    const openItems = this.listTerminalAttention({ status: "open", nodeId });
    return {
      nodeId,
      opened,
      updated,
      resolved,
      unchanged,
      changed: opened.length > 0 || updated.length > 0 || resolved.length > 0,
      openItems,
    };
  }

  public markTerminalAttentionReplied(
    id: string,
    now = Date.now(),
  ): TerminalAttentionRecord | null {
    const existing = this.getTerminalAttention(id);
    if (!existing) return null;
    this.ctx.coreDb.db
      .prepare(
        `UPDATE terminal_attention
         SET status = 'replied',
             last_seen_at = ?,
             resolved_at = ?
         WHERE id = ?`,
      )
      .run(now, now, id);
    this.ctx.recordSyncChangeInTx("terminal_attention", id, "upsert", now);
    return this.getTerminalAttention(id);
  }

  public dismissTerminalAttention(
    id: string,
    now = Date.now(),
  ): TerminalAttentionRecord | null {
    const existing = this.getTerminalAttention(id);
    if (!existing) return null;
    this.ctx.coreDb.db
      .prepare(
        `UPDATE terminal_attention
         SET status = 'dismissed',
             last_seen_at = ?,
             resolved_at = ?
         WHERE id = ?`,
      )
      .run(now, now, id);
    this.ctx.recordSyncChangeInTx("terminal_attention", id, "upsert", now);
    return this.getTerminalAttention(id);
  }

  /**
   * Resolves all open `terminal_attention` rows for an explicitly targeted offline node
   * (or across all currently non-online nodes when `nodeId` is omitted).
   * Note: Hub does NOT blindly invoke this on transient WS disconnects since `herdr-core`
   * Holder keeps PTYs alive across brief drops and reconciles upon reconnect.
   */
  public resolveAllTerminalAttentionForOfflineNode(
    nodeId?: string,
    now = Date.now(),
  ): TerminalAttentionRecord[] {
    const targetIds: string[] = [];
    this.ctx.coreDb.transaction(() => {
      const rows = nodeId?.trim()
        ? (this.ctx.coreDb.db
            .prepare(
              `SELECT id FROM terminal_attention
               WHERE node_id = ? AND status = 'open'`,
            )
            .all(nodeId.trim()) as Array<{ id: string }>)
        : (this.ctx.coreDb.db
            .prepare(
              `SELECT ta.id
               FROM terminal_attention ta
               JOIN nodes n ON n.id = ta.node_id
               WHERE ta.status = 'open' AND n.status != 'online'`,
            )
            .all() as Array<{ id: string }>);

      if (rows.length === 0) return;

      const upd = this.ctx.coreDb.db.prepare(
        `UPDATE terminal_attention
         SET status = 'resolved',
             last_seen_at = ?,
             resolved_at = ?
         WHERE id = ? AND status = 'open'`,
      );
      for (const row of rows) {
        upd.run(now, now, row.id);
        this.ctx.recordSyncChangeInTx("terminal_attention", row.id, "upsert", now);
        targetIds.push(row.id);
      }
    });

    return targetIds
      .map((id) => this.getTerminalAttention(id))
      .filter((r): r is TerminalAttentionRecord => r !== null);
  }
}
