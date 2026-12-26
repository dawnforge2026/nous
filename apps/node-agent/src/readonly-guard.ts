import { posix, win32 } from "node:path";
import { resolveCanonicalPath, type AllowedRootsCheckOptions } from "./allowed-roots.js";

export interface ReadOnlyGuardPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
}

export type ReadOnlyGuardVerdict =
  | { blocked: false }
  | {
      blocked: true;
      reason: "readonly_root_write_denied";
      matchedRoot: string;
      targetPath: string;
      detail: string;
    };

function isWindowsPathStyle(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function resolveMaybeRelative(
  rawPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
): string {
  const trimmed = rawPath.trim();
  const useWin = isWindowsPathStyle(trimmed, platform) || (cwd ? isWindowsPathStyle(cwd, platform) : false);
  const pathMod = useWin ? win32 : posix;
  if (pathMod.isAbsolute(trimmed)) {
    return trimmed;
  }
  if (cwd && cwd.trim()) {
    return pathMod.resolve(cwd.trim(), trimmed);
  }
  return pathMod.resolve(trimmed);
}

/**
 * Checks whether `targetPath` resolves inside any directory in `readOnlyRoots`.
 * Canonicalizes both root and target via `resolveCanonicalPath` (resolving symlinks on
 * deepest existing ancestors, `..` traversal, macOS `/var` -> `/private/var`, and Windows case-insensitivity).
 * Returns the matched canonical root if inside, or `null` otherwise.
 */
export function matchReadOnlyRoot(
  targetPath: string,
  readOnlyRoots: readonly string[],
  opts: AllowedRootsCheckOptions = {},
): string | null {
  const cleanRoots = readOnlyRoots.map((r) => r.trim()).filter(Boolean);
  if (cleanRoots.length === 0) return null;

  const platform = opts.platform ?? process.platform;
  const normTarget = resolveCanonicalPath(targetPath, opts);
  const targetIsWin = isWindowsPathStyle(normTarget, platform);

  for (const root of cleanRoots) {
    const normRoot = resolveCanonicalPath(root, opts);
    const useWin = targetIsWin || isWindowsPathStyle(normRoot, platform);
    const pathMod = useWin ? win32 : posix;

    const cmpRoot = useWin ? normRoot.toLowerCase() : normRoot;
    const cmpTarget = useWin ? normTarget.toLowerCase() : normTarget;
    const rel = pathMod.relative(cmpRoot, cmpTarget);

    if (
      rel === "" ||
      (rel !== ".." &&
        !rel.startsWith("..") &&
        !pathMod.isAbsolute(rel) &&
        !/^[a-zA-Z]:/.test(rel))
    ) {
      return normRoot;
    }
  }

  return null;
}

/**
 * Throws `READONLY_ROOT_FORBIDDEN` if `targetPath` resolves inside any configured `readOnlyRoots`.
 * Used by NodeAgent `worktree.create` / `worktree.clone_cow` (and mutating worktree RPCs).
 */
export function assertPathNotInReadOnlyRoots(
  targetPath: string,
  readOnlyRoots: readonly string[],
  opts: AllowedRootsCheckOptions = {},
): void {
  const matched = matchReadOnlyRoot(targetPath, readOnlyRoots, opts);
  if (matched) {
    throw new Error(
      `READONLY_ROOT_FORBIDDEN: "${targetPath}" resolves inside readOnlyRoots ("${matched}") and cannot be mutated`,
    );
  }
}

const SHELL_INPUT_KEYS = ["command", "cmd", "CommandLine", "script"] as const;
const TITLE_SHELL_PREFIX_RE = /^(?:run\s+shell|execute|command|bash|shell)\s*:\s*/i;

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);
const FILE_MUTATING_KINDS = new Set(["edit", "write", "delete", "move", "create", "patch"]);
const READ_ONLY_TOOL_TITLE_RE =
  /^(?:read|view|list|find|search|grep|glob|inspect|get_file|read_file|list_dir|grep_search|find_by_name|view_file|view_code_item)\b/i;
