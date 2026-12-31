import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { KnowledgeGuardError, redactSecrets } from "@nous/knowledge";
import {
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  DesktopCuaErrorCodeSchema,
  DesktopCuaFlowLocatorSchema,
  DesktopCuaFlowSchema,
  type ArtifactRef,
  type DesktopCuaErrorCode,
  type DesktopCuaFlow,
  type DesktopCuaFlowLocator,
  type DesktopCuaFlowRecord,
  type DesktopCuaImageSize,
  type DesktopCuaOperation,
  type DesktopCuaPreflightResult,
  type DesktopCuaRect,
  type DesktopCuaVerifiedAppIdentity,
} from "@nous/protocol";

/** Default ArtifactStore TTL for Desktop CUA screenshots (15 minutes). */
export const DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS = 900_000;

/** Defense-in-depth cap on decoded Desktop CUA screenshot payload size (4 MiB). */
export const DESKTOP_CUA_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

/** Exhaustive HTTP status code mapping for all DesktopCuaErrorCode values. */
export const DESKTOP_CUA_ERROR_HTTP_STATUS: Readonly<
  Record<DesktopCuaErrorCode, 403 | 404 | 409 | 503>
> = {
  DESKTOP_CUA_DISABLED: 403,
  APP_DENYLISTED: 403,
  APP_NOT_ALLOWLISTED: 403,
  PERMISSION_DENIED: 403,
  PASSWORD_FIELD_BLOCKED: 403,
  INSECURE_TRANSPORT_BLOCKED: 403,
  WINDOW_NOT_FOUND: 404,
  STALE_ELEMENT_REF: 409,
  DESKTOP_SESSION_LOCKED: 409,
  DESKTOP_SESSION_DISCONNECTED: 409,
  SECURE_DESKTOP_ACTIVE: 409,
  SECURE_INPUT_ACTIVE: 409,
  NO_ACTIVE_DISPLAY: 409,
  WINDOW_MINIMIZED: 409,
  WINDOW_FULLSCREEN: 409,
  CAPTURE_PROTECTED: 409,
  ELEVATION_REQUIRED: 409,
  FOREGROUND_FOCUS_REQUIRED: 409,
  FOCUS_DENIED: 409,
  WINDOWS_SESSION_0_UNSUPPORTED: 409,
  HUMAN_INPUT_PREEMPTED: 409,
  HELPER_UNAVAILABLE: 503,
};

const JSONRPC_CODE_TO_DESKTOP_CUA_ERROR = new Map<number, DesktopCuaErrorCode>();
for (const [code, rpcCode] of Object.entries(DESKTOP_CUA_JSONRPC_ERROR_CODES) as Array<
  [DesktopCuaErrorCode, number]
>) {
  // Reserve -32000 for explicit code/message matches because NodeAgent also uses -32000 as its generic fallback code.
  if (rpcCode !== -32000) {
    JSONRPC_CODE_TO_DESKTOP_CUA_ERROR.set(rpcCode, code);
  }
}

export type NodeTransportKind = "tls" | "loopback" | "private_lan" | "public_cleartext";

export interface NodeTransportSecurityInfo {
  remoteAddress?: string;
  isSecureTransport: boolean;
  /** True when the direct TCP socket peer (`req.socket.remoteAddress`, never X-Forwarded-For) is a private LAN / Tailscale CGNAT / RFC4193 / link-local address. */
  isPrivateLanTransport?: boolean;
  transportKind?: NodeTransportKind;
}

export interface DesktopCuaMaterializedScreenshot {
  nodeId: string;
  screenshotId: string;
  windowId: string;
  app: DesktopCuaVerifiedAppIdentity;
  artifact: ArtifactRef;
  artifactId: string;
  mime: string;
  mimeType: "image/jpeg" | "image/png";
  byteSize: number;
  sha256: string;
  filename: string;
  downloadUrl: string;
  expiresAt: number | null;
  imageSizePx: DesktopCuaImageSize;
  windowBoundsLogical: DesktopCuaRect;
  cropBoundsLogical?: DesktopCuaRect;
  dpiScale: number;
  redactedRegionsCount: number;
  borderShown?: boolean;
  captureBackend?: string;
}

