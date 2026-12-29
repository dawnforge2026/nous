import {
  DESKTOP_CUA_FLOW_SLUG_REGEX,
  DesktopCuaFlowSchema,
  type DesktopCuaFlowInput,
  type DesktopCuaFlowRecord,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

/**
 * Validates that a desktop flow slug strictly conforms to `DESKTOP_CUA_FLOW_SLUG_REGEX`
 * (`^[a-z0-9][a-z0-9_-]{0,63}$`), blocking path separators and traversal segments.
 */
export function assertValidDesktopFlowSlug(slug: string): string {
  const clean = slug.trim();
  if (!DESKTOP_CUA_FLOW_SLUG_REGEX.test(clean)) {
    throw new KnowledgeGuardError(
      "INVALID_DESKTOP_FLOW_SLUG",
      `Invalid desktop flow slug "${slug}": must match ${DESKTOP_CUA_FLOW_SLUG_REGEX.source}`,
    );
  }
  return clean;
}

export interface ParseDesktopFlowOptions {
  fallbackSlug?: string;
  path?: string;
}

/**
 * Parses and validates a JSON-serialized compiled desktop flow (`desktop-flows/<slug>.json`).
 * Enforces full `DesktopCuaFlowSchema` validation (rejecting ephemeral `@uN` refs and disallowed ops).
 */
export function parseDesktopFlowJson(
  raw: string,
  opts: ParseDesktopFlowOptions = {},
): DesktopCuaFlowRecord {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_DESKTOP_FLOW_DEFINITION",
      `Failed to parse desktop flow JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new KnowledgeGuardError(
      "INVALID_DESKTOP_FLOW_DEFINITION",
      "Desktop flow JSON must be an object",
    );
  }
  const candidate = { ...(obj as Record<string, unknown>) };
  if (candidate.slug === undefined && opts.fallbackSlug) {
    candidate.slug = opts.fallbackSlug;
  }
  const parsed = DesktopCuaFlowSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_DESKTOP_FLOW_DEFINITION",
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
 * Validates a desktop flow against `DesktopCuaFlowSchema` (including ephemeral `@uN` ref rejection),
 * serializes to canonical pretty-printed JSON, and strictly enforces `assertNoSecrets(...)`.
 */
export function serializeDesktopFlowJson(flow: DesktopCuaFlowInput): string {
  const parsed = DesktopCuaFlowSchema.safeParse(flow);
  if (!parsed.success) {
    throw new KnowledgeGuardError(
      "INVALID_DESKTOP_FLOW_DEFINITION",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "flow"}: ${issue.message}`)
        .join("; "),
    );
  }
  assertValidDesktopFlowSlug(parsed.data.slug);
  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;
  assertNoSecrets(serialized);
  return serialized;
}
