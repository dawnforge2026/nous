import { z } from "zod";

export const VISUAL_GROUNDING_DEFAULT_TIMEOUT_MS = 15_000;
export const VISUAL_GROUNDING_DEFAULT_MAX_MICRO_USD = 5_000;
export const VISUAL_GROUNDING_DEFAULT_MIN_CONFIDENCE = 0.35;
export const VISUAL_GROUNDING_DEFAULT_AUTO_TRIGGER_MAX_A11Y_NODES = 3;
export const VISUAL_GROUNDING_MAX_IMAGE_BYTES = 512 * 1024;
export const VISUAL_GROUNDING_ENV_VAR_REGEX = /^[A-Z_][A-Z0-9_]{0,127}$/;
export const VISUAL_GROUNDING_ARTIFACT_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export const VisualGroundingProviderSchema = z.enum(["openai_compat"]);
export type VisualGroundingProvider = z.infer<typeof VisualGroundingProviderSchema>;

export const VisualGroundingBackendSchema = z.enum([
  "local_ocr",
  "vlm_single_stage",
  "vlm_two_stage_crop_zoom",
]);
export type VisualGroundingBackend = z.infer<typeof VisualGroundingBackendSchema>;

export const VisualGroundingErrorCodeSchema = z.enum([
  "VISUAL_GROUNDING_DISABLED",
  "VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT",
  "VISUAL_GROUNDING_NOT_FOUND",
  "VISUAL_GROUNDING_LOW_CONFIDENCE",
  "VISUAL_GROUNDING_BUDGET_EXCEEDED",
  "VISUAL_GROUNDING_TIMEOUT",
  "VISUAL_GROUNDING_INVALID_IMAGE",
  "VISUAL_GROUNDING_UNSAFE_URL",
  "VISUAL_GROUNDING_UPSTREAM_ERROR",
  "VISUAL_GROUNDING_MALFORMED_RESPONSE",
  "VISUAL_GROUNDING_ARTIFACT_NOT_FOUND",
]);
export type VisualGroundingErrorCode = z.infer<typeof VisualGroundingErrorCodeSchema>;

export const VISUAL_GROUNDING_ERROR_HTTP_STATUS: Readonly<
  Record<VisualGroundingErrorCode, number>
> = {
  VISUAL_GROUNDING_DISABLED: 403,
  VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT: 409,
  VISUAL_GROUNDING_NOT_FOUND: 404,
  VISUAL_GROUNDING_LOW_CONFIDENCE: 422,
  VISUAL_GROUNDING_BUDGET_EXCEEDED: 402,
  VISUAL_GROUNDING_TIMEOUT: 504,
  VISUAL_GROUNDING_INVALID_IMAGE: 400,
  VISUAL_GROUNDING_UNSAFE_URL: 400,
  VISUAL_GROUNDING_UPSTREAM_ERROR: 502,
  VISUAL_GROUNDING_MALFORMED_RESPONSE: 502,
  VISUAL_GROUNDING_ARTIFACT_NOT_FOUND: 404,
};

function stripBrackets(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

/**
 * Returns `true` when `hostname` resolves syntactically to a local loopback host
 * (`localhost`, `127.x.x.x`, `::1`, or IPv4-mapped `::ffff:127.x.x.x`).
 */
export function isLoopbackVisualGroundingHost(hostname: string): boolean {
  const host = stripBrackets(hostname);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    const octets = host.split(".").map(Number);
    return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  }
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (/^127(?:\.\d{1,3}){3}$/.test(mapped)) return true;
    // URL parser normalizes `::ffff:127.0.0.1` to `::ffff:7f00:1`
    if (/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(mapped)) return true;
  }
  return false;
}

/**
 * Returns `true` when `hostname` targets cloud metadata endpoints, link-local ranges,
 * or unspecified bind addresses (`0.0.0.0`, `::`).
 */
