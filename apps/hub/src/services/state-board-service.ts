import { GuardrailError, type SessionRecord } from "@nous/core-engine";
import {
  assertNoSecrets,
  expandQueryWithAliases,
  KnowledgeGuardError,
  toBotSlug,
  tokenizeBilingualText,
} from "@nous/knowledge";
import {
  LIVE_STATE_BOARD_DEFAULT_TTL_DAYS,
  LIVE_STATE_BOARD_MAX_CONTENT_BYTES,
  LIVE_STATE_BOARD_MAX_SUMMARY_CHARS,
  LiveStateBoardUpsertInputSchema,
  MemoryCardKeyRegex,
  MemoryCardScopeSchema,
  type LiveStateBoard,
  type LiveStateBoardListResponse,
  type LiveStateBoardUpsertInput,
  type MemoryCardScope,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

export interface StateBoardScopeParams {
  scope: MemoryCardScope;
  scopeId?: string;
  projectId?: string;
  packId?: string;
  botId?: string;
}

/**
 * Volatile Live State Boards Service (SQLite-backed, TTL-bounded, zero Git churn):
 * Stores active release boards, in-flight ticket trackers, and temporary operational state
 * separately from durable Git memory cards.
 */
export class StateBoardService {
  constructor(private readonly ctx: HubContext) {}

  public resolveScopeId(
    params: StateBoardScopeParams,
    opts: { requireKnown?: boolean } = {},
  ): string {
    const scope = MemoryCardScopeSchema.parse(params.scope);
    if (scope === "global") return "";

    if (scope === "project") {
      const ref = (params.projectId ?? params.scopeId ?? "").trim();
      if (!ref) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "projectId (or scopeId) is required for project-scoped state boards.",
        );
      }
      return this.ctx.services.memory.resolveProjectScope(ref, {
        requireKnownProject: opts.requireKnown ?? false,
      }).slug;
    }

    if (scope === "pack") {
      const ref = (params.packId ?? params.scopeId ?? "").trim();
      if (!ref) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "packId (or scopeId) is required for pack-scoped state boards.",
        );
      }
      return this.ctx.services.memory.resolvePackScope(ref).slug;
    }

    // bot
    const ref = (params.botId ?? params.scopeId ?? "").trim();
    if (!ref) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_SCOPE",
        "botId (or scopeId) is required for bot-scoped state boards.",
      );
    }
    return this.ctx.services.memory.resolveBotScope(ref, {
      requireKnownBot: opts.requireKnown ?? false,
    }).slug;
  }

  public listBoards(opts: {
    scope?: "all" | MemoryCardScope;
    scopeId?: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    includeExpired?: boolean;
    now?: number;
  } = {}): LiveStateBoardListResponse {
    const scope = opts.scope ?? "all";
    let scopeId: string | undefined;
    if (scope !== "all" && scope !== "global") {
      if (opts.scopeId?.trim() || opts.projectId?.trim() || opts.packId?.trim() || opts.botId?.trim()) {
        scopeId = this.resolveScopeId(
          {
            scope,
            scopeId: opts.scopeId,
            projectId: opts.projectId,
            packId: opts.packId,
            botId: opts.botId,
          },
          { requireKnown: false },
        );
      }
    }
    const boards = this.ctx.orchestrator.listLiveStateBoards({
      scope,
      ...(scopeId !== undefined ? { scopeId } : {}),
      includeExpired: opts.includeExpired ?? false,
      now: opts.now,
    });
    return { boards };
  }

  public getBoard(opts: StateBoardScopeParams & {
    key: string;
    includeExpired?: boolean;
    now?: number;
  }): LiveStateBoard | null {
    const key = opts.key.trim();
    if (!MemoryCardKeyRegex.test(key)) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_KEY",
        `Invalid state board key "${opts.key}"`,
      );
    }
    const scopeId = this.resolveScopeId(opts, { requireKnown: false });
    return this.ctx.orchestrator.getLiveStateBoard({
      scope: opts.scope,
      scopeId,
      key,
      includeExpired: opts.includeExpired ?? false,
      now: opts.now,
    });
  }

  public upsertBoard(
    rawInput: LiveStateBoardUpsertInput,
    opts?: { now?: number },
  ): LiveStateBoard {
    const input = LiveStateBoardUpsertInputSchema.parse(rawInput);
    const summary = input.summary.replace(/[\r\n]+/g, " ").trim();
    if (!summary || summary.length > LIVE_STATE_BOARD_MAX_SUMMARY_CHARS) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_SUMMARY",
        `State board summary must be 1..${LIVE_STATE_BOARD_MAX_SUMMARY_CHARS} chars.`,
      );
    }
    const content = input.content.replace(/\r\n/g, "\n").trim();
    const contentBytes = Buffer.byteLength(content, "utf-8");
    if (contentBytes > LIVE_STATE_BOARD_MAX_CONTENT_BYTES) {
      throw new GuardrailError(
        "STATE_BOARD_BYTES_EXCEEDED",
        `State board "${input.key}" content (${contentBytes} bytes) exceeds hard cap of ${LIVE_STATE_BOARD_MAX_CONTENT_BYTES} UTF-8 bytes.`,
      );
    }

    assertNoSecrets(summary);
    assertNoSecrets(content);

    const scopeId = this.resolveScopeId(
      {
        scope: input.scope,
        scopeId: input.scopeId,
        projectId: input.projectId,
        packId: input.packId,
        botId: input.botId,
      },
      { requireKnown: false },
    );

    return this.ctx.orchestrator.upsertLiveStateBoard({
      scope: input.scope,
      scopeId,
      key: input.key,
      summary,
      content,
      ttlDays: input.ttlDays ?? LIVE_STATE_BOARD_DEFAULT_TTL_DAYS,
      sourceSession: input.sourceSession ?? null,
      now: opts?.now,
    });
  }

  public deleteBoard(opts: StateBoardScopeParams & { key: string }): { ok: true; deleted: boolean } {
    const key = opts.key.trim();
    if (!MemoryCardKeyRegex.test(key)) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_KEY",
        `Invalid state board key "${opts.key}"`,
      );
    }
    const scopeId = this.resolveScopeId(opts, { requireKnown: false });
    const deleted = this.ctx.orchestrator.deleteLiveStateBoard({
      scope: opts.scope,
      scopeId,
      key,
    });
    if (!deleted) {
      throw new GuardrailError(
        "STATE_BOARD_NOT_FOUND",
        `Live state board not found: ${opts.scope}${scopeId ? `:${scopeId}` : ""}/${key}`,
      );
    }
    return { ok: true, deleted };
  }

  public pruneExpiredBoards(now = Date.now()): number {
    return this.ctx.orchestrator.pruneExpiredStateBoards(now);
  }

  /**
   * Lists non-expired state boards visible to `session` (bot + project + subscribed packs + global).
   */
  public listVisibleBoardsForSession(session: SessionRecord, now = Date.now()): LiveStateBoard[] {
    const bot = this.ctx.orchestrator.getBot(session.botId);
    const botSlug = bot?.slug ?? null;

    let projectSlug: string | null = null;
    const effectiveProjectId = session.projectId ?? bot?.defaultProjectId ?? null;
    if (effectiveProjectId) {
      try {
        projectSlug = this.ctx.services.memory.resolveProjectScope(effectiveProjectId, {
          requireKnownProject: false,
        }).slug;
      } catch {
        projectSlug = null;
      }
    }

    const packSlugs = new Set(
      (bot?.skillPacks ?? [])
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => toBotSlug(p)),
    );

    const allActive = this.ctx.orchestrator.listLiveStateBoards({
      includeExpired: false,
      now,
    });
    return allActive.filter((b) => {
      if (b.scope === "global") return true;
      if (b.scope === "bot") return Boolean(botSlug && b.scopeId === botSlug);
      if (b.scope === "project") return Boolean(projectSlug && b.scopeId === projectSlug);
      if (b.scope === "pack") return Boolean(b.scopeId && packSlugs.has(b.scopeId));
      return false;
    });
  }

  /**
   * Selects up to `maxBoards` visible non-expired state boards relevant to `queryText` for `<turn_recall>`.
   */
  public selectRelevantBoardsForSession(
    session: SessionRecord,
    queryText: string,
    opts?: { maxBoards?: number; now?: number },
  ): LiveStateBoard[] {
    const visible = this.listVisibleBoardsForSession(session, opts?.now);
    if (visible.length === 0) return [];
    const maxBoards = Math.max(1, Math.min(5, opts?.maxBoards ?? 2));
    const aliasGroups = this.ctx.services.knowledgeIndex?.getSearchConfig().aliasGroups ?? [];
    const expanded = expandQueryWithAliases(queryText, aliasGroups);
    const queryLower = expanded.expandedQueryText.toLowerCase();
    const queryTokens = new Set(expanded.expandedTokens);
    if (queryTokens.size === 0) return [];

    const scored: Array<{ board: LiveStateBoard; score: number }> = [];
    for (const board of visible) {
      const boardText = `${board.key} ${board.summary} ${board.content}`;
      const boardTokens = tokenizeBilingualText(boardText).tokens;
      let overlap = 0;
      for (const tok of boardTokens) {
        if (queryTokens.has(tok)) overlap += 1;
      }
      const keyHit = queryLower.includes(board.key.toLowerCase()) ? 4 : 0;
      const scopeBonus =
        board.scope === "bot" ? 1.5 : board.scope === "project" ? 1.2 : board.scope === "pack" ? 1.0 : 0.8;
      const score = (overlap + keyHit) * scopeBonus;
      if (overlap >= 2 || keyHit > 0) {
        scored.push({ board, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || b.board.updatedAt - a.board.updatedAt);
    return scored.slice(0, maxBoards).map((s) => s.board);
  }
}
