import { posix, win32 } from "node:path";
import {
  DEFAULT_PROTECTED_BRANCH_PATTERNS,
  formatApprovalGrantScopeHint,
  inspectApprovalRuleOverrides,
  isHardL2Rule,
  isNousHubMcpServerName,
  parseApprovalTargetScope,
  type AcpPermissionPolicy,
  type ApprovalDecision,
  type ApprovalRiskTier,
  type ApprovalRuleOverride,
  type ApprovalRulesConfig,
  type InvariantGuardRule,
  type MatchedInvariantGuard,
  type PermissionLevel,
} from "@nous/protocol";
import { resolveCanonicalPath, type AllowedRootsCheckOptions } from "./allowed-roots.js";
import { evaluateReadOnlyRootsForAcpRequest } from "./readonly-guard.js";

export interface AcpPermissionPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
}

export interface AcpPermissionEvaluationInput {
  permissionLevel: PermissionLevel;
  policy: AcpPermissionPolicy;
  req: AcpPermissionPromptInput;
  /** Optional turn working directory for `readOnlyRoots` relative-path enforcement. */
  cwd?: string;
  /** Optional profile-level read-only directories (writes/edits/mutating shell commands hard-denied). */
  readOnlyRoots?: readonly string[];
  customL2Patterns?: string[];
  /** Optional merged Node + Bot fine-grained approval rules (`safeCleanRoots`, `protectedBranchPatterns`, `ruleOverrides`). */
  approvalRules?: ApprovalRulesConfig;
  /** Optional declarative L2 Invariant hard guardrails compiled from global + bot INVARIANTS.md. */
  invariantGuards?: readonly InvariantGuardRule[];
  /** Optional current Git branch name for classifying bare `git push` safely. */
  currentBranch?: string;
  /** Optional callback to check whether a scoped Soft L2 grant already covers `(matchedRule, targetScope)`. */
  isSoftGrantActive?: (matchedRule: string, targetScope: string) => boolean;
  /** Optional filesystem overrides for deterministic path tests. */
  pathOpts?: AllowedRootsCheckOptions;
}

export type AcpPermissionVerdict =
  | { action: "allow"; decision: ApprovalDecision; reason: string }
  | {
      action: "reject";
      decision: "reject";
      reason: string;
      commandPreview?: string;
      matchedPath?: string;
      detail?: string;
      matchedInvariantGuard?: MatchedInvariantGuard;
    }
  | {
      action: "ask_l2";
      commandPreview?: string;
      reason: string;
      matchedRule?: string;
      matchedSnippet?: string;
      denyAllowSession?: boolean;
      riskTier?: ApprovalRiskTier;
      grantScopeHint?: string;
      matchedInvariantGuard?: MatchedInvariantGuard;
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
  riskTier: ApprovalRiskTier;
  /** If true, match against unmasked SQL client lines as well as masked lines. */
  preserveSqlQuotes?: boolean;
}

const GIT_OPT_ARG_SRC = `(?:[^\\s"'\`;&|]|"[^"\\r\\n]*"|'[^'\\r\\n]*')+`;
const GIT_GLOBAL_OPTS_SRC = `(?:\\s+(?:(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env|super-prefix|attr-source))\\s+${GIT_OPT_ARG_SRC}|(?:-[Cc]${GIT_OPT_ARG_SRC}|--(?:git-dir|work-tree|namespace|config-env|super-prefix|exec-path|attr-source)=${GIT_OPT_ARG_SRC})|(?:-[pP]|--(?:no-pager|paginate|bare|no-replace-objects|no-lazy-fetch|no-optional-locks|no-advice|exec-path|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs))))*`;

const GIT_SUBCMD_FLAGS_SRC = `(?:\\s+(?:-[a-zA-Z]+|--[a-z][a-z0-9-]*(?:=[^\\s"'\`;&|]+)?))*`;
const SHELL_ENV_PREFIX_SRC = `(?:(?:(?:\\/[a-z0-9._-]+)+\\/)?env(?:\\s+(?:-[a-zA-Z0-9-]+|[A-Za-z_][A-Za-z0-9_]*=[^\\s;&|]*))*\\s+)?`;
const SHELL_ASSIGN_PREFIX_SRC = `(?:[A-Za-z_][A-Za-z0-9_]*=(?:[^\\s"'\`;&|]*|"[^"\\r\\n]*"|'[^'\\r\\n]*')\\s+)*`;
const CMD_POS_PREFIX_SRC = `(?:^|[;&|]\\s*)${SHELL_ASSIGN_PREFIX_SRC}${SHELL_ENV_PREFIX_SRC}(?:(?:\\/[a-z0-9._-]+)+\\/)?`;

/**
 * Default high-risk command rules evaluated against quote-aware, command-position-anchored shell text.
 * - `git push` is classified separately into `git_push_dangerous` (Hard L2) vs `git_push_feature` (Soft L2).
 * - `rm -rf`, PowerShell `Remove-Item -Recurse -Force`, and Windows `rmdir /s` are evaluated separately
 *   with cross-platform safe temp/clean root validation.
 */
