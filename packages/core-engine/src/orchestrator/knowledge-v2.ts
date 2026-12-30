import { randomUUID } from "node:crypto";
import {
  LIVE_STATE_BOARD_DEFAULT_TTL_DAYS,
  LIVE_STATE_BOARD_MAX_CONTENT_BYTES,
  LIVE_STATE_BOARD_MAX_SUMMARY_CHARS,
  MemoryCardKeyRegex,
  MemoryCardScopeSchema,
  SkillSeedCreateInputSchema,
  SkillSeedStatusSchema,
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
}
