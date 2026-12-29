import {
  MOBILE_CUA_FLOW_SLUG_REGEX,
  MobileCuaFlowSchema,
  type MobileCuaFlowInput,
  type MobileCuaFlowRecord,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

/**
 * Validates that a mobile flow slug strictly conforms to `MOBILE_CUA_FLOW_SLUG_REGEX`
 * (`^[a-z0-9][a-z0-9_-]{0,63}$`), blocking path separators and traversal segments.
 */
export function assertValidMobileFlowSlug(slug: string): string {
  const clean = slug.trim();
  if (!MOBILE_CUA_FLOW_SLUG_REGEX.test(clean)) {
    throw new KnowledgeGuardError(
      "INVALID_MOBILE_FLOW_SLUG",
      `Invalid mobile flow slug "${slug}": must match ${MOBILE_CUA_FLOW_SLUG_REGEX.source}`,
    );
  }
  return clean;
}

export interface ParseMobileFlowOptions {
  fallbackSlug?: string;
  path?: string;
}

/**
 * Parses and validates a JSON-serialized compiled mobile flow (`mobile-flows/<slug>.json`).
 * Enforces full `MobileCuaFlowSchema` validation (rejecting ephemeral `@mN` refs and disallowed ops).
 */
export function parseMobileFlowJson(
  raw: string,
  opts: ParseMobileFlowOptions = {},
): MobileCuaFlowRecord {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_MOBILE_FLOW_DEFINITION",
      `Failed to parse mobile flow JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new KnowledgeGuardError(
      "INVALID_MOBILE_FLOW_DEFINITION",
      "Mobile flow JSON must be an object",
    );
  }
  const candidate = { ...(obj as Record<string, unknown>) };
  if (candidate.slug === undefined && opts.fallbackSlug) {
    candidate.slug = opts.fallbackSlug;
  }
  const parsed = MobileCuaFlowSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_MOBILE_FLOW_DEFINITION",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "flow"}: ${issue.message}`)
        .join("; "),
    );
  }
  return {
    ...parsed.data,
    ...(opts.path ? { path: opts.path } : {}),
  };
}

/**
 * Validates a mobile flow against `MobileCuaFlowSchema` (including ephemeral `@mN` ref rejection),
 * serializes to canonical pretty-printed JSON, and strictly enforces `assertNoSecrets(...)`.
 */
export function serializeMobileFlowJson(flow: MobileCuaFlowInput): string {
  const parsed = MobileCuaFlowSchema.safeParse(flow);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_MOBILE_FLOW_DEFINITION",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "flow"}: ${issue.message}`)
        .join("; "),
    );
  }
  assertValidMobileFlowSlug(parsed.data.slug);
  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;
  assertNoSecrets(serialized);
  return serialized;
}
