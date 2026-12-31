import { posix, win32 } from "node:path";
import { findBlockedSensitivePath } from "@nous/git-workspace";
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
  type SessionPermissionMode,
} from "@nous/protocol";
import { resolveCanonicalPath, type AllowedRootsCheckOptions } from "./allowed-roots.js";

function hasApplyPatchOrChangesInput(rawInput: unknown): boolean {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  const obj = rawInput as Record<string, unknown>;
  if (typeof obj.patch === "string" && obj.patch.trim().length > 0) return true;
  if (typeof obj.diff === "string" && obj.diff.trim().length > 0) return true;
  if (Array.isArray(obj.changes) && obj.changes.length > 0) return true;
  if (obj.changes && typeof obj.changes === "object" && Object.keys(obj.changes as object).length > 0) {
    return true;
  }
  return false;
}

function collectAcpCandidateFilePaths(
  rawInput: unknown,
  locations?: ReadonlyArray<{ path: string; line?: number | null }>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const loc of locations ?? []) {
    push(loc?.path);
  }
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    for (const key of [
      "path",
      "filePath",
      "file_path",
      "targetPath",
      "target_path",
      "destination",
      "dest",
      "target",
      "filename",
      "file",
      "TargetFile",
    ]) {
      push(obj[key]);
    }
    if (Array.isArray(obj.paths)) {
      for (const p of obj.paths) push(p);
    }
    if (Array.isArray(obj.files)) {
      for (const f of obj.files) push(f);
    }
    if (obj.changes && typeof obj.changes === "object" && !Array.isArray(obj.changes)) {
      for (const k of Object.keys(obj.changes as Record<string, unknown>)) {
        push(k);
      }
    }
    for (const patchKey of ["patch", "input", "diff"]) {
      const val = obj[patchKey];
      if (typeof val === "string" && val.includes("*** ")) {
        const re = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm;
        let m: RegExpExecArray | null;
        while ((m = re.exec(val)) !== null) {
          push(m[1]);
        }
      }
    }
  }
  return out;
}

const READ_ONLY_SHELL_VERBS = new Set([
  "cat",
  "ls",
  "stat",
  "wc",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "head",
  "tail",
  "echo",
  "printf",
  "pwd",
  "which",
  "test",
  "[",
  "true",
  "false",
  "cut",
  "sort",
  "uniq",
  "tr",
  "less",
  "more",
  "file",
  "dirname",
  "basename",
  "realpath",
  "readlink",
]);

const READ_ONLY_GIT_SUBCMDS = new Set([
  "status",
  "log",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "cat-file",
  "rev-list",
  "merge-base",
]);

function splitTopLevelShellSegments(cmd: string): Array<{ text: string; fromPipe: boolean }> {
  const out: Array<{ text: string; fromPipe: boolean }> = [];
  let cur = "";
  let curFromPipe = false;
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += ch + cmd[i + 1]!;
      i++;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      cur += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      cur += ch;
      continue;
    }
    if (parenDepth === 0) {
      const two = cmd.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        if (cur.trim()) out.push({ text: cur.trim(), fromPipe: curFromPipe });
        cur = "";
        curFromPipe = false;
        i++;
        continue;
      }
      if (ch === ";" || ch === "\n") {
        if (cur.trim()) out.push({ text: cur.trim(), fromPipe: curFromPipe });
        cur = "";
        curFromPipe = false;
        continue;
      }
      if (ch === "|") {
        if (cur.trim()) out.push({ text: cur.trim(), fromPipe: curFromPipe });
        cur = "";
        curFromPipe = true;
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push({ text: cur.trim(), fromPipe: curFromPipe });
  return out;
}

function extractCommandSubstitutions(seg: string): string[] {
  const subs: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = quote === ch ? null : ch;
      continue;
    }
    if (ch === "$" && seg[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let subQ: "'" | '"' | null = null;
      while (j < seg.length && depth > 0) {
        const c = seg[j]!;
        if (subQ === "'") {
          if (c === "'") subQ = null;
        } else if (c === "\\" && j + 1 < seg.length) {
          j++;
        } else if (c === "'" || c === '"') {
          subQ = subQ === c ? null : c;
        } else if (!subQ) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        }
        j++;
      }
      if (depth === 0) {
        subs.push(seg.slice(i + 2, j - 1));
        i = j - 1;
      }
    }
  }
  return subs;
}

