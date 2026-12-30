export class KnowledgeGuardError extends Error {
  constructor(
    public readonly code:
      | "INVARIANTS_COUNT_EXCEEDED"
      | "INVARIANTS_BYTES_EXCEEDED"
      | "INVARIANT_MISSING_VERIFIED_AT"
      | "INVALID_SKILL_FRONTMATTER"
      | "INVALID_SKILL_NAME"
      | "SECRET_DETECTED"
      | "INVALID_KNOWLEDGE_PATH"
      | "INVALID_COMMIT_SHA"
      | "COMMIT_NOT_FOUND"
      | "REVERT_CONFLICT"
      | "INVARIANT_NOT_FOUND"
      | "GLOBAL_EDIT_CONFIRM_REQUIRED"
      | "PROTECTED_KNOWLEDGE_FILE"
      | "KNOWLEDGE_FILE_NOT_FOUND"
      | "EXTERNAL_SKILL_READ_ONLY"
      | "INVALID_TEMPLATE_SLUG"
      | "INVALID_TEMPLATE_FRONTMATTER"
      | "TEMPLATE_NOT_FOUND"
      | "BUILTIN_TEMPLATE_READ_ONLY"
      | "INVALID_RECIPE_SLUG"
      | "INVALID_RECIPE_DEFINITION"
      | "RECIPE_NOT_FOUND"
      | "BUILTIN_RECIPE_READ_ONLY"
      | "INVALID_BROWSER_FLOW_SLUG"
      | "INVALID_BROWSER_FLOW_DEFINITION"
      | "BROWSER_FLOW_NOT_FOUND"
      | "INVALID_DESKTOP_FLOW_SLUG"
      | "INVALID_DESKTOP_FLOW_DEFINITION"
      | "DESKTOP_FLOW_NOT_FOUND"
      | "DESKTOP_FLOW_VERSION_CONFLICT"
      | "INVALID_MOBILE_FLOW_SLUG"
      | "INVALID_MOBILE_FLOW_DEFINITION"
      | "MOBILE_FLOW_NOT_FOUND"
      | "MOBILE_FLOW_VERSION_CONFLICT"
      | "INVALID_MEMORY_KEY"
      | "INVALID_MEMORY_SCOPE"
      | "INVALID_MEMORY_CATEGORY"
      | "INVALID_MEMORY_SUMMARY"
      | "MEMORY_CARD_BYTES_EXCEEDED"
      | "MEMORY_QUOTA_EXCEEDED"
      | "MEMORY_CARD_NOT_FOUND"
      | "INVALID_MEMORY_FRONTMATTER"
      | "INVALID_SKILL_PATCH"
      | "UNSAFE_SKILL_PATCH",
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeGuardError";
  }
}

interface SecretPattern {
  label: string;
  regex: RegExp;
  replacement?: string;
}

const SENSITIVE_URL_PARAM_NAMES = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "api_key",
  "apikey",
  "code",
  "secret",
  "password",
  "passwd",
  "session_id",
  "sid",
  "auth",
  "sig",
  "signature",
]);

const SENSITIVE_HEADER_KEYS = new Set([
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "authorization",
  "proxy-authorization",
]);

const DEFAULT_MAX_REDACT_DEPTH = 16;

function isPlaceholderOrRedacted(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^\[REDACTED(?:_[A-Z0-9]+)?\]$/i.test(trimmed)) return true;
  if (trimmed.startsWith("<") || trimmed.startsWith("${") || /^\$[A-Z_]/.test(trimmed)) return true;
  if (trimmed.includes("...")) return true;
  return false;
}

