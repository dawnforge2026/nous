import type { AcpPermissionPolicy, ApprovalDecision, PermissionLevel } from "@nous/protocol";

export interface AcpPermissionPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
}

export interface AcpPermissionEvaluationInput {
  permissionLevel: PermissionLevel;
  policy: AcpPermissionPolicy;
  req: AcpPermissionPromptInput;
  customL2Patterns?: string[];
}

export type AcpPermissionVerdict =
  | { action: "allow"; decision: ApprovalDecision; reason: string }
  | { action: "reject"; decision: "reject"; reason: string }
  | {
      action: "ask_l2";
      commandPreview?: string;
      reason: string;
      matchedRule?: string;
      matchedSnippet?: string;
    };

const SHELL_INPUT_KEYS = ["command", "cmd", "CommandLine", "script"] as const;
const MAX_MATCHED_SNIPPET_CHARS = 240;

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);
const WRITE_OR_EXEC_TITLE_RE =
  /\b(write|edit|delete|remove|exec|execute|run\s+shell|bash|powershell|cmd|push|patch|create|update|modify|install|kill)\b/i;
const READ_ONLY_TITLE_RE =
  /^(?:read|view|list|find|search|grep|glob|inspect|get_file|read_file|list_dir|grep_search|find_by_name|view_file|view_code_item)\b/i;

const TITLE_SHELL_PREFIX_RE = /^(?:run\s+shell|execute|command|bash|shell)\s*:\s*/i;

interface HighRiskL2Rule {
  id: string;
  pattern: RegExp;
}

/**
 * Default high-risk command rules that require synchronous Owner L2 approval under `auto_l1`.
 * Recursive-force `rm` (`rm_recursive_force`) is evaluated via dedicated segment-aware `/tmp/<subdir>` validation below.
 */
const GIT_OPT_ARG_SRC = `(?:[^\\s"'\`;&|]|"[^"\\r\\n]*"|'[^'\\r\\n]*')+`;
const GIT_GLOBAL_OPTS_SRC = `(?:\\s+(?:(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env|super-prefix|attr-source))\\s+${GIT_OPT_ARG_SRC}|(?:-[Cc]${GIT_OPT_ARG_SRC}|--(?:git-dir|work-tree|namespace|config-env|super-prefix|exec-path|attr-source)=${GIT_OPT_ARG_SRC})|(?:-[pP]|--(?:no-pager|paginate|bare|no-replace-objects|no-lazy-fetch|no-optional-locks|no-advice|exec-path|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs))))*`;

const GIT_SUBCMD_FLAGS_SRC = `(?:\\s+(?:-[a-zA-Z]+|--[a-z][a-z0-9-]*(?:=[^\\s"'\`;&|]+)?))*`;
const SHELL_ENV_PREFIX_SRC = `(?:(?:(?:\\/[a-z0-9._-]+)+\\/)?env(?:\\s+(?:-[a-zA-Z0-9-]+|[A-Za-z_][A-Za-z0-9_]*=[^\\s;&|]*))*\\s+)?`;

