import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowserActionNameSchema,
  BrowserTakeoverStatusSchema,
  DesktopCuaActionNameSchema,
} from "@nous/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli, startAllInOneRuntime, startHubRuntime } from "./index.js";
import { runLifecycleCommand, runLifecycleStatusCommand } from "./lifecycle.js";
import {
  buildConfiguredChannelAdapters,
  initProfile,
  loadCredentialsEnvFile,
  normalizeRemotePathInput,
  renderDeploymentArtifact,
  resolveNodeProviders,
  validateProfilesIsolation,
} from "./profiles.js";
import {
  installBundledSkills,
  listBundledSkills,
  readBundledSkill,
} from "./skill-installer.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "./skills-doc.js";

describe("@nous/cli", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("exposes version-bound skill manual and 100% Hub domain subcommands", () => {
    const cli = buildCli();
    const names = cli.commands.map((c) => c.name());

    for (const expected of [
      "doctor",
      "profile",
      "deploy",
      "node",
      "skills",
      "schema",
      "hub",
      "all-in-one",
      "nodes",
      "bots",
      "session",
      "approve",
      "exec",
      "search",
      "knowledge",
      "drafts",
      "cron",
      "traces",
      "observatory",
      "timemachine",
      "worktree",
      "pty",
      "browser",
      "computer",
    ]) {
      expect(names).toContain(expected);
    }

    expect(CLI_SKILLS_MANUAL).toContain(`v${CLI_VERSION}`);
    expect(CLI_SKILLS_MANUAL).toContain("nous skills install");
    expect(CLI_SKILLS_MANUAL).toContain("nous browser lease");
    expect(CLI_SKILLS_MANUAL).toContain("nous computer capabilities");
    expect(CLI_SKILLS_MANUAL).toContain("nous pty list|run|read|write|kill");
    expect(CLI_SKILLS_MANUAL).toContain("nous worktree create|list|remove");
    expect(CLI_SKILLS_MANUAL).toContain("nous timemachine checkpoints|diff|rollback");
    expect(CLI_SKILLS_MANUAL).toContain("nous observatory status");
  });

  it("bundles single mainstream `nous` skill (+ references/) and installs only 1 top-level skill into external AI tools by default", () => {
    const skills = listBundledSkills();
    const names = skills.map((s) => s.name);
    expect(names).toEqual(["bot-architect", "nous", "plugin-builder", "skill-distiller"]);

    const nousSkill = skills.find((s) => s.name === "nous");
    expect(nousSkill?.scope).toBe("external_cli");
    expect(nousSkill?.references).toEqual([
      "references/browser.md",
      "references/computer.md",
      "references/cua-visual.md",
      "references/mobile.md",
      "references/ops.md",
      "references/plugins.md",
      "references/pty.md",
      "references/timemachine.md",
    ]);

    const core = readBundledSkill("nous");
    expect(core?.markdown).toContain("nous session send");
    expect(core?.markdown).toContain("references/browser.md");
    expect(core?.markdown).toContain("references/computer.md");

    const browserRef = readBundledSkill("nous/browser");
    expect(browserRef?.markdown).toContain("nous browser lease");
    const computerRef = readBundledSkill("nous/computer");
    expect(computerRef?.markdown).toContain("nous computer capabilities");

    const scratch = join(tmpdir(), `nous-skill-install-${Date.now()}`);
    const fakeHome = join(scratch, "home");
    const fakeProject = join(scratch, "project");
    dirs.push(scratch);

    // Default install: ONLY 1 top-level skill (`nous` + its `references/`), zero clutter!
    const installed = installBundledSkills({
      target: "all",
      homeDir: fakeHome,
      projectDir: fakeProject,
    });
    expect(installed.installedDirs).toHaveLength(5);
    expect(installed.skills).toEqual(["nous"]);
    expect(existsSync(join(fakeHome, ".claude", "skills", "nous", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "nous", "references", "browser.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "nous", "references", "computer.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".codex", "skills", "nous", "references", "pty.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".gemini", "antigravity", "skills", "nous", "references", "timemachine.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".cursor", "skills", "nous", "references", "ops.md"))).toBe(true);
    expect(existsSync(join(fakeProject, ".agents", "skills", "nous", "SKILL.md"))).toBe(true);
    // Internal meta-skills NOT installed by default
    expect(existsSync(join(fakeHome, ".claude", "skills", "bot-architect", "SKILL.md"))).toBe(false);
    expect(
      readFileSync(join(fakeHome, ".claude", "skills", "nous", "SKILL.md"), "utf-8"),
    ).toContain("name: nous");

    // Opt-in `--include-meta` installs internal platform meta-skills too
    const withMeta = installBundledSkills({
      target: "claude",
      includeMeta: true,
      homeDir: fakeHome,
    });
    expect(withMeta.skills).toEqual(["bot-architect", "nous", "plugin-builder", "skill-distiller"]);
    expect(existsSync(join(fakeHome, ".claude", "skills", "bot-architect", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "plugin-builder", "SKILL.md"))).toBe(true);

    const pluginBuilderSkill = readBundledSkill("plugin-builder");
    expect(pluginBuilderSkill?.markdown).toContain("nous_plugin_validate");
    expect(pluginBuilderSkill?.markdown).toContain("window.nous");
    expect(pluginBuilderSkill?.markdown).toContain("workstream.subtab");
    expect(pluginBuilderSkill?.markdown).toContain("sidebar.nav");
  });

  it("scaffolds physically isolated work/home instances and renders verified 3-OS deployment artifacts", () => {
    const baseDir = join(tmpdir(), `nous-cli-profiles-${Date.now()}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const home = initProfile({ profile: "home", baseDir });

    expect(work.created).toBe(true);
    expect(home.created).toBe(true);
    expect(existsSync(work.profile.paths.credentialsFile)).toBe(true);
    expect(existsSync(home.profile.paths.credentialsFile)).toBe(true);
    expect(existsSync(join(work.profile.paths.knowledgeDir, "SOUL.md"))).toBe(true);
    expect(existsSync(join(home.profile.paths.knowledgeDir, "INVARIANTS.md"))).toBe(true);

    if (process.platform !== "win32") {
      // Credentials template MUST be 0600 on Unix
      expect(statSync(work.profile.paths.credentialsFile).mode & 0o777).toBe(0o600);
      expect(statSync(home.profile.paths.credentialsFile).mode & 0o777).toBe(0o600);
    }

    const report = validateProfilesIsolation(["work", "home"], baseDir);
    expect(report.isolated).toBe(true);
    expect(report.violations).toEqual([]);

    // Render and assert all 3 OS daemon invariants (never bare `"nous"` passed to node!)
    const linux = renderDeploymentArtifact({ profile: work.profile, os: "linux", role: "hub" });
    expect(linux.content).toContain("UMask=0077");
    expect(linux.content).toContain("WantedBy=default.target");
    expect(linux.content).toContain("--profile work");
    expect(linux.content).toContain("index.js");
    expect(linux.content).not.toMatch(/ExecStart=\S+\s+nous\s+/);

    const macos = renderDeploymentArtifact({ profile: home.profile, os: "macos", role: "all-in-one" });
    expect(macos.content).toContain("<string>Aqua</string>");
    expect(macos.content).toContain("<string>dev.nous.home.all-in-one</string>");
    expect(macos.content).toContain("index.js");
    expect(macos.content).not.toContain("<string>nous</string>");

    const windows = renderDeploymentArtifact({ profile: work.profile, os: "windows", role: "node" });
    expect(windows.content).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(windows.content).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(windows.content).not.toContain("Session 0");
    expect(windows.content).toContain("index.js");
    expect(windows.content).not.toContain('<Arguments>"nous"');

    // Fix 3: Windows fnm_multishells detection -> resolves persistent node.exe or warns loudly
    const winFnmResolved = renderDeploymentArtifact({
      profile: work.profile,
      os: "windows",
      role: "node",
      nodeBin: "C:\\Users\\dev\\AppData\\Local\\fnm_multishells\\12345_170000\\node.exe",
      cliEntry: "C:\\nous\\apps\\cli\\dist\\index.js",
      env: { FNM_DIR: "C:\\Users\\dev\\AppData\\Roaming\\fnm" },
      exists: (p) => p.endsWith("\\aliases\\default\\node.exe"),
    });
    expect(winFnmResolved.content).toContain(
      "<Command>C:\\Users\\dev\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe</Command>",
    );
    expect(winFnmResolved.content).toContain('<Arguments>"C:\\nous\\apps\\cli\\dist\\index.js" node start --profile work</Arguments>');
    expect(winFnmResolved.warnings.length).toBe(1);

    const winFnmWarn = renderDeploymentArtifact({
      profile: work.profile,
      os: "windows",
      role: "node",
      nodeBin: "C:\\Users\\dev\\AppData\\Local\\fnm_multishells\\99999_170000\\node.exe",
      env: {},
      exists: () => false,
    });
    expect(winFnmWarn.warnings.some((w) => w.includes("--node-bin"))).toBe(true);

    // Verify work and home profiles generate distinct NOUS_API_TOKEN values in 0600 credentials.env
    const workCreds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);
    const homeCreds = loadCredentialsEnvFile(home.profile.paths.credentialsFile);
    expect(workCreds.NOUS_API_TOKEN).toMatch(/^nous_[a-f0-9]{48}$/);
    expect(homeCreds.NOUS_API_TOKEN).toMatch(/^nous_[a-f0-9]{48}$/);
    expect(workCreds.NOUS_API_TOKEN).not.toBe(homeCreds.NOUS_API_TOKEN);
  });

  it("wires real ACP providers, 0600 credentials auth, and optional declarative channels in startAllInOneRuntime", async () => {
    const baseDir = join(tmpdir(), `nous-cli-aio-${Date.now()}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const creds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);
    expect(creds.NOUS_API_TOKEN).toBeTruthy();

    // 1. Default profile (zero declarative channel instances -> zero channels registered, zero intrusion)
    const runtime = await startAllInOneRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
      lookupExecutable: (name) => {
        if (name === "agy") return "/opt/bin/agy";
        if (name === "codex-acp") return "/opt/bin/codex-acp";
        return null;
      },
      customProviders: [{ id: "local-mock", command: process.execPath, args: ["-v"] }],
    });

    try {
      expect(runtime.channelsRegistered).toEqual([]);
      expect(runtime.providers).toEqual(["agy-acp", "codex-acp", "local-mock"]);

      // Unauthenticated GET /api/v1/nodes -> 401
      const unauth = await fetch(`${runtime.info.baseUrl}/api/v1/nodes`);
      expect(unauth.status).toBe(401);

      // Authenticated with 0600 credentials.env NOUS_API_TOKEN -> 200 with real ACP providers!
      const authed = await fetch(`${runtime.info.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${creds.NOUS_API_TOKEN}` },
      });
      expect(authed.status).toBe(200);
      const body = (await authed.json()) as {
        nodes: Array<{ id: string; capabilities: { acpProviders: string[] } }>;
      };
      expect(body.nodes).toHaveLength(1);
      expect(body.nodes[0]?.capabilities.acpProviders).toEqual([
        "agy-acp",
        "codex-acp",
        "local-mock",
      ]);
    } finally {
      await runtime.stop();
    }

    // 2. Declarative channel instance wiring: enabled webhook loads cleanly when secret exists
    const profileWithWebhook = {
      ...work.profile,
      channels: {
        ...work.profile.channels,
        instances: [
          {
            id: "wh-ops",
            kind: "webhook" as const,
            enabled: true,
            webhookSecretEnv: "OPS_WEBHOOK_SECRET",
            ownerIds: ["ops-bot"],
          },
          {
            id: "feishu-unconfigured",
            kind: "feishu" as const,
            enabled: true,
            ownerIds: [],
          },
        ],
      },
    };
    const built = buildConfiguredChannelAdapters(profileWithWebhook, {
      OPS_WEBHOOK_SECRET: "whsec-test-123",
    });
    expect(built.adapters.map((a) => a.id)).toEqual(["wh-ops"]);
    expect(built.skipped).toEqual([
      { id: "feishu-unconfigured", reason: "missing_feishu_credentials" },
    ]);
  }, 15_000);

  it("PR #13: preserves cross-OS remote paths, injects channel artifactBridge, connects all-in-one on 0.0.0.0, persists HMAC cookies across restart, and warns on cross-OS deploy render", async () => {
    // 1. P0-4: normalizeRemotePathInput preserves POSIX, Windows, and UNC remote paths verbatim
    expect(normalizeRemotePathInput("D:\\Work\\repo")).toBe("D:\\Work\\repo");
    expect(normalizeRemotePathInput("C:/Users/dev/project")).toBe("C:/Users/dev/project");
    expect(normalizeRemotePathInput("\\\\fileserver\\share\\repo")).toBe("\\\\fileserver\\share\\repo");
    expect(normalizeRemotePathInput("/data/remote/repo")).toBe("/data/remote/repo");
    expect(normalizeRemotePathInput("./local-sub", "/tmp/base")).toContain("local-sub");

    const baseDir = join(tmpdir(), `nous-cli-pr13-${Date.now()}`);
    dirs.push(baseDir);
    const work = initProfile({ profile: "work", baseDir });
    const creds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);
    expect(creds.NOUS_HMAC_SECRET).toMatch(/^[a-f0-9]{64}$/);

    // 2. P1-4: Cross-OS deploy render warns explicitly and never leaks host-OS paths into target artifacts
    const crossLinux = renderDeploymentArtifact({
      profile: work.profile,
      os: "linux",
      role: "hub",
      hostPlatform: "win32",
    });
    expect(crossLinux.warnings.length).toBeGreaterThanOrEqual(2);
    expect(crossLinux.content).toContain("ExecStart=/usr/bin/node /opt/nous/apps/cli/dist/index.js");
    expect(crossLinux.content).toContain("WorkingDirectory=%h/.nous-profiles/work");
    expect(crossLinux.content).toContain("EnvironmentFile=-%h/.nous-profiles/work/secrets/credentials.env");
    expect(crossLinux.content).not.toContain("C:\\");

    const crossWin = renderDeploymentArtifact({
      profile: work.profile,
      os: "windows",
      role: "node",
      hostPlatform: "linux",
    });
    expect(crossWin.warnings.length).toBeGreaterThanOrEqual(2);
    expect(crossWin.content).toContain("<Command>node.exe</Command>");
    expect(crossWin.content).toContain("<WorkingDirectory>%USERPROFILE%\\.nous-profiles\\work</WorkingDirectory>");
    expect(crossWin.content).not.toContain("/tmp/");

    // 3. P0-1: startAllInOneRuntime bound on 0.0.0.0 dials local 127.0.0.1 cleanly (never ws://0.0.0.0)
    const aio = await startAllInOneRuntime({
      profile: "work",
      profilesRoot: baseDir,
      host: "0.0.0.0",
      port: 0,
      publicBaseUrl: "http://198.51.100.55:8787",
      lookupExecutable: () => null,
    });
    try {
      expect(aio.info.baseUrl).toBe("http://198.51.100.55:8787");
      expect(aio.info.localWsNodeUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ws\/node$/);
      expect(aio.hub.isNodeConnected(aio.nodeId)).toBe(true);
    } finally {
      await aio.stop();
    }

    // 4. P1-3 & P0-4: Persistent NOUS_HMAC_SECRET keeps HttpOnly session cookie valid across Hub restart,
    // and HubServer.createChannelArtifactBridge() binds end-to-end upload/download into configured Feishu/Telegram adapters
    const hub1 = await startHubRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
    });
    let sessionCookieHeader = "";
    try {
      const loginRes = await fetch(`${hub1.info.baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: creds.NOUS_API_TOKEN }),
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      sessionCookieHeader = setCookie.split(";")[0] ?? "";
      expect(sessionCookieHeader).toContain("nous_session=");

      // Verify channel artifactBridge injection into Feishu & Telegram adapters
      const bridge = hub1.hub.createChannelArtifactBridge();
      const profileWithChannels = {
        ...work.profile,
        channels: {
          ...work.profile.channels,
          instances: [
            {
              id: "fs-prod",
              kind: "feishu" as const,
              enabled: true,
              ownerIds: ["ou_owner"],
            },
            {
              id: "tg-prod",
              kind: "telegram" as const,
              enabled: true,
              ownerIds: ["12345"],
            },
          ],
        },
      };
      const builtChannels = buildConfiguredChannelAdapters(
        profileWithChannels,
        {
          FEISHU_APP_ID: "cli_test",
          FEISHU_APP_SECRET: "sec_test",
          TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
        },
        bridge,
      );
      expect(builtChannels.adapters.map((a) => a.id)).toEqual(["fs-prod", "tg-prod"]);
      for (const adapter of builtChannels.adapters) {
        const injected = (adapter as unknown as { artifactBridge?: typeof bridge }).artifactBridge;
        expect(injected).toBe(bridge);
      }

      const uploaded = await bridge.upload({
        data: Buffer.from("channel-media-payload"),
        mimeType: "image/png",
      });
      const downloaded = await bridge.download(uploaded.artifactId);
      expect(downloaded.data.toString("utf-8")).toBe("channel-media-payload");
      expect(downloaded.mimeType).toBe("image/png");
    } finally {
      await hub1.hub.stop();
    }

    // Restart Hub on the SAME profile -> old HttpOnly cookie MUST still authenticate!
    const hub2 = await startHubRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
    });
    try {
      const checkRes = await fetch(`${hub2.info.baseUrl}/api/v1/auth/status`, {
        headers: { cookie: sessionCookieHeader },
      });
      expect(checkRes.status).toBe(200);
    } finally {
      await hub2.hub.stop();
    }

    // Verify credentials file untouched & still contains NOUS_HMAC_SECRET (and no corrupted lines)
    writeFileSync(join(baseDir, "marker.txt"), "ok", "utf-8");

    // 5. P0-1: profile.hub.defaultUseSandbox defaults to false and honors explicit profile override
    expect(work.profile.hub.defaultUseSandbox).toBe(false);
    expect(work.profile.node.sandbox).toEqual({ allowedDomains: [], allowWriteDirs: [] });
    const profileJsonPath = join(work.profile.paths.rootDir, "profile.json");
    const updatedProfile = {
      ...work.profile,
      hub: { ...work.profile.hub, defaultUseSandbox: true },
      node: {
        ...work.profile.node,
        sandbox: {
          allowedDomains: ["api.openai.com"],
          allowWriteDirs: [join(baseDir, "extra-cache")],
        },
      },
    };
    writeFileSync(profileJsonPath, JSON.stringify(updatedProfile, null, 2), "utf-8");
    const hubWithSandbox = await startHubRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
    });
    try {
      expect(hubWithSandbox.hub.defaultUseSandboxEnabled).toBe(true);
    } finally {
      await hubWithSandbox.hub.stop();
    }
  }, 20_000);

  it("PR #15 P0-1/P0-2/P1-3/P2-1/P2-3: renders Restart=always & KeepAlive=true daemons, exposes update/tail/timezone CLI subcommands, and forwards acpPermissionPolicy to providers", () => {
    const baseDir = join(tmpdir(), `nous-cli-pr15-${Date.now()}`);
    dirs.push(baseDir);

    // 1. P0-1: Linux systemd uses Restart=always; macOS LaunchAgent uses KeepAlive=<true/>
    const work = initProfile({ profile: "work", baseDir });
    const linuxNode = renderDeploymentArtifact({ profile: work.profile, os: "linux", role: "node" });
    expect(linuxNode.content).toContain("Restart=always");
    expect(linuxNode.content).not.toContain("Restart=on-failure");

    const macNode = renderDeploymentArtifact({ profile: work.profile, os: "macos", role: "node" });
    expect(macNode.content).toContain("<key>KeepAlive</key>\n  <true/>");

    // 2. [BE-P0-2] profile.node.acpPermissionPolicy = "bypass" defers --dangerously-skip-permissions
    //    into cliBypassArgs (never shared args) so L0 sessions cannot inherit CLI bypass
    const bypassProfile = {
      ...work.profile,
      node: {
        ...work.profile.node,
        acpPermissionPolicy: "bypass" as const,
      },
    };
    const providers = resolveNodeProviders(bypassProfile, {
      lookupExecutable: (name) => (name === "agy" ? "/opt/bin/agy" : null),
    });
    expect(providers[0]?.id).toBe("agy-acp");
    expect(providers[0]?.args).not.toContain("--dangerously-skip-permissions");
    expect(providers[0]?.acpPermissionPolicy).toBe("bypass");
    expect(providers[0]?.cliBypassArgs).toContain("--dangerously-skip-permissions");

    // 2b. profile.node.providers turnInactivityTimeoutMs & backgroundTaskHeartbeatMaxMs propagate via resolveNodeProviders
    const tunedTimeoutProfile = {
      ...work.profile,
      node: {
        ...work.profile.node,
        providers: [
          {
            id: "agy-acp",
            command: "/opt/bin/agy",
            args: ["acp"],
            allowlistEnvKeys: [],
            extraEnv: {},
            turnInactivityTimeoutMs: 600_000,
            backgroundTaskHeartbeatMaxMs: 2_400_000,
          },
        ],
      },
    };
    const tunedProviders = resolveNodeProviders(tunedTimeoutProfile, {
      lookupExecutable: () => null,
    });
    expect(tunedProviders[0]?.id).toBe("agy-acp");
    expect(tunedProviders[0]?.turnInactivityTimeoutMs).toBe(600_000);
    expect(tunedProviders[0]?.backgroundTaskHeartbeatMaxMs).toBe(2_400_000);

    // 3. P1-1/P1-3/P2-1/P2-3: verify new subcommands and flags are registered in CLI + skills manual
    const cli = buildCli();
    const botsSub = cli.commands.find((c) => c.name() === "bots")?.commands.map((c) => c.name()) ?? [];
    expect(botsSub).toContain("update");
    const sessSub = cli.commands.find((c) => c.name() === "session")?.commands.map((c) => c.name()) ?? [];
    expect(sessSub).toContain("update");
    const cronSub = cli.commands.find((c) => c.name() === "cron")?.commands.map((c) => c.name()) ?? [];
    expect(cronSub).toContain("update");

    const execCmd = cli.commands.find((c) => c.name() === "exec");
    const execFlags = execCmd?.options.map((o) => o.long) ?? [];
    expect(execFlags).toContain("--sandbox");
    expect(execFlags).toContain("--no-sandbox");

    expect(CLI_VERSION).toBe("0.9.0");
    expect(CLI_SKILLS_MANUAL).toContain("nous bots update");
    expect(CLI_SKILLS_MANUAL).toContain("--timezone <IANA>");
    expect(CLI_SKILLS_MANUAL).toContain("--tail <n>");
  });

  it("Phase 3.1: registers workstreams command group, enhanced bot/session/search/draft flags, schema metadata, and bundled docs", async () => {
    const cli = buildCli();
    const topNames = cli.commands.map((c) => c.name());
    expect(topNames).toContain("workstreams");

    const wsCmd = cli.commands.find((c) => c.name() === "workstreams");
    expect(wsCmd?.aliases()).toContain("workstream");
    const wsSubNames = wsCmd?.commands.map((c) => c.name()) ?? [];
    for (const sub of [
      "list",
      "create",
      "get",
      "update",
      "delete",
      "search",
      "session",
      "doc",
      "archive-preview",
      "archive",
      "reopen",
    ]) {
      expect(wsSubNames).toContain(sub);
    }

    const docSubNames =
      wsCmd?.commands.find((c) => c.name() === "doc")?.commands.map((c) => c.name()) ?? [];
    expect(docSubNames).toEqual(expect.arrayContaining(["list", "read", "write", "delete"]));

    const optLongs = (cmd: { options: ReadonlyArray<{ long?: string }> } | undefined) =>
      cmd?.options.map((o) => o.long) ?? [];

    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "list"))).toContain("--status");
    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "create"))).toEqual(
      expect.arrayContaining(["--title", "--coordinator", "--brief", "--brief-file", "--tags"]),
    );
    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "update"))).toEqual(
      expect.arrayContaining(["--title", "--coordinator", "--brief", "--brief-file", "--tags"]),
    );
    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "search"))).toEqual(
      expect.arrayContaining(["--status", "--limit"]),
    );
    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "session"))).toEqual(
      expect.arrayContaining([
        "--bot",
        "--title",
        "--stage",
        "--context-mode",
        "--project",
        "--mode",
        "--branch",
        "--base-ref",
        "--worktree-path",
      ]),
    );
    expect(
      optLongs(
        wsCmd?.commands
          .find((c) => c.name() === "doc")
          ?.commands.find((c) => c.name() === "write"),
      ),
    ).toEqual(expect.arrayContaining(["--title", "--content", "--file"]));
    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "archive"))).toEqual(
      expect.arrayContaining([
        "--summary",
        "--summary-file",
        "--keep-sessions",
        "--cancel-running",
        "--remove-worktrees",
        "--force-worktrees",
      ]),
    );
    expect(optLongs(wsCmd?.commands.find((c) => c.name() === "reopen"))).toContain(
      "--restore-sessions",
    );

    const botsCmd = cli.commands.find((c) => c.name() === "bots");
    expect(optLongs(botsCmd?.commands.find((c) => c.name() === "create"))).toEqual(
      expect.arrayContaining(["--description", "--default-project"]),
    );
    expect(optLongs(botsCmd?.commands.find((c) => c.name() === "update"))).toEqual(
      expect.arrayContaining(["--description", "--default-project"]),
    );

    const draftsCmd = cli.commands.find((c) => c.name() === "drafts");
    expect(optLongs(draftsCmd?.commands.find((c) => c.name() === "approve"))).toContain("--scope");

    const sessCmd = cli.commands.find((c) => c.name() === "session");
    expect(optLongs(sessCmd?.commands.find((c) => c.name() === "update"))).toEqual(
      expect.arrayContaining(["--workstream", "--stage", "--context-mode"]),
    );

    const searchCmd = cli.commands.find((c) => c.name() === "search");
    expect(optLongs(searchCmd)).toEqual(
      expect.arrayContaining(["--bot", "--workstream", "--no-archived", "--limit"]),
    );

    // `nous schema` lists `workstreams`
    const schemaLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      schemaLines.push(String(msg ?? ""));
    });
    try {
      await buildCli().parseAsync(["node", "nous", "schema"]);
    } finally {
      logSpy.mockRestore();
    }
    const schemaOut = JSON.parse(schemaLines.join("\n")) as { commands: string[] };
    expect(schemaOut.commands).toContain("workstreams");

    // Bundled CLI manual & ops skill reference stay in sync
    expect(CLI_SKILLS_MANUAL).toContain("nous workstreams list");
    expect(CLI_SKILLS_MANUAL).toContain("nous workstreams doc write");
    expect(CLI_SKILLS_MANUAL).toContain("nous workstreams archive-preview");
    expect(CLI_SKILLS_MANUAL).toContain("nous drafts approve <draftId> [--scope bot|global]");
    expect(CLI_SKILLS_MANUAL).toContain("--default-project");
    expect(CLI_SKILLS_MANUAL).toContain("SessionPermissionMode");

    const opsRef = readBundledSkill("nous/ops");
    expect(opsRef?.markdown).toContain("nous workstreams create");
    expect(opsRef?.markdown).toContain("nous workstreams archive-preview");
    expect(opsRef?.markdown).toContain("nous drafts approve <draftId> [--scope bot|global]");
    expect(opsRef?.markdown).toContain("SessionPermissionMode");
  });

  it("Phase 3.1: executes workstreams lifecycle, bots/session/search enhancements, and drafts approve --scope against an in-process HubServer", async () => {
    const baseDir = join(tmpdir(), `nous-cli-workstreams-${Date.now()}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const creds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);
    const token = creds.NOUS_API_TOKEN!;

    const started = await startHubRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
    });

    const runCliJson = async <T = Record<string, unknown>>(args: string[]): Promise<T> => {
      const captured: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        captured.push(String(msg ?? ""));
      });
      try {
        await buildCli().parseAsync([
          "node",
          "nous",
          "--hub",
          started.info.baseUrl,
          "--token",
          token,
          ...args,
          "--json",
        ]);
      } finally {
        spy.mockRestore();
      }
      return JSON.parse(captured.join("\n")) as T;
    };

    try {
      // Seed node + project in Hub
      started.hub.orchestrator.upsertNode({
        id: "node-cli-test",
        name: "CLI Test Node",
        platform:
          process.platform === "win32"
            ? "win32"
            : process.platform === "darwin"
              ? "darwin"
              : "linux",
        arch: process.arch === "arm64" ? "arm64" : "x64",
        publicKey: "pub-cli-test",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [baseDir],
        status: "online",
      });

      const projRes = await runCliJson<{ project: { id: string } }>([
        "projects",
        "add",
        "--name",
        "core-repo",
        "--node",
        "node-cli-test",
        "--repo",
        join(baseDir, "repo-a"),
      ]);
      const projectId = projRes.project.id;

      // 1. Bots create/update with --description and --default-project
      const bot1Res = await runCliJson<{
        bot: { id: string; slug: string; description?: string; defaultProjectId?: string | null };
      }>([
        "bots",
        "create",
        "--name",
        "coord-bot",
        "--slug",
        "coord-bot",
        "--node",
        "node-cli-test",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        join(baseDir, "bots", "coord"),
        "--description",
        "Coordinates multi-repo workstreams",
        "--default-project",
        projectId,
        "--policy",
        "L1",
      ]);
      expect(bot1Res.bot.description).toBe("Coordinates multi-repo workstreams");
      expect(bot1Res.bot.defaultProjectId).toBe(projectId);

      const bot1Updated = await runCliJson<{
        bot: { id: string; description?: string; defaultProjectId?: string | null };
      }>([
        "bots",
        "update",
        bot1Res.bot.id,
        "--description",
        "Lead coordinator",
        "--default-project",
        "clear",
      ]);
      expect(bot1Updated.bot.description).toBe("Lead coordinator");
      expect(bot1Updated.bot.defaultProjectId ?? null).toBeNull();

      const bot2Res = await runCliJson<{ bot: { id: string } }>([
        "bots",
        "create",
        "--name",
        "review-bot",
        "--slug",
        "review-bot",
        "--node",
        "node-cli-test",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        join(baseDir, "bots", "review"),
        "--policy",
        "L0",
      ]);

      // 2. Workstreams create (via --brief-file), list, get, update
      const briefFile = join(baseDir, "brief.md");
      writeFileSync(briefFile, "# Goals\nShip v0.7.0 workstream CLI cleanly.", "utf-8");

      const createdWs = await runCliJson<{
        workstream: {
          id: string;
          title: string;
          coordinatorBotId?: string | null;
          briefMd: string;
          tags: string[];
          status: string;
        };
      }>([
        "workstreams",
        "create",
        "--title",
        "CLI Parity Rollout",
        "--coordinator",
        bot1Res.bot.id,
        "--brief-file",
        briefFile,
        "--tags",
        "cli,workstreams",
      ]);
      const wsId = createdWs.workstream.id;
      expect(createdWs.workstream.title).toBe("CLI Parity Rollout");
      expect(createdWs.workstream.coordinatorBotId).toBe(bot1Res.bot.id);
      expect(createdWs.workstream.briefMd).toContain("Ship v0.7.0 workstream CLI cleanly.");
      expect(createdWs.workstream.tags).toEqual(["cli", "workstreams"]);

      const listedActive = await runCliJson<{ workstreams: Array<{ id: string }> }>([
        "workstreams",
        "list",
        "--status",
        "active",
      ]);
      expect(listedActive.workstreams.map((w) => w.id)).toContain(wsId);

      const updatedWs = await runCliJson<{
        workstream: { title: string; coordinatorBotId?: string | null; tags: string[] };
      }>([
        "workstreams",
        "update",
        wsId,
        "--title",
        "CLI Parity Rollout v2",
        "--tags",
        "cli,docs",
      ]);
      expect(updatedWs.workstream.title).toBe("CLI Parity Rollout v2");
      expect(updatedWs.workstream.tags).toEqual(["cli", "docs"]);

      // 3. Workstream docs write (--file), list, read, delete
      const docFile = join(baseDir, "api-contract.md");
      writeFileSync(docFile, "## Endpoints\n- GET /api/v1/workstreams\n", "utf-8");

      const docWrite = await runCliJson<{ doc: { slug: string; title: string; contentMd: string } }>([
        "workstreams",
        "doc",
        "write",
        wsId,
        "api-contract",
        "--title",
        "API Contract",
        "--file",
        docFile,
      ]);
      expect(docWrite.doc.slug).toBe("api-contract");
      expect(docWrite.doc.contentMd).toContain("GET /api/v1/workstreams");

      const docList = await runCliJson<{ docs: Array<{ slug: string }> }>([
        "workstreams",
        "doc",
        "list",
        wsId,
      ]);
      expect(docList.docs.map((d) => d.slug)).toEqual(["api-contract"]);

      const docRead = await runCliJson<{ doc: { slug: string; title: string } }>([
        "workstreams",
        "doc",
        "read",
        wsId,
        "api-contract",
      ]);
      expect(docRead.doc.title).toBe("API Contract");

      // 4. Staged session creation + session update (--workstream / --stage / --context-mode)
      const wsSess = await runCliJson<{
        session: {
          id: string;
          botId: string;
          workstreamId?: string | null;
          stageTag?: string | null;
          contextMode?: string;
        };
      }>([
        "workstreams",
        "session",
        wsId,
        "--bot",
        bot1Res.bot.id,
        "--title",
        "Review Stage",
        "--stage",
        "review",
        "--context-mode",
        "minimal",
      ]);
      const sess1Id = wsSess.session.id;
      expect(wsSess.session.workstreamId).toBe(wsId);
      expect(wsSess.session.stageTag).toBe("review");
      expect(wsSess.session.contextMode).toBe("minimal");

      const sessUpdated = await runCliJson<{
        session: { workstreamId?: string | null; stageTag?: string | null; contextMode?: string };
      }>([
        "session",
        "update",
        "--session",
        sess1Id,
        "--stage",
        "bugfix",
        "--context-mode",
        "standard",
      ]);
      expect(sessUpdated.session.stageTag).toBe("bugfix");
      expect(sessUpdated.session.contextMode).toBe("standard");

      const sessCleared = await runCliJson<{
        session: { workstreamId?: string | null; stageTag?: string | null };
      }>([
        "session",
        "update",
        "--session",
        sess1Id,
        "--workstream",
        "clear",
        "--stage",
        "clear",
      ]);
      expect(sessCleared.session.workstreamId ?? null).toBeNull();
      expect(sessCleared.session.stageTag ?? null).toBeNull();

      // Re-attach session to workstream for archive/search checks
      await runCliJson([
        "session",
        "update",
        "--session",
        sess1Id,
        "--workstream",
        wsId,
        "--stage",
        "dev",
      ]);

      const wsDetail = await runCliJson<{
        workstream: { id: string };
        docs: Array<{ slug: string }>;
        sessions: Array<{ id: string }>;
      }>(["workstreams", "get", wsId]);
      expect(wsDetail.docs.map((d) => d.slug)).toEqual(["api-contract"]);
      expect(wsDetail.sessions.map((s) => s.id)).toContain(sess1Id);

      // 5. Scoped `nous search` (--bot, --workstream, --no-archived)
      const freeSess = await runCliJson<{ session: { id: string } }>([
        "session",
        "create",
        "--bot",
        bot2Res.bot.id,
        "--title",
        "Standalone Review",
      ]);
      const t1 = started.hub.orchestrator.submitTurn({
        callerId: "cli-test",
        requestId: "req-search-1",
        sessionId: sess1Id,
        userPrompt: "Investigate QuantumMarkerToken inside workstream",
      });
      started.hub.orchestrator.ingestTurnEvent({
        sessionId: sess1Id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "done", finalText: "Resolved QuantumMarkerToken" },
      });
      const t2 = started.hub.orchestrator.submitTurn({
        callerId: "cli-test",
        requestId: "req-search-2",
        sessionId: freeSess.session.id,
        userPrompt: "Check QuantumMarkerToken in standalone bot2",
      });
      started.hub.orchestrator.ingestTurnEvent({
        sessionId: freeSess.session.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "done", finalText: "Confirmed QuantumMarkerToken" },
      });

      const searchByBot = await runCliJson<{ hits: Array<{ sessionId: string }> }>([
        "search",
        "QuantumMarkerToken",
        "--bot",
        bot1Res.bot.id,
      ]);
      expect([...new Set(searchByBot.hits.map((h) => h.sessionId))]).toEqual([sess1Id]);

      const searchByWs = await runCliJson<{ hits: Array<{ sessionId: string }> }>([
        "search",
        "QuantumMarkerToken",
        "--workstream",
        wsId,
      ]);
      expect([...new Set(searchByWs.hits.map((h) => h.sessionId))]).toEqual([sess1Id]);

      // 6. Archive preview -> archive -> cold search -> --no-archived search -> reopen -> doc delete -> ws delete
      const preview = await runCliJson<{
        activeSessionCount: number;
        suggestedClosureSummary: string;
      }>(["workstreams", "archive-preview", wsId]);
      expect(preview.activeSessionCount).toBe(1);
      expect(preview.suggestedClosureSummary).toContain("CLI Parity Rollout v2");

      const archived = await runCliJson<{
        workstream: { status: string; closureSummary?: string | null };
        archivedSessionIds: string[];
      }>([
        "workstreams",
        "archive",
        wsId,
        "--summary",
        "ClosureSnapshotAlpha completed with full CLI coverage",
      ]);
      expect(archived.workstream.status).toBe("archived");
      expect(archived.archivedSessionIds).toContain(sess1Id);

      // Archived session excluded when --no-archived is passed
      const searchNoArchived = await runCliJson<{ hits: Array<{ sessionId: string }> }>([
        "search",
        "QuantumMarkerToken",
        "--no-archived",
      ]);
      expect([...new Set(searchNoArchived.hits.map((h) => h.sessionId))]).toEqual([
        freeSess.session.id,
      ]);

      const wsSearch = await runCliJson<{ hits: Array<{ workstreamId: string; status: string }> }>([
        "workstreams",
        "search",
        "ClosureSnapshotAlpha",
        "--status",
        "archived",
        "--limit",
        "5",
      ]);
      expect(wsSearch.hits).toHaveLength(1);
      expect(wsSearch.hits[0]?.workstreamId).toBe(wsId);

      const reopened = await runCliJson<{
        workstream: { status: string };
        restoredSessionIds: string[];
      }>(["workstreams", "reopen", wsId, "--restore-sessions"]);
      expect(reopened.workstream.status).toBe("active");
      expect(reopened.restoredSessionIds).toContain(sess1Id);

      // 7. `nous drafts approve` default bot-private scope vs explicit `--scope global`
      const createDraft = async (name: string) => {
        const res = await fetch(`${started.info.baseUrl}/api/v1/drafts`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            kind: "skill",
            sourceSession: sess1Id,
            title: `Promote ${name}`,
            contentMd: `---\nname: ${name}\ndescription: Skill ${name} created by CLI test\n---\n\n# ${name}\n\nFollow standard checks.\n`,
          }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { draft: { id: string } };
        return body.draft.id;
      };

      const botDraftId = await createDraft("cli-private-skill");
      const botApproved = await runCliJson<{
        status: string;
        appliedScope?: string;
        targetBotSlug?: string | null;
      }>(["drafts", "approve", botDraftId]);
      expect(botApproved.status).toBe("applied");
      expect(botApproved.appliedScope).toBe("bot");
      expect(botApproved.targetBotSlug).toBe("coord-bot");
      expect(
        existsSync(
          join(work.profile.paths.knowledgeDir, "bots", "coord-bot", "skills", "cli-private-skill", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        existsSync(join(work.profile.paths.knowledgeDir, "global", "skills", "cli-private-skill", "SKILL.md")),
      ).toBe(false);

      const globalDraftId = await createDraft("cli-global-skill");
      const globalApproved = await runCliJson<{
        status: string;
        appliedScope?: string;
      }>(["drafts", "approve", globalDraftId, "--scope", "global"]);
      expect(globalApproved.status).toBe("applied");
      expect(globalApproved.appliedScope).toBe("global");
      expect(
        existsSync(join(work.profile.paths.knowledgeDir, "global", "skills", "cli-global-skill", "SKILL.md")),
      ).toBe(true);

      // Clean up doc & workstream via CLI
      const docDel = await runCliJson<{ deleted: boolean }>([
        "workstreams",
        "doc",
        "delete",
        wsId,
        "api-contract",
      ]);
      expect(docDel.deleted).toBe(true);

      const wsDel = await runCliJson<{ deleted: boolean }>(["workstreams", "delete", wsId]);
      expect(wsDel.deleted).toBe(true);
    } finally {
      await started.hub.stop();
    }
  }, 20_000);

  it("PR #19: supports --token-budget on bots create/update (0=unlimited, rejects negative/NaN), --allow-new-root on session send, and keeps skills docs in sync", async () => {
    const HOST_PLATFORM =
      process.platform === "win32"
        ? "win32"
        : process.platform === "darwin"
          ? "darwin"
          : "linux";

    // 1. Flag registration & bundled docs parity
    const cli = buildCli();
    const optLongs = (cmd: { options: ReadonlyArray<{ long?: string }> } | undefined) =>
      cmd?.options.map((o) => o.long) ?? [];
    const botsCmd = cli.commands.find((c) => c.name() === "bots");
    const sessCmd = cli.commands.find((c) => c.name() === "session");

    expect(optLongs(botsCmd?.commands.find((c) => c.name() === "create"))).toContain("--token-budget");
    expect(optLongs(botsCmd?.commands.find((c) => c.name() === "update"))).toContain("--token-budget");
    expect(optLongs(sessCmd?.commands.find((c) => c.name() === "send"))).toContain("--allow-new-root");

    expect(CLI_SKILLS_MANUAL).toContain("--token-budget <n>");
    expect(CLI_SKILLS_MANUAL).toContain("0.1x");
    expect(CLI_SKILLS_MANUAL).toContain("--allow-new-root");
    expect(CLI_SKILLS_MANUAL).toContain("ROOT_TOKEN_BUDGET_EXCEEDED");

    const opsRef = readBundledSkill("nous/ops");
    expect(opsRef?.markdown).toContain("--token-budget");
    expect(opsRef?.markdown).toContain("0.1x");
    expect(opsRef?.markdown).toContain("--allow-new-root");
    expect(opsRef?.markdown).toContain("ROOT_TOKEN_BUDGET_EXCEEDED");

    // 2. Client-side validation rejects negative, NaN, and non-integer --token-budget values
    for (const badVal of ["-1", "NaN", "not-a-number", "12.5"]) {
      await expect(
        buildCli().parseAsync([
          "node",
          "nous",
          "bots",
          "create",
          "--name",
          "bad-budget",
          "--node",
          "node-x",
          "--provider",
          "mock-acp",
          "--model",
          "mock-v1",
          "--home",
          "/tmp/bad",
          `--token-budget=${badVal}`,
        ]),
      ).rejects.toThrow(/Invalid --token-budget/);

      await expect(
        buildCli().parseAsync([
          "node",
          "nous",
          "bots",
          "update",
          "bot-x",
          `--token-budget=${badVal}`,
        ]),
      ).rejects.toThrow(/Invalid --token-budget/);
    }

    // 3. End-to-end CLI execution against an in-process HubServer
    const baseDir = join(tmpdir(), `nous-cli-pr19-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const creds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);
    const token = creds.NOUS_API_TOKEN!;

    const started = await startHubRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
    });

    const runCliJson = async <T = Record<string, unknown>>(args: string[]): Promise<T> => {
      const captured: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        captured.push(String(msg ?? ""));
      });
      try {
        await buildCli().parseAsync([
          "node",
          "nous",
          "--hub",
          started.info.baseUrl,
          "--token",
          token,
          ...args,
          "--json",
        ]);
      } finally {
        spy.mockRestore();
      }
      return JSON.parse(captured.join("\n")) as T;
    };

    try {
      started.hub.orchestrator.upsertNode({
        id: "node-cli-pr19",
        name: "CLI PR19 Node",
        platform: HOST_PLATFORM,
        arch: process.arch === "arm64" ? "arm64" : "x64",
        publicKey: "pub-cli-pr19",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [baseDir],
        status: "online",
      });

      // Create bot with --token-budget 0 (unlimited)
      const createdBot = await runCliJson<{
        bot: { id: string; tokenBudgetPerRoot: number };
      }>([
        "bots",
        "create",
        "--name",
        "budget-bot",
        "--node",
        "node-cli-pr19",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        join(baseDir, "bots", "budget-bot"),
        "--token-budget",
        "0",
      ]);
      expect(createdBot.bot.tokenBudgetPerRoot).toBe(0);

      // Update bot with --token-budget 15000000
      const updatedBot = await runCliJson<{
        bot: { id: string; tokenBudgetPerRoot: number };
      }>([
        "bots",
        "update",
        createdBot.bot.id,
        "--token-budget",
        "15000000",
      ]);
      expect(updatedBot.bot.tokenBudgetPerRoot).toBe(15_000_000);

      // Tighten budget to 100, exhaust session tokens, verify plain send fails and --allow-new-root rotates cleanly
      await runCliJson([
        "bots",
        "update",
        createdBot.bot.id,
        "--token-budget",
        "100",
      ]);

      const createdSess = await runCliJson<{ session: { id: string } }>([
        "session",
        "create",
        "--bot",
        createdBot.bot.id,
        "--title",
        "Budget Recovery Test",
      ]);
      const oldSessionId = createdSess.session.id;
      started.hub.orchestrator.upsertChannelBinding("mock-im", "chat-cli-budget", oldSessionId, {
        conversationKey: "chat-cli-budget",
      });
      started.hub.coreDb.db
        .prepare("UPDATE sessions SET total_input_tokens = 200, total_output_tokens = 50 WHERE id = ?")
        .run(oldSessionId);

      // Plain `nous session send` without --allow-new-root is rejected with ROOT_TOKEN_BUDGET_EXCEEDED
      await expect(
        runCliJson([
          "session",
          "send",
          "--session",
          oldSessionId,
          "--cwd",
          baseDir,
          "--prompt",
          "Should fail on exhausted budget",
          "--request-id",
          "req-cli-budget-fail",
        ]),
      ).rejects.toThrow(/ROOT_TOKEN_BUDGET_EXCEEDED/);

      // `nous session send --allow-new-root` rotates to a fresh root session & migrates IM channel binding
      const rotated = await runCliJson<{
        sessionId: string;
        rolledOverFrom?: string;
        newRootSessionId?: string;
      }>([
        "session",
        "send",
        "--session",
        oldSessionId,
        "--cwd",
        baseDir,
        "--prompt",
        "Continue in fresh root via CLI",
        "--allow-new-root",
        "--request-id",
        "req-cli-budget-rotate",
      ]);
      expect(rotated.rolledOverFrom).toBe(oldSessionId);
      expect(rotated.newRootSessionId).toBe(rotated.sessionId);
      expect(rotated.sessionId).not.toBe(oldSessionId);
      expect(
        started.hub.orchestrator.getChannelBinding("mock-im", "chat-cli-budget")?.sessionId,
      ).toBe(rotated.sessionId);
    } finally {
      await started.hub.stop();
    }
  }, 20_000);

  it("supports v0.7.2 CLI commands (nodes delete, workstreams phase/bind/generate-closure, observatory filters, jobs dismiss, approvals list, session get/before-seq) and skills docs parity", async () => {
    const HOST_PLATFORM =
      process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
    const baseDir = join(tmpdir(), `nous-cli-v072-${Date.now()}`);
    dirs.push(baseDir);

    const started = await startHubRuntime({
      dbPath: join(baseDir, "hub.sqlite"),
      port: 0,
    });

    const runCliJson = async <T = unknown>(args: string[]): Promise<T> => {
      const cli = buildCli();
      cli.exitOverride();
      const captured: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        captured.push(String(msg ?? ""));
      });
      try {
        await cli.parseAsync([
          "node",
          "nous",
          "--hub",
          started.info.baseUrl,
          "--token",
          started.hub.apiToken,
          "--json",
          ...args,
        ]);
      } finally {
        logSpy.mockRestore();
      }
      return JSON.parse(captured.join("\n")) as T;
    };

    try {
      expect(CLI_VERSION).toBe("0.9.0");
      expect(CLI_SKILLS_MANUAL).toContain("nous nodes dismiss-offline");
      expect(CLI_SKILLS_MANUAL).toContain("nous nodes delete");
      expect(CLI_SKILLS_MANUAL).toContain("nous workstreams bind");
      expect(CLI_SKILLS_MANUAL).toContain("nous workstreams trace");
      expect(CLI_SKILLS_MANUAL).toContain("nous traces get");
      expect(CLI_SKILLS_MANUAL).toContain("nous session rollover-chain");
      expect(CLI_SKILLS_MANUAL).toContain("nous observatory [--range today|24h|7d|30d|all]");
      const opsRef = readBundledSkill("nous/ops");
      expect(opsRef?.markdown).toContain("nous nodes dismiss-offline");
      expect(opsRef?.markdown).toContain("nous nodes delete");
      expect(opsRef?.markdown).toContain("nous workstreams bind");
      expect(opsRef?.markdown).toContain("nous workstreams trace");
      expect(opsRef?.markdown).toContain("nous traces get");
      expect(opsRef?.markdown).toContain("nous session rollover-chain");
      expect(opsRef?.markdown).toContain("nous observatory --range 7d");
      expect(opsRef?.markdown).toContain("today|24h|7d|30d|all");

      started.hub.orchestrator.upsertNode({
        id: "node-v072-main",
        name: "Main Node",
        platform: HOST_PLATFORM,
        arch: process.arch === "arm64" ? "arm64" : "x64",
        publicKey: "pub-main",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [baseDir],
        status: "online",
      });
      started.hub.orchestrator.upsertNode({
        id: "node-v072-stale",
        name: "Stale Offline Node",
        platform: HOST_PLATFORM,
        arch: "x64",
        publicKey: "pub-stale",
        capabilities: {
          acpProviders: [],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [baseDir],
        status: "offline",
      });

      const bot = started.hub.orchestrator.createBot({
        name: "cli-lead-bot",
        defaultNodeId: "node-v072-main",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: baseDir,
      });

      // 1. Workstreams create/update with --phase, bind --include-subtree, and generate-closure
      const createdWs = await runCliJson<{
        workstream: { id: string; phase: string; title: string };
      }>([
        "workstreams",
        "create",
        "--title",
        "v0.7.2 CLI Verification",
        "--phase",
        "planning",
        "--coordinator",
        bot.id,
        "--brief",
        "# Goals\n- Verify CLI phase & bind",
      ]);
      expect(createdWs.workstream.phase).toBe("planning");

      const updatedWs = await runCliJson<{ workstream: { phase: string } }>([
        "workstreams",
        "update",
        createdWs.workstream.id,
        "--phase",
        "verifying",
      ]);
      expect(updatedWs.workstream.phase).toBe("verifying");

      const parentSess = started.hub.orchestrator.createSession({ botId: bot.id, title: "Parent" });
      const childSess = started.hub.orchestrator.createSession({
        botId: bot.id,
        parentSessionId: parentSess.id,
        title: "Child",
      });

      const bound = await runCliJson<{ workstreamId: string; updatedSessionIds: string[] }>([
        "workstreams",
        "bind",
        createdWs.workstream.id,
        parentSess.id,
        "--include-subtree",
      ]);
      expect(bound.workstreamId).toBe(createdWs.workstream.id);
      expect(bound.updatedSessionIds).toContain(parentSess.id);
      expect(bound.updatedSessionIds).toContain(childSess.id);

      const closure = await runCliJson<{
        closureSummary: string;
        suggestedDrafts: unknown[];
      }>(["workstreams", "generate-closure", createdWs.workstream.id]);
      expect(closure.closureSummary).toContain("## 最终方案");

      // 2. Session get & before-seq pagination
      const sessInfo = await runCliJson<{ session: { id: string; latestPlan: unknown } }>([
        "session",
        "get",
        "--session",
        parentSess.id,
      ]);
      expect(sessInfo.session.id).toBe(parentSess.id);
      expect("latestPlan" in sessInfo.session).toBe(true);

      const evsPage = await runCliJson<{ events: unknown[]; hasMore: boolean }>([
        "session",
        "events",
        "--session",
        parentSess.id,
        "--before-seq",
        "999",
        "--limit",
        "10",
      ]);
      expect(evsPage.hasMore).toBe(false);

      // 3. Observatory direct & status subcommand with --range and --bot
      const obsDirect = await runCliJson<{
        filters?: { rangeHours?: number; botId?: string };
      }>(["observatory", "--range", "7d", "--bot", bot.id]);
      expect(obsDirect.filters?.rangeHours).toBe(168);
      expect(obsDirect.filters?.botId).toBe(bot.id);

      const obsStatus = await runCliJson<{
        filters?: { rangeHours?: number; botId?: string };
      }>(["observatory", "status", "--range", "24h", "--bot", bot.id]);
      expect(obsStatus.filters?.rangeHours).toBe(24);
      expect(obsStatus.filters?.botId).toBe(bot.id);

      // 4. Approvals list & jobs dismiss-failed
      const apprList = await runCliJson<{ approvals: unknown[] }>(["approvals", "list"]);
      expect(Array.isArray(apprList.approvals)).toBe(true);

      const rec = started.hub.orchestrator.submitTurn({
        callerId: "cli-test",
        requestId: "cli-fail-1",
        sessionId: parentSess.id,
        cwd: baseDir,
        userPrompt: "fail test",
      });
      started.hub.orchestrator.ingestTurnEvent({
        sessionId: parentSess.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "error", code: "ERR", message: "boom", retryable: false },
      });
      const dismissed = await runCliJson<{ ok: boolean; dismissedCount: number }>([
        "jobs",
        "dismiss-failed",
      ]);
      expect(dismissed.ok).toBe(true);
      expect(dismissed.dismissedCount).toBe(1);

      // 4b. Nodes dismiss-offline <offlineNodeId> + inbox filtering
      const inboxWithOffline = await runCliJson<{
        offlineNodes: Array<{ id: string }>;
        totalCount: number;
      }>(["inbox"]);
      expect(inboxWithOffline.offlineNodes.map((n) => n.id)).toContain("node-v072-stale");

      await expect(runCliJson(["nodes", "dismiss-offline", "node-v072-main"])).rejects.toThrow(
        /NODE_ONLINE/,
      );
      await expect(runCliJson(["nodes", "dismiss-offline", "node-missing-404"])).rejects.toThrow(
        /NODE_NOT_FOUND/,
      );

      const dismissedOffline = await runCliJson<{
        ok: boolean;
        nodeId: string;
        dismissedAt: number;
      }>(["nodes", "dismiss-offline", "node-v072-stale"]);
      expect(dismissedOffline.ok).toBe(true);
      expect(dismissedOffline.nodeId).toBe("node-v072-stale");
      expect(dismissedOffline.dismissedAt).toBeGreaterThan(0);

      const inboxAfterDismiss = await runCliJson<{
        offlineNodes: Array<{ id: string }>;
        totalCount: number;
      }>(["inbox"]);
      expect(inboxAfterDismiss.offlineNodes.map((n) => n.id)).not.toContain("node-v072-stale");
      expect(inboxAfterDismiss.totalCount).toBe(inboxWithOffline.totalCount - 1);

      // 5. Nodes delete <offlineNodeId> [--force]
      const staleSess = started.hub.orchestrator.createSession({
        botId: bot.id,
        nodeId: "node-v072-stale",
      });
      expect(staleSess.nodeId).toBe("node-v072-stale");

      await expect(runCliJson(["nodes", "delete", "node-v072-stale"])).rejects.toThrow(/NODE_IN_USE/);

      const deletedNode = await runCliJson<{
        deleted: boolean;
        nodeId: string;
        deletedSessionIds: string[];
      }>(["nodes", "delete", "node-v072-stale", "--force"]);
      expect(deletedNode.deleted).toBe(true);
      expect(deletedNode.nodeId).toBe("node-v072-stale");
      expect(deletedNode.deletedSessionIds).toContain(staleSess.id);

      // 6. Wave 2a CLI commands: traces get, workstreams trace, session rollover-chain, observatory --range today|all
      const traceOut = await runCliJson<{
        rootSessionId: string;
        summary: { sessionCount: number; botCount: number };
      }>(["traces", "get", parentSess.id]);
      expect(traceOut.rootSessionId).toBe(parentSess.id);
      expect(traceOut.summary.sessionCount).toBeGreaterThanOrEqual(2);
      expect(traceOut.summary.botCount).toBe(1);

      const wsTraceOut = await runCliJson<{
        workstreamId: string;
        summary: { sessionCount: number };
      }>(["workstreams", "trace", createdWs.workstream.id]);
      expect(wsTraceOut.workstreamId).toBe(createdWs.workstream.id);
      expect(wsTraceOut.summary.sessionCount).toBeGreaterThanOrEqual(2);

      // Trigger a rollover on parentSess so rollover-chain returns 2 generations
      started.hub.coreDb.db
        .prepare("UPDATE sessions SET peak_context_tokens = 250000 WHERE id = ?")
        .run(parentSess.id);
      const rolledCli = await runCliJson<{
        sessionId: string;
        rolledOverFrom?: string;
        rolloverReason?: string;
        continuityBrief?: string;
      }>([
        "session",
        "send",
        "--session",
        parentSess.id,
        "--cwd",
        baseDir,
        "--prompt",
        "Continue on next generation",
        "--request-id",
        "req-cli-rollover-chain-1",
      ]);
      expect(rolledCli.rolledOverFrom).toBe(parentSess.id);
      expect(rolledCli.rolloverReason).toBeTruthy();
      expect(rolledCli.continuityBrief).toBeTruthy();

      const chainOut = await runCliJson<{
        logicalLaneId: string;
        latestSessionId: string;
        rolloverCount: number;
        generations: Array<{ sessionId: string; generationIndex: number }>;
      }>(["session", "rollover-chain", rolledCli.sessionId]);
      expect(chainOut.logicalLaneId).toBe(parentSess.id);
      expect(chainOut.latestSessionId).toBe(rolledCli.sessionId);
      expect(chainOut.rolloverCount).toBe(1);
      expect(chainOut.generations).toHaveLength(2);

      const obsToday = await runCliJson<{
        filters?: { range?: string };
        dailyUsage: unknown[];
        byBot: unknown[];
        recentRuns: unknown[];
        toolLatencyByCategory: unknown[];
      }>(["observatory", "--range", "today"]);
      expect(obsToday.filters?.range).toBe("today");
      expect(Array.isArray(obsToday.dailyUsage)).toBe(true);
      expect(Array.isArray(obsToday.byBot)).toBe(true);
      expect(Array.isArray(obsToday.recentRuns)).toBe(true);
      expect(Array.isArray(obsToday.toolLatencyByCategory)).toBe(true);

      const obsAll = await runCliJson<{ filters?: { range?: string } }>([
        "observatory",
        "status",
        "--range",
        "all",
      ]);
      expect(obsAll.filters?.range).toBe("all");
    } finally {
      await started.hub.stop();
    }
  }, 20_000);

  it("v0.7.3 PR-1: validates timemachine rollback (--chat-only, omitted ref/worktree, invalid --turn) and routes browser profiles/tabs/ephemeral/23 actions", async () => {
    interface CapturedRequest {
      method: string;
      url: string;
      body: unknown;
    }

    const requests: CapturedRequest[] = [];
    const stubNodes = [
      {
        id: "node-auto",
        status: "online",
        capabilities: { agentBrowser: true, chromiumAvailable: true, agentBrowserVersion: "0.45.1" },
      },
    ];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf-8");
      const parsedBody = raw ? (JSON.parse(raw) as unknown) : undefined;
      const reqUrl = req.url ?? "/";
      requests.push({ method: req.method ?? "GET", url: reqUrl, body: parsedBody });

      res.setHeader("content-type", "application/json");
      if (reqUrl === "/api/v1/nodes") {
        res.end(JSON.stringify({ nodes: stubNodes }));
        return;
      }
      res.end(JSON.stringify({ ok: true, method: req.method, url: reqUrl, body: parsedBody }));
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const runCliAgainstStub = async <T = Record<string, unknown>>(args: string[]): Promise<T> => {
      const cli = buildCli();
      cli.exitOverride();
      const captured: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        captured.push(String(msg ?? ""));
      });
      try {
        await cli.parseAsync([
          "node",
          "nous",
          "--hub",
          baseUrl,
          "--token",
          "test-token",
          "--json",
          ...args,
        ]);
      } finally {
        logSpy.mockRestore();
      }
      return JSON.parse(captured.join("\n")) as T;
    };

    const prevNodeEnv = process.env.NOUS_NODE_ID;
    delete process.env.NOUS_NODE_ID;

    try {
      // 1. Help text on `timemachine rollback` documents non-worktree rollback, --chat-only, and auto-ref resolution
      const cliForHelp = buildCli();
      const rollbackHelp =
        cliForHelp.commands
          .find((c) => c.name() === "timemachine")
          ?.commands.find((c) => c.name() === "rollback")
          ?.helpInformation() ?? "";
      expect(rollbackHelp).toContain("--chat-only");
      expect(rollbackHelp).toContain("non-worktree");
      expect(rollbackHelp).toContain("auto-resolve");

      // 2. Non-worktree rollback omits refName/worktreePath/chatOnly when not passed
      requests.length = 0;
      await runCliAgainstStub(["timemachine", "rollback", "--session", "sess-1", "--turn", "2"]);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual({
        method: "POST",
        url: "/api/v1/sessions/sess-1/rollback",
        body: { targetTurnIndex: 2 },
      });

      // 3. --chat-only rollback sends chatOnly: true without refName/worktreePath
      requests.length = 0;
      await runCliAgainstStub([
        "timemachine",
        "rollback",
        "--session",
        "sess-1",
        "--turn",
        "0",
        "--chat-only",
      ]);
      expect(requests[0]?.body).toEqual({ targetTurnIndex: 0, chatOnly: true });

      // 4. Explicit --worktree and --ref are forwarded only when provided
      requests.length = 0;
      await runCliAgainstStub([
        "timemachine",
        "rollback",
        "--session",
        "sess-1",
        "--worktree",
        "/repo/wt-1",
        "--turn",
        "1",
        "--ref",
        "refs/agentos/checkpoints/sess-1/turn/1",
      ]);
      expect(requests[0]?.body).toEqual({
        targetTurnIndex: 1,
        worktreePath: "/repo/wt-1",
        refName: "refs/agentos/checkpoints/sess-1/turn/1",
      });

      // 5. Invalid --turn values are rejected BEFORE sending any HTTP request
      requests.length = 0;
      for (const badTurn of ["abc", "NaN", "1.5", "0.0", "", "   "]) {
        await expect(
          runCliAgainstStub(["timemachine", "rollback", "--session", "sess-1", "--turn", badTurn]),
        ).rejects.toThrow(/Invalid --turn/);
      }
      await expect(
        runCliAgainstStub(["timemachine", "rollback", "--session", "sess-1", "--turn=-1"]),
      ).rejects.toThrow(/Invalid --turn/);
      expect(requests).toHaveLength(0);

      // 6. `browser profiles` (explicit --node, --include-size, and auto-selected --node)
      requests.length = 0;
      await runCliAgainstStub(["browser", "profiles", "--node", "node-explicit"]);
      expect(requests[0]).toEqual({
        method: "GET",
        url: "/api/v1/nodes/node-explicit/browser/profiles",
        body: undefined,
      });

      requests.length = 0;
      await runCliAgainstStub(["browser", "profiles", "--node", "node-explicit", "--include-size"]);
      expect(requests[0]).toEqual({
        method: "GET",
        url: "/api/v1/nodes/node-explicit/browser/profiles?includeSize=true",
        body: undefined,
      });

      requests.length = 0;
      await runCliAgainstStub(["browser", "profiles"]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /api/v1/nodes",
        "GET /api/v1/nodes/node-auto/browser/profiles",
      ]);

      // 7. `browser tabs` (explicit --node and auto-selected --node)
      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "tabs",
        "--node",
        "node-explicit",
        "--profile",
        "work-sso",
      ]);
      expect(requests[0]).toEqual({
        method: "GET",
        url: "/api/v1/nodes/node-explicit/browser/profiles/work-sso/tabs",
        body: undefined,
      });

      requests.length = 0;
      await runCliAgainstStub(["browser", "tabs", "--profile", "work-sso"]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /api/v1/nodes",
        "GET /api/v1/nodes/node-auto/browser/profiles/work-sso/tabs",
      ]);

      // 8. `browser lease --ephemeral` vs default persistent lease
      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "lease",
        "--node",
        "node-auto",
        "--profile",
        "scratch",
        "--session",
        "sess-b1",
        "--url",
        "https://docs.example.com",
        "--allowed-domains",
        "docs.example.com,cdn.example.com",
        "--ephemeral",
      ]);
      expect(requests[0]).toEqual({
        method: "POST",
        url: "/api/v1/nodes/node-auto/browser/lease",
        body: {
          profileId: "scratch",
          sessionId: "sess-b1",
          initialUrl: "https://docs.example.com",
          allowedDomains: ["docs.example.com", "cdn.example.com"],
          ephemeral: true,
        },
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "lease",
        "--node",
        "node-auto",
        "--profile",
        "work-sso",
        "--session",
        "sess-b1",
      ]);
      expect(requests[0]?.body).toEqual({
        profileId: "work-sso",
        sessionId: "sess-b1",
        allowedDomains: [],
      });

      // 9. `browser action` supports ALL 26 protocol actions
      expect(BrowserActionNameSchema.options).toHaveLength(26);
      for (const actionName of BrowserActionNameSchema.options) {
        requests.length = 0;
        const extraArgs =
          actionName === "script"
            ? ["--script", "return await page.url();"]
            : actionName === "extract"
              ? ["--extract-selector", "li.item"]
              : [];
        await runCliAgainstStub([
          "browser",
          "action",
          "--node",
          "node-auto",
          "--lease",
          "lease-1",
          "--action",
          actionName,
          ...extraArgs,
        ]);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe("/api/v1/nodes/node-auto/browser/action");
        expect((requests[0]?.body as { action: string }).action).toBe(actionName);
      }

      // 9b. `browser download` shorthand and `browser action --action download` typed flags
      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "download",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--target",
        "#export-btn",
        "--save-path",
        "/tmp/export.mp4",
        "--max-bytes",
        "52428800",
        "--timeout-ms",
        "180000",
        "--no-materialize-artifact",
      ]);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("/api/v1/nodes/node-auto/browser/action");
      expect(requests[0]?.body).toMatchObject({
        leaseId: "lease-1",
        action: "download",
        target: "#export-btn",
        savePath: "/tmp/export.mp4",
        maxBytes: 52_428_800,
        timeoutMs: 180_000,
        materializeArtifact: false,
      });

      // 10. `browser action` typed flags routing (scroll, select, upload csv+repeatable+Windows paths, wait, dialog, network, screenshot, snapshot)
      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "scroll",
        "--direction",
        "down",
        "--amount",
        "600",
        "--selector",
        "#feed",
      ]);
      expect(requests[0]?.body).toMatchObject({
        leaseId: "lease-1",
        action: "scroll",
        direction: "down",
        amount: 600,
        selector: "#feed",
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "select",
        "--target",
        "#country",
        "--by",
        "label",
        "--value",
        "Japan",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "select",
        target: "#country",
        by: "label",
        value: "Japan",
      });

      // Upload supports comma-separated AND repeatable --files while preserving Windows paths
      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "upload",
        "--target",
        "input[type=file]",
        "--files",
        "/abs/a.pdf,C:\\Users\\dev\\b.png",
        "--files",
        "/abs/c.txt",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "upload",
        target: "input[type=file]",
        files: ["/abs/a.pdf", "C:\\Users\\dev\\b.png", "/abs/c.txt"],
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "wait",
        "--wait-mode",
        "selector",
        "--target",
        "#ready",
        "--wait-state",
        "visible",
        "--timeout-ms",
        "12000",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "wait",
        waitMode: "selector",
        target: "#ready",
        waitState: "visible",
        timeoutMs: 12000,
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "wait",
        "--wait-mode",
        "load",
        "--load-state",
        "networkidle",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "wait",
        waitMode: "load",
        loadState: "networkidle",
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "dialog",
        "--dialog-action",
        "accept",
        "--value",
        "confirm-ok",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "dialog",
        dialogAction: "accept",
        value: "confirm-ok",
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "network",
        "--filter",
        "/api/v1/",
        "--limit",
        "25",
        "--clear",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "network",
        filter: "/api/v1/",
        limit: 25,
        clear: true,
      });

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "action",
        "--node",
        "node-auto",
        "--lease",
        "lease-1",
        "--action",
        "screenshot",
        "--full-page",
        "--annotate",
      ]);
      expect(requests[0]?.body).toMatchObject({
        action: "screenshot",
        fullPage: true,
        annotate: true,
      });

      // Invalid action / out-of-range numeric flags / forbidden wait-mode are rejected before HTTP request
      requests.length = 0;
      await expect(
        runCliAgainstStub([
          "browser",
          "action",
          "--node",
          "node-auto",
          "--lease",
          "lease-1",
          "--action",
          "eval_js",
        ]),
      ).rejects.toThrow(/Invalid browser action options/);
      await expect(
        runCliAgainstStub([
          "browser",
          "action",
          "--node",
          "node-auto",
          "--lease",
          "lease-1",
          "--action",
          "wait",
          "--wait-mode",
          "fn",
        ]),
      ).rejects.toThrow(/Invalid browser action options/);
      await expect(
        runCliAgainstStub([
          "browser",
          "action",
          "--node",
          "node-auto",
          "--lease",
          "lease-1",
          "--action",
          "wait",
          "--timeout-ms",
          "200000",
        ]),
      ).rejects.toThrow(/Invalid --timeout-ms/);
      await expect(
        runCliAgainstStub([
          "browser",
          "action",
          "--node",
          "node-auto",
          "--lease",
          "lease-1",
          "--action",
          "network",
          "--limit",
          "0",
        ]),
      ).rejects.toThrow(/Invalid --limit/);
      expect(requests).toHaveLength(0);

      // 11. Multi-node disambiguation when --node is omitted on `browser profiles`
      stubNodes.push({
        id: "node-no-browser",
        status: "online",
        capabilities: { agentBrowser: false, chromiumAvailable: false, agentBrowserVersion: "0.45.1" },
      });
      requests.length = 0;
      await runCliAgainstStub(["browser", "profiles"]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /api/v1/nodes",
        "GET /api/v1/nodes/node-auto/browser/profiles",
      ]);

      stubNodes[1]!.capabilities.agentBrowser = true;
      requests.length = 0;
      await expect(runCliAgainstStub(["browser", "profiles"])).rejects.toThrow(
        /Multiple online nodes available.*Pass --node/,
      );
    } finally {
      if (prevNodeEnv !== undefined) process.env.NOUS_NODE_ID = prevNodeEnv;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("v0.7.3 PR-1: auto-discovers bundled agent-browser@0.45.1 via doctor & runtime and keeps skills-doc / references in parity", async () => {
    // 1. CLI `doctor --json` uses shared bundled tool discovery and finds agent-browser@0.45.1
    const prevExitCode = process.exitCode;
    const doctorLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      doctorLines.push(String(msg ?? ""));
    });
    try {
      await buildCli().parseAsync(["node", "nous", "doctor", "--json"]);
    } finally {
      logSpy.mockRestore();
      process.exitCode = prevExitCode;
    }
    const doctorReport = JSON.parse(doctorLines.join("\n")) as {
      checks: Array<{ name: string; status: string; path?: string | null }>;
      capabilities: { agentBrowser: boolean; agentBrowserVersion?: string };
    };
    const abCheck = doctorReport.checks.find((c) => c.name === "agent-browser");
    expect(abCheck?.status).toBe("ok");
    expect(abCheck?.path).toBeTruthy();
    expect(doctorReport.capabilities.agentBrowser).toBe(true);
    expect(doctorReport.capabilities.agentBrowserVersion).toBe("0.45.1");

    // 1b. CLI-launched `startAllInOneRuntime` discovers bundled agent-browser & registers agentBrowser: true
    const baseDir = join(tmpdir(), `nous-cli-v073-b1-${Date.now()}`);
    dirs.push(baseDir);
    const work = initProfile({ profile: "work", baseDir });
    const creds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);
    const aio = await startAllInOneRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
      lookupExecutable: () => null,
    });
    try {
      expect(aio.agentBrowserPath).toBeTruthy();
      const nodesRes = await fetch(`${aio.info.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${creds.NOUS_API_TOKEN}` },
      });
      expect(nodesRes.status).toBe(200);
      const nodesJson = (await nodesRes.json()) as {
        nodes: Array<{ id: string; capabilities: { agentBrowser: boolean } }>;
      };
      expect(nodesJson.nodes[0]?.capabilities.agentBrowser).toBe(true);
    } finally {
      await aio.stop();
    }

    // 1c. `nous schema` includes new browser list RPC methods
    const schemaLines: string[] = [];
    const schemaLogSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      schemaLines.push(String(msg ?? ""));
    });
    try {
      await buildCli().parseAsync(["node", "nous", "schema"]);
    } finally {
      schemaLogSpy.mockRestore();
    }
    const schemaJson = JSON.parse(schemaLines.join("\n")) as { rpcMethods: string[] };
    expect(schemaJson.rpcMethods).toContain("browser.list_profiles");
    expect(schemaJson.rpcMethods).toContain("browser.list_tabs");

    // 2. `CLI_SKILLS_MANUAL` parity for rollback + browser MCP & CLI
    expect(CLI_SKILLS_MANUAL).toContain("--chat-only");
    expect(CLI_SKILLS_MANUAL).toContain("non-worktree");
    for (const mcpTool of [
      "nous_browser_open",
      "nous_browser_act",
      "nous_browser_inspect",
      "nous_browser_sso_probe",
      "nous_browser_close",
    ]) {
      expect(CLI_SKILLS_MANUAL).toContain(mcpTool);
    }
    expect(CLI_SKILLS_MANUAL).toContain("nous browser profiles");
    expect(CLI_SKILLS_MANUAL).toContain("nous browser tabs");
    expect(CLI_SKILLS_MANUAL).toContain("--ephemeral");
    for (const actionName of BrowserActionNameSchema.options) {
      expect(CLI_SKILLS_MANUAL).toContain(actionName);
    }

    // 3. `skills/nous/references/timemachine.md` parity (exact refs/agentos/checkpoints/ prefix & restored.reason values)
    const tmRef = readBundledSkill("nous/timemachine");
    expect(tmRef?.markdown).toContain("--chat-only");
    expect(tmRef?.markdown).toContain("no_worktree");
    expect(tmRef?.markdown).toContain("chat_only");
    expect(tmRef?.markdown).toContain("no_checkpoint_for_turn");
    expect(tmRef?.markdown).toContain("refs/agentos/checkpoints/");
    expect(tmRef?.markdown).not.toContain("refs/nous/");

    // 4. `skills/nous/references/browser.md` parity (MCP tools, SessionPermissionMode rules, 25 actions, profiles/tabs, --ephemeral, ArtifactRef, Windows bootstrap)
    const browserRef = readBundledSkill("nous/browser");
    for (const expected of [
      "nous_browser_open",
      "nous_browser_act",
      "nous_browser_inspect",
      "nous_browser_sso_probe",
      "nous_browser_close",
      "full_access",
      "read_only",
      "allowedRoots",
      "ArtifactRef",
      "nous browser profiles",
      "nous browser tabs",
      "--ephemeral",
      "deploy\\windows\\bootstrap-nous-node.ps1",
      "InteractiveToken",
    ]) {
      expect(browserRef?.markdown).toContain(expected);
    }
    for (const actionName of BrowserActionNameSchema.options) {
      expect(browserRef?.markdown).toContain(`\`${actionName}\``);
    }

    // 5. Keep entrypoint `skills/nous/SKILL.md` slim (~50 tokens frontmatter + minimal body)
    const rootSkill = readBundledSkill("nous");
    expect(rootSkill?.markdown.split(/\r?\n/).length).toBeLessThanOrEqual(45);
  }, 20_000);

  it("v0.7.3 PR-2: routes browser takeovers, tabs focus/close (+ backward compat), navigate, and nodes doctor-sync with strict schema validation", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const stubNodes = [
      {
        id: "node-auto",
        status: "online",
        capabilities: { agentBrowser: true, chromiumAvailable: true, agentBrowserVersion: "0.45.1" },
      },
    ];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf-8");
        const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : undefined;
        requests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          body: parsedBody,
        });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/v1/nodes") {
          res.end(JSON.stringify({ nodes: stubNodes }));
          return;
        }
        res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, received: parsedBody }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address() as AddressInfo;
    const stubHubUrl = `http://127.0.0.1:${address.port}`;

    const runCliAgainstStub = async <T = Record<string, unknown>>(args: string[]): Promise<T> => {
      const captured: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        captured.push(String(msg ?? ""));
      });
      try {
        await buildCli().parseAsync([
          "node",
          "nous",
          "--hub",
          stubHubUrl,
          "--token",
          "test-token",
          ...args,
          "--json",
        ]);
      } finally {
        spy.mockRestore();
      }
      return JSON.parse(captured.join("\n")) as T;
    };

    const prevNodeEnv = process.env.NOUS_NODE_ID;
    delete process.env.NOUS_NODE_ID;

    try {
      // 1. `browser takeovers list` defaults, filters, all statuses, alias, and invalid status rejection
      requests.length = 0;
      await runCliAgainstStub(["browser", "takeovers", "list"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/browser/takeovers?status=open", body: undefined },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "takeovers",
        "list",
        "--status",
        "all",
        "--session",
        "sess-1",
        "--node",
        "node-1",
        "--profile",
        "work-sso",
      ]);
      expect(requests).toEqual([
        {
          method: "GET",
          url: "/api/v1/browser/takeovers?status=all&sessionId=sess-1&nodeId=node-1&profileId=work-sso",
          body: undefined,
        },
      ]);

      for (const status of BrowserTakeoverStatusSchema.options) {
        requests.length = 0;
        await runCliAgainstStub(["browser", "takeover", "list", "--status", status]);
        expect(requests).toEqual([
          { method: "GET", url: `/api/v1/browser/takeovers?status=${status}`, body: undefined },
        ]);
      }

      requests.length = 0;
      await expect(
        runCliAgainstStub(["browser", "takeovers", "list", "--status", "bogus"]),
      ).rejects.toThrow(/Invalid --status/);
      expect(requests).toHaveLength(0);

      // 2. `browser takeovers complete <takeoverId>` minimal, full options, and invalid/non-http(s) URL rejection
      requests.length = 0;
      await runCliAgainstStub(["browser", "takeovers", "complete", "to-100"]);
      expect(requests).toEqual([
        { method: "POST", url: "/api/v1/browser/takeovers/to-100/complete", body: {} },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "takeovers",
        "complete",
        "to-101",
        "--probe",
        "--check-url",
        "https://app.example.com/dashboard",
        "--login-pattern",
        "/sso/login",
        "--note",
        "MFA verified",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/browser/takeovers/to-101/complete",
          body: {
            runSsoProbe: true,
            checkUrl: "https://app.example.com/dashboard",
            loginUrlPattern: "/sso/login",
            note: "MFA verified",
          },
        },
      ]);

      requests.length = 0;
      await expect(
        runCliAgainstStub([
          "browser",
          "takeovers",
          "complete",
          "to-102",
          "--check-url",
          "not-a-url",
        ]),
      ).rejects.toThrow(/Invalid browser takeover complete options/);
      await expect(
        runCliAgainstStub([
          "browser",
          "takeovers",
          "complete",
          "to-102",
          "--check-url",
          "javascript:alert(1)",
        ]),
      ).rejects.toThrow(/only http:\/\/ and https:\/\/ URLs are permitted/);
      expect(requests).toHaveLength(0);

      // 3. `browser takeovers cancel <takeoverId>` minimal and with --reason
      requests.length = 0;
      await runCliAgainstStub(["browser", "takeovers", "cancel", "to-200"]);
      expect(requests).toEqual([
        { method: "POST", url: "/api/v1/browser/takeovers/to-200/cancel", body: {} },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "takeovers",
        "cancel",
        "to-201",
        "--reason",
        "User cancelled login",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/browser/takeovers/to-201/cancel",
          body: { reason: "User cancelled login" },
        },
      ]);

      // 4. `browser tabs` backward compatibility + `tabs list`, `tabs focus`, `tabs close`
      requests.length = 0;
      await runCliAgainstStub(["browser", "tabs", "--profile", "work-sso", "--node", "node-explicit"]);
      expect(requests).toEqual([
        {
          method: "GET",
          url: "/api/v1/nodes/node-explicit/browser/profiles/work-sso/tabs",
          body: undefined,
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub(["browser", "tabs", "--profile", "work-sso"]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /api/v1/nodes",
        "GET /api/v1/nodes/node-auto/browser/profiles/work-sso/tabs",
      ]);

      requests.length = 0;
      await runCliAgainstStub(["browser", "tabs", "list", "--profile", "work-sso", "--node", "node-explicit"]);
      expect(requests).toEqual([
        {
          method: "GET",
          url: "/api/v1/nodes/node-explicit/browser/profiles/work-sso/tabs",
          body: undefined,
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "tabs",
        "focus",
        "--profile",
        "work-sso",
        "--target",
        "t2",
        "--node",
        "node-explicit",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-explicit/browser/tabs/focus",
          body: { profileId: "work-sso", target: "t2" },
        },
      ]);

      // Auto-selected node & parent-first option placement both work seamlessly
      requests.length = 0;
      await runCliAgainstStub(["browser", "tabs", "focus", "--profile", "work-sso", "--target", "lease-label-1"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "POST",
          url: "/api/v1/nodes/node-auto/browser/tabs/focus",
          body: { profileId: "work-sso", target: "lease-label-1" },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "tabs",
        "--node",
        "node-explicit",
        "--profile",
        "work-sso",
        "focus",
        "--target",
        "t3",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-explicit/browser/tabs/focus",
          body: { profileId: "work-sso", target: "t3" },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "tabs",
        "close",
        "--profile",
        "work-sso",
        "--target",
        "t2",
        "--node",
        "node-explicit",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-explicit/browser/tabs/close",
          body: { profileId: "work-sso", target: "t2" },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub(["browser", "tabs", "close", "--profile", "work-sso", "--target", "t4"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "POST",
          url: "/api/v1/nodes/node-auto/browser/tabs/close",
          body: { profileId: "work-sso", target: "t4" },
        },
      ]);

      requests.length = 0;
      await expect(runCliAgainstStub(["browser", "tabs"])).rejects.toThrow(/Missing required option '--profile/);
      await expect(runCliAgainstStub(["browser", "tabs", "focus", "--target", "t1"])).rejects.toThrow(
        /Missing required option '--profile/,
      );
      await expect(runCliAgainstStub(["browser", "tabs", "close", "--target", "t1"])).rejects.toThrow(
        /Missing required option '--profile/,
      );
      expect(requests).toHaveLength(0);

      // 5. `browser navigate` (open, back, forward, reload, optional --lease, auto-node, and scheme/action validation)
      requests.length = 0;
      await runCliAgainstStub([
        "browser",
        "navigate",
        "--node",
        "node-explicit",
        "--profile",
        "work-sso",
        "--action",
        "open",
        "--url",
        "https://app.example.com/home",
        "--lease",
        "lease-9",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-explicit/browser/navigate",
          body: {
            profileId: "work-sso",
            leaseId: "lease-9",
            action: "open",
            url: "https://app.example.com/home",
          },
        },
      ]);

      for (const action of ["back", "forward", "reload"] as const) {
        requests.length = 0;
        await runCliAgainstStub(["browser", "navigate", "--profile", "work-sso", "--action", action]);
        expect(requests).toEqual([
          { method: "GET", url: "/api/v1/nodes", body: undefined },
          {
            method: "POST",
            url: "/api/v1/nodes/node-auto/browser/navigate",
            body: { profileId: "work-sso", action },
          },
        ]);
      }

      requests.length = 0;
      await expect(
        runCliAgainstStub(["browser", "navigate", "--profile", "work-sso", "--action", "open"]),
      ).rejects.toThrow(/url is required when action is 'open'/);
      await expect(
        runCliAgainstStub([
          "browser",
          "navigate",
          "--profile",
          "work-sso",
          "--action",
          "open",
          "--url",
          "javascript:alert(1)",
        ]),
      ).rejects.toThrow(/only http:\/\/ and https:\/\/ URLs are permitted/);
      await expect(
        runCliAgainstStub([
          "browser",
          "navigate",
          "--profile",
          "work-sso",
          "--action",
          "open",
          "--url",
          "file:///etc/passwd",
        ]),
      ).rejects.toThrow(/only http:\/\/ and https:\/\/ URLs are permitted/);
      await expect(
        runCliAgainstStub(["browser", "navigate", "--profile", "work-sso", "--action", "jump"]),
      ).rejects.toThrow(/Invalid browser navigate options/);
      expect(requests).toHaveLength(0);

      // 6. `nodes doctor-sync` defaults, explicit --scope all --dry-run, and invalid --scope guard
      requests.length = 0;
      await runCliAgainstStub(["nodes", "doctor-sync", "--node", "node-explicit"]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-explicit/doctor/sync",
          body: { scope: "browser", dryRun: false },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "nodes",
        "doctor-sync",
        "--node",
        "node-explicit",
        "--scope",
        "all",
        "--dry-run",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-explicit/doctor/sync",
          body: { scope: "all", dryRun: true },
        },
      ]);

      requests.length = 0;
      await expect(
        runCliAgainstStub(["nodes", "doctor-sync", "--node", "node-explicit", "--scope", "kernel"]),
      ).rejects.toThrow(/Invalid doctor-sync options/);
      expect(requests).toHaveLength(0);
    } finally {
      if (prevNodeEnv !== undefined) process.env.NOUS_NODE_ID = prevNodeEnv;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("v0.7.3 PR-2: keeps schema RPCs, CLI_SKILLS_MANUAL, browser.md, ops.md, and slim SKILL.md in parity", async () => {
    // 1. `nous schema` includes all PR-2 RPC methods
    const schemaLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      schemaLines.push(String(msg ?? ""));
    });
    try {
      await buildCli().parseAsync(["node", "nous", "schema"]);
    } finally {
      logSpy.mockRestore();
    }
    const schemaJson = JSON.parse(schemaLines.join("\n")) as { rpcMethods: string[] };
    for (const rpc of [
      "node.doctor_sync",
      "node.capabilities_update",
      "browser.pause_lease",
      "browser.resume_lease",
      "browser.focus_tab",
      "browser.close_tab",
      "browser.navigate",
      "browser.stream_event",
    ]) {
      expect(schemaJson.rpcMethods).toContain(rpc);
    }

    // 2. `CLI_SKILLS_MANUAL` documents PR-2 async takeover MCP tool & all new CLI commands
    for (const expected of [
      "nous_browser_request_takeover",
      "#/browser?node=<nodeId>&profile=<profileId>&lease=<leaseId>&takeover=<takeoverId>",
      "interactiveProfileLock",
      "pendingTakeovers",
      "nous browser takeovers list",
      "nous browser takeovers complete <takeoverId>",
      "nous browser takeovers cancel <takeoverId>",
      "nous browser tabs focus",
      "nous browser tabs close",
      "nous browser navigate",
      "nous nodes doctor-sync",
    ]) {
      expect(CLI_SKILLS_MANUAL).toContain(expected);
    }

    // 3. `skills/nous/references/browser.md` documents async handoff lifecycle & all PR-2 commands
    const browserRef = readBundledSkill("nous/browser");
    for (const expected of [
      "nous_browser_request_takeover",
      "async_handoff",
      "interactiveProfileLock",
      "PROFILE_IN_HUMAN_TAKEOVER",
      "#/browser?node=<nodeId>&profile=<profileId>&lease=<leaseId>&takeover=<takeoverId>",
      "nous browser takeovers list",
      "nous browser takeovers complete <takeoverId>",
      "nous browser takeovers cancel <takeoverId>",
      "nous browser tabs focus",
      "nous browser tabs close",
      "nous browser navigate",
      "nous nodes doctor-sync",
    ]) {
      expect(browserRef?.markdown).toContain(expected);
    }

    // 4. `skills/nous/references/ops.md` documents `nous nodes doctor-sync`
    const opsRef = readBundledSkill("nous/ops");
    expect(opsRef?.markdown).toContain("nous nodes doctor-sync");

    // 5. `skills/nous/SKILL.md` stays untouched & slim (~50 tokens always-loaded)
    const rootSkill = readBundledSkill("nous");
    expect(rootSkill?.markdown.split(/\r?\n/).length).toBeLessThanOrEqual(45);
  });

  it("v0.7.4 Part D: routes all 6 nous computer subcommands with strict Zod validation, --json output, and node auto-selection", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const stubNodes: Array<{
      id: string;
      status: string;
      capabilities: { desktopCua?: { available: boolean; provider: string } };
    }> = [
      {
        id: "node-cua-auto",
        status: "online",
        capabilities: { desktopCua: { available: true, provider: "macos-ax" } },
      },
    ];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf-8");
        const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : undefined;
        requests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          body: parsedBody,
        });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/v1/nodes") {
          res.end(JSON.stringify({ nodes: stubNodes }));
          return;
        }
        res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, received: parsedBody }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address() as AddressInfo;
    const stubHubUrl = `http://127.0.0.1:${address.port}`;

    const runCliAgainstStub = async <T = Record<string, unknown>>(args: string[]): Promise<T> => {
      const captured: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        captured.push(String(msg ?? ""));
      });
      try {
        await buildCli().parseAsync([
          "node",
          "nous",
          "--hub",
          stubHubUrl,
          "--token",
          "test-token",
          ...args,
          "--json",
        ]);
      } finally {
        spy.mockRestore();
      }
      return JSON.parse(captured.join("\n")) as T;
    };

    const prevNodeEnv = process.env.NOUS_NODE_ID;
    delete process.env.NOUS_NODE_ID;

    try {
      // 1. `computer capabilities` (explicit --node and auto-selected --node)
      requests.length = 0;
      const capRes = await runCliAgainstStub(["computer", "capabilities", "--node", "node-mac"]);
      expect(capRes.ok).toBe(true);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes/node-mac/computer/capabilities", body: undefined },
      ]);

      requests.length = 0;
      await runCliAgainstStub(["computer", "capabilities"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        { method: "GET", url: "/api/v1/nodes/node-cua-auto/computer/capabilities", body: undefined },
      ]);

      // 2. `computer apps`
      requests.length = 0;
      await runCliAgainstStub(["computer", "apps", "--node", "node-mac"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes/node-mac/computer/apps", body: undefined },
      ]);

      requests.length = 0;
      await runCliAgainstStub(["computer", "apps"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        { method: "GET", url: "/api/v1/nodes/node-cua-auto/computer/apps", body: undefined },
      ]);

      // 3. `computer windows` (default, --app, --no-minimized, combined, and blank --app rejection)
      requests.length = 0;
      await runCliAgainstStub(["computer", "windows", "--node", "node-mac"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes/node-mac/computer/windows", body: undefined },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "windows",
        "--node",
        "node-mac",
        "--app",
        "com.apple.iphonesimulator",
      ]);
      expect(requests).toEqual([
        {
          method: "GET",
          url: "/api/v1/nodes/node-mac/computer/windows?appId=com.apple.iphonesimulator",
          body: undefined,
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub(["computer", "windows", "--node", "node-mac", "--no-minimized"]);
      expect(requests).toEqual([
        {
          method: "GET",
          url: "/api/v1/nodes/node-mac/computer/windows?includeMinimized=false",
          body: undefined,
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "windows",
        "--app",
        "com.apple.iphonesimulator",
        "--no-minimized",
      ]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "GET",
          url: "/api/v1/nodes/node-cua-auto/computer/windows?appId=com.apple.iphonesimulator&includeMinimized=false",
          body: undefined,
        },
      ]);

      requests.length = 0;
      await expect(
        runCliAgainstStub(["computer", "windows", "--node", "node-mac", "--app", "   "]),
      ).rejects.toThrow(/Invalid computer windows options/);
      expect(requests).toHaveLength(0);

      // 4. `computer snapshot` (defaults, full flags, and Zod/bounds validation)
      requests.length = 0;
      await runCliAgainstStub(["computer", "snapshot", "--window", "win_101", "--node", "node-mac"]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/snapshot",
          body: {
            windowId: "win_101",
            maxDepth: 6,
            interactiveOnly: true,
            delta: false,
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "snapshot",
        "--window",
        "win_101",
        "--max-depth",
        "10",
        "--all-nodes",
        "--delta",
        "--base-snapshot",
        "snap_001",
      ]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "POST",
          url: "/api/v1/nodes/node-cua-auto/computer/snapshot",
          body: {
            windowId: "win_101",
            maxDepth: 10,
            interactiveOnly: false,
            delta: true,
            baseSnapshotId: "snap_001",
          },
        },
      ]);

      requests.length = 0;
      await expect(
        runCliAgainstStub(["computer", "snapshot", "--window", "win_101", "--max-depth", "0"]),
      ).rejects.toThrow(/Invalid --max-depth/);
      await expect(
        runCliAgainstStub(["computer", "snapshot", "--window", "win_101", "--max-depth", "20"]),
      ).rejects.toThrow(/Invalid --max-depth/);
      await expect(
        runCliAgainstStub(["computer", "snapshot", "--window", "   "]),
      ).rejects.toThrow(/Invalid computer snapshot options/);
      expect(requests).toHaveLength(0);

      // 4b. `computer snapshot` with filter flags (--role, --name-contains, --max-nodes)
      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "snapshot",
        "--window",
        "win_101",
        "--node",
        "node-mac",
        "--role",
        "button",
        "--name-contains",
        "Save",
        "--max-nodes",
        "25",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/snapshot",
          body: {
            windowId: "win_101",
            maxDepth: 6,
            interactiveOnly: true,
            delta: false,
            filter: { role: "button", nameContains: "Save", maxNodes: 25 },
          },
        },
      ]);
      await expect(
        runCliAgainstStub(["computer", "snapshot", "--window", "win_101", "--max-nodes", "501"]),
      ).rejects.toThrow(/--max-nodes/);

      // 4c. `computer script` (inline --script, --script-file, options, and validation errors)
      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "script",
        "--window",
        "win_101",
        "--node",
        "node-mac",
        "--script",
        "await win.focus(); return 1;",
        "--max-ops",
        "20",
        "--timeout-ms",
        "12000",
        "--focus-policy",
        "allow_focus",
        "--final-observe",
        "screenshot",
        "--screenshot-format",
        "png",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/script",
          body: {
            windowId: "win_101",
            script: "await win.focus(); return 1;",
            maxOps: 20,
            timeoutMs: 12000,
            focusPolicy: "allow_focus",
            finalObserve: "screenshot",
            screenshotFormat: "png",
          },
        },
      ]);

      const scriptFileDir = join(tmpdir(), `nous-cli-script-${Date.now()}`);
      dirs.push(scriptFileDir);
      mkdirSync(scriptFileDir, { recursive: true });
      const scriptFilePath = join(scriptFileDir, "flow.js");
      writeFileSync(scriptFilePath, "await win.clickMatch({ role: 'button' });", "utf8");
      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "script",
        "--window",
        "win_101",
        "--script-file",
        scriptFilePath,
        "--final-observe",
        "none",
      ]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "POST",
          url: "/api/v1/nodes/node-cua-auto/computer/script",
          body: {
            windowId: "win_101",
            script: "await win.clickMatch({ role: 'button' });",
            maxOps: 40,
            timeoutMs: 25000,
            finalObserve: "none",
          },
        },
      ]);

      requests.length = 0;
      await expect(
        runCliAgainstStub(["computer", "script", "--window", "win_101"]),
      ).rejects.toThrow(/exactly one of --script/);
      await expect(
        runCliAgainstStub([
          "computer",
          "script",
          "--window",
          "win_101",
          "--script",
          "return 1;",
          "--script-file",
          scriptFilePath,
        ]),
      ).rejects.toThrow(/exactly one of --script/);

      // 4d. `computer flow` (`list|get|save|delete|compile|run|heal`)
      requests.length = 0;
      await runCliAgainstStub(["computer", "flow", "list"]);
      expect(requests).toEqual([{ method: "GET", url: "/api/v1/computer/flows", body: undefined }]);

      requests.length = 0;
      await runCliAgainstStub(["computer", "flow", "get", "quick-search"]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/computer/flows/quick-search", body: undefined },
      ]);

      const flowFilePath = join(scriptFileDir, "quick-search.json");
      writeFileSync(
        flowFilePath,
        JSON.stringify({
          slug: "quick-search",
          title: "Quick Search",
          appId: "com.example.app",
          steps: [{ id: "s1", op: "focus" }],
        }),
        "utf8",
      );
      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "flow",
        "save",
        "quick-search",
        "--file",
        flowFilePath,
        "--expected-version",
        "1",
      ]);
      expect(requests).toEqual([
        {
          method: "PUT",
          url: "/api/v1/computer/flows/quick-search",
          body: {
            flow: {
              slug: "quick-search",
              title: "Quick Search",
              appId: "com.example.app",
              steps: [{ id: "s1", op: "focus" }],
            },
            expectedVersion: 1,
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "flow",
        "compile",
        "--window",
        "win_101",
        "--slug",
        "quick-search",
        "--node",
        "node-mac",
        "--title",
        "Quick Search",
        "--save",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/flows/compile",
          body: {
            windowId: "win_101",
            slug: "quick-search",
            title: "Quick Search",
            maxTrajectoryEntries: 64,
            save: true,
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "flow",
        "run",
        "quick-search",
        "--window",
        "win_101",
        "--node",
        "node-mac",
        "--input",
        "query=hello",
        "--final-observe",
        "none",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/flows/quick-search/run",
          body: {
            windowId: "win_101",
            inputs: { query: "hello" },
            finalObserve: "none",
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "flow",
        "heal",
        "quick-search",
        "--step-id",
        "s1",
        "--locators-json",
        '[{"strategy":"role_name","role":"button","name":"Run"}]',
        "--expected-version",
        "1",
        "--replay-remaining",
        "--window",
        "win_101",
        "--node",
        "node-mac",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/flows/quick-search/heal",
          body: {
            slug: "quick-search",
            stepId: "s1",
            locators: [{ strategy: "role_name", role: "button", name: "Run" }],
            expectedVersion: 1,
            replayRemaining: true,
            windowId: "win_101",
            finalObserve: "delta_snapshot",
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub(["computer", "flow", "delete", "quick-search"]);
      expect(requests).toEqual([
        { method: "DELETE", url: "/api/v1/computer/flows/quick-search", body: undefined },
      ]);
      requests.length = 0;
      await expect(
        runCliAgainstStub([
          "computer",
          "script",
          "--window",
          "win_101",
          "--script",
          "return 1;",
          "--max-ops",
          "100",
        ]),
      ).rejects.toThrow(/--max-ops/);
      expect(requests).toEqual([]);

      // 5. `computer screenshot` (defaults, full flags, and Zod/bounds validation)
      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "screenshot",
        "--window",
        "win_101",
        "--node",
        "node-mac",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/screenshot",
          body: {
            windowId: "win_101",
            annotated: false,
            format: "jpeg",
            quality: 82,
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "screenshot",
        "--window",
        "win_101",
        "--annotated",
        "--format",
        "png",
        "--quality",
        "90",
        "--max-width",
        "1440",
      ]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "POST",
          url: "/api/v1/nodes/node-cua-auto/computer/screenshot",
          body: {
            windowId: "win_101",
            annotated: true,
            format: "png",
            quality: 90,
            maxWidth: 1440,
          },
        },
      ]);

      requests.length = 0;
      await expect(
        runCliAgainstStub(["computer", "screenshot", "--window", "win_101", "--format", "webp"]),
      ).rejects.toThrow(/Invalid computer screenshot options/);
      await expect(
        runCliAgainstStub(["computer", "screenshot", "--window", "win_101", "--quality", "20"]),
      ).rejects.toThrow(/Invalid --quality/);
      await expect(
        runCliAgainstStub(["computer", "screenshot", "--window", "win_101", "--max-width", "100"]),
      ).rejects.toThrow(/Invalid --max-width/);
      expect(requests).toHaveLength(0);

      // 6. `computer action` (all 10 actions + point spaces + bounds + keys + focusPolicy)
      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "click",
        "--window",
        "win_101",
        "--target",
        "@u1",
        "--snapshot",
        "snap_001",
        "--focus-policy",
        "background_only",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "click",
            windowId: "win_101",
            target: "@u1",
            snapshotId: "snap_001",
            focusPolicy: "background_only",
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "double_click",
        "--window",
        "win_101",
        "--point-x",
        "320",
        "--point-y",
        "180",
        "--point-space",
        "image_px",
        "--screenshot",
        "shot_001",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "double_click",
            windowId: "win_101",
            point: { x: 320, y: 180, space: "image_px", screenshotId: "shot_001" },
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "right_click",
        "--window",
        "win_101",
        "--point-x",
        "0.5",
        "--point-y",
        "0.25",
        "--point-space",
        "window_norm",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "right_click",
            windowId: "win_101",
            point: { x: 0.5, y: 0.25, space: "window_norm" },
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "set_value",
        "--window",
        "win_101",
        "--target",
        "@u2",
        "--text",
        "",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "set_value",
            windowId: "win_101",
            target: "@u2",
            text: "",
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "type_text",
        "--window",
        "win_101",
        "--target",
        "@u2",
        "--text",
        "hello 世界 ",
        "--focus-policy",
        "allow_focus",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "type_text",
            windowId: "win_101",
            target: "@u2",
            text: "hello 世界 ",
            focusPolicy: "allow_focus",
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "press_key",
        "--window",
        "win_101",
        "--keys",
        "Meta,Shift,p",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "press_key",
            windowId: "win_101",
            keys: ["Meta", "Shift", "p"],
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "scroll",
        "--window",
        "win_101",
        "--target",
        "@u5",
        "--direction",
        "down",
        "--amount",
        "600",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "scroll",
            windowId: "win_101",
            target: "@u5",
            direction: "down",
            amount: 600,
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "focus",
        "--window",
        "win_101",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: { action: "focus", windowId: "win_101" },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--node",
        "node-mac",
        "--action",
        "move_resize",
        "--window",
        "win_101",
        "--bounds=-50,80,1280,800",
      ]);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/nodes/node-mac/computer/action",
          body: {
            action: "move_resize",
            windowId: "win_101",
            bounds: { x: -50, y: 80, width: 1280, height: 800 },
          },
        },
      ]);

      requests.length = 0;
      await runCliAgainstStub([
        "computer",
        "action",
        "--action",
        "launch_app",
        "--app",
        "com.apple.iphonesimulator",
      ]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/v1/nodes", body: undefined },
        {
          method: "POST",
          url: "/api/v1/nodes/node-cua-auto/computer/action",
          body: { action: "launch_app", appId: "com.apple.iphonesimulator" },
        },
      ]);

      // 7. Strict local Zod & option pre-validation rejects malformed action flags with 0 network calls
      requests.length = 0;
      await expect(
        runCliAgainstStub(["computer", "action", "--action", "bogus", "--window", "win_101"]),
      ).rejects.toThrow(/Invalid computer action options/);
      await expect(
        runCliAgainstStub(["computer", "action", "--action", "click", "--target", "@u1"]),
      ).rejects.toThrow(/--window <windowId> is required/);
      await expect(
        runCliAgainstStub(["computer", "action", "--action", "launch_app"]),
      ).rejects.toThrow(/--app <appId> is required/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "click",
          "--window",
          "win_101",
          "--point-x",
          "10",
        ]),
      ).rejects.toThrow(/--point-x, --point-y, and --point-space must all be provided together/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "click",
          "--window",
          "win_101",
          "--point-x",
          "10",
          "--point-y",
          "20",
          "--point-space",
          "screen_px",
        ]),
      ).rejects.toThrow(/Invalid computer action options/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "click",
          "--window",
          "win_101",
          "--point-x",
          "abc",
          "--point-y",
          "20",
          "--point-space",
          "image_px",
        ]),
      ).rejects.toThrow(/Invalid --point-x/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "move_resize",
          "--window",
          "win_101",
          "--bounds",
          "1,2,3",
        ]),
      ).rejects.toThrow(/Invalid --bounds/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "move_resize",
          "--window",
          "win_101",
          "--bounds",
          "0,0,-10,100",
        ]),
      ).rejects.toThrow(/width and height must be non-negative/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "press_key",
          "--window",
          "win_101",
          "--keys",
          " , ",
        ]),
      ).rejects.toThrow(/Invalid --keys/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "press_key",
          "--window",
          "win_101",
          "--keys",
          "a,b,c,d,e,f,g,h,i",
        ]),
      ).rejects.toThrow(/Invalid computer action options/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "scroll",
          "--window",
          "win_101",
          "--direction",
          "diagonal",
        ]),
      ).rejects.toThrow(/Invalid computer action options/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "scroll",
          "--window",
          "win_101",
          "--direction",
          "down",
          "--amount",
          "0",
        ]),
      ).rejects.toThrow(/Invalid --amount/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "type_text",
          "--window",
          "win_101",
        ]),
      ).rejects.toThrow(/--text <text> is required/);
      await expect(
        runCliAgainstStub([
          "computer",
          "action",
          "--action",
          "focus",
          "--window",
          "win_101",
          "--focus-policy",
          "force",
        ]),
      ).rejects.toThrow(/Invalid computer action options/);
      expect(requests).toHaveLength(0);

      // 8. Multi-node disambiguation prefers the single node with desktopCua.available === true
      stubNodes.push({
        id: "node-linux-no-cua",
        status: "online",
        capabilities: { desktopCua: { available: false, provider: "none" } },
      });
      requests.length = 0;
      await runCliAgainstStub(["computer", "capabilities"]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /api/v1/nodes",
        "GET /api/v1/nodes/node-cua-auto/computer/capabilities",
      ]);

      stubNodes[1]!.capabilities.desktopCua = { available: true, provider: "windows-uia" };
      requests.length = 0;
      await expect(runCliAgainstStub(["computer", "capabilities"])).rejects.toThrow(
        /Multiple online nodes available.*Pass --node/,
      );
    } finally {
      if (prevNodeEnv !== undefined) process.env.NOUS_NODE_ID = prevNodeEnv;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("v0.7.4 Part D: wires profile.node.desktopCua (Default-Allow enabled by default) and profileRootDir into NodeAgent runtime and validates co-resident dual-profile desktopCua guard", async () => {
    const baseDir = join(tmpdir(), `nous-cli-v074-cua-${Date.now()}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const home = initProfile({ profile: "home", baseDir });
    expect(work.profile.node.desktopCua).toBeUndefined();

    const creds = loadCredentialsEnvFile(work.profile.paths.credentialsFile);

    // 1. Default profile enables desktopCua (Default-Allow) and wires profileRootDir into NodeAgent
    const aioDefault = await startAllInOneRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
      lookupExecutable: () => null,
      desktopCuaHelperPath: null,
    });
    try {
      expect(aioDefault.agent.desktopCua.getPolicy().enabled).toBe(true);
      expect(aioDefault.agent.desktopCua.getProfileRootDir()).toBe(work.profile.paths.rootDir);
      const nodesRes = await fetch(`${aioDefault.info.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${creds.NOUS_API_TOKEN}` },
      });
      expect(nodesRes.status).toBe(200);
      const nodesJson = (await nodesRes.json()) as {
        nodes: Array<{
          id: string;
          capabilities: {
            desktopCua?: { available: boolean; unavailableReason?: string };
          };
        }>;
      };
      expect(nodesJson.nodes[0]?.capabilities.desktopCua?.unavailableReason).not.toBe(
        "DESKTOP_CUA_DISABLED",
      );
    } finally {
      await aioDefault.stop();
    }

    // 2. Explicit desktopCua.enabled=false disables Desktop CUA with DESKTOP_CUA_DISABLED
    const workProfilePath = join(work.profile.paths.rootDir, "profile.json");
    const homeProfilePath = join(home.profile.paths.rootDir, "profile.json");
    writeFileSync(
      workProfilePath,
      JSON.stringify(
        {
          ...work.profile,
          node: {
            ...work.profile.node,
            desktopCua: { enabled: false },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );
    const aioDisabled = await startAllInOneRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
      lookupExecutable: () => null,
    });
    try {
      expect(aioDisabled.agent.desktopCua.getPolicy().enabled).toBe(false);
      const nodesRes = await fetch(`${aioDisabled.info.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${creds.NOUS_API_TOKEN}` },
      });
      expect(nodesRes.status).toBe(200);
      const nodesJson = (await nodesRes.json()) as {
        nodes: Array<{
          capabilities: { desktopCua?: { available: boolean; unavailableReason?: string } };
        }>;
      };
      expect(nodesJson.nodes[0]?.capabilities.desktopCua?.available).toBe(false);
      expect(nodesJson.nodes[0]?.capabilities.desktopCua?.unavailableReason).toBe(
        "DESKTOP_CUA_DISABLED",
      );
    } finally {
      await aioDisabled.stop();
    }

    // 3. Re-enabling work desktopCua and co-resident dual-profile guard
    writeFileSync(
      workProfilePath,
      JSON.stringify(
        {
          ...work.profile,
          node: {
            ...work.profile.node,
            desktopCua: {
              enabled: true,
              denylistApps: ["com.example.blocked"],
            },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );

    const aioEnabled = await startAllInOneRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
      lookupExecutable: () => null,
      desktopCuaHelperPath: null,
    });
    try {
      expect(aioEnabled.agent.desktopCua.getPolicy().enabled).toBe(true);
      expect(aioEnabled.agent.desktopCua.getPolicy().denylistApps).toEqual([
        "com.example.blocked",
      ]);
      expect(aioEnabled.agent.desktopCua.getProfileRootDir()).toBe(work.profile.paths.rootDir);
    } finally {
      await aioEnabled.stop();
    }

    // Dual-profile isolation rejects two co-resident enabled profiles without allowCoResidentCua: true
    writeFileSync(
      homeProfilePath,
      JSON.stringify(
        {
          ...home.profile,
          node: {
            ...home.profile.node,
            desktopCua: { enabled: true },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );
    const coResidentReport = validateProfilesIsolation(["work", "home"], baseDir);
    expect(coResidentReport.isolated).toBe(false);
    expect(coResidentReport.violations.join("\n")).toContain("allowCoResidentCua: true");

    // Opting in with allowCoResidentCua: true passes isolation
    writeFileSync(
      homeProfilePath,
      JSON.stringify(
        {
          ...home.profile,
          node: {
            ...home.profile.node,
            desktopCua: { enabled: true, allowCoResidentCua: true },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );
    const optInReport = validateProfilesIsolation(["work", "home"], baseDir);
    expect(optInReport.isolated).toBe(true);
    expect(optInReport.violations).toEqual([]);
  }, 20_000);

  it("v0.7.4 Part D: keeps schema computer.* RPCs, CLI_SKILLS_MANUAL, slim SKILL.md, and references/computer.md auto-discovery in parity", async () => {
    // 1. `nous schema` registers `computer` command & all 7 `computer.*` RPC methods
    const schemaLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      schemaLines.push(String(msg ?? ""));
    });
    try {
      await buildCli().parseAsync(["node", "nous", "schema"]);
    } finally {
      logSpy.mockRestore();
    }
    const schemaJson = JSON.parse(schemaLines.join("\n")) as {
      commands: string[];
      rpcMethods: string[];
    };
    expect(schemaJson.commands).toContain("computer");
    for (const rpc of [
      "computer.capabilities",
      "computer.apps",
      "computer.windows",
      "computer.preflight",
      "computer.snapshot",
      "computer.screenshot",
      "computer.action",
      "computer.script",
    ]) {
      expect(schemaJson.rpcMethods).toContain(rpc);
    }

    // 2. `CLI_SKILLS_MANUAL` documents all 13 `nous_computer_*` MCP tools & all 7 CLI commands
    const expectedMcpTools = [
      "nous_computer_capabilities",
      "nous_computer_apps",
      "nous_computer_windows",
      "nous_computer_snapshot",
      "nous_computer_screenshot",
      "nous_computer_click",
      "nous_computer_type_text",
      "nous_computer_press_key",
      "nous_computer_scroll",
      "nous_computer_focus",
      "nous_computer_move_resize",
      "nous_computer_launch_app",
      "nous_computer_script",
      "nous_computer_flow",
    ];
    for (const tool of expectedMcpTools) {
      expect(CLI_SKILLS_MANUAL).toContain(tool);
    }
    for (const expected of [
      "nous/computer",
      "nous computer capabilities",
      "nous computer apps",
      "nous computer windows",
      "nous computer snapshot",
      "nous computer screenshot",
      "nous computer action",
      "nous computer script",
      "nous computer flow",
      "ArtifactRef",
      "INSECURE_TRANSPORT_BLOCKED",
      "APP_DENYLISTED",
      "PASSWORD_FIELD_BLOCKED",
    ]) {
      expect(CLI_SKILLS_MANUAL).toContain(expected);
    }
    for (const actionName of DesktopCuaActionNameSchema.options) {
      expect(CLI_SKILLS_MANUAL).toContain(actionName);
    }

    // 3. `skills/nous/references/computer.md` auto-discovered via skill-installer & covers full contract
    const nousSkill = listBundledSkills().find((s) => s.name === "nous");
    expect(nousSkill?.references).toContain("references/computer.md");

    const computerRef = readBundledSkill("nous/computer");
    const computerRefByPath = readBundledSkill("nous/references/computer.md");
    expect(computerRef?.markdown).toBeTruthy();
    expect(computerRefByPath?.markdown).toBe(computerRef?.markdown);

    for (const tool of expectedMcpTools) {
      expect(computerRef?.markdown).toContain(tool);
    }
    for (const expected of [
      "node.desktopCua.enabled",
      "DESKTOP_CUA_DISABLED",
      "Default-Allow",
      "read_only",
      "denylistApps",
      "APP_DENYLISTED",
      "[REDACTED_PASSWORD]",
      "PASSWORD_FIELD_BLOCKED",
      "ArtifactRef",
      "900_000",
      "INSECURE_TRANSPORT_BLOCKED",
      "--allow-public-insecure-cua-transport",
      "nous computer capabilities",
      "nous computer apps",
      "nous computer windows",
      "nous computer snapshot",
      "nous computer screenshot",
      "nous computer action",
      "nous computer script",
      "nous computer flow",
      "NousCuaHelper.app",
      "LSUIElement=true",
      "DESKTOP_SESSION_LOCKED",
      "InteractiveToken",
      "PerMonitorV2",
      "ELEVATION_REQUIRED",
      "WINDOWS_SESSION_0_UNSUPPORTED",
    ]) {
      expect(computerRef?.markdown).toContain(expected);
    }
    for (const actionName of DesktopCuaActionNameSchema.options) {
      expect(computerRef?.markdown).toContain(`\`${actionName}\``);
    }

    // 4. `skills/nous/SKILL.md` stays slim (~50 tokens frontmatter + minimal body <= 45 lines)
    const rootSkill = readBundledSkill("nous");
    expect(rootSkill?.markdown).toContain("references/computer.md");
    expect(rootSkill?.markdown.split(/\r?\n/).length).toBeLessThanOrEqual(45);
  });

  it("propagates hub.allowInsecureDesktopCuaTransport from profile.json, env var, and explicit CLI option with fail-closed default and warning", async () => {
    const baseDir = join(tmpdir(), `nous-cli-insecure-cua-${Date.now()}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const profilePath = join(work.profile.paths.rootDir, "profile.json");
    const prevEnv = process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT;

    const cli = buildCli();
    const hubStartCmd = cli.commands
      .find((c) => c.name() === "hub")
      ?.commands.find((c) => c.name() === "start");
    const aioCmd = cli.commands.find((c) => c.name() === "all-in-one");
    expect(
      hubStartCmd?.options.some((o) => o.long === "--allow-public-insecure-cua-transport"),
    ).toBe(true);
    expect(
      hubStartCmd?.options.some((o) => o.long === "--allow-insecure-desktop-cua-transport"),
    ).toBe(true);
    expect(
      aioCmd?.options.some((o) => o.long === "--allow-public-insecure-cua-transport"),
    ).toBe(true);
    expect(
      aioCmd?.options.some((o) => o.long === "--allow-insecure-desktop-cua-transport"),
    ).toBe(true);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      delete process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT;

      // 1. Default profile is fail-closed (false) and emits no insecure-transport warning
      const defaultStarted = await startHubRuntime({
        profile: "work",
        profilesRoot: baseDir,
        port: 0,
      });
      try {
        expect(defaultStarted.hub.allowInsecureDesktopCuaTransportEnabled).toBe(false);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await defaultStarted.hub.stop();
      }

      // 2. Enabling hub.allowInsecureDesktopCuaTransport in profile.json propagates to HubServer + logs warning
      writeFileSync(
        profilePath,
        JSON.stringify(
          {
            ...work.profile,
            hub: {
              ...work.profile.hub,
              allowInsecureDesktopCuaTransport: true,
            },
          },
          null,
          2,
        ),
        "utf-8",
      );
      const profileOptIn = await startHubRuntime({
        profile: "work",
        profilesRoot: baseDir,
        port: 0,
      });
      try {
        expect(profileOptIn.hub.allowInsecureDesktopCuaTransportEnabled).toBe(true);
        expect(
          warnSpy.mock.calls.some((args) =>
            String(args[0] ?? "").includes("allowInsecureDesktopCuaTransport"),
          ),
        ).toBe(true);
      } finally {
        await profileOptIn.hub.stop();
      }

      // 3. Env var NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT=0 overrides profile.json true
      warnSpy.mockClear();
      process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT = "0";
      const envDisabled = await startHubRuntime({
        profile: "work",
        profilesRoot: baseDir,
        port: 0,
      });
      try {
        expect(envDisabled.hub.allowInsecureDesktopCuaTransportEnabled).toBe(false);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await envDisabled.hub.stop();
      }

      // 4. Explicit CLI/runtime option overrides env=0
      const cliOverride = await startHubRuntime({
        profile: "work",
        profilesRoot: baseDir,
        port: 0,
        allowInsecureDesktopCuaTransport: true,
      });
      try {
        expect(cliOverride.hub.allowInsecureDesktopCuaTransportEnabled).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        await cliOverride.hub.stop();
      }

      // 5. Env var NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT=1 enables opt-in when profile.json is false
      warnSpy.mockClear();
      writeFileSync(profilePath, JSON.stringify(work.profile, null, 2), "utf-8");
      process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT = "1";
      const envEnabled = await startHubRuntime({
        profile: "work",
        profilesRoot: baseDir,
        port: 0,
      });
      try {
        expect(envEnabled.hub.allowInsecureDesktopCuaTransportEnabled).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        await envEnabled.hub.stop();
      }
    } finally {
      warnSpy.mockRestore();
      if (prevEnv === undefined) {
        delete process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT;
      } else {
        process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT = prevEnv;
      }
    }
  }, 20_000);

  it("v0.8.0 Wave 1: routes --tool-groups on bots, --once --in/--at on cron add, inbox/decisions answer & dismiss, and keeps skills docs in parity", async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf-8").trim();
        let parsed: Record<string, unknown> | null = null;
        if (rawBody) {
          try {
            parsed = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
        }
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body: parsed });
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${addr.port}`;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const runCli = async (argv: string[]) => {
        const cli = buildCli();
        cli.exitOverride();
        await cli.parseAsync(["node", "nous", "--hub", hubUrl, "--json", ...argv]);
      };

      // 1. bots create & update with --tool-groups preset & clear
      await runCli([
        "bots",
        "create",
        "--name",
        "coder-bot",
        "--node",
        "node-1",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        "/tmp/coder",
        "--tool-groups",
        "coder",
      ]);
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/bots",
        body: {
          name: "coder-bot",
          toolGroups: ["core", "decisions", "git", "scheduling", "workstream"],
        },
      });

      await runCli(["bots", "update", "coder-bot", "--tool-groups", "clear"]);
      expect(requests.at(-1)).toMatchObject({
        method: "PATCH",
        url: "/api/v1/bots/coder-bot",
        body: { toolGroups: null },
      });

      // 2. cron add --once --in 5m --session sess_1
      await runCli([
        "cron",
        "add",
        "--name",
        "check-ci",
        "--once",
        "--in",
        "5m",
        "--session",
        "sess_1",
        "--prompt",
        "Check CI status",
      ]);
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/cron",
        body: {
          name: "check-ci",
          mode: "once",
          delaySeconds: 300,
          sessionId: "sess_1",
          prompt: "Check CI status",
        },
      });

      // 3. cron list --mode once --active
      await runCli(["cron", "list", "--mode", "once", "--active"]);
      expect(requests.at(-1)).toMatchObject({
        method: "GET",
        url: "/api/v1/cron?mode=once&activeOnly=true",
      });

      // 4. decisions list, inbox answer, decisions dismiss
      await runCli(["decisions", "list", "--status", "pending", "--session", "sess_1"]);
      expect(requests.at(-1)?.url).toContain("/api/v1/decisions?");
      expect(requests.at(-1)?.url).toContain("status=pending");
      expect(requests.at(-1)?.url).toContain("sessionId=sess_1");

      await runCli([
        "inbox",
        "answer",
        "dec_123",
        "--option",
        "opt_1",
        "--option",
        "opt_2",
        "--text",
        "Ship it",
      ]);
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/decisions/dec_123/answer",
        body: {
          selectedOptionIds: ["opt_1", "opt_2"],
          customText: "Ship it",
        },
      });

      await runCli(["decisions", "dismiss", "dec_123", "--reason", "Skip"]);
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/decisions/dec_123/dismiss",
        body: { reason: "Skip" },
      });

      // 5. Parity checks in CLI_SKILLS_MANUAL and ops.md
      expect(CLI_SKILLS_MANUAL).toContain("--tool-groups");
      expect(CLI_SKILLS_MANUAL).toContain("nous_ask_decision");
      expect(CLI_SKILLS_MANUAL).toContain("nous_schedule_wakeup");
      expect(CLI_SKILLS_MANUAL).toContain("nous decisions list");
      const opsRef = readBundledSkill("nous/ops");
      expect(opsRef?.markdown).toContain("--tool-groups");
      expect(opsRef?.markdown).toContain("nous decisions answer");
      expect(opsRef?.markdown).toContain("--once --in");
    } finally {
      logSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("v0.8.0 Wave 2: CLI lifecycle end-to-end anti-brick rollback -> restored Hub startup resumes origin session + offline status & docs parity", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "nous-cli-wave2-"));
    const profilesRoot = join(workRoot, "profiles");
    const activeInstallDir = join(workRoot, "active-install");
    const faultyNewDir = join(workRoot, "faulty-v080");
    let activeHub: Awaited<ReturnType<typeof startHubRuntime>> | null = null;

    try {
      const writeFakeRuntime = (dir: string, ver: string, marker: string) => {
        mkdirSync(join(dir, "apps", "cli", "dist"), { recursive: true });
        mkdirSync(join(dir, "apps", "hub", "dist"), { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "nous-mock", version: ver }), "utf-8");
        writeFileSync(
          join(dir, "apps", "cli", "dist", "index.js"),
          `if (process.argv.includes("--version")) { console.log(${JSON.stringify(ver)}); process.exit(0); }\n`,
          "utf-8",
        );
        writeFileSync(join(dir, "apps", "hub", "dist", "marker.txt"), marker, "utf-8");
      };

      writeFakeRuntime(activeInstallDir, "0.7.5", "GOOD_0_7_5");
      writeFakeRuntime(faultyNewDir, "0.8.0-bad", "FAULTY_0_8_0");

      const init = initProfile({ profile: "work", baseDir: profilesRoot });

      // 1. Start real Hub #1 (0.7.5), create origin session
      activeHub = await startHubRuntime({
        profile: "work",
        profilesRoot,
        port: 0,
      });
      activeHub.hub.orchestrator.upsertNode({
        id: "node-cli-wave2",
        name: "CLI Wave2 Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk",
        status: "online",
        capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
        allowedRoots: [workRoot],
      });
      const bot = activeHub.hub.orchestrator.createBot({
        id: "bot_cli_maint",
        name: "cli-maint",
        defaultNodeId: "node-cli-wave2",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5",
        homeDir: workRoot,
        permissionPolicy: "L1",
        toolGroups: ["core", "lifecycle"],
      });
      const originSess = activeHub.hub.orchestrator.createSession({
        botId: bot.id,
        title: "Self Upgrade Origin",
      });
      const apiToken = activeHub.hub.apiToken;
      let currentHealthUrl = activeHub.info.baseUrl;

      // 2. Execute CLI lifecycle upgrade against faulty new version with real Hub restart/rollback controller!
      const result = await runLifecycleCommand({
        operationId: "lcr_cli_e2e_rb1",
        action: "upgrade",
        profile: "work",
        profilesRoot,
        fromLocal: faultyNewDir,
        installDir: activeInstallDir,
        fromVersion: "0.7.5",
        hubHealthUrl: currentHealthUrl,
        token: apiToken,
        reportSessionId: originSess.id,
        reportBotId: bot.id,
        healthTimeoutSec: 1,
        pollIntervalMs: 50,
        serviceController: {
          stop: async () => {
            if (activeHub) {
              await activeHub.hub.stop();
              activeHub = null;
            }
          },
          start: async () => undefined,
          restart: async () => {
            if (activeHub) {
              await activeHub.hub.stop();
              activeHub = null;
            }
            const marker = readFileSync(
              join(activeInstallDir, "apps", "hub", "dist", "marker.txt"),
              "utf-8",
            );
            if (marker === "FAULTY_0_8_0") {
              // Faulty new version crashes before binding HTTP port -> /api/v1/health fails!
              return;
            }
            // Restored 0.7.5 boots cleanly on the same port so watchdog verifies health!
            const portNum = new URL(currentHealthUrl).port;
            activeHub = await startHubRuntime({
              profile: "work",
              profilesRoot,
              port: Number(portNum),
            });
            currentHealthUrl = activeHub.info.baseUrl;
          },
        },
      });

      expect(result.ok).toBe(false);
      expect("status" in result && result.status).toBe("rolled_back");
      expect("rollbackVerified" in result && result.rollbackVerified).toBe(true);
      expect(
        readFileSync(join(activeInstallDir, "apps", "hub", "dist", "marker.txt"), "utf-8"),
      ).toBe("GOOD_0_7_5");

      // 3. Restored Hub reconciles & consumes the `rolled_back` report and dispatches resume turn to originSess!
      expect(activeHub).not.toBeNull();
      const reconcile = await activeHub!.hub.reconcileAndConsumePendingLifecycleReports();
      expect(reconcile.processed).toBe(1);
      expect(reconcile.resumedSessionIds).toEqual([originSess.id]);

      const reportRow = activeHub!.hub.orchestrator.getPendingLifecycleReport("lcr_cli_e2e_rb1");
      expect(reportRow?.status).toBe("rolled_back");
      expect(reportRow?.consumedAt).not.toBeNull();

      const events = activeHub!.hub.orchestrator.listSessionEvents(originSess.id, 0);
      const resumeUserEvent = events.find(
        (e) => e.kind === "user_msg" && JSON.stringify(e.payload).includes("lcr_cli_e2e_rb1"),
      );
      expect(resumeUserEvent).toBeDefined();
      expect(JSON.stringify(resumeUserEvent?.payload)).toContain("ROLLED_BACK");

      // 4. Local offline `lifecycle status --local` reads both DB & disk status JSON cleanly
      const localStatus = (await runLifecycleStatusCommand({
        operationId: "lcr_cli_e2e_rb1",
        profile: "work",
        profilesRoot,
        localOnly: true,
      })) as {
        ok: boolean;
        source: string;
        operation: { id: string; status: string };
        statusFile: { phase: string; rollbackVerified?: boolean };
      };
      expect(localStatus.ok).toBe(true);
      expect(localStatus.source).toBe("local");
      expect(localStatus.operation.status).toBe("rolled_back");
      expect(localStatus.statusFile.phase).toBe("rolled_back");
      expect(localStatus.statusFile.rollbackVerified).toBe(true);

      // 5. CLI schema + manual + bundled ops skill parity
      const logs: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
        logs.push(String(msg ?? ""));
      });
      try {
        const cli = buildCli();
        await cli.parseAsync(["node", "nous", "schema"]);
        const schemaOut = JSON.parse(logs.at(-1) ?? "{}") as { commands?: string[] };
        expect(schemaOut.commands).toContain("lifecycle");
      } finally {
        logSpy.mockRestore();
      }
      expect(CLI_SKILLS_MANUAL).toContain("nous lifecycle restart");
      expect(CLI_SKILLS_MANUAL).toContain("nous lifecycle upgrade");
      expect(CLI_SKILLS_MANUAL).toContain("nous lifecycle drain");
      expect(CLI_SKILLS_MANUAL).toContain("nous lifecycle undrain");
      expect(CLI_SKILLS_MANUAL).toContain("nous lifecycle drain-status");
      expect(CLI_SKILLS_MANUAL).toContain("nous_lifecycle_manage");
      const opsRef = readBundledSkill("nous/ops");
      expect(opsRef?.markdown).toContain("nous lifecycle upgrade");
      expect(opsRef?.markdown).toContain("nous lifecycle status");
      expect(opsRef?.markdown).toContain("nous lifecycle drain");
      expect(opsRef?.markdown).toContain("nous lifecycle undrain");
      expect(init.profile.profile).toBe("work");
    } finally {
      if (activeHub) {
        await activeHub.hub.stop().catch(() => undefined);
      }
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 20_000);

  it("P0-A CLI: lifecycle drain, drain-status, and undrain --json commands and timeout exit code 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-cli-drain-"));
    dirs.push(dir);
    const { HubServer } = await import("@nous/hub");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_cli_drain_token",
      lifecycleResumeDelayMs: 0,
      outboxPollMs: 60_000,
    });
    const info = await hub.start();
    const prevExitCode = process.exitCode;
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    try {
      hub.orchestrator.upsertNode({
        id: "node-cli-drain",
        name: "CLI Drain Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-cli-drain",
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
        name: "cli-drain-bot",
        defaultNodeId: "node-cli-drain",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5",
        homeDir: dir,
      });
      const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Busy CLI Session" });

      const runCli = async (args: string[]) => {
        process.exitCode = 0;
        const cli = buildCli();
        await cli.parseAsync([
          "node",
          "nous",
          "--hub",
          info.baseUrl,
          "--token",
          hub.apiToken,
          "--json",
          ...args,
        ]);
        return {
          exitCode: process.exitCode,
          json: JSON.parse(logs.at(-1) ?? "{}") as Record<string, unknown>,
        };
      };

      // 1. Drain when idle -> drained=true, exitCode=0
      const idleDrain = await runCli([
        "lifecycle",
        "drain",
        "--wait",
        "1",
        "--auto-undrain",
        "60",
        "--reason",
        "cli-test",
      ]);
      expect(idleDrain.exitCode).toBe(0);
      expect(idleDrain.json).toMatchObject({
        ok: true,
        draining: true,
        drained: true,
        reason: "cli-test",
        queuedTurns: 0,
      });

      // 2. drain-status reports current state
      const statusOut = await runCli(["lifecycle", "drain-status"]);
      expect(statusOut.exitCode).toBe(0);
      expect(statusOut.json).toMatchObject({
        ok: true,
        draining: true,
        drained: true,
      });

      // 3. undrain resumes turn lane
      const undrainOut = await runCli(["lifecycle", "undrain"]);
      expect(undrainOut.exitCode).toBe(0);
      expect(undrainOut.json).toMatchObject({
        ok: true,
        draining: false,
        resumedQueuedTurns: 0,
      });

      // 4. With an active running job, drain --wait 1 times out with exit code 2 while still printing JSON!
      const activeTurn = hub.orchestrator.submitTurn({
        callerId: "cli-drain-test",
        requestId: "req-cli-busy-1",
        sessionId: sess.id,
        userPrompt: "Hold busy",
        cwd: dir,
      });
      hub.orchestrator.claimPendingOutbox("turn", 10);

      const busyDrain = await runCli(["lifecycle", "drain", "--wait", "1"]);
      expect(busyDrain.exitCode).toBe(2);
      expect(busyDrain.json).toMatchObject({
        ok: true,
        draining: true,
        drained: false,
      });
      expect((busyDrain.json.activeJobs as Array<{ runId: string }>)[0]?.runId).toBe(activeTurn.runId);
    } finally {
      process.exitCode = prevExitCode;
      logSpy.mockRestore();
      await hub.stop();
    }
  }, 20_000);
});
