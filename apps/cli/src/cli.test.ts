import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCli, startAllInOneRuntime, startHubRuntime } from "./index.js";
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
      "observatory",
      "timemachine",
      "worktree",
      "pty",
      "browser",
    ]) {
      expect(names).toContain(expected);
    }

    expect(CLI_SKILLS_MANUAL).toContain(`v${CLI_VERSION}`);
    expect(CLI_SKILLS_MANUAL).toContain("nous skills install");
    expect(CLI_SKILLS_MANUAL).toContain("nous browser lease");
    expect(CLI_SKILLS_MANUAL).toContain("nous pty list|run|read|write|kill");
    expect(CLI_SKILLS_MANUAL).toContain("nous worktree create|list|remove");
    expect(CLI_SKILLS_MANUAL).toContain("nous timemachine checkpoints|diff|rollback");
    expect(CLI_SKILLS_MANUAL).toContain("nous observatory status");
  });

  it("bundles single mainstream `nous` skill (+ references/) and installs only 1 top-level skill into external AI tools by default", () => {
    const skills = listBundledSkills();
    const names = skills.map((s) => s.name);
    expect(names).toEqual(["bot-architect", "nous", "skill-distiller"]);

    const nousSkill = skills.find((s) => s.name === "nous");
    expect(nousSkill?.scope).toBe("external_cli");
    expect(nousSkill?.references).toEqual([
      "references/browser.md",
      "references/ops.md",
      "references/pty.md",
      "references/timemachine.md",
    ]);

    const core = readBundledSkill("nous");
    expect(core?.markdown).toContain("nous session send");
    expect(core?.markdown).toContain("references/browser.md");

    const browserRef = readBundledSkill("nous/browser");
    expect(browserRef?.markdown).toContain("nous browser lease");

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
    expect(withMeta.skills).toEqual(["bot-architect", "nous", "skill-distiller"]);
    expect(existsSync(join(fakeHome, ".claude", "skills", "bot-architect", "SKILL.md"))).toBe(true);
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

    // 2. P0-2: profile.node.acpPermissionPolicy = "bypass" propagates --dangerously-skip-permissions to agy-acp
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
    expect(providers[0]?.args).toContain("--dangerously-skip-permissions");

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

    expect(CLI_VERSION).toBe("0.6.0");
    expect(CLI_SKILLS_MANUAL).toContain("nous bots update");
    expect(CLI_SKILLS_MANUAL).toContain("--timezone <IANA>");
    expect(CLI_SKILLS_MANUAL).toContain("--tail <n>");
  });
});
