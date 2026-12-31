import { readFileSync } from "node:fs";
import {
  CliError,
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

  const resolveMobileNodeIdForDevice = async (
    explicitNodeId: string | undefined,
    deviceId: string | undefined,
  ): Promise<string> => {
    if (explicitNodeId?.trim()) return explicitNodeId.trim();
    if (process.env.NOUS_NODE_ID?.trim()) return process.env.NOUS_NODE_ID.trim();

    const cleanDeviceId = deviceId?.trim();
    if (cleanDeviceId) {
      const normTarget = cleanDeviceId.toLowerCase();
      const lookupFleet = async (includeOffline: boolean): Promise<string[] | null> => {
        try {
          const resp = (await hubApi(
            `/api/v1/mobile/devices?includeOffline=${includeOffline ? "true" : "false"}`,
          )) as {
            devices?: Array<{ deviceId?: unknown; nodeId?: unknown }>;
          };
          if (!resp || typeof resp !== "object" || !Array.isArray(resp.devices)) {
            return null;
          }
          const matched = new Set<string>();
          for (const entry of resp.devices) {
            if (
              entry &&
              typeof entry.deviceId === "string" &&
              entry.deviceId.trim().toLowerCase() === normTarget &&
              typeof entry.nodeId === "string" &&
              entry.nodeId.trim().length > 0
            ) {
              matched.add(entry.nodeId.trim());
            }
          }
          return [...matched].sort();
        } catch {
          return null;
        }
      };

      const onlineMatches = await lookupFleet(false);
      if (onlineMatches && onlineMatches.length === 1) {
        return onlineMatches[0]!;
      }
      if (onlineMatches && onlineMatches.length > 1) {
        throw new CliError(
          `AMBIGUOUS_DEVICE_NODE: Device "${cleanDeviceId}" matched multiple online nodes (${onlineMatches.join(", ")}). Pass --node <nodeId>.`,
          { code: "AMBIGUOUS_DEVICE_NODE", exitCode: 2 },
        );
      }

      if (onlineMatches !== null) {
        const allMatches = await lookupFleet(true);
        if (allMatches && allMatches.length === 1) {
          return allMatches[0]!;
        }
        if (allMatches && allMatches.length > 1) {
          throw new CliError(
            `AMBIGUOUS_DEVICE_NODE: Device "${cleanDeviceId}" matched multiple nodes (${allMatches.join(", ")}). Pass --node <nodeId>.`,
            { code: "AMBIGUOUS_DEVICE_NODE", exitCode: 2 },
          );
        }
      }
    }

    return resolveMobileNodeId(undefined);
  };

  const mobileCmd = program
    .command("mobile")
    .description(
      "Inspect and drive opt-in Mobile CUA (Android ADB-wire / iOS WDA & simctl / HarmonyOS hdc & uitest) devices, accessibility trees, screenshots, actions, and Code-Mode scripts",
    );

  mobileCmd
    .command("capabilities")
    .description("Probe Mobile CUA capabilities (ADB wire, simctl, devicectl, idb, hdc) on a node")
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
    .description(
      "List connected Android/iOS/HarmonyOS emulators, simulators, and devices across the fleet (default) or on a specific node",
    )
    .option("--node <nodeId>", "Target node ID (omit or pass 'all' for fleet-wide discovery)")
    .option("--all-nodes", "Scan all online mobile-capable nodes in parallel", false)
    .option("--platform <platform>", "Filter by platform: android|ios|harmony")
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
      const qs = new URLSearchParams();
      if (parsed.data.platform) qs.set("platform", parsed.data.platform);
      if (parsed.data.includeOffline) qs.set("includeOffline", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const rawNode = typeof opts.node === "string" ? opts.node.trim() : "";
      const wantFleet =
        Boolean(opts.allNodes) || !rawNode || rawNode.toLowerCase() === "all";
      if (wantFleet) {
        printOut(await hubApi(`/api/v1/mobile/devices${suffix}`), g.json);
        return;
      }
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(rawNode)}/mobile/devices${suffix}`),
        g.json,
      );
    });

  mobileCmd
    .command("snapshot")
    .description("Capture a unified password-redacted mobile accessibility tree snapshot (@mN refs)")
    .requiredOption("--device <deviceId>", "Target mobile device ID (ADB serial, iOS UDID, or HarmonyOS HDC connect key)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--max-depth <n>", "Maximum accessibility tree traversal depth (1..24)")
    .option("--all-nodes", "Include non-interactive nodes (sets interactiveOnly=false)", false)
    .option("--delta", "Return incremental treeDiff against previous snapshot", false)
    .option("--refresh", "Bypass short-TTL snapshot cache and force a fresh accessibility tree capture", false)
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
        ...(opts.refresh ? { refresh: true } : {}),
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
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, parsed.data.deviceId);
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
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, parsed.data.deviceId);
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
    .description("Execute a structured Mobile CUA action on an Android, iOS, or HarmonyOS device")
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
    .option("--key <key>", "Key name or platform keycode for press_key")
    .option("--app <appId>", "Android package name, iOS bundle ID, or HarmonyOS bundleName[/AbilityName] for launch_app/stop_app")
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
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, parsed.data.deviceId);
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
    .option(
      "--script <code>",
      "Inline JavaScript async function body receiving frozen `dev` (`dev.find(q) -> node[]`, `dev.tapMatch(q)`, `dev.typeText(targetRef, text)` or `{ target?, text }`) and `log`",
    )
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
    .option("--screenshot-quality <n>", "Final screenshot JPEG quality (30..95)")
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
        ...(opts.screenshotQuality !== undefined
          ? {
              screenshotQuality: parseBoundedIntOption(
                opts.screenshotQuality,
                "--screenshot-quality",
                30,
                95,
              ),
            }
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
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, parsed.data.deviceId);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/script`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  const collectKv = (val: string, prev: string[]): string[] => [...prev, val];

  const parseFlowInputsOptions = (
    kvPairs: string[] | undefined,
    inputsJson: string | undefined,
  ): Record<string, string | number | boolean> | undefined => {
    const out: Record<string, string | number | boolean> = {};
    if (inputsJson !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(inputsJson);
      } catch (err) {
        throw new Error(
          `Invalid --inputs-json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid --inputs-json: expected a JSON object");
      }
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          throw new Error(
            `Invalid --inputs-json value for "${k}": expected string, number, or boolean`,
          );
        }
        out[k] = v;
      }
    }
    for (const pair of kvPairs ?? []) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx <= 0) {
        throw new Error(`Invalid --input "${pair}": expected key=value`);
      }
      const key = pair.slice(0, eqIdx).trim();
      const rawVal = pair.slice(eqIdx + 1);
      if (!key) {
        throw new Error(`Invalid --input "${pair}": key must not be empty`);
      }
      out[key] = rawVal;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const flowCmd = mobileCmd
    .command("flow")
    .description(
      "Manage, compile, replay (0-LLM), and self-heal compiled Mobile CUA flows stored in Knowledge Git",
    );

  flowCmd
    .command("list")
    .description("List saved compiled mobile flows from Knowledge Git")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/mobile/flows"), g.json);
    });

  flowCmd
    .command("get <slug>")
    .description("Fetch a compiled mobile flow definition by slug")
    .action(async (slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/mobile/flows/${encodeURIComponent(slug.trim())}`), g.json);
    });

  flowCmd
    .command("save <slug>")
    .description("Validate and save a compiled mobile flow JSON file to Knowledge Git")
    .requiredOption("--file <path>", "Path to a MobileCuaFlow JSON file")
    .option("--expected-version <n>", "Optional optimistic concurrency expected version")
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      let flowObj: unknown;
      try {
        flowObj = JSON.parse(readFileSync(String(opts.file).trim(), "utf8"));
      } catch (err) {
        throw new Error(
          `Failed to read/parse --file: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!flowObj || typeof flowObj !== "object" || Array.isArray(flowObj)) {
        throw new Error("Invalid flow file: expected a JSON object");
      }
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? parseBoundedIntOption(opts.expectedVersion, "--expected-version", 1, 1_000_000)
          : undefined;
      const body =
        expectedVersion !== undefined
          ? { flow: { ...(flowObj as Record<string, unknown>), slug: slug.trim() }, expectedVersion }
          : { ...(flowObj as Record<string, unknown>), slug: slug.trim() };
      printOut(
        await hubApi(`/api/v1/mobile/flows/${encodeURIComponent(slug.trim())}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });

  flowCmd
    .command("delete <slug>")
    .description("Delete a compiled mobile flow from Knowledge Git")
    .action(async (slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/mobile/flows/${encodeURIComponent(slug.trim())}`, {
          method: "DELETE",
        }),
        g.json,
      );
    });

  flowCmd
    .command("compile")
    .description("Compile recorded per-device mobile trajectory into a stable compiled flow")
    .requiredOption("--device <deviceId>", "Target mobile device ID")
    .requiredOption("--slug <slug>", "Target flow slug (^[a-z0-9][a-z0-9_-]{0,63}$)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--title <title>", "Optional flow title")
    .option("--description <desc>", "Optional flow description")
    .option("--app <appId>", "Optional foreground appId pin")
    .option("--max-entries <n>", "Maximum recent trajectory entries to compile (1..64)")
    .option("--save", "Save compiled flow immediately into Knowledge Git", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        deviceId: String(opts.device).trim(),
        slug: String(opts.slug).trim(),
        ...(opts.title !== undefined ? { title: String(opts.title).trim() } : {}),
        ...(opts.description !== undefined ? { description: String(opts.description) } : {}),
        ...(opts.app !== undefined ? { appId: String(opts.app).trim() } : {}),
        ...(opts.maxEntries !== undefined
          ? { maxTrajectoryEntries: parseBoundedIntOption(opts.maxEntries, "--max-entries", 1, 64) }
          : {}),
      };
      const { MobileCuaFlowCompileParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaFlowCompileParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile flow compile options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, parsed.data.deviceId);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/flows/compile`, {
          method: "POST",
          body: JSON.stringify({ ...parsed.data, ...(opts.save ? { save: true } : {}) }),
        }),
        g.json,
      );
    });

  flowCmd
    .command("run <slug>")
    .description("Execute a compiled mobile flow with 0 LLM turns and 0 Worker spawns")
    .requiredOption("--device <deviceId>", "Target mobile device ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--input <key=val>", "Flow input value (repeatable)", collectKv, [])
    .option("--inputs-json <json>", "Flow inputs as JSON object")
    .option("--start-step <n>", "0-based step index to start from")
    .option("--timeout-ms <n>", "Hard wall-clock flow timeout in ms (1000..60000)")
    .option(
      "--final-observe <mode>",
      `Final observation mode after flow completes: ${MOBILE_CUA_FINAL_OBSERVE_DESC}`,
    )
    .option("--screenshot-format <format>", "Final screenshot format: jpeg|png")
    .option("--screenshot-quality <n>", "Final screenshot JPEG quality (30..95)")
    .option("--screenshot-max-width <n>", "Final screenshot max width (320..1920)")
    .option("--snapshot-max-depth <n>", "Snapshot max depth (1..24)")
    .option("--all-nodes", "Set snapshotInteractiveOnly=false", false)
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const inputs = parseFlowInputsOptions(opts.input, opts.inputsJson);
      const payload: Record<string, unknown> = {
        deviceId: String(opts.device).trim(),
        ...(inputs ? { inputs } : {}),
        ...(opts.startStep !== undefined
          ? { startStepIndex: parseBoundedIntOption(opts.startStep, "--start-step", 0, 79) }
          : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1_000, 60_000) }
          : {}),
        ...(opts.finalObserve !== undefined
          ? { finalObserve: String(opts.finalObserve).trim() }
          : {}),
        ...(opts.screenshotFormat !== undefined
          ? { screenshotFormat: String(opts.screenshotFormat).trim() }
          : {}),
        ...(opts.screenshotQuality !== undefined
          ? {
              screenshotQuality: parseBoundedIntOption(
                opts.screenshotQuality,
                "--screenshot-quality",
                30,
                95,
              ),
            }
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
      };
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, String(opts.device).trim());
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/flows/${encodeURIComponent(slug.trim())}/run`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        ),
        g.json,
      );
    });

  flowCmd
    .command("heal <slug>")
    .description(
      "Patch a single drifted step's stable locators (version++) and optionally resume remaining steps",
    )
    .option("--step-id <id>", "Target step ID to patch")
    .option("--step-index <n>", "Target 0-based step index to patch")
    .option("--locators-json <json>", "Replacement stable locators as JSON array")
    .option("--locators-file <path>", "Path to JSON file containing replacement stable locators array")
    .option("--expected-version <n>", "Optional optimistic concurrency expected version")
    .option(
      "--replay-remaining",
      "Immediately resume remaining steps from healed step on --device",
      false,
    )
    .option("--device <deviceId>", "Target mobile deviceId (required when --replay-remaining is set)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--input <key=val>", "Flow input value for replay (repeatable)", collectKv, [])
    .option("--inputs-json <json>", "Flow inputs as JSON object for replay")
    .option(
      "--final-observe <mode>",
      `Final observation mode for replay: ${MOBILE_CUA_FINAL_OBSERVE_DESC}`,
    )
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasJson = typeof opts.locatorsJson === "string";
      const hasFile = typeof opts.locatorsFile === "string";
      if ((hasJson && hasFile) || (!hasJson && !hasFile)) {
        throw new Error(
          "Invalid mobile flow heal options: specify exactly one of --locators-json <json> or --locators-file <path>.",
        );
      }
      let locators: unknown;
      try {
        const raw = hasFile
          ? readFileSync(String(opts.locatorsFile).trim(), "utf8")
          : String(opts.locatorsJson);
        locators = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `Invalid locators JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!Array.isArray(locators)) {
        throw new Error("Invalid locators: expected a JSON array of MobileCuaFlowLocator objects");
      }
      const inputs = parseFlowInputsOptions(opts.input, opts.inputsJson);
      const rawPayload: Record<string, unknown> = {
        slug: slug.trim(),
        locators,
        ...(opts.stepId !== undefined ? { stepId: String(opts.stepId).trim() } : {}),
        ...(opts.stepIndex !== undefined
          ? { stepIndex: parseBoundedIntOption(opts.stepIndex, "--step-index", 0, 79) }
          : {}),
        ...(opts.expectedVersion !== undefined
          ? {
              expectedVersion: parseBoundedIntOption(
                opts.expectedVersion,
                "--expected-version",
                1,
                1_000_000,
              ),
            }
          : {}),
        replayRemaining: Boolean(opts.replayRemaining),
        ...(opts.device !== undefined ? { deviceId: String(opts.device).trim() } : {}),
        ...(inputs ? { inputs } : {}),
        ...(opts.finalObserve !== undefined
          ? { finalObserve: String(opts.finalObserve).trim() }
          : {}),
      };
      const { MobileCuaFlowHealParamsSchema } = await import("@nous/protocol");
      const parsed = MobileCuaFlowHealParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid mobile flow heal options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveMobileNodeIdForDevice(opts.node, parsed.data.deviceId);
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/flows/${encodeURIComponent(slug.trim())}/heal`,
          {
            method: "POST",
            body: JSON.stringify(parsed.data),
          },
        ),
        g.json,
      );
    });
}
