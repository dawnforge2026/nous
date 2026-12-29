import { readFileSync } from "node:fs";
import {
  parseBoundedIntOption,
  parseFiniteNumberOption,
  printOut,
  resolveOnlineNodeId,
  type CliContext,
} from "../cli-helpers.js";

const MOBILE_CUA_ACTION_NAMES_DESC =
  "tap|double_tap|long_press|swipe|type_text|press_key|back|home|launch_app|stop_app|open_url";
const MOBILE_CUA_POINT_SPACES_DESC = "screen_norm|image_px";
const MOBILE_CUA_SWIPE_DIRECTIONS_DESC = "up|down|left|right";
const MOBILE_CUA_FINAL_OBSERVE_DESC = "delta_snapshot|snapshot|screenshot|none";

export function registerMobileCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;
  const resolveMobileNodeId = (explicitNodeId?: string) =>
    resolveOnlineNodeId(hubApi, explicitNodeId, (caps) => Boolean(caps?.mobileCua?.available));

  const mobileCmd = program
    .command("mobile")
    .description(
      "Inspect and drive opt-in Mobile CUA (Android ADB-wire / iOS WDA & simctl) devices, accessibility trees, screenshots, actions, and Code-Mode scripts",
    );

  mobileCmd
    .command("capabilities")
    .description("Probe Mobile CUA capabilities (ADB wire, simctl, devicectl, idb) on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--refresh", "Re-probe live mobile driver availability", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveMobileNodeId(opts.node);
      const qs = opts.refresh ? "?refresh=true" : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/capabilities${qs}`),
        g.json,
      );
    });

  mobileCmd
    .command("devices")
    .description("List connected Android/iOS emulators, simulators, and devices on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--platform <platform>", "Filter by platform: android|ios")
    .option("--include-offline", "Include offline/shutdown devices", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawParams: Record<string, unknown> = {
        ...(opts.platform !== undefined ? { platform: String(opts.platform).trim() } : {}),
        includeOffline: Boolean(opts.includeOffline),
      };
      const { MobileCuaDevicesParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaDevicesParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile devices options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeId(opts.node);
      const qs = new URLSearchParams();
      if (parsed.data.platform) qs.set("platform", parsed.data.platform);
      if (parsed.data.includeOffline) qs.set("includeOffline", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/devices${suffix}`),
        g.json,
      );
    });

  mobileCmd
    .command("snapshot")
    .description("Capture a unified password-redacted mobile accessibility tree snapshot (@mN refs)")
    .requiredOption("--device <deviceId>", "Target mobile device ID (ADB serial or iOS UDID)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--max-depth <n>", "Maximum accessibility tree traversal depth (1..24)")
    .option("--all-nodes", "Include non-interactive nodes (sets interactiveOnly=false)", false)
    .option("--delta", "Return incremental treeDiff against previous snapshot", false)
    .option("--base-snapshot <id>", "Optional base snapshot ID for delta diffing")
    .option("--role <role>", "Optional accessibility role filter (e.g. button, text_field)")
    .option("--text-contains <text>", "Optional case-insensitive text/contentDesc substring filter")
    .option("--resource-id <id>", "Optional Android resourceId substring filter")
    .option("--accessibility-id <id>", "Optional iOS accessibilityId substring filter")
    .option("--max-nodes <n>", "Optional maximum number of filtered nodes returned (1..500)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const filterObj: Record<string, unknown> = {};
      if (opts.role !== undefined) filterObj.role = String(opts.role).trim();
      if (opts.textContains !== undefined) filterObj.textContains = String(opts.textContains).trim();
      if (opts.resourceId !== undefined) filterObj.resourceId = String(opts.resourceId).trim();
      if (opts.accessibilityId !== undefined) {
        filterObj.accessibilityId = String(opts.accessibilityId).trim();
      }
      if (opts.maxNodes !== undefined) {
        filterObj.maxNodes = parseBoundedIntOption(opts.maxNodes, "--max-nodes", 1, 500);
      }
      const rawPayload: Record<string, unknown> = {
        deviceId: String(opts.device).trim(),
        ...(opts.maxDepth !== undefined
          ? { maxDepth: parseBoundedIntOption(opts.maxDepth, "--max-depth", 1, 24) }
          : {}),
        interactiveOnly: !opts.allNodes,
        delta: Boolean(opts.delta),
        ...(opts.baseSnapshot !== undefined
          ? { baseSnapshotId: String(opts.baseSnapshot).trim() }
          : {}),
        ...(Object.keys(filterObj).length > 0 ? { filter: filterObj } : {}),
      };
      const { MobileCuaSnapshotParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaSnapshotParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile snapshot options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/snapshot`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  mobileCmd
    .command("screenshot")
    .description("Capture a mobile screenshot stored as a 15m TTL Hub ArtifactRef (zero raw base64)")
    .requiredOption("--device <deviceId>", "Target mobile device ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--format <format>", "Image format: png|jpeg")
    .option("--quality <n>", "JPEG encoding quality (30..95)")
    .option("--max-width <n>", "Maximum image width in pixels (320..1920)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        deviceId: String(opts.device).trim(),
        ...(opts.format !== undefined ? { format: String(opts.format).trim() } : {}),
        ...(opts.quality !== undefined
          ? { quality: parseBoundedIntOption(opts.quality, "--quality", 30, 95) }
          : {}),
        ...(opts.maxWidth !== undefined
          ? { maxWidth: parseBoundedIntOption(opts.maxWidth, "--max-width", 320, 1920) }
          : {}),
      };
      const { MobileCuaScreenshotParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaScreenshotParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile screenshot options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/screenshot`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  mobileCmd
    .command("act")
    .description("Execute a structured Mobile CUA action on an Android or iOS device")
    .requiredOption("--device <deviceId>", "Target mobile device ID")
    .requiredOption("--action <action>", MOBILE_CUA_ACTION_NAMES_DESC)
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--target <ref>", "Element ref from snapshot (e.g. @m1)")
    .option("--snapshot <id>", "Optional snapshot ID for ref freshness validation")
    .option("--point-x <n>", "Point X coordinate (requires --point-y and --point-space)")
    .option("--point-y <n>", "Point Y coordinate (requires --point-x and --point-space)")
    .option("--point-space <space>", `Point coordinate space: ${MOBILE_CUA_POINT_SPACES_DESC}`)
    .option("--screenshot <id>", "Optional screenshot ID associated with --point-x/--point-y")
    .option("--end-x <n>", "Swipe end X coordinate (requires --end-y and --point-space)")
    .option("--end-y <n>", "Swipe end Y coordinate (requires --end-x and --point-space)")
    .option("--direction <direction>", `Swipe direction: ${MOBILE_CUA_SWIPE_DIRECTIONS_DESC}`)
    .option("--duration-ms <n>", "Gesture duration in ms (50..5000)")
    .option("--text <text>", "Text payload for type_text")
    .option("--key <key>", "Key name or Android keycode for press_key")
    .option("--app <appId>", "Android package name or iOS bundle ID for launch_app/stop_app")
    .option("--url <url>", "URL to open for open_url")
    .option("--final-observe <mode>", `Optional observation after action: ${MOBILE_CUA_FINAL_OBSERVE_DESC}`)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      let point: Record<string, unknown> | undefined;
      if (opts.pointX !== undefined || opts.pointY !== undefined) {
        if (
          opts.pointX === undefined ||
          opts.pointY === undefined ||
          opts.pointSpace === undefined
        ) {
          throw new Error(
            "Invalid point options: --point-x, --point-y, and --point-space must all be provided together.",
          );
        }
        point = {
          x: parseFiniteNumberOption(opts.pointX, "--point-x"),
          y: parseFiniteNumberOption(opts.pointY, "--point-y"),
          space: String(opts.pointSpace).trim(),
          ...(opts.screenshot !== undefined ? { screenshotId: String(opts.screenshot).trim() } : {}),
        };
      }
      let endPoint: Record<string, unknown> | undefined;
      if (opts.endX !== undefined || opts.endY !== undefined) {
        if (opts.endX === undefined || opts.endY === undefined || opts.pointSpace === undefined) {
          throw new Error(
            "Invalid swipe endPoint options: --end-x, --end-y, and --point-space must all be provided together.",
          );
        }
        endPoint = {
          x: parseFiniteNumberOption(opts.endX, "--end-x"),
          y: parseFiniteNumberOption(opts.endY, "--end-y"),
          space: String(opts.pointSpace).trim(),
          ...(opts.screenshot !== undefined ? { screenshotId: String(opts.screenshot).trim() } : {}),
        };
      }
      const rawPayload: Record<string, unknown> = {
        deviceId: String(opts.device).trim(),
        action: String(opts.action).trim(),
        ...(opts.target !== undefined ? { target: String(opts.target).trim() } : {}),
        ...(opts.snapshot !== undefined ? { snapshotId: String(opts.snapshot).trim() } : {}),
        ...(point !== undefined ? { point } : {}),
        ...(endPoint !== undefined ? { endPoint } : {}),
        ...(opts.direction !== undefined ? { direction: String(opts.direction).trim() } : {}),
        ...(opts.durationMs !== undefined
          ? { durationMs: parseBoundedIntOption(opts.durationMs, "--duration-ms", 50, 5_000) }
          : {}),
        ...(opts.text !== undefined ? { text: String(opts.text) } : {}),
        ...(opts.key !== undefined ? { key: String(opts.key).trim() } : {}),
        ...(opts.app !== undefined ? { appId: String(opts.app).trim() } : {}),
        ...(opts.url !== undefined ? { url: String(opts.url).trim() } : {}),
        ...(opts.finalObserve !== undefined
          ? { finalObserve: String(opts.finalObserve).trim() }
          : {}),
      };
      const { MobileCuaActionParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaActionParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile act options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/action`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  mobileCmd
    .command("script")
    .description(
      "Run a sandboxed single-device Code-Mode Mobile CUA JavaScript script (up to 80 ops in 1 RPC)",
    )
    .requiredOption("--device <deviceId>", "Target mobile device ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--script <code>", "Inline JavaScript async function body receiving frozen `dev` and `log`")
    .option("--script-file <path>", "Path to a file containing the JavaScript async function body")
    .option("--max-ops <n>", "Maximum operations permitted inside the script (1..80)")
    .option("--timeout-ms <n>", "Hard wall-clock script timeout in ms (1000..60000)")
    .option(
      "--final-observe <mode>",
      `Final observation mode after script completes: ${MOBILE_CUA_FINAL_OBSERVE_DESC}`,
    )
    .option("--snapshot-max-depth <n>", "Default snapshot max depth inside script (1..24)")
    .option("--all-nodes", "Set default snapshotInteractiveOnly=false inside script", false)
    .option("--screenshot-format <format>", "Final screenshot format: png|jpeg")
    .option("--screenshot-max-width <n>", "Final screenshot max width in pixels (320..1920)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasInline = typeof opts.script === "string";
      const hasFile = typeof opts.scriptFile === "string";
      if ((hasInline && hasFile) || (!hasInline && !hasFile)) {
        throw new Error(
          "Invalid mobile script options: specify exactly one of --script <code> or --script-file <path>.",
        );
      }
      const scriptBody = hasFile
        ? readFileSync(String(opts.scriptFile).trim(), "utf8")
        : String(opts.script);
      const rawPayload: Record<string, unknown> = {
        deviceId: String(opts.device).trim(),
        script: scriptBody,
        ...(opts.maxOps !== undefined
          ? { maxOps: parseBoundedIntOption(opts.maxOps, "--max-ops", 1, 80) }
          : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1_000, 60_000) }
          : {}),
        ...(opts.finalObserve !== undefined
          ? { finalObserve: String(opts.finalObserve).trim() }
          : {}),
        ...(opts.snapshotMaxDepth !== undefined
          ? {
              snapshotMaxDepth: parseBoundedIntOption(
                opts.snapshotMaxDepth,
                "--snapshot-max-depth",
                1,
                24,
              ),
            }
          : {}),
        ...(opts.allNodes ? { snapshotInteractiveOnly: false } : {}),
        ...(opts.screenshotFormat !== undefined
          ? { screenshotFormat: String(opts.screenshotFormat).trim() }
          : {}),
        ...(opts.screenshotMaxWidth !== undefined
          ? {
              screenshotMaxWidth: parseBoundedIntOption(
                opts.screenshotMaxWidth,
                "--screenshot-max-width",
                320,
                1920,
              ),
            }
          : {}),
      };
      const { MobileCuaScriptParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaScriptParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile script options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/script`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
}