const FILE_MUTATING_TOOL_TITLE_RE =
  /\b(?:write|write_file|write_to_file|edit|edit_file|multi_edit|replace|replace_file_content|delete|delete_file|remove|unlink|patch|apply_patch|create|create_file|update|modify|save|rename|mkdir|rmdir|move_file)\b/i;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractShellCommandForReadOnly(req: ReadOnlyGuardPromptInput): string | undefined {
  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const k of SHELL_INPUT_KEYS) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
    if (Array.isArray(obj.argv) && obj.argv.length > 0 && obj.argv.every((x) => typeof x === "string")) {
      return obj.argv
        .map((arg) =>
          /[\s"'\\;&|<>`$(){}[\]*?~!\r\n#]/.test(arg) ? `'${arg.replace(/'/g, "'\"'\"'")}'` : arg,
        )
        .join(" ")
        .trim();
    }
  }
  const trimmedTitle = req.title.trim();
  if (TITLE_SHELL_PREFIX_RE.test(trimmedTitle)) {
    const stripped = trimmedTitle.replace(TITLE_SHELL_PREFIX_RE, "").trim();
    if (stripped) return stripped;
  }
  return undefined;
}

const FILE_PATH_KEYS = [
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

function collectCandidateFilePaths(raw: unknown, out: string[], depth = 0): void {
  if (depth > 4 || raw === null || raw === undefined) return;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      } else {
        collectCandidateFilePaths(item, out, depth + 1);
      }
    }
    return;
  }
  const obj = asRecord(raw);
  if (!obj) return;
  for (const key of FILE_PATH_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      out.push(v.trim());
    }
  }
  for (const arrKey of ["files", "paths", "edits", "changes", "targets"]) {
    if (obj[arrKey] !== undefined) {
      collectCandidateFilePaths(obj[arrKey], out, depth + 1);
    }
  }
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

function unquoteShellToken(tok: string): string {
  const t = tok.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  if (/^[a-zA-Z]:\\/.test(t) || t.startsWith("\\\\")) {
    return t;
  }
  return t.replace(/\\(.)/g, "$1");
}

/**
 * Quote-aware shell word tokenizer returning unquoted tokens while keeping quotes intact on request.
 */
function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && isDoubleQuoteEscapable(segment[i + 1])) {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      // Preserve Windows drive backslash paths (e.g. C:\repo\file.txt) when not escaping whitespace/operators
      const next = segment[i + 1];
      if (
        /(?:^|=)[a-zA-Z]:/.test(cur) ||
        cur.startsWith("\\\\") ||
        cur.includes("=\\\\") ||
        (next && /[A-Za-z0-9._~-]/.test(next) && cur.includes("\\"))
      ) {
        cur += ch;
        hasToken = true;
        continue;
      }
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "#" && !hasToken) {
      break;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * Extracts file targets of output redirections (`>`, `>>`, `1>`, `2>`, `&>`, `>|`) outside quotes.
 * Ignores fd duplications (`2>&1`, `>&2`, `>&-`) and null sinks (`/dev/null`, `NUL`).
 */
function extractRedirectionTargets(segment: string): { targets: string[]; strippedSegment: string } {
  const targets: string[] = [];
  let stripped = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      stripped += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      stripped += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      stripped += ch;
      if (ch === "\\" && isDoubleQuoteEscapable(segment[i + 1])) escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\") {
      stripped += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      stripped += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(segment[i - 1]!))) {
      break;
    }

    // Match optional fd prefix (`1`, `2`, `&`) immediately before `>` or `>>` or `>|`
    if (ch === ">") {
      const prevChar = i > 0 ? segment[i - 1] : "";
      const prevPrev = i > 1 ? segment[i - 2] : "";
      if ((prevChar === "1" || prevChar === "2" || prevChar === "&") && (i === 1 || /\s/.test(prevPrev!))) {
        stripped = stripped.slice(0, -1);
      }
      let j = i + 1;
      if (segment[j] === ">" || segment[j] === "|") {
        j++;
      }
      // fd duplication like `>&1`, `>&2`, `>&-`
      if (segment[j] === "&") {
        let k = j + 1;
        while (k < segment.length && /[0-9-]/.test(segment[k]!)) k++;
        i = k - 1;
        stripped += " ";
        continue;
      }
      while (j < segment.length && /\s/.test(segment[j]!)) j++;
      let tok = "";
      let tQuote: "'" | '"' | null = null;
      let tEsc = false;
      while (j < segment.length) {
        const tc = segment[j]!;
        if (tEsc) {
          tok += tc;
          tEsc = false;
          j++;
          continue;
        }
        if (tQuote === "'") {
          if (tc === "'") tQuote = null;
          else tok += tc;
          j++;
          continue;
        }
        if (tQuote === '"') {
          if (tc === "\\" && isDoubleQuoteEscapable(segment[j + 1])) tEsc = true;
          else if (tc === '"') tQuote = null;
          else tok += tc;
          j++;
          continue;
        }
        if (tc === "'" || tc === '"') {
          tQuote = tc;
          j++;
          continue;
        }
        if (tc === "\\" && !/^[a-zA-Z]:/.test(tok) && !tok.startsWith("\\\\")) {
          tEsc = true;
          j++;
          continue;
        }
        if (/[\s;&|<>]/.test(tc)) break;
        tok += tc;
        j++;
      }
      const cleanTok = tok.trim();
      if (cleanTok && cleanTok !== "/dev/null" && cleanTok.toUpperCase() !== "NUL") {
        targets.push(cleanTok);
      }
      i = j - 1;
      stripped += " ";
      continue;
    }

    stripped += ch;
  }

  return { targets, strippedSegment: stripped };
}

