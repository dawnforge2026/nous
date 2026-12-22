import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { listCheckpoints } from "@nous/git-workspace";
import { NodeAgent } from "./node-agent.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Nous Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@nous.local"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# Temp Repo\n", "utf-8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("PR #9 E2E: Multi-Bot Collaboration, 3-Layer KnowledgeRegistry, Auto-Rollover/Handoff & Worktree RPCs", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("isolates per-Bot 3-layer knowledge, supports multiline YAML + references, and auto-registers pure-Chinese bot_blueprint drafts", async () => {
    const workRoot = join(tmpdir(), `nous-pr9-knowledge-${Date.now()}`);
    const knowledgeDir = join(workRoot, "knowledge");
    const extSkillsDir = join(workRoot, "external-skills");
    const cwdDir = join(workRoot, "workspace");
    mkdirSync(cwdDir, { recursive: true });
    mkdirSync(join(knowledgeDir, "global", "skills", "multiline-skill", "references"), { recursive: true });
    mkdirSync(join(knowledgeDir, "global", "skills", "common-skill"), { recursive: true });
    mkdirSync(join(knowledgeDir, "packs"), { recursive: true });
    mkdirSync(join(knowledgeDir, "bots", "alpha", "skills", "alpha-private"), { recursive: true });
    mkdirSync(join(knowledgeDir, "bots", "beta"), { recursive: true });
    mkdirSync(join(extSkillsDir, "ext-skill"), { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    writeFileSync(
      join(knowledgeDir, "global", "INVARIANTS.md"),
      "# Global Invariants\n- [inv-global] (verified_at: 2026-12-22) Never leak credentials.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "multiline-skill", "SKILL.md"),
      [
        "---",
        "name: multiline-skill",
        "description: >-",
        "  Verifies deployment readiness",
        "  across multi-node fleets.",
        "---",
        "# Multiline Skill",
        "Always check references/checklist.md before promoting.",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "multiline-skill", "references", "checklist.md"),
      "# Checklist\n- Checklist item Alpha-99: verify SHA-256 digests.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "common-skill", "SKILL.md"),
      "---\nname: common-skill\ndescription: Unassigned global skill\n---\n# Common\n",
      "utf-8",
    );
    writeFileSync(
      join(extSkillsDir, "ext-skill", "SKILL.md"),
      "---\nname: ext-skill\ndescription: Read-only external skill\n---\n# External Skill\nExternal instructions.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "packs", "ops-pack.json"),
      JSON.stringify({ name: "ops-pack", skills: ["multiline-skill"] }, null, 2),
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "bots", "alpha", "SOUL.md"),
      "# SOUL\nYou are Alpha Coordinator Persona.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "bots", "alpha", "INVARIANTS.md"),
      "# Alpha Invariants\n- [inv-alpha] (verified_at: 2026-12-22) Always summarize delegated results.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "bots", "alpha", "skills", "alpha-private", "SKILL.md"),
      "---\nname: alpha-private\ndescription: Private Alpha playbook\n---\n# Alpha Private\nOnly Alpha sees this.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "bots", "beta", "SOUL.md"),
      "# SOUL\nYou are Beta Worker Persona.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "bots", "beta", "INVARIANTS.md"),
      "# Beta Invariants\n- [inv-beta] (verified_at: 2026-12-22) Always verify checksums.\n",
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      knowledgeDir,
      externalSkillDirs: [extSkillsDir],
      port: 0,
      outboxPollMs: 20,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const node = new NodeAgent({
      nodeId: "node-pr9-k",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${hub.apiToken}`,
    };

    const alphaBot = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            name: "alpha",
            slug: "alpha",
            defaultNodeId: "node-pr9-k",
            defaultProvider: "mock-acp",
            defaultModel: "mock-v1",
            homeDir: cwdDir,
            enabledSkills: ["alpha-private"],
            skillPacks: ["ops-pack"],
          }),
        })
      ).json()) as { bot: { id: string } }
    ).bot;

    const betaBot = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            name: "beta",
            slug: "beta",
            defaultNodeId: "node-pr9-k",
            defaultProvider: "mock-acp",
            defaultModel: "mock-v1",
            homeDir: cwdDir,
            enabledSkills: ["ext-skill"],
            skillPacks: [],
          }),
        })
      ).json()) as { bot: { id: string } }
    ).bot;

    // 1. REST per-Bot compiled context isolation
    const alphaCtx = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/knowledge/context?botId=${alphaBot.id}`, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      })
    ).json()) as { soulMd: string; invariantsMd: string; skillIndex: Array<{ name: string; description: string; references?: string[] }> };
    expect(alphaCtx.soulMd).toContain("Alpha Coordinator Persona");
    expect(alphaCtx.invariantsMd).toContain("inv-global");
    expect(alphaCtx.invariantsMd).toContain("inv-alpha");
    expect(alphaCtx.invariantsMd).not.toContain("inv-beta");
    expect(alphaCtx.skillIndex.map((s) => s.name).sort()).toEqual(["alpha-private", "multiline-skill"]);
    const multiEntry = alphaCtx.skillIndex.find((s) => s.name === "multiline-skill")!;
    expect(multiEntry.description).toContain("Verifies deployment readiness across multi-node fleets.");
    expect(multiEntry.references).toEqual(["references/checklist.md"]);

    const betaCtx = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/knowledge/context?botId=${betaBot.id}`, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      })
    ).json()) as { soulMd: string; invariantsMd: string; skillIndex: Array<{ name: string }> };
    expect(betaCtx.soulMd).toContain("Beta Worker Persona");
    expect(betaCtx.invariantsMd).toContain("inv-global");
    expect(betaCtx.invariantsMd).toContain("inv-beta");
    expect(betaCtx.invariantsMd).not.toContain("inv-alpha");
    expect(betaCtx.skillIndex.map((s) => s.name)).toEqual(["ext-skill"]);

    // 2. REST on-demand skill reference loading
    const refRes = (await (
      await fetch(
        `${hubInfo.baseUrl}/api/v1/knowledge/skills/multiline-skill?botId=${alphaBot.id}&reference=${encodeURIComponent("references/checklist.md")}`,
        { headers: { authorization: `Bearer ${hub.apiToken}` } },
      )
    ).json()) as { reference: { path: string; content: string } };
    expect(refRes.reference.content).toContain("Checklist item Alpha-99");

    // 3. ACP runtime verifies isolated systemPrompt + MCP nous_knowledge_load_skill with reference
    const alphaSess = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ botId: alphaBot.id }),
        })
      ).json()) as { session: { id: string } }
    ).session;
    const betaSess = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ botId: betaBot.id }),
        })
      ).json()) as { session: { id: string } }
    ).session;

    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${alphaSess.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "k-alpha-1" },
      body: JSON.stringify({ userPrompt: "[INSPECT_STATE]", cwd: cwdDir, useSandbox: false }),
    });
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${betaSess.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "k-beta-1" },
      body: JSON.stringify({ userPrompt: "[INSPECT_STATE]", cwd: cwdDir, useSandbox: false }),
    });

    const alphaState = await waitFor(() => {
      const f = hub.orchestrator.listSessionEvents(alphaSess.id).find((e) => e.kind === "assistant_final");
      return f ? JSON.parse((f.payload as { finalText: string }).finalText) as { systemPrompt: string } : null;
    });
    const betaState = await waitFor(() => {
      const f = hub.orchestrator.listSessionEvents(betaSess.id).find((e) => e.kind === "assistant_final");
      return f ? JSON.parse((f.payload as { finalText: string }).finalText) as { systemPrompt: string } : null;
    });

    expect(alphaState.systemPrompt).toContain("Alpha Coordinator Persona");
    expect(alphaState.systemPrompt).toContain("alpha-private");
    expect(alphaState.systemPrompt).not.toContain("Beta Worker Persona");
    expect(betaState.systemPrompt).toContain("Beta Worker Persona");
    expect(betaState.systemPrompt).toContain("ext-skill");
    expect(betaState.systemPrompt).not.toContain("Alpha Coordinator Persona");

    // MCP load_skill reference from inside Alpha's ACP turn
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${alphaSess.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "k-alpha-ref" },
      body: JSON.stringify({
        userPrompt: '[MCP_CALL:nous_knowledge_load_skill|{"name":"multiline-skill","reference":"references/checklist.md"}]',
        cwd: cwdDir,
        useSandbox: false,
      }),
    });
    const mcpRefReply = await waitFor(() => {
      const finals = hub.orchestrator.listSessionEvents(alphaSess.id).filter((e) => e.kind === "assistant_final");
      return finals.length >= 2 ? (finals[1]!.payload as { finalText: string }).finalText : null;
    });
    expect(mcpRefReply).toContain("Checklist item Alpha-99");

    // 4. Pure-Chinese bot_blueprint draft -> approve -> auto-registers Bot in SQLite bots table + creates bots/<slug>/SOUL.md
    const draftCreate = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/drafts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "bot_blueprint",
          sourceSession: alphaSess.id,
          title: "代码巡检机器人",
          contentMd: [
            "---",
            "name: 代码巡检机器人",
            "default_provider: mock-acp",
            "default_model: mock-v1",
            "permission_policy: L1",
            "enabled_skills:",
            "  - multiline-skill",
            "---",
            "# SOUL",
            "你负责每日自动巡检代码库与构建健康度。",
          ].join("\n"),
        }),
      })
    ).json()) as { draft: { id: string } };

    const reviewRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/drafts/${draftCreate.draft.id}/review`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ approve: true }),
      })
    ).json()) as {
      status: string;
      relativePath: string;
      createdBot?: { id: string; name: string; slug: string; enabledSkills: string[] };
    };
    expect(reviewRes.status).toBe("applied");
    expect(reviewRes.createdBot?.name).toBe("代码巡检机器人");
    expect(reviewRes.createdBot?.slug).toMatch(/^bot_[a-f0-9]{8}$/);
    expect(reviewRes.createdBot?.enabledSkills).toEqual(["multiline-skill"]);
    expect(existsSync(join(knowledgeDir, reviewRes.relativePath))).toBe(true);

    const botsList = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      })
    ).json()) as { bots: Array<{ name: string }> };
    expect(botsList.bots.some((b) => b.name === "代码巡检机器人")).toBe(true);
  }, 30_000);

  it("executes cross-node parallel bot delegation, automatic parent wakeup, NO_REPLY suppression, and cross-node tree cancel", async () => {
    const workRoot = join(tmpdir(), `nous-pr9-collab-${Date.now()}`);
    const cwdDir = join(workRoot, "workspace");
    mkdirSync(cwdDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: cwdDir,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const node1 = new NodeAgent({
      nodeId: "node-pr9-1",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys-1"),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    const node2 = new NodeAgent({
      nodeId: "node-pr9-2",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys-2"),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node1.start();
    await node2.start();
    cleanups.push(() => node1.stop());
    cleanups.push(() => node2.stop());

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${hub.apiToken}`,
    };

    const mkBot = async (name: string, nodeId: string) => {
      const res = (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            name,
            defaultNodeId: nodeId,
            defaultProvider: "mock-acp",
            defaultModel: "mock-v1",
            homeDir: cwdDir,
          }),
        })
      ).json()) as { bot: { id: string; name: string } };
      return res.bot;
    };

    const botA = await mkBot("bot-a", "node-pr9-1");
    await mkBot("bot-b", "node-pr9-1");
    await mkBot("bot-c", "node-pr9-2");

    const sessA = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ botId: botA.id }),
        })
      ).json()) as { session: { id: string } }
    ).session;

    // 1. Bot A delegates simultaneously to Bot B (Node 1) and Bot C (Node 2)
    const delegatePrompt = [
      `[MCP_CALL:nous_bot_delegate|{"targetBot":"bot-b","prompt":"[PLAIN_REPLY:Node1-Beta-Report]","useSandbox":false}]`,
      `[MCP_CALL:nous_bot_delegate|{"targetBot":"bot-c","prompt":"[PLAIN_REPLY:Node2-Gamma-Report]","useSandbox":false}]`,
    ].join("\n");

    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessA.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "collab-delegate-1" },
      body: JSON.stringify({ userPrompt: delegatePrompt, cwd: cwdDir, useSandbox: false }),
    });

    // Both children complete on Node 1 & Node 2 and automatically wake up Bot A with [CHILD_REPORT ...]
    const aggregatedText = await waitFor(() => {
      const finals = hub.orchestrator
        .listSessionEvents(sessA.id, 100)
        .filter((e) => e.kind === "assistant_final")
        .map((e) => (e.payload as { finalText?: string }).finalText ?? "");
      const joined = finals.join("\n---\n");
      return joined.includes("Node1-Beta-Report") && joined.includes("Node2-Gamma-Report") ? joined : null;
    }, 15_000);
    expect(aggregatedText).toContain("CHILD_REPORT from bot-b");
    expect(aggregatedText).toContain("CHILD_REPORT from bot-c");

    const children = hub.orchestrator.listChildSessions(sessA.id);
    expect(children).toHaveLength(2);
    expect(children.map((c) => c.nodeId).sort()).toEqual(["node-pr9-1", "node-pr9-2"]);
    const childB = children.find((c) => c.nodeId === "node-pr9-1")!;

    // 2. Verify nous_session_status + nous_session_send MCP tools
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessA.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "collab-status-send" },
      body: JSON.stringify({
        userPrompt: [
          `[MCP_CALL:nous_session_status|{}]`,
          `[MCP_CALL:nous_session_send|{"sessionId":"${childB.id}","text":"[PLAIN_REPLY:Beta-Followup-OK]","useSandbox":false}]`,
        ].join("\n"),
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    await waitFor(() => {
      const finals = hub.orchestrator
        .listSessionEvents(sessA.id, 100)
        .filter((e) => e.kind === "assistant_final")
        .map((e) => (e.payload as { finalText?: string }).finalText ?? "");
      return finals.some((t) => t.includes("Beta-Followup-OK")) ? true : null;
    }, 15_000);

    // 3. NO_REPLY sentinel: silent child finishes with "NO_REPLY" and NEVER wakes parent!
    const parentFinalsBeforeSilent = hub.orchestrator
      .listSessionEvents(sessA.id, 100)
      .filter((e) => e.kind === "assistant_final").length;

    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessA.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "collab-no-reply" },
      body: JSON.stringify({
        userPrompt: `[MCP_CALL:nous_session_send|{"sessionId":"${childB.id}","text":"[NO_REPLY]","useSandbox":false}]`,
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    // Wait for childB to emit NO_REPLY and parent's dispatch turn to complete
    await waitFor(() => {
      const childFinals = hub.orchestrator
        .listSessionEvents(childB.id, 100)
        .filter((e) => e.kind === "assistant_final");
      return childFinals.some((e) => (e.payload as { finalText?: string }).finalText === "NO_REPLY");
    }, 10_000);
    await waitFor(() => {
      const s = hub.orchestrator.getSession(sessA.id);
      const count = hub.orchestrator
        .listSessionEvents(sessA.id, 100)
        .filter((e) => e.kind === "assistant_final").length;
      return s?.status === "idle" && count >= parentFinalsBeforeSilent + 1;
    }, 10_000);
    await new Promise((r) => setTimeout(r, 250));
    // Must be ONLY +1 (the dispatch turn itself), NOT +2 (no wakeup from NO_REPLY!)
    const parentFinalsAfterSilent = hub.orchestrator
      .listSessionEvents(sessA.id, 100)
      .filter((e) => e.kind === "assistant_final").length;
    expect(parentFinalsAfterSilent).toBe(parentFinalsBeforeSilent + 1);

    // 4. Cascade Tree Cancel across Node 1 & Node 2
    const sessCancelParent = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ botId: botA.id }),
        })
      ).json()) as { session: { id: string } }
    ).session;

    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessCancelParent.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "collab-slow-tree" },
      body: JSON.stringify({
        userPrompt: [
          `[MCP_CALL:nous_bot_delegate|{"targetBot":"bot-b","prompt":"[SLOW_TASK]","useSandbox":false}]`,
          `[MCP_CALL:nous_bot_delegate|{"targetBot":"bot-c","prompt":"[SLOW_TASK]","useSandbox":false}]`,
        ].join("\n"),
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    // Wait until both slow children are actively running on Node 1 and Node 2
    const runningChildren = await waitFor(() => {
      const kids = hub.orchestrator.listChildSessions(sessCancelParent.id);
      if (kids.length !== 2 || !kids.every((k) => k.status === "running")) return null;
      const onNode1 = kids.find((k) => k.nodeId === "node-pr9-1");
      const onNode2 = kids.find((k) => k.nodeId === "node-pr9-2");
      if (!onNode1 || !onNode2) return null;
      const live1 = node1.listActiveRuns().some((r) => r.sessionId === onNode1.id);
      const live2 = node2.listActiveRuns().some((r) => r.sessionId === onNode2.id);
      return live1 && live2 ? kids : null;
    }, 15_000);
    expect(runningChildren.map((c) => c.nodeId).sort()).toEqual(["node-pr9-1", "node-pr9-2"]);

    // Cancel root session -> cascades across Node 1 and Node 2!
    const cancelRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessCancelParent.id}/cancel`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "operator_tree_abort" }),
      })
    ).json()) as { cancelledSessionIds: string[] };
    expect(cancelRes.cancelledSessionIds).toHaveLength(3);

    await waitFor(() => {
      const allTree = hub.orchestrator.listSessionsByRoot(sessCancelParent.id);
      const allCancelled =
        allTree.length === 3 &&
        allTree.every((s) => {
          if (s.status !== "idle") return false;
          const evts = hub.orchestrator.listSessionEvents(s.id, 50);
          return evts.some(
            (e) =>
              e.kind === "job_state" &&
              (e.payload as { state?: string }).state === "cancelled",
          );
        });
      return allCancelled && node1.listActiveRuns().length === 0 && node2.listActiveRuns().length === 0;
    }, 10_000);
  }, 45_000);

  it("performs production auto-rollover (Continuity Brief + channel_bindings migration), cross-provider handoff, and managed Worktree RPCs without blind checkpointing", async () => {
    const workRoot = join(tmpdir(), `nous-pr9-rollover-wt-${Date.now()}`);
    const repoDir = join(workRoot, "repo");
    const wtDir = join(workRoot, "wt-feature-1");
    initTempGitRepo(repoDir);
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const node = new NodeAgent({
      nodeId: "node-pr9-wt",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      providers: [
        {
          id: "mock-acp-a",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
        {
          id: "mock-acp-b",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${hub.apiToken}`,
    };

    const bot = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            name: "rollover-bot",
            defaultNodeId: "node-pr9-wt",
            defaultProvider: "mock-acp-a",
            defaultModel: "gpt-5.4",
            homeDir: repoDir,
          }),
        })
      ).json()) as { bot: { id: string } }
    ).bot;

    // 1. Auto-Rollover: create session with small context window (1400 tokens) and channel binding
    const s1 = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            botId: bot.id,
            entityKey: "issue-42",
            contextWindowTokens: 1400,
          }),
        })
      ).json()) as { session: { id: string } }
    ).session;
    hub.orchestrator.upsertChannelBinding("feishu", "oc_chat::thread_42", s1.id, {
      conversationKey: "oc_chat",
    });

    // Turn 1 uses 1200 input tokens (1200 / 1400 = 85.7% >= 80% hard_rollover threshold!)
    // Also tests NO-BLIND-CHECKPOINT: repoDir IS a .git repo with dirty file, but s1 has NO worktreeId!
    writeFileSync(join(repoDir, "unmanaged.txt"), "dirty unmanaged file\n", "utf-8");
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${s1.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "roll-t1" },
      body: JSON.stringify({
        userPrompt: "[PLAIN_REPLY:Completed migration step 1 for issue-42]",
        cwd: repoDir,
        useSandbox: false,
      }),
    });
    await waitFor(() => {
      const s = hub.orchestrator.getSession(s1.id);
      return s?.status === "idle" && s.turnCount === 1;
    }, 10_000);

    // Assert NO blind git checkpoint was created on unmanaged plain repo!
    await new Promise((r) => setTimeout(r, 150));
    expect(await listCheckpoints(repoDir, s1.id)).toEqual([]);
    expect(hub.orchestrator.listSessionEvents(s1.id).some((e) => e.kind === "checkpoint")).toBe(false);

    // Turn 2 on s1 triggers hard_rollover -> creates successor session, migrates channel_binding, closes s1, injects Continuity Brief!
    const t2Receipt = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${s1.id}/turns`, {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "roll-t2" },
        body: JSON.stringify({
          userPrompt: "[ECHO_PROMPT] Continue issue-42 step 2",
          cwd: repoDir,
          useSandbox: false,
        }),
      })
    ).json()) as { sessionId: string; rolledOverFrom?: string; handoffInjected?: boolean };

    expect(t2Receipt.rolledOverFrom).toBe(s1.id);
    expect(t2Receipt.sessionId).not.toBe(s1.id);
    expect(t2Receipt.handoffInjected).toBe(true);
    expect(hub.orchestrator.getSession(s1.id)?.status).toBe("closed");
    expect(hub.orchestrator.getChannelBinding("feishu", "oc_chat::thread_42")?.sessionId).toBe(t2Receipt.sessionId);

    const successorSess = hub.orchestrator.getSession(t2Receipt.sessionId)!;
    expect(successorSess.entityKey).toBe("issue-42");
    expect(successorSess.continuityBrief).toBeTruthy();
    expect(successorSess.continuityBrief!.length).toBeLessThanOrEqual(1500);

    const t2Echo = await waitFor(() => {
      const f = hub.orchestrator.listSessionEvents(t2Receipt.sessionId).find((e) => e.kind === "assistant_final");
      return f ? (f.payload as { finalText: string }).finalText : null;
    }, 10_000);
    expect(t2Echo).toContain("Nous Cross-Provider Handoff Context");
    expect(t2Echo).toContain("Completed migration step 1 for issue-42");
    expect(t2Echo).toContain("Continue issue-42 step 2");

    // 2. Cross-Provider switch -> clears nativeSessionRef -> next turn injects cross-provider handoff context!
    const switchRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${t2Receipt.sessionId}/switch-model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ provider: "mock-acp-b", model: "claude-opus-4-6", contextWindowTokens: 200_000 }),
    });
    expect(switchRes.status).toBe(200);
    expect(hub.orchestrator.getSession(t2Receipt.sessionId)?.nativeSessionRef).toBeNull();

    const t3Res = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${t2Receipt.sessionId}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "handoff-t3" },
      body: JSON.stringify({
        userPrompt: "[ECHO_PROMPT] Proceed on provider B",
        cwd: repoDir,
        useSandbox: false,
      }),
    });
    const t3Receipt = (await t3Res.json()) as { handoffInjected?: boolean; error?: string; message?: string };
    expect(t3Res.status).toBe(202);
    expect(t3Receipt).toMatchObject({ handoffInjected: true });

    const t3Echo = await waitFor(() => {
      const finals = hub.orchestrator
        .listSessionEvents(t2Receipt.sessionId)
        .filter((e) => e.kind === "assistant_final");
      return finals.length >= 2 ? (finals[1]!.payload as { finalText: string }).finalText : null;
    }, 10_000);
    expect(t3Echo).toContain("Nous Cross-Provider Handoff Context");
    expect(t3Echo).toContain("Proceed on provider B");
    expect(
      hub.orchestrator.listSessionEvents(t2Receipt.sessionId).some((e) => e.kind === "cross_provider_handoff"),
    ).toBe(true);

    // 3. Remote Worktree REST + Node RPC lifecycle (create -> list -> managed checkpoint -> remove)
    const createWtRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-pr9-wt/worktrees`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        repoPath: repoDir,
        worktreePath: wtDir,
        branch: "feat/pr9-wt-test",
      }),
    });
    expect(createWtRes.status).toBe(201);
    expect(existsSync(join(wtDir, "README.md"))).toBe(true);

    const listWtRes = (await (
      await fetch(
        `${hubInfo.baseUrl}/api/v1/nodes/node-pr9-wt/worktrees?repoPath=${encodeURIComponent(repoDir)}`,
        { headers: { authorization: `Bearer ${hub.apiToken}` } },
      )
    ).json()) as { worktrees: Array<{ path: string; branch?: string }> };
    expect(listWtRes.worktrees.some((w) => w.branch?.endsWith("feat/pr9-wt-test"))).toBe(true);

    // Managed session WITH worktreeId DOES capture checkpoint on the worktree!
    const managedSess = (
      (await (
        await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ botId: bot.id, worktreeId: "wt-feature-1" }),
        })
      ).json()) as { session: { id: string } }
    ).session;
    writeFileSync(join(wtDir, "managed.ts"), "export const managed = true;\n", "utf-8");
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${managedSess.id}/turns`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "managed-wt-t1" },
      body: JSON.stringify({
        userPrompt: "[PLAIN_REPLY:Managed worktree turn ok]",
        cwd: wtDir,
        useSandbox: false,
      }),
    });
    await waitFor(
      () => hub.orchestrator.listSessionEvents(managedSess.id).some((e) => e.kind === "checkpoint"),
      10_000,
    );
    const cps = await listCheckpoints(wtDir, managedSess.id);
    expect(cps.length).toBe(1);

    // Cleanly stop warm ACP adapters holding cwd handles before removing worktree (Windows safety!)
    const removeWtRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-pr9-wt/worktrees`, {
      method: "DELETE",
      headers: authHeaders,
      body: JSON.stringify({
        repoPath: repoDir,
        worktreePath: wtDir,
        force: true,
      }),
    });
    expect(removeWtRes.status).toBe(200);
    expect(existsSync(wtDir)).toBe(false);
  }, 45_000);
});
