import { z } from "zod";

/**
 * Pure Zod v4 Layer 0 protocol schemas for Mobile CUA (Android, iOS & HarmonyOS).
 * Zero `node:*` imports — safe for browser, Node, and cross-language contract validation.
 */

export const MOBILE_CUA_PASSWORD_REDACTED = "[REDACTED_PASSWORD]" as const;

/**
 * Normalizes a mobile device identifier (ADB serial, iOS UDID, HarmonyOS HDC connect key, or hot-driver device key)
 * for consistent allowlist/denylist and dual-profile physical isolation checks.
 */
export function normalizeMobileCuaDeviceId(deviceId: string): string {
  return deviceId.trim().toLowerCase();
}

/**
 * Normalizes a mobile application identifier (Android package name, iOS bundle ID, or HarmonyOS bundle name).
 */
export function normalizeMobileCuaAppId(appId: string): string {
  return appId.trim().toLowerCase();
}

/**
 * Pure zero-dependency loopback host predicate (`127.0.0.0/8`, `localhost`, `::1`, `[::1]`).
 * Fails closed for empty, unspecified (`0.0.0.0`, `::`), or non-loopback hosts.
 */
export function isLoopbackMobileHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    return a === 127 && b <= 255 && c <= 255 && d <= 255;
  }
  const mappedV4 = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (mappedV4) {
    const a = Number(mappedV4[1]);
    const b = Number(mappedV4[2]);
    const c = Number(mappedV4[3]);
    const d = Number(mappedV4[4]);
    return a === 127 && b <= 255 && c <= 255 && d <= 255;
  }
  return false;
}

export const MobileCuaPlatformSchema = z.enum(["android", "ios", "harmony"]);
export type MobileCuaPlatform = z.infer<typeof MobileCuaPlatformSchema>;

export const MobileCuaDeviceKindSchema = z.enum(["emulator", "simulator", "real"]);
export type MobileCuaDeviceKind = z.infer<typeof MobileCuaDeviceKindSchema>;

export const MobileCuaDeviceTransportSchema = z.enum([
  "usb",
  "tcp",
  "wireless",
  "simulator",
  "emulator",
  "hot_http",
  "unknown",
]);
export type MobileCuaDeviceTransport = z.infer<typeof MobileCuaDeviceTransportSchema>;

export const MobileCuaDeviceStateSchema = z.enum([
  "online",
  "booted",
  "offline",
  "unauthorized",
  "unknown",
]);
export type MobileCuaDeviceState = z.infer<typeof MobileCuaDeviceStateSchema>;

export const MobileCuaDriverKindSchema = z.enum([
  "adb_wire",
  "android_scrcpy",
  "android_hot_http",
  "ios_wda_http",
  "ios_idb",
  "ios_simctl",
  "ios_devicectl",
  "harmony_hdc",
  "mock",
  "none",
]);
export type MobileCuaDriverKind = z.infer<typeof MobileCuaDriverKindSchema>;

export const MobileCuaErrorCodeSchema = z.enum([
  "MOBILE_CUA_DISABLED",
  "DEVICE_NOT_FOUND",
  "DEVICE_OFFLINE",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_DENYLISTED",
  "DEVICE_NOT_ALLOWLISTED",
  "REAL_DEVICE_NOT_ALLOWED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "PASSWORD_FIELD_BLOCKED",
  "STALE_ELEMENT_REF",
  "INSECURE_TRANSPORT_BLOCKED",
  "INSECURE_DRIVER_URL_BLOCKED",
  "DRIVER_UNAVAILABLE",
  "UNSUPPORTED_ACTION",
  "SCRIPT_TIMEOUT",
  "SCRIPT_MAX_OPS_EXCEEDED",
  "DEVICE_PROTECTED",
  "POLICY_ESCALATION_REQUIRED",
]);
export type MobileCuaErrorCode = z.infer<typeof MobileCuaErrorCodeSchema>;

/**
 * Deterministic JSON-RPC 2.0 application-defined server error codes for Mobile CUA
 * (`-32100..-32119`, strictly disjoint from Desktop CUA `-32000..-32019`).
 */
export const MOBILE_CUA_JSONRPC_ERROR_CODES: Record<MobileCuaErrorCode, number> = {
  MOBILE_CUA_DISABLED: -32100,
  DEVICE_NOT_FOUND: -32101,
  DEVICE_OFFLINE: -32102,
  DEVICE_UNAUTHORIZED: -32103,
  DEVICE_DENYLISTED: -32104,
  DEVICE_NOT_ALLOWLISTED: -32105,
  REAL_DEVICE_NOT_ALLOWED: -32106,
  APP_DENYLISTED: -32107,
  APP_NOT_ALLOWLISTED: -32108,
  PASSWORD_FIELD_BLOCKED: -32109,
  STALE_ELEMENT_REF: -32110,
  INSECURE_TRANSPORT_BLOCKED: -32111,
  INSECURE_DRIVER_URL_BLOCKED: -32112,
  DRIVER_UNAVAILABLE: -32113,
  UNSUPPORTED_ACTION: -32114,
  SCRIPT_TIMEOUT: -32115,
  SCRIPT_MAX_OPS_EXCEEDED: -32116,
  DEVICE_PROTECTED: -32117,
  POLICY_ESCALATION_REQUIRED: -32118,
};

/**
 * Parses a dotted IPv4 address into an unsigned 32-bit integer (or `null` when invalid).
 */
export function parseMobileIpv4ToUint32(rawIp: string): number | null {
  const ip = rawIp.trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return (((a << 24) >>> 0) + ((b << 16) >>> 0) + ((c << 8) >>> 0) + d) >>> 0;
}

export interface ParsedMobileIpv4Cidr {
  cidr: string;
  prefix: number;
  start: number;
  end: number;
}

/**
 * Parses an IPv4 CIDR block (`a.b.c.d/prefix`), strictly rejecting prefixes `< 8` (i.e. `/0`–`/7`)
 * or `> 32` to prevent overly broad device policy rules.
 */
export function parseMobileIpv4Cidr(rawCidr: string): ParsedMobileIpv4Cidr | null {
  const trimmed = rawCidr.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx !== trimmed.lastIndexOf("/")) return null;
  const ipPart = trimmed.slice(0, slashIdx);
  const prefixStr = trimmed.slice(slashIdx + 1);
  if (!/^\d{1,2}$/.test(prefixStr)) return null;
  const prefix = Number.parseInt(prefixStr, 10);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 32) return null;
  const ipVal = parseMobileIpv4ToUint32(ipPart);
  if (ipVal === null) return null;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1) >>> 0);
  const start = (ipVal & mask) >>> 0;
  const hostSpan = prefix === 32 ? 0 : ((1 << (32 - prefix)) - 1) >>> 0;
  const end = (start + hostSpan) >>> 0;
  return { cidr: trimmed, prefix, start, end };
}

/**
 * Extracts optional IPv4 address and TCP port from a mobile deviceId (e.g. `10.0.1.5:39123` or `10.0.1.5`).
 */
