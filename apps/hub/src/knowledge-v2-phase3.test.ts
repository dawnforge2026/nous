import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrationV43, CoreDatabase, SCHEMA_VERSION } from "@nous/core-engine";
import { HubServer } from "./hub-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race
    }
  });
  return dir;
}

function makeSkillMd(params: {
  name: string;
  description: string;
  keywords?: string[];
  commands?: string[];
  errorPatterns?: string[];
  body: string;
}): string {
  const lines = ["---", `name: ${params.name}`, `description: ${JSON.stringify(params.description)}`];
  if (params.keywords?.length || params.commands?.length || params.errorPatterns?.length) {
    lines.push("triggers:");
    if (params.keywords?.length) {
      lines.push("  keywords:");
      for (const kw of params.keywords) lines.push(`    - ${JSON.stringify(kw)}`);
    }
    if (params.commands?.length) {
      lines.push("  commands:");
      for (const cmd of params.commands) lines.push(`    - ${JSON.stringify(cmd)}`);
    }
    if (params.errorPatterns?.length) {
      lines.push("  errorPatterns:");
      for (const ep of params.errorPatterns) lines.push(`    - ${JSON.stringify(ep)}`);
    }
  }
  lines.push("---", "", params.body, "");
  return lines.join("\n");
}

function seedBotAndNode(hub: HubServer) {
  hub.orchestrator.upsertNode({
    id: "node-p3",
    name: "Phase3 Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-p3",
    status: "online",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: [tmpdir()],
  });
  const bot = hub.orchestrator.createBot({
    name: "Phase3Bot",
    slug: "phase3-bot",
    defaultNodeId: "node-p3",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5",
    homeDir: tmpdir(),
    permissionPolicy: "L1",
  });
  return bot;
}