const SECRET_PATTERNS: SecretPattern[] = [
  {
    label: "PEM private key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/,
    replacement: "[REDACTED_SECRET]",
  },
  {
    label: "GitHub token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/,
  },
  {
    label: "Nous API token",
    regex: /\bnous_(?:enroll_|dev_|hk_)?[a-f0-9]{16,}\b/i,
  },
  {
    label: "External callback token",
    regex: /\bextcb_[a-f0-9]{16,}\b/i,
  },
  {
    label: "API key (sk-)",
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,})\b/,
  },
  {
    label: "Slack token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    label: "AWS access key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    label: "Telegram bot token",
    regex: /(?<![A-Za-z0-9_])(bot)?\d{7,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    label: "URL embedded credentials",
    regex:
      /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s:@"'`<>{}]*:)(?!\[REDACTED(?:_[A-Z0-9]+)?\]@)([^/@?#\s"'`<>{}]+)(@[^\s/"'`<>{}]+)/i,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    label: "Sensitive URL parameter",
    regex:
      /([?&#](?:token|access_token|id_token|refresh_token|api_key|apikey|code|secret|password|passwd|session_id|sid|auth|sig|signature)=)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^&#\s"'`<>()[\]{};,]*\.\.\.)([^&#\s"'`<>()[\]{};,]+)/i,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    label: "Bearer token",
    regex: /\b(Bearer[ \t]+)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])[A-Za-z0-9._~+/-]{12,}=*/i,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    label: "Authorization Basic/Token header",
    regex:
      /(?<![A-Za-z0-9_-])(["']?(?:Proxy-)?Authorization["']?[ \t]*:[ \t]*["']?(?:Basic|Token)[ \t]+)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^\s"'`]*\.\.\.)([A-Za-z0-9._~+/-]{4,}=*)(["']?)/i,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    label: "API key / Auth token header",
    regex:
      /(?<![A-Za-z0-9_-])(["']?X-(?:API-Key|Auth-Token)["']?[ \t]*:[ \t]*["']?)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^\s"'`]*\.\.\.)([^\s"'`,;}\]\r\n]{4,})(["']?)/i,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    label: "Cookie header",
    regex:
      /(?<![A-Za-z0-9_-])(["']?(?:Set-)?Cookie["']?[ \t]*:[ \t]*["'])(?!\[REDACTED(?:_[A-Z0-9]+)?\]["'])(?!<[^>"'\r\n]+>["'])(?!\$\{)(?!\$[A-Z_])([^"'\r\n]+)(["'])/i,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    label: "Cookie header",
    regex:
      /(?<![A-Za-z0-9_-])((?:Set-)?Cookie[ \t]*:[ \t]*)(?=\S)(?!\[REDACTED(?:_[A-Z0-9]+)?\](?:[ \t]*(?:[\r\n"']|$)))(?!<[^>\r\n"']+>(?:[\r\n"']|$))(?!\$\{)(?!\$[A-Z_])([^\r\n"']+)/i,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    label: "JWT token",
    regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/,
    replacement: "[REDACTED_SECRET]",
  },
  {
    label: "Explicit secret assignment",
    regex:
      /(?<!\b(?:const|let|var)\s+)\b((?:[A-Z0-9_]*_)?(?:app_secret|bot_token|api[_-]?key|auth_token|access_token|refresh_token|private_key|client_secret|(?:callback|access|auth|api|bearer|webhook|refresh|bot)token|(?:signing|webhook|client|app|api)secret|(?:api|private|signing)key|password|passwd|secret|token)["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?![^\s"'`]*\.\.\.)(?!<)(?!\$\{)(?!\$[A-Z_])(?![A-Za-z_][A-Za-z0-9_.]*\()([A-Za-z0-9_\-.+/@!$%^&*:=]{8,})(["']?)/i,
    replacement: "$1[REDACTED_SECRET]$3",
  },
];

/**
 * Hard security redline: secrets must NEVER be persisted into SOUL.md, INVARIANTS.md,
 * SKILL.md, or skill_drafts.
 */
export function assertNoSecrets(content: string): void {
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(content)) {
      throw new KnowledgeGuardError(
        "SECRET_DETECTED",
        `Refused to store potential secret (${label}) in knowledge repository or skill_drafts.`,
      );
    }
  }
}

export function redactSecrets(content: string): string {
  let out = content;
  for (const { regex, replacement } of SECRET_PATTERNS) {
    const globalRegex = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
    out = out.replace(globalRegex, replacement ?? "[REDACTED_SECRET]");
  }
  return out;
}

function redactParamList(segment: string): string {
  if (!segment || !segment.includes("=")) return segment;
  return segment
    .split("&")
    .map((part) => {
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) return part;
      const rawKey = part.slice(0, eqIdx);
      const rawVal = part.slice(eqIdx + 1);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Preserve raw key when percent-encoding is malformed
      }
      if (!SENSITIVE_URL_PARAM_NAMES.has(decodedKey.trim().toLowerCase())) {
        return part;
      }
      if (isPlaceholderOrRedacted(rawVal)) {
        return part;
      }
      return `${rawKey}=[REDACTED_SECRET]`;
    })
    .join("&");
}

/**
 * Redacts sensitive query/fragment parameters, embedded credentials, and inline tokens
 * in a URL while preserving safe URL structure and non-sensitive parameters.
 */
export function redactUrlSecrets(url: string): string {
  if (!url) return url;
  let base = url;
  let query = "";
  let hasQuery = false;
  let fragment = "";
  let hasFragment = false;

  const hashIdx = base.indexOf("#");
  if (hashIdx !== -1) {
    hasFragment = true;
    fragment = base.slice(hashIdx + 1);
    base = base.slice(0, hashIdx);
  }
  const qIdx = base.indexOf("?");
  if (qIdx !== -1) {
    hasQuery = true;
    query = base.slice(qIdx + 1);
    base = base.slice(0, qIdx);
  }

  if (hasQuery) {
    query = redactParamList(query);
  }
  if (hasFragment) {
    const fragQIdx = fragment.indexOf("?");
    if (fragQIdx !== -1) {
      const fragHead = redactParamList(fragment.slice(0, fragQIdx));
      const fragQuery = redactParamList(fragment.slice(fragQIdx + 1));
      fragment = `${fragHead}?${fragQuery}`;
    } else {
      fragment = redactParamList(fragment);
    }
  }

  const rebuilt = `${base}${hasQuery ? `?${query}` : ""}${hasFragment ? `#${fragment}` : ""}`;
  return redactSecrets(rebuilt);
}

function redactSensitiveHeaderValue(key: string, val: string): string {
  if (!val || isPlaceholderOrRedacted(val)) return val;
  const lowerKey = key.toLowerCase();
  if (lowerKey === "authorization" || lowerKey === "proxy-authorization") {
    const schemeMatch = /^(Bearer|Basic|Token)([ \t]+)(.+)$/i.exec(val);
    if (schemeMatch) {
      const credential = schemeMatch[3] ?? "";
      if (isPlaceholderOrRedacted(credential)) return val;
      return `${schemeMatch[1]}${schemeMatch[2]}[REDACTED_SECRET]`;
    }
    return "[REDACTED_SECRET]";
  }
  return "[REDACTED_SECRET]";
}

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:(?:callback|access|auth|api|bearer|webhook|refresh|bot)token|(?:signing|webhook|client|app|api)secret|(?:api|private|signing)key|(?:[a-z0-9_]*_)?(?:app_secret|bot_token|api_?key|auth_token|access_token|refresh_token|private_key|client_secret|signing_secret|callback_token|webhook_token|password|passwd))$/i;

function redactUnknownInner(
  value: unknown,
  depth: number,
  maxDepth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    return value;
  }
  if (depth >= maxDepth) {
    return value;
  }
  if (ancestors.has(value)) {
    return "[Circular]";
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactUnknownInner(item, depth + 1, maxDepth, ancestors));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
        if (typeof v === "string") {
          out[k] = redactSensitiveHeaderValue(k, v);
          continue;
        }
        if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
          out[k] = v.map((item) => redactSensitiveHeaderValue(k, item));
          continue;
        }
      }
      if (SENSITIVE_OBJECT_KEY_RE.test(k) && typeof v === "string" && !isPlaceholderOrRedacted(v)) {
        out[k] = "[REDACTED_SECRET]";
        continue;
      }
      out[k] = redactUnknownInner(v, depth + 1, maxDepth, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Recursively redacts secrets across arbitrary unknown tool payloads/records
 * without mutating the input or altering non-string primitives.
 */
export function redactUnknownPayload(value: unknown, maxDepth = DEFAULT_MAX_REDACT_DEPTH): unknown {
  return redactUnknownInner(value, 0, maxDepth, new WeakSet<object>());
}
