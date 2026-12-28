import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FeishuChannelAdapter } from "@nous/channel-feishu";
import type { ArtifactBridge, ChannelAdapter } from "@nous/channel-sdk";
import { TelegramChannelAdapter } from "@nous/channel-telegram";
import { WebhookChannelAdapter } from "@nous/channel-webhook";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  isUrlMatchingProfileHub,
  NousProfileConfigSchema,
  type NousProfileConfig,
  type ProfileIsolationReport,
} from "@nous/protocol";
import {
  discoverInstalledAcpProviders,
  type AcpServerLaunchConfig,
} from "@nous/provider-acp";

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

export function currentProfileFilePath(baseDir = defaultProfilesBaseDir()): string {
  return join(resolve(baseDir), "current-profile");
}

export function readCurrentProfileName(baseDir = defaultProfilesBaseDir()): string | null {
  const pointerPath = currentProfileFilePath(baseDir);
  if (!existsSync(pointerPath)) return null;
  try {
    const raw = stripUtf8Bom(readFileSync(pointerPath, "utf-8")).trim();
    if (!raw || raw.includes("..") || raw.includes("/") || raw.includes("\\")) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function writeCurrentProfileName(
  profile: string,
  baseDir = defaultProfilesBaseDir(),
): string {
  const pointerPath = currentProfileFilePath(baseDir);
  mkdirSync(dirname(pointerPath), { recursive: true });
  writeFileSync(pointerPath, `${profile.trim()}\n`, "utf-8");
  safeChmod(pointerPath, 0o600);
  return pointerPath;
}

export function clearCurrentProfileName(baseDir = defaultProfilesBaseDir()): boolean {
  const pointerPath = currentProfileFilePath(baseDir);
  if (!existsSync(pointerPath)) return false;
  rmSync(pointerPath, { force: true });
  return true;
}

/**
 * Preserves remote OS absolute paths (POSIX `/...`, Windows `C:\...` / `C:/...`, UNC `\\...`)
 * verbatim without running host `path.resolve()`, preventing cross-OS path corruption when
 * controlling Windows nodes from macOS/Linux or vice versa. Relative paths resolve locally.
 */
export function normalizeRemotePathInput(rawPath: string, localBaseDir?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;
  if (
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\")
  ) {
    return trimmed;
  }
  return localBaseDir ? resolve(localBaseDir, trimmed) : resolve(trimmed);
}

function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on filesystems without POSIX permissions
  }
}

export function stripUtf8Bom(raw: string): string {
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

export function parseCredentialsEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of stripUtf8Bom(raw).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && value) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Reads an isolated 0600 `credentials.env` file into a local map WITHOUT mutating `process.env`
 * (guarantees channel/Hub secrets never leak into spawned Agent child processes).
 */
export function loadCredentialsEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  return parseCredentialsEnv(readFileSync(filePath, "utf-8"));
}

function ensureCredentialSecret(
  credentialsFile: string,
  envKey: string,
  generate: () => string,
): string {
  const existing = loadCredentialsEnvFile(credentialsFile);
  if (existing[envKey]) {
    return existing[envKey]!;
  }
  const secret = generate();
  mkdirSync(dirname(credentialsFile), { recursive: true });
  safeChmod(dirname(credentialsFile), 0o700);
  const prev = existsSync(credentialsFile)
    ? stripUtf8Bom(readFileSync(credentialsFile, "utf-8"))
    : "";
  const newline = prev.length > 0 && !prev.endsWith("\n") ? "\n" : "";
  writeFileSync(credentialsFile, `${prev}${newline}${envKey}=${secret}\n`, "utf-8");
  safeChmod(credentialsFile, 0o600);
  return secret;
}

/**
 * Ensures the profile's 0600 credentials file has a unique `NOUS_API_TOKEN` and returns it.
 */
export function ensureProfileApiToken(credentialsFile: string): string {
  return ensureCredentialSecret(
    credentialsFile,
    "NOUS_API_TOKEN",
    () => `nous_${randomBytes(24).toString("hex")}`,
  );
}

/**
 * Ensures the profile's 0600 credentials file has a persistent `NOUS_HMAC_SECRET`
 * so Web PWA HttpOnly session cookies and signed Artifact URLs survive Hub restarts.
 */
export function ensureProfileHmacSecret(credentialsFile: string): string {
  return ensureCredentialSecret(
    credentialsFile,
    "NOUS_HMAC_SECRET",
    () => randomBytes(32).toString("hex"),
  );
}

function parseCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Declaratively instantiates ONLY configured & enabled `profile.channels.instances` whose secrets
 * exist in `credentials` (or explicit env fallback). Returns empty array cleanly if none configured,
 * keeping zero intrusion for external business clients calling Hub REST/WS API directly.
 */
export function buildConfiguredChannelAdapters(
  profile: NousProfileConfig | null,
  credentials: Record<string, string>,
  artifactBridge?: ArtifactBridge,
): {
  adapters: ChannelAdapter[];
  defaultBots: Record<string, string>;
  skipped: Array<{ id: string; reason: string }>;
} {
  const adapters: ChannelAdapter[] = [];
  const defaultBots: Record<string, string> = {};
  const skipped: Array<{ id: string; reason: string }> = [];
  if (!profile || profile.channels.instances.length === 0) {
    return { adapters, defaultBots, skipped };
  }

  const readSecret = (envKey: string): string | undefined =>
    credentials[envKey] ?? process.env[envKey];

  for (const inst of profile.channels.instances) {
    if (!inst.enabled) {
      skipped.push({ id: inst.id, reason: "disabled" });
      continue;
    }

    const ownerIds = [
      ...inst.ownerIds,
      ...(inst.ownerIdsEnv ? parseCsvIds(readSecret(inst.ownerIdsEnv)) : []),
    ];

    if (inst.kind === "feishu") {
      const appId = readSecret(inst.appIdEnv ?? "FEISHU_APP_ID");
      const appSecret = readSecret(inst.appSecretEnv ?? "FEISHU_APP_SECRET");
      if (!appId || !appSecret) {
        skipped.push({ id: inst.id, reason: "missing_feishu_credentials" });
        continue;
      }
      const feishuOwners =
        ownerIds.length > 0 ? ownerIds : parseCsvIds(readSecret("FEISHU_OWNER_OPEN_IDS"));
      adapters.push(
        new FeishuChannelAdapter({
          id: inst.id,
          appId,
          appSecret,
          ownerOpenIds: feishuOwners,
          artifactBridge,
        }),
      );
      if (inst.defaultBotId) defaultBots[inst.id] = inst.defaultBotId;
      continue;
    }

    if (inst.kind === "telegram") {
      const botToken = readSecret(inst.botTokenEnv ?? "TELEGRAM_BOT_TOKEN");
      if (!botToken) {
        skipped.push({ id: inst.id, reason: "missing_telegram_token" });
        continue;
      }
      const tgOwners =
        ownerIds.length > 0 ? ownerIds : parseCsvIds(readSecret("TELEGRAM_OWNER_USER_IDS"));
      adapters.push(
        new TelegramChannelAdapter({
          id: inst.id,
          botToken,
          ownerUserIds: tgOwners,
          artifactBridge,
        }),
      );
      if (inst.defaultBotId) defaultBots[inst.id] = inst.defaultBotId;
      continue;
    }

    if (inst.kind === "webhook") {
      const secret = readSecret(inst.webhookSecretEnv ?? "NOUS_WEBHOOK_SECRET");
      if (!secret) {
        skipped.push({ id: inst.id, reason: "missing_webhook_secret" });
        continue;
      }
      adapters.push(
        new WebhookChannelAdapter({
          id: inst.id,
          hmacSecret: secret,
          trustedSenderIds: ownerIds,
        }),
      );
      if (inst.defaultBotId) defaultBots[inst.id] = inst.defaultBotId;
    }
  }

  return { adapters, defaultBots, skipped };
}

/**
 * Resolves ACP providers for `nous node start` and `nous all-in-one` by combining
 * locally discovered standard ACP binaries (`agy-acp`, `codex-acp`, `claude-acp`)
 * with profile-declared custom providers.
 */