export function parseMobileDeviceHostPort(
  deviceId: string,
): { host: string; ipv4: number | null; port: number | null } | null {
  const trimmed = deviceId.trim();
  if (!trimmed) return null;
  const v4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(trimmed);
  if (v4Port) {
    const ipv4 = parseMobileIpv4ToUint32(v4Port[1]!);
    const port = Number.parseInt(v4Port[2]!, 10);
    if (ipv4 === null || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: v4Port[1]!, ipv4, port };
  }
  const bareV4 = /^(\d{1,3}(?:\.\d{1,3}){3})$/.exec(trimmed);
  if (bareV4) {
    const ipv4 = parseMobileIpv4ToUint32(bareV4[1]!);
    if (ipv4 === null) return null;
    return { host: bareV4[1]!, ipv4, port: null };
  }
  const v6Port = /^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/.exec(trimmed);
  if (v6Port) {
    const port = Number.parseInt(v6Port[2]!, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: v6Port[1]!, ipv4: null, port };
  }
  const hostPort = /^([a-zA-Z0-9._-]+):(\d{1,5})$/.exec(trimmed);
  if (hostPort) {
    const port = Number.parseInt(hostPort[2]!, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: hostPort[1]!, ipv4: null, port };
  }
  return null;
}

/**
 * Validates that a `deviceIdPattern` glob is non-empty and not a bare wildcard (`*`, `**`, `*:*`, etc.).
 */
export function isSafeMobileDeviceIdPattern(rawPattern: string): boolean {
  const trimmed = rawPattern.trim();
  if (!trimmed) return false;
  const literalOnly = trimmed.replace(/[*?:]/g, "").trim();
  return literalOnly.length > 0;
}

/**
 * Case-insensitive glob matcher (`*` and `?`) for normalized Mobile CUA device IDs.
 */
export function matchesMobileDeviceIdPattern(deviceId: string, pattern: string): boolean {
  const normId = normalizeMobileCuaDeviceId(deviceId);
  const normPattern = normalizeMobileCuaDeviceId(pattern);
  if (!normId || !normPattern) return false;
  const escaped = normPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(normId);
}

/**
 * Infers the effective transport for a device when `device.transport` was not explicitly populated.
 */
export function inferMobileDeviceTransport(device: {
  deviceId: string;
  kind?: MobileCuaDeviceKind;
  driver?: MobileCuaDriverKind;
  transport?: MobileCuaDeviceTransport;
}): MobileCuaDeviceTransport {
  if (device.transport) return device.transport;
  if (device.driver === "android_hot_http" || device.driver === "ios_wda_http") {
    return "hot_http";
  }
  if (device.kind === "simulator") return "simulator";
  if (device.kind === "emulator") return "emulator";
  const lower = device.deviceId.trim().toLowerCase();
  if (lower.includes("_adb-tls-connect._tcp") || lower.includes(".local:")) {
    return "wireless";
  }
  if (parseMobileDeviceHostPort(device.deviceId) !== null) {
    return "tcp";
  }
  return lower.length > 0 ? "usb" : "unknown";
}

export const MobileCuaProtectedDeviceActionSchema = z.enum(["deny", "require_l2"]);
export type MobileCuaProtectedDeviceAction = z.infer<typeof MobileCuaProtectedDeviceActionSchema>;

export const MobileCuaProtectedDeviceRuleSchema = z.object({
  deviceId: z
    .string()
    .trim()
    .min(1)
    .refine((id) => !id.includes("*"), {
      message: "protectedDevices.deviceId must be an exact device identifier without wildcards",
    }),
  label: z.string().trim().min(1).optional(),
  action: MobileCuaProtectedDeviceActionSchema.default("require_l2"),
  allowReadL1: z.literal(false).default(false),
});
export type MobileCuaProtectedDeviceRule = z.infer<typeof MobileCuaProtectedDeviceRuleSchema>;
export type MobileCuaProtectedDeviceRuleInput = z.input<typeof MobileCuaProtectedDeviceRuleSchema>;

export const MobileCuaRuleDecisionSchema = z.enum([
  "allow_l1",
  "require_l2_soft",
  "require_l2_hard",
  "deny",
]);
export type MobileCuaRuleDecision = z.infer<typeof MobileCuaRuleDecisionSchema>;

export const MobileCuaPortRangeSchema = z
  .union([
    z.object({
      min: z.number().int().min(1).max(65535),
      max: z.number().int().min(1).max(65535),
    }),
    z
      .tuple([
        z.number().int().min(1).max(65535),
        z.number().int().min(1).max(65535),
      ])
      .transform(([min, max]) => ({ min, max })),
  ])
  .refine((r) => r.min <= r.max, {
    message: "portRange min must be <= max",
  });
export type MobileCuaPortRange = z.infer<typeof MobileCuaPortRangeSchema>;
export type MobileCuaPortRangeInput = z.input<typeof MobileCuaPortRangeSchema>;

export const MobileCuaDeviceRuleMatchSchema = z
  .object({
    platform: MobileCuaPlatformSchema.optional(),
    kind: MobileCuaDeviceKindSchema.optional(),
    transport: MobileCuaDeviceTransportSchema.optional(),
    deviceIdPattern: z
      .string()
      .trim()
      .min(1)
      .refine((pat) => isSafeMobileDeviceIdPattern(pat), {
        message: 'deviceIdPattern must not be a bare wildcard (e.g. "*")',
      })
      .optional(),
    cidr: z
      .string()
      .trim()
      .min(1)
      .refine((c) => parseMobileIpv4Cidr(c) !== null, {
        message: "cidr must be a valid IPv4 CIDR with prefix /8../32 (/0../7 are rejected)",
      })
      .optional(),
    portRange: MobileCuaPortRangeSchema.optional(),
  })
  .superRefine((m, ctx) => {
    if (
      m.platform === undefined &&
      m.kind === undefined &&
      m.transport === undefined &&
      m.deviceIdPattern === undefined &&
      m.cidr === undefined &&
      m.portRange === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "deviceRules.match must specify at least one predicate",
      });
    }
  });
export type MobileCuaDeviceRuleMatch = z.infer<typeof MobileCuaDeviceRuleMatchSchema>;
export type MobileCuaDeviceRuleMatchInput = z.input<typeof MobileCuaDeviceRuleMatchSchema>;

export const MobileCuaDeviceRuleSchema = z.object({
  deviceId: z.string().trim().min(1),
  platform: MobileCuaPlatformSchema.optional(),
  kind: MobileCuaDeviceKindSchema.optional(),
  label: z.string().optional(),
  allowWrite: z.boolean().default(false),
});
export type MobileCuaDeviceRule = z.infer<typeof MobileCuaDeviceRuleSchema>;

export const MobileCuaAppRuleSchema = z.object({
  appId: z.string().trim().min(1),
  allowWrite: z.boolean().default(false),
  label: z.string().optional(),
});
export type MobileCuaAppRule = z.infer<typeof MobileCuaAppRuleSchema>;

export const MobileCuaDynamicDeviceRuleSchema = z.object({
  id: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).optional(),
  match: MobileCuaDeviceRuleMatchSchema,
  readDecision: MobileCuaRuleDecisionSchema.default("require_l2_soft"),
  writeDecision: MobileCuaRuleDecisionSchema.default("require_l2_hard"),
  sessionGrantTtlMs: z.number().int().min(60_000).max(86_400_000).default(7_200_000),
  allowlistApps: z.array(MobileCuaAppRuleSchema).optional(),
});
export type MobileCuaDynamicDeviceRule = z.infer<typeof MobileCuaDynamicDeviceRuleSchema>;
export type MobileCuaDynamicDeviceRuleInput = z.input<typeof MobileCuaDynamicDeviceRuleSchema>;

/**
 * Evaluates whether a discovered mobile device matches a declarative `MobileCuaDeviceRuleMatch`.
 */
