import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Knowledge Git Time-Machine & Freshness Diagnostics REST API", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning remaining resources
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
    const dir = makeTempDir("nous-know-tm-hub");
    const knowledgeDir = join(dir, "knowledge");
    const token = "know-tm-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir,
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
    return { hub, knowledgeDir, baseUrl: started.baseUrl, authHeaders };
  }

  it("serves /history, /commits/:sha, /revert (including conflict 409 & invalid SHA 400), /diagnostics, and /invariants/verify", async () => {
    const { hub, knowledgeDir, baseUrl, authHeaders } = await startHub();

    // Seed two commits via REST PUT /api/v1/knowledge/file on global/INVARIANTS.md
    const invV1 =
      "# INVARIANTS\n\n- [inv-no-secrets] (verified_at: 2026-12-22) Never leak secrets.\n- [inv-stale-1] (verified_at: 2024-06-01) Keep CI green across 3 OS.\n";
    const put1 = await fetch(`${baseUrl}/api/v1/knowledge/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "global/INVARIANTS.md",
        content: invV1,
        commitMessage: "feat(inv): add stale invariant v1",
        confirmGlobal: true,
      }),
    });
    expect(put1.status).toBe(200);
    const put1Json = (await put1.json()) as { commitOid: string };

    const invV2 =
      "# INVARIANTS\n\n- [inv-no-secrets] (verified_at: 2026-12-22) Never leak secrets.\n- [inv-stale-1] (verified_at: 2024-06-01) Regressive edit to stale invariant.\n";
    const put2 = await fetch(`${baseUrl}/api/v1/knowledge/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "global/INVARIANTS.md",
        content: invV2,
        commitMessage: "feat(inv): regressive edit v2",
        confirmGlobal: true,
      }),
    });
    expect(put2.status).toBe(200);
    const put2Json = (await put2.json()) as { commitOid: string };

    // 1. GET /api/v1/knowledge/history
    const histRes = await fetch(
      `${baseUrl}/api/v1/knowledge/history?limit=10&path=global/INVARIANTS.md`,
      { headers: authHeaders },
    );
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as {
      commits: Array<{ sha: string; shortSha: string; message: string; filesChanged: string[] }>;
    };
    expect(histJson.commits.length).toBeGreaterThanOrEqual(2);
    expect(histJson.commits[0]?.sha).toBe(put2Json.commitOid);
    expect(histJson.commits[0]?.message).toBe("feat(inv): regressive edit v2");
    expect(histJson.commits[0]?.filesChanged).toContain("global/INVARIANTS.md");

    // 2. GET /api/v1/knowledge/commits/:sha (valid + invalid 400 + not found 404)
    const diffRes = await fetch(
      `${baseUrl}/api/v1/knowledge/commits/${encodeURIComponent(put2Json.commitOid)}`,
      { headers: authHeaders },
    );
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { sha: string; diff: string; filesChanged: string[] };
    expect(diffJson.sha).toBe(put2Json.commitOid);
    expect(diffJson.diff).toContain("-Keep CI green across 3 OS.".slice(1));
    expect(diffJson.diff).toContain("Regressive edit to stale invariant.");

    const badShaRes = await fetch(`${baseUrl}/api/v1/knowledge/commits/not_valid_sha!`, {
      headers: authHeaders,
    });
    expect(badShaRes.status).toBe(400);
    expect(((await badShaRes.json()) as { error: string }).error).toBe("INVALID_COMMIT_SHA");

    const missingShaRes = await fetch(`${baseUrl}/api/v1/knowledge/commits/abcdef123456`, {
      headers: authHeaders,
    });
    expect(missingShaRes.status).toBe(404);

    // 3. POST /api/v1/knowledge/revert restores v1 cleanly
    const revertRes = await fetch(`${baseUrl}/api/v1/knowledge/revert`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sha: put2Json.commitOid }),
    });
    expect(revertRes.status).toBe(200);
    const revertJson = (await revertRes.json()) as {
      ok: boolean;
      revertedSha: string;
      newCommitSha: string;
      commitOid: string;
      message: string;
    };
    expect(revertJson.ok).toBe(true);
    expect(revertJson.revertedSha).toBe(put2Json.commitOid);
    expect(revertJson.newCommitSha).toBe(revertJson.commitOid);
    expect(revertJson.newCommitSha).not.toBe(put2Json.commitOid);

    const readAfterRevert = await fetch(
      `${baseUrl}/api/v1/knowledge/file?path=global/INVARIANTS.md`,
      { headers: authHeaders },
    );
    const readAfterRevertJson = (await readAfterRevert.json()) as { content: string };
    expect(readAfterRevertJson.content).toContain("Keep CI green across 3 OS.");

    // Reverting an older conflicting commit produces 409 REVERT_CONFLICT without dirtying repo
    const put3 = await fetch(`${baseUrl}/api/v1/knowledge/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "global/INVARIANTS.md",
        content:
          "# INVARIANTS\n\n- [inv-no-secrets] (verified_at: 2026-12-22) Never leak secrets.\n- [inv-stale-1] (verified_at: 2024-06-01) Diverged line for conflict test.\n",
        commitMessage: "feat(inv): diverge v3",
        confirmGlobal: true,
      }),
    });
    expect(put3.status).toBe(200);

    const conflictRes = await fetch(`${baseUrl}/api/v1/knowledge/revert`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sha: put1Json.commitOid }),
    });
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as { error: string }).error).toBe("REVERT_CONFLICT");

    // 4. GET /api/v1/knowledge/diagnostics catches invalid skill, shadowed skill, and stale invariant
    mkdirSync(join(knowledgeDir, "global", "skills", "dup-skill"), { recursive: true });
    writeFileSync(
      join(knowledgeDir, "global", "skills", "dup-skill", "SKILL.md"),
      "---\nname: dup-skill\ndescription: Global dup\n---\n# Global\n",
      "utf-8",
    );
    mkdirSync(join(knowledgeDir, "bots", "qa-bot", "skills", "dup-skill"), { recursive: true });
    writeFileSync(
      join(knowledgeDir, "bots", "qa-bot", "skills", "dup-skill", "SKILL.md"),
      "---\nname: dup-skill\ndescription: Bot dup\n---\n# Bot\n",
      "utf-8",
    );
    mkdirSync(join(knowledgeDir, "bots", "qa-bot", "skills", "bad-skill"), { recursive: true });
    writeFileSync(
      join(knowledgeDir, "bots", "qa-bot", "skills", "bad-skill", "SKILL.md"),
      "---\nname: BAD_UPPER\ndescription: Invalid slug\n---\n# Bad\n",
      "utf-8",
    );

    const diagRes = await fetch(`${baseUrl}/api/v1/knowledge/diagnostics?staleDays=90`, {
      headers: authHeaders,
    });
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as {
      healthy: boolean;
      invalidSkills: Array<{ scope: string; errorCode: string }>;
      shadowedSkills: Array<{ name: string; winnerScope: string; shadowedScope: string }>;
      staleInvariants: Array<{ scope: string; id: string; ageDays: number }>;
      totalSkills: number;
      totalInvariants: number;
    };
    expect(diagJson.healthy).toBe(false);
    expect(diagJson.invalidSkills).toHaveLength(1);
    expect(diagJson.invalidSkills[0]).toMatchObject({
      scope: "bot:qa-bot",
      errorCode: "INVALID_SKILL_NAME",
    });
    expect(diagJson.shadowedSkills).toEqual([
      { name: "dup-skill", winnerScope: "bot:qa-bot", shadowedScope: "global" },
    ]);
    expect(diagJson.staleInvariants.some((s) => s.scope === "global" && s.id === "inv-stale-1")).toBe(
      true,
    );

    // 5. POST /api/v1/knowledge/invariants/verify updates verified_at and clears staleness
    const verifyRes = await fetch(`${baseUrl}/api/v1/knowledge/invariants/verify`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ scope: "global", invariantId: "inv-stale-1" }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      ok: boolean;
      verifiedAt: string;
      changed: boolean;
      commitOid: string;
    };
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.changed).toBe(true);
    expect(verifyJson.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(hub.knowledge.diagnose({ staleInvariantDays: 90 }).staleInvariants).toHaveLength(0);

    const missingInvRes = await fetch(`${baseUrl}/api/v1/knowledge/invariants/verify`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ scope: "global", invariantId: "does-not-exist" }),
    });
    expect(missingInvRes.status).toBe(404);
  });
});
