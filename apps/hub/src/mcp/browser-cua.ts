import { sanitizeTakeoverUrl } from "@nous/channel-sdk";
import { assertNoSecrets, redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  BrowserActionNameSchema,
  BrowserActionParamsSchema,
  BrowserChallengeInfoSchema,
  BrowserFlowCompileParamsSchema,
  BrowserFlowHealParamsSchema,
  BrowserFlowRunParamsSchema,
  BrowserFlowSchema,
  BrowserInputModeSchema,
  BrowserLaunchModeSchema,
  BrowserLeaseRequestSchema,
  BrowserSsoProbeParamsSchema,
  BrowserTakeoverRequestInputSchema,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  MAX_BROWSER_DOWNLOAD_BYTES,
  MAX_BROWSER_LONG_ACTION_TIMEOUT_MS,
  type ArtifactRef,
  type BrowserActionParams,
  type BrowserChallengeInfo,
  type BrowserFlow,
  type BrowserFlowRunResult,
  type BrowserLaunchMode,
  type BrowserTakeoverHandoffKind,
} from "@nous/protocol";
import {
  BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
  BROWSER_TAKEOVER_REQUEST_INSTRUCTION,
} from "../browser-takeover-helpers.js";
import type { HubContext } from "../context.js";
import {
  buildMcpImageToolResult,
  createMcpRichToolResult,
  MCP_INLINE_IMAGE_MAX_BYTES,
  type McpImageContentBlock,
} from "../controlled-tools.js";
import {
  BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
  MAX_LEASES_PER_SESSION,
  normalizeBrowserAllowedDomains,
  STALE_BROWSER_LEASE_RE,
  unwrapAcquiredBrowserLease,
  type TrackedBrowserLease,
} from "../utils/browser-lease-registry.js";

/**
 * Registers the 7 `browser` MCP tools:
 * - `nous_browser_open`
 * - `nous_browser_act`
 * - `nous_browser_inspect`
 * - `nous_browser_sso_probe`
 * - `nous_browser_close`
 * - `nous_browser_request_takeover`
 * - `nous_browser_flow`
 */
