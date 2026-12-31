import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  HubRelayConfigSchema,
  isCloudPortAllowedForBoundary,
  isLoopbackHostname,
} from "./cloud-port.js";
import { DesktopCuaPolicySchema, normalizeDesktopCuaAppId } from "./desktop-cua.js";
import {
  extractMobileCuaClaimDomains,
  isSafeMobileDeviceIdPattern,
  mobileCuaClaimsCanOverlap,
  MobileCuaPolicySchema,
  normalizeMobileCuaDeviceId,
  parseMobileDeviceHostPort,
  type MobileCuaClaimDomain,
} from "./mobile-cua.js";
import { FederationHttpUrlSchema, isSafeFederationHttpUrl } from "./federation.js";
import {
  DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG,
  DEFAULT_KNOWLEDGE_REFLECTION_CONFIG,
  DEFAULT_MEMORY_CONSOLIDATOR_CONFIG,
  DEFAULT_MEMORY_QUOTAS,
  KnowledgeReflectionConfigSchema,
  KnowledgeSearchConfigSchema,
  McpServerConfigSchema,
  MemoryConfigSchema,
} from "./knowledge.js";
import { AcpPermissionPolicySchema, ApprovalRulesConfigSchema } from "./policy.js";
import { ProviderQuotaPolicySchema } from "./cli-quota.js";

export const ProfileNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Profile name must be lowercase alphanumeric with - or _");
export type ProfileName = z.infer<typeof ProfileNameSchema>;

export const NetworkBoundarySchema = z.enum([
  "intranet_only",
  "local_only",
  "lan",
  "lan_with_relay",
]);
export type NetworkBoundary = z.infer<typeof NetworkBoundarySchema>;

export const ChannelKindSchema = z.enum(["feishu", "telegram", "web", "webhook"]);
export type ChannelKind = z.infer<typeof ChannelKindSchema>;

export const NousProfilePathsSchema = z.object({
  rootDir: z.string().min(1),
  dbPath: z.string().min(1),
  artifactDir: z.string().min(1),
  knowledgeDir: z.string().min(1),
  keysDir: z.string().min(1),
  browserProfilesDir: z.string().min(1),
  credentialsFile: z.string().min(1),
  logsDir: z.string().min(1),
});
export type NousProfilePaths = z.infer<typeof NousProfilePathsSchema>;

export const PiMcpExposureSchema = z.enum(["deferred", "direct", "codemode"]);
export type PiMcpExposure = z.infer<typeof PiMcpExposureSchema>;

export const ProfileProviderConfigSchema = z.object({
  id: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  allowlistEnvKeys: z.array(z.string()).default([]),
  extraEnv: z.record(z.string(), z.string()).default({}),
  initializeTimeoutMs: z.number().int().positive().optional(),
  setupRpcTimeoutMs: z.number().int().positive().optional(),
  setupRpcColdStartRetries: z.number().int().min(0).max(2).optional(),
  /** Resettable inactivity watchdog timeout during `session/prompt` (default 300_000 ms; 0 disables). */
  turnInactivityTimeoutMs: z.number().int().min(0).optional(),
  /** Bounded hard ceiling (ms) for extending `turnInactivityTimeoutMs` via local AGY background task-log heartbeats (default 1_800_000 ms; 0 disables). */
  backgroundTaskHeartbeatMaxMs: z.number().int().min(0).optional(),
  idleTimeoutMs: z.number().int().positive().optional(),
  /** Optional isolated data directories (used by agy-acp launcher). */
  appDataDir: z.string().min(1).optional(),
  geminiDir: z.string().min(1).optional(),
  /** Optional isolated Pi coding agent directory (used by pi-acp launcher). */
  piAgentDir: z.string().min(1).optional(),
  /** Optional MCP exposure mode for pi-acp (`deferred` | `direct` | `codemode`). */
  piMcpExposure: PiMcpExposureSchema.optional(),
  /** Optional MCP tool names exposed directly in pi-acp deferred/codemode modes. */
  piDirectMcpTools: z.array(z.string().trim().min(1)).optional(),
  /** Optional extra read-only workspace directories mounted via `--add-dir` (e.g. `agy acp --add-dir`). */
  additionalReadDirs: z.array(z.string().trim().min(1)).optional(),
  /** Optional per-provider override for ACP permission handling (`auto_l1` | `strict_ask` | `bypass`). */
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
});
export type ProfileProviderConfig = z.infer<typeof ProfileProviderConfigSchema>;

export const ProfileChannelInstanceSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["feishu", "telegram", "webhook"]),
  enabled: z.boolean().default(true),
  /** Environment variable names resolved from 0600 credentials.env (never plaintext secrets in profile.json). */
  appIdEnv: z.string().min(1).optional(),
  appSecretEnv: z.string().min(1).optional(),
  botTokenEnv: z.string().min(1).optional(),
  webhookSecretEnv: z.string().min(1).optional(),
  ownerIdsEnv: z.string().min(1).optional(),
  ownerIds: z.array(z.string().min(1)).default([]),
  defaultBotId: z.string().min(1).optional(),
});
export type ProfileChannelInstance = z.infer<typeof ProfileChannelInstanceSchema>;

export const ChannelRouteRuleSchema = z.object({
  channelId: z.string().min(1).optional(),
  conversationKey: z.string().min(1).optional(),
  mentionPattern: z.string().min(1).optional(),
  botId: z.string().min(1),
});
export type ChannelRouteRule = z.infer<typeof ChannelRouteRuleSchema>;

export const NodeSandboxPolicySchema = z.object({
  allowedDomains: z.array(z.string().min(1)).default([]),
  allowWriteDirs: z.array(z.string().min(1)).default([]),
});
export type NodeSandboxPolicy = z.infer<typeof NodeSandboxPolicySchema>;

export const NodeAcpWarmPoolConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxIdlePerProvider: z.number().int().min(0).max(6).default(3),
  idleTtlMs: z.number().int().positive().default(600_000),
});
export type NodeAcpWarmPoolConfig = z.infer<typeof NodeAcpWarmPoolConfigSchema>;
export type NodeAcpWarmPoolConfigInput = z.input<typeof NodeAcpWarmPoolConfigSchema>;

