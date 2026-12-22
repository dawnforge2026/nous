import { z } from "zod";

export const PlatformSchema = z.enum(["linux", "darwin", "win32"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const ArchSchema = z.enum(["x64", "arm64"]);
export type Arch = z.infer<typeof ArchSchema>;

export const OsSandboxKindSchema = z.enum(["seatbelt", "bwrap", "windows-alpha", "none"]);
export type OsSandboxKind = z.infer<typeof OsSandboxKindSchema>;

export const CowStrategySchema = z.enum(["apfs", "reflink", "none"]);
export type CowStrategy = z.infer<typeof CowStrategySchema>;

export const NodeCapabilitiesSchema = z.object({
  acpProviders: z.array(z.string()).default([]),
  herdrCore: z.boolean().default(false),
  agentBrowser: z.boolean().default(false),
  osSandbox: OsSandboxKindSchema.default("none"),
  cow: CowStrategySchema.default("none"),
});
export type NodeCapabilities = z.infer<typeof NodeCapabilitiesSchema>;

export const ProviderCapabilitiesSchema = z.object({
  supportsSteer: z.boolean(),
  supportsEffort: z.boolean(),
  supportsNativeResume: z.boolean(),
  supportsToolInterception: z.boolean(),
  supportsNativeRollback: z.boolean(),
  supportsMcpOverAcp: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const EffortLevelSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const SessionStatusSchema = z.enum([
  "idle",
  "running",
  "awaiting_approval",
  "checkpointing",
  "paused",
  "interrupted_unknown",
  "closed",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const OutboxLaneSchema = z.enum(["control", "turn", "checkpoint", "channel"]);
export type OutboxLane = z.infer<typeof OutboxLaneSchema>;

export const JobStateSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "checkpointing",
  "succeeded",
  "failed",
  "cancelled",
  "stalled",
  "interrupted_unknown",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const ArtifactRefSchema = z.object({
  artifactId: z.string().min(1),
  mime: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  filename: z.string().optional(),
  downloadUrl: z.string().url().optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;