function splitSegmentsForReadOnly(text: string): string[] {
  // Join backslash continuations and drop data heredoc bodies before splitting
  const joined = text.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1 ");
  const lines = joined.split(/\r?\n/);
  const activeLines: string[] = [];
  let heredocDelim: { delimiter: string; stripTabs: boolean; skipBody: boolean } | null = null;

  for (const rawLine of lines) {
    if (heredocDelim) {
      const cmp = heredocDelim.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      if (cmp === heredocDelim.delimiter) {
        heredocDelim = null;
      } else if (!heredocDelim.skipBody) {
        activeLines.push(rawLine);
      }
      continue;
    }
    activeLines.push(rawLine);
    const hdMatch = /<<(-?)\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z0-9_.-]+))/.exec(rawLine);
    if (hdMatch && !/<<</.test(rawLine)) {
      const delim = hdMatch[2] ?? hdMatch[3] ?? hdMatch[4];
      if (delim) {
        const isShellExecHeredoc =
          /(?:^|[;&|]\s*)(?:env\s+)?(?:(?:\/[a-z0-9._-]+)+\/)?(?:ba|z|da|k)?sh\b|\|\s*(?:ba|z|da|k)?sh\b/i.test(
            rawLine,
          );
        heredocDelim = {
          delimiter: delim,
          stripTabs: hdMatch[1] === "-",
          skipBody: !isShellExecHeredoc,
        };
      }
    }
  }

  const segments: string[] = [];
  for (const line of activeLines) {
    let cur = "";
    let quote: "'" | '"' | null = null;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (escaped) {
        cur += ch;
        escaped = false;
        continue;
      }
      if (quote === "'") {
        cur += ch;
        if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        cur += ch;
        if (ch === "\\" && isDoubleQuoteEscapable(line[i + 1])) escaped = true;
        else if (ch === '"') quote = null;
        continue;
      }
      if (ch === "\\") {
        cur += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "#" && (i === 0 || /[\s;&|]/.test(line[i - 1]!))) {
        break;
      }
      if (
        (ch === "&" && line[i + 1] === "&") ||
        (ch === "|" && (line[i + 1] === "|" || line[i + 1] === "&"))
      ) {
        segments.push(cur);
        cur = "";
        i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "&") {
        // Keep `>&1` / `2>&1` / `&>` together inside the segment!
        if (ch === "&" && (line[i - 1] === ">" || line[i + 1] === ">")) {
          cur += ch;
          continue;
        }
        segments.push(cur);
        cur = "";
        continue;
      }
      cur += ch;
    }
    segments.push(cur);
  }
  return segments;
}

const READ_ONLY_GIT_SUBCMDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "blame",
  "annotate",
  "describe",
  "shortlog",
  "grep",
  "merge-base",
  "rev-list",
  "name-rev",
  "check-ignore",
  "diff-tree",
  "diff-index",
  "diff-files",
  "for-each-ref",
  "show-ref",
  "verify-commit",
  "verify-tag",
  "help",
  "version",
]);

const MUTATING_GIT_SUBCMDS = new Set([
  "commit",
  "apply",
  "checkout",
  "switch",
  "reset",
  "merge",
  "rebase",
  "cherry-pick",
  "add",
  "rm",
  "mv",
  "clean",
  "restore",
  "revert",
  "am",
  "pull",
  "fetch",
  "init",
  "gc",
  "prune",
  "repack",
  "notes",
  "submodule",
  "bisect",
  "replace",
  "update-ref",
  "update-index",
  "write-tree",
  "commit-tree",
  "filter-branch",
  "push",
]);

