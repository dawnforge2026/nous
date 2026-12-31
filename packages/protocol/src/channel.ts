import { z } from "zod";

export const ChannelCapabilitiesSchema = z.object({
  streamingEdit: z.boolean(),
  richCards: z.boolean(),
  interactiveButtons: z.boolean(),
  threads: z.boolean(),
  attachments: z.boolean(),
  recall: z.boolean(),
  maxMessageBytes: z.number().int().positive(),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilitiesSchema>;

export const InboundAttachmentSchema = z.object({
  kind: z.enum(["image", "file", "video"]),
  artifactId: z.string().min(1),
  mime: z.string().min(1),
  filename: z.string().optional(),
});
export type InboundAttachment = z.infer<typeof InboundAttachmentSchema>;

export const InboundEnvelopeSchema = z.object({
  channelId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  conversationKey: z.string().min(1),
  threadKey: z.string().optional(),
  sender: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    isOwner: z.boolean(),
  }),
  text: z.string(),
  attachments: z.array(InboundAttachmentSchema).default([]),
  quotedMessage: z
    .object({
      id: z.string().min(1),
      senderName: z.string().optional(),
      text: z.string(),
    })
    .optional(),
  actionCallback: z
    .object({
      actionId: z.string().min(1),
      payload: z.record(z.string(), z.unknown()),
    })
    .optional(),
  /** Opaque adapter-managed routing/reply metadata persisted in `channel_bindings.meta` across Hub restarts. */
  channelMeta: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.number().int().positive(),
});
export type InboundEnvelope = z.infer<typeof InboundEnvelopeSchema>;

export const OutboundActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  style: z.enum(["primary", "danger", "default"]).default("default"),
  payload: z.record(z.string(), z.unknown()).default({}),
  /** Optional external/deep-link URL for link buttons (e.g. Feishu `open_url`, Telegram `kb.url`). */
  url: z.string().url().optional(),
});
export type OutboundAction = z.infer<typeof OutboundActionSchema>;

export const OutboundResponseSchema = z.object({
  conversationKey: z.string().min(1),
  threadKey: z.string().optional(),
  markdown: z.string(),
  artifactIds: z.array(z.string()).optional(),
  actions: z.array(OutboundActionSchema).optional(),
  editMessageId: z.string().optional(),
  isFinal: z.boolean().optional(),
  /** Opaque adapter-managed routing/reply metadata restored from `channel_bindings.meta`. */
  channelMeta: z.record(z.string(), z.unknown()).optional(),
});
export type OutboundResponse = z.infer<typeof OutboundResponseSchema>;

export const ChannelNonOwnerModeSchema = z.enum(["read_only", "read_only_l0", "ignore"]);
export type ChannelNonOwnerMode = z.infer<typeof ChannelNonOwnerModeSchema>;

/**
 * Sanitized channel adapter health/status summary exposed by `/api/v1/channels`.
 * Strictly contains ZERO credential or secret fields (`configuredAuth` is boolean only).
 */
export const ChannelAdapterStatusSummarySchema = z.object({
  id: z.string().min(1),
  platform: z.string().min(1),
  connected: z.boolean(),
  lastInboundAt: z.number().int().nonnegative().nullable(),
  lastOutboundAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  bindingCount: z.number().int().nonnegative(),
  configuredAuth: z.boolean(),
});
export type ChannelAdapterStatusSummary = z.infer<typeof ChannelAdapterStatusSummarySchema>;

export const ChannelBindingMetaScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type ChannelBindingMetaScalar = z.infer<typeof ChannelBindingMetaScalarSchema>;

/**
 * Sanitized external conversation -> Nous session binding summary.
 * `metaSummary` contains only redacted, non-secret scalar fields.
 */
export const ChannelBindingSummarySchema = z.object({
  channelId: z.string().min(1),
  conversationKey: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1).nullable(),
  updatedAt: z.number().int().nonnegative(),
  metaSummary: z.record(z.string(), ChannelBindingMetaScalarSchema),
});
export type ChannelBindingSummary = z.infer<typeof ChannelBindingSummarySchema>;

export const ChannelConfigStateSchema = z.object({
  nonOwnerMode: ChannelNonOwnerModeSchema,
  defaultBotId: z.string().min(1).nullable(),
});
export type ChannelConfigState = z.infer<typeof ChannelConfigStateSchema>;

export const ChannelConfigPatchSchema = z
  .object({
    nonOwnerMode: ChannelNonOwnerModeSchema.optional(),
    defaultBotId: z.string().trim().min(1).nullable().optional(),
  })
  .refine((v) => v.nonOwnerMode !== undefined || v.defaultBotId !== undefined, {
    message: "At least one of nonOwnerMode or defaultBotId must be provided",
  });
export type ChannelConfigPatch = z.infer<typeof ChannelConfigPatchSchema>;

export const ChannelTestPingRequestSchema = z.object({
  targetChatId: z.string().trim().min(1).optional(),
  text: z.string().trim().min(1).max(2000).optional(),
});
export type ChannelTestPingRequest = z.infer<typeof ChannelTestPingRequestSchema>;

export const ChannelTestPingResponseSchema = z.object({
  ok: z.boolean(),
  channelId: z.string().min(1),
  externalMessageId: z.string().min(1).optional(),
  targetChatId: z.string().min(1).optional(),
  message: z.string().optional(),
});
export type ChannelTestPingResponse = z.infer<typeof ChannelTestPingResponseSchema>;

export const ChannelBindingRebindRequestSchema = z.object({
  conversationKey: z.string().trim().min(1),
  sessionId: z.string().trim().min(1),
});
export type ChannelBindingRebindRequest = z.infer<typeof ChannelBindingRebindRequestSchema>;

export const ChannelListResponseSchema = z.object({
  channels: z.array(ChannelAdapterStatusSummarySchema),
  config: ChannelConfigStateSchema,
  totalBindings: z.number().int().nonnegative(),
});
export type ChannelListResponse = z.infer<typeof ChannelListResponseSchema>;

export const ChannelBindingsListResponseSchema = z.object({
  channelId: z.string().min(1),
  bindings: z.array(ChannelBindingSummarySchema),
});
export type ChannelBindingsListResponse = z.infer<typeof ChannelBindingsListResponseSchema>;

export const SessionChannelBindingsResponseSchema = z.object({
  sessionId: z.string().min(1),
  bindings: z.array(ChannelBindingSummarySchema),
});
export type SessionChannelBindingsResponse = z.infer<typeof SessionChannelBindingsResponseSchema>;
