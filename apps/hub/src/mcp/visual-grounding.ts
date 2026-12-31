import {
  groundVisualTarget,
  probeLocalOcrCapabilities,
  type VisualGroundingEngineDeps,
} from "@nous/node-runtimes";
import {
  sanitizeVisualGroundingConfig,
  VisualGroundingConfigSchema,
  VisualGroundingRequestSchema,
  type SanitizedVisualGroundingConfig,
  type VisualGroundingConfig,
  type VisualGroundingConfigInput,
  type VisualGroundingRequest,
  type VisualGroundingResponse,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return undefined;
}

function parseEnvInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw.trim());
  return Number.isInteger(n) ? n : undefined;
}

function parseEnvFloat(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Resolves Hub's System 1 Visual Grounding configuration from explicit `HubServerOptions`
 * with optional `NOUS_VISUAL_GROUNDING_*` environment fallbacks. Defaults strictly to
 * `enabled: false` (zero latency / zero cost until explicitly opted in).
 */
export function resolveHubVisualGroundingConfig(
  explicit?: Partial<VisualGroundingConfigInput>,
  env: NodeJS.ProcessEnv = process.env,
): VisualGroundingConfig {
  const merged: VisualGroundingConfigInput = {
    enabled: explicit?.enabled ?? parseEnvBool(env.NOUS_VISUAL_GROUNDING_ENABLED) ?? false,
    provider: explicit?.provider ?? "openai_compat",
    ...(explicit?.baseUrl !== undefined
      ? { baseUrl: explicit.baseUrl }
      : env.NOUS_VISUAL_GROUNDING_BASE_URL?.trim()
        ? { baseUrl: env.NOUS_VISUAL_GROUNDING_BASE_URL.trim() }
        : {}),
    allowLoopback:
      explicit?.allowLoopback ?? parseEnvBool(env.NOUS_VISUAL_GROUNDING_ALLOW_LOOPBACK) ?? true,
    ...(explicit?.model !== undefined
      ? { model: explicit.model }
      : env.NOUS_VISUAL_GROUNDING_MODEL?.trim()
        ? { model: env.NOUS_VISUAL_GROUNDING_MODEL.trim() }
        : {}),
    ...(explicit?.apiKeyEnvVar !== undefined
      ? { apiKeyEnvVar: explicit.apiKeyEnvVar }
      : env.NOUS_VISUAL_GROUNDING_API_KEY_ENV?.trim()
        ? { apiKeyEnvVar: env.NOUS_VISUAL_GROUNDING_API_KEY_ENV.trim() }
        : {}),
    preferLocalOcr:
      explicit?.preferLocalOcr ?? parseEnvBool(env.NOUS_VISUAL_GROUNDING_PREFER_LOCAL_OCR) ?? true,
    enableTwoStageCropZoom:
      explicit?.enableTwoStageCropZoom ??
      parseEnvBool(env.NOUS_VISUAL_GROUNDING_TWO_STAGE_ZOOM) ??
      true,
    ...(explicit?.timeoutMs !== undefined
      ? { timeoutMs: explicit.timeoutMs }
      : parseEnvInt(env.NOUS_VISUAL_GROUNDING_TIMEOUT_MS) !== undefined
        ? { timeoutMs: parseEnvInt(env.NOUS_VISUAL_GROUNDING_TIMEOUT_MS) }
        : {}),
    ...(explicit?.maxMicroUsdPerCall !== undefined
      ? { maxMicroUsdPerCall: explicit.maxMicroUsdPerCall }
      : parseEnvInt(env.NOUS_VISUAL_GROUNDING_MAX_MICRO_USD) !== undefined
        ? { maxMicroUsdPerCall: parseEnvInt(env.NOUS_VISUAL_GROUNDING_MAX_MICRO_USD) }
        : {}),
    ...(explicit?.minConfidence !== undefined
      ? { minConfidence: explicit.minConfidence }
      : parseEnvFloat(env.NOUS_VISUAL_GROUNDING_MIN_CONFIDENCE) !== undefined
        ? { minConfidence: parseEnvFloat(env.NOUS_VISUAL_GROUNDING_MIN_CONFIDENCE) }
        : {}),
    ...(explicit?.autoTriggerMaxA11yNodes !== undefined
      ? { autoTriggerMaxA11yNodes: explicit.autoTriggerMaxA11yNodes }
      : parseEnvInt(env.NOUS_VISUAL_GROUNDING_AUTO_TRIGGER_MAX_A11Y_NODES) !== undefined
        ? {
            autoTriggerMaxA11yNodes: parseEnvInt(
              env.NOUS_VISUAL_GROUNDING_AUTO_TRIGGER_MAX_A11Y_NODES,
            ),
          }
        : {}),
    ...(explicit?.inputMicroUsdPer1kTokens !== undefined
      ? { inputMicroUsdPer1kTokens: explicit.inputMicroUsdPer1kTokens }
      : {}),
    ...(explicit?.outputMicroUsdPer1kTokens !== undefined
      ? { outputMicroUsdPer1kTokens: explicit.outputMicroUsdPer1kTokens }
      : {}),
    ...(explicit?.fallbackStageMicroUsd !== undefined
      ? { fallbackStageMicroUsd: explicit.fallbackStageMicroUsd }
      : {}),
  };

  if (explicit) {
    return VisualGroundingConfigSchema.parse(merged);
  }
  const parsed = VisualGroundingConfigSchema.safeParse(merged);
  if (parsed.success) {
    return parsed.data;
  }
  return VisualGroundingConfigSchema.parse({ enabled: false });
}

export async function getSanitizedHubVisualGroundingConfig(
  ctx: HubContext,
): Promise<SanitizedVisualGroundingConfig> {
  const cfg = ctx.visualGroundingConfig;
  const envVar = cfg.apiKeyEnvVar;
  const hasApiKey = Boolean(
    envVar &&
      (ctx.visualGroundingDeps.credentials?.[envVar]?.trim() || process.env[envVar]?.trim()),
  );
  const localOcrCapabilities = await probeLocalOcrCapabilities({
    platform: ctx.visualGroundingDeps.platform,
  });
  return sanitizeVisualGroundingConfig(cfg, hasApiKey, localOcrCapabilities);
}

/**
 * Executes visual grounding on Hub by reading screenshot bytes directly from Hub `ArtifactStore`
 * (zero arbitrary filesystem path reads, zero secret leakage into events/logs).
 */
export async function executeHubVisualGrounding(
  ctx: HubContext,
  req: VisualGroundingRequest,
): Promise<VisualGroundingResponse> {
  const startedAt = Date.now();
  const cfg = ctx.visualGroundingConfig;

  if (!cfg.enabled) {
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_DISABLED",
      error: "VISUAL_GROUNDING_DISABLED: Optional System 1 visual grounding is disabled on this Hub.",
      durationMs: Math.max(0, Date.now() - startedAt),
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    };
  }

  if (
    typeof req.a11yNodeCount === "number" &&
    req.a11yNodeCount > cfg.autoTriggerMaxA11yNodes &&
    !req.force
  ) {
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT",
      error: `VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT: Accessibility tree has ${req.a11yNodeCount} interactive nodes (> ${cfg.autoTriggerMaxA11yNodes}); use A11y refs or pass force=true.`,
      durationMs: Math.max(0, Date.now() - startedAt),
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    };
  }

  const stored = ctx.artifacts.readBytes(req.artifactId);
  if (!stored) {
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_ARTIFACT_NOT_FOUND",
      error: `VISUAL_GROUNDING_ARTIFACT_NOT_FOUND: Artifact "${req.artifactId}" was not found or has expired.`,
      durationMs: Math.max(0, Date.now() - startedAt),
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    };
  }

  if (stored.meta.mimeType && !stored.meta.mimeType.toLowerCase().startsWith("image/")) {
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_INVALID_IMAGE",
      error: `VISUAL_GROUNDING_INVALID_IMAGE: Artifact "${req.artifactId}" has non-image MIME type "${stored.meta.mimeType}".`,
      durationMs: Math.max(0, Date.now() - startedAt),
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    };
  }

  const deps: VisualGroundingEngineDeps = ctx.visualGroundingDeps;
  return await groundVisualTarget(
    {
      imageBytes: stored.data,
      mimeType: stored.meta.mimeType,
      request: req,
    },
    cfg,
    deps,
  );
}