export function matchesMobileCuaDeviceRule(
  device: {
    deviceId: string;
    platform: MobileCuaPlatform;
    kind: MobileCuaDeviceKind;
    driver?: MobileCuaDriverKind;
    transport?: MobileCuaDeviceTransport;
  },
  match: MobileCuaDeviceRuleMatch,
): boolean {
  if (match.platform !== undefined && device.platform !== match.platform) {
    return false;
  }
  if (match.kind !== undefined && device.kind !== match.kind) {
    return false;
  }
  if (match.transport !== undefined) {
    const effectiveTransport = inferMobileDeviceTransport(device);
    if (effectiveTransport !== match.transport) {
      return false;
    }
  }
  if (
    match.deviceIdPattern !== undefined &&
    !matchesMobileDeviceIdPattern(device.deviceId, match.deviceIdPattern)
  ) {
    return false;
  }
  if (match.cidr !== undefined) {
    const parsedCidr = parseMobileIpv4Cidr(match.cidr);
    const parsedHost = parseMobileDeviceHostPort(device.deviceId);
    if (!parsedCidr || !parsedHost || parsedHost.ipv4 === null) {
      return false;
    }
    if (parsedHost.ipv4 < parsedCidr.start || parsedHost.ipv4 > parsedCidr.end) {
      return false;
    }
  }
  if (match.portRange !== undefined) {
    const parsedHost = parseMobileDeviceHostPort(device.deviceId);
    if (!parsedHost || parsedHost.port === null) {
      return false;
    }
    if (parsedHost.port < match.portRange.min || parsedHost.port > match.portRange.max) {
      return false;
    }
  }
  return true;
}

export interface MobileCuaClaimDomain {
  source: string;
  platform?: MobileCuaPlatform;
  kind?: MobileCuaDeviceKind;
  transport?: MobileCuaDeviceTransport;
  exactId?: string;
  deviceIdPattern?: string;
  cidr?: ParsedMobileIpv4Cidr;
  portRange?: { min: number; max: number };
}

function allowedTransportsForKind(kind: MobileCuaDeviceKind): ReadonlySet<MobileCuaDeviceTransport> {
  switch (kind) {
    case "simulator":
      return new Set(["simulator", "hot_http", "unknown"]);
    case "emulator":
      return new Set(["emulator", "tcp", "hot_http", "unknown"]);
    case "real":
      return new Set(["usb", "tcp", "wireless", "hot_http", "unknown"]);
  }
}

function effectiveAllowedTransports(claim: MobileCuaClaimDomain): Set<MobileCuaDeviceTransport> {
  const all: MobileCuaDeviceTransport[] = [
    "usb",
    "tcp",
    "wireless",
    "simulator",
    "emulator",
    "hot_http",
    "unknown",
  ];
  let allowed = new Set<MobileCuaDeviceTransport>(all);
  if (claim.kind) {
    const byKind = allowedTransportsForKind(claim.kind);
    allowed = new Set([...allowed].filter((t) => byKind.has(t)));
  }
  if (claim.transport) {
    allowed = allowed.has(claim.transport) ? new Set([claim.transport]) : new Set();
  }
  if (claim.cidr) {
    // IPv4 CIDR device IDs are network-attached (tcp, wireless, or emulator on loopback/tcp)
    const cidrTransports = new Set<MobileCuaDeviceTransport>(["tcp", "wireless", "emulator"]);
    allowed = new Set([...allowed].filter((t) => cidrTransports.has(t)));
  }
  return allowed;
}

function extractLiteralPrefix(pattern: string): string {
  const norm = normalizeMobileCuaDeviceId(pattern);
  const idx = norm.search(/[*?]/);
  return idx < 0 ? norm : norm.slice(0, idx);
}

function extractLiteralSuffix(pattern: string): string {
  const norm = normalizeMobileCuaDeviceId(pattern);
  const lastStar = norm.lastIndexOf("*");
  const lastQ = norm.lastIndexOf("?");
  const lastWild = Math.max(lastStar, lastQ);
  return lastWild < 0 ? norm : norm.slice(lastWild + 1);
}

function ipv4PatternCanMatchCidr(pattern: string, cidr: ParsedMobileIpv4Cidr): boolean {
  const norm = normalizeMobileCuaDeviceId(pattern);
  const prefix = extractLiteralPrefix(norm);
  // Any IPv4 device ID starts with digits and dots (optional `:port`).
  if (prefix.length > 0 && !/^[0-9.:]+$/.test(prefix)) {
    return false;
  }
  // If pattern has no wildcards, check exact IPv4 match against CIDR directly.
  if (!/[*?]/.test(norm)) {
    const parsed = parseMobileDeviceHostPort(norm);
    if (!parsed || parsed.ipv4 === null) return false;
    return parsed.ipv4 >= cidr.start && parsed.ipv4 <= cidr.end;
  }
  // Check first octet compatibility when literal prefix contains first octet + dot
  const firstDot = prefix.indexOf(".");
  if (firstDot > 0) {
    const firstOctet = Number.parseInt(prefix.slice(0, firstDot), 10);
    if (!Number.isInteger(firstOctet) || firstOctet < 0 || firstOctet > 255) return false;
    const minFirst = (cidr.start >>> 24) & 0xff;
    const maxFirst = (cidr.end >>> 24) & 0xff;
    if (firstOctet < minFirst || firstOctet > maxFirst) return false;
  }
  return true;
}

function exactIdMatchesClaim(exactId: string, claim: MobileCuaClaimDomain): boolean {
  const normId = normalizeMobileCuaDeviceId(exactId);
  if (claim.exactId !== undefined) {
    return normId === normalizeMobileCuaDeviceId(claim.exactId);
  }
  if (
    claim.deviceIdPattern !== undefined &&
    !matchesMobileDeviceIdPattern(normId, claim.deviceIdPattern)
  ) {
    return false;
  }
  if (claim.cidr !== undefined) {
    const parsed = parseMobileDeviceHostPort(normId);
    if (!parsed || parsed.ipv4 === null) return false;
    if (parsed.ipv4 < claim.cidr.start || parsed.ipv4 > claim.cidr.end) return false;
  }
  if (claim.portRange !== undefined) {
    const parsed = parseMobileDeviceHostPort(normId);
    if (!parsed || parsed.port === null) return false;
    if (parsed.port < claim.portRange.min || parsed.port > claim.portRange.max) return false;
  }
  return true;
}

/**
 * Fail-closed symbolic claim-domain intersection predicate across
 * `platform × kind × transport × exactId × CIDR × portRange × prefix`.
 * Returns `false` ONLY when the two claim domains are provably disjoint; returns `true` otherwise.
 */
