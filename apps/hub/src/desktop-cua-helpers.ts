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

/** Default short TTL for Hub-side `allow_l1`-only Desktop CUA preflight cache (5 seconds). */
export const DESKTOP_CUA_PREFLIGHT_CACHE_DEFAULT_TTL_MS = 5_000;

/** Maximum bounded entries retained in `DesktopCuaPreflightCache`. */
export const DESKTOP_CUA_PREFLIGHT_CACHE_MAX_ENTRIES = 512;

/** Desktop CUA RPC errors that must immediately invalidate Hub preflight cache entries. */
export const DESKTOP_CUA_CACHE_INVALIDATING_ERRORS: ReadonlySet<DesktopCuaErrorCode> = new Set([
  "WINDOW_NOT_FOUND",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "DESKTOP_CUA_DISABLED",
]);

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

export interface NodeTransportSecurityInfo {
  remoteAddress?: string;
  isSecureTransport: boolean;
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
 * Determines whether a `/ws/node` WebSocket upgrade arrived over a secure transport
 * (loopback peer without cleartext reverse-proxy forwarding, direct TLS socket, or TLS proxy `wss`/`https`).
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

  const isSecureTransport =
    socketEncrypted ||
    headerIndicatesTls ||
    (isLoopbackRemoteAddress(effectiveRemote) && proto !== "http" && proto !== "ws");

  return {
    ...(effectiveRemote ? { remoteAddress: effectiveRemote } : {}),
    isSecureTransport,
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

interface DesktopCuaPreflightCacheEntry {
  nodeId: string;
  windowId: string;
  connectionGen: number;
  result: DesktopCuaPreflightResult;
  expiresAt: number;
}

/**
 * Short-TTL, strictly fail-closed Hub-side cache for `allow_l1` window-scoped `computer.preflight`
 * decisions. NEVER caches `require_l2`, `deny`, sensitive app categories, or `launch_app`.
 * Auto-invalidates on TTL expiry, node connection generation changes, explicit disconnect/reconnect,
 * or policy/window errors (`WINDOW_NOT_FOUND`, `APP_DENYLISTED`, `APP_NOT_ALLOWLISTED`,
 * `DESKTOP_CUA_DISABLED`). Node-side `DesktopCuaBridge` always re-evaluates local policy on every call.
 */
export class DesktopCuaPreflightCache {
  private readonly entries = new Map<string, DesktopCuaPreflightCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = Math.max(100, opts.ttlMs ?? DESKTOP_CUA_PREFLIGHT_CACHE_DEFAULT_TTL_MS);
    this.maxEntries = Math.max(1, opts.maxEntries ?? DESKTOP_CUA_PREFLIGHT_CACHE_MAX_ENTRIES);
  }

  private buildKey(nodeId: string, windowId: string, operation: DesktopCuaOperation): string {
    return `${nodeId}::${windowId}::${operation}`;
  }

  public get(
    nodeId: string,
    connectionGen: number,
    windowId: string,
    operation: DesktopCuaOperation,
    now = Date.now(),
  ): DesktopCuaPreflightResult | undefined {
    const key = this.buildKey(nodeId, windowId, operation);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now || entry.connectionGen !== connectionGen) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.result;
  }

  public set(
    nodeId: string,
    connectionGen: number,
    windowId: string,
    operation: DesktopCuaOperation,
    result: DesktopCuaPreflightResult,
    now = Date.now(),
  ): boolean {
    // Strict fail-closed eligibility: ONLY non-sensitive allow_l1 window decisions may be cached
    if (
      result.allowed !== true ||
      result.policyDecision !== "allow_l1" ||
      (result.app?.sensitiveCategory ?? "none") !== "none"
    ) {
      return false;
    }

    const key = this.buildKey(nodeId, windowId, operation);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      // Sweep expired entries first before LRU-evicting oldest entry
      for (const [k, existing] of this.entries.entries()) {
        if (existing.expiresAt <= now) {
          this.entries.delete(k);
        }
      }
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      nodeId,
      windowId,
      connectionGen,
      result,
      expiresAt: now + this.ttlMs,
    });
    return true;
  }

  public invalidateWindow(nodeId: string, windowId: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.nodeId === nodeId && entry.windowId === windowId) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public invalidateNode(nodeId: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.nodeId === nodeId) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public invalidateOnError(err: unknown, nodeId: string, windowId?: string): boolean {
    const code = extractDesktopCuaErrorCode(err);
    if (!code || !DESKTOP_CUA_CACHE_INVALIDATING_ERRORS.has(code)) {
      return false;
    }
    if (code === "DESKTOP_CUA_DISABLED" || !windowId) {
      this.invalidateNode(nodeId);
    } else {
      this.invalidateWindow(nodeId, windowId);
    }
    return true;
  }

  public clear(): void {
    this.entries.clear();
  }

  public size(): number {
    return this.entries.size;
  }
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