export function resolveNodeProviders(
  profile: NousProfileConfig | null,
  opts: {
    extraBinDirs?: string[];
    customProviders?: AcpServerLaunchConfig[];
    lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  } = {},
): AcpServerLaunchConfig[] {
  const custom = [
    ...(profile?.node.providers ?? []),
    ...(opts.customProviders ?? []),
  ];
  return discoverInstalledAcpProviders({
    extraBinDirs: opts.extraBinDirs,
    appDataDir: profile ? `nous-${profile.profile}-agy` : undefined,
    geminiDir: profile ? join(profile.paths.rootDir, "providers", "gemini") : undefined,
    acpPermissionPolicy: profile?.node.acpPermissionPolicy,
    customProviders: custom,
    lookupExecutable: opts.lookupExecutable,
  });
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
    const existing = NousProfileConfigSchema.parse(
      JSON.parse(stripUtf8Bom(readFileSync(cfgPath, "utf-8"))),
    );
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

  // Write 0600 credentials template with unique per-profile Hub API token & HMAC secret (zero real external secrets!)
  if (!existsSync(cfg.paths.credentialsFile)) {
    const generatedApiToken = `nous_${randomBytes(24).toString("hex")}`;
    const generatedHmacSecret = randomBytes(32).toString("hex");
    const templateLines = [
      `# Nous credentials for isolated profile: ${cfg.profile}`,
      `# Keep file mode 0600 (owner-only). Never commit or pass into Agent child process env.`,
      `NOUS_PROFILE=${cfg.profile}`,
      `NOUS_API_TOKEN=${generatedApiToken}`,
      `NOUS_HMAC_SECRET=${generatedHmacSecret}`,
      cfg.profile === "work"
        ? `# FEISHU_APP_ID=\n# FEISHU_APP_SECRET=\n# FEISHU_OWNER_OPEN_IDS=`
        : `# TELEGRAM_BOT_TOKEN=\n# TELEGRAM_OWNER_USER_IDS=`,
      `# NOUS_WEBHOOK_SECRET=`,
      `# NOUS_NODE_ENROLL_TOKEN=`,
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
    return NousProfileConfigSchema.parse(
      JSON.parse(stripUtf8Bom(readFileSync(cfgPath, "utf-8"))),
    );
  }
  return buildDefaultProfileConfig(profile, { baseDir });
}

function isRecognizedAbsolutePath(rawPath: string): boolean {
  return (
    rawPath.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(rawPath) ||
    rawPath.startsWith("\\\\")
  );
}

function canonicalizeProfilePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return trimmed.replace(/[\\/]+$/, "");
  }
  const abs = resolve(trimmed);
  try {
    if (existsSync(abs)) {
      return realpathSync(abs);
    }
  } catch {
    // Fall back to resolved path when target does not exist yet
  }
  return abs;
}

function profilePathsOverlap(a: string, b: string): boolean {
  const isWinA = /^[a-zA-Z]:[\\/]/.test(a) || a.startsWith("\\\\");
  const isWinB = /^[a-zA-Z]:[\\/]/.test(b) || b.startsWith("\\\\");
  if (isWinA !== isWinB) return false;
  const normA = canonicalizeProfilePath(a);
  const normB = canonicalizeProfilePath(b);
  const cmpA = process.platform === "win32" || process.platform === "darwin" || isWinA ? normA.toLowerCase() : normA;
  const cmpB = process.platform === "win32" || process.platform === "darwin" || isWinB ? normB.toLowerCase() : normB;
  if (cmpA === cmpB) return true;
  if (isWinA) {
    const slashA = cmpA.replace(/\\/g, "/").replace(/\/+$/, "");
    const slashB = cmpB.replace(/\\/g, "/").replace(/\/+$/, "");
    return slashB.startsWith(`${slashA}/`) || slashA.startsWith(`${slashB}/`);
  }
  const relAB = relative(cmpA, cmpB);
  const relBA = relative(cmpB, cmpA);
  const bInsideA = relAB !== "" && !relAB.startsWith("..") && !isAbsolute(relAB);
  const aInsideB = relBA !== "" && !relBA.startsWith("..") && !isAbsolute(relBA);
  return bInsideA || aInsideB;
}

