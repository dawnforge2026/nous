import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { NousProfileConfig } from "@nous/protocol";
import {
  CliError,
  defaultHubUrl,
  parseBoundedIntOption,
  parseClientDeviceScopesCsv,
  parseNonNegativeIntOption,
  printOut,
  resolveCliToken,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import {
  defaultProfilesBaseDir,
  profileConfigPath,
  readCurrentProfileName,
  stripUtf8Bom,
} from "../profile-lite.js";
import {
  installBundledSkills,
  listBundledSkills,
  parseSkillInstallTarget,
  readBundledSkill,
} from "../skill-installer.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "../skills-doc.js";
import { introspectCommandTree } from "./completion.js";

function requireProfileOption(
  localProfile: string | undefined,
  rootProfile: string | undefined,
): string {
  const resolved = (localProfile ?? rootProfile ?? "").trim();
  if (!resolved) {
    throw new CliError("Missing required option '--profile <name>'.", {
      code: "CLI_USAGE_ERROR",
      exitCode: 2,
    });
  }
  return resolved;
}

function findSchemaTargetCommand(program: Command, query: string): Command | undefined {
  const parts = query
    .trim()
    .split(/[\s:]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return program;
  let current: Command = program;
  for (const part of parts) {
    const next = current.commands.find((c) => c.name() === part || c.aliases().includes(part));
    if (!next) return undefined;
    current = next;
  }
  return current;
}

interface DoctorProfileCheckResult {
  checked: boolean;
  profile: string | null;
  configPath: string | null;
  configValid: boolean;
  credentialsMode: string | null;
  credentialsPermOk: boolean;
  keysDirMode: string | null;
  keysDirPermOk: boolean;
  issues: string[];
  warnings?: string[];
  ok: boolean;
  parsedConfig?: NousProfileConfig;
}

interface DoctorIsolationCheckResult {
  checked: boolean;
  profiles: string[];
  isolated: boolean;
  violations: string[];
  warnings: string[];
}

interface DoctorHubCheckResult {
  checked: boolean;
  hubUrl: string;
  reachable: boolean;
  healthOk: boolean;
  authenticated: boolean;
  healthStatus?: number;
  authStatus?: number;
  error?: string;
}

interface DoctorFixAction {
  action: string;
  target: string;
  status: "fixed" | "would_fix" | "skipped" | "failed";
  detail?: string;
}

async function inspectProfileForDoctor(
  profileName: string | null,
  profilesRoot: string,
): Promise<DoctorProfileCheckResult> {
  if (!profileName) {
    return {
      checked: false,
      profile: null,
      configPath: null,
      configValid: true,
      credentialsMode: null,
      credentialsPermOk: true,
      keysDirMode: null,
      keysDirPermOk: true,
      issues: [],
      ok: true,
    };
  }

  const cfgPath = profileConfigPath(profileName, profilesRoot);
  const issues: string[] = [];
  const warnings: string[] = [];
  let parsedConfig: NousProfileConfig | undefined;
  let configValid = false;

  if (!existsSync(cfgPath)) {
    issues.push(`Profile config not found: ${cfgPath}`);
  } else {
    try {
      const { NousProfileConfigSchema } = await import("@nous/protocol");
      parsedConfig = NousProfileConfigSchema.parse(
        JSON.parse(stripUtf8Bom(readFileSync(cfgPath, "utf-8"))),
      );
      configValid = true;
    } catch (err) {
      issues.push(
        `Invalid profile.json (${cfgPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let credentialsMode: string | null = null;
  let credentialsPermOk = true;
  let keysDirMode: string | null = null;
  let keysDirPermOk = true;

  if (parsedConfig && process.platform !== "win32") {
    if (existsSync(parsedConfig.paths.credentialsFile)) {
      const mode = statSync(parsedConfig.paths.credentialsFile).mode & 0o777;
      credentialsMode = `0${mode.toString(8).padStart(3, "0")}`;
      if ((mode & 0o077) !== 0) {
        credentialsPermOk = false;
        issues.push(
          `credentials.env (${parsedConfig.paths.credentialsFile}) has permissive mode ${credentialsMode}; expected 0600`,
        );
      }
    }
    if (existsSync(parsedConfig.paths.keysDir)) {
      const mode = statSync(parsedConfig.paths.keysDir).mode & 0o777;
      keysDirMode = `0${mode.toString(8).padStart(3, "0")}`;
      if ((mode & 0o077) !== 0) {
        keysDirPermOk = false;
        issues.push(
          `keys directory (${parsedConfig.paths.keysDir}) has permissive mode ${keysDirMode}; expected 0700`,
        );
      }
    }
  }

  if (parsedConfig) {
    try {
      const wsUrl = new URL(parsedConfig.node.hubWsUrl);
      const host = wsUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
      if (wsUrl.protocol === "ws:" && !isLoopback) {
        warnings.push(
          `Plaintext private-LAN WebSocket (${parsedConfig.node.hubWsUrl}): Ed25519 authenticates the handshake only and CUA frames are plaintext over ws://. Recommend Tailscale/WireGuard or wss:// on untrusted Wi-Fi.`,
        );
      }
    } catch {
      // ignore invalid URL; schema validation already reports it
    }
  }

  return {
    checked: true,
    profile: profileName,
    configPath: cfgPath,
    configValid,
    credentialsMode,
    credentialsPermOk,
    keysDirMode,
    keysDirPermOk,
    issues,
    ...(warnings.length > 0 ? { warnings } : {}),
    ok: configValid && credentialsPermOk && keysDirPermOk,
    parsedConfig,
  };
}

async function inspectMultiProfileIsolation(profilesRoot: string): Promise<DoctorIsolationCheckResult> {
  if (!existsSync(profilesRoot)) {
    return { checked: false, profiles: [], isolated: true, violations: [], warnings: [] };
  }
  let profileNames: string[] = [];
  try {
    profileNames = readdirSync(profilesRoot)
      .filter((entry) => existsSync(profileConfigPath(entry, profilesRoot)))
      .sort();
  } catch {
    return { checked: false, profiles: [], isolated: true, violations: [], warnings: [] };
  }
  if (profileNames.length < 2) {
    return {
      checked: false,
      profiles: profileNames,
      isolated: true,
      violations: [],
      warnings: [],
    };
  }
  try {
    const { validateProfilesIsolation } = await import("../profile-config.js");
    const report = validateProfilesIsolation(profileNames, profilesRoot);
    return {
      checked: true,
      profiles: profileNames,
      isolated: report.isolated,
      violations: report.violations,
      warnings: report.warnings,
    };
  } catch (err) {
    return {
      checked: true,
      profiles: profileNames,
      isolated: false,
      violations: [err instanceof Error ? err.message : String(err)],
      warnings: [],
    };
  }
}

async function probeHubForDoctor(
  hubUrl: string,
  token: string | undefined,
): Promise<DoctorHubCheckResult> {
  const base = hubUrl.replace(/\/+$/, "");
  const headers = token ? { authorization: `Bearer ${token}` } : undefined;
  let reachable = false;
  let healthOk = false;
  let authenticated = false;
  let healthStatus: number | undefined;
  let authStatus: number | undefined;
  let error: string | undefined;

  try {
    const healthRes = await fetch(`${base}/api/v1/health`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3_000),
    });
    reachable = true;
    healthStatus = healthRes.status;
    healthOk = healthRes.ok;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    return {
      checked: true,
      hubUrl: base,
      reachable: false,
      healthOk: false,
      authenticated: false,
      error,
    };
  }

  try {
    const authRes = await fetch(`${base}/api/v1/auth/status`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3_000),
    });
    authStatus = authRes.status;
    if (authRes.ok) {
      const body = (await authRes.json().catch(() => ({}))) as { authenticated?: boolean };
      authenticated = body.authenticated === true;
      if (!healthOk && healthStatus === 401 && authenticated) {
        healthOk = true;
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return {
    checked: true,
    hubUrl: base,
    reachable,
    healthOk,
    authenticated,
    ...(healthStatus !== undefined ? { healthStatus } : {}),
    ...(authStatus !== undefined ? { authStatus } : {}),
    ...(error ? { error } : {}),
  };
}

export function parseDirectTokenFromFileContent(raw: string): string | null {
  const clean = stripUtf8Bom(raw);
  const envMatch = /^\s*(?:export\s+)?NOUS_API_TOKEN\s*=\s*(.+)$/m.exec(clean);
  if (envMatch?.[1]) {
    let val = envMatch[1].trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim();
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }
    return val || null;
  }
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let val = trimmed;
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim();
    }
    return val || null;
  }
  return null;
}