export const FederationPeerIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    "Federation peer id must be a lowercase slug (^[a-z0-9][a-z0-9_-]{0,63}$)",
  );
export type FederationPeerId = z.infer<typeof FederationPeerIdSchema>;

export const FederationPeerDlpConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    blockPatterns: z.array(z.string().min(1)).default([]),
    maxPromptChars: z.number().int().positive().optional(),
  })
  .superRefine((dlp, ctx) => {
    for (let i = 0; i < dlp.blockPatterns.length; i++) {
      const pattern = dlp.blockPatterns[i]!;
      try {
        new RegExp(pattern, "i");
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["blockPatterns", i],
          message: `Invalid DLP regex pattern "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  });
export type FederationPeerDlpConfig = z.infer<typeof FederationPeerDlpConfigSchema>;
export type FederationPeerDlpConfigInput = z.input<typeof FederationPeerDlpConfigSchema>;

export const FederationPeerRelayConfigSchema = z
  .object({
    /** Self-hosted blind relay WebSocket URL (`wss://` required; loopback `ws://127.0.0.1` permitted only when `allowLocalInsecureWs: true`). */
    relayUrl: z.string().url(),
    /** Pinned Ed25519 public key PEM of the target remote Hub (optional if `hubPublicKeyFile` is specified). */
    hubPublicKeyPem: z.string().trim().min(1).optional(),
    /** Optional path to a PEM file holding the target remote Hub's Ed25519 public key. */
    hubPublicKeyFile: z.string().trim().min(1).optional(),
    /** Optional room ID on the blind relay (defaults to the target Hub public key SHA-256 fingerprint). */
    roomId: z.string().trim().min(1).max(128).optional(),
    /** Optional path to the caller Hub's Ed25519 private identity key PEM (`0600`). Defaults to `<keysDir>/hub-relay-ed25519.pem`. */
    peerIdentityKeyPath: z.string().trim().min(1).optional(),
    /** Optional outbound HTTP CONNECT proxy URL (e.g. `http://127.0.0.1:7897`) for dialing the blind relay. */
    proxyUrl: z.string().url().optional(),
    /** Explicitly allow cleartext `ws://` ONLY for loopback (`127.0.0.1` / `localhost` / `::1`) local tests. Defaults to `false`. */
    allowLocalInsecureWs: z.boolean().default(false),
    /** Handshake timeout in milliseconds (default 10_000). */
    handshakeTimeoutMs: z.number().int().min(500).max(60_000).optional(),
    /** Periodic relay keepalive ping interval in milliseconds (default 60_000; 0 disables). */
    keepaliveIntervalMs: z.number().int().min(0).max(300_000).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.hubPublicKeyPem && !val.hubPublicKeyFile) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hubPublicKeyPem"],
        message: "Federation peer relay requires either hubPublicKeyPem or hubPublicKeyFile",
      });
    }
    if (val.proxyUrl) {
      let parsedProxy: URL;
      try {
        parsedProxy = new URL(val.proxyUrl);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proxyUrl"],
          message: "proxyUrl must be a valid http:// or https:// proxy URL",
        });
        return;
      }
      if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proxyUrl"],
          message: `proxyUrl must use http:// or https://; got "${parsedProxy.protocol}"`,
        });
      }
    }
    let parsed: URL;
    try {
      parsed = new URL(val.relayUrl);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["relayUrl"],
        message: "relayUrl must be a valid wss:// or ws:// WebSocket URL",
      });
      return;
    }
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["relayUrl"],
        message: `relayUrl must use wss:// (or loopback ws:// with allowLocalInsecureWs=true); got "${parsed.protocol}"`,
      });
      return;
    }
    if (parsed.protocol === "ws:") {
      if (!isLoopbackHostname(parsed.hostname)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["relayUrl"],
          message: `Cleartext ws:// relayUrl is forbidden for non-loopback host "${parsed.hostname}"; use wss://`,
        });
      } else if (!val.allowLocalInsecureWs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["relayUrl"],
          message:
            "Loopback ws:// relayUrl requires allowLocalInsecureWs=true; otherwise use wss://",
        });
      }
    }
  });
export type FederationPeerRelayConfig = z.infer<typeof FederationPeerRelayConfigSchema>;
export type FederationPeerRelayConfigInput = z.input<typeof FederationPeerRelayConfigSchema>;

export const FederationPeerConfigSchema = z
  .object({
    id: FederationPeerIdSchema,
    label: z.string().trim().min(1, "Federation peer label must be non-empty").max(120),
    /** Direct peer Hub HTTP(S) URL. Required when `relay` is not configured; optional display/jump URL when `relay` is set. */
    hubUrl: FederationHttpUrlSchema.transform((u) => u.replace(/\/+$/, "")).optional(),
    /** Optional E2EE blind-relay transport for reaching NAT/intranet peer Hubs with zero inbound ports. */
    relay: FederationPeerRelayConfigSchema.optional(),
    targetProfile: z.string().trim().min(1).max(120).optional(),
    /** Environment variable name holding the peer API token (resolved from 0600 credentials.env / process env; never plaintext token in profile.json). */
    tokenEnv: z.string().trim().min(1).optional(),
    /** Optional path to a 0600 .env file containing NOUS_API_TOKEN (or matching tokenEnv). */
    tokenFile: z.string().trim().min(1).optional(),
    /** Allowlist of target bot IDs/names/slugs on the peer Hub (empty = unrestricted on that peer). */
    allowedBots: z.array(z.string().trim().min(1)).default([]),
    /** Allowlist of local caller bot IDs/names/slugs permitted to invoke this peer (empty = any local bot with delegation tool group). */
    allowedCallerBots: z.array(z.string().trim().min(1)).default([]),
    /** Optional default remote working directory used when caller does not specify cwd. */
    defaultCwd: z.string().trim().min(1).optional(),
    /** Optional outbound DLP boundary gate configuration (defaults to enabled=true). */
    dlp: FederationPeerDlpConfigSchema.optional(),
  })
  .superRefine((peer, ctx) => {
    if (!peer.hubUrl && !peer.relay) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hubUrl"],
        message: "Federation peer requires either hubUrl or relay transport configuration",
      });
    }
  });
