import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  AskDecisionInputSchema,
  CancelWakeupInputSchema,
  OutboundResponseSchema,
  ScheduleWakeupInputSchema,
  type DecisionRequestRecord,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { normalizeOptionalString } from "./input-normalize.js";

const RAW_INTERNAL_ID_RE =
  /\b(?:(?:sess|dec|wkp|cron|ws|job|run|eff|evt|batch|btk|appr|wt)_[a-f0-9_-]{6,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40})\b/gi;
const PROSE_NUMBERED_OPTIONS_RE =
  /(?:^|[\n\r]|\s)(?:1[.)、]|（1）|\(1\))\s+\S+[\s\S]{1,400}(?:[\n\r]|\s)(?:2[.)、]|（2）|\(2\))\s+\S+/u;

export interface DecisionQualityLintResult {
  hardErrors: string[];
  warnings: string[];
}

/**
 * Evaluates user-facing quality of a `nous_ask_decision` payload:
 * - Hard-rejects prose-only choices with empty/insufficient `options` when `allowCustomText: false`
 *   (or numbered choices embedded in prose while passing 0 structured options).
 * - Returns non-breaking warnings for verbose questions, leaked internal IDs/UUIDs/40-char git SHAs,
 *   or redundant numbered choices in prose.
 */
export function lintDecisionCardQuality(rawArgs: Record<string, unknown>): DecisionQualityLintResult {
  const hardErrors: string[] = [];
  const warnings: string[] = [];

  const title = typeof rawArgs.title === "string" ? rawArgs.title.trim() : "";
  const question = typeof rawArgs.question === "string" ? rawArgs.question.trim() : "";
  const contextMd = typeof rawArgs.contextMd === "string" ? rawArgs.contextMd.trim() : "";
  const rawOptions = Array.isArray(rawArgs.options) ? rawArgs.options : [];
  const allowCustomText = rawArgs.allowCustomText !== false;

  const hasNumberedOptionsInQuestion = PROSE_NUMBERED_OPTIONS_RE.test(question);
  const hasNumberedOptionsInContext = PROSE_NUMBERED_OPTIONS_RE.test(contextMd);

  if (rawOptions.length === 0) {
    if (!allowCustomText) {
      hardErrors.push(
        "options cannot be empty when allowCustomText is false; provide 2..8 structured options",
      );
    }
    if (hasNumberedOptionsInQuestion || hasNumberedOptionsInContext) {
      const msg =
        "Detected numbered options (1. ... 2. ...) in prose while passing 0 structured options; move choices into the structured `options` array";
      hardErrors.push(msg);
      warnings.push(msg);
    }
  } else if (rawOptions.length < 2 && !allowCustomText) {
    hardErrors.push(
      "options must contain at least 2 structured choices when allowCustomText is false",
    );
  } else if (hasNumberedOptionsInQuestion) {
    warnings.push(
      "Avoid duplicating numbered choices (1. ... 2. ...) inside `question` prose when structured `options` are already provided.",
    );
  }

  if (question.length > 500) {
    warnings.push(
      `question is ${question.length} characters (> 500); keep the decision question concise and move background details into contextMd.`,
    );
  } else if (question.length > 220) {
    warnings.push(
      `question is ${question.length} characters; keep user-facing decision questions concise (<= 220 chars) and put detailed context in contextMd.`,
    );
  }

  const leakedIds = new Set<string>();
  const scanForIds = (text: string) => {
    if (!text) return;
    for (const match of text.matchAll(RAW_INTERNAL_ID_RE)) {
      if (match[0]) leakedIds.add(match[0]);
    }
  };
  scanForIds(title);
  scanForIds(question);
  for (const opt of rawOptions) {
    if (opt && typeof opt === "object" && typeof (opt as { label?: unknown }).label === "string") {
      scanForIds((opt as { label: string }).label);
    }
  }
  if (leakedIds.size > 0) {
    const sample = [...leakedIds].slice(0, 3).join(", ");
    warnings.push(
      `Avoid exposing raw internal IDs, UUIDs, or 40-char hashes in user-facing title/question/options (found: ${sample}). Use human-readable labels instead.`,
    );
  }

  return { hardErrors, warnings };
}

/**
 * Registers the 5 `channel` (1) + `scheduling` (3) + `decisions` (1) MCP tools:
 * - `nous_channel_send`
 * - `nous_schedule_wakeup`
 * - `nous_schedule_list`
 * - `nous_schedule_cancel`
 * - `nous_ask_decision`
 */
