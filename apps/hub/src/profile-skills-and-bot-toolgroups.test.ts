import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

const tempDirs: string[] = [];
const hubs: HubServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (hubs.length > 0) {
    await hubs.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function mcpRequest(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  method: string,
  params?: Record<string, unknown>,
) {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params ? { params } : {}),
    }),
  });
  const rawText = await res.text();
  return {
    status: res.status,
    rawText,
    json: JSON.parse(rawText) as { result?: unknown; error?: { code: number; message: string } },
  };
}

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const { status, json } = await mcpRequest(baseUrl, hub, sessionId, "tools/call", {
    name,
    arguments: args,
  });
  const result = json.result as
    | { isError?: boolean; content?: Array<{ type: string; text?: string }> }
    | undefined;
  return {
    status,
    isError: Boolean(result?.isError),
    text: result?.content?.[0]?.text ?? "",
  };
}

describe("Hub knowledge.includeDefaultExternalSkills & static per-Bot toolGroups allowlist", () => {
  it("wires includeDefaultExternalSkills=false into HubServer KnowledgeRegistry so ~/.agents/skills is excluded", async () => {
    const dir = makeTempDir("nous-hub-ext-skills-");
    const explicitExtDir = join(dir, "explicit-skills");
    mkdirSync(join(explicitExtDir, "my-explicit-skill"), { recursive: true });
    writeFileSync(
      join(explicitExtDir, "my-explicit-skill", "SKILL.md"),
      "---\nname: my-explicit-skill\ndescription: Explicit test skill\n---\n# Body\n",
      "utf8",
    );

    const defaultHostSkillsDir = resolve(join(homedir(), ".agents", "skills"));

    const isolatedHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub-isolated.sqlite"),
      artifactDir: join(dir, "artifacts-isolated"),
      knowledgeDir: join(dir, "knowledge-isolated"),
      externalSkillDirs: [explicitExtDir],
      includeDefaultExternalSkills: false,
      outboxPollMs: 50,
    });
    hubs.push(isolatedHub);
    await isolatedHub.start();

    const isolatedDirs = isolatedHub.knowledge.resolveExternalSkillDirs();
    expect(isolatedDirs).toEqual([resolve(explicitExtDir)]);
    expect(isolatedDirs).not.toContain(defaultHostSkillsDir);

    const indexed = isolatedHub.knowledge.listSkillIndex();
    expect(indexed.some((s) => s.name === "my-explicit-skill")).toBe(true);

    const noExplicitIsolatedHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub-empty.sqlite"),
      artifactDir: join(dir, "artifacts-empty"),
      knowledgeDir: join(dir, "knowledge-empty"),
      includeDefaultExternalSkills: false,
      outboxPollMs: 50,
    });
    hubs.push(noExplicitIsolatedHub);
    await noExplicitIsolatedHub.start();
    expect(noExplicitIsolatedHub.knowledge.resolveExternalSkillDirs()).toEqual([]);
  });

  it("enforces static per-Bot toolGroups allowlist in listToolsForSession & invokeTool while preserving core, defaults, lifecycle opt-in, and read_only KV-cache stability", async () => {
    const dir = makeTempDir("nous-hub-bot-toolgroups-");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      outboxPollMs: 50,
      approvalTimeoutMs: 5_000,
    });
    hubs.push(hub);
    const { baseUrl } = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      status: "online",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: true,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });

    // 1. Bot with explicit subset (intentionally omitting "core" to verify auto-retention)
    const devBot = hub.orchestrator.createBot({
      name: "dev-subset-bot",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["delegation", "git", "scheduling", "workstream"],
    });

    // 2. Bot with empty/default toolGroups -> backward-compatible all 10 standard groups
    const defaultBot = hub.orchestrator.createBot({
      name: "default-all-bot",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    // 3. Bot with empty array explicitly passed -> same backward-compatible default
    const emptyArrBot = hub.orchestrator.createBot({
      name: "empty-array-bot",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: [],
    });

    // 4. Bot with explicit subset + lifecycle opt-in via allowLifecycleTools
    const opsLifecycleBot = hub.orchestrator.createBot({
      name: "ops-lifecycle-bot",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["git"],
      allowLifecycleTools: true,
    });

    const devSess = hub.orchestrator.createSession({ botId: devBot.id });
    const defaultSess = hub.orchestrator.createSession({ botId: defaultBot.id });
    const emptyArrSess = hub.orchestrator.createSession({ botId: emptyArrBot.id });
    const opsLifecycleSess = hub.orchestrator.createSession({ botId: opsLifecycleBot.id });

    // Verify subset bot sees core + delegation + git + scheduling + workstream ONLY
    const devListBefore = await mcpRequest(baseUrl, hub, devSess.id, "tools/list");
    const devTools = (devListBefore.json.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(devTools).toContain("nous_knowledge_search"); // core auto-retained
    expect(devTools).toContain("nous_session_status"); // core auto-retained
    expect(devTools).toContain("nous_bot_delegate"); // delegation
    expect(devTools).toContain("nous_worktree_list"); // git
    expect(devTools).toContain("nous_schedule_list"); // scheduling
    expect(devTools).toContain("nous_workstream_get"); // workstream

    // Excluded groups MUST NOT appear in tools/list
    expect(devTools).not.toContain("nous_browser_open");
    expect(devTools).not.toContain("nous_browser_inspect");
    expect(devTools.some((n) => n.startsWith("nous_computer_"))).toBe(false);
    expect(devTools.some((n) => n.startsWith("nous_mobile_"))).toBe(false);
    expect(devTools).not.toContain("nous_channel_send");
    expect(devTools).not.toContain("nous_ask_decision");
    expect(devTools).not.toContain("nous_lifecycle_manage");

    // Verify invokeTool enforces static bot.toolGroups for both L1 and L0 tools in disabled groups
    const blockedBrowserWrite = await callMcpTool(baseUrl, hub, devSess.id, "nous_browser_open", {
      profileId: "work",
      url: "https://example.com",
    });
    expect(blockedBrowserWrite.isError).toBe(true);
    expect(blockedBrowserWrite.text).toContain("TOOL_GROUP_DISABLED");

    const blockedComputerRead = await callMcpTool(
      baseUrl,
      hub,
      devSess.id,
      "nous_computer_capabilities",
      {},
    );
    expect(blockedComputerRead.isError).toBe(true);
    expect(blockedComputerRead.text).toContain("TOOL_GROUP_DISABLED");

    const blockedLifecycle = await callMcpTool(baseUrl, hub, devSess.id, "nous_lifecycle_manage", {
      action: "status",
    });
    expect(blockedLifecycle.isError).toBe(true);
    expect(blockedLifecycle.text).toContain("TOOL_NOT_ENABLED_FOR_SESSION");

    // Allowed core tool succeeds
    const allowedCore = await callMcpTool(baseUrl, hub, devSess.id, "nous_session_status", {});
    expect(allowedCore.isError).toBe(false);

    // KV-Cache stability: toggling read_only <-> full_access on Owner session MUST NOT mutate tools/list
    hub.orchestrator.updateSession(devSess.id, { permissionMode: "read_only" });
    const devListReadOnly = await mcpRequest(baseUrl, hub, devSess.id, "tools/list");
    expect(devListReadOnly.rawText).toBe(devListBefore.rawText);

    // While in read_only, write tool in an allowed group is blocked by L0 policy
    const roWriteBlocked = await callMcpTool(baseUrl, hub, devSess.id, "nous_schedule_wakeup", {
      delaySeconds: 60,
      prompt: "ping",
    });
    expect(roWriteBlocked.isError).toBe(true);
    expect(roWriteBlocked.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // While in read_only, L0 read tool in a disabled group (on a git-only bot) is STILL blocked by TOOL_GROUP_DISABLED
    hub.orchestrator.updateSession(opsLifecycleSess.id, { permissionMode: "read_only" });
    const roDisabledGroupRead = await callMcpTool(
      baseUrl,
      hub,
      opsLifecycleSess.id,
      "nous_schedule_list",
      {},
    );
    expect(roDisabledGroupRead.isError).toBe(true);
    expect(roDisabledGroupRead.text).toContain("TOOL_GROUP_DISABLED");
    hub.orchestrator.updateSession(opsLifecycleSess.id, { permissionMode: "full_access" });

    hub.orchestrator.updateSession(devSess.id, { permissionMode: "full_access" });
    const devListFullAccess = await mcpRequest(baseUrl, hub, devSess.id, "tools/list");
    expect(devListFullAccess.rawText).toBe(devListBefore.rawText);

    // Legacy sessions.effective_tool_groups_json cannot widen a restricted bot or narrow a default bot
    hub.coreDb.db
      .prepare("UPDATE sessions SET effective_tool_groups_json = ? WHERE id = ?")
      .run(JSON.stringify(["core", "browser", "computer"]), devSess.id);
    const devListAfterLegacyMutation = await mcpRequest(baseUrl, hub, devSess.id, "tools/list");
    expect(devListAfterLegacyMutation.rawText).toBe(devListBefore.rawText);

    // Empty/undefined bot.toolGroups preserve all 10 standard groups (and ignore legacy session narrowing)
    const defaultTools = hub.tools.listToolsForSession(defaultSess.id).map((t) => t.name);
    const emptyArrTools = hub.tools.listToolsForSession(emptyArrSess.id).map((t) => t.name);
    expect(emptyArrTools).toEqual(defaultTools);
    expect(defaultTools).toContain("nous_browser_open");
    expect(defaultTools.some((n) => n.startsWith("nous_computer_"))).toBe(true);
    expect(defaultTools.some((n) => n.startsWith("nous_mobile_"))).toBe(true);
    expect(defaultTools).toContain("nous_channel_send");
    expect(defaultTools).toContain("nous_ask_decision");
    expect(defaultTools).not.toContain("nous_lifecycle_manage");

    hub.coreDb.db
      .prepare("UPDATE sessions SET effective_tool_groups_json = ? WHERE id = ?")
      .run(JSON.stringify(["core"]), defaultSess.id);
    expect(hub.tools.listToolsForSession(defaultSess.id).map((t) => t.name)).toEqual(defaultTools);

    // Opt-in lifecycle alongside static subset
    const opsTools = hub.tools.listToolsForSession(opsLifecycleSess.id).map((t) => t.name);
    expect(opsTools).toContain("nous_knowledge_search");
    expect(opsTools).toContain("nous_worktree_list");
    expect(opsTools).toContain("nous_lifecycle_manage");
    expect(opsTools).not.toContain("nous_browser_open");
    expect(opsTools.some((n) => n.startsWith("nous_computer_"))).toBe(false);
  });
});
