import { InvariantEntrySchema, type InvariantEntry } from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

export const MAX_INVARIANTS_COUNT = 30;
/** Raised to 4096 UTF-8 bytes so 30 concise Chinese invariants fit without artificial truncation. */
export const MAX_INVARIANTS_BYTES = 4096;

const INVARIANT_LINE_RE = /^-\s+\[([a-zA-Z0-9._-]+)\]\s+\(verified_at:\s*(\d{4}-\d{2}-\d{2})\)\s+(.+)$/;
const BULLET_LINE_RE = /^-\s+(.+)$/;

export interface ParsedInvariants {
  entries: InvariantEntry[];
  byteSize: number;
}

/**
 * Parses and strictly validates INVARIANTS.md:
 * - Hard cap: <= 30 entries
 * - Hard cap: <= 4096 UTF-8 bytes
 * - Every bullet entry MUST carry `(verified_at: YYYY-MM-DD)`
 * - Zero secrets permitted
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