export function isBlockedMetadataVisualGroundingHost(hostname: string): boolean {
  const host = stripBrackets(hostname);
  if (!host) return true;
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "100.100.100.200" ||
    host === "fd00:ec2::254" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "metadata" ||
    host.endsWith(".metadata.google.internal")
  ) {
    return true;
  }
  // Link-local IPv4 (169.254.0.0/16) and IPv6 (fe80::/10)
  if (/^169\.254(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (
      mapped === "169.254.169.254" ||
      mapped === "169.254.170.2" ||
      mapped === "100.100.100.200" ||
      mapped === "0.0.0.0" ||
      /^169\.254(?:\.\d{1,3}){2}$/.test(mapped) ||
      /^a9fe:[0-9a-f]{1,4}$/.test(mapped) ||
      /^6464:64c8$/.test(mapped) ||
      mapped === "0:0"
    ) {
      return true;
    }
  }
  return false;
}

export type VisualGroundingBaseUrlValidation =
  | { ok: true; normalizedUrl: string; isLoopback: boolean }
  | { ok: false; reason: string };

/**
 * Validates a Visual Grounding VLM `baseUrl` with SSRF guardrails:
 * - Strictly `http:` or `https:` protocol
 * - Rejects embedded URL credentials (`user:pass@host`)
 * - Blocks cloud metadata endpoints, link-local ranges, and unspecified addresses
 * - Allows loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) only when `allowLoopback !== false`
 */
export function validateVisualGroundingBaseUrl(
  rawUrl: string,
  opts?: { allowLoopback?: boolean },
): VisualGroundingBaseUrlValidation {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "baseUrl must not be empty" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "baseUrl must be a valid http(s) URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Unsupported protocol "${parsed.protocol}"; expected http: or https:`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "baseUrl must not embed credentials" };
  }
  const hostname = parsed.hostname;
  if (!hostname) {
    return { ok: false, reason: "baseUrl must include a hostname" };
  }
  if (isBlockedMetadataVisualGroundingHost(hostname)) {
    return {
      ok: false,
      reason: `Blocked SSRF/metadata hostname "${hostname}"`,
    };
  }
  const isLoopback = isLoopbackVisualGroundingHost(hostname);
  if (isLoopback && opts?.allowLoopback === false) {
    return {
      ok: false,
      reason: `Loopback host "${hostname}" is disallowed when allowLoopback=false`,
    };
  }
  // Strip trailing slashes for consistent `${baseUrl}/chat/completions` assembly
  const normalizedUrl = parsed.toString().replace(/\/+$/, "");
  return { ok: true, normalizedUrl, isLoopback };
}

export const VisualGroundingSizePxSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type VisualGroundingSizePx = z.infer<typeof VisualGroundingSizePxSchema>;

export const VisualGroundingLogicalSizeSchema = z.object({
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});
export type VisualGroundingLogicalSize = z.infer<typeof VisualGroundingLogicalSizeSchema>;

export const VisualGroundingPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});
export type VisualGroundingPoint = z.infer<typeof VisualGroundingPointSchema>;

export const VisualGroundingNormPointSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});
export type VisualGroundingNormPoint = z.infer<typeof VisualGroundingNormPointSchema>;

export const VisualGroundingNormBoxSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().min(0).max(1),
    height: z.number().finite().min(0).max(1),
  })
  .superRefine((box, ctx) => {
    if (box.x + box.width > 1.0001) {
      ctx.addIssue({
        code: "custom",
        path: ["width"],
        message: "x + width must be <= 1",
      });
    }
    if (box.y + box.height > 1.0001) {
      ctx.addIssue({
        code: "custom",
        path: ["height"],
        message: "y + height must be <= 1",
      });
    }
  });
export type VisualGroundingNormBox = z.infer<typeof VisualGroundingNormBoxSchema>;

