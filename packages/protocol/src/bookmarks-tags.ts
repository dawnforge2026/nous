import { z } from "zod";

export const SESSION_TAGS_MAX_COUNT = 16;
export const SESSION_TAG_MAX_LENGTH = 32;
export const TURN_BOOKMARK_NOTE_MAX_LENGTH = 1000;
export const BULK_SESSIONS_MAX_IDS = 100;

export const SessionTagSchema = z.string().trim().min(1).max(SESSION_TAG_MAX_LENGTH);
export type SessionTag = z.infer<typeof SessionTagSchema>;

/**
 * Pure tag normalizer shared across Protocol, CoreEngine, Hub, Web, and CLI:
 * trims whitespace, collapses internal spaces to `-`, lowercases, strips control characters,
 * truncates to `SESSION_TAG_MAX_LENGTH` (32), deduplicates, and caps at `SESSION_TAGS_MAX_COUNT` (16).
 */
export function normalizeSessionTag(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .replace(/\s+/g, "-")
    .toLowerCase()
    .slice(0, SESSION_TAG_MAX_LENGTH)
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizeSessionTags(tags: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const normalized = normalizeSessionTag(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= SESSION_TAGS_MAX_COUNT) break;
  }
  return out;
}

export const TurnBookmarkSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  note: z.string().max(TURN_BOOKMARK_NOTE_MAX_LENGTH).default(""),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type TurnBookmark = z.infer<typeof TurnBookmarkSchema>;

export const UpsertTurnBookmarkRequestSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  note: z.string().max(TURN_BOOKMARK_NOTE_MAX_LENGTH).optional(),
});
export type UpsertTurnBookmarkRequest = z.infer<typeof UpsertTurnBookmarkRequestSchema>;

export const BulkSessionsActionSchema = z.enum([
  "archive",
  "unarchive",
  "delete",
  "add_tag",
  "remove_tag",
]);
export type BulkSessionsAction = z.infer<typeof BulkSessionsActionSchema>;

export const BulkSessionsRequestSchema = z
  .object({
    sessionIds: z.array(z.string().trim().min(1)).min(1).max(BULK_SESSIONS_MAX_IDS),
    action: BulkSessionsActionSchema,
    tag: z.string().trim().min(1).max(SESSION_TAG_MAX_LENGTH).optional(),
    cancelPendingWakeups: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if ((val.action === "add_tag" || val.action === "remove_tag") && !normalizeSessionTag(val.tag ?? "")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tag"],
        message: `A non-empty tag is required for bulk action "${val.action}"`,
      });
    }
  });
export type BulkSessionsRequest = z.infer<typeof BulkSessionsRequestSchema>;

export const BulkSessionSkipReasonSchema = z.enum([
  "ACTIVE_RUN",
  "PENDING_APPROVAL",
  "NOT_FOUND",
]);
export type BulkSessionSkipReason = z.infer<typeof BulkSessionSkipReasonSchema>;

export const BulkSessionsResultSchema = z.object({
  action: BulkSessionsActionSchema,
  succeededIds: z.array(z.string().min(1)),
  skipped: z.array(
    z.object({
      sessionId: z.string().min(1),
      reason: BulkSessionSkipReasonSchema,
    }),
  ),
});
export type BulkSessionsResult = z.infer<typeof BulkSessionsResultSchema>;

export const GlobalSearchEntityTypeSchema = z.enum([
  "sessions",
  "messages",
  "workstreams",
  "docs",
  "knowledge",
  "memory",
  "bookmarks",
]);
export type GlobalSearchEntityType = z.infer<typeof GlobalSearchEntityTypeSchema>;

export const GlobalSearchHitTypeSchema = z.enum([
  "session",
  "message",
  "workstream",
  "doc",
  "knowledge",
  "memory",
  "bookmark",
]);
export type GlobalSearchHitType = z.infer<typeof GlobalSearchHitTypeSchema>;

export const GlobalSearchHitSchema = z.object({
  type: GlobalSearchHitTypeSchema,
  id: z.string().min(1),
  title: z.string(),
  snippet: z.string(),
  score: z.number(),
  updatedAt: z.number().int().nonnegative(),
  sessionId: z.string().optional(),
  workstreamId: z.string().optional(),
  slug: z.string().optional(),
  botId: z.string().optional(),
  turnIndex: z.number().int().nonnegative().optional(),
  role: z.string().optional(),
  tags: z.array(z.string()).optional(),
  knowledgeKind: z.enum(["skill", "invariant", "soul"]).optional(),
  path: z.string().optional(),
  source: z.string().optional(),
  category: z.string().optional(),
  memoryKey: z.string().optional(),
  scope: z.string().optional(),
  note: z.string().optional(),
});
export type GlobalSearchHitDto = z.infer<typeof GlobalSearchHitSchema>;