function normalizeCommandBasename(rawVerb: string): string {
  const base = rawVerb.replace(/^.*[/\\]/, "").toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
      continue;
    }
    const base = normalizeCommandBasename(t);
    if (base === "env") {
      i++;
      while (i < tokens.length && (tokens[i]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!))) {
        i++;
      }
      continue;
    }
    if (base === "command" || base === "builtin" || base === "nohup" || base === "time") {
      i++;
      continue;
    }
    if (base === "sudo" || base === "doas") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-h" || flag === "-p") {
          i++;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function collectNonFlagArgs(
  args: string[],
  valueTakingFlags: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash) {
      if (a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        if (valueTakingFlags.has(a)) {
          i++;
        }
        continue;
      }
    }
    out.push(a);
  }
  return out;
}

function evaluateReadOnlyShellCommand(
  command: string,
  initialCwd: string | undefined,
  readOnlyRoots: readonly string[],
  opts: AllowedRootsCheckOptions = {},
  depth = 0,
): ReadOnlyGuardVerdict {
  if (depth > 3) return { blocked: false };
  const platform = opts.platform ?? process.platform;
  let effectiveCwd = initialCwd;

  const checkTarget = (rawTarget: string, detail: string): ReadOnlyGuardVerdict | null => {
    const resolved = resolveMaybeRelative(rawTarget, effectiveCwd, platform);
    const matchedRoot = matchReadOnlyRoot(resolved, readOnlyRoots, opts);
    if (matchedRoot) {
      return {
        blocked: true,
        reason: "readonly_root_write_denied",
        matchedRoot,
        targetPath: resolved,
        detail,
      };
    }
    return null;
  };

  const checkCwd = (detail: string): ReadOnlyGuardVerdict | null => {
    if (!effectiveCwd) return null;
    const matchedRoot = matchReadOnlyRoot(effectiveCwd, readOnlyRoots, opts);
    if (matchedRoot) {
      return {
        blocked: true,
        reason: "readonly_root_write_denied",
        matchedRoot,
        targetPath: effectiveCwd,
        detail,
      };
    }
    return null;
  };

  const segments = splitSegmentsForReadOnly(command);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;

    // 1. Check all unquoted output redirections (`>`, `>>`, `2>`, `&>`, etc.)
    const { targets: redirTargets, strippedSegment } = extractRedirectionTargets(seg);
    for (const redir of redirTargets) {
      const hit = checkTarget(redir, `shell redirection to readOnlyRoot: > ${redir}`);
      if (hit) return hit;
    }

    const rawTokens = tokenizeShellSegment(strippedSegment);
    const tokens = stripLeadingEnvAndWrappers(rawTokens);
    if (tokens.length === 0) continue;

    const verb = normalizeCommandBasename(tokens[0]!);
    const args = tokens.slice(1);

    // Track `cd` / `pushd` directory transitions across chained commands
    if (verb === "cd" || verb === "pushd") {
      const dirArg = args.find((a) => !a.startsWith("-"));
      if (dirArg) {
        effectiveCwd = resolveMaybeRelative(dirArg, effectiveCwd, platform);
      } else {
        effectiveCwd = undefined;
      }
      continue;
    }

    // Recurse into inline shell wrappers (`sh -c`, `bash -c`, `pwsh -Command`, `cmd /c`)
    if (
      verb === "sh" ||
      verb === "bash" ||
      verb === "zsh" ||
      verb === "dash" ||
      verb === "ksh" ||
      verb === "pwsh" ||
      verb === "powershell" ||
      verb === "cmd"
    ) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!.toLowerCase();
        if (
          (a === "-c" || a === "-lc" || a === "/c" || a === "-command") &&
          args[i + 1]
        ) {
          const inner = evaluateReadOnlyShellCommand(
            args[i + 1]!,
            effectiveCwd,
            readOnlyRoots,
            opts,
            depth + 1,
          );
          if (inner.blocked) return inner;
        }
      }
      continue;
    }

    // 2. Git commands (distinguish read-only vs mutating git subcommands)
    if (verb === "git") {
      let gitWorkDir: string | undefined;
      let explicitGitDir: string | undefined;
      let idx = 0;
      while (idx < args.length) {
        const a = args[idx]!;
        if (a === "-C" && args[idx + 1]) {
          gitWorkDir = resolveMaybeRelative(args[idx + 1]!, gitWorkDir ?? effectiveCwd, platform);
          idx += 2;
          continue;
        }
        if (a.startsWith("-C") && a.length > 2) {
          gitWorkDir = resolveMaybeRelative(a.slice(2), gitWorkDir ?? effectiveCwd, platform);
          idx++;
          continue;
        }
        if (a === "--work-tree" && args[idx + 1]) {
          gitWorkDir = resolveMaybeRelative(args[idx + 1]!, effectiveCwd, platform);
          idx += 2;
          continue;
        }
        if (a.startsWith("--work-tree=")) {
          gitWorkDir = resolveMaybeRelative(a.slice("--work-tree=".length), effectiveCwd, platform);
          idx++;
          continue;
        }
        if (a === "--git-dir" && args[idx + 1]) {
          explicitGitDir = resolveMaybeRelative(args[idx + 1]!, effectiveCwd, platform);
          idx += 2;
          continue;
        }
        if (a.startsWith("--git-dir=")) {
          explicitGitDir = resolveMaybeRelative(a.slice("--git-dir=".length), effectiveCwd, platform);
          idx++;
          continue;
        }
        if ((a === "-c" || a === "--namespace" || a === "--super-prefix" || a === "--config-env") && args[idx + 1]) {
          idx += 2;
          continue;
        }
        if (a.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }

      const subcmd = (args[idx] ?? "").toLowerCase();
      const subArgs = args.slice(idx + 1);
      if (!subcmd || READ_ONLY_GIT_SUBCMDS.has(subcmd)) {
        continue;
      }

      const targetGitDir = gitWorkDir ?? effectiveCwd;
      const checkGitDirs = (detail: string): ReadOnlyGuardVerdict | null => {
        if (explicitGitDir) {
          const hit = checkTarget(explicitGitDir, detail);
          if (hit) return hit;
        }
        if (targetGitDir) {
          const hit = checkTarget(targetGitDir, detail);
          if (hit) return hit;
        }
        return null;
      };

      if (subcmd === "clone") {
        // `git clone <src> [dst]` mutates only `dst` (or basename in cwd)
        const positional = collectNonFlagArgs(subArgs, new Set(["-b", "--branch", "-o", "--origin", "--depth", "--reference", "-j", "--jobs"]));
        const cloneDst =
          positional.length >= 2
            ? positional[1]!
            : positional[0]
              ? positional[0].replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/\\]/).pop() || "."
              : ".";
        const hit = checkTarget(cloneDst, `git clone into readOnlyRoot`);
        if (hit) return hit;
        continue;
      }

      if (subcmd === "stash") {
        const stashAction = (subArgs[0] ?? "push").toLowerCase();
        if (stashAction === "list" || stashAction === "show") continue;
        const hit = checkGitDirs(`git stash ${stashAction} in readOnlyRoot`);
        if (hit) return hit;
        continue;
      }

      if (subcmd === "branch") {
        const mutatingBranchFlags = new Set([
          "-d",
          "-D",
          "--delete",
          "-m",
          "-M",
          "--move",
          "-c",
          "-C",
          "--copy",
          "-f",
          "--force",
          "-u",
          "--set-upstream-to",
          "--unset-upstream",
          "--edit-description",
        ]);
        const hasMutFlag = subArgs.some((a) => mutatingBranchFlags.has(a) || a.startsWith("--set-upstream-to="));
        const hasListOnlyFlag = subArgs.some((a) =>
          ["-a", "--all", "-r", "--remotes", "-l", "--list", "--show-current", "-v", "-vv", "--contains", "--merged", "--no-merged"].includes(a),
        );
        const positional = collectNonFlagArgs(subArgs, new Set(["--contains", "--merged", "--no-merged", "--sort", "--format"]));
        if (hasMutFlag || (!hasListOnlyFlag && positional.length > 0)) {
          const hit = checkGitDirs("git branch mutation in readOnlyRoot");
          if (hit) return hit;
        }
        continue;
      }

      if (subcmd === "tag") {
        const isReadTag =
          subArgs.length === 0 ||
          subArgs.some((a) => a === "-l" || a === "--list" || a === "-v" || a === "--verify");
        if (!isReadTag) {
          const hit = checkGitDirs("git tag mutation in readOnlyRoot");
          if (hit) return hit;
        }
        continue;
      }

      if (subcmd === "config") {
        const isReadCfg = subArgs.some((a) =>
          ["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin"].includes(a),
        );
        if (!isReadCfg) {
          const hit = checkGitDirs("git config mutation in readOnlyRoot");
          if (hit) return hit;
        }
        continue;
      }

      if (subcmd === "worktree") {
        const wtAction = (subArgs[0] ?? "list").toLowerCase();
        if (wtAction === "list") continue;
        const hit = checkGitDirs(`git worktree ${wtAction} in readOnlyRoot`);
        if (hit) return hit;
        const wtPaths = collectNonFlagArgs(subArgs.slice(1), new Set(["-b", "-B", "--reason"]));
        for (const p of wtPaths) {
          const pHit = checkTarget(p, `git worktree ${wtAction} target in readOnlyRoot`);
          if (pHit) return pHit;
        }
        continue;
      }

      if (subcmd === "remote") {
        const remoteAction = (subArgs[0] ?? "").toLowerCase();
        if (!remoteAction || remoteAction === "-v" || remoteAction === "--verbose" || remoteAction === "show" || remoteAction === "get-url") {
          continue;
        }
        const hit = checkGitDirs(`git remote ${remoteAction} in readOnlyRoot`);
        if (hit) return hit;
        continue;
      }

      if (MUTATING_GIT_SUBCMDS.has(subcmd)) {
        const hit = checkGitDirs(`git ${subcmd} in readOnlyRoot`);
        if (hit) return hit;
      }
      continue;
    }

    // 3. Filesystem & text-mutating commands
    if (
      verb === "rm" ||
      verb === "unlink" ||
      verb === "rmdir" ||
      verb === "mkdir" ||
      verb === "md" ||
      verb === "rd" ||
      verb === "del" ||
      verb === "erase" ||
      verb === "touch" ||
      verb === "truncate" ||
      verb === "shred" ||
      verb === "chmod" ||
      verb === "chown" ||
      verb === "chgrp"
    ) {
      const valueFlags =
        verb === "truncate"
          ? new Set(["-s", "--size", "-r", "--reference"])
          : verb === "mkdir"
            ? new Set(["-m", "--mode"])
            : verb === "chmod" || verb === "chown" || verb === "chgrp"
              ? new Set(["--reference"])
              : new Set<string>();
      const operands = collectNonFlagArgs(args, valueFlags);
      // For chmod/chown/chgrp, first operand is mode/owner unless --reference was given
      const hasRef = args.some((a) => a === "--reference" || a.startsWith("--reference="));
      const pathArgs =
        (verb === "chmod" || verb === "chown" || verb === "chgrp") && !hasRef
          ? operands.slice(1)
          : operands;
      if (pathArgs.length === 0) {
        const hit = checkCwd(`${verb} with cwd inside readOnlyRoot`);
        if (hit) return hit;
      }
      for (const p of pathArgs) {
        const hit = checkTarget(p, `${verb} target "${p}" inside readOnlyRoot`);
        if (hit) return hit;
      }
      continue;
    }

    if (verb === "mv" || verb === "move" || verb === "ren" || verb === "rename") {
      let targetDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
          targetDir = args[i + 1];
        } else if (args[i]!.startsWith("--target-directory=")) {
          targetDir = args[i]!.slice("--target-directory=".length);
        }
      }
      if (targetDir) {
        const hit = checkTarget(targetDir, `${verb} target directory inside readOnlyRoot`);
        if (hit) return hit;
      }
      const operands = collectNonFlagArgs(args, new Set(["-t", "--target-directory", "-S", "--suffix"]));
      for (const p of operands) {
        const hit = checkTarget(p, `${verb} path "${p}" inside readOnlyRoot`);
        if (hit) return hit;
      }
      continue;
    }

    if (verb === "cp" || verb === "install" || verb === "copy" || verb === "xcopy" || verb === "robocopy" || verb === "rsync") {
      let targetDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
          targetDir = args[i + 1];
        } else if (args[i]!.startsWith("--target-directory=")) {
          targetDir = args[i]!.slice("--target-directory=".length);
        }
      }
      if (targetDir) {
        const hit = checkTarget(targetDir, `${verb} destination inside readOnlyRoot`);
        if (hit) return hit;
      } else {
        const operands = collectNonFlagArgs(args, new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "-o", "-g"]));
        if (operands.length >= 2) {
          const dst = operands[operands.length - 1]!;
          const hit = checkTarget(dst, `${verb} destination "${dst}" inside readOnlyRoot`);
          if (hit) return hit;
        }
      }
      continue;
    }

    if (verb === "ln") {
      let targetDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
          targetDir = args[i + 1];
        } else if (args[i]!.startsWith("--target-directory=")) {
          targetDir = args[i]!.slice("--target-directory=".length);
        }
      }
      if (targetDir) {
        const hit = checkTarget(targetDir, "ln destination inside readOnlyRoot");
        if (hit) return hit;
      } else {
        const operands = collectNonFlagArgs(args, new Set(["-t", "--target-directory", "-S", "--suffix"]));
        if (operands.length >= 2) {
          const hit = checkTarget(operands[operands.length - 1]!, "ln destination inside readOnlyRoot");
          if (hit) return hit;
        } else if (operands.length === 1) {
          const hit = checkCwd("ln into cwd inside readOnlyRoot");
          if (hit) return hit;
        }
      }
      continue;
    }

    if (verb === "tee") {
      const files = collectNonFlagArgs(args).filter((f) => f !== "-");
      for (const f of files) {
        const hit = checkTarget(f, `tee target "${f}" inside readOnlyRoot`);
        if (hit) return hit;
      }
      continue;
    }

    if (verb === "sed") {
      const hasInPlace = args.some(
        (a) =>
          a === "-i" ||
          a === "--in-place" ||
          a.startsWith("--in-place=") ||
          /^-[a-zA-Z]*i/.test(a),
      );
      if (hasInPlace) {
        // Filter out flags & script argument(s): if -e/-f used, all remaining operands are files; else first operand is script
        const hasExplicitScript = args.some((a) => a === "-e" || a === "-f" || a === "--expression" || a === "--file");
        const valueFlags = new Set(["-e", "-f", "--expression", "--file"]);
        const operands: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === "--") {
            operands.push(...args.slice(i + 1));
            break;
          }
          if (a === "-i" && args[i + 1] !== undefined && (args[i + 1] === "" || args[i + 1]!.startsWith("."))) {
            // macOS `sed -i ''` or `sed -i .bak`
            i++;
            continue;
          }
          if (a.startsWith("-")) {
            if (valueFlags.has(a)) i++;
            continue;
          }
          operands.push(a);
        }
        const fileArgs = hasExplicitScript ? operands : operands.slice(1);
        if (fileArgs.length === 0) {
          const hit = checkCwd("sed -i inside readOnlyRoot");
          if (hit) return hit;
        }
        for (const f of fileArgs) {
          const hit = checkTarget(f, `sed -i target "${f}" inside readOnlyRoot`);
          if (hit) return hit;
        }
      }
      continue;
    }

    if (verb === "perl") {
      const hasInPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a));
      if (hasInPlace) {
        const operands = collectNonFlagArgs(args, new Set(["-e", "-E", "-I", "-M", "-m"]));
        if (operands.length === 0) {
          const hit = checkCwd("perl -i inside readOnlyRoot");
          if (hit) return hit;
        }
        for (const f of operands) {
          const hit = checkTarget(f, `perl -i target "${f}" inside readOnlyRoot`);
          if (hit) return hit;
        }
      }
      continue;
    }

    if (verb === "patch") {
      let patchDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-d" || args[i] === "--directory") && args[i + 1]) {
          patchDir = args[i + 1];
        } else if (args[i]!.startsWith("--directory=")) {
          patchDir = args[i]!.slice("--directory=".length);
        }
      }
      if (patchDir) {
        const hit = checkTarget(patchDir, "patch -d inside readOnlyRoot");
        if (hit) return hit;
      } else {
        const hit = checkCwd("patch inside readOnlyRoot");
        if (hit) return hit;
      }
      const operands = collectNonFlagArgs(args, new Set(["-p", "-i", "-o", "-d", "--directory", "--input", "--output", "-F", "-g"]));
      for (const f of operands) {
        const hit = checkTarget(f, `patch target "${f}" inside readOnlyRoot`);
        if (hit) return hit;
      }
      continue;
    }

    if (verb === "dd") {
      for (const a of args) {
        if (a.toLowerCase().startsWith("of=")) {
          const ofTarget = unquoteShellToken(a.slice(3));
          if (ofTarget && ofTarget !== "/dev/null") {
            const hit = checkTarget(ofTarget, `dd of="${ofTarget}" inside readOnlyRoot`);
            if (hit) return hit;
          }
        }
      }
      continue;
    }

    if (verb === "find") {
      if (args.includes("-delete")) {
        const searchRoots: string[] = [];
        for (const a of args) {
          if (a.startsWith("-") || a === "(" || a === "!") break;
          searchRoots.push(a);
        }
        if (searchRoots.length === 0) {
          const hit = checkCwd("find -delete inside readOnlyRoot");
          if (hit) return hit;
        }
        for (const r of searchRoots) {
          const hit = checkTarget(r, `find -delete target "${r}" inside readOnlyRoot`);
          if (hit) return hit;
        }
      }
      continue;
    }

    // PowerShell mutating cmdlets
    if (
      verb === "remove-item" ||
      verb === "ri" ||
      verb === "set-content" ||
      verb === "add-content" ||
      verb === "out-file" ||
      verb === "new-item" ||
      verb === "move-item" ||
      verb === "copy-item" ||
      verb === "rename-item" ||
      verb === "clear-content"
    ) {
      const operands: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        const lower = a.toLowerCase();
        if (
          (lower === "-path" || lower === "-literalpath" || lower === "-destination" || lower === "-filepath") &&
          args[i + 1]
        ) {
          operands.push(args[i + 1]!);
          i++;
          continue;
        }
        if (a.startsWith("-")) continue;
        operands.push(a);
      }
      if (operands.length === 0) {
        const hit = checkCwd(`${verb} inside readOnlyRoot`);
        if (hit) return hit;
      }
      for (const p of operands) {
        const hit = checkTarget(p, `${verb} target "${p}" inside readOnlyRoot`);
        if (hit) return hit;
      }
      continue;
    }
  }

  return { blocked: false };
}