/**
 * Structured RPC error preserving JSON-RPC error `code` and `data` returned by a connected Node.
 */
export class NodeRpcError extends Error {
  public readonly rpcCode?: number;
  public readonly rpcData?: Record<string, unknown>;

  constructor(message: string, rpcCode?: number, rpcData?: Record<string, unknown>) {
    super(message);
    this.name = "NodeRpcError";
    this.rpcCode = rpcCode;
    this.rpcData = rpcData;
  }
}

/**
 * Structured Hub-side Desktop CUA error carrying a protocol `DesktopCuaErrorCode`.
 */
export class DesktopCuaHubError extends Error {
  public readonly code: DesktopCuaErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: DesktopCuaErrorCode, message?: string, details?: Record<string, unknown>) {
    const raw = message?.trim() || code;
    const formatted =
      raw.startsWith(`${code}:`) || raw.startsWith(`[${code}]`) ? raw : `${code}: ${raw}`;
    super(formatted);
    this.name = "DesktopCuaHubError";
    this.code = code;
    this.details = details;
  }
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Words(rawIp: string): number[] | null {
  const noZone = rawIp.split("%")[0]?.trim().toLowerCase() ?? "";
  if (!noZone) return null;
  let normalized = noZone;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function normalizeCandidateIp(raw?: string | null): string {
  if (!raw) return "";
  let s = raw.trim().replace(/^"|"$/g, "");
  // Strip bracketed IPv6 with optional port: [::1]:12345 -> ::1
  const bracketMatch = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (bracketMatch) {
    s = bracketMatch[1] ?? "";
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) {
    // Strip IPv4:port
    s = s.slice(0, s.lastIndexOf(":"));
  }
  return (s.split("%")[0] ?? "").trim().toLowerCase();
}

/**
 * Returns true strictly when `remoteAddress` is a loopback IP (`127.0.0.0/8`, `::1`, or `::ffff:127.0.0.0/8`).
 * Fails closed (`false`) for empty, unspecified (`0.0.0.0`, `::`), or non-loopback addresses.
 */
export function isLoopbackRemoteAddress(remoteAddress?: string | null): boolean {
  const addr = normalizeCandidateIp(remoteAddress);
  if (!addr) return false;
  const family = isIP(addr);
  if (family === 4) {
    const octets = parseIpv4Octets(addr);
    return Boolean(octets && octets[0] === 127);
  }
  if (family === 6) {
    const words = parseIpv6Words(addr);
    if (!words) return false;
    // ::1
    if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) {
      return true;
    }
    // ::ffff:127.x.x.x (IPv4-mapped IPv6 loopback)
    const isV4Mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
    if (isV4Mapped) {
      const firstOctet = (words[6]! >> 8) & 0xff;
      return firstOctet === 127;
    }
    return false;
  }
  return false;
}

/**
 * Returns true when `remoteAddress` is a direct-socket private network address permitted for
 * plaintext LAN CUA RPCs:
 * - RFC1918 IPv4: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
 * - Tailscale / CGNAT IPv4: `100.64.0.0/10`
 * - RFC4193 Unique Local IPv6: `fc00::/7` (`fc00`..`fdff`)
 * - Link-local IPv6: `fe80::/10` (`fe80`..`febf`)
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) matching the IPv4 ranges above.
 *
 * Explicitly returns `false` for cloud-metadata IPv4 link-local (`169.254.0.0/16`),
 * unspecified (`0.0.0.0`, `::`), loopback (handled by `isLoopbackRemoteAddress`), and public IPs.
 */