export function registerChannelScheduleDecisionMcpTools(ctx: HubContext): void {
  // Confirm-only redline: Credential-isolated IM outbound send (credentials never enter Agent child process!)
  ctx.tools.registerTool(
    {
      name: "nous_channel_send",
      description:
        "Send an outbound message to a registered IM channel using Hub-isolated credentials. Always requires single-use Owner confirmation.",
      access: "confirm",
      allowSessionCache: false,
      group: "channel",
      inputSchema: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          conversationKey: { type: "string" },
          threadKey: { type: "string" },
          markdown: { type: "string" },
          isExternalGroup: { type: "boolean" },
        },
        required: ["channelId", "conversationKey", "markdown"],
      },
    },
    async (args) => {
      const channelId = String(args.channelId ?? "");
      const response = OutboundResponseSchema.parse({
        conversationKey: String(args.conversationKey ?? ""),
        threadKey: normalizeOptionalString(args.threadKey),
        markdown: String(args.markdown ?? ""),
      });
      const sent = await ctx.channels.send(channelId, response);
      const adapter = ctx.channels.getAdapter(channelId);
      return {
        channelId,
        externalMessageIds: sent.map((s) => s.externalMessageId),
        recallSupported: Boolean(adapter?.capabilities.recall),
        recallWindowEndsAt: Date.now() + 120_000,
      };
    },
    (args) => ({
      summary: `${args.isExternalGroup ? "[EXTERNAL GROUP DOUBLE-CONFIRM] " : ""}Send outbound message via channel "${String(args.channelId)}" to "${String(args.conversationKey)}"`,
      commandPreview: String(args.markdown ?? "").slice(0, 300),
      matchedRule: "hub_tool:nous_channel_send",
    }),
    {
      resolveLevel: () => ({
        access: "confirm",
        allowSessionCache: false,
        denyAllowSession: true,
      }),
    },
  );

  // ---------- Scheduling Tools (One-Shot Delayed Wakeups) ----------

  ctx.tools.registerTool(
    {
      name: "nous_schedule_wakeup",
      description:
        "Schedule a non-blocking, Hub-persisted one-shot delayed self-wakeup turn for the current session (or another active session in the same bot/tree) after an external async operation (CI, deploy, delayed check) without burning turns polling. Always use nous_schedule_wakeup for long delayed waits rather than client-native blocking schedule/timer tools (which keep the ACP turn open until timeout). Provide exactly one of delaySeconds (10..604800) or runAt (ISO-8601).",
      level: "L1",
      group: "scheduling",
      inputSchema: {
        type: "object",
        properties: {
          delaySeconds: {
            type: "number",
            minimum: 10,
            maximum: 604800,
            description: "Delay in seconds (10 to 604800 / 7 days). Mutually exclusive with runAt.",
          },
          runAt: {
            type: "string",
            description:
              "Future ISO-8601 timestamp (e.g. '2026-12-26T18:00:00Z'). Mutually exclusive with delaySeconds.",
          },
          prompt: {
            type: "string",
            description: "Wakeup prompt injected when the timer fires.",
          },
          title: {
            type: "string",
            description: "Optional concise label for this wakeup.",
          },
          targetSessionId: {
            type: "string",
            description: "Optional target session ID (defaults to current session).",
          },
          autoDelete: {
            type: "boolean",
            description:
              "Optional: remove row automatically after firing (default true; audit event is always preserved in session history).",
          },
        },
        required: ["prompt"],
      },
    },
    async (args, toolCtx) => {
      const normalizedArgs: Record<string, unknown> = {
        ...args,
        runAt: normalizeOptionalString(args.runAt),
        title: normalizeOptionalString(args.title),
        targetSessionId: normalizeOptionalString(args.targetSessionId),
      };
      const parsed = ScheduleWakeupInputSchema.safeParse(normalizedArgs);
      if (!parsed.success) {
        throw new Error(
          `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
        );
      }
      const input = parsed.data;
      const now = Date.now();
      let runAtMs: number;
      if (input.delaySeconds !== undefined) {
        runAtMs = now + Math.round(input.delaySeconds * 1000);
      } else {
        const parsedMs = Date.parse(input.runAt!);
        if (!Number.isFinite(parsedMs)) {
          throw new Error(`INVALID_RUN_AT: Unable to parse ISO-8601 timestamp "${input.runAt}"`);
        }
        if (parsedMs <= now) {
          throw new Error(`INVALID_RUN_AT: runAt must be in the future (got "${input.runAt}")`);
        }
        runAtMs = Math.trunc(parsedMs);
      }

      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: Unknown caller session "${toolCtx.sessionId}"`);
      }

      const targetSessionId = input.targetSessionId?.trim() || toolCtx.sessionId;
      const targetSess = ctx.orchestrator.getSession(targetSessionId);
      if (!targetSess) {
        throw new Error(`SESSION_NOT_FOUND: Unknown target session "${targetSessionId}"`);
      }
      if (targetSess.status === "closed" || targetSess.rolledOverTo !== null) {
        throw new Error(
          `SESSION_CLOSED: Target session "${targetSessionId}" is closed or rolled over`,
        );
      }
      if (
        targetSess.id !== callerSess.id &&
        targetSess.botId !== callerSess.botId &&
        targetSess.rootSessionId !== callerSess.rootSessionId
      ) {
        throw new Error(
          `FORBIDDEN_TARGET_SESSION: Cannot schedule wakeup for unrelated session "${targetSessionId}"`,
        );
      }
      if (ctx.orchestrator.isReadOnlyOrNonOwnerSession(targetSess.id)) {
        throw new Error(
          `FORBIDDEN_BY_L0_POLICY: Cannot schedule wakeup into L0 read-only session "${targetSessionId}"`,
        );
      }

      const targetBot = ctx.orchestrator.getBot(targetSess.botId);
      const cwd =
        ctx.sessionLastCwd.get(targetSess.id) ?? targetSess.worktreePath ?? targetBot?.homeDir;
      const derivedTitle =
        input.title?.trim() ||
        input.prompt.trim().replace(/\s+/g, " ").slice(0, 64) ||
        "Scheduled wakeup";

      try {
        const job = ctx.orchestrator.createCronJob({
          name: derivedTitle,
          scheduleMode: "once",
          cronExpr: "",
          runAt: runAtMs,
          autoDelete: input.autoDelete ?? true,
          kind: "turn",
          botId: targetSess.botId,
          sessionId: targetSess.id,
          ...(cwd ? { cwd } : {}),
          prompt: input.prompt,
        });

        ctx.broadcastUi({
          scope: "durable",
          event: {
            kind: "cron_updated",
            sessionId: job.sessionId ?? targetSess.id,
            payload: {
              action: "created",
              cronJobId: job.id,
              scheduleMode: "once",
              sessionId: job.sessionId ?? targetSess.id,
            },
            createdAt: Date.now(),
          },
        });

        return {
          ok: true,
          wakeupId: job.id,
          runAt: new Date(job.runAt!).toISOString(),
          runAtMs: job.runAt,
          targetSessionId: job.sessionId ?? targetSess.id,
          autoDelete: job.autoDelete,
          mode: "once" as const,
        };
      } catch (err) {
        if (err instanceof GuardrailError) {
          throw new Error(`${err.code}: ${err.message}`);
        }
        throw err;
      }
    },
  );

  ctx.tools.registerTool(
    {
      name: "nous_schedule_list",
      description:
        "List one-shot delayed wakeups scheduled for the current session (default) or bot. Defaults to active pending wakeups only.",
      level: "L0",
      group: "scheduling",
      inputSchema: {
        type: "object",
        properties: {
          scope: {
            type: "string",
            enum: ["session", "bot"],
            description: "Scope of wakeups to list ('session' default, or 'bot').",
          },
          includeCompleted: {
            type: "boolean",
            description: "Include already fired or cancelled one-shot wakeups (default false).",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const scope = args.scope === "bot" ? "bot" : "session";
      const includeCompleted = args.includeCompleted === true;
      const jobs = ctx.orchestrator.listCronJobs({
        scheduleMode: "once",
        ...(scope === "bot" ? { botId: toolCtx.botId } : { sessionId: toolCtx.sessionId }),
        activeOnly: !includeCompleted,
      });
      return {
        ok: true,
        scope,
        wakeups: jobs.map((j) => ({
          wakeupId: j.id,
          title: j.name,
          prompt: j.prompt ?? "",
          runAt: j.runAt ? new Date(j.runAt).toISOString() : null,
          runAtMs: j.runAt ?? null,
          targetSessionId: j.sessionId ?? null,
          botId: j.botId ?? null,
          enabled: j.enabled,
          firedAt: j.firedAt ? new Date(j.firedAt).toISOString() : null,
          firedAtMs: j.firedAt ?? null,
          cancelledAt: j.cancelledAt ? new Date(j.cancelledAt).toISOString() : null,
          cancelledAtMs: j.cancelledAt ?? null,
          cancelledBySessionId: j.cancelledBySessionId ?? null,
          cancelReason: j.cancelReason ?? null,
          mode: j.scheduleMode,
          createdAt: j.createdAt,
        })),
      };
    },
  );

  ctx.tools.registerTool(
    {
      name: "nous_schedule_cancel",
      description:
        "Cancel a pending one-shot delayed wakeup by wakeupId (scoped to the caller's session or bot). Pass a concise `reason` explaining why—especially when cancelling another session's wakeup so the target session's timeline clearly shows why its scheduled wakeup was cancelled.",
      level: "L1",
      group: "scheduling",
      inputSchema: {
        type: "object",
        properties: {
          wakeupId: {
            type: "string",
            description: "The wakeupId returned by nous_schedule_wakeup.",
          },
          reason: {
            type: "string",
            maxLength: 500,
            description:
              "Optional concise cancellation reason (max 500 chars). Strongly recommended when cancelling another session's wakeup.",
          },
        },
        required: ["wakeupId"],
      },
    },
    async (args, toolCtx) => {
      const normalizedArgs: Record<string, unknown> = {
        ...args,
        reason: normalizeOptionalString(args.reason),
      };
      const parsed = CancelWakeupInputSchema.safeParse(normalizedArgs);
      if (!parsed.success) {
        throw new Error(
          `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
        );
      }
      const { wakeupId, reason } = parsed.data;
      const safeReason = reason ? redactSecrets(reason).trim() : undefined;
      try {
        const res = ctx.orchestrator.cancelOneShotWakeup(wakeupId, {
          sessionId: toolCtx.sessionId,
          botId: toolCtx.botId,
          ...(safeReason ? { reason: safeReason } : {}),
        });
        if (res.cancelled) {
          ctx.broadcastUi({
            scope: "durable",
            event: {
              kind: "cron_updated",
              ...(res.job.sessionId ? { sessionId: res.job.sessionId } : {}),
              payload: {
                action: "cancelled",
                cronJobId: res.job.id,
                scheduleMode: "once",
                ...(res.job.sessionId ? { sessionId: res.job.sessionId } : {}),
                ...(res.job.cancelledAt ? { cancelledAt: res.job.cancelledAt } : {}),
                ...(res.job.cancelledBySessionId
                  ? { cancelledBySessionId: res.job.cancelledBySessionId }
                  : {}),
                ...(res.job.cancelReason ? { cancelReason: res.job.cancelReason } : {}),
              },
              createdAt: Date.now(),
            },
          });
        }
        return {
          ok: true,
          wakeupId: res.job.id,
          cancelled: res.cancelled,
          ...(res.alreadyFired ? { alreadyFired: true } : {}),
          ...(res.job.cancelledAt ? { cancelledAt: res.job.cancelledAt } : {}),
          ...(res.job.cancelledBySessionId
            ? { cancelledBySessionId: res.job.cancelledBySessionId }
            : {}),
          ...(res.job.cancelReason ? { cancelReason: res.job.cancelReason } : {}),
          ...(res.job.sessionId ? { targetSessionId: res.job.sessionId } : {}),
          crossSessionNotified: res.crossSessionNotified,
        };
      } catch (err) {
        if (err instanceof GuardrailError) {
          throw new Error(`${err.code}: ${err.message}`);
        }
        throw err;
      }
    },
  );

  // ---------- Structured Decision Cards Tool ----------

  ctx.tools.registerTool(
    {
      name: "nous_ask_decision",
      description:
        "Ask the human owner a structured single-select or multi-select question (2..8 options, with optional custom text fallback) via an interactive Decision Card in both chat and the Needs You inbox. Returns immediately with an async_handoff receipt; stop further tool calls and end your turn so Hub pauses the session and resumes automatically once answered.",
      level: "L1",
      group: "decisions",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Concise card heading (max 160 chars)." },
          question: {
            type: "string",
            description: "Single focused question for the owner (max 300 chars).",
          },
          contextMd: {
            type: "string",
            description: "Optional concise Markdown summary providing decision context.",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 8,
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Optional stable option identifier." },
                label: { type: "string", description: "Short option label shown on button/checkbox." },
                description: {
                  type: "string",
                  description: "Optional concise tradeoff or explanation.",
                },
                recommended: { type: "boolean", description: "Highlight as the recommended option." },
                grantBundle: {
                  type: "array",
                  maxItems: 8,
                  description:
                    "Optional Soft L2 capability grants atomically minted to the workstream (or task tree) with a bounded TTL when the owner approves this option. Hard L2 rules and wildcards are strictly forbidden.",
                  items: {
                    type: "object",
                    properties: {
                      matchedRule: {
                        type: "string",
                        description:
                          "Specific Soft L2 rule ID (e.g. git_push_feature, rm_recursive_force). Wildcards and Hard L2 rules are forbidden.",
                      },
                      targetScope: {
                        type: "string",
                        description: "Optional target scope filter (defaults to '*').",
                      },
                      ttlMs: {
                        type: "number",
                        description:
                          "Optional grant TTL in milliseconds (60000..259200000, default 86400000 / 24h).",
                      },
                      label: {
                        type: "string",
                        description: "Optional human-readable label displayed to the owner.",
                      },
                    },
                    required: ["matchedRule"],
                  },
                },
              },
              required: ["label"],
            },
          },
          multiSelect: {
            type: "boolean",
            description: "Allow selecting multiple options (default false).",
          },
          allowCustomText: {
            type: "boolean",
            description: "Allow the owner to provide a freeform custom text answer (default true).",
          },
        },
        required: ["title", "question", "options"],
      },
    },
    async (args, toolCtx) => {
      const quality = lintDecisionCardQuality(args);
      if (quality.hardErrors.length > 0) {
        throw new Error(`INVALID_ARGUMENT: ${quality.hardErrors.join("; ")}`);
      }
      const normalizedOptions = Array.isArray(args.options)
        ? args.options.map((opt) => {
            if (!opt || typeof opt !== "object" || Array.isArray(opt)) return opt;
            const o = opt as Record<string, unknown>;
            const cleanId = normalizeOptionalString(o.id);
            const cleanGrantBundle = Array.isArray(o.grantBundle)
              ? o.grantBundle.map((item) => {
                  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
                  const g = item as Record<string, unknown>;
                  return {
                    ...g,
                    targetScope: normalizeOptionalString(g.targetScope),
                    label: normalizeOptionalString(g.label),
                  };
                })
              : o.grantBundle;
            return {
              ...o,
              ...(cleanId !== undefined ? { id: cleanId } : { id: undefined }),
              ...(o.grantBundle !== undefined ? { grantBundle: cleanGrantBundle } : {}),
            };
          })
        : args.options;
      const parsed = AskDecisionInputSchema.safeParse({
        ...args,
        ...(args.options !== undefined ? { options: normalizedOptions } : {}),
      });
      if (!parsed.success) {
        const schemaMsg = parsed.error.issues
          .map((i) => `${i.path.join(".") || "args"}: ${i.message}`)
          .join("; ");
        const hintSuffix =
          quality.warnings.length > 0 ? ` | Quality hints: ${quality.warnings.join("; ")}` : "";
        throw new Error(`INVALID_ARGUMENT: ${schemaMsg}${hintSuffix}`);
      }
      const input = parsed.data;
      const safeTitle = redactSecrets(input.title);
      const safeQuestion = redactSecrets(input.question);
      const safeContextMd = input.contextMd ? redactSecrets(input.contextMd) : undefined;
      const safeOptions = input.options.map((opt) => ({
        ...(opt.id ? { id: opt.id } : {}),
        label: redactSecrets(opt.label),
        ...(opt.description ? { description: redactSecrets(opt.description) } : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
        ...(opt.grantBundle && opt.grantBundle.length > 0
          ? {
              grantBundle: opt.grantBundle.map((item) => ({
                matchedRule: item.matchedRule,
                targetScope: redactSecrets(item.targetScope),
                ttlMs: item.ttlMs,
                ...(item.label ? { label: redactSecrets(item.label) } : {}),
              })),
            }
          : {}),
      }));

      let decision: DecisionRequestRecord;
      try {
        ctx.services.decisions.validateOptionGrantBundles(safeOptions);
        decision = ctx.orchestrator.createDecisionRequest({
          sessionId: toolCtx.sessionId,
          botId: toolCtx.botId,
          title: safeTitle,
          ...(safeContextMd ? { contextMd: safeContextMd } : {}),
          question: safeQuestion,
          options: safeOptions,
          multiSelect: input.multiSelect,
          allowCustomText: input.allowCustomText,
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          throw new Error(`${err.code}: ${err.message}`);
        }
        throw err;
      }

      ctx.services.decisions.broadcastDecisionsUpdated("created", decision);

      return {
        ok: true,
        mode: "async_handoff" as const,
        decisionId: decision.id,
        status: decision.status,
        ...(quality.warnings.length > 0 ? { qualityWarnings: quality.warnings } : {}),
        instruction:
          "Decision card sent to owner. Stop further tool calls and end your turn; Hub will automatically resume this session once the owner answers.",
      };
    },
  );
}
