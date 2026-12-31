import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreOrchestrator, GuardrailError, SCHEMA_VERSION } from "./index.js";
import { applyMigrationV46 } from "./migrations/v46-permission-mode.js";

describe("PR 1 Core-Engine: v46 zero-downtime migration, Bot permissionMode sync & Owner vs Guest lock split", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it("applies v46 migration zero-downtime (ALTER TABLE only, preserving existing rows and idempotent)", () => {
    const dir = makeDir("nous-v46-mig-");
    const dbPath = join(dir, "pre-v46.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO schema_meta (version, updated_at) VALUES (45, 1700000000000);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        title TEXT
      );
      INSERT INTO sessions (id, bot_id, title) VALUES ('sess_legacy_1', 'bot_1', 'Legacy Session');
    `);

    // Apply migration twice to prove strict idempotency
    applyMigrationV46(raw);
    applyMigrationV46(raw);

    const cols = (raw.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).toContain("permission_mode");
    expect(cols).toContain("owner_locked_readonly");

    const row = raw
      .prepare("SELECT id, title, permission_mode, owner_locked_readonly FROM sessions WHERE id = ?")
      .get("sess_legacy_1") as {
      id: string;
      title: string;
      permission_mode: string | null;
      owner_locked_readonly: number;
    };
    expect(row).toEqual({
      id: "sess_legacy_1",
      title: "Legacy Session",
      permission_mode: null,
      owner_locked_readonly: 0,
    });
    raw.close();

    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(46);
  });

  function seedNode(orch: CoreOrchestrator, nodeId = "node-1") {
    orch.upsertNode({
      id: nodeId,
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "test-pub-key",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
  }

  it("stores canonical Bot permissionMode in config_json while syncing legacy permission_policy", () => {
    const db = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(db);
    seedNode(orch);

    const defaultBot = orch.createBot({
      name: "DefaultOwnerBot",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: "/tmp/bot-default",
    });
    expect(defaultBot.permissionMode).toBe("full_access");
    expect(defaultBot.permissionPolicy).toBe("L1");

    const roBot = orch.createBot({
      name: "ReadOnlyBot",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      permissionMode: "read_only",
      homeDir: "/tmp/bot-ro",
    });
    expect(roBot.permissionMode).toBe("read_only");
    expect(roBot.permissionPolicy).toBe("L0");

    const updated = orch.updateBot(defaultBot.id, { permissionMode: "auto_edit" });
    expect(updated?.permissionMode).toBe("auto_edit");
    expect(updated?.permissionPolicy).toBe("L1");

    const downgraded = orch.updateBot(defaultBot.id, { permissionMode: "read_only" });
    expect(downgraded?.permissionMode).toBe("read_only");
    expect(downgraded?.permissionPolicy).toBe("L0");

    const restored = orch.updateBot(defaultBot.id, { permissionMode: "ask" });
    expect(restored?.permissionMode).toBe("ask");
    expect(restored?.permissionPolicy).toBe("L1");

    db.close();
  });

  it("allows Owner full_access -> read_only (with completed L0 turn) -> full_access roundtrip with NO permanent 403 lockout", () => {
    const db = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(db);
    seedNode(orch);

    const bot = orch.createBot({
      name: "OwnerBot",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: "/tmp/owner-bot",
    });
    const sess = orch.createSession({ botId: bot.id, title: "Owner Session" });
    expect(orch.getSessionEffectivePermissionMode(sess.id)).toBe("full_access");
    expect(orch.isNonOwnerLockedSession(sess.id)).toBe(false);
    expect(orch.isCurrentlyReadOnly(sess.id)).toBe(false);

    // 1. Owner temporarily switches to read_only and runs a turn (persists jobs.permission_level = 'L0')
    const switchedToRo = orch.updateSession(sess.id, { permissionMode: "read_only" });
    expect(switchedToRo?.permissionMode).toBe("read_only");
    expect(switchedToRo?.ownerLockedReadonly).toBe(false);
    expect(orch.isNonOwnerLockedSession(sess.id)).toBe(false);
    expect(orch.isCurrentlyReadOnly(sess.id)).toBe(true);

    const roTurn = orch.submitTurn({
      callerId: "owner-web",
      requestId: "req-ro-roundtrip-1",
      sessionId: sess.id,
      userPrompt: "Inspect repo safely",
    });
    const jobRow = db.db
      .prepare("SELECT permission_level FROM jobs WHERE run_id = ?")
      .get(roTurn.runId) as { permission_level: string };
    expect(jobRow.permission_level).toBe("L0");

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: roTurn.runId,
      generation: roTurn.generation,
      event: { type: "done", finalText: "Inspected cleanly" },
    });

    // 2. Owner switches back to full_access -> MUST succeed (NO permanent lockout from historical L0 job!)
    const restored = orch.updateSession(sess.id, { permissionMode: "full_access" });
    expect(restored?.permissionMode).toBe("full_access");
    expect(orch.isNonOwnerLockedSession(sess.id)).toBe(false);
    expect(orch.isCurrentlyReadOnly(sess.id)).toBe(false);
    expect(orch.isReadOnlyOrNonOwnerSession(sess.id)).toBe(false);
    expect(orch.getSessionEffectivePermissionMode(sess.id)).toBe("full_access");

    // Sidechat with canRun=true & workstream bind succeed cleanly after switching back
    const side = orch.createSidechatSession({ parentSessionId: sess.id, canRun: true });
    expect(side.sidechatCanRun).toBe(true);

    const nextTurn = orch.submitTurn({
      callerId: "owner-web",
      requestId: "req-ro-roundtrip-2",
      sessionId: sess.id,
      userPrompt: "Resume full_access work",
    });
    const nextJob = db.db
      .prepare("SELECT permission_level FROM jobs WHERE run_id = ?")
      .get(nextTurn.runId) as { permission_level: string };
    expect(nextJob.permission_level).toBe("L1");

    db.close();
  });

  it("enforces irreversible owner_locked_readonly on non-owner guest sessions across updates, sidechats, rollover, and fork", () => {
    const db = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(db);
    seedNode(orch);

    const bot = orch.createBot({
      name: "SharedBot",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      permissionMode: "full_access",
      homeDir: "/tmp/shared-bot",
    });

    const guestSess = orch.createSession({
      botId: bot.id,
      title: "Guest IM Session",
      source: "channel:feishu",
      permissionMode: "read_only",
      ownerLockedReadonly: true,
    });
    expect(guestSess.ownerLockedReadonly).toBe(true);
    expect(guestSess.permissionMode).toBe("read_only");
    expect(orch.isNonOwnerLockedSession(guestSess.id)).toBe(true);

    // Attempt to escalate via updateSession -> FORBIDDEN_PERMISSION_ESCALATION
    for (const target of ["full_access", "auto_edit", "ask", null] as const) {
      let caught: unknown;
      try {
        orch.updateSession(guestSess.id, { permissionMode: target });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GuardrailError);
      expect((caught as GuardrailError).code).toBe("FORBIDDEN_PERMISSION_ESCALATION");
    }

    // Attempt to create executable sidechat -> FORBIDDEN_PERMISSION_ESCALATION
    expect(() =>
      orch.createSidechatSession({ parentSessionId: guestSess.id, canRun: true }),
    ).toThrowError(GuardrailError);

    // Fork inherits irreversible guest lock
    const forkRes = orch.forkSession({
      sourceSessionId: guestSess.id,
    });
    expect(forkRes.session.ownerLockedReadonly).toBe(true);
    expect(forkRes.session.permissionMode).toBe("read_only");
    expect(orch.isNonOwnerLockedSession(forkRes.session.id)).toBe(true);
    expect(() =>
      orch.updateSession(forkRes.session.id, { permissionMode: "full_access" }),
    ).toThrowError(GuardrailError);

    // Rollover inherits irreversible guest lock
    db.db
      .prepare("UPDATE sessions SET peak_context_tokens = 195000, context_window_tokens = 200000 WHERE id = ?")
      .run(guestSess.id);
    const rolled = orch.submitTurn({
      callerId: "channel:feishu:guest",
      requestId: "req-guest-rollover",
      sessionId: guestSess.id,
      userPrompt: "Guest follow-up triggering rollover",
      permissionLevel: "L0",
    });
    expect(rolled.rolledOverFrom).toBe(guestSess.id);
    const successor = orch.getSession(rolled.sessionId)!;
    expect(successor.ownerLockedReadonly).toBe(true);
    expect(successor.permissionMode).toBe("read_only");
    expect(orch.isNonOwnerLockedSession(successor.id)).toBe(true);

    db.close();
  });
});
