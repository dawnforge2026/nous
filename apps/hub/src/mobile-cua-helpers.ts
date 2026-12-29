import type { ArtifactStore } from "@nous/core-engine";
import { KnowledgeGuardError, redactSecrets } from "@nous/knowledge";
import {
  MOBILE_CUA_JSONRPC_ERROR_CODES,
  MobileCuaErrorCodeSchema,
  MobileCuaFlowSchema,
  MobileCuaScreenshotResultSchema,
  type ArtifactRef,
  type MobileCuaDriverKind,
  type MobileCuaErrorCode,
  type MobileCuaFlow,
  type MobileCuaFlowLocator,
  type MobileCuaFlowRecord,
  type MobileCuaImageSize,
  type MobileCuaOperation,
  type MobileCuaPlatform,
  type MobileCuaPreflightResult,
  type MobileCuaScreenSize,
} from "@nous/protocol";
import { NodeRpcError } from "./desktop-cua-helpers.js";

/** Default ArtifactStore TTL for Mobile CUA screenshots (15 minutes). */
export const MOBILE_CUA_SCREENSHOT_ARTIFACT_TTL_MS = 900_000;

/** Default short TTL for Hub-side `allow_l1`-only Mobile CUA preflight cache (5 seconds). */
export const MOBILE_CUA_PREFLIGHT_CACHE_DEFAULT_TTL_MS = 5_000;

/** Maximum bounded entries retained in `MobileCuaPreflightCache`. */
export const MOBILE_CUA_PREFLIGHT_CACHE_MAX_ENTRIES = 512;

/** Defense-in-depth cap on decoded Mobile CUA screenshot payload size (4 MiB). */
export const MOBILE_CUA_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

/** Mobile CUA RPC errors that must immediately invalidate Hub preflight cache entries. */
export const MOBILE_CUA_CACHE_INVALIDATING_ERRORS: ReadonlySet<MobileCuaErrorCode> = new Set([
  "DEVICE_NOT_FOUND",
  "DEVICE_OFFLINE",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_DENYLISTED",
  "DEVICE_NOT_ALLOWLISTED",
  "REAL_DEVICE_NOT_ALLOWED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "MOBILE_CUA_DISABLED",
]);

/** Exhaustive HTTP status code mapping for all 17 MobileCuaErrorCode values. */
export const MOBILE_CUA_ERROR_HTTP_STATUS: Readonly<
  Record<MobileCuaErrorCode, 400 | 403 | 404 | 408 | 409 | 503>
> = {
  MOBILE_CUA_DISABLED: 403,
  DEVICE_DENYLISTED: 403,
  DEVICE_NOT_ALLOWLISTED: 403,
  REAL_DEVICE_NOT_ALLOWED: 403,
  APP_DENYLISTED: 403,
  APP_NOT_ALLOWLISTED: 403,
  PASSWORD_FIELD_BLOCKED: 403,
  INSECURE_TRANSPORT_BLOCKED: 403,
  INSECURE_DRIVER_URL_BLOCKED: 403,
  DEVICE_NOT_FOUND: 404,
  DEVICE_OFFLINE: 409,
  DEVICE_UNAUTHORIZED: 409,
  STALE_ELEMENT_REF: 409,
  UNSUPPORTED_ACTION: 400,
  SCRIPT_MAX_OPS_EXCEEDED: 400,
  SCRIPT_TIMEOUT: 408,
  DRIVER_UNAVAILABLE: 503,
};

const JSONRPC_CODE_TO_MOBILE_CUA_ERROR = new Map<number, MobileCuaErrorCode>(
  (Object.entries(MOBILE_CUA_JSONRPC_ERROR_CODES) as Array<[MobileCuaErrorCode, number]>).map(
    ([code, rpcCode]) => [rpcCode, code],
  ),
);

export interface MobileCuaMaterializedScreenshot {
  nodeId: string;
  screenshotId: string;
  deviceId: string;
  platform: MobileCuaPlatform;
  foregroundApp?: string;
  artifact: ArtifactRef;
  artifactId: string;
  mime: string;
  mimeType: "image/jpeg" | "image/png";
  byteSize: number;
  sha256: string;
  filename: string;
  downloadUrl: string;
  expiresAt: number | null;
  imageSizePx?: MobileCuaImageSize;
  screenSize?: MobileCuaScreenSize;
  driverUsed: MobileCuaDriverKind;
}

/**
 * Structured Hub-side Mobile CUA error carrying a protocol `MobileCuaErrorCode`.
 */