export function isPrivateLanRemoteAddress(remoteAddress?: string | null): boolean {
  const addr = normalizeCandidateIp(remoteAddress);
  if (!addr) return false;
  const family = isIP(addr);
  if (family === 4) {
    const octets = parseIpv4Octets(addr);
    if (!octets) return false;
    const [a, b] = octets;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (Tailscale CGNAT)
    return false;
  }
  if (family === 6) {
    const words = parseIpv6Words(addr);
    if (!words) return false;
    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    const isV4Mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
    if (isV4Mapped) {
      const a = (words[6]! >> 8) & 0xff;
      const b = words[6]! & 0xff;
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    const firstWord = words[0]!;
    // RFC4193 fc00::/7 (0xfc00..0xfdff)
    if ((firstWord & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 (0xfe80..0xfebf)
    if ((firstWord & 0xffc0) === 0xfe80) return true;
    return false;
  }
  return false;
}

function headerFirstValue(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return undefined;
  const first = value.split(",")[0]?.trim();
  return first && first.length > 0 ? first : undefined;
}

function extractForwardedProto(forwardedHeader?: string): string | undefined {
  if (!forwardedHeader) return undefined;
  const match = /(?:^|;)\s*proto=([a-zA-Z0-9+.-]+)/i.exec(forwardedHeader);
  return match?.[1]?.toLowerCase();
}

function extractForwardedFor(forwardedHeader?: string): string | undefined {
  if (!forwardedHeader) return undefined;
  const match = /(?:^|;)\s*for=("[^"]+"|[^;\s,]+)/i.exec(forwardedHeader);
  return match?.[1]?.trim();
}

/**
 * Determines the transport security tier for a `/ws/node` WebSocket upgrade:
 * - `tls` (`isSecureTransport: true`): direct TLS socket or loopback reverse proxy with `https`/`wss`.
 * - `loopback` (`isSecureTransport: true`): direct loopback peer (not proxied over plaintext `http`/`ws`).
 * - `private_lan` (`isPrivateLanTransport: true`): direct TCP socket `req.socket.remoteAddress`
 *   in RFC1918 / RFC4193 / `fe80::/10` / Tailscale CGNAT `100.64.0.0/10` (NEVER trusts
 *   spoofable `X-Forwarded-For` headers from non-loopback peers!).
 * - `public_cleartext`: plaintext non-private public IP (blocked for CUA unless explicitly enabled).
 */
export function inspectNodeUpgradeTransport(
  req: Pick<IncomingMessage, "url" | "headers" | "socket">,
): NodeTransportSecurityInfo {
  const socketRemote = req.socket?.remoteAddress;
  const socketEncrypted = Boolean(
    (req.socket as { encrypted?: boolean } | undefined)?.encrypted,
  );
  const socketIsLoopback = isLoopbackRemoteAddress(socketRemote);

  const xfProto = headerFirstValue(req.headers["x-forwarded-proto"])?.toLowerCase();
  const forwardedHeader = headerFirstValue(req.headers["forwarded"]);
  const forwardedProto = extractForwardedProto(forwardedHeader);
  const proto = xfProto || forwardedProto;
  // Only trust X-Forwarded-Proto / Forwarded TLS headers when the TCP peer is a trusted loopback reverse proxy.
  const headerIndicatesTls = socketIsLoopback && (proto === "https" || proto === "wss");

  const xfFor = headerFirstValue(req.headers["x-forwarded-for"]) ?? extractForwardedFor(forwardedHeader);
  const effectiveRemote = socketIsLoopback && xfFor ? xfFor : socketRemote;

  if (socketEncrypted || headerIndicatesTls) {
    return {
      ...(effectiveRemote ? { remoteAddress: effectiveRemote } : {}),
      isSecureTransport: true,
      isPrivateLanTransport: false,
      transportKind: "tls",
    };
  }

  if (isLoopbackRemoteAddress(effectiveRemote) && proto !== "http" && proto !== "ws") {
    return {
      ...(effectiveRemote ? { remoteAddress: effectiveRemote } : {}),
      isSecureTransport: true,
      isPrivateLanTransport: false,
      transportKind: "loopback",
    };
  }

  // Strictly check ONLY `req.socket.remoteAddress` for private-LAN classification;
  // never trust spoofable X-Forwarded-For from non-loopback peers (or plaintext proxy headers).
  if (!socketIsLoopback && isPrivateLanRemoteAddress(socketRemote)) {
    return {
      ...(socketRemote ? { remoteAddress: socketRemote } : {}),
      isSecureTransport: false,
      isPrivateLanTransport: true,
      transportKind: "private_lan",
    };
  }

  return {
    ...(effectiveRemote ? { remoteAddress: effectiveRemote } : {}),
    isSecureTransport: false,
    isPrivateLanTransport: false,
    transportKind: "public_cleartext",
  };
}

/**
 * Extracts a canonical `DesktopCuaErrorCode` from a `DesktopCuaHubError`, `NodeRpcError`,
 * or serialized RPC error message (`[<CODE>] ...`, `<CODE>: ...`, or word-boundary match).
 */
export function extractDesktopCuaErrorCode(err: unknown): DesktopCuaErrorCode | null {
  if (err instanceof DesktopCuaHubError) {
    return err.code;
  }
  if (err instanceof NodeRpcError) {
    const fromData = err.rpcData?.errorCode;
    if (typeof fromData === "string") {
      const parsed = DesktopCuaErrorCodeSchema.safeParse(fromData.trim());
      if (parsed.success) return parsed.data;
    }
  }
  if (err && typeof err === "object" && "code" in err) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === "string") {
      const parsed = DesktopCuaErrorCodeSchema.safeParse(rawCode.trim());
      if (parsed.success) return parsed.data;
    }
  }
  if (err instanceof Error) {
    const msg = err.message;
    const bracketMatch = /^\[([A-Z0-9_]+)\]/.exec(msg.trim());
    if (bracketMatch?.[1]) {
      const parsed = DesktopCuaErrorCodeSchema.safeParse(bracketMatch[1]);
      if (parsed.success) return parsed.data;
    }
    const colonMatch = /^([A-Z0-9_]+):/.exec(msg.trim());
    if (colonMatch?.[1]) {
      const parsed = DesktopCuaErrorCodeSchema.safeParse(colonMatch[1]);
      if (parsed.success) return parsed.data;
    }
    for (const code of DesktopCuaErrorCodeSchema.options) {
      if (new RegExp(`\\b${code}\\b`).test(msg)) {
        return code;
      }
    }
  }
  if (err instanceof NodeRpcError && typeof err.rpcCode === "number") {
    const mapped = JSONRPC_CODE_TO_DESKTOP_CUA_ERROR.get(err.rpcCode);
    if (mapped) return mapped;
  }
  return null;
}

/**
 * Maps Desktop CUA / RPC / validation errors to clean REST status codes and structured JSON bodies.
 */
export function classifyDesktopCuaError(
  err: unknown,
  opts?: {
    isNodeNotConnected?: (e: unknown) => boolean;
    asGuardrailError?: (e: unknown) => { code: string; message: string } | null;
    rawSensitiveText?: string;
  },
): { status: 400 | 403 | 404 | 409 | 503; body: { error: string; message: string } } | null {
  const formatMsg = (raw: string): string =>
    scrubRawTextFromErrorMessage(raw, opts?.rawSensitiveText);

  if (opts?.isNodeNotConnected?.(err)) {
    return {
      status: 503,
      body: {
        error: "NODE_OFFLINE",
        message: formatMsg(err instanceof Error ? err.message : "Target node is offline"),
      },
    };
  }
  if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
    return {
      status: 400,
      body: {
        error: "INVALID_REQUEST",
        message: formatMsg(err.message),
      },
    };
  }
  const cuaCode = extractDesktopCuaErrorCode(err);
  if (cuaCode) {
    return {
      status: DESKTOP_CUA_ERROR_HTTP_STATUS[cuaCode],
      body: {
        error: cuaCode,
        message: formatMsg(err instanceof Error ? err.message : cuaCode),
      },
    };
  }
  const guardrail = opts?.asGuardrailError?.(err);
  if (guardrail) {
    return {
      status: 400,
      body: {
        error: guardrail.code,
        message: formatMsg(guardrail.message),
      },
    };
  }
  if (err instanceof KnowledgeGuardError) {
    const status: 400 | 404 | 409 =
      err.code === "DESKTOP_FLOW_NOT_FOUND"
        ? 404
        : err.code === "DESKTOP_FLOW_VERSION_CONFLICT"
          ? 409
          : 400;
    return {
      status,
      body: {
        error: err.code,
        message: formatMsg(err.message),
      },
    };
  }
  if (err instanceof Error && /^INVALID_ARGUMENT\b/.test(err.message)) {
    return {
      status: 400,
      body: {
        error: "INVALID_REQUEST",
        message: formatMsg(err.message),
      },
    };
  }
  if (err instanceof Error && /^NO_TRAJECTORY_ACTIONS\b/.test(err.message)) {
    return {
      status: 409,
      body: {
        error: "NO_TRAJECTORY_ACTIONS",
        message: formatMsg(err.message),
      },
    };
  }
  return null;
}