export function mobileCuaClaimsCanOverlap(
  a: MobileCuaClaimDomain,
  b: MobileCuaClaimDomain,
): boolean {
  // 1. Platform axis
  if (a.platform !== undefined && b.platform !== undefined && a.platform !== b.platform) {
    return false;
  }
  // 2. Kind axis
  if (a.kind !== undefined && b.kind !== undefined && a.kind !== b.kind) {
    return false;
  }
  // 3. Transport × Kind cross-axis compatibility
  const transportsA = effectiveAllowedTransports(a);
  const transportsB = effectiveAllowedTransports(b);
  let sharedTransport = false;
  for (const t of transportsA) {
    if (transportsB.has(t)) {
      sharedTransport = true;
      break;
    }
  }
  if (!sharedTransport) {
    return false;
  }

  // 4. Exact ID checks
  if (a.exactId !== undefined && b.exactId !== undefined) {
    return normalizeMobileCuaDeviceId(a.exactId) === normalizeMobileCuaDeviceId(b.exactId);
  }
  if (a.exactId !== undefined && !exactIdMatchesClaim(a.exactId, b)) {
    return false;
  }
  if (b.exactId !== undefined && !exactIdMatchesClaim(b.exactId, a)) {
    return false;
  }

  // 5. IPv4 CIDR interval overlap
  if (a.cidr && b.cidr) {
    if (a.cidr.end < b.cidr.start || b.cidr.end < a.cidr.start) {
      return false;
    }
  }

  // 6. Port range overlap
  if (a.portRange && b.portRange) {
    if (a.portRange.max < b.portRange.min || b.portRange.max < a.portRange.min) {
      return false;
    }
  }

  // 7. Pattern vs CIDR compatibility
  if (a.deviceIdPattern && b.cidr && !ipv4PatternCanMatchCidr(a.deviceIdPattern, b.cidr)) {
    return false;
  }
  if (b.deviceIdPattern && a.cidr && !ipv4PatternCanMatchCidr(b.deviceIdPattern, a.cidr)) {
    return false;
  }

  // 8. Pattern vs Pattern prefix/suffix disjointness
  if (a.deviceIdPattern && b.deviceIdPattern) {
    const normA = normalizeMobileCuaDeviceId(a.deviceIdPattern);
    const normB = normalizeMobileCuaDeviceId(b.deviceIdPattern);
    const hasWildA = /[*?]/.test(normA);
    const hasWildB = /[*?]/.test(normB);
    if (!hasWildA && !hasWildB) {
      return normA === normB;
    }
    const prefA = extractLiteralPrefix(normA);
    const prefB = extractLiteralPrefix(normB);
    if (prefA && prefB && !prefA.startsWith(prefB) && !prefB.startsWith(prefA)) {
      return false;
    }
    const sufA = extractLiteralSuffix(normA);
    const sufB = extractLiteralSuffix(normB);
    if (sufA && sufB && !sufA.endsWith(sufB) && !sufB.endsWith(sufA)) {
      return false;
    }
  }

  // Fail closed: cannot prove disjointness
  return true;
}

/**
 * Extracts all active symbolic claim domains declared by a `MobileCuaPolicy`
 * (`allowlistDevices` plus non-deny `deviceRules`).
 */
export function extractMobileCuaClaimDomains(policy: MobileCuaPolicy): MobileCuaClaimDomain[] {
  const claims: MobileCuaClaimDomain[] = [];

  for (const rule of policy.allowlistDevices) {
    const norm = normalizeMobileCuaDeviceId(rule.deviceId);
    if (!norm) continue;
    const parsedHost = parseMobileDeviceHostPort(norm);
    claims.push({
      source: `allowlistDevices:${rule.deviceId}`,
      exactId: norm,
      ...(rule.platform ? { platform: rule.platform } : {}),
      ...(rule.kind ? { kind: rule.kind } : {}),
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
    });
  }

  for (const rule of policy.deviceRules) {
    if (rule.readDecision === "deny" && rule.writeDecision === "deny") {
      continue;
    }
    const parsedCidr = rule.match.cidr ? parseMobileIpv4Cidr(rule.match.cidr) ?? undefined : undefined;
    claims.push({
      source: `deviceRules:${rule.id}`,
      ...(rule.match.platform ? { platform: rule.match.platform } : {}),
      ...(rule.match.kind ? { kind: rule.match.kind } : {}),
      ...(rule.match.transport ? { transport: rule.match.transport } : {}),
      ...(rule.match.deviceIdPattern ? { deviceIdPattern: rule.match.deviceIdPattern } : {}),
      ...(parsedCidr ? { cidr: parsedCidr } : {}),
      ...(rule.match.portRange ? { portRange: rule.match.portRange } : {}),
    });
  }

  return claims;
}

export const MobileCuaPolicyModeSchema = z.enum(["allowlist_only", "allowlist_with_l2"]);
export type MobileCuaPolicyMode = z.infer<typeof MobileCuaPolicyModeSchema>;

export const MobileCuaPolicySchema = z.object({
  enabled: z.boolean().default(false),
  mode: MobileCuaPolicyModeSchema.default("allowlist_only"),
  protectedDevices: z.array(MobileCuaProtectedDeviceRuleSchema).default([]),
  allowlistDevices: z.array(MobileCuaDeviceRuleSchema).default([]),
  deviceRules: z.array(MobileCuaDynamicDeviceRuleSchema).default([]),
  denylistDevices: z.array(z.string().trim().min(1)).default([]),
  allowlistApps: z.array(MobileCuaAppRuleSchema).default([]),
  denylistApps: z.array(z.string().trim().min(1)).default([]),
  allowUnlistedDevices: z.boolean().default(false),
  allowRealDevices: z.boolean().default(false),
  screenshotTtlMs: z.number().int().min(60_000).max(86_400_000).default(900_000),
  maxScreenshotWidth: z.number().int().min(320).max(1920).default(1080),
  adbHost: z
    .string()
    .trim()
    .min(1)
    .default("127.0.0.1")
    .refine((host) => isLoopbackMobileHost(host), {
      message: "adbHost must be a loopback address (127.0.0.1, localhost, or ::1)",
    }),
  adbPort: z.number().int().min(1).max(65535).default(5037),
  hotDriverUrls: z.record(z.string(), z.string()).default({}),
});
export type MobileCuaPolicy = z.infer<typeof MobileCuaPolicySchema>;

export const MobileCuaCapabilitiesSchema = z.object({
  available: z.boolean(),
  androidAvailable: z.boolean(),
  iosAvailable: z.boolean(),
  harmonyAvailable: z.boolean().default(false),
  adbWireAvailable: z.boolean(),
  simctlAvailable: z.boolean(),
  devicectlAvailable: z.boolean(),
  idbAvailable: z.boolean(),
  hdcAvailable: z.boolean().default(false),
  unavailableReason: MobileCuaErrorCodeSchema.optional(),
});
export type MobileCuaCapabilities = z.infer<typeof MobileCuaCapabilitiesSchema>;
export type MobileCuaCapabilitiesInput = z.input<typeof MobileCuaCapabilitiesSchema>;

export const MobileCuaSensitiveCategorySchema = z.enum([
  "password_manager",
  "authenticator",
  "banking",
  "messaging",
  "system_settings",
  "none",
]);
export type MobileCuaSensitiveCategory = z.infer<typeof MobileCuaSensitiveCategorySchema>;

export const MobileCuaRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type MobileCuaRect = z.infer<typeof MobileCuaRectSchema>;

export const MobileCuaScreenSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  density: z.number().positive().optional(),
});
export type MobileCuaScreenSize = z.infer<typeof MobileCuaScreenSizeSchema>;

export const MobileCuaImageSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type MobileCuaImageSize = z.infer<typeof MobileCuaImageSizeSchema>;

export const MobileCuaDeviceInfoSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  transport: MobileCuaDeviceTransportSchema.optional(),
  state: MobileCuaDeviceStateSchema,
  osVersion: z.string().optional(),
  model: z.string().optional(),
  screenSize: MobileCuaScreenSizeSchema.optional(),
  foregroundApp: z.string().optional(),
  foregroundSensitiveCategory: MobileCuaSensitiveCategorySchema.optional(),
  driver: MobileCuaDriverKindSchema,
});
export type MobileCuaDeviceInfo = z.infer<typeof MobileCuaDeviceInfoSchema>;

export interface MobileCuaElementNode {
  ref: string;
  role: string;
  resourceId?: string;
  accessibilityId?: string;
  text?: string;
  contentDesc?: string;
  bounds?: MobileCuaRect;
  clickable?: boolean;
  editable?: boolean;
  scrollable?: boolean;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  isPassword?: boolean;
  interactive?: boolean;
  children?: MobileCuaElementNode[];
}

