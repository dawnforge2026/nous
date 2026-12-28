import {
  ACP_EXTENSION_MAX_PAYLOAD_BYTES,
  type AcpAuthStatusState,
  type AcpExtensionEventPayload,
  type AcpExtensionKind,
} from "@nous/protocol";

const SECRET_KEY_RE =
  /^(?:(?:proxy[-_])?authorization|(?:set[-_])?cookie|x[-_]api[-_]key|x[-_]auth[-_]token|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|bearer(?:[-_]?token)?|client[-_]?secret|secret(?:[-_]?key)?|password|passwd|private[-_]?key|token|credential|credentials)$/i;

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replace: string }> = [
  // PEM private keys
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: "[REDACTED_PRIVATE_KEY]",
  },
  // Bearer / Basic authorization tokens
  {
    re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
    replace: "$1 [REDACTED]",
  },
  {
    re: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}\b/gi,
    replace: "$1 [REDACTED]",
  },
  // Header-style Authorization / Cookie / X-API-Key assignments
  {
    re: /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie|X-API-Key|X-Auth-Token)\s*[:=]\s*[^\r\n,}"']+/gi,
    replace: "$1: [REDACTED]",
  },
  // Well-known vendor key prefixes
  {
    re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g,
    replace: "[REDACTED]",
  },
  {
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
    replace: "[REDACTED]",
  },
  {
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: "[REDACTED]",
  },
  {
    re: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: "[REDACTED]",
  },
  {
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: "[REDACTED]",
  },
  {
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: "[REDACTED]",
  },
  // JWT tokens (header.payload.signature)
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: "[REDACTED]",
  },
  // Inline key=value secret strings
  {
    re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|secret|token|cookie)\s*[:=]\s*(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s&,;}\]]+)/gi,
    replace: "$1=[REDACTED]",
  },
];

/**
 * Redacts inline tokens, API keys, cookies, Authorization headers, JWTs, and private keys from a string.
 */
export function redactExtensionString(input: string): string {
  let out = input;
  for (const { re, replace } of INLINE_SECRET_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

/**
 * Recursively redacts secret-bearing keys and string values from arbitrary ACP extension payloads.
 * Safe against circular references and deep nesting.
 */
export function redactExtensionValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactExtensionString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 12) return "[TRUNCATED_DEPTH]";

  if (Array.isArray(value)) {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out = value.map((item) => redactExtensionValue(item, depth + 1, seen));
    seen.delete(value);
    return out;
  }

  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key.trim())) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactExtensionValue(val, depth + 1, seen);
      }
    }
    seen.delete(value);
    return out;
  }

  return String(value);
}

function utf8ByteLength(str: string): number {
  return Buffer.byteLength(str, "utf8");
}

function sliceUtf8ToMaxBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(str) <= maxBytes) return str;
  const buf = Buffer.from(str, "utf8");
  let end = Math.min(buf.length, maxBytes);
  // Avoid splitting a multi-byte UTF-8 continuation byte (0b10xxxxxx)
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function truncateStringsDeep(value: unknown, maxStrBytes: number, depth = 0): unknown {
  if (typeof value === "string") {
    if (utf8ByteLength(value) <= maxStrBytes) return value;
    return `${sliceUtf8ToMaxBytes(value, Math.max(16, maxStrBytes - 12))}…[truncated]`;
  }
  if (depth >= 8 || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const capped = value.slice(0, 32).map((item) => truncateStringsDeep(item, maxStrBytes, depth + 1));
    if (value.length > 32) {
      capped.push(`…(+${value.length - 32} items truncated)`);
    }
    return capped;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries.slice(0, 48)) {
    out[k] = truncateStringsDeep(v, maxStrBytes, depth + 1);
  }
  if (entries.length > 48) {
    out._truncatedKeys = entries.length - 48;
  }
  return out;
}

/**
 * Redacts secrets and deterministically caps the serialized UTF-8 JSON size of an
 * `AcpExtensionEventPayload` at `maxBytes` (default 8 KiB = 8192 bytes).
 * Sets `truncated: true` whenever truncation occurs.
 */
