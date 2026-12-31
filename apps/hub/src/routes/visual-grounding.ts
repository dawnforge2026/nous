import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  VISUAL_GROUNDING_ERROR_HTTP_STATUS,
  VisualGroundingRequestSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  executeHubVisualGrounding,
  getSanitizedHubVisualGroundingConfig,
} from "../mcp/visual-grounding.js";

export function registerVisualGroundingRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/cua/ground-visual/config", async (c) => {
    return c.json({
      ok: true,
      config: await getSanitizedHubVisualGroundingConfig(ctx),
    });
  });

  app.post("/api/v1/cua/ground-visual", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(
        {
          ok: false,
          errorCode: "INVALID_REQUEST",
          error: "Request body must be valid JSON",
          untrustedVisualHint: true,
        },
        400,
      );
    }

    const parsed = VisualGroundingRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          errorCode: "INVALID_REQUEST",
          error: parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
            .join("; "),
          untrustedVisualHint: true,
        },
        400,
      );
    }

    const result = await executeHubVisualGrounding(ctx, parsed.data);
    if (result.ok) {
      return c.json(result, 200);
    }

    const status = (VISUAL_GROUNDING_ERROR_HTTP_STATUS[result.errorCode] ??
      400) as ContentfulStatusCode;
    return c.json(result, status);
  });
}
