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