export function registerBrowserCuaMcpTools(ctx: HubContext): void {
  const resolveBrowserNodeId = (args: Record<string, unknown>, sessionId: string): string => {
    const sess = ctx.orchestrator.getSession(sessionId);
    const explicit =
      typeof args.nodeId === "string" && args.nodeId.trim().length > 0 ? args.nodeId.trim() : "";
    const targetNodeId = explicit || sess?.nodeId || "";
    if (!targetNodeId) {
      throw new Error("NODE_REQUIRED: Unable to determine target nodeId for browser tool");
    }
    return targetNodeId;
  };

  // 1. L1: Open URL in a managed browser tab lease (reuses matching lease or acquires up to MAX_LEASES_PER_SESSION)
  ctx.tools.registerTool(
    {
      name: "nous_browser_open",
      description:
        "Open a URL in a session-scoped browser tab lease on a Node (defaults to caller session's Node), reusing an identical (nodeId, profileId, allowedDomains, ephemeral) lease when present, and return an interactive accessibility snapshot (`snapshot -i`).",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          profileId: {
            type: "string",
            description: "Persistent browser profile ID (e.g. 'work-sso', 'default')",
          },
          url: { type: "string", description: "Target http(s) URL to open" },
          allowedDomains: {
            type: "array",
            items: { type: "string" },
            description: "Optional domain allowlist enforced for this browser lease",
          },
          ephemeral: {
            type: "boolean",
            description:
              "When true, use an isolated non-persistent session with strict native domain containment",
          },
          launchMode: {
            type: "string",
            enum: ["headless", "headed", "attach"],
            description:
              "Browser launch mode: 'headless' (default), 'headed' (visible native desktop window), or 'attach' (attach to an existing loopback CDP browser)",
          },
          inputMode: {
            type: "string",
            enum: ["instant", "smooth", "human"],
            description: "Pointer/typing pacing mode: 'instant' (default), 'smooth', or 'human'",
          },
          autoEscalateHeaded: {
            type: "boolean",
            description:
              "When true, automatically escalate from headless to headed if a bot challenge/WAF/CAPTCHA is detected on a GUI-capable node",
          },
          cdpUrl: {
            type: "string",
            description: "Loopback CDP WebSocket/HTTP URL for launchMode='attach'",
          },
        },
        required: ["profileId", "url"],
      },
    },
    async (args, toolCtx) => {
      const profileId = typeof args.profileId === "string" ? args.profileId.trim() : "";
      if (!profileId) {
        throw new Error("INVALID_ARGUMENT: `profileId` must be a non-empty string");
      }
      const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
      if (!rawUrl) {
        throw new Error("INVALID_ARGUMENT: `url` must be a non-empty URL string");
      }
      if (
        args.allowedDomains !== undefined &&
        (!Array.isArray(args.allowedDomains) ||
          args.allowedDomains.some((d) => typeof d !== "string"))
      ) {
        throw new Error("INVALID_ARGUMENT: `allowedDomains` must be an array of strings");
      }
      if (args.ephemeral !== undefined && typeof args.ephemeral !== "boolean") {
        throw new Error("INVALID_ARGUMENT: `ephemeral` must be a boolean");
      }
      if (args.autoEscalateHeaded !== undefined && typeof args.autoEscalateHeaded !== "boolean") {
        throw new Error("INVALID_ARGUMENT: `autoEscalateHeaded` must be a boolean");
      }
      const allowedDomains = normalizeBrowserAllowedDomains(
        args.allowedDomains as string[] | undefined,
      );
      const ephemeral = args.ephemeral === true;
      const leaseReq = BrowserLeaseRequestSchema.parse({
        profileId,
        sessionId: toolCtx.sessionId,
        initialUrl: rawUrl,
        allowedDomains,
        ...(ephemeral ? { ephemeral: true } : {}),
        ...(args.launchMode !== undefined ? { launchMode: args.launchMode } : {}),
        ...(args.inputMode !== undefined ? { inputMode: args.inputMode } : {}),
        ...(args.autoEscalateHeaded !== undefined
          ? { autoEscalateHeaded: args.autoEscalateHeaded }
          : {}),
        ...(typeof args.cdpUrl === "string" && args.cdpUrl.trim().length > 0
          ? { cdpUrl: args.cdpUrl.trim() }
          : {}),
        includeInitialSnapshot: true,
      });
      const targetNodeId = resolveBrowserNodeId(args, toolCtx.sessionId);

      let activeLease = ctx.browserLeases.findReusable({
        sessionId: toolCtx.sessionId,
        nodeId: targetNodeId,
        profileId: leaseReq.profileId,
        allowedDomains,
        ephemeral,
      });
      if (
        activeLease &&
        (leaseReq.cdpUrl !== undefined ||
          (leaseReq.launchMode === "attach" && activeLease.launchMode !== "attach") ||
          (leaseReq.launchMode === "headless" &&
            activeLease.launchMode !== undefined &&
            activeLease.launchMode !== "headless"))
      ) {
        activeLease = undefined;
      }

      if (activeLease) {
        const pausedEntry = ctx.pausedLeases.get(activeLease.leaseId);
        if (pausedEntry) {
          return {
            paused: true,
            takeoverId: pausedEntry.takeoverId,
            leaseId: activeLease.leaseId,
            nodeId: activeLease.nodeId,
            profileId: activeLease.profileId,
            mode: "async_handoff",
            instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
          };
        }
      }
      if (
        !ephemeral &&
        ctx.services.browser.getActiveInteractiveProfileLock(targetNodeId, leaseReq.profileId)
      ) {
        throw new Error(
          `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${leaseReq.profileId}" on node "${targetNodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
        );
      }

      let reused = false;
      let mergedInitialSnapshot: string | undefined;
      let stateSummary: Record<string, unknown> | undefined;
      let detectedChallenge: BrowserChallengeInfo | undefined;

      if (activeLease) {
        try {
          if (
            !ephemeral &&
            leaseReq.launchMode === "headed" &&
            (activeLease.launchMode ?? "headless") === "headless"
          ) {
            await ctx.services.browser.escalateBrowserProfileMode(targetNodeId, {
              profileId: leaseReq.profileId,
              leaseId: activeLease.leaseId,
              targetMode: "headed",
              ...(leaseReq.inputMode ? { inputMode: leaseReq.inputMode } : {}),
            });
          }
          const openParams = BrowserActionParamsSchema.parse({
            leaseId: activeLease.leaseId,
            action: "open",
            target: rawUrl,
            observe: false,
          });
          const openRaw = await ctx.nodeBridge.callNodeRpc<{
            stateSummary?: Record<string, unknown>;
          }>(targetNodeId, "browser.action", openParams, {
            timeoutMs: 45_000,
          });
          if (openRaw?.stateSummary && typeof openRaw.stateSummary === "object") {
            stateSummary = openRaw.stateSummary;
          }
          const summaryLaunch = BrowserLaunchModeSchema.safeParse(stateSummary?.launchMode);
          const summaryInput = BrowserInputModeSchema.safeParse(stateSummary?.inputMode);
          const summaryChallenge = BrowserChallengeInfoSchema.safeParse(stateSummary?.challenge);
          if (summaryChallenge.success && summaryChallenge.data.detected) {
            detectedChallenge = summaryChallenge.data;
          }
          ctx.browserLeases.touch(activeLease.leaseId, {
            url: rawUrl,
            ...(summaryLaunch.success ? { launchMode: summaryLaunch.data } : {}),
            ...(summaryInput.success ? { inputMode: summaryInput.data } : {}),
            challenge: detectedChallenge ?? null,
          });
          reused = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (STALE_BROWSER_LEASE_RE.test(msg)) {
            ctx.services.browser.stopAutoClearPollersForLease(activeLease.leaseId);
            ctx.browserLeases.delete(activeLease.leaseId);
            ctx.pausedLeases.delete(activeLease.leaseId);
            activeLease = undefined;
          } else {
            throw err;
          }
        }
      }

      if (!activeLease) {
        if (ctx.browserLeases.countBySession(toolCtx.sessionId) >= MAX_LEASES_PER_SESSION) {
          throw new Error(
            `BROWSER_LEASE_LIMIT_EXCEEDED: Session "${toolCtx.sessionId}" already holds ${MAX_LEASES_PER_SESSION} active browser leases (max ${MAX_LEASES_PER_SESSION}). Close an unused lease with nous_browser_close first.`,
          );
        }
        const acquiredRaw = await ctx.nodeBridge.callNodeRpc<unknown>(
          targetNodeId,
          "browser.acquire",
          leaseReq,
          { timeoutMs: 45_000 },
        );
        const acquired = unwrapAcquiredBrowserLease(acquiredRaw);
        if (!acquired) {
          throw new Error(
            "BROWSER_ACQUIRE_INVALID_RESPONSE: Node returned browser.acquire response without leaseId",
          );
        }
        if (acquiredRaw && typeof acquiredRaw === "object" && !Array.isArray(acquiredRaw)) {
          const rec = acquiredRaw as {
            initialSnapshot?: unknown;
            stateSummary?: unknown;
          };
          if (typeof rec.initialSnapshot === "string") {
            mergedInitialSnapshot = rec.initialSnapshot;
          }
          if (rec.stateSummary && typeof rec.stateSummary === "object" && !Array.isArray(rec.stateSummary)) {
            stateSummary = rec.stateSummary as Record<string, unknown>;
          }
        }
        const summaryLaunch = BrowserLaunchModeSchema.safeParse(stateSummary?.launchMode);
        const summaryInput = BrowserInputModeSchema.safeParse(stateSummary?.inputMode);
        const summaryChallenge = BrowserChallengeInfoSchema.safeParse(stateSummary?.challenge);
        const effectiveLaunchMode =
          acquired.launchMode ?? (summaryLaunch.success ? summaryLaunch.data : leaseReq.launchMode);
        const effectiveInputMode =
          acquired.inputMode ?? (summaryInput.success ? summaryInput.data : leaseReq.inputMode);
        const effectiveChallenge =
          acquired.challenge ?? (summaryChallenge.success ? summaryChallenge.data : undefined);
        if (effectiveChallenge?.detected) {
          detectedChallenge = effectiveChallenge;
        }
        activeLease = ctx.browserLeases.register({
          leaseId: acquired.leaseId,
          nodeId: targetNodeId,
          profileId: acquired.profileId ?? leaseReq.profileId,
          sessionId: toolCtx.sessionId,
          allowedDomains,
          ephemeral,
          lastUsedAt: Date.now(),
          source: "mcp",
          tabIndex: acquired.tabIndex,
          targetId: acquired.targetId,
          url: acquired.url ?? rawUrl,
          ...(effectiveLaunchMode ? { launchMode: effectiveLaunchMode } : {}),
          ...(effectiveInputMode ? { inputMode: effectiveInputMode } : {}),
          ...(effectiveChallenge ? { challenge: effectiveChallenge } : {}),
        });
      }

      let snapshot: string;
      if (mergedInitialSnapshot !== undefined) {
        snapshot = redactSecrets(mergedInitialSnapshot);
        ctx.browserLeases.touch(activeLease.leaseId);
      } else {
        const snapParams = BrowserActionParamsSchema.parse({
          leaseId: activeLease.leaseId,
          action: "snapshot",
          delta: false,
        });
        const snapRaw = await ctx.nodeBridge.callNodeRpc<{
          output?: string;
          stateSummary?: Record<string, unknown>;
        }>(targetNodeId, "browser.action", snapParams, { timeoutMs: 45_000 });
        if (!stateSummary && snapRaw?.stateSummary && typeof snapRaw.stateSummary === "object") {
          stateSummary = snapRaw.stateSummary;
        }
        const snapChallenge = BrowserChallengeInfoSchema.safeParse(
          snapRaw?.stateSummary?.challenge,
        );
        if (!detectedChallenge && snapChallenge.success && snapChallenge.data.detected) {
          detectedChallenge = snapChallenge.data;
        }
        ctx.browserLeases.touch(
          activeLease.leaseId,
          detectedChallenge ? { challenge: detectedChallenge } : undefined,
        );
        snapshot = typeof snapRaw?.output === "string" ? redactSecrets(snapRaw.output) : "";
      }

      const effectiveMode = activeLease.launchMode ?? "headless";
      let challengeGuidance: string | undefined;
      if (detectedChallenge?.detected) {
        const recommendedHandoff = detectedChallenge.recommendedHandoffKind ?? "native_window";
        if (effectiveMode === "headless") {
          challengeGuidance = `Bot verification / challenge detected (${detectedChallenge.kind ?? "unknown"}) while running in headless mode. Retry with launchMode: "headed" (or autoEscalateHeaded: true), or call nous_browser_request_takeover with handoffKind: "${recommendedHandoff}" (and autoResumeOnClear: true) so the human can clear it.`;
        } else {
          challengeGuidance = `Bot verification / challenge detected (${detectedChallenge.kind ?? "unknown"}) in ${effectiveMode} mode. Call nous_browser_request_takeover with handoffKind: "${recommendedHandoff}" and autoResumeOnClear: true so the human can clear it in the browser window.`;
        }
      }

      return {
        leaseId: activeLease.leaseId,
        nodeId: targetNodeId,
        profileId: activeLease.profileId,
        url: activeLease.url ?? rawUrl,
        reused,
        ...(activeLease.launchMode ? { launchMode: activeLease.launchMode } : {}),
        ...(activeLease.inputMode ? { inputMode: activeLease.inputMode } : {}),
        snapshot,
        ...(stateSummary ? { stateSummary } : {}),
        ...(detectedChallenge?.detected ? { challenge: detectedChallenge } : {}),
        ...(challengeGuidance ? { challengeGuidance } : {}),
      };
    },
  );

  // 2. L1 (escalates to L2 on action === "upload"): Execute structured browser action on owned lease
  ctx.tools.registerTool(
    {
      name: "nous_browser_act",
      description:
        "Execute a structured browser action on a session-owned browser lease (defaults to the caller session's most recently used active lease). Prefer batching multi-step flows (fill + click + waitFor + extract + screenshot) in a single `action: 'script'` call instead of separate single-step turns. Local file upload (`action: 'upload'`) escalates to Owner L2 approval.",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          leaseId: {
            type: "string",
            description: "Optional lease ID (defaults to session's most recent active lease)",
          },
          action: {
            type: "string",
            enum: [...BrowserActionNameSchema.options],
            description:
              "Action to perform. For >=2 sequential steps (e.g. fill + click + wait + extract), prefer action='script' to complete in 1 turn over the loopback CDP hot channel.",
          },
          target: {
            type: "string",
            description:
              "Target URL (for open) or selector: CSS, role=button[name=\"Save\"], text=\"Submit\", or @eN ref",
          },
          value: { type: "string" },
          observe: { type: "boolean" },
          delta: { type: "boolean" },
          selector: { type: "string" },
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          amount: { type: "integer", minimum: 1, maximum: 20_000 },
          by: { type: "string", enum: ["value", "label"] },
          files: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
          savePath: {
            type: "string",
            description:
              "Optional validated local destination file path on the Node for action='download'",
          },
          materializeArtifact: {
            type: "boolean",
            description:
              "When true (default) on action='download', materialize the downloaded file into Hub ArtifactStore and return an ArtifactRef + signed downloadUrl",
          },
          maxBytes: {
            type: "integer",
            minimum: 1,
            maximum: MAX_BROWSER_DOWNLOAD_BYTES,
            description:
              "Optional per-file byte size cap for action='download' (default & max 50 MiB, bounded by Hub maxArtifactUploadBytes)",
          },
          waitMode: { type: "string", enum: ["selector", "text", "url", "load"] },
          waitState: { type: "string", enum: ["visible", "hidden", "attached", "detached"] },
          loadState: { type: "string", enum: ["domcontentloaded", "load", "networkidle"] },
          timeoutMs: {
            type: "integer",
            minimum: 1,
            maximum: MAX_BROWSER_LONG_ACTION_TIMEOUT_MS,
            description:
              "Timeout in ms (max 30000 standard; max 60000 script; max 180000 download/wait, default 60000 for download)",
          },
          dialogAction: { type: "string", enum: ["status", "accept", "dismiss"] },
          filter: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          clear: { type: "boolean" },
          fullPage: { type: "boolean" },
          annotate: { type: "boolean" },
          format: {
            type: "string",
            enum: ["jpeg", "png"],
            description: "Screenshot image format (default 'jpeg')",
          },
          quality: {
            type: "integer",
            minimum: 10,
            maximum: 100,
            description: "JPEG quality 10..100 (default 75)",
          },
          maxWidth: {
            type: "integer",
            minimum: 160,
            maximum: 4096,
            description: "Maximum screenshot width in pixels (default 1280)",
          },
          crop: {
            type: "object",
            description: "Optional CSS-pixel crop rectangle { x, y, width, height } for screenshot",
            properties: {
              x: { type: "number", minimum: 0 },
              y: { type: "number", minimum: 0 },
              width: { type: "number", exclusiveMinimum: 0 },
              height: { type: "number", exclusiveMinimum: 0 },
            },
            required: ["x", "y", "width", "height"],
          },
          inlineImage: {
            type: "boolean",
            description:
              "Emit native MCP image content block(s) when action is 'screenshot' or script captures screenshots (default true, auto-compacted <= 512 KiB)",
          },
          script: {
            type: "string",
            minLength: 1,
            maxLength: 16_384,
            description: [
              "Sandboxed JS async script body (action='script') with `page` and `log(...)` (batch multi-step flows in 1 turn):",
              "- Nav: page.open(url) [alias: goto], page.back(), page.forward(), page.reload(), page.url() [alias: getUrl]",
              "- Interact: page.click(sel), page.dblclick(sel), page.hover(sel), page.fill(sel, val), page.insertText(val), page.press(key)",
              "- Form/Scroll: page.select(sel, val, {by?}), page.scroll({direction,amount,selector?}|{target}), page.frame(sel), page.dialog(act,val?)",
              "- Wait/Assert: page.waitFor({selector|text|url|load, state?, timeoutMs?}), page.exists(sel, ms?), page.assert(cond|spec, msg?), page.sleep(ms)",
              "- Read/Visual: page.text(sel) [alias: getText], page.extract({selector,fields,limit?}), page.snapshot({delta?,selector?}), page.screenshot({fullPage?,crop?,maxWidth?,quality?,label?})",
              "- Selectors: CSS, role=button[name=\"Save\"], text=\"Submit\", or @eN refs. Partial failures preserve logs, opsExecuted, and recovery state.",
              "Example:",
              "  await page.fill('#q', 'nous'); await page.click('role=button[name=\"Search\"]');",
              "  await page.waitFor({ selector: 'tbody tr', timeoutMs: 5000 });",
              "  return await page.extract({ selector: 'tbody tr', fields: ['text', 'href'], limit: 20 });",
            ].join("\n"),
          },
          maxOps: {
            type: "integer",
            minimum: 1,
            maximum: 80,
            description: "Maximum page.* operations for action='script' (default 40, max 80)",
          },
          finalObserve: {
            type: "string",
            enum: ["delta_snapshot", "snapshot", "screenshot", "url", "none"],
            description:
              "Observation appended after action='script' completes (default 'delta_snapshot'; 'screenshot' emits ArtifactRef + inline image)",
          },
          extract: {
            type: "object",
            description: "Read-only structured extraction spec for action='extract'",
            properties: {
              selector: { type: "string", minLength: 1, maxLength: 512 },
              fields: {
                type: "array",
                items: {
                  type: "string",
                  enum: ["text", "href", "value", "ariaLabel", "title", "role"],
                },
                minItems: 1,
                maxItems: 6,
              },
              limit: { type: "integer", minimum: 1, maximum: 100 },
              maxFieldChars: { type: "integer", minimum: 16, maximum: 2000 },
            },
            required: ["selector"],
          },
        },
        required: ["action"],
      },
    },
    async (args, toolCtx) => {
      const explicitLeaseId =
        typeof args.leaseId === "string" && args.leaseId.trim().length > 0
          ? args.leaseId.trim()
          : undefined;
      const lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, explicitLeaseId);

      const pausedEntry = ctx.pausedLeases.get(lease.leaseId);
      if (pausedEntry) {
        return {
          paused: true,
          takeoverId: pausedEntry.takeoverId,
          leaseId: lease.leaseId,
          nodeId: lease.nodeId,
          profileId: lease.profileId,
          mode: "async_handoff",
          instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
        };
      }
      if (
        !lease.ephemeral &&
        ctx.services.browser.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId)
      ) {
        throw new Error(
          `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${lease.profileId}" on node "${lease.nodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
        );
      }

      const candidate: Record<string, unknown> = {
        leaseId: lease.leaseId,
        action: args.action,
      };
      const optionalFields: Array<keyof BrowserActionParams> = [
        "target",
        "value",
        "observe",
        "delta",
        "selector",
        "direction",
        "amount",
        "by",
        "files",
        "savePath",
        "materializeArtifact",
        "maxBytes",
        "waitMode",
        "waitState",
        "loadState",
        "timeoutMs",
        "dialogAction",
        "filter",
        "limit",
        "clear",
        "fullPage",
        "annotate",
        "format",
        "quality",
        "maxWidth",
        "crop",
        "script",
        "maxOps",
        "finalObserve",
        "extract",
      ];
      for (const field of optionalFields) {
        if (args[field] !== undefined) {
          candidate[field] = args[field];
        }
      }
      if (
        candidate.action === "open" &&
        candidate.target === undefined &&
        typeof candidate.value === "string"
      ) {
        candidate.target = candidate.value;
      }
      const parsedParams = BrowserActionParamsSchema.parse({
        ...candidate,
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...baseParams } = parsedParams;
      const params =
        args.inlineImage !== undefined ? { ...baseParams, inlineImage: args.inlineImage } : baseParams;
      if (params.action === "upload" && (!params.files || params.files.length === 0)) {
        throw new Error(
          "INVALID_ARGUMENT: `nous_browser_act` with action 'upload' requires non-empty `files`",
        );
      }
      if (params.action === "script" && (!params.script || params.script.trim().length === 0)) {
        throw new Error(
          "INVALID_ARGUMENT: `nous_browser_act` with action 'script' requires non-empty `script`",
        );
      }
      if (params.action === "extract" && !params.extract?.selector) {
        throw new Error(
          "INVALID_ARGUMENT: `nous_browser_act` with action 'extract' requires `extract.selector`",
        );
      }

      const rpcParams: Record<string, unknown> = { ...params };
      if (params.action === "download" && params.materializeArtifact !== false) {
        const effectiveMaxBytes = Math.min(
          params.maxBytes ?? ctx.maxArtifactUploadBytes,
          ctx.maxArtifactUploadBytes,
          MAX_BROWSER_DOWNLOAD_BYTES,
        );
        rpcParams.maxBytes = Math.max(1, effectiveMaxBytes);
      }

      const rpcTimeoutMs =
        params.action === "download"
          ? Math.max(
              75_000,
              (params.timeoutMs ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS) + 20_000,
            )
          : params.action === "wait"
            ? Math.max(45_000, (params.timeoutMs ?? 10_000) + 15_000)
            : params.action === "script"
              ? Math.max(45_000, (params.timeoutMs ?? 25_000) + 15_000)
              : 45_000;
      const rawRes = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        lease.nodeId,
        "browser.action",
        rpcParams,
        { timeoutMs: rpcTimeoutMs },
      );
      const summaryObj =
        rawRes?.stateSummary &&
        typeof rawRes.stateSummary === "object" &&
        !Array.isArray(rawRes.stateSummary)
          ? (rawRes.stateSummary as Record<string, unknown>)
          : undefined;
      const summaryUrl =
        typeof summaryObj?.currentUrl === "string" ? summaryObj.currentUrl : undefined;
      const summaryLaunch = BrowserLaunchModeSchema.safeParse(summaryObj?.launchMode);
      const summaryInput = BrowserInputModeSchema.safeParse(summaryObj?.inputMode);
      const summaryChallenge = BrowserChallengeInfoSchema.safeParse(summaryObj?.challenge);
      const navigatedUrl =
        params.action === "open"
          ? typeof params.target === "string"
            ? params.target
            : typeof params.value === "string"
              ? params.value
              : undefined
          : summaryUrl;
      ctx.browserLeases.touch(lease.leaseId, {
        ...(navigatedUrl !== undefined ? { url: navigatedUrl } : {}),
        ...(summaryLaunch.success ? { launchMode: summaryLaunch.data } : {}),
        ...(summaryInput.success ? { inputMode: summaryInput.data } : {}),
        ...(summaryChallenge.success
          ? { challenge: summaryChallenge.data }
          : summaryObj && "challenge" in summaryObj && summaryObj.challenge === undefined
            ? { challenge: null }
            : {}),
      });
      const { payload: materialized, inlineImage: downloadInlineImage } =
        await ctx.services.browser.materializeBrowserActionResultAsync(rawRes, {
          nodeId: lease.nodeId,
          sessionId: toolCtx.sessionId,
        });

      if (params.action === "download") {
        if (downloadInlineImage && inlineImage !== false) {
          return buildMcpImageToolResult(materialized, downloadInlineImage, { inlineImage });
        }
        return materialized;
      }

      // Materialize any script keyframes (`page.screenshot()`) into ArtifactRefs (zero raw base64 in JSON)
      const inlineImages: McpImageContentBlock[] = [];
      const omittedNotes: string[] = [];
      const rawKeyframes =
        rawRes && typeof rawRes === "object" && !Array.isArray(rawRes) && Array.isArray(rawRes.keyframes)
          ? (rawRes.keyframes as Array<{
              base64?: unknown;
              mimeType?: unknown;
              byteSize?: unknown;
              label?: unknown;
              compacted?: unknown;
            }>)
          : undefined;

      if (rawKeyframes && rawKeyframes.length > 0) {
        const materializedKeyframes: Array<Record<string, unknown>> = [];
        const effectiveBaseUrl = ctx.getBaseUrl();
        for (const kf of rawKeyframes) {
          if (!kf || typeof kf !== "object" || typeof kf.base64 !== "string" || kf.base64.length === 0) {
            continue;
          }
          const mimeType =
            typeof kf.mimeType === "string" && kf.mimeType.trim().length > 0
              ? kf.mimeType.trim()
              : "image/jpeg";
          const buf = Buffer.from(kf.base64, "base64");
          const stored = ctx.artifacts.put({
            data: buf,
            mimeType,
            sessionId: toolCtx.sessionId,
            ttlMs: BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
          });
          const token = ctx.artifacts.signToken(stored.id, BROWSER_SCREENSHOT_ARTIFACT_TTL_MS);
          const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
          const ref: ArtifactRef = {
            artifactId: stored.id,
            mime: stored.mimeType,
            byteSize: stored.byteSize,
            sha256: stored.sha256,
            filename: `browser-keyframe-${stored.id.slice(-8)}.${ext}`,
            downloadUrl: `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`,
          };
          materializedKeyframes.push({
            ...ref,
            ...(typeof kf.label === "string" && kf.label ? { label: redactSecrets(kf.label) } : {}),
            ...(kf.compacted === true ? { compacted: true } : {}),
          });
          if (inlineImage !== false) {
            if (stored.byteSize <= MCP_INLINE_IMAGE_MAX_BYTES) {
              inlineImages.push({
                type: "image",
                data: kf.base64,
                mimeType,
              });
            } else {
              omittedNotes.push(
                `Keyframe (${stored.byteSize} bytes) exceeded ${MCP_INLINE_IMAGE_MAX_BYTES} byte inline limit`,
              );
            }
          }
        }
        materialized.keyframes = materializedKeyframes;
      }

      const rawShot =
        rawRes && typeof rawRes === "object" && !Array.isArray(rawRes)
          ? (rawRes.screenshot as { base64?: unknown; mimeType?: unknown } | undefined)
          : undefined;
      if (
        (params.action === "screenshot" || params.action === "script") &&
        rawShot &&
        typeof rawShot.base64 === "string" &&
        rawShot.base64.length > 0 &&
        materialized.artifact &&
        typeof materialized.artifact === "object"
      ) {
        const artifactRef = materialized.artifact as ArtifactRef;
        if (inlineImages.length === 0) {
          return buildMcpImageToolResult(
            materialized,
            {
              base64: rawShot.base64,
              mimeType:
                typeof rawShot.mimeType === "string" && rawShot.mimeType.trim().length > 0
                  ? rawShot.mimeType.trim()
                  : artifactRef.mime || "image/jpeg",
              byteSize: artifactRef.byteSize,
            },
            { inlineImage },
          );
        }
        if (inlineImage !== false) {
          if (artifactRef.byteSize <= MCP_INLINE_IMAGE_MAX_BYTES) {
            inlineImages.push({
              type: "image",
              data: rawShot.base64,
              mimeType:
                typeof rawShot.mimeType === "string" && rawShot.mimeType.trim().length > 0
                  ? rawShot.mimeType.trim()
                  : artifactRef.mime || "image/jpeg",
            });
          } else {
            omittedNotes.push(
              `Final screenshot (${artifactRef.byteSize} bytes) exceeded ${MCP_INLINE_IMAGE_MAX_BYTES} byte inline limit`,
            );
          }
        }
      }
      if (omittedNotes.length > 0) {
        materialized.inlineImageNote = omittedNotes.join("; ");
      }
      if (inlineImages.length > 0) {
        return createMcpRichToolResult(materialized, inlineImages);
      }
      return materialized;
    },
    (args) => {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (action === "download") {
        const savePath = typeof args.savePath === "string" ? args.savePath.trim() : "(unspecified)";
        return {
          summary: `Save browser download to local path: ${savePath}`,
          commandPreview: `nous_browser_act(action=download, target=${String(args.target ?? "")}, savePath=${savePath})`,
          matchedRule: "hub_tool:nous_browser_act:download_save",
          matchedSnippet: savePath,
        };
      }
      const filesList = Array.isArray(args.files)
        ? args.files.map((f) => String(f)).filter(Boolean)
        : [];
      const previewFiles =
        filesList.length > 0
          ? filesList.slice(0, 5).join(", ") +
            (filesList.length > 5 ? ` (+${filesList.length - 5} more)` : "")
          : "(unspecified)";
      return {
        summary: `Upload local file(s) to browser: ${previewFiles}`,
        commandPreview: `nous_browser_act(action=upload, target=${String(args.target ?? "")}, files=[${previewFiles}])`,
        matchedRule: "hub_tool:nous_browser_act:upload",
        matchedSnippet: previewFiles,
      };
    },
    {
      resolveLevel: (args, toolCtx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "";
        if (action === "upload") {
          const effectiveMode = ctx.orchestrator.getSessionEffectivePermissionMode(
            toolCtx.sessionId,
          );
          // In `full_access`, allow browser upload directly without an extra approval prompt
          // (Node-side `browser-upload-guard.ts` hardened credential/path denylist remains strictly enforced).
          // In `read_only`, ControlledToolGateway's L0 ceiling blocks base L1/L2 calls.
          // In `auto_edit` / `ask`, prompt owner confirmation (L2).
          if (effectiveMode === "full_access") {
            return "L1";
          }
          const filesList = Array.isArray(args.files)
            ? args.files.map((f) => String(f)).filter(Boolean)
            : [];
          const previewFiles =
            filesList.length > 0
              ? filesList.slice(0, 5).join(", ") +
                (filesList.length > 5 ? ` (+${filesList.length - 5} more)` : "")
              : "(unspecified)";
          return {
            level: "L2",
            approvalScopeKey: "upload",
            summary: `Upload local file(s) to browser: ${previewFiles}`,
          };
        }
        if (action === "download") {
          const savePath = typeof args.savePath === "string" ? args.savePath.trim() : "";
          if (savePath) {
            const effectiveMode = ctx.orchestrator.getSessionEffectivePermissionMode(
              toolCtx.sessionId,
            );
            // Under strict `ask` mode, prompt Owner confirmation before writing to an explicit local savePath
            // (Node-side `validateBrowserDownloadSavePath` always enforces allowedRoots & sensitive-path denylist).
            if (effectiveMode === "ask") {
              return {
                level: "L2",
                approvalScopeKey: "download_save",
                summary: `Save browser download to local path: ${savePath}`,
              };
            }
          }
          return "L1";
        }
        return "L1";
      },
    },
  );

  // 3. L1: Inspect current page state (snapshot, screenshot -> ArtifactRef, errors, console, network, url)
  ctx.tools.registerTool(
    {
      name: "nous_browser_inspect",
      description:
        "Inspect an owned browser lease: 'snapshot', 'screenshot' (stored in ArtifactStore returning compact ArtifactRef + inline MCP image block by default when <= 512 KiB, never raw base64 in JSON), 'errors', 'console', 'network' (redacted summaries), or 'url'.",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          leaseId: {
            type: "string",
            description: "Optional lease ID (defaults to session's most recent active lease)",
          },
          kind: {
            type: "string",
            enum: ["snapshot", "screenshot", "errors", "console", "network", "url"],
          },
          delta: { type: "boolean" },
          selector: { type: "string" },
          filter: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          clear: { type: "boolean" },
          fullPage: { type: "boolean" },
          annotate: { type: "boolean" },
          format: {
            type: "string",
            enum: ["jpeg", "png"],
            description: "Screenshot image format (default 'jpeg')",
          },
          quality: {
            type: "integer",
            minimum: 10,
            maximum: 100,
            description: "JPEG quality 10..100 (default 75)",
          },
          maxWidth: {
            type: "integer",
            minimum: 160,
            maximum: 4096,
            description: "Maximum screenshot width in pixels (default 1280)",
          },
          crop: {
            type: "object",
            description: "Optional CSS-pixel crop rectangle { x, y, width, height } for screenshot",
            properties: {
              x: { type: "number", minimum: 0 },
              y: { type: "number", minimum: 0 },
              width: { type: "number", exclusiveMinimum: 0 },
              height: { type: "number", exclusiveMinimum: 0 },
            },
            required: ["x", "y", "width", "height"],
          },
          inlineImage: {
            type: "boolean",
            description:
              "Emit a native MCP image content block when kind is 'screenshot' and bytes <= 512 KiB (default true)",
          },
        },
        required: ["kind"],
      },
    },
    async (args, toolCtx) => {
      const kind = typeof args.kind === "string" ? args.kind.trim() : "";
      const validKinds = new Set([
        "snapshot",
        "screenshot",
        "errors",
        "console",
        "network",
        "url",
      ]);
      if (!validKinds.has(kind)) {
        throw new Error(
          `INVALID_ARGUMENT: \`kind\` must be one of snapshot, screenshot, errors, console, network, url (got "${kind}")`,
        );
      }
      const explicitLeaseId =
        typeof args.leaseId === "string" && args.leaseId.trim().length > 0
          ? args.leaseId.trim()
          : undefined;
      const lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, explicitLeaseId);

      const pausedEntry = ctx.pausedLeases.get(lease.leaseId);
      if (pausedEntry) {
        return {
          paused: true,
          takeoverId: pausedEntry.takeoverId,
          leaseId: lease.leaseId,
          nodeId: lease.nodeId,
          profileId: lease.profileId,
          mode: "async_handoff",
          instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
        };
      }
      if (
        !lease.ephemeral &&
        ctx.services.browser.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId)
      ) {
        throw new Error(
          `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${lease.profileId}" on node "${lease.nodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
        );
      }

      const mappedAction: BrowserActionParams["action"] =
        kind === "url" ? "get_url" : (kind as BrowserActionParams["action"]);
      const parsedParams = BrowserActionParamsSchema.parse({
        leaseId: lease.leaseId,
        action: mappedAction,
        ...(args.delta !== undefined ? { delta: args.delta } : {}),
        ...(args.selector !== undefined ? { selector: args.selector } : {}),
        ...(args.filter !== undefined ? { filter: args.filter } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.clear !== undefined ? { clear: args.clear } : {}),
        ...(args.fullPage !== undefined ? { fullPage: args.fullPage } : {}),
        ...(args.annotate !== undefined ? { annotate: args.annotate } : {}),
        ...(args.format !== undefined ? { format: args.format } : {}),
        ...(args.quality !== undefined ? { quality: args.quality } : {}),
        ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
        ...(args.crop !== undefined ? { crop: args.crop } : {}),
        ...(args.inlineImage !== undefined ? { inlineImage: args.inlineImage } : {}),
      });
      const { inlineImage, ...baseParams } = parsedParams;
      const params =
        args.inlineImage !== undefined ? { ...baseParams, inlineImage: args.inlineImage } : baseParams;

      const rawRes = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        lease.nodeId,
        "browser.action",
        params,
        { timeoutMs: 45_000 },
      );
      ctx.browserLeases.touch(lease.leaseId);

      const materialized = ctx.services.browser.materializeBrowserActionResult(rawRes, {
        sessionId: toolCtx.sessionId,
      });
      if (
        kind === "screenshot" &&
        materialized.artifact &&
        typeof materialized.artifact === "object"
      ) {
        const artifactRef = materialized.artifact as ArtifactRef;
        const payload = {
          leaseId: lease.leaseId,
          nodeId: lease.nodeId,
          profileId: lease.profileId,
          kind: "screenshot",
          ...artifactRef,
          artifact: artifactRef,
          screenshot: artifactRef,
          ...(materialized.annotations !== undefined
            ? { annotations: materialized.annotations }
            : {}),
        };
        const rawShot =
          rawRes && typeof rawRes === "object" && !Array.isArray(rawRes)
            ? (rawRes.screenshot as { base64?: unknown; mimeType?: unknown } | undefined)
            : undefined;
        if (rawShot && typeof rawShot.base64 === "string" && rawShot.base64.length > 0) {
          return buildMcpImageToolResult(
            payload,
            {
              base64: rawShot.base64,
              mimeType:
                typeof rawShot.mimeType === "string" && rawShot.mimeType.trim().length > 0
                  ? rawShot.mimeType.trim()
                  : artifactRef.mime || "image/jpeg",
              byteSize: artifactRef.byteSize,
            },
            { inlineImage },
          );
        }
        return payload;
      }
      return {
        leaseId: lease.leaseId,
        nodeId: lease.nodeId,
        profileId: lease.profileId,
        kind,
        ...materialized,
      };
    },
  );

  // 4. L1: Probe SSO login health for a browser profile
  ctx.tools.registerTool(
    {
      name: "nous_browser_sso_probe",
      description:
        "Probe whether a persistent browser profile's SSO session is healthy or expired on a Node (defaults to caller session's Node).",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to current session's Node)",
          },
          profileId: { type: "string" },
          checkUrl: { type: "string" },
          loginUrlPattern: { type: "string" },
          expectedSelector: { type: "string" },
          leaseId: {
            type: "string",
            description: "Optional session-owned active leaseId to probe in-place",
          },
        },
        required: ["profileId", "checkUrl"],
      },
    },
    async (args, toolCtx) => {
      const explicitLeaseId =
        typeof args.leaseId === "string" && args.leaseId.trim().length > 0
          ? args.leaseId.trim()
          : undefined;
      let targetNodeId: string;
      if (explicitLeaseId) {
        const ownedLease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, explicitLeaseId);
        targetNodeId = ownedLease.nodeId;
      } else {
        targetNodeId = resolveBrowserNodeId(args, toolCtx.sessionId);
      }
      const params = BrowserSsoProbeParamsSchema.parse({
        profileId: args.profileId,
        checkUrl: args.checkUrl,
        ...(args.loginUrlPattern !== undefined ? { loginUrlPattern: args.loginUrlPattern } : {}),
        ...(args.expectedSelector !== undefined ? { expectedSelector: args.expectedSelector } : {}),
        ...(explicitLeaseId ? { leaseId: explicitLeaseId } : {}),
      });
      const res = await ctx.nodeBridge.callNodeRpc(targetNodeId, "browser.sso_probe", params, {
        timeoutMs: 45_000,
      });
      ctx.services.browser.persistSsoProbeMeta(targetNodeId, params.profileId, res, {
        checkUrl: params.checkUrl,
        loginUrlPattern: params.loginUrlPattern,
      });
      return res;
    },
  );

  // 5. L1: Close/release one or all owned browser leases for the current session
  ctx.tools.registerTool(
    {
      name: "nous_browser_close",
      description:
        "Release one session-owned browser tab lease (by leaseId or most recent active lease) or all leases owned by the current session (`closeAll: true`).",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          leaseId: { type: "string" },
          closeAll: { type: "boolean" },
        },
      },
    },
    async (args, toolCtx) => {
      if (args.closeAll !== undefined && typeof args.closeAll !== "boolean") {
        throw new Error("INVALID_ARGUMENT: `closeAll` must be a boolean");
      }
      if (args.closeAll === true) {
        const owned = ctx.browserLeases.deleteBySession(toolCtx.sessionId);
        const releasedLeaseIds: string[] = [];
        for (const lease of owned) {
          ctx.services.browser.stopAutoClearPollersForLease(lease.leaseId);
          ctx.pausedLeases.delete(lease.leaseId);
          if (ctx.nodeBridge.isNodeConnected(lease.nodeId)) {
            await ctx.nodeBridge
              .callNodeRpc(
                lease.nodeId,
                "browser.release",
                { leaseId: lease.leaseId },
                { priority: "control", timeoutMs: 15_000 },
              )
              .catch(() => undefined);
          }
          releasedLeaseIds.push(lease.leaseId);
        }
        return {
          ok: true,
          releasedLeaseIds,
          count: releasedLeaseIds.length,
        };
      }

      const explicitLeaseId =
        typeof args.leaseId === "string" && args.leaseId.trim().length > 0
          ? args.leaseId.trim()
          : undefined;
      const lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, explicitLeaseId);
      ctx.services.browser.stopAutoClearPollersForLease(lease.leaseId);
      ctx.browserLeases.delete(lease.leaseId);
      ctx.pausedLeases.delete(lease.leaseId);
      const res = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        lease.nodeId,
        "browser.release",
        { leaseId: lease.leaseId },
        { priority: "control", timeoutMs: 15_000 },
      );
      return {
        ok: true,
        leaseId: lease.leaseId,
        releasedLeaseIds: [lease.leaseId],
        ...(res && typeof res === "object" ? res : {}),
      };
    },
  );

  // 6. L1: Durable async human browser takeover handoff (NEVER blocks; pauses lease & notifies Cockpit/Needs You/IM)
  ctx.tools.registerTool(
    {
      name: "nous_browser_request_takeover",
      description:
        "Request durable async human takeover of a browser profile/tab (e.g. for SSO login, QR scan, 2FA, or CAPTCHA). Returns immediately with an async_handoff receipt; stop browser calls and end your turn so Hub pauses the session and resumes automatically once the human hands back control.",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Optional target Node ID (defaults to lease or session Node)",
          },
          profileId: {
            type: "string",
            description: "Persistent browser profile ID (e.g. 'work-sso')",
          },
          leaseId: {
            type: "string",
            description: "Optional session-owned browser lease ID to pause",
          },
          reason: {
            type: "string",
            description: "Clear explanation of why human takeover is required",
          },
          hintUrl: { type: "string", description: "Optional current page URL for context" },
          checkUrl: {
            type: "string",
            description: "Optional URL used to verify SSO login health after takeover",
          },
          loginUrlPattern: {
            type: "string",
            description: "Optional URL substring/pattern indicating unauthenticated login page",
          },
          handoffKind: {
            type: "string",
            enum: ["native_window", "canvas_stream"],
            description:
              "Takeover surface: 'native_window' (real desktop browser window, default when lease is headed/attach) or 'canvas_stream' (in-app interactive stream)",
          },
          autoResumeOnClear: {
            type: "boolean",
            description:
              "When true on a native_window takeover, Hub safely polls for challenge/login completion and automatically resumes the session once cleared",
          },
        },
        required: ["profileId", "reason"],
      },
    },
    async (args, toolCtx) => {
      const parsed = BrowserTakeoverRequestInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new Error(
          `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
        );
      }
      const input = parsed.data;
      const sess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!sess) {
        throw new Error(`SESSION_NOT_FOUND: Unknown session "${toolCtx.sessionId}"`);
      }

      let targetNodeId: string;
      let lease: TrackedBrowserLease | undefined;
      if (input.leaseId) {
        lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, input.leaseId);
        targetNodeId = lease.nodeId;
      } else {
        targetNodeId = resolveBrowserNodeId(args, toolCtx.sessionId);
        lease = ctx.browserLeases
          .listBySession(toolCtx.sessionId)
          .find((l) => l.nodeId === targetNodeId && l.profileId === input.profileId);
      }

      const initialLaunchMode: BrowserLaunchMode = lease?.launchMode ?? input.launchMode ?? "headless";
      let effectiveLaunchMode: BrowserLaunchMode = initialLaunchMode;
      let effectiveHandoffKind: BrowserTakeoverHandoffKind =
        input.handoffKind ??
        (initialLaunchMode === "headed" || initialLaunchMode === "attach"
          ? "native_window"
          : "canvas_stream");
      let escalatedToHeaded = false;
      let focusedWindow = false;
      let handoffFallbackNote: string | undefined;

      const node = ctx.orchestrator.getNode(targetNodeId);
      const nodeHasGraphicalDesktop = Boolean(
        node?.capabilities.hasGraphicalDesktop === true ||
          node?.capabilities.desktopCua?.available === true,
      );

      if (effectiveHandoffKind === "native_window") {
        if (effectiveLaunchMode === "headless") {
          if (nodeHasGraphicalDesktop && ctx.nodeBridge.isNodeConnected(targetNodeId)) {
            try {
              const escRes = await ctx.services.browser.escalateBrowserProfileMode(targetNodeId, {
                profileId: input.profileId,
                ...(lease ? { leaseId: lease.leaseId } : {}),
                targetMode: "headed",
                inputMode: "human",
                focusWindow: true,
              });
              effectiveLaunchMode = escRes.launchMode;
              escalatedToHeaded = escRes.escalated;
              focusedWindow = escRes.focused === true;
            } catch (err) {
              const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
              effectiveHandoffKind = "canvas_stream";
              handoffFallbackNote = `Headed native-window escalation unavailable (${errMsg}); fell back to canvas_stream takeover.`;
            }
          } else {
            effectiveHandoffKind = "canvas_stream";
            handoffFallbackNote =
              "Target node does not advertise a graphical desktop session; fell back to canvas_stream takeover.";
          }
        } else if (ctx.nodeBridge.isNodeConnected(targetNodeId)) {
          try {
            const focusRes = await ctx.services.browser.focusBrowserWindow(targetNodeId, {
              profileId: input.profileId,
              ...(lease ? { leaseId: lease.leaseId } : {}),
            });
            focusedWindow = focusRes.focused === true;
          } catch {
            // Best-effort foreground activation; never block takeover
          }
        }
      }

      // Best-effort redacted JPEG thumbnail before pausing (non-fatal if no lease or capture fails)
      let screenshotArtifactId: string | undefined;
      if (lease && ctx.nodeBridge.isNodeConnected(targetNodeId)) {
        try {
          const shotRes = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
            targetNodeId,
            "browser.action",
            BrowserActionParamsSchema.parse({
              leaseId: lease.leaseId,
              action: "screenshot",
              observe: false,
            }),
            { timeoutMs: 10_000 },
          );
          const shotRaw = shotRes?.screenshot;
          if (
            shotRaw &&
            typeof shotRaw === "object" &&
            !Array.isArray(shotRaw) &&
            typeof (shotRaw as { base64?: unknown }).base64 === "string" &&
            (shotRaw as { base64: string }).base64.length > 0
          ) {
            const shot = shotRaw as { base64: string; mimeType?: unknown };
            const mimeType =
              typeof shot.mimeType === "string" && shot.mimeType.trim().length > 0
                ? shot.mimeType.trim()
                : "image/jpeg";
            const stored = ctx.artifacts.put({
              data: Buffer.from(shot.base64, "base64"),
              mimeType,
              sessionId: toolCtx.sessionId,
              ttlMs: BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
            });
            screenshotArtifactId = stored.id;
          }
        } catch {
          // Non-fatal thumbnail capture
        }
      }

      const rawHintUrl = input.hintUrl ?? lease?.url;
      const redactedHintUrl = rawHintUrl
        ? (sanitizeTakeoverUrl(rawHintUrl) ?? redactSecrets(rawHintUrl))
        : undefined;
      const safeCheckUrl = input.checkUrl
        ? (sanitizeTakeoverUrl(input.checkUrl) ?? input.checkUrl)
        : undefined;

      const takeover = ctx.orchestrator.createBrowserTakeover({
        sessionId: toolCtx.sessionId,
        botId: sess.botId,
        nodeId: targetNodeId,
        profileId: input.profileId,
        ...(lease ? { leaseId: lease.leaseId } : {}),
        origin: "bot_request",
        reason: redactSecrets(input.reason),
        ...(redactedHintUrl ? { hintUrl: redactedHintUrl } : {}),
        ...(safeCheckUrl ? { checkUrl: safeCheckUrl } : {}),
        ...(input.loginUrlPattern ? { loginUrlPattern: input.loginUrlPattern } : {}),
        ...(screenshotArtifactId ? { screenshotArtifactId } : {}),
        handoffKind: effectiveHandoffKind,
        launchMode: effectiveLaunchMode,
        ...(input.autoResumeOnClear !== undefined
          ? { autoResumeOnClear: input.autoResumeOnClear }
          : {}),
      });

      if (lease) {
        ctx.pausedLeases.set(lease.leaseId, {
          takeoverId: takeover.id,
          sessionId: toolCtx.sessionId,
          nodeId: targetNodeId,
          profileId: input.profileId,
          pausedAt: Date.now(),
        });
        if (ctx.nodeBridge.isNodeConnected(targetNodeId)) {
          await ctx.nodeBridge
            .callNodeRpc(
              targetNodeId,
              "browser.pause_lease",
              { leaseId: lease.leaseId, takeoverId: takeover.id },
              { priority: "control", timeoutMs: 10_000 },
            )
            .catch(() => undefined);
        }
      }

      if (safeCheckUrl !== undefined || input.loginUrlPattern !== undefined) {
        try {
          ctx.orchestrator.upsertBrowserProfileMeta(targetNodeId, input.profileId, {
            ...(safeCheckUrl !== undefined ? { checkUrl: safeCheckUrl } : {}),
            ...(input.loginUrlPattern !== undefined
              ? { loginUrlPattern: input.loginUrlPattern }
              : {}),
          });
        } catch {
          // Non-fatal metadata upsert
        }
      }

      ctx.services.browser.broadcastBrowserTakeoversUpdated("created", takeover);
      ctx.services.browser.pushBrowserTakeoverCardToBoundChannels(takeover);
      if (takeover.autoResumeOnClear && takeover.handoffKind === "native_window") {
        ctx.services.browser.startTakeoverAutoClearPoller(takeover);
      }

      return {
        takeoverId: takeover.id,
        status: takeover.status,
        leaseId: takeover.leaseId ?? null,
        nodeId: takeover.nodeId,
        profileId: takeover.profileId,
        handoffKind: takeover.handoffKind ?? effectiveHandoffKind,
        ...(takeover.launchMode ? { launchMode: takeover.launchMode } : {}),
        ...(takeover.autoResumeOnClear ? { autoResumeOnClear: true } : {}),
        ...(escalatedToHeaded ? { escalatedToHeaded: true } : {}),
        ...(focusedWindow ? { focusedWindow: true } : {}),
        ...(handoffFallbackNote ? { handoffFallbackNote } : {}),
        mode: "async_handoff",
        ...(takeover.screenshotArtifactId
          ? { screenshotArtifactId: takeover.screenshotArtifactId }
          : {}),
        instruction: BROWSER_TAKEOVER_REQUEST_INSTRUCTION,
      };
    },
  );

  // 7. L1: Unified 0-LLM Compiled Browser Flow lifecycle tool (list|get|save|compile|run|heal|delete)
  ctx.tools.registerTool(
    {
      name: "nous_browser_flow",
      description:
        "Manage and run compiled 0-LLM deterministic BrowserFlows stored in the user's private Knowledge repo (`browser-flows/<slug>.json`). Supports list, get, save, compile (from a lease's recorded trajectory or draftSteps), run (0-LLM deterministic replay over the loopback CDP hot channel), heal (single-step locator patch + version bump + optional replayRemaining), and delete.",
      level: "L1",
      group: "browser",
      inputSchema: {
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: ["list", "get", "save", "compile", "run", "heal", "delete"],
            description: "BrowserFlow operation to perform",
          },
          slug: {
            type: "string",
            description: "BrowserFlow slug (lowercase alphanumeric + hyphens)",
          },
          name: { type: "string", description: "Display name (for compile)" },
          description: { type: "string", description: "Optional description (for compile)" },
          flow: {
            type: "object",
            description: "Full BrowserFlow definition (for save)",
          },
          leaseId: {
            type: "string",
            description: "Optional session-owned browser lease ID (for compile, run, or heal)",
          },
          nodeId: {
            type: "string",
            description: "Optional target Node ID when acquiring a lease for run/heal",
          },
          profileId: {
            type: "string",
            description: "Optional browser profile ID to reuse or acquire a lease for run/heal",
          },
          ephemeral: {
            type: "boolean",
            description: "Use an isolated ephemeral browser session when acquiring a new lease",
          },
          allowedDomains: {
            type: "array",
            items: { type: "string" },
            description: "Optional domain allowlist (for compile)",
          },
          inputs: {
            description:
              "Input parameter definitions array (for compile) or runtime input values map (for run/heal)",
          },
          assertions: {
            type: "array",
            description: "Optional assertions array (for compile)",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional tags (for compile)",
          },
          draftSteps: {
            type: "array",
            description: "Optional explicit draft steps (for compile)",
          },
          maxSteps: {
            type: "integer",
            minimum: 1,
            maximum: 60,
            description: "Maximum steps to include when compiling trajectory",
          },
          save: {
            type: "boolean",
            description: "When true on compile, immediately persist the compiled flow to KnowledgeRepo",
          },
          startStepIndex: {
            type: "integer",
            minimum: 0,
            maximum: 59,
            description: "Optional step index to start/resume replay from (default 0)",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1,
            maximum: 300_000,
            description: "Total flow timeout in milliseconds (default 45000, max 300000)",
          },
          finalObserve: {
            type: "string",
            enum: ["delta_snapshot", "snapshot", "screenshot", "url", "none"],
            description: "Optional observation appended after flow completion (default 'none')",
          },
          stepIndex: {
            type: "integer",
            minimum: 0,
            maximum: 59,
            description: "0-based step index to patch (for heal)",
          },
          newLocators: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 8,
            description: "Replacement stable locators (for heal; @eN refs forbidden)",
          },
          replayRemaining: {
            type: "boolean",
            description: "When true on heal, immediately resume flow replay from stepIndex",
          },
          commitMessage: {
            type: "string",
            description: "Optional Knowledge Git commit message (for save/heal)",
          },
        },
        required: ["operation"],
      },
    },
    async (args, toolCtx) => {
      const operation = typeof args.operation === "string" ? args.operation.trim() : "";

      const resolveOrAcquireFlowLease = async (
        flow: BrowserFlow,
        opts: {
          leaseId?: string;
          nodeId?: string;
          profileId?: string;
          ephemeral?: boolean;
        },
      ): Promise<
        | { paused: true; response: Record<string, unknown> }
        | { paused: false; lease: TrackedBrowserLease }
      > => {
        const explicitLeaseId = opts.leaseId?.trim() || undefined;
        let lease: TrackedBrowserLease | undefined;

        if (explicitLeaseId) {
          lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, explicitLeaseId);
        } else if (opts.profileId?.trim()) {
          const profileId = opts.profileId.trim();
          const targetNodeId = resolveBrowserNodeId(
            opts.nodeId ? { nodeId: opts.nodeId } : {},
            toolCtx.sessionId,
          );
          const allowedDomains = normalizeBrowserAllowedDomains(flow.allowedDomains);
          const ephemeral = opts.ephemeral === true;

          lease = ctx.browserLeases.findReusable({
            sessionId: toolCtx.sessionId,
            nodeId: targetNodeId,
            profileId,
            allowedDomains,
            ephemeral,
          });

          if (!lease) {
            if (
              !ephemeral &&
              ctx.services.browser.getActiveInteractiveProfileLock(targetNodeId, profileId)
            ) {
              throw new Error(
                `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${profileId}" on node "${targetNodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
              );
            }
            if (ctx.browserLeases.countBySession(toolCtx.sessionId) >= MAX_LEASES_PER_SESSION) {
              throw new Error(
                `BROWSER_LEASE_LIMIT_EXCEEDED: Session "${toolCtx.sessionId}" already holds ${MAX_LEASES_PER_SESSION} active browser leases (max ${MAX_LEASES_PER_SESSION}).`,
              );
            }
            const leaseReq = BrowserLeaseRequestSchema.parse({
              profileId,
              sessionId: toolCtx.sessionId,
              allowedDomains,
              ...(ephemeral ? { ephemeral: true } : {}),
            });
            const acquiredRaw = await ctx.nodeBridge.callNodeRpc<unknown>(
              targetNodeId,
              "browser.acquire",
              leaseReq,
              { timeoutMs: 45_000 },
            );
            const acquired = unwrapAcquiredBrowserLease(acquiredRaw);
            if (!acquired) {
              throw new Error(
                "BROWSER_ACQUIRE_INVALID_RESPONSE: Node returned browser.acquire response without leaseId",
              );
            }
            lease = ctx.browserLeases.register({
              leaseId: acquired.leaseId,
              nodeId: targetNodeId,
              profileId: acquired.profileId ?? profileId,
              sessionId: toolCtx.sessionId,
              allowedDomains,
              ephemeral,
              lastUsedAt: Date.now(),
              source: "mcp",
              tabIndex: acquired.tabIndex,
              targetId: acquired.targetId,
              url: acquired.url,
              ...(acquired.launchMode ? { launchMode: acquired.launchMode } : {}),
              ...(acquired.inputMode ? { inputMode: acquired.inputMode } : {}),
              ...(acquired.challenge ? { challenge: acquired.challenge } : {}),
            });
          }
        } else {
          lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId);
        }

        const pausedEntry = ctx.pausedLeases.get(lease.leaseId);
        if (pausedEntry) {
          return {
            paused: true,
            response: {
              status: "paused",
              paused: true,
              slug: flow.slug,
              version: flow.version,
              stepsExecuted: 0,
              outputs: {},
              takeoverId: pausedEntry.takeoverId,
              leaseId: lease.leaseId,
              nodeId: lease.nodeId,
              profileId: lease.profileId,
              mode: "async_handoff",
              instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
            },
          };
        }
        if (
          !lease.ephemeral &&
          ctx.services.browser.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId)
        ) {
          throw new Error(
            `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${lease.profileId}" on node "${lease.nodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
          );
        }
        return { paused: false, lease };
      };

      const executeFlowOnLease = async (
        lease: TrackedBrowserLease,
        flow: BrowserFlow,
        runOpts: {
          inputs?: Record<string, string | number | boolean>;
          startStepIndex?: number;
          timeoutMs?: number;
          finalObserve?: "delta_snapshot" | "snapshot" | "screenshot" | "url" | "none";
        },
      ) => {
        const rpcParams = BrowserFlowRunParamsSchema.parse({
          leaseId: lease.leaseId,
          flow,
          ...(runOpts.inputs !== undefined ? { inputs: runOpts.inputs } : {}),
          ...(runOpts.startStepIndex !== undefined ? { startStepIndex: runOpts.startStepIndex } : {}),
          ...(runOpts.timeoutMs !== undefined ? { timeoutMs: runOpts.timeoutMs } : {}),
          ...(runOpts.finalObserve !== undefined ? { finalObserve: runOpts.finalObserve } : {}),
        });
        const rpcTimeoutMs = Math.max(45_000, rpcParams.timeoutMs + 15_000);
        const rawRes = await ctx.nodeBridge.callNodeRpc<BrowserFlowRunResult>(
          lease.nodeId,
          "browser.flow_run",
          rpcParams,
          { timeoutMs: rpcTimeoutMs },
        );
        const currentUrl =
          rawRes?.stateSummary && typeof rawRes.stateSummary.currentUrl === "string"
            ? rawRes.stateSummary.currentUrl
            : undefined;
        ctx.browserLeases.touch(lease.leaseId, currentUrl ? { url: currentUrl } : undefined);
        const materialized = await ctx.services.browser.materializeBrowserFlowResultAsync(rawRes, {
          nodeId: lease.nodeId,
          sessionId: toolCtx.sessionId,
        });
        return {
          ...materialized,
          leaseId: lease.leaseId,
          nodeId: lease.nodeId,
          profileId: lease.profileId,
        };
      };

      switch (operation) {
        case "list": {
          return { flows: ctx.knowledge.listBrowserFlows() };
        }

        case "get": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) throw new Error("INVALID_ARGUMENT: `slug` is required for operation 'get'");
          const flow = ctx.knowledge.getBrowserFlow(slug);
          if (!flow) {
            throw new Error(`BROWSER_FLOW_NOT_FOUND: Unknown browser flow "${slug}"`);
          }
          return { flow };
        }

        case "save": {
          if (!args.flow || typeof args.flow !== "object" || Array.isArray(args.flow)) {
            throw new Error("INVALID_ARGUMENT: `flow` object is required for operation 'save'");
          }
          const validated = BrowserFlowSchema.parse(args.flow);
          const commitMessage =
            typeof args.commitMessage === "string" ? args.commitMessage.trim() : undefined;
          return ctx.knowledge.saveBrowserFlow(validated, {
            ...(commitMessage ? { commitMessage } : {}),
          });
        }

        case "delete": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) throw new Error("INVALID_ARGUMENT: `slug` is required for operation 'delete'");
          const res = await ctx.knowledge.deleteBrowserFlow(slug);
          return { ok: true, ...res };
        }

        case "compile": {
          const explicitLeaseId =
            typeof args.leaseId === "string" && args.leaseId.trim().length > 0
              ? args.leaseId.trim()
              : undefined;
          const lease = ctx.browserLeases.resolveForSession(toolCtx.sessionId, explicitLeaseId);
          const pausedEntry = ctx.pausedLeases.get(lease.leaseId);
          if (pausedEntry) {
            return {
              paused: true,
              takeoverId: pausedEntry.takeoverId,
              leaseId: lease.leaseId,
              nodeId: lease.nodeId,
              profileId: lease.profileId,
              mode: "async_handoff",
              instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
            };
          }
          if (
            !lease.ephemeral &&
            ctx.services.browser.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId)
          ) {
            throw new Error(
              `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${lease.profileId}" on node "${lease.nodeId}" is currently locked for interactive human takeover.`,
            );
          }
          const compileParams = BrowserFlowCompileParamsSchema.parse({
            leaseId: lease.leaseId,
            slug: args.slug,
            name: args.name,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.allowedDomains !== undefined ? { allowedDomains: args.allowedDomains } : {}),
            ...(Array.isArray(args.inputs) ? { inputs: args.inputs } : {}),
            ...(args.assertions !== undefined ? { assertions: args.assertions } : {}),
            ...(args.tags !== undefined ? { tags: args.tags } : {}),
            ...(args.draftSteps !== undefined ? { draftSteps: args.draftSteps } : {}),
            ...(args.maxSteps !== undefined ? { maxSteps: args.maxSteps } : {}),
          });
          const compiled = await ctx.nodeBridge.callNodeRpc<{
            flow: BrowserFlow;
            recordedEntryCount: number;
            compiledStepCount: number;
            skippedUnstableSteps: number;
            parameterizedInputs?: string[];
          }>(lease.nodeId, "browser.flow_compile", compileParams, { timeoutMs: 30_000 });
          const validatedFlow = BrowserFlowSchema.parse(compiled.flow);
          assertNoSecrets(JSON.stringify(validatedFlow));

          if (args.save === true) {
            const commitMessage =
              typeof args.commitMessage === "string" ? args.commitMessage.trim() : undefined;
            const saved = await ctx.knowledge.saveBrowserFlow(validatedFlow, {
              ...(commitMessage ? { commitMessage } : {}),
            });
            return {
              ...compiled,
              flow: saved.flow,
              saved: true,
              path: saved.path,
              commitOid: saved.commitOid,
              changed: saved.changed,
            };
          }
          return {
            ...compiled,
            flow: validatedFlow,
            saved: false,
          };
        }

        case "run": {
          const slug = typeof args.slug === "string" ? args.slug.trim() : "";
          if (!slug) throw new Error("INVALID_ARGUMENT: `slug` is required for operation 'run'");
          const flow = ctx.knowledge.getBrowserFlow(slug);
          if (!flow) {
            throw new Error(`BROWSER_FLOW_NOT_FOUND: Unknown browser flow "${slug}"`);
          }
          const resolved = await resolveOrAcquireFlowLease(flow, {
            leaseId: typeof args.leaseId === "string" ? args.leaseId : undefined,
            nodeId: typeof args.nodeId === "string" ? args.nodeId : undefined,
            profileId: typeof args.profileId === "string" ? args.profileId : undefined,
            ephemeral: args.ephemeral === true,
          });
          if (resolved.paused) return resolved.response;

          return executeFlowOnLease(resolved.lease, flow, {
            inputs:
              args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
                ? (args.inputs as Record<string, string | number | boolean>)
                : undefined,
            startStepIndex:
              typeof args.startStepIndex === "number" ? args.startStepIndex : undefined,
            timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
            finalObserve:
              typeof args.finalObserve === "string"
                ? (args.finalObserve as "delta_snapshot" | "snapshot" | "screenshot" | "url" | "none")
                : undefined,
          });
        }

        case "heal": {
          const parsed = BrowserFlowHealParamsSchema.parse(args);
          const existing = ctx.knowledge.getBrowserFlow(parsed.slug);
          if (!existing) {
            throw new Error(`BROWSER_FLOW_NOT_FOUND: Unknown browser flow "${parsed.slug}"`);
          }
          if (parsed.stepIndex >= existing.steps.length) {
            throw new Error(
              `INVALID_ARGUMENT: stepIndex ${parsed.stepIndex} out of range for flow "${parsed.slug}" (${existing.steps.length} steps)`,
            );
          }
          assertNoSecrets(JSON.stringify(parsed.newLocators));

          const patchedSteps = existing.steps.map((step, idx) => {
            if (idx !== parsed.stepIndex) return step;
            if (step.op === "extract" && step.extract) {
              return {
                ...step,
                extract: {
                  ...step.extract,
                  selector: parsed.newLocators[0]!,
                },
              };
            }
            return {
              ...step,
              locators: [...parsed.newLocators],
            };
          });

          const nextVersion = existing.version + 1;
          const patchedFlow = BrowserFlowSchema.parse({
            ...existing,
            version: nextVersion,
            selfHealCount: existing.selfHealCount + 1,
            lastVerifiedAt: Date.now(),
            steps: patchedSteps,
          });

          const saved = await ctx.knowledge.saveBrowserFlow(patchedFlow, {
            commitMessage:
              parsed.commitMessage?.trim() ||
              `knowledge(browser-flow): heal ${parsed.slug} step #${parsed.stepIndex} (v${nextVersion})`,
          });

          if (!parsed.replayRemaining) {
            return {
              healed: true,
              flow: saved.flow,
              path: saved.path,
              commitOid: saved.commitOid,
              changed: saved.changed,
            };
          }

          const resolved = await resolveOrAcquireFlowLease(saved.flow, {
            leaseId: parsed.leaseId,
            nodeId: parsed.nodeId,
            profileId: parsed.profileId,
          });
          if (resolved.paused) {
            return {
              healed: true,
              flow: saved.flow,
              path: saved.path,
              commitOid: saved.commitOid,
              replay: resolved.response,
            };
          }

          const replay = await executeFlowOnLease(resolved.lease, saved.flow, {
            inputs: parsed.inputs,
            startStepIndex: parsed.stepIndex,
            timeoutMs: parsed.timeoutMs,
            finalObserve: parsed.finalObserve,
          });
          return {
            healed: true,
            flow: saved.flow,
            path: saved.path,
            commitOid: saved.commitOid,
            replay,
          };
        }

        default:
          throw new Error(
            `INVALID_ARGUMENT: \`operation\` must be one of list, get, save, compile, run, heal, delete (got "${operation}")`,
          );
      }
    },
  );
}