export function sanitizeAndCapAcpExtensionPayload(
  payload: AcpExtensionEventPayload,
  maxBytes: number = ACP_EXTENSION_MAX_PAYLOAD_BYTES,
): AcpExtensionEventPayload {
  const safeMaxBytes = Math.max(512, Math.trunc(maxBytes));
  const redacted: AcpExtensionEventPayload = {
    ...payload,
    method: redactExtensionString(payload.method).slice(0, 256),
    ...(payload.provider !== undefined
      ? { provider: redactExtensionString(payload.provider).slice(0, 128) }
      : {}),
    ...(payload.status !== undefined
      ? { status: redactExtensionString(payload.status).slice(0, 64) }
      : {}),
    ...(payload.summary !== undefined
      ? { summary: redactExtensionString(payload.summary).slice(0, 512) }
      : {}),
    ...(payload.compactionId !== undefined
      ? { compactionId: redactExtensionString(payload.compactionId).slice(0, 128) }
      : {}),
    ...(typeof payload.quotaResetAt === "string"
      ? { quotaResetAt: redactExtensionString(payload.quotaResetAt).slice(0, 128) }
      : {}),
    ...(payload.data !== undefined ? { data: redactExtensionValue(payload.data) } : {}),
  };

  const initialJson = JSON.stringify(redacted);
  const initialBytes = utf8ByteLength(initialJson);
  if (initialBytes <= safeMaxBytes) {
    return redacted;
  }

  // Pass 1: shrink large string values & collections inside `data` while preserving structure
  const shrunk: AcpExtensionEventPayload = {
    ...redacted,
    ...(redacted.summary ? { summary: sliceUtf8ToMaxBytes(redacted.summary, 256) } : {}),
    ...(redacted.data !== undefined ? { data: truncateStringsDeep(redacted.data, 256) } : {}),
    truncated: true,
  };
  if (utf8ByteLength(JSON.stringify(shrunk)) <= safeMaxBytes) {
    return shrunk;
  }

  // Pass 2: replace `data` with a deterministic bounded UTF-8 JSON preview guaranteed <= maxBytes
  const rawDataJson = redacted.data !== undefined ? JSON.stringify(redacted.data) : "";
  const originalDataBytes = utf8ByteLength(rawDataJson);
  const shellWithoutData: AcpExtensionEventPayload = {
    ...redacted,
    ...(redacted.summary ? { summary: sliceUtf8ToMaxBytes(redacted.summary, 200) } : {}),
    data: { preview: "", originalBytes: originalDataBytes },
    truncated: true,
  };
  const shellBytes = utf8ByteLength(JSON.stringify(shellWithoutData));
  const budgetForPreview = Math.max(0, safeMaxBytes - shellBytes - 64);

  if (budgetForPreview >= 32 && rawDataJson.length > 0) {
    // Iteratively fit preview accounting for JSON string escaping overhead
    let previewBytes = budgetForPreview;
    while (previewBytes >= 16) {
      const candidate: AcpExtensionEventPayload = {
        ...shellWithoutData,
        data: {
          preview: sliceUtf8ToMaxBytes(rawDataJson, previewBytes),
          originalBytes: originalDataBytes,
        },
        truncated: true,
      };
      if (utf8ByteLength(JSON.stringify(candidate)) <= safeMaxBytes) {
        return candidate;
      }
      previewBytes = Math.floor(previewBytes * 0.75);
    }
  }

  // Final guaranteed-small fallback without data blob
  const { data: _omitted, ...minimal } = shellWithoutData;
  return {
    ...minimal,
    truncated: true,
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function pickNonNegInt(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      return Math.trunc(v);
    }
  }
  return undefined;
}

function pickNonNegNumber(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      return v;
    }
  }
  return undefined;
}

function pickString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return undefined;
}

