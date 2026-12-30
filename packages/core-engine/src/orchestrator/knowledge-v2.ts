import { randomUUID } from "node:crypto";
import {
  KnowledgeAttributionInjectionModeSchema,
  KnowledgeAttributionItemKindSchema,
  KnowledgeReflectionRunStatusSchema,
  LIVE_STATE_BOARD_DEFAULT_TTL_DAYS,
  LIVE_STATE_BOARD_MAX_CONTENT_BYTES,
  LIVE_STATE_BOARD_MAX_SUMMARY_CHARS,
  MemoryCardKeyRegex,
  MemoryCardScopeSchema,
  SkillSeedCreateInputSchema,
  SkillSeedStatusSchema,
  type KnowledgeAttributionEvent,
  type KnowledgeAttributionInjectionMode,
  type KnowledgeAttributionItemKind,
  type KnowledgeItemUtility,
  type KnowledgeReflectionRun,
  type KnowledgeReflectionRunStatus,
  type LiveStateBoard,
  type MemoryCardScope,
  type SkillSeed,
  type SkillSeedCreateInput,
  type SkillSeedStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";

const MS_PER_DAY = 86_400_000;

export type KnowledgeChunkDocKind = "memory" | "skill" | "skill_ref" | "invariant";

export interface KnowledgeChunkRecord {
  chunkId: string;
  docKind: KnowledgeChunkDocKind;
  scope: string;
  scopeId: string;
  name: string;
  refPath: string;
  sectionTitle: string;
  summary: string;
  content: string;
  entities: string[];
  contentHash: string;
  updatedAt: number;
}

export interface KnowledgeChunkUpsertInput {
  chunkId: string;
  docKind: KnowledgeChunkDocKind;
  scope: string;
  scopeId?: string;
  name: string;
  refPath?: string;
  sectionTitle?: string;
  summary?: string;
  content: string;
  entities?: string[];
  contentHash: string;
  updatedAt?: number;
}

export interface KnowledgeChunkFtsMatch {
  chunkId: string;
  bm25Rank: number;
}

export interface KnowledgeEmbeddingRecord {
  chunkId: string;
  modelId: string;
  dim: number;
  vecBlob: Uint8Array;
  contentHash: string;
  updatedAt: number;
}

export interface KnowledgeEmbeddingUpsertInput {
  chunkId: string;
  modelId: string;
  dim: number;
  vecBlob: Uint8Array;
  contentHash: string;
  updatedAt?: number;
}

export interface UpsertLiveStateBoardParams {
  scope: MemoryCardScope;
  scopeId?: string | null;
  key: string;
  summary: string;
  content: string;
  ttlDays?: number;
  sourceSession?: string | null;
  now?: number;
}

export interface ListLiveStateBoardsFilter {
  scope?: MemoryCardScope | "all";
  scopeId?: string | null;
  includeExpired?: boolean;
  now?: number;
}

export interface ListSkillSeedsFilter {
  status?: SkillSeedStatus | "all";
  botId?: string;
  projectId?: string;
  sinceMs?: number;
  limit?: number;
}

export interface RecordKnowledgeReflectionRunParams {
  id?: string;
  triggerReason: string;
  windowStart: number;
  windowEnd: number;
  status: KnowledgeReflectionRunStatus;
  clustersFound?: number;
  draftsProposed?: number;
  draftsRejectedByGate?: number;
  patchesAutoApplied?: number;
  memoryPruned?: number;
  summary?: Record<string, unknown>;
  errorMessage?: string | null;
  durationMs?: number;
  createdAt?: number;
}

export interface RecordKnowledgeAttributionEventParams {
  id?: string;
  sessionId: string;
  turnIndex: number;
  botId?: string | null;
  itemKind: KnowledgeAttributionItemKind;
  itemKey: string;
  injectionMode: KnowledgeAttributionInjectionMode;
  helped?: boolean;
  errorPrevented?: boolean;
  userCorrected?: boolean;
  createdAt?: number;
}

export interface UpdateTurnAttributionOutcomeParams {
  sessionId: string;
  turnIndex: number;
  itemKind?: KnowledgeAttributionItemKind;
  itemKey?: string;
  injectionModes?: readonly KnowledgeAttributionInjectionMode[];
  itemKeys?: readonly string[];
  helped?: boolean;
  errorPrevented?: boolean;
  userCorrected?: boolean;
}

export interface ListKnowledgeAttributionFilter {
  sessionId?: string;
  turnIndex?: number;
  itemKind?: KnowledgeAttributionItemKind;
  itemKey?: string;
  sinceMs?: number;
  limit?: number;
}

export interface GetKnowledgeItemUtilitiesFilter {
  itemKind?: KnowledgeAttributionItemKind;
  sinceMs?: number;
}

export interface RecentSessionEventSnippet {
  sessionId: string;
  botId: string;
  parentSessionId?: string | null;
  edgeKind?: string | null;
  turnIndex: number;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  } catch {
    return [];
  }
}

