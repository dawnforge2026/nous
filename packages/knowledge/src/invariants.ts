import {
  InvariantEntrySchema,
  InvariantGuardActionSchema,
  InvariantGuardMatchKindSchema,
  InvariantGuardRuleSchema,
  type InvariantEntry,
  type InvariantGuardAction,
  type InvariantGuardMatchKind,
  type InvariantGuardRule,
  type KnowledgeMalformedGuardDiagnostic,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

export const MAX_INVARIANTS_COUNT = 30;
/** Raised to 4096 UTF-8 bytes so 30 concise Chinese invariants fit without artificial truncation. */
export const MAX_INVARIANTS_BYTES = 4096;
export const MAX_INVARIANT_GUARD_PATTERN_CHARS = 256;

const INVARIANT_LINE_RE = /^-\s+\[([a-zA-Z0-9._-]+)\]\s+\(verified_at:\s*(\d{4}-\d{2}-\d{2})\)\s+(.+)$/;
const BULLET_LINE_RE = /^-\s+(.+)$/;

const DIRECT_STACKED_QUANTIFIER_RE = /(?:[+*]|\{\d+,\d*\})\s*(?:[+*]|\{\d+,\d*\})/;
const NESTED_GROUP_QUANTIFIER_RE =
  /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\d*\})/;
const REGEX_BACKREFERENCE_RE = /\\[1-9]/;

export interface ParsedInvariants {
  entries: InvariantEntry[];
  byteSize: number;
}

export interface ExtractedInvariantGuards {
  guards: InvariantGuardRule[];
  warnings: KnowledgeMalformedGuardDiagnostic[];
}

function readQuantifierAt(
  pattern: string,
  idx: number,
): { endIdx: number; isRepeating: boolean } | null {
  const ch = pattern[idx];
  if (ch === "+" || ch === "*") {
    const next = pattern[idx + 1];
    return { endIdx: next === "?" ? idx + 2 : idx + 1, isRepeating: true };
  }
  if (ch === "{") {
    const m = /^\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}/.exec(pattern.slice(idx));
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[0].includes(",");
      const maxStr = m[2];
      const max = !hasComma ? min : maxStr === "" || maxStr === undefined ? Infinity : Number(maxStr);
      const after = idx + m[0].length;
      const next = pattern[after];
      return {
        endIdx: next === "?" ? after + 1 : after,
        isRepeating: max > 1,
      };
    }
  }
  return null;
}

/**
 * Validates that a `cmd_regex` pattern is bounded (<= 256 chars), free of nested-quantifier
 * ReDoS constructs, and compiles cleanly as a case-insensitive JavaScript RegExp.
 */