const DEFAULT_HIGH_RISK_L2_RULES: readonly HighRiskL2Rule[] = [
  {
    id: "git_reset_hard",
    riskTier: "hard_l2",
    pattern: new RegExp(
      `\\bgit${GIT_GLOBAL_OPTS_SRC}\\s+reset${GIT_SUBCMD_FLAGS_SRC}\\s+--hard\\b`,
      "i",
    ),
  },
  {
    id: "git_clean_force",
    riskTier: "hard_l2",
    pattern: new RegExp(
      `\\bgit${GIT_GLOBAL_OPTS_SRC}\\s+clean${GIT_SUBCMD_FLAGS_SRC}\\s+(?:-[a-zA-Z]*f[a-zA-Z]*|--force\\b)`,
      "i",
    ),
  },
  {
    id: "privilege_escalation",
    riskTier: "hard_l2",
    pattern: new RegExp(`${CMD_POS_PREFIX_SRC}(?:sudo|doas)\\s+`, "i"),
  },
  {
    id: "system_destructive_cmd",
    riskTier: "hard_l2",
    // Strictly anchored to shell command position (never matches `srv.shutdown`, `--shutdown`, `->halt`, `::reboot`, etc.)
    pattern: new RegExp(
      `${CMD_POS_PREFIX_SRC}(?:mkfs(?:\\.[a-z0-9]+)?(?=$|[\\s;&|]|\\$IFS|\\$\\{IFS)|dd(?:\\s+[^;&|\\r\\n]*?)?\\s+if=|(?:shutdown|reboot|halt|poweroff)(?=$|[\\s;&|]))`,
      "i",
    ),
  },
  {
    id: "chmod_recursive_777",
    riskTier: "hard_l2",
    pattern: new RegExp(`${CMD_POS_PREFIX_SRC}chmod\\s+-[a-zA-Z]*R[a-zA-Z]*\\s+777\\b`, "i"),
  },
  {
    id: "remote_script_pipe_shell",
    riskTier: "hard_l2",
    pattern: new RegExp(
      `\\b(?:curl|wget)\\b(?:[^;\\r\\n|"']|\\|(?!\\|)|"[^"\\r\\n]*"|'[^'\\r\\n]*')*(?<!\\|)\\|(?!\\|)&?\\s*${SHELL_ENV_PREFIX_SRC}(?:(?:\\/[a-z0-9._-]+)+\\/)?(?:ba|z|da|k)?sh\\b`,
      "i",
    ),
  },
  {
    id: "remote_script_process_sub",
    riskTier: "hard_l2",
    pattern: new RegExp(
      `(?:^|[\\s;&|])${SHELL_ENV_PREFIX_SRC}(?:(?:\\/[a-z0-9._-]+)+\\/)?(?:ba|z|da|k)?sh\\b[^\\r\\n;&]*<\\(\\s*(?:curl|wget)\\b`,
      "i",
    ),
  },
  {
    id: "remote_script_eval",
    riskTier: "hard_l2",
    pattern: /\beval\b[^\r\n;&]*(?:\$\(\s*(?:curl|wget)\b|`\s*(?:curl|wget)\b)/i,
  },
  {
    id: "sql_destructive_ddl",
    riskTier: "hard_l2",
    preserveSqlQuotes: true,
    pattern: /\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i,
  },
];

const RECURSIVE_FORCE_RM_FAST_RE =
  /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/i;

/**
 * Shell metacharacters forbidden anywhere inside an `rm` segment exempted as L1 safe clean target:
 * quotes, escapes, variable/command expansion, globs, braces, subshells, redirections, comments, NUL.
 */
const FORBIDDEN_RM_SEGMENT_META_RE = /['"`\\$(){}[\]*?~!<>\0#]/;
const FORBIDDEN_WIN_CLEAN_META_RE = /['"`$(){}[\]*?~!<>\0#]/;

const ALLOWED_RM_SHORT_FLAG_RE = /^-[rfRvdiI]+$/;
const ALLOWED_RM_LONG_FLAGS = new Set(["--recursive", "--force", "--verbose", "--dir"]);
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._@+:-]+$/;

const POLICY_SECRET_PATTERNS: ReadonlyArray<{
  regex: RegExp;
  replacement: string;
}> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\-]*/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /(?<![A-Za-z0-9_])(bot)?\d{8,12}:[A-Za-z0-9_-]{30,}\b/g,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bnous_[a-f0-9]{16,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /(https?:\/\/[^/\s:@]+:)(?!\[REDACTED)([^@\s]+)(@)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex: /\b(Bearer\s+)(?!\$|\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /\b(Authorization\s*:\s*Token\s+)(?!\$|\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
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
      if (typeof raw === "string" && isNousHubMcpServerName(raw)) {
        return true;
      }
    }
    for (const toolKey of ["tool", "toolName", "tool_name", "name"]) {
      const raw = obj[toolKey];
      if (typeof raw === "string") {
        const norm = raw.trim();
        if (
          /^(?:mcp__nous[-_]hub(?:[-_][a-z0-9]{4,24})?__)?nous_[a-z0-9_]+$/i.test(norm) ||
          /^nous[-_]hub(?:[-_][a-z0-9]{4,24})?\s*[:/]\s*nous_[a-z0-9_]+$/i.test(norm)
        ) {
          return true;
        }
      }
    }
  }

  const title = req.title.trim();
  if (
    /^(?:mcp(?:\s+tool)?\s*[:\s-]+)?(?:nous[-_]hub(?:[-_][a-z0-9]{4,24})?\s*[:/._-]+\s*)?nous_[a-z0-9_]+(?:\s*\(.*\))?$/i.test(
      title,
    )
  ) {
    return true;
  }
  if (/^mcp__nous[-_]hub(?:[-_][a-z0-9]{4,24})?__[a-z0-9_]+$/i.test(title)) {
    return true;
  }
  if (/^nous[-_]hub(?:[-_][a-z0-9]{4,24})?\s*[:/]\s*[a-z0-9_-]+$/i.test(title)) {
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
  const targetLen = MAX_MATCHED_SNIPPET_CHARS - 2;
  let start = Math.max(0, Math.floor((relStart + relEnd) / 2 - targetLen / 2));
  if (start + targetLen > collapsed.length) {
    start = Math.max(0, collapsed.length - targetLen);
  }
  const end = Math.min(collapsed.length, start + targetLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  return `${prefix}${collapsed.slice(start, end)}${suffix}`.slice(0, MAX_MATCHED_SNIPPET_CHARS);
}

function areSafeSegments(segments: string[]): boolean {
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
    if (!SAFE_PATH_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

/**
 * Returns `true` ONLY when `target` is a strictly safe subdirectory path beneath `/tmp/`:
 * - Starts with `/tmp/` followed by at least one non-empty path segment (e.g. `/tmp/build-dir`, `/tmp/a/b`)
 * - Rejects any trailing `/`, `/tmp`, `/tmp/`, `/tmp///`, `.` or `..` segments, empty internal segments (`//`),
 *   wildcards/globs, variable/command expansions, quotes, and escapes.
 */
export function isSafeTmpSubdirTarget(target: string): boolean {
  if (target.endsWith("/")) return false;
  if (!target.startsWith("/tmp/")) return false;
  if (/(^|\/)\.\.?(\/|$)/.test(target)) return false;
  const rest = target.slice("/tmp/".length);
  if (rest.length === 0) return false;
  return areSafeSegments(rest.split("/"));
}

function isWindowsStylePath(p: string): boolean {
  return (
    /^[a-zA-Z]:[\\/]/.test(p) ||
    /^%(?:TEMP|TMP)%[\\/]/i.test(p) ||
    /^\$env:(?:TEMP|TMP)[\\/]/i.test(p)
  );
}

/**
 * Cross-platform fail-closed validator for safe recursive delete targets:
 * - POSIX `/tmp/<subdir>`
 * - macOS `/private/tmp/<subdir>`, `/var/folders/<x>/<y>/T/<subdir>`, `/private/var/folders/<x>/<y>/T/<subdir>`
 * - Windows `<Drive>:\Windows\Temp\<subdir>`, `<Drive>:\Temp\<subdir>`, `<Drive>:\Users\<user>\AppData\Local\Temp\<subdir>`,
 *   `%TEMP%\<subdir>`, `%TMP%\<subdir>`, `$env:TEMP\<subdir>`, `$env:TMP\<subdir>`
 * - Configured `safeCleanRoots` (strict child only — NEVER deleting the root itself, NEVER allowing trailing slash,
 *   `..`, wildcards, empty segments, or symlink escapes outside the canonical root!).
 */
export function isSafeCleanTarget(
  target: string,
  safeCleanRoots?: readonly string[],
  pathOpts?: AllowedRootsCheckOptions,
): boolean {
  if (!target || target.endsWith("/") || target.endsWith("\\")) return false;

  // 1a. PowerShell `$env:TEMP\<subdir>` or `$env:TMP\<subdir>` (strict child only, no extra metachars)
  const psEnvTempMatch = /^\$env:(?:TEMP|TMP)([\\/])(.+)$/i.exec(target);
  if (psEnvTempMatch) {
    const rest = psEnvTempMatch[2]!;
    if (
      FORBIDDEN_WIN_CLEAN_META_RE.test(rest) ||
      rest.includes("%") ||
      rest.includes("//") ||
      rest.includes("\\\\")
    ) {
      return false;
    }
    return areSafeSegments(rest.split(/[\\/]/));
  }

  if (FORBIDDEN_WIN_CLEAN_META_RE.test(target)) return false;

  // 1b. Windows `%TEMP%\<subdir>` or `%TMP%\<subdir>` (strict child only, no extra `%`)
  const envTempMatch = /^%(?:TEMP|TMP)%([\\/])(.+)$/i.exec(target);
  if (envTempMatch) {
    const rest = envTempMatch[2]!;
    if (rest.includes("%") || rest.includes("//") || rest.includes("\\\\")) return false;
    return areSafeSegments(rest.split(/[\\/]/));
  }
  if (target.includes("%")) return false;

  // 2. Built-in POSIX / macOS temp roots (must NOT contain backslashes)
  if (!target.includes("\\")) {
    if (isSafeTmpSubdirTarget(target)) return true;

    if (target.startsWith("/private/tmp/")) {
      const rest = target.slice("/private/tmp/".length);
      if (areSafeSegments(rest.split("/"))) return true;
    }

    const macVarFoldersMatch = /^\/(?:private\/)?var\/folders\/([^/]+)\/([^/]+)\/T\/(.+)$/.exec(target);
    if (macVarFoldersMatch) {
      const [, segA, segB, rest] = macVarFoldersMatch;
      if (
        segA &&
        segB &&
        rest &&
        areSafeSegments([segA, segB, ...rest.split("/")])
      ) {
        return true;
      }
    }
  }

  // 3. Built-in Windows temp roots (`<Drive>:\Windows\Temp\<subdir>`, `<Drive>:\Temp\<subdir>`,
  //    and `<Drive>:\Users\<user>\AppData\Local\Temp\<subdir>`)
  if (/^[a-zA-Z]:[\\/]/.test(target)) {
    if (target.includes("//") || target.includes("\\\\")) return false;
    const winTempMatch = /^[a-zA-Z]:[\\/]Windows[\\/]Temp[\\/](.+)$/i.exec(target);
    if (winTempMatch) {
      if (areSafeSegments(winTempMatch[1]!.split(/[\\/]/))) return true;
    }
    const driveTempMatch = /^[a-zA-Z]:[\\/]Temp[\\/](.+)$/i.exec(target);
    if (driveTempMatch) {
      if (areSafeSegments(driveTempMatch[1]!.split(/[\\/]/))) return true;
    }
    const winUserTempMatch =
      /^[a-zA-Z]:[\\/]Users[\\/]([^\\/]+)[\\/]AppData[\\/]Local[\\/]Temp[\\/](.+)$/i.exec(target);
    if (winUserTempMatch) {
      const userSeg = winUserTempMatch[1]!;
      const rest = winUserTempMatch[2]!;
      if (areSafeSegments([userSeg, ...rest.split(/[\\/]/)])) return true;
    }
  }

  // 4. Declarative `safeCleanRoots` (must be strict child, canonicalized against symlink/traversal escapes)
  const cleanRoots = (safeCleanRoots ?? []).map((r) => r.trim()).filter(Boolean);
  if (cleanRoots.length === 0) return false;

  // Reject any raw `..` / `.` segments or double slashes BEFORE canonicalization
  const targetIsWin = isWindowsStylePath(target);
  if (!targetIsWin && (!target.startsWith("/") || target.includes("\\") || target.includes("//"))) {
    return false;
  }
  if (targetIsWin && (target.includes("//") || target.includes("\\\\"))) {
    return false;
  }
  const rawParts = targetIsWin
    ? target.slice(3).split(/[\\/]/)
    : target.slice(1).split("/");
  if (!areSafeSegments(rawParts)) return false;

  const normTarget = resolveCanonicalPath(target, pathOpts);
  for (const rawRoot of cleanRoots) {
    const rootIsWin = isWindowsStylePath(rawRoot);
    if (rootIsWin !== targetIsWin) continue;
    const normRoot = resolveCanonicalPath(rawRoot, pathOpts);
    const pathMod = rootIsWin ? win32 : posix;
    const cmpRoot = rootIsWin ? normRoot.toLowerCase() : normRoot;
    const cmpTarget = rootIsWin ? normTarget.toLowerCase() : normTarget;
    const rel = pathMod.relative(cmpRoot, cmpTarget);
    if (
      rel === "" ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith("..") ||
      pathMod.isAbsolute(rel) ||
      /^[a-zA-Z]:/.test(rel)
    ) {
      continue;
    }
    const relSegs = rel.split(/[\\/]/);
    if (areSafeSegments(relSegs)) {
      return true;
    }
  }

  return false;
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

function isDoubleQuoteEscapable(next: string | undefined): boolean {
  return (
    next === '"' ||
    next === "\\" ||
    next === "$" ||
    next === "`" ||
    next === "\n" ||
    next === "\r"
  );
}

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
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && isDoubleQuoteEscapable(segment[i + 1])) escaped = true;
      else if (ch === '"') quote = null;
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
 * EVERY target operand strictly passes `isSafeCleanTarget`.
 */
function isSafeRmCleanSegment(
  segment: string,
  safeCleanRoots?: readonly string[],
  pathOpts?: AllowedRootsCheckOptions,
): boolean {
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
        return false;
      }
    }
    seenOperand = true;
    targets.push(tok);
  }

  if (targets.length === 0) return false;
  return targets.every((t) => isSafeCleanTarget(t, safeCleanRoots, pathOpts));
}

const POWERSHELL_REMOVE_ITEM_CMD_RE =
  /^\s*(?:(?:powershell|pwsh)(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*)?(?:remove-item|ri)(?=\s)/i;

function stripSafeOuterQuotes(token: string): string | null {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    const inner = token.slice(1, -1);
    if (!inner || inner.includes('"') || inner.includes("'")) {
      return null;
    }
    return inner;
  }
  return token;
}

function evaluatePowerShellRemoveItemSegment(
  rawSegment: string,
  maskedSegment: string,
  safeCleanRoots?: readonly string[],
  pathOpts?: AllowedRootsCheckOptions,
): boolean {
  if (!POWERSHELL_REMOVE_ITEM_CMD_RE.test(maskedSegment)) {
    return false;
  }
  // Single-file delete (`Remove-Item -LiteralPath $exe -Force` without `-Recurse`/`-r`)
  // is equivalent to `rm -f <file>` and belongs at L1; only recursive deletion triggers Soft L2.
  const hasRecurseFlag = /\s-(?:recurse|rec|r)\b/i.test(maskedSegment);
  if (!hasRecurseFlag) {
    return false;
  }

  // Check whether EVERY target path in the raw segment is strictly within safe temp / safeCleanRoots
  const trimmed = rawSegment.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  let i = 0;
  // Skip optional powershell / pwsh launcher prefix
  if (/^(?:powershell|pwsh)(?:\.exe)?$/i.test(tokens[0] ?? "")) {
    i++;
    while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
  }
  if (!/^(?:remove-item|ri)$/i.test(tokens[i] ?? "")) {
    return true;
  }
  i++;

  const targets: string[] = [];
  for (; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();
    if (
      lower === "-recurse" ||
      lower === "-rec" ||
      lower === "-r" ||
      lower === "-force" ||
      lower === "-verbose" ||
      lower === "-confirm:$false" ||
      lower === "-erroraction"
    ) {
      if (lower === "-erroraction" && tokens[i + 1]) {
        i++;
      }
      continue;
    }
    if (lower.startsWith("-erroraction:")) {
      continue;
    }
    if ((lower === "-path" || lower === "-literalpath") && tokens[i + 1]) {
      const unwrapped = stripSafeOuterQuotes(tokens[i + 1]!);
      if (!unwrapped) return true;
      targets.push(unwrapped);
      i++;
      continue;
    }
    if (lower.startsWith("-path:") || lower.startsWith("-literalpath:")) {
      const unwrapped = stripSafeOuterQuotes(tok.slice(tok.indexOf(":") + 1));
      if (!unwrapped) return true;
      targets.push(unwrapped);
      continue;
    }
    if (tok.startsWith("-")) {
      return true; // Unknown flag -> fail-closed to Soft L2
    }
    const unwrapped = stripSafeOuterQuotes(tok);
    if (!unwrapped) return true;
    targets.push(unwrapped);
  }

  if (targets.length === 0) return true;
  const allSafe = targets.every((t) => isSafeCleanTarget(t, safeCleanRoots, pathOpts));
  return !allSafe;
}

const WINDOWS_RMDIR_S_CMD_RE =
  /^\s*(?:cmd(?:\.exe)?\s+\/c\s+)?(?:rmdir|rd)\s+(?:\/[sq]\s+)*\/s\b/i;

function evaluateWindowsRmdirSegment(
  rawSegment: string,
  maskedSegment: string,
  safeCleanRoots?: readonly string[],
  pathOpts?: AllowedRootsCheckOptions,
): boolean {
  if (!WINDOWS_RMDIR_S_CMD_RE.test(maskedSegment)) {
    return false;
  }
  const trimmed = rawSegment.trim();
  if (FORBIDDEN_WIN_CLEAN_META_RE.test(trimmed)) {
    return true;
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  let i = 0;
  if (/^cmd(?:\.exe)?$/i.test(tokens[0] ?? "") && /^\/c$/i.test(tokens[1] ?? "")) {
    i = 2;
  }
  if (!/^(?:rmdir|rd)$/i.test(tokens[i] ?? "")) {
    return true;
  }
  i++;
  const targets: string[] = [];
  for (; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (/^\/[sq]$/i.test(tok)) continue;
    if (tok.startsWith("/")) return true;
    targets.push(tok);
  }
  if (targets.length === 0) return true;
  return !targets.every((t) => isSafeCleanTarget(t, safeCleanRoots, pathOpts));
}

function globMatchesBranch(pattern: string, branch: string): boolean {
  const cleanPat = pattern.trim();
  if (!cleanPat) return false;
  const escaped = cleanPat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(branch.trim());
}

function isProtectedBranch(branch: string, protectedBranchPatterns: readonly string[]): boolean {
  const clean = branch.trim().replace(/^refs\/heads\//i, "");
  if (!clean) return true;
  const patterns =
    protectedBranchPatterns.length > 0
      ? protectedBranchPatterns
      : DEFAULT_PROTECTED_BRANCH_PATTERNS;
  return patterns.some((p) => globMatchesBranch(p, clean));
}

function tokenizeSimpleShellWords(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let has = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      has = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      has = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && isDoubleQuoteEscapable(segment[i + 1])) escaped = true;
      else if (ch === '"') quote = null;
      else cur += ch;
      has = true;
      continue;
    }
    if (ch === "\\") {
      const next = segment[i + 1];
      if (
        /(?:^|=)[a-zA-Z]:/.test(cur) ||
        cur.startsWith("\\\\") ||
        cur.includes("=\\\\") ||
        (next && /[A-Za-z0-9._~-]/.test(next) && cur.includes("\\"))
      ) {
        cur += ch;
        has = true;
        continue;
      }
      escaped = true;
      has = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

const GIT_PUSH_DETECT_RE = new RegExp(`\\bgit${GIT_GLOBAL_OPTS_SRC}\\s+push\\b`, "i");

interface GitPushClassification {
  ruleId: "git_push_dangerous" | "git_push_feature";
  riskTier: ApprovalRiskTier;
  targetScope: string;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--attr-source",
]);

const GIT_PUSH_VALUE_FLAGS = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
  "--repo",
  "--signed",
]);

function classifyGitPushSegment(
  rawSegment: string,
  maskedSegment: string,
  protectedBranchPatterns: readonly string[],
  currentBranch?: string,
): GitPushClassification | null {
  if (!GIT_PUSH_DETECT_RE.test(maskedSegment)) {
    return null;
  }

  const tokens = tokenizeSimpleShellWords(rawSegment);
  // Locate `git` verb (skip leading env vars / env / command wrappers)
  let gitIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
    const base = t.replace(/^.*[/\\]/, "").toLowerCase();
    if (base === "env" || base === "command" || base === "builtin") {
      if (base === "env") {
        while (
          i + 1 < tokens.length &&
          (tokens[i + 1]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i + 1]!))
        ) {
          i++;
        }
      }
      continue;
    }
    if (base === "git" || base === "git.exe") {
      gitIdx = i;
      break;
    }
    // Check if `git` appeared inside a wrapper like `bash -c "git push ..."`
    if (base === "sh" || base === "bash" || base === "zsh" || base === "dash" || base === "ksh") {
      const cIdx = tokens.findIndex((x) => x === "-c" || x === "-lc");
      if (cIdx >= 0 && tokens[cIdx + 1]) {
        const innerTokens = tokenizeSimpleShellWords(tokens[cIdx + 1]!);
        const innerGit = innerTokens.findIndex((x) => /^(?:.*[/\\])?git(?:\.exe)?$/i.test(x));
        if (innerGit >= 0) {
          return classifyGitPushTokens(
            innerTokens.slice(innerGit + 1),
            protectedBranchPatterns,
            currentBranch,
          );
        }
      }
    }
    break;
  }

  if (gitIdx < 0) {
    return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
  }

  return classifyGitPushTokens(tokens.slice(gitIdx + 1), protectedBranchPatterns, currentBranch);
}

function classifyGitPushTokens(
  afterGit: string[],
  protectedBranchPatterns: readonly string[],
  currentBranch?: string,
): GitPushClassification | null {
  let idx = 0;
  while (idx < afterGit.length) {
    const a = afterGit[idx]!;
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      idx += 2;
      continue;
    }
    if (a.startsWith("-")) {
      idx++;
      continue;
    }
    break;
  }

  if ((afterGit[idx] ?? "").toLowerCase() !== "push") {
    return null;
  }

  const pushArgs = afterGit.slice(idx + 1);
  let dangerousFlag = false;
  let hasRepoFlag = false;
  const positional: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < pushArgs.length; i++) {
    const a = pushArgs[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      const lower = a.toLowerCase();
      if (
        lower === "--force" ||
        lower === "-f" ||
        lower === "--force-with-lease" ||
        lower.startsWith("--force-with-lease=") ||
        lower === "--force-if-includes" ||
        lower === "--delete" ||
        lower === "-d" ||
        lower === "--mirror" ||
        lower === "--all" ||
        lower === "--prune" ||
        lower === "--tags"
      ) {
        dangerousFlag = true;
        continue;
      }
      if (!a.startsWith("--") && a.length > 2 && /[fd]/i.test(a.slice(1))) {
        dangerousFlag = true;
        continue;
      }
      if (lower === "--repo" && pushArgs[i + 1]) {
        hasRepoFlag = true;
        i++;
        continue;
      }
      if (lower.startsWith("--repo=")) {
        hasRepoFlag = true;
        continue;
      }
      if (GIT_PUSH_VALUE_FLAGS.has(lower) && pushArgs[i + 1]) {
        i++;
        continue;
      }
      continue;
    }
    positional.push(a);
  }

  if (dangerousFlag) {
    return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
  }

  const refspecs = hasRepoFlag ? positional : positional.slice(1);
  if (refspecs.length === 0) {
    // Bare `git push` or `git push origin`: allow Soft L2 ONLY if currentBranch is known and non-protected
    const cleanBranch = currentBranch?.trim().replace(/^refs\/heads\//i, "");
    if (cleanBranch && !isProtectedBranch(cleanBranch, protectedBranchPatterns)) {
      return {
        ruleId: "git_push_feature",
        riskTier: "soft_l2",
        targetScope: cleanBranch,
      };
    }
    return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
  }

  const targetBranches: string[] = [];
  for (const rawRef of refspecs) {
    const ref = rawRef.trim();
    if (!ref) continue;
    // Leading `+` = force push; leading `:` = delete remote branch
    if (ref.startsWith("+") || ref.startsWith(":")) {
      return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
    }
    const colonIdx = ref.indexOf(":");
    const rawTarget = colonIdx >= 0 ? ref.slice(colonIdx + 1).trim() : ref;
    if (!rawTarget) {
      return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
    }
    if (rawTarget.toLowerCase().startsWith("refs/tags/")) {
      return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
    }
    let normalizedBranch = rawTarget.replace(/^refs\/heads\//i, "");
    if (normalizedBranch === "HEAD" || normalizedBranch === "@") {
      const cleanCurrent = currentBranch?.trim().replace(/^refs\/heads\//i, "");
      if (!cleanCurrent) {
        return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
      }
      normalizedBranch = cleanCurrent;
    }
    if (isProtectedBranch(normalizedBranch, protectedBranchPatterns)) {
      return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
    }
    targetBranches.push(normalizedBranch);
  }

  if (targetBranches.length === 0) {
    return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
  }

  return {
    ruleId: "git_push_feature",
    riskTier: "soft_l2",
    targetScope: targetBranches.join(","),
  };
}

function joinBackslashContinuations(text: string): string {
  return text.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1 ");
}

function spliceBackslashContinuations(text: string): string {
  return text.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1");
}

interface ShellSegmentToken {
  text: string;
  separatorAfter: string;
  startIndex: number;
}

interface ShellSegmentSplit {
  segments: string[];
  detailedSegments: ShellSegmentToken[];
  hasUnclosedQuote: boolean;
}

/**
 * Character-by-character quote-aware shell segment splitter.
 * Tracks `'...'`, `"..."`, and `\` escapes outside single quotes (and inside double quotes)
 * so operators inside quoted arguments never split the command, and records exact separators & offsets.
 */
function splitShellSegments(line: string): ShellSegmentSplit {
  const segments: string[] = [];
  const detailedSegments: ShellSegmentToken[] = [];
  let current = "";
  let segStart = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = (sep: string, nextStart: number) => {
    segments.push(current);
    detailedSegments.push({ text: current, separatorAfter: sep, startIndex: segStart });
    current = "";
    segStart = nextStart;
  };

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && isDoubleQuoteEscapable(line[i + 1])) escaped = true;
      else if (ch === '"') quote = null;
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
      current += line.slice(i);
      break;
    }
    if (
      (ch === "&" && line[i + 1] === "&") ||
      (ch === "|" && (line[i + 1] === "|" || line[i + 1] === "&"))
    ) {
      flush(line.slice(i, i + 2), i + 2);
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      // Keep `>&1` / `2>&1` / `&>` redirection syntax inside the current segment
      if (ch === "&" && (line[i - 1] === ">" || line[i + 1] === ">")) {
        current += ch;
        continue;
      }
      flush(ch, i + 1);
      continue;
    }
    current += ch;
  }

  detailedSegments.push({ text: current, separatorAfter: "", startIndex: segStart });
  segments.push(current);
  return {
    segments,
    detailedSegments,
    hasUnclosedQuote: quote !== null,
  };
}