export class KnowledgeV2StoreService {
  constructor(private readonly ctx: OrchestratorContext) {}

  // ---------- Materialized Knowledge Chunks & FTS5 ----------

  public listKnowledgeChunkHashes(): Map<string, string> {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT chunk_id, content_hash FROM knowledge_chunks")
      .all() as Array<{ chunk_id: string; content_hash: string }>;
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(r.chunk_id, r.content_hash);
    }
    return map;
  }

  public upsertKnowledgeChunks(chunks: readonly KnowledgeChunkUpsertInput[]): { upserted: number } {
    if (chunks.length === 0) return { upserted: 0 };
    const now = Date.now();
    this.ctx.coreDb.transaction(() => {
      const upsertChunk = this.ctx.coreDb.db.prepare(
        `INSERT INTO knowledge_chunks (
          chunk_id, doc_kind, scope, scope_id, name, ref_path, section_title,
          summary, content, entities_json, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chunk_id) DO UPDATE SET
          doc_kind = excluded.doc_kind,
          scope = excluded.scope,
          scope_id = excluded.scope_id,
          name = excluded.name,
          ref_path = excluded.ref_path,
          section_title = excluded.section_title,
          summary = excluded.summary,
          content = excluded.content,
          entities_json = excluded.entities_json,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at`,
      );
      const delFts = this.ctx.coreDb.db.prepare(
        "DELETE FROM knowledge_chunks_fts WHERE chunk_id = ?",
      );
      const insFts = this.ctx.coreDb.db.prepare(
        `INSERT INTO knowledge_chunks_fts (
          chunk_id, name, section_title, summary, content, entities_text
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );

      for (const ch of chunks) {
        const entities = [...new Set((ch.entities ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean))];
        const entitiesJson = JSON.stringify(entities);
        const entitiesText = entities.join(" ");
        const scopeId = (ch.scopeId ?? "").trim();
        const refPath = (ch.refPath ?? "").trim();
        const sectionTitle = (ch.sectionTitle ?? "").trim();
        const summary = (ch.summary ?? "").trim();
        const updatedAt = ch.updatedAt ?? now;

        upsertChunk.run(
          ch.chunkId,
          ch.docKind,
          ch.scope,
          scopeId,
          ch.name,
          refPath,
          sectionTitle,
          summary,
          ch.content,
          entitiesJson,
          ch.contentHash,
          updatedAt,
        );
        delFts.run(ch.chunkId);
        insFts.run(ch.chunkId, ch.name, sectionTitle, summary, ch.content, entitiesText);
      }
    });
    return { upserted: chunks.length };
  }

  public deleteKnowledgeChunksByIds(chunkIds: readonly string[]): number {
    if (chunkIds.length === 0) return 0;
    let deleted = 0;
    this.ctx.coreDb.transaction(() => {
      const delChunk = this.ctx.coreDb.db.prepare(
        "DELETE FROM knowledge_chunks WHERE chunk_id = ?",
      );
      const delFts = this.ctx.coreDb.db.prepare(
        "DELETE FROM knowledge_chunks_fts WHERE chunk_id = ?",
      );
      const delEmb = this.ctx.coreDb.db.prepare(
        "DELETE FROM knowledge_embeddings WHERE chunk_id = ?",
      );
      for (const id of chunkIds) {
        const info = delChunk.run(id);
        delFts.run(id);
        delEmb.run(id);
        deleted += Number(info.changes);
      }
    });
    return deleted;
  }

  public listKnowledgeChunks(filter?: {
    docKinds?: readonly KnowledgeChunkDocKind[];
    chunkIds?: readonly string[];
  }): KnowledgeChunkRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filter?.docKinds && filter.docKinds.length > 0) {
      conditions.push(`doc_kind IN (${filter.docKinds.map(() => "?").join(", ")})`);
      args.push(...filter.docKinds);
    }
    if (filter?.chunkIds && filter.chunkIds.length > 0) {
      conditions.push(`chunk_id IN (${filter.chunkIds.map(() => "?").join(", ")})`);
      args.push(...filter.chunkIds);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM knowledge_chunks ${where} ORDER BY updated_at DESC, chunk_id ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapChunkRow(r));
  }

  public searchKnowledgeChunksFts(
    terms: readonly string[],
    opts?: { limit?: number },
  ): KnowledgeChunkFtsMatch[] {
    const trigramEligible = [
      ...new Set(
        terms
          .map((t) => t.trim())
          .filter((t) => t.length >= 3),
      ),
    ].slice(0, 18);
    if (trigramEligible.length === 0) return [];

    const ftsExpr = trigramEligible.map(escapeFtsPhrase).join(" OR ");
    const limit = Math.max(1, Math.min(300, Math.trunc(opts?.limit ?? 80)));

    try {
      const rows = this.ctx.coreDb.db
        .prepare(
          `SELECT chunk_id, bm25(knowledge_chunks_fts, 4.0, 2.0, 2.5, 1.0, 3.0) AS rank_score
           FROM knowledge_chunks_fts
           WHERE knowledge_chunks_fts MATCH ?
           ORDER BY rank_score ASC
           LIMIT ?`,
        )
        .all(ftsExpr, limit) as Array<{ chunk_id: string; rank_score: number }>;
      return rows.map((r) => ({
        chunkId: String(r.chunk_id),
        bm25Rank: Number(r.rank_score ?? 0),
      }));
    } catch {
      return [];
    }
  }

  // ---------- Knowledge Embeddings ----------

  public listKnowledgeEmbeddings(modelId?: string): KnowledgeEmbeddingRecord[] {
    const rows = modelId?.trim()
      ? (this.ctx.coreDb.db
          .prepare("SELECT * FROM knowledge_embeddings WHERE model_id = ?")
          .all(modelId.trim()) as Array<Record<string, unknown>>)
      : (this.ctx.coreDb.db
          .prepare("SELECT * FROM knowledge_embeddings")
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapEmbeddingRow(r));
  }

  public listChunksMissingEmbeddings(modelId: string, limit = 32): KnowledgeChunkRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT c.*
         FROM knowledge_chunks c
         LEFT JOIN knowledge_embeddings e
           ON e.chunk_id = c.chunk_id AND e.model_id = ?
         WHERE e.chunk_id IS NULL OR e.content_hash != c.content_hash
         ORDER BY c.updated_at DESC, c.chunk_id ASC
         LIMIT ?`,
      )
      .all(modelId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapChunkRow(r));
  }

  public upsertKnowledgeEmbedding(rec: KnowledgeEmbeddingUpsertInput): void {
    const now = rec.updatedAt ?? Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO knowledge_embeddings (
          chunk_id, model_id, dim, vec_blob, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(chunk_id) DO UPDATE SET
          model_id = excluded.model_id,
          dim = excluded.dim,
          vec_blob = excluded.vec_blob,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at`,
      )
      .run(rec.chunkId, rec.modelId, rec.dim, rec.vecBlob, rec.contentHash, now);
  }

  public deleteEmbeddingsForOtherModels(activeModelId: string): number {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM knowledge_embeddings WHERE model_id != ?")
      .run(activeModelId);
    return Number(info.changes);
  }

  // ---------- Volatile Live State Boards ----------

  public upsertLiveStateBoard(params: UpsertLiveStateBoardParams): LiveStateBoard {
    const scope = MemoryCardScopeSchema.parse(params.scope);
    const scopeId = scope === "global" ? "" : (params.scopeId ?? "").trim();
    const key = params.key.trim();
    if (!MemoryCardKeyRegex.test(key)) {
      throw new Error(`Invalid state board key "${params.key}"`);
    }
    const summary = params.summary.replace(/[\r\n]+/g, " ").trim();
    if (!summary || summary.length > LIVE_STATE_BOARD_MAX_SUMMARY_CHARS) {
      throw new Error(
        `State board summary must be 1..${LIVE_STATE_BOARD_MAX_SUMMARY_CHARS} chars`,
      );
    }
    const content = params.content.replace(/\r\n/g, "\n").trim();
    if (!content) {
      throw new Error("State board content cannot be empty");
    }
    const contentBytes = Buffer.byteLength(content, "utf-8");
    if (contentBytes > LIVE_STATE_BOARD_MAX_CONTENT_BYTES) {
      throw new Error(
        `State board content (${contentBytes} bytes) exceeds hard cap of ${LIVE_STATE_BOARD_MAX_CONTENT_BYTES} UTF-8 bytes`,
      );
    }

    const ttlDays = Math.max(
      1,
      Math.min(365, Math.trunc(params.ttlDays ?? LIVE_STATE_BOARD_DEFAULT_TTL_DAYS)),
    );
    const now = params.now ?? Date.now();
    const expiresAt = now + ttlDays * MS_PER_DAY;
    const id = `lsb_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const sourceSession = params.sourceSession?.trim() || null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO live_state_boards (
          id, scope, scope_id, key, summary, content, ttl_days, expires_at, source_session, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, scope_id, key) DO UPDATE SET
          summary = excluded.summary,
          content = excluded.content,
          ttl_days = excluded.ttl_days,
          expires_at = excluded.expires_at,
          source_session = COALESCE(excluded.source_session, live_state_boards.source_session),
          updated_at = excluded.updated_at`,
      )
      .run(id, scope, scopeId, key, summary, content, ttlDays, expiresAt, sourceSession, now);

    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM live_state_boards WHERE scope = ? AND scope_id = ? AND key = ?")
      .get(scope, scopeId, key) as Record<string, unknown>;
    return this.mapBoardRow(row);
  }

  public getLiveStateBoard(params: {
    scope: MemoryCardScope;
    scopeId?: string | null;
    key: string;
    includeExpired?: boolean;
    now?: number;
  }): LiveStateBoard | null {
    const scope = MemoryCardScopeSchema.parse(params.scope);
    const scopeId = scope === "global" ? "" : (params.scopeId ?? "").trim();
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM live_state_boards WHERE scope = ? AND scope_id = ? AND key = ?")
      .get(scope, scopeId, params.key.trim()) as Record<string, unknown> | undefined;
    if (!row) return null;
    const board = this.mapBoardRow(row);
    const now = params.now ?? Date.now();
    if (!params.includeExpired && board.expiresAt <= now) {
      return null;
    }
    return board;
  }

  public listLiveStateBoards(filter: ListLiveStateBoardsFilter = {}): LiveStateBoard[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filter.scope && filter.scope !== "all") {
      conditions.push("scope = ?");
      args.push(MemoryCardScopeSchema.parse(filter.scope));
    }
    if (filter.scopeId !== undefined && filter.scopeId !== null) {
      conditions.push("scope_id = ?");
      args.push(filter.scopeId.trim());
    }
    if (!filter.includeExpired) {
      conditions.push("expires_at > ?");
      args.push(filter.now ?? Date.now());
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM live_state_boards ${where} ORDER BY updated_at DESC, key ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBoardRow(r));
  }

  public deleteLiveStateBoard(params: {
    scope: MemoryCardScope;
    scopeId?: string | null;
    key: string;
  }): boolean {
    const scope = MemoryCardScopeSchema.parse(params.scope);
    const scopeId = scope === "global" ? "" : (params.scopeId ?? "").trim();
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM live_state_boards WHERE scope = ? AND scope_id = ? AND key = ?")
      .run(scope, scopeId, params.key.trim());
    return Number(info.changes) > 0;
  }

  public pruneExpiredStateBoards(now = Date.now()): number {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM live_state_boards WHERE expires_at <= ?")
      .run(now);
    return Number(info.changes);
  }

  // ---------- Skill Seeds ----------

  public createSkillSeed(
    input: SkillSeedCreateInput & { id?: string; now?: number },
  ): SkillSeed {
    const parsed = SkillSeedCreateInputSchema.parse(input);
    const now = input.now ?? Date.now();
    const id = input.id ?? `seed_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const domainTags = [
      ...new Set(parsed.domainTags.map((t) => t.trim().toLowerCase()).filter(Boolean)),
    ];

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO skill_seeds (
          id, bot_id, project_id, scope, domain_tags_json, title, problem,
          steps_json, verification, source_session, turn_index, status,
          cluster_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)`,
      )
      .run(
        id,
        parsed.botId ?? null,
        parsed.projectId ?? null,
        parsed.scope,
        JSON.stringify(domainTags),
        parsed.title,
        parsed.problem,
        JSON.stringify(parsed.steps),
        parsed.verification ?? "",
        parsed.sourceSession,
        parsed.turnIndex ?? null,
        now,
        now,
      );

    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM skill_seeds WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return this.mapSkillSeedRow(row);
  }

  public getSkillSeed(id: string): SkillSeed | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM skill_seeds WHERE id = ?")
      .get(id.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapSkillSeedRow(row) : null;
  }

  public findDuplicateSkillSeed(params: {
    sourceSession: string;
    title: string;
  }): SkillSeed | null {
    const normalizedTitle = params.title.trim().toLowerCase();
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM skill_seeds WHERE source_session = ? ORDER BY created_at DESC LIMIT 20")
      .all(params.sourceSession.trim()) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const seed = this.mapSkillSeedRow(r);
      if (seed.title.trim().toLowerCase() === normalizedTitle) {
        return seed;
      }
    }
    return null;
  }

  public listSkillSeeds(filter: ListSkillSeedsFilter = {}): SkillSeed[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filter.status && filter.status !== "all") {
      conditions.push("status = ?");
      args.push(SkillSeedStatusSchema.parse(filter.status));
    }
    if (filter.botId?.trim()) {
      conditions.push("bot_id = ?");
      args.push(filter.botId.trim());
    }
    if (filter.projectId?.trim()) {
      conditions.push("project_id = ?");
      args.push(filter.projectId.trim());
    }
    if (typeof filter.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
      conditions.push("created_at >= ?");
      args.push(Math.trunc(filter.sinceMs));
    }

    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM skill_seeds ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSkillSeedRow(r));
  }

  public updateSkillSeedStatus(
    id: string,
    status: SkillSeedStatus,
    clusterId?: string | null,
    now = Date.now(),
  ): SkillSeed | null {
    const validStatus = SkillSeedStatusSchema.parse(status);
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE skill_seeds
         SET status = ?, cluster_id = COALESCE(?, cluster_id), updated_at = ?
         WHERE id = ?`,
      )
      .run(validStatus, clusterId === undefined ? null : clusterId, now, id.trim());
    if (Number(info.changes) === 0) return null;
    return this.getSkillSeed(id);
  }

  // ---------- Sleep Reflection Runs (v43) ----------

  public recordKnowledgeReflectionRun(
    params: RecordKnowledgeReflectionRunParams,
  ): KnowledgeReflectionRun {
    const id = params.id ?? `refl_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const status = KnowledgeReflectionRunStatusSchema.parse(params.status);
    const now = params.createdAt ?? Date.now();
    const summaryJson = JSON.stringify(params.summary ?? {});

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO knowledge_reflection_runs (
          id, trigger_reason, window_start, window_end, status,
          clusters_found, drafts_proposed, drafts_rejected_by_gate,
          patches_auto_applied, memory_pruned, summary_json,
          error_message, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.triggerReason.trim() || "manual",
        Math.trunc(params.windowStart),
        Math.trunc(params.windowEnd),
        status,
        Math.max(0, Math.trunc(params.clustersFound ?? 0)),
        Math.max(0, Math.trunc(params.draftsProposed ?? 0)),
        Math.max(0, Math.trunc(params.draftsRejectedByGate ?? 0)),
        Math.max(0, Math.trunc(params.patchesAutoApplied ?? 0)),
        Math.max(0, Math.trunc(params.memoryPruned ?? 0)),
        summaryJson,
        params.errorMessage?.trim() || null,
        Math.max(0, Math.trunc(params.durationMs ?? 0)),
        now,
      );

    return this.getKnowledgeReflectionRun(id)!;
  }

  public getKnowledgeReflectionRun(id: string): KnowledgeReflectionRun | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM knowledge_reflection_runs WHERE id = ?")
      .get(id.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapReflectionRunRow(row) : null;
  }

  public listKnowledgeReflectionRuns(limit = 20): KnowledgeReflectionRun[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM knowledge_reflection_runs ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapReflectionRunRow(r));
  }

  // ---------- Closed-Loop Utility Attribution Events (v43) ----------

  public recordKnowledgeAttributionEvent(
    params: RecordKnowledgeAttributionEventParams,
  ): KnowledgeAttributionEvent {
    const id = params.id ?? `attr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const itemKind = KnowledgeAttributionItemKindSchema.parse(params.itemKind);
    const injectionMode = KnowledgeAttributionInjectionModeSchema.parse(params.injectionMode);
    const now = params.createdAt ?? Date.now();
    const sessionId = params.sessionId.trim();
    const itemKey = params.itemKey.trim();
    const turnIndex = Math.max(0, Math.trunc(params.turnIndex));
    const botId = params.botId?.trim() || null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO knowledge_attribution_events (
          id, session_id, turn_index, bot_id, item_kind, item_key,
          injection_mode, helped, error_prevented, user_corrected, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        turnIndex,
        botId,
        itemKind,
        itemKey,
        injectionMode,
        params.helped ? 1 : 0,
        params.errorPrevented ? 1 : 0,
        params.userCorrected ? 1 : 0,
        now,
      );

    return {
      id,
      sessionId,
      turnIndex,
      botId,
      itemKind,
      itemKey,
      injectionMode,
      helped: Boolean(params.helped),
      errorPrevented: Boolean(params.errorPrevented),
      userCorrected: Boolean(params.userCorrected),
      createdAt: now,
    };
  }

  public updateTurnAttributionOutcome(params: UpdateTurnAttributionOutcomeParams): number {
    const sets: string[] = [];
    const args: Array<string | number> = [];

    if (params.helped !== undefined) {
      sets.push("helped = ?");
      args.push(params.helped ? 1 : 0);
    }
    if (params.errorPrevented !== undefined) {
      sets.push("error_prevented = ?");
      args.push(params.errorPrevented ? 1 : 0);
    }
    if (params.userCorrected !== undefined) {
      sets.push("user_corrected = ?");
      args.push(params.userCorrected ? 1 : 0);
    }
    if (sets.length === 0) return 0;

    const conditions = ["session_id = ?", "turn_index = ?"];
    args.push(params.sessionId.trim(), Math.max(0, Math.trunc(params.turnIndex)));
    if (params.itemKind) {
      conditions.push("item_kind = ?");
      args.push(KnowledgeAttributionItemKindSchema.parse(params.itemKind));
    }
    if (params.itemKey?.trim()) {
      conditions.push("item_key = ?");
      args.push(params.itemKey.trim());
    }
    if (params.injectionModes !== undefined) {
      const modes = [
        ...new Set(
          params.injectionModes.map((m) => KnowledgeAttributionInjectionModeSchema.parse(m)),
        ),
      ];
      if (modes.length === 0) return 0;
      conditions.push(`injection_mode IN (${modes.map(() => "?").join(", ")})`);
      args.push(...modes);
    }
    if (params.itemKeys !== undefined) {
      const keys = [...new Set(params.itemKeys.map((k) => k.trim()).filter(Boolean))];
      if (keys.length === 0) return 0;
      conditions.push(`item_key IN (${keys.map(() => "?").join(", ")})`);
      args.push(...keys);
    }

    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE knowledge_attribution_events
         SET ${sets.join(", ")}
         WHERE ${conditions.join(" AND ")}`,
      )
      .run(...args);
    return Number(info.changes);
  }

  public listKnowledgeAttributionEvents(
    filter: ListKnowledgeAttributionFilter = {},
  ): KnowledgeAttributionEvent[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter.sessionId?.trim()) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId.trim());
    }
    if (filter.turnIndex !== undefined) {
      conditions.push("turn_index = ?");
      args.push(Math.max(0, Math.trunc(filter.turnIndex)));
    }
    if (filter.itemKind) {
      conditions.push("item_kind = ?");
      args.push(KnowledgeAttributionItemKindSchema.parse(filter.itemKind));
    }
    if (filter.itemKey?.trim()) {
      conditions.push("item_key = ?");
      args.push(filter.itemKey.trim());
    }
    if (typeof filter.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
      conditions.push("created_at >= ?");
      args.push(Math.trunc(filter.sinceMs));
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM knowledge_attribution_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAttributionRow(r));
  }

  public getKnowledgeItemUtilities(
    filter: GetKnowledgeItemUtilitiesFilter = {},
  ): KnowledgeItemUtility[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter.itemKind) {
      conditions.push("item_kind = ?");
      args.push(KnowledgeAttributionItemKindSchema.parse(filter.itemKind));
    }
    if (typeof filter.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
      conditions.push("created_at >= ?");
      args.push(Math.trunc(filter.sinceMs));
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT
           item_kind,
           item_key,
           COUNT(*) AS total_injections,
           SUM(helped) AS helped_sum,
           SUM(error_prevented) AS error_prevented_sum,
           SUM(user_corrected) AS user_corrected_sum,
           MAX(created_at) AS last_used_at
         FROM knowledge_attribution_events
         ${where}
         GROUP BY item_kind, item_key
         ORDER BY total_injections DESC, item_key ASC`,
      )
      .all(...args) as Array<{
      item_kind: string;
      item_key: string;
      total_injections: number;
      helped_sum: number | null;
      error_prevented_sum: number | null;
      user_corrected_sum: number | null;
      last_used_at: number | null;
    }>;

    return rows.map((r) => {
      const totalInjections = Number(r.total_injections ?? 0);
      const helped = Number(r.helped_sum ?? 0);
      const errorPrevented = Number(r.error_prevented_sum ?? 0);
      const userCorrected = Number(r.user_corrected_sum ?? 0);
      const utilityScore =
        Math.round(
          ((helped + 2 * errorPrevented) / Math.max(1, totalInjections + userCorrected)) * 1000,
        ) / 1000;
      return {
        itemKind: r.item_kind as KnowledgeAttributionItemKind,
        itemKey: String(r.item_key),
        totalInjections,
        helped,
        errorPrevented,
        userCorrected,
        utilityScore,
        lastUsedAt: r.last_used_at !== null && r.last_used_at !== undefined ? Number(r.last_used_at) : null,
      };
    });
  }

  public listKnowledgeAttributionSessionIdsByItemKey(
    filter: GetKnowledgeItemUtilitiesFilter = {},
  ): Map<string, string[]> {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter.itemKind) {
      conditions.push("item_kind = ?");
      args.push(KnowledgeAttributionItemKindSchema.parse(filter.itemKind));
    }
    if (typeof filter.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
      conditions.push("created_at >= ?");
      args.push(Math.trunc(filter.sinceMs));
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT DISTINCT item_key, session_id
         FROM knowledge_attribution_events
         ${where}
         ORDER BY item_key ASC, session_id ASC`,
      )
      .all(...args) as Array<{ item_key: string; session_id: string }>;

    const byKey = new Map<string, string[]>();
    for (const r of rows) {
      const key = String(r.item_key ?? "").trim();
      const sid = String(r.session_id ?? "").trim();
      if (!key || !sid) continue;
      let list = byKey.get(key);
      if (!list) {
        list = [];
        byKey.set(key, list);
      }
      list.push(sid);
    }
    return byKey;
  }

  public listRecentSessionEventsByKinds(params: {
    kinds: readonly string[];
    sinceMs: number;
    untilMs?: number;
    limit?: number;
  }): RecentSessionEventSnippet[] {
    if (params.kinds.length === 0) return [];
    const conditions: string[] = [
      `e.kind IN (${params.kinds.map(() => "?").join(", ")})`,
      "e.created_at >= ?",
      "e.superseded = 0",
    ];
    const args: Array<string | number> = [...params.kinds, Math.trunc(params.sinceMs)];
    if (typeof params.untilMs === "number" && Number.isFinite(params.untilMs)) {
      conditions.push("e.created_at <= ?");
      args.push(Math.trunc(params.untilMs));
    }
    const limit = Math.max(1, Math.min(2000, Math.trunc(params.limit ?? 500)));
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, s.bot_id, s.parent_session_id, s.edge_kind, e.turn_index, e.kind, e.payload_json, e.created_at
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY e.created_at DESC, e.seq DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<{
      session_id: string;
      bot_id: string;
      parent_session_id: string | null;
      edge_kind: string | null;
      turn_index: number;
      kind: string;
      payload_json: string;
      created_at: number;
    }>;

    const out: RecentSessionEventSnippet[] = [];
    for (const r of rows) {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(r.payload_json ?? "{}"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
      out.push({
        sessionId: String(r.session_id),
        botId: String(r.bot_id),
        parentSessionId:
          typeof r.parent_session_id === "string" && r.parent_session_id.trim()
            ? r.parent_session_id
            : null,
        edgeKind: typeof r.edge_kind === "string" && r.edge_kind.trim() ? r.edge_kind : null,
        turnIndex: Number(r.turn_index ?? 0),
        kind: String(r.kind),
        payload,
        createdAt: Number(r.created_at),
      });
    }
    return out;
  }

  // ---------- Row Mappers ----------

  private mapChunkRow(row: Record<string, unknown>): KnowledgeChunkRecord {
    return {
      chunkId: String(row.chunk_id),
      docKind: row.doc_kind as KnowledgeChunkDocKind,
      scope: String(row.scope),
      scopeId: String(row.scope_id ?? ""),
      name: String(row.name),
      refPath: String(row.ref_path ?? ""),
      sectionTitle: String(row.section_title ?? ""),
      summary: String(row.summary ?? ""),
      content: String(row.content ?? ""),
      entities: parseJsonStringArray(row.entities_json),
      contentHash: String(row.content_hash),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapEmbeddingRow(row: Record<string, unknown>): KnowledgeEmbeddingRecord {
    const rawBlob = row.vec_blob;
    const vecBlob =
      rawBlob instanceof Uint8Array
        ? rawBlob
        : Buffer.isBuffer(rawBlob)
          ? new Uint8Array(rawBlob)
          : new Uint8Array();
    return {
      chunkId: String(row.chunk_id),
      modelId: String(row.model_id),
      dim: Number(row.dim),
      vecBlob,
      contentHash: String(row.content_hash),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapBoardRow(row: Record<string, unknown>): LiveStateBoard {
    return {
      id: String(row.id),
      scope: row.scope as MemoryCardScope,
      scopeId: String(row.scope_id ?? ""),
      key: String(row.key),
      summary: String(row.summary),
      content: String(row.content),
      ttlDays: Number(row.ttl_days ?? LIVE_STATE_BOARD_DEFAULT_TTL_DAYS),
      expiresAt: Number(row.expires_at),
      sourceSession: typeof row.source_session === "string" ? row.source_session : null,
      updatedAt: Number(row.updated_at),
    };
  }

  private mapSkillSeedRow(row: Record<string, unknown>): SkillSeed {
    return {
      id: String(row.id),
      botId: typeof row.bot_id === "string" ? row.bot_id : null,
      projectId: typeof row.project_id === "string" ? row.project_id : null,
      scope: String(row.scope ?? "bot"),
      domainTags: parseJsonStringArray(row.domain_tags_json),
      title: String(row.title),
      problem: String(row.problem),
      steps: parseJsonStringArray(row.steps_json),
      verification: String(row.verification ?? ""),
      sourceSession: String(row.source_session),
      turnIndex:
        row.turn_index !== null && row.turn_index !== undefined ? Number(row.turn_index) : null,
      status: row.status as SkillSeedStatus,
      clusterId: typeof row.cluster_id === "string" ? row.cluster_id : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapReflectionRunRow(row: Record<string, unknown>): KnowledgeReflectionRun {
    let summary: Record<string, unknown> = {};
    if (typeof row.summary_json === "string" && row.summary_json.trim()) {
      try {
        const parsed = JSON.parse(row.summary_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          summary = parsed as Record<string, unknown>;
        }
      } catch {
        summary = {};
      }
    }
    return {
      id: String(row.id),
      triggerReason: String(row.trigger_reason),
      windowStart: Number(row.window_start),
      windowEnd: Number(row.window_end),
      status: row.status as KnowledgeReflectionRunStatus,
      clustersFound: Number(row.clusters_found ?? 0),
      draftsProposed: Number(row.drafts_proposed ?? 0),
      draftsRejectedByGate: Number(row.drafts_rejected_by_gate ?? 0),
      patchesAutoApplied: Number(row.patches_auto_applied ?? 0),
      memoryPruned: Number(row.memory_pruned ?? 0),
      summary,
      errorMessage: typeof row.error_message === "string" ? row.error_message : null,
      durationMs: Number(row.duration_ms ?? 0),
      createdAt: Number(row.created_at),
    };
  }

  private mapAttributionRow(row: Record<string, unknown>): KnowledgeAttributionEvent {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      turnIndex: Number(row.turn_index ?? 0),
      botId: typeof row.bot_id === "string" ? row.bot_id : null,
      itemKind: row.item_kind as KnowledgeAttributionItemKind,
      itemKey: String(row.item_key),
      injectionMode: row.injection_mode as KnowledgeAttributionInjectionMode,
      helped: Number(row.helped ?? 0) === 1,
      errorPrevented: Number(row.error_prevented ?? 0) === 1,
      userCorrected: Number(row.user_corrected ?? 0) === 1,
      createdAt: Number(row.created_at),
    };
  }
}
