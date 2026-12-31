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
        "Delegate a task non-blocking to another Bot (on any connected Node) by creating or reusing a child session linked to the caller session. Inherits workstreamId, optionally provisions/reuses project worktrees, enforces monotonic permission narrowing, and wakes the parent when done.",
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
      const prepared = await ctx.services.delegation.prepareDelegatedTask(callerSess, {
        targetBot: String(args.targetBot ?? ""),
        prompt: String(args.prompt ?? ""),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        nodeId: typeof args.nodeId === "string" ? args.nodeId : undefined,
        entityKey: typeof args.entityKey === "string" ? args.entityKey : undefined,
        targetSessionId: typeof args.targetSessionId === "string" ? args.targetSessionId : undefined,
        workstreamId: typeof args.workstreamId === "string" ? args.workstreamId : undefined,
        stageTag: typeof args.stageTag === "string" ? args.stageTag : undefined,
        contextMode:
          args.contextMode === "standard" || args.contextMode === "minimal"
            ? args.contextMode
            : undefined,
        projectId: typeof args.projectId === "string" ? args.projectId : undefined,
        worktreeMode:
          args.worktreeMode === "new_worktree" ||
          args.worktreeMode === "existing_worktree" ||
          args.worktreeMode === "main_checkout"
            ? args.worktreeMode
            : undefined,
        createWorktree: typeof args.createWorktree === "boolean" ? args.createWorktree : undefined,
        branch: typeof args.branch === "string" ? args.branch : undefined,
        baseRef: typeof args.baseRef === "string" ? args.baseRef : undefined,
        worktreeId: typeof args.worktreeId === "string" ? args.worktreeId : undefined,
        worktreePath: typeof args.worktreePath === "string" ? args.worktreePath : undefined,
        provider: typeof args.provider === "string" ? args.provider : undefined,
        model: typeof args.model === "string" ? args.model : undefined,
        effort:
          args.effort !== undefined ? EffortLevelSchema.parse(args.effort) : undefined,
        fast: typeof args.fast === "boolean" ? args.fast : undefined,
        useSandbox: typeof args.useSandbox === "boolean" ? args.useSandbox : undefined,
        inheritedSoftGrants: Array.isArray(args.inheritedSoftGrants)
          ? args.inheritedSoftGrants.filter((x): x is string => typeof x === "string")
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
      const wakePolicy: DelegationWakePolicy = DelegationWakePolicySchema.parse(
        args.wakePolicy ?? "wait_all_or_error",
      );

      // Parse & pre-validate ALL tasks BEFORE creating any remote worktree or child session
      const normalizedTasks: DelegatedTaskInput[] = rawTasks.map((item) => {
        const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        return {
          targetBot: String(obj.targetBot ?? ""),
          prompt: String(obj.prompt ?? ""),
          cwd: typeof obj.cwd === "string" ? obj.cwd : undefined,
          nodeId: typeof obj.nodeId === "string" ? obj.nodeId : undefined,
          entityKey: typeof obj.entityKey === "string" ? obj.entityKey : undefined,
          targetSessionId:
            typeof obj.targetSessionId === "string" ? obj.targetSessionId : undefined,
          workstreamId: typeof obj.workstreamId === "string" ? obj.workstreamId : undefined,
          stageTag: typeof obj.stageTag === "string" ? obj.stageTag : undefined,
          contextMode:
            obj.contextMode !== undefined
              ? SessionContextModeSchema.parse(obj.contextMode)
              : undefined,
          projectId: typeof obj.projectId === "string" ? obj.projectId : undefined,
          worktreeMode:
            obj.worktreeMode !== undefined
              ? (obj.worktreeMode as DelegatedTaskInput["worktreeMode"])
              : undefined,
          createWorktree: typeof obj.createWorktree === "boolean" ? obj.createWorktree : undefined,
          branch: typeof obj.branch === "string" ? obj.branch : undefined,
          baseRef: typeof obj.baseRef === "string" ? obj.baseRef : undefined,
          worktreeId: typeof obj.worktreeId === "string" ? obj.worktreeId : undefined,
          worktreePath: typeof obj.worktreePath === "string" ? obj.worktreePath : undefined,
          provider: typeof obj.provider === "string" ? obj.provider : undefined,
          model: typeof obj.model === "string" ? obj.model : undefined,
          effort:
            obj.effort !== undefined ? EffortLevelSchema.parse(obj.effort) : undefined,
          fast: typeof obj.fast === "boolean" ? obj.fast : undefined,
          useSandbox: typeof obj.useSandbox === "boolean" ? obj.useSandbox : undefined,
          inheritedSoftGrants: Array.isArray(obj.inheritedSoftGrants)
            ? obj.inheritedSoftGrants.filter((x): x is string => typeof x === "string")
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
        typeof args.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : sess.worktreePath?.trim() || bot?.homeDir || ctx.defaultCwd || process.cwd();
      const useSandbox =
        typeof args.useSandbox === "boolean" ? args.useSandbox : ctx.defaultUseSandbox;

      const turnEffort =
        args.effort !== undefined ? EffortLevelSchema.parse(args.effort) : undefined;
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

        const patch = ExternalDelegationUpdateInputSchema.parse({
          ...(args.title !== undefined ? { title: String(args.title) } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.stepCount !== undefined ? { stepCount: Number(args.stepCount) } : {}),
          ...(args.summary !== undefined
            ? { summary: args.summary === null ? null : redactSecrets(String(args.summary)) }
            : {}),
          ...(args.branchName !== undefined
            ? { branchName: args.branchName === null ? null : String(args.branchName) }
            : {}),
          ...(args.prUrl !== undefined
            ? { prUrl: args.prUrl === null ? null : String(args.prUrl) }
            : {}),
          ...(args.remoteHubUrl !== undefined
            ? { remoteHubUrl: args.remoteHubUrl === null ? null : String(args.remoteHubUrl) }
            : {}),
          ...(typeof args.wakeParentOnComplete === "boolean"
            ? { wakeParentOnComplete: args.wakeParentOnComplete }
            : {}),
        });

        const hookMeta = ExternalDelegationCallbackInputSchema.pick({
          changedAreas: true,
          mergeSha: true,
        }).parse({
          ...(args.changedAreas !== undefined ? { changedAreas: args.changedAreas } : {}),
          ...(args.mergeSha !== undefined ? { mergeSha: args.mergeSha } : {}),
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

      const input = ExternalDelegationCreateInputSchema.parse({
        ...(args.workstreamId !== undefined
          ? { workstreamId: args.workstreamId === null ? null : String(args.workstreamId) }
          : {}),
        ...(args.batchKey !== undefined
          ? { batchKey: args.batchKey === null ? null : String(args.batchKey) }
          : {}),
        ...(args.wakePolicy !== undefined ? { wakePolicy: args.wakePolicy } : {}),
        targetHubLabel: String(args.targetHubLabel ?? ""),
        ...(args.targetProfile !== undefined
          ? { targetProfile: args.targetProfile === null ? null : String(args.targetProfile) }
          : {}),
        targetBotName: String(args.targetBotName ?? ""),
        remoteSessionId: String(args.remoteSessionId ?? ""),
        ...(args.remoteHubUrl !== undefined
          ? { remoteHubUrl: args.remoteHubUrl === null ? null : String(args.remoteHubUrl) }
          : {}),
        title: redactSecrets(String(args.title ?? "")),
        ...(args.branchName !== undefined
          ? { branchName: args.branchName === null ? null : String(args.branchName) }
          : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.stepCount !== undefined ? { stepCount: Number(args.stepCount) } : {}),
        ...(args.summary !== undefined
          ? { summary: args.summary === null ? null : redactSecrets(String(args.summary)) }
          : {}),
        ...(args.prUrl !== undefined
          ? { prUrl: args.prUrl === null ? null : String(args.prUrl) }
          : {}),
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
      return ctx.services.federation.delegateToPeer({
        callerSessionId: toolCtx.sessionId,
        input: {
          peerId: String(args.peerId ?? ""),
          ...(typeof args.targetBot === "string" && args.targetBot.trim()
            ? { targetBot: args.targetBot }
            : {}),
          prompt: String(args.prompt ?? ""),
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
          ...(typeof args.remoteSessionId === "string"
            ? { remoteSessionId: args.remoteSessionId }
            : {}),
          ...(typeof args.branchName === "string" ? { branchName: args.branchName } : {}),
          ...(args.workstreamId !== undefined
            ? {
                workstreamId: args.workstreamId === null ? null : String(args.workstreamId),
              }
            : {}),
          ...(args.batchKey !== undefined
            ? { batchKey: args.batchKey === null ? null : String(args.batchKey) }
            : {}),
          ...(args.wakePolicy === "immediate" || args.wakePolicy === "wait_all"
            ? { wakePolicy: args.wakePolicy }
            : {}),
          ...(typeof args.wakeParentOnComplete === "boolean"
            ? { wakeParentOnComplete: args.wakeParentOnComplete }
            : {}),
          ...(args.summary !== undefined
            ? { summary: args.summary === null ? null : String(args.summary) }
            : {}),
          ...(typeof args.useSandbox === "boolean" ? { useSandbox: args.useSandbox } : {}),
          ...(args.race && typeof args.race === "object"
            ? { race: args.race as import("@nous/protocol").FederationRaceSpec }
            : {}),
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
        return {
          ...(typeof obj.targetBot === "string" && obj.targetBot.trim()
            ? { targetBot: obj.targetBot }
            : {}),
          prompt: String(obj.prompt ?? ""),
          ...(typeof obj.title === "string" ? { title: obj.title } : {}),
          ...(typeof obj.cwd === "string" ? { cwd: obj.cwd } : {}),
          ...(typeof obj.remoteSessionId === "string"
            ? { remoteSessionId: obj.remoteSessionId }
            : {}),
          ...(typeof obj.branchName === "string" ? { branchName: obj.branchName } : {}),
          ...(obj.workstreamId !== undefined
            ? {
                workstreamId: obj.workstreamId === null ? null : String(obj.workstreamId),
              }
            : {}),
          ...(obj.summary !== undefined
            ? { summary: obj.summary === null ? null : String(obj.summary) }
            : {}),
          ...(typeof obj.useSandbox === "boolean" ? { useSandbox: obj.useSandbox } : {}),
          ...(obj.race && typeof obj.race === "object"
            ? { race: obj.race as import("@nous/protocol").FederationRaceSpec }
            : {}),
        };
      });

      return ctx.services.federation.delegateBatchToPeer({
        callerSessionId: toolCtx.sessionId,
        input: {
          peerId: String(args.peerId ?? ""),
          tasks,
          ...(args.batchKey !== undefined
            ? { batchKey: args.batchKey === null ? null : String(args.batchKey) }
            : {}),
          ...(args.wakePolicy === "immediate" || args.wakePolicy === "wait_all"
            ? { wakePolicy: args.wakePolicy }
            : {}),
          ...(typeof args.wakeParentOnComplete === "boolean"
            ? { wakeParentOnComplete: args.wakeParentOnComplete }
            : {}),
          ...(args.workstreamId !== undefined
            ? {
                workstreamId: args.workstreamId === null ? null : String(args.workstreamId),
              }
            : {}),
        },
      });
    },
  );
}