export const VisualGroundingCropHintSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().gt(0).max(1),
    height: z.number().finite().gt(0).max(1),
  })
  .superRefine((box, ctx) => {
    if (box.x + box.width > 1.0001) {
      ctx.addIssue({
        code: "custom",
        path: ["width"],
        message: "cropHint x + width must be <= 1",
      });
    }
    if (box.y + box.height > 1.0001) {
      ctx.addIssue({
        code: "custom",
        path: ["height"],
        message: "cropHint y + height must be <= 1",
      });
    }
  });
export type VisualGroundingCropHint = z.infer<typeof VisualGroundingCropHintSchema>;

export const VisualGroundingConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: VisualGroundingProviderSchema.default("openai_compat"),
    baseUrl: z.string().trim().min(1).max(2048).optional(),
    allowLoopback: z.boolean().default(true),
    model: z.string().trim().min(1).max(160).optional(),
    apiKeyEnvVar: z
      .string()
      .trim()
      .regex(
        VISUAL_GROUNDING_ENV_VAR_REGEX,
        "apiKeyEnvVar must be an uppercase environment variable name (never a raw secret)",
      )
      .optional(),
    preferLocalOcr: z.boolean().default(true),
    enableTwoStageCropZoom: z.boolean().default(true),
    timeoutMs: z
      .number()
      .int()
      .min(500)
      .max(120_000)
      .default(VISUAL_GROUNDING_DEFAULT_TIMEOUT_MS),
    maxMicroUsdPerCall: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(VISUAL_GROUNDING_DEFAULT_MAX_MICRO_USD),
    minConfidence: z
      .number()
      .finite()
      .min(0)
      .max(1)
      .default(VISUAL_GROUNDING_DEFAULT_MIN_CONFIDENCE),
    autoTriggerMaxA11yNodes: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(VISUAL_GROUNDING_DEFAULT_AUTO_TRIGGER_MAX_A11Y_NODES),
    inputMicroUsdPer1kTokens: z.number().finite().min(0).max(100_000).default(200),
    outputMicroUsdPer1kTokens: z.number().finite().min(0).max(100_000).default(600),
    fallbackStageMicroUsd: z.number().int().min(0).max(100_000).default(1_000),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.baseUrl !== undefined) {
      const check = validateVisualGroundingBaseUrl(cfg.baseUrl, {
        allowLoopback: cfg.allowLoopback,
      });
      if (!check.ok) {
        ctx.addIssue({
          code: "custom",
          path: ["baseUrl"],
          message: check.reason,
        });
      }
    }
  });
export type VisualGroundingConfig = z.infer<typeof VisualGroundingConfigSchema>;
export type VisualGroundingConfigInput = z.input<typeof VisualGroundingConfigSchema>;

export const VisualGroundingRequestSchema = z.object({
  artifactId: z
    .string()
    .trim()
    .regex(
      VISUAL_GROUNDING_ARTIFACT_ID_REGEX,
      "artifactId must be a valid Hub ArtifactStore ID (never a filesystem path)",
    ),
  query: z.string().trim().min(1).max(500),
  imageSizePx: VisualGroundingSizePxSchema.optional(),
  logicalScreenSize: VisualGroundingLogicalSizeSchema.optional(),
  a11yNodeCount: z.number().int().nonnegative().optional(),
  force: z.boolean().default(false),
  cropHint: VisualGroundingCropHintSchema.optional(),
  twoStageZoom: z.boolean().default(true),
  preferLocalOcr: z.boolean().optional(),
});
export type VisualGroundingRequest = z.infer<typeof VisualGroundingRequestSchema>;
export type VisualGroundingRequestInput = z.input<typeof VisualGroundingRequestSchema>;