export const MobileCuaElementNodeSchema: z.ZodType<MobileCuaElementNode> = z.lazy(() =>
  z.object({
    ref: z.string().min(1),
    role: z.string().min(1),
    resourceId: z.string().optional(),
    accessibilityId: z.string().optional(),
    text: z.string().optional(),
    contentDesc: z.string().optional(),
    bounds: MobileCuaRectSchema.optional(),
    clickable: z.boolean().optional(),
    editable: z.boolean().optional(),
    scrollable: z.boolean().optional(),
    enabled: z.boolean().optional(),
    focused: z.boolean().optional(),
    selected: z.boolean().optional(),
    checked: z.boolean().optional(),
    isPassword: z.boolean().optional(),
    interactive: z.boolean().optional(),
    children: z.array(MobileCuaElementNodeSchema).optional(),
  }),
);

export const MobileCuaTreeDiffChangeSchema = z.object({
  ref: z.string().min(1),
  fields: z.record(z.string(), z.unknown()),
});
export type MobileCuaTreeDiffChange = z.infer<typeof MobileCuaTreeDiffChangeSchema>;

export const MobileCuaTreeDiffSchema = z.object({
  baseSnapshotId: z.string().min(1),
  added: z.array(MobileCuaElementNodeSchema),
  removedRefs: z.array(z.string().min(1)),
  changed: z.array(MobileCuaTreeDiffChangeSchema),
});
export type MobileCuaTreeDiff = z.infer<typeof MobileCuaTreeDiffSchema>;

export const MobileCuaSnapshotFilterSchema = z.object({
  role: z.string().trim().min(1).max(128).optional(),
  textContains: z.string().trim().min(1).max(256).optional(),
  resourceId: z.string().trim().min(1).max(256).optional(),
  accessibilityId: z.string().trim().min(1).max(256).optional(),
  maxNodes: z.number().int().min(1).max(500).optional(),
});
export type MobileCuaSnapshotFilter = z.infer<typeof MobileCuaSnapshotFilterSchema>;

export const MobileCuaCapabilitiesParamsSchema = z.object({
  refresh: z.boolean().optional(),
});
export type MobileCuaCapabilitiesParams = z.infer<typeof MobileCuaCapabilitiesParamsSchema>;

export const MobileCuaDevicesParamsSchema = z.object({
  platform: MobileCuaPlatformSchema.optional(),
  includeOffline: z.boolean().default(false),
});
export type MobileCuaDevicesParams = z.infer<typeof MobileCuaDevicesParamsSchema>;

export const MobileCuaDevicesResultSchema = z.object({
  devices: z.array(MobileCuaDeviceInfoSchema),
});
export type MobileCuaDevicesResult = z.infer<typeof MobileCuaDevicesResultSchema>;

export const MobileCuaPolicyAssumedTierSchema = z.enum(["allow_l1", "soft_l2", "hard_l2"]);
export type MobileCuaPolicyAssumedTier = z.infer<typeof MobileCuaPolicyAssumedTierSchema>;

export const MobileCuaSnapshotParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  maxDepth: z.number().int().min(1).max(24).default(12),
  interactiveOnly: z.boolean().default(true),
  delta: z.boolean().default(false),
  refresh: z.boolean().optional(),
  baseSnapshotId: z.string().trim().min(1).optional(),
  filter: MobileCuaSnapshotFilterSchema.optional(),
  policyAssumedTier: MobileCuaPolicyAssumedTierSchema.optional(),
});
export type MobileCuaSnapshotParams = z.infer<typeof MobileCuaSnapshotParamsSchema>;

export const MobileCuaSnapshotResultSchema = z.object({
  snapshotId: z.string().min(1),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  foregroundApp: z.string().optional(),
  screenSize: MobileCuaScreenSizeSchema.optional(),
  driverUsed: MobileCuaDriverKindSchema,
  tree: z.array(MobileCuaElementNodeSchema),
  diff: MobileCuaTreeDiffSchema.optional(),
  redactedPasswordCount: z.number().int().nonnegative(),
  nodeCount: z.number().int().nonnegative(),
});
export type MobileCuaSnapshotResult = z.infer<typeof MobileCuaSnapshotResultSchema>;

export const MobileCuaScreenshotParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  format: z.enum(["jpeg", "png"]).default("png"),
  quality: z.number().int().min(30).max(95).optional(),
  maxWidth: z.number().int().min(320).max(1920).optional(),
  inlineImage: z.boolean().optional(),
  policyAssumedTier: MobileCuaPolicyAssumedTierSchema.optional(),
});
export type MobileCuaScreenshotParams = z.infer<typeof MobileCuaScreenshotParamsSchema>;

export const MobileCuaScreenshotResultSchema = z.object({
  screenshotId: z.string().min(1),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  foregroundApp: z.string().optional(),
  mimeType: z.enum(["image/jpeg", "image/png"]),
  base64: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  imageSizePx: MobileCuaImageSizeSchema.optional(),
  screenSize: MobileCuaScreenSizeSchema.optional(),
  driverUsed: MobileCuaDriverKindSchema,
});
export type MobileCuaScreenshotResult = z.infer<typeof MobileCuaScreenshotResultSchema>;

export const MobileCuaPointSpaceSchema = z.enum(["screen_norm", "image_px"]);
export type MobileCuaPointSpace = z.infer<typeof MobileCuaPointSpaceSchema>;

export const MobileCuaPointSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    space: MobileCuaPointSpaceSchema,
    screenshotId: z.string().trim().min(1).optional(),
  })
  .superRefine((pt, ctx) => {
    if (pt.space === "screen_norm") {
      if (pt.x < 0 || pt.x > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["x"],
          message: 'screen_norm x must be within [0, 1]',
        });
      }
      if (pt.y < 0 || pt.y > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["y"],
          message: 'screen_norm y must be within [0, 1]',
        });
      }
    } else if (pt.space === "image_px") {
      if (pt.x < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["x"],
          message: "image_px x must be non-negative",
        });
      }
      if (pt.y < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["y"],
          message: "image_px y must be non-negative",
        });
      }
    }
  });
export type MobileCuaPoint = z.infer<typeof MobileCuaPointSchema>;

export const MobileCuaFinalObserveSchema = z
  .enum(["delta_snapshot", "snapshot", "screenshot", "none"])
  .default("delta_snapshot");
export type MobileCuaFinalObserve = z.infer<typeof MobileCuaFinalObserveSchema>;

export const MobileCuaStateSummarySchema = z.object({
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  foregroundApp: z.string().optional(),
  driverUsed: MobileCuaDriverKindSchema,
  opsExecuted: z.number().int().nonnegative(),
  driverCalls: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  lastSnapshotId: z.string().min(1).optional(),
});
export type MobileCuaStateSummary = z.infer<typeof MobileCuaStateSummarySchema>;

export const MobileCuaActionNameSchema = z.enum([
  "tap",
  "double_tap",
  "long_press",
  "swipe",
  "type_text",
  "press_key",
  "back",
  "home",
  "launch_app",
  "stop_app",
  "open_url",
]);
export type MobileCuaActionName = z.infer<typeof MobileCuaActionNameSchema>;

export const MobileCuaSwipeDirectionSchema = z.enum(["up", "down", "left", "right"]);
export type MobileCuaSwipeDirection = z.infer<typeof MobileCuaSwipeDirectionSchema>;