const DATA_HEREDOC_CONSUMERS = new Set([
  "cat",
  "tee",
  "python",
  "python3",
  "node",
  "tsx",
  "ts-node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "jq",
  "awk",
  "gawk",
  "mawk",
  "sed",
  "grep",
  "rg",
  "wc",
  "sort",
  "head",
  "tail",
  "tr",
  "cut",
  "base64",
  "xxd",
  "diff",
  "patch",
  "git",
  "gh",
]);

const EXEC_HEREDOC_CONSUMERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "ash",
  "csh",
  "tcsh",
  "powershell",
  "pwsh",
  "cmd",
  "eval",
  "source",
  ".",
  "ssh",
  "sudo",
  "doas",
  "su",
  "xargs",
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "sqlcmd",
  "clickhouse-client",
  "duckdb",
]);

function extractSegmentCommandVerb(seg: string): string {
  const words = tokenizeSimpleShellWords(seg);
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    const base = w.replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
    if (base === "env") {
      i++;
      while (
        i < words.length &&
        (words[i]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))
      ) {
        i++;
      }
      continue;
    }
    if (base === "command" || base === "builtin" || base === "nohup" || base === "time") {
      i++;
      continue;
    }
    return base;
  }
  return "";
}

function isDataHeredocConsumerVerb(verb: string): boolean {
  if (!verb) return false;
  if (DATA_HEREDOC_CONSUMERS.has(verb)) return true;
  if (/^python3(?:\.\d+)+$/.test(verb)) return true;
  return false;
}

