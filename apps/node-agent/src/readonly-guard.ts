import { posix, win32 } from "node:path";
import { resolveCanonicalPath, type AllowedRootsCheckOptions } from "./allowed-roots.js";

export interface ReadOnlyGuardPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
  locations?: ReadonlyArray<{ path: string; line?: number | null }>;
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
        !rel.startsWith(`..${pathMod.sep}`) &&
        !rel.startsWith("../") &&
        !rel.startsWith("..\\") &&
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

function quoteArgvTokenForReadOnly(arg: string): string {
  if (arg.length === 0) return "''";
  if (!/[\s"'\\;&|<>`$(){}[\]*?~!\r\n#]/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

function extractShellCommandFromField(val: unknown): string | undefined {
  if (typeof val === "string" && val.trim()) {
    return val.trim();
  }
  if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === "string")) {
    const joined = val.map(quoteArgvTokenForReadOnly).join(" ").trim();
    if (joined) return joined;
  }
  return undefined;
}

function extractShellCommandForReadOnly(req: ReadOnlyGuardPromptInput): string | undefined {
  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const k of SHELL_INPUT_KEYS) {
      const extracted = extractShellCommandFromField(obj[k]);
      if (extracted) return extracted;
    }
    const fromArgv = extractShellCommandFromField(obj.argv);
    if (fromArgv) return fromArgv;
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
  "new_path",
  "oldPath",
  "old_path",
  "movePath",
  "move_path",
  "file",
  "dir",
  "directory",
] as const;

const APPLY_PATCH_TEXT_KEYS = [
  "patch",
  "patchText",
  "patch_text",
  "input",
  "diff",
  "unified_diff",
  "unifiedDiff",
  "content",
  "text",
] as const;

const APPLY_PATCH_HEADER_RE = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s*(.+)$/i;

const NON_PATH_CHANGES_MAP_KEYS = new Set([
  "type",
  "kind",
  "action",
  "status",
  "content",
  "patch",
  "diff",
  "unified_diff",
  "unifieddiff",
  "oldtext",
  "newtext",
  "old_content",
  "new_content",
  "path",
  "filepath",
  "file_path",
]);

export function extractApplyPatchPaths(text: string): string[] {
  if (!text || !text.includes("***")) return [];
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const m = APPLY_PATCH_HEADER_RE.exec(rawLine.trim());
    if (!m?.[1]) continue;
    let candidate = m[1].trim();
    if (
      candidate.length >= 2 &&
      ((candidate.startsWith('"') && candidate.endsWith('"')) ||
        (candidate.startsWith("'") && candidate.endsWith("'")))
    ) {
      candidate = candidate.slice(1, -1).trim();
    }
    if (candidate) {
      out.push(candidate);
    }
  }
  return out;
}

export function hasApplyPatchOrChangesInput(raw: unknown): boolean {
  if (typeof raw === "string") {
    return extractApplyPatchPaths(raw).length > 0;
  }
  const obj = asRecord(raw);
  if (!obj) return false;
  for (const k of APPLY_PATCH_TEXT_KEYS) {
    const v = obj[k];
    if (typeof v === "string" && extractApplyPatchPaths(v).length > 0) {
      return true;
    }
  }
  const changesRec = asRecord(obj.changes);
  if (changesRec && Object.keys(changesRec).length > 0) {
    return true;
  }
  return false;
}

