import { randomUUID } from "node:crypto";
import { redactSecrets } from "@nous/knowledge";
import {
  DelegationWakePolicySchema,
  EffortLevelSchema,
  ExternalDelegationCallbackInputSchema,
  ExternalDelegationCreateInputSchema,
  ExternalDelegationUpdateInputSchema,
  isExternalDelegationTerminalStatus,
  SessionContextModeSchema,
  type DelegationWakePolicy,
  type FederationDelegateBatchTaskInput,
} from "@nous/protocol";
import type {
  DelegatedTaskInput,
  HubContext,
  PreparedDelegatedTask,
} from "../context.js";
import {
  broadcastExternalDelegationUpdated,
  buildExternalDelegationCallbackUrl,
  dispatchExternalDelegationWakeup,
  emitFederationCompletedHook,
} from "../routes/federation.js";
import {
  normalizeOptionalNullableString,
  normalizeOptionalString,
  parseOptionalEnum,
} from "./input-normalize.js";

function normalizeFederationRaceSpec(
  rawRace: unknown,
): import("@nous/protocol").FederationRaceSpec | undefined {
  if (!rawRace || typeof rawRace !== "object" || Array.isArray(rawRace)) {
    return undefined;
  }
  const raceObj = rawRace as Record<string, unknown>;
  const rawTargets = Array.isArray(raceObj.targets) ? raceObj.targets : undefined;
  const normalizedTargets = rawTargets?.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const t = entry as Record<string, unknown>;
    const laneId = normalizeOptionalString(t.laneId);
    const label = normalizeOptionalString(t.label);
    const nodeId = normalizeOptionalString(t.nodeId);
    const provider = normalizeOptionalString(t.provider);
    const model = normalizeOptionalString(t.model);
    const effort = normalizeOptionalString(t.effort);
    const baseRef = normalizeOptionalString(t.baseRef);
    return {
      ...t,
      botId: typeof t.botId === "string" ? t.botId.trim() : t.botId,
      ...(laneId !== undefined ? { laneId } : { laneId: undefined }),
      ...(label !== undefined ? { label } : { label: undefined }),
      ...(nodeId !== undefined ? { nodeId } : { nodeId: undefined }),
      ...(provider !== undefined ? { provider } : { provider: undefined }),
      ...(model !== undefined ? { model } : { model: undefined }),
      ...(effort !== undefined ? { effort } : { effort: undefined }),
      ...(baseRef !== undefined ? { baseRef } : { baseRef: undefined }),
    };
  });
  const isolationMode = normalizeOptionalString(raceObj.isolationMode);
  const baseRef = normalizeOptionalString(raceObj.baseRef);
  const projectId = normalizeOptionalString(raceObj.projectId);
  const wakePolicy = normalizeOptionalString(raceObj.wakePolicy);
  return {
    ...raceObj,
    ...(normalizedTargets !== undefined ? { targets: normalizedTargets } : {}),
    ...(isolationMode !== undefined ? { isolationMode } : { isolationMode: undefined }),
    ...(baseRef !== undefined ? { baseRef } : { baseRef: undefined }),
    ...(projectId !== undefined ? { projectId } : { projectId: undefined }),
    ...(wakePolicy !== undefined ? { wakePolicy } : { wakePolicy: undefined }),
  } as import("@nous/protocol").FederationRaceSpec;
}

/**
 * Registers the 7 `delegation` MCP tools:
 * - `nous_bot_delegate`
 * - `nous_bot_delegate_batch`
 * - `nous_session_send`
 * - `nous_external_delegation_track`
 * - `nous_federation_list_peers`
 * - `nous_federation_delegate`
 * - `nous_federation_delegate_batch`
 */
