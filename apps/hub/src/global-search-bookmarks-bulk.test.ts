import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub Unified Cross-Corpus Search, Synced Bookmarks, Session Tags & Bulk Operations", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up remaining resources
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startHub() {
    const dir = makeTempDir("nous-hub-search-bulk");
    const token = "test-token-search-bulk";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-hub-test",
      name: "Hub Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_hub_test",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-coder",
      name: "Coder",
      defaultNodeId: "node-hub-test",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      maxDelegationDepth: 3,
      tokenBudgetPerRoot: 1_000_000,
      homeDir: join(dir, "bot-coder"),
      enabledSkills: [],
      skillPacks: [],
      mcpServers: [],
    });

    return { hub, bot, baseUrl: started.baseUrl, authHeaders };
  }

  it("GET /api/v1/search/global returns Knowledge (INVARIANTS.md), Bounded Memory Cards, Turn Bookmarks, Sessions & Workstreams with zero secret leaks", async () => {
    const { hub, bot, baseUrl, authHeaders } = await startHub();

    // 1. Write an invariant into INVARIANTS.md
    await hub.knowledge.writeKnowledgeFile(
      "INVARIANTS.md",
      "# INVARIANTS\n\n- [zebra-cache-rule] (verified_at: 2026-12-29) Always preserve zebra_invariant_token_99 during compaction.\n",
      { confirmGlobal: true },
    );

    // 2. Write an active bounded memory card
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "map",
      key: "quantum-cache",
      summary: "QuantumCachePolicy uses bounded LRU eviction for alpha_memory_sentinel_42",
      content: "Keep memory index compact and deterministic across restarts.",
    });

    // 3. Create a session + turn bookmark (including a synthetic secret pattern to assert redaction!)
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Nebula Search Rollout",
    });
    const fakeSecret = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const createBmkRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/bookmarks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        turnIndex: 2,
        note: `Important bookmark_marker_77 check token ${fakeSecret}`,
      }),
    });
    expect(createBmkRes.status).toBe(201);
    const createdBmk = (await createBmkRes.json()) as { bookmark: { id: string; note: string } };
    expect(createdBmk.bookmark.note).toContain("bookmark_marker_77");
    expect(createdBmk.bookmark.note).not.toContain(fakeSecret);

    // 4. Create a workstream
    hub.orchestrator.createWorkstream({
      title: "Nebula Rollout Plan",
      briefMd: "Cross-corpus search verification",
    });

    // Query INVARIANTS.md keyword
    const invRes = await fetch(
      `${baseUrl}/api/v1/search/global?q=${encodeURIComponent("zebra_invariant_token_99")}`,
      { headers: authHeaders },
    );
    expect(invRes.status).toBe(200);
    const invJson = (await invRes.json()) as { hits: Array<{ type: string; knowledgeKind?: string; snippet: string }> };
    expect(invJson.hits.some((h) => h.type === "knowledge" && h.knowledgeKind === "invariant")).toBe(true);

    // Query Memory Card keyword
    const memRes = await fetch(
      `${baseUrl}/api/v1/search/global?q=${encodeURIComponent("alpha_memory_sentinel_42")}`,
      { headers: authHeaders },
    );
    expect(memRes.status).toBe(200);
    const memJson = (await memRes.json()) as { hits: Array<{ type: string; memoryKey?: string }> };
    expect(memJson.hits.some((h) => h.type === "memory" && h.memoryKey === "quantum-cache")).toBe(true);

    // Query Bookmark keyword & confirm secret never leaks
    const bmkSearchRes = await fetch(
      `${baseUrl}/api/v1/search/global?q=${encodeURIComponent("bookmark_marker_77")}&types=bookmarks`,
      { headers: authHeaders },
    );
    expect(bmkSearchRes.status).toBe(200);
    const bmkSearchJson = (await bmkSearchRes.json()) as {
      hits: Array<{ type: string; sessionId?: string; turnIndex?: number; snippet: string }>;
    };
    expect(bmkSearchJson.hits).toHaveLength(1);
    expect(bmkSearchJson.hits[0]!.type).toBe("bookmark");
    expect(bmkSearchJson.hits[0]!.sessionId).toBe(sess.id);
    expect(bmkSearchJson.hits[0]!.turnIndex).toBe(2);
    expect(bmkSearchJson.hits[0]!.snippet).not.toContain(fakeSecret);

    // Query Session & Workstream keyword
    const swRes = await fetch(
      `${baseUrl}/api/v1/search/global?q=${encodeURIComponent("Nebula")}`,
      { headers: authHeaders },
    );
    const swJson = (await swRes.json()) as { hits: Array<{ type: string }> };
    expect(swJson.hits.some((h) => h.type === "session")).toBe(true);
    expect(swJson.hits.some((h) => h.type === "workstream")).toBe(true);
  });

  it("supports /api/v1/bookmarks CRUD, PATCH /api/v1/sessions/:id tags, and POST /api/v1/sessions/bulk", async () => {
    const { hub, bot, baseUrl, authHeaders } = await startHub();

    const s1 = hub.orchestrator.createSession({ botId: bot.id, title: "Bulk Idle 1" });
    const s2 = hub.orchestrator.createSession({ botId: bot.id, title: "Bulk Idle 2" });
    const sRun = hub.orchestrator.createSession({ botId: bot.id, title: "Bulk Running" });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "hub-bulk-run-1",
      sessionId: sRun.id,
      userPrompt: "Stay running",
      cwd: "/tmp",
    });

    // PATCH tags
    const patchRes = await fetch(`${baseUrl}/api/v1/sessions/${s1.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ tags: ["Release v1", "QA", "release-v1"] }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { session: { tags: string[] } };
    expect(patchJson.session.tags).toEqual(["release-v1", "qa"]);

    // Bookmarks list + session bookmarks + delete
    await fetch(`${baseUrl}/api/v1/sessions/${s1.id}/bookmarks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ turnIndex: 1, note: "Key checkpoint" }),
    });
    const listAllRes = await fetch(`${baseUrl}/api/v1/bookmarks?sessionId=${s1.id}`, {
      headers: authHeaders,
    });
    expect(listAllRes.status).toBe(200);
    const listAllJson = (await listAllRes.json()) as { bookmarks: Array<{ turnIndex: number }> };
    expect(listAllJson.bookmarks).toHaveLength(1);
    expect(listAllJson.bookmarks[0]!.turnIndex).toBe(1);

    const listSessRes = await fetch(`${baseUrl}/api/v1/sessions/${s1.id}/bookmarks`, {
      headers: authHeaders,
    });
    expect(listSessRes.status).toBe(200);

    const delRes = await fetch(`${baseUrl}/api/v1/sessions/${s1.id}/bookmarks/1`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deleted: true });

    // POST /api/v1/sessions/bulk archive skips active running session cleanly
    const bulkRes = await fetch(`${baseUrl}/api/v1/sessions/bulk`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionIds: [s1.id, s2.id, sRun.id, "sess_nonexistent"],
        action: "archive",
      }),
    });
    expect(bulkRes.status).toBe(200);
    const bulkJson = (await bulkRes.json()) as {
      action: string;
      succeededIds: string[];
      skipped: Array<{ sessionId: string; reason: string }>;
    };
    expect(bulkJson.action).toBe("archive");
    expect(bulkJson.succeededIds).toEqual([s1.id, s2.id]);
    expect(bulkJson.skipped).toEqual([
      { sessionId: sRun.id, reason: "ACTIVE_RUN" },
      { sessionId: "sess_nonexistent", reason: "NOT_FOUND" },
    ]);
  });
});
