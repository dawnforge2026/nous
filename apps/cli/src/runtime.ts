import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "@nous/node-agent";
import {
  BrowserBridge,
  resolveAgentBrowserBinary,
  resolveBundledToolBinDirs,
  type DesktopCuaPolicyInput,
  type MobileCuaPolicyInput,
} from "@nous/node-runtimes";
import type { AcpServerLaunchConfig } from "@nous/provider-acp";
import { createHubLifecycleLauncher } from "./lifecycle.js";
import {
  buildConfiguredChannelAdapters,
  ensureProfileApiToken,
  ensureProfileHmacSecret,
  loadCredentialsEnvFile,
  loadProfile,
  resolveNodeProviders,
} from "./profiles.js";

export interface StartHubRuntimeOptions {
  profile?: string;
  profilesRoot?: string;
  host?: string;
  port?: number;
  publicBaseUrl?: string;
  defaultUseSandbox?: boolean;
  allowPublicInsecureCuaTransport?: boolean;
  allowInsecureDesktopCuaTransport?: boolean;
  allowInsecureMobileCuaTransport?: boolean;
  dbPath?: string;
  webDistDir?: string;
  apiToken?: string;
  hmacSecret?: string;
  includeDefaultExternalSkills?: boolean;
}

export function parseOptionalBooleanEnv(raw: string | undefined): boolean | undefined {
  const norm = raw?.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return undefined;
}