export function registerDelegationMcpTools(ctx: HubContext): void {
  // L1: Cross-Bot non-blocking task delegation with workstream inheritance, worktree provisioning & monotonic permission narrowing
  ctx.tools.registerTool(
    {
      name: "nous_bot_delegate",
      description:
        "Delegate a task non-blocking to another Bot (on any connected Node) by creating or reusing a child session linked to the caller session. Inherits workstreamId, optionally provisions/reuses project worktrees, enforces monotonic permission narrowing, and wakes the parent when done (pass wakeParentOnComplete: false for clean one-way handoffs without parent callback wakeups).",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          targetBot: { type: "string", description: "Target Bot ID, name, or slug" },
          prompt: { type: "string", description: "Task prompt for the delegated Bot" },
          cwd: {
            type: "string",
            description: "Optional working directory (defaults to worktree or target Bot homeDir)",
          },
          nodeId: { type: "string", description: "Optional override Node ID" },
          entityKey: { type: "string", description: "Optional entity key for cycle detection" },
          targetSessionId: {
            type: "string",
            description: "Optional existing child session ID to reuse",
          },
          workstreamId: {
            type: "string",
            description: "Optional workstream ID override (defaults to caller session workstreamId)",
          },
          stageTag: {
            type: "string",
            description: "Optional stage label (e.g. research, dev, bugfix, review)",
          },
          contextMode: { type: "string", enum: ["standard", "minimal"] },
          projectId: {
            type: "string",
            description: "Optional project ID/name to provision or attach a worktree",
          },
          worktreeMode: {
            type: "string",
            enum: ["new_worktree", "existing_worktree", "main_checkout"],
          },
          createWorktree: { type: "boolean" },
          branch: { type: "string" },
          baseRef: { type: "string" },
          worktreeId: { type: "string" },
          worktreePath: { type: "string" },
          provider: { type: "string", description: "Optional provider override for the delegated child session" },
          model: { type: "string", description: "Optional model override for the delegated child session" },
          effort: {
            type: "string",
            enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            description: "Optional effort override",
          },
          fast: {
            type: "boolean",
            description: "Optional per-turn fast-mode override (applies ONLY to this turn without mutating sticky session defaults)",
          },
          useSandbox: { type: "boolean" },
          wakeParentOnComplete: {
            type: "boolean",
            default: true,
            description:
              "Whether completing this delegated task should wake the parent session with [CHILD_REPORT] (default true). Pass false for clean one-way handoffs (creates child with parentWakeupMode: 'muted', or suppresses parent wakeup for this turn when reusing targetSessionId).",
          },
          inheritedSoftGrants: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional list of Soft L2 rule IDs to inherit from the caller session (strictly intersection-checked against owner-approved active caller grants; Hard L2 rules are never inherited).",
          },
        },
        required: ["targetBot", "prompt"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      if (callerSess.edgeKind === "sidechat") {
        throw new Error(
          "SIDECHAT_DELEGATION_NOT_SUPPORTED: Hidden SideChat sessions cannot delegate tasks. Delegate from the main parent session or fork this SideChat into an independent session first.",
        );
      }
      const rawWorktreeMode = normalizeOptionalString(args.worktreeMode);
      const prepared = await ctx.services.delegation.prepareDelegatedTask(callerSess, {
        targetBot: String(args.targetBot ?? ""),
        prompt: String(args.prompt ?? ""),
        cwd: normalizeOptionalString(args.cwd),
        nodeId: normalizeOptionalString(args.nodeId),
        entityKey: normalizeOptionalString(args.entityKey),
        targetSessionId: normalizeOptionalString(args.targetSessionId),
        workstreamId: normalizeOptionalString(args.workstreamId),
        stageTag: normalizeOptionalString(args.stageTag),
        contextMode: parseOptionalEnum(args.contextMode, SessionContextModeSchema),
        projectId: normalizeOptionalString(args.projectId),
        worktreeMode:
          rawWorktreeMode === "new_worktree" ||
          rawWorktreeMode === "existing_worktree" ||
          rawWorktreeMode === "main_checkout"
            ? rawWorktreeMode
            : undefined,
        createWorktree: typeof args.createWorktree === "boolean" ? args.createWorktree : undefined,
        branch: normalizeOptionalString(args.branch),
        baseRef: normalizeOptionalString(args.baseRef),
        worktreeId: normalizeOptionalString(args.worktreeId),
        worktreePath: normalizeOptionalString(args.worktreePath),
        provider: normalizeOptionalString(args.provider),
        model: normalizeOptionalString(args.model),
        effort: parseOptionalEnum(args.effort, EffortLevelSchema),
        fast: typeof args.fast === "boolean" ? args.fast : undefined,
        useSandbox: typeof args.useSandbox === "boolean" ? args.useSandbox : undefined,
        wakeParentOnComplete:
          typeof args.wakeParentOnComplete === "boolean" ? args.wakeParentOnComplete : undefined,
        inheritedSoftGrants: Array.isArray(args.inheritedSoftGrants)
          ? args.inheritedSoftGrants
              .filter((x): x is string => typeof x === "string")
              .map((x) => x.trim())
              .filter((x) => x.length > 0)
          : undefined,
      });

      let receipt;
      try {
        receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
          callerId: `delegate:${toolCtx.sessionId}`,
          requestId: `del_${randomUUID().slice(0, 12)}`,
          sessionId: prepared.childSess.id,
          userPrompt: prepared.prompt,
          cwd: prepared.cwd,
          permissionLevel: toolCtx.permissionLevel,
          useSandbox: prepared.useSandbox,
          ...(prepared.turnEffortOverride !== undefined
            ? { effort: prepared.turnEffortOverride }
            : {}),
          ...(prepared.turnFastOverride !== undefined ? { fast: prepared.turnFastOverride } : {}),
          ...(prepared.wakeParentOnComplete === false ? { wakeParent: false } : {}),
        });
      } catch (err) {
        await ctx.services.delegation.rollbackPreparedTask(prepared);
        throw err;
      }

      return {
        toolCategory: "delegate" as const,
        delegatedSessionId: receipt.sessionId,
        childSessionId: receipt.sessionId,
        runId: receipt.runId,
        jobId: receipt.jobId,
        targetBotId: prepared.targetBot.id,
        targetBotName: prepared.targetBot.name,
        targetNodeId: prepared.childSess.nodeId,
        delegationDepth: prepared.childSess.delegationDepth,
        workstreamId: prepared.childSess.workstreamId,
        stageTag: prepared.childSess.stageTag,
        contextMode: prepared.childSess.contextMode,
        parentWakeupMode: prepared.childSess.parentWakeupMode,
        ...(prepared.childSess.projectId ? { projectId: prepared.childSess.projectId } : {}),
        ...(prepared.childSess.worktreeId ? { worktreeId: prepared.childSess.worktreeId } : {}),
        ...(prepared.childSess.worktreePath
          ? { worktreePath: prepared.childSess.worktreePath }
          : {}),
        ...(prepared.childSess.branchName ? { branchName: prepared.childSess.branchName } : {}),
        ...(prepared.inheritedSoftGrants && prepared.inheritedSoftGrants.length > 0
          ? { inheritedSoftGrants: prepared.inheritedSoftGrants }
          : {}),
      };
    },
  );

  // L1: Batch parallel fan-out delegation with barrier wake policy (`wait_all_or_error` | `wait_all` | `immediate`)
  ctx.tools.registerTool(
    {
      name: "nous_bot_delegate_batch",
      description:
        "Fan out multiple delegated Bot tasks in parallel as a coordinated batch. Controls parent wakeup with `wakePolicy` (`wait_all_or_error` default, `wait_all`, or `immediate`) and enforces monotonic permission narrowing.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                targetBot: { type: "string" },
                prompt: { type: "string" },
                cwd: { type: "string" },
                nodeId: { type: "string" },
                entityKey: { type: "string" },
                targetSessionId: { type: "string" },
                workstreamId: { type: "string" },
                stageTag: { type: "string" },
                contextMode: { type: "string", enum: ["standard", "minimal"] },
                projectId: { type: "string" },
                worktreeMode: {
                  type: "string",
                  enum: ["new_worktree", "existing_worktree", "main_checkout"],
                },
                createWorktree: { type: "boolean" },
                branch: { type: "string" },
                baseRef: { type: "string" },
                worktreeId: { type: "string" },
                worktreePath: { type: "string" },
                provider: { type: "string" },
                model: { type: "string" },
                effort: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
                fast: { type: "boolean" },
                useSandbox: { type: "boolean" },
                inheritedSoftGrants: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: ["targetBot", "prompt"],
            },
          },
          wakePolicy: {
            type: "string",
            enum: ["wait_all_or_error", "wait_all", "immediate"],
            default: "wait_all_or_error",
          },
        },
        required: ["tasks"],
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      if (callerSess.edgeKind === "sidechat") {
        throw new Error(
          "SIDECHAT_DELEGATION_NOT_SUPPORTED: Hidden SideChat sessions cannot run batch delegations. Delegate from the main parent session or fork this SideChat into an independent session first.",
        );
      }
      const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
      if (rawTasks.length === 0) {
        throw new Error("tasks must be a non-empty array");
      }
      const wakePolicy: DelegationWakePolicy =
        parseOptionalEnum(args.wakePolicy, DelegationWakePolicySchema) ?? "wait_all_or_error";

      // Parse & pre-validate ALL tasks BEFORE creating any remote worktree or child session
      const normalizedTasks: DelegatedTaskInput[] = rawTasks.map((item) => {
        const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const rawWorktreeMode = normalizeOptionalString(obj.worktreeMode);
        return {
          targetBot: String(obj.targetBot ?? ""),
          prompt: String(obj.prompt ?? ""),
          cwd: normalizeOptionalString(obj.cwd),
          nodeId: normalizeOptionalString(obj.nodeId),
          entityKey: normalizeOptionalString(obj.entityKey),
          targetSessionId: normalizeOptionalString(obj.targetSessionId),
          workstreamId: normalizeOptionalString(obj.workstreamId),
          stageTag: normalizeOptionalString(obj.stageTag),
          contextMode: parseOptionalEnum(obj.contextMode, SessionContextModeSchema),
          projectId: normalizeOptionalString(obj.projectId),
          worktreeMode:
            rawWorktreeMode !== undefined
              ? (rawWorktreeMode as DelegatedTaskInput["worktreeMode"])
              : undefined,
          createWorktree: typeof obj.createWorktree === "boolean" ? obj.createWorktree : undefined,
          branch: normalizeOptionalString(obj.branch),
          baseRef: normalizeOptionalString(obj.baseRef),
          worktreeId: normalizeOptionalString(obj.worktreeId),
          worktreePath: normalizeOptionalString(obj.worktreePath),
          provider: normalizeOptionalString(obj.provider),
          model: normalizeOptionalString(obj.model),
          effort: parseOptionalEnum(obj.effort, EffortLevelSchema),
          fast: typeof obj.fast === "boolean" ? obj.fast : undefined,
          useSandbox: typeof obj.useSandbox === "boolean" ? obj.useSandbox : undefined,
          inheritedSoftGrants: Array.isArray(obj.inheritedSoftGrants)
            ? obj.inheritedSoftGrants
                .filter((x): x is string => typeof x === "string")
                .map((x) => x.trim())
                .filter((x) => x.length > 0)
            : undefined,
        };
      });

      const batchNewWorktreeKeys = new Set<string>();
      for (const task of normalizedTasks) {
        ctx.services.delegation.validateDelegatedTask(callerSess, task, batchNewWorktreeKeys);
      }

      // Prepare all child sessions & worktrees; roll back already-created worktrees/sessions on partial failure
      const preparedList: PreparedDelegatedTask[] = [];
      try {
        for (const task of normalizedTasks) {
          const prepared = await ctx.services.delegation.prepareDelegatedTask(callerSess, task);
          preparedList.push(prepared);
        }
      } catch (err) {
        for (const created of [...preparedList].reverse()) {
          await ctx.services.delegation.rollbackPreparedTask(created);
        }
        throw err;
      }

      const batch = ctx.orchestrator.createDelegationBatch({
        parentSessionId: toolCtx.sessionId,
        workstreamId: callerSess.workstreamId ?? null,
        wakePolicy,
        expectedSessions: preparedList.map((p) => p.childSess.id),
      });
      ctx.services.delegation.broadcastDelegationBatchUpdated(batch.id, "created");

      const tasksOut: Array<Record<string, unknown>> = [];
      try {
        for (const prepared of preparedList) {
          const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
            callerId: `delegate_batch:${batch.id}:${toolCtx.sessionId}`,
            requestId: `delb_${batch.id}_${randomUUID().slice(0, 8)}`,
            sessionId: prepared.childSess.id,
            userPrompt: prepared.prompt,
            cwd: prepared.cwd,
            permissionLevel: toolCtx.permissionLevel,
            useSandbox: prepared.useSandbox,
            ...(prepared.turnEffortOverride !== undefined
              ? { effort: prepared.turnEffortOverride }
              : {}),
            ...(prepared.turnFastOverride !== undefined ? { fast: prepared.turnFastOverride } : {}),
          });
          tasksOut.push({
            toolCategory: "delegate",
            delegatedSessionId: receipt.sessionId,
            batchId: batch.id,
            childSessionId: receipt.sessionId,
            runId: receipt.runId,
            jobId: receipt.jobId,
            targetBotId: prepared.targetBot.id,
            targetBotName: prepared.targetBot.name,
            targetNodeId: prepared.childSess.nodeId,
            delegationDepth: prepared.childSess.delegationDepth,
            workstreamId: prepared.childSess.workstreamId,
            stageTag: prepared.childSess.stageTag,
            contextMode: prepared.childSess.contextMode,
            ...(prepared.childSess.projectId ? { projectId: prepared.childSess.projectId } : {}),
            ...(prepared.childSess.worktreeId ? { worktreeId: prepared.childSess.worktreeId } : {}),
            ...(prepared.childSess.worktreePath
              ? { worktreePath: prepared.childSess.worktreePath }
              : {}),
            ...(prepared.childSess.branchName ? { branchName: prepared.childSess.branchName } : {}),
            ...(prepared.inheritedSoftGrants && prepared.inheritedSoftGrants.length > 0
              ? { inheritedSoftGrants: prepared.inheritedSoftGrants }
              : {}),
          });
        }
      } catch (err) {
        if (tasksOut.length === 0) {
          ctx.coreDb.db
            .prepare("UPDATE delegation_batches SET status = 'cancelled', updated_at = ? WHERE id = ?")
            .run(Date.now(), batch.id);
          for (const created of [...preparedList].reverse()) {
            await ctx.services.delegation.rollbackPreparedTask(created);
          }
        } else {
          let shouldWake = false;
          for (let k = preparedList.length - 1; k >= tasksOut.length; k--) {
            const unsubmitted = preparedList[k]!;
            try {
              const res = ctx.orchestrator.recordBatchChildCompletion(
                batch.id,
                unsubmitted.childSess.id,
                "failed",
              );
              if (res.shouldWakeParent) shouldWake = true;
            } catch {
              // Ignore secondary bookkeeping error during unwind
            }
            await ctx.services.delegation.rollbackPreparedTask(unsubmitted);
          }
          if (shouldWake) {
            ctx.services.delegation.flushQueuedChildReportsIfIdle(toolCtx.sessionId);
          }
        }
        throw err;
      }

      const delegatedSessionIds = tasksOut
        .map((t) => (typeof t.childSessionId === "string" ? t.childSessionId : ""))
        .filter(Boolean);
      ctx.orchestrator.maybeAutoEvolveTitleForDelegationBatch(
        toolCtx.sessionId,
        normalizedTasks.map((t) => t.prompt),
      );
      return {
        toolCategory: "delegate" as const,
        batchId: batch.id,
        ...(delegatedSessionIds[0] ? { delegatedSessionId: delegatedSessionIds[0] } : {}),
        delegatedSessionIds,
        wakePolicy: batch.wakePolicy,
        tasks: tasksOut,
      };
    },
  );

  // L1: Send follow-up prompt (or live steer if running) to a session in the same root tree or workstream
  ctx.tools.registerTool(
    {
      name: "nous_session_send",
      description:
        "Send a follow-up message to an existing session in the same session tree or workstream (steers live if running, otherwise submits a follow-up turn).",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          text: { type: "string" },
          cwd: { type: "string" },
          steerIfRunning: { type: "boolean" },
          useSandbox: { type: "boolean" },
          effort: {
            type: "string",
            enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            description: "Optional per-turn reasoning effort override (never mutates sticky session default)",
          },
          fast: {
            type: "boolean",
            description: "Optional per-turn fast-mode override (never mutates sticky session default)",
          },
        },
        required: ["sessionId", "text"],
      },
    },
    async (args, toolCtx) => {
      const targetSessionId = String(args.sessionId ?? "").trim();
      const text = String(args.text ?? "").trim();
      if (!targetSessionId || !text) {
        throw new Error("sessionId and text are required");
      }
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!caller) throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      const sess = ctx.orchestrator.getSession(targetSessionId);
      if (!sess) throw new Error(`Unknown session: ${targetSessionId}`);

      const sameRootTree = caller.rootSessionId === sess.rootSessionId;
      const sameWorkstream =
        Boolean(caller.workstreamId) && caller.workstreamId === sess.workstreamId;
      if (!sameRootTree && !sameWorkstream) {
        throw new Error(
          `FORBIDDEN_SESSION_SCOPE: Target session "${targetSessionId}" is outside the caller's session tree (root=${caller.rootSessionId}) and workstream (${caller.workstreamId ?? "none"}).`,
        );
      }

      const bot = ctx.orchestrator.getBot(sess.botId);

      const active = ctx.orchestrator.getActiveRun(targetSessionId);
      if (active && args.steerIfRunning !== false && ctx.nodeBridge.isNodeConnected(active.nodeId)) {
        const steerId = `str_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const steered = await ctx.nodeBridge.callNodeRpc<{ delivered: boolean; mode: string }>(
          active.nodeId,
          "session.steer",
          {
            sessionId: targetSessionId,
            runId: active.runId,
            generation: active.generation,
            steerId,
            text,
          },
          { priority: "control", timeoutMs: 10_000 },
        );
        if (steered.delivered) {
          ctx.orchestrator.recordSteerEvent({
            sessionId: targetSessionId,
            runId: active.runId,
            generation: active.generation,
            steerId,
            text,
            mode: steered.mode,
          });
          return {
            sessionId: targetSessionId,
            mode: "steered",
            steerMode: steered.mode,
            steerId,
            delivered: steered.delivered,
            runId: active.runId,
          };
        }
      }

      const cwd =
        normalizeOptionalString(args.cwd) ??
        (sess.worktreePath?.trim() || bot?.homeDir || ctx.defaultCwd || process.cwd());
      const useSandbox =
        typeof args.useSandbox === "boolean" ? args.useSandbox : ctx.defaultUseSandbox;

      const turnEffort = parseOptionalEnum(args.effort, EffortLevelSchema);
      const turnFast = typeof args.fast === "boolean" ? args.fast : undefined;

      const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: `session_send:${toolCtx.sessionId}`,
        requestId: `send_${randomUUID().slice(0, 12)}`,
        sessionId: targetSessionId,
        userPrompt: text,
        cwd,
        permissionLevel: toolCtx.permissionLevel,
        useSandbox,
        ...(turnEffort !== undefined ? { effort: turnEffort } : {}),
        ...(turnFast !== undefined ? { fast: turnFast } : {}),
      });
      return {
        sessionId: receipt.sessionId,
        mode: "submitted_turn",
        runId: receipt.runId,
        jobId: receipt.jobId,
        ...(receipt.rolledOverFrom ? { rolledOverFrom: receipt.rolledOverFrom } : {}),
        ...(receipt.rolloverReason ? { rolloverReason: receipt.rolloverReason } : {}),
        ...(receipt.continuityBrief
          ? { continuityBrief: redactSecrets(receipt.continuityBrief) }
          : {}),
      };
    },
  );

  // L1: Register or update a tracked cross-hub / cross-profile external delegation with scoped callback token
  ctx.tools.registerTool(
    {
      name: "nous_external_delegation_track",
      description:
        "Register or update a tracked cross-profile / cross-hub external delegation. On creation, returns a per-delegation `externalDelegationId`, `callbackUrl`, and one-time scoped `callbackToken` so an external dispatch bridge can push progress and wake the parent session on completion without any Hub admin credentials.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          externalDelegationId: {
            type: "string",
            description:
              "Optional existing external delegation ID to update (omit to register a new tracked external delegation).",
          },
          targetHubLabel: {
            type: "string",
            description: 'Human label for the external Hub/domain (e.g. "Maintainer Hub"). Required on creation.',
          },
          targetProfile: {
            type: "string",
            description: "Optional profile name on the external Hub.",
          },
          targetBotName: {
            type: "string",
            description: "Target bot name on the external Hub. Required on creation.",
          },
          remoteSessionId: {
            type: "string",
            description: "Remote session ID on the external Hub. Required on creation.",
          },
          remoteHubUrl: {
            type: "string",
            description:
              "Optional http(s):// URL for UI jump link only (no credentials allowed).",
          },
          title: {
            type: "string",
            description: "Concise sanitized task title. Required on creation.",
          },
          branchName: {
            type: "string",
            description: "Optional Git branch name for the external task.",
          },
          batchKey: {
            type: "string",
            description: "Optional batch key to group concurrent external delegations for `wait_all` wakeup.",
          },
          wakePolicy: {
            type: "string",
            enum: ["immediate", "wait_all"],
            default: "immediate",
          },
          status: {
            type: "string",
            enum: ["pending", "running", "completed", "failed", "cancelled"],
          },
          stepCount: {
            type: "integer",
            minimum: 0,
          },
          summary: {
            type: "string",
            description: "Optional sanitized progress or completion summary (capped at 2000 chars).",
          },
          prUrl: {
            type: "string",
            description: "Optional http(s):// pull request URL.",
          },
          changedAreas: {
            type: "array",
            maxItems: 32,
            items: { type: "string" },
            description: "Optional list of changed areas/packages carried to completion hooks.",
          },
          mergeSha: {
            type: "string",
            description: "Optional sanitized Git merge commit SHA (max 64 chars) carried to completion hooks.",
          },
          wakeParentOnComplete: {
            type: "boolean",
            default: true,
          },
          workstreamId: {
            type: "string",
            description: "Optional workstream ID override (defaults to caller session workstreamId).",
          },
        },
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }

      const existingId =
        typeof args.externalDelegationId === "string" && args.externalDelegationId.trim().length > 0
          ? args.externalDelegationId.trim()
          : null;

      if (existingId) {
        const existing = ctx.orchestrator.getExternalDelegation(existingId);
        if (!existing) {
          throw new Error(`EXTERNAL_DELEGATION_NOT_FOUND: Unknown external delegation ${existingId}`);
        }
        const sameRootTree = existing.rootSessionId === callerSess.rootSessionId;
        const sameWorkstream =
          Boolean(callerSess.workstreamId) && existing.workstreamId === callerSess.workstreamId;
        if (!sameRootTree && !sameWorkstream) {
          throw new Error(
            `FORBIDDEN_SESSION_SCOPE: External delegation "${existingId}" is outside the caller's session tree (root=${callerSess.rootSessionId}) and workstream (${callerSess.workstreamId ?? "none"}).`,
          );
        }

        const cleanTitle = normalizeOptionalString(args.title);
        const cleanStatus = normalizeOptionalString(args.status);
        const cleanBranchName = normalizeOptionalNullableString(args.branchName);
        const cleanPrUrl = normalizeOptionalNullableString(args.prUrl);
        const cleanRemoteHubUrl = normalizeOptionalNullableString(args.remoteHubUrl);
        const cleanMergeSha = normalizeOptionalNullableString(args.mergeSha);
        const patch = ExternalDelegationUpdateInputSchema.parse({
          ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
          ...(cleanStatus !== undefined ? { status: cleanStatus } : {}),
          ...(args.stepCount !== undefined ? { stepCount: Number(args.stepCount) } : {}),
          ...(args.summary !== undefined
            ? { summary: args.summary === null ? null : redactSecrets(String(args.summary)) }
            : {}),
          ...(cleanBranchName !== undefined ? { branchName: cleanBranchName } : {}),
          ...(cleanPrUrl !== undefined ? { prUrl: cleanPrUrl } : {}),
          ...(cleanRemoteHubUrl !== undefined ? { remoteHubUrl: cleanRemoteHubUrl } : {}),
          ...(typeof args.wakeParentOnComplete === "boolean"
            ? { wakeParentOnComplete: args.wakeParentOnComplete }
            : {}),
        });

        const hookMeta = ExternalDelegationCallbackInputSchema.pick({
          changedAreas: true,
          mergeSha: true,
        }).parse({
          ...(args.changedAreas !== undefined ? { changedAreas: args.changedAreas } : {}),
          ...(cleanMergeSha !== undefined ? { mergeSha: cleanMergeSha } : {}),
        });

        const wasTerminalBefore = isExternalDelegationTerminalStatus(existing.status);
        const updated = ctx.orchestrator.updateExternalDelegation(existingId, {
          ...patch,
          ...(patch.title !== undefined ? { title: redactSecrets(patch.title) } : {}),
          evaluateWakeup: true,
        });
        if (!updated) {
          throw new Error(`EXTERNAL_DELEGATION_NOT_FOUND: Unknown external delegation ${existingId}`);
        }

        broadcastExternalDelegationUpdated(ctx, updated.record, "updated");

        if (!wasTerminalBefore && isExternalDelegationTerminalStatus(updated.record.status)) {
          emitFederationCompletedHook(ctx, updated.record, {
            changedAreas: hookMeta.changedAreas,
            mergeSha: hookMeta.mergeSha ?? null,
          });
        }

        let wakeup: Awaited<ReturnType<typeof dispatchExternalDelegationWakeup>> | undefined;
        if (updated.shouldWakeParent) {
          wakeup = await dispatchExternalDelegationWakeup(
            ctx,
            updated.record.parentSessionId,
            updated.wakeRecords,
          );
        }

        return {
          toolCategory: "delegate" as const,
          action: "updated" as const,
          externalDelegationId: updated.record.id,
          callbackUrl: buildExternalDelegationCallbackUrl(ctx, updated.record.id),
          delegation: updated.record,
          ...(wakeup
            ? {
                wokeParent: wakeup.woke,
                ...(wakeup.targetSessionId ? { wokeSessionId: wakeup.targetSessionId } : {}),
                wakeupMode: wakeup.mode,
              }
            : {}),
        };
      }

      const cleanWorkstreamId = normalizeOptionalNullableString(args.workstreamId);
      const cleanBatchKey = normalizeOptionalNullableString(args.batchKey);
      const cleanWakePolicy = normalizeOptionalString(args.wakePolicy);
      const cleanTargetProfile = normalizeOptionalNullableString(args.targetProfile);
      const cleanRemoteHubUrl = normalizeOptionalNullableString(args.remoteHubUrl);
      const cleanBranchName = normalizeOptionalNullableString(args.branchName);
      const cleanStatus = normalizeOptionalString(args.status);
      const cleanPrUrl = normalizeOptionalNullableString(args.prUrl);
      const input = ExternalDelegationCreateInputSchema.parse({
        ...(cleanWorkstreamId !== undefined ? { workstreamId: cleanWorkstreamId } : {}),
        ...(cleanBatchKey !== undefined ? { batchKey: cleanBatchKey } : {}),
        ...(cleanWakePolicy !== undefined ? { wakePolicy: cleanWakePolicy } : {}),
        targetHubLabel: String(args.targetHubLabel ?? ""),
        ...(cleanTargetProfile !== undefined ? { targetProfile: cleanTargetProfile } : {}),
        targetBotName: String(args.targetBotName ?? ""),
        remoteSessionId: String(args.remoteSessionId ?? ""),
        ...(cleanRemoteHubUrl !== undefined ? { remoteHubUrl: cleanRemoteHubUrl } : {}),
        title: redactSecrets(String(args.title ?? "")),
        ...(cleanBranchName !== undefined ? { branchName: cleanBranchName } : {}),
        ...(cleanStatus !== undefined ? { status: cleanStatus } : {}),
        ...(args.stepCount !== undefined ? { stepCount: Number(args.stepCount) } : {}),
        ...(args.summary !== undefined
          ? { summary: args.summary === null ? null : redactSecrets(String(args.summary)) }
          : {}),
        ...(cleanPrUrl !== undefined ? { prUrl: cleanPrUrl } : {}),
        ...(typeof args.wakeParentOnComplete === "boolean"
          ? { wakeParentOnComplete: args.wakeParentOnComplete }
          : {}),
      });

      const created = ctx.orchestrator.createExternalDelegation({
        ...input,
        parentSessionId: callerSess.id,
      });
      const callbackUrl = buildExternalDelegationCallbackUrl(ctx, created.record.id);

      broadcastExternalDelegationUpdated(ctx, created.record, "created");

      return {
        toolCategory: "delegate" as const,
        action: "created" as const,
        externalDelegationId: created.record.id,
        callbackUrl,
        callbackToken: created.callbackToken,
        delegation: created.record,
      };
    },
  );

  // L0: Discover configured unidirectional federation peer Hubs (sanitized metadata only)
  ctx.tools.registerTool(
    {
      name: "nous_federation_list_peers",
      description:
        "List configured unidirectional cross-Hub federation peers (sanitized metadata only: id, label, targetProfile, hubUrl, allowedBots, allowedCallerBots, dlpEnabled). Never exposes tokens or DLP rules.",
      level: "L0",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    async () => {
      return {
        peers: ctx.services.federation.listSanitizedPeers(),
      };
    },
  );

  // L1: Native cross-Hub delegation with outbound DLP gate, allowlists, auto-tracking & Outbox callback wakeup
  ctx.tools.registerTool(
    {
      name: "nous_federation_delegate",
      description:
        "Dispatch a new task or follow-up turn directly to a configured peer Hub Bot. Enforces outbound DLP boundary gate and peer allowlists before any network call, automatically registers an external_delegations ledger entry, and wires a scoped one-way completionCallback so the target Hub pushes progress and wakes this session upon completion.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          peerId: {
            type: "string",
            description:
              "Configured federation peer ID (discoverable via nous_federation_list_peers).",
          },
          targetBot: {
            type: "string",
            description: "Target Bot ID, slug, or name on the peer Hub.",
          },
          prompt: {
            type: "string",
            description: "Sanitized task prompt to send to the remote Bot (checked by DLP gate).",
          },
          title: {
            type: "string",
            description: "Optional concise task title (defaults to first line of prompt).",
          },
          cwd: {
            type: "string",
            description: "Optional working directory override on the peer Hub.",
          },
          remoteSessionId: {
            type: "string",
            description:
              "Optional existing remote session ID on the peer Hub to send a follow-up turn instead of creating a new session.",
          },
          branchName: {
            type: "string",
            description: "Optional Git branch name label for the federated task.",
          },
          workstreamId: {
            type: "string",
            description: "Optional local workstream ID override (defaults to caller session workstreamId).",
          },
          batchKey: {
            type: "string",
            description:
              "Optional batch key to group concurrent cross-Hub delegations for `wait_all` wakeup.",
          },
          wakePolicy: {
            type: "string",
            enum: ["immediate", "wait_all"],
            default: "immediate",
          },
          wakeParentOnComplete: {
            type: "boolean",
            default: true,
          },
          summary: {
            type: "string",
            description: "Optional initial sanitized task summary.",
          },
          useSandbox: {
            type: "boolean",
            description: "Optional sandbox flag forwarded to the remote turn.",
          },
          race: {
            type: "object",
            description:
              "Optional Multi-Lane Race configuration to spawn a native 2..6 lane race directly on the peer Hub instead of a single remote session.",
            properties: {
              targets: {
                type: "array",
                minItems: 2,
                maxItems: 6,
                items: {
                  type: "object",
                  properties: {
                    laneId: { type: "string" },
                    label: { type: "string" },
                    botId: { type: "string" },
                    nodeId: { type: "string" },
                    provider: { type: "string" },
                    model: { type: "string" },
                    effort: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
                    baseRef: { type: "string" },
                  },
                  required: ["botId"],
                },
              },
              isolationMode: {
                type: "string",
                enum: ["auto_isolated", "cow_clone", "new_worktree", "shared_readonly"],
              },
              baseRef: { type: "string" },
              blindMode: { type: "boolean" },
              projectId: { type: "string" },
              wakePolicy: {
                type: "string",
                enum: ["immediate", "wait_all", "wait_all_or_error"],
              },
            },
            required: ["targets"],
          },
        },
        required: ["peerId", "prompt"],
      },
    },
    async (args, toolCtx) => {
      const targetBot = normalizeOptionalString(args.targetBot);
      const title = normalizeOptionalString(args.title);
      const cwd = normalizeOptionalString(args.cwd);
      const remoteSessionId = normalizeOptionalString(args.remoteSessionId);
      const branchName = normalizeOptionalString(args.branchName);
      const workstreamId = normalizeOptionalNullableString(args.workstreamId);
      const batchKey = normalizeOptionalNullableString(args.batchKey);
      const wakePolicy = normalizeOptionalString(args.wakePolicy);
      const race = normalizeFederationRaceSpec(args.race);
      return ctx.services.federation.delegateToPeer({
        callerSessionId: toolCtx.sessionId,
        input: {
          peerId: String(args.peerId ?? ""),
          ...(targetBot !== undefined ? { targetBot } : {}),
          prompt: String(args.prompt ?? ""),
          ...(title !== undefined ? { title } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(remoteSessionId !== undefined ? { remoteSessionId } : {}),
          ...(branchName !== undefined ? { branchName } : {}),
          ...(workstreamId !== undefined ? { workstreamId } : {}),
          ...(batchKey !== undefined ? { batchKey } : {}),
          ...(wakePolicy === "immediate" || wakePolicy === "wait_all"
            ? { wakePolicy }
            : {}),
          ...(typeof args.wakeParentOnComplete === "boolean"
            ? { wakeParentOnComplete: args.wakeParentOnComplete }
            : {}),
          ...(args.summary !== undefined
            ? { summary: args.summary === null ? null : String(args.summary) }
            : {}),
          ...(typeof args.useSandbox === "boolean" ? { useSandbox: args.useSandbox } : {}),
          ...(race !== undefined ? { race } : {}),
        },
      });
    },
  );

  // L1: Native batch cross-Hub delegation with fail-closed DLP pre-validation, shared batchKey & wait_all wakeup
  ctx.tools.registerTool(
    {
      name: "nous_federation_delegate_batch",
      description:
        "Fan out 1..8 cross-Hub tasks concurrently (bounded concurrency 4) to a configured federation peer Hub. Pre-validates ALL tasks against peer/caller/target allowlists and the outbound DLP gate BEFORE issuing any network call (fail-closed, zero partial leak), auto-generates a shared batchKey (`fedb_<random>`) if omitted, and wires `wakePolicy` (`wait_all` default) so the parent wakes once when the batch finishes.",
      level: "L1",
      group: "delegation",
      inputSchema: {
        type: "object",
        properties: {
          peerId: {
            type: "string",
            description:
              "Configured federation peer ID (discoverable via nous_federation_list_peers).",
          },
          tasks: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            description: "1..8 single cross-Hub delegation task specs to dispatch concurrently.",
            items: {
              type: "object",
              properties: {
                targetBot: {
                  type: "string",
                  description: "Target Bot ID, slug, or name on the peer Hub (required unless race is set).",
                },
                prompt: {
                  type: "string",
                  description: "Sanitized task prompt to send to the remote Bot (checked by DLP gate).",
                },
                title: { type: "string", description: "Optional concise task title." },
                cwd: { type: "string", description: "Optional working directory override on the peer Hub." },
                remoteSessionId: {
                  type: "string",
                  description: "Optional existing remote session ID on the peer Hub for a follow-up turn.",
                },
                branchName: { type: "string", description: "Optional Git branch name label." },
                workstreamId: { type: "string", description: "Optional per-task workstream ID override." },
                summary: { type: "string", description: "Optional initial sanitized task summary." },
                useSandbox: { type: "boolean", description: "Optional sandbox flag forwarded to the remote turn." },
                race: {
                  type: "object",
                  description: "Optional Multi-Lane Race spec on the peer Hub.",
                },
              },
              required: ["prompt"],
            },
          },
          batchKey: {
            type: "string",
            description: "Optional shared batch key (auto-generated as `fedb_<random>` if omitted).",
          },
          wakePolicy: {
            type: "string",
            enum: ["wait_all", "immediate"],
            default: "wait_all",
          },
          wakeParentOnComplete: {
            type: "boolean",
            default: true,
          },
          workstreamId: {
            type: "string",
            description: "Optional shared local workstream ID override for all tasks in the batch.",
          },
        },
        required: ["peerId", "tasks"],
      },
    },
    async (args, toolCtx) => {
      const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
      const tasks: FederationDelegateBatchTaskInput[] = rawTasks.map((item) => {
        const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const targetBot = normalizeOptionalString(obj.targetBot);
        const title = normalizeOptionalString(obj.title);
        const cwd = normalizeOptionalString(obj.cwd);
        const remoteSessionId = normalizeOptionalString(obj.remoteSessionId);
        const branchName = normalizeOptionalString(obj.branchName);
        const workstreamId = normalizeOptionalNullableString(obj.workstreamId);
        const race = normalizeFederationRaceSpec(obj.race);
        return {
          ...(targetBot !== undefined ? { targetBot } : {}),
          prompt: String(obj.prompt ?? ""),
          ...(title !== undefined ? { title } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(remoteSessionId !== undefined ? { remoteSessionId } : {}),
          ...(branchName !== undefined ? { branchName } : {}),
          ...(workstreamId !== undefined ? { workstreamId } : {}),
          ...(obj.summary !== undefined
            ? { summary: obj.summary === null ? null : String(obj.summary) }
            : {}),
          ...(typeof obj.useSandbox === "boolean" ? { useSandbox: obj.useSandbox } : {}),
          ...(race !== undefined ? { race } : {}),
        };
      });

      const batchKey = normalizeOptionalNullableString(args.batchKey);
      const wakePolicy = normalizeOptionalString(args.wakePolicy);
      const workstreamId = normalizeOptionalNullableString(args.workstreamId);
      return ctx.services.federation.delegateBatchToPeer({
        callerSessionId: toolCtx.sessionId,
        input: {
          peerId: String(args.peerId ?? ""),
          tasks,
          ...(batchKey !== undefined ? { batchKey } : {}),
          ...(wakePolicy === "immediate" || wakePolicy === "wait_all"
            ? { wakePolicy }
            : {}),
          ...(typeof args.wakeParentOnComplete === "boolean"
            ? { wakeParentOnComplete: args.wakeParentOnComplete }
            : {}),
          ...(workstreamId !== undefined ? { workstreamId } : {}),
        },
      });
    },
  );
}
