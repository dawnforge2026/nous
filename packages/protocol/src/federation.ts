import { z } from "zod";

export const EXTERNAL_DELEGATION_TITLE_MAX_CHARS = 240;
export const EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS = 2000;

export const ExternalDelegationStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type ExternalDelegationStatus = z.infer<typeof ExternalDelegationStatusSchema>;

export const EXTERNAL_DELEGATION_TERMINAL_STATUSES = [
  "completed",
  "failed",
  "cancelled",
] as const;
export type ExternalDelegationTerminalStatus =
  (typeof EXTERNAL_DELEGATION_TERMINAL_STATUSES)[number];

const EXTERNAL_DELEGATION_TERMINAL_SET = new Set<string>(EXTERNAL_DELEGATION_TERMINAL_STATUSES);

export function isExternalDelegationTerminalStatus(
  status: string | null | undefined,
): status is ExternalDelegationTerminalStatus {
  return typeof status === "string" && EXTERNAL_DELEGATION_TERMINAL_SET.has(status);
}

export const ExternalDelegationWakePolicySchema = z.enum(["immediate", "wait_all"]);
export type ExternalDelegationWakePolicy = z.infer<typeof ExternalDelegationWakePolicySchema>;

/**
 * Strictly validates an `http://` or `https://` URL without embedded userinfo
 * (`user:pass@`), used for UI jump links (`remoteHubUrl`, `prUrl`).
 */
export function isSafeFederationHttpUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export const FederationHttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((v) => isSafeFederationHttpUrl(v), {
    message: "URL must use http:// or https:// scheme and contain no embedded credentials",
  });

export const ExternalDelegationRecordSchema = z.object({
  id: z.string().min(1),
  parentSessionId: z.string().min(1),
  rootSessionId: z.string().min(1),
  workstreamId: z.string().min(1).nullable().optional(),
  batchKey: z.string().min(1).nullable().optional(),
  wakePolicy: ExternalDelegationWakePolicySchema.optional().default("immediate"),
  targetHubLabel: z.string().min(1),
  targetProfile: z.string().min(1).nullable().optional(),
  targetBotName: z.string().min(1),
  remoteSessionId: z.string().min(1),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  title: z.string().min(1),
  branchName: z.string().min(1).nullable().optional(),
  status: ExternalDelegationStatusSchema,
  stepCount: z.number().int().nonnegative(),
  summary: z.string().nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  wakeParentOnComplete: z.boolean(),
  wakeDispatchedAt: z.number().int().positive().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  completedAt: z.number().int().positive().nullable().optional(),
});
export type ExternalDelegationRecord = z.infer<typeof ExternalDelegationRecordSchema>;

export const ExternalDelegationCreateInputSchema = z.object({
  workstreamId: z.string().trim().min(1).nullable().optional(),
  batchKey: z.string().trim().min(1).max(128).nullable().optional(),
  wakePolicy: ExternalDelegationWakePolicySchema.optional().default("immediate"),
  targetHubLabel: z.string().trim().min(1).max(120),
  targetProfile: z.string().trim().min(1).max(120).nullable().optional(),
  targetBotName: z.string().trim().min(1).max(120),
  remoteSessionId: z.string().trim().min(1).max(200),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  title: z.string().trim().min(1).max(EXTERNAL_DELEGATION_TITLE_MAX_CHARS),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  status: ExternalDelegationStatusSchema.optional().default("running"),
  stepCount: z.number().int().nonnegative().optional().default(0),
  summary: z.string().nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  wakeParentOnComplete: z.boolean().optional().default(true),
});
export type ExternalDelegationCreateInput = z.infer<typeof ExternalDelegationCreateInputSchema>;

export const ExternalDelegationUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(EXTERNAL_DELEGATION_TITLE_MAX_CHARS).optional(),
  status: ExternalDelegationStatusSchema.optional(),
  stepCount: z.number().int().nonnegative().optional(),
  summary: z.string().nullable().optional(),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  wakeParentOnComplete: z.boolean().optional(),
});
export type ExternalDelegationUpdateInput = z.infer<typeof ExternalDelegationUpdateInputSchema>;

export const ExternalDelegationCallbackInputSchema = z.object({
  status: ExternalDelegationStatusSchema.optional(),
  stepCount: z.number().int().nonnegative().optional(),
  summary: z.string().nullable().optional(),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
});
export type ExternalDelegationCallbackInput = z.infer<typeof ExternalDelegationCallbackInputSchema>;