function collectCandidateFilePaths(raw: unknown, out: string[], depth = 0): void {
  if (depth > 4 || raw === null || raw === undefined) return;
  if (typeof raw === "string") {
    for (const p of extractApplyPatchPaths(raw)) {
      out.push(p);
    }
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        const patchPaths = extractApplyPatchPaths(item);
        if (patchPaths.length > 0) {
          out.push(...patchPaths);
        } else {
          out.push(item.trim());
        }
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
  for (const patchKey of APPLY_PATCH_TEXT_KEYS) {
    const v = obj[patchKey];
    if (typeof v === "string" && v.includes("***")) {
      for (const p of extractApplyPatchPaths(v)) {
        out.push(p);
      }
    }
  }
  for (const arrKey of ["files", "paths", "edits", "changes", "targets"]) {
    const sub = obj[arrKey];
    if (sub === undefined) continue;
    // Support Codex `changes: Record<path, FileChange>` (and map-keyed `files`) in addition to arrays
    const subRec = arrKey === "changes" ? asRecord(sub) : null;
    if (subRec) {
      const hasDirectPathField = FILE_PATH_KEYS.some(
        (pk) => typeof subRec[pk] === "string" && (subRec[pk] as string).trim().length > 0,
      );
      for (const [mapKey, mapVal] of Object.entries(subRec)) {
        const trimmedKey = mapKey.trim();
        const valIsObject = Boolean(mapVal && typeof mapVal === "object");
        const isMetaKey = NON_PATH_CHANGES_MAP_KEYS.has(trimmedKey.toLowerCase());
        if (
          trimmedKey &&
          !isMetaKey &&
          (valIsObject || (!hasDirectPathField && (trimmedKey.includes("/") || trimmedKey.includes("\\") || trimmedKey.includes("."))))
        ) {
          out.push(trimmedKey);
        }
        collectCandidateFilePaths(mapVal, out, depth + 1);
      }
    } else {
      collectCandidateFilePaths(sub, out, depth + 1);
    }
  }
}

export function collectAcpCandidateFilePaths(
  rawInput: unknown,
  locations?: ReadonlyArray<{ path: string; line?: number | null }>,
): string[] {
  const out: string[] = [];
  collectCandidateFilePaths(rawInput, out);
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc.path === "string" && loc.path.trim()) {
        out.push(loc.path.trim());
      }
    }
  }
  return out;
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
  let parenDepth = 0;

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
    if (ch === "(") {
      parenDepth++;
      stripped += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      stripped += ch;
      continue;
    }
    if (parenDepth > 0) {
      stripped += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(segment[i - 1]!))) {
      break;
    }

    // Ignore process substitution `>(...)` — handled by command substitution extraction
    if (ch === ">" && segment[i + 1] === "(") {
      stripped += ch;
      continue;
    }

    // Match optional fd prefix (`1`, `2`, `&`, `<`) immediately before `>` or `>>` or `>|`
    if (ch === ">") {
      const prevChar = i > 0 ? segment[i - 1] : "";
      const prevPrev = i > 1 ? segment[i - 2] : "";
      if (
        (prevChar === "1" || prevChar === "2" || prevChar === "&" || prevChar === "<") &&
        (i === 1 || /\s/.test(prevPrev!))
      ) {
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
      let tParenDepth = 0;
      let tBacktick = false;
      while (j < segment.length) {
        const tc = segment[j]!;
        if (tEsc) {
          tok += tc;
          tEsc = false;
          j++;
          continue;
        }
        if (tQuote === "'") {
          if (tParenDepth > 0 || tBacktick) tok += tc;
          if (tc === "'") tQuote = null;
          else if (tParenDepth === 0 && !tBacktick) tok += tc;
          j++;
          continue;
        }
        if (tQuote === '"') {
          if (tc === "\\" && isDoubleQuoteEscapable(segment[j + 1])) {
            if (tParenDepth > 0 || tBacktick) tok += tc;
            tEsc = true;
          } else if (tc === '"') {
            if (tParenDepth > 0 || tBacktick) tok += tc;
            tQuote = null;
          } else {
            tok += tc;
          }
          j++;
          continue;
        }
        if (tc === "'" || tc === '"') {
          tQuote = tc;
          if (tParenDepth > 0 || tBacktick) tok += tc;
          j++;
          continue;
        }
        if (tc === "\\" && !/^[a-zA-Z]:/.test(tok) && !tok.startsWith("\\\\")) {
          if (tParenDepth > 0 || tBacktick) tok += tc;
          tEsc = true;
          j++;
          continue;
        }
        if (tc === "$" && segment[j + 1] === "(") {
          tok += "$(";
          tParenDepth++;
          j += 2;
          continue;
        }
        if (tc === "`") {
          tBacktick = !tBacktick;
          tok += tc;
          j++;
          continue;
        }
        if (tParenDepth > 0) {
          if (tc === "(") tParenDepth++;
          else if (tc === ")") tParenDepth--;
          tok += tc;
          j++;
          continue;
        }
        if (tBacktick) {
          tok += tc;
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

const PURE_DATA_HEREDOC_VERBS = new Set([
  "cat",
  "tee",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "tr",
  "cut",
  "base64",
  "jq",
  "diff",
  "patch",
  "sed",
  "awk",
]);

interface DetailedShellSegment {
  text: string;
  separatorAfter: string;
}

interface DetailedShellSplit {
  segments: string[];
  detailedSegments: DetailedShellSegment[];
  opaqueHeredocBodies: string[];
  hasUnclosedQuote: boolean;
}

function parseReadOnlyHeredocOperator(rest: string): {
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

function classifyReadOnlyHeredocMode(
  rawLine: string,
  hdOffset: number,
): "shell" | "skip" | "opaque" {
  // Split this heading line into simple segments to locate the segment owning `hdOffset`
  const segs: Array<{ text: string; start: number; end: number; sepAfter: string }> = [];
  let cur = "";
  let segStart = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]!;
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
      if (ch === "\\" && isDoubleQuoteEscapable(rawLine[i + 1])) escaped = true;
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
    if (
      (ch === "&" && rawLine[i + 1] === "&") ||
      (ch === "|" && (rawLine[i + 1] === "|" || rawLine[i + 1] === "&"))
    ) {
      segs.push({ text: cur, start: segStart, end: i, sepAfter: rawLine.slice(i, i + 2) });
      cur = "";
      segStart = i + 2;
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (ch === "&" && (rawLine[i - 1] === ">" || rawLine[i + 1] === ">")) {
        cur += ch;
        continue;
      }
      segs.push({ text: cur, start: segStart, end: i, sepAfter: ch });
      cur = "";
      segStart = i + 1;
      continue;
    }
    cur += ch;
  }
  segs.push({ text: cur, start: segStart, end: rawLine.length, sepAfter: "" });

  let hdSegIdx = segs.findIndex((s) => hdOffset >= s.start && hdOffset <= s.end);
  if (hdSegIdx < 0) hdSegIdx = 0;

  const shellVerbs = new Set([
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
  ]);
  const hdSeg = segs[hdSegIdx]!;
  const leadTokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(hdSeg.text));
  const leadVerb = leadTokens[0] ? normalizeCommandBasename(leadTokens[0]) : "";
  if (shellVerbs.has(leadVerb)) {
    return "shell";
  }
  for (let j = hdSegIdx; j < segs.length - 1; j++) {
    const sep = segs[j]!.sepAfter;
    if (sep !== "|" && sep !== "|&") break;
    const nextTokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(segs[j + 1]!.text));
    const nextVerb = nextTokens[0] ? normalizeCommandBasename(nextTokens[0]) : "";
    if (!nextVerb || shellVerbs.has(nextVerb)) {
      return "shell";
    }
  }
  if (PURE_DATA_HEREDOC_VERBS.has(leadVerb) || (!leadVerb && />/.test(hdSeg.text))) {
    return "skip";
  }
  return "opaque";
}

function splitSegmentsDetailed(text: string): DetailedShellSplit {
  const rawLines = text.split(/\r?\n/);
  const activeLines: string[] = [];
  const opaqueHeredocBodies: string[] = [];
  const pendingHeredocs: Array<{
    delimiter: string;
    stripTabs: boolean;
    mode: "shell" | "skip" | "opaque";
    isQuotedDelimiter: boolean;
  }> = [];
  let heredocDelim: {
    delimiter: string;
    stripTabs: boolean;
    mode: "shell" | "skip" | "opaque";
    isQuotedDelimiter: boolean;
  } | null = null;

  // Track quote/backtick state continuously across lines so valid multiline quoted strings
  // do not corrupt heredoc detection or falsely trigger unclosed-quote fail-closed scanning.
  let scanQuote: "'" | '"' | null = null;
  let scanEsc = false;
  let scanBacktick = false;
  let logicalLineBuf = "";

  for (const rawLine of rawLines) {
    if (heredocDelim) {
      const cmp = heredocDelim.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      if (cmp === heredocDelim.delimiter) {
        heredocDelim = pendingHeredocs.shift() ?? null;
      } else if (heredocDelim.mode === "shell") {
        activeLines.push(rawLine);
      } else if (heredocDelim.mode === "opaque") {
        opaqueHeredocBodies.push(rawLine);
      } else if (heredocDelim.mode === "skip" && !heredocDelim.isQuotedDelimiter) {
        // Unquoted data heredocs execute embedded `$(...)` and backtick substitutions in POSIX shells
        const { substitutions, hasUnclosed } = extractCommandSubstitutions(rawLine);
        for (const sub of substitutions) {
          activeLines.push(sub);
        }
        if (hasUnclosed) {
          opaqueHeredocBodies.push(rawLine);
        }
      }
      continue;
    }
    activeLines.push(rawLine);

    const lineStartOffsetInLogical = logicalLineBuf.length;
    logicalLineBuf += rawLine;

    // Scan heading line for all unquoted `<<` heredoc operators while preserving quote state across lines
    let lineEndsWithContinuation = false;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!;
      if (scanEsc) {
        scanEsc = false;
        continue;
      }
      if (scanQuote === "'") {
        if (ch === "'") scanQuote = null;
        continue;
      }
      if (scanQuote === '"') {
        if (ch === "\\" && i === rawLine.length - 1) {
          lineEndsWithContinuation = true;
          continue;
        }
        if (ch === "\\" && isDoubleQuoteEscapable(rawLine[i + 1])) scanEsc = true;
        else if (ch === '"') scanQuote = null;
        continue;
      }
      if (ch === "\\") {
        if (i === rawLine.length - 1) {
          lineEndsWithContinuation = true;
          continue;
        }
        scanEsc = true;
        continue;
      }
      if (ch === "'" || ch === '"') {
        scanQuote = ch;
        continue;
      }
      if (ch === "`") {
        scanBacktick = !scanBacktick;
        continue;
      }
      if (scanBacktick) {
        continue;
      }
      if (ch === "#" && (i === 0 || /[\s;&|]/.test(rawLine[i - 1]!))) {
        break;
      }
      if (ch === "<" && rawLine[i + 1] === "<" && rawLine[i + 2] !== "<" && rawLine[i - 1] !== "<") {
        const parsed = parseReadOnlyHeredocOperator(rawLine.slice(i + 2));
        if (parsed) {
          pendingHeredocs.push({
            ...parsed,
            mode: classifyReadOnlyHeredocMode(logicalLineBuf, lineStartOffsetInLogical + i),
          });
        }
        i++;
      }
    }
    if (lineEndsWithContinuation) {
      logicalLineBuf = logicalLineBuf.slice(0, -1) + (scanQuote === null ? " " : "");
    } else if (scanQuote === null && !scanBacktick) {
      logicalLineBuf = "";
      if (!heredocDelim && pendingHeredocs.length > 0) {
        heredocDelim = pendingHeredocs.shift() ?? null;
      }
    } else {
      logicalLineBuf += "\n";
    }
  }

  const segments: string[] = [];
  const detailedSegments: DetailedShellSegment[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let parenDepth = 0;
  let inBacktick = false;
  const pushSeg = (sep: string) => {
    segments.push(cur);
    detailedSegments.push({ text: cur, separatorAfter: sep });
    cur = "";
  };

  for (const line of activeLines) {
    let lineEndsWithContinuation = false;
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
        if (ch === "\\" && i === line.length - 1) {
          lineEndsWithContinuation = true;
          continue;
        }
        cur += ch;
        if (ch === "\\" && isDoubleQuoteEscapable(line[i + 1])) escaped = true;
        else if (ch === '"') quote = null;
        continue;
      }
      if (ch === "\\") {
        if (i === line.length - 1) {
          lineEndsWithContinuation = true;
          continue;
        }
        cur += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "`") {
        inBacktick = !inBacktick;
        cur += ch;
        continue;
      }
      if (inBacktick) {
        cur += ch;
        continue;
      }
      if (ch === "#" && (i === 0 || /[\s;&|]/.test(line[i - 1]!))) {
        break;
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
      if (parenDepth > 0) {
        cur += ch;
        continue;
      }
      if (
        (ch === "&" && line[i + 1] === "&") ||
        (ch === "|" && (line[i + 1] === "|" || line[i + 1] === "&"))
      ) {
        pushSeg(line.slice(i, i + 2));
        i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "&") {
        // Keep `>&1` / `2>&1` / `&>` together inside the segment!
        if (ch === "&" && (line[i - 1] === ">" || line[i + 1] === ">")) {
          cur += ch;
          continue;
        }
        pushSeg(ch);
        continue;
      }
      cur += ch;
    }

    if (lineEndsWithContinuation) {
      if (quote === null) {
        cur += " ";
      }
    } else if (quote !== null || inBacktick || parenDepth > 0) {
      cur += "\n";
    } else {
      pushSeg("\n");
    }
  }

  if (cur.length > 0) {
    pushSeg("");
  }
  const hasUnclosedQuote = quote !== null || inBacktick;
  return { segments, detailedSegments, opaqueHeredocBodies, hasUnclosedQuote };
}

function splitSegmentsForReadOnly(text: string): string[] {
  return splitSegmentsDetailed(text).segments;
}

const CMDSUB_PLACEHOLDER = "__NOUS_CMDSUB__";

/**
 * Extracts executable command substitutions (`$(...)`, `` `...` ``, `<(...)`, `>(...)`) outside
 * single quotes while respecting nested quotes, escapes, and balanced parentheses.
 * Pure arithmetic expansions `$((...))` without embedded command substitutions are left intact.
 */