/**
 * Classifies whether a heredoc introduced on `headingLine` feeds a non-shell data consumer
 * (`cat`, `tee`, `python3`, `node`, `ruby`, `perl`, `jq`, `awk`, `sed`, or pure file redirection)
 * vs an execution consumer (`sh`, `bash`, `zsh`, `powershell`, `eval`, `ssh`, SQL clients, or
 * piped downstream into a shell like `cat <<'EOF' | bash`). Fail-closed!
 */
function classifyHeadingLineHeredocAsData(headingLine: string): boolean {
  const { detailedSegments } = splitShellSegments(headingLine);
  // Locate the segment containing `<<`
  let hdSegIdx = -1;
  for (let i = 0; i < detailedSegments.length; i++) {
    if (/(?<!<)<<(?!<)/.test(detailedSegments[i]!.text)) {
      hdSegIdx = i;
      break;
    }
  }
  if (hdSegIdx < 0) return false;

  const hdSeg = detailedSegments[hdSegIdx]!;
  const verb = extractSegmentCommandVerb(hdSeg.text);

  // Explicit shell/SQL executors are NEVER data heredocs
  if (EXEC_HEREDOC_CONSUMERS.has(verb)) return false;

  // Check downstream piped segments (`|` or `|&`) after the heredoc command: if ANY pipes into a shell/exec consumer -> NOT data heredoc!
  for (let j = hdSegIdx; j < detailedSegments.length - 1; j++) {
    const sep = detailedSegments[j]!.separatorAfter;
    if (sep !== "|" && sep !== "|&") break;
    const nextVerb = extractSegmentCommandVerb(detailedSegments[j + 1]!.text);
    if (!nextVerb || EXEC_HEREDOC_CONSUMERS.has(nextVerb)) {
      return false;
    }
  }

  // Must be a known non-shell data consumer (or pure redirection `<<'EOF' > file` with no command verb)
  if (!verb && />/.test(hdSeg.text)) {
    return true;
  }
  return isDataHeredocConsumerVerb(verb);
}

interface LogicalLineEntry {
  text: string;
  isHeredocBody: boolean;
  isDataHeredoc: boolean;
}

