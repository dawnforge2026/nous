import {
  VisualGroundingRequestSchema,
  type VisualGroundingCropHint,
  type VisualGroundingLogicalSize,
  type VisualGroundingSizePx,
} from "@nous/protocol";
import { parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

function parseWxH(raw: string, flagName: string, integerOnly: boolean): { width: number; height: number } {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[xX×,]\s*(\d+(?:\.\d+)?)\s*$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid ${flagName} "${raw}": expected WxH (e.g. 1206x2622 or 402x874)`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    (integerOnly && (!Number.isInteger(width) || !Number.isInteger(height)))
  ) {
    throw new Error(
      `Invalid ${flagName} "${raw}": width and height must be positive ${integerOnly ? "integers" : "numbers"}`,
    );
  }
  return { width, height };
}

function parseCropHint(raw: string): VisualGroundingCropHint {
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Invalid --crop-hint "${raw}": expected 4 comma-separated normalized numbers x,y,width,height (e.g. 0.1,0.2,0.5,0.4)`,
    );
  }
  return {
    x: parts[0]!,
    y: parts[1]!,
    width: parts[2]!,
    height: parts[3]!,
  };
}

export function registerCuaCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const cuaCmd = program
    .command("cua")
    .description(
      "Cross-surface CUA helpers (optional System 1 visual grounding fallback for <canvas>, WebGL, and low-A11y screens)",
    );

  cuaCmd
    .command("ground-visual")
    .description(
      "Locate a visual target in a Hub ArtifactStore screenshot using zero-cost local OCR first, then optional 2-stage crop-zoom VLM",
    )
    .requiredOption("--artifact <artifactId>", "Hub ArtifactStore ID of the screenshot (never a local file path)")
    .requiredOption("--query <text>", "Description of the target UI element (e.g. 'Red Submit button')")
    .option("--image-size <WxH>", "Optional explicit screenshot pixel dimensions (e.g. 1206x2622)")
    .option("--logical-size <WxH>", "Optional logical screen/window dimensions (e.g. 402x874)")
    .option(
      "--a11y-node-count <n>",
      "Optional interactive A11y node count hint (>=4 is gated unless --force)",
    )
    .option("--force", "Bypass the <4 interactive A11y node gate", false)
    .option(
      "--crop-hint <x,y,w,h>",
      "Optional normalized [0,1] ROI hint x,y,width,height to narrow search region",
    )
    .option("--no-two-stage-zoom", "Disable Stage 2 crop-zoom refinement")
    .option("--no-local-ocr", "Skip Stage 0 local OCR fast-path and query VLM directly")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const imageSizePx: VisualGroundingSizePx | undefined =
        opts.imageSize !== undefined
          ? parseWxH(String(opts.imageSize), "--image-size", true)
          : undefined;
      const logicalScreenSize: VisualGroundingLogicalSize | undefined =
        opts.logicalSize !== undefined
          ? parseWxH(String(opts.logicalSize), "--logical-size", false)
          : undefined;
      const a11yNodeCount =
        opts.a11yNodeCount !== undefined
          ? parseBoundedIntOption(String(opts.a11yNodeCount), "--a11y-node-count", 0, 100_000)
          : undefined;
      const cropHint =
        opts.cropHint !== undefined ? parseCropHint(String(opts.cropHint)) : undefined;

      const rawPayload: Record<string, unknown> = {
        artifactId: String(opts.artifact).trim(),
        query: String(opts.query).trim(),
        ...(imageSizePx ? { imageSizePx } : {}),
        ...(logicalScreenSize ? { logicalScreenSize } : {}),
        ...(a11yNodeCount !== undefined ? { a11yNodeCount } : {}),
        force: Boolean(opts.force),
        ...(cropHint ? { cropHint } : {}),
        twoStageZoom: opts.twoStageZoom !== false,
        ...(opts.localOcr === false ? { preferLocalOcr: false } : {}),
      };

      const parsed = VisualGroundingRequestSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid cua ground-visual options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }

      const data = await hubApi("/api/v1/cua/ground-visual", {
        method: "POST",
        body: JSON.stringify(parsed.data),
      });
      printOut(data, g.json);
    });

  cuaCmd
    .command("ground-visual-config")
    .description("Inspect sanitized Hub System 1 visual grounding configuration (zero secrets)")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const data = await hubApi("/api/v1/cua/ground-visual/config");
      printOut(data, g.json);
    });
}