function extractTextFromContentBlocks(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (!Array.isArray(raw)) return undefined;
  const parts: string[] = [];
  for (const block of raw) {
    const rec = asRecord(block);
    if (rec?.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Extracts a structured `compaction_update` ACP extension payload from a `session/update`
 * notification (`compaction_update` or `compaction_summary_chunk`) or standalone method.
 */
export function extractCompactionExtensionEvent(
  raw: unknown,
  provider?: string,
  now = Date.now(),
): AcpExtensionEventPayload | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const meta = asRecord(rec._meta);
  const updateType = typeof rec.sessionUpdate === "string" ? rec.sessionUpdate : "compaction_update";
  const isSummaryChunk = updateType === "compaction_summary_chunk";

  const compactionId = pickString(rec, ["compactionId", "compaction_id", "id"]);
  const rawStatus = pickString(rec, ["status", "state"]) ?? (isSummaryChunk ? "in_progress" : "in_progress");
  const normStatus = rawStatus.toLowerCase().replace(/[\s-]+/g, "_");

  const tokensBefore =
    pickNonNegInt(rec, ["tokensBefore", "tokens_before", "beforeTokens", "inputTokensBefore"]) ??
    pickNonNegInt(meta, ["tokensBefore", "tokens_before", "beforeTokens", "inputTokensBefore"]);
  const tokensAfter =
    pickNonNegInt(rec, ["tokensAfter", "tokens_after", "afterTokens", "inputTokensAfter"]) ??
    pickNonNegInt(meta, ["tokensAfter", "tokens_after", "afterTokens", "inputTokensAfter"]);

  const summaryText =
    extractTextFromContentBlocks(rec.summary) ??
    (isSummaryChunk ? extractTextFromContentBlocks([rec.content]) : undefined) ??
    pickString(rec, ["error", "message"]);

  // Hot/cold split: summary chunks and transient progress updates are ephemeral;
  // started / completed / done / failed transitions are durable.
  const isEphemeral =
    isSummaryChunk ||
    normStatus === "in_progress" ||
    normStatus === "progress" ||
    normStatus === "running" ||
    normStatus === "streaming";

  const statusSummary =
    summaryText ??
    (tokensBefore !== undefined && tokensAfter !== undefined
      ? `Compaction ${normStatus}: ${tokensBefore} -> ${tokensAfter} tokens`
      : `Compaction ${normStatus}`);

  return sanitizeAndCapAcpExtensionPayload({
    kind: "compaction_update",
    method: updateType,
    ...(provider ? { provider } : {}),
    status: normStatus,
    summary: statusSummary,
    ...(isEphemeral ? { ephemeral: true } : {}),
    ...(compactionId ? { compactionId } : {}),
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    data: rec,
    timestamp: now,
  });
}

/**
 * Extracts a structured `quota/status_update` ACP extension payload (supporting both flat
 * quota fields and ACP 2.15 pool/meter snapshots).
 */
export function extractQuotaStatusExtensionEvent(
  raw: unknown,
  provider?: string,
  now = Date.now(),
): AcpExtensionEventPayload | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const meta = asRecord(rec._meta);

  let remaining =
    pickNonNegNumber(rec, ["remaining", "quotaRemaining", "quota_remaining", "available"]) ??
    pickNonNegNumber(meta, ["remaining", "quotaRemaining", "quota_remaining"]);
  let limit =
    pickNonNegNumber(rec, ["limit", "quotaLimit", "quota_limit", "total", "capacity"]) ??
    pickNonNegNumber(meta, ["limit", "quotaLimit", "quota_limit"]);
  let resetAt: string | number | undefined =
    pickString(rec, ["resetAt", "reset_at", "resetsAt", "resets_at", "resetWindow", "reset_window"]) ??
    pickNonNegInt(rec, ["resetAt", "reset_at", "resetsAt", "resets_at"]) ??
    pickString(meta, ["resetAt", "reset_at", "resetsAt"]);
  let exhausted: boolean | undefined =
    typeof rec.exhausted === "boolean"
      ? rec.exhausted
      : typeof rec.quotaExhausted === "boolean"
        ? rec.quotaExhausted
        : typeof rec.quota_exhausted === "boolean"
          ? rec.quota_exhausted
          : undefined;

  // Inspect structured ACP 2.15 pools / meters arrays if flat fields are absent
  const collections = [
    ...(Array.isArray(rec.pools) ? rec.pools : []),
    ...(Array.isArray(rec.meters) ? rec.meters : []),
    ...(Array.isArray(rec.quotas) ? rec.quotas : []),
  ];
  for (const item of collections) {
    const entry = asRecord(item);
    if (!entry) continue;
    const itemRemaining = pickNonNegNumber(entry, [
      "remaining",
      "available",
      "remainingPercent",
      "remaining_percent",
    ]);
    const itemLimit = pickNonNegNumber(entry, ["limit", "total", "capacity"]);
    const itemReset =
      pickString(entry, ["resetAt", "reset_at", "resetsAt", "resets_at"]) ??
      pickNonNegInt(entry, ["resetAt", "reset_at", "resetsAt"]);
    const itemExhausted =
      entry.exhausted === true ||
      entry.status === "exhausted" ||
      (itemRemaining !== undefined && itemRemaining <= 0);
    if (itemExhausted) exhausted = true;
    if (itemRemaining !== undefined && (remaining === undefined || itemRemaining < remaining)) {
      remaining = itemRemaining;
      if (itemLimit !== undefined) limit = itemLimit;
    }
    if (resetAt === undefined && itemReset !== undefined) {
      resetAt = itemReset;
    }
  }

  if (exhausted === undefined && remaining !== undefined && remaining <= 0) {
    exhausted = true;
  }

  const status =
    exhausted === true
      ? "exhausted"
      : pickString(rec, ["status", "state"]) ?? (remaining !== undefined ? "ok" : "updated");

  const summaryParts: string[] = [];
  if (exhausted) {
    summaryParts.push("Quota exhausted");
  } else if (remaining !== undefined && limit !== undefined) {
    summaryParts.push(`Quota ${remaining}/${limit}`);
  } else if (remaining !== undefined) {
    summaryParts.push(`Quota remaining: ${remaining}`);
  } else {
    summaryParts.push(`Quota status: ${status}`);
  }
  if (resetAt !== undefined) {
    summaryParts.push(`resets ${String(resetAt)}`);
  }

  return sanitizeAndCapAcpExtensionPayload({
    kind: "quota_status",
    method: "quota/status_update",
    ...(provider ? { provider } : {}),
    status,
    summary: summaryParts.join(" · "),
    ...(remaining !== undefined ? { quotaRemaining: remaining } : {}),
    ...(limit !== undefined ? { quotaLimit: limit } : {}),
    ...(resetAt !== undefined ? { quotaResetAt: resetAt } : {}),
    ...(exhausted !== undefined ? { quotaExhausted: exhausted } : {}),
    data: rec,
    timestamp: now,
  });
}

function normalizeAuthState(raw: unknown): AcpAuthStatusState {
  if (typeof raw !== "string") return "unknown";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (norm === "valid" || norm === "authenticated" || norm === "active" || norm === "ok" || norm === "logged_in") {
    return "valid";
  }
  if (norm === "expiring" || norm === "expiring_soon" || norm === "refreshing") {
    return "expiring";
  }
  if (norm === "expired" || norm === "token_expired") {
    return "expired";
  }
  if (
    norm === "reauth_required" ||
    norm === "unauthenticated" ||
    norm === "login_required" ||
    norm === "needs_auth" ||
    norm === "auth_required" ||
    norm === "signed_out"
  ) {
    return "reauth_required";
  }
  return "unknown";
}

/**
 * Extracts a structured `auth/status_update` ACP extension payload.
 * Strips/redacts all credential/token fields and avoids leaking sensitive account PII.
 */
export function extractAuthStatusExtensionEvent(
  raw: unknown,
  provider?: string,
  now = Date.now(),
): AcpExtensionEventPayload | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const authState = normalizeAuthState(rec.state ?? rec.status ?? rec.authState);
  const message = pickString(rec, ["message", "reason", "detail"]);

  // ACP v2 guidance: do not persist raw account name/email/organization or credential tokens
  const safeData: Record<string, unknown> = {
    state: authState,
    ...(typeof rec.expiresAt === "number" || typeof rec.expiresAt === "string"
      ? { expiresAt: rec.expiresAt }
      : {}),
    ...(Array.isArray(rec.accounts) ? { accountCount: rec.accounts.length } : {}),
    ...(rec._meta && typeof rec._meta === "object" ? { _meta: rec._meta } : {}),
  };

  return sanitizeAndCapAcpExtensionPayload({
    kind: "auth_status",
    method: "auth/status_update",
    ...(provider ? { provider } : {}),
    status: authState,
    authState,
    summary: message ?? `Auth status: ${authState}`,
    data: safeData,
    timestamp: now,
  });
}