export type FederationPeerConfig = z.infer<typeof FederationPeerConfigSchema>;
export type FederationPeerConfigInput = z.input<typeof FederationPeerConfigSchema>;

export const KnowledgeConfigSchema = z.object({
  externalSkillDirs: z.array(z.string().min(1)).default([]),
  memory: MemoryConfigSchema.default(() => ({
    enabled: true,
    quotas: { ...DEFAULT_MEMORY_QUOTAS },
    consolidator: { ...DEFAULT_MEMORY_CONSOLIDATOR_CONFIG },
  })),
  search: KnowledgeSearchConfigSchema.default(() => ({
    embedding: { ...DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG },
    aliasGroups: [],
  })),
  reflection: KnowledgeReflectionConfigSchema.default(() => ({
    ...DEFAULT_KNOWLEDGE_REFLECTION_CONFIG,
  })),
});
export type KnowledgeConfig = z.infer<typeof KnowledgeConfigSchema>;

export const NousProfileConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  profile: ProfileNameSchema,
  displayName: z.string().min(1),
  networkBoundary: NetworkBoundarySchema,
  hub: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1024).max(65535),
    /** Explicit reachable URL advertised to remote nodes, MCP servers, and artifact download links (e.g. http://192.168.1.10:8787). */
    publicBaseUrl: z.string().url().optional(),
    /** Default OS-level sandbox wrapping for ACP turns (defaults to false; ACP CLIs manage internal sandboxes and require LLM API network access). */
    defaultUseSandbox: z.boolean().default(false),
    /** Explicitly allow Desktop CUA (`computer.*`) RPC over non-loopback cleartext ws:// links (for trusted private LANs without TLS). Defaults to false (fail-closed). */
    allowInsecureDesktopCuaTransport: z.boolean().default(false),
    /** Explicitly allow Mobile CUA (`mobile.*`) RPC over non-loopback cleartext ws:// links (for trusted private LANs without TLS). Defaults to false (fail-closed). */
    allowInsecureMobileCuaTransport: z.boolean().default(false),
    /** Optional static external MCP servers injected into turns alongside the Hub's built-in `nous-hub` MCP server. */
    mcpServers: z.array(McpServerConfigSchema).default([]),
    webDistDir: z.string().min(1).optional(),
    allowedOrigins: z.array(z.string().min(1)).default([]),
    /** Optional self-hosted E2EE blind relay (`home` / non-work profiles ONLY; strictly forbidden on `work` / `intranet_only`). */
    relay: HubRelayConfigSchema.optional(),
    /** Optional unidirectional cross-Hub federation peer registry (never stores plaintext tokens). */
    federationPeers: z.array(FederationPeerConfigSchema).default([]),
    /** Optional account-safe provider quota monitor policy (claudeOAuthManualCheckEnabled defaults to false). */
    providerQuota: ProviderQuotaPolicySchema.optional(),
  }),
  node: z.object({
    nodeId: z.string().min(1),
    name: z.string().min(1),
    hubWsUrl: z.string().min(1),
    /** Optional env var name holding a pairing/enroll token in 0600 credentials.env (defaults to NOUS_NODE_ENROLL_TOKEN / NOUS_API_TOKEN). */
    enrollTokenEnv: z.string().min(1).optional(),
    /** Optional restrictive path allowlist; empty (`[]`) means unrestricted full filesystem access (default). */
    allowedRoots: z.array(z.string().min(1)).default([]),
    /** Non-blocking workspace roots used for `git.discover_repos`, default PTY cwd, and UI path suggestions (NEVER used to block file access). */
    workspaceRoots: z.array(z.string().min(1)).default([]),
    /** @deprecated Legacy read-only directories kept optional for backward-compatible `profile.json` parsing. */
    readOnlyRoots: z.array(z.string().min(1)).optional().default([]),
    /** Extra sandbox allowlists merged when a turn explicitly enables useSandbox=true. */
    sandbox: NodeSandboxPolicySchema.default({ allowedDomains: [], allowWriteDirs: [] }),
    /** @deprecated Legacy Node-level ACP permission policy kept optional for backward-compatible `profile.json` parsing. */
    acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
    /** Optional additional high-risk shell patterns that trigger L2 approval under legacy `auto_l1`. */
    l2CommandPatterns: z.array(z.string().min(1)).default([]),
    /** @deprecated Legacy Node-level fine-grained approval rules kept optional for backward-compatible `profile.json` parsing. */
    approvalRules: ApprovalRulesConfigSchema.optional(),
    /** Optional machine-local static MCP servers merged into ACP turns on this Node. */
    mcpServers: z.array(McpServerConfigSchema).default([]),
    providers: z.array(ProfileProviderConfigSchema).default([]),
    /** Optional Warm ACP Process Pool configuration (defaults to enabled with 3 idle slots per external ACP provider and 10m TTL). */
    acpWarmPool: NodeAcpWarmPoolConfigSchema.optional(),
    /** Optional Native Desktop CUA policy (disabled by default; strictly isolated across co-resident profiles). */
    desktopCua: DesktopCuaPolicySchema.optional(),
    /** Optional Mobile CUA policy (disabled by default; strictly isolated across co-resident profiles). */
    mobileCua: MobileCuaPolicySchema.optional(),
  }),
  paths: NousProfilePathsSchema,
  channels: z.object({
    enabled: z.array(ChannelKindSchema).min(1),
    nonOwnerMode: z.enum(["read_only", "read_only_l0", "ignore"]).default("read_only_l0"),
    instances: z.array(ProfileChannelInstanceSchema).default([]),
    routes: z.array(ChannelRouteRuleSchema).default([]),
  }),
  knowledge: KnowledgeConfigSchema.default(() => ({
    externalSkillDirs: [],
    memory: {
      enabled: true,
      quotas: { ...DEFAULT_MEMORY_QUOTAS },
      consolidator: { ...DEFAULT_MEMORY_CONSOLIDATOR_CONFIG },
    },
    search: {
      embedding: { ...DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG },
      aliasGroups: [],
    },
    reflection: {
      ...DEFAULT_KNOWLEDGE_REFLECTION_CONFIG,
    },
  })),
  deployment: z.object({
    linuxUserUnit: z.string().min(1),
    macosLaunchAgentLabel: z.string().min(1),
    windowsTaskName: z.string().min(1),
  }),
}).superRefine((cfg, ctx) => {
  if (
    cfg.hub.relay?.enabled === true &&
    !isCloudPortAllowedForBoundary(cfg.profile, cfg.networkBoundary, {
      allowManagedProfileRelay: cfg.hub.relay?.allowManagedProfileRelay === true,
    })
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["hub", "relay", "enabled"],
      message: `${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: E2EE CloudPort relay cannot be enabled on profile "${cfg.profile}" with networkBoundary "${cfg.networkBoundary}"`,
    });
  }

  const seenPeerIds = new Set<string>();
  for (let i = 0; i < cfg.hub.federationPeers.length; i++) {
    const peer = cfg.hub.federationPeers[i]!;
    if (seenPeerIds.has(peer.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hub", "federationPeers", i, "id"],
        message: `Duplicate federation peer id "${peer.id}" in hub.federationPeers`,
      });
    } else {
      seenPeerIds.add(peer.id);
    }
  }
});
export type NousProfileConfig = z.infer<typeof NousProfileConfigSchema>;