export const MobileCuaActionParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  action: MobileCuaActionNameSchema,
  target: z.string().trim().min(1).optional(),
  snapshotId: z.string().trim().min(1).optional(),
  point: MobileCuaPointSchema.optional(),
  endPoint: MobileCuaPointSchema.optional(),
  direction: MobileCuaSwipeDirectionSchema.optional(),
  durationMs: z.number().int().min(50).max(5_000).optional(),
  text: z.string().optional(),
  key: z.string().trim().min(1).max(64).optional(),
  appId: z.string().trim().min(1).max(256).optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  finalObserve: z
    .enum(["delta_snapshot", "snapshot", "screenshot", "none"])
    .default("none"),
  inlineImage: z.boolean().optional(),
  policyAssumedTier: MobileCuaPolicyAssumedTierSchema.optional(),
});
export type MobileCuaActionParams = z.infer<typeof MobileCuaActionParamsSchema>;

export const MobileCuaActionResultSchema = z.object({
  ok: z.boolean(),
  action: MobileCuaActionNameSchema,
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  driverUsed: MobileCuaDriverKindSchema,
  detail: z.string().optional(),
  finalSnapshot: MobileCuaSnapshotResultSchema.optional(),
  finalScreenshot: MobileCuaScreenshotResultSchema.optional(),
  finalObserveWarning: z.string().optional(),
});
export type MobileCuaActionResult = z.infer<typeof MobileCuaActionResultSchema>;

export const MobileCuaScriptKeyframeSchema = z.object({
  label: z.string().max(120).optional(),
  screenshot: MobileCuaScreenshotResultSchema,
});
export type MobileCuaScriptKeyframe = z.infer<typeof MobileCuaScriptKeyframeSchema>;

export const MobileCuaScriptParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  script: z.string().min(1).max(16_384),
  maxOps: z.number().int().min(1).max(80).default(40),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(25_000),
  finalObserve: MobileCuaFinalObserveSchema.default("delta_snapshot"),
  snapshotMaxDepth: z.number().int().min(1).max(24).optional(),
  snapshotInteractiveOnly: z.boolean().optional(),
  screenshotFormat: z.enum(["jpeg", "png"]).optional(),
  screenshotQuality: z.number().int().min(30).max(95).optional(),
  screenshotMaxWidth: z.number().int().min(320).max(1920).optional(),
  inlineImage: z.boolean().optional(),
  replSessionId: z.string().trim().min(1).max(128).optional(),
  resetRepl: z.boolean().optional(),
  policyAssumedTier: MobileCuaPolicyAssumedTierSchema.optional(),
});
export type MobileCuaScriptParams = z.infer<typeof MobileCuaScriptParamsSchema>;

export const MobileCuaScriptResultSchema = z.object({
  ok: z.boolean(),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  result: z.unknown().optional(),
  error: z.string().optional(),
  failedOp: z.string().optional(),
  logs: z.array(z.string()).default([]),
  opsExecuted: z.number().int().nonnegative().optional(),
  lastSnapshotId: z.string().min(1).optional(),
  stateSummary: MobileCuaStateSummarySchema,
  keyframes: z.array(MobileCuaScriptKeyframeSchema).max(4).optional(),
  finalSnapshot: MobileCuaSnapshotResultSchema.optional(),
  finalScreenshot: MobileCuaScreenshotResultSchema.optional(),
  finalObserveWarning: z.string().optional(),
  recoverySnapshot: MobileCuaSnapshotResultSchema.optional(),
  replSessionId: z.string().min(1).optional(),
  replReused: z.boolean().optional(),
});
export type MobileCuaScriptResult = z.infer<typeof MobileCuaScriptResultSchema>;

export const MobileCuaOperationSchema = z.enum(["read", "screenshot", "write"]);
export type MobileCuaOperation = z.infer<typeof MobileCuaOperationSchema>;

export const MobileCuaPolicyDecisionSchema = z.enum(["allow_l1", "require_l2", "deny"]);
export type MobileCuaPolicyDecision = z.infer<typeof MobileCuaPolicyDecisionSchema>;

export const MobileCuaPreflightParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  operation: MobileCuaOperationSchema,
  appId: z.string().trim().min(1).optional(),
});
export type MobileCuaPreflightParams = z.infer<typeof MobileCuaPreflightParamsSchema>;

export const MobileCuaPreflightResultSchema = z.object({
  allowed: z.boolean(),
  reason: MobileCuaErrorCodeSchema.optional(),
  policyDecision: MobileCuaPolicyDecisionSchema,
  denyAllowSession: z.boolean(),
  device: MobileCuaDeviceInfoSchema.optional(),
  foregroundApp: z.string().optional(),
  sensitiveCategory: MobileCuaSensitiveCategorySchema.optional(),
  matchedRuleId: z.string().min(1).optional(),
  approvalRuleId: z.string().min(1).optional(),
  grantTtlMs: z.number().int().min(60_000).max(86_400_000).optional(),
  policyRevision: z.string().min(1).optional(),
  readDecision: MobileCuaPolicyDecisionSchema.optional(),
  screenshotDecision: MobileCuaPolicyDecisionSchema.optional(),
  writeDecision: MobileCuaPolicyDecisionSchema.optional(),
  readDenyAllowSession: z.boolean().optional(),
  writeDenyAllowSession: z.boolean().optional(),
  deviceProtected: z.boolean().optional(),
});
export type MobileCuaPreflightResult = z.infer<typeof MobileCuaPreflightResultSchema>;

// ---------- 0-LLM Compiled Mobile CUA Flows (PR-2) ----------

export const MOBILE_CUA_FLOW_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MOBILE_CUA_EPHEMERAL_REF_REGEX = /^@m\d+$/i;
export const MOBILE_CUA_FLOW_INPUT_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
export const MOBILE_CUA_FLOW_SAVE_AS_REGEX = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

export const MobileCuaFlowNormPointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
export type MobileCuaFlowNormPoint = z.infer<typeof MobileCuaFlowNormPointSchema>;

export const MobileCuaFlowLocatorStrategySchema = z.enum([
  "resource_id",
  "accessibility_id",
  "role_text",
  "role_text_contains",
  "role_desc",
  "path_roles",
  "screen_norm_point",
]);
export type MobileCuaFlowLocatorStrategy = z.infer<typeof MobileCuaFlowLocatorStrategySchema>;

