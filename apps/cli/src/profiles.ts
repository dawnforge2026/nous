import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  NousProfileConfigSchema,
  type NousProfileConfig,
  type ProfileIsolationReport,
} from "@nous/protocol";

export interface ProfileInitResult {
  profile: NousProfileConfig;
  configPath: string;
  created: boolean;
}

export function defaultProfilesBaseDir(): string {
  return resolve(process.env.NOUS_PROFILES_ROOT ?? join(homedir(), ".nous-profiles"));
}

export function profileConfigPath(profile: string, baseDir = defaultProfilesBaseDir()): string {
  return join(resolve(baseDir), profile, "profile.json");
}

function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on filesystems without POSIX permissions
  }
}

/**
 * Scaffolds a 100% physically isolated profile directory (`work`, `home`, or custom) with
 * separate DB, Artifact Store, Knowledge Git repo, Keys, Browser profiles, and 0600 credentials template.
 */
export function initProfile(opts: {
  profile: string;
  baseDir?: string;
  host?: string;
  port?: number;
  nodeId?: string;
  webDistDir?: string;
  force?: boolean;
}): ProfileInitResult {
  const baseDir = resolve(opts.baseDir ?? defaultProfilesBaseDir());
  const cfg = buildDefaultProfileConfig(opts.profile, {
    baseDir,
    host: opts.host,
    port: opts.port,
    nodeId: opts.nodeId,
    webDistDir: opts.webDistDir,
  });

  const cfgPath = profileConfigPath(cfg.profile, baseDir);
  if (existsSync(cfgPath) && !opts.force) {
    const existing = NousProfileConfigSchema.parse(JSON.parse(readFileSync(cfgPath, "utf-8")));
    return { profile: existing, configPath: cfgPath, created: false };
  }

  // Create isolated directory hierarchy
  for (const dir of [
    cfg.paths.rootDir,
    dirname(cfg.paths.dbPath),
    cfg.paths.artifactDir,
    cfg.paths.knowledgeDir,
    join(cfg.paths.knowledgeDir, "skills"),
    cfg.paths.keysDir,
    cfg.paths.browserProfilesDir,
    dirname(cfg.paths.credentialsFile),
    cfg.paths.logsDir,
    ...cfg.node.allowedRoots,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  safeChmod(cfg.paths.keysDir, 0o700);
  safeChmod(dirname(cfg.paths.credentialsFile), 0o700);

  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf-8");

  // Write 0600 credentials template (zero real secrets!)
  if (!existsSync(cfg.paths.credentialsFile)) {
    const templateLines = [
      `# Nous credentials for isolated profile: ${cfg.profile}`,
      `# Keep file mode 0600 (owner-only). Never commit or pass into Agent child process env.`,
      `NOUS_PROFILE=${cfg.profile}`,
      cfg.profile === "work"
        ? `# FEISHU_APP_ID=\n# FEISHU_APP_SECRET=\n# FEISHU_OWNER_OPEN_IDS=`
        : `# TELEGRAM_BOT_TOKEN=\n# TELEGRAM_OWNER_USER_IDS=`,
      `# NOUS_WEBHOOK_SECRET=`,
      `# NOUS_HMAC_SECRET=`,
      "",
    ];
    writeFileSync(cfg.paths.credentialsFile, templateLines.join("\n"), "utf-8");
    safeChmod(cfg.paths.credentialsFile, 0o600);
  }

  // Seed L1 SOUL.md & L2 INVARIANTS.md in isolated knowledge directory if absent
  const soulPath = join(cfg.paths.knowledgeDir, "SOUL.md");
  if (!existsSync(soulPath)) {
    writeFileSync(
      soulPath,
      `# SOUL (${cfg.profile})\n\nYou operate exclusively inside the physically isolated "${cfg.profile}" Nous instance (${cfg.networkBoundary}).\nNever mix credentials, repositories, or context across instances.\n`,
      "utf-8",
    );
  }
  const invPath = join(cfg.paths.knowledgeDir, "INVARIANTS.md");
  if (!existsSync(invPath)) {
    writeFileSync(
      invPath,
      `# INVARIANTS (${cfg.profile})\n\n- [inv-isolation] (verified_at: 2026-12-22) Never access paths or credentials outside the "${cfg.profile}" profile root.\n`,
      "utf-8",
    );
  }

  return { profile: cfg, configPath: cfgPath, created: true };
}

export function loadProfile(
  profile: string,
  baseDir = defaultProfilesBaseDir(),
): NousProfileConfig {
  const cfgPath = profileConfigPath(profile, baseDir);
  if (existsSync(cfgPath)) {
    return NousProfileConfigSchema.parse(JSON.parse(readFileSync(cfgPath, "utf-8")));
  }
  return buildDefaultProfileConfig(profile, { baseDir });
}

export function validateProfilesIsolation(
  profileNames: string[],
  baseDir = defaultProfilesBaseDir(),
): ProfileIsolationReport & { profiles: NousProfileConfig[] } {
  const profiles = profileNames.map((name) => loadProfile(name, baseDir));
  const report = assertProfilesPhysicallyIsolated(profiles);
  return { ...report, profiles };
}

export type DeployTargetOs = "linux" | "macos" | "windows";
export type DeployRole = "hub" | "node" | "all-in-one";

/**
 * Renders 3-OS production daemon definitions enforcing:
 * - Linux: `systemd --user` non-root unit with `UMask=0077`
 * - macOS: `LaunchAgent` in `Aqua` interactive session domain (Keychain & Chrome safe)
 * - Windows: Task Scheduler `InteractiveToken` XML (NEVER Session 0 Windows Service!)
 */
export function renderDeploymentArtifact(opts: {
  profile: NousProfileConfig;
  os: DeployTargetOs;
  role: DeployRole;
  nodeBin?: string;
  cliEntry?: string;
}): { filename: string; content: string; note: string } {
  const { profile, os, role } = opts;
  const nodeBin = opts.nodeBin ?? process.execPath;
  const cliEntry = opts.cliEntry ?? "nous";

  const cliArgs =
    role === "hub"
      ? `hub start --profile ${profile.profile}`
      : role === "node"
        ? `node start --profile ${profile.profile}`
        : `all-in-one --profile ${profile.profile}`;

  if (os === "linux") {
    const unitName = `nous-${role}@${profile.profile}.service`;
    const content = `[Unit]
Description=Nous Agent OS (${role}) for isolated profile ${profile.profile}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
UMask=0077
Environment=NODE_ENV=production
Environment=NOUS_PROFILE=${profile.profile}
EnvironmentFile=-${profile.paths.credentialsFile}
ExecStart=${nodeBin} ${cliEntry} ${cliArgs}
WorkingDirectory=${profile.paths.rootDir}
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
NoNewPrivileges=true

[Install]
WantedBy=default.target
`;
    return {
      filename: unitName,
      content,
      note: "Install into ~/.config/systemd/user/ and enable via `systemctl --user enable --now`.",
    };
  }

  if (os === "macos") {
    const label = `${profile.deployment.macosLaunchAgentLabel}.${role}`;
    const argItems =
      role === "all-in-one"
        ? [nodeBin, cliEntry, "all-in-one", "--profile", profile.profile]
        : [nodeBin, cliEntry, role, "start", "--profile", profile.profile];
    const argsXml = argItems.map((a) => `    <string>${a}</string>`).join("\n");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NOUS_PROFILE</key>
    <string>${profile.profile}</string>
  </dict>
  <key>Umask</key>
  <integer>63</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${join(profile.paths.logsDir, `${role}.stdout.log`)}</string>
  <key>StandardErrorPath</key>
  <string>${join(profile.paths.logsDir, `${role}.stderr.log`)}</string>
</dict>
</plist>
`;
    return {
      filename: `${label}.plist`,
      content,
      note: "Install into ~/Library/LaunchAgents/ (Aqua interactive session; never root LaunchDaemon).",
    };
  }

  // Windows: strictly InteractiveToken Task Scheduler XML (NEVER Session 0 Windows Service!)
  const taskName = `Nous-${role}-${profile.profile}`;
  const content = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Nous Agent OS (${role}) for isolated profile ${profile.profile} (Interactive Logon)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${nodeBin}</Command>
      <Arguments>"${cliEntry}" ${cliArgs}</Arguments>
      <WorkingDirectory>${profile.paths.rootDir}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
  return {
    filename: `${taskName}.xml`,
    content,
    note: "Import via `schtasks /Create /TN ... /XML ...` or `deploy/windows/register-nous-task.ps1` (InteractiveToken only; never Session 0 Windows Service).",
  };
}
