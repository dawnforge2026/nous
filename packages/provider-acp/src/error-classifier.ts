import {
  DEFAULT_RETRYABLE_FAILOVER_CLASSES,
  MAX_ERROR_PARTIAL_TEXT_CHARS,
  NON_FAILOVER_ERROR_CLASSES,
  type FailoverErrorClass,
} from "@nous/protocol";
import { redactExtensionString } from "./acp-extensions.js";

export interface ClassifiedProviderError {
  errorClass: FailoverErrorClass;
  retryableForFailover: boolean;
  retryAfterMs?: number;
  summary: string;
  httpStatus?: number;
  rpcCode?: number;
}

export interface ClassifyProviderErrorContext {
  stderr?: string;
  aborted?: boolean;
  exitCode?: number | null;
  signalCode?: string | null;
  provider?: string;
  httpStatus?: number;
  rpcCode?: number;
}

const RETRYABLE_CLASS_SET: ReadonlySet<FailoverErrorClass> = new Set(
  DEFAULT_RETRYABLE_FAILOVER_CLASSES,
);

const MAX_SUMMARY_CHARS = 768;
const PARTIAL_TEXT_TRUNCATED_SUFFIX = "\n\n…[truncated]";

/**
 * Redacts inline secrets and bounds already-streamed assistant prose attached to terminal
 * `error` events so `partialText` stays within protocol limits and never leaks credentials.
 */