export const VisualGroundingResultSchema = z.object({
  ok: z.literal(true),
  backend: VisualGroundingBackendSchema,
  pointLogical: VisualGroundingPointSchema,
  pointNorm: VisualGroundingNormPointSchema,
  boundingBoxNorm: VisualGroundingNormBoxSchema.optional(),
  confidence: z.number().finite().min(0).max(1),
  matchedText: z.string().max(500).optional(),
  durationMs: z.number().int().nonnegative(),
  estimatedMicroUsd: z.number().int().nonnegative(),
  untrustedVisualHint: z.literal(true),
  imageSizePx: VisualGroundingSizePxSchema.optional(),
  logicalScreenSize: VisualGroundingLogicalSizeSchema.optional(),
  stage1PointNorm: VisualGroundingNormPointSchema.optional(),
  stage2CropBoxNorm: VisualGroundingNormBoxSchema.optional(),
  artifactId: z.string().min(1).optional(),
});
export type VisualGroundingResult = z.infer<typeof VisualGroundingResultSchema>;

export const VisualGroundingErrorResultSchema = z.object({
  ok: z.literal(false),
  errorCode: VisualGroundingErrorCodeSchema,
  error: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  estimatedMicroUsd: z.number().int().nonnegative().default(0),
  untrustedVisualHint: z.literal(true),
});
export type VisualGroundingErrorResult = z.infer<typeof VisualGroundingErrorResultSchema>;

export const VisualGroundingResponseSchema = z.discriminatedUnion("ok", [
  VisualGroundingResultSchema,
  VisualGroundingErrorResultSchema,
]);
export type VisualGroundingResponse = z.infer<typeof VisualGroundingResponseSchema>;

export const VisualGroundingLocalOcrCapabilitiesSchema = z.object({
  darwinVision: z.boolean(),
  tesseract: z.boolean(),
  tesseractLangs: z.array(z.string().min(1).max(64)).default([]),
});
export type VisualGroundingLocalOcrCapabilities = z.infer<
  typeof VisualGroundingLocalOcrCapabilitiesSchema
>;

export const DEFAULT_VISUAL_GROUNDING_LOCAL_OCR_CAPABILITIES: VisualGroundingLocalOcrCapabilities = {
  darwinVision: false,
  tesseract: false,
  tesseractLangs: [],
};

export interface SanitizedVisualGroundingConfig {
  enabled: boolean;
  provider: VisualGroundingProvider;
  hasBaseUrl: boolean;
  model: string | null;
  apiKeyEnvVar: string | null;
  hasApiKey: boolean;
  allowLoopback: boolean;
  preferLocalOcr: boolean;
  enableTwoStageCropZoom: boolean;
  timeoutMs: number;
  maxMicroUsdPerCall: number;
  minConfidence: number;
  autoTriggerMaxA11yNodes: number;
  localOcrCapabilities: VisualGroundingLocalOcrCapabilities;
}

export function sanitizeVisualGroundingConfig(
  config: VisualGroundingConfig,
  hasApiKey = false,
  localOcrCapabilities: VisualGroundingLocalOcrCapabilities = DEFAULT_VISUAL_GROUNDING_LOCAL_OCR_CAPABILITIES,
): SanitizedVisualGroundingConfig {
  const safeCaps = VisualGroundingLocalOcrCapabilitiesSchema.parse(localOcrCapabilities);
  return {
    enabled: config.enabled,
    provider: config.provider,
    hasBaseUrl: Boolean(config.baseUrl),
    model: config.model ?? null,
    apiKeyEnvVar: config.apiKeyEnvVar ?? null,
    hasApiKey,
    allowLoopback: config.allowLoopback,
    preferLocalOcr: config.preferLocalOcr,
    enableTwoStageCropZoom: config.enableTwoStageCropZoom,
    timeoutMs: config.timeoutMs,
    maxMicroUsdPerCall: config.maxMicroUsdPerCall,
    minConfidence: config.minConfidence,
    autoTriggerMaxA11yNodes: config.autoTriggerMaxA11yNodes,
    localOcrCapabilities: {
      darwinVision: safeCaps.darwinVision,
      tesseract: safeCaps.tesseract,
      tesseractLangs: [...safeCaps.tesseractLangs],
    },
  };
}
