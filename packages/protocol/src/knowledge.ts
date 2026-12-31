import { createHash } from "node:crypto";
import { z } from "zod";
import { PermissionLevelSchema, type PermissionLevel } from "./policy.js";

export const SkillDraftKindSchema = z.enum(["skill", "invariant", "bot_blueprint"]);
export type SkillDraftKind = z.infer<typeof SkillDraftKindSchema>;

export const SkillDraftStatusSchema = z.enum(["proposed", "approved", "rejected", "applied"]);
export type SkillDraftStatus = z.infer<typeof SkillDraftStatusSchema>;

export const SkillDraftSourceKindSchema = z.enum([
  "manual",
  "explicit_friction",
  "trajectory_distill",
  "memory_promote",
  "sleep_reflection",
]);
export type SkillDraftSourceKind = z.infer<typeof SkillDraftSourceKindSchema>;

export const SkillDraftModeSchema = z.enum(["new", "patch"]);
export type SkillDraftMode = z.infer<typeof SkillDraftModeSchema>;

export const SkillDraftCriticScoresSchema = z.object({
  generalizability: z.number().min(1).max(5),
  actionability: z.number().min(1).max(5),
  nonRedundancy: z.number().min(1).max(5),
});
export type SkillDraftCriticScores = z.infer<typeof SkillDraftCriticScoresSchema>;

export const SkillDraftShadowReplaySchema = z.object({
  sourceMatches: z.number().int().nonnegative(),
  sourceTotal: z.number().int().nonnegative(),
  tpRecall: z.number().min(0).max(1),
  unrelatedChecked: z.number().int().nonnegative(),
  fpCount: z.number().int().nonnegative(),
  fpRate: z.number().min(0).max(1),
});
export type SkillDraftShadowReplay = z.infer<typeof SkillDraftShadowReplaySchema>;

export const SkillDraftQualityReportSchema = z.object({
  passed: z.boolean(),
  hygienePassed: z.boolean(),
  budgetPassed: z.boolean(),
  dedupPassed: z.boolean(),
  criticScores: SkillDraftCriticScoresSchema.optional(),
  shadowReplay: SkillDraftShadowReplaySchema.optional(),
  sourceSessions: z.array(z.string().min(1)).default([]),
  unifiedDiff: z.string().optional(),
  rejectionReasons: z.array(z.string()).default([]),
  clusterFingerprint: z.string().min(1).optional(),
  sourceMemoryCardKey: z.string().min(1).optional(),
});
export type SkillDraftQualityReport = z.infer<typeof SkillDraftQualityReportSchema>;

export const SkillDraftSchema = z.object({
  id: z.string().min(1),
  kind: SkillDraftKindSchema,
  sourceSession: z.string().min(1),
  title: z.string().min(1),
  contentMd: z.string().min(1),
  status: SkillDraftStatusSchema,
  sourceKind: SkillDraftSourceKindSchema.optional(),
  anomalyId: z.string().min(1).nullable().optional(),
  draftMode: SkillDraftModeSchema.optional(),
  targetSkillName: z.string().min(1).nullable().optional(),
  qualityReport: SkillDraftQualityReportSchema.nullable().optional(),
  createdAt: z.number().int().positive(),
  reviewedAt: z.number().int().positive().nullable().optional(),
});
export type SkillDraft = z.infer<typeof SkillDraftSchema>;

export const FrictionEntrySchema = z.object({
  symptom: z.string().min(1),
  rootCause: z.string().min(1),
  fix: z.string().min(1),
  sourceSessionId: z.string().min(1),
  suggestedSkillName: z.string().min(1).optional(),
});
export type FrictionEntry = z.infer<typeof FrictionEntrySchema>;

export const InvariantEntrySchema = z.object({
  id: z.string().min(1),
  rule: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "verified_at must be YYYY-MM-DD"),
});
export type InvariantEntry = z.infer<typeof InvariantEntrySchema>;

export const SAFE_REGEX_MAX_CHARS = 200;

/**
 * Validates that a user/frontmatter regex pattern is syntactically valid and free of
 * common catastrophic backtracking constructs (nested quantifiers, backreferences, lookbehind bombs).
 */
export function isSafeRegexPattern(raw: string, maxLen = SAFE_REGEX_MAX_CHARS): boolean {
  const pattern = raw.trim();
  if (!pattern || pattern.length > maxLen) return false;
  // Reject backreferences (\1 .. \9) which can cause exponential backtracking
  if (/\\[1-9]/.test(pattern)) return false;
  // Reject lookbehinds (?<= / ?<!) and oversized explicit repetition bounds {100,}
  if (/\(\?<[=!]/.test(pattern)) return false;
  const braceMatches = pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g);
  for (const m of braceMatches) {
    const low = Number(m[1]);
    const high = m[2] !== undefined && m[2] !== "" ? Number(m[2]) : low;
    if (!Number.isFinite(low) || low > 64 || (Number.isFinite(high) && high > 64)) {
      return false;
    }
  }
  // Reject adjacent quantifiers like ++, *+, **, {1,5}+
  if (/(?:[*+]|\{\d+,\d*\})\s*[*+]/.test(pattern)) return false;
  // Track group nesting to reject quantified groups containing any inner quantifier or alternation repetition
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasAlternation = true;
      }
      continue;
    }
    if (ch === ")") {
      const group = stack.pop();
      const next = pattern[i + 1];
      const isQuantified = next === "+" || next === "*" || next === "{";
      if (group && isQuantified && (group.hasQuantifier || group.hasAlternation)) {
        return false;
      }
      if (group && (group.hasQuantifier || isQuantified) && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
    }
  }
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

export function compileSafeRegex(pattern: string, flags = "i"): RegExp | null {
  if (!isSafeRegexPattern(pattern)) return null;
  try {
    return new RegExp(pattern.trim(), flags);
  } catch {
    return null;
  }
}

export const MEMORY_CARD_SCOPES = ["global", "project", "pack", "bot"] as const;
export const MemoryCardScopeSchema = z.enum(MEMORY_CARD_SCOPES);
export type MemoryCardScope = z.infer<typeof MemoryCardScopeSchema>;

export const MEMORY_CARD_CATEGORIES = ["preference", "env", "map", "pitfall", "decision"] as const;
export const MemoryCardCategorySchema = z.enum(MEMORY_CARD_CATEGORIES);
export type MemoryCardCategory = z.infer<typeof MemoryCardCategorySchema>;

export const MEMORY_CARD_PATH_GLOB_MAX_CHARS = 128;

const SAFE_MEMORY_PATH_GLOB_CHARS_RE = /^[A-Za-z0-9._/*?[\]{}-]+$/;
const MEMORY_PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

/**
 * Validates that a memory card `pathGlobs` entry is a safe relative glob pattern
 * (e.g. `apps/web/**`, `packages/protocol/**`) with zero path traversal or absolute prefixes.
 */
export function isSafeMemoryPathGlob(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MEMORY_CARD_PATH_GLOB_MAX_CHARS) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~")) return false;
  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) return false;
  if (trimmed.includes("\\") || trimmed.includes("\0")) return false;
  if (!SAFE_MEMORY_PATH_GLOB_CHARS_RE.test(trimmed)) return false;
  if (MEMORY_PATH_TRAVERSAL_RE.test(trimmed)) return false;
  return true;
}

export const MemoryCardPathGlobSchema = z
  .string()
  .trim()
  .min(1)
  .max(MEMORY_CARD_PATH_GLOB_MAX_CHARS)
  .refine(
    isSafeMemoryPathGlob,
    "pathGlob must be a safe relative glob pattern without '..' or absolute prefix",
  );

export const SkillInjectModeSchema = z.enum(["hint", "summary", "full"]);
export type SkillInjectMode = z.infer<typeof SkillInjectModeSchema>;

export const SkillTriggersSchema = z.object({
  keywords: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  fileGlobs: z.array(MemoryCardPathGlobSchema).max(16).optional(),
  errorPatterns: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(SAFE_REGEX_MAX_CHARS)
        .refine(isSafeRegexPattern, "Invalid or unsafe errorPatterns regex"),
    )
    .max(16)
    .optional(),
  commands: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  negativeKeywords: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  injectMode: SkillInjectModeSchema.optional(),
});
export type SkillTriggers = z.infer<typeof SkillTriggersSchema>;