export function sanitizeErrorPartialText(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const redacted = redactExtensionString(raw);
  if (redacted.trim().length === 0) return undefined;
  if (redacted.length <= MAX_ERROR_PARTIAL_TEXT_CHARS) {
    return redacted;
  }
  const headBudget = Math.max(0, MAX_ERROR_PARTIAL_TEXT_CHARS - PARTIAL_TEXT_TRUNCATED_SUFFIX.length);
  return `${redacted.slice(0, headBudget)}${PARTIAL_TEXT_TRUNCATED_SUFFIX}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value)) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function extractNumericField(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const n = readFiniteNumber(obj[key]);
    if (n !== undefined) return n;
  }
  return undefined;
}

function extractErrorTextParts(err: unknown): {
  name: string;
  message: string;
  stringCode?: string;
  httpStatus?: number;
  rpcCode?: number;
  retryAfterMs?: number;
} {
  if (typeof err === "string") {
    return { name: "Error", message: err };
  }
  const rec = asRecord(err);
  if (!rec) {
    return { name: "Error", message: String(err ?? "") };
  }

  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "Error";
  const parts: string[] = [];
  if (typeof rec.message === "string" && rec.message.trim()) {
    parts.push(rec.message.trim());
  }

  const dataRec = asRecord(rec.data);
  const responseRec = asRecord(rec.response);
  const causeRec = asRecord(rec.cause);
  const errorRec = asRecord(rec.error);

  if (typeof rec.data === "string" && rec.data.trim()) {
    parts.push(rec.data.trim());
  }

  for (const nested of [dataRec, errorRec, causeRec]) {
    if (!nested) continue;
    for (const key of ["message", "details", "detail", "reason", "error"] as const) {
      const val = nested[key];
      if (typeof val === "string" && val.trim()) {
        const text = val.trim();
        if (!parts.includes(text)) parts.push(text);
      }
    }
  }

  let stringCode: string | undefined;
  for (const candidate of [rec.code, dataRec?.code, errorRec?.code, causeRec?.code, rec.errorCode]) {
    if (typeof candidate === "string" && candidate.trim()) {
      stringCode = candidate.trim();
      break;
    }
  }

  let httpStatus =
    extractNumericField(rec, ["status", "statusCode", "httpStatus", "http_status"]) ??
    extractNumericField(responseRec, ["status", "statusCode"]) ??
    extractNumericField(dataRec, ["status", "statusCode", "httpStatus", "http_status"]) ??
    extractNumericField(errorRec, ["status", "statusCode"]) ??
    extractNumericField(causeRec, ["status", "statusCode"]);
  if (httpStatus !== undefined && (httpStatus < 100 || httpStatus > 599)) {
    httpStatus = undefined;
  }

  let rpcCode =
    extractNumericField(rec, ["rpcCode"]) ??
    (typeof rec.code === "number" && rec.code <= -32000 && rec.code >= -33000 ? rec.code : undefined) ??
    (typeof errorRec?.code === "number" && errorRec.code <= -32000 && errorRec.code >= -33000
      ? errorRec.code
      : undefined) ??
    (typeof dataRec?.rpcCode === "number" ? dataRec.rpcCode : undefined);

  // Extract structured retryAfterMs / retry-after header if present
  let retryAfterMs: number | undefined;
  const rawRetryMs =
    extractNumericField(rec, ["retryAfterMs", "retry_after_ms"]) ??
    extractNumericField(dataRec, ["retryAfterMs", "retry_after_ms"]) ??
    extractNumericField(errorRec, ["retryAfterMs", "retry_after_ms"]);
  if (rawRetryMs !== undefined && rawRetryMs >= 0) {
    retryAfterMs = Math.trunc(rawRetryMs);
  } else {
    const rawRetrySec =
      extractNumericField(rec, ["retryAfter", "retry_after"]) ??
      extractNumericField(dataRec, ["retryAfter", "retry_after"]) ??
      extractNumericField(errorRec, ["retryAfter", "retry_after"]);
    if (rawRetrySec !== undefined && rawRetrySec >= 0) {
      retryAfterMs = Math.trunc(rawRetrySec * 1000);
    } else {
      const headersRec = asRecord(responseRec?.headers) ?? asRecord(rec.headers);
      if (headersRec) {
        const ra = headersRec["retry-after"] ?? headersRec["Retry-After"];
        const parsedSec = readFiniteNumber(ra);
        if (parsedSec !== undefined && parsedSec >= 0) {
          retryAfterMs = Math.trunc(parsedSec * 1000);
        }
      }
    }
  }

  return {
    name,
    message: parts.join(" | ") || String(err),
    ...(stringCode ? { stringCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus: Math.trunc(httpStatus) } : {}),
    ...(rpcCode !== undefined ? { rpcCode: Math.trunc(rpcCode) } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function extractHttpStatusFromText(text: string): number | undefined {
  const patterns = [
    /\b(?:http|status(?:\s*code)?)\s*[:=#]?\s*(400|401|402|403|404|408|422|429|500|502|503|504|529)\b/i,
    /[\[(]\s*(400|401|402|403|404|408|422|429|500|502|503|504|529)\s*[\])]/,
    /\b(429)\s+too\s+many\s+requests\b/i,
    /\b(401)\s+unauthorized\b/i,
    /\b(403)\s+forbidden\b/i,
    /\b(500)\s+internal\s+server\s+error\b/i,
    /\b(502)\s+bad\s+gateway\b/i,
    /\b(503)\s+service\s+unavailable\b/i,
    /\b(504)\s+gateway\s+time[- ]?out\b/i,
    /\b(529)\s+overloaded\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      return Number.parseInt(m[1], 10);
    }
  }
  return undefined;
}

function extractRpcCodeFromText(text: string): number | undefined {
  const m = /\b(?:json[- ]?rpc|rpc|error)\s*(?:code)?\s*[:=#]?\s*(-32[0-9]{3})\b/i.exec(text);
  if (m?.[1]) {
    return Number.parseInt(m[1], 10);
  }
  return undefined;
}

function extractRetryAfterMsFromText(text: string): number | undefined {
  const msMatch =
    /\b(?:retry[- ]?after|try\s+again\s+in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?)\b/i.exec(
      text,
    );
  if (msMatch?.[1]) {
    const v = Number(msMatch[1]);
    if (Number.isFinite(v) && v >= 0) return Math.trunc(v);
  }
  const minMatch =
    /\b(?:retry[- ]?after|try\s+again\s+in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?)\b/i.exec(
      text,
    );
  if (minMatch?.[1]) {
    const v = Number(minMatch[1]);
    if (Number.isFinite(v) && v >= 0) return Math.trunc(v * 60_000);
  }
  const explicitSecMatch =
    /\b(?:retry[- ]?after|try\s+again\s+in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?)\b/i.exec(
      text,
    );
  if (explicitSecMatch?.[1]) {
    const v = Number(explicitSecMatch[1]);
    if (Number.isFinite(v) && v >= 0) return Math.trunc(v * 1000);
  }
  const bareSecMatch =
    /\b(?:retry[- ]?after|try\s+again\s+in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)(?!\s*(?:ms|milliseconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b)\b/i.exec(
      text,
    );
  if (bareSecMatch?.[1]) {
    const v = Number(bareSecMatch[1]);
    if (Number.isFinite(v) && v >= 0) return Math.trunc(v * 1000);
  }
  return undefined;
}

function buildSummary(rawMessage: string, fallbackLabel: string): string {
  const cleaned = redactExtensionString(rawMessage).replace(/\s+/g, " ").trim();
  const base = cleaned || fallbackLabel;
  return base.length <= MAX_SUMMARY_CHARS ? base : `${base.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

const AGY_VERIFICATION_SENTINEL_HEADER_RE = /^⚠\s*Verification Required\b/i;
const AGY_VERIFICATION_BOILERPLATE_LINE_RE =
  /^(?:verify\s+your\s+account(?:\s+to\s+continue)?\.?|please\s+verify\s+your\s+account.*|verification\s+required.*|https?:\/\/\S+|http\s*403\b.*|error\s*403\b.*|continue\b.*)$/i;

/**
 * Detects `agy-acp`'s swallowed-HTTP-403 sentinel output (`"\n⚠ Verification Required\n"` and
 * optional short verification boilerplate without a substantive assistant response body).
 * Returns `false` when the assistant produced a substantive answer after or around the banner.
 */
export function isAgyVerificationRequiredSentinel(finalText: string | undefined | null): boolean {
  if (typeof finalText !== "string") return false;
  const trimmed = finalText.trim();
  if (!trimmed || !AGY_VERIFICATION_SENTINEL_HEADER_RE.test(trimmed)) {
    return false;
  }
  const rest = trimmed.replace(AGY_VERIFICATION_SENTINEL_HEADER_RE, "").replace(/^[\s:：—–-]+/, "").trim();
  if (!rest) return true;
  // Reject if substantive content (code fences, long prose, or >3 non-boilerplate lines) follows
  if (rest.includes("```") || rest.length > 240) return false;
  const lines = rest
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 3) return false;
  return lines.every((line) => AGY_VERIFICATION_BOILERPLATE_LINE_RE.test(line));
}

/**
 * Pure, deterministic provider/ACP error classifier mapping HTTP status codes,
 * ACP JSON-RPC error codes, stderr/error text patterns, and abort/permission signals
 * into canonical failover classes.
 */
export function classifyProviderError(
  err: unknown,
  ctx?: ClassifyProviderErrorContext,
): ClassifiedProviderError {
  // Honor already-classified AcpTurnError metadata if attached
  const existing = asRecord(err)?.classified as ClassifiedProviderError | undefined;
  if (existing && typeof existing.errorClass === "string" && typeof existing.retryableForFailover === "boolean") {
    return existing;
  }

  const parsed = extractErrorTextParts(err);
  const stderr = typeof ctx?.stderr === "string" ? ctx.stderr.trim() : "";
  const combinedText = [parsed.stringCode, parsed.message, stderr].filter(Boolean).join(" | ");
  const httpStatus = ctx?.httpStatus ?? parsed.httpStatus ?? extractHttpStatusFromText(combinedText);
  const rpcCode = ctx?.rpcCode ?? parsed.rpcCode ?? extractRpcCodeFromText(combinedText);
  const retryAfterMs = parsed.retryAfterMs ?? extractRetryAfterMsFromText(combinedText);

  const finalize = (errorClass: FailoverErrorClass, fallbackLabel: string): ClassifiedProviderError => {
    const retryableForFailover =
      !NON_FAILOVER_ERROR_CLASSES.has(errorClass) && RETRYABLE_CLASS_SET.has(errorClass);
    return {
      errorClass,
      retryableForFailover,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      summary: buildSummary(parsed.message || stderr, fallbackLabel),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(rpcCode !== undefined ? { rpcCode } : {}),
    };
  };

  // 1. User abort / cancellation — NEVER failover
  if (
    ctx?.aborted === true ||
    parsed.name === "AbortError" ||
    rpcCode === -32800 ||
    /\b(?:user[_\s-]?abort(?:ed)?|aborted\s+by\s+user|turn\s+aborted|cancel(?:led|ed)\s+by\s+user|session\s+cancel(?:led|ed)|operation\s+was\s+aborted|request\s+cancel(?:led|ed)|ACP\s+cancel\s+grace\s+timeout)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("user_abort", "Turn aborted by user");
  }

  // 2. Policy blocked / safety guardrails — NEVER failover
  if (
    /\b(?:policy[_\s-]?blocked|blocked\s+by\s+policy|guardrail|read[- ]only\s+l0|l0\s+policy|sandbox\s+denied|content[_\s-]?policy[_\s-]?violation|safety[_\s-]?filter|blocked\s+by\s+(?:content|safety)\s+filter|allowedRoots\s+violation)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("policy_blocked", "Blocked by execution policy");
  }

  // 3. Quota exhausted (check before 403/rate_limit so billing/credit/quota 403s failover cleanly)
  const hasQuotaSignal =
    httpStatus === 402 ||
    /\b(?:quota[_\s-]?exhausted|insufficient[_\s-]?quota|exceeded\s+your\s+current\s+quota|quota\s+exceeded|out\s+of\s+credits?|credit\s+balance\s+is\s+too\s+low|billing\s+(?:hard\s+)?limit|usage\s+limit\s+reached|monthly\s+(?:usage\s+)?limit|daily\s+(?:usage\s+)?limit|plan\s+limit\s+reached|tokens?\s+quota\s+exceeded)\b/i.test(
      combinedText,
    );
  const hasRateLimitSignal =
    httpStatus === 429 ||
    /\b(?:rate[_\s-]?limit(?:ed|s)?|too\s+many\s+requests|throttl(?:ed|ing)|requests?\s+per\s+minute|tokens?\s+per\s+minute|\bRPM\b|\bTPM\b)\b/i.test(
      combinedText,
    );

  if (hasQuotaSignal && !hasRateLimitSignal) {
    return finalize("quota_exhausted", "Provider quota exhausted");
  }
  if (/\bRESOURCE_EXHAUSTED\b/i.test(combinedText)) {
    return hasRateLimitSignal
      ? finalize("rate_limit", "Provider rate limit exceeded")
      : finalize("quota_exhausted", "Provider quota exhausted");
  }

  // 4. Rate limit (HTTP 429 / throttling)
  if (hasRateLimitSignal) {
    return finalize("rate_limit", "Provider rate limit exceeded (HTTP 429)");
  }
  if (hasQuotaSignal) {
    return finalize("quota_exhausted", "Provider quota exhausted");
  }

  // 5. Auth expired / unauthenticated (HTTP 401 or explicit expired token / login or account verification required)
  const hasAuthExpiredSignal =
    httpStatus === 401 ||
    /\b(?:auth[_\s-]?expired|authentication[_\s-]?(?:error|required)|invalid[_\s-]?api[_\s-]?key|api\s+key\s+(?:expired|invalid|revoked)|token[_\s-]?expired|oauth[_\s-]?(?:expired|invalid|revoked)|credentials?\s+(?:expired|invalid)|reauth[_\s-]?required|re-?authenticate|unauthenticated|unauthorized|not\s+(?:logged\s+in|authenticated)|login\s+required|sign\s+in\s+required|session\s+expired|verification[_\s-]?required|verify\s+your\s+account(?:\s+to\s+continue)?|agy_verification_required)\b/i.test(
      combinedText,
    );
  if (hasAuthExpiredSignal) {
    return finalize("auth_expired", "Provider authentication expired");
  }

  // 6. Permission denied (HTTP 403 non-auth/non-quota, approval rejected, EACCES/EPERM) — NEVER failover
  if (
    httpStatus === 403 ||
    parsed.stringCode === "EACCES" ||
    parsed.stringCode === "EPERM" ||
    /\b(?:permission[_\s-]?denied|permission\s+rejected|approval\s+(?:rejected|denied)|rejected\s+by\s+user|denied\s+by\s+user|access\s+denied|forbidden|EACCES|EPERM)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("permission_denied", "Permission denied");
  }

  // 7. Invalid request (HTTP 400/404/422, JSON-RPC -32600/-32601/-32602) — NEVER failover
  if (
    httpStatus === 400 ||
    httpStatus === 404 ||
    httpStatus === 422 ||
    rpcCode === -32600 ||
    rpcCode === -32601 ||
    rpcCode === -32602 ||
    /\b(?:invalid[_\s-]?request(?:[_\s-]?error)?|bad\s+request|invalid\s+params|method\s+not\s+found|malformed\s+request|unprocessable\s+entity)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("invalid_request", "Invalid request parameters");
  }

  // 8. Provider timeout (HTTP 408/504, ETIMEDOUT, deadline exceeded)
  if (
    httpStatus === 408 ||
    httpStatus === 504 ||
    parsed.stringCode === "ETIMEDOUT" ||
    parsed.stringCode === "ESOCKETTIMEDOUT" ||
    /\b(?:provider[_\s-]?timeout|gateway\s+time[- ]?out|request\s+time[- ]?out|timed?\s*out|timeout|deadline[_\s-]?exceeded|ETIMEDOUT|ESOCKETTIMEDOUT)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("provider_timeout", "Provider request timed out");
  }

  // 9. Service unavailable / transient 5xx / network errors (HTTP 500/502/503/529)
  if (
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 529 ||
    parsed.stringCode === "ECONNREFUSED" ||
    parsed.stringCode === "ECONNRESET" ||
    parsed.stringCode === "ENOTFOUND" ||
    parsed.stringCode === "EHOSTUNREACH" ||
    /\b(?:service[_\s-]?unavailable|bad\s+gateway|internal\s+server\s+error|overloaded(?:_error)?|temporarily\s+unavailable|upstream\s+(?:error|unavailable|connect)|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|fetch\s+failed|network\s+error|socket\s+hang\s+up|server\s+error)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("service_unavailable", "Provider service temporarily unavailable");
  }

  // 10. Process crash / unexpected transport EOF / spawn failure
  if (
    (ctx?.exitCode !== undefined && ctx.exitCode !== null && ctx.exitCode !== 0) ||
    Boolean(ctx?.signalCode) ||
    parsed.stringCode === "ENOENT" ||
    parsed.stringCode === "EPIPE" ||
    /\b(?:process[_\s-]?crash(?:ed)?|failed\s+to\s+spawn\s+acp\s+provider|exited\s+unexpectedly|process\s+exited|connection\s+closed|stream\s+closed|broken\s+pipe|unexpected\s+eof|ENOENT|EPIPE|SIGKILL|SIGSEGV|SIGABRT|SIGTERM)\b/i.test(
      combinedText,
    )
  ) {
    return finalize("process_crash", "ACP provider process crashed or exited unexpectedly");
  }

  // 11. Unknown fallback (non-retryable by default)
  return finalize("unknown", "Unknown provider error");
}

/**
 * Error wrapper thrown by `AcpProviderAdapter.runTurn` attaching deterministic
 * failover classification and observed mutating tool call count without altering
 * the underlying error message or errno `code`.
 */
export class AcpTurnError extends Error {
  public readonly classified: ClassifiedProviderError;
  public readonly mutatingToolCalls: number;
  public readonly code?: string;
  public readonly partialText?: string;

  constructor(
    originalError: unknown,
    classified: ClassifiedProviderError,
    mutatingToolCalls: number,
    partialText?: string,
  ) {
    const raw = originalError instanceof Error ? originalError : new Error(String(originalError));
    super(raw.message, { cause: raw });
    this.name = "AcpTurnError";
    this.classified = classified;
    this.mutatingToolCalls = Math.max(0, Math.trunc(mutatingToolCalls));
    const errCode = (raw as NodeJS.ErrnoException).code;
    if (typeof errCode === "string" && errCode) {
      this.code = errCode;
    }
    const safePartial = sanitizeErrorPartialText(partialText);
    if (safePartial !== undefined) {
      this.partialText = safePartial;
    }
  }
}
