import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { InvariantGuardRule } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

describe("Wave 2B Hub: declarative L2 invariantGuards forwarding on session.run_turn", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  it("forwards merged global + bot invariantGuards (with bot overriding global by invariantId) on session.run_turn", async () => {
    const dir = makeDir("nous-hub-inv-guards");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_inv_guards_token",
      outboxPollMs: 30,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => hub.stop());
    const { wsNodeUrl } = await hub.start();

    // Write global INVARIANTS.md with two declarative guards + one malformed tag (non-blocking)
    await hub.knowledge.writeKnowledgeFile(
      "global/INVARIANTS.md",
      [
        "# INVARIANTS",
        "",
        "- [global-git-hygiene] (verified_at: 2026-12-28) Never bypass git hooks. [guard:deny:cmd=--no-verify]",
        "- [global-etc] (verified_at: 2026-12-28) Confirm /etc/ edits. [guard:escalate_l2:path=/etc/]",
        "- [global-bad] (verified_at: 2026-12-28) Ignored malformed tag. [guard:bad:cmd=foo]",
      ].join("\n") + "\n",
      { confirmGlobal: true, commitMessage: "test: seed global invariant guards" },
    );

    const keyPair = generateEd25519KeyPair();
    const nodeId = "node-inv-guard-1";
    hub.orchestrator.upsertNode({
      id: nodeId,
      name: "Guard Node",
      platform: "linux",
      arch: "x64",
      publicKey: keyPair.publicKeyPem,
      capabilities: { acpProviders: ["mock"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-guarded-dev",
      name: "GuardedDev",
      defaultNodeId: nodeId,
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    // Bot overrides `global-etc` with a stricter deny and adds its own guard
    await hub.knowledge.writeKnowledgeFile(
      `bots/${bot.slug}/INVARIANTS.md`,
      [
        "# INVARIANTS",
        "",
        "- [global-etc] (verified_at: 2026-12-28) Never edit /etc/ in this bot. [guard:deny:path=/etc/]",
        String.raw`- [bot-force-push] (verified_at: 2026-12-28) Never force push. [guard:deny:cmd_regex=git\s+push\s+.*(--force|-f)\b]`,
      ].join("\n") + "\n",
      { target: { slug: bot.slug, name: bot.name, botId: bot.id }, commitMessage: "test: seed bot invariant guards" },
    );

    // Connect a mock NodeAgent WS client to capture the outbound `session.run_turn` RPC payload
    const wsUrl = wsNodeUrl;
    const capturedRunTurnParams: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    let resolveRegistered!: () => void;
    const registered = new Promise<void>((r) => {
      resolveRegistered = r;
    });
    let resolveRunTurn!: (params: Record<string, unknown>) => void;
    const runTurnReceived = new Promise<Record<string, unknown>>((r) => {
      resolveRunTurn = r;
    });

    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf-8")) as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
      };
      if (frame.method === "node.challenge" && typeof frame.params?.nonce === "string") {
        const sig = signChallenge(frame.params.nonce, nodeId, keyPair.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg-1",
            priority: "control",
            method: "node.register",
            params: {
              nodeId,
              name: "Guard Node",
              platform: "linux",
              arch: "x64",
              capabilities: { acpProviders: ["mock"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
              allowedRoots: [dir],
              challengeSignature: sig,
            },
          }),
        );
        return;
      }
      if (frame.id === "reg-1") {
        resolveRegistered();
        return;
      }
      if (frame.method === "session.run_turn") {
        const params = (frame.params ?? {}) as Record<string, unknown>;
        capturedRunTurnParams.push(params);
        if (frame.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { accepted: true, runId: params.runId } }));
        }
        resolveRunTurn(params);
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await registered;

    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Guard forwarding test" });
    hub.orchestrator.submitTurn({
      callerId: "test-owner",
      requestId: "req-inv-guard-1",
      sessionId: sess.id,
      userPrompt: "Run a quick check",
      cwd: dir,
    });

    const params = await Promise.race([
      runTurnReceived,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for session.run_turn")), 8000)),
    ]);

    expect(capturedRunTurnParams).toHaveLength(1);
    const guards = params.invariantGuards as InvariantGuardRule[];
    expect(guards).toEqual([
      {
        invariantId: "global-git-hygiene",
        rule: "Never bypass git hooks.",
        action: "deny",
        matchKind: "cmd",
        pattern: "--no-verify",
      },
      {
        invariantId: "global-etc",
        rule: "Never edit /etc/ in this bot.",
        action: "deny",
        matchKind: "path",
        pattern: "/etc/",
      },
      {
        invariantId: "bot-force-push",
        rule: "Never force push.",
        action: "deny",
        matchKind: "cmd_regex",
        pattern: String.raw`git\s+push\s+.*(--force|-f)\b`,
      },
    ]);
  }, 20_000);
});
