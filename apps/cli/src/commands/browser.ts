import { readFileSync } from "node:fs";
import type { BrowserLeaseRequest } from "@nous/protocol";
import {
  assertHttpOrHttpsUrl,
  collectBrowserFiles,
  parseBoundedIntOption,
  printOut,
  resolveOnlineNodeId,
  type CliContext,
} from "../cli-helpers.js";

async function readUtf8Stdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

const BROWSER_TAKEOVER_STATUS_FILTERS = [
  "open",
  "all",
  "waiting_human",
  "in_progress",
  "completed",
  "cancelled",
  "expired",
  "superseded",
] as const;

const BROWSER_NAVIGATE_ACTIONS_DESC = "open|back|forward|reload";
const BROWSER_LAUNCH_MODES_DESC = "headless|headed|attach";
const BROWSER_INPUT_MODES_DESC = "instant|smooth|human";
const BROWSER_HANDOFF_KINDS_DESC = "canvas_stream|native_window";
const BROWSER_ACTION_NAMES_DESC =
  "open|back|forward|reload|get_url|snapshot|get_text|screenshot|errors|console|network|click|dblclick|hover|fill|insert_text|press|select|scroll|upload|download|wait|frame|dialog|script|extract";

function assertLoopbackCdpUrlOption(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Invalid --cdp-url: must be a non-empty loopback http:// or ws:// URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid --cdp-url "${rawUrl}": must be a valid loopback http:// or ws:// URL.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") {
    throw new Error(
      `Invalid --cdp-url "${rawUrl}": disallowed protocol "${parsed.protocol}"; only loopback http:// or ws:// is permitted.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Invalid --cdp-url: embedded credentials are not permitted.");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error(
      `Invalid --cdp-url "${rawUrl}": non-loopback host "${parsed.hostname}" is not permitted; only localhost, 127.0.0.1, or ::1 is allowed.`,
    );
  }
  return trimmed;
}

export function registerBrowserCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;
  const resolveBrowserNodeId = (explicitNodeId?: string) =>
    resolveOnlineNodeId(hubApi, explicitNodeId, (caps) => Boolean(caps?.agentBrowser));

  const browserCmd = program
    .command("browser")
    .description("Drive remote agent-browser profiles, tabs, takeovers, tab leases, 26 structured actions, and SSO probes");
  const browserTakeoverStatusFilters = BROWSER_TAKEOVER_STATUS_FILTERS;
  const browserTakeoversCmd = browserCmd
    .command("takeovers")
    .alias("takeover")
    .description("List, request, complete, or cancel async human browser takeover requests");
  browserTakeoversCmd
    .command("request")
    .description("Request an async human browser takeover (canvas_stream or native_window handoff)")
    .requiredOption("--session <sessionId>", "Target session ID")
    .requiredOption("--profile <profileId>", "Browser profile ID")
    .requiredOption("--reason <text>", "Reason for requesting human takeover")
    .option("--node <nodeId>", "Optional target node ID")
    .option("--lease <leaseId>", "Optional active browser lease ID")
    .option("--hint-url <url>", "Optional http(s) URL hint for the human operator")
    .option("--check-url <url>", "Optional http(s) URL to probe when verifying resolution")
    .option("--login-pattern <regex>", "Optional URL substring/regex indicating expired login")
    .option("--handoff-kind <kind>", `Takeover handoff kind: ${BROWSER_HANDOFF_KINDS_DESC}`)
    .option("--launch-mode <mode>", `Browser launch mode: ${BROWSER_LAUNCH_MODES_DESC}`)
    .option(
      "--auto-resume-on-clear",
      "Automatically resume when challenge/login clears without manual hand-back",
      false,
    )
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const sessionId = String(opts.session ?? "").trim();
      if (!sessionId) {
        throw new Error("Invalid browser takeover request options: --session must be non-empty.");
      }
      const {
        BrowserLaunchModeSchema,
        BrowserTakeoverHandoffKindSchema,
        BrowserTakeoverRequestInputSchema,
      } = await import("@nous/protocol");
      let handoffKind: "canvas_stream" | "native_window" | undefined;
      if (opts.handoffKind !== undefined) {
        const parsedHandoff = BrowserTakeoverHandoffKindSchema.safeParse(
          String(opts.handoffKind).trim(),
        );
        if (!parsedHandoff.success) {
          throw new Error(
            `Invalid --handoff-kind "${opts.handoffKind}": must be one of ${BrowserTakeoverHandoffKindSchema.options.join(", ")}.`,
          );
        }
        handoffKind = parsedHandoff.data;
      }
      let launchMode: "headless" | "headed" | "attach" | undefined;
      if (opts.launchMode !== undefined) {
        const parsedLaunch = BrowserLaunchModeSchema.safeParse(String(opts.launchMode).trim());
        if (!parsedLaunch.success) {
          throw new Error(
            `Invalid --launch-mode "${opts.launchMode}": must be one of ${BrowserLaunchModeSchema.options.join(", ")}.`,
          );
        }
        launchMode = parsedLaunch.data;
      }
      const rawPayload: Record<string, unknown> = {
        profileId: String(opts.profile).trim(),
        reason: String(opts.reason),
        ...(opts.node !== undefined ? { nodeId: String(opts.node).trim() } : {}),
        ...(opts.lease !== undefined ? { leaseId: String(opts.lease).trim() } : {}),
        ...(opts.hintUrl !== undefined ? { hintUrl: String(opts.hintUrl).trim() } : {}),
        ...(opts.checkUrl !== undefined ? { checkUrl: String(opts.checkUrl).trim() } : {}),
        ...(opts.loginPattern !== undefined ? { loginUrlPattern: String(opts.loginPattern) } : {}),
        ...(handoffKind !== undefined ? { handoffKind } : {}),
        ...(launchMode !== undefined ? { launchMode } : {}),
        ...(opts.autoResumeOnClear ? { autoResumeOnClear: true } : {}),
      };
      const parsed = BrowserTakeoverRequestInputSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser takeover request options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.hintUrl) {
        assertHttpOrHttpsUrl(parsed.data.hintUrl, "browser takeover request --hint-url");
      }
      if (parsed.data.checkUrl) {
        assertHttpOrHttpsUrl(parsed.data.checkUrl, "browser takeover request --check-url");
      }
      printOut(
        await hubApi("/api/v1/browser/takeovers", {
          method: "POST",
          body: JSON.stringify({
            sessionId,
            ...parsed.data,
          }),
        }),
        g.json,
      );
    });
  browserTakeoversCmd
    .command("list")
    .description("List browser human-takeover requests (defaults to open takeovers)")
    .option(
      "--status <status>",
      `Status filter: ${browserTakeoverStatusFilters.join("|")}`,
      "open",
    )
    .option("--session <sessionId>", "Filter by session ID")
    .option("--node <nodeId>", "Filter by node ID")
    .option("--profile <profileId>", "Filter by browser profile ID")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const status = String(opts.status ?? "open").trim();
      if (!(browserTakeoverStatusFilters as readonly string[]).includes(status)) {
        throw new Error(
          `Invalid --status "${opts.status}": must be one of ${browserTakeoverStatusFilters.join(", ")}.`,
        );
      }
      const qs = new URLSearchParams();
      qs.set("status", status);
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      if (opts.node) qs.set("nodeId", String(opts.node).trim());
      if (opts.profile) qs.set("profileId", String(opts.profile).trim());
      printOut(await hubApi(`/api/v1/browser/takeovers?${qs.toString()}`), g.json);
    });
  browserTakeoversCmd
    .command("complete <takeoverId>")
    .description("Complete a human takeover and hand control back so Hub auto-resumes the Bot")
    .option("--probe", "Run an in-place SSO health probe before resuming the Bot", false)
    .option("--check-url <url>", "Optional http(s) URL to probe for SSO health")
    .option("--login-pattern <regex>", "Optional URL substring/regex indicating expired login")
    .option("--note <text>", "Optional resolution note passed to the resumed Bot turn")
    .action(async (takeoverId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        ...(opts.probe ? { runSsoProbe: true } : {}),
        ...(opts.checkUrl !== undefined ? { checkUrl: String(opts.checkUrl).trim() } : {}),
        ...(opts.loginPattern !== undefined ? { loginUrlPattern: String(opts.loginPattern) } : {}),
        ...(opts.note !== undefined ? { note: String(opts.note) } : {}),
      };
      const { BrowserTakeoverCompleteInputSchema } = await import("@nous/protocol");
      const parsed = BrowserTakeoverCompleteInputSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser takeover complete options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.checkUrl) {
        assertHttpOrHttpsUrl(parsed.data.checkUrl, "browser takeover complete --check-url");
      }
      printOut(
        await hubApi(`/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/complete`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserTakeoversCmd
    .command("cancel <takeoverId>")
    .description("Cancel an open human takeover request")
    .option("--reason <text>", "Optional cancellation reason")
    .action(async (takeoverId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        ...(opts.reason !== undefined ? { reason: String(opts.reason) } : {}),
      };
      const { BrowserTakeoverCancelInputSchema } = await import("@nous/protocol");
      const parsed = BrowserTakeoverCancelInputSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser takeover cancel options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/cancel`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("profiles")
    .description("List browser profiles, active leases, stream status, and cached SSO health on a node")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--include-size", "Compute on-disk profile directory sizes in bytes", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveBrowserNodeId(opts.node);
      const qs = opts.includeSize ? "?includeSize=true" : "";
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles${qs}`),
        g.json,
      );
    });
  const listBrowserTabs = async (opts: { node?: string; profile?: string }) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    const profileId = opts.profile?.trim();
    if (!profileId) {
      throw new Error("Missing required option '--profile <profileId>'.");
    }
    const nodeId = await resolveBrowserNodeId(opts.node);
    printOut(
      await hubApi(
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles/${encodeURIComponent(profileId)}/tabs`,
      ),
      g.json,
    );
  };
  const browserTabsCmd = browserCmd
    .command("tabs")
    .description("List, focus, or close live tabs for a browser profile without cold-launching an idle Chrome daemon")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .action(async (opts) => {
      await listBrowserTabs(opts);
    });
  browserTabsCmd
    .command("list")
    .description("List live tabs for a browser profile without cold-launching an idle Chrome daemon")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .action(async (opts) => {
      const parentOpts = browserTabsCmd.opts<{ node?: string; profile?: string }>();
      await listBrowserTabs({
        node: opts.node ?? parentOpts.node,
        profile: opts.profile ?? parentOpts.profile,
      });
    });
  browserTabsCmd
    .command("focus")
    .description("Focus a specific live tab in a browser profile by tabId or label")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .requiredOption("--target <tabId|label>", "Tab ID or label to focus")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = browserTabsCmd.opts<{ node?: string; profile?: string }>();
      const profileId = (opts.profile ?? parentOpts.profile)?.trim();
      if (!profileId) {
        throw new Error("Missing required option '--profile <profileId>'.");
      }
      const { BrowserFocusTabParamsSchema } = await import("@nous/protocol");
      const parsed = BrowserFocusTabParamsSchema.safeParse({
        profileId,
        target: String(opts.target).trim(),
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser tabs focus options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveBrowserNodeId(opts.node ?? parentOpts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/tabs/focus`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserTabsCmd
    .command("close")
    .description("Close a specific live tab in a browser profile by tabId or label")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .option("--profile <profileId>", "Browser profile ID")
    .requiredOption("--target <tabId|label>", "Tab ID or label to close")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = browserTabsCmd.opts<{ node?: string; profile?: string }>();
      const profileId = (opts.profile ?? parentOpts.profile)?.trim();
      if (!profileId) {
        throw new Error("Missing required option '--profile <profileId>'.");
      }
      const { BrowserCloseTabParamsSchema } = await import("@nous/protocol");
      const parsed = BrowserCloseTabParamsSchema.safeParse({
        profileId,
        target: String(opts.target).trim(),
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser tabs close options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveBrowserNodeId(opts.node ?? parentOpts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/tabs/close`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("navigate")
    .description("Navigate the active or leased tab in a browser profile (open|back|forward|reload)")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .requiredOption("--profile <profileId>", "Browser profile ID")
    .requiredOption("--action <action>", BROWSER_NAVIGATE_ACTIONS_DESC)
    .option("--url <url>", "Target http(s) URL (required when --action open)")
    .option("--lease <leaseId>", "Optional active lease ID to navigate")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPayload: Record<string, unknown> = {
        profileId: String(opts.profile).trim(),
        action: opts.action,
        ...(opts.url !== undefined ? { url: String(opts.url).trim() } : {}),
        ...(opts.lease !== undefined ? { leaseId: String(opts.lease).trim() } : {}),
      };
      const { BrowserNavigateParamsSchema } = await import("@nous/protocol");
      const parsed = BrowserNavigateParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser navigate options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.url) {
        assertHttpOrHttpsUrl(parsed.data.url, "browser navigate --url");
      }
      const nodeId = await resolveBrowserNodeId(opts.node);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/navigate`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
  browserCmd
    .command("escalate")
    .description("Hot-escalate a browser profile to headed mode while preserving cookies/tabs and optional window focus")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .requiredOption("--profile <profileId>", "Browser profile ID")
    .option("--lease <leaseId>", "Optional active lease ID to focus/preserve")
    .option("--input-mode <mode>", `Optional input pacing mode: ${BROWSER_INPUT_MODES_DESC}`)
    .option("--focus-window", "Bring the escalated native browser window to the foreground", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const { BrowserEscalateModeParamsSchema, BrowserInputModeSchema } = await import(
        "@nous/protocol"
      );
      let inputMode: "instant" | "smooth" | "human" | undefined;
      if (opts.inputMode !== undefined) {
        const parsedInput = BrowserInputModeSchema.safeParse(String(opts.inputMode).trim());
        if (!parsedInput.success) {
          throw new Error(
            `Invalid --input-mode "${opts.inputMode}": must be one of ${BrowserInputModeSchema.options.join(", ")}.`,
          );
        }
        inputMode = parsedInput.data;
      }
      const profileId = String(opts.profile).trim();
      const bodyPayload: Record<string, unknown> = {
        targetMode: "headed",
        ...(opts.lease !== undefined ? { leaseId: String(opts.lease).trim() } : {}),
        ...(inputMode !== undefined ? { inputMode } : {}),
        ...(opts.focusWindow ? { focusWindow: true } : {}),
      };
      const parsed = BrowserEscalateModeParamsSchema.safeParse({
        profileId,
        ...bodyPayload,
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser escalate options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveBrowserNodeId(opts.node);
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles/${encodeURIComponent(parsed.data.profileId)}/escalate`,
          {
            method: "POST",
            body: JSON.stringify(bodyPayload),
          },
        ),
        g.json,
      );
    });
  browserCmd
    .command("focus-window")
    .description("Bring the native headed or attached browser window (and optional leased tab) to the foreground")
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .requiredOption("--profile <profileId>", "Browser profile ID")
    .option("--lease <leaseId>", "Optional active lease ID whose tab should also be brought to front")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const { BrowserFocusWindowParamsSchema } = await import("@nous/protocol");
      const profileId = String(opts.profile).trim();
      const bodyPayload: Record<string, unknown> = {
        ...(opts.lease !== undefined ? { leaseId: String(opts.lease).trim() } : {}),
      };
      const parsed = BrowserFocusWindowParamsSchema.safeParse({
        profileId,
        ...bodyPayload,
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser focus-window options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const nodeId = await resolveBrowserNodeId(opts.node);
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/profiles/${encodeURIComponent(parsed.data.profileId)}/focus-window`,
          {
            method: "POST",
            body: JSON.stringify(bodyPayload),
          },
        ),
        g.json,
      );
    });
  browserCmd
    .command("lease")
    .description("Acquire a persistent profile tab lease or stateless --ephemeral domain-contained browser session")
    .requiredOption("--node <nodeId>")
    .requiredOption("--profile <profileId>")
    .requiredOption("--session <sessionId>")
    .option("--url <url>", "Initial URL to open")
    .option("--allowed-domains <domains...>", "Optional domain allowlist")
    .option(
      "--ephemeral",
      "Launch a stateless ephemeral browser session (enables strict native --allowed-domains containment without --profile)",
      false,
    )
    .option(
      "--include-initial-snapshot",
      "Return initial interactive accessibility snapshot (`snapshot -i`) alongside the lease in 1 RPC",
      false,
    )
    .option("--launch-mode <mode>", `Browser launch mode: ${BROWSER_LAUNCH_MODES_DESC}`)
    .option("--input-mode <mode>", `Browser input pacing mode: ${BROWSER_INPUT_MODES_DESC}`)
    .option(
      "--auto-escalate-headed",
      "Automatically escalate headless profile to headed when an anti-bot challenge is detected",
      false,
    )
    .option(
      "--cdp-url <url>",
      "Optional loopback CDP URL (http:// or ws:// on localhost/127.0.0.1/::1) for --launch-mode attach",
    )
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const {
        BrowserInputModeSchema,
        BrowserLaunchModeSchema,
        BrowserLeaseRequestSchema,
      } = await import("@nous/protocol");
      let launchMode: "headless" | "headed" | "attach" | undefined;
      if (opts.launchMode !== undefined) {
        const parsedLaunch = BrowserLaunchModeSchema.safeParse(String(opts.launchMode).trim());
        if (!parsedLaunch.success) {
          throw new Error(
            `Invalid --launch-mode "${opts.launchMode}": must be one of ${BrowserLaunchModeSchema.options.join(", ")}.`,
          );
        }
        launchMode = parsedLaunch.data;
      }
      let inputMode: "instant" | "smooth" | "human" | undefined;
      if (opts.inputMode !== undefined) {
        const parsedInput = BrowserInputModeSchema.safeParse(String(opts.inputMode).trim());
        if (!parsedInput.success) {
          throw new Error(
            `Invalid --input-mode "${opts.inputMode}": must be one of ${BrowserInputModeSchema.options.join(", ")}.`,
          );
        }
        inputMode = parsedInput.data;
      }
      const cdpUrl =
        opts.cdpUrl !== undefined ? assertLoopbackCdpUrlOption(String(opts.cdpUrl)) : undefined;
      if (launchMode === "attach" && opts.ephemeral) {
        throw new Error(
          "Invalid browser lease options: cannot combine --launch-mode attach with --ephemeral.",
        );
      }
      const allowedDomains = Array.isArray(opts.allowedDomains)
        ? opts.allowedDomains
            .flatMap((d: string) => d.split(","))
            .map((d: string) => d.trim())
            .filter(Boolean)
        : [];
      const payload: BrowserLeaseRequest = {
        profileId: opts.profile,
        sessionId: opts.session,
        ...(opts.url ? { initialUrl: opts.url } : {}),
        allowedDomains,
        ...(opts.ephemeral ? { ephemeral: true } : {}),
        ...(opts.includeInitialSnapshot ? { includeInitialSnapshot: true } : {}),
        ...(launchMode !== undefined ? { launchMode } : {}),
        ...(inputMode !== undefined ? { inputMode } : {}),
        ...(opts.autoEscalateHeaded ? { autoEscalateHeaded: true } : {}),
        ...(cdpUrl !== undefined ? { cdpUrl } : {}),
      };
      const parsed = BrowserLeaseRequestSchema.safeParse(payload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser lease options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/lease`, {
          method: "POST",
          body: JSON.stringify(payload),
        }),
        g.json,
      );
    });
  browserCmd
    .command("action")
    .description("Execute one of the 26 structured browser actions (including controlled download, sandboxed script, and read-only extract) on an active tab lease")
    .requiredOption("--node <nodeId>")
    .requiredOption("--lease <leaseId>")
    .requiredOption("--action <action>", BROWSER_ACTION_NAMES_DESC)
    .option("--target <target>", "URL, @ref, CSS selector, key name, frame target, download trigger, or wait target")
    .option("--value <value>", "Text value for fill, insert_text, select, press, dialog, or wait")
    .option("--selector <selector>", "Optional CSS selector scope (for snapshot -s or scroll --selector)")
    .option("--direction <direction>", "Scroll direction: up|down|left|right")
    .option("--amount <px>", "Scroll amount in pixels (1..20000)")
    .option("--by <mode>", "Select match mode: value|label")
    .option("--files <paths>", "File path(s) to upload (comma-separated or repeatable; max 10)", collectBrowserFiles)
    .option("--save-path <path>", "Optional validated local destination file path on the Node (for --action download)")
    .option("--no-materialize-artifact", "Skip uploading downloaded file to Hub ArtifactStore (for --action download)")
    .option("--max-bytes <bytes>", "Maximum downloaded file size in bytes (1..52428800; for --action download)")
    .option("--wait-mode <mode>", "Wait mode: selector|text|url|load")
    .option("--wait-state <state>", "Wait selector state: visible|hidden|attached|detached")
    .option("--load-state <state>", "Wait load state: domcontentloaded|load|networkidle")
    .option("--timeout-ms <ms>", "Timeout in milliseconds (1..30000 standard; 1..60000 script; 1..180000 wait/download)")
    .option("--dialog-action <action>", "Dialog action: status|accept|dismiss")
    .option("--filter <pattern>", "URL substring filter for network requests")
    .option("--limit <n>", "Maximum entries to return for network requests (1..50)")
    .option("--clear", "Clear buffered errors, console messages, or network requests", false)
    .option("--full-page", "Capture full-page screenshot", false)
    .option("--annotate", "Annotate interactive elements on screenshot", false)
    .option("--delta", "Return delta snapshot diff", false)
    .option("--no-observe", "Disable --observe error collection")
    .option("--script <codeOrAtFile>", "Sandboxed JS script code (or @path/to/script.js) for --action script")
    .option("--script-stdin", "Read sandboxed JS script from stdin for --action script", false)
    .option("--max-ops <n>", "Maximum page.* operations for --action script (1..80)")
    .option("--final-observe <mode>", "Observation appended after --action script: delta_snapshot|snapshot|url|none")
    .option("--extract-selector <css>", "CSS selector for --action extract")
    .option("--extract-fields <csv>", "Comma-separated fields for --action extract: text,href,value,ariaLabel,title,role")
    .option("--extract-limit <n>", "Maximum rows to extract for --action extract (1..100)")
    .option("--extract-max-field-chars <n>", "Maximum chars per extracted field (16..2000)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      let scriptSource: string | undefined;
      if (opts.scriptStdin && opts.script !== undefined) {
        throw new Error("Cannot combine --script and --script-stdin; pass only one.");
      }
      if (opts.scriptStdin) {
        scriptSource = await readUtf8Stdin();
      } else if (opts.script !== undefined) {
        const rawScript = String(opts.script);
        if (rawScript.startsWith("@") && rawScript.length > 1) {
          scriptSource = readFileSync(rawScript.slice(1), "utf-8");
        } else {
          scriptSource = rawScript;
        }
      }

      let extractSpec: Record<string, unknown> | undefined;
      const extractSelector =
        opts.extractSelector !== undefined
          ? String(opts.extractSelector)
          : opts.action === "extract" && opts.selector !== undefined
            ? String(opts.selector)
            : undefined;
      if (
        extractSelector !== undefined ||
        opts.extractFields !== undefined ||
        opts.extractLimit !== undefined ||
        opts.extractMaxFieldChars !== undefined
      ) {
        const fields =
          opts.extractFields !== undefined
            ? String(opts.extractFields)
                .split(",")
                .map((f) => f.trim())
                .filter(Boolean)
            : undefined;
        extractSpec = {
          ...(extractSelector !== undefined ? { selector: extractSelector } : {}),
          ...(fields !== undefined ? { fields } : {}),
          ...(opts.extractLimit !== undefined
            ? { limit: parseBoundedIntOption(opts.extractLimit, "--extract-limit", 1, 100) }
            : {}),
          ...(opts.extractMaxFieldChars !== undefined
            ? {
                maxFieldChars: parseBoundedIntOption(
                  opts.extractMaxFieldChars,
                  "--extract-max-field-chars",
                  16,
                  2000,
                ),
              }
            : {}),
        };
      }

      const maxTimeout =
        opts.action === "download" || opts.action === "wait"
          ? 180_000
          : opts.action === "script"
            ? 60_000
            : 30_000;
      const rawPayload: Record<string, unknown> = {
        leaseId: opts.lease,
        action: opts.action,
        ...(opts.target !== undefined ? { target: opts.target } : {}),
        ...(opts.value !== undefined ? { value: opts.value } : {}),
        delta: Boolean(opts.delta),
        observe: opts.observe,
        ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
        ...(opts.direction !== undefined ? { direction: opts.direction } : {}),
        ...(opts.amount !== undefined
          ? { amount: parseBoundedIntOption(opts.amount, "--amount", 1, 20_000) }
          : {}),
        ...(opts.by !== undefined ? { by: opts.by } : {}),
        ...(opts.files !== undefined ? { files: opts.files } : {}),
        ...(opts.savePath !== undefined ? { savePath: String(opts.savePath) } : {}),
        ...(opts.materializeArtifact === false ? { materializeArtifact: false } : {}),
        ...(opts.maxBytes !== undefined
          ? { maxBytes: parseBoundedIntOption(opts.maxBytes, "--max-bytes", 1, 50 * 1024 * 1024) }
          : {}),
        ...(opts.waitMode !== undefined ? { waitMode: opts.waitMode } : {}),
        ...(opts.waitState !== undefined ? { waitState: opts.waitState } : {}),
        ...(opts.loadState !== undefined ? { loadState: opts.loadState } : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1, maxTimeout) }
          : {}),
        ...(opts.dialogAction !== undefined ? { dialogAction: opts.dialogAction } : {}),
        ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
        ...(opts.limit !== undefined
          ? { limit: parseBoundedIntOption(opts.limit, "--limit", 1, 50) }
          : {}),
        ...(opts.clear ? { clear: true } : {}),
        ...(opts.fullPage ? { fullPage: true } : {}),
        ...(opts.annotate ? { annotate: true } : {}),
        ...(scriptSource !== undefined ? { script: scriptSource } : {}),
        ...(opts.maxOps !== undefined
          ? { maxOps: parseBoundedIntOption(opts.maxOps, "--max-ops", 1, 80) }
          : {}),
        ...(opts.finalObserve !== undefined ? { finalObserve: opts.finalObserve } : {}),
        ...(extractSpec !== undefined ? { extract: extractSpec } : {}),
      };
      const { BrowserActionParamsSchema } = await import("@nous/protocol");
      const parsed = BrowserActionParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser action options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      if (parsed.data.action === "script" && (!parsed.data.script || !parsed.data.script.trim())) {
        throw new Error(
          "Invalid browser action options: --action script requires --script <code|@file> or --script-stdin",
        );
      }
      if (parsed.data.action === "extract" && !parsed.data.extract?.selector) {
        throw new Error(
          "Invalid browser action options: --action extract requires --extract-selector <css>",
        );
      }
      const httpTimeoutMs =
        parsed.data.action === "download"
          ? Math.max(90_000, (parsed.data.timeoutMs ?? 60_000) + 30_000)
          : parsed.data.action === "wait"
            ? Math.max(60_000, (parsed.data.timeoutMs ?? 10_000) + 30_000)
            : parsed.data.action === "script"
              ? 90_000
              : undefined;
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/action`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
          ...(httpTimeoutMs !== undefined ? { signal: AbortSignal.timeout(httpTimeoutMs) } : {}),
        }),
        g.json,
      );
    });
  browserCmd
    .command("download")
    .description(
      "Capture a controlled browser file download into an isolated lease temp dir and materialize into Hub ArtifactStore",
    )
    .option("--node <nodeId>", "Target node ID (auto-selected when a single online node is connected)")
    .requiredOption("--lease <leaseId>", "Active browser tab lease ID")
    .option("--target <locator>", "Optional locator/@ref to click to trigger download (omit to wait for active/upcoming download)")
    .option("--save-path <path>", "Optional validated local destination file path on the Node")
    .option("--no-materialize-artifact", "Skip uploading downloaded file to Hub ArtifactStore")
    .option("--max-bytes <bytes>", "Maximum downloaded file size in bytes (1..52428800)")
    .option("--timeout-ms <ms>", "Download wait timeout in milliseconds (1..180000, default 60000)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const nodeId = await resolveBrowserNodeId(opts.node);
      const rawPayload: Record<string, unknown> = {
        leaseId: opts.lease,
        action: "download",
        ...(opts.target !== undefined ? { target: String(opts.target) } : {}),
        ...(opts.savePath !== undefined ? { savePath: String(opts.savePath) } : {}),
        ...(opts.materializeArtifact === false ? { materializeArtifact: false } : {}),
        ...(opts.maxBytes !== undefined
          ? { maxBytes: parseBoundedIntOption(opts.maxBytes, "--max-bytes", 1, 50 * 1024 * 1024) }
          : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1, 180_000) }
          : {}),
      };
      const { BrowserActionParamsSchema } = await import("@nous/protocol");
      const parsed = BrowserActionParamsSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new Error(
          `Invalid browser download options: ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const httpTimeoutMs = Math.max(90_000, (parsed.data.timeoutMs ?? 60_000) + 30_000);
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/action`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
          signal: AbortSignal.timeout(httpTimeoutMs),
        }),
        g.json,
      );
    });
  browserCmd
    .command("release")
    .requiredOption("--node <nodeId>")
    .requiredOption("--lease <leaseId>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/lease/${encodeURIComponent(opts.lease)}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });
  browserCmd
    .command("sso-probe")
    .requiredOption("--node <nodeId>")
    .requiredOption("--profile <profileId>")
    .requiredOption("--url <checkUrl>")
    .option("--login-pattern <pattern>", "URL substring/regex indicating expired login", "/login")
    .option("--expected-selector <selector>", "Optional selector/text expected when authenticated")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/nodes/${encodeURIComponent(opts.node)}/browser/sso-probe`, {
          method: "POST",
          body: JSON.stringify({
            profileId: opts.profile,
            checkUrl: opts.url,
            loginUrlPattern: opts.loginPattern,
            ...(opts.expectedSelector ? { expectedSelector: opts.expectedSelector } : {}),
          }),
        }),
        g.json,
      );
    });

  // ---------- Browser Automation PR-3: Compiled 0-LLM Deterministic Browser Flows ----------
  const browserFlowCmd = browserCmd
    .command("flow")
    .alias("flows")
    .description(
      "Manage, compile, replay (0-LLM over CDP), and single-step self-heal compiled BrowserFlows",
    );

  const parseInputsJsonOpt = (raw: unknown): Record<string, string | number | boolean> | undefined => {
    if (raw === undefined) return undefined;
    const str = String(raw).trim();
    if (!str) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(str);
    } catch (err) {
      throw new Error(
        `Invalid --inputs-json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid --inputs-json: must be a JSON object");
    }
    return parsed as Record<string, string | number | boolean>;
  };

  const collectLocators = (value: string, prev: string[] = []): string[] => {
    const trimmed = value.trim();
    if (!trimmed) return prev;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          return [...prev, ...parsed.map((item) => String(item).trim()).filter(Boolean)];
        }
      } catch {
        // CSS attribute selector like `[data-testid="submit-v2"]` — keep literal
      }
    }
    return [...prev, trimmed];
  };

  browserFlowCmd
    .command("list")
    .description("List compiled BrowserFlows stored in the private Knowledge repository")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/browser/flows"), g.json);
    });

  browserFlowCmd
    .command("get <slug>")
    .description("Get a compiled BrowserFlow definition by slug")
    .action(async (slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/browser/flows/${encodeURIComponent(slug)}`), g.json);
    });

  browserFlowCmd
    .command("save")
    .description("Save/upsert a BrowserFlow JSON file into the private Knowledge repository")
    .requiredOption("--file <jsonPath>", "Path to BrowserFlow JSON file")
    .option("--commit-message <msg>", "Optional Knowledge Git commit message")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const raw = readFileSync(String(opts.file), "utf-8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const payload = opts.commitMessage
        ? { flow: parsed, commitMessage: String(opts.commitMessage) }
        : parsed;
      printOut(
        await hubApi("/api/v1/browser/flows", {
          method: "POST",
          body: JSON.stringify(payload),
        }),
        g.json,
      );
    });

  browserFlowCmd
    .command("compile")
    .description("Compile a lease's recorded trajectory (or --file draftSteps) into a stable BrowserFlow")
    .requiredOption("--slug <slug>", "Target flow slug (lowercase alphanumeric + hyphens)")
    .requiredOption("--name <name>", "Human-readable flow name")
    .requiredOption("--lease <leaseId>", "Active browser lease ID with recorded trajectory")
    .option("--node <nodeId>", "Optional target node ID (inferred from tracked lease if omitted)")
    .option("--description <text>", "Optional flow description")
    .option("--allowed-domains <domains...>", "Optional domain allowlist")
    .option("--tags <csv>", "Optional comma-separated tags")
    .option("--save", "Immediately persist the compiled flow into KnowledgeRepo", false)
    .option("--commit-message <msg>", "Optional commit message when --save is set")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const allowedDomains = Array.isArray(opts.allowedDomains)
        ? opts.allowedDomains
            .flatMap((d: string) => d.split(","))
            .map((d: string) => d.trim())
            .filter(Boolean)
        : undefined;
      const tags =
        opts.tags !== undefined
          ? String(opts.tags)
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
      const payload: Record<string, unknown> = {
        leaseId: String(opts.lease).trim(),
        slug: String(opts.slug).trim(),
        name: String(opts.name).trim(),
        ...(opts.node ? { nodeId: String(opts.node).trim() } : {}),
        ...(opts.description !== undefined ? { description: String(opts.description) } : {}),
        ...(allowedDomains && allowedDomains.length > 0 ? { allowedDomains } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(opts.save ? { save: true } : {}),
        ...(opts.commitMessage ? { commitMessage: String(opts.commitMessage) } : {}),
      };
      printOut(
        await hubApi("/api/v1/browser/flows/compile", {
          method: "POST",
          body: JSON.stringify(payload),
        }),
        g.json,
      );
    });

  browserFlowCmd
    .command("run <slug>")
    .description("Replay a compiled BrowserFlow deterministically (0 LLM turns over CDP hot channel)")
    .option("--lease <leaseId>", "Existing browser lease ID to replay on")
    .option("--profile <profileId>", "Browser profile ID (used with --node when --lease is omitted)")
    .option("--node <nodeId>", "Target node ID")
    .option("--session <sessionId>", "Optional session ID when acquiring a new lease")
    .option("--inputs-json <json>", "JSON object of runtime input values")
    .option("--start-step <n>", "0-based step index to start/resume replay from")
    .option("--timeout-ms <ms>", "Total flow timeout in milliseconds (1..120000)")
    .option("--final-observe <mode>", "Post-flow observation: none|url|snapshot|delta_snapshot")
    .option("--ephemeral", "Acquire an ephemeral isolated lease when --lease is omitted", false)
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const inputs = parseInputsJsonOpt(opts.inputsJson);
      const nodeId =
        opts.node !== undefined
          ? String(opts.node).trim()
          : !opts.lease && opts.profile
            ? await resolveBrowserNodeId(undefined)
            : undefined;
      const payload: Record<string, unknown> = {
        ...(opts.lease ? { leaseId: String(opts.lease).trim() } : {}),
        ...(opts.profile ? { profileId: String(opts.profile).trim() } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(opts.session ? { sessionId: String(opts.session).trim() } : {}),
        ...(inputs !== undefined ? { inputs } : {}),
        ...(opts.startStep !== undefined
          ? { startStepIndex: parseBoundedIntOption(opts.startStep, "--start-step", 0, 59) }
          : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1, 120_000) }
          : {}),
        ...(opts.finalObserve !== undefined ? { finalObserve: String(opts.finalObserve) } : {}),
        ...(opts.ephemeral ? { ephemeral: true } : {}),
      };
      printOut(
        await hubApi(`/api/v1/browser/flows/${encodeURIComponent(slug)}/run`, {
          method: "POST",
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(135_000),
        }),
        g.json,
      );
    });

  browserFlowCmd
    .command("heal <slug>")
    .description("Patch a drifted step's locators, bump flow version & selfHealCount, and optionally replay remaining steps")
    .requiredOption("--step-index <n>", "0-based failed step index to patch")
    .requiredOption(
      "--locators <locator>",
      "Replacement stable locator (repeatable or JSON array; @eN refs forbidden)",
      collectLocators,
      [],
    )
    .option("--replay-remaining", "Immediately resume replay from --step-index on the active lease", false)
    .option("--lease <leaseId>", "Active browser lease ID for --replay-remaining")
    .option("--profile <profileId>", "Browser profile ID for --replay-remaining")
    .option("--node <nodeId>", "Target node ID for --replay-remaining")
    .option("--inputs-json <json>", "JSON object of runtime input values for --replay-remaining")
    .option("--timeout-ms <ms>", "Total flow timeout in milliseconds (1..120000)")
    .option("--final-observe <mode>", "Post-flow observation: none|url|snapshot|delta_snapshot")
    .option("--commit-message <msg>", "Optional Knowledge Git commit message")
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const stepIndex = parseBoundedIntOption(opts.stepIndex, "--step-index", 0, 59);
      const newLocators = Array.isArray(opts.locators) ? opts.locators : [];
      if (newLocators.length === 0) {
        throw new Error("Invalid browser flow heal options: at least one --locators value is required");
      }
      const inputs = parseInputsJsonOpt(opts.inputsJson);
      const payload: Record<string, unknown> = {
        stepIndex,
        newLocators,
        replayRemaining: Boolean(opts.replayRemaining),
        ...(opts.lease ? { leaseId: String(opts.lease).trim() } : {}),
        ...(opts.profile ? { profileId: String(opts.profile).trim() } : {}),
        ...(opts.node ? { nodeId: String(opts.node).trim() } : {}),
        ...(inputs !== undefined ? { inputs } : {}),
        ...(opts.timeoutMs !== undefined
          ? { timeoutMs: parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1, 120_000) }
          : {}),
        ...(opts.finalObserve !== undefined ? { finalObserve: String(opts.finalObserve) } : {}),
        ...(opts.commitMessage ? { commitMessage: String(opts.commitMessage) } : {}),
      };
      printOut(
        await hubApi(`/api/v1/browser/flows/${encodeURIComponent(slug)}/heal`, {
          method: "POST",
          body: JSON.stringify(payload),
          ...(opts.replayRemaining ? { signal: AbortSignal.timeout(135_000) } : {}),
        }),
        g.json,
      );
    });

  browserFlowCmd
    .command("delete <slug>")
    .description("Delete a compiled BrowserFlow from the private Knowledge repository")
    .action(async (slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/browser/flows/${encodeURIComponent(slug)}`, {
          method: "DELETE",
        }),
        g.json,
      );
    });
}