export function formatRedactedDesktopCuaText(charLength: number): string {
  const safeLen = Number.isFinite(charLength) ? Math.max(0, Math.floor(charLength)) : 0;
  return `[redacted text, ${safeLen} chars]`;
}

export function formatRedactedDesktopCuaScript(charLength: number): string {
  const safeLen = Number.isFinite(charLength) ? Math.max(0, Math.floor(charLength)) : 0;
  return `[redacted script, ${safeLen} chars]`;
}

export function formatRedactedDesktopCuaInput(charLength: number): string {
  const safeLen = Number.isFinite(charLength) ? Math.max(0, Math.floor(charLength)) : 0;
  return `[redacted input, ${safeLen} chars]`;
}

export function scrubRawTextFromErrorMessage(message: string, rawText?: string): string {
  let safe = redactSecrets(message);
  if (typeof rawText === "string" && rawText.length > 0 && safe.includes(rawText)) {
    safe = safe.split(rawText).join(formatRedactedDesktopCuaText(rawText.length));
  }
  return safe;
}

export function scrubFlowInputsFromErrorMessage(
  message: string,
  inputs?: Record<string, unknown>,
): string {
  let safe = redactSecrets(message);
  if (!inputs) return safe;
  const secrets = Object.values(inputs)
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v))
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (safe.includes(secret)) {
      safe = safe.split(secret).join(formatRedactedDesktopCuaInput(secret.length));
    }
  }
  return safe;
}