export async function startHubRuntime(opts: StartHubRuntimeOptions = {}) {
  const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
  const credentials = profileCfg ? loadCredentialsEnvFile(profileCfg.paths.credentialsFile) : {};
  const apiToken =
    opts.apiToken ??
    process.env.NOUS_API_TOKEN ??
    credentials.NOUS_API_TOKEN ??
    (profileCfg ? ensureProfileApiToken(profileCfg.paths.credentialsFile) : undefined);
  const hmacSecret =
    opts.hmacSecret ??
    process.env.NOUS_HMAC_SECRET ??
    credentials.NOUS_HMAC_SECRET ??
    (profileCfg ? ensureProfileHmacSecret(profileCfg.paths.credentialsFile) : undefined);
  const envSandbox = parseOptionalBooleanEnv(process.env.NOUS_DEFAULT_USE_SANDBOX);
  const envAllowPublicInsecureCua = parseOptionalBooleanEnv(
    process.env.NOUS_ALLOW_PUBLIC_INSECURE_CUA_TRANSPORT,
  );
  const envAllowInsecureCua = parseOptionalBooleanEnv(
    process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT,
  );
  const allowInsecureDesktopCuaTransport =
    opts.allowInsecureDesktopCuaTransport ??
    envAllowInsecureCua ??
    profileCfg?.hub.allowInsecureDesktopCuaTransport ??
    false;

  const envAllowInsecureMobileCua = parseOptionalBooleanEnv(
    process.env.NOUS_ALLOW_INSECURE_MOBILE_CUA_TRANSPORT,
  );
  const allowInsecureMobileCuaTransport =
    opts.allowInsecureMobileCuaTransport ??
    envAllowInsecureMobileCua ??
    profileCfg?.hub.allowInsecureMobileCuaTransport ??
    false;

  const allowPublicInsecureCuaTransport =
    opts.allowPublicInsecureCuaTransport ??
    envAllowPublicInsecureCua ??
    profileCfg?.hub.allowPublicInsecureCuaTransport ??
    (allowInsecureDesktopCuaTransport || allowInsecureMobileCuaTransport);

  if (allowInsecureDesktopCuaTransport) {
    console.warn(
      "[nous hub] WARNING: allowInsecureDesktopCuaTransport is enabled; Desktop CUA (computer.*) RPCs are allowed over public cleartext ws:// links. Use only on a trusted private LAN or terminate TLS via wss://.",
    );
  }
  if (allowInsecureMobileCuaTransport) {
    console.warn(
      "[nous hub] WARNING: allowInsecureMobileCuaTransport is enabled; Mobile CUA (mobile.*) RPCs are allowed over public cleartext ws:// links. Use only on a trusted private LAN or terminate TLS via wss://.",
    );
  }
  if (
    allowPublicInsecureCuaTransport &&
    !allowInsecureDesktopCuaTransport &&
    !allowInsecureMobileCuaTransport
  ) {
    console.warn(
      "[nous hub] WARNING: allowPublicInsecureCuaTransport is enabled; CUA RPCs are allowed over public cleartext ws:// links. Terminate TLS via wss:// or use Tailscale/WireGuard.",
    );
  }

  const hub = new HubServer({
    host: opts.host ?? profileCfg?.hub.host ?? "127.0.0.1",
    port: opts.port ?? profileCfg?.hub.port ?? 8787,
    publicBaseUrl: opts.publicBaseUrl ?? profileCfg?.hub.publicBaseUrl,
    defaultUseSandbox:
      opts.defaultUseSandbox ?? (envSandbox !== undefined ? undefined : profileCfg?.hub.defaultUseSandbox),
    allowPublicInsecureCuaTransport,
    allowInsecureDesktopCuaTransport,
    allowInsecureMobileCuaTransport,
    dbPath: resolve(opts.dbPath ?? profileCfg?.paths.dbPath ?? join(homedir(), ".nous", "hub.sqlite")),
    artifactDir: profileCfg?.paths.artifactDir,
    knowledgeDir: profileCfg?.paths.knowledgeDir,
    pluginsDir: profileCfg?.paths.pluginsDir,
    pluginCredentials: Object.fromEntries(
      Object.entries(credentials).filter(
        ([k]) =>
          ![
            "NOUS_API_TOKEN",
            "NOUS_HMAC_SECRET",
            "NOUS_NODE_ENROLL_TOKEN",
            "NOUS_WEBHOOK_SECRET",
            "FEISHU_APP_SECRET",
            "FEISHU_APP_ID",
            "TELEGRAM_BOT_TOKEN",
          ].includes(k.toUpperCase()),
      ),
    ),
    externalSkillDirs: profileCfg?.knowledge.externalSkillDirs,
    includeDefaultExternalSkills:
      opts.includeDefaultExternalSkills ?? profileCfg?.knowledge.includeDefaultExternalSkills,
    memoryQuotas: profileCfg?.knowledge.memory?.quotas,
    memoryEnabled: profileCfg?.knowledge.memory?.enabled,
    memoryConsolidator: profileCfg?.knowledge.memory?.consolidator,
    knowledgeSearch: profileCfg?.knowledge.search,
    knowledgeReflection: profileCfg?.knowledge.reflection,
    knowledgeEmbeddingCredentials: credentials,
    nonOwnerMode: profileCfg?.channels.nonOwnerMode,
    channelRoutes: profileCfg?.channels.routes,
    mcpServers: profileCfg?.hub.mcpServers,
    apiToken,
    hmacSecret,
    allowedOrigins: profileCfg?.hub.allowedOrigins,
    webDistDir: opts.webDistDir
      ? resolve(opts.webDistDir)
      : profileCfg?.hub.webDistDir
        ? resolve(profileCfg.hub.webDistDir)
        : undefined,
    profileName: profileCfg?.profile ?? opts.profile ?? "default",
    hubDisplayName: profileCfg?.displayName,
    profileLogsDir: profileCfg?.paths.logsDir,
    networkBoundary: profileCfg?.networkBoundary,
    relay: profileCfg?.hub.relay,
    federationPeers: profileCfg?.hub.federationPeers,
    federationPeerCredentials: credentials,
    providerQuotaPolicy: profileCfg?.hub.providerQuota,
    keysDir: profileCfg?.paths.keysDir,
    lifecycleLauncher: createHubLifecycleLauncher({
      profilesRoot: opts.profilesRoot,
    }),
  });

  const artifactBridge = hub.createChannelArtifactBridge();
  const { adapters, defaultBots, skipped } = buildConfiguredChannelAdapters(
    profileCfg,
    credentials,
    artifactBridge,
    { getNonOwnerMode: () => hub.channels.getNonOwnerMode() },
  );
  for (const adapter of adapters) {
    hub.registerChannel(adapter, { defaultBotId: defaultBots[adapter.id] });
  }

  const info = await hub.start();
  return {
    hub,
    info,
    profile: profileCfg?.profile ?? "default",
    channelsRegistered: adapters.map((a) => a.id),
    channelsSkipped: skipped,
  };
}

export interface StartNodeRuntimeOptions {
  profile?: string;
  profilesRoot?: string;
  hubWsUrl?: string;
  nodeId?: string;
  enrollToken?: string;
  readOnlyRoots?: string[];
  sandbox?: { allowedDomains?: string[]; allowWriteDirs?: string[] };
  customProviders?: AcpServerLaunchConfig[];
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  extraBinDirs?: string[];
  agentBrowserBinary?: string;
  desktopCuaPolicy?: DesktopCuaPolicyInput;
  desktopCuaHelperPath?: string | null;
  mobileCuaPolicy?: MobileCuaPolicyInput;
  profileRootDir?: string;
  handoverTakeover?: boolean;
  onHandoverDrainComplete?: () => void | Promise<void>;
}

