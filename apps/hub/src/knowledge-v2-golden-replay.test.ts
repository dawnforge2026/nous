import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateDraftQualityGate } from "@nous/knowledge";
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

/**
 * 60-Case Offline Golden Replay Eval Harness (Knowledge & Memory OS v2 — Phase 3):
 * - 20 Search & Hybrid Retrieval cases (1,500-ref mega-skill vs concise cards, bilingual, OR, quorum, aliases, entity 1-hop)
 * - 15 JIT Recall & Skill Routing cases (including mega-skill false-positive suppression!)
 * - 15 Mid-Turn Reactive Pitfall Interceptor cases
 * - 10 Draft Quality-Gate & Shadow Replay cases
 */
describe("Knowledge & Memory OS v2 — 60-Case Offline Golden Replay Eval Suite", () => {
  it("passes all 60 deterministic golden cases meeting Phase 3 KPI targets", async () => {
    const dir = createTempDir("nous-golden-60-");
    const externalDir = join(dir, "external-skills");

    // 1. Seed a realistic 1,500-ref mega-skill to stress-test dilution & FP suppression
    const megaDir = join(externalDir, "mega-platform-cli");
    const megaSub = join(megaDir, "references", "sub");
    mkdirSync(megaSub, { recursive: true });
    writeFileSync(
      join(megaDir, "SKILL.md"),
      makeSkillMd({
        name: "mega-platform-cli",
        description: "Large enterprise CLI suite covering telemetry, invoice ledger, and quota auditing.",
        keywords: ["mega-platform-cli", "invoice-ledger-sync"],
        commands: ["mega-cli invoice-ledger"],
        body: "## Usage\nLoad specific reference files on demand.",
      }),
      "utf-8",
    );
    writeFileSync(join(megaSub, "profile-defaults.md"), "# Profile Defaults\nGeneric profile defaults.", "utf-8");
    writeFileSync(join(megaSub, "billing-invoice-reconcile.md"), "# Billing Invoice Reconcile\nReconcile invoice ledger entries.", "utf-8");
    for (let i = 0; i < 1500; i += 1) {
      writeFileSync(join(megaSub, `ref-${String(i).padStart(4, "0")}.md`), `# Ref ${i}\nSpec.`, "utf-8");
    }

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      externalSkillDirs: [externalDir],
      knowledgeSearch: {
        aliasGroups: [
          ["k8s", "kubernetes", "集群"],
          ["pg", "postgres", "postgresql"],
        ],
      },
      cronTickMs: 0,
      memoryGcTickMs: 0,
      knowledgeReflectionTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-eval",
      name: "Eval Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-eval",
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
      name: "EvalBot",
      slug: "eval-bot",
      defaultNodeId: "node-eval",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: tmpdir(),
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Seed managed skills
    const managedSkills = [
      {
        name: "release-train-ship",
        description: "Execute automated PR verification, CI wait, and squash merge release train.",
        keywords: ["release train", "squash merge", "发布列车"],
        commands: ["gh pr merge"],
        body: "## Steps\n1. Verify checks.\n2. Squash merge PR.",
      },
      {
        name: "sqlite-migration-audit",
        description: "Audit idempotent SQLite schema migrations, CHECK constraints, and foreign keys.",
        keywords: ["sqlite migration", "foreign_key_check", "数据库迁移"],
        commands: ["PRAGMA foreign_key_check"],
        body: "## Steps\n1. Disable foreign_keys outside tx.\n2. Rebuild table safely.",
      },
      {
        name: "playwright-e2e-triage",
        description: "Triage headless Playwright browser tests, canvas frames, and console errors.",
        keywords: ["playwright", "headless browser", "canvas ack"],
        commands: ["playwright test"],
        body: "## Steps\n1. Capture trace.\n2. Inspect console errors.",
      },
      {
        name: "worktree-pool-ops",
        description: "Acquire and recycle pre-warmed isolated Git worktrees safely.",
        keywords: ["worktree pool", "git worktree"],
        commands: ["git worktree add"],
        body: "## Steps\n1. Acquire slot.\n2. Keep main checkout clean.",
      },
    ];
    for (const sk of managedSkills) {
      await hub.knowledge.writeKnowledgeFile(
        `global/skills/${sk.name}/SKILL.md`,
        makeSkillMd(sk),
        { confirmGlobal: true },
      );
    }

    // Seed concise memory cards across categories & entities (for search, recall, and 15 pitfall cases)
    const memoryCards = [
      {
        category: "env" as const,
        key: "profile-defaults-override",
        summary: "Profile defaults live in ~/.nous-profiles/<name>/profile.json",
        content: "Update profile defaults using profile.json with strict isolation across work and home.",
        entities: ["profile-json", "isolation"],
        keywords: ["profile defaults"],
      },
      {
        category: "decision" as const,
        key: "oauth-pkce-gateway",
        summary: "Use OAuth2 PKCE flow for external authentication gateway",
        content: "Authentication gateway enforces PKCE S256 with short-lived access tokens.",
        entities: ["gateway-auth", "pkce-s256"],
      },
      {
        category: "map" as const,
        key: "pkce-token-refresh",
        summary: "Token refresh endpoint shares PKCE verifier store with gateway-auth",
        content: "Refresh rotation invalidates single-use refresh tokens in Redis.",
        entities: ["pkce-s256", "token-rotation"],
      },
      {
        category: "env" as const,
        key: "postgres-pool-limits",
        summary: "PostgreSQL pool max connections set to 20 per worker",
        content: "Keep PgBouncer transaction pooling enabled for production database traffic.",
        entities: ["pgbouncer", "postgres"],
      },
      {
        category: "preference" as const,
        key: "strict-esm-extensions",
        summary: "Always include .js extensions in TypeScript NodeNext relative imports",
        content: "Never omit .js suffix on relative imports under ESM NodeNext resolution.",
        entities: ["nodenext", "esm"],
        keywords: ["NodeNext", "ESM imports"],
      },
      {
        category: "map" as const,
        key: "k8s-canary-mesh",
        summary: "Kubernetes canary rollout traffic splitting via ingress annotations",
        content: "Shift 10% canary traffic first and inspect p99 latency before full promotion.",
        entities: ["canary-mesh", "ingress"],
      },
      {
        category: "env" as const,
        key: "kv-cache-prefix-rule",
        summary: "Never mutate systemPrompt mid-session to preserve LLM KV prefix cache",
        content: "Route per-turn JIT recall through ephemeralContext instead of systemPrompt.",
        entities: ["kv-cache", "ephemeral-context"],
      },
      {
        category: "decision" as const,
        key: "real-ack-canvas-stream",
        summary: "Browser frame streaming must wait for real canvas drawImage ack",
        content: "Never fabricate synthetic ack frames in BrowserBridge or Hub proxy.",
        entities: ["browser-bridge", "canvas-ack"],
      },
    ];

    for (const c of memoryCards) {
      await hub.knowledge.memory.upsertCard({
        scope: "global",
        category: c.category,
        key: c.key,
        summary: c.summary,
        content: c.content,
        entities: c.entities,
        ...(c.keywords ? { triggers: { keywords: c.keywords } } : {}),
      });
    }

    // Seed 15 distinct pitfall cards for Bucket C (Reactive Pitfall Interceptor)
    const pitfallSpecs = [
      { key: "pit-ebusy-win", regex: "EBUSY.*rmdir|resource busy or locked", sample: "Error: EBUSY: resource busy or locked, rmdir 'C:\\temp\\work'", summary: "Await child close after killProcessTree on Windows" },
      { key: "pit-bwrap-apparmor", regex: "bwrap:.*Operation not permitted|unshare.*EPERM", sample: "bwrap: setting up uid map: Operation not permitted", summary: "Ubuntu 24.04 AppArmor restricts unprivileged userns" },
      { key: "pit-ws-immediate-frame", regex: "missed hello frame|WS_HELLO_TIMEOUT", sample: "WS_HELLO_TIMEOUT: missed hello frame from server", summary: "Attach ws.on('message') before awaiting ws.once('open')" },
      { key: "pit-racy-git-index", regex: "racy git|index mtime mismatch", sample: "racy git checkpoint missed same-second edit", summary: "Preserve .git/index mtime via utimesSync" },
      { key: "pit-sqlite-busy", regex: "SQLITE_BUSY|database is locked", sample: "SqliteError: SQLITE_BUSY: database is locked", summary: "Use BEGIN IMMEDIATE and PRAGMA busy_timeout" },
      { key: "pit-esm-import-ext", regex: "ERR_MODULE_NOT_FOUND.*\\.ts|Cannot find module '\\./", sample: "ERR_MODULE_NOT_FOUND: Cannot find module './foo' imported from bar.js", summary: "Use explicit .js extensions for NodeNext ESM" },
      { key: "pit-pnpm-frozen", regex: "ERR_PNPM_OUTDATED_LOCKFILE", sample: "ERR_PNPM_OUTDATED_LOCKFILE: Cannot install with frozen-lockfile", summary: "Regenerate lockfile cleanly against registry.npmjs.org" },
      { key: "pit-cors-origin", regex: "CORS_ORIGIN_BLOCKED|Origin not allowed", sample: "HTTP 403 CORS_ORIGIN_BLOCKED for web client", summary: "Add trusted origin to hub.allowedOrigins" },
      { key: "pit-fk-pragma-tx", regex: "FOREIGN KEY constraint failed", sample: "SQLiteError: FOREIGN KEY constraint failed during migration", summary: "Toggle PRAGMA foreign_keys=OFF outside BEGIN transaction" },
      { key: "pit-ooom-vitest", regex: "FATAL ERROR:.*JavaScript heap out of memory", sample: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", summary: "Limit vitest workers with --maxWorkers=2" },
      { key: "pit-port-in-use", regex: "EADDRINUSE", sample: "Error: listen EADDRINUSE: address already in use 127.0.0.1:8787", summary: "Use ephemeral port 0 in parallel test suites" },
      { key: "pit-tls-self-signed", regex: "DEPTH_ZERO_SELF_SIGNED_CERT", sample: "FetchError: DEPTH_ZERO_SELF_SIGNED_CERT on local endpoint", summary: "Configure explicit CA bundle instead of disabling TLS" },
      { key: "pit-tar-symlink", regex: "TAR_SYMLINK_ESCAPE|path traversal detected", sample: "TAR_SYMLINK_ESCAPE: symlink escapes extraction root", summary: "Verify realpath containment before writing archive files" },
      { key: "pit-grpc-deadline", regex: "DEADLINE_EXCEEDED", sample: "gRPC status 4 DEADLINE_EXCEEDED calling upstream worker", summary: "Propagate remaining context deadline and cap retries" },
      { key: "pit-pwsh-backslash", regex: "Missing expression after unary operator|unexpected token '\\\\'", sample: "ParserError: unexpected token '\\' in PowerShell YAML run block", summary: "Keep multi-OS GitHub Actions run commands single-line" },
    ];

    for (const pf of pitfallSpecs) {
      await hub.knowledge.memory.upsertCard({
        scope: "global",
        category: "pitfall",
        key: pf.key,
        summary: pf.summary,
        content: `Fix for ${pf.key}: ${pf.summary}`,
        triggers: { errorRegex: [pf.regex] },
      });
    }

    hub.getKnowledgeIndexService().syncNow();

    // =========================================================================
    // BUCKET A: 20 Search & Hybrid Retrieval Cases
    // =========================================================================
    const searchCases: Array<{ query: string; expectedTop3: string }> = [
      { query: "profile defaults", expectedTop3: "env/profile-defaults-override" },
      { query: "鉴权 PKCE", expectedTop3: "decision/oauth-pkce-gateway" },
      { query: "authentication gateway S256", expectedTop3: "decision/oauth-pkce-gateway" },
      { query: "pkce-s256 refresh rotation", expectedTop3: "map/pkce-token-refresh" },
      { query: "pg max connections", expectedTop3: "env/postgres-pool-limits" },
      { query: "数据库 pgbouncer", expectedTop3: "env/postgres-pool-limits" },
      { query: "NodeNext relative imports .js", expectedTop3: "preference/strict-esm-extensions" },
      { query: "集群 canary traffic splitting", expectedTop3: "map/k8s-canary-mesh" },
      { query: "缓存 prefix ephemeralContext", expectedTop3: "env/kv-cache-prefix-rule" },
      { query: "canvas drawImage ack", expectedTop3: "decision/real-ack-canvas-stream" },
      { query: "release train squash merge", expectedTop3: "release-train-ship" },
      { query: "数据库迁移 foreign_key_check", expectedTop3: "sqlite-migration-audit" },
      { query: "playwright headless browser trace", expectedTop3: "playwright-e2e-triage" },
      { query: "worktree pool isolated", expectedTop3: "worktree-pool-ops" },
      { query: "EBUSY killProcessTree Windows", expectedTop3: "pitfall/pit-ebusy-win" },
      { query: "AppArmor bwrap userns", expectedTop3: "pitfall/pit-bwrap-apparmor" },
      { query: "racy git utimesSync", expectedTop3: "pitfall/pit-racy-git-index" },
      { query: "SQLITE_BUSY locked", expectedTop3: "pitfall/pit-sqlite-busy" },
      { query: "CORS_ORIGIN_BLOCKED", expectedTop3: "pitfall/pit-cors-origin" },
      { query: "PowerShell YAML single-line", expectedTop3: "pitfall/pit-pwsh-backslash" },
    ];
    expect(searchCases).toHaveLength(20);

    let zeroHits = 0;
    let top3Matches = 0;
    for (const sc of searchCases) {
      const hits = await hub.getKnowledgeIndexService().hybridSearch(sc.query, undefined, { limit: 5 });
      if (hits.length === 0) zeroHits += 1;
      const top3Names = hits.slice(0, 3).map((h) => h.name);
      if (top3Names.includes(sc.expectedTop3)) top3Matches += 1;
      const payloadBytes = Buffer.byteLength(JSON.stringify(hits.slice(0, 5)), "utf-8");
      expect(payloadBytes).toBeLessThanOrEqual(6144);
    }
    expect(zeroHits / searchCases.length).toBeLessThan(0.05);
    expect(top3Matches / searchCases.length).toBeGreaterThanOrEqual(0.85);

    // =========================================================================
    // BUCKET B: 15 JIT Recall & Skill Routing Cases (including Mega-Skill FP Guard)
    // =========================================================================
    const positiveRoutingCases: Array<{ prompt: string; expectSkill?: string; expectMemory?: string }> = [
      { prompt: "Run the release train and squash merge the PR", expectSkill: "release-train-ship" },
      { prompt: "Audit our sqlite migration with PRAGMA foreign_key_check", expectSkill: "sqlite-migration-audit" },
      { prompt: "Triage the headless browser playwright test failure", expectSkill: "playwright-e2e-triage" },
      { prompt: "Acquire a slot from the worktree pool before coding", expectSkill: "worktree-pool-ops" },
      { prompt: "Execute mega-cli invoice-ledger for monthly reconciliation", expectSkill: "mega-platform-cli" },
      { prompt: "Run billing invoice reconcile for partner accounts", expectSkill: "mega-platform-cli" },
      { prompt: "Check profile defaults override for isolated instances", expectMemory: "profile-defaults-override" },
      { prompt: "Remember NodeNext ESM imports require explicit .js suffix", expectMemory: "strict-esm-extensions" },
    ];
    const negativeMegaSkillCases = [
      "Please update the hub profile defaults configuration",
      "Check status of the index config file",
      "Update common shared defaults in test setup",
      "Write a readme guide overview for core cli api",
      "Refactor general helper utils and schema types",
      "Summarize the release timeline in plain English",
      "Explain why JavaScript closures capture outer variables",
    ];
    expect(positiveRoutingCases.length + negativeMegaSkillCases.length).toBe(15);

    let tpCount = 0;
    for (const pc of positiveRoutingCases) {
      const res = hub.compilePerTurnRecallContext(sess, { userPrompt: pc.prompt, recordHits: false });
      const matchedSkill = pc.expectSkill
        ? res.recommendedSkills.some((s) => s.name === pc.expectSkill)
        : true;
      const matchedMem = pc.expectMemory
        ? res.recalledMemories.some((m) => m.card.key === pc.expectMemory)
        : true;
      if (matchedSkill && matchedMem) tpCount += 1;
    }
    let megaFpCount = 0;
    for (const negPrompt of negativeMegaSkillCases) {
      const res = hub.compilePerTurnRecallContext(sess, { userPrompt: negPrompt, recordHits: false });
      if (res.recommendedSkills.some((s) => s.name === "mega-platform-cli")) {
        megaFpCount += 1;
      }
    }
    expect(tpCount / positiveRoutingCases.length).toBeGreaterThanOrEqual(0.85);
    expect(megaFpCount / negativeMegaSkillCases.length).toBeLessThan(0.08);

    // =========================================================================
    // BUCKET C: 15 Mid-Turn Reactive Pitfall Interceptor Cases (< 5ms avg latency)
    // =========================================================================
    expect(pitfallSpecs).toHaveLength(15);
    const pitfallSessions = pitfallSpecs.map(() => hub.orchestrator.createSession({ botId: bot.id }));
    const ctxCompiler = (hub as unknown as {
      ctx: {
        services: {
          contextCompiler: {
            interceptToolErrorPitfall: (sid: string, out: string, tool?: string) => { key: string } | null;
          };
        };
      };
    }).ctx.services.contextCompiler;
    let detectedPitfalls = 0;
    const t0 = performance.now();
    for (let i = 0; i < pitfallSpecs.length; i += 1) {
      const pf = pitfallSpecs[i]!;
      const hit = ctxCompiler.interceptToolErrorPitfall(pitfallSessions[i]!.id, pf.sample, "run_command");
      if (hit?.key === pf.key) detectedPitfalls += 1;
    }
    const avgMs = (performance.now() - t0) / pitfallSpecs.length;
    expect(detectedPitfalls / pitfallSpecs.length).toBeGreaterThanOrEqual(0.9);
    expect(avgMs).toBeLessThan(5);

    // =========================================================================
    // BUCKET D: 10 Draft Quality-Gate & Shadow Replay Cases
    // =========================================================================
    const unrelated10 = [
      "Summarize weekly standup notes",
      "Fix CSS flexbox alignment on header",
      "Generate changelog from git log",
      "Compare Redis vs SQLite memory footprint",
      "Explain Rust borrow checker lifetimes",
      "List all open GitHub issues labeled bug",
      "Check disk space usage on build runner",
      "Review PR description for typos",
      "Draft an architecture decision record for queues",
      "Format markdown tables in docs",
    ];

    const draftCases = [
      // 5 Garbage -> must reject
      { expectPass: false, report: evaluateDraftQualityGate({ kind: "skill", title: "Home path leak", contentMd: makeSkillMd({ name: "home-leak", description: "Uses local path", body: "## Steps\n1. Run `/home/dev/app/start.sh`." }) }) },
      { expectPass: false, report: evaluateDraftQualityGate({ kind: "skill", title: "Mac path leak", contentMd: makeSkillMd({ name: "mac-leak", description: "Uses macOS user path", body: "## Steps\n1. Open `/Users/alex/code/run.sh`." }) }) },
      { expectPass: false, report: evaluateDraftQualityGate({ kind: "skill", title: "Temp & session leak", contentMd: makeSkillMd({ name: "tmp-leak", description: "Uses tmp file in sess_1234abcd", body: "## Steps\n1. Read `/tmp/out.log` from sess_1234abcd." }) }) },
      { expectPass: false, report: evaluateDraftQualityGate({ kind: "skill", title: "recover-scratch-python3-x", contentMd: makeSkillMd({ name: "recover-scratch-python3-x", description: "Raw command slug recovery", body: "## Steps\n1. Run script." }) }) },
      { expectPass: false, report: evaluateDraftQualityGate({ kind: "skill", title: "Noisy broad trigger", contentMd: makeSkillMd({ name: "noisy-broad", description: "Matches every prompt", keywords: ["the", "in", "for", "on", "to"], body: "## Steps\n1. Inspect `<target>`." }), sourcePrompts: ["Inspect in the repo"], unrelatedPrompts: unrelated10 }) },
      // 5 Clean -> must pass
      { expectPass: true, report: evaluateDraftQualityGate({ kind: "skill", title: "Helm Chart Linting", contentMd: makeSkillMd({ name: "helm-chart-lint", description: "Validate Helm charts and template rendering before deployment.", keywords: ["helm lint", "helm template"], body: "## Steps\n1. Run `helm lint <chartDir>`.\n2. Run `helm template <release> <chartDir>`." }), sourcePrompts: ["Run helm lint on charts"], unrelatedPrompts: unrelated10, criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 4 } }) },
      { expectPass: true, report: evaluateDraftQualityGate({ kind: "skill", title: "Cargo Feature Matrix", contentMd: makeSkillMd({ name: "cargo-feature-matrix", description: "Verify Rust workspace builds across feature flag combinations.", keywords: ["cargo hack", "feature matrix"], body: "## Steps\n1. Run `cargo check --manifest-path <tomlPath> --all-features`.\n2. Verify default features pass." }), sourcePrompts: ["Test Rust cargo feature matrix"], unrelatedPrompts: unrelated10, criticScores: { generalizability: 5, actionability: 4, nonRedundancy: 5 } }) },
      { expectPass: true, report: evaluateDraftQualityGate({ kind: "skill", title: "GraphQL Schema Diff", contentMd: makeSkillMd({ name: "graphql-schema-diff", description: "Detect breaking GraphQL schema changes before merge.", keywords: ["graphql inspector", "schema diff"], body: "## Steps\n1. Export SDL for `<service>`.\n2. Run `graphql-inspector diff <base> <head>`." }), sourcePrompts: ["Run graphql schema diff check"], unrelatedPrompts: unrelated10, criticScores: { generalizability: 4, actionability: 5, nonRedundancy: 4 } }) },
      { expectPass: true, report: evaluateDraftQualityGate({ kind: "invariant", title: "No force push invariant", contentMd: "- [inv-no-force-push] (verified_at: 2026-12-30) Never run git push --force against shared branches.", criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 } }) },
      { expectPass: true, report: evaluateDraftQualityGate({ kind: "skill", title: "Safe patch to release-train-ship", draftMode: "patch", targetSkillName: "release-train-ship", existingSkillMd: makeSkillMd(managedSkills[0]!), contentMd: makeSkillMd({ ...managedSkills[0]!, keywords: [...managedSkills[0]!.keywords, "auto-merge"], body: `${managedSkills[0]!.body}\n\n## Pitfalls\n- Verify required checks are green before invoking squash merge.` }), sourcePrompts: ["Run release train auto-merge"], unrelatedPrompts: unrelated10, criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 5 } }) },
    ];
    expect(draftCases).toHaveLength(10);

    for (const dc of draftCases) {
      expect(dc.report.passed).toBe(dc.expectPass);
    }
  }, 30_000);
});