/**
 * Extracts a vendor extension (`_ext/*` or custom `_*` method / session update) into a
 * secret-redacted, 8 KiB-capped `AcpExtensionEventPayload`.
 */
export function extractVendorExtensionEvent(
  method: string,
  raw: unknown,
  provider?: string,
  now = Date.now(),
): AcpExtensionEventPayload | null {
  const cleanMethod = method.trim();
  if (!cleanMethod) return null;

  const rec = asRecord(raw);
  const rawStatus = pickString(rec, ["status", "state", "phase"]);
  const normStatus = rawStatus?.toLowerCase().replace(/[\s-]+/g, "_");
  const isEphemeral =
    rec?.ephemeral === true ||
    normStatus === "progress" ||
    normStatus === "in_progress" ||
    normStatus === "streaming";
  const summary =
    pickString(rec, ["summary", "message", "title"]) ??
    (normStatus ? `${cleanMethod} (${normStatus})` : cleanMethod);

  return sanitizeAndCapAcpExtensionPayload({
    kind: "vendor_ext",
    method: cleanMethod,
    ...(provider ? { provider } : {}),
    ...(normStatus ? { status: normStatus } : {}),
    summary,
    ...(isEphemeral ? { ephemeral: true } : {}),
    ...(raw !== undefined ? { data: raw } : {}),
    timestamp: now,
  });
}

