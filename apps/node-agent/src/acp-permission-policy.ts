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
const DEFAULT_HIGH_RISK_L2_RULES: readonly HighRiskL2Rule[] = [
  { id: "git_push", pattern: /\bgit\s+push\b/i },
  { id: "git_reset_hard", pattern: /\bgit\s+reset\s+--hard\b/i },
  { id: "git_clean_force", pattern: /\bgit\s+clean\s+-[a-z]*f/i },
  { id: "powershell_remove_item_force", pattern: /\b(?:remove-item|ri)\b.*(?:-recurse|-force)/i },
  { id: "windows_rmdir_s", pattern: /\brmdir\s+\/s\b/i },
  { id: "privilege_escalation", pattern: /(?:^|[;&|]\s*)(?:sudo|doas)\s+/i },
  {
    id: "system_destructive_cmd",
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|halt\b|poweroff\b)/i,
  },
  { id: "chmod_recursive_777", pattern: /\bchmod\s+-R\s+777\b/i },
  { id: "remote_script_pipe_shell", pattern: /\b(?:curl|wget)\b[^|]*\|\s*(?:ba|z|da|k)?sh\b/i },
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

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function hasShellCommandInput(rawInput: unknown): boolean {
  const obj = asRecord(rawInput);
  if (!obj) return false;
  for (const k of SHELL_INPUT_KEYS) {
    if (typeof obj[k] === "string" && obj[k].trim().length > 0) {
      return true;
    }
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
      const joined = obj.argv.join(" ").trim();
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
  return full ? full.slice(0, 400) : undefined;
}

/**
 * Returns `true` ONLY when an ACP permission prompt genuinely targets a tool served by Nous Hub's
 * own `nous-hub` MCP server (`nous_bot_delegate`, `nous_session_status`, `nous_knowledge_load_skill`, etc.).
 * Hub's `ControlledToolGateway` already enforces authoritative L0/L1/L2 policy and credential isolation,
 * so Node-side ACP MUST exempt these calls to avoid double-blocking and delegation deadlocks.
 *
 * Security: Never matches shell execution commands (`rawInput.command`, etc.) that merely contain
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
  const collapsed = rawLine.trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_MATCHED_SNIPPET_CHARS) {
    return collapsed;
  }
  const leadTrim = rawLine.length - rawLine.trimStart().length;
  const relStart = Math.max(0, matchIndex - leadTrim);
  const relEnd = Math.min(collapsed.length, relStart + Math.max(1, matchLength));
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
 * - Rejects `/tmp`, `/tmp/`, `/tmp///`, `/tmp/.`, `/tmp/./`, any `.` or `..` path segment,
 *   empty internal segments (`//`), wildcards/globs, variable/command expansions, quotes, and escapes.
 */
export function isSafeTmpSubdirTarget(target: string): boolean {
  if (!target.startsWith("/tmp/")) return false;
  if (/(^|\/)\.\.?(\/|$)/.test(target)) return false;
  const withoutTrailing = target.replace(/\/+$/, "");
  if (!withoutTrailing.startsWith("/tmp/")) return false;
  const rest = withoutTrailing.slice("/tmp/".length);
  if (rest.length === 0) return false;
  const segments = rest.split("/");
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
    if (!SAFE_TMP_PATH_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

function hasRecursiveForceRm(segment: string): boolean {
  if (RECURSIVE_FORCE_RM_FAST_RE.test(segment)) {
    return true;
  }
  const rmMatch = /\brm\b/.exec(segment);
  if (!rmMatch) return false;
  const tail = segment.slice(rmMatch.index + rmMatch[0].length);
  const hasRecursive =
    /(?:^|[\s"'`])(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=[\s"'`;|&)]|$)/.test(tail);
  const hasForce =
    /(?:^|[\s"'`])(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=[\s"'`;|&)]|$)/.test(tail);
  return hasRecursive && hasForce;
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

function findHighRiskL2MatchInText(
  text: string,
  customPatterns: string[] | undefined,
): L2PatternMatch | null {
  const lines = text.split(/\r?\n/);

  // 1. Line-by-line scan for built-in rules & segment-aware recursive-force `rm`
  for (const line of lines) {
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

    // Segment-aware recursive-force `rm` check (`&&`, `||`, `;`, `|`, `&`)
    const segments = line.split(/&&|\|\||[;|&]/);
    for (const seg of segments) {
      const trimmedSeg = seg.trim();
      if (!trimmedSeg) continue;
      if (hasRecursiveForceRm(trimmedSeg) && !isSafeRmTmpSubdirSegment(trimmedSeg)) {
        return {
          matchedRule: "rm_recursive_force",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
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

  // 2. Fallback multi-line custom pattern check (e.g. a custom regex spanning newlines)
  for (const pat of customPatterns ?? []) {
    const clean = pat.trim();
    if (!clean) continue;
    const m = matchCustomPatternOnText(text, clean);
    if (m) {
      return {
        matchedRule: `custom_l2_pattern:${clean.slice(0, 100)}`,
        matchedSnippet: formatMatchedSnippet(text.replace(/\r?\n/g, " "), m.index, m.length),
      };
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
    const cmdMatch = findHighRiskL2MatchInText(fullCommand, customPatterns);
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

  return findHighRiskL2MatchInText(residualTitle, customPatterns);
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
  const commandPreview = fullCommand ? fullCommand.slice(0, 400) : undefined;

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