export class MobileCuaHubError extends Error {
  public readonly code: MobileCuaErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: MobileCuaErrorCode, message?: string, details?: Record<string, unknown>) {
    const raw = message?.trim() || code;
    const formatted =
      raw.startsWith(`${code}:`) || raw.startsWith(`[${code}]`) ? raw : `${code}: ${raw}`;
    super(formatted);
    this.name = "MobileCuaHubError";
    this.code = code;
    this.details = details;
  }
}

export function extractMobileCuaErrorCode(err: unknown): MobileCuaErrorCode | null {
  if (err instanceof MobileCuaHubError) {
    return err.code;
  }
  if (err instanceof NodeRpcError) {
    const fromData = err.rpcData?.errorCode;
    if (typeof fromData === "string") {
      const parsed = MobileCuaErrorCodeSchema.safeParse(fromData.trim());
      if (parsed.success) return parsed.data;
    }
  }
  if (err && typeof err === "object" && "code" in err) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === "string") {
      const parsed = MobileCuaErrorCodeSchema.safeParse(rawCode.trim());
      if (parsed.success) return parsed.data;
    }
  }
  if (err instanceof Error) {
    const msg = err.message;
    const bracketMatch = /^\[([A-Z0-9_]+)\]/.exec(msg.trim());
    if (bracketMatch?.[1]) {
      const parsed = MobileCuaErrorCodeSchema.safeParse(bracketMatch[1]);
      if (parsed.success) return parsed.data;
    }
    const colonMatch = /^([A-Z0-9_]+):/.exec(msg.trim());
    if (colonMatch?.[1]) {
      const parsed = MobileCuaErrorCodeSchema.safeParse(colonMatch[1]);
      if (parsed.success) return parsed.data;
    }
    for (const code of MobileCuaErrorCodeSchema.options) {
      if (new RegExp(`\\b${code}\\b`).test(msg)) {
        return code;
      }
    }
  }
  if (err instanceof NodeRpcError && typeof err.rpcCode === "number") {
    const mapped = JSONRPC_CODE_TO_MOBILE_CUA_ERROR.get(err.rpcCode);
    if (mapped) return mapped;
  }
  return null;
}

export function formatRedactedMobileCuaText(charLength: number): string {
  const safeLen = Number.isFinite(charLength) ? Math.max(0, Math.floor(charLength)) : 0;
  return `[redacted text, ${safeLen} chars]`;
}

export function formatRedactedMobileCuaScript(charLength: number): string {
  const safeLen = Number.isFinite(charLength) ? Math.max(0, Math.floor(charLength)) : 0;
  return `[redacted script, ${safeLen} chars]`;
}

export function formatRedactedMobileCuaInput(charLength: number): string {
  const safeLen = Number.isFinite(charLength) ? Math.max(0, Math.floor(charLength)) : 0;
  return `[redacted input, ${safeLen} chars]`;
}

export function scrubRawMobileTextFromErrorMessage(message: string, rawText?: string): string {
  let safe = redactSecrets(message);
  if (typeof rawText === "string" && rawText.length > 0 && safe.includes(rawText)) {
    safe = safe.split(rawText).join(formatRedactedMobileCuaText(rawText.length));
  }
  return safe;
}

export function scrubMobileFlowInputsFromErrorMessage(
  message: string,
  rawInputs?: Record<string, unknown>,
): string {
  let safe = redactSecrets(message);
  if (!rawInputs) return safe;
  const secrets = Object.values(rawInputs)
    .map((v) => (v === undefined || v === null ? "" : String(v)))
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const s of secrets) {
    if (safe.includes(s)) {
      safe = safe.split(s).join(formatRedactedMobileCuaInput(s.length));
    }
  }
  return safe;
}

export interface MobileCuaFlowSummary {
  slug: string;
  version: number;
  title: string;
  description?: string;
  platform: string;
  appId?: string;
  inputCount: number;
  stepCount: number;
  assertionCount: number;
  healCount: number;
  path?: string;
}

export function summarizeMobileCuaFlow(flow: MobileCuaFlowRecord): MobileCuaFlowSummary {
  return {
    slug: flow.slug,
    version: flow.version,
    title: flow.title,
    ...(flow.description ? { description: flow.description } : {}),
    platform: flow.platform,
    ...(flow.appId ? { appId: flow.appId } : {}),
    inputCount: flow.inputs.length,
    stepCount: flow.steps.length,
    assertionCount: flow.assertions.length,
    healCount: flow.metadata?.healCount ?? 0,
    ...(flow.path ? { path: flow.path } : {}),
  };
}

