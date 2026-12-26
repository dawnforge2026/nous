import { z } from "zod";

export const DecisionStatusSchema = z.enum(["pending", "answered", "dismissed", "superseded"]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const DecisionOptionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(300).optional(),
  recommended: z.boolean().optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const DecisionOptionInputSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(300).optional(),
  recommended: z.boolean().optional(),
});
export type DecisionOptionInput = z.infer<typeof DecisionOptionInputSchema>;

export const AskDecisionInputSchema = z.object({
  title: z.string().trim().min(1).max(160),
  question: z.string().trim().min(1).max(300),
  contextMd: z.string().max(8_192).optional(),
  options: z.array(DecisionOptionInputSchema).min(2).max(8),
  multiSelect: z.boolean().default(false),
  allowCustomText: z.boolean().default(true),
});
export type AskDecisionInput = z.infer<typeof AskDecisionInputSchema>;

export const DecisionRequestRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  botName: z.string().nullable().optional(),
  sessionTitle: z.string().nullable().optional(),
  title: z.string().min(1),
  contextMd: z.string().nullable().optional(),
  question: z.string().min(1),
  options: z.array(DecisionOptionSchema),
  multiSelect: z.boolean(),
  allowCustomText: z.boolean(),
  status: DecisionStatusSchema,
  selectedOptionIds: z.array(z.string()).nullable().optional(),
  customText: z.string().nullable().optional(),
  answeredBy: z.string().nullable().optional(),
  requestedGeneration: z.number().int().positive(),
  turnIndex: z.number().int().nonnegative().nullable().optional(),
  resumeDispatchedAt: z.number().int().positive().nullable().optional(),
  createdAt: z.number().int().positive(),
  answeredAt: z.number().int().positive().nullable().optional(),
});
export type DecisionRequestRecord = z.infer<typeof DecisionRequestRecordSchema>;

export const DecisionAnswerInputSchema = z.object({
  selectedOptionIds: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
  customText: z.string().max(4_000).optional(),
  answeredBy: z.string().trim().min(1).max(120).optional(),
});
export type DecisionAnswerInput = z.infer<typeof DecisionAnswerInputSchema>;

export const DecisionDismissInputSchema = z.object({
  reason: z.string().max(1_000).optional(),
  dismissedBy: z.string().trim().min(1).max(120).optional(),
});
export type DecisionDismissInput = z.infer<typeof DecisionDismissInputSchema>;