/**
 * Unified dispatcher for arbitrary ACP notifications (`auth/status_update`, `quota/status_update`,
 * `compaction_update`, or vendor `_ext/*` notifications). Returns `null` for non-extension methods.
 */
export function extractAcpExtensionNotification(
  method: string,
  params: unknown,
  provider?: string,
  now = Date.now(),
): { sessionId?: string; payload: AcpExtensionEventPayload } | null {
  const cleanMethod = method.trim();
  const rec = asRecord(params);
  const sessionId = pickString(rec, ["sessionId", "session_id"]);

  if (cleanMethod === "auth/status_update") {
    const payload = extractAuthStatusExtensionEvent(params, provider, now);
    return payload ? { ...(sessionId ? { sessionId } : {}), payload } : null;
  }
  if (cleanMethod === "quota/status_update") {
    const payload = extractQuotaStatusExtensionEvent(params, provider, now);
    return payload ? { ...(sessionId ? { sessionId } : {}), payload } : null;
  }
  if (cleanMethod === "compaction_update" || cleanMethod === "session/compaction_update") {
    const payload = extractCompactionExtensionEvent(params, provider, now);
    return payload ? { ...(sessionId ? { sessionId } : {}), payload } : null;
  }
  if (cleanMethod.startsWith("_ext/") || cleanMethod.startsWith("_")) {
    const payload = extractVendorExtensionEvent(cleanMethod, params, provider, now);
    return payload ? { ...(sessionId ? { sessionId } : {}), payload } : null;
  }

  return null;
}

/**
 * Dispatcher for ACP `session/update` variants that carry extension updates:
 * `compaction_update`, `compaction_summary_chunk`, `quota/status_update`, `auth/status_update`,
 * or vendor `_ext/*` / `_*` sessionUpdate names.
 */
export function extractAcpExtensionFromSessionUpdate(
  update: unknown,
  provider?: string,
  now = Date.now(),
): AcpExtensionEventPayload | null {
  const rec = asRecord(update);
  if (!rec) return null;
  const tag = typeof rec.sessionUpdate === "string" ? rec.sessionUpdate.trim() : "";
  if (!tag) return null;

  if (tag === "compaction_update" || tag === "compaction_summary_chunk") {
    return extractCompactionExtensionEvent(rec, provider, now);
  }
  if (tag === "quota/status_update" || tag === "quota_status_update") {
    return extractQuotaStatusExtensionEvent(rec, provider, now);
  }
  if (tag === "auth/status_update" || tag === "auth_status_update") {
    return extractAuthStatusExtensionEvent(rec, provider, now);
  }
  if (tag.startsWith("_ext/") || tag.startsWith("_")) {
    return extractVendorExtensionEvent(tag, rec, provider, now);
  }
  return null;
}

export function normalizeAcpExtensionKind(raw: string): AcpExtensionKind {
  if (raw === "compaction_update" || raw === "quota_status" || raw === "auth_status") {
    return raw;
  }
  return "vendor_ext";
}