/**
 * Applies a single-point locator patch to one targeted step of an existing `MobileCuaFlow`,
 * bumping `version++` and `metadata.healCount++` while preserving all other steps untouched.
 */
export function applyMobileCuaFlowHealPatch(
  existing: MobileCuaFlowRecord,
  patch: {
    stepId?: string;
    stepIndex?: number;
    locators: MobileCuaFlowLocator[];
  },
): {
  updatedFlow: MobileCuaFlow;
  healedStepIndex: number;
  healedStepId: string;
} {
  let idx = -1;
  if (patch.stepId !== undefined && patch.stepId.trim().length > 0) {
    const targetId = patch.stepId.trim();
    idx = existing.steps.findIndex((s) => s.id === targetId);
    if (idx < 0) {
      throw new Error(`INVALID_ARGUMENT: Step "${targetId}" not found in mobile flow "${existing.slug}"`);
    }
    if (patch.stepIndex !== undefined && patch.stepIndex !== idx) {
      throw new Error(
        `INVALID_ARGUMENT: stepId "${targetId}" is at index ${idx}, conflicting with stepIndex ${patch.stepIndex}`,
      );
    }
  } else if (patch.stepIndex !== undefined) {
    if (patch.stepIndex < 0 || patch.stepIndex >= existing.steps.length) {
      throw new Error(
        `INVALID_ARGUMENT: stepIndex ${patch.stepIndex} out of bounds for mobile flow "${existing.slug}" (${existing.steps.length} steps)`,
      );
    }
    idx = patch.stepIndex;
  } else {
    throw new Error("INVALID_ARGUMENT: Either `stepId` or `stepIndex` must be provided for heal");
  }

  const targetStep = existing.steps[idx]!;
  const nextSteps = existing.steps.map((s, i) =>
    i === idx ? { ...s, locators: patch.locators } : s,
  );
  const now = Date.now();
  const nextFlow = MobileCuaFlowSchema.parse({
    slug: existing.slug,
    version: existing.version + 1,
    title: existing.title,
    ...(existing.description !== undefined ? { description: existing.description } : {}),
    platform: existing.platform,
    ...(existing.appId !== undefined ? { appId: existing.appId } : {}),
    inputs: existing.inputs,
    steps: nextSteps,
    assertions: existing.assertions,
    metadata: {
      ...(existing.metadata ?? {}),
      updatedAt: now,
      healCount: (existing.metadata?.healCount ?? 0) + 1,
      lastHealedStepId: targetStep.id,
    },
  });

  return {
    updatedFlow: nextFlow,
    healedStepIndex: idx,
    healedStepId: targetStep.id,
  };
}

