import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FeishuChannelAdapter } from "@nous/channel-feishu";
import { TelegramChannelAdapter } from "@nous/channel-telegram";
import { HubServer } from "@nous/hub";
import { KnowledgeRepository } from "@nous/knowledge";
import { syncManifestDependencies } from "@nous/node-runtimes";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
} from "@nous/protocol";
import { NodeAgent } from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");

describe("Phase 4 End-to-End: Dual-Instance Work/Home Physical Isolation + Multi-Channel Plug-and-Play + 3-OS Deploy & Skills", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("boots physically isolated work (Feishu) and home (Telegram) instances simultaneously with zero cross-bleed, verified doctor --sync, 3-OS deploy templates, and built-in skills", async () => {
    const baseDir = join(tmpdir(), `nous-e2e-p4-${Date.now()}`);
    cleanups.push(() =>
      rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }),
    );

    const workProfile = buildDefaultProfileConfig("work", { baseDir });
    const homeProfile = buildDefaultProfileConfig("home", { baseDir });
    expect(assertProfilesPhysicallyIsolated([workProfile, homeProfile])).toEqual({
      isolated: true,
      violations: [],
    });

    // 1. Start TWO completely isolated Hub + NodeAgent instances side by side:
    //    - `work` Hub attaches Feishu plugin
    //    - `home` Hub attaches Telegram plugin (zero core-engine platform conditionals!)
    const workHub = new HubServer({
      dbPath: workProfile.paths.dbPath,
      artifactDir: workProfile.paths.artifactDir,
      knowledgeDir: workProfile.paths.knowledgeDir,
      nonOwnerMode: workProfile.channels.nonOwnerMode,
      outboxPollMs: 25,
    });
    const workInfo = await workHub.start();
    cleanups.push(() => workHub.stop());

    const homeHub = new HubServer({
      dbPath: homeProfile.paths.dbPath,
      artifactDir: homeProfile.paths.artifactDir,
      knowledgeDir: homeProfile.paths.knowledgeDir,
      nonOwnerMode: homeProfile.channels.nonOwnerMode,
      outboxPollMs: 25,
    });
    const homeInfo = await homeHub.start();
    cleanups.push(() => homeHub.stop());

    expect(workInfo.port).not.toBe(homeInfo.port);

    // Plug Feishu into workHub and Telegram into homeHub — verifying zero core-engine coupling
    workHub.registerChannel(
      new FeishuChannelAdapter({
        ownerOpenIds: ["ou_work_owner"],
        transport: {
          start: async () => undefined,
          stop: async () => undefined,
          sendInteractiveCard: async () => ({ messageId: "om_work_1" }),
          patchInteractiveCard: async () => undefined,
          deleteMessage: async () => undefined,
          downloadResource: async () => ({ data: Buffer.from(""), mimeType: "application/octet-stream" }),
        },
      }),
    );
    homeHub.registerChannel(
      new TelegramChannelAdapter({
        ownerUserIds: ["90001"],
        transport: {
          start: async () => undefined,
          stop: async () => undefined,
          sendMessage: async () => ({ messageId: "1001:1" }),
          editMessage: async () => undefined,
          deleteMessage: async () => undefined,
        },
      }),
    );
    await workHub.channels.startAll();
    await homeHub.channels.startAll();

    const workAgent = new NodeAgent({
      nodeId: workProfile.node.nodeId,
      hubWsUrl: workInfo.wsNodeUrl,
      keyDir: workProfile.paths.keysDir,
    });
    await workAgent.start();
    cleanups.push(() => workAgent.stop());

    const homeAgent = new NodeAgent({
      nodeId: homeProfile.node.nodeId,
      hubWsUrl: homeInfo.wsNodeUrl,
      keyDir: homeProfile.paths.keysDir,
    });
    await homeAgent.start();
    cleanups.push(() => homeAgent.stop());

    // Create distinct bots and confirm ZERO data bleed across work <-> home Hubs!
    workHub.orchestrator.createBot({
      name: "corp-ci-bot",
      defaultNodeId: workProfile.node.nodeId,
      defaultProvider: "codex-acp",
      defaultModel: "m-work",
      homeDir: workProfile.paths.rootDir,
    });
    homeHub.orchestrator.createBot({
      name: "personal-research-bot",
      defaultNodeId: homeProfile.node.nodeId,
      defaultProvider: "claude-acp",
      defaultModel: "m-home",
      homeDir: homeProfile.paths.rootDir,
    });

    expect(workHub.apiToken).not.toBe(homeHub.apiToken);
    // Cross-instance API token isolation: home token MUST be rejected by work Hub
    const crossAuth = await fetch(`${workInfo.baseUrl}/api/v1/bots`, {
      headers: { authorization: `Bearer ${homeHub.apiToken}` },
    });
    expect(crossAuth.status).toBe(401);

    const workBots = (await (
      await fetch(`${workInfo.baseUrl}/api/v1/bots`, {
        headers: { authorization: `Bearer ${workHub.apiToken}` },
      })
    ).json()) as {
      bots: Array<{ name: string }>;
    };
    const homeBots = (await (
      await fetch(`${homeInfo.baseUrl}/api/v1/bots`, {
        headers: { authorization: `Bearer ${homeHub.apiToken}` },
      })
    ).json()) as {
      bots: Array<{ name: string }>;
    };
    expect(workBots.bots.map((b) => b.name)).toEqual(["corp-ci-bot"]);
    expect(homeBots.bots.map((b) => b.name)).toEqual(["personal-research-bot"]);

    // Verify independent Ed25519 key files & independent SQLite DBs exist in disjoint directories
    expect(existsSync(workProfile.paths.dbPath)).toBe(true);
    expect(existsSync(homeProfile.paths.dbPath)).toBe(true);
    expect(workProfile.paths.dbPath).not.toBe(homeProfile.paths.dbPath);

    // 2. Verify doctor --sync dry-run against repository binary-manifest.json
    const syncPlan = await syncManifestDependencies({
      manifestPath: join(REPO_ROOT, "binary-manifest.json"),
      dryRun: true,
    });
    expect(syncPlan.allSynced).toBe(true);
    expect(syncPlan.doctor.healthy).toBe(true);

    // 3. Verify 3-OS deployment templates enforce non-root / Aqua / InteractiveToken (never Session 0)
    const linuxUnit = readFileSync(join(REPO_ROOT, "deploy", "linux", "nous-hub@.service"), "utf-8");
    expect(linuxUnit).toContain("UMask=0077");
    expect(linuxUnit).toContain("NoNewPrivileges=true");

    const macosPlist = readFileSync(join(REPO_ROOT, "deploy", "macos", "dev.nous.agent.plist.tmpl"), "utf-8");
    expect(macosPlist).toContain("<string>Aqua</string>");

    const winXml = readFileSync(join(REPO_ROOT, "deploy", "windows", "nous-task.xml.tmpl"), "utf-8");
    expect(winXml).toContain("<LogonType>InteractiveToken</LogonType>");
    const winPs1 = readFileSync(join(REPO_ROOT, "deploy", "windows", "register-nous-task.ps1"), "utf-8");
    expect(winPs1).toContain("-LogonType Interactive");

    // 4. Verify mainstream single-entry `nous` skill (+ references/) and internal platform meta-skills parse cleanly
    const repoKnowledge = new KnowledgeRepository(REPO_ROOT);
    const skillIndex = repoKnowledge.listSkillIndex();
    const skillNames = skillIndex.map((s) => s.name);
    expect(skillNames).toContain("nous");
    expect(skillNames).toContain("skill-distiller");
    expect(skillNames).toContain("bot-architect");
    expect(existsSync(join(REPO_ROOT, "skills", "nous", "references", "browser.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "skills", "nous", "references", "pty.md"))).toBe(true);
  }, 25_000);
});
