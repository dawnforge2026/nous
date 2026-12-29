import { readFileSync } from "node:fs";
import {
  parseBoundedIntOption,
  parseDesktopCuaBoundsOption,
  parseFiniteNumberOption,
  printOut,
  resolveOnlineNodeId,
  type CliContext,
} from "../cli-helpers.js";

const DESKTOP_CUA_ACTION_NAMES_DESC =
  "click|double_click|right_click|set_value|type_text|press_key|scroll|focus|move_resize|launch_app";
const DESKTOP_CUA_POINT_SPACES_DESC = "image_px|window_norm";
const DESKTOP_CUA_SCROLL_DIRECTIONS_DESC = "up|down|left|right";
const DESKTOP_CUA_FOCUS_POLICIES_DESC = "background_only|allow_focus";
const DESKTOP_CUA_FINAL_OBSERVE_DESC = "delta_snapshot|snapshot|screenshot|none";

export function registerComputerCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;
  const resolveComputerNodeId = (explicitNodeId?: string) =>
    resolveOnlineNodeId(hubApi, explicitNodeId, (caps) => Boolean(caps?.desktopCua?.available));

  const computerCmd = program
    .command("computer")
    .description(
      "Inspect and drive opt-in Native Desktop CUA (macOS/Windows) windows, accessibility trees, screenshots, and actions",
    );
  computerCmd
    .command("capabilities")
    .description("Probe Native Desktop CUA availability, provider, permissions, and session state on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/capabilities`),
        g.json,
      );
    });
  computerCmd
    .command("apps")
    .description("List running desktop applications with OS-verified identities on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/apps`), g.json);
    });
  computerCmd
    .command("windows")
    .description("List desktop windows with bounds, DPI scale, minimized, focused, and elevated flags")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--app <appId>", "Filter windows by verified application ID")
    .option("--no-minimized", "Exclude minimized windows")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawParams: Record<string, unknown> = {
        ...(opts.app !== undefined ? { appId: String(opts.app) } : {}),
        includeMinimized: opts.minimized !== false,
      };
      const { DesktopCuaWindowsParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaWindowsParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer windows options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      const qs = new URLSearchParams();
      if (parsed.data.appId !== undefined) qs.set("appId", parsed.data.appId);
      if (!parsed.data.includeMinimized) qs.set("includeMinimized", "false");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/windows${suffix}`),
        g.json,
      );
    });
  computerCmd
    .command("snapshot")
    .description("Capture a password-redacted accessibility tree snapshot (@uN refs) for a desktop window")
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--max-depth <n>", "Maximum accessibility tree traversal depth (1..16)")
    .option("--all-nodes", "Include non-interactive accessibility nodes (sets interactiveOnly=false)", false)
    .option("--delta", "Return incremental treeDiff against previous snapshot", false)
    .option("--base-snapshot <id>", "Optional base snapshot ID for delta diffing")
    .option("--role <role>", "Optional accessibility role filter (e.g. button, text_field)")
    .option("--name-contains <text>", "Optional case-insensitive node name substring filter")
    .option("--max-nodes <n>", "Optional maximum number of filtered nodes returned (1..500)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const filterObj: Record<string, unknown> = {};
      if (opts.role !== undefined) filterObj.role = String(opts.role).trim();
      if (opts.nameContains !== undefined) filterObj.nameContains = String(opts.nameContains).trim();
      if (opts.maxNodes !== undefined) {
        filterObj.maxNodes = parseBoundedIntOption(opts.maxNodes, "--max-nodes", 1, 500);
      }
      const rawPayload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        ...(opts.maxDepth !== undefined
          ? { maxDepth: parseBoundedIntOption(opts.maxDepth, "--max-depth", 1, 16) }
          : {}),
        interactiveOnly: !opts.allNodes,
        delta: Boolean(opts.delta),
        ...(opts.baseSnapshot !== undefined
          ? { baseSnapshotId: String(opts.baseSnapshot).trim() }
          : {}),
        ...(Object.keys(filterObj).length > 0 ? { filter: filterObj } : {}),
      };
      const { DesktopCuaSnapshotParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaSnapshotParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer snapshot options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/snapshot`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  computerCmd
    .command("screenshot")
    .description("Capture a password-masked window screenshot stored as a 15m TTL Hub ArtifactRef")
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--annotated", "Overlay @uN interactive element boxes on screenshot", false)
    .option("--format <format>", "Image format: jpeg|png")
    .option("--quality <n>", "JPEG encoding quality (30..95)")
    .option("--max-width <n>", "Maximum image width in pixels (320..1920)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        annotated: Boolean(opts.annotated),
        ...(opts.format !== undefined ? { format: String(opts.format).trim() } : {}),
        ...(opts.quality !== undefined
          ? { quality: parseBoundedIntOption(opts.quality, "--quality", 30, 95) }
          : {}),
        ...(opts.maxWidth !== undefined
          ? { maxWidth: parseBoundedIntOption(opts.maxWidth, "--max-width", 320, 1920) }
          : {}),
      };
      const { DesktopCuaScreenshotParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaScreenshotParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer screenshot options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/screenshot`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  computerCmd
    .command("action")
    .description("Execute a structured Native Desktop CUA action on a window or application")
    .requiredOption("--action <action>", DESKTOP_CUA_ACTION_NAMES_DESC)
    .option("--window <windowId>", "Target desktop window ID (required except for launch_app)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--target <ref>", "Element ref from snapshot (e.g. @u12)")
    .option("--snapshot <id>", "Snapshot ID associated with --target")
    .option("--point-x <n>", "Point X coordinate (requires --point-y and --point-space)")
    .option("--point-y <n>", "Point Y coordinate (requires --point-x and --point-space)")
    .option("--point-space <space>", `Point coordinate space: ${DESKTOP_CUA_POINT_SPACES_DESC}`)
    .option("--screenshot <id>", "Optional screenshot ID associated with --point-x/--point-y")
    .option("--text <text>", "Text payload for type_text or set_value")
    .option("--keys <keys>", "Comma-separated key chord names for press_key (1..8 keys, e.g. Meta,k)")
    .option("--direction <direction>", `Scroll direction: ${DESKTOP_CUA_SCROLL_DIRECTIONS_DESC}`)
    .option("--amount <n>", "Scroll amount (1..20000)")
    .option("--bounds <x,y,w,h>", "Target window logical rect for move_resize (x,y,width,height)")
    .option("--app <appId>", "Verified application ID for launch_app")
    .option("--focus-policy <policy>", `Window focus policy: ${DESKTOP_CUA_FOCUS_POLICIES_DESC}`)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasAnyPointFlag =
        opts.pointX !== undefined ||
        opts.pointY !== undefined ||
        opts.pointSpace !== undefined ||
        opts.screenshot !== undefined;
      let point: Record<string, unknown> | undefined;
      if (hasAnyPointFlag) {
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
      let keys: string[] | undefined;
      if (opts.keys !== undefined) {
        keys = String(opts.keys)
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean);
        if (keys.length === 0) {
          throw new Error("Invalid --keys: provide 1..8 comma-separated key names.");
        }
      }
      const rawPayload: Record<string, unknown> = {
        action: String(opts.action).trim(),
        ...(opts.window !== undefined ? { windowId: String(opts.window).trim() } : {}),
        ...(opts.target !== undefined ? { target: String(opts.target).trim() } : {}),
        ...(opts.snapshot !== undefined ? { snapshotId: String(opts.snapshot).trim() } : {}),
        ...(point !== undefined ? { point } : {}),
        ...(opts.text !== undefined ? { text: String(opts.text) } : {}),
        ...(keys !== undefined ? { keys } : {}),
        ...(opts.direction !== undefined ? { direction: String(opts.direction).trim() } : {}),
        ...(opts.amount !== undefined
          ? { amount: parseBoundedIntOption(opts.amount, "--amount", 1, 20_000) }
          : {}),
        ...(opts.bounds !== undefined ? { bounds: parseDesktopCuaBoundsOption(opts.bounds) } : {}),
        ...(opts.app !== undefined ? { appId: String(opts.app).trim() } : {}),
        ...(opts.focusPolicy !== undefined
          ? { focusPolicy: String(opts.focusPolicy).trim() }
          : {}),
      };
      const { DesktopCuaActionParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaActionParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer action options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.action === "launch_app" && !parsed.data.appId) {
        throw new Error(
          "Invalid computer action options: --app <appId> is required when --action is 'launch_app'.",
        );
      }
      if (parsed.data.action !== "launch_app" && !parsed.data.windowId) {
        throw new Error(
          `Invalid computer action options: --window <windowId> is required when --action is '${parsed.data.action}'.`,
        );
      }
      if (parsed.data.action === "press_key" && (!parsed.data.keys || parsed.data.keys.length === 0)) {
        throw new Error(
          "Invalid computer action options: --keys <k1,k2> is required when --action is 'press_key'.",
        );
      }
      if (parsed.data.action === "scroll" && !parsed.data.direction) {
        throw new Error(
          "Invalid computer action options: --direction <up|down|left|right> is required when --action is 'scroll'.",
        );
      }
      if (parsed.data.action === "move_resize" && !parsed.data.bounds) {
        throw new Error(
          "Invalid computer action options: --bounds <x,y,w,h> is required when --action is 'move_resize'.",
        );
      }
      if (
        (parsed.data.action === "type_text" || parsed.data.action === "set_value") &&
        parsed.data.text === undefined
      ) {
        throw new Error(
          `Invalid computer action options: --text <text> is required when --action is '${parsed.data.action}'.`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/action`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  computerCmd
    .command("script")
    .description(
      "Run a sandboxed single-window Code-Mode Desktop CUA JavaScript script with compact stateSummary and finalObserve",
    )
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--script <code>", "Inline JavaScript async function body receiving frozen `win` and `log`")
    .option("--script-file <path>", "Path to a file containing the JavaScript async function body")
    .option("--max-ops <n>", "Maximum operations permitted inside the script (1..80)")
    .option("--timeout-ms <n>", "Hard wall-clock script timeout in ms (1000..60000)")
    .option("--focus-policy <policy>", `Window focus policy: ${DESKTOP_CUA_FOCUS_POLICIES_DESC}`)
    .option(
      "--final-observe <mode>",
      `Final observation mode after script completes: ${DESKTOP_CUA_FINAL_OBSERVE_DESC}`,
    )
    .option("--screenshot-format <format>", "Final screenshot format when --final-observe screenshot: jpeg|png")
    .option("--screenshot-quality <n>", "Final screenshot JPEG quality (30..95)")
    .option("--screenshot-max-width <n>", "Final screenshot max width in pixels (320..1920)")
    .option("--snapshot-max-depth <n>", "Default snapshot max depth inside script (1..16)")
    .option("--all-nodes", "Set default snapshotInteractiveOnly=false inside script", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasInline = typeof opts.script === "string";
      const hasFile = typeof opts.scriptFile === "string";
      if ((hasInline && hasFile) || (!hasInline && !hasFile)) {
        throw new Error(
          "Invalid computer script options: specify exactly one of --script <code> or --script-file <path>.",
        );
      }
      const scriptBody = hasFile
        ? readFileSync(String(opts.scriptFile).trim(), "utf8")
        : String(opts.script);
      const rawPayload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        script: scriptBody,
        ...(opts.maxOps !== undefined
          ? { maxOps: parseBoundedIntOption(opts.maxOps, "--max-ops", 1, 80) }
          : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1_000, 60_000) }
          : {}),
        ...(opts.focusPolicy !== undefined
          ? { focusPolicy: String(opts.focusPolicy).trim() }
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
                16,
              ),
            }
          : {}),
        ...(opts.allNodes ? { snapshotInteractiveOnly: false } : {}),
      };
      const { DesktopCuaScriptParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaScriptParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer script options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/script`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  // ---------- Desktop CUA PR-2: 0-LLM Compiled Desktop Flows (`nous computer flow`) ----------
  const collectKv = (val: string, prev: string[]): string[] => {
    prev.push(val);
    return prev;
  };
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

  const flowCmd = computerCmd
    .command("flow")
    .description(
      "Manage, compile, replay (0-LLM), and self-heal compiled Native Desktop CUA flows stored in Knowledge Git",
    );

  flowCmd
    .command("list")
    .description("List saved compiled desktop flows from Knowledge Git")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/computer/flows"), g.json);
    });

  flowCmd
    .command("get <slug>")
    .description("Fetch a compiled desktop flow definition by slug")
    .action(async (slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/computer/flows/${encodeURIComponent(slug.trim())}`), g.json);
    });

  flowCmd
    .command("save <slug>")
    .description("Validate and save a compiled desktop flow JSON file to Knowledge Git")
    .requiredOption("--file <path>", "Path to a DesktopCuaFlow JSON file")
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
        await hubApi(`/api/v1/computer/flows/${encodeURIComponent(slug.trim())}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });

  flowCmd
    .command("delete <slug>")
    .description("Delete a compiled desktop flow from Knowledge Git")
    .action(async (slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/computer/flows/${encodeURIComponent(slug.trim())}`, {
          method: "DELETE",
        }),
        g.json,
      );
    });

  flowCmd
    .command("compile")
    .description("Compile recorded per-window desktop trajectory into a stable compiled flow")
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .requiredOption("--slug <slug>", "Target flow slug (^[a-z0-9][a-z0-9_-]{0,63}$)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--title <title>", "Optional flow title")
    .option("--description <desc>", "Optional flow description")
    .option("--max-entries <n>", "Maximum recent trajectory entries to compile (1..64)")
    .option("--save", "Save compiled flow immediately into Knowledge Git", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        slug: String(opts.slug).trim(),
        ...(opts.title !== undefined ? { title: String(opts.title).trim() } : {}),
        ...(opts.description !== undefined ? { description: String(opts.description) } : {}),
        ...(opts.maxEntries !== undefined
          ? { maxTrajectoryEntries: parseBoundedIntOption(opts.maxEntries, "--max-entries", 1, 64) }
          : {}),
        ...(opts.save ? { save: true } : {}),
      };
      const { DesktopCuaFlowCompileParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaFlowCompileParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer flow compile options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/flows/compile`, {
          method: "POST",
          body: JSON.stringify({ ...parsed.data, ...(opts.save ? { save: true } : {}) }),
        }),
        g.json,
      );
    });

  flowCmd
    .command("run <slug>")
    .description("Execute a compiled desktop flow with 0 LLM turns and 0 Worker spawns")
    .requiredOption("--window <windowId>", "Target desktop window ID")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--input <key=val>", "Flow input value (repeatable)", collectKv, [])
    .option("--inputs-json <json>", "Flow inputs as JSON object")
    .option("--start-step <n>", "0-based step index to start from")
    .option("--timeout-ms <n>", "Hard wall-clock flow timeout in ms (1000..60000)")
    .option("--focus-policy <policy>", `Window focus policy: ${DESKTOP_CUA_FOCUS_POLICIES_DESC}`)
    .option(
      "--final-observe <mode>",
      `Final observation mode after flow completes: ${DESKTOP_CUA_FINAL_OBSERVE_DESC}`,
    )
    .option("--screenshot-format <format>", "Final screenshot format: jpeg|png")
    .option("--screenshot-quality <n>", "Final screenshot JPEG quality (30..95)")
    .option("--screenshot-max-width <n>", "Final screenshot max width (320..1920)")
    .option("--snapshot-max-depth <n>", "Snapshot max depth (1..16)")
    .option("--all-nodes", "Set snapshotInteractiveOnly=false", false)
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const inputs = parseFlowInputsOptions(opts.input, opts.inputsJson);
      const payload: Record<string, unknown> = {
        windowId: String(opts.window).trim(),
        ...(inputs ? { inputs } : {}),
        ...(opts.startStep !== undefined
          ? { startStepIndex: parseBoundedIntOption(opts.startStep, "--start-step", 0, 79) }
          : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1_000, 60_000) }
          : {}),
        ...(opts.focusPolicy !== undefined
          ? { focusPolicy: String(opts.focusPolicy).trim() }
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
                16,
              ),
            }
          : {}),
        ...(opts.allNodes ? { snapshotInteractiveOnly: false } : {}),
      };
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/flows/${encodeURIComponent(slug.trim())}/run`,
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
    .description("Patch a single drifted step's stable locators (version++) and optionally resume remaining steps")
    .option("--step-id <id>", "Target step ID to patch")
    .option("--step-index <n>", "Target 0-based step index to patch")
    .option("--locators-json <json>", "Replacement stable locators as JSON array")
    .option("--locators-file <path>", "Path to JSON file containing replacement stable locators array")
    .option("--expected-version <n>", "Optional optimistic concurrency expected version")
    .option("--replay-remaining", "Immediately resume remaining steps from healed step on --window", false)
    .option("--window <windowId>", "Target windowId (required when --replay-remaining is set)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--input <key=val>", "Flow input value for replay (repeatable)", collectKv, [])
    .option("--inputs-json <json>", "Flow inputs as JSON object for replay")
    .option("--focus-policy <policy>", `Window focus policy: ${DESKTOP_CUA_FOCUS_POLICIES_DESC}`)
    .option(
      "--final-observe <mode>",
      `Final observation mode for replay: ${DESKTOP_CUA_FINAL_OBSERVE_DESC}`,
    )
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasJson = typeof opts.locatorsJson === "string";
      const hasFile = typeof opts.locatorsFile === "string";
      if ((hasJson && hasFile) || (!hasJson && !hasFile)) {
        throw new Error(
          "Invalid computer flow heal options: specify exactly one of --locators-json <json> or --locators-file <path>.",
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
        throw new Error("Invalid locators: expected a JSON array of DesktopCuaFlowLocator objects");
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
        ...(opts.window !== undefined ? { windowId: String(opts.window).trim() } : {}),
        ...(inputs ? { inputs } : {}),
        ...(opts.focusPolicy !== undefined
          ? { focusPolicy: String(opts.focusPolicy).trim() }
          : {}),
        ...(opts.finalObserve !== undefined
          ? { finalObserve: String(opts.finalObserve).trim() }
          : {}),
      };
      const { DesktopCuaFlowHealParamsSchema } = await import("@nous/protocol");
      const parsed = DesktopCuaFlowHealParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid computer flow heal options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveComputerNodeId(opts.node);
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(nodeId)}/computer/flows/${encodeURIComponent(slug.trim())}/heal`,
          {
            method: "POST",
            body: JSON.stringify(parsed.data),
          },
        ),
        g.json,
      );
    });
}