function extractCommandSubstitutions(segment: string): {
  substitutions: string[];
  sanitizedSegment: string;
  hasUnclosed: boolean;
} {
  const substitutions: string[] = [];
  let sanitized = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasUnclosed = false;

  const scanBalancedParen = (startIdx: number): { inner: string; endIdx: number } | null => {
    let depth = 1;
    let q: "'" | '"' | null = null;
    let esc = false;
    for (let j = startIdx; j < segment.length; j++) {
      const c = segment[j]!;
      if (esc) {
        esc = false;
        continue;
      }
      if (q === "'") {
        if (c === "'") q = null;
        continue;
      }
      if (q === '"') {
        if (c === "\\" && isDoubleQuoteEscapable(segment[j + 1])) esc = true;
        else if (c === '"') q = null;
        continue;
      }
      if (c === "\\") {
        esc = true;
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) {
          return { inner: segment.slice(startIdx, j), endIdx: j };
        }
      }
    }
    return null;
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      sanitized += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      sanitized += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && isDoubleQuoteEscapable(segment[i + 1])) {
        sanitized += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        quote = null;
        sanitized += ch;
        continue;
      }
    } else {
      if (ch === "\\") {
        sanitized += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        sanitized += ch;
        continue;
      }
    }

    // `$(...)` or `$((...))` (active both unquoted and inside double quotes)
    if (ch === "$" && segment[i + 1] === "(") {
      if (segment[i + 2] === "(") {
        // Arithmetic expansion `$((...))`: scan to balanced `))`
        const outer = scanBalancedParen(i + 2);
        if (outer && segment[outer.endIdx + 1] === ")") {
          const arithInner = segment.slice(i + 3, outer.endIdx);
          if (arithInner.includes("$(") || arithInner.includes("`")) {
            const nested = extractCommandSubstitutions(arithInner);
            substitutions.push(...nested.substitutions);
            if (nested.hasUnclosed) hasUnclosed = true;
            sanitized += `$((${nested.sanitizedSegment}))`;
          } else {
            sanitized += segment.slice(i, outer.endIdx + 2);
          }
          i = outer.endIdx + 1;
          continue;
        }
      }
      const res = scanBalancedParen(i + 2);
      if (res) {
        substitutions.push(res.inner);
        sanitized += CMDSUB_PLACEHOLDER;
        i = res.endIdx;
        continue;
      }
      hasUnclosed = true;
      substitutions.push(segment.slice(i + 2));
      sanitized += CMDSUB_PLACEHOLDER;
      break;
    }

    // Backticks `` `...` `` (active both unquoted and inside double quotes)
    if (ch === "`") {
      let j = i + 1;
      let btEsc = false;
      let found = -1;
      while (j < segment.length) {
        const c = segment[j]!;
        if (btEsc) {
          btEsc = false;
          j++;
          continue;
        }
        if (c === "\\") {
          btEsc = true;
          j++;
          continue;
        }
        if (c === "`") {
          found = j;
          break;
        }
        j++;
      }
      if (found >= 0) {
        const rawInner = segment.slice(i + 1, found).replace(/\\([`$\\])/g, "$1");
        substitutions.push(rawInner);
        sanitized += CMDSUB_PLACEHOLDER;
        i = found;
        continue;
      }
      hasUnclosed = true;
      substitutions.push(segment.slice(i + 1));
      sanitized += CMDSUB_PLACEHOLDER;
      break;
    }

    // Unquoted process substitution `<(...)` / `>(...)`
    if (quote === null && (ch === "<" || ch === ">") && segment[i + 1] === "(") {
      const res = scanBalancedParen(i + 2);
      if (res) {
        substitutions.push(res.inner);
        sanitized += CMDSUB_PLACEHOLDER;
        i = res.endIdx;
        continue;
      }
      hasUnclosed = true;
      substitutions.push(segment.slice(i + 2));
      sanitized += CMDSUB_PLACEHOLDER;
      break;
    }

    sanitized += ch;
  }

  return { substitutions, sanitizedSegment: sanitized, hasUnclosed };
}

/**
 * If `segment` is a single balanced parenthesized subshell `( ... )`, returns the inner body;
 * otherwise returns `null`.
 */
function unwrapBalancedSubshell(segment: string): string | null {
  let trimmed = segment.trim();
  // Strip leading shell control-flow/negation prefixes (`!`, `time`, `if`, `elif`, `while`, `until`, `then`, `else`, `do`)
  while (true) {
    const next = trimmed.replace(/^(?:!|time|if|elif|while|until|then|else|do)(?=\s|\()/i, "").trim();
    if (next === trimmed) break;
    trimmed = next;
  }
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return null;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && isDoubleQuoteEscapable(trimmed[i + 1])) escaped = true;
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
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return i === trimmed.length - 1 ? trimmed.slice(1, -1) : null;
      }
    }
  }
  return null;
}

/**
 * Strips ONLY strictly safe leading `env` wrappers (static `VAR=val` assignments without command
 * substitution, `-i`/`--ignore-environment`, `-0`/`--null`, `-u`/`--unset`) when evaluating a
 * target command invoked via `xargs` or `find -exec`/`-execdir`.
 * Never strips privilege-escalation (`sudo`, `doas`), split-string (`env -S`/`--split-string`),
 * chdir (`env -C`/`--chdir`), or output-capable wrappers.
 * Returns `null` on unsafe/dynamic tokens so callers fail closed.
 */
function unwrapSafeReadOnlyTargetTokens(tokens: readonly string[]): string[] | null {
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i]!;
    if (!raw || raw.includes(CMDSUB_PLACEHOLDER) || raw.includes("$") || raw.includes("{}")) {
      return null;
    }
    const base = normalizeCommandBasename(raw);
    if (base !== "env") {
      break;
    }
    i++;
    let sawDoubleDash = false;
    while (i < tokens.length) {
      const arg = tokens[i]!;
      if (arg === "--") {
        sawDoubleDash = true;
        i++;
        break;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        if (arg.includes(CMDSUB_PLACEHOLDER)) return null;
        i++;
        continue;
      }
      if (arg === "-i" || arg === "--ignore-environment" || arg === "-0" || arg === "--null") {
        i++;
        continue;
      }
      if (arg === "-u" || arg === "--unset") {
        const next = tokens[i + 1];
        if (!next || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(next)) return null;
        i += 2;
        continue;
      }
      if (arg.startsWith("--unset=")) {
        const varName = arg.slice("--unset=".length);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) return null;
        i++;
        continue;
      }
      if (arg.startsWith("-")) {
        // Reject `-S`, `--split-string`, `-C`, `--chdir`, `-P`, or any unknown `env` flag (fail-closed)
        return null;
      }
      break;
    }
    if (sawDoubleDash) {
      break;
    }
  }
  return tokens.slice(i);
}

/**
 * Shared fail-closed strict read-only target command classifier for `xargs` and `find -exec`/`-execdir`.
 * Rejects privilege-escalation wrappers (`sudo`/`doas`), `env -S`/`--split-string`, interpreters,
 * dynamic/placeholder verbs (`{}`, `$CMD`, `CMDSUB_PLACEHOLDER`), mutating commands, and unknown binaries.
 */
function isStrictlyReadOnlyTargetCommand(tokens: readonly string[]): boolean {
  const rest = unwrapSafeReadOnlyTargetTokens(tokens);
  if (!rest || rest.length === 0) return false;
  const rawVerb = rest[0]!;
  if (
    !rawVerb ||
    rawVerb.includes("{}") ||
    rawVerb.includes("$") ||
    rawVerb.includes(CMDSUB_PLACEHOLDER)
  ) {
    return false;
  }
  const verb = normalizeCommandBasename(rawVerb);
  const targetArgs = rest.slice(1);
  if (STRICT_READ_ONLY_SHELL_VERBS.has(verb)) {
    if (
      (verb === "fd" || verb === "fdfind") &&
      targetArgs.some(
        (a) =>
          a === "-x" ||
          a === "-X" ||
          a === "--exec" ||
          a === "--exec-batch" ||
          a.startsWith("--exec=") ||
          a.startsWith("--exec-batch="),
      )
    ) {
      return false;
    }
    return true;
  }
  if (verb === "sed") {
    const hasInPlace = targetArgs.some(
      (a) =>
        a === "-i" ||
        a === "--in-place" ||
        a.startsWith("--in-place=") ||
        /^-[a-zA-Z]*i/.test(a),
    );
    return !hasInPlace && !extractSedWriteTargets(targetArgs).hasWrite;
  }
  if (verb === "awk" || verb === "gawk" || verb === "mawk") {
    return isAwkReadOnly(targetArgs);
  }
  if (verb === "sort") {
    return extractSortOutputTargets(targetArgs).length === 0;
  }
  return false;
}

/**
 * Extracts the raw invoked command + args after `xargs` flags.
 * Returns `null` if `xargs` invokes no explicit command (POSIX default is `echo`, strictly read-only).
 */
function extractXargsTargetTokens(args: readonly string[]): string[] | null {
  const valueFlags = new Set([
    "-a",
    "--arg-file",
    "-d",
    "--delimiter",
    "-E",
    "-e",
    "-I",
    "-i",
    "-L",
    "-l",
    "--max-lines",
    "-n",
    "--max-args",
    "-P",
    "--max-procs",
    "-s",
    "--max-chars",
    "--process-slot-var",
  ]);
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("-")) break;
    if (valueFlags.has(a)) {
      i += 2;
      continue;
    }
    i++;
  }
  const rest = args.slice(i);
  if (rest.length === 0) return null;
  return rest;
}

function isXargsInvocationStrictlyReadOnly(args: readonly string[]): boolean {
  const targetTokens = extractXargsTargetTokens(args);
  if (!targetTokens) return true; // bare `xargs` defaults to `echo`
  return isStrictlyReadOnlyTargetCommand(targetTokens);
}

/**
 * POSIX/GNU/BSD `find` primary predicates that unconditionally consume 1 value argument.
 * Keeping this strictly to guaranteed 1-arg predicates avoids pattern values breaking clause
 * boundary parsing while ensuring real `-exec`/`-execdir`/`-delete` actions can never be skipped.
 */
const FIND_SINGLE_ARG_PREDICATES = new Set([
  "-name",
  "-iname",
  "-lname",
  "-ilname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-regextype",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-fstype",
  "-files0-from",
  "-size",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-mtime",
  "-mmin",
  "-bmin",
  "-btime",
  "-Bmin",
  "-Btime",
  "-anewer",
  "-cnewer",
  "-newer",
  "-Bnewer",
  "-used",
  "-links",
  "-inum",
  "-samefile",
  "-perm",
  "-user",
  "-uid",
  "-group",
  "-gid",
  "-context",
  "-flags",
  "-printf",
]);

const FIND_UNCONDITIONAL_BLOCKED_ACTIONS = new Set([
  "-ok",
  "-okdir",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

interface FindInvocationAnalysis {
  hasDelete: boolean;
  hasBlockedAction: boolean;
  hasUnsafeExec: boolean;
}

/**
 * Parses `find` arguments fail-closed:
 * - `-delete` and `-ok`/`-okdir`/`-fls`/`-fprint`/`-fprint0`/`-fprintf` are unconditionally blocked.
 * - Every `-exec` / `-execdir` clause MUST have an explicit terminator (`;` or `{} +`) AND its
 *   invoked target command MUST satisfy `isStrictlyReadOnlyTargetCommand`.
 */
function analyzeFindInvocation(args: readonly string[]): FindInvocationAnalysis {
  let hasDelete = false;
  let hasBlockedAction = false;
  let hasUnsafeExec = false;

  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-delete") {
      hasDelete = true;
      i++;
      continue;
    }
    if (FIND_UNCONDITIONAL_BLOCKED_ACTIONS.has(a)) {
      hasBlockedAction = true;
      i++;
      continue;
    }
    if (a === "-exec" || a === "-execdir") {
      const clauseTokens: string[] = [];
      let terminated = false;
      i++;
      while (i < args.length) {
        const tok = args[i]!;
        if (tok === ";") {
          terminated = true;
          i++;
          break;
        }
        if (
          tok === "+" &&
          clauseTokens.length > 0 &&
          clauseTokens[clauseTokens.length - 1] === "{}"
        ) {
          terminated = true;
          i++;
          break;
        }
        clauseTokens.push(tok);
        i++;
      }
      if (
        !terminated ||
        clauseTokens.length === 0 ||
        !isStrictlyReadOnlyTargetCommand(clauseTokens)
      ) {
        hasUnsafeExec = true;
      }
      continue;
    }
    if (FIND_SINGLE_ARG_PREDICATES.has(a) || /^-newer[aBcm][aBcmt]$/.test(a)) {
      i += 2;
      continue;
    }
    i++;
  }

  return { hasDelete, hasBlockedAction, hasUnsafeExec };
}

const READ_ONLY_GIT_SUBCMDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-remote",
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
    if (
      t === "!" ||
      t === "{" ||
      t === "if" ||
      t === "elif" ||
      t === "then" ||
      t === "else" ||
      t === "do"
    ) {
      i++;
      continue;
    }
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
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (base === "time" && (flag === "-f" || flag === "-o" || flag === "--format" || flag === "--output")) {
          i++;
        }
      }
      continue;
    }
    if (base === "exec") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-a") {
          i++;
        }
      }
      continue;
    }
    if (base === "setsid") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
      }
      continue;
    }
    if (base === "stdbuf") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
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
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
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
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
      }
      // Skip numeric priority argument before wrapped command
      if (i < tokens.length && /^-?\d+$/.test(tokens[i]!)) {
        i++;
      }
      continue;
    }
    if (base === "nice") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-n" || flag === "--adjustment") {
          i++;
        }
      }
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-k" || flag === "--kill-after" || flag === "-s" || flag === "--signal") {
          i++;
        }
      }
      // Skip duration positional argument
      if (i < tokens.length) {
        i++;
      }
      continue;
    }
    if (base === "sudo" || base === "doas") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-h" || flag === "-p") {
          i++;
        }
      }
      continue;
    }
    break;
  }
  const rest = tokens.slice(i);
  while (rest.length > 0 && rest[rest.length - 1] === "}") {
    rest.pop();
  }
  return rest;
}

/**
 * Classifies `git tag` subcommand arguments as strictly read-only vs mutating (fail-closed).
 * Mirrors `git branch` detection: rejects mutating/unknown flags (including short flag clusters)
 * and unexpected positional tag-creation arguments unless explicit read mode (`-l`/`--list`/`-v`/`--verify`) is active.
 */
function isGitTagReadOnly(subArgs: readonly string[]): boolean {
  if (subArgs.length === 0) return true;

  const exactReadLongFlags = new Set([
    "--list",
    "--verify",
    "--ignore-case",
    "--no-ignore-case",
    "--omit-empty",
    "--no-omit-empty",
    "--column",
    "--no-column",
    "--color",
    "--no-color",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--no-points-at",
    "--sort",
    "--no-sort",
    "--format",
    "--no-format",
  ]);
  const readLongPrefixes = [
    "--sort=",
    "--format=",
    "--contains=",
    "--no-contains=",
    "--merged=",
    "--no-merged=",
    "--points-at=",
    "--column=",
    "--color=",
  ];
  const requiredValueListFlags = new Set(["--sort", "--format"]);
  const optionalValueListFlags = new Set([
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--column",
    "--color",
  ]);

  let hasExplicitReadMode = false;
  let afterDoubleDash = false;
  const positional: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i]!;
    if (!afterDoubleDash) {
      if (a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (a.startsWith("--")) {
        if (a === "--list" || a === "--verify") {
          hasExplicitReadMode = true;
          continue;
        }
        if (requiredValueListFlags.has(a)) {
          if (i + 1 < subArgs.length) i++;
          continue;
        }
        if (optionalValueListFlags.has(a)) {
          if (i + 1 < subArgs.length && !subArgs[i + 1]!.startsWith("-")) {
            i++;
          }
          continue;
        }
        if (exactReadLongFlags.has(a) || readLongPrefixes.some((p) => a.startsWith(p))) {
          continue;
        }
        // Any mutating flag (`--annotate`, `--sign`, `--delete`, `--force`, `--message`, `--file`,
        // `--local-user`, `--edit`, `--cleanup`, `--create-reflog`, `--signoff`, `--trailer`) or unknown flag
        return false;
      }
      if (a.startsWith("-") && a.length > 1) {
        const shortBody = a.slice(1);
        // Only read-only short flags `-l`, `-v`, `-i`, `-n[<num>]` (and clusters thereof) are permitted
        if (/^[lvi]+$/.test(shortBody)) {
          if (shortBody.includes("l") || shortBody.includes("v")) {
            hasExplicitReadMode = true;
          }
          continue;
        }
        if (/^[lvi]*n\d*$/.test(shortBody)) {
          if (shortBody.includes("l") || shortBody.includes("v")) {
            hasExplicitReadMode = true;
          }
          if (shortBody.endsWith("n") && i + 1 < subArgs.length && /^\d+$/.test(subArgs[i + 1]!)) {
            i++;
          }
          continue;
        }
        return false;
      }
    }
    positional.push(a);
  }

  return hasExplicitReadMode || positional.length === 0;
}

function isGitFetchReadOnly(subArgs: readonly string[]): boolean {
  let dryRunActive = false;
  const forbiddenFlags = new Set([
    "--write-fetch-head",
    "-a",
    "--append",
    "-k",
    "--keep",
    "-u",
    "--update-head-ok",
    "-p",
    "--prune",
    "-P",
    "--prune-tags",
    "-f",
    "--force",
    "--atomic",
    "--set-upstream",
    "--write-commit-graph",
    "--auto-maintenance",
    "--auto-gc",
  ]);
  for (const a of subArgs) {
    if (a === "--") break;
    if (a === "--dry-run") {
      dryRunActive = true;
      continue;
    }
    if (a === "--no-dry-run") {
      dryRunActive = false;
      continue;
    }
    if (forbiddenFlags.has(a)) {
      return false;
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      const shortBody = a.slice(1);
      if (/[akupPf]/.test(shortBody)) {
        return false;
      }
    }
  }
  return dryRunActive;
}

function isGitRemoteReadOnly(subArgs: readonly string[]): boolean {
  let i = 0;
  while (i < subArgs.length) {
    const a = subArgs[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-v" || a === "--verbose") {
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      return false;
    }
    break;
  }
  const remoteAction = (subArgs[i] ?? "").toLowerCase();
  if (!remoteAction) return true;
  return remoteAction === "show" || remoteAction === "get-url";
}

function isGitBranchReadOnly(subArgs: readonly string[]): boolean {
  const mutatingLongFlags = new Set([
    "--delete",
    "--move",
    "--copy",
    "--force",
    "--set-upstream-to",
    "--unset-upstream",
    "--edit-description",
    "--create-reflog",
    "--track",
    "--no-track",
    "--recurse-submodules",
  ]);
  const valueTakingFlags = new Set([
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--sort",
    "--format",
    "--column",
    "--color",
    "--abbrev",
  ]);
  let hasExplicitListFlag = false;
  let afterDoubleDash = false;
  const positional: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i]!;
    if (!afterDoubleDash) {
      if (a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (a.startsWith("--")) {
        if (
          mutatingLongFlags.has(a) ||
          a.startsWith("--set-upstream-to=") ||
          a.startsWith("--track=")
        ) {
          return false;
        }
        if (a === "--list") {
          hasExplicitListFlag = true;
          continue;
        }
        if (valueTakingFlags.has(a)) {
          if (i + 1 < subArgs.length && !subArgs[i + 1]!.startsWith("-")) {
            i++;
          }
          continue;
        }
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        const shortBody = a.slice(1);
        if (/[dDmMcCfut]/.test(shortBody)) {
          return false;
        }
        if (!/^[arlvqi]+$/.test(shortBody)) {
          return false;
        }
        if (shortBody.includes("l")) {
          hasExplicitListFlag = true;
        }
        continue;
      }
    }
    positional.push(a);
  }
  return hasExplicitListFlag || positional.length === 0;
}

function isGitConfigReadOnly(subArgs: readonly string[]): boolean {
  const mutatingCfgFlags = new Set([
    "--unset",
    "--unset-all",
    "--add",
    "--replace-all",
    "--remove-section",
    "--rename-section",
    "-e",
    "--edit",
    "--set",
    "--set-all",
  ]);
  if (subArgs.some((a) => mutatingCfgFlags.has(a))) {
    return false;
  }
  const firstSub = (subArgs[0] ?? "").toLowerCase();
  if (firstSub === "get" || firstSub === "list") {
    return true;
  }
  if (
    firstSub === "set" ||
    firstSub === "unset" ||
    firstSub === "rename-section" ||
    firstSub === "remove-section" ||
    firstSub === "edit"
  ) {
    return false;
  }
  return subArgs.some((a) =>
    [
      "--get",
      "--get-all",
      "--get-regexp",
      "--get-urlmatch",
      "--list",
      "-l",
    ].includes(a),
  );
}

function extractGitOutputFlagTargets(subArgs: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i]!;
    if (a === "--") break;
    if (a === "--output" && subArgs[i + 1]) {
      targets.push(subArgs[i + 1]!);
      i++;
    } else if (a.startsWith("--output=") && a.length > "--output=".length) {
      targets.push(a.slice("--output=".length));
    }
  }
  return targets;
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

const OPAQUE_INTERPRETER_VERBS = new Set([
  "python",
  "python3",
  "python2",
  "py",
  "node",
  "tsx",
  "ts-node",
  "npx",
  "deno",
  "bun",
  "ruby",
  "php",
  "lua",
  "eval",
]);

const NOUS_ROOT_VALUE_FLAGS = new Set([
  "--profile",
  "--timeout-ms",
  "--hub",
  "--token",
  "--config",
]);

const NOUS_READ_ONLY_TWO_WORD_SUBCMDS: Readonly<Record<string, ReadonlySet<string>>> = {
  nodes: new Set(["list", "ls", "get", "status"]),
  sessions: new Set(["list", "ls", "get", "status", "events"]),
  providers: new Set(["models", "list", "ls"]),
  profile: new Set(["validate", "list", "ls", "show", "current"]),
};

/**
 * Classifies `nous` CLI invocations as either:
 * - remote cross-node `nous exec --node <targetNode> ...` (executes on target node under its own
 *   `host.exec` policy; remote `--args`/`--cwd` payload does NOT mutate caller's local `readOnlyRoots`), or
 * - strictly read-only `nous` subcommands (`nodes list`, `sessions list/get`, `providers models`,
 *   `profile validate`, `status`, `--version`, `--help`).
 */
function isReadOnlyOrRemoteNousInvocation(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "--help" || a === "-h" || a === "--version" || a === "-V") {
      return true;
    }
    if (a === "--json") {
      i++;
      continue;
    }
    if (NOUS_ROOT_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (
      a.startsWith("--profile=") ||
      a.startsWith("--timeout-ms=") ||
      a.startsWith("--hub=") ||
      a.startsWith("--token=") ||
      a.startsWith("--config=")
    ) {
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      return false;
    }
    break;
  }

  const subcmd = (args[i] ?? "").toLowerCase();
  const subArgs = args.slice(i + 1);
  if (!subcmd || subcmd === "help" || subcmd === "status") {
    return true;
  }

  if (subcmd === "exec") {
    for (let j = 0; j < subArgs.length; j++) {
      const tok = subArgs[j]!;
      if (tok === "--") break;
      if (tok === "--node") {
        const target = subArgs[j + 1]?.trim();
        if (target && !target.startsWith("-") && !target.includes(CMDSUB_PLACEHOLDER)) {
          return true;
        }
        return false;
      }
      if (tok.startsWith("--node=")) {
        const target = tok.slice("--node=".length).trim();
        if (target && !target.startsWith("-") && !target.includes(CMDSUB_PLACEHOLDER)) {
          return true;
        }
        return false;
      }
    }
    return false;
  }

  const allowedActions = NOUS_READ_ONLY_TWO_WORD_SUBCMDS[subcmd];
  if (!allowedActions) {
    return false;
  }

  for (const tok of subArgs) {
    if (tok === "--") break;
    if (tok === "--help" || tok === "-h") return true;
    if (tok.startsWith("-")) continue;
    return allowedActions.has(tok.toLowerCase());
  }
  return false;
}

const GH_READ_ONLY_SUBCMDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["view", "list", "checks", "diff", "status"]),
  run: new Set(["list", "view"]),
  issue: new Set(["list", "view", "status"]),
  repo: new Set(["view", "list"]),
  auth: new Set(["status"]),
};

/**
 * Classifies strictly read-only GitHub CLI (`gh`) invocations while keeping mutating subcommands
 * (`gh pr merge`, `gh issue create`, `gh run download`, mutating `gh api`, etc.) fail-closed.
 */
function isReadOnlyGhInvocation(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  const first = args[0]!;
  if (first === "--help" || first === "-h" || first === "--version" || first.toLowerCase() === "help") {
    return true;
  }
  const group = first.toLowerCase();
  const rest = args.slice(1);

  if (group === "api") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (a === "-X" || a === "--method") {
        const method = rest[i + 1]?.trim();
        if (!method || method.includes(CMDSUB_PLACEHOLDER) || !/^(?:GET|HEAD)$/i.test(method)) {
          return false;
        }
        i++;
        continue;
      }
      if (a.startsWith("--method=")) {
        const method = a.slice("--method=".length).trim();
        if (!method || method.includes(CMDSUB_PLACEHOLDER) || !/^(?:GET|HEAD)$/i.test(method)) {
          return false;
        }
        continue;
      }
      if (a.startsWith("-X") && a.length > 2) {
        const method = a.slice(2).trim();
        if (!method || method.includes(CMDSUB_PLACEHOLDER) || !/^(?:GET|HEAD)$/i.test(method)) {
          return false;
        }
        continue;
      }
      if (
        a === "-f" ||
        a === "-F" ||
        a === "--field" ||
        a === "--raw-field" ||
        a === "--input" ||
        a.startsWith("--field=") ||
        a.startsWith("--raw-field=") ||
        a.startsWith("--input=")
      ) {
        return false;
      }
      if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
        const shortBody = a.slice(1);
        if (shortBody.includes("f") || shortBody.includes("F")) {
          return false;
        }
      }
    }
    return true;
  }

  const allowedActions = GH_READ_ONLY_SUBCMDS[group];
  if (!allowedActions) {
    return false;
  }
  for (const tok of rest) {
    if (tok === "--") break;
    if (tok === "--help" || tok === "-h") return true;
    if (tok.startsWith("-")) continue;
    return allowedActions.has(tok.toLowerCase());
  }
  return false;
}

const HELP_OR_VERSION_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
const HELP_PROBE_PLAIN_WORD_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const HELP_PROBE_BLOCKED_VERBS = new Set(["eval", "source", "."]);
const HELP_PROBE_SINGLE_ARG_ONLY_VERBS = new Set(["npx", "bunx", "uvx", "pipx"]);

/**
 * Recognizes strictly read-only `--help` / `-h` / `--version` / `-V` probes of binaries or scripts
 * (e.g. `node <ro-root>/apps/cli/dist/index.js hub start --help`, `<ro-root>/.../bin/agent-browser batch --help`,
 * `node <ro-root>/.../cli.js --version`) when there are no output redirections, command substitutions,
 * inline-code evaluation flags, or non-subcommand path/flag arguments.
 */
function isReadOnlyHelpOrVersionProbe(verb: string, args: readonly string[]): boolean {
  if (!verb || args.length === 0) return false;
  if (HELP_PROBE_BLOCKED_VERBS.has(verb)) return false;

  const last = args[args.length - 1]!;
  if (!HELP_OR_VERSION_FLAGS.has(last)) return false;

  const prefixArgs = args.slice(0, -1);
  if (prefixArgs.includes("--")) return false;
  if (HELP_PROBE_SINGLE_ARG_ONLY_VERBS.has(verb) && prefixArgs.length > 0) return false;

  if (isOpaqueInterpreterVerb(verb) || verb === "perl") {
    if (prefixArgs.length === 0) return true;
    const scriptArg = prefixArgs[0]!;
    if (
      !scriptArg ||
      scriptArg.startsWith("-") ||
      scriptArg.toLowerCase() === "eval" ||
      scriptArg.includes("$") ||
      scriptArg.includes(CMDSUB_PLACEHOLDER)
    ) {
      return false;
    }
    const subWords = prefixArgs.slice(1);
    if (subWords.length > 4) return false;
    return subWords.every((w) => HELP_PROBE_PLAIN_WORD_RE.test(w));
  }

  if (prefixArgs.length > 4) return false;
  return prefixArgs.every((w) => HELP_PROBE_PLAIN_WORD_RE.test(w));
}

function isOpaqueInterpreterVerb(verb: string): boolean {
  return OPAQUE_INTERPRETER_VERBS.has(verb) || /^python3(?:\.\d+)+$/.test(verb);
}

/**
 * Evaluates a shell command against `readOnlyRoots` using the unified fail-closed
 * `collectMutatingShellPathCandidatesInner` analyzer (covering unknown/opaque mutating commands,
 * versioned/JS interpreters, `opaqueHeredocBodies`, `hasUnclosedQuote`, `rsync --remove-source-files`,
 * and wrapper-stripped verbs).
 */
function evaluateReadOnlyShellCommand(
  command: string,
  initialCwd: string | undefined,
  readOnlyRoots: readonly string[],
  opts: AllowedRootsCheckOptions = {},
): ReadOnlyGuardVerdict {
  const platform = opts.platform ?? process.platform;
  const candidates: string[] = [];
  collectMutatingShellPathCandidatesInner(command, initialCwd, new Map(), candidates, 0);

  for (const rawCandidate of candidates) {
    const trimmed = rawCandidate.trim();
    if (!trimmed) continue;
    const resolved = resolveMaybeRelative(trimmed, initialCwd, platform);
    const matchedRoot = matchReadOnlyRoot(resolved, readOnlyRoots, opts);
    if (matchedRoot) {
      return {
        blocked: true,
        reason: "readonly_root_write_denied",
        matchedRoot,
        targetPath: resolved,
        detail: `Mutating shell command targeting readOnlyRoot "${resolved}"`,
      };
    }
  }

  return { blocked: false };
}

const STRICT_READ_ONLY_SHELL_VERBS = new Set([
  // File inspection & metadata
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "nl",
  "tac",
  "rev",
  "od",
  "hexdump",
  "strings",
  "ls",
  "dir",
  "ll",
  "la",
  "tree",
  "stat",
  "file",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "pwd",
  "du",
  "df",
  "wc",
  "cksum",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "shasum",
  "b2sum",
  // Search & diff
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "fd",
  "fdfind",
  "locate",
  "which",
  "whereis",
  "type",
  "diff",
  "cmp",
  "comm",
  "colordiff",
  "diffstat",
  // Pure stream transforms
  "cut",
  "tr",
  "paste",
  "join",
  "uniq",
  "fold",
  "fmt",
  "column",
  "expand",
  "unexpand",
  "jq",
  "envsubst",
  // Output, shell builtins, system info
  "echo",
  "printf",
  "true",
  "false",
  ":",
  "test",
  "[",
  "[[",
  "expr",
  "seq",
  "sleep",
  "date",
  "uname",
  "hostname",
  "whoami",
  "id",
  "printenv",
  "set",
  "export",
  "unset",
  "local",
  "readonly",
  "shift",
  "return",
  "exit",
  "break",
  "continue",
  "wait",
  "jobs",
  "ps",
  "pgrep",
  "lsof",
  "ss",
  "netstat",
  "uptime",
  "free",
  "nproc",
  "arch",
  "getconf",
  "locale",
  "fi",
  "done",
  // Windows / PowerShell read-only commands
  "get-content",
  "gc",
  "get-childitem",
  "gci",
  "get-item",
  "gi",
  "get-itemproperty",
  "get-location",
  "gl",
  "select-string",
  "sls",
  "test-path",
  "resolve-path",
  "measure-object",
  "select-object",
  "where-object",
  "format-table",
  "format-list",
  "out-string",
  "write-output",
  "write-host",
  "findstr",
]);

function isWindowsDriveOrUnc(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function joinMaybeRelativeForGuard(rawPath: string, effectiveCwd: string | undefined): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  ) {
    return trimmed;
  }
  if (isWindowsDriveOrUnc(trimmed)) {
    return win32.normalize(trimmed);
  }
  if (trimmed.startsWith("/")) {
    return posix.normalize(trimmed);
  }
  if (effectiveCwd && effectiveCwd.trim()) {
    const cleanCwd = effectiveCwd.trim();
    if (isWindowsDriveOrUnc(cleanCwd)) {
      return win32.normalize(win32.join(cleanCwd, trimmed));
    }
    if (cleanCwd.startsWith("/")) {
      return posix.resolve(cleanCwd, trimmed.replaceAll("\\", "/"));
    }
    return posix.normalize(`${cleanCwd.replaceAll("\\", "/")}/${trimmed.replaceAll("\\", "/")}`);
  }
  return posix.normalize(trimmed.replaceAll("\\", "/"));
}

function expandKnownEnvVars(raw: string, envVars: ReadonlyMap<string, string>): string {
  if (envVars.size === 0 || !raw.includes("$")) return raw;
  return raw.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare ?? "";
      return envVars.has(name) ? envVars.get(name)! : match;
    },
  );
}

function extractOpaquePathCandidatesFromText(
  rawText: string,
  effectiveCwd: string | undefined,
  envVars: ReadonlyMap<string, string>,
  out: string[],
): void {
  const pushCandidate = (raw: string) => {
    const expanded = expandKnownEnvVars(raw.trim(), envVars);
    if (!expanded || expanded === CMDSUB_PLACEHOLDER) return;
    const redirStripped = expanded.replace(/^(?:\d+)?(?:>>?|<)/, "").trim();
    if (redirStripped && !redirStripped.startsWith("-")) {
      out.push(joinMaybeRelativeForGuard(redirStripped, effectiveCwd));
    }
    const eqIdx = redirStripped.indexOf("=");
    if (eqIdx > 0 && eqIdx < redirStripped.length - 1) {
      const rhs = redirStripped.slice(eqIdx + 1).trim();
      if (rhs) {
        out.push(joinMaybeRelativeForGuard(rhs, effectiveCwd));
      }
    }
  };

  const words = tokenizeShellSegment(rawText);
  for (const word of words) {
    pushCandidate(word);
    // Also extract embedded path literals inside inline scripts (e.g. python3 -c "open('/etc/hosts','w')")
    if (word.includes("/") || word.includes("\\")) {
      const parts = word.split(/['"(),;\s]+/);
      for (const part of parts) {
        if (part && (part.includes("/") || part.includes("\\"))) {
          pushCandidate(part);
        }
      }
    }
  }
}

function extractSedWriteTargets(args: readonly string[]): { hasWrite: boolean; targets: string[] } {
  const scriptArgs: string[] = [];
  let hasExplicitScript = false;
  let hasExternalScriptFile = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if ((a === "-e" || a === "--expression") && args[i + 1] !== undefined) {
      hasExplicitScript = true;
      scriptArgs.push(args[i + 1]!);
      i++;
      continue;
    }
    if (a.startsWith("--expression=")) {
      hasExplicitScript = true;
      scriptArgs.push(a.slice("--expression=".length));
      continue;
    }
    if (a === "-f" || a === "--file" || a.startsWith("--file=")) {
      hasExternalScriptFile = true;
      if (a === "-f" || a === "--file") i++;
      continue;
    }
  }
  if (!hasExplicitScript && !hasExternalScriptFile) {
    const operands = collectNonFlagArgs([...args]);
    if (operands[0]) scriptArgs.push(operands[0]);
  }

  const targets: string[] = [];
  let hasWrite = hasExternalScriptFile;

  // Match standalone GNU/BSD sed `w` / `W` commands (with or without space: `w /path`, `w/path`, `1,5w/path`, `/pat/w/path`)
  const standaloneWriteRe =
    /(?:^|[;{\n])\s*(?:\/(?:\\.|[^/\\])*\/|\d+(?:,\s*(?:\d+|\$))?|\$)?\s*[wW]\s*([^\s;}\n]+)/g;
  // Match `s<delim>...<delim>...<delim><flags>w[ ]<file>` substitution write flags (with or without space)
  const substWriteRe =
    /(?:^|[;{\s\n]|\d|\$)s([^\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[0-9gipImMeE]*w\s*([^\s;}\n]+)/g;

  for (const script of scriptArgs) {
    standaloneWriteRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = standaloneWriteRe.exec(script)) !== null) {
      hasWrite = true;
      if (m[1]) targets.push(m[1].trim());
    }
    substWriteRe.lastIndex = 0;
    while ((m = substWriteRe.exec(script)) !== null) {
      hasWrite = true;
      if (m[2]) targets.push(m[2].trim());
    }
  }

  return { hasWrite, targets };
}

function isAwkReadOnly(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "-i" || a.startsWith("-i") || a === "--include") {
      return false;
    }
    if (a === "-f" || a === "--file" || a.startsWith("--file=")) {
      return false;
    }
    if (a.includes(">") || /\bsystem\s*\(/.test(a) || /\bgetline\b/.test(a)) {
      return false;
    }
  }
  return true;
}

function extractSortOutputTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if ((a === "-o" || a === "--output") && args[i + 1]) {
      targets.push(args[i + 1]!);
      i++;
    } else if (a.startsWith("--output=") && a.length > "--output=".length) {
      targets.push(a.slice("--output=".length));
    } else if (a.startsWith("-o") && a.length > 2) {
      targets.push(a.slice(2));
    }
  }
  return targets;
}

function collectMutatingShellPathCandidatesInner(
  command: string,
  initialCwd: string | undefined,
  envVars: Map<string, string>,
  out: string[],
  depth = 0,
): { hadNonReadOnly: boolean } {
  if (depth > 4) {
    if (initialCwd) out.push(initialCwd);
    return { hadNonReadOnly: true };
  }

  let effectiveCwd = initialCwd;
  const cwdStack: Array<string | undefined> = [];
  let hadNonReadOnly = false;

  const pushTarget = (rawTarget: string, fallbackSubstitutions?: readonly string[]) => {
    const expanded = expandKnownEnvVars(rawTarget.trim(), envVars);
    if (!expanded) return;
    if (expanded.includes(CMDSUB_PLACEHOLDER)) {
      if (fallbackSubstitutions) {
        for (const sub of fallbackSubstitutions) {
          extractOpaquePathCandidatesFromText(sub, effectiveCwd, envVars, out);
        }
      }
      if (effectiveCwd) out.push(effectiveCwd);
      return;
    }
    out.push(joinMaybeRelativeForGuard(expanded, effectiveCwd));
  };

  const split = splitSegmentsDetailed(command);
  if (split.hasUnclosedQuote) {
    hadNonReadOnly = true;
    extractOpaquePathCandidatesFromText(command, effectiveCwd, envVars, out);
    if (effectiveCwd) out.push(effectiveCwd);
  }
  for (const bodyLine of split.opaqueHeredocBodies) {
    hadNonReadOnly = true;
    extractOpaquePathCandidatesFromText(bodyLine, effectiveCwd, envVars, out);
  }

  const pipelineUpstreamSegments: string[] = [];
  let prevSeg: { text: string; piped: boolean } | null = null;
  for (const segEntry of split.detailedSegments) {
    if (prevSeg) {
      if (prevSeg.piped) {
        if (prevSeg.text) pipelineUpstreamSegments.push(prevSeg.text);
      } else {
        pipelineUpstreamSegments.length = 0;
      }
    }
    const seg = segEntry.text.trim();
    prevSeg = {
      text: seg,
      piped: segEntry.separatorAfter === "|" || segEntry.separatorAfter === "|&",
    };
    if (!seg) {
      continue;
    }

    // 1. Top-level output redirections (`>`, `>>`, `2>`, `&>`, `<>`, etc.)
    const { targets: redirTargets, strippedSegment } = extractRedirectionTargets(seg);
    for (const redir of redirTargets) {
      hadNonReadOnly = true;
      if (redir.includes("$(") || redir.includes("`")) {
        const subInfo = extractCommandSubstitutions(redir);
        for (const sub of subInfo.substitutions) {
          collectMutatingShellPathCandidatesInner(sub, effectiveCwd, new Map(envVars), out, depth + 1);
          extractOpaquePathCandidatesFromText(sub, effectiveCwd, envVars, out);
        }
        if (effectiveCwd) out.push(effectiveCwd);
      } else {
        pushTarget(redir);
      }
    }

    // 2. Balanced parenthesized subshell `( ... )` (including `! (...)`) — isolated cwd & env scope
    const subshellBody = unwrapBalancedSubshell(strippedSegment);
    if (subshellBody !== null) {
      const subRes = collectMutatingShellPathCandidatesInner(
        subshellBody,
        effectiveCwd,
        new Map(envVars),
        out,
        depth + 1,
      );
      if (subRes.hadNonReadOnly) hadNonReadOnly = true;
      continue;
    }

    // 3. Executable command substitutions (`$(...)`, `` `...` ``, `<(...)`, `>(...)`)
    const { substitutions, sanitizedSegment, hasUnclosed } =
      extractCommandSubstitutions(strippedSegment);
    if (hasUnclosed) {
      hadNonReadOnly = true;
      extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
      if (effectiveCwd) out.push(effectiveCwd);
    }
    for (const subCmd of substitutions) {
      const subRes = collectMutatingShellPathCandidatesInner(
        subCmd,
        effectiveCwd,
        new Map(envVars),
        out,
        depth + 1,
      );
      if (subRes.hadNonReadOnly) hadNonReadOnly = true;
    }

    const rawTokens = tokenizeShellSegment(sanitizedSegment);
    // Capture simple top-level variable assignments (`VAR=val`) before stripping
    const leadingAssigns: Array<[string, string]> = [];
    for (const tok of rawTokens) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok);
      if (m) {
        leadingAssigns.push([m[1]!, m[2]!]);
      } else {
        break;
      }
    }

    const tokens = stripLeadingEnvAndWrappers(rawTokens);
    if (tokens.length === 0) {
      // Pure variable assignment segment (`VAR=/etc/hosts`) persists into subsequent segments
      for (const [k, v] of leadingAssigns) {
        if (!v.includes(CMDSUB_PLACEHOLDER)) {
          envVars.set(k, expandKnownEnvVars(v, envVars));
        }
      }
      continue;
    }

    const verb = normalizeCommandBasename(tokens[0]!);
    const args = tokens.slice(1);

    // Track `export` / `local` / `readonly` variable assignments
    if (verb === "export" || verb === "local" || verb === "readonly") {
      for (const a of args) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(a);
        if (m && !m[2]!.includes(CMDSUB_PLACEHOLDER)) {
          envVars.set(m[1]!, expandKnownEnvVars(m[2]!, envVars));
        }
      }
      continue;
    }

    // 4. Directory navigation (`cd`, `pushd`, `popd`)
    if (verb === "cd" || verb === "pushd") {
      if (verb === "pushd") cwdStack.push(effectiveCwd);
      const dirArg = args.find((a) => !a.startsWith("-"));
      if (dirArg) {
        const expandedDir = expandKnownEnvVars(dirArg, envVars);
        effectiveCwd = expandedDir.includes(CMDSUB_PLACEHOLDER)
          ? undefined
          : joinMaybeRelativeForGuard(expandedDir, effectiveCwd);
      } else {
        effectiveCwd = undefined;
      }
      continue;
    }
    if (verb === "popd") {
      effectiveCwd = cwdStack.length > 0 ? cwdStack.pop() : undefined;
      continue;
    }

    // 5. Strictly read-only shell commands (no filesystem mutations possible on their own)
    if (STRICT_READ_ONLY_SHELL_VERBS.has(verb)) {
      continue;
    }

    // 5b. `xargs` consumes upstream piped stdin as arguments to its target command
    if (verb === "xargs") {
      if (!isXargsInvocationStrictlyReadOnly(args)) {
        hadNonReadOnly = true;
        if (effectiveCwd) out.push(effectiveCwd);
        for (const upSeg of pipelineUpstreamSegments) {
          extractOpaquePathCandidatesFromText(upSeg, effectiveCwd, envVars, out);
        }
        extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
      }
      continue;
    }

    // 6. Inline shell wrappers (`sh -c`, `bash -c`, `pwsh -Command`, `cmd /c`)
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
      let foundInlineScript = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!.toLowerCase();
        if (
          (a === "-c" ||
            a === "-lc" ||
            a === "/c" ||
            a === "-command" ||
            (verb !== "cmd" && /^-[a-z]+c$/.test(a))) &&
          args[i + 1] !== undefined
        ) {
          foundInlineScript = true;
          const innerRes = collectMutatingShellPathCandidatesInner(
            args[i + 1]!,
            effectiveCwd,
            new Map(envVars),
            out,
            depth + 1,
          );
          if (innerRes.hadNonReadOnly) {
            hadNonReadOnly = true;
            // Extra positional args after `-c <script> <arg0>` can be targets of `$1`, `$2`, ...
            for (let j = i + 3; j < args.length; j++) {
              pushTarget(args[j]!, substitutions);
            }
          }
          break;
        }
      }
      if (foundInlineScript) {
        continue;
      }
      // Executing a script file (`bash /repo/protected/deploy.sh`) or piped stdin (`echo ... | sh`) -> fail-closed!
      hadNonReadOnly = true;
      if (effectiveCwd) out.push(effectiveCwd);
      for (const upSeg of pipelineUpstreamSegments) {
        extractOpaquePathCandidatesFromText(upSeg, effectiveCwd, envVars, out);
      }
      extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
      continue;
    }

    // 7. Git commands (reuse shared read-only vs mutating classification)
    if (verb === "git") {
      let gitWorkDir: string | undefined;
      let explicitGitDir: string | undefined;
      let gitDirHadCmdSub = false;
      let idx = 0;
      while (idx < args.length) {
        const a = args[idx]!;
        if (a === "-C" && args[idx + 1]) {
          const val = expandKnownEnvVars(args[idx + 1]!, envVars);
          if (val.includes(CMDSUB_PLACEHOLDER)) {
            gitDirHadCmdSub = true;
            gitWorkDir = undefined;
          } else {
            gitWorkDir = joinMaybeRelativeForGuard(val, gitWorkDir ?? effectiveCwd);
          }
          idx += 2;
          continue;
        }
        if (a.startsWith("-C") && a.length > 2) {
          const val = expandKnownEnvVars(a.slice(2), envVars);
          if (val.includes(CMDSUB_PLACEHOLDER)) {
            gitDirHadCmdSub = true;
            gitWorkDir = undefined;
          } else {
            gitWorkDir = joinMaybeRelativeForGuard(val, gitWorkDir ?? effectiveCwd);
          }
          idx++;
          continue;
        }
        if (a === "--work-tree" && args[idx + 1]) {
          const val = expandKnownEnvVars(args[idx + 1]!, envVars);
          if (val.includes(CMDSUB_PLACEHOLDER)) {
            gitDirHadCmdSub = true;
            gitWorkDir = undefined;
          } else {
            gitWorkDir = joinMaybeRelativeForGuard(val, effectiveCwd);
          }
          idx += 2;
          continue;
        }
        if (a.startsWith("--work-tree=")) {
          const val = expandKnownEnvVars(a.slice("--work-tree=".length), envVars);
          if (val.includes(CMDSUB_PLACEHOLDER)) {
            gitDirHadCmdSub = true;
            gitWorkDir = undefined;
          } else {
            gitWorkDir = joinMaybeRelativeForGuard(val, effectiveCwd);
          }
          idx++;
          continue;
        }
        if (a === "--git-dir" && args[idx + 1]) {
          const val = expandKnownEnvVars(args[idx + 1]!, envVars);
          if (val.includes(CMDSUB_PLACEHOLDER)) {
            gitDirHadCmdSub = true;
            explicitGitDir = undefined;
          } else {
            explicitGitDir = joinMaybeRelativeForGuard(val, effectiveCwd);
          }
          idx += 2;
          continue;
        }
        if (a.startsWith("--git-dir=")) {
          const val = expandKnownEnvVars(a.slice("--git-dir=".length), envVars);
          if (val.includes(CMDSUB_PLACEHOLDER)) {
            gitDirHadCmdSub = true;
            explicitGitDir = undefined;
          } else {
            explicitGitDir = joinMaybeRelativeForGuard(val, effectiveCwd);
          }
          idx++;
          continue;
        }
        if (
          (a === "-c" ||
            a === "--namespace" ||
            a === "--super-prefix" ||
            a === "--config-env" ||
            a === "--exec-path" ||
            a === "--attr-source") &&
          args[idx + 1]
        ) {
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
      const outputTargets = extractGitOutputFlagTargets(subArgs);
      for (const outTarget of outputTargets) {
        hadNonReadOnly = true;
        pushTarget(outTarget, substitutions);
      }

      if (!subcmd || READ_ONLY_GIT_SUBCMDS.has(subcmd)) {
        continue;
      }

      const targetGitDir = gitWorkDir ?? effectiveCwd;
      const pushGitDirs = () => {
        hadNonReadOnly = true;
        if (explicitGitDir) out.push(explicitGitDir);
        if (targetGitDir) out.push(targetGitDir);
        if (gitDirHadCmdSub || (!explicitGitDir && !targetGitDir && substitutions.length > 0)) {
          for (const sub of substitutions) {
            extractOpaquePathCandidatesFromText(sub, effectiveCwd, envVars, out);
          }
        }
      };

      if (subcmd === "fetch") {
        if (!isGitFetchReadOnly(subArgs)) pushGitDirs();
        continue;
      }

      if (subcmd === "clone") {
        hadNonReadOnly = true;
        const positional = collectNonFlagArgs(
          subArgs,
          new Set(["-b", "--branch", "-o", "--origin", "--depth", "--reference", "-j", "--jobs"]),
        );
        const cloneDst =
          positional.length >= 2
            ? positional[1]!
            : positional[0]
              ? positional[0].replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/\\]/).pop() || "."
              : ".";
        pushTarget(cloneDst, substitutions);
        continue;
      }

      if (subcmd === "stash") {
        const stashAction = (subArgs[0] ?? "push").toLowerCase();
        if (stashAction === "list" || stashAction === "show") continue;
        pushGitDirs();
        continue;
      }

      if (subcmd === "branch") {
        if (!isGitBranchReadOnly(subArgs)) pushGitDirs();
        continue;
      }

      if (subcmd === "tag") {
        if (!isGitTagReadOnly(subArgs)) pushGitDirs();
        continue;
      }

      if (subcmd === "config") {
        if (!isGitConfigReadOnly(subArgs)) pushGitDirs();
        continue;
      }

      if (subcmd === "worktree") {
        const wtAction = (subArgs[0] ?? "list").toLowerCase();
        if (wtAction === "list") continue;
        pushGitDirs();
        const wtPaths = collectNonFlagArgs(subArgs.slice(1), new Set(["-b", "-B", "--reason"]));
        for (const p of wtPaths) pushTarget(p, substitutions);
        continue;
      }

      if (subcmd === "remote") {
        if (!isGitRemoteReadOnly(subArgs)) pushGitDirs();
        continue;
      }

      if (MUTATING_GIT_SUBCMDS.has(subcmd)) {
        pushGitDirs();
        continue;
      }

      // Unknown git subcommand / alias -> fail-closed
      pushGitDirs();
      extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
      continue;
    }

    // 8. Conditionally read-only commands (`find`, `sed`, `awk`, `sort`)
    if (verb === "find") {
      const findAnalysis = analyzeFindInvocation(args);
      if (findAnalysis.hasDelete) {
        hadNonReadOnly = true;
        const searchRoots: string[] = [];
        for (const a of args) {
          if (a === "-H" || a === "-L" || a === "-P") continue;
          if (a.startsWith("-") || a === "(" || a === "!") break;
          searchRoots.push(a);
        }
        if (searchRoots.length === 0) {
          if (effectiveCwd) out.push(effectiveCwd);
        } else {
          for (const r of searchRoots) pushTarget(r, substitutions);
        }
      }
      if (findAnalysis.hasBlockedAction || findAnalysis.hasUnsafeExec) {
        hadNonReadOnly = true;
        if (effectiveCwd) out.push(effectiveCwd);
        extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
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
        hadNonReadOnly = true;
        const hasExplicitScript = args.some(
          (a) => a === "-e" || a === "-f" || a === "--expression" || a === "--file",
        );
        const valueFlags = new Set(["-e", "-f", "--expression", "--file"]);
        const operands: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === "--") {
            operands.push(...args.slice(i + 1));
            break;
          }
          if (
            a === "-i" &&
            args[i + 1] !== undefined &&
            (args[i + 1] === "" || args[i + 1]!.startsWith("."))
          ) {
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
          if (effectiveCwd) out.push(effectiveCwd);
        } else {
          for (const f of fileArgs) pushTarget(f, substitutions);
        }
        continue;
      }
      const sedWrites = extractSedWriteTargets(args);
      if (sedWrites.hasWrite) {
        hadNonReadOnly = true;
        for (const t of sedWrites.targets) pushTarget(t, substitutions);
        if (sedWrites.targets.length === 0) {
          if (effectiveCwd) out.push(effectiveCwd);
          extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
        }
      }
      continue;
    }

    if (verb === "awk" || verb === "gawk" || verb === "mawk") {
      if (!isAwkReadOnly(args)) {
        hadNonReadOnly = true;
        if (effectiveCwd) out.push(effectiveCwd);
        extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
      }
      continue;
    }

    if (verb === "sort") {
      const sortOutputs = extractSortOutputTargets(args);
      for (const t of sortOutputs) {
        hadNonReadOnly = true;
        pushTarget(t, substitutions);
      }
      continue;
    }

    // 8b. Cross-node `nous exec` & strictly read-only `nous` / `gh` CLI subcommands
    if (verb === "nous" && isReadOnlyOrRemoteNousInvocation(args)) {
      continue;
    }

    if (verb === "gh" && isReadOnlyGhInvocation(args)) {
      continue;
    }

    // 9. Known filesystem & text-mutating commands (precise target extraction)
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
      hadNonReadOnly = true;
      const valueFlags =
        verb === "truncate"
          ? new Set(["-s", "--size", "-r", "--reference"])
          : verb === "mkdir"
            ? new Set(["-m", "--mode"])
            : verb === "chmod" || verb === "chown" || verb === "chgrp"
              ? new Set(["--reference"])
              : new Set<string>();
      const operands = collectNonFlagArgs(args, valueFlags);
      const hasRef = args.some((a) => a === "--reference" || a.startsWith("--reference="));
      const pathArgs =
        (verb === "chmod" || verb === "chown" || verb === "chgrp") && !hasRef
          ? operands.slice(1)
          : operands;
      if (pathArgs.length === 0) {
        if (effectiveCwd) out.push(effectiveCwd);
      } else {
        for (const p of pathArgs) pushTarget(p, substitutions);
      }
      continue;
    }

    if (verb === "mv" || verb === "move" || verb === "ren" || verb === "rename") {
      hadNonReadOnly = true;
      let targetDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
          targetDir = args[i + 1];
        } else if (args[i]!.startsWith("--target-directory=")) {
          targetDir = args[i]!.slice("--target-directory=".length);
        }
      }
      if (targetDir) pushTarget(targetDir, substitutions);
      const operands = collectNonFlagArgs(
        args,
        new Set(["-t", "--target-directory", "-S", "--suffix"]),
      );
      for (const p of operands) pushTarget(p, substitutions);
      continue;
    }

    if (
      verb === "cp" ||
      verb === "install" ||
      verb === "copy" ||
      verb === "xcopy" ||
      verb === "robocopy" ||
      verb === "rsync"
    ) {
      hadNonReadOnly = true;
      let targetDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
          targetDir = args[i + 1];
        } else if (args[i]!.startsWith("--target-directory=")) {
          targetDir = args[i]!.slice("--target-directory=".length);
        }
      }
      const removesSource = verb === "rsync" && args.includes("--remove-source-files");
      const operands = collectNonFlagArgs(
        args,
        new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "-o", "-g"]),
      );
      if (removesSource) {
        for (const p of operands) pushTarget(p, substitutions);
      } else if (targetDir) {
        pushTarget(targetDir, substitutions);
      } else if (operands.length >= 2) {
        pushTarget(operands[operands.length - 1]!, substitutions);
      } else {
        for (const p of operands) pushTarget(p, substitutions);
        if (effectiveCwd) out.push(effectiveCwd);
      }
      continue;
    }

    if (verb === "ln") {
      hadNonReadOnly = true;
      let targetDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
          targetDir = args[i + 1];
        } else if (args[i]!.startsWith("--target-directory=")) {
          targetDir = args[i]!.slice("--target-directory=".length);
        }
      }
      if (targetDir) {
        pushTarget(targetDir, substitutions);
      } else {
        const operands = collectNonFlagArgs(
          args,
          new Set(["-t", "--target-directory", "-S", "--suffix"]),
        );
        if (operands.length >= 2) {
          pushTarget(operands[operands.length - 1]!, substitutions);
        } else if (effectiveCwd) {
          out.push(effectiveCwd);
        }
      }
      continue;
    }

    if (verb === "tee") {
      hadNonReadOnly = true;
      const files = collectNonFlagArgs(args).filter((f) => f !== "-");
      for (const f of files) pushTarget(f, substitutions);
      continue;
    }

    if (verb === "patch") {
      hadNonReadOnly = true;
      let patchDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-d" || args[i] === "--directory") && args[i + 1]) {
          patchDir = args[i + 1];
        } else if (args[i]!.startsWith("--directory=")) {
          patchDir = args[i]!.slice("--directory=".length);
        }
      }
      if (patchDir) pushTarget(patchDir, substitutions);
      else if (effectiveCwd) out.push(effectiveCwd);
      const operands = collectNonFlagArgs(
        args,
        new Set(["-p", "-i", "-o", "-d", "--directory", "--input", "--output", "-F", "-g"]),
      );
      for (const f of operands) pushTarget(f, substitutions);
      continue;
    }

    if (verb === "dd") {
      for (const a of args) {
        if (a.toLowerCase().startsWith("of=")) {
          const ofTarget = unquoteShellToken(a.slice(3));
          if (ofTarget && ofTarget !== "/dev/null") {
            hadNonReadOnly = true;
            pushTarget(ofTarget, substitutions);
          }
        }
      }
      continue;
    }

    if (
      verb === "remove-item" ||
      verb === "ri" ||
      verb === "set-content" ||
      verb === "sc" ||
      verb === "add-content" ||
      verb === "ac" ||
      verb === "out-file" ||
      verb === "new-item" ||
      verb === "ni" ||
      verb === "move-item" ||
      verb === "mi" ||
      verb === "copy-item" ||
      verb === "cpi" ||
      verb === "rename-item" ||
      verb === "rni" ||
      verb === "clear-content" ||
      verb === "clc"
    ) {
      hadNonReadOnly = true;
      const isCopy = verb === "copy-item" || verb === "cpi";
      let explicitDestination: string | undefined;
      const operands: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        const lower = a.toLowerCase();
        if (lower === "-destination" && args[i + 1]) {
          explicitDestination = args[i + 1];
          operands.push(args[i + 1]!);
          i++;
          continue;
        }
        if ((lower === "-path" || lower === "-literalpath" || lower === "-filepath") && args[i + 1]) {
          operands.push(args[i + 1]!);
          i++;
          continue;
        }
        if (a.startsWith("-")) continue;
        operands.push(a);
      }
      if (isCopy && explicitDestination) {
        pushTarget(explicitDestination, substitutions);
      } else if (isCopy && operands.length >= 2) {
        pushTarget(operands[operands.length - 1]!, substitutions);
      } else if (operands.length === 0) {
        if (effectiveCwd) out.push(effectiveCwd);
      } else {
        for (const p of operands) pushTarget(p, substitutions);
      }
      continue;
    }

    if (verb === "perl") {
      const hasInPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a));
      if (hasInPlace) {
        hadNonReadOnly = true;
        const operands = collectNonFlagArgs(args, new Set(["-e", "-E", "-I", "-M", "-m"]));
        if (operands.length === 0) {
          if (effectiveCwd) out.push(effectiveCwd);
        } else {
          for (const f of operands) pushTarget(f, substitutions);
        }
        continue;
      }
    }

    // 9b. Strictly read-only `--help` / `-h` / `--version` / `-V` probes (only without redirections/substitutions)
    if (
      redirTargets.length === 0 &&
      substitutions.length === 0 &&
      !hasUnclosed &&
      isReadOnlyHelpOrVersionProbe(verb, args)
    ) {
      continue;
    }

    // 10. Opaque interpreters (`python3.x`, `tsx`, `ts-node`, `npx`, `node`, etc.) & unknown commands -> FAIL-CLOSED!
    if (isOpaqueInterpreterVerb(verb) || verb) {
      hadNonReadOnly = true;
      if (effectiveCwd) out.push(effectiveCwd);
      extractOpaquePathCandidatesFromText(seg, effectiveCwd, envVars, out);
    }
  }

  return { hadNonReadOnly };
}