export const SkillIndexEntrySchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  description: z.string().min(1),
  path: z.string().min(1),
  source: z.enum(["bot", "global", "external"]).optional(),
  references: z.array(z.string()).optional(),
  referenceCount: z.number().int().nonnegative().optional(),
  triggers: SkillTriggersSchema.optional(),
});
export type SkillIndexEntry = z.infer<typeof SkillIndexEntrySchema>;

export const McpHttpHeaderSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
});
export type McpHttpHeader = z.infer<typeof McpHttpHeaderSchema>;

export const McpServerConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("http"),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.array(McpHttpHeaderSchema).default([]),
  }),
  z.object({
    type: z.literal("sse"),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.array(McpHttpHeaderSchema).default([]),
  }),
  z.object({
    type: z.literal("stdio"),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(McpHttpHeaderSchema).default([]),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const RESERVED_MCP_SERVER_NAMES = ["nous-hub"] as const;

export const NOUS_HUB_MCP_SERVER_PREFIX = "nous-hub";

const NOUS_HUB_MCP_SERVER_NAME_RE = /^nous[-_]hub(?:[-_][a-z0-9]{4,24})?$/i;
const RESERVED_NOUS_HUB_NAMESPACE_RE = /^nous[-_]hub(?:[-_].+)?$/i;

export const MASKED_MCP_SECRET_VALUE = "••••••••";

const SENSITIVE_MCP_KEY_REGEX =
  /token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth|password|passwd|cookie|credential|bearer|session[-_]?id|signing/i;

/**
 * Builds a deterministic, collision-free ASCII MCP server name scoped to `sessionId`
 * (e.g. `nous-hub_a1b2c3d4`). Prevents name collisions across multiple sessions sharing
 * a warm ACP child process and keeps the MCP server name stable across ACP restarts/evictions.
 */
export function buildNousHubMcpServerName(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return NOUS_HUB_MCP_SERVER_PREFIX;
  }
  const suffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return `${NOUS_HUB_MCP_SERVER_PREFIX}_${suffix}`;
}

/**
 * Matches the reserved Nous Hub MCP server namespace: legacy `"nous-hub"` / `"nous_hub"`
 * and deterministic session-scoped names (`nous-hub_<suffix>` / `nous-hub-<suffix>`).
 */
export function isNousHubMcpServerName(name: string): boolean {
  return NOUS_HUB_MCP_SERVER_NAME_RE.test(name.trim());
}

export function isReservedMcpServerName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    (RESERVED_MCP_SERVER_NAMES as readonly string[]).includes(normalized) ||
    isNousHubMcpServerName(normalized) ||
    RESERVED_NOUS_HUB_NAMESPACE_RE.test(normalized)
  );
}

export function isSensitiveMcpKey(key: string): boolean {
  return SENSITIVE_MCP_KEY_REGEX.test(key.trim());
}

const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
]);

/**
 * Checks whether an IPv4/IPv6 literal is a cloud-metadata, link-local, or unspecified address
 * that must never be contacted by MCP HTTP/SSE endpoints (SSRF guard).
 */
export function isBlockedMcpIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip) return true;

  // Unspecified
  if (ip === "0.0.0.0" || ip === "::" || ip === "0:0:0:0:0:0:0:0") return true;

  // IPv4 dotted-quad check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS 169.254.169.254 / ECS 169.254.170.2)
    if (a === 169 && b === 254) return true;
    // Alibaba Cloud metadata endpoint 100.100.100.200
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    // 0.0.0.0/8 ("this host")
    if (a === 0) return true;
    return false;
  }

  // IPv4-mapped IPv6 in dotted form (e.g. ::ffff:169.254.169.254)
  const v4MappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (v4MappedDotted?.[1]) {
    return isBlockedMcpIpAddress(v4MappedDotted[1]);
  }

  // IPv4-mapped IPv6 in hex form (Node URL normalizes ::ffff:169.254.169.254 -> ::ffff:a9fe:a9fe)
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (v4MappedHex?.[1] && v4MappedHex?.[2]) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const reconstructed = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedMcpIpAddress(reconstructed);
  }

  // Link-local IPv6 fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;

  // AWS IPv6 IMDS fd00:ec2::254 (compact or expanded)
  if (ip === "fd00:ec2::254" || ip === "fd00:0ec2:0000:0000:0000:0000:0000:0254") return true;

  return false;
}

/**
 * Validates an HTTP/SSE external MCP server URL against scheme and cloud-metadata/link-local SSRF.
 * Allows http(s) endpoints including localhost/LAN for self-hosted MCP servers.
 */
export function validateMcpServerUrl(urlStr: string): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    return { ok: false, error: `Invalid MCP server URL: "${urlStr}"` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Unsupported MCP URL protocol "${parsed.protocol}": only http:// and https:// are allowed`,
    };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname) {
    return { ok: false, error: "MCP server URL must specify a non-empty hostname" };
  }
  if (BLOCKED_METADATA_HOSTNAMES.has(hostname) || hostname.endsWith(".metadata.google.internal")) {
    return {
      ok: false,
      error: `Blocked cloud metadata hostname in MCP URL: "${hostname}"`,
    };
  }
  if (isBlockedMcpIpAddress(hostname)) {
    return {
      ok: false,
      error: `Blocked link-local or cloud metadata IP in MCP URL: "${hostname}"`,
    };
  }
  return { ok: true, url: parsed };
}