export function classifyMobileCuaError(
  err: unknown,
  opts?: {
    isNodeNotConnected?: (e: unknown) => boolean;
    asGuardrailError?: (e: unknown) => { code: string; message: string } | null;
    rawSensitiveText?: string;
  },
): {
  status: 400 | 403 | 404 | 408 | 409 | 503;
  body: { error: string; message: string };
} | null {
  const formatMsg = (raw: string): string =>
    scrubRawMobileTextFromErrorMessage(raw, opts?.rawSensitiveText);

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
  const cuaCode = extractMobileCuaErrorCode(err);
  if (cuaCode) {
    return {
      status: MOBILE_CUA_ERROR_HTTP_STATUS[cuaCode],
      body: {
        error: cuaCode,
        message: formatMsg(err instanceof Error ? err.message : cuaCode),
      },
    };
  }
  if (err instanceof KnowledgeGuardError) {
    const status =
      err.code === "MOBILE_FLOW_NOT_FOUND"
        ? 404
        : err.code === "MOBILE_FLOW_VERSION_CONFLICT"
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
  if (err instanceof Error && /^(?:INVALID_ARGUMENT|NO_TRAJECTORY_ACTIONS)\b/.test(err.message)) {
    return {
      status: 400,
      body: {
        error: err.message.startsWith("NO_TRAJECTORY_ACTIONS")
          ? "NO_TRAJECTORY_ACTIONS"
          : "INVALID_REQUEST",
        message: formatMsg(err.message),
      },
    };
  }
  return null;
}

export function buildMobileCuaApprovalSummary(opts: {
  operation: MobileCuaOperation;
  deviceId: string;
  platform?: MobileCuaPlatform;
  kind?: string;
  foregroundApp?: string;
  detail?: string;
}): string {
  const platTag = opts.platform
    ? opts.kind
      ? `${opts.platform}/${opts.kind}`
      : opts.platform
    : "mobile";
  const fgPart = opts.foregroundApp ? ` [app=${redactSecrets(opts.foregroundApp)}]` : "";
  const detailPart = opts.detail ? `: ${redactSecrets(opts.detail)}` : "";
  return `Mobile CUA ${opts.operation} on ${platTag} device "${opts.deviceId}"${fgPart}${detailPart}`;
}

const MOBILE_CUA_ACT_TOOL_RE = /(?:^|[.:/]|__)(?:nous_mobile_act|mobile\.action)$/i;
const MOBILE_CUA_SCRIPT_TOOL_RE = /(?:^|[.:/]|__)(?:nous_mobile_script|mobile\.script)$/i;
const MOBILE_CUA_FLOW_TOOL_RE = /(?:^|[.:/]|__)(?:nous_mobile_flow|mobile\.flow_run)$/i;

export function isMobileCuaActToolName(toolName: string): boolean {
  return MOBILE_CUA_ACT_TOOL_RE.test(toolName.trim());
}

export function isMobileCuaScriptToolName(toolName: string): boolean {
  return MOBILE_CUA_SCRIPT_TOOL_RE.test(toolName.trim());
}

export function isMobileCuaFlowToolName(toolName: string): boolean {
  return MOBILE_CUA_FLOW_TOOL_RE.test(toolName.trim());
}

function redactMobileCuaFieldsInRecord(
  record: Record<string, unknown>,
  opts: { redactText: boolean; redactScript: boolean; redactFlowInputs: boolean },
  depth = 0,
): Record<string, unknown> {
  if (depth > 4) return record;
  let mutated = false;
  const out: Record<string, unknown> = { ...record };

  if (opts.redactText && typeof out.text === "string") {
    out.text = formatRedactedMobileCuaText(out.text.length);
    mutated = true;
  }
  if (opts.redactScript && typeof out.script === "string") {
    out.script = formatRedactedMobileCuaScript(out.script.length);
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
      redactedInputs[k] = formatRedactedMobileCuaInput(len);
    }
    out.inputs = redactedInputs;
    mutated = true;
  }

  for (const nestedKey of ["arguments", "params"] as const) {
    const nested = out[nestedKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const redactedNested = redactMobileCuaFieldsInRecord(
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
          const redactedNested = redactMobileCuaFieldsInRecord(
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
 * Redacts raw `text` in `nous_mobile_act` / `mobile.action`, raw `script` in
 * `nous_mobile_script` / `mobile.script`, and runtime `inputs` values in
 * `nous_mobile_flow` / `mobile.flow_run` before persistence to SQLite (`session_events`
 * and `approval_req.rawInput`).
 */
export function sanitizeMobileCuaToolInput(toolName: string, input: unknown): unknown {
  const redactText = isMobileCuaActToolName(toolName);
  const redactScript = isMobileCuaScriptToolName(toolName);
  const redactFlowInputs = isMobileCuaFlowToolName(toolName);
  if (!redactText && !redactScript && !redactFlowInputs) {
    return input;
  }
  const redactOpts = { redactText, redactScript, redactFlowInputs };
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const redacted = redactMobileCuaFieldsInRecord(
          parsed as Record<string, unknown>,
          redactOpts,
        );
        return redacted !== parsed ? JSON.stringify(redacted) : input;
      }
    } catch {
      // Not JSON
    }
    return input;
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return redactMobileCuaFieldsInRecord(input as Record<string, unknown>, redactOpts);
  }
  return input;
}

/**
 * Persists a Mobile CUA screenshot binary in Hub `ArtifactStore` with 15-minute TTL
 * and returns compact metadata + `ArtifactRef` (zero raw `base64`).
 */
export function materializeMobileCuaScreenshot(
  artifacts: ArtifactStore,
  defaultBaseUrl: string,
  rawResult: unknown,
  opts: { nodeId: string; sessionId?: string; baseUrl?: string; ttlMs?: number },
): MobileCuaMaterializedScreenshot {
  const parsed = MobileCuaScreenshotResultSchema.parse(rawResult);
  const data = Buffer.from(parsed.base64, "base64");
  if (data.byteLength > MOBILE_CUA_MAX_SCREENSHOT_BYTES) {
    throw new Error(
      `INVALID_ARGUMENT: Mobile CUA screenshot payload (${data.byteLength} bytes) exceeds ${MOBILE_CUA_MAX_SCREENSHOT_BYTES} byte limit`,
    );
  }
  const ttlMs = opts.ttlMs ?? MOBILE_CUA_SCREENSHOT_ARTIFACT_TTL_MS;
  const stored = artifacts.put({
    data,
    mimeType: parsed.mimeType,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ttlMs,
  });
  const token = artifacts.signToken(stored.id, ttlMs);
  const effectiveBaseUrl = (opts.baseUrl ?? defaultBaseUrl).replace(/\/+$/, "");
  const ext = parsed.mimeType === "image/png" ? "png" : "jpg";
  const filename = `mobile-cua-${stored.id.slice(-8)}.${ext}`;
  const downloadUrl = `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;
  const artifactRef: ArtifactRef = {
    artifactId: stored.id,
    mime: stored.mimeType,
    byteSize: stored.byteSize,
    sha256: stored.sha256,
    filename,
    downloadUrl,
  };
  return {
    nodeId: opts.nodeId,
    screenshotId: parsed.screenshotId,
    deviceId: parsed.deviceId,
    platform: parsed.platform,
    ...(parsed.foregroundApp ? { foregroundApp: parsed.foregroundApp } : {}),
    artifact: artifactRef,
    artifactId: artifactRef.artifactId,
    mime: artifactRef.mime,
    mimeType: parsed.mimeType,
    byteSize: stored.byteSize,
    sha256: stored.sha256,
    filename,
    downloadUrl,
    expiresAt: stored.expiresAt,
    ...(parsed.imageSizePx ? { imageSizePx: parsed.imageSizePx } : {}),
    ...(parsed.screenSize ? { screenSize: parsed.screenSize } : {}),
    driverUsed: parsed.driverUsed,
  };
}

interface MobileCuaPreflightCacheEntry {
  nodeId: string;
  deviceId: string;
  connectionGen: number;
  result: MobileCuaPreflightResult;
  expiresAt: number;
}

/**
 * Short-TTL, strictly fail-closed Hub-side cache for `allow_l1` device-scoped `mobile.preflight`
 * decisions. NEVER caches `require_l2`, `deny`, sensitive categories, or real devices with
 * sensitive foreground apps. Auto-invalidates on TTL expiry, `connectionGen` change, node
 * disconnect/reconnect, or device/app/policy errors.
 */
export class MobileCuaPreflightCache {
  private readonly entries = new Map<string, MobileCuaPreflightCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = Math.max(100, opts.ttlMs ?? MOBILE_CUA_PREFLIGHT_CACHE_DEFAULT_TTL_MS);
    this.maxEntries = Math.max(1, opts.maxEntries ?? MOBILE_CUA_PREFLIGHT_CACHE_MAX_ENTRIES);
  }

  private buildKey(nodeId: string, deviceId: string, operation: MobileCuaOperation): string {
    return `${nodeId}::${deviceId.trim().toLowerCase()}::${operation}`;
  }

  public get(
    nodeId: string,
    connectionGen: number,
    deviceId: string,
    operation: MobileCuaOperation,
    now = Date.now(),
  ): MobileCuaPreflightResult | undefined {
    const key = this.buildKey(nodeId, deviceId, operation);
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
    deviceId: string,
    operation: MobileCuaOperation,
    result: MobileCuaPreflightResult,
    now = Date.now(),
  ): boolean {
    const sensitiveCat = result.sensitiveCategory ?? result.device?.foregroundSensitiveCategory ?? "none";
    if (
      result.allowed !== true ||
      result.policyDecision !== "allow_l1" ||
      sensitiveCat !== "none" ||
      result.denyAllowSession === true
    ) {
      return false;
    }

    const key = this.buildKey(nodeId, deviceId, operation);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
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
      deviceId: deviceId.trim().toLowerCase(),
      connectionGen,
      result,
      expiresAt: now + this.ttlMs,
    });
    return true;
  }

  public invalidateDevice(nodeId: string, deviceId: string): number {
    const norm = deviceId.trim().toLowerCase();
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.nodeId === nodeId && entry.deviceId === norm) {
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

  public invalidateOnError(err: unknown, nodeId: string, deviceId?: string): boolean {
    const code = extractMobileCuaErrorCode(err);
    if (!code || !MOBILE_CUA_CACHE_INVALIDATING_ERRORS.has(code)) {
      return false;
    }
    if (code === "MOBILE_CUA_DISABLED" || !deviceId) {
      this.invalidateNode(nodeId);
    } else {
      this.invalidateDevice(nodeId, deviceId);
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