/**
 * Evaluates an incoming ACP tool permission request against `readOnlyRoots`.
 * Hard Deny (cannot be bypassed by `bypass` policy or L2 approval):
 * - Allows read-only tools (`read_file`, `grep`, `list_dir`, `git status`, `git log`, `git diff`, `rg`, `cat`, etc.)
 * - Hard-denies file write/edit/delete tools and mutating shell commands targeting `readOnlyRoots`.
 */
export function evaluateReadOnlyRootsForAcpRequest(input: {
  req: ReadOnlyGuardPromptInput;
  cwd?: string;
  readOnlyRoots?: readonly string[];
  pathOpts?: AllowedRootsCheckOptions;
}): ReadOnlyGuardVerdict {
  const cleanRoots = (input.readOnlyRoots ?? []).map((r) => r.trim()).filter(Boolean);
  if (cleanRoots.length === 0) {
    return { blocked: false };
  }

  const platform = input.pathOpts?.platform ?? process.platform;
  const shellCmd = extractShellCommandForReadOnly(input.req);
  if (shellCmd) {
    return evaluateReadOnlyShellCommand(shellCmd, input.cwd, cleanRoots, input.pathOpts);
  }

  const kind = input.req.kind?.trim().toLowerCase();
  const title = input.req.title.trim();

  // Read-only file/search tools are always allowed inside readOnlyRoots
  if (kind && READ_ONLY_KINDS.has(kind) && !FILE_MUTATING_TOOL_TITLE_RE.test(title)) {
    return { blocked: false };
  }
  if ((!kind || kind === "other") && READ_ONLY_TOOL_TITLE_RE.test(title) && !FILE_MUTATING_TOOL_TITLE_RE.test(title)) {
    return { blocked: false };
  }

  const isFileMutating =
    (kind !== undefined && FILE_MUTATING_KINDS.has(kind)) ||
    FILE_MUTATING_TOOL_TITLE_RE.test(title);
  if (!isFileMutating) {
    return { blocked: false };
  }

  const candidatePaths: string[] = [];
  collectCandidateFilePaths(input.req.rawInput, candidatePaths);

  if (candidatePaths.length === 0) {
    if (input.cwd) {
      const matchedRoot = matchReadOnlyRoot(input.cwd, cleanRoots, input.pathOpts);
      if (matchedRoot) {
        return {
          blocked: true,
          reason: "readonly_root_write_denied",
          matchedRoot,
          targetPath: input.cwd,
          detail: `File write/edit tool "${title}" inside readOnlyRoot`,
        };
      }
    }
    return { blocked: false };
  }

  for (const rawPath of candidatePaths) {
    const resolved = resolveMaybeRelative(rawPath, input.cwd, platform);
    const matchedRoot = matchReadOnlyRoot(resolved, cleanRoots, input.pathOpts);
    if (matchedRoot) {
      return {
        blocked: true,
        reason: "readonly_root_write_denied",
        matchedRoot,
        targetPath: resolved,
        detail: `File write/edit tool "${title}" targeting readOnlyRoot "${resolved}"`,
      };
    }
  }

  return { blocked: false };
}