function isProfilePathInside(child: string, parent: string): boolean {
  const isWinC = /^[a-zA-Z]:[\\/]/.test(child) || child.startsWith("\\\\");
  const isWinP = /^[a-zA-Z]:[\\/]/.test(parent) || parent.startsWith("\\\\");
  if (isWinC !== isWinP) return false;
  const normC = canonicalizeProfilePath(child);
  const normP = canonicalizeProfilePath(parent);
  const cmpC = process.platform === "win32" || process.platform === "darwin" || isWinC ? normC.toLowerCase() : normC;
  const cmpP = process.platform === "win32" || process.platform === "darwin" || isWinP ? normP.toLowerCase() : normP;
  if (cmpC === cmpP) return true;
  if (isWinC) {
    const slashC = cmpC.replace(/\\/g, "/").replace(/\/+$/, "");
    const slashP = cmpP.replace(/\\/g, "/").replace(/\/+$/, "");
    return slashC.startsWith(`${slashP}/`);
  }
  const rel = relative(cmpP, cmpC);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export interface ProfileReadOnlyValidationEntry {
  profile: string;
  readOnlyRoots: string[];
  canonicalReadOnlyRoots: string[];
}

export function validateProfilesIsolation(
  profileNames: string[],
  baseDir = defaultProfilesBaseDir(),
): ProfileIsolationReport & {
  profiles: NousProfileConfig[];
  warnings: string[];
  readOnlyChecks: ProfileReadOnlyValidationEntry[];
} {
  const profiles = profileNames.map((name) => loadProfile(name, baseDir));
  const report = assertProfilesPhysicallyIsolated(profiles);
  const violations = [...report.violations];
  const warnings: string[] = [];
  const readOnlyChecks: ProfileReadOnlyValidationEntry[] = [];

  for (const prof of profiles) {
    const rawRoRoots = prof.node.readOnlyRoots ?? [];
    const canonicalRoRoots: string[] = [];
    const seenCanonical = new Set<string>();

    for (const raw of rawRoRoots) {
      const trimmed = raw.trim();
      if (!trimmed || !isRecognizedAbsolutePath(trimmed)) {
        violations.push(
          `[${prof.profile}] node.readOnlyRoots entry "${raw}" must be an absolute path`,
        );
        continue;
      }
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
        warnings.push(
          `[${prof.profile}] node.readOnlyRoots entry "${raw}" contains ".." traversal segments; normalize to canonical path`,
        );
      }
      const canonical = canonicalizeProfilePath(trimmed);
      const dedupeKey =
        process.platform === "win32" || process.platform === "darwin"
          ? canonical.toLowerCase()
          : canonical;
      if (seenCanonical.has(dedupeKey)) {
        warnings.push(
          `[${prof.profile}] duplicate canonical node.readOnlyRoots entry "${canonical}"`,
        );
      } else {
        seenCanonical.add(dedupeKey);
        canonicalRoRoots.push(canonical);
      }

      // Warn if readOnlyRoots overlaps the profile's own runtime writable directories or sandbox allowWriteDirs
      const writableDirs = [
        { label: "paths.rootDir", dir: prof.paths.rootDir },
        { label: "paths.artifactDir", dir: prof.paths.artifactDir },
        { label: "paths.logsDir", dir: prof.paths.logsDir },
        { label: "paths.knowledgeDir", dir: prof.paths.knowledgeDir },
        ...(prof.node.sandbox?.allowWriteDirs ?? []).map((dir) => ({
          label: "node.sandbox.allowWriteDirs",
          dir,
        })),
      ];
      for (const wd of writableDirs) {
        if (profilePathsOverlap(canonical, wd.dir)) {
          warnings.push(
            `[${prof.profile}] node.readOnlyRoots "${canonical}" overlaps writable ${wd.label} "${wd.dir}"`,
          );
        }
      }

      // Warn if readOnlyRoots is not covered by allowedRoots (when allowedRoots is non-empty)
      if (
        prof.node.allowedRoots.length > 0 &&
        !prof.node.allowedRoots.some((allowed) => isProfilePathInside(canonical, allowed))
      ) {
        warnings.push(
          `[${prof.profile}] node.readOnlyRoots "${canonical}" is outside node.allowedRoots; agents cannot read it unless its parent is included in allowedRoots`,
        );
      }
    }

    readOnlyChecks.push({
      profile: prof.profile,
      readOnlyRoots: [...rawRoRoots],
      canonicalReadOnlyRoots: canonicalRoRoots,
    });
  }

  // Multi-profile write boundary consistency check:
  // Warn when two co-resident profiles share a writable allowedRoot without readOnlyRoots isolation.
  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i]!;
      const b = profiles[j]!;
      for (const rootA of a.node.allowedRoots) {
        for (const rootB of b.node.allowedRoots) {
          if (!profilePathsOverlap(rootA, rootB)) continue;
          const aGuardsB = (a.node.readOnlyRoots ?? []).some((ro) =>
            isProfilePathInside(rootB, ro) || isProfilePathInside(ro, rootB),
          );
          const bGuardsA = (b.node.readOnlyRoots ?? []).some((ro) =>
            isProfilePathInside(rootA, ro) || isProfilePathInside(ro, rootA),
          );
          if (!aGuardsB && !bGuardsA) {
            warnings.push(
              `[${a.profile} <-> ${b.profile}] overlapping writable node.allowedRoots ("${rootA}" vs "${rootB}") with no readOnlyRoots boundary on either profile`,
            );
          }
        }
      }

      // Warn when two co-resident non-intranet profiles form a bidirectional federation cycle
      // (intranet_only bidirectional cycles are already hard violations in assertProfilesPhysicallyIsolated)
      const aPointsToB = (a.hub.federationPeers ?? []).some(
        (p) =>
          isUrlMatchingProfileHub(p.hubUrl, b) ||
          (p.targetProfile && p.targetProfile.trim().toLowerCase() === b.profile.toLowerCase()),
      );
      const bPointsToA = (b.hub.federationPeers ?? []).some(
        (p) =>
          isUrlMatchingProfileHub(p.hubUrl, a) ||
          (p.targetProfile && p.targetProfile.trim().toLowerCase() === a.profile.toLowerCase()),
      );
      if (
        aPointsToB &&
        bPointsToA &&
        a.networkBoundary !== "intranet_only" &&
        b.networkBoundary !== "intranet_only"
      ) {
        warnings.push(
          `[${a.profile} <-> ${b.profile}] bidirectional federation cycle between co-resident profiles; prefer unidirectional delegation to prevent routing loops`,
        );
      }
    }
  }

  return {
    isolated: violations.length === 0,
    violations,
    warnings,
    readOnlyChecks,
    profiles,
  };
}

