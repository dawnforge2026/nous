/**
 * Helpers to normalize optional string parameters in Hub MCP tool handlers.
 *
 * Strict-schema LLM providers (e.g. OpenAI Responses) frequently populate every
 * optional string property in a tool's JSON Schema with `""`. Normalizing empty
 * or whitespace-only identifier/path/selector/enum strings to `undefined` prevents
 * downstream session creation, Outbox Zod validation, and enum parsers from failing
 * while keeping intentional content fields (`text`, `content`, `summary`, etc.) intact.
 */
export function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalizes an optional nullable string field:
 * - Preserves explicit `null`
 * - Collapses `""` / whitespace-only strings and non-strings to `undefined`
 * - Trims non-empty strings
 */
export function normalizeOptionalNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return normalizeOptionalString(value);
}

/**
 * Normalizes an optional enum parameter before Zod validation:
 * - `undefined`, `""`, or whitespace-only strings become `undefined`
 * - Non-empty strings are trimmed and validated via `schema.parse`
 * - Non-string defined values are passed to `schema.parse` so type errors still fail closed
 */
export function parseOptionalEnum<T>(
  value: unknown,
  schema: { parse: (v: unknown) => T },
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    return schema.parse(trimmed);
  }
  return schema.parse(value);
}
