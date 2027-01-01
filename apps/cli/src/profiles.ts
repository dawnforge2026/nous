import { statSync } from "node:fs";
import { join } from "node:path";
import { FeishuChannelAdapter } from "@nous/channel-feishu";
import type { ArtifactBridge, ChannelAdapter, NonOwnerPolicyMode } from "@nous/channel-sdk";
import { TelegramChannelAdapter } from "@nous/channel-telegram";
import { WebhookChannelAdapter } from "@nous/channel-webhook";
import type { NousProfileConfig } from "@nous/protocol";
import {
  discoverInstalledAcpProviders,
  type AcpServerLaunchConfig,
} from "@nous/provider-acp";

export {
  clearCurrentProfileName,
  currentProfileFilePath,
  defaultProfilesBaseDir,
  ensureProfileApiToken,
  ensureProfileHmacSecret,
  initProfile,
  loadCredentialsEnvFile,
  loadProfile,
  normalizeRemotePathInput,
  parseCredentialsEnv,
  parseDeployRole,
  parseDeployTargetOs,
  profileConfigPath,
  readCurrentProfileName,
  renderDeploymentArtifact,
  resolveDefaultCliEntry,
  resolvePersistentNodeBin,
  stripUtf8Bom,
  VALID_DEPLOY_ROLES,
  VALID_DEPLOY_TARGET_OSES,
  validateProfilesIsolation,
  writeCurrentProfileName,
  type DeployRole,
  type DeployTargetOs,
  type ProfileInitResult,
  type ProfileReadOnlyValidationEntry,
} from "./profile-config.js";

function parseCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface BuildConfiguredChannelAdaptersOptions {
  getNonOwnerMode?: () => NonOwnerPolicyMode;
  shouldDownloadAttachment?: (ctx: {
    senderId: string;
    isOwner: boolean;
    chatId: string;
  }) => boolean;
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
  opts?: BuildConfiguredChannelAdaptersOptions,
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

  const nonOwnerMode: NonOwnerPolicyMode = profile.channels.nonOwnerMode;
  const shouldDownloadAttachment =
    opts?.shouldDownloadAttachment ??
    (opts?.getNonOwnerMode
      ? ({ isOwner }: { senderId: string; isOwner: boolean; chatId: string }) =>
          isOwner || opts.getNonOwnerMode!() !== "ignore"
      : undefined);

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
          nonOwnerMode,
          ...(shouldDownloadAttachment ? { shouldDownloadAttachment } : {}),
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
          nonOwnerMode,
          ...(shouldDownloadAttachment ? { shouldDownloadAttachment } : {}),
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

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves ACP providers for `nous node start` and `nous all-in-one` by combining
 * locally discovered standard ACP binaries (`agy-acp`, `codex-acp`, `claude-acp`, `pi-acp`)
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
  const claudeCandidateDir = profile ? join(profile.paths.rootDir, "providers", "claude") : undefined;
  const codexCandidateDir = profile ? join(profile.paths.rootDir, "providers", "codex") : undefined;
  const hasCustomClaudeConfigDir = custom.some(
    (p) =>
      (p.id === "claude-acp" || /claude/i.test(p.command)) &&
      Boolean(p.extraEnv?.CLAUDE_CONFIG_DIR?.trim()),
  );
  const hasCustomCodexHome = custom.some(
    (p) =>
      (p.id === "codex-acp" || /codex/i.test(p.command)) &&
      Boolean(p.extraEnv?.CODEX_HOME?.trim()),
  );
  const claudeConfigDir =
    claudeCandidateDir && !hasCustomClaudeConfigDir && isExistingDirectory(claudeCandidateDir)
      ? claudeCandidateDir
      : undefined;
  const codexHome =
    codexCandidateDir && !hasCustomCodexHome && isExistingDirectory(codexCandidateDir)
      ? codexCandidateDir
      : undefined;

  return discoverInstalledAcpProviders({
    extraBinDirs: opts.extraBinDirs,
    appDataDir: profile ? `nous-${profile.profile}-agy` : undefined,
    geminiDir: profile ? join(profile.paths.rootDir, "providers", "gemini") : undefined,
    piAgentDir: profile ? join(profile.paths.rootDir, "providers", "pi") : undefined,
    ...(claudeConfigDir ? { claudeConfigDir } : {}),
    ...(codexHome ? { codexHome } : {}),
    acpPermissionPolicy: profile?.node.acpPermissionPolicy,
    customProviders: custom,
    lookupExecutable: opts.lookupExecutable,
  });
}