/**
 * Registers the `[L0]` read-only `nous_cua_ground_visual` Hub MCP tool.
 * Reads screenshots directly from Hub `ArtifactStore` by `artifactId` (never local FS paths),
 * keeps credentials strictly Hub-side, and always marks results `untrustedVisualHint: true`
 * so visual grounding NEVER grants L2 approval.
 */
export function registerVisualGroundingMcpTools(ctx: HubContext): void {
  ctx.tools.registerTool(
    {
      name: "nous_cua_ground_visual",
      description:
        "[L0] Optional System 1 visual grounding fallback for unstructured UI surfaces (<canvas>, WebGL, games, or screens with <4 interactive A11y nodes). Reads screenshot bytes directly from Hub ArtifactStore by artifactId, tries zero-cost local OCR first, then optionally runs 2-stage crop-zoom via a configured OpenAI-compatible 7B grounding VLM. Returns pointNorm, pointLogical, confidence, and untrustedVisualHint: true (never grants L2 approval).",
      level: "L0",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          artifactId: {
            type: "string",
            description:
              "Hub ArtifactStore ID of a previously captured screenshot (never a local filesystem path).",
          },
          query: {
            type: "string",
            description:
              "Target UI element description to locate (e.g., 'Red Submit button', 'Settings gear icon').",
          },
          imageSizePx: {
            type: "object",
            properties: {
              width: { type: "number" },
              height: { type: "number" },
            },
            required: ["width", "height"],
            description: "Optional image pixel dimensions (auto-detected from PNG/JPEG/WebP header when omitted).",
          },
          logicalScreenSize: {
            type: "object",
            properties: {
              width: { type: "number" },
              height: { type: "number" },
            },
            required: ["width", "height"],
            description:
              "Optional logical screen/window dimensions (e.g. iOS logical points 402x874) used to compute pointLogical.",
          },
          a11yNodeCount: {
            type: "number",
            description:
              "Optional count of interactive accessibility nodes on screen; calls with >=4 nodes are gated unless force=true.",
          },
          force: {
            type: "boolean",
            description: "Bypass the <4 interactive A11y node gate when explicitly needed (default false).",
          },
          cropHint: {
            type: "object",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number" },
              height: { type: "number" },
            },
            required: ["x", "y", "width", "height"],
            description: "Optional normalized [0, 1] ROI hint to constrain search area.",
          },
          twoStageZoom: {
            type: "boolean",
            description:
              "Enable 2-stage crop-zoom refinement around coarse Stage 1 coordinates (default true).",
          },
          preferLocalOcr: {
            type: "boolean",
            description: "Try zero-cost local OCR before querying a VLM (defaults to Hub config).",
          },
        },
        required: ["artifactId", "query"],
      },
    },
    async (args) => {
      const parsed = VisualGroundingRequestSchema.safeParse(args);
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
          .join("; ");
        throw new Error(`INVALID_REQUEST: ${msg}`);
      }
      const res = await executeHubVisualGrounding(ctx, parsed.data);
      if (!res.ok) {
        throw new Error(`${res.errorCode}: ${res.error}`);
      }
      return res;
    },
    (args) => ({
      summary: `Ground visual target "${String(args.query ?? "").slice(0, 80)}" in artifact ${String(args.artifactId ?? "")}`,
    }),
  );
}