/**
 * Summarizes a compiled `DesktopCuaFlowRecord` into compact metadata for list responses.
 */
export function summarizeDesktopCuaFlow(flow: DesktopCuaFlowRecord) {
  return {
    slug: flow.slug,
    version: flow.version,
    title: flow.title,
    ...(flow.description ? { description: flow.description } : {}),
    appId: flow.appId,
    platform: flow.platform,
    stepCount: flow.steps.length,
    inputKeys: flow.inputs.map((i) => i.key),
    assertionCount: flow.assertions.length,
    ...(flow.metadata ? { metadata: flow.metadata } : {}),
    ...(flow.path ? { path: flow.path } : {}),
  };
}

/**
 * Applies a single-point self-healing locator patch to an existing compiled desktop flow,
 * bumping `version++` and `metadata.healCount++` without modifying any other step.
 */
export function applyDesktopCuaFlowHealPatch(
  existing: DesktopCuaFlow,
  patch: {
    stepId?: string;
    stepIndex?: number;
    locators: DesktopCuaFlowLocator[];
  },
): {
  updatedFlow: DesktopCuaFlow;
  healedStepIndex: number;
  healedStepId: string;
} {
  const validatedLocators = patch.locators.map((loc) => DesktopCuaFlowLocatorSchema.parse(loc));
  if (validatedLocators.length === 0 || validatedLocators.length > 6) {
    throw new Error("INVALID_ARGUMENT: `locators` must contain 1..6 stable locators");
  }

  const hasStepId = typeof patch.stepId === "string" && patch.stepId.trim().length > 0;
  const hasStepIndex = typeof patch.stepIndex === "number" && Number.isInteger(patch.stepIndex);
  if (!hasStepId && !hasStepIndex) {
    throw new Error("INVALID_ARGUMENT: heal requires either `stepId` or `stepIndex`");
  }

  let targetIdx = -1;
  if (hasStepId) {
    const cleanId = patch.stepId!.trim();
    targetIdx = existing.steps.findIndex((s) => s.id === cleanId);
    if (targetIdx < 0) {
      throw new Error(
        `INVALID_ARGUMENT: Step "${cleanId}" not found in desktop flow "${existing.slug}"`,
      );
    }
    if (hasStepIndex && patch.stepIndex !== targetIdx) {
      throw new Error(
        `INVALID_ARGUMENT: stepId "${cleanId}" resolves to index ${targetIdx}, which conflicts with stepIndex ${patch.stepIndex}`,
      );
    }
  } else {
    targetIdx = patch.stepIndex!;
    if (targetIdx < 0 || targetIdx >= existing.steps.length) {
      throw new Error(
        `INVALID_ARGUMENT: stepIndex (${targetIdx}) out of bounds for flow "${existing.slug}" (${existing.steps.length} steps)`,
      );
    }
  }

  const targetStep = existing.steps[targetIdx]!;
  const updatedSteps = existing.steps.map((step, idx) =>
    idx === targetIdx ? { ...step, locators: validatedLocators } : step,
  );
  const now = Date.now();
  const updatedFlow = DesktopCuaFlowSchema.parse({
    ...existing,
    version: existing.version + 1,
    steps: updatedSteps,
    metadata: {
      ...existing.metadata,
      updatedAt: now,
      healCount: (existing.metadata?.healCount ?? 0) + 1,
      lastHealedStepId: targetStep.id,
    },
  });

  return {
    updatedFlow,
    healedStepIndex: targetIdx,
    healedStepId: targetStep.id,
  };
}