function splitShellLogicalLines(text: string): {
  lines: LogicalLineEntry[];
  hasUnclosedQuote: boolean;
} {
  const lines: LogicalLineEntry[] = [];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean; isDataHeredoc: boolean }> = [];
  let pendingForCurrentLine: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let activeHeredoc: { delimiter: string; stripTabs: boolean; isDataHeredoc: boolean } | null = null;
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inComment = false;

  const finishHeadingLine = () => {
    lines.push({ text: current, isHeredocBody: false, isDataHeredoc: false });
    if (pendingForCurrentLine.length > 0) {
      const isData = classifyHeadingLineHeredocAsData(current);
      for (const hd of pendingForCurrentLine) {
        pendingHeredocs.push({ ...hd, isDataHeredoc: isData });
      }
      pendingForCurrentLine = [];
    }
    current = "";
    inComment = false;
    activeHeredoc = pendingHeredocs.shift() ?? null;
  };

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
        lines.push({
          text: rawBodyLine,
          isHeredocBody: true,
          isDataHeredoc: activeHeredoc.isDataHeredoc,
        });
      }
      if (nlIdx < 0) break;
      i = nlIdx;
      continue;
    }

    if (inComment) {
      if (ch === "\r" && text[i + 1] === "\n") {
        finishHeadingLine();
        i += 1;
        continue;
      }
      if (ch === "\n") {
        finishHeadingLine();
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
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && isDoubleQuoteEscapable(text[i + 1])) escaped = true;
      else if (ch === '"') quote = null;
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
          pendingForCurrentLine.push({ delimiter: delim, stripTabs: hdMatch[1] === "-" });
        }
      }
    }
    if (ch === "\r" && text[i + 1] === "\n") {
      finishHeadingLine();
      i += 1;
      continue;
    }
    if (ch === "\n") {
      finishHeadingLine();
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    lines.push({ text: current, isHeredocBody: false, isDataHeredoc: false });
  }

  return {
    lines,
    hasUnclosedQuote: quote !== null,
  };
}

const INLINE_SHELL_EXEC_VERBS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "ash",
  "eval",
  "powershell",
  "pwsh",
  "cmd",
  "ssh",
]);

const INLINE_SQL_CLIENT_VERBS = new Set([
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "sqlcmd",
  "clickhouse-client",
  "duckdb",
]);

/**
 * Replaces standalone quoted string literals (like `rg "git push"`, `git commit -m "rm -rf"`,
 * `echo "shutdown"`) and unquoted `# ...` shell comments with equal-length placeholder characters
 * so command-verb regexes do not false-positive on data strings while preserving exact character
 * offsets for `formatMatchedSnippet`.
 *
 * Security guarantees:
 * - Inline shell executors (`bash -c`, `sh -c`, `eval`, `pwsh -c`, `cmd /c`, `ssh`) keep quoted payloads UNMASKED.
 * - Non-standalone word-glued quotes (`r"m"`, `-""rf`, `mkf"s"`) stay UNMASKED so obfuscation is caught.
 * - Unescaped `$(...)` and `` `...` `` command substitutions inside double quotes stay UNMASKED!
 */
function maskShellSegmentForRuleScan(
  segment: string,
  opts: { preserveSqlQuotes?: boolean } = {},
): string {
  const verb = extractSegmentCommandVerb(segment);
  if (INLINE_SHELL_EXEC_VERBS.has(verb)) {
    return segment;
  }
  if (opts.preserveSqlQuotes && INLINE_SQL_CLIENT_VERBS.has(verb)) {
    return segment;
  }

  const chars = segment.split("");
  let i = 0;
  let escaped = false;

  while (i < chars.length) {
    const ch = chars[i]!;
    if (escaped) {
      escaped = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      i++;
      continue;
    }
    // Unquoted shell comment -> replace with spaces
    if (ch === "#" && (i === 0 || /[\s;&|]/.test(chars[i - 1]!))) {
      for (let k = i; k < chars.length; k++) {
        chars[k] = " ";
      }
      break;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      const openIdx = i;
      let closeIdx = -1;
      let innerEsc = false;
      for (let j = openIdx + 1; j < chars.length; j++) {
        const c = chars[j]!;
        if (q === '"' && innerEsc) {
          innerEsc = false;
          continue;
        }
        if (q === '"' && c === "\\") {
          innerEsc = true;
          continue;
        }
        if (c === q) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx < 0) {
        // Unclosed quote: do NOT mask
        break;
      }

      const prevCh = openIdx > 0 ? chars[openIdx - 1]! : "";
      const nextCh = closeIdx + 1 < chars.length ? chars[closeIdx + 1]! : "";
      const isStandalone =
        (openIdx === 0 || /[\s=,:;(]/.test(prevCh)) &&
        (closeIdx + 1 === chars.length || /[\s;&|<>),]/.test(nextCh));

      if (isStandalone) {
        if (q === "'") {
          for (let k = openIdx + 1; k < closeIdx; k++) {
            chars[k] = chars[k] === "\n" ? "\n" : "_";
          }
        } else {
          // Inside double quotes: mask literal text, but KEEP unescaped `$(...)` and `` `...` `` executable!
          let k = openIdx + 1;
          let dqEsc = false;
          while (k < closeIdx) {
            const c = chars[k]!;
            if (dqEsc) {
              chars[k] = "_";
              dqEsc = false;
              k++;
              continue;
            }
            if (c === "\\") {
              chars[k] = "_";
              dqEsc = true;
              k++;
              continue;
            }
            if (c === "$" && k + 1 < closeIdx && chars[k + 1] === "(") {
              // Skip balanced $(...) so embedded commands stay visible to rules
              let depth = 1;
              k += 2;
              while (k < closeIdx && depth > 0) {
                if (chars[k] === "(") depth++;
                else if (chars[k] === ")") depth--;
                k++;
              }
              continue;
            }
            if (c === "`") {
              k++;
              while (k < closeIdx && chars[k] !== "`") k++;
              if (k < closeIdx) k++;
              continue;
            }
            chars[k] = c === "\n" ? "\n" : "_";
            k++;
          }
        }
      }

      i = closeIdx + 1;
      continue;
    }

    i++;
  }

  return chars.join("");
}

function buildMaskedLine(
  detailedSegments: ShellSegmentToken[],
  opts: { preserveSqlQuotes?: boolean } = {},
): string {
  let out = "";
  for (const seg of detailedSegments) {
    out += maskShellSegmentForRuleScan(seg.text, opts) + seg.separatorAfter;
  }
  return out;
}