function isReadOnlyGitArgs(words: readonly string[], startIdx: number): boolean {
  let i = startIdx + 1;
  while (i < words.length) {
    const w = words[i]!;
    if (w === "-C" || w === "-c" || w === "--git-dir" || w === "--work-tree") {
      i += 2;
      continue;
    }
    if (w.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  const sub = words[i]?.toLowerCase();
  if (!sub) return true;
  const rest = words.slice(i + 1);
  if (READ_ONLY_GIT_SUBCMDS.has(sub)) return true;
  if (sub === "diff") {
    return !rest.some((a) => a === "--output" || a.startsWith("--output="));
  }
  if (sub === "branch") {
    if (rest.some((a) => /^-[dDmMcC]$/.test(a) || a === "--delete" || a === "--move" || a === "--copy")) {
      return false;
    }
    const pos = rest.filter((a) => !a.startsWith("-"));
    return pos.length === 0 || rest.some((a) => a === "-l" || a === "--list" || a === "-a" || a === "-r");
  }
  if (sub === "tag") {
    if (rest.some((a) => a === "-d" || a === "--delete" || a === "-a" || a === "-s" || a === "-f")) {
      return false;
    }
    const hasQueryFlag = rest.some(
      (a) =>
        a === "-l" ||
        a === "--list" ||
        a.startsWith("--sort") ||
        a === "--merged" ||
        a === "--no-merged" ||
        a === "--points-at" ||
        a === "--contains",
    );
    const pos = rest.filter((a) => !a.startsWith("-"));
    return hasQueryFlag || pos.length === 0;
  }
  return false;
}

function isReadOnlySegmentCommand(words: readonly string[], startIdx: number): boolean {
  if (startIdx >= words.length) return true;
  const verb = words[startIdx]!.replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
  const rest = words.slice(startIdx + 1);
  if (READ_ONLY_SHELL_VERBS.has(verb)) return true;
  if (verb === "sed") {
    if (
      rest.some(
        (a) =>
          a === "-i" ||
          a.startsWith("-i") ||
          a === "--in-place" ||
          a.startsWith("--in-place=") ||
          /(?:^|[;/\s])w\s*\S/.test(a) ||
          /(?:^|[;\s])e(?:$|[\s;])/.test(a),
      )
    ) {
      return false;
    }
    return true;
  }
  if (verb === "awk") {
    return !rest.some((a) => a === "-i" || a === "inplace" || a.includes(">"));
  }
  if (verb === "find") {
    return !rest.some(
      (a) => a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir" || a === "-fprint",
    );
  }
  if (verb === "git") {
    return isReadOnlyGitArgs(words, startIdx);
  }
  if (verb === "xargs") {
    let j = startIdx + 1;
    while (j < words.length && words[j]!.startsWith("-")) {
      const f = words[j]!;
      j++;
      if (f === "-I" || f === "-n" || f === "-P" || f === "-d" || f === "-L") j++;
    }
    return j >= words.length || isReadOnlySegmentCommand(words, j);
  }
  return false;
}

function resolveMaybeRelativePath(raw: string, cwd?: string): string {
  const clean = raw.replace(/^['"]|['"]$/g, "").trim();
  if (!clean) return "";
  if (!cwd) return clean;
  if (clean.startsWith("/") || /^[a-zA-Z]:[/\\]/.test(clean) || clean.startsWith("\\\\")) {
    return clean;
  }
  return posix.normalize(`${cwd.replaceAll("\\", "/").replace(/\/+$/, "")}/${clean.replaceAll("\\", "/")}`);
}

function extractMutatingShellPathCandidates(command: string, initialCwd?: string): string[] {
  const out: string[] = [];
  const push = (p: string) => {
    const clean = p.replace(/^['"]|['"]$/g, "").trim();
    if (!clean || clean === "/dev/null") return;
    out.push(clean);
  };

  const scan = (cmd: string, startCwd?: string): void => {
    let curCwd = startCwd;
    let prevPipePaths: string[] = [];
    for (const segObj of splitTopLevelShellSegments(cmd)) {
      const trimmed = segObj.text.trim();
      if (!trimmed) continue;
      if (!segObj.fromPipe) {
        prevPipePaths = [];
      }

      // Subshell: `( ... )` or `! ( ... )`
      const subMatch = /^(?:!\s*)?\(([\s\S]*)\)$/.exec(trimmed);
      if (subMatch) {
        scan(subMatch[1]!, curCwd);
        prevPipePaths = [];
        continue;
      }

      // Unwrap inline shell invocations (`bash -lc "..."`, `sh -c "..."`, `pwsh -Command "..."`)
      const inlineSpan = extractInlineShellScriptSpan(trimmed);
      if (inlineSpan) {
        scan(inlineSpan.script, curCwd);
        prevPipePaths = [];
        continue;
      }

      // Inspect command substitutions `$(...)`
      const subs = extractCommandSubstitutions(trimmed);
      for (const s of subs) {
        scan(s, curCwd);
      }

      // Extract output redirection targets (`>` / `>>`)
      const redirRe = /(?:^|\s)(?:\d+)?>>?\s*(?!&)([^\s;&|]+)/g;
      let sawRedir = false;
      let rm: RegExpExecArray | null;
      while ((rm = redirRe.exec(trimmed)) !== null) {
        sawRedir = true;
        const target = rm[1]!;
        push(resolveMaybeRelativePath(target, curCwd));
      }
      if (sawRedir && subs.length > 0) {
        for (const s of subs) {
          for (const w of tokenizeShellWordsWithOffsets(s).map((t) => t.word)) {
            const clean = w.replace(/^['"]|['"]$/g, "").trim();
            if (clean && !clean.startsWith("-") && (clean.includes("/") || clean.includes("\\"))) {
              push(resolveMaybeRelativePath(clean, curCwd));
            }
          }
        }
      }

      const cmdPart = trimmed.replace(/(?:^|\s)(?:\d+)?>>?\s*(?!&)[^\s;&|]+/g, "").trim();
      if (!cmdPart) continue;

      const words = tokenizeShellWordsWithOffsets(cmdPart).map((t) => t.word);
      const startIdx = skipLeadingWrapperTokens(words, { unwrapPrivilege: true });
      if (startIdx >= words.length) continue;

      const verb = words[startIdx]!.replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
      if (verb === "cd") {
        const dest = words[startIdx + 1];
        if (dest && !dest.startsWith("-")) {
          curCwd = resolveMaybeRelativePath(dest, curCwd);
        }
        prevPipePaths = [];
        continue;
      }

      // Collect path-like tokens in this segment (for downstream pipe consumers & embedded script paths)
      const segPaths: string[] = [];
      for (const w of words.slice(startIdx + 1)) {
        const clean = w.replace(/^['"]|['"]$/g, "").trim();
        if (!clean) continue;
        if (clean.startsWith("-")) {
          const eq = clean.indexOf("=");
          if (eq > 0) {
            const rhs = clean.slice(eq + 1);
            if (rhs.includes("/") || rhs.includes("\\")) {
              segPaths.push(resolveMaybeRelativePath(rhs, curCwd));
            }
          }
          continue;
        }
        if (clean.includes("/") || clean.includes("\\")) {
          segPaths.push(resolveMaybeRelativePath(clean, curCwd));
          // Also extract embedded absolute paths & slash-delimited suffixes
          // (e.g. `w/repo/protected/out`, `s/a/b/w/repo/protected/out`, `open('/repo/protected/a.txt')`)
          for (let idx = clean.indexOf("/"); idx >= 0; idx = clean.indexOf("/", idx + 1)) {
            const m = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/.exec(clean.slice(idx));
            if (m && m[0] !== clean) {
              segPaths.push(m[0]);
            }
          }
        }
      }

      // `cp src... dst` only mutates its destination argument
      if (verb === "cp") {
        const positional = words.slice(startIdx + 1).filter((w) => !w.startsWith("-"));
        const dst = positional[positional.length - 1];
        if (dst) push(resolveMaybeRelativePath(dst, curCwd));
        prevPipePaths = segPaths;
        continue;
      }

      if (isReadOnlySegmentCommand(words, startIdx)) {
        prevPipePaths = segPaths;
        continue;
      }

      // Mutating command: emit explicit path-like tokens (including piped upstream paths & $(...) args)
      let pushedAnyPath = false;
      for (const p of segPaths) {
        push(p);
        pushedAnyPath = true;
      }
      if (segObj.fromPipe && prevPipePaths.length > 0) {
        for (const p of prevPipePaths) {
          push(p);
          pushedAnyPath = true;
        }
      }
      for (const s of subs) {
        for (const w of tokenizeShellWordsWithOffsets(s).map((t) => t.word)) {
          const clean = w.replace(/^['"]|['"]$/g, "").trim();
          if (clean && !clean.startsWith("-") && (clean.includes("/") || clean.includes("\\"))) {
            push(resolveMaybeRelativePath(clean, curCwd));
            pushedAnyPath = true;
          }
        }
      }
      if (!pushedAnyPath && curCwd) {
        push(curCwd);
      }
      prevPipePaths = [];
    }
  };

  scan(command, initialCwd);
  return out;
}

const FILE_EDIT_KINDS = new Set(["edit", "delete", "move"]);
const FILE_EDIT_TITLE_RE =
  /^(?:edit|write|patch|create|modify|update|delete|remove|rename|move|apply_patch|write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|notebook_edit|str_replace)/i;
const PROTECTED_PROMPT_TITLE_RE =
  /\b(?:protected|sensitive|internal\s+log|outside\s+workspace|system\s+file|read[- ]only\s+system|credential|keychain)\b/i;

function isFileEditAcpTool(req: AcpPermissionPromptInput, fullCommand: string | undefined): boolean {
  if (fullCommand) return false;
  const kind = req.kind?.trim().toLowerCase();
  if (kind === "execute") return false;
  if (kind && FILE_EDIT_KINDS.has(kind)) return true;
  if (hasApplyPatchOrChangesInput(req.rawInput)) return true;
  const title = req.title.trim();
  if (title && FILE_EDIT_TITLE_RE.test(title) && !/\b(?:bash|shell|exec|execute|run\s+command|powershell|cmd)\b/i.test(title)) {
    return true;
  }
  return false;
}

function isExplicitProtectedHarnessPrompt(
  req: AcpPermissionPromptInput,
  profileRootDir?: string,
): string | null {
  const candidatePaths = collectAcpCandidateFilePaths(req.rawInput, req.locations);
  for (const p of candidatePaths) {
    const blocked = findBlockedSensitivePath(p, { profileRootDir });
    if (blocked) return blocked;
  }
  if (PROTECTED_PROMPT_TITLE_RE.test(req.title)) {
    return "protected_harness_prompt";
  }
  return null;
}

export interface AcpPermissionPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
  locations?: ReadonlyArray<{ path: string; line?: number | null }>;
}

export interface AcpPermissionEvaluationInput {
  permissionLevel: PermissionLevel;
  /** Canonical harness-aligned session permission mode (`full_access` | `auto_edit` | `ask` | `read_only`). */
  permissionMode?: SessionPermissionMode;
  policy: AcpPermissionPolicy;
  req: AcpPermissionPromptInput;
  /** Optional turn working directory for invariant guard relative-path matching. */
  cwd?: string;
  /** Optional node profile root directory for protected-path detection under `full_access`. */
  profileRootDir?: string;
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

const PRIVILEGE_ESCALATION_RE = new RegExp(`${CMD_POS_PREFIX_SRC}(?:sudo|doas)\\s+`, "i");

/**
 * Default high-risk command rules evaluated against quote-aware, command-position-anchored shell text.
 * - `privilege_escalation` (`sudo`/`doas`) is evaluated per segment so pure read-only `sudo` capability
 *   probes (`sudo -n true`, `sudo -n -v`, `sudo -l`, `sudo -ll`, `sudo -V`, `sudo --version`) can be
 *   exempted while every actual privileged command execution remains immutable Hard L2.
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

function extractShellStringOrArgv(val: unknown): string | undefined {
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === "string")) {
    const joined = val.map(quoteArgvToken).join(" ").trim();
    if (joined) return joined;
  }
  return undefined;
}

function hasShellCommandInput(rawInput: unknown): boolean {
  const obj = asRecord(rawInput);
  if (!obj) return false;
  for (const k of SHELL_INPUT_KEYS) {
    if (extractShellStringOrArgv(obj[k]) !== undefined) {
      return true;
    }
  }
  if (extractShellStringOrArgv(obj.argv) !== undefined) {
    return true;
  }
  return false;
}

function extractFullAcpCommand(req: AcpPermissionPromptInput): string | undefined {
  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const k of SHELL_INPUT_KEYS) {
      const extracted = extractShellStringOrArgv(obj[k]);
      if (extracted) {
        return extracted;
      }
    }
    const fromArgv = extractShellStringOrArgv(obj.argv);
    if (fromArgv) return fromArgv;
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
  if (hasShellCommandInput(req.rawInput) || hasApplyPatchOrChangesInput(req.rawInput)) {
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
  const startIdx = skipLeadingWrapperTokens(tokens, { unwrapPrivilege: true });
  let gitIdx = -1;
  if (startIdx < tokens.length) {
    const base = tokens[startIdx]!.replace(/^.*[/\\]/, "").toLowerCase();
    if (base === "git" || base === "git.exe") {
      gitIdx = startIdx;
    } else if (
      base === "sh" ||
      base === "bash" ||
      base === "zsh" ||
      base === "dash" ||
      base === "ksh"
    ) {
      const rest = tokens.slice(startIdx + 1);
      const cIdx = rest.findIndex((x) => x === "-c" || x === "-lc");
      if (cIdx >= 0 && rest[cIdx + 1]) {
        const innerTokens = tokenizeSimpleShellWords(rest[cIdx + 1]!);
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
  }

  if (gitIdx < 0) {
    return { ruleId: "git_push_dangerous", riskTier: "hard_l2", targetScope: "*" };
  }

  return classifyGitPushTokens(tokens.slice(gitIdx + 1), protectedBranchPatterns, currentBranch);
}

const SHELL_REDIR_STANDALONE_OP_RE = /^(?:\d+)?(?:>>?|>\||>&|&>>?|<<?|<&|<<<|<>)$/;
const SHELL_REDIR_ATTACHED_TOKEN_RE = /^(?:\d+)?(?:>>?|>\||>&|&>>?|<<?|<&|<<<|<>).+$/;

const HARMLESS_SUDO_PROBE_REDIR_RE =
  /^(?:(?:[012&])?>&[012-]|(?:[012&])?>>?\/dev\/null|<\/dev\/null)$/i;

/**
 * Returns `true` ONLY for pure read-only / no-op `sudo` capability probes:
 * `sudo -n true`, `sudo -n -v`, `sudo -l`, `sudo -ll`, `sudo -V`, `sudo --version`
 * (plus equivalent `--non-interactive`/`--validate`/`--list` flag forms and harmless null/fd redirections).
 * Every actual command execution via `sudo` or ANY `doas` invocation returns `false` (fail-closed Hard L2).
 */
function isReadOnlySudoCapabilityProbe(rawSegment: string): boolean {
  if (!rawSegment.trim()) return false;
  // Fail-closed on command substitution, backticks, `$IFS`, or variable expansion
  if (
    rawSegment.includes("$(") ||
    rawSegment.includes("`") ||
    IFS_EXPANSION_RE.test(rawSegment) ||
    rawSegment.includes("$")
  ) {
    return false;
  }

  const tokWithOffsets = tokenizeShellWordsWithOffsets(rawSegment);
  if (tokWithOffsets.length < 2) return false;
  const words = tokWithOffsets.map((t) => t.word);
  const startIdx = skipLeadingWrapperTokens(words, { unwrapPrivilege: false });
  if (startIdx >= tokWithOffsets.length) return false;

  // Reject quoted/escaped verb obfuscation (e.g. `su"do"`)
  const rawVerbSlice = rawSegment.slice(tokWithOffsets[startIdx]!.start, tokWithOffsets[startIdx]!.end);
  if (/['"\\]/.test(rawVerbSlice)) return false;

  const verbBase = rawVerbSlice.replace(/^.*[/\\]/, "").toLowerCase();
  if (verbBase !== "sudo") return false;

  const rawArgs = words.slice(startIdx + 1);
  const cleanArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i]!;
    if (HARMLESS_SUDO_PROBE_REDIR_RE.test(tok)) {
      continue;
    }
    if (/^(?:[012&])?>>?$/.test(tok) && rawArgs[i + 1] === "/dev/null") {
      i++;
      continue;
    }
    if (SHELL_REDIR_STANDALONE_OP_RE.test(tok) || SHELL_REDIR_ATTACHED_TOKEN_RE.test(tok)) {
      return false;
    }
    cleanArgs.push(tok);
  }

  if (cleanArgs.length === 0) return false;

  // 1. Version probe: `sudo -V` / `sudo --version`
  if (cleanArgs.length === 1 && (cleanArgs[0] === "-V" || cleanArgs[0] === "--version")) {
    return true;
  }

  let hasNonInteractive = false;
  let hasList = false;
  let hasValidate = false;
  let afterDoubleDash = false;
  const operands: string[] = [];

  for (const arg of cleanArgs) {
    if (!afterDoubleDash) {
      if (arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (arg === "-n" || arg === "--non-interactive") {
        hasNonInteractive = true;
        continue;
      }
      if (arg === "-l" || arg === "-ll" || arg === "--list") {
        hasList = true;
        continue;
      }
      if (arg === "-v" || arg === "--validate") {
        hasValidate = true;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
        const body = arg.slice(1);
        if (/^[nlv]+$/.test(body)) {
          if (body.includes("n")) hasNonInteractive = true;
          if (body.includes("l")) hasList = true;
          if (body.includes("v")) hasValidate = true;
          continue;
        }
        return false;
      }
      if (arg.startsWith("-")) {
        return false;
      }
    }
    operands.push(arg);
  }

  // 2. Privilege list probe: `sudo -l`, `sudo -ll`, `sudo -n -l`, `sudo -n --list` (no extra command operands)
  if (hasList && !hasValidate && operands.length === 0) {
    return true;
  }

  // 3. Non-interactive credential check: `sudo -n -v`, `sudo -nv`, `sudo --non-interactive --validate`
  if (hasNonInteractive && hasValidate && !hasList && operands.length === 0) {
    return true;
  }

  // 4. Non-interactive no-op check: `sudo -n true` (or `/bin/true`, `/usr/bin/true`)
  if (
    hasNonInteractive &&
    !hasList &&
    !hasValidate &&
    operands.length === 1 &&
    (operands[0] === "true" || operands[0] === "/bin/true" || operands[0] === "/usr/bin/true")
  ) {
    return true;
  }

  return false;
}

function stripShellRedirectionTokenAt(tokens: readonly string[], idx: number): number {
  const tok = tokens[idx]!;
  if (SHELL_REDIR_STANDALONE_OP_RE.test(tok)) {
    return idx + 1 < tokens.length ? 2 : 1;
  }
  if (SHELL_REDIR_ATTACHED_TOKEN_RE.test(tok)) {
    return 1;
  }
  return 0;
}

function classifyGitPushTokens(
  afterGit: string[],
  protectedBranchPatterns: readonly string[],
  currentBranch?: string,
): GitPushClassification | null {
  let idx = 0;
  while (idx < afterGit.length) {
    const redirSkip = stripShellRedirectionTokenAt(afterGit, idx);
    if (redirSkip > 0) {
      idx += redirSkip;
      continue;
    }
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
    const redirSkip = stripShellRedirectionTokenAt(pushArgs, i);
    if (redirSkip > 0) {
      i += redirSkip - 1;
      continue;
    }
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

function tokenizeShellWordsWithOffsets(
  segment: string,
): Array<{ word: string; start: number; end: number }> {
  const out: Array<{ word: string; start: number; end: number }> = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let has = false;
  let start = 0;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (!has && !/\s/.test(ch)) {
      start = i;
    }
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
        out.push({ word: cur, start, end: i });
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push({ word: cur, start, end: segment.length });
  return out;
}

function skipLeadingWrapperTokens(
  words: readonly string[],
  opts: { unwrapPrivilege?: boolean } = {},
): number {
  const unwrapPrivilege = opts.unwrapPrivilege ?? true;
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (
      w === "!" ||
      w === "{" ||
      w === "if" ||
      w === "elif" ||
      w === "then" ||
      w === "else" ||
      w === "do"
    ) {
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    const base = w.replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
    if (base === "env") {
      i++;
      while (i < words.length) {
        const tok = words[i]!;
        if (tok === "--") {
          i++;
          break;
        }
        if (tok.startsWith("-")) {
          i++;
          if (
            tok === "-u" ||
            tok === "--unset" ||
            tok === "-C" ||
            tok === "--chdir" ||
            tok === "-S" ||
            tok === "--split-string"
          ) {
            i++;
          }
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "command" || base === "builtin" || base === "nohup" || base === "time") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (
          base === "time" &&
          (flag === "-f" || flag === "-o" || flag === "--format" || flag === "--output")
        ) {
          i++;
        }
      }
      continue;
    }
    if (base === "exec") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-a") i++;
      }
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-k" || flag === "--kill-after" || flag === "-s" || flag === "--signal") {
          i++;
        }
      }
      // Skip duration positional argument
      if (i < words.length) i++;
      continue;
    }
    if (base === "nice") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-n" || flag === "--adjustment") i++;
      }
      continue;
    }
    if (base === "setsid") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
      }
      continue;
    }
    if (base === "stdbuf") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (
          flag === "-i" ||
          flag === "-o" ||
          flag === "-e" ||
          flag === "--input" ||
          flag === "--output" ||
          flag === "--error"
        ) {
          i++;
        }
      }
      continue;
    }
    if (base === "ionice") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (
          flag === "-c" ||
          flag === "--class" ||
          flag === "-n" ||
          flag === "--classdata" ||
          flag === "-p" ||
          flag === "--pid" ||
          flag === "-P" ||
          flag === "--pgid" ||
          flag === "-u" ||
          flag === "--uid"
        ) {
          i++;
        }
      }
      continue;
    }
    if (base === "chrt") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
      }
      if (i < words.length && /^-?\d+$/.test(words[i]!)) {
        i++;
      }
      continue;
    }
    if (base === "strace") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (
          flag === "-o" ||
          flag === "-e" ||
          flag === "-p" ||
          flag === "-s" ||
          flag === "-u" ||
          flag === "-E" ||
          flag === "-P" ||
          flag === "-S" ||
          flag === "-I" ||
          flag === "-b" ||
          flag === "-a" ||
          flag === "-O" ||
          flag === "-X" ||
          flag === "--output" ||
          flag === "--trace" ||
          flag === "--attach" ||
          flag === "--string-limit" ||
          flag === "--user" ||
          flag === "--env"
        ) {
          i++;
        }
      }
      continue;
    }
    if (unwrapPrivilege && (base === "sudo" || base === "doas")) {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        i++;
        if (flag === "--") break;
        if (
          flag === "-u" ||
          flag === "-g" ||
          flag === "-C" ||
          flag === "-h" ||
          flag === "-p" ||
          flag === "-T" ||
          flag === "-D" ||
          flag === "-r" ||
          flag === "-t" ||
          flag === "-U" ||
          flag === "--user" ||
          flag === "--group" ||
          flag === "--prompt" ||
          flag === "--chdir"
        ) {
          i++;
        }
      }
      continue;
    }
    break;
  }
  return i;
}

