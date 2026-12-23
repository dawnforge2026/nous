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

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{12,}\b/ },
  { label: "API key (sk-)", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "PEM private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "Telegram bot token", regex: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/ },
  {
    label: "Explicit secret assignment",
    regex: /\b(?:APP_SECRET|BOT_TOKEN|API_KEY|AUTH_TOKEN|PRIVATE_KEY)\s*[:=]\s*["']?[A-Za-z0-9_\-.]{12,}/i,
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
  for (const { regex } of SECRET_PATTERNS) {
    const globalRegex = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
    out = out.replace(globalRegex, "[REDACTED_SECRET]");
  }
  return out;
}
