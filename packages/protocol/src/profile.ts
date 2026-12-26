import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  HubRelayConfigSchema,
  isCloudPortAllowedForBoundary,
} from "./cloud-port.js";
import { DesktopCuaPolicySchema, normalizeDesktopCuaAppId } from "./desktop-cua.js";
import { McpServerConfigSchema } from "./knowledge.js";
import { AcpPermissionPolicySchema, ApprovalRulesConfigSchema } from "./policy.js";

export const ProfileNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Profile name must be lowercase alphanumeric with - or _");
export type ProfileName = z.infer<typeof ProfileNameSchema>;

export const NetworkBoundarySchema = z.enum(["intranet_only", "local_only", "lan"]);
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

export const ProfileProviderConfigSchema = z.object({
  id: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  allowlistEnvKeys: z.array(z.string()).default([]),
  extraEnv: z.record(z.string(), z.string()).default({}),
  initializeTimeoutMs: z.number().int().positive().optional(),
  idleTimeoutMs: z.number().int().positive().optional(),
  /** Optional isolated data directories (used by agy-acp launcher). */
  appDataDir: z.string().min(1).optional(),
  geminiDir: z.string().min(1).optional(),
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
    /** Optional static external MCP servers injected into turns alongside the Hub's built-in `nous-hub` MCP server. */
    mcpServers: z.array(McpServerConfigSchema).default([]),
    webDistDir: z.string().min(1).optional(),
    allowedOrigins: z.array(z.string().min(1)).default([]),
    /** Optional self-hosted E2EE blind relay (`home` / non-work profiles ONLY; strictly forbidden on `work` / `intranet_only`). */
    relay: HubRelayConfigSchema.optional(),
  }),
  node: z.object({
    nodeId: z.string().min(1),
    name: z.string().min(1),
    hubWsUrl: z.string().min(1),
    /** Optional env var name holding a pairing/enroll token in 0600 credentials.env (defaults to NOUS_NODE_ENROLL_TOKEN / NOUS_API_TOKEN). */
    enrollTokenEnv: z.string().min(1).optional(),
    allowedRoots: z.array(z.string().min(1)).default([]),
    /** Optional profile-level read-only directories: reads remain allowed while writes/edits/worktree mutations are hard-denied. */
    readOnlyRoots: z.array(z.string().min(1)).default([]),
    /** Extra sandbox allowlists merged when a turn explicitly enables useSandbox=true. */
    sandbox: NodeSandboxPolicySchema.default({ allowedDomains: [], allowWriteDirs: [] }),
    /** Default Node-level ACP permission policy (`auto_l1` | `strict_ask` | `bypass`). */
    acpPermissionPolicy: AcpPermissionPolicySchema.default("auto_l1"),
    /** Optional additional high-risk shell patterns that trigger L2 approval under `auto_l1`. */
    l2CommandPatterns: z.array(z.string().min(1)).default([]),
    /** Optional Node-level fine-grained approval rules (`safeCleanRoots`, `protectedBranchPatterns`, `ruleOverrides`). */
    approvalRules: ApprovalRulesConfigSchema.optional(),
    /** Optional machine-local static MCP servers merged into ACP turns on this Node. */
    mcpServers: z.array(McpServerConfigSchema).default([]),
    providers: z.array(ProfileProviderConfigSchema).default([]),
    /** Optional Native Desktop CUA policy (disabled by default; strictly isolated across co-resident profiles). */
    desktopCua: DesktopCuaPolicySchema.optional(),
  }),
  paths: NousProfilePathsSchema,
  channels: z.object({
    enabled: z.array(ChannelKindSchema).min(1),
    nonOwnerMode: z.enum(["read_only_l0", "ignore"]).default("read_only_l0"),
    instances: z.array(ProfileChannelInstanceSchema).default([]),
    routes: z.array(ChannelRouteRuleSchema).default([]),
  }),
  knowledge: z
    .object({
      externalSkillDirs: z.array(z.string().min(1)).default([]),
    })
    .default({ externalSkillDirs: [] }),
  deployment: z.object({
    linuxUserUnit: z.string().min(1),
    macosLaunchAgentLabel: z.string().min(1),
    windowsTaskName: z.string().min(1),
  }),
}).superRefine((cfg, ctx) => {
  if (
    cfg.hub.relay?.enabled === true &&
    !isCloudPortAllowedForBoundary(cfg.profile, cfg.networkBoundary)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["hub", "relay", "enabled"],
      message: `${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: E2EE CloudPort relay cannot be enabled on profile "${cfg.profile}" with networkBoundary "${cfg.networkBoundary}"`,
    });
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
      allowedRoots: [join(rootDir, "workspaces")],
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
    }
  }

  // Layer 1 CloudPort boundary & key isolation checks:
  // 1. No `work` or `intranet_only` profile may ever enable `hub.relay.enabled`.
  // 2. If multiple non-work profiles enable `hub.relay`, they must not share identity keys or relay room bindings.
  for (const prof of profiles) {
    if (
      prof.hub.relay?.enabled === true &&
      !isCloudPortAllowedForBoundary(prof.profile, prof.networkBoundary)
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

  return { isolated: violations.length === 0, violations };
}

export function ensureProfilesPhysicallyIsolated(profiles: NousProfileConfig[]): void {
  const report = assertProfilesPhysicallyIsolated(profiles);
  if (!report.isolated) {
    throw new Error(`Dual-instance physical isolation violated:\n- ${report.violations.join("\n- ")}`);
  }
}