interface L2PatternMatch {
  matchedRule: string;
  matchedSnippet?: string;
  riskTier: ApprovalRiskTier;
  denyAllowSession: boolean;
  grantScopeHint: string;
  targetScope: string;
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

interface ScanOptions {
  isShellContext: boolean;
  safeCleanRoots: readonly string[];
  protectedBranchPatterns: readonly string[];
  ruleOverrides: Record<string, ApprovalRuleOverride>;
  currentBranch?: string;
  isSoftGrantActive?: (matchedRule: string, targetScope: string) => boolean;
  pathOpts?: AllowedRootsCheckOptions;
}

function resolveMatchWithOverrides(
  rawMatch: {
    matchedRule: string;
    matchedSnippet?: string;
    baseRiskTier: ApprovalRiskTier;
    targetScope?: string;
  },
  opts: ScanOptions,
): { kind: "escalate"; match: L2PatternMatch } | { kind: "allow_continue" } {
  const matchedRule = rawMatch.matchedRule;
  const targetScope = rawMatch.targetScope?.trim() || "*";
  const grantScopeHint = formatApprovalGrantScopeHint(matchedRule, targetScope);

  // Immutable Hard L2 tier: can NEVER be downgraded by `ruleOverrides` or bypassed by grants
  if (rawMatch.baseRiskTier === "hard_l2" || isHardL2Rule(matchedRule)) {
    return {
      kind: "escalate",
      match: {
        matchedRule,
        ...(rawMatch.matchedSnippet ? { matchedSnippet: rawMatch.matchedSnippet } : {}),
        riskTier: "hard_l2",
        denyAllowSession: true,
        grantScopeHint,
        targetScope,
      },
    };
  }

  // Soft L2 rule: consult sanitized `ruleOverrides` and active scoped grants
  const override = opts.ruleOverrides[matchedRule];
  if (override === "allow_l1") {
    return { kind: "allow_continue" };
  }
  if (override === "hard_l2" || override === "ask_once") {
    return {
      kind: "escalate",
      match: {
        matchedRule,
        ...(rawMatch.matchedSnippet ? { matchedSnippet: rawMatch.matchedSnippet } : {}),
        riskTier: override === "hard_l2" ? "hard_l2" : "soft_l2",
        denyAllowSession: true,
        grantScopeHint,
        targetScope,
      },
    };
  }

  // Soft L2 with session/tree grant check
  if (opts.isSoftGrantActive && opts.isSoftGrantActive(matchedRule, targetScope)) {
    return { kind: "allow_continue" };
  }

  return {
    kind: "escalate",
    match: {
      matchedRule,
      ...(rawMatch.matchedSnippet ? { matchedSnippet: rawMatch.matchedSnippet } : {}),
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint,
      targetScope,
    },
  };
}

function scanNormalizedTextForL2(
  normalizedText: string,
  customPatterns: string[] | undefined,
  opts: ScanOptions,
): L2PatternMatch | null {
  const { lines, hasUnclosedQuote: hasScriptUnclosedQuote } = splitShellLogicalLines(normalizedText);
  let firstSoftMatch: L2PatternMatch | null = null;

  const consider = (raw: {
    matchedRule: string;
    matchedSnippet?: string;
    baseRiskTier: ApprovalRiskTier;
    targetScope?: string;
  }): L2PatternMatch | null => {
    const resolved = resolveMatchWithOverrides(raw, opts);
    if (resolved.kind === "allow_continue") {
      return null;
    }
    if (resolved.match.riskTier === "hard_l2") {
      return resolved.match;
    }
    if (!firstSoftMatch) {
      firstSoftMatch = resolved.match;
    }
    return null;
  };

  for (const entry of lines) {
    const line = entry.text;
    if (!line.trim()) continue;

    // Data heredocs (feeding `cat`, `tee`, `python3`, `node`, `ruby`, `perl`, `jq`, `awk`, `sed`, or file redirection)
    // contain non-shell text/code data and MUST NOT trigger shell-command L2 rules!
    if (entry.isHeredocBody && entry.isDataHeredoc) {
      continue;
    }

    const split = splitShellSegments(line);
    const maskedLine = buildMaskedLine(split.detailedSegments, { preserveSqlQuotes: false });
    const maskedSqlLine = buildMaskedLine(split.detailedSegments, { preserveSqlQuotes: true });

    // 1. Built-in line rules (evaluated before segment checks so multi-stage pipes like `curl ... | sh` stay intact)
    for (const rule of DEFAULT_HIGH_RISK_L2_RULES) {
      const targetLine = rule.preserveSqlQuotes ? maskedSqlLine : maskedLine;
      const m = rule.pattern.exec(targetLine);
      if (m) {
        const hardHit = consider({
          matchedRule: rule.id,
          matchedSnippet: formatMatchedSnippet(line, m.index, m[0].length),
          baseRiskTier: rule.riskTier,
        });
        if (hardHit) return hardHit;
      }
    }

    // 2. Quote-aware segment checks (`&&`, `||`, `;`, `|`, `&`):
    //    `git push` split, recursive-force `rm`, PowerShell `Remove-Item`, Windows `rmdir /s`, `$IFS` & `rm` expansion
    for (const segTok of split.detailedSegments) {
      const trimmedSeg = segTok.text.trim();
      if (!trimmedSeg) continue;
      const maskedSeg = maskShellSegmentForRuleScan(trimmedSeg);

      // 2a. `git push` -> `git_push_dangerous` (Hard L2) vs `git_push_feature` (Soft L2)
      const gitPush = classifyGitPushSegment(
        trimmedSeg,
        maskedSeg,
        opts.protectedBranchPatterns,
        opts.currentBranch,
      );
      if (gitPush) {
        // Use original `line` when line contains multiple segments with secret context or `trimmedSeg`
        const pushIdx = maskedLine.indexOf(maskedSeg, segTok.startIndex);
        const snippet = formatMatchedSnippet(
          line,
          pushIdx >= 0 ? pushIdx : segTok.startIndex,
          trimmedSeg.length,
        );
        const hardHit = consider({
          matchedRule: gitPush.ruleId,
          matchedSnippet: snippet,
          baseRiskTier: gitPush.riskTier,
          targetScope: gitPush.targetScope,
        });
        if (hardHit) return hardHit;
      }

      // 2b. Recursive-force `rm` (exempting strictly bounded cross-platform temp & `safeCleanRoots` subdirs).
      //     When combined with unquoted `${...}` / `$(...)` expansion, escalate directly to Hard L2 so Soft L2 grants cannot bypass it.
      const matchedRecursiveForceRm =
        hasRecursiveForceRm(maskedSeg) &&
        !isSafeRmCleanSegment(trimmedSeg, opts.safeCleanRoots, opts.pathOpts);
      if (matchedRecursiveForceRm) {
        const hasExpansion = hasRmWithUnquotedExpansion(trimmedSeg);
        const hardHit = consider({
          matchedRule: "rm_recursive_force",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
          baseRiskTier: hasExpansion ? "hard_l2" : "soft_l2",
        });
        if (hardHit) return hardHit;
      }

      // 2c. PowerShell `Remove-Item` / `ri` with `-Recurse` / `-Force` (command-position anchored, exempting safe clean roots)
      if (
        evaluatePowerShellRemoveItemSegment(
          trimmedSeg,
          maskedSeg,
          opts.safeCleanRoots,
          opts.pathOpts,
        )
      ) {
        const hardHit = consider({
          matchedRule: "powershell_remove_item_force",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
          baseRiskTier: "soft_l2",
        });
        if (hardHit) return hardHit;
      }

      // 2d. Windows `rmdir /s` (exempting safe clean roots)
      if (evaluateWindowsRmdirSegment(trimmedSeg, maskedSeg, opts.safeCleanRoots, opts.pathOpts)) {
        const hardHit = consider({
          matchedRule: "windows_rmdir_s",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
          baseRiskTier: "soft_l2",
        });
        if (hardHit) return hardHit;
      }

      // 2e. `$IFS` obfuscation with high-risk command verbs (Hard L2)
      if (hasIfsObfuscatedHighRiskCommand(maskedSeg)) {
        const hardHit = consider({
          matchedRule: "ifs_obfuscated_high_risk_cmd",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
          baseRiskTier: "hard_l2",
        });
        if (hardHit) return hardHit;
      }

      // 2f. `rm` with unquoted `${...}` / `$(...)` expansion when not already matched by `rm_recursive_force` (Hard L2)
      if (!matchedRecursiveForceRm && hasRmWithUnquotedExpansion(trimmedSeg)) {
        const hardHit = consider({
          matchedRule: "rm_unquoted_expansion",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
          baseRiskTier: "hard_l2",
        });
        if (hardHit) return hardHit;
      }
    }

    // 3. Fail-closed on unclosed quotes inside a shell command line (or any line invoking `rm`)
    if (split.hasUnclosedQuote) {
      if (/\brm\b/i.test(line)) {
        const hardHit = consider({
          matchedRule: "rm_recursive_force",
          matchedSnippet: formatMatchedSnippet(line),
          baseRiskTier: "soft_l2",
        });
        if (hardHit) return hardHit;
      }
      if (opts.isShellContext && !entry.isHeredocBody) {
        const hardHit = consider({
          matchedRule: "unclosed_shell_quote",
          matchedSnippet: formatMatchedSnippet(line),
          baseRiskTier: "soft_l2",
        });
        if (hardHit) return hardHit;
      }
    }

    // 4. Custom L2 patterns (line-level first so snippet pinpoints exact offending line)
    for (const pat of customPatterns ?? []) {
      const clean = pat.trim();
      if (!clean) continue;
      const m = matchCustomPatternOnText(line, clean);
      if (m) {
        const hardHit = consider({
          matchedRule: `custom_l2_pattern:${clean.slice(0, 100)}`,
          matchedSnippet: formatMatchedSnippet(line, m.index, m.length),
          baseRiskTier: "soft_l2",
        });
        if (hardHit) return hardHit;
      }
    }
  }

  // Fail-closed if an unclosed quote spanned across the script
  if (hasScriptUnclosedQuote) {
    if (/\brm\b/i.test(normalizedText)) {
      const hardHit = consider({
        matchedRule: "rm_recursive_force",
        matchedSnippet: formatMatchedSnippet(normalizedText.replace(/\r?\n/g, " ")),
        baseRiskTier: "soft_l2",
      });
      if (hardHit) return hardHit;
    }
    if (opts.isShellContext) {
      const hardHit = consider({
        matchedRule: "unclosed_shell_quote",
        matchedSnippet: formatMatchedSnippet(normalizedText.replace(/\r?\n/g, " ")),
        baseRiskTier: "soft_l2",
      });
      if (hardHit) return hardHit;
    }
  }

  // Fallback multi-line custom pattern check (skipping data heredoc bodies)
  const nonDataHeredocText = lines
    .filter((l) => !(l.isHeredocBody && l.isDataHeredoc))
    .map((l) => l.text)
    .join("\n");
  for (const pat of customPatterns ?? []) {
    const clean = pat.trim();
    if (!clean) continue;
    const m = matchCustomPatternOnText(nonDataHeredocText, clean);
    if (m) {
      const hardHit = consider({
        matchedRule: `custom_l2_pattern:${clean.slice(0, 100)}`,
        matchedSnippet: formatMatchedSnippet(
          nonDataHeredocText.replace(/\r?\n/g, " "),
          m.index,
          m.length,
        ),
        baseRiskTier: "soft_l2",
      });
      if (hardHit) return hardHit;
    }
  }

  return firstSoftMatch;
}

function findHighRiskL2MatchInText(
  text: string,
  customPatterns: string[] | undefined,
  opts: ScanOptions,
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
  opts: Omit<ScanOptions, "isShellContext">,
): L2PatternMatch | null {
  if (fullCommand && fullCommand.trim()) {
    const cmdMatch = findHighRiskL2MatchInText(fullCommand, customPatterns, {
      ...opts,
      isShellContext: true,
    });
    if (cmdMatch) return cmdMatch;
  }

  const trimmedTitle = title.trim();
  if (!trimmedTitle) return null;

  let residualTitle = trimmedTitle.replace(TITLE_SHELL_PREFIX_RE, "").trim();
  if (fullCommand && fullCommand.trim()) {
    if (residualTitle === fullCommand.trim()) {
      return null;
    }
    if (residualTitle.includes(fullCommand.trim())) {
      residualTitle = residualTitle.replace(fullCommand.trim(), "").trim();
    }
  }
  if (!residualTitle) return null;

  return findHighRiskL2MatchInText(residualTitle, customPatterns, {
    ...opts,
    isShellContext: false,
  });
}

const INVARIANT_GUARD_DIRECT_STACKED_QUANTIFIER_RE =
  /(?:[+*]|\{\d+,\d*\})\s*(?:[+*]|\{\d+,\d*\})/;
const INVARIANT_GUARD_NESTED_GROUP_QUANTIFIER_RE =
  /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\d*\})/;