function stripSegmentWrappers(
  seg: string,
  opts: { unwrapPrivilege?: boolean } = {},
): string {
  const tokWithOffsets = tokenizeShellWordsWithOffsets(seg);
  if (tokWithOffsets.length === 0) return "";
  const idx = skipLeadingWrapperTokens(
    tokWithOffsets.map((t) => t.word),
    opts,
  );
  if (idx >= tokWithOffsets.length) return "";
  return seg.slice(tokWithOffsets[idx]!.start);
}

interface InlineShellScriptSpan {
  script: string;
  start: number;
  end: number;
  verb: string;
}

function extractInlineShellScriptSpan(seg: string): InlineShellScriptSpan | null {
  const tokWithOffsets = tokenizeShellWordsWithOffsets(seg);
  if (tokWithOffsets.length === 0) return null;
  const words = tokWithOffsets.map((t) => t.word);
  const idx = skipLeadingWrapperTokens(words, { unwrapPrivilege: true });
  if (idx >= words.length) return null;
  const verb = words[idx]!.replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
  if (
    verb === "sh" ||
    verb === "bash" ||
    verb === "zsh" ||
    verb === "dash" ||
    verb === "ksh" ||
    verb === "fish" ||
    verb === "ash"
  ) {
    for (let i = idx + 1; i < words.length; i++) {
      const a = words[i]!;
      if (a === "--") break;
      if ((a === "-c" || a === "-lc" || /^-[a-zA-Z]*c$/.test(a)) && i + 1 < words.length) {
        const scriptTok = tokWithOffsets[i + 1]!;
        return { script: scriptTok.word, start: scriptTok.start, end: scriptTok.end, verb };
      }
    }
    return null;
  }
  if (verb === "powershell" || verb === "pwsh") {
    for (let i = idx + 1; i < words.length; i++) {
      const lower = words[i]!.toLowerCase();
      if ((lower === "-c" || lower === "-command") && i + 1 < words.length) {
        const scriptTok = tokWithOffsets[i + 1]!;
        return { script: scriptTok.word, start: scriptTok.start, end: scriptTok.end, verb };
      }
    }
    return null;
  }
  if (verb === "cmd") {
    for (let i = idx + 1; i < words.length; i++) {
      if (words[i]!.toLowerCase() === "/c" && i + 1 < words.length) {
        const firstArg = tokWithOffsets[i + 1]!;
        const lastArg = tokWithOffsets[tokWithOffsets.length - 1]!;
        return {
          script: words.slice(i + 1).join(" "),
          start: firstArg.start,
          end: lastArg.end,
          verb,
        };
      }
    }
    return null;
  }
  if (verb === "eval" && idx + 1 < words.length) {
    const firstArg = tokWithOffsets[idx + 1]!;
    const lastArg = tokWithOffsets[tokWithOffsets.length - 1]!;
    return {
      script: words.slice(idx + 1).join(" "),
      start: firstArg.start,
      end: lastArg.end,
      verb,
    };
  }
  return null;
}

