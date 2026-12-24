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
      | "GLOBAL_EDIT_CONFIRM_REQUIRED"
      | "PROTECTED_KNOWLEDGE_FILE"
      | "KNOWLEDGE_FILE_NOT_FOUND"
      | "EXTERNAL_SKILL_READ_ONLY",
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
    regex: /\bnous_(?:enroll_)?[a-f0-9]{16,}\b/i,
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
    label: "Bearer token",
    regex: /\b(Bearer\s+)(?!\[REDACTED\b)[A-Za-z0-9._~+/-]{12,}=*/i,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    label: "Explicit secret assignment",
    regex:
      /(?<!\b(?:const|let|var)\s+)\b((?:[A-Z0-9_]*_)?(?:app_secret|bot_token|api[_-]?key|auth_token|access_token|refresh_token|private_key|client_secret|password|passwd|secret|token)["']?\s*[:=]\s*["']?)(?!\[REDACTED\b)(?![^\s"'`]*\.\.\.)(?!<)(?!\$\{)(?!\$[A-Z_])(?![A-Za-z_][A-Za-z0-9_.]*\()([A-Za-z0-9_\-.+/@!$%^&*:=]{8,})(["']?)/i,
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