export type DeployTargetOs = "linux" | "macos" | "windows";
export type DeployRole = "hub" | "node" | "all-in-one";

/**
 * Resolves the absolute path to the compiled Nous CLI entrypoint (`dist/index.js`),
 * never falling back to a bare `"nous"` string that `node` cannot load as a module.
 */
export function resolveDefaultCliEntry(moduleUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl));
  if (/[\\/]src$/i.test(here)) {
    const builtDist = resolve(here, "..", "dist", "index.js");
    if (existsSync(builtDist)) return builtDist;
  }
  return resolve(here, "index.js");
}

/**
 * Detects ephemeral Windows `fnm_multishells` node paths (which vanish on reboot) and
 * resolves a persistent `node.exe` installation when available, returning a clear warning otherwise.
 */
export function resolvePersistentNodeBin(
  rawNodeBin: string,
  opts: {
    os: DeployTargetOs;
    nodeVersion?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (p: string) => boolean;
  },
): { nodeBin: string; warning?: string } {
  if (opts.os !== "windows" || !/fnm_multishells/i.test(rawNodeBin)) {
    return { nodeBin: rawNodeBin };
  }

  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const ver = opts.nodeVersion ?? process.version;
  const fnmBases = [
    env.FNM_DIR,
    env.APPDATA ? `${env.APPDATA.replace(/[\\/]+$/, "")}\\fnm` : undefined,
    env.LOCALAPPDATA ? `${env.LOCALAPPDATA.replace(/[\\/]+$/, "")}\\fnm` : undefined,
  ].filter((d): d is string => Boolean(d && d.trim()));

  const candidates: string[] = [];
  for (const base of fnmBases) {
    const clean = base.replace(/[\\/]+$/, "");
    candidates.push(`${clean}\\node-versions\\${ver}\\installation\\node.exe`);
    candidates.push(`${clean}\\aliases\\default\\node.exe`);
  }
  if (env.ProgramFiles) {
    candidates.push(`${env.ProgramFiles.replace(/[\\/]+$/, "")}\\nodejs\\node.exe`);
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return {
        nodeBin: candidate,
        warning: `Detected ephemeral fnm_multishells path "${rawNodeBin}"; resolved persistent Node executable "${candidate}".`,
      };
    }
  }

  return {
    nodeBin: rawNodeBin,
    warning: `WARNING: "${rawNodeBin}" resides inside an ephemeral fnm_multishells directory that is removed after shell exit/reboot. Pass --node-bin <persistent-path-to-node.exe> before registering the Windows scheduled task.`,
  };
}