/**
 * Extracts potentially mutating path candidates from a shell command for declarative
 * `guard:*:path` invariant evaluation (fail-closed):
 * - Strictly read-only shell segments (`git status/log/diff/show/rev-parse/tag --sort=...`,
 *   `cat`, `head`, `tail`, `ls`, `stat`, `grep`, `rg`, `wc`, `find` without `-delete`/`-exec`, etc.)
 *   contribute NO path candidates unless paired with output redirections or mutating `$(...)` substitutions.
 * - Known mutating commands contribute their exact mutation target paths (tracking `cd`/`pushd` and subshells).
 * - Unknown / opaque commands (scripts, interpreters, custom binaries) fail-closed by contributing
 *   all path candidates referenced in the segment plus `effectiveCwd`.
 */
export function extractMutatingShellPathCandidates(
  command: string,
  initialCwd?: string,
): string[] {
  const out: string[] = [];
  collectMutatingShellPathCandidatesInner(command, initialCwd, new Map(), out, 0);
  return out;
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
  const hasPatchOrChanges = hasApplyPatchOrChangesInput(input.req.rawInput);

  // Read-only file/search tools are allowed inside readOnlyRoots ONLY when not carrying apply_patch / changes payloads
  if (!hasPatchOrChanges) {
    if (kind && READ_ONLY_KINDS.has(kind) && !FILE_MUTATING_TOOL_TITLE_RE.test(title)) {
      return { blocked: false };
    }
    if ((!kind || kind === "other") && READ_ONLY_TOOL_TITLE_RE.test(title) && !FILE_MUTATING_TOOL_TITLE_RE.test(title)) {
      return { blocked: false };
    }
  }

  const isFileMutating =
    hasPatchOrChanges ||
    (kind !== undefined && FILE_MUTATING_KINDS.has(kind)) ||
    FILE_MUTATING_TOOL_TITLE_RE.test(title);
  if (!isFileMutating) {
    return { blocked: false };
  }

  const candidatePaths = collectAcpCandidateFilePaths(input.req.rawInput, input.req.locations);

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