const UNSAFE_STDIO_COMMAND_REGEX = /[;&|`$()<>\r\n\0]/;

/**
 * Validates a stdio MCP executable command string against shell metacharacter injection.
 */
export function validateStdioMcpCommand(command: string): { ok: true; command: string } | { ok: false; error: string } {
  const trimmed = command.trim();
  if (!trimmed) {
    return { ok: false, error: "Stdio MCP command must not be empty" };
  }
  if (UNSAFE_STDIO_COMMAND_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `Unsafe shell metacharacters detected in stdio MCP command: "${trimmed}"`,
    };
  }
  if (trimmed.startsWith("-")) {
    return {
      ok: false,
      error: `Stdio MCP command must be an executable name or path, not a flag: "${trimmed}"`,
    };
  }
  if (/\s/.test(trimmed)) {
    return {
      ok: false,
      error: `Stdio MCP command must be a single executable without embedded spaces (put arguments in args[]): "${trimmed}"`,
    };
  }
  return { ok: true, command: trimmed };
}

export type SanitizedMcpServerConfig =
  | {
      type: "http" | "sse";
      name: string;
      url: string;
      headers: McpHttpHeader[];
      maskedHeaderKeys: string[];
    }
  | {
      type: "stdio";
      name: string;
      command: string;
      args: string[];
      env: McpHttpHeader[];
      maskedEnvKeys: string[];
    };

/**
 * Pure helper that masks sensitive MCP `env` / `headers` values while preserving non-sensitive
 * keys and returning `maskedEnvKeys` / `maskedHeaderKeys` for safe UI display.
 */
export function maskMcpServerSecrets(server: McpServerConfig): SanitizedMcpServerConfig {
  if (server.type === "http" || server.type === "sse") {
    const maskedHeaderKeys: string[] = [];
    const headers = server.headers.map((entry) => {
      if (isSensitiveMcpKey(entry.name) && entry.value.length > 0) {
        maskedHeaderKeys.push(entry.name);
        return { name: entry.name, value: MASKED_MCP_SECRET_VALUE };
      }
      return { name: entry.name, value: entry.value };
    });
    return {
      type: server.type,
      name: server.name,
      url: server.url,
      headers,
      maskedHeaderKeys,
    };
  }
  const maskedEnvKeys: string[] = [];
  const env = server.env.map((entry) => {
    if (isSensitiveMcpKey(entry.name) && entry.value.length > 0) {
      maskedEnvKeys.push(entry.name);
      return { name: entry.name, value: MASKED_MCP_SECRET_VALUE };
    }
    return { name: entry.name, value: entry.value };
  });
  return {
    type: "stdio",
    name: server.name,
    command: server.command,
    args: [...server.args],
    env,
    maskedEnvKeys,
  };
}

export const McpServerProbeRequestSchema = z.union([
  z.object({
    server: McpServerConfigSchema,
  }),
  z.object({
    serverName: z.string().trim().min(1),
  }),
]);
export type McpServerProbeRequest = z.infer<typeof McpServerProbeRequestSchema>;

export const McpServerProbeResultSchema = z.object({
  ok: z.boolean(),
  type: z.enum(["http", "sse", "stdio"]),
  name: z.string().min(1),
  latencyMs: z.number().nonnegative(),
  statusCode: z.number().int().optional(),
  resolvedPath: z.string().optional(),
  message: z.string(),
});
export type McpServerProbeResult = z.infer<typeof McpServerProbeResultSchema>;

export const CronSchedulePreviewSchema = z.object({
  valid: z.boolean(),
  error: z.string().optional(),
  timezone: z.string(),
  nextRunAtMs: z.array(z.number().int()),
  nextRunIso: z.array(z.string()),
});
export type CronSchedulePreview = z.infer<typeof CronSchedulePreviewSchema>;

export const CronRunHistoryItemSchema = z.object({
  jobId: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  state: z.string().min(1),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  errorText: z.string().nullable(),
});
export type CronRunHistoryItem = z.infer<typeof CronRunHistoryItemSchema>;

export const CronRunsResponseSchema = z.object({
  cronJobId: z.string().min(1),
  runs: z.array(CronRunHistoryItemSchema),
});
export type CronRunsResponse = z.infer<typeof CronRunsResponseSchema>;

export const MCP_TOOL_GROUPS = [
  "core",
  "delegation",
  "workstream",
  "git",
  "browser",
  "computer",
  "mobile",
  "channel",
  "scheduling",
  "decisions",
  "lifecycle",
] as const;

export const McpToolGroupSchema = z.enum(MCP_TOOL_GROUPS);
export type McpToolGroup = z.infer<typeof McpToolGroupSchema>;

/**
 * Privileged opt-in MCP tool groups that are NEVER enabled by default, NEVER included
 * in legacy `null` sessions, and NEVER included in standard role presets (including `all`).
 * Bots must explicitly include these group names in `toolGroups` to opt in.
 */
export const OPT_IN_MCP_TOOL_GROUPS = ["lifecycle"] as const satisfies readonly McpToolGroup[];

/**
 * Standard MCP tool groups enabled by default (and by the `all` preset) for regular bots.
 */
export const DEFAULT_MCP_TOOL_GROUPS = [
  "core",
  "delegation",
  "workstream",
  "git",
  "browser",
  "computer",
  "mobile",
  "channel",
  "scheduling",
  "decisions",
] as const satisfies readonly McpToolGroup[];

export function isOptInMcpToolGroup(group: McpToolGroup): boolean {
  return (OPT_IN_MCP_TOOL_GROUPS as readonly McpToolGroup[]).includes(group);
}

export const MCP_TOOL_GROUP_PRESETS = {
  all: [...DEFAULT_MCP_TOOL_GROUPS],
  coordinator: ["core", "delegation", "workstream", "channel", "scheduling", "decisions"],
  coder: ["core", "workstream", "git", "scheduling", "decisions"],
  "ops-cua": ["core", "browser", "computer", "mobile", "channel", "scheduling", "decisions"],
  readonly: ["core"],
} as const satisfies Record<string, readonly McpToolGroup[]>;

export type McpToolGroupPresetName = keyof typeof MCP_TOOL_GROUP_PRESETS;

/**
 * Expands a list of MCP tool group names or role preset names (`all`, `coordinator`,
 * `coder`, `ops-cua`, `readonly`) into a deterministic, deduplicated, ASCII-sorted list.
 * Throws if any token is unrecognized.
 */
export function resolveToolGroupsInput(tokens: readonly string[]): McpToolGroup[] {
  const out = new Set<McpToolGroup>();
  for (const raw of tokens) {
    const clean = raw.trim().toLowerCase();
    if (!clean) continue;
    if (Object.prototype.hasOwnProperty.call(MCP_TOOL_GROUP_PRESETS, clean)) {
      const preset = MCP_TOOL_GROUP_PRESETS[clean as McpToolGroupPresetName];
      for (const g of preset) out.add(g);
      continue;
    }
    const parsed = McpToolGroupSchema.safeParse(clean);
    if (!parsed.success) {
      throw new Error(
        `Invalid MCP tool group or preset "${raw}". Valid groups: ${MCP_TOOL_GROUPS.join(", ")}; presets: ${Object.keys(MCP_TOOL_GROUP_PRESETS).join(", ")}`,
      );
    }
    out.add(parsed.data);
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Canonical 3-value Hub controlled tool access semantics (bi-directionally compatible with legacy L0/L1/L2):
 * - `"read"`    <-> `"L0"` (read-only; permitted even in `read_only` / non-owner guest sessions)
 * - `"write"`   <-> `"L1"` (mutating; blocked in `read_only`, auto-allowed for owner sessions)
 * - `"confirm"` <-> `"L2"` (requires explicit Owner confirmation; e.g. `nous_channel_send`, protected CUA devices)
 */
export const ControlledToolAccessSchema = z.enum(["read", "write", "confirm"]);
export type ControlledToolAccess = z.infer<typeof ControlledToolAccessSchema>;

export function toolAccessToLegacyLevel(access: ControlledToolAccess): PermissionLevel {
  switch (access) {
    case "read":
      return "L0";
    case "write":
      return "L1";
    case "confirm":
      return "L2";
  }
}

export function legacyLevelToToolAccess(level: PermissionLevel): ControlledToolAccess {
  switch (level) {
    case "L0":
      return "read";
    case "L1":
      return "write";
    case "L2":
      return "confirm";
  }
}

export function resolveControlledToolAccessAndLevel(spec: {
  access?: ControlledToolAccess;
  level?: PermissionLevel;
}): { access: ControlledToolAccess; level: PermissionLevel } {
  if (spec.access) {
    return { access: spec.access, level: toolAccessToLegacyLevel(spec.access) };
  }
  const level: PermissionLevel = spec.level ?? "L1";
  return { access: legacyLevelToToolAccess(level), level };
}

export const ControlledToolSpecSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
    level: PermissionLevelSchema.optional(),
    access: ControlledToolAccessSchema.optional(),
    allowSessionCache: z.boolean().optional(),
    group: McpToolGroupSchema.optional(),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .refine((v) => v.access !== undefined || v.level !== undefined, {
    message: "ControlledToolSpec requires either `access` (read|write|confirm) or `level` (L0|L1|L2)",
  })
  .transform((v) => {
    const resolved = resolveControlledToolAccessAndLevel(v);
    return {
      ...v,
      access: resolved.access,
      level: resolved.level,
    };
  });

export type ControlledToolSpec = {
  name: string;
  description: string;
  level: PermissionLevel;
  access?: ControlledToolAccess;
  allowSessionCache?: boolean;
  group?: McpToolGroup;
  inputSchema: Record<string, unknown>;
};

export type ControlledToolSpecInput =
  | (Omit<ControlledToolSpec, "level"> & { level: PermissionLevel })
  | (Omit<ControlledToolSpec, "level" | "access"> & { access: ControlledToolAccess; level?: PermissionLevel });

export const CronScheduleModeSchema = z.enum(["recurring", "once"]);
export type CronScheduleMode = z.infer<typeof CronScheduleModeSchema>;

export const CronJobSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  scheduleMode: CronScheduleModeSchema.default("recurring"),
  cronExpr: z.string(),
  /** Optional IANA timezone (e.g. "Asia/Shanghai"); defaults to UTC when omitted. */
  timezone: z.string().min(1).optional(),
  /** Epoch milliseconds when a `scheduleMode: "once"` wakeup is scheduled to fire. */
  runAt: z.number().int().positive().nullable().optional(),
  /** When true, remove a `scheduleMode: "once"` row automatically upon firing. */
  autoDelete: z.boolean().default(false),
  /** Epoch milliseconds when a `scheduleMode: "once"` wakeup actually fired. */
  firedAt: z.number().int().positive().nullable().optional(),
  /** Epoch milliseconds when a `scheduleMode: "once"` wakeup was cancelled. */
  cancelledAt: z.number().int().positive().nullable().optional(),
  /** Session ID that cancelled this wakeup (null when cancelled externally/via REST/archive). */
  cancelledBySessionId: z.string().min(1).nullable().optional(),
  /** Optional concise cancellation reason persisted for auditability. */
  cancelReason: z.string().max(1000).nullable().optional(),
  kind: z.enum(["turn", "compaction", "webhook_ping"]),
  botId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  cwd: z.string().optional(),
  prompt: z.string().optional(),
  enabled: z.boolean().default(true),
  lastRunAt: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().positive(),
});
export type CronJob = z.infer<typeof CronJobSchema>;

export const CancelWakeupReasonSchema = z.string().trim().max(500);

export const CancelWakeupInputSchema = z.object({
  wakeupId: z.string().trim().min(1),
  reason: CancelWakeupReasonSchema.optional(),
});
export type CancelWakeupInput = z.infer<typeof CancelWakeupInputSchema>;

export const ScheduleWakeupInputSchema = z
  .object({
    delaySeconds: z.number().finite().min(10).max(604_800).optional(),
    runAt: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1).max(16_384),
    title: z.string().trim().min(1).max(120).optional(),
    targetSessionId: z.string().trim().min(1).optional(),
    autoDelete: z.boolean().optional(),
  })
  .refine(
    (val) => {
      const hasDelay = val.delaySeconds !== undefined;
      const hasRunAt = val.runAt !== undefined;
      return hasDelay !== hasRunAt;
    },
    { message: "Exactly one of delaySeconds (10..604800) or runAt (ISO-8601) must be provided" },
  );
export type ScheduleWakeupInput = z.infer<typeof ScheduleWakeupInputSchema>;

export const SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const KnowledgeFileScopeSchema = z.enum(["bot", "global", "external"]);
export type KnowledgeFileScope = z.infer<typeof KnowledgeFileScopeSchema>;

export const KnowledgeFileKindSchema = z.enum(["soul", "invariants", "skill", "reference"]);
export type KnowledgeFileKind = z.infer<typeof KnowledgeFileKindSchema>;

export const KnowledgeFileNodeSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  kind: KnowledgeFileKindSchema,
  scope: KnowledgeFileScopeSchema,
  exists: z.boolean(),
  editable: z.boolean(),
  deletable: z.boolean(),
  byteSize: z.number().int().nonnegative().optional(),
  description: z.string().optional(),
});
export type KnowledgeFileNode = z.infer<typeof KnowledgeFileNodeSchema>;

export const KnowledgeCommitSummarySchema = z.object({
  oid: z.string().min(7),
  shortOid: z.string().min(7),
  subject: z.string(),
  authoredAt: z.string().optional(),
});
export type KnowledgeCommitSummary = z.infer<typeof KnowledgeCommitSummarySchema>;

export const InvariantsBudgetSchema = z.object({
  lineCount: z.number().int().nonnegative(),
  maxLines: z.number().int().positive(),
  byteSize: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
});
export type InvariantsBudget = z.infer<typeof InvariantsBudgetSchema>;

export const KnowledgeTreeResponseSchema = z.object({
  botSlug: z.string().min(1).optional(),
  files: z.array(KnowledgeFileNodeSchema),
  globalFiles: z.array(KnowledgeFileNodeSchema),
  externalSkills: z.array(KnowledgeFileNodeSchema).default([]),
  invariantsBudget: InvariantsBudgetSchema.optional(),
  globalInvariantsBudget: InvariantsBudgetSchema.optional(),
});
export type KnowledgeTreeResponse = z.infer<typeof KnowledgeTreeResponseSchema>;

export const KnowledgeFileReadResultSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  exists: z.boolean(),
  scope: KnowledgeFileScopeSchema,
  kind: KnowledgeFileKindSchema,
  editable: z.boolean(),
  deletable: z.boolean(),
  commits: z.array(KnowledgeCommitSummarySchema),
});
export type KnowledgeFileReadResult = z.infer<typeof KnowledgeFileReadResultSchema>;

export const KnowledgeFileWriteInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  commitMessage: z.string().max(200).optional(),
  confirmGlobal: z.boolean().optional(),
});
export type KnowledgeFileWriteInput = z.infer<typeof KnowledgeFileWriteInputSchema>;

export const KnowledgeFileWriteResultSchema = z.object({
  path: z.string().min(1),
  commitOid: z.string().min(7),
  byteSize: z.number().int().nonnegative(),
  changed: z.boolean(),
});
export type KnowledgeFileWriteResult = z.infer<typeof KnowledgeFileWriteResultSchema>;

export const TEMPLATE_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const TEMPLATE_VARIABLE_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export const PROMPT_TEMPLATE_CATEGORIES = [
  "engineering",
  "review",
  "ops",
  "planning",
  "custom",
] as const;

export const PromptTemplateCategorySchema = z.enum(PROMPT_TEMPLATE_CATEGORIES);
export type PromptTemplateCategory = z.infer<typeof PromptTemplateCategorySchema>;

export const PromptTemplateSourceSchema = z.enum(["builtin", "global", "bot"]);
export type PromptTemplateSource = z.infer<typeof PromptTemplateSourceSchema>;

export const PromptTemplateScopeSchema = z.enum(["global", "bot"]);
export type PromptTemplateScope = z.infer<typeof PromptTemplateScopeSchema>;

export const PromptTemplateVariableSchema = z.object({
  name: z.string().regex(TEMPLATE_VARIABLE_NAME_REGEX),
  label: z.string().min(1).max(120).optional(),
  defaultValue: z.string().max(2000).optional(),
  required: z.boolean().optional(),
});
export type PromptTemplateVariable = z.infer<typeof PromptTemplateVariableSchema>;

export const PromptTemplateSchema = z.object({
  name: z.string().regex(TEMPLATE_SLUG_REGEX),
  title: z.string().min(1).max(120),
  description: z.string().max(400).default(""),
  category: PromptTemplateCategorySchema.default("custom"),
  variables: z.array(PromptTemplateVariableSchema).default([]),
  defaultBotSlug: z.string().regex(TEMPLATE_SLUG_REGEX).optional(),
  body: z.string(),
  source: PromptTemplateSourceSchema,
  path: z.string().min(1).optional(),
  overridesBuiltin: z.boolean().optional(),
});
export type PromptTemplate = z.infer<typeof PromptTemplateSchema>;

export const PromptTemplateUpsertInputSchema = z.object({
  name: z.string().regex(TEMPLATE_SLUG_REGEX),
  title: z.string().min(1).max(120),
  description: z.string().max(400).optional().default(""),
  category: PromptTemplateCategorySchema.optional().default("custom"),
  variables: z.array(PromptTemplateVariableSchema).optional(),
  defaultBotSlug: z.string().regex(TEMPLATE_SLUG_REGEX).optional(),
  body: z.string().min(1),
  scope: PromptTemplateScopeSchema.optional().default("global"),
  botId: z.string().min(1).optional(),
  commitMessage: z.string().max(200).optional(),
});
export type PromptTemplateUpsertInput = z.infer<typeof PromptTemplateUpsertInputSchema>;

export const PromptTemplateRenderResultSchema = z.object({
  rendered: z.string(),
  missingRequired: z.array(z.string()),
});
export type PromptTemplateRenderResult = z.infer<typeof PromptTemplateRenderResultSchema>;

export const KNOWLEDGE_COMMIT_SHA_REGEX = /^[0-9a-fA-F]{7,40}$/;

export const KnowledgeHistoryEntrySchema = z.object({
  sha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  shortSha: z.string().min(7),
  message: z.string(),
  authorName: z.string(),
  authoredAtMs: z.number().int().nonnegative(),
  filesChanged: z.array(z.string()),
});
export type KnowledgeHistoryEntry = z.infer<typeof KnowledgeHistoryEntrySchema>;

export const KnowledgeHistoryResponseSchema = z.object({
  commits: z.array(KnowledgeHistoryEntrySchema),
});
export type KnowledgeHistoryResponse = z.infer<typeof KnowledgeHistoryResponseSchema>;

export const KnowledgeCommitDiffSchema = z.object({
  sha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  shortSha: z.string().min(7),
  message: z.string(),
  authorName: z.string(),
  authoredAtMs: z.number().int().nonnegative(),
  diff: z.string(),
  filesChanged: z.array(z.string()),
  truncated: z.boolean().optional(),
});
export type KnowledgeCommitDiff = z.infer<typeof KnowledgeCommitDiffSchema>;

export const KnowledgeRevertInputSchema = z
  .object({
    sha: z.string().min(1).optional(),
    commitOid: z.string().min(1).optional(),
    authorName: z.string().trim().min(1).max(120).optional(),
  })
  .refine((v) => Boolean((v.sha ?? v.commitOid)?.trim()), {
    message: "sha (or commitOid) is required",
  });
export type KnowledgeRevertInput = z.infer<typeof KnowledgeRevertInputSchema>;

export const KnowledgeRevertResultSchema = z.object({
  ok: z.literal(true),
  revertedSha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  newCommitSha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  commitOid: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  message: z.string(),
});
export type KnowledgeRevertResult = z.infer<typeof KnowledgeRevertResultSchema>;

export const KnowledgeInvalidSkillDiagnosticSchema = z.object({
  scope: z.string().min(1),
  path: z.string().min(1),
  errorCode: z.string().min(1),
  message: z.string().min(1),
});
export type KnowledgeInvalidSkillDiagnostic = z.infer<
  typeof KnowledgeInvalidSkillDiagnosticSchema
>;

export const KnowledgeShadowedSkillDiagnosticSchema = z.object({
  name: z.string().min(1),
  winnerScope: z.string().min(1),
  shadowedScope: z.string().min(1),
});
export type KnowledgeShadowedSkillDiagnostic = z.infer<
  typeof KnowledgeShadowedSkillDiagnosticSchema
>;

export const KnowledgeStaleInvariantDiagnosticSchema = z.object({
  scope: z.string().min(1),
  id: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ageDays: z.number().int().nonnegative(),
  text: z.string(),
});
export type KnowledgeStaleInvariantDiagnostic = z.infer<
  typeof KnowledgeStaleInvariantDiagnosticSchema
>;

export const KnowledgeMemoryExpiredDiagnosticSchema = z.object({
  scope: MemoryCardScopeSchema,
  scopeId: z.string().nullable(),
  category: MemoryCardCategorySchema,
  key: z.string().min(1),
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type KnowledgeMemoryExpiredDiagnostic = z.infer<
  typeof KnowledgeMemoryExpiredDiagnosticSchema
>;

export const KnowledgeMemoryStaleDiagnosticSchema = z.object({
  scope: MemoryCardScopeSchema,
  scopeId: z.string().nullable(),
  category: MemoryCardCategorySchema,
  key: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ageDays: z.number().int().nonnegative(),
  hitCount: z.number().int().nonnegative(),
});
export type KnowledgeMemoryStaleDiagnostic = z.infer<
  typeof KnowledgeMemoryStaleDiagnosticSchema
>;

export const KnowledgeMemoryQuotaWarningSchema = z.object({
  scope: MemoryCardScopeSchema,
  scopeId: z.string().nullable(),
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
export type KnowledgeMemoryQuotaWarning = z.infer<typeof KnowledgeMemoryQuotaWarningSchema>;

export const KnowledgeMemoryDiagnosticsSchema = z.object({
  totalCards: z.number().int().nonnegative(),
  expiredCards: z.array(KnowledgeMemoryExpiredDiagnosticSchema),
  staleCards: z.array(KnowledgeMemoryStaleDiagnosticSchema),
  quotaWarnings: z.array(KnowledgeMemoryQuotaWarningSchema),
});
export type KnowledgeMemoryDiagnostics = z.infer<typeof KnowledgeMemoryDiagnosticsSchema>;

export const KnowledgeCombinedInvariantsWarningSchema = z.object({
  scope: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  count: z.number().int().nonnegative(),
  maxCount: z.number().int().positive(),
  message: z.string().min(1).optional(),
});
export type KnowledgeCombinedInvariantsWarning = z.infer<
  typeof KnowledgeCombinedInvariantsWarningSchema
>;

export const KnowledgeMalformedGuardDiagnosticSchema = z.object({
  scope: z.string().min(1),
  invariantId: z.string().min(1),
  rawTag: z.string().min(1),
  reason: z.string().min(1),
});
export type KnowledgeMalformedGuardDiagnostic = z.infer<
  typeof KnowledgeMalformedGuardDiagnosticSchema
>;

export const KnowledgeHealthGradeSchema = z.enum(["A", "B", "C", "D", "F"]);
export type KnowledgeHealthGrade = z.infer<typeof KnowledgeHealthGradeSchema>;

export const KnowledgeHealthKpisSchema = z.object({
  draftApprovalYield: z.number().min(0).max(1).nullable(),
  memoryActiveUtilizationRate: z.number().min(0).max(1),
  skillTriggerCoverageRate: z.number().min(0).max(1),
  consolidatorSignalRate: z.number().min(0).max(1).nullable(),
  l4TruncationBots: z.number().int().nonnegative(),
  bloatedSkills: z.number().int().nonnegative(),
  openSkillSeeds: z.number().int().nonnegative(),
  activeStateBoards: z.number().int().nonnegative(),
});
export type KnowledgeHealthKpis = z.infer<typeof KnowledgeHealthKpisSchema>;

export const KnowledgeHealthReportSchema = z.object({
  score: z.number().int().min(0).max(100),
  grade: KnowledgeHealthGradeSchema,
  kpis: KnowledgeHealthKpisSchema,
  warnings: z.array(z.string()),
});
export type KnowledgeHealthReport = z.infer<typeof KnowledgeHealthReportSchema>;

export const KnowledgeDiagnosticsResultSchema = z.object({
  invalidSkills: z.array(KnowledgeInvalidSkillDiagnosticSchema),
  shadowedSkills: z.array(KnowledgeShadowedSkillDiagnosticSchema),
  staleInvariants: z.array(KnowledgeStaleInvariantDiagnosticSchema),
  totalSkills: z.number().int().nonnegative(),
  totalInvariants: z.number().int().nonnegative(),
  healthy: z.boolean(),
  staleInvariantDays: z.number().int().positive().optional(),
  checkedAt: z.number().int().positive().optional(),
  staleDaysThreshold: z.number().int().positive().optional(),
  ok: z.boolean().optional(),
  summary: z
    .object({
      invalidSkillsCount: z.number().int().nonnegative(),
      shadowedSkillsCount: z.number().int().nonnegative(),
      staleInvariantsCount: z.number().int().nonnegative(),
    })
    .optional(),
  memoryDiagnostics: KnowledgeMemoryDiagnosticsSchema.optional(),
  combinedInvariantsWarnings: z.array(KnowledgeCombinedInvariantsWarningSchema).optional(),
  malformedInvariantGuards: z.array(KnowledgeMalformedGuardDiagnosticSchema).optional(),
  healthScore: z.number().int().min(0).max(100).optional(),
  healthGrade: KnowledgeHealthGradeSchema.optional(),
  healthKpis: KnowledgeHealthKpisSchema.optional(),
  healthWarnings: z.array(z.string()).optional(),
});
export type KnowledgeDiagnosticsResult = z.infer<typeof KnowledgeDiagnosticsResultSchema>;
export const KnowledgeDiagnosticsResponseSchema = KnowledgeDiagnosticsResultSchema;
export type KnowledgeDiagnosticsResponse = KnowledgeDiagnosticsResult;

export const KnowledgeVerifyInvariantInputSchema = z.object({
  scope: z.string().trim().min(1),
  invariantId: z.string().trim().min(1),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .optional(),
});
export type KnowledgeVerifyInvariantInput = z.infer<typeof KnowledgeVerifyInvariantInputSchema>;

export const KnowledgeVerifyInvariantResultSchema = z.object({
  ok: z.literal(true),
  scope: z.string().min(1),
  invariantId: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  path: z.string().min(1),
  commitOid: z.string().min(7),
  changed: z.boolean(),
});
export type KnowledgeVerifyInvariantResult = z.infer<typeof KnowledgeVerifyInvariantResultSchema>;

// ============================================================================
// L4 Bounded State Memory (Global / Project / Pack / Bot Git-Backed State Cards)
// ============================================================================

export const MemoryCardKeyRegex = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const MEMORY_CARD_KEY_REGEX = MemoryCardKeyRegex;

export const MEMORY_CARD_MAX_BODY_BYTES = 2048;
export const MEMORY_CARD_MAX_SUMMARY_CHARS = 160;
export const MEMORY_CARD_DEFAULT_STALE_DAYS = 60;
export const MEMORY_CARD_DEFAULT_CONFIDENCE = 0.85;
export const MEMORY_CARD_MAX_ENTITIES = 16;
export const MEMORY_CARD_MAX_EVIDENCE = 10;
export const MEMORY_CARD_MAX_SUPERSEDES = 8;
export const MEMORY_L4_INDEX_MAX_BYTES = 3072;
export const MEMORY_CARD_MAX_PATH_GLOBS = 16;
export const MEMORY_CARD_MAX_STAGE_TAGS = 8;
export const MEMORY_CARD_MAX_TRIGGER_ITEMS = 16;
export const MEMORY_CARD_MAX_ERROR_REGEX = 8;
export const MEMORY_CARD_TRIGGER_MAX_CHARS = 128;
export const MEMORY_CARD_STAGE_TAG_REGEX = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export const MemoryCardEntitySchema = z.string().trim().min(1).max(64);
export const MemoryCardEntitiesSchema = z
  .array(MemoryCardEntitySchema)
  .max(MEMORY_CARD_MAX_ENTITIES);

export const MemoryCardEvidenceEntrySchema = z.object({
  session: z.string().min(1).max(128),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "evidence.date must be YYYY-MM-DD"),
  turn: z.number().int().nonnegative().optional(),
});
export type MemoryCardEvidenceEntry = z.infer<typeof MemoryCardEvidenceEntrySchema>;

export const MemoryCardEvidenceSchema = z
  .array(MemoryCardEvidenceEntrySchema)
  .max(MEMORY_CARD_MAX_EVIDENCE);

export const MemoryCardSupersedesSchema = z
  .array(z.string().trim().min(1).max(128))
  .max(MEMORY_CARD_MAX_SUPERSEDES);

export const LIVE_STATE_BOARD_MAX_SUMMARY_CHARS = 160;
export const LIVE_STATE_BOARD_MAX_CONTENT_BYTES = 4096;
export const LIVE_STATE_BOARD_DEFAULT_TTL_DAYS = 14;

export const LiveStateBoardSchema = z.object({
  id: z.string().min(1),
  scope: MemoryCardScopeSchema,
  scopeId: z.string().default(""),
  key: z.string().regex(MemoryCardKeyRegex, "State board key must match ^[a-z0-9][a-z0-9._-]{1,63}$"),
  summary: z.string().trim().min(1).max(LIVE_STATE_BOARD_MAX_SUMMARY_CHARS),
  content: z.string(),
  ttlDays: z.number().int().min(1).max(365).default(LIVE_STATE_BOARD_DEFAULT_TTL_DAYS),
  expiresAt: z.number().int().positive(),
  sourceSession: z.string().nullable().optional(),
  updatedAt: z.number().int().positive(),
});
export type LiveStateBoard = z.infer<typeof LiveStateBoardSchema>;

export const LiveStateBoardUpsertInputSchema = z.object({
  scope: MemoryCardScopeSchema,
  scopeId: z.string().trim().max(128).optional(),
  projectId: z.string().trim().min(1).optional(),
  packId: z.string().trim().min(1).optional(),
  botId: z.string().trim().min(1).optional(),
  key: z.string().regex(MemoryCardKeyRegex, "State board key must match ^[a-z0-9][a-z0-9._-]{1,63}$"),
  summary: z.string().trim().min(1).max(LIVE_STATE_BOARD_MAX_SUMMARY_CHARS),
  content: z.string().min(1),
  ttlDays: z.number().int().min(1).max(365).optional().default(LIVE_STATE_BOARD_DEFAULT_TTL_DAYS),
  sourceSession: z.string().trim().min(1).max(128).optional(),
});
export type LiveStateBoardUpsertInput = z.infer<typeof LiveStateBoardUpsertInputSchema>;

export const LiveStateBoardListResponseSchema = z.object({
  boards: z.array(LiveStateBoardSchema),
});
export type LiveStateBoardListResponse = z.infer<typeof LiveStateBoardListResponseSchema>;

export const SkillSeedStatusSchema = z.enum(["open", "clustered", "synthesized", "dismissed"]);
export type SkillSeedStatus = z.infer<typeof SkillSeedStatusSchema>;

export const SkillSeedSchema = z.object({
  id: z.string().min(1),
  botId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  scope: z.string().min(1).default("bot"),
  domainTags: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  title: z.string().trim().min(1).max(160),
  problem: z.string().trim().min(1).max(1000),
  steps: z.array(z.string().trim().min(1).max(400)).min(1).max(20),
  verification: z.string().max(1000).default(""),
  sourceSession: z.string().min(1),
  turnIndex: z.number().int().nonnegative().nullable().optional(),
  status: SkillSeedStatusSchema.default("open"),
  clusterId: z.string().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export type SkillSeed = z.infer<typeof SkillSeedSchema>;

export const SkillSeedCreateInputSchema = z.object({
  botId: z.string().trim().min(1).nullable().optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  scope: z.string().trim().min(1).optional().default("bot"),
  domainTags: z.array(z.string().trim().min(1).max(64)).max(16).optional().default([]),
  title: z.string().trim().min(1).max(160),
  problem: z.string().trim().min(1).max(1000),
  steps: z.array(z.string().trim().min(1).max(400)).min(1).max(20),
  verification: z.string().max(1000).optional().default(""),
  sourceSession: z.string().trim().min(1).max(128),
  turnIndex: z.number().int().nonnegative().nullable().optional(),
});
export type SkillSeedCreateInput = z.infer<typeof SkillSeedCreateInputSchema>;

export const KnowledgeEmbeddingProviderSchema = z.enum(["none", "openai_compat", "ollama"]);
export type KnowledgeEmbeddingProvider = z.infer<typeof KnowledgeEmbeddingProviderSchema>;

export const DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG = {
  provider: "none" as const,
  timeoutMs: 4000,
};

export const KnowledgeEmbeddingConfigSchema = z.object({
  provider: KnowledgeEmbeddingProviderSchema.default(DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG.provider),
  baseUrl: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  apiKeyEnv: z.string().trim().min(1).optional(),
  tokenFile: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(100).max(30_000).default(DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG.timeoutMs),
  dimensions: z.number().int().min(1).max(8192).optional(),
});
export type KnowledgeEmbeddingConfig = z.infer<typeof KnowledgeEmbeddingConfigSchema>;

export const DEFAULT_KNOWLEDGE_SEARCH_CONFIG = {
  embedding: { ...DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG },
  aliasGroups: [] as string[][],
};

export const KnowledgeSearchConfigSchema = z.object({
  embedding: KnowledgeEmbeddingConfigSchema.default(() => ({
    ...DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG,
  })),
  aliasGroups: z
    .array(z.array(z.string().trim().min(1).max(48)).min(2).max(12))
    .max(64)
    .default([]),
});
export type KnowledgeSearchConfig = z.infer<typeof KnowledgeSearchConfigSchema>;

export const MemoryCardPathGlobsSchema = z
  .array(MemoryCardPathGlobSchema)
  .max(MEMORY_CARD_MAX_PATH_GLOBS);

export const MemoryCardTriggersSchema = z.object({
  keywords: z
    .array(z.string().trim().min(1).max(MEMORY_CARD_TRIGGER_MAX_CHARS))
    .max(MEMORY_CARD_MAX_TRIGGER_ITEMS)
    .optional(),
  errorRegex: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(SAFE_REGEX_MAX_CHARS)
        .refine(isSafeRegexPattern, "errorRegex must be a valid, safe regular expression"),
    )
    .max(MEMORY_CARD_MAX_ERROR_REGEX)
    .optional(),
  commands: z
    .array(z.string().trim().min(1).max(MEMORY_CARD_TRIGGER_MAX_CHARS))
    .max(MEMORY_CARD_MAX_TRIGGER_ITEMS)
    .optional(),
  negativeKeywords: z
    .array(z.string().trim().min(1).max(MEMORY_CARD_TRIGGER_MAX_CHARS))
    .max(MEMORY_CARD_MAX_TRIGGER_ITEMS)
    .optional(),
});
export type MemoryCardTriggers = z.infer<typeof MemoryCardTriggersSchema>;

export const MemoryCardStageTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((v) => v.toLowerCase())
  .pipe(
    z
      .string()
      .regex(MEMORY_CARD_STAGE_TAG_REGEX, "stageTag must match ^[a-z0-9][a-z0-9._-]{0,31}$"),
  );

export const MemoryCardStageTagsSchema = z
  .array(MemoryCardStageTagSchema)
  .max(MEMORY_CARD_MAX_STAGE_TAGS);

export const DEFAULT_MEMORY_QUOTAS = {
  global: 30,
  project: 30,
  pack: 25,
  bot: 25,
  pitfallPerScope: 20,
} as const;

export const MemoryQuotasConfigSchema = z.object({
  global: z.number().int().min(1).max(200).default(DEFAULT_MEMORY_QUOTAS.global),
  project: z.number().int().min(1).max(200).default(DEFAULT_MEMORY_QUOTAS.project),
  pack: z.number().int().min(1).max(200).default(DEFAULT_MEMORY_QUOTAS.pack),
  bot: z.number().int().min(1).max(200).default(DEFAULT_MEMORY_QUOTAS.bot),
  pitfallPerScope: z.number().int().min(1).max(200).default(DEFAULT_MEMORY_QUOTAS.pitfallPerScope),
});
export type MemoryQuotasConfig = z.infer<typeof MemoryQuotasConfigSchema>;

export const DEFAULT_MEMORY_CONSOLIDATOR_CONFIG = {
  enabled: false,
  timeoutMs: 30_000,
  maxOpsPerRun: 8,
  dailyGcCron: "0 4 * * *",
  minSignalScore: 3,
  sessionCooldownMs: 60_000,
} as const;

export const MemoryConsolidatorConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULT_MEMORY_CONSOLIDATOR_CONFIG.enabled),
  nodeId: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).default(DEFAULT_MEMORY_CONSOLIDATOR_CONFIG.timeoutMs),
  maxOpsPerRun: z.number().int().min(1).max(50).default(DEFAULT_MEMORY_CONSOLIDATOR_CONFIG.maxOpsPerRun),
  dailyGcCron: z.string().trim().min(1).default(DEFAULT_MEMORY_CONSOLIDATOR_CONFIG.dailyGcCron),
  minSignalScore: z.number().int().min(1).max(20).default(DEFAULT_MEMORY_CONSOLIDATOR_CONFIG.minSignalScore),
  sessionCooldownMs: z.number().int().min(0).max(3_600_000).default(DEFAULT_MEMORY_CONSOLIDATOR_CONFIG.sessionCooldownMs),
});
export type MemoryConsolidatorConfig = z.infer<typeof MemoryConsolidatorConfigSchema>;

export const MemoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  quotas: MemoryQuotasConfigSchema.default(() => ({ ...DEFAULT_MEMORY_QUOTAS })),
  consolidator: MemoryConsolidatorConfigSchema.default(() => ({
    ...DEFAULT_MEMORY_CONSOLIDATOR_CONFIG,
  })),
});
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

export const MemoryCardRecordSchema = z.object({
  scope: MemoryCardScopeSchema,
  scopeId: z.string().nullable(),
  scopeLabel: z.string().min(1),
  category: MemoryCardCategorySchema,
  key: z.string().regex(MemoryCardKeyRegex, "Memory card key must match ^[a-z0-9][a-z0-9._-]{1,63}$"),
  relativePath: z.string().min(1),
  summary: z.string().max(MEMORY_CARD_MAX_SUMMARY_CHARS),
  updatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "updatedAt must be YYYY-MM-DD"),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "verifiedAt must be YYYY-MM-DD"),
  ttlDays: z.number().int().positive().nullable(),
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expiresAt must be YYYY-MM-DD").nullable(),
  isExpired: z.boolean(),
  isStale: z.boolean(),
  sourceSession: z.string().nullable(),
  byteSize: z.number().int().nonnegative(),
  hitCount: z.number().int().nonnegative(),
  lastHitAt: z.number().int().nonnegative().nullable(),
  pinned: z.boolean().optional(),
  triggers: MemoryCardTriggersSchema.optional(),
  pathGlobs: MemoryCardPathGlobsSchema.optional(),
  stageTags: MemoryCardStageTagsSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  entities: MemoryCardEntitiesSchema.optional(),
  evidence: MemoryCardEvidenceSchema.optional(),
  supersedes: MemoryCardSupersedesSchema.optional(),
});
export type MemoryCardRecord = z.infer<typeof MemoryCardRecordSchema>;

export const MemoryCardDetailSchema = MemoryCardRecordSchema.extend({
  content: z.string(),
});
export type MemoryCardDetail = z.infer<typeof MemoryCardDetailSchema>;

export const MemoryCardUpsertInputSchema = z.object({
  scope: MemoryCardScopeSchema,
  projectId: z.string().trim().min(1).optional(),
  packId: z.string().trim().min(1).optional(),
  botId: z.string().trim().min(1).optional(),
  category: MemoryCardCategorySchema,
  key: z.string().regex(MemoryCardKeyRegex, "Memory card key must match ^[a-z0-9][a-z0-9._-]{1,63}$"),
  summary: z.string().trim().min(1).max(MEMORY_CARD_MAX_SUMMARY_CHARS),
  content: z.string().min(1),
  ttlDays: z.number().int().positive().max(3650).nullable().optional(),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "verifiedAt must be YYYY-MM-DD").optional(),
  sourceSession: z.string().trim().min(1).max(128).optional(),
  commitMessage: z.string().trim().max(200).optional(),
  pinned: z.boolean().optional(),
  triggers: MemoryCardTriggersSchema.optional(),
  pathGlobs: MemoryCardPathGlobsSchema.optional(),
  stageTags: MemoryCardStageTagsSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  entities: MemoryCardEntitiesSchema.optional(),
  evidence: MemoryCardEvidenceSchema.optional(),
  supersedes: MemoryCardSupersedesSchema.optional(),
});
export type MemoryCardUpsertInput = z.infer<typeof MemoryCardUpsertInputSchema>;

export const MemoryCardPromoteInputSchema = z.object({
  scope: MemoryCardScopeSchema,
  projectId: z.string().trim().min(1).optional(),
  packId: z.string().trim().min(1).optional(),
  botId: z.string().trim().min(1).optional(),
  category: MemoryCardCategorySchema,
  key: z.string().regex(MemoryCardKeyRegex, "Memory card key must match ^[a-z0-9][a-z0-9._-]{1,63}$"),
  targetKind: z.enum(["skill", "invariant"]),
  title: z.string().trim().min(1).max(120).optional(),
});
export type MemoryCardPromoteInput = z.infer<typeof MemoryCardPromoteInputSchema>;

export const MemoryScopeQuotaUsageSchema = z.object({
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  pitfallUsed: z.number().int().nonnegative(),
  pitfallLimit: z.number().int().positive(),
});
export type MemoryScopeQuotaUsage = z.infer<typeof MemoryScopeQuotaUsageSchema>;

export const MemoryLabeledQuotaUsageSchema = MemoryScopeQuotaUsageSchema.extend({
  label: z.string().min(1),
});
export type MemoryLabeledQuotaUsage = z.infer<typeof MemoryLabeledQuotaUsageSchema>;

export const MemoryQuotasSnapshotSchema = z.object({
  global: MemoryScopeQuotaUsageSchema,
  projects: z.record(z.string(), MemoryLabeledQuotaUsageSchema),
  packs: z.record(z.string(), MemoryLabeledQuotaUsageSchema).default({}),
  bots: z.record(z.string(), MemoryLabeledQuotaUsageSchema),
});
export type MemoryQuotasSnapshot = z.infer<typeof MemoryQuotasSnapshotSchema>;

export const MemoryListResponseSchema = z.object({
  cards: z.array(MemoryCardRecordSchema),
  quotas: MemoryQuotasSnapshotSchema,
});
export type MemoryListResponse = z.infer<typeof MemoryListResponseSchema>;

export const MemoryConsolidationOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("upsert"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    summary: z.string().trim().min(1).max(MEMORY_CARD_MAX_SUMMARY_CHARS),
    content: z.string().min(1),
    ttlDays: z.number().int().positive().max(3650).nullable().optional(),
    pinned: z.boolean().optional(),
    triggers: MemoryCardTriggersSchema.optional(),
    pathGlobs: MemoryCardPathGlobsSchema.optional(),
    stageTags: MemoryCardStageTagsSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    entities: MemoryCardEntitiesSchema.optional(),
    evidence: MemoryCardEvidenceSchema.optional(),
    supersedes: MemoryCardSupersedesSchema.optional(),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("corroborate"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("upsert_state_board"),
    scope: MemoryCardScopeSchema,
    scopeId: z.string().trim().max(128).optional(),
    packId: z.string().trim().min(1).optional(),
    key: z.string().regex(MemoryCardKeyRegex),
    summary: z.string().trim().min(1).max(LIVE_STATE_BOARD_MAX_SUMMARY_CHARS),
    content: z.string().min(1),
    ttlDays: z.number().int().min(1).max(365).optional(),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("emit_skill_seed"),
    scope: z.string().trim().min(1).optional().default("bot"),
    title: z.string().trim().min(1).max(160),
    problem: z.string().trim().min(1).max(1000),
    steps: z.array(z.string().trim().min(1).max(400)).min(1).max(20),
    verification: z.string().max(1000).optional().default(""),
    domainTags: z.array(z.string().trim().min(1).max(64)).max(16).optional().default([]),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("delete"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    reason: z.string().trim().min(1).max(240),
  }),
  z.object({
    op: z.literal("promote"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    targetKind: z.enum(["skill", "invariant"]),
    title: z.string().trim().min(1).max(120).optional(),
    reason: z.string().trim().max(240).optional(),
  }),
]);
export type MemoryConsolidationOp = z.infer<typeof MemoryConsolidationOpSchema>;

export const MemoryConsolidationPlanSchema = z.object({
  ops: z.array(MemoryConsolidationOpSchema).default([]),
  summary: z.string().trim().max(400).optional(),
});
export type MemoryConsolidationPlan = z.infer<typeof MemoryConsolidationPlanSchema>;

export const MemoryConsolidationRunStatusSchema = z.enum([
  "succeeded",
  "failed",
  "skipped",
  "noop",
]);
export type MemoryConsolidationRunStatus = z.infer<typeof MemoryConsolidationRunStatusSchema>;

export const MemoryConsolidationRunSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().nullable(),
  botId: z.string().nullable(),
  projectId: z.string().nullable(),
  triggerReason: z.string().min(1),
  status: MemoryConsolidationRunStatusSchema,
  ops: z.array(MemoryConsolidationOpSchema).default([]),
  opCount: z.number().int().nonnegative(),
  commitOid: z.string().nullable(),
  errorMessage: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  createdAt: z.number().int().positive(),
});
export type MemoryConsolidationRun = z.infer<typeof MemoryConsolidationRunSchema>;

// ============================================================================
// Knowledge & Memory OS v2 — Phase 3: Sleep Reflection & Utility Attribution
// ============================================================================

export const DEFAULT_KNOWLEDGE_REFLECTION_CONFIG = {
  enabled: false,
  cron: "30 3 * * *",
  lookbackDays: 7,
  minClusterSessions: 2,
  maxDraftsPerRun: 3,
  autoApplySafeSkillPatches: false,
  timeoutMs: 90_000,
} as const;

export const KnowledgeReflectionConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.enabled),
  cron: z.string().trim().min(1).default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.cron),
  lookbackDays: z
    .number()
    .int()
    .min(1)
    .max(30)
    .default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.lookbackDays),
  minClusterSessions: z
    .number()
    .int()
    .min(2)
    .max(20)
    .default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.minClusterSessions),
  maxDraftsPerRun: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.maxDraftsPerRun),
  autoApplySafeSkillPatches: z
    .boolean()
    .default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.autoApplySafeSkillPatches),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  nodeId: z.string().trim().min(1).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(5000)
    .max(300_000)
    .default(DEFAULT_KNOWLEDGE_REFLECTION_CONFIG.timeoutMs),
});
export type KnowledgeReflectionConfig = z.infer<typeof KnowledgeReflectionConfigSchema>;

export const KnowledgeReflectionRunStatusSchema = z.enum([
  "succeeded",
  "noop",
  "failed",
  "skipped",
]);
export type KnowledgeReflectionRunStatus = z.infer<typeof KnowledgeReflectionRunStatusSchema>;

export const KnowledgeReflectionRunSchema = z.object({
  id: z.string().min(1),
  triggerReason: z.string().min(1),
  windowStart: z.number().int().nonnegative(),
  windowEnd: z.number().int().nonnegative(),
  status: KnowledgeReflectionRunStatusSchema,
  clustersFound: z.number().int().nonnegative().default(0),
  draftsProposed: z.number().int().nonnegative().default(0),
  draftsRejectedByGate: z.number().int().nonnegative().default(0),
  patchesAutoApplied: z.number().int().nonnegative().default(0),
  memoryPruned: z.number().int().nonnegative().default(0),
  summary: z.record(z.string(), z.unknown()).default({}),
  errorMessage: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().default(0),
  createdAt: z.number().int().positive(),
});
export type KnowledgeReflectionRun = z.infer<typeof KnowledgeReflectionRunSchema>;

export const KnowledgeAttributionItemKindSchema = z.enum(["memory", "skill", "pitfall_hint"]);
export type KnowledgeAttributionItemKind = z.infer<typeof KnowledgeAttributionItemKindSchema>;

export const KnowledgeAttributionInjectionModeSchema = z.enum([
  "jit_recall",
  "mcp_read",
  "skill_route",
  "skill_load",
  "pitfall_hint",
]);
export type KnowledgeAttributionInjectionMode = z.infer<
  typeof KnowledgeAttributionInjectionModeSchema
>;

export const KnowledgeAttributionEventSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  botId: z.string().nullable().optional(),
  itemKind: KnowledgeAttributionItemKindSchema,
  itemKey: z.string().min(1),
  injectionMode: KnowledgeAttributionInjectionModeSchema,
  helped: z.boolean().default(false),
  errorPrevented: z.boolean().default(false),
  userCorrected: z.boolean().default(false),
  createdAt: z.number().int().positive(),
});
export type KnowledgeAttributionEvent = z.infer<typeof KnowledgeAttributionEventSchema>;

export const KnowledgeItemUtilitySchema = z.object({
  itemKind: KnowledgeAttributionItemKindSchema,
  itemKey: z.string().min(1),
  totalInjections: z.number().int().nonnegative(),
  helped: z.number().int().nonnegative(),
  errorPrevented: z.number().int().nonnegative(),
  userCorrected: z.number().int().nonnegative(),
  utilityScore: z.number().nonnegative(),
  lastUsedAt: z.number().int().nonnegative().nullable(),
});
export type KnowledgeItemUtility = z.infer<typeof KnowledgeItemUtilitySchema>;


