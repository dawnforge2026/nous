import { z } from "zod";
import {
  EffortLevelSchema,
  SessionRecordSchema,
  SessionStatusSchema,
} from "./common.js";
import { SessionPermissionModeSchema } from "./policy.js";

export const SidechatSummarySchema = z.object({
  id: z.string().min(1),
  parentSessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  title: z.string().nullable(),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevelSchema,
  /** Derived backward-compatible flag (`effectivePermissionMode !== "read_only"`). */
  canRun: z.boolean(),
  /** Explicit SideChat permission override (`null` = dynamically inherit parent session's effectivePermissionMode). */
  permissionMode: SessionPermissionModeSchema.nullable().default(null),
  /** Live monotonically clamped effective permission mode (`rank(effective) <= rank(parent)`). */
  effectivePermissionMode: SessionPermissionModeSchema.default("full_access"),
  /** True when the SideChat operates on the same workspace/worktree as its parent session. */
  sharesParentWorkspace: z.boolean().default(false),
  closed: z.boolean(),
  status: SessionStatusSchema,
  turnCount: z.number().int().nonnegative(),
  firstUserPreview: z.string().nullable().optional(),
  lastMessagePreview: z.string().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export type SidechatSummary = z.infer<typeof SidechatSummarySchema>;

export const SidechatCreateInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  firstQuestion: z.string().trim().min(1).max(4000).optional(),
  provider: z.string().trim().min(1).max(120).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  effort: EffortLevelSchema.optional(),
  /** Explicit permission override (`null` / omitted = dynamically inherit parent session's effective mode). */
  permissionMode: SessionPermissionModeSchema.nullable().optional(),
  /** @deprecated Legacy boolean mapped to `false -> "read_only"`, `true -> null (inherit)`. */
  canRun: z.boolean().optional(),
});
export type SidechatCreateInput = z.infer<typeof SidechatCreateInputSchema>;

export const SidechatUpdateInputSchema = z.object({
  title: z.string().max(200).nullable().optional(),
  /** Explicit permission override (`null` = reset to dynamically inherit parent session's effective mode). */
  permissionMode: SessionPermissionModeSchema.nullable().optional(),
  /** @deprecated Legacy boolean mapped to `false -> "read_only"`, `true -> null (inherit)`. */
  canRun: z.boolean().optional(),
  closed: z.boolean().optional(),
});
export type SidechatUpdateInput = z.infer<typeof SidechatUpdateInputSchema>;

export const SidechatListResponseSchema = z.object({
  sidechats: z.array(SidechatSummarySchema),
});
export type SidechatListResponse = z.infer<typeof SidechatListResponseSchema>;

export const SidechatDetailResponseSchema = z.object({
  sidechat: SidechatSummarySchema,
  session: SessionRecordSchema,
});
export type SidechatDetailResponse = z.infer<typeof SidechatDetailResponseSchema>;

/**
 * Derives a clean, single-line sidechat title from the first question:
 * takes the first non-empty line, strips leading markdown heading/quote/bullet prefixes,
 * collapses whitespace, and clips to `maxChars` (default 60).
 */
export function deriveSidechatTitle(question: string, maxChars = 60): string {
  const lines = question.split(/\r?\n/);
  let picked = "";
  for (const rawLine of lines) {
    const cleaned = rawLine
      .trim()
      .replace(/^(?:>+\s*)+/, "")
      .replace(/^#{1,6}\s+/, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/^`+|`+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      picked = cleaned;
      break;
    }
  }
  if (!picked) return "新旁聊";
  const limit = Math.max(8, Math.trunc(maxChars));
  if (picked.length <= limit) return picked;
  return `${picked.slice(0, limit - 1).trimEnd()}…`;
}
