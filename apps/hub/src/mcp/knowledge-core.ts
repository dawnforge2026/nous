import { assertNoSecrets } from "@nous/knowledge";
import type { SkillDraft } from "@nous/protocol";
import type { HubContext } from "../context.js";
import { extractFirstNonHeadingParagraph } from "../utils/http-helpers.js";

/**
 * Registers the 5 `core` MCP tools:
 * - `nous_knowledge_search`
 * - `nous_knowledge_load_skill`
 * - `nous_session_status`
 * - `nous_bot_list`
 * - `nous_knowledge_propose_draft`
 */
export function registerKnowledgeCoreMcpTools(ctx: HubContext): void {
  // L0: Read-only bilingual FTS5 + per-Bot filtered L3 skill index search (scoped by bot / workstream / all)
  ctx.tools.registerTool(
    {
      name: "nous_knowledge_search",
      description:
        "Search historical session_fts (Chinese/English/code) scoped to `bot` (default), `workstream`, or `all`, plus bilingual ranked search across L2 invariants, the Bot's enabled L3 skills (name, description, headings, references, body), and L4 bounded state memory cards (Bot + Project + Global).",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          botId: { type: "string" },
          scope: { type: "string", enum: ["bot", "workstream", "all"] },
          workstreamId: { type: "string" },
          includeArchived: { type: "boolean" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
    async (args, toolCtx) => {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const scope: "bot" | "workstream" | "all" =
        args.scope === "workstream" || args.scope === "all" || args.scope === "bot"
          ? args.scope
          : "bot";
      const includeArchived =
        typeof args.includeArchived === "boolean" ? args.includeArchived : true;

      const explicitBotRecord =
        typeof args.botId === "string" && args.botId.trim()
          ? ctx.orchestrator.getBotByNameOrId(args.botId.trim())
          : null;
      const explicitBotId =
        explicitBotRecord?.id ??
        (typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined);
      const explicitWorkstreamId =
        typeof args.workstreamId === "string" && args.workstreamId.trim()
          ? args.workstreamId.trim()
          : undefined;

      const isL0 =
        toolCtx.permissionLevel === "L0" ||
        ctx.orchestrator.isReadOnlyOrNonOwnerSession(toolCtx.sessionId);

      // [BE-P0-5] Strict L0 / non-owner isolation: block scope="all" and any cross-bot / cross-workstream queries
      if (isL0) {
        if (scope === "all") {
          throw new Error(
            'FORBIDDEN_BY_L0_POLICY: nous_knowledge_search with scope="all" is blocked in L0 read-only sessions.',
          );
        }
        if (explicitBotId && explicitBotId !== callerSess.botId) {
          throw new Error(
            `FORBIDDEN_BY_L0_POLICY: Cross-bot knowledge search (botId="${explicitBotId}") is blocked in L0 read-only sessions.`,
          );
        }
        if (explicitWorkstreamId) {
          if (!callerSess.workstreamId || explicitWorkstreamId !== callerSess.workstreamId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Cross-workstream knowledge search (workstreamId="${explicitWorkstreamId}") is blocked in L0 read-only sessions.`,
            );
          }
        }
        if (scope === "workstream" && !callerSess.workstreamId) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot search workstream history.",
          );
        }
      }

      const skillBotTarget = isL0
        ? ctx.services.knowledge.resolveSessionBotTarget(toolCtx.sessionId)
        : explicitBotRecord && explicitBotRecord.id !== callerSess.botId
          ? ctx.services.knowledge.botKnowledgeTarget(explicitBotRecord)
          : ctx.services.knowledge.resolveSessionBotTarget(toolCtx.sessionId);

      let hits;
      if (scope === "workstream") {
        const targetWsId = isL0
          ? callerSess.workstreamId ?? undefined
          : explicitWorkstreamId ?? callerSess.workstreamId ?? undefined;
        hits = targetWsId
          ? ctx.orchestrator.searchHistory(query, limit, {
              workstreamId: targetWsId,
              ...(explicitBotId ? { botId: explicitBotId } : {}),
              includeArchived,
            })
          : [];
      } else if (scope === "all") {
        hits = ctx.orchestrator.searchHistory(query, limit, {
          ...(explicitBotId ? { botId: explicitBotId } : {}),
          ...(explicitWorkstreamId ? { workstreamId: explicitWorkstreamId } : {}),
          includeArchived,
        });
      } else if (isL0) {
        // [BE-NEW-P0-1] Strict L0 scope="bot" containment:
        // - Unbound L0 sessions may ONLY search their own non-archived root session tree (never owner DMs / workstreams / archived history)
        // - Workstream-bound L0 sessions are strictly locked to their own Bot + bound workstream
        if (!callerSess.workstreamId) {
          hits = ctx.orchestrator.searchHistory(query, limit, {
            botId: callerSess.botId,
            rootSessionId: callerSess.rootSessionId,
            includeArchived: false,
          });
        } else {
          hits = ctx.orchestrator.searchHistory(query, limit, {
            botId: callerSess.botId,
            workstreamId: callerSess.workstreamId,
            includeArchived,
          });
        }
      } else {
        const targetBotId = explicitBotId ?? callerSess.botId;
        hits = ctx.orchestrator.searchHistory(query, limit, {
          ...(targetBotId ? { botId: targetBotId } : {}),
          ...(explicitWorkstreamId ? { workstreamId: explicitWorkstreamId } : {}),
          includeArchived,
        });
      }

      const knowledgeHits = ctx.knowledge.searchKnowledgeIndex(query, skillBotTarget, { limit });
      const skillIndexByName = new Map(
        ctx.knowledge.listSkillIndex(skillBotTarget).map((entry) => [entry.name, entry]),
      );
      const skills = knowledgeHits
        .filter((h) => h.kind === "skill")
        .map((h) => {
          const indexEntry = skillIndexByName.get(h.name);
          const resolvedSource = indexEntry?.source ?? h.source;
          return {
            name: h.name,
            description: indexEntry?.description ?? h.description ?? h.snippet,
            path: indexEntry?.path ?? h.path ?? "",
            ...(resolvedSource ? { source: resolvedSource } : {}),
            ...(indexEntry?.references ? { references: indexEntry.references } : {}),
            ...(indexEntry?.referenceCount !== undefined
              ? { referenceCount: indexEntry.referenceCount }
              : {}),
            score: h.score,
            matchedTerms: h.matchedTerms,
          };
        });
      return { scope, hits, skills, knowledgeHits };
    },
  );

  // L0: Progressive on-demand L3 skill & reference loader (supports `references/*.md`)
  ctx.tools.registerTool(
    {
      name: "nous_knowledge_load_skill",
      description:
        "Load full SKILL.md body (+ scripts[] and references[]) or a specific on-demand reference file (`reference`) for a skill.",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          skillName: { type: "string", description: "Optional alias for `name`." },
          reference: { type: "string" },
        },
        required: ["name"],
      },
    },
    async (args, toolCtx) => {
      const name = String(args.name ?? args.skillName ?? "").trim();
      if (!name) {
        throw new Error('INVALID_ARGUMENT: Parameter "name" is required.');
      }
      const refPath = typeof args.reference === "string" ? args.reference.trim() : "";
      const target = ctx.services.knowledge.resolveSessionBotTarget(toolCtx.sessionId);
      if (!ctx.services.knowledge.isSkillAllowedForBotTarget(name, target)) {
        throw new Error(
          `FORBIDDEN_SKILL: Skill "${name}" is not enabled for this Bot's skill allowlist.`,
        );
      }
      if (refPath) {
        const ref = ctx.knowledge.loadSkillReference(name, refPath, target);
        if (!ref) return { found: false, name, reference: refPath };
        return { found: true, name: ref.skillName, path: ref.path, content: ref.content };
      }
      const skill = ctx.knowledge.loadSkill(name, target);
      if (!skill) return { found: false };
      return {
        found: true,
        name: skill.name,
        description: skill.description,
        body: skill.body,
        scripts: skill.scripts,
        references: skill.references,
        source: skill.source,
      };
    },
  );

  // L0: Read-only status/progress/result query for a session, full root tree (rollover-safe), and workstream peers
  ctx.tools.registerTool(
    {
      name: "nous_session_status",
      description:
        "Read-only status, token usage, and latest summary for a specific sessionId or all sessions in the current root tree (survives Auto-Rollover) and active workstream.",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
        },
      },
    },
    async (args, toolCtx) => {
      const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!caller) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const summarizeSession = (sessId: string) => {
        const s = ctx.orchestrator.getSession(sessId);
        if (!s) return null;
        const b = ctx.orchestrator.getBot(s.botId);
        const evts = ctx.orchestrator.listSessionEvents(s.id, { tail: 200 });
        const lastFinal = [...evts].reverse().find((e) => e.kind === "assistant_final");
        const lastErr = [...evts].reverse().find((e) => e.kind === "error");
        const lastSummary = lastFinal
          ? String((lastFinal.payload as { finalText?: string }).finalText ?? "").slice(0, 800)
          : lastErr
            ? `ERROR: ${String((lastErr.payload as { message?: string }).message ?? "")}`
            : null;
        return {
          sessionId: s.id,
          title: s.title,
          botId: s.botId,
          botName: b?.name ?? s.botId,
          nodeId: s.nodeId,
          parentSessionId: s.parentSessionId,
          rootSessionId: s.rootSessionId,
          workstreamId: s.workstreamId,
          stageTag: s.stageTag,
          contextMode: s.contextMode,
          projectId: s.projectId,
          worktreePath: s.worktreePath,
          branchName: s.branchName,
          status: s.status,
          turnCount: s.turnCount,
          stepCount: s.stepCount,
          totalInputTokens: s.totalInputTokens,
          totalOutputTokens: s.totalOutputTokens,
          lastSummary,
        };
      };

      if (typeof args.sessionId === "string" && args.sessionId.trim()) {
        const targetId = args.sessionId.trim();
        const target = ctx.orchestrator.getSession(targetId);
        if (!target) {
          return { found: false };
        }
        // [BE-P0-5] Strictly verify caller belongs to the same root tree OR same non-null workstream
        const sameRootTree = caller.rootSessionId === target.rootSessionId;
        const sameWorkstream =
          Boolean(caller.workstreamId) &&
          Boolean(target.workstreamId) &&
          caller.workstreamId === target.workstreamId;
        if (!sameRootTree && !sameWorkstream) {
          throw new Error(
            `FORBIDDEN_SESSION_SCOPE: Target session "${targetId}" is outside the caller's session tree (root=${caller.rootSessionId}) and workstream (${caller.workstreamId ?? "none"}).`,
          );
        }
        const summary = summarizeSession(target.id);
        return summary ? { found: true, session: summary } : { found: false };
      }
      const rootId = caller.rootSessionId;
      const treeSessions = ctx.orchestrator
        .listSessionsByRoot(rootId)
        .filter((s) => s.id !== toolCtx.sessionId);
      const workstreamSessions = caller.workstreamId
        ? ctx.orchestrator
            .listSessionsByWorkstream(caller.workstreamId)
            .filter((s) => s.id !== toolCtx.sessionId)
            .map((s) => summarizeSession(s.id))
            .filter(Boolean)
        : undefined;
      return {
        parentSessionId: toolCtx.sessionId,
        rootSessionId: rootId,
        ...(caller.workstreamId ? { workstreamId: caller.workstreamId } : {}),
        children: treeSessions.map((c) => summarizeSession(c.id)).filter(Boolean),
        ...(workstreamSessions !== undefined ? { workstreamSessions } : {}),
      };
    },
  );

  // L0: List configured Bots and their default Node online status (for multi-bot discovery)
  ctx.tools.registerTool(
    {
      name: "nous_bot_list",
      description:
        "Read-only list of all configured Bots (id, name, slug, description, defaultProjectId, defaultNodeId, nodeStatus, defaultProvider, defaultModel, defaultEffort, permissionPolicy, acpPermissionPolicy, homeDir, enabledSkills, skillPacks).",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    async (_args, toolCtx) => {
      const nodesById = new Map(ctx.orchestrator.listNodes().map((n) => [n.id, n]));
      // [BE-NEW-P1-3] Strict L0 isolation: return ONLY caller's own Bot with minimal redacted fields
      if (toolCtx.permissionLevel === "L0") {
        const caller = ctx.orchestrator.getSession(toolCtx.sessionId);
        const ownBot = caller ? ctx.orchestrator.getBot(caller.botId) : null;
        if (!ownBot) {
          return { bots: [] };
        }
        return {
          bots: [
            {
              id: ownBot.id,
              name: ownBot.name,
              slug: ownBot.slug,
              status: nodesById.get(ownBot.defaultNodeId)?.status ?? "unknown",
            },
          ],
        };
      }
      const bots = ctx.orchestrator.listBots().map((b) => {
        let description: string | null = b.description?.trim() || null;
        if (!description) {
          try {
            const soulMd = ctx.knowledge.readSoul(ctx.services.knowledge.botKnowledgeTarget(b));
            description = extractFirstNonHeadingParagraph(soulMd, 240);
          } catch {
            description = null;
          }
        } else if (description.length > 240) {
          description = `${description.slice(0, 239).trimEnd()}…`;
        }
        return {
          id: b.id,
          name: b.name,
          slug: b.slug,
          description,
          defaultProjectId: b.defaultProjectId ?? null,
          defaultNodeId: b.defaultNodeId,
          nodeStatus: nodesById.get(b.defaultNodeId)?.status ?? "unknown",
          defaultProvider: b.defaultProvider,
          defaultModel: b.defaultModel,
          defaultEffort: b.defaultEffort,
          permissionPolicy: b.permissionPolicy,
          acpPermissionPolicy: b.acpPermissionPolicy ?? null,
          homeDir: b.homeDir,
          enabledSkills: b.enabledSkills,
          skillPacks: b.skillPacks,
          toolGroups: b.toolGroups ?? null,
        };
      });
      return { bots };
    },
  );

  // L1: Propose a new skill/invariant draft (never writes to Knowledge repo without owner approval!)
  ctx.tools.registerTool(
    {
      name: "nous_knowledge_propose_draft",
      description:
        "Propose a skill_draft, invariant, or bot_blueprint draft for owner review and Git commit.",
      level: "L1",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["skill", "invariant", "bot_blueprint"] },
          title: { type: "string" },
          contentMd: { type: "string" },
        },
        required: ["kind", "title", "contentMd"],
      },
    },
    async (args, toolCtx) => {
      const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
      if (rawKind !== "skill" && rawKind !== "invariant" && rawKind !== "bot_blueprint") {
        throw new Error(
          `INVALID_DRAFT_KIND: kind must be one of "skill", "invariant", or "bot_blueprint" (got "${rawKind}")`,
        );
      }
      const title = String(args.title ?? "untitled").trim() || "untitled";
      const contentMd = String(args.contentMd ?? "");
      assertNoSecrets(title);
      assertNoSecrets(contentMd);
      const draft = ctx.orchestrator.createSkillDraft({
        kind: rawKind,
        sourceSession: toolCtx.sessionId,
        title,
        contentMd,
      });
      ctx.services.knowledge.pushDraftCardToBoundChannels(toolCtx.sessionId, draft);
      return { draftId: draft.id, status: draft.status };
    },
  );
}