export async function startNodeRuntime(opts: StartNodeRuntimeOptions = {}) {
  const profileCfg = opts.profile ? loadProfile(opts.profile, opts.profilesRoot) : null;
  const credentials = profileCfg ? loadCredentialsEnvFile(profileCfg.paths.credentialsFile) : {};
  const defaultDataDir = join(homedir(), ".nous");
  const bundledBinDirs = resolveBundledToolBinDirs({ extraDirs: opts.extraBinDirs });
  const agentBrowserPath = opts.agentBrowserBinary ?? resolveAgentBrowserBinary(bundledBinDirs);
  const providers = resolveNodeProviders(profileCfg, {
    extraBinDirs: bundledBinDirs,
    customProviders: opts.customProviders,
    lookupExecutable: opts.lookupExecutable,
  });

  const enrollToken =
    opts.enrollToken ??
    (profileCfg?.node.enrollTokenEnv
      ? (credentials[profileCfg.node.enrollTokenEnv] ?? process.env[profileCfg.node.enrollTokenEnv])
      : undefined) ??
    process.env.NOUS_NODE_ENROLL_TOKEN ??
    credentials.NOUS_NODE_ENROLL_TOKEN ??
    process.env.NOUS_API_TOKEN ??
    credentials.NOUS_API_TOKEN;

  const nodeId = opts.nodeId ?? profileCfg?.node.nodeId ?? "node-local";
  const handoverTakeover =
    opts.handoverTakeover ?? parseOptionalBooleanEnv(process.env.NOUS_HANDOVER_TAKEOVER) ?? false;
  const agent = new NodeAgent({
    nodeId,
    name: profileCfg?.node.name,
    hubWsUrl: opts.hubWsUrl ?? profileCfg?.node.hubWsUrl ?? "ws://127.0.0.1:8787/ws/node",
    enrollToken,
    keyDir: profileCfg?.paths.keysDir ?? join(defaultDataDir, "keys"),
    allowedRoots: profileCfg?.node.allowedRoots,
    workspaceRoots: profileCfg?.node.workspaceRoots,
    readOnlyRoots: opts.readOnlyRoots ?? profileCfg?.node.readOnlyRoots,
    sandbox: opts.sandbox ?? profileCfg?.node.sandbox,
    acpPermissionPolicy: profileCfg?.node.acpPermissionPolicy,
    mcpServers: profileCfg?.node.mcpServers,
    providers,
    acpWarmPool: profileCfg?.node.acpWarmPool,
    desktopCuaPolicy: opts.desktopCuaPolicy ?? profileCfg?.node.desktopCua,
    desktopCuaHelperPath: opts.desktopCuaHelperPath,
    mobileCuaPolicy: opts.mobileCuaPolicy ?? profileCfg?.node.mobileCua,
    profileRootDir: opts.profileRootDir ?? profileCfg?.paths.rootDir,
    handoverTakeover,
    onHandoverDrainComplete: opts.onHandoverDrainComplete,
    browserBridge: new BrowserBridge({
      ...(opts.agentBrowserBinary !== undefined ? { binaryPath: opts.agentBrowserBinary } : {}),
      extraBinDirs: bundledBinDirs,
      profilesDir: profileCfg?.paths.browserProfilesDir ?? join(defaultDataDir, "browser-profiles"),
    }),
  });
  await agent.start();
  return {
    agent,
    nodeId,
    profile: profileCfg?.profile ?? "default",
    providers: agent.listProviders(),
    agentBrowserPath,
  };
}

export interface StartAllInOneRuntimeOptions extends StartHubRuntimeOptions {
  nodeId?: string;
  enrollToken?: string;
  customProviders?: AcpServerLaunchConfig[];
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  extraBinDirs?: string[];
  agentBrowserBinary?: string;
  desktopCuaPolicy?: DesktopCuaPolicyInput;
  desktopCuaHelperPath?: string | null;
  mobileCuaPolicy?: MobileCuaPolicyInput;
  profileRootDir?: string;
  handoverTakeover?: boolean;
  onHandoverDrainComplete?: () => void | Promise<void>;
}

export async function startAllInOneRuntime(opts: StartAllInOneRuntimeOptions = {}) {
  const hubStarted = await startHubRuntime(opts);
  try {
    const nodeStarted = await startNodeRuntime({
      profile: opts.profile,
      profilesRoot: opts.profilesRoot,
      // Always dial loopback-normalized localWsNodeUrl (never 0.0.0.0, which fails on Windows)
      hubWsUrl: hubStarted.info.localWsNodeUrl,
      nodeId: opts.nodeId,
      enrollToken: opts.enrollToken ?? hubStarted.hub.apiToken,
      customProviders: opts.customProviders,
      lookupExecutable: opts.lookupExecutable,
      extraBinDirs: opts.extraBinDirs,
      agentBrowserBinary: opts.agentBrowserBinary,
      desktopCuaPolicy: opts.desktopCuaPolicy,
      desktopCuaHelperPath: opts.desktopCuaHelperPath,
      mobileCuaPolicy: opts.mobileCuaPolicy,
      profileRootDir: opts.profileRootDir,
    });
    return {
      ...hubStarted,
      agent: nodeStarted.agent,
      nodeId: nodeStarted.nodeId,
      providers: nodeStarted.providers,
      agentBrowserPath: nodeStarted.agentBrowserPath,
      stop: async () => {
        await nodeStarted.agent.stop();
        await hubStarted.hub.stop();
      },
    };
  } catch (err) {
    await hubStarted.hub.stop();
    throw err;
  }
}