const DESKTOP_CUA_TEXT_TOOL_RE =
  /(?:^|[.:/]|__)(?:nous_computer_type_text|computer\.action)$/i;

const DESKTOP_CUA_SCRIPT_TOOL_RE =
  /(?:^|[.:/]|__)(?:nous_computer_script|computer\.script)$/i;

const DESKTOP_CUA_FLOW_TOOL_RE =
  /(?:^|[.:/]|__)(?:nous_computer_flow|computer\.flow_run|computer\.flow_compile)$/i;

export function isDesktopCuaTextInputToolName(toolName: string): boolean {
  return DESKTOP_CUA_TEXT_TOOL_RE.test(toolName.trim());
}

export function isDesktopCuaScriptToolName(toolName: string): boolean {
  return DESKTOP_CUA_SCRIPT_TOOL_RE.test(toolName.trim());
}

export function isDesktopCuaFlowToolName(toolName: string): boolean {
  return DESKTOP_CUA_FLOW_TOOL_RE.test(toolName.trim());
}

function redactDesktopCuaFieldsInRecord(
  record: Record<string, unknown>,
  opts: { redactText: boolean; redactScript: boolean; redactFlowInputs: boolean },
  depth = 0,
): Record<string, unknown> {
  if (depth > 4) return record;
  let mutated = false;
  const out: Record<string, unknown> = { ...record };

  if (opts.redactText && typeof out.text === "string") {
    out.text = formatRedactedDesktopCuaText(out.text.length);
    mutated = true;
  }

  if (opts.redactScript && typeof out.script === "string") {
    out.script = formatRedactedDesktopCuaScript(out.script.length);
    mutated = true;
  }

  if (
    opts.redactFlowInputs &&
    out.inputs &&
    typeof out.inputs === "object" &&
    !Array.isArray(out.inputs)
  ) {
    const rawInputs = out.inputs as Record<string, unknown>;
    const redactedInputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawInputs)) {
      const len = v === undefined || v === null ? 0 : String(v).length;
      redactedInputs[k] = formatRedactedDesktopCuaInput(len);
    }
    out.inputs = redactedInputs;
    mutated = true;
  }

  for (const nestedKey of ["arguments", "params"] as const) {
    const nested = out[nestedKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const redactedNested = redactDesktopCuaFieldsInRecord(
        nested as Record<string, unknown>,
        opts,
        depth + 1,
      );
      if (redactedNested !== nested) {
        out[nestedKey] = redactedNested;
        mutated = true;
      }
    } else if (
      typeof nested === "string" &&
      ((opts.redactText && nested.includes("text")) ||
        (opts.redactScript && nested.includes("script")) ||
        (opts.redactFlowInputs && nested.includes("inputs")))
    ) {
      try {
        const parsed = JSON.parse(nested) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const redactedNested = redactDesktopCuaFieldsInRecord(
            parsed as Record<string, unknown>,
            opts,
            depth + 1,
          );
          if (redactedNested !== parsed) {
            out[nestedKey] = JSON.stringify(redactedNested);
            mutated = true;
          }
        }
      } catch {
        // Ignore non-JSON string
      }
    }
  }

  return mutated ? out : record;
}