function quoteSystemdArg(arg: string): string {
  return /\s/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

/**
 * Renders 3-OS production daemon definitions enforcing:
 * - Linux: `systemd --user` non-root unit with `UMask=0077` and `Restart=always`
 * - macOS: `LaunchAgent` in `Aqua` interactive session domain (Keychain & Chrome safe) with `KeepAlive=true`
 * - Windows: Task Scheduler `InteractiveToken` XML (NEVER Session 0 Windows Service!)
 */
export function renderDeploymentArtifact(opts: {
  profile: NousProfileConfig;
  os: DeployTargetOs;
  role: DeployRole;
  nodeBin?: string;
  cliEntry?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  /** Override host platform for deterministic cross-OS rendering tests. */
  hostPlatform?: NodeJS.Platform;
}): { filename: string; content: string; note: string; warnings: string[] } {
  const { profile, os, role } = opts;
  const warnings: string[] = [];
  const hostPlatform = opts.hostPlatform ?? process.platform;
  const hostOs: DeployTargetOs =
    hostPlatform === "win32" ? "windows" : hostPlatform === "darwin" ? "macos" : "linux";
  const isCrossOs = hostOs !== os;

  let rawNodeBin = opts.nodeBin?.trim();
  if (!rawNodeBin) {
    if (isCrossOs) {
      rawNodeBin =
        os === "windows" ? "node.exe" : os === "macos" ? "/usr/local/bin/node" : "/usr/bin/node";
      warnings.push(
        `Rendering ${os} deployment artifact on ${hostOs} host without --node-bin; using placeholder "${rawNodeBin}". Pass --node-bin with the target machine's persistent node executable.`,
      );
    } else {
      rawNodeBin = process.execPath;
    }
  }
  const resolvedNode = resolvePersistentNodeBin(rawNodeBin, {
    os,
    env: opts.env,
    exists: opts.exists,
  });
  const nodeBin = resolvedNode.nodeBin;
  if (resolvedNode.warning) warnings.push(resolvedNode.warning);

  let cliEntry = opts.cliEntry?.trim();
  if (!cliEntry) {
    if (isCrossOs) {
      cliEntry =
        os === "windows"
          ? "C:\\nous\\apps\\cli\\dist\\index.js"
          : "/opt/nous/apps/cli/dist/index.js";
      warnings.push(
        `Rendering ${os} deployment artifact on ${hostOs} host without --cli-entry; using placeholder "${cliEntry}". Pass --cli-entry with the target machine's compiled dist/index.js path.`,
      );
    } else {
      cliEntry = resolveDefaultCliEntry();
    }
  }

  const cliArgs =
    role === "hub"
      ? `hub start --profile ${profile.profile}`
      : role === "node"
        ? `node start --profile ${profile.profile}`
        : `all-in-one --profile ${profile.profile}`;

  const targetRootDir = isCrossOs
    ? os === "windows"
      ? `%USERPROFILE%\\.nous-profiles\\${profile.profile}`
      : os === "linux"
        ? `%h/.nous-profiles/${profile.profile}`
        : `/Users/<user>/.nous-profiles/${profile.profile}`
    : profile.paths.rootDir;
  const targetCredentialsFile = isCrossOs
    ? os === "windows"
      ? `${targetRootDir}\\secrets\\credentials.env`
      : `${targetRootDir}/secrets/credentials.env`
    : profile.paths.credentialsFile;
  const targetLogsDir = isCrossOs
    ? os === "windows"
      ? `${targetRootDir}\\logs`
      : `${targetRootDir}/logs`
    : profile.paths.logsDir;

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
EnvironmentFile=-${targetCredentialsFile}
ExecStart=${quoteSystemdArg(nodeBin)} ${quoteSystemdArg(cliEntry)} ${cliArgs}
WorkingDirectory=${targetRootDir}
Restart=always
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
      warnings,
    };
  }

  if (os === "macos") {
    const label = `${profile.deployment.macosLaunchAgentLabel}.${role}`;
    const argItems =
      role === "all-in-one"
        ? [nodeBin, cliEntry, "all-in-one", "--profile", profile.profile]
        : [nodeBin, cliEntry, role, "start", "--profile", profile.profile];
    const argsXml = argItems.map((a) => `    <string>${a}</string>`).join("\n");
    const stdoutLog = `${targetLogsDir.replace(/\/+$/, "")}/${role}.stdout.log`;
    const stderrLog = `${targetLogsDir.replace(/\/+$/, "")}/${role}.stderr.log`;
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
  <true/>
  <key>StandardOutPath</key>
  <string>${stdoutLog}</string>
  <key>StandardErrorPath</key>
  <string>${stderrLog}</string>
</dict>
</plist>
`;
    return {
      filename: `${label}.plist`,
      content,
      note: "Install into ~/Library/LaunchAgents/ (Aqua interactive session; never root LaunchDaemon).",
      warnings,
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
      <WorkingDirectory>${targetRootDir}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
  return {
    filename: `${taskName}.xml`,
    content,
    note: "Import via `schtasks /Create /TN ... /XML ...` or `deploy/windows/register-nous-task.ps1` (InteractiveToken only; never Session 0 Windows Service).",
    warnings,
  };
}
