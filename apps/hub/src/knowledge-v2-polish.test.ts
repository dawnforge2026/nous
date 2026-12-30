import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore cleanup race
    }
  });
  return dir;
}

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data?: unknown }> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `call-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const json = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  if (json.error) {
    return { isError: true, text: json.error.message ?? "RPC error" };
  }
  const text = json.result?.content?.[0]?.text ?? "";
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { isError: Boolean(json.result?.isError), text, data };
}

function seedNode(hub: HubServer, rootDir: string) {
  hub.orchestrator.upsertNode({
    id: "node-polish",
    name: "Polish Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-polish",
    status: "online",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: [rootDir],
  });
}

describe("Knowledge & Memory OS v2 — Post-Launch Polish (4-in-1 Hub Integration)", () => {
  it("Fix 1: Sleep Reflection auto-normalizes informal invariant markdown and passes Gate 1 while still hard-rejecting secrets, /home/<user>, /tmp/, and sess_* IDs", async () => {
    const dir = createTempDir("nous-polish-fix1-");
    const fakeSecret = ["ghp", "abcdef1234567890abcdef1234567890abcd"].join("_");
    let mode: "informal_valid" | "secret" | "home_path" | "tmp_path" | "sess_id" = "informal_valid";

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
      knowledgeReflection: {
        enabled: true,
        minClusterSessions: 2,
        maxDraftsPerRun: 2,
      },
      knowledgeReflectionSynthesizer: async () => {
        if (mode === "secret") {
          return {
            kind: "invariant",
            draftMode: "new",
            title: "Use API token",
            contentMd: `- auth-rule: always send ${fakeSecret} in Authorization header`,
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        if (mode === "home_path") {
          return {
            kind: "invariant",
            draftMode: "new",
            title: "Use local script",
            contentMd: "- local-rule: run /home/alice/bin/check.sh before commit",
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        if (mode === "tmp_path") {
          return {
            kind: "invariant",
            draftMode: "new",
            title: "Write temp log",
            contentMd: "- log-rule: dump trace to /tmp/debug.log first",
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        if (mode === "sess_id") {
          return {
            kind: "invariant",
            draftMode: "new",
            title: "Replay session",
            contentMd: "- replay-rule: always inspect sess_deadbeef99 before retrying",
            criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
          };
        }
        return {
          kind: "invariant",
          draftMode: "new",
          title: "Prefer HTTP API",
          contentMd: "- my-topic: always use HTTP API",
          criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 },
        };
      },
    });
    cleanups.push(() => hub.stop());
    await hub.start();
    seedNode(hub, dir);

    const bot = hub.orchestrator.createBot({
      name: "ReflectBot",
      slug: "reflect-bot",
      defaultNodeId: "node-polish",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    // Seed repeated user corrections across 2 distinct sessions via real submitTurn
    const s1 = hub.orchestrator.createSession({ botId: bot.id });
    const s2 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "corr_1",
      sessionId: s1.id,
      cwd: dir,
      userPrompt: "Remember: always use the HTTP API instead of scraping HTML pages",
    });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "corr_2",
      sessionId: s2.id,
      cwd: dir,
      userPrompt: "Remember to always use the HTTP API instead of scraping HTML pages",
    });

    const reflectionService = hub.getSleepReflectionService();
    const fixedNow = new Date(Date.now() + 1000);
    const expectedDate = fixedNow.toISOString().slice(0, 10);

    // 1. Unsafe informal invariants MUST STILL be hard-rejected by Gate 1
    for (const unsafeMode of ["secret", "home_path", "tmp_path", "sess_id"] as const) {
      mode = unsafeMode;
      const res = await reflectionService.runReflection({ dryRun: false, now: fixedNow });
      expect(res.createdDrafts, unsafeMode).toHaveLength(0);
      expect(res.rejectedCandidates, unsafeMode).toHaveLength(1);
    }

    // 2. Clean informal invariant `- my-topic: always use HTTP API` is auto-normalized & passes Gate 1
    mode = "informal_valid";
    const okRes = await reflectionService.runReflection({ dryRun: false, now: fixedNow });
    expect(okRes.rejectedCandidates).toHaveLength(0);
    expect(okRes.createdDrafts).toHaveLength(1);
    expect(okRes.createdDrafts[0]!.kind).toBe("invariant");
    expect(okRes.createdDrafts[0]!.contentMd).toBe(
      `- [inv-prefer-http-api] (verified_at: ${expectedDate}) my-topic: always use HTTP API\n`,
    );
    expect(okRes.createdDrafts[0]!.qualityReport?.passed).toBe(true);
  });

  it("Fix 2: nous_knowledge_load_skill returns { found: false, didYouMean } (enabled-only) for typos on allowlist-restricted bots while preserving FORBIDDEN_SKILL for existing disallowed skills", async () => {
    const dir = createTempDir("nous-polish-fix2-");
    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();

    const writeSkill = async (name: string, description: string, body: string) => {
      await hub.knowledge.writeKnowledgeFile(
        `global/skills/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`,
        { confirmGlobal: true },
      );
    };
    await writeSkill("my-skill", "Primary allowed automation skill", "# My Skill\nAllowed body.");
    await writeSkill("my-skill-admin", "Disallowed admin skill", "# Admin Skill\nRestricted body.");
    await writeSkill("secret-vault", "Disallowed vault skill", "# Vault\nRestricted vault.");

    const info = await hub.start();
    seedNode(hub, dir);

    const restrictedBot = hub.orchestrator.createBot({
      name: "RestrictedBot",
      slug: "restricted-bot",
      defaultNodeId: "node-polish",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      homeDir: dir,
      permissionPolicy: "L1",
      enabledSkills: ["my-skill"],
    });
    const sess = hub.orchestrator.createSession({ botId: restrictedBot.id });

    // 1. Typo for allowed skill returns { found: false, didYouMean: ["my-skill"] } — NOT FORBIDDEN_SKILL, and NEVER leaks `my-skill-admin`!
    const typoRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_load_skill", {
      name: "my-skilz",
    });
    expect(typoRes.isError).toBe(false);
    const typoData = typoRes.data as { found: boolean; name: string; didYouMean: string[] };
    expect(typoData.found).toBe(false);
    expect(typoData.name).toBe("my-skilz");
    expect(typoData.didYouMean).toEqual(["my-skill"]);
    expect(typoData.didYouMean).not.toContain("my-skill-admin");

    // 2. Typo near a disallowed skill returns { found: false, didYouMean: [] } without leaking disallowed skill name!
    const nearDisallowedTypo = await callMcpTool(
      info.baseUrl,
      hub,
      sess.id,
      "nous_knowledge_load_skill",
      { name: "secret-vaulz" },
    );
    expect(nearDisallowedTypo.isError).toBe(false);
    const nearData = nearDisallowedTypo.data as { found: boolean; didYouMean: string[] };
    expect(nearData.found).toBe(false);
    expect(nearData.didYouMean).not.toContain("secret-vault");

    // 3. Exact existing disallowed skill STILL throws FORBIDDEN_SKILL!
    const forbiddenRes = await callMcpTool(
      info.baseUrl,
      hub,
      sess.id,
      "nous_knowledge_load_skill",
      { name: "secret-vault" },
    );
    expect(forbiddenRes.isError).toBe(true);
    expect(forbiddenRes.text).toContain("FORBIDDEN_SKILL");
  });

  it("Fix 3: nous_knowledge_search with '12345 OR 67890 OR Reminder' does not match unrelated docs solely on 'or'", async () => {
    const dir = createTempDir("nous-polish-fix3-");
    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();

    await hub.knowledge.writeKnowledgeFile(
      "global/skills/english-ops/SKILL.md",
      [
        "---",
        "name: english-ops",
        "description: Deploy containers to staging or production or canary clusters.",
        "---",
        "# English Ops",
        "Choose blue or green rollout strategy.",
      ].join("\n"),
      { confirmGlobal: true },
    );
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "unrelated-or-card",
      summary: "Use HTTP or HTTPS endpoints for local or remote runners",
      content: "Switch between HTTP or HTTPS depending on staging or prod.",
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "reminder-card",
      summary: "Reminder digest runs at 09:00 UTC",
      content: "Reminder notifications summarize open tasks.",
    });

    const info = await hub.start();
    seedNode(hub, dir);
    const bot = hub.orchestrator.createBot({
      name: "SearchBot",
      slug: "search-bot",
      defaultNodeId: "node-polish",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      homeDir: dir,
      permissionPolicy: "L1",
      enabledSkills: ["english-ops"],
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    hub.getKnowledgeIndexService().syncNow();

    // 1. Query with OR + matching Reminder returns ONLY reminder-card, never unrelated 'or' docs
    const res1 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_search", {
      query: "12345 OR 67890 OR Reminder",
      limit: 10,
    });
    expect(res1.isError).toBe(false);
    const data1 = res1.data as {
      knowledgeHits: Array<{ name: string }>;
      skills: Array<{ name: string }>;
    };
    expect(data1.knowledgeHits.map((h) => h.name)).toEqual(["env/reminder-card"]);
    expect(data1.skills).toEqual([]);

    // 2. Query with OR where no IDs exist returns zero knowledgeHits and zero skills
    const res2 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_search", {
      query: "12345 OR 67890",
      limit: 10,
    });
    expect(res2.isError).toBe(false);
    const data2 = res2.data as {
      knowledgeHits: Array<{ name: string }>;
      skills: Array<{ name: string }>;
    };
    expect(data2.knowledgeHits).toEqual([]);
    expect(data2.skills).toEqual([]);
  });

  it("Fix 4: 1,500-ref mega-skill with subskills/pkg-a/references/glossary.md is suppressed on unrelated prompts and routed on name, trigger, or specific sub-skill slug pkg-a", async () => {
    const dir = createTempDir("nous-polish-fix4-");
    const externalDir = join(dir, "external-skills");
    const megaDir = join(externalDir, "enterprise-mega-toolkit");
    const pkgARefsDir = join(megaDir, "references", "subskills", "pkg-a", "references");
    const bulkRefsDir = join(megaDir, "references", "subskills", "other-module", "references");
    mkdirSync(pkgARefsDir, { recursive: true });
    mkdirSync(bulkRefsDir, { recursive: true });

    writeFileSync(
      join(megaDir, "SKILL.md"),
      [
        "---",
        "name: enterprise-mega-toolkit",
        "description: Monolithic platform CLI aggregating specialized billing and telemetry tools.",
        "triggers:",
        "  keywords:",
        "    - quota-ledger-audit",
        "---",
        "# Enterprise Mega Toolkit",
        "Load subskill references on demand.",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(pkgARefsDir, "glossary.md"),
      [
        "# Glossary & Common Workflow Terms",
        "通用词汇表：接口文档、配置管理、查询结果、工作流阶段、测试用例、项目模块、设计规范。",
        "Common English words: workflow, glossary, profile, config, browser, design, code, phases, summary, report.",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(bulkRefsDir, "common-phases.md"),
      "# Common Workflow Phases\nBrowser design to code workflow phases and summary checklist.\n",
      "utf-8",
    );
    for (let i = 0; i < 1500; i += 1) {
      writeFileSync(
        join(bulkRefsDir, `spec-${String(i).padStart(4, "0")}.md`),
        `# Spec ${i}\nGeneric workflow notes.\n`,
        "utf-8",
      );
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
    seedNode(hub, dir);

    const bot = hub.orchestrator.createBot({
      name: "RoutingBot",
      slug: "routing-bot",
      defaultNodeId: "node-polish",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 1. Unrelated prompts overlapping with glossary.md / common-phases.md generic words MUST NOT route the mega-skill
    const unrelatedPrompts = [
      "帮我整理一下通用词汇表和接口文档的配置管理工作流",
      "Please explain the common glossary workflow phases for browser design to code",
      "Summarize the profile config report and test module notes",
    ];
    for (const prompt of unrelatedPrompts) {
      const recall = hub.compilePerTurnRecallContext(sess, {
        userPrompt: prompt,
        recordHits: false,
      });
      expect(recall.recommendedSkills.map((s) => s.name), prompt).not.toContain(
        "enterprise-mega-toolkit",
      );
    }

    // 2. Prompt mentioning the mega-skill's own name IS routed
    const byName = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "Please inspect our setup using enterprise-mega-toolkit",
      recordHits: false,
    });
    expect(byName.recommendedSkills.map((s) => s.name)).toContain("enterprise-mega-toolkit");

    // 3. Prompt mentioning its explicit trigger keyword IS routed
    const byTrigger = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "Run quota-ledger-audit for Q4 billing",
      recordHits: false,
    });
    expect(byTrigger.recommendedSkills.map((s) => s.name)).toContain("enterprise-mega-toolkit");

    // 4. Prompt mentioning specific sub-skill slug `pkg-a` (English or Chinese) IS routed
    const bySlugEn = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "How do I configure pkg-a for local runs?",
      recordHits: false,
    });
    expect(bySlugEn.recommendedSkills.map((s) => s.name)).toContain("enterprise-mega-toolkit");
    expect(
      bySlugEn.recommendedSkills.find((s) => s.name === "enterprise-mega-toolkit")?.matchedReference,
    ).toContain("subskills/pkg-a/");

    const bySlugZh = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "帮我查一下pkg-a的参数",
      recordHits: false,
    });
    expect(bySlugZh.recommendedSkills.map((s) => s.name)).toContain("enterprise-mega-toolkit");
  });
});