/**
 * Redacts raw `text` arguments for `nous_computer_type_text` / `computer.action`, raw `script`
 * bodies for `nous_computer_script` / `computer.script`, and runtime `inputs` values for
 * `nous_computer_flow` / `computer.flow_run` before persistence to SQLite
 * (`session_events` `tool_start.input` and `approval_req.rawInput`).
 */
export function sanitizeDesktopCuaToolInput(toolName: string, input: unknown): unknown {
  const redactText = isDesktopCuaTextInputToolName(toolName);
  const redactScript = isDesktopCuaScriptToolName(toolName);
  const redactFlowInputs = isDesktopCuaFlowToolName(toolName);
  if (!redactText && !redactScript && !redactFlowInputs) {
    return input;
  }
  const redactOpts = { redactText, redactScript, redactFlowInputs };
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const redacted = redactDesktopCuaFieldsInRecord(
          parsed as Record<string, unknown>,
          redactOpts,
        );
        return redacted !== parsed ? JSON.stringify(redacted) : input;
      }
    } catch {
      // Not JSON; fall through
    }
    return input;
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return redactDesktopCuaFieldsInRecord(input as Record<string, unknown>, redactOpts);
  }
  return input;
}

/**
 * Builds a compact, secret-redacted L2 approval summary for a Desktop CUA operation.
 */
export function buildDesktopCuaApprovalSummary(opts: {
  operation: DesktopCuaOperation;
  appId: string;
  windowTitle?: string;
  detail?: string;
}): string {
  const safeAppId = redactSecrets(opts.appId.trim() || "unknown");
  const safeTitle = opts.windowTitle
    ? redactSecrets(opts.windowTitle).replace(/[\r\n]+/g, " ").trim().slice(0, 120)
    : "";
  const base = safeTitle
    ? `Desktop CUA ${opts.operation} on ${safeAppId} (${safeTitle})`
    : `Desktop CUA ${opts.operation} on ${safeAppId}`;
  const detail = opts.detail ? redactSecrets(opts.detail).replace(/[\r\n]+/g, " ").trim() : "";
  return detail ? `${base} — ${detail}` : base;
}

export function parseOptionalBooleanQuery(
  raw: string | undefined,
  paramName: string,
): { ok: true; value: boolean | undefined } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1") {
    return { ok: true, value: true };
  }
  if (norm === "false" || norm === "0") {
    return { ok: true, value: false };
  }
  return {
    ok: false,
    message: `${paramName} query param must be true or false`,
  };
}