export function readDirectTokenFromFile(filePath: string): string {
  const resolved = resolve(filePath.trim());
  if (!existsSync(resolved)) {
    throw new CliError(`Direct token file not found: ${resolved}`, {
      code: "CLI_USAGE_ERROR",
      exitCode: 2,
    });
  }
  const token = parseDirectTokenFromFileContent(readFileSync(resolved, "utf-8"));
  if (!token) {
    throw new CliError(
      `Direct token file "${resolved}" did not contain a valid NOUS_API_TOKEN or raw token line.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return token;
}

export function registerSystemCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  program
    .command("doctor")
    .description("Check or repair local node dependencies, profile permissions, isolation, and Hub health")
    .option("--manifest <path>", "Path to binary-manifest.json (defaults to bundled manifest)")
    .option("--sync", "Download & SHA-256 verify pinned binaries from binary-manifest.json", false)
    .option("--fix", "Repair overly permissive profile credentials/keys permissions (and sync if --sync)", false)
    .option("--profile <name>", "Isolated profile name to validate/repair")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--check-hub", "Explicitly probe Hub /api/v1/health and /api/v1/auth/status", false)
    .option("--dry-run", "Show planned --sync or --fix actions without mutating disk", false)
    .option("--install-npm", "Also install pinned npm CLI packages during --sync", false)
    .option("--bin-dir <dir>", "Target install directory for standalone binaries")
    .action(async (opts) => {
      const globalOpts = program.opts<{
        hub?: string;
        profile?: string;
        token?: string;
        json: boolean;
      }>();
      const { resolveBundledToolBinDirs, runDoctor, syncManifestDependencies } = await import(
        "@nous/node-runtimes"
      );
      const extraBinDirs = resolveBundledToolBinDirs({
        extraDirs: opts.binDir ? [resolve(opts.binDir)] : undefined,
      });

      const isExtendedMode = Boolean(opts.fix || opts.profile || opts.checkHub);

      if (opts.sync && !opts.fix && !opts.profile && !opts.checkHub) {
        const syncReport = await syncManifestDependencies({
          manifestPath: opts.manifest,
          extraBinDirs,
          dryRun: Boolean(opts.dryRun),
          installNpmPackages: Boolean(opts.installNpm),
          installBinDir: opts.binDir ? resolve(opts.binDir) : undefined,
        });
        printOut(syncReport, globalOpts.json);
        if (!syncReport.allSynced || !syncReport.doctor.healthy) process.exitCode = 1;
        return;
      }

      if (!isExtendedMode) {
        const report = await runDoctor({
          manifestPath: opts.manifest,
          extraBinDirs,
        });
        printOut(report, globalOpts.json);
        if (!report.healthy) process.exitCode = 1;
        return;
      }

      const profilesRoot = String(opts.profilesRoot || defaultProfilesBaseDir());
      const resolvedProfileName =
        String(
          opts.profile ??
            globalOpts.profile ??
            process.env.NOUS_PROFILE ??
            readCurrentProfileName(profilesRoot) ??
            "",
        ).trim() || null;

      const resolveDoctorHubUrl = (cfg?: NousProfileConfig): string => {
        if (globalOpts.hub?.trim()) return globalOpts.hub.trim();
        if (cfg) {
          const rawHost = cfg.hub.host.trim();
          const host =
            !rawHost || rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
              ? "127.0.0.1"
              : rawHost;
          return `http://${host}:${cfg.hub.port}`;
        }
        return defaultHubUrl(resolvedProfileName ?? undefined);
      };

      const resolveDoctorToken = (cfg?: NousProfileConfig): string | undefined => {
        if (globalOpts.token?.trim()) return globalOpts.token.trim();
        if (cfg && existsSync(cfg.paths.credentialsFile)) {
          try {
            const raw = readFileSync(cfg.paths.credentialsFile, "utf-8");
            const m = /^\s*NOUS_API_TOKEN\s*=\s*["']?([^"'\r\n]+)["']?/m.exec(raw);
            if (m?.[1]?.trim()) return m[1].trim();
          } catch {
            // fallback below
          }
        }
        return resolveCliToken(globalOpts.token, resolvedProfileName ?? undefined);
      };

      const captureSnapshot = async () => {
        const doctor = await runDoctor({
          manifestPath: opts.manifest,
          extraBinDirs,
        });
        const profileRaw = await inspectProfileForDoctor(resolvedProfileName, profilesRoot);
        const isolation = await inspectMultiProfileIsolation(profilesRoot);
        const hubUrl = resolveDoctorHubUrl(profileRaw.parsedConfig);
        const token = resolveDoctorToken(profileRaw.parsedConfig);
        const hub = await probeHubForDoctor(hubUrl, token);
        const { parsedConfig, ...profile } = profileRaw;
        return {
          snapshot: { doctor, profile, isolation, hub },
          parsedConfig,
        };
      };

      const beforeRes = await captureSnapshot();
      const actionsTaken: DoctorFixAction[] = [];

      if (opts.fix) {
        const cfg = beforeRes.parsedConfig;
        if (cfg && process.platform !== "win32") {
          if (!beforeRes.snapshot.profile.credentialsPermOk && existsSync(cfg.paths.credentialsFile)) {
            if (opts.dryRun) {
              actionsTaken.push({
                action: "chmod_credentials",
                target: cfg.paths.credentialsFile,
                status: "would_fix",
                detail: `${beforeRes.snapshot.profile.credentialsMode} -> 0600`,
              });
            } else {
              try {
                chmodSync(cfg.paths.credentialsFile, 0o600);
                actionsTaken.push({
                  action: "chmod_credentials",
                  target: cfg.paths.credentialsFile,
                  status: "fixed",
                  detail: `${beforeRes.snapshot.profile.credentialsMode} -> 0600`,
                });
              } catch (err) {
                actionsTaken.push({
                  action: "chmod_credentials",
                  target: cfg.paths.credentialsFile,
                  status: "failed",
                  detail: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
          if (!beforeRes.snapshot.profile.keysDirPermOk && existsSync(cfg.paths.keysDir)) {
            if (opts.dryRun) {
              actionsTaken.push({
                action: "chmod_keys_dir",
                target: cfg.paths.keysDir,
                status: "would_fix",
                detail: `${beforeRes.snapshot.profile.keysDirMode} -> 0700`,
              });
            } else {
              try {
                chmodSync(cfg.paths.keysDir, 0o700);
                actionsTaken.push({
                  action: "chmod_keys_dir",
                  target: cfg.paths.keysDir,
                  status: "fixed",
                  detail: `${beforeRes.snapshot.profile.keysDirMode} -> 0700`,
                });
              } catch (err) {
                actionsTaken.push({
                  action: "chmod_keys_dir",
                  target: cfg.paths.keysDir,
                  status: "failed",
                  detail: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
        }

        if (opts.sync) {
          const syncReport = await syncManifestDependencies({
            manifestPath: opts.manifest,
            extraBinDirs,
            dryRun: Boolean(opts.dryRun),
            installNpmPackages: Boolean(opts.installNpm),
            installBinDir: opts.binDir ? resolve(opts.binDir) : undefined,
          });
          actionsTaken.push({
            action: "sync_manifest_binaries",
            target: opts.manifest ?? "bundled-manifest",
            status: opts.dryRun ? "would_fix" : syncReport.allSynced ? "fixed" : "failed",
            detail: `allSynced=${String(syncReport.allSynced)}`,
          });
        }
      }

      const afterRes = opts.fix ? await captureSnapshot() : beforeRes;
      const hubRequiredOk = opts.checkHub
        ? afterRes.snapshot.hub.reachable && afterRes.snapshot.hub.healthOk
        : true;
      const ok =
        afterRes.snapshot.doctor.healthy &&
        afterRes.snapshot.profile.ok &&
        afterRes.snapshot.isolation.isolated &&
        hubRequiredOk;

      const output = {
        before: beforeRes.snapshot,
        actionsTaken,
        after: afterRes.snapshot,
        ok,
      };
      printOut(output, globalOpts.json);
      if (!ok) process.exitCode = 1;
    });
  const profileCmd = program.command("profile").description("Manage physically isolated dual-instance profiles (work / home)");
  profileCmd
    .command("init")
    .option("--profile <name>", "Profile name (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Hub bind host")
    .option("--port <port>", "Hub bind port")
    .option("--node-id <id>", "Local Node ID")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory")
    .option("--force", "Overwrite existing profile.json", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const profileName = requireProfileOption(opts.profile, g.profile);
      const port =
        opts.port !== undefined ? parseBoundedIntOption(opts.port, "--port", 1, 65535) : undefined;
      const { initProfile } = await import("../profile-config.js");
      const res = initProfile({
        profile: profileName,
        baseDir: opts.profilesRoot,
        host: opts.host,
        port,
        nodeId: opts.nodeId,
        webDistDir: opts.webDist,
        force: Boolean(opts.force),
      });
      printOut(res, g.json);
    });
  profileCmd
    .command("show")
    .option("--profile <name>", "Profile name")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const profileName = requireProfileOption(opts.profile, g.profile);
      const { loadProfile } = await import("../profile-config.js");
      printOut(loadProfile(profileName, opts.profilesRoot), g.json);
    });
  profileCmd
    .command("validate")
    .description("Verify 100% physical isolation across multiple profiles (zero shared DB/secrets/ports)")
    .requiredOption("--profiles <list>", "Comma-separated profile names (e.g. work,home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const names = String(opts.profiles)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const { validateProfilesIsolation } = await import("../profile-config.js");
      const report = validateProfilesIsolation(names, opts.profilesRoot);
      printOut(report, g.json);
      if (!report.isolated) process.exitCode = 1;
    });
  const deployCmd = program.command("deploy").description("Render 3-OS daemon templates (systemd --user / LaunchAgent / Task Scheduler InteractiveToken)");
  deployCmd
    .command("render")
    .option("--profile <name>", "Isolated profile name (e.g. work, home)")
    .requiredOption("--os <os>", "Target OS: linux | macos | windows")
    .option("--role <role>", "Daemon role: hub | node | all-in-one", "all-in-one")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--cli-entry <path>", "Explicit absolute path to Nous CLI entrypoint (defaults to installed dist/index.js)")
    .option("--node-bin <path>", "Explicit persistent path to the node executable")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const profileName = requireProfileOption(opts.profile, g.profile);
      const { loadProfile, parseDeployRole, parseDeployTargetOs, renderDeploymentArtifact } =
        await import("../profile-config.js");
      const os = parseDeployTargetOs(opts.os);
      const role = parseDeployRole(opts.role);
      const cfg = loadProfile(profileName, opts.profilesRoot);
      const artifact = renderDeploymentArtifact({
        profile: cfg,
        os,
        role,
        cliEntry: opts.cliEntry,
        nodeBin: opts.nodeBin,
      });
      if (!g.json && artifact.warnings.length > 0) {
        for (const w of artifact.warnings) {
          console.error(`[nous deploy] ${w}`);
        }
      }
      printOut(g.json ? artifact : artifact.content, g.json);
    });
  const lifecycleCmd = program
    .command("lifecycle")
    .description("Cross-platform detached self-restart & self-upgrade with anti-brick rollback and post-restart resume");
  lifecycleCmd
    .command("restart")
    .description("Safely restart Nous Hub/Node services (optionally detached from current process tree)")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--target <target>", "Target service scope: hub | node | all", "all")
    .option("--detached", "Spawn detached maintenance runner outside current process tree", false)
    .option("--operation-id <id>", "Optional operation ID (lcr_...) for correlation")
    .option("--report-session <sessionId>", "Session ID to automatically resume after restart")
    .option("--report-bot <botId>", "Origin Bot ID for post-restart report")
    .option("--health-timeout-sec <sec>", "Health check watchdog timeout in seconds (1..600)", "30")
    .option("--hub-health-url <url>", "Override Hub base URL polled for /api/v1/health")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; token?: string; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const { LifecycleTargetSchema } = await import("@nous/protocol");
      const target = LifecycleTargetSchema.parse(String(opts.target).trim());
      const healthTimeoutSec = parseBoundedIntOption(
        opts.healthTimeoutSec,
        "--health-timeout-sec",
        1,
        600,
      );
      const { runLifecycleCommand } = await import("../lifecycle.js");
      const res = await runLifecycleCommand({
        operationId: opts.operationId,
        action: "restart",
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        target,
        detached: Boolean(opts.detached),
        reportSessionId: opts.reportSession,
        reportBotId: opts.reportBot,
        healthTimeoutSec,
        hubHealthUrl: opts.hubHealthUrl,
        token: g.token,
      });
      printOut(res, g.json);
      if (!res.ok) process.exitCode = 1;
    });
  lifecycleCmd
    .command("upgrade")
    .description("Safely upgrade Nous from an official release (SHA-256 verified) or local build with anti-brick rollback")
    .option("--from-release <tag>", "Official GitHub release tag (e.g. v0.8.0)")
    .option("--from-local <dirOrRef>", "Local built runtime directory or Git ref")
    .option("--release-base-url <url>", "Optional release download base URL override (mirror/testing)")
    .option("--install-dir <dir>", "Override active Nous runtime installation directory")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--target <target>", "Target service scope: hub | node | all", "all")
    .option("--detached", "Spawn detached maintenance runner outside current process tree", false)
    .option("--operation-id <id>", "Optional operation ID (lcr_...) for correlation")
    .option("--report-session <sessionId>", "Session ID to automatically resume after upgrade/rollback")
    .option("--report-bot <botId>", "Origin Bot ID for post-restart report")
    .option("--health-timeout-sec <sec>", "Anti-brick health watchdog timeout in seconds (1..600)", "30")
    .option("--no-rollback", "Disable automatic anti-brick rollback on health check failure")
    .option("--hub-health-url <url>", "Override Hub base URL polled for /api/v1/health")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; token?: string; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const { LifecycleTargetSchema } = await import("@nous/protocol");
      const target = LifecycleTargetSchema.parse(String(opts.target).trim());
      const healthTimeoutSec = parseBoundedIntOption(
        opts.healthTimeoutSec,
        "--health-timeout-sec",
        1,
        600,
      );
      const { runLifecycleCommand } = await import("../lifecycle.js");
      const res = await runLifecycleCommand({
        operationId: opts.operationId,
        action: "upgrade",
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        target,
        fromRelease: opts.fromRelease,
        fromLocal: opts.fromLocal,
        releaseBaseUrl: opts.releaseBaseUrl,
        installDir: opts.installDir,
        detached: Boolean(opts.detached),
        noRollback: opts.rollback === false,
        reportSessionId: opts.reportSession,
        reportBotId: opts.reportBot,
        healthTimeoutSec,
        hubHealthUrl: opts.hubHealthUrl,
        token: g.token,
      });
      printOut(res, g.json);
      if (!res.ok) process.exitCode = 1;
    });
  lifecycleCmd
    .command("status [operationId]")
    .description("Inspect lifecycle operation status (queries Hub API with automatic local log/SQLite fallback)")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--local", "Read directly from local profile status JSON files and SQLite without calling Hub", false)
    .option("--limit <n>", "Maximum operations to list", "20")
    .action(async (operationId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const limit = parseBoundedIntOption(opts.limit, "--limit", 1, 100);
      const { runLifecycleStatusCommand } = await import("../lifecycle.js");
      const res = await runLifecycleStatusCommand({
        operationId,
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        localOnly: Boolean(opts.local),
        limit,
        fetchFromHub: (path) => hubApi(path, undefined, { profile: resolvedProfile }),
      });
      printOut(res, g.json);
    });
  lifecycleCmd
    .command("drain")
    .description("Enter Hub graceful drain mode (pauses new turn dispatches without dropping queued turns)")
    .option("--wait <sec>", "Wait up to N seconds (0..300) for in-flight jobs to drain", "0")
    .option("--auto-undrain <sec>", "Safety TTL in seconds (5..3600) before Hub auto-resumes turns", "600")
    .option("--reason <text>", "Optional drain reason recorded in drain status")
    .option("--exclude-session <id>", "Exclude a specific session ID when checking active in-flight jobs")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const waitSec = parseBoundedIntOption(opts.wait, "--wait", 0, 300);
      const autoUndrainSec = parseBoundedIntOption(opts.autoUndrain, "--auto-undrain", 5, 3600);
      const waitMs = waitSec * 1000;
      const autoUndrainMs = autoUndrainSec * 1000;
      const body: Record<string, unknown> = {
        waitMs,
        autoUndrainMs,
        ...(opts.reason ? { reason: String(opts.reason) } : {}),
        ...(opts.excludeSession ? { excludeSessionId: String(opts.excludeSession).trim() } : {}),
      };
      const res = (await hubApi("/api/v1/lifecycle/drain", {
        method: "POST",
        body: JSON.stringify(body),
        ...(waitMs > 0 ? { signal: AbortSignal.timeout(Math.max(30_000, waitMs + 15_000)) } : {}),
      })) as { drained?: boolean };
      printOut(res, g.json);
      if (waitMs > 0 && res?.drained === false) {
        process.exitCode = 2;
      }
    });
  lifecycleCmd
    .command("undrain")
    .description("Exit Hub graceful drain mode and immediately resume queued turns")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi("/api/v1/lifecycle/undrain", {
        method: "POST",
      });
      printOut(res, g.json);
    });
  lifecycleCmd
    .command("drain-status")
    .description("Inspect Hub graceful drain status, active in-flight jobs, and queued turns")
    .option("--exclude-session <id>", "Exclude a specific session ID when checking active in-flight jobs")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.excludeSession) qs.set("excludeSessionId", String(opts.excludeSession).trim());
      const path = qs.toString() ? `/api/v1/lifecycle/drain?${qs.toString()}` : "/api/v1/lifecycle/drain";
      const res = await hubApi(path);
      printOut(res, g.json);
    });
  const skillsCmd = program.command("skills").description("Version-bound AI agent skill discovery & installer (agentskills.io)");
  skillsCmd
    .command("list")
    .description("List bundled agentskills.io skills (single external entrypoint `nous` + internal meta-skills)")
    .option("--skills-dir <dir>", "Optional custom skills directory")
    .action((opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      const skills = listBundledSkills(opts.skillsDir);
      printOut(
        globalOpts.json
          ? {
              version: CLI_VERSION,
              skills: skills.map(({ name, description, scope, references }) => ({
                name,
                description,
                scope,
                references,
              })),
            }
          : skills.map((s) => `${s.name} [${s.scope}] — ${s.description}`).join("\n"),
        globalOpts.json,
      );
    });
  skillsCmd
    .command("get [name]")
    .description("Print the CLI manual (no args), a skill SKILL.md (`nous`), or a sub-reference (`nous/browser`)")
    .option("--skills-dir <dir>", "Optional custom skills directory")
    .action((name: string | undefined, opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      if (!name) {
        printOut(
          globalOpts.json ? { version: CLI_VERSION, markdown: CLI_SKILLS_MANUAL } : CLI_SKILLS_MANUAL,
          globalOpts.json,
        );
        return;
      }
      const found = readBundledSkill(name, opts.skillsDir);
      if (!found) {
        throw new Error(`Unknown skill or reference "${name}". Run \`nous skills list\` to see available skills.`);
      }
      printOut(
        globalOpts.json ? { version: CLI_VERSION, ...found } : found.markdown,
        globalOpts.json,
      );
    });
  skillsCmd
    .command("install")
    .description("Install the single `nous` agentskills.io skill (+ references/) into external AI tools")
    .option("--target <target>", "claude | codex | antigravity | cursor | agents | all", "agents")
    .option("--include-meta", "Also install internal platform meta-skills (bot-architect, plugin-builder, skill-distiller)", false)
    .option("--dir <dir>", "Override install directory directly")
    .option("--project <dir>", "Project root when --target agents or all", process.cwd())
    .option("--skills-dir <dir>", "Optional custom source skills directory")
    .option("--no-force", "Skip overwriting existing SKILL.md files")
    .action((opts) => {
      const globalOpts = program.opts<{ json: boolean }>();
      const target = parseSkillInstallTarget(opts.target);
      const res = installBundledSkills({
        target,
        includeMeta: Boolean(opts.includeMeta),
        customDir: opts.dir,
        projectDir: opts.project,
        skillsDir: opts.skillsDir,
        force: opts.force,
      });
      printOut(res, globalOpts.json);
    });
  const hooksCmd = program
    .command("hooks")
    .description("Inspect Hub Lifecycle Hooks (Guard + Observer) and audit run history");
  hooksCmd
    .command("list")
    .description("List registered Hub lifecycle hooks and summary statistics")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi("/api/v1/hooks");
      printOut(res, g.json);
    });
  hooksCmd
    .command("runs")
    .description("Query persisted Hub hook execution audit runs (hub_hook_runs)")
    .option("--event <eventName>", "Filter by hook event name (e.g. before_tool_call, after_turn)")
    .option("--kind <kind>", "Filter by hook kind (guard|observer)")
    .option("--hook <hookId>", "Filter by hook ID")
    .option("--session <sessionId>", "Filter by session ID")
    .option("--bot <botId>", "Filter by bot ID")
    .option("--tool <toolName>", "Filter by tool name")
    .option("--outcome <outcome>", "Filter by outcome (allow|deny|escalate_l2|observed|timeout|error)")
    .option("--limit <n>", "Maximum audit rows to return (1..500)", "50")
    .option("--offset <n>", "Pagination offset (non-negative integer)", "0")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const limit = parseBoundedIntOption(opts.limit, "--limit", 1, 500);
      const offset = parseNonNegativeIntOption(opts.offset, "--offset");
      const qs = new URLSearchParams();
      qs.set("limit", String(limit));
      if (offset > 0) qs.set("offset", String(offset));
      if (opts.event) qs.set("event", String(opts.event).trim());
      if (opts.kind) qs.set("kind", String(opts.kind).trim());
      if (opts.hook) qs.set("hookId", String(opts.hook).trim());
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.tool) qs.set("toolName", String(opts.tool).trim());
      if (opts.outcome) qs.set("outcome", String(opts.outcome).trim());
      const res = await hubApi(`/api/v1/hooks/runs?${qs.toString()}`);
      printOut(res, g.json);
    });
  hooksCmd
    .command("test")
    .description("Dry-run Hub lifecycle hooks against a sample context (zero side effects, zero audit writes)")
    .requiredOption("--event <eventName>", "Hook event name (e.g. before_tool_call, before_turn, after_turn)")
    .option("--tool <toolName>", "Sample tool name")
    .option("--prompt <text>", "Sample user prompt text")
    .option("--args <json>", "Optional JSON object string for sample tool arguments")
    .option("--bot <botId>", "Optional bot ID, slug, or name")
    .option("--session <sessionId>", "Optional session ID")
    .option("--hook <hookId>", "Optional single hook ID to evaluate")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {
        event: String(opts.event).trim(),
      };
      if (opts.tool !== undefined) body.toolName = String(opts.tool);
      if (opts.prompt !== undefined) body.userPrompt = String(opts.prompt);
      if (opts.args !== undefined) {
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(String(opts.args));
        } catch (err) {
          throw new Error(`Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
          throw new Error("--args must be a JSON object");
        }
        body.args = parsedArgs;
      }
      if (opts.bot !== undefined) body.botId = String(opts.bot).trim();
      if (opts.session !== undefined) body.sessionId = String(opts.session).trim();
      if (opts.hook !== undefined) body.hookId = String(opts.hook).trim();
      const res = await hubApi("/api/v1/hooks/dry-run", {
        method: "POST",
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });
  hooksCmd
    .command("add")
    .description("Register a runtime Hub lifecycle hook (declarative or webhook)")
    .requiredOption("--name <name>", "Hook display name (also derives default ID if --id omitted)")
    .requiredOption("--event <event>", "Comma-separated hook event name(s) (e.g. before_tool_call, after_turn)")
    .option("--type <type>", "Handler type: declarative|webhook|local", "declarative")
    .option("--id <hookId>", "Optional explicit hook ID")
    .option("--kind <kind>", "Hook kind: guard|observer (inferred from --event if omitted)")
    .option("--decision <decision>", "Guard decision for declarative hooks: allow|deny|escalate_l2")
    .option("--url <webhookUrl>", "HTTP/HTTPS webhook URL when --type webhook")
    .option("--bot <botId>", "Optional bot ID/slug scope filter")
    .option("--tool <toolPattern>", "Optional tool name glob or /regex/ filter")
    .option("--input-pattern <pattern>", "Optional substring or /regex/ filter against args/prompt")
    .option("--reason <text>", "Optional human-readable reason recorded on hook match")
    .option("--disabled", "Register hook in disabled state", false)
    .option("--config <json>", "Optional JSON object of additional hook fields (decision, priority, timeoutMs, etc.)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      let extraConfig: Record<string, unknown> = {};
      if (opts.config !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(opts.config));
        } catch (err) {
          throw new Error(`Invalid --config JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("--config must be a JSON object");
        }
        extraConfig = parsed as Record<string, unknown>;
      }
      const events = splitCsv(String(opts.event)) ?? [];
      if (events.length === 0) {
        throw new Error("--event must specify at least one hook event name.");
      }
      const isGuardEvent = events.every((e) => e === "before_tool_call" || e === "before_turn");
      const kind = String(opts.kind ?? extraConfig.kind ?? (isGuardEvent ? "guard" : "observer")).trim();
      const handlerType = String(opts.type ?? extraConfig.handlerType ?? "declarative").trim();
      const rawName = String(opts.name).trim();
      const derivedId =
        String(opts.id ?? extraConfig.id ?? "").trim() ||
        rawName
          .toLowerCase()
          .replace(/[^a-z0-9_.:-]+/g, "-")
          .replace(/^-+|-+$/g, "") ||
        `hook-${Date.now()}`;
      const body: Record<string, unknown> = {
        ...extraConfig,
        id: derivedId,
        name: rawName,
        kind,
        events,
        handlerType,
        ...(opts.url !== undefined ? { webhookUrl: String(opts.url).trim() } : {}),
        ...(opts.bot !== undefined ? { botId: String(opts.bot).trim() } : {}),
        ...(opts.tool !== undefined ? { toolPattern: String(opts.tool).trim() } : {}),
        ...(opts.inputPattern !== undefined ? { inputPattern: String(opts.inputPattern) } : {}),
        ...(opts.reason !== undefined ? { reason: String(opts.reason) } : {}),
        ...(opts.decision !== undefined ? { decision: String(opts.decision).trim() } : {}),
        ...(opts.disabled ? { enabled: false } : {}),
      };
      if (kind === "guard" && handlerType === "declarative" && body.decision === undefined && body.action === undefined) {
        body.decision = "allow";
      }
      const res = await hubApi("/api/v1/hooks", {
        method: "POST",
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });
  hooksCmd
    .command("update <hookId>")
    .description("Update an existing runtime Hub lifecycle hook")
    .option("--enabled", "Enable the hook")
    .option("--disabled", "Disable the hook")
    .option("--name <name>", "Updated hook display name")
    .option("--event <event>", "Updated comma-separated hook event name(s)")
    .option("--decision <decision>", "Updated guard decision: allow|deny|escalate_l2")
    .option("--url <webhookUrl>", "Updated webhook URL")
    .option("--bot <botId>", "Updated bot ID filter (or `clear` to remove)")
    .option("--tool <toolPattern>", "Updated tool pattern filter (or `clear` to remove)")
    .option("--reason <text>", "Updated reason text")
    .option("--config <json>", "Optional JSON object of additional fields to patch")
    .action(async (hookId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      let patch: Record<string, unknown> = {};
      if (opts.config !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(opts.config));
        } catch (err) {
          throw new Error(`Invalid --config JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("--config must be a JSON object");
        }
        patch = { ...(parsed as Record<string, unknown>) };
      }
      if (opts.enabled && opts.disabled) {
        throw new Error("Cannot pass both --enabled and --disabled.");
      }
      if (opts.enabled) patch.enabled = true;
      if (opts.disabled) patch.enabled = false;
      if (opts.name !== undefined) patch.name = String(opts.name).trim();
      if (opts.event !== undefined) patch.events = splitCsv(String(opts.event)) ?? [];
      if (opts.decision !== undefined) patch.decision = String(opts.decision).trim();
      if (opts.url !== undefined) patch.webhookUrl = String(opts.url).trim();
      if (opts.bot !== undefined) {
        patch.botId = opts.bot === "clear" || opts.bot === "" ? null : String(opts.bot).trim();
      }
      if (opts.tool !== undefined) {
        patch.toolPattern = opts.tool === "clear" || opts.tool === "" ? null : String(opts.tool).trim();
      }
      if (opts.reason !== undefined) patch.reason = String(opts.reason);
      const res = await hubApi(`/api/v1/hooks/${encodeURIComponent(hookId.trim())}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      printOut(res, g.json);
    });
  hooksCmd
    .command("delete <hookId>")
    .description("Delete a registered runtime Hub lifecycle hook")
    .action(async (hookId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(`/api/v1/hooks/${encodeURIComponent(hookId.trim())}`, {
        method: "DELETE",
      });
      printOut(res, g.json);
    });

  const relayCmd = program
    .command("relay")
    .description("Manage optional self-hosted E2EE Blind Relay (CloudPort & Relay Federation)");
  relayCmd
    .command("status")
    .description("Inspect Hub CloudPort / E2EE relay status and boundary allowance")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi("/api/v1/relay/status");
      printOut(res, g.json);
    });
  relayCmd
    .command("identity")
    .description(
      "Load or initialize the local persistent Ed25519 relay identity keypair (outputs public key & fingerprint only; never prints private key)",
    )
    .option("--profile <name>", "Isolated profile name (defaults to active profile)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--key-path <path>", "Explicit 0600 Ed25519 identity private key PEM path")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean; profile?: string }>();
      const { join } = await import("node:path");
      const { loadOrCreateIdentityKeyPair } = await import("@nous/cloud-relay");
      const { loadProfile } = await import("../profiles.js");
      let resolvedProfile: string | null = null;
      let keyPath: string;
      if (opts.keyPath && String(opts.keyPath).trim()) {
        keyPath = resolve(String(opts.keyPath).trim());
      } else {
        const profileName = (opts.profile ?? g.profile ?? readCurrentProfileName(opts.profilesRoot) ?? "").trim();
        if (!profileName) {
          throw new CliError(
            "Provide --key-path <path> or --profile <name> (or set a default profile with `nous profile use <name>`).",
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        const cfg = loadProfile(profileName, opts.profilesRoot);
        resolvedProfile = cfg.profile;
        keyPath = cfg.hub.relay?.hubIdentityKeyPath
          ? resolve(cfg.hub.relay.hubIdentityKeyPath)
          : join(resolve(cfg.paths.keysDir), "hub-relay-ed25519.pem");
      }
      const identity = loadOrCreateIdentityKeyPair(keyPath);
      printOut(
        {
          profile: resolvedProfile,
          keyPath,
          publicKeyPem: identity.publicKeyPem,
          fingerprint: identity.fingerprint,
        },
        g.json,
      );
    });
  relayCmd
    .command("peers")
    .description("List paired remote E2EE relay peers (forbidden on work/intranet_only hubs)")
    .option("--status <status>", "Filter by status: all | active | revoked", "all")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.status) qs.set("status", String(opts.status).trim());
      const res = (await hubApi(`/api/v1/relay/peers?${qs.toString()}`)) as {
        peers?: Array<{
          peerId?: string;
          label?: string;
          status?: string;
          scopes?: string[];
          fingerprint?: string;
        }>;
      };
      if (g.json || !Array.isArray(res?.peers)) {
        printOut(res, g.json);
        return;
      }
      if (res.peers.length === 0) {
        printOut("No relay peers paired.", false);
        return;
      }
      const lines = [`Relay Peers (${res.peers.length}):`];
      for (const p of res.peers) {
        const peerId = String(p.peerId ?? "").padEnd(22, " ");
        const status = String(p.status ?? "unknown").padEnd(10, " ");
        const scopes = (Array.isArray(p.scopes) && p.scopes.length > 0 ? p.scopes : ["full"])
          .join(",")
          .padEnd(18, " ");
        const fp = typeof p.fingerprint === "string" ? p.fingerprint.slice(0, 12) : "-";
        const label = String(p.label ?? "").trim();
        lines.push(`  ${peerId} ${status} ${scopes} ${fp}  ${label}`);
      }
      printOut(lines.join("\n"), false);
    });
  relayCmd
    .command("pair-peer")
    .description(
      "Pair a remote Ed25519 peer public key (another Hub or relay client) on this Hub for E2EE tunnel access",
    )
    .requiredOption("--label <label>", "Human-readable peer label (e.g. home-hub, remote-cli)")
    .option("--peer-id <id>", "Optional stable peer ID")
    .option("--pubkey-pem <pem>", "Inline Ed25519 public key PEM")
    .option("--pubkey-file <path>", "Path to file containing Ed25519 public key PEM")
    .option("--scopes <csv>", "Comma-separated peer scopes (read_only,full,admin)", "full")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      let publicKeyPem = typeof opts.pubkeyPem === "string" ? opts.pubkeyPem.trim() : "";
      if (!publicKeyPem && typeof opts.pubkeyFile === "string" && opts.pubkeyFile.trim()) {
        const filePath = resolve(opts.pubkeyFile.trim());
        if (!existsSync(filePath)) {
          throw new CliError(`Public key file not found: ${filePath}`, {
            code: "CLI_USAGE_ERROR",
            exitCode: 2,
          });
        }
        publicKeyPem = readFileSync(filePath, "utf-8").trim();
      }
      if (!publicKeyPem) {
        throw new CliError("Provide either --pubkey-pem <pem> or --pubkey-file <path>.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const scopes = parseClientDeviceScopesCsv(String(opts.scopes ?? "full"), "--scopes");
      const body: Record<string, unknown> = {
        label: String(opts.label).trim(),
        publicKeyPem,
        scopes,
        ...(opts.peerId ? { peerId: String(opts.peerId).trim() } : {}),
      };
      const res = await hubApi("/api/v1/relay/peers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });
  relayCmd
    .command("update-peer <peerId>")
    .description("Update a paired E2EE relay peer's label and/or permission scopes (admin-only)")
    .option("--label <name>", "Updated human-readable peer label")
    .option("--scopes <csv>", "Comma-separated peer scopes (read_only,full,admin)")
    .action(async (peerId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {};
      if (opts.label !== undefined) {
        const label = String(opts.label).trim();
        if (!label) {
          throw new CliError("Invalid --label: must be a non-empty string.", {
            code: "CLI_USAGE_ERROR",
            exitCode: 2,
          });
        }
        body.label = label;
      }
      if (opts.scopes !== undefined) {
        body.scopes = parseClientDeviceScopesCsv(String(opts.scopes), "--scopes");
      }
      if (Object.keys(body).length === 0) {
        throw new CliError("Provide at least one of --label <name> or --scopes <csv>.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const res = await hubApi(`/api/v1/relay/peers/${encodeURIComponent(peerId.trim())}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });
  relayCmd
    .command("revoke <peerId>")
    .description("Revoke a paired E2EE relay peer and immediately disconnect its tunnel")
    .action(async (peerId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(`/api/v1/relay/peers/${encodeURIComponent(peerId)}/revoke`, {
        method: "POST",
      });
      printOut(res, g.json);
    });
  relayCmd
    .command("proxy")
    .description(
      "Start a local loopback HTTP + /ws/ui + /ws/browser bridge forwarding Web/Desktop/CLI traffic to a remote NAT/intranet Hub over an E2EE Blind Relay (with optional LAN-direct-first auto-failover)",
    )
    .requiredOption("--relay-url <url>", "Blind relay WebSocket URL (wss://... or loopback ws:// with --allow-local-insecure-ws)")
    .option("--hub-pubkey-pem <pem>", "Pinned remote Hub Ed25519 public key PEM")
    .option("--hub-pubkey-file <path>", "Path to file containing remote Hub Ed25519 public key PEM")
    .option("--room-id <id>", "Optional relay room ID (defaults to remote Hub public key fingerprint)")
    .option("--profile <name>", "Local profile whose relay identity keypair is used (defaults to active profile)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--key-path <path>", "Explicit 0600 Ed25519 caller identity private key PEM path")
    .option("--proxy-url <url>", "Optional outbound HTTP CONNECT proxy URL for dialing the relay")
    .option("--direct-url <url>", "Optional direct LAN Hub HTTP(S) base URL for LAN-first auto-failover (verified via Hub fingerprint)")
    .option("--direct-token-file <path>", "Path to a 0600 .env file (NOUS_API_TOKEN=...) or raw single-line token file for direct LAN auth (never logged)")
    .option("--direct-token-env <envName>", "Environment variable name holding the Hub API token for direct LAN auth (never logged)")
    .option("--direct-probe-timeout-ms <ms>", "LAN direct health/identity probe timeout in ms", "800")
    .option("--direct-probe-interval-ms <ms>", "Background LAN direct re-probe interval in ms (0 disables)", "10000")
    .option("--host <host>", "Local HTTP listen host (loopback enforced by default)", "127.0.0.1")
    .option("--port <port>", "Local HTTP listen port (0 for ephemeral)", "18787")
    .option("--timeout-ms <ms>", "Per-request tunnel HTTP/WS timeout in ms", "30000")
    .option(
      "--allowed-origin <origin>",
      "Additional trusted Origin allowed to access the local proxy (repeatable)",
      (value: string, prev: string[]) => [...prev, value],
      [] as string[],
    )
    .option(
      "--local-token <token>",
      "Optional local access token protecting /api/*, /ws/ui, and /ws/browser/* on the local proxy port",
    )
    .option(
      "--generate-local-token",
      "Generate a random local access token at startup to protect /api/*, /ws/ui, and /ws/browser/* on the local proxy port",
      false,
    )
    .option(
      "--allow-non-loopback",
      "Explicitly allow binding to a non-loopback host (requires caution; combine with --local-token)",
      false,
    )
    .option(
      "--allow-local-insecure-ws",
      "Allow cleartext ws:// ONLY for loopback relay URLs in local tests",
      false,
    )
    .action(async (opts) => {
      const g = program.opts<{ profile?: string }>();
      const { randomBytes } = await import("node:crypto");
      const { join } = await import("node:path");
      const { createLocalRelayProxyServer, loadOrCreateIdentityKeyPair } = await import(
        "@nous/cloud-relay"
      );
      const { loadProfile } = await import("../profiles.js");

      const port = parseBoundedIntOption(opts.port, "--port", 0, 65535);
      const timeoutMs = parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1000, 300_000);
      const directProbeTimeoutMs = parseBoundedIntOption(
        opts.directProbeTimeoutMs,
        "--direct-probe-timeout-ms",
        100,
        30_000,
      );
      const directProbeIntervalMs = parseBoundedIntOption(
        opts.directProbeIntervalMs,
        "--direct-probe-interval-ms",
        0,
        3_600_000,
      );
      if (opts.directTokenFile && opts.directTokenEnv) {
        throw new CliError(
          "Provide at most one of --direct-token-file <path> or --direct-token-env <envName>.",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      let directToken: string | undefined;
      if (typeof opts.directTokenFile === "string" && opts.directTokenFile.trim()) {
        directToken = readDirectTokenFromFile(opts.directTokenFile);
      } else if (typeof opts.directTokenEnv === "string" && opts.directTokenEnv.trim()) {
        const envName = opts.directTokenEnv.trim();
        const envVal = process.env[envName]?.trim();
        if (!envVal) {
          throw new CliError(
            `Direct token environment variable "${envName}" is not set or empty.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        directToken = envVal;
      }

      let hubPublicKeyPem = typeof opts.hubPubkeyPem === "string" ? opts.hubPubkeyPem.trim() : "";
      if (!hubPublicKeyPem && typeof opts.hubPubkeyFile === "string" && opts.hubPubkeyFile.trim()) {
        const pubPath = resolve(opts.hubPubkeyFile.trim());
        if (!existsSync(pubPath)) {
          throw new CliError(`Remote Hub public key file not found: ${pubPath}`, {
            code: "CLI_USAGE_ERROR",
            exitCode: 2,
          });
        }
        hubPublicKeyPem = readFileSync(pubPath, "utf-8").trim();
      }
      if (!hubPublicKeyPem) {
        throw new CliError(
          "Provide either --hub-pubkey-pem <pem> or --hub-pubkey-file <path>.",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }

      let keyPath: string;
      if (opts.keyPath && String(opts.keyPath).trim()) {
        keyPath = resolve(String(opts.keyPath).trim());
      } else {
        const profileName = (opts.profile ?? g.profile ?? readCurrentProfileName(opts.profilesRoot) ?? "").trim();
        if (!profileName) {
          throw new CliError(
            "Provide --key-path <path> or --profile <name> for caller Ed25519 identity.",
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        const cfg = loadProfile(profileName, opts.profilesRoot);
        keyPath = cfg.hub.relay?.hubIdentityKeyPath
          ? resolve(cfg.hub.relay.hubIdentityKeyPath)
          : join(resolve(cfg.paths.keysDir), "hub-relay-ed25519.pem");
      }

      const generatedToken = Boolean(opts.generateLocalToken)
        ? `nrp_${randomBytes(24).toString("base64url")}`
        : undefined;
      const localToken =
        typeof opts.localToken === "string" && opts.localToken.trim()
          ? opts.localToken.trim()
          : generatedToken;

      const peerIdentity = loadOrCreateIdentityKeyPair(keyPath);
      const proxyServer = createLocalRelayProxyServer({
        relayUrl: String(opts.relayUrl).trim(),
        peerIdentity,
        hubPublicKeyPem,
        ...(opts.roomId ? { roomId: String(opts.roomId).trim() } : {}),
        ...(opts.proxyUrl ? { proxyUrl: String(opts.proxyUrl).trim() } : {}),
        ...(opts.directUrl ? { directUrl: String(opts.directUrl).trim() } : {}),
        ...(directToken ? { directToken } : {}),
        directProbeTimeoutMs,
        directProbeIntervalMs,
        allowLocalInsecureWs: Boolean(opts.allowLocalInsecureWs),
        host: String(opts.host).trim() || "127.0.0.1",
        port,
        allowNonLoopback: Boolean(opts.allowNonLoopback),
        timeoutMs,
        ...(Array.isArray(opts.allowedOrigin) && opts.allowedOrigin.length > 0
          ? { allowedOrigins: opts.allowedOrigin as string[] }
          : {}),
        ...(localToken ? { localToken } : {}),
      });

      const info = await proxyServer.start();
      console.log(
        JSON.stringify({
          status: "relay_proxy_started",
          listenUrl: info.listenUrl,
          wsUiUrl: info.wsUiUrl,
          relayUrl: info.relayUrl,
          peerFingerprint: info.peerFingerprint,
          hubFingerprint: info.hubFingerprint,
          transport: info.transport,
          directConfigured: info.directConfigured,
          localAuthEnabled: info.localAuthEnabled,
          ...(generatedToken ? { localToken: generatedToken } : {}),
        }),
      );

      const shutdown = () => {
        void proxyServer.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  relayCmd
    .command("server")
    .description("Start a standalone self-hosted zero-knowledge E2EE blind relay server")
    .requiredOption("--port <port>", "TCP port to listen on (0..65535)")
    .option("--host <host>", "Bind host address", "127.0.0.1")
    .option("--max-frame-bytes <bytes>", "Maximum WebSocket frame size in bytes", "1048576")
    .option("--idle-timeout-ms <ms>", "Idle connection timeout in ms (0 disables)", "300000")
    .action(async (opts) => {
      const port = parseBoundedIntOption(opts.port, "--port", 0, 65535);
      const maxFrameBytes = parseBoundedIntOption(
        opts.maxFrameBytes,
        "--max-frame-bytes",
        1024,
        16_777_216,
      );
      const idleTimeoutMs = parseBoundedIntOption(
        opts.idleTimeoutMs,
        "--idle-timeout-ms",
        0,
        86_400_000,
      );
      const { createBlindRelayServer } = await import("@nous/cloud-relay");
      const server = createBlindRelayServer({
        host: String(opts.host).trim() || "127.0.0.1",
        port,
        maxFrameBytes,
        idleTimeoutMs,
      });
      const info = await server.start();
      console.log(
        JSON.stringify({
          status: "blind_relay_started",
          ...info,
        }),
      );
      const shutdown = () => {
        void server.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  const webBundleCmd = program
    .command("web-bundle")
    .description("Manage zero-restart Hub Web bundle hot-reload manifests");
  webBundleCmd
    .command("refresh")
    .description("Re-scan Hub web-bundle dist directory from disk and broadcast web_bundle_updated to connected clients")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi("/api/v1/web-bundle/refresh", {
          method: "POST",
        }),
        g.json,
      );
    });

  program
    .command("schema [command]")
    .description("Print supported RPC methods, full CLI command tree, and version metadata")
    .action(async (commandQuery: string | undefined) => {
      if (commandQuery && commandQuery.trim()) {
        const target = findSchemaTargetCommand(program, commandQuery);
        if (!target) {
          throw new CliError(
            `Unknown command "${commandQuery}". Run \`nous schema\` to list all available commands.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        printOut(
          {
            version: CLI_VERSION,
            command: target.name(),
            commandTree: introspectCommandTree(target),
          },
          true,
        );
        return;
      }
      const { RpcMethodSchemas } = await import("@nous/protocol");
      printOut(
        {
          version: CLI_VERSION,
          commands: program.commands.map((c) => c.name()),
          commandTree: introspectCommandTree(program),
          bundledSkills: listBundledSkills().map((s) => s.name),
          rpcMethods: Object.keys(RpcMethodSchemas),
        },
        true,
      );
    });
}