export const MobileCuaFlowLocatorSchema = z
  .object({
    strategy: MobileCuaFlowLocatorStrategySchema,
    resourceId: z.string().trim().min(1).max(256).optional(),
    accessibilityId: z.string().trim().min(1).max(256).optional(),
    role: z.string().trim().min(1).max(128).optional(),
    text: z.string().trim().min(1).max(256).optional(),
    textContains: z.string().trim().min(1).max(256).optional(),
    contentDescContains: z.string().trim().min(1).max(256).optional(),
    rolePath: z.array(z.string().trim().min(1).max(128)).min(1).max(24).optional(),
    index: z.number().int().min(0).max(100).optional(),
    pointNorm: MobileCuaFlowNormPointSchema.optional(),
  })
  .superRefine((loc, ctx) => {
    const rejectEphemeralRef = (val: string | undefined, path: (string | number)[]): void => {
      if (val !== undefined && MOBILE_CUA_EPHEMERAL_REF_REGEX.test(val.trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path,
          message: `Ephemeral element ref "${val}" is not allowed in stable Mobile CUA flow locators`,
        });
      }
    };

    rejectEphemeralRef(loc.resourceId, ["resourceId"]);
    rejectEphemeralRef(loc.accessibilityId, ["accessibilityId"]);
    rejectEphemeralRef(loc.role, ["role"]);
    rejectEphemeralRef(loc.text, ["text"]);
    rejectEphemeralRef(loc.textContains, ["textContains"]);
    rejectEphemeralRef(loc.contentDescContains, ["contentDescContains"]);
    if (loc.rolePath) {
      loc.rolePath.forEach((segment, idx) => rejectEphemeralRef(segment, ["rolePath", idx]));
    }

    if (loc.pointNorm !== undefined && loc.strategy !== "screen_norm_point") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pointNorm"],
        message: 'pointNorm is only allowed when strategy is "screen_norm_point"',
      });
    }

    switch (loc.strategy) {
      case "resource_id":
        if (!loc.resourceId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["resourceId"],
            message: 'Locator strategy "resource_id" requires resourceId',
          });
        }
        break;
      case "accessibility_id":
        if (!loc.accessibilityId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["accessibilityId"],
            message: 'Locator strategy "accessibility_id" requires accessibilityId',
          });
        }
        break;
      case "role_text":
        if (!loc.role) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["role"],
            message: 'Locator strategy "role_text" requires role',
          });
        }
        if (!loc.text) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["text"],
            message: 'Locator strategy "role_text" requires text',
          });
        }
        break;
      case "role_text_contains":
        if (!loc.role) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["role"],
            message: 'Locator strategy "role_text_contains" requires role',
          });
        }
        if (!loc.textContains) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["textContains"],
            message: 'Locator strategy "role_text_contains" requires textContains',
          });
        }
        break;
      case "role_desc":
        if (!loc.role) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["role"],
            message: 'Locator strategy "role_desc" requires role',
          });
        }
        if (!loc.contentDescContains) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["contentDescContains"],
            message: 'Locator strategy "role_desc" requires contentDescContains',
          });
        }
        break;
      case "path_roles":
        if (!loc.rolePath || loc.rolePath.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["rolePath"],
            message: 'Locator strategy "path_roles" requires rolePath',
          });
        }
        break;
      case "screen_norm_point":
        if (!loc.pointNorm) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["pointNorm"],
            message: 'Locator strategy "screen_norm_point" requires pointNorm',
          });
        }
        break;
    }
  });
export type MobileCuaFlowLocator = z.infer<typeof MobileCuaFlowLocatorSchema>;

/**
 * Strictly allowlisted compiled Mobile CUA flow step operations
 * (explicitly excludes `launch_app`, `stop_app`, `open_url`, and `script`).
 */
export const MobileCuaFlowStepOpSchema = z.enum([
  "tap",
  "double_tap",
  "long_press",
  "swipe",
  "type_text",
  "press_key",
  "back",
  "home",
  "wait_for",
  "read_value",
  "sleep",
]);
export type MobileCuaFlowStepOp = z.infer<typeof MobileCuaFlowStepOpSchema>;

export const MobileCuaFlowInputValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type MobileCuaFlowInputValue = z.infer<typeof MobileCuaFlowInputValueSchema>;

export const MobileCuaFlowInputFieldSchema = z.object({
  key: z.string().regex(MOBILE_CUA_FLOW_INPUT_KEY_REGEX),
  label: z.string().trim().min(1).max(120).optional(),
  type: z.enum(["string", "number", "boolean", "select"]).default("string"),
  required: z.boolean().default(true),
  defaultValue: MobileCuaFlowInputValueSchema.optional(),
  options: z.array(z.string().min(1)).max(64).optional(),
  sensitive: z.boolean().optional(),
});
export type MobileCuaFlowInputField = z.infer<typeof MobileCuaFlowInputFieldSchema>;

export const MobileCuaFlowStepSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    op: MobileCuaFlowStepOpSchema,
    locators: z.array(MobileCuaFlowLocatorSchema).min(1).max(6).optional(),
    value: z.string().optional(),
    key: z.string().trim().min(1).max(64).optional(),
    direction: MobileCuaSwipeDirectionSchema.optional(),
    endPointNorm: MobileCuaFlowNormPointSchema.optional(),
    durationMs: z.number().int().min(50).max(5_000).optional(),
    gone: z.boolean().optional(),
    saveAs: z.string().regex(MOBILE_CUA_FLOW_SAVE_AS_REGEX).optional(),
    optional: z.boolean().default(false),
    timeoutMs: z.number().int().min(50).max(15_000).optional(),
    sleepMs: z.number().int().min(0).max(5_000).optional(),
  })
  .superRefine((step, ctx) => {
    if (
      (step.op === "tap" ||
        step.op === "double_tap" ||
        step.op === "long_press" ||
        step.op === "wait_for" ||
        step.op === "read_value") &&
      (!step.locators || step.locators.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["locators"],
        message: `Step op "${step.op}" requires at least one stable locator`,
      });
    }
    if (step.op === "type_text" && step.value === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["value"],
        message: 'Step op "type_text" requires value',
      });
    }
    if (step.op === "press_key" && !step.key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["key"],
        message: 'Step op "press_key" requires key',
      });
    }
    if (step.op === "swipe" && !step.direction && (!step.locators || !step.endPointNorm)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["direction"],
        message: 'Step op "swipe" requires direction or both locators and endPointNorm',
      });
    }
    if (step.op === "read_value" && !step.saveAs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["saveAs"],
        message: 'Step op "read_value" requires saveAs',
      });
    }
  });
export type MobileCuaFlowStep = z.infer<typeof MobileCuaFlowStepSchema>;
export type MobileCuaFlowStepInput = z.input<typeof MobileCuaFlowStepSchema>;

export const MobileCuaFlowAssertionKindSchema = z.enum([
  "foreground_app_equals",
  "element_visible",
  "element_hidden",
  "element_text_contains",
  "output_non_empty",
]);
export type MobileCuaFlowAssertionKind = z.infer<typeof MobileCuaFlowAssertionKindSchema>;

export const MobileCuaFlowAssertionSchema = z
  .object({
    kind: MobileCuaFlowAssertionKindSchema,
    locators: z.array(MobileCuaFlowLocatorSchema).min(1).max(6).optional(),
    expected: z.string().optional(),
    outputKey: z.string().trim().min(1).max(64).optional(),
    timeoutMs: z.number().int().min(50).max(15_000).optional(),
  })
  .superRefine((assertion, ctx) => {
    if (
      (assertion.kind === "element_visible" ||
        assertion.kind === "element_hidden" ||
        assertion.kind === "element_text_contains") &&
      (!assertion.locators || assertion.locators.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["locators"],
        message: `Assertion "${assertion.kind}" requires at least one stable locator`,
      });
    }
    if (
      (assertion.kind === "foreground_app_equals" ||
        assertion.kind === "element_text_contains") &&
      (assertion.expected === undefined || assertion.expected.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expected"],
        message: `Assertion "${assertion.kind}" requires non-empty expected string`,
      });
    }
    if (assertion.kind === "output_non_empty" && !assertion.outputKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outputKey"],
        message: 'Assertion "output_non_empty" requires outputKey',
      });
    }
  });
export type MobileCuaFlowAssertion = z.infer<typeof MobileCuaFlowAssertionSchema>;

export const MobileCuaFlowMetadataSchema = z.object({
  compiledFromTrajectory: z.boolean().optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  healCount: z.number().int().nonnegative().optional(),
  lastHealedStepId: z.string().min(1).max(64).optional(),
});
export type MobileCuaFlowMetadata = z.infer<typeof MobileCuaFlowMetadataSchema>;

