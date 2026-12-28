import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FederationOverviewResponseSchema,
  WorkstreamBlueprintSchema,
} from "@nous/protocol";
import { HubServer } from "./hub-server.js";

describe("@nous/hub Workstream Blueprints & Cross-Hub Federation Observability", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startHubWithFederationPeer() {
    const dir = makeTempDir("nous-bp-fed-hub");
    const token = "bp-fed-admin-token-987654";
    const peerSecretToken = "nous_supersecretpeer1234567890abcdef";
    const dlpSecretPattern = "CONFIDENTIAL_CODENAME_XYZ";

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
      federationPeers: [
        {
          id: "oss-hub",
          label: "OSS Maintainer Hub",
          targetProfile: "oss",
          hubUrl: "http://127.0.0.1:9787",
          tokenEnv: "OSS_HUB_PEER_TOKEN",
          allowedBots: ["maintainer", "qa-bot"],
          allowedCallerBots: ["coordinator"],
          dlp: {
            enabled: true,
            blockPatterns: [dlpSecretPattern],
          },
          resolvedToken: peerSecretToken,
        },
      ],
    });

    const started = await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-bp-1",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-bp-1",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });

    const bot = hub.orchestrator.createBot({
      name: "Coordinator",
      defaultNodeId: "node-bp-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      permissionPolicy: "L1",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });

    return {
      hub,
      baseUrl: started.baseUrl,
      token,
      bot,
      peerSecretToken,
      dlpSecretPattern,
    };
  }

  it("GET /api/v1/workstreams/blueprints returns 4 valid built-in blueprints", async () => {
    const { baseUrl, token } = await startHubWithFederationPeer();
    const res = await fetch(`${baseUrl}/api/v1/workstreams/blueprints`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { blueprints: unknown[] };
    expect(body.blueprints).toHaveLength(4);

    const parsed = body.blueprints.map((bp) => WorkstreamBlueprintSchema.parse(bp));
    const byId = new Map(parsed.map((bp) => [bp.id, bp]));
    expect(byId.get("feature-delivery")?.starterDocs.map((d) => d.slug)).toEqual([
      "prd.md",
      "design.md",
      "verification.md",
    ]);
    expect(byId.get("bug-investigation")?.starterDocs.map((d) => d.slug)).toEqual([
      "triage.md",
      "root-cause.md",
      "regression-plan.md",
    ]);
    expect(byId.get("rfc-architecture")?.starterDocs.map((d) => d.slug)).toEqual([
      "rfc.md",
      "alternatives.md",
      "rollout-plan.md",
    ]);
    expect(byId.get("release-train")?.starterDocs.map((d) => d.slug)).toEqual([
      "release-checklist.md",
      "changelog-draft.md",
      "rollback-plan.md",
    ]);
  });

  it("POST /api/v1/workstreams with blueprintId atomically seeds starter docs & defaults, preserves custom briefMd, and returns 400 on unknown blueprintId", async () => {
    const { baseUrl, token } = await startHubWithFederationPeer();

    // 1. Unknown blueprintId returns 400 and does NOT create any workstream
    const badRes = await fetch(`${baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Should Not Be Created",
        blueprintId: "nonexistent-blueprint",
      }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { error: string };
    expect(badBody.error).toBe("WORKSTREAM_BLUEPRINT_NOT_FOUND");

    const listAfterBad = await fetch(`${baseUrl}/api/v1/workstreams`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const listAfterBadJson = (await listAfterBad.json()) as { workstreams: unknown[] };
    expect(listAfterBadJson.workstreams).toHaveLength(0);

    // 2. Valid blueprintId: "feature-delivery" without briefMd seeds default brief, phase, tags & 3 starter docs
    const createRes = await fetch(`${baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Unified Blueprint Delivery",
        blueprintId: "feature-delivery",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      workstream: { id: string; title: string; phase: string; briefMd: string; tags: string[] };
      seededDocs: string[];
      blueprintId: string;
    };
    expect(created.blueprintId).toBe("feature-delivery");
    expect(created.seededDocs).toEqual(["prd.md", "design.md", "verification.md"]);
    expect(created.workstream.phase).toBe("planning");
    expect(created.workstream.briefMd).toContain("目标与背景");
    expect(created.workstream.tags).toEqual(["feature", "delivery"]);

    // Verify docs exist via detail & doc read endpoints (including dot-slug routing!)
    const detailRes = await fetch(`${baseUrl}/api/v1/workstreams/${encodeURIComponent(created.workstream.id)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { docs: Array<{ slug: string; title: string }> };
    expect(detail.docs.map((d) => d.slug).sort()).toEqual([
      "design.md",
      "prd.md",
      "verification.md",
    ]);

    const prdRes = await fetch(
      `${baseUrl}/api/v1/workstreams/${encodeURIComponent(created.workstream.id)}/docs/prd.md`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(prdRes.status).toBe(200);
    const prdJson = (await prdRes.json()) as { doc: { slug: string; contentMd: string } };
    expect(prdJson.doc.slug).toBe("prd.md");
    expect(prdJson.doc.contentMd).toContain("PRD 需求规格");

    // 3. Valid blueprintId with custom briefMd preserves caller's briefMd while seeding starter docs
    const customBrief = "## Custom Bug Scope\nRepro steps verified on Linux.";
    const bugRes = await fetch(`${baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Race Condition Investigation",
        blueprintId: "bug-investigation",
        briefMd: customBrief,
      }),
    });
    expect(bugRes.status).toBe(201);
    const bugBody = (await bugRes.json()) as {
      workstream: { id: string; briefMd: string };
      seededDocs: string[];
    };
    expect(bugBody.workstream.briefMd).toBe(customBrief);
    expect(bugBody.seededDocs).toEqual(["triage.md", "root-cause.md", "regression-plan.md"]);
  });

  it("GET /api/v1/federation/delegations & /overview return accurate sanitized counts/records with zero secrets leaked", async () => {
    const { hub, baseUrl, token, bot, peerSecretToken, dlpSecretPattern } =
      await startHubWithFederationPeer();
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Federation Root Session" });

    const dRunning = hub.orchestrator.createExternalDelegation({
      parentSessionId: sess.id,
      targetHubLabel: "OSS Maintainer Hub",
      targetProfile: "oss",
      targetBotName: "maintainer",
      remoteSessionId: "remote_sess_running",
      remoteHubUrl: "http://127.0.0.1:9787",
      title: "Implement blueprint picker",
      branchName: "feat/blueprints",
      status: "running",
      stepCount: 7,
      summary: "Building protocol and hub routes",
      wakePolicy: "immediate",
      wakeParentOnComplete: true,
      now: 1_700_000_001_000,
    });
    const dPending = hub.orchestrator.createExternalDelegation({
      parentSessionId: sess.id,
      targetHubLabel: "OSS Maintainer Hub",
      targetProfile: "oss",
      targetBotName: "qa-bot",
      remoteSessionId: "remote_sess_pending",
      title: "Run blackbox E2E verification",
      status: "pending",
      stepCount: 0,
      wakePolicy: "immediate",
      wakeParentOnComplete: true,
      now: 1_700_000_002_000,
    });
    const dCompleted = hub.orchestrator.createExternalDelegation({
      parentSessionId: sess.id,
      targetHubLabel: "OSS Maintainer Hub",
      targetProfile: "oss",
      targetBotName: "maintainer",
      remoteSessionId: "remote_sess_completed",
      title: "Ship federation dashboard PR",
      branchName: "feat/federation-dashboard",
      status: "completed",
      stepCount: 14,
      summary: "PR opened and verified",
      prUrl: "https://github.com/dawnforge2026/nous/pull/99",
      wakePolicy: "wait_all",
      wakeParentOnComplete: true,
      now: 1_700_000_003_000,
    });
    const dFailed = hub.orchestrator.createExternalDelegation({
      parentSessionId: sess.id,
      targetHubLabel: "OSS Maintainer Hub",
      targetProfile: "oss",
      targetBotName: "maintainer",
      remoteSessionId: "remote_sess_failed",
      title: "Flaky migration check",
      status: "failed",
      stepCount: 3,
      summary: "Timed out waiting for node",
      wakePolicy: "immediate",
      wakeParentOnComplete: true,
      now: 1_700_000_004_000,
    });

    // Confirm callback_token_hash genuinely exists in SQLite
    const rawRow = hub.coreDb.db
      .prepare("SELECT callback_token_hash FROM external_delegations WHERE id = ?")
      .get(dRunning.record.id) as { callback_token_hash: string };
    expect(rawRow.callback_token_hash).toMatch(/^[a-f0-9]{64}$/);

    // 1. GET /api/v1/federation/overview
    const overviewRes = await fetch(`${baseUrl}/api/v1/federation/overview`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(overviewRes.status).toBe(200);
    const overviewRawText = await overviewRes.text();

    // Strict zero-secret assertions across entire raw JSON payload
    expect(overviewRawText).not.toContain(peerSecretToken);
    expect(overviewRawText).not.toContain(dlpSecretPattern);
    expect(overviewRawText).not.toContain(dRunning.callbackToken);
    expect(overviewRawText).not.toContain(dCompleted.callbackToken);
    expect(overviewRawText).not.toContain(rawRow.callback_token_hash);
    expect(overviewRawText).not.toContain("callbackToken");
    expect(overviewRawText).not.toContain("callback_token_hash");
    expect(overviewRawText).not.toContain("tokenEnv");
    expect(overviewRawText).not.toContain("tokenFile");
    expect(overviewRawText).not.toContain("blockPatterns");

    const overview = FederationOverviewResponseSchema.parse(JSON.parse(overviewRawText));
    expect(overview.peers).toHaveLength(1);
    expect(overview.peers[0]).toMatchObject({
      id: "oss-hub",
      label: "OSS Maintainer Hub",
      targetProfile: "oss",
      dlpEnabled: true,
      allowedBots: ["maintainer", "qa-bot"],
      allowedCallerBots: ["coordinator"],
    });
    expect(overview.summary).toEqual({
      activeCount: 2,
      completedCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      totalCount: 4,
    });
    expect(overview.delegations).toHaveLength(4);
    // Newest updated first
    expect(overview.delegations[0]?.id).toBe(dFailed.record.id);
    expect(overview.delegations[1]?.id).toBe(dCompleted.record.id);
    expect(overview.delegations[1]?.prUrl).toBe("https://github.com/dawnforge2026/nous/pull/99");

    // 2. GET /api/v1/federation/delegations with status & limit filters
    const activeRes = await fetch(`${baseUrl}/api/v1/federation/delegations?status=active&limit=10`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(activeRes.status).toBe(200);
    const activeJson = (await activeRes.json()) as {
      delegations: Array<{ id: string; status: string }>;
      summary: { activeCount: number; totalCount: number };
    };
    expect(activeJson.delegations.map((d) => d.id)).toEqual([
      dPending.record.id,
      dRunning.record.id,
    ]);
    expect(activeJson.summary.activeCount).toBe(2);
    expect(activeJson.summary.totalCount).toBe(4);

    const completedRes = await fetch(`${baseUrl}/api/v1/federation/delegations?status=completed`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(completedRes.status).toBe(200);
    const completedText = await completedRes.text();
    expect(completedText).not.toContain("callback_token_hash");
    expect(completedText).not.toContain("extcb_");
    const completedJson = JSON.parse(completedText) as {
      delegations: Array<{ id: string; prUrl: string | null }>;
    };
    expect(completedJson.delegations).toHaveLength(1);
    expect(completedJson.delegations[0]?.id).toBe(dCompleted.record.id);

    const limitedRes = await fetch(`${baseUrl}/api/v1/federation/delegations?limit=2`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(limitedRes.status).toBe(200);
    const limitedJson = (await limitedRes.json()) as {
      delegations: unknown[];
      summary: { totalCount: number };
    };
    expect(limitedJson.delegations).toHaveLength(2);
    expect(limitedJson.summary.totalCount).toBe(4);

    // 3. Invalid status or limit returns 400
    const badStatusRes = await fetch(`${baseUrl}/api/v1/federation/delegations?status=bogus`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(badStatusRes.status).toBe(400);

    const badLimitRes = await fetch(`${baseUrl}/api/v1/federation/delegations?limit=999`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(badLimitRes.status).toBe(400);
  });
});