export function validateInvariantGuardRegex(
  pattern: string,
): { ok: true; regex: RegExp } | { ok: false; reason: string } {
  if (!pattern) {
    return { ok: false, reason: "Regex pattern must not be empty" };
  }
  if (pattern.length > MAX_INVARIANT_GUARD_PATTERN_CHARS) {
    return {
      ok: false,
      reason: `Regex pattern exceeds ${MAX_INVARIANT_GUARD_PATTERN_CHARS} characters`,
    };
  }
  if (DIRECT_STACKED_QUANTIFIER_RE.test(pattern) || NESTED_GROUP_QUANTIFIER_RE.test(pattern)) {
    return {
      ok: false,
      reason: "Unsafe nested quantifier detected in cmd_regex guard pattern",
    };
  }
  if (REGEX_BACKREFERENCE_RE.test(pattern)) {
    return {
      ok: false,
      reason: "Regex backreferences are not permitted in cmd_regex guard patterns",
    };
  }

  // Deep stack-based paren scanner catches multi-level nesting like `((a+))+` or `(foo(bar+))+`
  const groupStack: Array<{ hasRepeatingQuantifier: boolean }> = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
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
      groupStack.push({ hasRepeatingQuantifier: false });
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      if (!closed) continue;
      const q = readQuantifierAt(pattern, i + 1);
      if (q?.isRepeating) {
        if (closed.hasRepeatingQuantifier) {
          return {
            ok: false,
            reason: "Unsafe nested quantifier detected in cmd_regex guard pattern",
          };
        }
        if (groupStack.length > 0) {
          groupStack[groupStack.length - 1]!.hasRepeatingQuantifier = true;
        }
      } else if (closed.hasRepeatingQuantifier && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasRepeatingQuantifier = true;
      }
      continue;
    }
    const q = readQuantifierAt(pattern, i);
    if (q) {
      if (q.isRepeating && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasRepeatingQuantifier = true;
      }
      i = q.endIdx - 1;
    }
  }

  try {
    const regex = new RegExp(pattern, "i");
    return { ok: true, regex };
  } catch (err) {
    return {
      ok: false,
      reason: `Invalid regex syntax: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function formatInvariantGuardTag(guard: {
  action: InvariantGuardAction;
  matchKind: InvariantGuardMatchKind;
  pattern: string;
}): string {
  return `[guard:${guard.action}:${guard.matchKind}=${guard.pattern.trim()}]`;
}

interface RawGuardTagSpan {
  start: number;
  end: number;
  rawTag: string;
  inner: string;
  unclosed: boolean;
}

function scanInlineGuardTags(text: string): RawGuardTagSpan[] {
  const spans: RawGuardTagSpan[] = [];
  const needle = "[guard:";
  let cursor = 0;

  while (cursor < text.length) {
    const start = text.indexOf(needle, cursor);
    if (start < 0) break;

    let depth = 1;
    let i = start + needle.length;
    let closeIdx = -1;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
      i += 1;
    }

    if (closeIdx < 0) {
      spans.push({
        start,
        end: text.length,
        rawTag: text.slice(start),
        inner: text.slice(start + needle.length),
        unclosed: true,
      });
      break;
    }

    spans.push({
      start,
      end: closeIdx + 1,
      rawTag: text.slice(start, closeIdx + 1),
      inner: text.slice(start + needle.length, closeIdx),
      unclosed: false,
    });
    cursor = closeIdx + 1;
  }

  return spans;
}

function stripGuardTagSpans(text: string, spans: readonly RawGuardTagSpan[]): string {
  if (spans.length === 0) return text.trim();
  let out = "";
  let pos = 0;
  for (const span of spans) {
    out += text.slice(pos, span.start);
    pos = span.end;
  }
  out += text.slice(pos);
  return out.replace(/\s{2,}/g, " ").trim();
}

function parseEntriesLenient(markdown: string): InvariantEntry[] {
  const entries: InvariantEntry[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(">")) continue;
    const m = INVARIANT_LINE_RE.exec(line);
    if (!m) continue;
    entries.push({
      id: m[1]!,
      verifiedAt: m[2]!,
      rule: m[3]!.trim(),
    });
  }
  return entries;
}

/**
 * Extracts declarative runtime `InvariantGuardRule[]` from parsed `InvariantEntry[]`
 * or raw `INVARIANTS.md` markdown.
 *
 * - 100% backward-compatible: entries without `[guard:...]` produce zero rules and zero warnings.
 * - Never throws on malformed guard tags or unsafe regexes; instead ignores the invalid tag
 *   and surfaces a non-blocking diagnostic warning in `warnings[]`.
 */
export function extractInvariantGuards(
  entriesOrMarkdown: readonly InvariantEntry[] | string,
  opts?: { scope?: string },
): ExtractedInvariantGuards {
  const scope = opts?.scope?.trim() || "global";
  const entries =
    typeof entriesOrMarkdown === "string"
      ? parseEntriesLenient(entriesOrMarkdown)
      : entriesOrMarkdown;

  const guards: InvariantGuardRule[] = [];
  const warnings: KnowledgeMalformedGuardDiagnostic[] = [];

  for (const entry of entries) {
    const spans = scanInlineGuardTags(entry.rule);
    if (spans.length === 0) continue;

    const cleanRule = stripGuardTagSpans(entry.rule, spans) || entry.rule.trim();

    for (const span of spans) {
      if (span.unclosed) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: "Unclosed [guard:...] tag",
        });
        continue;
      }

      const eqIdx = span.inner.indexOf("=");
      if (eqIdx < 0) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: 'Guard tag must follow "[guard:<action>:<matchKind>=<pattern>]"',
        });
        continue;
      }

      const header = span.inner.slice(0, eqIdx).trim();
      const pattern = span.inner.slice(eqIdx + 1).trim();
      const colonIdx = header.indexOf(":");
      if (colonIdx < 0) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: 'Guard tag header must specify "<action>:<matchKind>"',
        });
        continue;
      }

      const rawAction = header.slice(0, colonIdx).trim();
      const rawMatchKind = header.slice(colonIdx + 1).trim();

      const actionParsed = InvariantGuardActionSchema.safeParse(rawAction);
      if (!actionParsed.success) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: `Unsupported guard action "${rawAction}" (expected "deny" or "escalate_l2")`,
        });
        continue;
      }

      const matchKindParsed = InvariantGuardMatchKindSchema.safeParse(rawMatchKind);
      if (!matchKindParsed.success) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: `Unsupported guard match kind "${rawMatchKind}" (expected "cmd", "cmd_regex", or "path")`,
        });
        continue;
      }

      if (!pattern) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: "Guard pattern must not be empty",
        });
        continue;
      }

      if (pattern.length > MAX_INVARIANT_GUARD_PATTERN_CHARS) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: `Guard pattern exceeds ${MAX_INVARIANT_GUARD_PATTERN_CHARS} characters`,
        });
        continue;
      }

      if (matchKindParsed.data === "cmd_regex") {
        const regexCheck = validateInvariantGuardRegex(pattern);
        if (!regexCheck.ok) {
          warnings.push({
            scope,
            invariantId: entry.id,
            rawTag: span.rawTag,
            reason: regexCheck.reason,
          });
          continue;
        }
      }

      const parsedRule = InvariantGuardRuleSchema.safeParse({
        invariantId: entry.id,
        rule: cleanRule,
        action: actionParsed.data,
        matchKind: matchKindParsed.data,
        pattern,
      });
      if (!parsedRule.success) {
        warnings.push({
          scope,
          invariantId: entry.id,
          rawTag: span.rawTag,
          reason: parsedRule.error.issues[0]?.message ?? "Invalid guard rule",
        });
        continue;
      }

      guards.push(parsedRule.data);
    }
  }

  return { guards, warnings };
}

/**
 * Parses and strictly validates INVARIANTS.md:
 * - Hard cap: <= 30 entries
 * - Hard cap: <= 4096 UTF-8 bytes
 * - Every bullet entry MUST carry `(verified_at: YYYY-MM-DD)`
 * - Zero secrets permitted
 * - Optional trailing `[guard:...]` tags are preserved verbatim and never crash parsing
 */
export function parseAndValidateInvariants(markdown: string): ParsedInvariants {
  assertNoSecrets(markdown);

  const byteSize = Buffer.byteLength(markdown, "utf-8");
  if (byteSize > MAX_INVARIANTS_BYTES) {
    throw new KnowledgeGuardError(
      "INVARIANTS_BYTES_EXCEEDED",
      `INVARIANTS.md size (${byteSize} bytes) exceeds hard cap of ${MAX_INVARIANTS_BYTES} bytes. Prune older entries before adding new ones.`,
    );
  }

  const entries: InvariantEntry[] = [];
  const lines = markdown.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(">")) continue;

    if (BULLET_LINE_RE.test(line)) {
      const m = INVARIANT_LINE_RE.exec(line);
      if (!m) {
        throw new KnowledgeGuardError(
          "INVARIANT_MISSING_VERIFIED_AT",
          `Invariant entry must follow "- [id] (verified_at: YYYY-MM-DD) <rule>": got "${line}"`,
        );
      }
      entries.push(
        InvariantEntrySchema.parse({
          id: m[1]!,
          verifiedAt: m[2]!,
          rule: m[3]!.trim(),
        }),
      );
    }
  }

  if (entries.length > MAX_INVARIANTS_COUNT) {
    throw new KnowledgeGuardError(
      "INVARIANTS_COUNT_EXCEEDED",
      `INVARIANTS.md has ${entries.length} entries, exceeding hard cap of ${MAX_INVARIANTS_COUNT}. Remove obsolete invariants first.`,
    );
  }

  return { entries, byteSize };
}

export function formatInvariantsMarkdown(entries: InvariantEntry[]): string {
  const header = "# INVARIANTS\n\n";
  const body = entries
    .map((e) => `- [${e.id}] (verified_at: ${e.verifiedAt}) ${e.rule.trim()}`)
    .join("\n");
  const full = body ? `${header}${body}\n` : header;
  parseAndValidateInvariants(full);
  return full;
}

/**
 * Merges a proposed invariant markdown snippet (one or more `- [id] (verified_at: YYYY-MM-DD) ...` lines)
 * into an existing INVARIANTS.md document, replacing matching IDs or appending new ones,
 * and enforcing the 30-entry / 4KB hard guard before returning.
 */
export function mergeInvariantSnippet(
  existingMarkdown: string,
  snippetMarkdown: string,
  removeIds: string[] = [],
): { markdown: string; entries: InvariantEntry[]; byteSize: number } {
  const current = parseAndValidateInvariants(existingMarkdown).entries;
  const incoming = parseAndValidateInvariants(snippetMarkdown).entries;

  const removeSet = new Set(removeIds);
  const byId = new Map<string, InvariantEntry>();
  for (const e of current) {
    if (!removeSet.has(e.id)) {
      byId.set(e.id, e);
    }
  }
  for (const e of incoming) {
    byId.set(e.id, e);
  }

  const merged = [...byId.values()];
  const markdown = formatInvariantsMarkdown(merged);
  return {
    markdown,
    entries: merged,
    byteSize: Buffer.byteLength(markdown, "utf-8"),
  };
}

/**
 * Overlays Bot-private invariants on top of Global invariants.
 * When both define the same `id`, the Bot-private rule overrides the Global rule.
 */
export function mergeInvariantLayers(
  globalEntries: InvariantEntry[],
  botEntries: InvariantEntry[],
): { entries: InvariantEntry[]; markdown: string } {
  const byId = new Map<string, InvariantEntry>();
  for (const e of globalEntries) {
    byId.set(e.id, e);
  }
  for (const e of botEntries) {
    byId.set(e.id, e);
  }
  const entries = [...byId.values()];
  const header = "# INVARIANTS\n\n";
  const body = entries
    .map((e) => `- [${e.id}] (verified_at: ${e.verifiedAt}) ${e.rule.trim()}`)
    .join("\n");
  const markdown = body ? `${header}${body}\n` : header;
  return { entries, markdown };
}