describe("Knowledge & Memory OS v2 — Phase 3 Hub Integration", () => {
  it("AC1: upgrades legacy v42 SQLite DB to v43 idempotently preserving skill_drafts and adding reflection/attribution tables", () => {
    const dir = createTempDir("nous-v43-mig-");
    const dbPath = join(dir, "legacy-v42.sqlite");

    // 1. Bootstrap a simulated v42 DB whose skill_drafts lacks sleep_reflection & quality columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '42');
      CREATE TABLE skill_drafts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
        source_session TEXT NOT NULL,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
        source_kind TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote')),
        anomaly_id TEXT,
        created_at INTEGER NOT NULL,
        reviewed_at INTEGER
      );
      INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, source_kind, created_at)
      VALUES ('draft_legacy_1', 'invariant', 'sess_old', 'Legacy rule', '- [inv-old] (verified_at: 2026-12-01) Keep tests green.', 'proposed', 'manual', 1700000000000);
    `);

    const firstMig = applyMigrationV43(raw);
    expect(firstMig.rebuiltSkillDrafts).toBe(true);
    const secondMig = applyMigrationV43(raw);
    expect(secondMig.rebuiltSkillDrafts).toBe(false);
    raw.close();

    // 2. Reopen via full CoreDatabase bootstrap -> SCHEMA_VERSION = 43 and preserved legacy row
    const coreDb = new CoreDatabase(dbPath);
    cleanups.push(() => coreDb.close());
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(43);

    const verRow = coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(Number(verRow.value)).toBe(SCHEMA_VERSION);

    const preserved = coreDb.db
      .prepare("SELECT id, title, draft_mode, target_skill_name, quality_report_json FROM skill_drafts WHERE id = 'draft_legacy_1'")
      .get() as Record<string, unknown>;
    expect(preserved.id).toBe("draft_legacy_1");
    expect(preserved.draft_mode).toBe("new");

    // Insert sleep_reflection draft with quality metadata
    coreDb.db
      .prepare(
        `INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, source_kind, draft_mode, target_skill_name, quality_report_json, created_at)
         VALUES ('draft_refl_1', 'skill', 'sess_r1', 'Reflected', '---\nname: x\ndescription: y\n---\nbody', 'proposed', 'sleep_reflection', 'patch', 'demo-skill', '{"passed":true}', 1700000001000)`,
      )
      .run();

    const tables = coreDb.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('knowledge_reflection_runs', 'knowledge_attribution_events')",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual([
      "knowledge_attribution_events",
      "knowledge_reflection_runs",
    ]);
  });

  it("AC2: Mega-Skill False-Positive Guard blocks generic ref token hijacking while preserving specific sub-command routing", async () => {
    const dir = createTempDir("nous-mega-guard-");
    const externalDir = join(dir, "external-skills");
    const megaDir = join(externalDir, "mega-suite");
    const megaRefsDir = join(megaDir, "references", "sub");
    mkdirSync(megaRefsDir, { recursive: true });
    writeFileSync(
      join(megaDir, "SKILL.md"),
      makeSkillMd({
        name: "mega-suite",
        description: "Enterprise telemetry toolkit with specialized invoice and quorum subcommands.",
        keywords: ["mega-suite", "invoice-ledger-audit"],
        body: "## Usage\nLoad specific references on demand.",
      }),
      "utf-8",
    );
    // Create 65 reference files (> 50 mega-skill threshold) including generic `profile-defaults.md`
    writeFileSync(
      join(megaRefsDir, "profile-defaults.md"),
      "# Profile Defaults\nGeneric profile default settings.",
      "utf-8",
    );
    writeFileSync(
      join(megaRefsDir, "billing-invoice-reconcile.md"),
      "# Billing Invoice Reconcile\nReconcile ledger invoice mismatches.",
      "utf-8",
    );
    for (let i = 0; i < 65; i += 1) {
      writeFileSync(join(megaRefsDir, `cmd-item-${i}.md`), `# Cmd ${i}\nDetails.`, "utf-8");
    }

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      externalSkillDirs: [externalDir],
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.start();

    const bot = seedBotAndNode(hub);
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 1. Generic unrelated prompt mentioning "profile", "hub", "update", "defaults" MUST NOT recommend mega-suite!
    const genericRecall = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "Please update the hub profile defaults configuration",
      recordHits: false,
    });
    expect(genericRecall.recommendedSkills.map((s) => s.name)).not.toContain("mega-suite");

    // 2. Specific multi-token reference query ("billing invoice reconcile") OR explicit trigger MUST recommend mega-suite!
    const specificRefRecall = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "Run billing invoice reconcile check for Q4",
      recordHits: false,
    });
    expect(specificRefRecall.recommendedSkills.map((s) => s.name)).toContain("mega-suite");

    const triggerRecall = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "Need to execute invoice-ledger-audit right now",
      recordHits: false,
    });
    expect(triggerRecall.recommendedSkills.map((s) => s.name)).toContain("mega-suite");
  });

  it("AC3 & AC4: Sleep Reflection E2E (dry-run, live draft proposal, 6-gate rejection, opt-in safe patch auto-apply, in-place patch approval)", async () => {
    const dir = createTempDir("nous-p3-refl-");
    const knowledgeDir = join(dir, "knowledge");
    const existingSkillMd = makeSkillMd({
      name: "k8s-rollout",
      description: "Execute phased Kubernetes canary rollouts safely.",
      keywords: ["k8s rollout", "canary"],
      commands: ["kubectl rollout"],
      body: "## Steps\n1. Apply canary manifest to `<namespace>`.\n2. Run `kubectl rollout status deployment/<name>`.",
    });

    const baseSafePatchMd = makeSkillMd({
      name: "k8s-rollout",
      description: "Execute phased Kubernetes canary rollouts safely.",
      keywords: ["k8s rollout", "canary", "ImagePullBackOff"],
      commands: ["kubectl rollout"],
      errorPatterns: ["ImagePullBackOff"],
      body: "## Steps\n1. Apply canary manifest to `<namespace>`.\n2. Run `kubectl rollout status deployment/<name>`.\n\n## Pitfalls\n- Check `<namespace>` pullSecret whenever pods enter `ImagePullBackOff`.",
    });

    let candidateMode: "clean_new" | "garbage" | "safe_patch" | "unsafe_patch" = "clean_new";

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir,
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
      knowledgeReflection: {
        enabled: true,
        minClusterSessions: 2,
        maxDraftsPerRun: 3,
        autoApplySafeSkillPatches: true,
      },
      knowledgeReflectionSynthesizer: async ({ cluster }) => {
        if (candidateMode === "garbage") {
          return {
            kind: "skill",
            draftMode: "new",
            title: "recover-scratch-python3-bad",
            contentMd: makeSkillMd({
              name: "recover-scratch-python3-bad",
              description: "Run python script in /home/alice/tmp/check.py for sess_deadbeef.",
              body: "## Steps\n1. Execute `/tmp/script.py` in `/home/alice`.",
            }),
          };
        }
        if (candidateMode === "safe_patch") {
          return {
            kind: "skill",
            draftMode: "patch",
            targetSkillName: "k8s-rollout",
            title: "Add ImagePullBackOff pitfall to k8s-rollout",
            contentMd: baseSafePatchMd,
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        if (candidateMode === "unsafe_patch") {
          return {
            kind: "skill",
            draftMode: "patch",
            targetSkillName: "k8s-rollout",
            title: "Rewrite k8s-rollout removing step 2",
            contentMd: makeSkillMd({
              name: "k8s-rollout",
              description: "Execute phased Kubernetes canary rollouts safely.",
              keywords: ["k8s rollout", "canary"],
              commands: ["kubectl rollout"],
              body: "## Steps\n1. Apply canary manifest to `<namespace>`.\n2. Completely replaced step.",
            }),
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        return {
          kind: "skill",
          draftMode: "new",
          title: `Crystallized ${cluster.title}`,
          contentMd: makeSkillMd({
            name: "buildx-multiarch-setup",
            description: "Set up QEMU binfmt and BuildKit caching for multi-arch container builds.",
            keywords: ["buildx", "multiarch", "binfmt"],
            commands: ["docker buildx build"],
            body: "## Steps\n1. Verify `docker buildx inspect <builder>`.\n2. Install QEMU binfmt.\n3. Run `docker buildx build --platform linux/amd64,linux/arm64 <path>`.",
          }),
          criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 4 },
        };
      },
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      Authorization: `Bearer ${hub.apiToken}`,
      "Content-Type": "application/json",
    };

    const bot = seedBotAndNode(hub);
    await hub.knowledge.writeKnowledgeFile("global/skills/k8s-rollout/SKILL.md", existingSkillMd, {
      confirmGlobal: true,
      commitMessage: "seed k8s-rollout skill",
    });

    // Seed 2 open skill_seeds across 2 distinct sessions
    const s1 = hub.orchestrator.createSession({ botId: bot.id });
    const s2 = hub.orchestrator.createSession({ botId: bot.id });
    const seed1 = hub.orchestrator.createSkillSeed({
      botId: bot.id,
      scope: "bot",
      domainTags: ["docker", "buildx"],
      title: "Buildx multiarch cache",
      problem: "docker buildx multiarch fails without binfmt",
      steps: ["inspect builder", "enable binfmt", "build multiarch"],
      verification: "build succeeds",
      sourceSession: s1.id,
    });
    const seed2 = hub.orchestrator.createSkillSeed({
      botId: bot.id,
      scope: "bot",
      domainTags: ["docker", "buildx"],
      title: "Multiarch docker buildx setup",
      problem: "buildx multiarch fails missing qemu binfmt",
      steps: ["check builder", "register binfmt", "run buildx"],
      verification: "manifest created",
      sourceSession: s2.id,
    });

    // 1. Dry-run via REST API does NOT persist drafts or mark seeds synthesized
    const dryRes = await fetch(`${info.baseUrl}/api/v1/knowledge/reflection/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: true, lookbackDays: 7 }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      dryRun: boolean;
      run: { clustersFound: number; draftsProposed: number };
      previewCandidates: Array<{ title: string }>;
    };
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.run.clustersFound).toBeGreaterThanOrEqual(1);
    expect(dryBody.run.draftsProposed).toBe(0);
    expect(dryBody.previewCandidates.length).toBe(1);
    expect(hub.orchestrator.getSkillSeed(seed1.id)?.status).toBe("open");

    // 2. Garbage candidate is rejected by Gate 1 and logged in draftsRejectedByGate
    candidateMode = "garbage";
    const garRes = await fetch(`${info.baseUrl}/api/v1/knowledge/reflection/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    const garBody = (await garRes.json()) as {
      run: { draftsProposed: number; draftsRejectedByGate: number };
      rejectedCandidates: Array<{ rejectionReasons: string[] }>;
    };
    expect(garBody.run.draftsProposed).toBe(0);
    expect(garBody.run.draftsRejectedByGate).toBe(1);
    expect(garBody.rejectedCandidates[0]!.rejectionReasons.join(" ")).toContain("hygiene_");

    // 3. Clean new skill passes 6-gate -> persisted to skill_drafts with sourceKind='sleep_reflection' & qualityReport, seeds -> synthesized
    candidateMode = "clean_new";
    const liveRes = await fetch(`${info.baseUrl}/api/v1/knowledge/reflection/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    const liveBody = (await liveRes.json()) as {
      run: { status: string; draftsProposed: number };
      createdDrafts: Array<{ id: string; sourceKind: string; qualityReport: { passed: boolean } }>;
    };
    expect(liveBody.run.status).toBe("succeeded");
    expect(liveBody.run.draftsProposed).toBe(1);
    expect(liveBody.createdDrafts[0]!.sourceKind).toBe("sleep_reflection");
    expect(liveBody.createdDrafts[0]!.qualityReport.passed).toBe(true);
    expect(hub.orchestrator.getSkillSeed(seed1.id)?.status).toBe("synthesized");
    expect(hub.orchestrator.getSkillSeed(seed2.id)?.status).toBe("synthesized");

    // 4. Safe additive skill patch with autoApplySafeSkillPatches=true commits directly to Knowledge Git!
    const s3 = hub.orchestrator.createSession({ botId: bot.id });
    const s4 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.createSkillSeed({
      botId: bot.id,
      scope: "global",
      domainTags: ["k8s", "canary"],
      title: "k8s rollout ImagePullBackOff check",
      problem: "k8s canary rollout hits ImagePullBackOff",
      steps: ["check pullSecret"],
      verification: "pods running",
      sourceSession: s3.id,
    });
    hub.orchestrator.createSkillSeed({
      botId: bot.id,
      scope: "global",
      domainTags: ["k8s", "canary"],
      title: "k8s canary ImagePullBackOff pitfall",
      problem: "k8s rollout fails on ImagePullBackOff",
      steps: ["verify pullSecret"],
      verification: "pods healthy",
      sourceSession: s4.id,
    });

    candidateMode = "safe_patch";
    const patchRes = await fetch(`${info.baseUrl}/api/v1/knowledge/reflection/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    const patchBody = (await patchRes.json()) as {
      run: { patchesAutoApplied: number; draftsProposed: number };
      autoAppliedPatches: Array<{ targetSkillName: string; commitOid: string; relativePath: string }>;
    };
    expect(patchBody.run.patchesAutoApplied).toBe(1);
    expect(patchBody.run.draftsProposed).toBe(0);
    expect(patchBody.autoAppliedPatches[0]!.targetSkillName).toBe("k8s-rollout");
    const updatedDisk = readFileSync(
      join(knowledgeDir, "global", "skills", "k8s-rollout", "SKILL.md"),
      "utf-8",
    );
    expect(updatedDisk).toContain("ImagePullBackOff");

    // 5. Unsafe patch (deletes existing lines) NEVER auto-applies even with autoApplySafeSkillPatches=true -> queues to Needs You,
    //    and manual approval updates k8s-rollout in-place without creating a duplicate!
    const s5 = hub.orchestrator.createSession({ botId: bot.id });
    const s6 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.createSkillSeed({
      botId: bot.id,
      scope: "global",
      domainTags: ["k8s", "rewrite"],
      title: "k8s rollout workflow rewrite",
      problem: "k8s canary rollout workflow revision",
      steps: ["rewrite step 2"],
      verification: "rollout succeeds",
      sourceSession: s5.id,
    });
    hub.orchestrator.createSkillSeed({
      botId: bot.id,
      scope: "global",
      domainTags: ["k8s", "rewrite"],
      title: "k8s canary workflow rewrite",
      problem: "k8s rollout step 2 update",
      steps: ["replace step 2"],
      verification: "rollout verified",
      sourceSession: s6.id,
    });

    candidateMode = "unsafe_patch";
    const unsafeRes = await fetch(`${info.baseUrl}/api/v1/knowledge/reflection/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    const unsafeBody = (await unsafeRes.json()) as {
      run: { patchesAutoApplied: number; draftsProposed: number };
      createdDrafts: Array<{ id: string; draftMode: string; targetSkillName: string }>;
    };
    expect(unsafeBody.run.patchesAutoApplied).toBe(0);
    expect(unsafeBody.run.draftsProposed).toBe(1);
    expect(unsafeBody.createdDrafts[0]!.draftMode).toBe("patch");
    expect(unsafeBody.createdDrafts[0]!.targetSkillName).toBe("k8s-rollout");

    // Approve patch draft -> updates global/skills/k8s-rollout/SKILL.md in-place (not bots/phase3-bot/skills/...)
    const approveRes = await fetch(
      `${info.baseUrl}/api/v1/drafts/${encodeURIComponent(unsafeBody.createdDrafts[0]!.id)}/review`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ approve: true, scope: "bot" }),
      },
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as { status: string; relativePath: string };
    expect(approveBody.status).toBe("applied");
    expect(approveBody.relativePath).toBe("global/skills/k8s-rollout/SKILL.md");

    // List reflection runs via GET /api/v1/knowledge/reflection/runs
    const runsRes = await fetch(`${info.baseUrl}/api/v1/knowledge/reflection/runs?limit=10`, {
      headers,
    });
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as { runs: Array<{ id: string }> };
    expect(runsBody.runs.length).toBeGreaterThanOrEqual(4);
  });

  it("AC4: Closed-loop Utility Attribution influences hybridSearch ranking AND diagnostics/health computes honest 0-100 score", async () => {
    const dir = createTempDir("nous-p3-attr-health-");
    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = { Authorization: `Bearer ${hub.apiToken}` };
    const bot = seedBotAndNode(hub);

    // Create two nearly identical memory cards so utility attribution clearly breaks ties
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "retry-policy-alpha",
      summary: "HTTP client backoff retry policy for transient gateway timeouts",
      content: "Use exponential backoff retry policy when gateway returns HTTP 504.",
    });
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "retry-policy-beta",
      summary: "HTTP client backoff retry policy for transient gateway timeouts",
      content: "Use exponential backoff retry policy when gateway returns HTTP 504.",
    });
    hub.getKnowledgeIndexService().syncNow();

    // Attribute positive helped + error_prevented to beta, and negative user_corrected to alpha
    for (let i = 1; i <= 5; i += 1) {
      hub.orchestrator.recordKnowledgeAttributionEvent({
        sessionId: "sess_attr_1",
        turnIndex: i,
        botId: bot.id,
        itemKind: "memory",
        itemKey: "global::pitfall:retry-policy-beta",
        injectionMode: "jit_recall",
        helped: true,
        errorPrevented: true,
      });
      hub.orchestrator.recordKnowledgeAttributionEvent({
        sessionId: "sess_attr_2",
        turnIndex: i,
        botId: bot.id,
        itemKind: "memory",
        itemKey: "global::pitfall:retry-policy-alpha",
        injectionMode: "jit_recall",
        helped: false,
        userCorrected: true,
      });
    }

    const hits = await hub.getKnowledgeIndexService().hybridSearch(
      "backoff retry policy gateway timeouts",
      undefined,
      { limit: 5 },
    );
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.name).toBe("pitfall/retry-policy-beta");
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);

    // Check honest health score degrades when bloated skill & rejected drafts accumulate
    await hub.knowledge.writeKnowledgeFile(
      "global/skills/bloated-skill/SKILL.md",
      makeSkillMd({
        name: "bloated-skill",
        description: "Oversized skill with no progressive disclosure references.",
        body: `## Guide\n${"- Verbose instructions without references directory.\n".repeat(160)}`,
      }),
      { confirmGlobal: true },
    );
    for (let i = 0; i < 4; i += 1) {
      const d = hub.orchestrator.createSkillDraft({
        kind: "invariant",
        sourceSession: "sess_rej",
        title: `Rejected draft ${i}`,
        contentMd: `- [inv-r-${i}] (verified_at: 2026-12-30) Rule ${i}`,
      });
      hub.orchestrator.updateSkillDraftStatus(d.id, "rejected");
    }

    const diagRes = await fetch(`${info.baseUrl}/api/v1/knowledge/diagnostics`, { headers });
    expect(diagRes.status).toBe(200);
    const diag = (await diagRes.json()) as {
      healthScore: number;
      healthGrade: string;
      healthKpis: { bloatedSkills: number; draftApprovalYield: number };
      healthWarnings: string[];
    };
    expect(diag.healthScore).toBeLessThan(85);
    expect(diag.healthKpis.bloatedSkills).toBe(1);
    expect(diag.healthKpis.draftApprovalYield).toBe(0);
    expect(diag.healthWarnings.length).toBeGreaterThanOrEqual(2);

    const healthRes = await fetch(`${info.baseUrl}/api/v1/knowledge/health`, { headers });
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as { score: number; grade: string };
    expect(healthBody.score).toBe(diag.healthScore);
    expect(healthBody.grade).toBe(diag.healthGrade);
  });
});