const INVARIANT_GUARD_BACKREFERENCE_RE = /\\[1-9]/;

const INVARIANT_GUARD_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "TargetFile",
  "targetFile",
  "AbsolutePath",
  "absolutePath",
  "destination",
  "dest",
  "target",
  "targetPath",
  "newPath",
  "oldPath",
  "file",
  "dir",
  "directory",
] as const;

function compileSafeInvariantGuardRegex(pattern: string): RegExp | null {
  const clean = pattern.trim();
  if (!clean || clean.length > 256) return null;
  if (
    INVARIANT_GUARD_DIRECT_STACKED_QUANTIFIER_RE.test(clean) ||
    INVARIANT_GUARD_NESTED_GROUP_QUANTIFIER_RE.test(clean) ||
    INVARIANT_GUARD_BACKREFERENCE_RE.test(clean)
  ) {
    return null;
  }

  // Deep nested-quantifier scanner
  const groupStack: Array<{ hasRepeating: boolean }> = [];
  let inCharClass = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasRepeating: false });
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      if (!closed) continue;
      const next = clean[i + 1];
      const nextIsRepeat =
        next === "+" ||
        next === "*" ||
        (next === "{" && /^\{\s*\d+\s*,\s*\d*\s*\}/.test(clean.slice(i + 1)));
      if (nextIsRepeat) {
        if (closed.hasRepeating) return null;
        if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasRepeating = true;
      } else if (closed.hasRepeating && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasRepeating = true;
      }
      continue;
    }
    const isRepeat =
      ch === "+" ||
      ch === "*" ||
      (ch === "{" && /^\{\s*\d+\s*,\s*\d*\s*\}/.test(clean.slice(i)));
    if (isRepeat && groupStack.length > 0) {
      groupStack[groupStack.length - 1]!.hasRepeating = true;
    }
  }

  try {
    return new RegExp(clean, "i");
  } catch {
    return null;
  }
}

function normalizeCrossPlatformPath(raw: string): string {
  const replaced = raw.trim().replaceAll("\\", "/");
  if (!replaced) return "";
  // Collapse redundant slashes while preserving leading `//` UNC or single `/`
  const collapsed = replaced.replace(/\/{2,}/g, "/");
  // Normalize `./` prefix for relative paths
  const withoutDotPrefix = collapsed.replace(/^(?:\.\/)+/, "");
  return withoutDotPrefix || collapsed;
}

function normalizePathPattern(rawPattern: string): {
  normalized: string;
  isAnchoredAbsolute: boolean;
  isCaseInsensitive: boolean;
} {
  const norm = normalizeCrossPlatformPath(rawPattern);
  const trimmed = norm === "/" ? "/" : norm.replace(/\/+$/, "");
  const hasDrive = /^[a-zA-Z]:(?:\/|$)/.test(trimmed);
  const isAnchoredAbsolute = trimmed.startsWith("/") || hasDrive;
  return {
    normalized: hasDrive ? trimmed.toLowerCase() : trimmed,
    isAnchoredAbsolute,
    isCaseInsensitive: hasDrive,
  };
}

function matchesNormalizedGuardPath(
  rawCandidate: string,
  rawPattern: string,
  cwd?: string,
): boolean {
  const patInfo = normalizePathPattern(rawPattern);
  if (!patInfo.normalized) return false;

  const candidates = new Set<string>();
  const normRaw = normalizeCrossPlatformPath(rawCandidate);
  if (normRaw) {
    candidates.add(normRaw);
    // Also resolve relative candidates against cwd when cwd is provided
    if (cwd && !normRaw.startsWith("/") && !/^[a-zA-Z]:\//.test(normRaw)) {
      const normCwd = normalizeCrossPlatformPath(cwd).replace(/\/+$/, "");
      if (normCwd) {
        const joined = posix.normalize(`${normCwd}/${normRaw}`);
        candidates.add(joined);
      }
    }
  }

  for (const cand of candidates) {
    const cleanCand = cand === "/" ? "/" : cand.replace(/\/+$/, "");
    const candHasDrive = /^[a-zA-Z]:(?:\/|$)/.test(cleanCand);
    const caseInsensitive = patInfo.isCaseInsensitive || candHasDrive;
    const cmpCand = caseInsensitive ? cleanCand.toLowerCase() : cleanCand;
    const cmpPat = caseInsensitive ? patInfo.normalized.toLowerCase() : patInfo.normalized;

    if (cmpPat === "/") {
      if (cmpCand.startsWith("/")) return true;
      continue;
    }

    if (patInfo.isAnchoredAbsolute) {
      if (cmpCand === cmpPat || cmpCand.startsWith(`${cmpPat}/`)) {
        return true;
      }
    } else {
      if (
        cmpCand === cmpPat ||
        cmpCand.startsWith(`${cmpPat}/`) ||
        cmpCand.endsWith(`/${cmpPat}`) ||
        cmpCand.includes(`/${cmpPat}/`)
      ) {
        return true;
      }
    }
  }

  return false;
}

function collectGuardCandidatePathsFromRawInput(raw: unknown, out: string[], depth = 0): void {
  if (depth > 4 || raw === null || raw === undefined) return;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      } else {
        collectGuardCandidatePathsFromRawInput(item, out, depth + 1);
      }
    }
    return;
  }
  const obj = asRecord(raw);
  if (!obj) return;
  for (const key of INVARIANT_GUARD_PATH_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      out.push(v.trim());
    }
  }
  for (const arrKey of ["files", "paths", "edits", "changes", "targets"]) {
    if (obj[arrKey] !== undefined) {
      collectGuardCandidatePathsFromRawInput(obj[arrKey], out, depth + 1);
    }
  }
}

function extractCommandPathCandidates(commandText: string): string[] {
  const out: string[] = [];
  const { lines } = splitShellLogicalLines(joinBackslashContinuations(commandText));
  for (const entry of lines) {
    if (entry.isHeredocBody && entry.isDataHeredoc) continue;
    const { detailedSegments } = splitShellSegments(entry.text);
    for (const seg of detailedSegments) {
      const words = tokenizeSimpleShellWords(seg.text);
      for (const word of words) {
        const clean = word.trim();
        if (!clean) continue;
        // Handle redirection targets like `>/etc/hosts`, `>>infra/prod/a`, `2>/etc/err`
        const redirStripped = clean.replace(/^(?:\d+)?(?:>>?|<)/, "").trim();
        if (redirStripped) {
          out.push(redirStripped);
        }
        // Handle `--output=/etc/hosts` or `DEST=infra/prod/app.yml`
        const eqIdx = redirStripped.indexOf("=");
        if (eqIdx > 0 && eqIdx < redirStripped.length - 1) {
          out.push(redirStripped.slice(eqIdx + 1).trim());
        }
      }
    }
  }
  return out;
}

interface InvariantGuardEvaluationHit {
  guard: InvariantGuardRule;
  matchedSnippet?: string;
  matchedPath?: string;
}

/**
 * Evaluates declarative `InvariantGuardRule[]` against an ACP tool call.
 * Prioritizes `deny` matches over `escalate_l2` matches deterministically.
 */