export const BinaryTargetSchema = z.object({
  url: z.string().url(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/, "Expected 64-character hex SHA-256 digest"),
});
export type BinaryTarget = z.infer<typeof BinaryTargetSchema>;

export const BinaryManifestSchema = z.object({
  schemaVersion: z.number().int().positive(),
  updatedAt: z.string().min(1),
  npmPackages: z.record(
    z.string(),
    z.object({
      version: z.string().min(1),
      license: z.string().min(1),
      role: z.string().min(1),
    }),
  ),
  standaloneBinaries: z.record(
    z.string(),
    z.object({
      version: z.string().min(1),
      generation: z.number().int().positive().optional(),
      license: z.string().min(1),
      role: z.string().min(1),
      targets: z.record(z.string(), BinaryTargetSchema),
    }),
  ),
});
export type BinaryManifest = z.infer<typeof BinaryManifestSchema>;

export interface ProfileIsolationReport {
  isolated: boolean;
  violations: string[];
}

/**
 * Builds a completely physically isolated profile configuration (`work`, `home`, or custom).
 * Never hardcodes private IPs, company domains, or real credentials.
 */
export function buildDefaultProfileConfig(
  profile: string,
  opts: {
    baseDir?: string;
    host?: string;
    port?: number;
    publicBaseUrl?: string;
    nodeId?: string;
    webDistDir?: string;
  } = {},
): NousProfileConfig {
  const safeName = ProfileNameSchema.parse(profile);
  const baseDir = resolve(opts.baseDir ?? join(homedir(), ".nous-profiles"));
  const rootDir = join(baseDir, safeName);

  const isWork = safeName === "work";
  const isHome = safeName === "home";
  const host = opts.host ?? "127.0.0.1";
  const dialHost = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const defaultPort = isWork ? 8787 : isHome ? 8788 : 8789 + (safeName.charCodeAt(0) % 100);
  const port = opts.port ?? defaultPort;

  return NousProfileConfigSchema.parse({
    schemaVersion: 1,
    profile: safeName,
    displayName: isWork ? "Work Instance (Isolated)" : isHome ? "Home Instance (Personal)" : `Nous (${safeName})`,
    networkBoundary: isWork ? "intranet_only" : "local_only",
    hub: {
      host,
      port,
      ...(opts.publicBaseUrl ? { publicBaseUrl: opts.publicBaseUrl.replace(/\/$/, "") } : {}),
      ...(opts.webDistDir ? { webDistDir: resolve(opts.webDistDir) } : {}),
    },
    node: {
      nodeId: opts.nodeId ?? `node-${safeName}-local`,
      name: `${safeName}-workstation`,
      hubWsUrl: `ws://${dialHost}:${port}/ws/node`,
      allowedRoots: [],
      workspaceRoots: [join(rootDir, "workspaces")],
    },
    paths: {
      rootDir,
      dbPath: join(rootDir, "data", "hub.sqlite"),
      artifactDir: join(rootDir, "artifacts"),
      knowledgeDir: join(rootDir, "knowledge"),
      keysDir: join(rootDir, "keys"),
      browserProfilesDir: join(rootDir, "browser-profiles"),
      credentialsFile: join(rootDir, "secrets", "credentials.env"),
      logsDir: join(rootDir, "logs"),
    },
    channels: {
      enabled: isWork ? ["feishu", "web", "webhook"] : ["telegram", "web", "webhook"],
      nonOwnerMode: "read_only_l0",
    },
    deployment: {
      linuxUserUnit: `nous-hub@${safeName}.service`,
      macosLaunchAgentLabel: `dev.nous.${safeName}`,
      windowsTaskName: `Nous-Node-${safeName}`,
    },
  });
}

function normalizePathForCompare(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePathForCompare(a);
  const nb = normalizePathForCompare(b);
  if (na === nb) return true;
  const relAB = relative(na, nb);
  const relBA = relative(nb, na);
  const bInsideA = relAB !== "" && !relAB.startsWith("..") && !isAbsolute(relAB);
  const aInsideB = relBA !== "" && !relBA.startsWith("..") && !isAbsolute(relBA);
  return bInsideA || aInsideB;
}

function normalizeHostForCompare(host: string): string {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return lower;
}

function isLoopbackOrWildcardHost(host: string): boolean {
  const norm = normalizeHostForCompare(host);
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1" || norm === "0.0.0.0" || norm === "::";
}

function isLoopbackHost(host: string): boolean {
  const norm = normalizeHostForCompare(host);
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}