function extractInlineShellScriptFromSegment(seg: string): string | null {
  return extractInlineShellScriptSpan(seg)?.script ?? null;
}

function extractSegmentCommandVerb(seg: string): string {
  const words = tokenizeSimpleShellWords(seg);
  const idx = skipLeadingWrapperTokens(words, { unwrapPrivilege: true });
  if (idx >= words.length) return "";
  return words[idx]!.replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
}

function isDataHeredocConsumerVerb(verb: string): boolean {
  if (!verb) return false;
  if (DATA_HEREDOC_CONSUMERS.has(verb)) return true;
  if (/^python3(?:\.\d+)+$/.test(verb)) return true;
  return false;
}

/**
 * Classifies whether a specific heredoc operator at `hdOffsetInLine` on `headingLine` feeds a
 * non-shell data consumer (`cat`, `tee`, `python3`, `node`, `ruby`, `perl`, `jq`, `awk`, `sed`,
 * or pure file redirection) vs an execution consumer (`sh`, `bash`, `zsh`, `powershell`, `eval`,
 * `ssh`, SQL clients, or piped downstream into a shell like `cat <<'EOF' | bash`). Fail-closed!
 */
function classifyHeadingLineHeredocAsData(headingLine: string, hdOffsetInLine: number): boolean {
  const { detailedSegments } = splitShellSegments(headingLine);
  let hdSegIdx = -1;
  for (let i = 0; i < detailedSegments.length; i++) {
    const seg = detailedSegments[i]!;
    if (hdOffsetInLine >= seg.startIndex && hdOffsetInLine <= seg.startIndex + seg.text.length) {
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

function parseHeredocDelimiterToken(rest: string): {
  delimiter: string;
  stripTabs: boolean;
  isQuotedDelimiter: boolean;
} | null {
  const m = /^(-?)\s*((?:(?:'[^'\r\n]*')|(?:"[^"\r\n]*")|(?:\\[^\r\n])|[A-Za-z0-9_.-])+)/.exec(
    rest,
  );
  if (!m) return null;
  const stripTabs = m[1] === "-";
  const rawDelim = m[2]!;
  const isQuotedDelimiter = /['"\\]/.test(rawDelim);
  let delimiter = "";
  for (let k = 0; k < rawDelim.length; k++) {
    const c = rawDelim[k]!;
    if (c === "'") {
      const end = rawDelim.indexOf("'", k + 1);
      if (end < 0) return null;
      delimiter += rawDelim.slice(k + 1, end);
      k = end;
    } else if (c === '"') {
      const end = rawDelim.indexOf('"', k + 1);
      if (end < 0) return null;
      delimiter += rawDelim.slice(k + 1, end);
      k = end;
    } else if (c === "\\") {
      if (k + 1 < rawDelim.length) {
        delimiter += rawDelim[k + 1]!;
        k++;
      }
    } else {
      delimiter += c;
    }
  }
  if (!delimiter) return null;
  return { delimiter, stripTabs, isQuotedDelimiter };
}

function extractUnquotedHeredocSubstitutions(body: string): string[] {
  const subs: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    // In POSIX unquoted heredocs, `\` escapes `$`, `` ` ``, `\`, and newline
    if (ch === "\\") {
      const next = body[i + 1];
      if (next === "$" || next === "`" || next === "\\" || next === "\n" || next === "\r") {
        i++;
      }
      continue;
    }
    if (ch === "$" && body[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let q: "'" | '"' | null = null;
      let esc = false;
      while (j < body.length && depth > 0) {
        const c = body[j]!;
        if (esc) {
          esc = false;
          j++;
          continue;
        }
        if (q === "'") {
          if (c === "'") q = null;
          j++;
          continue;
        }
        if (q === '"') {
          if (c === "\\" && isDoubleQuoteEscapable(body[j + 1])) esc = true;
          else if (c === '"') q = null;
          j++;
          continue;
        }
        if (c === "\\") {
          esc = true;
          j++;
          continue;
        }
        if (c === "'" || c === '"') {
          q = c;
          j++;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
        j++;
      }
      const inner = depth === 0 ? body.slice(i + 2, j - 1) : body.slice(i + 2);
      if (inner.trim()) subs.push(inner);
      i = j - 1;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let inner = "";
      while (j < body.length) {
        const c = body[j]!;
        if (c === "\\") {
          const next = body[j + 1];
          if (next === "$" || next === "`" || next === "\\") {
            inner += next;
            j += 2;
            continue;
          }
        }
        if (c === "`") {
          break;
        }
        inner += c;
        j++;
      }
      if (inner.trim()) subs.push(inner);
      i = j;
    }
  }
  return subs;
}

interface LogicalLineEntry {
  text: string;
  isHeredocBody: boolean;
  isDataHeredoc: boolean;
  isQuotedDelimiter: boolean;
  heredocId?: number;
}

function splitShellLogicalLines(text: string): {
  lines: LogicalLineEntry[];
  hasUnclosedQuote: boolean;
} {
  const lines: LogicalLineEntry[] = [];
  const pendingHeredocs: Array<{
    id: number;
    delimiter: string;
    stripTabs: boolean;
    isDataHeredoc: boolean;
    isQuotedDelimiter: boolean;
  }> = [];
  let pendingForCurrentLine: Array<{
    delimiter: string;
    stripTabs: boolean;
    isQuotedDelimiter: boolean;
    offsetInLine: number;
  }> = [];
  let activeHeredoc: {
    id: number;
    delimiter: string;
    stripTabs: boolean;
    isDataHeredoc: boolean;
    isQuotedDelimiter: boolean;
  } | null = null;
  let nextHeredocId = 1;
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inComment = false;

  const finishHeadingLine = () => {
    lines.push({
      text: current,
      isHeredocBody: false,
      isDataHeredoc: false,
      isQuotedDelimiter: false,
    });
    if (pendingForCurrentLine.length > 0) {
      for (const hd of pendingForCurrentLine) {
        const isData = classifyHeadingLineHeredocAsData(current, hd.offsetInLine);
        pendingHeredocs.push({
          id: nextHeredocId++,
          delimiter: hd.delimiter,
          stripTabs: hd.stripTabs,
          isQuotedDelimiter: hd.isQuotedDelimiter,
          isDataHeredoc: isData,
        });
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
          isQuotedDelimiter: activeHeredoc.isQuotedDelimiter,
          heredocId: activeHeredoc.id,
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
      const parsed = parseHeredocDelimiterToken(text.slice(i + 2));
      if (parsed) {
        pendingForCurrentLine.push({
          ...parsed,
          offsetInLine: current.length,
        });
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
    lines.push({
      text: current,
      isHeredocBody: false,
      isDataHeredoc: false,
      isQuotedDelimiter: false,
    });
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
/**
 * Masks the inline script argument span of an inline shell wrapper (`bash -lc '...'`, `sh -c "..."`,
 * `pwsh -Command '...'`, `cmd /c ...`) in the outer segment when `scanNormalizedTextForL2` will
 * recursively analyze the unwrapped script (at `depth < 4`).
 * Keeps the outer command verb, leading wrappers (`sudo`), flags, pipes (`curl | bash`), process
 * substitutions (`bash <(curl ...)`), and any outer-evaluated `$(...)` / backticks inside double quotes
 * UNMASKED so outer security rules remain 100% effective while nested quoted data heredocs inside
 * `bash -lc '... python3 - <<'\''PY'\''\n...\nPY'` do not false-trigger on the outer shell wrapper.
 */
function maskInlineShellScriptSpan(segment: string, start: number, end: number): string {
  const chars = segment.split("");
  let i = start;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  while (i < end) {
    const ch = chars[i]!;
    if (escaped) {
      chars[i] = ch === "\n" ? "\n" : "_";
      escaped = false;
      i++;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        chars[i] = ch === "\n" ? "\n" : "_";
      }
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && isDoubleQuoteEscapable(chars[i + 1])) {
        chars[i] = "_";
        escaped = true;
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      // Keep outer-evaluated `$(...)` and backticks inside double quotes UNMASKED!
      if (ch === "$" && i + 1 < end && chars[i + 1] === "(") {
        let depth = 1;
        i += 2;
        while (i < end && depth > 0) {
          if (chars[i] === "(") depth++;
          else if (chars[i] === ")") depth--;
          i++;
        }
        continue;
      }
      if (ch === "`") {
        i++;
        while (i < end && chars[i] !== "`") i++;
        if (i < end) i++;
        continue;
      }
      chars[i] = ch === "\n" ? "\n" : "_";
      i++;
      continue;
    }

    if (ch === "\\") {
      chars[i] = "_";
      escaped = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "$" && i + 1 < end && chars[i + 1] === "(") {
      let depth = 1;
      i += 2;
      while (i < end && depth > 0) {
        if (chars[i] === "(") depth++;
        else if (chars[i] === ")") depth--;
        i++;
      }
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < end && chars[i] !== "`") i++;
      if (i < end) i++;
      continue;
    }
    chars[i] = ch === "\n" ? "\n" : "_";
    i++;
  }

  // Fail-closed: if the script span itself ended with an unclosed quote, keep original unmasked
  if (quote !== null) {
    return segment;
  }
  return chars.join("");
}

function maskShellSegmentForRuleScan(
  segment: string,
  opts: { preserveSqlQuotes?: boolean; deferInlineShellPayload?: boolean } = {},
): string {
  const verb = extractSegmentCommandVerb(segment);
  if (INLINE_SHELL_EXEC_VERBS.has(verb)) {
    if (opts.deferInlineShellPayload && verb !== "eval" && verb !== "ssh") {
      const span = extractInlineShellScriptSpan(segment);
      if (span && span.script.trim()) {
        return maskInlineShellScriptSpan(segment, span.start, span.end);
      }
    }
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
  opts: { preserveSqlQuotes?: boolean; deferInlineShellPayload?: boolean } = {},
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
  depth = 0,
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

  let pendingUnquotedHeredocId: number | undefined;
  let pendingUnquotedHeredocLines: string[] = [];

  const flushUnquotedDataHeredoc = (): L2PatternMatch | null => {
    if (pendingUnquotedHeredocLines.length === 0) return null;
    const body = pendingUnquotedHeredocLines.join("\n");
    pendingUnquotedHeredocLines = [];
    pendingUnquotedHeredocId = undefined;
    if (depth >= 4) return null;
    const subs = extractUnquotedHeredocSubstitutions(body);
    for (const sub of subs) {
      const subHit = scanNormalizedTextForL2(sub, customPatterns, opts, depth + 1);
      if (subHit) {
        if (subHit.riskTier === "hard_l2") return subHit;
        if (!firstSoftMatch) firstSoftMatch = subHit;
      }
    }
    return null;
  };

  for (const entry of lines) {
    // Quoted data heredocs contain inert text/code data; unquoted data heredocs (`cat <<EOF`)
    // still evaluate unescaped `$(...)` and backtick substitutions in POSIX shells!
    if (entry.isHeredocBody && entry.isDataHeredoc) {
      if (entry.isQuotedDelimiter) {
        const flushed = flushUnquotedDataHeredoc();
        if (flushed) return flushed;
        continue;
      }
      if (
        pendingUnquotedHeredocId !== undefined &&
        entry.heredocId !== pendingUnquotedHeredocId
      ) {
        const flushed = flushUnquotedDataHeredoc();
        if (flushed) return flushed;
      }
      pendingUnquotedHeredocId = entry.heredocId;
      pendingUnquotedHeredocLines.push(entry.text);
      continue;
    }

    const flushed = flushUnquotedDataHeredoc();
    if (flushed) return flushed;

    const line = entry.text;
    if (!line.trim()) continue;

    const split = splitShellSegments(line);
    const deferInlineShellPayload = depth < 4 && !split.hasUnclosedQuote;
    const maskedLine = buildMaskedLine(split.detailedSegments, {
      preserveSqlQuotes: false,
      deferInlineShellPayload,
    });
    const maskedSqlLine = buildMaskedLine(split.detailedSegments, {
      preserveSqlQuotes: true,
      deferInlineShellPayload,
    });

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
    //    privilege_escalation (exempting read-only sudo probes), wrapper-stripped command-position rules,
    //    `git push` split, recursive-force `rm`, PowerShell `Remove-Item`, Windows `rmdir /s`,
    //    `$IFS`, `rm` expansion, and inline shell scripts
    for (const segTok of split.detailedSegments) {
      const trimmedSeg = segTok.text.trim();
      if (!trimmedSeg) continue;
      const maskedSeg = maskShellSegmentForRuleScan(trimmedSeg, { deferInlineShellPayload });

      // 2.0a Privilege escalation (`sudo` / `doas`) — immutable Hard L2 except for pure read-only `sudo` capability probes
      const strippedNonPriv = stripSegmentWrappers(trimmedSeg, { unwrapPrivilege: false });
      const maskedNonPriv =
        strippedNonPriv && strippedNonPriv !== trimmedSeg
          ? maskShellSegmentForRuleScan(strippedNonPriv, { deferInlineShellPayload })
          : maskedSeg;
      if (
        (PRIVILEGE_ESCALATION_RE.test(maskedSeg) ||
          PRIVILEGE_ESCALATION_RE.test(maskedNonPriv)) &&
        !isReadOnlySudoCapabilityProbe(trimmedSeg)
      ) {
        const hardHit = consider({
          matchedRule: "privilege_escalation",
          matchedSnippet: formatMatchedSnippet(trimmedSeg),
          baseRiskTier: "hard_l2",
        });
        if (hardHit) return hardHit;
      }

      // 2.0b Evaluate command-position rules on wrapper-stripped segment (catches `nohup sudo ...`,
      //      `nice chmod -R 777 /`, `setsid shutdown`, `timeout 10 mkfs.ext4 ...`, `sudo nice chmod -R 777 /`)
      const strippedAll = stripSegmentWrappers(trimmedSeg, { unwrapPrivilege: true });
      const strippedVariants: string[] = [];
      if (strippedNonPriv && strippedNonPriv !== trimmedSeg) {
        strippedVariants.push(strippedNonPriv);
      }
      if (strippedAll && strippedAll !== trimmedSeg && strippedAll !== strippedNonPriv) {
        strippedVariants.push(strippedAll);
      }
      for (const variant of strippedVariants) {
        const maskedVariant = maskShellSegmentForRuleScan(variant, { deferInlineShellPayload });
        const maskedSqlVariant = maskShellSegmentForRuleScan(variant, {
          preserveSqlQuotes: true,
          deferInlineShellPayload,
        });
        for (const rule of DEFAULT_HIGH_RISK_L2_RULES) {
          const target = rule.preserveSqlQuotes ? maskedSqlVariant : maskedVariant;
          const m = rule.pattern.exec(target);
          if (m) {
            const hardHit = consider({
              matchedRule: rule.id,
              matchedSnippet: formatMatchedSnippet(trimmedSeg),
              baseRiskTier: rule.riskTier,
            });
            if (hardHit) return hardHit;
          }
        }
      }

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

      // 2b. Recursive-force `rm` (exempting strictly bounded cross-platform temp & `safeCleanRoots` subdirs
      //     ONLY at top level `depth === 0`, never when wrapped inside `bash -c` / inline shell sub-invocations).
      //     When combined with unquoted `${...}` / `$(...)` expansion, escalate directly to Hard L2 so Soft L2 grants cannot bypass it.
      const matchedRecursiveForceRm =
        hasRecursiveForceRm(maskedSeg) &&
        (depth > 0 || !isSafeRmCleanSegment(trimmedSeg, opts.safeCleanRoots, opts.pathOpts));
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

      // 2g. Inline shell script recursion (`exec bash -c "chmod -R 777 /"`, `timeout 10 sh -c "sudo ..."`)
      if (depth < 4) {
        const inlineScript = extractInlineShellScriptFromSegment(trimmedSeg);
        if (inlineScript && inlineScript.trim()) {
          const innerHit = scanNormalizedTextForL2(inlineScript, customPatterns, opts, depth + 1);
          if (innerHit) {
            if (innerHit.riskTier === "hard_l2") return innerHit;
            if (!firstSoftMatch) firstSoftMatch = innerHit;
          }
        }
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

  const trailingFlushed = flushUnquotedDataHeredoc();
  if (trailingFlushed) return trailingFlushed;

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
  pathOpts?: AllowedRootsCheckOptions,
): boolean {
  const patInfo = normalizePathPattern(rawPattern);
  if (!patInfo.normalized) return false;

  const patterns = [patInfo];
  if (patInfo.isAnchoredAbsolute) {
    try {
      const canonicalPat = resolveCanonicalPath(rawPattern, pathOpts);
      const canonPatInfo = normalizePathPattern(canonicalPat);
      if (canonPatInfo.normalized && canonPatInfo.normalized !== patInfo.normalized) {
        patterns.push(canonPatInfo);
      }
    } catch {
      // Ignore canonicalization error on synthetic pattern
    }
  }

  const candidates = new Set<string>();
  const normRaw = normalizeCrossPlatformPath(rawCandidate);
  const rawIsAbsolute = normRaw.startsWith("/") || /^[a-zA-Z]:\//.test(normRaw);
  const platform = pathOpts?.platform ?? process.platform;
  if (normRaw) {
    candidates.add(normRaw);
    if (rawIsAbsolute) {
      try {
        const canonRaw = normalizeCrossPlatformPath(resolveCanonicalPath(rawCandidate, pathOpts));
        if (canonRaw) candidates.add(canonRaw);
      } catch {
        // Ignore canonicalization error
      }
    } else if (cwd) {
      // Resolve relative candidates against cwd (both lexical and canonical via realpath)
      const normCwd = normalizeCrossPlatformPath(cwd).replace(/\/+$/, "");
      if (normCwd) {
        const joined = posix.normalize(`${normCwd}/${normRaw}`);
        candidates.add(joined);
        const useWin = platform === "win32" || /^[a-zA-Z]:[\\/]/.test(cwd) || cwd.startsWith("\\\\");
        const resolved = (useWin ? win32 : posix).resolve(cwd, rawCandidate);
        try {
          const canonResolved = normalizeCrossPlatformPath(
            resolveCanonicalPath(resolved, pathOpts),
          );
          if (canonResolved) candidates.add(canonResolved);
        } catch {
          // Ignore canonicalization error
        }
      }
    }
  }

  for (const cand of candidates) {
    const cleanCand = cand === "/" ? "/" : cand.replace(/\/+$/, "");
    const candHasDrive = /^[a-zA-Z]:(?:\/|$)/.test(cleanCand);
    for (const pat of patterns) {
      const caseInsensitive = pat.isCaseInsensitive || candHasDrive;
      const cmpCand = caseInsensitive ? cleanCand.toLowerCase() : cleanCand;
      const cmpPat = caseInsensitive ? pat.normalized.toLowerCase() : pat.normalized;

      if (cmpPat === "/") {
        if (cmpCand.startsWith("/")) return true;
        continue;
      }

      if (pat.isAnchoredAbsolute) {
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
  }

  return false;
}

function extractShellWorkingDir(rawInput: unknown, fallbackCwd?: string): string | undefined {
  const obj = asRecord(rawInput);
  if (obj) {
    for (const k of ["cwd", "dir", "directory", "workdir", "workingDirectory"] as const) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
  }
  return fallbackCwd;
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
  pathOpts?: AllowedRootsCheckOptions,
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
  const effectiveCwd = effectiveCmd ? extractShellWorkingDir(req.rawInput, cwd) : cwd;

  // Lazily gather path candidates only if at least one `path` guard is configured
  let pathCandidates: string[] | null = null;
  const getPathCandidates = (): string[] => {
    if (pathCandidates !== null) return pathCandidates;
    const out: string[] = [];
    if (effectiveCmd) {
      out.push(...extractMutatingShellPathCandidates(effectiveCmd, effectiveCwd));
    } else if (!isReadOnlyTool) {
      out.push(...collectAcpCandidateFilePaths(req.rawInput, req.locations));
      if (out.length === 0 && req.title.trim()) {
        for (const tok of tokenizeSimpleShellWords(req.title)) {
          if (tok.includes("/") || tok.includes("\\")) {
            out.push(tok);
          }
        }
      }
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
        if (matchesNormalizedGuardPath(cand, guard.pattern, effectiveCwd, pathOpts)) {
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
    permissionMode,
    policy,
    req,
    cwd,
    profileRootDir,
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

  // 2a. Hard L0 / `read_only` ceiling (non-owner IM / L0 bots / temporary read_only turns)
  if (permissionLevel === "L0" || permissionMode === "read_only") {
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

  // 2b. Declarative L2 Invariant hard guardrails — evaluated BEFORE mode/bypass!
  if (invariantGuards && invariantGuards.length > 0) {
    const guardHit = evaluateInvariantGuardsForAcpRequest(
      invariantGuards,
      req,
      fullCommand,
      cwd,
      pathOpts,
    );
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

  const safeCleanRoots = approvalRules?.safeCleanRoots ?? [];
  const protectedBranchPatterns =
    approvalRules?.protectedBranchPatterns && approvalRules.protectedBranchPatterns.length > 0
      ? approvalRules.protectedBranchPatterns
      : DEFAULT_PROTECTED_BRANCH_PATTERNS;
  const { sanitized: sanitizedOverrides } = inspectApprovalRuleOverrides(
    approvalRules?.ruleOverrides,
  );

  // 3. Canonical `SessionPermissionMode` evaluation when explicitly provided
  if (permissionMode === "full_access") {
    // If a harness still emits a rare built-in `session/request_permission` under `full_access`
    // (e.g. protected internal log/credential path), forward to Owner approval card rather than
    // silently returning `reject_once`.
    const protectedHit = isExplicitProtectedHarnessPrompt(req, profileRootDir);
    if (protectedHit) {
      return {
        action: "ask_l2",
        ...(commandPreview ? { commandPreview } : {}),
        reason: "harness_protected_prompt",
        matchedRule: `protected_prompt:${protectedHit}`,
        riskTier: "soft_l2",
        denyAllowSession: false,
        grantScopeHint: `rule:protected_prompt:${protectedHit}`,
      };
    }
    return { action: "allow", decision: "allow_once", reason: "mode_full_access" };
  }

  if (permissionMode === "auto_edit") {
    if (isReadOnlyAcpTool(req) || isFileEditAcpTool(req, fullCommand)) {
      return { action: "allow", decision: "allow_once", reason: "mode_auto_edit_allowed" };
    }
    const l2Match = findHighRiskL2Match(fullCommand, req.title, customL2Patterns, {
      safeCleanRoots,
      protectedBranchPatterns,
      ruleOverrides: sanitizedOverrides,
      currentBranch,
      pathOpts,
    });
    if (l2Match) {
      if (
        !l2Match.denyAllowSession &&
        isSoftGrantActive?.(
          l2Match.matchedRule,
          parseApprovalTargetScope(l2Match.matchedRule, l2Match.grantScopeHint),
        )
      ) {
        return { action: "allow", decision: "allow_once", reason: "soft_l2_grant_active" };
      }
      return {
        action: "ask_l2",
        commandPreview,
        reason: "mode_auto_edit_shell_ask",
        matchedRule: l2Match.matchedRule,
        ...(l2Match.matchedSnippet ? { matchedSnippet: l2Match.matchedSnippet } : {}),
        riskTier: l2Match.riskTier,
        denyAllowSession: l2Match.denyAllowSession,
        grantScopeHint: l2Match.grantScopeHint,
      };
    }
    const firstNonEmptyLine = (fullCommand ?? req.title)
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0);
    const matchedSnippet = firstNonEmptyLine ? formatMatchedSnippet(firstNonEmptyLine) : undefined;
    if (isSoftGrantActive?.("mode_auto_edit_shell", "*")) {
      return { action: "allow", decision: "allow_once", reason: "mode_auto_edit_shell_granted" };
    }
    return {
      action: "ask_l2",
      commandPreview,
      reason: "mode_auto_edit_shell_ask",
      matchedRule: "mode_auto_edit_shell",
      ...(matchedSnippet ? { matchedSnippet } : {}),
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:mode_auto_edit_shell",
    };
  }

  if (permissionMode === "ask") {
    if (isReadOnlyAcpTool(req)) {
      return { action: "allow", decision: "allow_once", reason: "mode_ask_readonly_allowed" };
    }
    const l2Match = findHighRiskL2Match(fullCommand, req.title, customL2Patterns, {
      safeCleanRoots,
      protectedBranchPatterns,
      ruleOverrides: sanitizedOverrides,
      currentBranch,
      pathOpts,
    });
    if (l2Match) {
      if (
        !l2Match.denyAllowSession &&
        isSoftGrantActive?.(
          l2Match.matchedRule,
          parseApprovalTargetScope(l2Match.matchedRule, l2Match.grantScopeHint),
        )
      ) {
        return { action: "allow", decision: "allow_once", reason: "soft_l2_grant_active" };
      }
      return {
        action: "ask_l2",
        commandPreview,
        reason: "mode_ask",
        matchedRule: l2Match.matchedRule,
        ...(l2Match.matchedSnippet ? { matchedSnippet: l2Match.matchedSnippet } : {}),
        riskTier: l2Match.riskTier,
        denyAllowSession: l2Match.denyAllowSession,
        grantScopeHint: l2Match.grantScopeHint,
      };
    }
    const firstNonEmptyLine = (fullCommand ?? req.title)
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0);
    const matchedSnippet = firstNonEmptyLine ? formatMatchedSnippet(firstNonEmptyLine) : undefined;
    if (isSoftGrantActive?.("mode_ask", "*")) {
      return { action: "allow", decision: "allow_once", reason: "mode_ask_granted" };
    }
    return {
      action: "ask_l2",
      commandPreview,
      reason: "mode_ask",
      matchedRule: "mode_ask",
      ...(matchedSnippet ? { matchedSnippet } : {}),
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:mode_ask",
    };
  }

  // 4. Legacy policy fallback when `permissionMode` is omitted (kept until PR 3 cleanup)
  if (policy === "bypass") {
    return { action: "allow", decision: "allow_once", reason: "policy_bypass" };
  }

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
