import {
  BROWSER_FLOW_SLUG_REGEX,
  BrowserFlowSchema,
  type BrowserFlow,
  type BrowserFlowInput,
  type BrowserFlowRecord,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

export function assertValidBrowserFlowSlug(slug: string): string {
  const clean = slug.trim();
  if (!BROWSER_FLOW_SLUG_REGEX.test(clean)) {
    throw new KnowledgeGuardError(
      "INVALID_BROWSER_FLOW_SLUG",
      `Invalid browser flow slug "${slug}": must match ${BROWSER_FLOW_SLUG_REGEX.source}`,
    );
  }
  return clean;
}

export interface ParseBrowserFlowOptions {
  fallbackSlug?: string;
  path?: string;
}

/**
 * Parses a JSON-serialized BrowserFlow and validates schema constraints (including
 * slug regex, allowlisted ops, and `@eN` ephemeral ref rejection).
 */
export function parseBrowserFlowJson(
  raw: string,
  opts: ParseBrowserFlowOptions = {},
): BrowserFlowRecord {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_BROWSER_FLOW_DEFINITION",
      `Failed to parse browser flow JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new KnowledgeGuardError(
      "INVALID_BROWSER_FLOW_DEFINITION",
      "Browser flow JSON must be an object",
    );
  }
  const candidate = { ...(obj as Record<string, unknown>) };
  if (candidate.slug === undefined && opts.fallbackSlug) {
    candidate.slug = opts.fallbackSlug;
  }
  const parsed = BrowserFlowSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_BROWSER_FLOW_DEFINITION",
      parsed.error.issues.map((i) => `${i.path.join(".") || "flow"}: ${i.message}`).join("; "),
    );
  }
  return {
    ...parsed.data,
    ...(opts.path ? { path: opts.path } : {}),
  };
}

/**
 * Validates a BrowserFlow, serializes to canonical JSON, and strictly enforces
 * `assertNoSecrets(...)` before any write or Git commit.
 */
export function serializeBrowserFlowJson(flow: BrowserFlowInput): string {
  const parsed = BrowserFlowSchema.safeParse(flow);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_BROWSER_FLOW_DEFINITION",
      parsed.error.issues.map((i) => `${i.path.join(".") || "flow"}: ${i.message}`).join("; "),
    );
  }
  assertValidBrowserFlowSlug(parsed.data.slug);
  const normalized: BrowserFlow = parsed.data;
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  assertNoSecrets(serialized);
  return serialized;
}