function parseNormalizedEndpoint(rawUrl: string): { protocol: string; host: string; port: number } | null {
  if (!isSafeFederationHttpUrl(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const protocol = parsed.protocol.toLowerCase();
    const host = normalizeHostForCompare(parsed.hostname);
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : protocol === "https:"
        ? 443
        : 80;
    if (!Number.isInteger(port) || port <= 0) return null;
    return { protocol, host, port };
  } catch {
    return null;
  }
}

/**
 * Returns true if `candidateUrl` targets `profile`'s own Hub HTTP endpoint
 * (matching either `hub.host:hub.port`, loopback aliases when bound on loopback/wildcard,
 * or `hub.publicBaseUrl`).
 */
export function isUrlMatchingProfileHub(candidateUrl: string, profile: NousProfileConfig): boolean {
  const target = parseNormalizedEndpoint(candidateUrl);
  if (!target) return false;

  if (profile.hub.publicBaseUrl) {
    const pub = parseNormalizedEndpoint(profile.hub.publicBaseUrl);
    if (
      pub &&
      pub.protocol === target.protocol &&
      pub.port === target.port &&
      (pub.host === target.host || (isLoopbackHost(pub.host) && isLoopbackHost(target.host)))
    ) {
      return true;
    }
  }

  const hubHost = normalizeHostForCompare(profile.hub.host);
  if (target.port === profile.hub.port) {
    if (target.host === hubHost) return true;
    if (isLoopbackOrWildcardHost(hubHost) && isLoopbackHost(target.host)) return true;
  }
  return false;
}

/**
 * Verifies 100% physical isolation across multiple Nous instances (e.g. `work` vs `home`).
 * Zero shared SQLite DB, Artifact Store, Knowledge repo, Keys, Browser profiles, Credentials, or Ports.
 */
export function assertProfilesPhysicallyIsolated(
  profiles: NousProfileConfig[],
): ProfileIsolationReport {
  const violations: string[] = [];

  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i]!;
      const b = profiles[j]!;
      const pair = `[${a.profile} <-> ${b.profile}]`;

      if (a.profile === b.profile) {
        violations.push(`${pair} duplicate profile name "${a.profile}"`);
      }

      if (a.hub.port === b.hub.port) {
        violations.push(`${pair} shared Hub port ${a.hub.port}`);
      }

      if (a.node.nodeId === b.node.nodeId) {
        violations.push(`${pair} shared Node ID "${a.node.nodeId}"`);
      }

      if (a.deployment.macosLaunchAgentLabel === b.deployment.macosLaunchAgentLabel) {
        violations.push(`${pair} shared macOS LaunchAgent label "${a.deployment.macosLaunchAgentLabel}"`);
      }

      if (a.deployment.windowsTaskName === b.deployment.windowsTaskName) {
        violations.push(`${pair} shared Windows Task Scheduler name "${a.deployment.windowsTaskName}"`);
      }

      const pathKeys: Array<keyof NousProfilePaths> = [
        "rootDir",
        "dbPath",
        "artifactDir",
        "knowledgeDir",
        "keysDir",
        "browserProfilesDir",
        "credentialsFile",
        "logsDir",
      ];

      for (const k of pathKeys) {
        if (pathsOverlap(a.paths[k], b.paths[k])) {
          violations.push(`${pair} overlapping paths.${k}: "${a.paths[k]}" vs "${b.paths[k]}"`);
        }
      }

      // Also cross-check rootDir of one against every sub-path of the other
      for (const k of pathKeys) {
        if (k === "rootDir") continue;
        if (pathsOverlap(a.paths.rootDir, b.paths[k])) {
          violations.push(`${pair} ${b.profile}.paths.${k} overlaps ${a.profile}.paths.rootDir`);
        }
        if (pathsOverlap(b.paths.rootDir, a.paths[k])) {
          violations.push(`${pair} ${a.profile}.paths.${k} overlaps ${b.profile}.paths.rootDir`);
        }
      }

      // Verify isolated provider directories (piAgentDir / geminiDir / appDataDir / CLAUDE_CONFIG_DIR / CODEX_HOME)
      // do not overlap across profiles.
      const checkProviderPathGroup = (label: string, dirsA: string[], dirsB: string[]) => {
        for (const dirA of dirsA) {
          for (const dirB of dirsB) {
            if (pathsOverlap(dirA, dirB)) {
              violations.push(`${pair} overlapping ${label}: "${dirA}" vs "${dirB}"`);
            }
          }
          if (pathsOverlap(dirA, b.paths.rootDir)) {
            violations.push(`${pair} ${a.profile}.${label} "${dirA}" overlaps ${b.profile}.paths.rootDir`);
          }
        }
        for (const dirB of dirsB) {
          if (pathsOverlap(dirB, a.paths.rootDir)) {
            violations.push(`${pair} ${b.profile}.${label} "${dirB}" overlaps ${a.profile}.paths.rootDir`);
          }
        }
      };

      const piDirsA = [
        join(a.paths.rootDir, "providers", "pi"),
        ...a.node.providers
          .map((p) => p.piAgentDir)
          .filter((d): d is string => typeof d === "string" && d.trim().length > 0),
      ];
      const piDirsB = [
        join(b.paths.rootDir, "providers", "pi"),
        ...b.node.providers
          .map((p) => p.piAgentDir)
          .filter((d): d is string => typeof d === "string" && d.trim().length > 0),
      ];
      checkProviderPathGroup("piAgentDir", piDirsA, piDirsB);

      const geminiDirsA = [
        join(a.paths.rootDir, "providers", "gemini"),
        ...a.node.providers
          .map((p) => p.geminiDir)
          .filter((d): d is string => typeof d === "string" && d.trim().length > 0),
      ];
      const geminiDirsB = [
        join(b.paths.rootDir, "providers", "gemini"),
        ...b.node.providers
          .map((p) => p.geminiDir)
          .filter((d): d is string => typeof d === "string" && d.trim().length > 0),
      ];
      checkProviderPathGroup("geminiDir", geminiDirsA, geminiDirsB);

      const resolveAppDataDirs = (prof: NousProfileConfig): string[] => {
        const out: string[] = [];
        for (const p of prof.node.providers) {
          const raw = typeof p.appDataDir === "string" ? p.appDataDir.trim() : "";
          if (!raw) continue;
          const base =
            typeof p.geminiDir === "string" && p.geminiDir.trim().length > 0
              ? resolve(p.geminiDir.trim())
              : join(homedir(), ".gemini");
          out.push(isAbsolute(raw) ? resolve(raw) : resolve(base, raw));
        }
        return out;
      };
      checkProviderPathGroup("appDataDir", resolveAppDataDirs(a), resolveAppDataDirs(b));

      const claudeDirsA = a.node.providers
        .map((p) => p.extraEnv?.CLAUDE_CONFIG_DIR)
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim());
      const claudeDirsB = b.node.providers
        .map((p) => p.extraEnv?.CLAUDE_CONFIG_DIR)
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim());
      checkProviderPathGroup("extraEnv.CLAUDE_CONFIG_DIR", claudeDirsA, claudeDirsB);

      const codexDirsA = a.node.providers
        .map((p) => p.extraEnv?.CODEX_HOME)
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim());
      const codexDirsB = b.node.providers
        .map((p) => p.extraEnv?.CODEX_HOME)
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim());
      checkProviderPathGroup("extraEnv.CODEX_HOME", codexDirsA, codexDirsB);
    }
  }

  // Layer 1 CloudPort boundary & key isolation checks:
  // 1. No `work` or `intranet_only` profile may ever enable `hub.relay.enabled`.
  // 2. If multiple non-work profiles enable `hub.relay`, they must not share identity keys or relay room bindings.
  for (const prof of profiles) {
    if (
      prof.hub.relay?.enabled === true &&
      !isCloudPortAllowedForBoundary(prof.profile, prof.networkBoundary, {
        allowManagedProfileRelay: prof.hub.relay?.allowManagedProfileRelay === true,
      })
    ) {
      violations.push(
        `[${prof.profile}] ${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: hub.relay.enabled is forbidden on profile "${prof.profile}" (networkBoundary="${prof.networkBoundary}")`,
      );
    }
  }

  const relayEnabledProfiles = profiles.filter((p) => p.hub.relay?.enabled === true);
  for (let i = 0; i < relayEnabledProfiles.length; i++) {
    for (let j = i + 1; j < relayEnabledProfiles.length; j++) {
      const a = relayEnabledProfiles[i]!;
      const b = relayEnabledProfiles[j]!;
      const pair = `[${a.profile} <-> ${b.profile}]`;
      const keyA = a.hub.relay?.hubIdentityKeyPath ?? join(a.paths.keysDir, "hub-relay-ed25519.pem");
      const keyB = b.hub.relay?.hubIdentityKeyPath ?? join(b.paths.keysDir, "hub-relay-ed25519.pem");
      if (pathsOverlap(keyA, keyB)) {
        violations.push(
          `${pair} shared or overlapping hub.relay.hubIdentityKeyPath: "${keyA}" vs "${keyB}"`,
        );
      }
      if (pathsOverlap(keyA, b.paths.rootDir) || pathsOverlap(keyB, a.paths.rootDir)) {
        violations.push(
          `${pair} hub.relay.hubIdentityKeyPath crosses into another profile's rootDir`,
        );
      }
      const urlA = a.hub.relay?.relayUrl?.trim().replace(/\/+$/, "").toLowerCase();
      const urlB = b.hub.relay?.relayUrl?.trim().replace(/\/+$/, "").toLowerCase();
      const roomA = a.hub.relay?.roomId?.trim();
      const roomB = b.hub.relay?.roomId?.trim();
      if (urlA && urlB && urlA === urlB && roomA && roomB && roomA === roomB) {
        violations.push(
          `${pair} shared hub.relay endpoint "${urlA}" and roomId "${roomA}"`,
        );
      }
    }
  }

  // Dual-instance shared desktop isolation (AGENTS.md §4.8):
  // If >= 2 co-resident profiles enable native Desktop CUA on the same OS desktop session,
  // every enabled profile must lock down to `allowlist_only` with `allowUnlistedApps: false`
  // and a non-empty allowlist, and normalized `allowlistApps` sets must be strictly mutually disjoint.
  const desktopCuaEnabled = profiles.filter((p) => p.node.desktopCua?.enabled === true);
  if (desktopCuaEnabled.length >= 2) {
    const normalizedAllowlists: Array<Set<string>> = [];
    for (const prof of desktopCuaEnabled) {
      const policy = prof.node.desktopCua!;
      if (policy.allowUnlistedApps === true) {
        violations.push(
          `[${prof.profile}] node.desktopCua.allowUnlistedApps must be false when multiple co-resident profiles enable desktopCua`,
        );
      }
      if (policy.mode !== "allowlist_only") {
        violations.push(
          `[${prof.profile}] node.desktopCua.mode must be "allowlist_only" (got "${policy.mode}") when multiple co-resident profiles enable desktopCua`,
        );
      }

      const normalizedSet = new Set<string>();
      for (const rule of policy.allowlistApps) {
        const norm = normalizeDesktopCuaAppId(rule.appId);
        if (!norm) continue;
        if (norm.includes("*")) {
          violations.push(
            `[${prof.profile}] node.desktopCua.allowlistApps must not contain wildcard "${rule.appId}" when multiple co-resident profiles enable desktopCua`,
          );
          continue;
        }
        normalizedSet.add(norm);
      }

      if (normalizedSet.size === 0) {
        violations.push(
          `[${prof.profile}] node.desktopCua.allowlistApps must be non-empty when multiple co-resident profiles enable desktopCua`,
        );
      }
      normalizedAllowlists.push(normalizedSet);
    }

    for (let i = 0; i < desktopCuaEnabled.length; i++) {
      for (let j = i + 1; j < desktopCuaEnabled.length; j++) {
        const a = desktopCuaEnabled[i]!;
        const b = desktopCuaEnabled[j]!;
        const setA = normalizedAllowlists[i]!;
        const setB = normalizedAllowlists[j]!;
        const overlapping: string[] = [];
        for (const appId of setA) {
          if (setB.has(appId)) {
            overlapping.push(appId);
          }
        }
        if (overlapping.length > 0) {
          violations.push(
            `[${a.profile} <-> ${b.profile}] overlapping node.desktopCua.allowlistApps: ${overlapping.sort().join(", ")}`,
          );
        }
      }
    }
  }

  // Dual-instance shared Mobile CUA isolation (AGENTS.md §4.8):
  // If >= 2 co-resident profiles enable Mobile CUA, every enabled profile must lock down to
  // `allowlist_only` with `allowUnlistedDevices: false`, wildcard-free `allowlistDevices`,
  // non-empty declared claims (`allowlistDevices` or active `deviceRules`), strictly disjoint
  // symbolic claim domains (`platform × kind × transport × exactId × CIDR × portRange × prefix`),
  // and zero cross-profile `protectedDevices` / `denylistDevices` intrusion.
  const mobileCuaEnabled = profiles.filter((p) => p.node.mobileCua?.enabled === true);
  if (mobileCuaEnabled.length >= 2) {
    const normalizedDeviceAllowlists: Array<Set<string>> = [];
    const profileClaims: Array<MobileCuaClaimDomain[]> = [];
    const profileProtectedAndDenied: Array<Array<{ kind: "protectedDevices" | "denylistDevices"; deviceId: string; claim: MobileCuaClaimDomain }>> = [];

    for (const prof of mobileCuaEnabled) {
      const policy = prof.node.mobileCua!;
      if (policy.allowUnlistedDevices === true) {
        violations.push(
          `[${prof.profile}] node.mobileCua.allowUnlistedDevices must be false when multiple co-resident profiles enable mobileCua`,
        );
      }
      if (policy.mode !== "allowlist_only") {
        violations.push(
          `[${prof.profile}] node.mobileCua.mode must be "allowlist_only" (got "${policy.mode}") when multiple co-resident profiles enable mobileCua`,
        );
      }

      const normalizedSet = new Set<string>();
      for (const rule of policy.allowlistDevices) {
        const norm = normalizeMobileCuaDeviceId(rule.deviceId);
        if (!norm) continue;
        if (norm.includes("*")) {
          violations.push(
            `[${prof.profile}] node.mobileCua.allowlistDevices must not contain wildcard "${rule.deviceId}" when multiple co-resident profiles enable mobileCua`,
          );
          continue;
        }
        normalizedSet.add(norm);
      }

      for (const rule of policy.deviceRules) {
        if (rule.match.deviceIdPattern && !isSafeMobileDeviceIdPattern(rule.match.deviceIdPattern)) {
          violations.push(
            `[${prof.profile}] node.mobileCua.deviceRules[${rule.id}].match.deviceIdPattern must not contain bare wildcard "${rule.match.deviceIdPattern}"`,
          );
        }
      }

      const claims = extractMobileCuaClaimDomains(policy).filter(
        (c) => !(c.exactId && c.exactId.includes("*")),
      );
      if (normalizedSet.size === 0 && claims.length === 0) {
        violations.push(
          `[${prof.profile}] node.mobileCua.allowlistDevices or deviceRules must be non-empty when multiple co-resident profiles enable mobileCua`,
        );
      }
      normalizedDeviceAllowlists.push(normalizedSet);
      profileClaims.push(claims);

      const protectedEntries: Array<{
        kind: "protectedDevices" | "denylistDevices";
        deviceId: string;
        claim: MobileCuaClaimDomain;
      }> = [];
      for (const pRule of policy.protectedDevices) {
        const norm = normalizeMobileCuaDeviceId(pRule.deviceId);
        if (!norm) continue;
        const parsedHost = parseMobileDeviceHostPort(norm);
        protectedEntries.push({
          kind: "protectedDevices",
          deviceId: norm,
          claim: {
            source: `protectedDevices:${pRule.deviceId}`,
            exactId: norm,
            ...(parsedHost?.ipv4 !== null && parsedHost?.ipv4 !== undefined
              ? {
                  cidr: {
                    cidr: `${parsedHost.host}/32`,
                    prefix: 32,
                    start: parsedHost.ipv4,
                    end: parsedHost.ipv4,
                  },
                }
              : {}),
            ...(parsedHost?.port !== null && parsedHost?.port !== undefined
              ? { portRange: { min: parsedHost.port, max: parsedHost.port } }
              : {}),
          },
        });
      }
      for (const rawDenied of policy.denylistDevices) {
        const norm = normalizeMobileCuaDeviceId(rawDenied);
        if (!norm) continue;
        const parsedHost = parseMobileDeviceHostPort(norm);
        protectedEntries.push({
          kind: "denylistDevices",
          deviceId: norm,
          claim: {
            source: `denylistDevices:${rawDenied}`,
            exactId: norm,
            ...(parsedHost?.ipv4 !== null && parsedHost?.ipv4 !== undefined
              ? {
                  cidr: {
                    cidr: `${parsedHost.host}/32`,
                    prefix: 32,
                    start: parsedHost.ipv4,
                    end: parsedHost.ipv4,
                  },
                }
              : {}),
            ...(parsedHost?.port !== null && parsedHost?.port !== undefined
              ? { portRange: { min: parsedHost.port, max: parsedHost.port } }
              : {}),
          },
        });
      }
      profileProtectedAndDenied.push(protectedEntries);
    }

    for (let i = 0; i < mobileCuaEnabled.length; i++) {
      for (let j = i + 1; j < mobileCuaEnabled.length; j++) {
        const a = mobileCuaEnabled[i]!;
        const b = mobileCuaEnabled[j]!;
        const setA = normalizedDeviceAllowlists[i]!;
        const setB = normalizedDeviceAllowlists[j]!;
        const overlappingExact: string[] = [];
        for (const deviceId of setA) {
          if (setB.has(deviceId)) {
            overlappingExact.push(deviceId);
          }
        }
        if (overlappingExact.length > 0) {
          violations.push(
            `[${a.profile} <-> ${b.profile}] overlapping node.mobileCua.allowlistDevices: ${overlappingExact.sort().join(", ")}`,
          );
        }

        const claimsA = profileClaims[i]!;
        const claimsB = profileClaims[j]!;
        const exactOverlapSet = new Set(overlappingExact);
        for (const claimA of claimsA) {
          for (const claimB of claimsB) {
            if (
              claimA.exactId &&
              claimB.exactId &&
              claimA.exactId === claimB.exactId &&
              exactOverlapSet.has(claimA.exactId)
            ) {
              continue;
            }
            if (mobileCuaClaimsCanOverlap(claimA, claimB)) {
              violations.push(
                `[${a.profile} <-> ${b.profile}] overlapping node.mobileCua claim domains: ${claimA.source} <-> ${claimB.source}`,
              );
            }
          }
        }

        // Cross-profile protectedDevices / denylistDevices intrusion check
        for (const entryA of profileProtectedAndDenied[i]!) {
          for (const claimB of claimsB) {
            if (mobileCuaClaimsCanOverlap(entryA.claim, claimB)) {
              violations.push(
                `[${a.profile} <-> ${b.profile}] ${b.profile} claim (${claimB.source}) intrudes on ${a.profile}.node.mobileCua.${entryA.kind} "${entryA.deviceId}"`,
              );
            }
          }
        }
        for (const entryB of profileProtectedAndDenied[j]!) {
          for (const claimA of claimsA) {
            if (mobileCuaClaimsCanOverlap(entryB.claim, claimA)) {
              violations.push(
                `[${a.profile} <-> ${b.profile}] ${a.profile} claim (${claimA.source}) intrudes on ${b.profile}.node.mobileCua.${entryB.kind} "${entryB.deviceId}"`,
              );
            }
          }
        }
      }
    }
  }

  // Unidirectional cross-Hub federation peer hygiene & boundary isolation:
  // 1. No duplicate peer IDs, no invalid DLP regexes, and no self-loop URLs matching a profile's own Hub URL.
  // 2. No bidirectional federation cycle between co-resident profiles when either profile is `intranet_only`.
  for (const prof of profiles) {
    const peers = prof.hub.federationPeers ?? [];
    const seenIds = new Set<string>();
    for (const peer of peers) {
      if (seenIds.has(peer.id)) {
        violations.push(
          `[${prof.profile}] duplicate hub.federationPeers id "${peer.id}"`,
        );
      } else {
        seenIds.add(peer.id);
      }

      if (!peer.hubUrl && !peer.relay) {
        violations.push(
          `[${prof.profile}] hub.federationPeers["${peer.id}"] must configure either hubUrl or relay`,
        );
      }

      if (peer.hubUrl !== undefined) {
        if (!isSafeFederationHttpUrl(peer.hubUrl)) {
          violations.push(
            `[${prof.profile}] hub.federationPeers["${peer.id}"].hubUrl must be a safe http(s):// URL without embedded credentials`,
          );
        } else if (isUrlMatchingProfileHub(peer.hubUrl, prof)) {
          violations.push(
            `[${prof.profile}] hub.federationPeers["${peer.id}"].hubUrl "${peer.hubUrl}" self-loops to profile "${prof.profile}"'s own Hub endpoint`,
          );
        }
      }

      if (peer.relay) {
        if (
          !isCloudPortAllowedForBoundary(prof.profile, prof.networkBoundary, {
            allowManagedProfileRelay: prof.hub.relay?.allowManagedProfileRelay === true,
          })
        ) {
          violations.push(
            `[${prof.profile}] ${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: hub.federationPeers["${peer.id}"].relay is forbidden on profile "${prof.profile}" (networkBoundary="${prof.networkBoundary}")`,
          );
        }
        const ownRelayUrl = prof.hub.relay?.relayUrl?.trim().replace(/\/+$/, "").toLowerCase();
        const peerRelayUrl = peer.relay.relayUrl.trim().replace(/\/+$/, "").toLowerCase();
        const ownRoom = prof.hub.relay?.roomId?.trim();
        const peerRoom = peer.relay.roomId?.trim();
        if (ownRelayUrl && ownRoom && peerRelayUrl === ownRelayUrl && peerRoom === ownRoom) {
          violations.push(
            `[${prof.profile}] hub.federationPeers["${peer.id}"].relay self-loops to profile "${prof.profile}"'s own relay room "${ownRoom}"`,
          );
        }
        if (peer.relay.peerIdentityKeyPath) {
          for (const other of profiles) {
            if (other.profile === prof.profile) continue;
            if (pathsOverlap(peer.relay.peerIdentityKeyPath, other.paths.rootDir)) {
              violations.push(
                `[${prof.profile} <-> ${other.profile}] hub.federationPeers["${peer.id}"].relay.peerIdentityKeyPath crosses into "${other.profile}"'s rootDir`,
              );
            }
          }
        }
      }

      for (const pattern of peer.dlp?.blockPatterns ?? []) {
        try {
          new RegExp(pattern, "i");
        } catch (err) {
          violations.push(
            `[${prof.profile}] hub.federationPeers["${peer.id}"].dlp.blockPatterns contains invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  const profileFederatesTo = (src: NousProfileConfig, dst: NousProfileConfig): boolean => {
    const dstRelayUrl = dst.hub.relay?.relayUrl?.trim().replace(/\/+$/, "").toLowerCase();
    const dstRelayRoom = dst.hub.relay?.roomId?.trim();
    return (src.hub.federationPeers ?? []).some((peer) => {
      if (peer.hubUrl && isUrlMatchingProfileHub(peer.hubUrl, dst)) return true;
      if (
        peer.relay &&
        dstRelayUrl &&
        dstRelayRoom &&
        peer.relay.relayUrl.trim().replace(/\/+$/, "").toLowerCase() === dstRelayUrl &&
        peer.relay.roomId?.trim() === dstRelayRoom
      ) {
        return true;
      }
      if (
        peer.targetProfile &&
        peer.targetProfile.trim().toLowerCase() === dst.profile.toLowerCase()
      ) {
        return true;
      }
      return false;
    });
  };

  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i]!;
      const b = profiles[j]!;
      if (profileFederatesTo(a, b) && profileFederatesTo(b, a)) {
        if (a.networkBoundary === "intranet_only" || b.networkBoundary === "intranet_only") {
          const intranetNames = [a, b]
            .filter((p) => p.networkBoundary === "intranet_only")
            .map((p) => `"${p.profile}"`)
            .join(", ");
          violations.push(
            `[${a.profile} <-> ${b.profile}] bidirectional federation cycle crosses intranet_only boundary (${intranetNames}): unidirectional isolation requires removing the reverse hub.federationPeers entry`,
          );
        }
      }
    }
  }

  return { isolated: violations.length === 0, violations };
}

export function ensureProfilesPhysicallyIsolated(profiles: NousProfileConfig[]): void {
  const report = assertProfilesPhysicallyIsolated(profiles);
  if (!report.isolated) {
    throw new Error(`Dual-instance physical isolation violated:\n- ${report.violations.join("\n- ")}`);
  }
}
