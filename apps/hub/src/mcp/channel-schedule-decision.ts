import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  AskDecisionInputSchema,
  OutboundResponseSchema,
  ScheduleWakeupInputSchema,
  type DecisionRequestRecord,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

/**
 * Registers the 5 `channel` (1) + `scheduling` (3) + `decisions` (1) MCP tools:
 * - `nous_channel_send`
 * - `nous_schedule_wakeup`
 * - `nous_schedule_list`
 * - `nous_schedule_cancel`
 * - `nous_ask_decision`
 */
export function registerChannelScheduleDecisionMcpTools(ctx: HubContext): void {
  // L2: Credential-isolated IM outbound send (credentials never enter Agent child process!)
  ctx.tools.registerTool(
    {
      name: "nous_channel_send",
      description:
        "Send an outbound message to a registered IM channel using Hub-isolated credentials. Always requires Owner L2 approval.",
      level: "L2",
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
        threadKey: typeof args.threadKey === "string" ? args.threadKey : undefined,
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
    }),
  );

  // ---------- Scheduling Tools (One-Shot Delayed Wakeups) ----------

  ctx.tools.registerTool(
    {
      name: "nous_schedule_wakeup",
      description:
        "Schedule a one-shot delayed self-wakeup turn for the current session (or another active session in the same bot/tree) after an external async operation (CI, deploy, delayed check) without burning turns polling. Provide exactly one of delaySeconds (10..604800) or runAt (ISO-8601).",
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
              "Optional: remove row automatically after firing (default false, keeps audit history).",
          },
        },
        required: ["prompt"],
      },
    },
    async (args, toolCtx) => {
      const parsed = ScheduleWakeupInputSchema.safeParse(args);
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
          autoDelete: input.autoDelete ?? false,
          kind: "turn",
          botId: targetSess.botId,
          sessionId: targetSess.id,
          ...(cwd ? { cwd } : {}),
          prompt: input.prompt,
        });

        return {
          ok: true,
          wakeupId: job.id,
          runAt: new Date(job.runAt!).toISOString(),
          runAtMs: job.runAt,
          targetSessionId: job.sessionId ?? targetSess.id,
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
        "Cancel a pending one-shot delayed wakeup by wakeupId (scoped to the caller's session or bot).",
      level: "L1",
      group: "scheduling",
      inputSchema: {
        type: "object",
        properties: {
          wakeupId: {
            type: "string",
            description: "The wakeupId returned by nous_schedule_wakeup.",
          },
        },
        required: ["wakeupId"],
      },
    },
    async (args, toolCtx) => {
      const wakeupId = typeof args.wakeupId === "string" ? args.wakeupId.trim() : "";
      if (!wakeupId) {
        throw new Error("INVALID_ARGUMENT: wakeupId is required");
      }
      try {
        const res = ctx.orchestrator.cancelOneShotWakeup(wakeupId, {
          sessionId: toolCtx.sessionId,
          botId: toolCtx.botId,
        });
        return {
          ok: true,
          wakeupId: res.job.id,
          cancelled: res.cancelled,
          ...(res.alreadyFired ? { alreadyFired: true } : {}),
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
      const parsed = AskDecisionInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new Error(
          `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
        );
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
      }));

      let decision: DecisionRequestRecord;
      try {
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
        instruction:
          "Decision card sent to owner. Stop further tool calls and end your turn; Hub will automatically resume this session once the owner answers.",
      };
    },
  );
}