const DEFAULT_HIGH_RISK_L2_RULES: readonly HighRiskL2Rule[] = [
  { id: "git_push", pattern: new RegExp(`\\bgit${GIT_GLOBAL_OPTS_SRC}\\s+push\\b`, "i") },
  {
    id: "git_reset_hard",
    pattern: new RegExp(`\\bgit${GIT_GLOBAL_OPTS_SRC}\\s+reset${GIT_SUBCMD_FLAGS_SRC}\\s+--hard\\b`, "i"),
  },
  {
    id: "git_clean_force",
    pattern: new RegExp(
      `\\bgit${GIT_GLOBAL_OPTS_SRC}\\s+clean${GIT_SUBCMD_FLAGS_SRC}\\s+(?:-[a-zA-Z]*f[a-zA-Z]*|--force\\b)`,
      "i",
    ),
  },
  { id: "powershell_remove_item_force", pattern: /\b(?:remove-item|ri)\b.*(?:-recurse|-force)/i },
  { id: "windows_rmdir_s", pattern: /\brmdir\s+\/s\b/i },
  { id: "privilege_escalation", pattern: /(?:^|[;&|]\s*)(?:sudo|doas)\s+/i },
  {
    id: "system_destructive_cmd",
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|halt\b|poweroff\b)/i,
  },
  { id: "chmod_recursive_777", pattern: /\bchmod\s+-R\s+777\b/i },
  {
    id: "remote_script_pipe_shell",
    pattern: new RegExp(
      `\\b(?:curl|wget)\\b(?:[^;\\r\\n|"']|\\|(?!\\|)|"[^"\\r\\n]*"|'[^'\\r\\n]*')*(?<!\\|)\\|(?!\\|)&?\\s*${SHELL_ENV_PREFIX_SRC}(?:(?:\\/[a-z0-9._-]+)+\\/)?(?:ba|z|da|k)?sh\\b`,
      "i",
    ),
  },
  {
    id: "remote_script_process_sub",
    pattern: new RegExp(
      `(?:^|[\\s;&|])${SHELL_ENV_PREFIX_SRC}(?:(?:\\/[a-z0-9._-]+)+\\/)?(?:ba|z|da|k)?sh\\b[^\\r\\n;&]*<\\(\\s*(?:curl|wget)\\b`,
      "i",
    ),
  },
  {
    id: "remote_script_eval",
    pattern: /\beval\b[^\r\n;&]*(?:\$\(\s*(?:curl|wget)\b|`\s*(?:curl|wget)\b)/i,
  },
  { id: "sql_destructive_ddl", pattern: /\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i },
];

const RECURSIVE_FORCE_RM_FAST_RE =
  /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/i;

/**
 * Shell metacharacters forbidden anywhere inside an `rm` segment exempted as L1 `/tmp/<subdir>`:
 * quotes, escapes, variable/command expansion, globs, braces, subshells, redirections, comments, NUL.
 */
const FORBIDDEN_RM_SEGMENT_META_RE = /['"`\\$(){}[\]*?~!<>\0#]/;

const ALLOWED_RM_SHORT_FLAG_RE = /^-[rfRvdiI]+$/;
const ALLOWED_RM_LONG_FLAGS = new Set(["--recursive", "--force", "--verbose", "--dir"]);
const SAFE_TMP_PATH_SEGMENT_RE = /^[A-Za-z0-9._@+:-]+$/;

const POLICY_SECRET_PATTERNS: ReadonlyArray<{
  regex: RegExp;
  replacement: string;
}> = [
  // Full PEM private key blocks (single-line or multi-line)
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Truncated PEM private key headers/blocks (missing END delimiter)
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\-]*/g,
    replacement: "[REDACTED_SECRET]",
  },
  // GitHub tokens (ghp_/gho_/ghu_/ghs_/ghr_ 12+ chars and fine-grained github_pat_)
  {
    regex: /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Telegram bot tokens (bare or Telegram Bot API `/bot<token>` URL form)
  {
    regex: /(?<![A-Za-z0-9_])(bot)?\d{8,12}:[A-Za-z0-9_-]{30,}\b/g,
    replacement: "$1[REDACTED_SECRET]",
  },
  // OpenAI / Anthropic API keys (sk-)
  {
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Slack tokens
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // AWS access keys
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Nous Hub hex API tokens
  {
    regex: /\bnous_[a-f0-9]{16,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // URL embedded credentials (https://user:pass@host)
  {
    regex: /(https?:\/\/[^/\s:@]+:)(?!\[REDACTED)([^@\s]+)(@)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  // Bearer / Authorization Token headers
  {
    regex: /\b(Bearer\s+)(?!\$|\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /\b(Authorization\s*:\s*Token\s+)(?!\$|\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  // Explicit credential assignments (password, token, secret, api_key, etc.)
  {
    regex:
      /((?:[A-Z0-9_-]*[_-])?(?:api[_-]?key|app[_-]?secret|bot[_-]?token|auth[_-]?token|access[_-]?token|private[_-]?key|secret|token|password|passwd|credential)\s*[:=]\s*["']?)(?!\$|\[REDACTED)([^\s"'`;&|]{6,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
];

/**
 * Redacts credentials and private key material before surfacing command snippets or previews
 * in L2 approval records, logs, or IM notifications.
 */
export function redactPolicySnippet(text: string): string {
  let out = text;
  for (const { regex, replacement } of POLICY_SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function quoteArgvToken(arg: string): string {
  if (arg.length === 0) return "''";
  if (!/[\s"'\\;&|<>`$(){}[\]*?~!\r\n#]/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

function hasShellCommandInput(rawInput: unknown): boolean {
  const obj = asRecord(rawInput);
  if (!obj) return false;
  for (const k of SHELL_INPUT_KEYS) {
    if (typeof obj[k] === "string" && obj[k].trim().length > 0) {
      return true;
    }
  }
  if (
    Array.isArray(obj.argv) &&
    obj.argv.length > 0 &&
    obj.argv.every((x) => typeof x === "string") &&
    obj.argv.join(" ").trim().length > 0
  ) {
    return true;
  }
  return false;
}

function extractFullAcpCommand(req: AcpPermissionPromptInput): string | undefined {
  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const k of SHELL_INPUT_KEYS) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
    if (Array.isArray(obj.argv) && obj.argv.every((x) => typeof x === "string")) {
      const joined = obj.argv.map(quoteArgvToken).join(" ").trim();
      if (joined) return joined;
    }
  }
  const trimmedTitle = req.title.trim();
  if (TITLE_SHELL_PREFIX_RE.test(trimmedTitle)) {
    const stripped = trimmedTitle.replace(TITLE_SHELL_PREFIX_RE, "").trim();
    if (stripped) return stripped;
  }
  return undefined;
}

export function extractAcpCommandPreview(req: AcpPermissionPromptInput): string | undefined {
  const full = extractFullAcpCommand(req);
  return full ? redactPolicySnippet(full).slice(0, 400) : undefined;
}

/**
 * Returns `true` ONLY when an ACP permission prompt genuinely targets a tool served by Nous Hub's
 * own `nous-hub` MCP server (`nous_bot_delegate`, `nous_session_status`, `nous_knowledge_load_skill`, etc.).
 * Hub's `ControlledToolGateway` already enforces authoritative L0/L1/L2 policy and credential isolation,
 * so Node-side ACP MUST exempt these calls to avoid double-blocking and delegation deadlocks.
 *
 * Security: Never matches shell execution commands (`rawInput.command`, `rawInput.argv`, etc.) that merely contain
 * a `nous_*` substring in their shell arguments.
 */
export function isNousHubMcpToolCall(req: AcpPermissionPromptInput): boolean {
  if (hasShellCommandInput(req.rawInput)) {
    return false;
  }

  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const serverKey of ["server", "serverName", "mcpServer", "mcp_server"]) {
      const raw = obj[serverKey];
      if (typeof raw === "string") {
        const norm = raw.trim().toLowerCase();
        if (norm === "nous-hub" || norm === "nous_hub") {
          return true;
        }
      }
    }
    for (const toolKey of ["tool", "toolName", "tool_name", "name"]) {
      const raw = obj[toolKey];
      if (typeof raw === "string") {
        const norm = raw.trim();
        if (/^(?:mcp__nous[-_]hub__)?nous_[a-z0-9_]+$/i.test(norm)) {
          return true;
        }
      }
    }
  }

  const title = req.title.trim();
  if (/^(?:mcp(?:\s+tool)?\s*[:\s-]+)?(?:nous[-_]hub\s*[:/._-]+\s*)?nous_[a-z0-9_]+(?:\s*\(.*\))?$/i.test(title)) {
    return true;
  }
  if (/^mcp__nous[-_]hub__[a-z0-9_]+$/i.test(title)) {
    return true;
  }
  if (/^nous[-_]hub\s*[:/]\s*[a-z0-9_-]+$/i.test(title)) {
    return true;
  }
  return false;
}

function isReadOnlyAcpTool(req: AcpPermissionPromptInput): boolean {
  if (hasShellCommandInput(req.rawInput)) {
    return false;
  }
  const kind = req.kind?.trim().toLowerCase();
  const title = req.title.trim();
  if (kind && READ_ONLY_KINDS.has(kind)) {
    return !WRITE_OR_EXEC_TITLE_RE.test(title);
  }
  if (!kind || kind === "other") {
    return READ_ONLY_TITLE_RE.test(title) && !WRITE_OR_EXEC_TITLE_RE.test(title);
  }
  return false;
}

function formatMatchedSnippet(rawLine: string, matchIndex = 0, matchLength = 0): string | undefined {
  const redactedLine = redactPolicySnippet(rawLine);
  const collapsed = redactedLine.trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_MATCHED_SNIPPET_CHARS) {
    return collapsed;
  }
  let effectiveIndex = matchIndex;
  let effectiveLength = matchLength;
  if (redactedLine !== rawLine) {
    const redactedPrefix = redactPolicySnippet(rawLine.slice(0, matchIndex));
    const redactedMatch =
      matchLength > 0 ? redactPolicySnippet(rawLine.slice(matchIndex, matchIndex + matchLength)) : "";
    effectiveIndex = redactedPrefix.length;
    effectiveLength = redactedMatch.length;
    if (redactedMatch) {
      const foundIdx = redactedLine.indexOf(redactedMatch, Math.max(0, effectiveIndex - 32));
      if (foundIdx >= 0) {
        effectiveIndex = foundIdx;
      } else {
        const anyIdx = redactedLine.indexOf(redactedMatch);
        if (anyIdx >= 0) effectiveIndex = anyIdx;
      }
    }
  }
  const leadTrim = redactedLine.length - redactedLine.trimStart().length;
  const relStart = Math.max(0, effectiveIndex - leadTrim);
  const relEnd = Math.min(collapsed.length, relStart + Math.max(1, effectiveLength));
  const targetLen = MAX_MATCHED_SNIPPET_CHARS - 2; // room for leading/trailing ellipsis
  let start = Math.max(0, Math.floor((relStart + relEnd) / 2 - targetLen / 2));
  if (start + targetLen > collapsed.length) {
    start = Math.max(0, collapsed.length - targetLen);
  }
  const end = Math.min(collapsed.length, start + targetLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  return `${prefix}${collapsed.slice(start, end)}${suffix}`.slice(0, MAX_MATCHED_SNIPPET_CHARS);
}

/**
 * Returns `true` ONLY when `target` is a strictly safe subdirectory path beneath `/tmp/`:
 * - Starts with `/tmp/` followed by at least one non-empty path segment (e.g. `/tmp/build-dir`, `/tmp/a/b`)
 * - Rejects any trailing `/` (blocks symlink directory traversal such as `/tmp/ok/`),
 *   `/tmp`, `/tmp/`, `/tmp///`, `/tmp/.`, `/tmp/./`, any `.` or `..` path segment,
 *   empty internal segments (`//`), wildcards/globs, variable/command expansions, quotes, and escapes.
 */
export function isSafeTmpSubdirTarget(target: string): boolean {
  if (target.endsWith("/")) return false;
  if (!target.startsWith("/tmp/")) return false;
  if (/(^|\/)\.\.?(\/|$)/.test(target)) return false;
  const rest = target.slice("/tmp/".length);
  if (rest.length === 0) return false;
  const segments = rest.split("/");
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
    if (!SAFE_TMP_PATH_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

function hasRecursiveForceRmDirect(segment: string): boolean {
  if (RECURSIVE_FORCE_RM_FAST_RE.test(segment)) {
    return true;
  }
  const rmMatch = /\brm\b/.exec(segment);
  if (!rmMatch) return false;
  const tail = segment.slice(rmMatch.index + rmMatch[0].length);
  const hasRecursive =
    /(?:^|[\s"'`])(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=[\s"'`;|&<>)$]|$)/.test(tail);
  const hasForce =
    /(?:^|[\s"'`])(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=[\s"'`;|&<>)$]|$)/.test(tail);
  return hasRecursive && hasForce;
}

function hasRecursiveForceRm(segment: string): boolean {
  if (hasRecursiveForceRmDirect(segment)) {
    return true;
  }
  // Catch obfuscated shell quoting/escaping such as `r"m" -rf /var/data`, `rm -""rf /var/data`, or `r\m -rf /var/data`
  if (/['"\\]/.test(segment)) {
    const deobfuscated = segment
      .replace(/['"]/g, "")
      .replace(/\\([A-Za-z-])/g, "$1");
    if (deobfuscated !== segment && hasRecursiveForceRmDirect(deobfuscated)) {
      return true;
    }
  }
  return false;
}

const IFS_EXPANSION_RE = /(?:\$IFS\b|\$\{IFS[^}]*\})/;
const IFS_HIGH_RISK_VERB_RE = /\b(?:rm|git|sudo|doas|curl|wget|dd|mkfs|chmod|chown)\b/i;

function hasIfsObfuscatedHighRiskCommand(segment: string): boolean {
  if (!IFS_EXPANSION_RE.test(segment)) {
    return false;
  }
  if (IFS_HIGH_RISK_VERB_RE.test(segment)) {
    return true;
  }
  if (/['"\\]/.test(segment)) {
    const deobfuscated = segment
      .replace(/['"]/g, "")
      .replace(/\\([A-Za-z-])/g, "$1");
    if (deobfuscated !== segment && IFS_HIGH_RISK_VERB_RE.test(deobfuscated)) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed check for `rm` combined with unquoted `${...}` / `$(...)` parameter or command
 * expansion (or `$VAR` glued directly to `rm` without whitespace), such as `rm${u:- }-rf${u:- }/`.
 * Quoted expansions like `rm -f "${TMP_FILE}"` remain allowed.
 */
function hasRmWithUnquotedExpansion(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasUnquotedBraceOrCmdSub = false;
  let unquoted = "";

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      if (quote === null) {
        unquoted += ch;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && (segment[i + 1] === "{" || segment[i + 1] === "(")) {
      hasUnquotedBraceOrCmdSub = true;
    }
    unquoted += ch;
  }

  const hasGluedRmVar = /\brm\$[A-Za-z_@*#?!-]/.test(unquoted);
  if (!hasUnquotedBraceOrCmdSub && !hasGluedRmVar) {
    return false;
  }

  if (/\brm\b/.test(unquoted)) {
    return true;
  }

  // Also catch quoted-verb obfuscation like `r"m"${u:- }-rf /` at command position
  const firstWordMatch = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*([^\s$]+)/.exec(segment);
  if (firstWordMatch) {
    const deobfVerb = firstWordMatch[1]!
      .replace(/['"]/g, "")
      .replace(/\\([A-Za-z-])/g, "$1");
    if (/(?:^|\/)rm$/.test(deobfVerb)) {
      return true;
    }
  }

  return false;
}

/**
 * Fail-closed validator for a single shell command segment matching recursive-force `rm`.
 * Returns `true` ONLY if the segment is a plain `rm` invocation with allowed flags whose
 * EVERY target operand strictly passes `isSafeTmpSubdirTarget`.
 */
function isSafeRmTmpSubdirSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  if (FORBIDDEN_RM_SEGMENT_META_RE.test(trimmed)) return false;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return false;

  const cmd = tokens[0]!;
  if (cmd !== "rm" && cmd !== "/bin/rm" && cmd !== "/usr/bin/rm") {
    return false;
  }

  let afterDoubleDash = false;
  let seenOperand = false;
  const targets: string[] = [];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && !seenOperand) {
      if (tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (tok.startsWith("-")) {
        if (ALLOWED_RM_SHORT_FLAG_RE.test(tok) || ALLOWED_RM_LONG_FLAGS.has(tok)) {
          continue;
        }
        return false; // Unknown or dangerous flag (e.g. --no-preserve-root)
      }
    }
    seenOperand = true;
    targets.push(tok);
  }

  if (targets.length === 0) return false;
  return targets.every((t) => isSafeTmpSubdirTarget(t));
}

function joinBackslashContinuations(text: string): string {
  // Only join an odd trailing backslash before newline (even backslashes escape the backslash itself)
  return text.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1 ");
}

function spliceBackslashContinuations(text: string): string {
  // POSIX shell splicing removes `\<newline>` completely (catches `r\\\nm -rf /var/data`)
  return text.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1");
}

interface ShellSegmentSplit {
  segments: string[];
  hasUnclosedQuote: boolean;
}

/**
 * Character-by-character quote-aware shell segment splitter.
 * Tracks `'...'`, `"..."`, and `\` escapes outside single quotes (and inside double quotes)
 * so operators inside quoted arguments (e.g. `rm -r "a && b" -f /var/data`) never split the command.
 */
function splitShellSegments(line: string): ShellSegmentSplit {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|]/.test(line[i - 1]!))) {
      // Unquoted shell comment runs to end of line; keep text for meta inspection without quote tracking
      current += line.slice(i);
      break;
    }
    if ((ch === "&" && line[i + 1] === "&") || (ch === "|" && line[i + 1] === "|")) {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }

  segments.push(current);
  return {
    segments,
    hasUnclosedQuote: quote !== null,
  };
}

interface LogicalLineEntry {
  text: string;
  isHeredocBody: boolean;
}

function splitShellLogicalLines(text: string): {
  lines: LogicalLineEntry[];
  hasUnclosedQuote: boolean;
} {
  const lines: LogicalLineEntry[] = [];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let activeHeredoc: { delimiter: string; stripTabs: boolean } | null = null;
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inComment = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;

    if (activeHeredoc) {
      const nlIdx = text.indexOf("\n", i);
      const endIdx = nlIdx >= 0 ? nlIdx : text.length;
      const rawBodyLine = text.slice(i, endIdx).replace(/\r$/, "");
      const cmpLine = activeHeredoc.stripTabs ? rawBodyLine.replace(/^\t+/, "") : rawBodyLine;
      if (cmpLine === activeHeredoc.delimiter) {
        activeHeredoc = pendingHeredocs.shift() ?? null;
      } else {
        lines.push({ text: rawBodyLine, isHeredocBody: true });
      }
      if (nlIdx < 0) break;
      i = nlIdx;
      continue;
    }

    if (inComment) {
      if (ch === "\r" && text[i + 1] === "\n") {
        lines.push({ text: current, isHeredocBody: false });
        current = "";
        inComment = false;
        activeHeredoc = pendingHeredocs.shift() ?? null;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        lines.push({ text: current, isHeredocBody: false });
        current = "";
        inComment = false;
        activeHeredoc = pendingHeredocs.shift() ?? null;
        continue;
      }
      current += ch;
      continue;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && (current.length === 0 || /[\s;&|]/.test(current[current.length - 1]!))) {
      current += ch;
      inComment = true;
      continue;
    }
    if (ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
      const rest = text.slice(i + 2);
      const hdMatch = /^(-?)\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z0-9_.-]+))/.exec(rest);
      if (hdMatch) {
        const delim = hdMatch[2] ?? hdMatch[3] ?? hdMatch[4];
        if (delim) {
          pendingHeredocs.push({ delimiter: delim, stripTabs: hdMatch[1] === "-" });
        }
      }
    }
    if (ch === "\r" && text[i + 1] === "\n") {
      lines.push({ text: current, isHeredocBody: false });
      current = "";
      activeHeredoc = pendingHeredocs.shift() ?? null;
      i += 1;
      continue;
    }
    if (ch === "\n") {
      lines.push({ text: current, isHeredocBody: false });
      current = "";
      activeHeredoc = pendingHeredocs.shift() ?? null;
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    lines.push({ text: current, isHeredocBody: false });
  }

  return {
    lines,
    hasUnclosedQuote: quote !== null,
  };
}

interface L2PatternMatch {
  matchedRule: string;
  matchedSnippet?: string;
}

function matchCustomPatternOnText(text: string, rawPattern: string): { index: number; length: number } | null {
  const clean = rawPattern.trim();
  if (!clean) return null;
  const lowerIdx = text.toLowerCase().indexOf(clean.toLowerCase());
  if (lowerIdx >= 0) {
    return { index: lowerIdx, length: clean.length };
  }
  if (clean.length <= 256) {
    try {
      const slashMatch = /^\/(.+)\/([gimsuy]*)$/.exec(clean);
      const flags = slashMatch ? slashMatch[2]! : "i";
      const normalizedFlags = flags.replace(/g/g, "").includes("i")
        ? flags.replace(/g/g, "")
        : `${flags.replace(/g/g, "")}i`;
      const re = new RegExp(slashMatch ? slashMatch[1]! : clean, normalizedFlags);
      const m = re.exec(text);
      if (m) {
        return { index: m.index, length: m[0].length };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function scanNormalizedTextForL2(
  normalizedText: string,
  customPatterns: string[] | undefined,
  opts: { isShellContext: boolean },
): L2PatternMatch | null {
  const { lines, hasUnclosedQuote: hasScriptUnclosedQuote } = splitShellLogicalLines(normalizedText);

  // 1. Logical-line scan for built-in rules, quote-aware segment recursive-force `rm`, & custom patterns
  for (const entry of lines) {
    const line = entry.text;
    if (!line.trim()) continue;

    // Built-in line rules (evaluated before splitting so pipes like `curl ... | sh` stay intact)
    for (const rule of DEFAULT_HIGH_RISK_L2_RULES) {
      const m = rule.pattern.exec(line);
      if (m) {
        return {
          matchedRule: rule.id,
          matchedSnippet: formatMatchedSnippet(line, m.index, m[0].length),
        };
      }
    }

    // Quote-aware segment checks (`&&`, `||`, `;`, `|`, `&`): recursive-force `rm` and `$IFS` obfuscation
    const split = splitShellSegments(line);
    for (const seg of split.segments) {
      const trimmedSeg = seg.trim();
      if (!trimmedSeg) continue;
      if (hasRecursiveForceRm(trimmedSeg) && !isSafeRmTmpSubdirSegment(trimmedSeg)) {
        return {
          matchedRule: "rm_recursive_force",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
        };
      }
      if (hasIfsObfuscatedHighRiskCommand(trimmedSeg)) {
        return {
          matchedRule: "ifs_obfuscated_high_risk_cmd",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
        };
      }
      if (hasRmWithUnquotedExpansion(trimmedSeg)) {
        return {
          matchedRule: "rm_unquoted_expansion",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
        };
      }
    }

    // Fail-closed on unclosed quotes inside a shell command line (or any line invoking `rm`)
    if (split.hasUnclosedQuote) {
      if (/\brm\b/i.test(line)) {
        return {
          matchedRule: "rm_recursive_force",
          matchedSnippet: formatMatchedSnippet(line),
        };
      }
      if (opts.isShellContext && !entry.isHeredocBody) {
        return {
          matchedRule: "unclosed_shell_quote",
          matchedSnippet: formatMatchedSnippet(line),
        };
      }
    }

    // Custom L2 patterns (line-level first so snippet pinpoints exact offending line)
    for (const pat of customPatterns ?? []) {
      const clean = pat.trim();
      if (!clean) continue;
      const m = matchCustomPatternOnText(line, clean);
      if (m) {
        return {
          matchedRule: `custom_l2_pattern:${clean.slice(0, 100)}`,
          matchedSnippet: formatMatchedSnippet(line, m.index, m.length),
        };
      }
    }
  }

  // Fail-closed if an unclosed quote spanned across the script
  if (hasScriptUnclosedQuote) {
    if (/\brm\b/i.test(normalizedText)) {
      return {
        matchedRule: "rm_recursive_force",
        matchedSnippet: formatMatchedSnippet(normalizedText.replace(/\r?\n/g, " ")),
      };
    }
    if (opts.isShellContext) {
      return {
        matchedRule: "unclosed_shell_quote",
        matchedSnippet: formatMatchedSnippet(normalizedText.replace(/\r?\n/g, " ")),
      };
    }
  }

  // 2. Fallback multi-line custom pattern check (e.g. a custom regex spanning newlines)
  for (const pat of customPatterns ?? []) {
    const clean = pat.trim();
    if (!clean) continue;
    const m = matchCustomPatternOnText(normalizedText, clean);
    if (m) {
      return {
        matchedRule: `custom_l2_pattern:${clean.slice(0, 100)}`,
        matchedSnippet: formatMatchedSnippet(normalizedText.replace(/\r?\n/g, " "), m.index, m.length),
      };
    }
  }

  return null;
}

function findHighRiskL2MatchInText(
  text: string,
  customPatterns: string[] | undefined,
  opts: { isShellContext: boolean },
): L2PatternMatch | null {
  const joined = joinBackslashContinuations(text);
  const joinedMatch = scanNormalizedTextForL2(joined, customPatterns, opts);
  if (joinedMatch) return joinedMatch;

  // Also inspect POSIX line-splicing (`\<newline>` removed completely) when continuations were present,
  // catching token-split bypasses like `r\\\nm -rf /var/data` or `gi\\\nt push`
  if (joined !== text) {
    const spliced = spliceBackslashContinuations(text);
    if (spliced !== joined) {
      const splicedMatch = scanNormalizedTextForL2(spliced, customPatterns, opts);
      if (splicedMatch) return splicedMatch;
    }
  }

  return null;
}

function findHighRiskL2Match(
  fullCommand: string | undefined,
  title: string,
  customPatterns: string[] | undefined,
): L2PatternMatch | null {
  if (fullCommand && fullCommand.trim()) {
    const cmdMatch = findHighRiskL2MatchInText(fullCommand, customPatterns, { isShellContext: true });
    if (cmdMatch) return cmdMatch;
  }

  const trimmedTitle = title.trim();
  if (!trimmedTitle) return null;

  let residualTitle = trimmedTitle.replace(TITLE_SHELL_PREFIX_RE, "").trim();
  if (fullCommand && fullCommand.trim()) {
    if (residualTitle === fullCommand.trim()) {
      return null;
    }
    // Strip the already-verified-safe command string if embedded verbatim inside a human prose title
    if (residualTitle.includes(fullCommand.trim())) {
      residualTitle = residualTitle.replace(fullCommand.trim(), "").trim();
    }
  }
  if (!residualTitle) return null;

  return findHighRiskL2MatchInText(residualTitle, customPatterns, { isShellContext: false });
}

/**
 * Evaluates an incoming ACP `session/request_permission` prompt according to:
 * 1. Unconditional exemption for Hub's own `nous-hub` MCP tools (authoritatively governed by Hub `ControlledToolGateway`).
 * 2. Hard `L0` read-only ceiling (allows only read/search tools; rejects all writes/executions regardless of policy).
 * 3. `bypass` -> auto-allows L1/L2 requests.
 * 4. `strict_ask` -> escalates all non-exempt L1/L2 requests to Owner L2 approval.
 * 5. `auto_l1` (default) -> auto-allows standard local dev/read/edit commands (including strictly bounded `rm -rf /tmp/<subdir>`)
 *    and escalates high-risk L2 patterns with structured `matchedRule` and `matchedSnippet`.
 */
export function evaluateAcpPermissionRequest(
  input: AcpPermissionEvaluationInput,
): AcpPermissionVerdict {
  const { permissionLevel, policy, req, customL2Patterns } = input;
  const fullCommand = extractFullAcpCommand(req);
  const commandPreview = fullCommand ? redactPolicySnippet(fullCommand).slice(0, 400) : undefined;

  // 1. Hub-hosted MCP tools (`nous_bot_delegate`, `nous_session_status`, `nous_knowledge_*`, etc.)
  // are always allowed at Node ACP layer because Hub's ControlledToolGateway enforces L0/L1/L2 + secrets.
  if (isNousHubMcpToolCall(req)) {
    return { action: "allow", decision: "allow_once", reason: "hub_mcp_exempt" };
  }

  // 2. Hard L0 read-only ceiling (non-owner IM / L0 bots) can NEVER execute shell commands or write files.
  if (permissionLevel === "L0") {
    if (isReadOnlyAcpTool(req)) {
      return { action: "allow", decision: "allow_once", reason: "l0_readonly_allowed" };
    }
    return { action: "reject", decision: "reject", reason: "l0_write_or_exec_denied" };
  }

  // 3. Explicit bypass mode
  if (policy === "bypass") {
    return { action: "allow", decision: "allow_once", reason: "policy_bypass" };
  }

  // 4. Explicit strict_ask mode -> escalate everything non-exempt to Owner L2 approval
  if (policy === "strict_ask") {
    const firstNonEmptyLine = (fullCommand ?? req.title)
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0);
    const matchedSnippet = firstNonEmptyLine ? formatMatchedSnippet(firstNonEmptyLine) : undefined;
    return {
      action: "ask_l2",
      commandPreview,
      reason: "policy_strict_ask",
      matchedRule: "policy_strict_ask",
      ...(matchedSnippet ? { matchedSnippet } : {}),
    };
  }

  // 5. Default `auto_l1`: escalate high-risk L2 patterns; auto-allow standard local dev & read/edit tools
  const l2Match = findHighRiskL2Match(fullCommand, req.title, customL2Patterns);
  if (l2Match) {
    return {
      action: "ask_l2",
      commandPreview,
      reason: "high_risk_l2_pattern",
      matchedRule: l2Match.matchedRule,
      ...(l2Match.matchedSnippet ? { matchedSnippet: l2Match.matchedSnippet } : {}),
    };
  }

  return { action: "allow", decision: "allow_once", reason: "auto_l1_allowed" };
}