export const MobileCuaFlowPlatformSchema = z.enum(["android", "ios", "harmony", "any"]);
export type MobileCuaFlowPlatform = z.infer<typeof MobileCuaFlowPlatformSchema>;

export const MobileCuaFlowSchema = z.object({
  slug: z.string().regex(MOBILE_CUA_FLOW_SLUG_REGEX),
  version: z.number().int().min(1).default(1),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  platform: MobileCuaFlowPlatformSchema.default("any"),
  appId: z.string().trim().min(1).max(256).optional(),
  inputs: z.array(MobileCuaFlowInputFieldSchema).max(32).default([]),
  steps: z.array(MobileCuaFlowStepSchema).min(1).max(80),
  assertions: z.array(MobileCuaFlowAssertionSchema).max(20).default([]),
  metadata: MobileCuaFlowMetadataSchema.optional(),
});
export type MobileCuaFlow = z.infer<typeof MobileCuaFlowSchema>;
export type MobileCuaFlowInput = z.input<typeof MobileCuaFlowSchema>;

export const MobileCuaFlowRecordSchema = MobileCuaFlowSchema.extend({
  path: z.string().min(1).optional(),
});
export type MobileCuaFlowRecord = z.infer<typeof MobileCuaFlowRecordSchema>;

export const MobileCuaFlowRunParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  flow: MobileCuaFlowSchema,
  inputs: z.record(z.string(), MobileCuaFlowInputValueSchema).optional(),
  startStepIndex: z.number().int().min(0).default(0),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(45_000),
  finalObserve: MobileCuaFinalObserveSchema.default("delta_snapshot"),
  snapshotMaxDepth: z.number().int().min(1).max(24).optional(),
  snapshotInteractiveOnly: z.boolean().optional(),
  screenshotFormat: z.enum(["jpeg", "png"]).optional(),
  screenshotQuality: z.number().int().min(30).max(95).optional(),
  screenshotMaxWidth: z.number().int().min(320).max(1920).optional(),
  inlineImage: z.boolean().optional(),
  policyAssumedTier: MobileCuaPolicyAssumedTierSchema.optional(),
});
export type MobileCuaFlowRunParams = z.infer<typeof MobileCuaFlowRunParamsSchema>;
export type MobileCuaFlowRunInput = z.input<typeof MobileCuaFlowRunParamsSchema>;

export const MobileCuaFlowHealContextSchema = z.object({
  failedStepIndex: z.number().int().min(0),
  failedStepId: z.string().min(1).max(64).optional(),
  op: z.string().min(1),
  error: z.string().min(1),
  triedLocators: z.array(z.string()),
  recoverySnapshot: MobileCuaSnapshotResultSchema.optional(),
});
export type MobileCuaFlowHealContext = z.infer<typeof MobileCuaFlowHealContextSchema>;

export const MobileCuaFlowRunResultSchema = z.object({
  status: z.enum(["completed", "needs_heal"]),
  slug: z.string().regex(MOBILE_CUA_FLOW_SLUG_REGEX),
  version: z.number().int().min(1),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  foregroundApp: z.string().optional(),
  stepsExecuted: z.number().int().nonnegative(),
  totalSteps: z.number().int().positive(),
  assertionsPassed: z.number().int().nonnegative(),
  totalAssertions: z.number().int().nonnegative(),
  driverCalls: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  outputs: z.record(z.string(), z.unknown()).default({}),
  stateSummary: MobileCuaStateSummarySchema,
  finalSnapshot: MobileCuaSnapshotResultSchema.optional(),
  finalScreenshot: MobileCuaScreenshotResultSchema.optional(),
  healContext: MobileCuaFlowHealContextSchema.optional(),
});
export type MobileCuaFlowRunResult = z.infer<typeof MobileCuaFlowRunResultSchema>;

export const MobileCuaFlowCompileParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  slug: z.string().regex(MOBILE_CUA_FLOW_SLUG_REGEX),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  appId: z.string().trim().min(1).max(256).optional(),
  inputs: z.array(MobileCuaFlowInputFieldSchema).max(32).optional(),
  maxTrajectoryEntries: z.number().int().min(1).max(64).default(64),
  assertions: z.array(MobileCuaFlowAssertionSchema).max(20).optional(),
});
export type MobileCuaFlowCompileParams = z.infer<typeof MobileCuaFlowCompileParamsSchema>;
export type MobileCuaFlowCompileInput = z.input<typeof MobileCuaFlowCompileParamsSchema>;

export const MobileCuaFlowHealParamsSchema = z.object({
  slug: z.string().regex(MOBILE_CUA_FLOW_SLUG_REGEX),
  stepId: z.string().trim().min(1).max(64).optional(),
  stepIndex: z.number().int().min(0).optional(),
  locators: z.array(MobileCuaFlowLocatorSchema).min(1).max(6),
  expectedVersion: z.number().int().min(1).optional(),
  replayRemaining: z.boolean().default(false),
  deviceId: z.string().trim().min(1).optional(),
  inputs: z.record(z.string(), MobileCuaFlowInputValueSchema).optional(),
  finalObserve: MobileCuaFinalObserveSchema.optional(),
  inlineImage: z.boolean().optional(),
});
export type MobileCuaFlowHealParams = z.infer<typeof MobileCuaFlowHealParamsSchema>;
export type MobileCuaFlowHealInput = z.input<typeof MobileCuaFlowHealParamsSchema>;

// ---------- Strict Real-`ack` Live Mobile Screen Streaming (PR-2) ----------

export const MobileCuaStreamStartParamsSchema = z.object({
  streamId: z.string().trim().min(1).max(128),
  deviceId: z.string().trim().min(1),
  maxFps: z.number().int().min(1).max(15).default(5),
  quality: z.number().int().min(30).max(90).default(70),
  maxWidth: z.number().int().min(320).max(1280).default(720),
  format: z.enum(["jpeg", "png"]).default("jpeg"),
});
export type MobileCuaStreamStartParams = z.infer<typeof MobileCuaStreamStartParamsSchema>;
export type MobileCuaStreamStartInput = z.input<typeof MobileCuaStreamStartParamsSchema>;

export const MobileCuaStreamAckParamsSchema = z.object({
  streamId: z.string().trim().min(1).max(128),
  seq: z.number().int().min(1),
});
export type MobileCuaStreamAckParams = z.infer<typeof MobileCuaStreamAckParamsSchema>;

export const MobileCuaStreamStopParamsSchema = z.object({
  streamId: z.string().trim().min(1).max(128),
});
export type MobileCuaStreamStopParams = z.infer<typeof MobileCuaStreamStopParamsSchema>;

export const MobileCuaStreamFrameEventSchema = z.object({
  streamId: z.string().min(1),
  deviceId: z.string().min(1),
  seq: z.number().int().min(1),
  mimeType: z.enum(["image/jpeg", "image/png"]),
  dataBase64: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  timestampMs: z.number().int().nonnegative(),
});
export type MobileCuaStreamFrameEvent = z.infer<typeof MobileCuaStreamFrameEventSchema>;

export const MobileCuaStreamClosedEventSchema = z.object({
  streamId: z.string().min(1),
  deviceId: z.string().min(1),
  reason: z.string().min(1),
});
export type MobileCuaStreamClosedEvent = z.infer<typeof MobileCuaStreamClosedEventSchema>;

export const MobileCuaStreamClientControlSchema = z.object({
  type: z.literal("ack"),
  seq: z.number().int().min(1),
});
export type MobileCuaStreamClientControl = z.infer<typeof MobileCuaStreamClientControlSchema>;
