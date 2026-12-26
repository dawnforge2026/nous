import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV17,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("@nous/core-engine Wave 3A: SQLite v17 & Terminal Attention reconciliation", () => {
  function setupEngine() {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus(), {
      redactSecrets: (txt) => txt.replace(/ghp_[A-Za-z0-9_]{12,}/g, "[REDACTED_SECRET]"),
    });
    orch.upsertNode({
      id: "node-ta-1",
      name: "Dev Workstation",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-ta-1",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    return { coreDb, orch };
  }

  it("applies migration v17 cleanly and idempotently on v16 databases and sets SCHEMA_VERSION >= 17", () => {
    // 1. Simulate an existing v16 database without terminal_attention
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '16');
      CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    `);

    // Apply twice to prove idempotency
    applyMigrationV17(rawDb);
    applyMigrationV17(rawDb);

    const cols = rawDb
      .prepare("PRAGMA table_info(terminal_attention)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual([
      "id",
      "node_id",
      "terminal_address",
      "terminal_name",
      "agent_kind",
      "state",
      "turn",
      "cwd",
      "snippet",
      "fingerprint",
      "status",
      "first_seen_at",
      "last_seen_at",
      "resolved_at",
    ]);

    const indexes = rawDb
      .prepare("PRAGMA index_list(terminal_attention)")
      .all() as Array<{ name: string; unique: number }>;
    expect(indexes.some((i) => i.name === "idx_terminal_attention_node_addr" && i.unique === 1)).toBe(true);
    expect(indexes.some((i) => i.name === "idx_terminal_attention_status_seen")).toBe(true);
    rawDb.close();

    // 2. Full CoreDatabase bootstrap sets SCHEMA_VERSION >= 17
    const coreDb = new CoreDatabase(":memory:");
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
    const meta = coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));
    coreDb.close();
  });

  it("enforces fingerprint-based reopen semantics, zero spam on dismiss/reply, and auto-resolve on running/idle/exit/disappear", () => {
    const { coreDb, orch } = setupEngine();
    try {
      // 1. Terminal enters waiting_input -> inserted as 'open' (with defense-in-depth secret redaction)
      const r1 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            name: "claude-main",
            agent: "claude",
            state: "waiting_input",
            turn: 1,
            cwd: "/workspace/nous",
            snippet: `Token ${["ghp", "1234567890abcdef1234"].join("_")} — apply edits? [y/N]`,
            fingerprint: "fp_turn1_promptA",
          },
        ],
        1000,
      );
      expect(r1.changed).toBe(true);
      expect(r1.opened).toHaveLength(1);
      const item = r1.opened[0]!;
      expect(item.status).toBe("open");
      expect(item.agentKind).toBe("claude");
      expect(item.turn).toBe(1);
      expect(item.snippet).not.toContain(["ghp", "1234567890abcdef1234"].join("_"));
      expect(item.snippet).toContain("[REDACTED_SECRET]");

      // 2. Dismissing suppresses re-alerts when the exact same fingerprint is reported again
      const dismissed = orch.dismissTerminalAttention(item.id, 1500);
      expect(dismissed?.status).toBe("dismissed");
      expect(orch.listTerminalAttention({ status: "open" })).toHaveLength(0);

      const r2 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            name: "claude-main",
            agent: "claude",
            state: "waiting_input",
            turn: 1,
            cwd: "/workspace/nous",
            snippet: "apply edits? [y/N]",
            fingerprint: "fp_turn1_promptA",
          },
        ],
        2000,
      );
      expect(r2.changed).toBe(false);
      expect(r2.opened).toHaveLength(0);
      expect(orch.getTerminalAttention(item.id)?.status).toBe("dismissed");

      // 3. New turn / new prompt fingerprint DOES reopen to 'open' and clears resolvedAt
      const r3 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            name: "claude-main",
            agent: "claude",
            state: "needs_approval",
            turn: 2,
            cwd: "/workspace/nous",
            snippet: "Allow running pnpm build? [y/N]",
            fingerprint: "fp_turn2_promptB",
          },
        ],
        3000,
      );
      expect(r3.changed).toBe(true);
      expect(r3.opened).toHaveLength(1);
      expect(r3.opened[0]?.id).toBe(item.id);
      expect(r3.opened[0]?.status).toBe("open");
      expect(r3.opened[0]?.state).toBe("needs_approval");
      expect(r3.opened[0]?.turn).toBe(2);
      expect(r3.opened[0]?.resolvedAt).toBeNull();

      // 4. Marking replied also suppresses identical fingerprint until a new fingerprint arrives
      const replied = orch.markTerminalAttentionReplied(item.id, 3500);
      expect(replied?.status).toBe("replied");

      const r4 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            state: "needs_approval",
            turn: 2,
            fingerprint: "fp_turn2_promptB",
          },
        ],
        4000,
      );
      expect(r4.changed).toBe(false);
      expect(orch.getTerminalAttention(item.id)?.status).toBe("replied");

      // New turn 3 reopens
      const r5 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            state: "errored",
            turn: 3,
            snippet: "Build failed with exit code 1",
            fingerprint: "fp_turn3_err",
          },
        ],
        5000,
      );
      expect(r5.changed).toBe(true);
      expect(r5.opened[0]?.status).toBe("open");
      expect(r5.opened[0]?.state).toBe("errored");

      // 5. Moving back to 'running' auto-resolves open row
      const r6 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            state: "running",
            turn: 3,
          },
        ],
        6000,
      );
      expect(r6.changed).toBe(true);
      expect(r6.resolved).toHaveLength(1);
      expect(r6.resolved[0]?.status).toBe("resolved");
      expect(r6.resolved[0]?.resolvedAt).toBe(6000);

      // 6. Re-open on a second terminal + verify delta vs full snapshot disappearance behavior
      const r7 = orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/1",
            name: "codex-term",
            agent: "codex",
            state: "waiting_input",
            turn: 1,
            snippet: "Pick option 1 or 2",
            fingerprint: "fp_m1_1",
          },
        ],
        7000,
      );
      expect(r7.opened).toHaveLength(1);

      // Delta snapshot omitting main/1 must NOT resolve main/1
      const rDelta = orch.reconcileTerminalStatusSnapshot("node-ta-1", [], 7500, { delta: true });
      expect(rDelta.resolved).toHaveLength(0);
      expect(orch.listTerminalAttention({ status: "open" })).toHaveLength(1);

      // Full snapshot omitting main/1 MUST auto-resolve main/1
      const rFull = orch.reconcileTerminalStatusSnapshot("node-ta-1", [], 8000, { delta: false });
      expect(rFull.resolved).toHaveLength(1);
      expect(rFull.resolved[0]?.terminalAddress).toBe("main/1");
      expect(rFull.resolved[0]?.status).toBe("resolved");
      expect(orch.listTerminalAttention({ status: "open" })).toHaveLength(0);
    } finally {
      coreDb.close();
    }
  });

  it("handles offline node cleanup via resolveAllTerminalAttentionForOfflineNode and cascades cleanly on deleteNode", () => {
    const { coreDb, orch } = setupEngine();
    try {
      orch.reconcileTerminalStatusSnapshot(
        "node-ta-1",
        [
          {
            address: "main/0",
            name: "gemini-shell",
            agent: "gemini",
            state: "waiting_input",
            turn: 1,
            snippet: "Proceed?",
            fingerprint: "fp_offline_1",
          },
        ],
        1000,
      );
      expect(orch.listTerminalAttention({ status: "open" })).toHaveLength(1);

      // Marking node offline does NOT immediately drop open items by itself
      orch.markNodeOffline("node-ta-1");
      expect(orch.listTerminalAttention({ status: "open" })).toHaveLength(1);

      // Explicit resolveAllTerminalAttentionForOfflineNode resolves offline node items cleanly
      const resolved = orch.resolveAllTerminalAttentionForOfflineNode(undefined, 2000);
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.status).toBe("resolved");
      expect(resolved[0]?.resolvedAt).toBe(2000);
      expect(orch.listTerminalAttention({ status: "open" })).toHaveLength(0);

      // Deleting offline node succeeds without FK violation (ON DELETE CASCADE)
      const del = orch.deleteNode("node-ta-1");
      expect(del.deleted).toBe(true);
      expect(orch.listTerminalAttention({ status: "all" })).toHaveLength(0);
    } finally {
      coreDb.close();
    }
  });
});