function evaluateInvariantGuardsForAcpRequest(
  guards: readonly InvariantGuardRule[],
  req: AcpPermissionPromptInput,
  fullCommand: string | undefined,
  cwd?: string,
): InvariantGuardEvaluationHit | null {
  if (guards.length === 0) return null;

  const isReadOnlyTool = !fullCommand && isReadOnlyAcpTool(req);
  const effectiveCmd =
    fullCommand ??
    (req.kind?.trim().toLowerCase() === "execute" && req.title.trim() ? req.title.trim() : undefined);
  const normalizedCmd = effectiveCmd
    ? joinBackslashContinuations(effectiveCmd).replace(/\s+/g, " ").trim()
    : undefined;
  const rawCmdLower = effectiveCmd?.toLowerCase();
  const normCmdLower = normalizedCmd?.toLowerCase();

  // Lazily gather path candidates only if at least one `path` guard is configured
  let pathCandidates: string[] | null = null;
  const getPathCandidates = (): string[] => {
    if (pathCandidates !== null) return pathCandidates;
    const out: string[] = [];
    if (!isReadOnlyTool) {
      collectGuardCandidatePathsFromRawInput(req.rawInput, out);
      if (out.length === 0 && !effectiveCmd && req.title.trim()) {
        for (const tok of tokenizeSimpleShellWords(req.title)) {
          if (tok.includes("/") || tok.includes("\\")) {
            out.push(tok);
          }
        }
      }
    }
    if (effectiveCmd) {
      out.push(...extractCommandPathCandidates(effectiveCmd));
    }
    pathCandidates = out;
    return pathCandidates;
  };

  let firstEscalateHit: InvariantGuardEvaluationHit | null = null;

  for (const guard of guards) {
    let matched = false;
    let matchedSnippet: string | undefined;
    let matchedPath: string | undefined;

    if (guard.matchKind === "cmd") {
      if (effectiveCmd && rawCmdLower && normCmdLower) {
        const patLower = guard.pattern.trim().toLowerCase();
        if (patLower) {
          const rawIdx = rawCmdLower.indexOf(patLower);
          const normIdx = normCmdLower.indexOf(patLower);
          if (rawIdx >= 0 || normIdx >= 0) {
            matched = true;
            matchedSnippet =
              rawIdx >= 0
                ? formatMatchedSnippet(effectiveCmd, rawIdx, patLower.length)
                : formatMatchedSnippet(normalizedCmd!, normIdx, patLower.length);
          }
        }
      }
    } else if (guard.matchKind === "cmd_regex") {
      if (effectiveCmd && normalizedCmd) {
        const re = compileSafeInvariantGuardRegex(guard.pattern);
        if (re) {
          const mRaw = re.exec(effectiveCmd);
          const mNorm = mRaw ? null : re.exec(normalizedCmd);
          const m = mRaw ?? mNorm;
          if (m) {
            matched = true;
            matchedSnippet = formatMatchedSnippet(
              mRaw ? effectiveCmd : normalizedCmd,
              m.index,
              m[0].length,
            );
          }
        }
      }
    } else if (guard.matchKind === "path") {
      const candidates = getPathCandidates();
      for (const cand of candidates) {
        if (matchesNormalizedGuardPath(cand, guard.pattern, cwd)) {
          matched = true;
          matchedPath = cand;
          matchedSnippet = formatMatchedSnippet(effectiveCmd ?? cand);
          break;
        }
      }
    }

    if (!matched) continue;

    const hit: InvariantGuardEvaluationHit = {
      guard,
      ...(matchedSnippet ? { matchedSnippet } : {}),
      ...(matchedPath ? { matchedPath } : {}),
    };
    if (guard.action === "deny") {
      return hit;
    }
    if (!firstEscalateHit) {
      firstEscalateHit = hit;
    }
  }

  return firstEscalateHit;
}

/**
 * Evaluates an incoming ACP `session/request_permission` prompt under the unified 4-Tier Permission Model:
 * 1. Unconditional exemption for Hub's own `nous-hub` MCP tools (authoritatively governed by Hub `ControlledToolGateway`).
 * 2. Tier 1 Hard Deny (non-approvable, overrides `bypass`):
 *    - `L0` read-only ceiling (allows only read/search tools; rejects all writes/executions).
 *    - Profile `readOnlyRoots` guard (hard-denies file writes/edits/deletes and mutating shell commands targeting `readOnlyRoots`).
 * 3. Explicit `bypass` mode -> auto-allows remaining L1/L2 requests.
 * 4. Explicit `strict_ask` mode -> escalates all non-exempt L1/L2 requests (preserving Hard L2 `denyAllowSession` if matched).
 * 5. Default `auto_l1` -> semantic, context-aware evaluation classifying Hard L2 (`denyAllowSession: true`),
 *    Soft L2 (supporting scoped grants & `ruleOverrides`), and Auto L1 (data heredocs, quoted strings, safe temp/clean roots).
 */
export function evaluateAcpPermissionRequest(
  input: AcpPermissionEvaluationInput,
): AcpPermissionVerdict {
  const {
    permissionLevel,
    policy,
    req,
    cwd,
    readOnlyRoots,
    customL2Patterns,
    approvalRules,
    invariantGuards,
    currentBranch,
    isSoftGrantActive,
    pathOpts,
  } = input;
  const fullCommand = extractFullAcpCommand(req);
  const commandPreview = fullCommand ? redactPolicySnippet(fullCommand).slice(0, 400) : undefined;

  // 1. Hub-hosted MCP tools (`nous_bot_delegate`, `nous_session_status`, `nous_knowledge_*`, etc.)
  if (isNousHubMcpToolCall(req)) {
    return { action: "allow", decision: "allow_once", reason: "hub_mcp_exempt" };
  }

  // 2a. Hard L0 read-only ceiling (non-owner IM / L0 bots)
  if (permissionLevel === "L0") {
    if (isReadOnlyAcpTool(req)) {
      return { action: "allow", decision: "allow_once", reason: "l0_readonly_allowed" };
    }
    return {
      action: "reject",
      decision: "reject",
      reason: "l0_write_or_exec_denied",
      ...(commandPreview ? { commandPreview } : {}),
    };
  }

  // 2b. Profile-level `readOnlyRoots` Hard Deny (cannot be bypassed by `bypass` or L2 approval)
  if (readOnlyRoots && readOnlyRoots.length > 0) {
    const roVerdict = evaluateReadOnlyRootsForAcpRequest({
      req,
      cwd,
      readOnlyRoots,
      pathOpts,
    });
    if (roVerdict.blocked) {
      return {
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
        ...(commandPreview ? { commandPreview } : {}),
        ...(roVerdict.targetPath ? { matchedPath: roVerdict.targetPath } : {}),
        ...(roVerdict.detail ? { detail: roVerdict.detail } : {}),
      };
    }
  }

  // 2c. Declarative L2 Invariant hard guardrails — evaluated BEFORE `bypass`, `auto_l1`, and Soft L2 grant bypass!
  if (invariantGuards && invariantGuards.length > 0) {
    const guardHit = evaluateInvariantGuardsForAcpRequest(invariantGuards, req, fullCommand, cwd);
    if (guardHit) {
      const { guard } = guardHit;
      const matchedInvariantGuard: MatchedInvariantGuard = {
        invariantId: guard.invariantId,
        rule: guard.rule,
        action: guard.action,
        matchKind: guard.matchKind,
        pattern: guard.pattern,
      };
      if (guard.action === "deny") {
        return {
          action: "reject",
          decision: "reject",
          reason: "invariant_guard_denied",
          detail: `BLOCKED_BY_INVARIANT_GUARD [${guard.invariantId}]: ${guard.rule}`,
          matchedInvariantGuard,
          ...(commandPreview ? { commandPreview } : {}),
          ...(guardHit.matchedPath ? { matchedPath: guardHit.matchedPath } : {}),
        };
      }
      const matchedRule = `invariant_guard:${guard.invariantId}`;
      return {
        action: "ask_l2",
        ...(commandPreview ? { commandPreview } : {}),
        reason: "invariant_guard_escalate_l2",
        matchedRule,
        ...(guardHit.matchedSnippet ? { matchedSnippet: guardHit.matchedSnippet } : {}),
        riskTier: "hard_l2",
        denyAllowSession: true,
        grantScopeHint: formatApprovalGrantScopeHint(matchedRule),
        matchedInvariantGuard,
      };
    }
  }

  // 3. Explicit bypass mode (still subject to L0, readOnlyRoots & Invariant Guards above)
  if (policy === "bypass") {
    return { action: "allow", decision: "allow_once", reason: "policy_bypass" };
  }

  const safeCleanRoots = approvalRules?.safeCleanRoots ?? [];
  const protectedBranchPatterns =
    approvalRules?.protectedBranchPatterns && approvalRules.protectedBranchPatterns.length > 0
      ? approvalRules.protectedBranchPatterns
      : DEFAULT_PROTECTED_BRANCH_PATTERNS;
  const { sanitized: sanitizedOverrides } = inspectApprovalRuleOverrides(
    approvalRules?.ruleOverrides,
  );

  // 4. Explicit strict_ask mode -> escalate everything non-exempt; preserve Hard L2 tier if matched
  if (policy === "strict_ask") {
    const hardCheck = findHighRiskL2Match(fullCommand, req.title, customL2Patterns, {
      safeCleanRoots,
      protectedBranchPatterns,
      ruleOverrides: sanitizedOverrides,
      currentBranch,
      pathOpts,
    });
    if (hardCheck && hardCheck.riskTier === "hard_l2") {
      return {
        action: "ask_l2",
        commandPreview,
        reason: "policy_strict_ask",
        matchedRule: hardCheck.matchedRule,
        ...(hardCheck.matchedSnippet ? { matchedSnippet: hardCheck.matchedSnippet } : {}),
        riskTier: "hard_l2",
        denyAllowSession: true,
        grantScopeHint: hardCheck.grantScopeHint,
      };
    }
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
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:policy_strict_ask",
    };
  }

  // 5. Default `auto_l1`: escalate Hard L2 & ungranted Soft L2; auto-allow everything else
  const l2Match = findHighRiskL2Match(fullCommand, req.title, customL2Patterns, {
    safeCleanRoots,
    protectedBranchPatterns,
    ruleOverrides: sanitizedOverrides,
    currentBranch,
    isSoftGrantActive,
    pathOpts,
  });
  if (l2Match) {
    return {
      action: "ask_l2",
      commandPreview,
      reason: "high_risk_l2_pattern",
      matchedRule: l2Match.matchedRule,
      ...(l2Match.matchedSnippet ? { matchedSnippet: l2Match.matchedSnippet } : {}),
      riskTier: l2Match.riskTier,
      denyAllowSession: l2Match.denyAllowSession,
      grantScopeHint: l2Match.grantScopeHint,
    };
  }

  return { action: "allow", decision: "allow_once", reason: "auto_l1_allowed" };
}

export { parseApprovalTargetScope };
