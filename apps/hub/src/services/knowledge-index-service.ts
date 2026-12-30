import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  buildMemoryCardStatKey,
  type KnowledgeChunkDocKind,
  type KnowledgeChunkRecord,
  type KnowledgeChunkUpsertInput,
} from "@nous/core-engine";
import {
  bufferToFloat32,
  computeHybridRrfScore,
  cosineSimilarity,
  createKnowledgeEmbeddingClient,
  expandQueryWithAliases,
  extractCanonicalEntities,
  float32ToBuffer,
  redactSecrets,
  searchKnowledgeIndex,
  toBotSlug,
  tokenizeBilingualText,
  toProjectSlug,
  type BotKnowledgeTarget,
  type KnowledgeEmbeddingClient,
  type KnowledgeSearchDocument,
  type KnowledgeSearchHit,
} from "@nous/knowledge";
import {
  DEFAULT_KNOWLEDGE_SEARCH_CONFIG,
  KnowledgeSearchConfigSchema,
  MEMORY_CARD_DEFAULT_CONFIDENCE,
  type KnowledgeSearchConfig,
  type MemoryCardDetail,
  type SkillIndexEntry,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  GENERIC_SKILL_REF_TOKENS,
  MEGA_SKILL_REFERENCE_THRESHOLD,
} from "./context-compiler.js";

const MAX_SKILL_SECTIONS_PER_SKILL = 24;
const MAX_SKILL_SECTION_CHARS = 2048;
const MAX_SKILL_REFS_READ_CONTENT = 16;
const MAX_SKILL_REFS_INDEXED_PER_SKILL = 32;
const EMBEDDING_BATCH_SIZE = 16;
const QUERY_VECTOR_CACHE_MAX = 128;
const QUERY_VECTOR_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_VECTOR_QUERY_BUDGET_MS = 400;

export interface KnowledgeIndexSyncStats {
  totalChunks: number;
  upserted: number;
  deleted: number;
  unchanged: number;
  durationMs: number;
}

export interface KnowledgeEmbeddingRefreshStats {
  enabled: boolean;
  modelId: string;
  embedded: number;
  skipped: number;
  failed: boolean;
}

export interface HybridKnowledgeSearchHit extends KnowledgeSearchHit {
  chunkId?: string;
  scopeId?: string | null;
  confidence?: number;
  entities?: string[];
  signals?: {
    lexicalRank?: number;
    vectorRank?: number;
    vectorScore?: number;
    entityRank?: number;
    aliasExpanded?: boolean;
  };
}

export interface HybridSearchOptions {
  limit?: number;
  scopeAll?: boolean;
  docKinds?: readonly KnowledgeChunkDocKind[];
  queryTimeoutMs?: number;
}

export interface KnowledgeIndexServiceOptions {
  searchConfig?: Partial<KnowledgeSearchConfig>;
  fetchImpl?: typeof fetch;
  credentials?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string | undefined>>;
}

function hashChunkPayload(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function splitSkillBodyByH2(body: string): Array<{ title: string; content: string }> {
  const clean = body.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];

  const lines = clean.split("\n");
  const sections: Array<{ title: string; content: string }> = [];
  let currentTitle = "Overview";
  let currentLines: string[] = [];

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(line.trim());
    if (h2?.[1]) {
      const text = currentLines.join("\n").trim();
      if (text) {
        sections.push({
          title: currentTitle,
          content: text.slice(0, MAX_SKILL_SECTION_CHARS),
        });
      }
      currentTitle = h2[1].trim().slice(0, 120);
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  const trailing = currentLines.join("\n").trim();
  if (trailing) {
    sections.push({
      title: currentTitle,
      content: trailing.slice(0, MAX_SKILL_SECTION_CHARS),
    });
  }
  return sections.slice(0, MAX_SKILL_SECTIONS_PER_SKILL);
}

function extractFirstHeadingOrName(markdown: string, fallbackPath: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(line.trim());
    if (m?.[1]) return m[1].trim().slice(0, 120);
  }
  const base = fallbackPath.split("/").pop() ?? fallbackPath;
  return base.replace(/\.md$/i, "");
}

function scopeAffinityFor(scope: string): number {
  if (scope === "bot") return 1.12;
  if (scope === "project") return 1.08;
  if (scope === "pack") return 1.04;
  if (scope === "global") return 1.0;
  return 0.96;
}

/**
 * Materialized Hybrid Search Index Service (Knowledge & Memory OS v2 — Phase 2):
 * - Materializes memory cards, section-split SKILL.md, skill reference summaries, and invariants
 *   into SQLite `knowledge_chunks` + `knowledge_chunks_fts` with content-hash incremental diffing.
 * - Optional pluggable vector embeddings (`none` | `openai_compat` | `ollama`) stored as Float32 BLOBs
 *   in `knowledge_embeddings`, with silent offline/error fallback.
 * - Hybrid RRF search combining Lexical BM25 + Alias Expansion + Dense Vector Cosine + Entity 1-Hop Graph.
 */
export class KnowledgeIndexService {
  private readonly searchConfig: KnowledgeSearchConfig;
  private readonly embeddingClient: KnowledgeEmbeddingClient;
  private readonly queryVectorCache = new Map<string, { vec: Float32Array; cachedAt: number }>();
  private synced = false;
  private externalSkillsSynced = false;
  private lastRepoMtimeSig = "";
  private lastSkillTreeMtimeSig = "";
  private cachedSkillEntriesByName = new Map<string, SkillIndexEntry>();
  private embeddingRefreshInFlight = false;
  private disposed = false;

  private probeStatSig(rel: string): string {
    try {
      const st = statSync(join(this.ctx.knowledge.rootDir, rel));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "0";
    }
  }

  private computeRepoMtimeSig(): string {
    return `${this.probeStatSig(".git/index")}|${this.probeStatSig(".git/logs/HEAD")}`;
  }

  private computeSkillTreeMtimeSig(): string {
    return `${this.probeStatSig("global/skills")}|${this.probeStatSig("skills")}|${this.probeStatSig("bots")}|${this.probeStatSig("global/INVARIANTS.md")}|${this.probeStatSig("INVARIANTS.md")}`;
  }

  private ensureSynced(opts?: { includeExternalSkills?: boolean }): void {
    const wantExternal = opts?.includeExternalSkills !== false;
    const skillSig = this.computeSkillTreeMtimeSig();
    if (
      !this.synced ||
      skillSig !== this.lastSkillTreeMtimeSig ||
      (wantExternal && !this.externalSkillsSynced)
    ) {
      this.syncNow({
        triggerEmbeddingRefresh: false,
        includeExternalSkills: wantExternal,
      });
      return;
    }
    const repoSig = this.computeRepoMtimeSig();
    if (repoSig !== this.lastRepoMtimeSig) {
      this.syncMemoryCardsNow({ triggerEmbeddingRefresh: false });
    }
  }

  constructor(
    private readonly ctx: HubContext,
    opts: KnowledgeIndexServiceOptions = {},
  ) {
    this.searchConfig = KnowledgeSearchConfigSchema.parse({
      ...DEFAULT_KNOWLEDGE_SEARCH_CONFIG,
      ...(opts.searchConfig ?? {}),
      embedding: {
        ...DEFAULT_KNOWLEDGE_SEARCH_CONFIG.embedding,
        ...(opts.searchConfig?.embedding ?? {}),
      },
    });
    this.embeddingClient = createKnowledgeEmbeddingClient(this.searchConfig.embedding, {
      fetchImpl: opts.fetchImpl,
      credentials: opts.credentials,
      env: opts.env,
    });
  }

  public getSearchConfig(): KnowledgeSearchConfig {
    return this.searchConfig;
  }

  public getEmbeddingClient(): KnowledgeEmbeddingClient {
    return this.embeddingClient;
  }

  public dispose(): void {
    this.disposed = true;
    this.queryVectorCache.clear();
  }

  /**
   * Fast path (< 1ms): incrementally syncs ONLY memory card chunks without rescanning
   * skill directories or external skills on disk.
   */
  public syncMemoryCardsNow(opts?: { triggerEmbeddingRefresh?: boolean }): KnowledgeIndexSyncStats {
    this.ctx.services.globalSearchCache?.invalidateMemory();
    if (!this.synced) {
      return this.syncNow(opts);
    }
    const startedAt = Date.now();
    const memoryCards = this.ctx.knowledge.memory.listCards({
      scope: "all",
      includeExpired: false,
    });
    const desiredChunks: KnowledgeChunkUpsertInput[] = [];
    const desiredIds = new Set<string>();

    for (const card of memoryCards) {
      const scopeId = card.scopeId ?? "";
      const chunkId = `mem:${card.scope}:${scopeId}:${card.category}:${card.key}`;
      if (desiredIds.has(chunkId)) continue;
      desiredIds.add(chunkId);
      const triggerTokens = [
        ...(card.triggers?.keywords ?? []),
        ...(card.triggers?.commands ?? []),
      ];
      const entities = [
        ...new Set(
          [
            ...(card.entities ?? []),
            card.key.toLowerCase(),
            ...extractCanonicalEntities(`${card.summary} ${triggerTokens.join(" ")}`, 10),
          ]
            .map((e) => e.trim().toLowerCase())
            .filter(Boolean),
        ),
      ].slice(0, 24);
      const safeSummary = redactSecrets(card.summary);
      const safeContent = redactSecrets(card.content);
      const contentHash = hashChunkPayload([
        "memory",
        card.scope,
        scopeId,
        `${card.category}/${card.key}`,
        card.relativePath,
        card.key,
        safeSummary,
        safeContent,
        entities,
      ]);
      desiredChunks.push({
        chunkId,
        docKind: "memory",
        scope: card.scope,
        scopeId,
        name: `${card.category}/${card.key}`,
        refPath: card.relativePath,
        sectionTitle: card.key,
        summary: safeSummary,
        content: safeContent,
        entities,
        contentHash,
      });
    }

    const existingHashes = this.ctx.orchestrator.listKnowledgeChunkHashes();
    const toUpsert: KnowledgeChunkUpsertInput[] = [];
    let unchanged = 0;
    for (const ch of desiredChunks) {
      if (existingHashes.get(ch.chunkId) === ch.contentHash) {
        unchanged += 1;
      } else {
        toUpsert.push(ch);
      }
    }
    const toDelete: string[] = [];
    for (const existingId of existingHashes.keys()) {
      if (existingId.startsWith("mem:") && !desiredIds.has(existingId)) {
        toDelete.push(existingId);
      }
    }
    if (toUpsert.length > 0) {
      this.ctx.orchestrator.upsertKnowledgeChunks(toUpsert);
    }
    if (toDelete.length > 0) {
      this.ctx.orchestrator.deleteKnowledgeChunksByIds(toDelete);
    }
    this.lastRepoMtimeSig = this.computeRepoMtimeSig();

    if (
      opts?.triggerEmbeddingRefresh !== false &&
      this.embeddingClient.isEnabled() &&
      (toUpsert.length > 0 || toDelete.length > 0)
    ) {
      this.scheduleEmbeddingRefresh();
    }

    return {
      totalChunks: desiredChunks.length,
      upserted: toUpsert.length,
      deleted: toDelete.length,
      unchanged,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Synchronizes the Knowledge Git repository into SQLite `knowledge_chunks` + `knowledge_chunks_fts`.
   * Content-hash diffed so unchanged chunks are untouched and never re-embedded!
   */
  public syncNow(opts?: {
    triggerEmbeddingRefresh?: boolean;
    includeExternalSkills?: boolean;
  }): KnowledgeIndexSyncStats {
    this.ctx.services.globalSearchCache?.invalidateAll();
    const startedAt = Date.now();
    const includeExternalSkills = opts?.includeExternalSkills !== false;
    const entries = this.ctx.knowledge.listAllIndexableKnowledgeEntries({ includeExternalSkills });
    const desiredChunks: KnowledgeChunkUpsertInput[] = [];
    const desiredIds = new Set<string>();

    const pushChunk = (chunk: Omit<KnowledgeChunkUpsertInput, "contentHash">) => {
      if (desiredIds.has(chunk.chunkId)) return;
      desiredIds.add(chunk.chunkId);
      const entities = [
        ...new Set((chunk.entities ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
      ].slice(0, 24);
      const safeSummary = redactSecrets(chunk.summary ?? "");
      const safeContent = redactSecrets(chunk.content);
      const contentHash = hashChunkPayload([
        chunk.docKind,
        chunk.scope,
        chunk.scopeId ?? "",
        chunk.name,
        chunk.refPath ?? "",
        chunk.sectionTitle ?? "",
        safeSummary,
        safeContent,
        entities,
      ]);
      desiredChunks.push({
        ...chunk,
        summary: safeSummary,
        content: safeContent,
        entities,
        contentHash,
      });
    };

    // 1. Memory cards -> 1 chunk per card
    for (const card of entries.memoryCards) {
      const scopeId = card.scopeId ?? "";
      const chunkId = `mem:${card.scope}:${scopeId}:${card.category}:${card.key}`;
      const triggerTokens = [
        ...(card.triggers?.keywords ?? []),
        ...(card.triggers?.commands ?? []),
      ];
      const entities = [
        ...(card.entities ?? []),
        card.key.toLowerCase(),
        ...extractCanonicalEntities(`${card.summary} ${triggerTokens.join(" ")}`, 10),
      ];
      pushChunk({
        chunkId,
        docKind: "memory",
        scope: card.scope,
        scopeId,
        name: `${card.category}/${card.key}`,
        refPath: card.relativePath,
        sectionTitle: card.key,
        summary: card.summary,
        content: card.content,
        entities,
      });
    }

    // 2. Skills -> managed skills split SKILL.md by ## headings + concise summary chunks for references/*.md;
    //    external skills get 1 lightweight metadata chunk so huge external skill dirs stay fast!
    const nextSkillEntriesByName = new Map<string, SkillIndexEntry>();
    for (const sk of entries.skills) {
      nextSkillEntriesByName.set(`${sk.scope}:${sk.scopeId}:${sk.entry.name}`, sk.entry);
      if (!nextSkillEntriesByName.has(sk.entry.name) || sk.scope === "global") {
        nextSkillEntriesByName.set(sk.entry.name, sk.entry);
      }
      const triggerTerms = [
        ...(sk.entry.triggers?.keywords ?? []),
        ...(sk.entry.triggers?.commands ?? []),
      ];

      if (sk.scope === "external") {
        const refSample = (sk.entry.references ?? []).slice(0, 16).join(" ");
        const chunkId = `skill:external::${sk.entry.name}#0`;
        const entities = [
          sk.entry.name.toLowerCase(),
          ...extractCanonicalEntities(`${sk.entry.description} ${triggerTerms.join(" ")}`, 8),
        ];
        pushChunk({
          chunkId,
          docKind: "skill",
          scope: "external",
          scopeId: "",
          name: sk.entry.name,
          refPath: sk.entry.path,
          sectionTitle: sk.entry.name,
          summary: sk.entry.description,
          content: refSample ? `${sk.entry.description}\n${refSample}` : sk.entry.description,
          entities,
        });
        continue;
      }

      const targetForLoad: BotKnowledgeTarget | undefined =
        sk.scope === "bot" && sk.scopeId ? { slug: sk.scopeId } : undefined;
      const body = sk.loaded?.body ?? "";
      const sections = splitSkillBodyByH2(body);
      const effectiveSections =
        sections.length > 0
          ? sections
          : [{ title: sk.entry.name, content: sk.entry.description }];

      for (let i = 0; i < effectiveSections.length; i += 1) {
        const sec = effectiveSections[i]!;
        const chunkId = `skill:${sk.scope}:${sk.scopeId}:${sk.entry.name}#${i}`;
        const entities = [
          sk.entry.name.toLowerCase(),
          ...extractCanonicalEntities(
            `${sk.entry.description} ${sec.title} ${triggerTerms.join(" ")}`,
            10,
          ),
        ];
        pushChunk({
          chunkId,
          docKind: "skill",
          scope: sk.scope,
          scopeId: sk.scopeId,
          name: sk.entry.name,
          refPath: sk.entry.path,
          sectionTitle: sec.title,
          summary: sk.entry.description,
          content: sec.content,
          entities,
        });
      }

      const refs = sk.loaded?.references ?? sk.entry.references ?? [];
      // For mega-skills (> 100 refs), index ref filenames directly without reading files on disk
      const shouldReadRefContent = refs.length <= 100;
      const cappedRefs = refs.slice(0, MAX_SKILL_REFS_INDEXED_PER_SKILL);
      for (let rIdx = 0; rIdx < cappedRefs.length; rIdx += 1) {
        const refPath = cappedRefs[rIdx]!;
        let title = extractFirstHeadingOrName("", refPath);
        let excerpt = refPath;
        if (shouldReadRefContent && rIdx < MAX_SKILL_REFS_READ_CONTENT) {
          try {
            const loadedRef = this.ctx.knowledge.loadSkillReference(
              sk.entry.name,
              refPath,
              targetForLoad,
            );
            if (loadedRef?.content) {
              title = extractFirstHeadingOrName(loadedRef.content, refPath);
              excerpt = loadedRef.content.replace(/\s+/g, " ").trim().slice(0, 400);
            }
          } catch {
            // Keep path-only metadata if reference is unreadable or secret-guarded
          }
        }
        const chunkId = `skill_ref:${sk.scope}:${sk.scopeId}:${sk.entry.name}:${refPath}`;
        const entities = [
          sk.entry.name.toLowerCase(),
          ...extractCanonicalEntities(`${title} ${refPath}`, 8),
        ];
        pushChunk({
          chunkId,
          docKind: "skill_ref",
          scope: sk.scope,
          scopeId: sk.scopeId,
          name: sk.entry.name,
          refPath,
          sectionTitle: title,
          summary: excerpt.slice(0, 160),
          content: excerpt,
          entities,
        });
      }
    }

    // 3. Invariants -> 1 chunk per invariant
    for (const inv of entries.invariants) {
      const chunkId = `inv:${inv.scope}:${inv.scopeId}:${inv.entry.id}`;
      const entities = [
        inv.entry.id.toLowerCase(),
        ...extractCanonicalEntities(inv.entry.rule, 10),
      ];
      pushChunk({
        chunkId,
        docKind: "invariant",
        scope: inv.scope,
        scopeId: inv.scopeId,
        name: inv.entry.id,
        refPath: inv.scope === "bot" ? `bots/${inv.scopeId}/INVARIANTS.md` : "global/INVARIANTS.md",
        sectionTitle: inv.entry.id,
        summary: inv.entry.rule.slice(0, 160),
        content: inv.entry.rule,
        entities,
      });
    }

    // Diff against existing SQLite chunk hashes
    const existingHashes = this.ctx.orchestrator.listKnowledgeChunkHashes();
    const toUpsert: KnowledgeChunkUpsertInput[] = [];
    let unchanged = 0;

    for (const ch of desiredChunks) {
      if (existingHashes.get(ch.chunkId) === ch.contentHash) {
        unchanged += 1;
      } else {
        toUpsert.push(ch);
      }
    }

    const toDelete: string[] = [];
    for (const existingId of existingHashes.keys()) {
      if (!includeExternalSkills && existingId.startsWith("skill:external:")) {
        continue;
      }
      if (!desiredIds.has(existingId)) {
        toDelete.push(existingId);
      }
    }

    if (toUpsert.length > 0) {
      this.ctx.orchestrator.upsertKnowledgeChunks(toUpsert);
    }
    if (toDelete.length > 0) {
      this.ctx.orchestrator.deleteKnowledgeChunksByIds(toDelete);
    }

    if (includeExternalSkills) {
      this.cachedSkillEntriesByName = nextSkillEntriesByName;
      this.externalSkillsSynced = true;
    } else {
      for (const [k, v] of nextSkillEntriesByName) {
        this.cachedSkillEntriesByName.set(k, v);
      }
    }
    this.synced = true;
    this.lastRepoMtimeSig = this.computeRepoMtimeSig();
    this.lastSkillTreeMtimeSig = this.computeSkillTreeMtimeSig();

    if (
      opts?.triggerEmbeddingRefresh !== false &&
      this.embeddingClient.isEnabled() &&
      (toUpsert.length > 0 || toDelete.length > 0)
    ) {
      this.scheduleEmbeddingRefresh();
    }

    return {
      totalChunks: desiredChunks.length,
      upserted: toUpsert.length,
      deleted: toDelete.length,
      unchanged,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Non-blocking background embedding refresh for chunks missing or mismatched in `knowledge_embeddings`.
   */
  public scheduleEmbeddingRefresh(): void {
    if (this.disposed || !this.embeddingClient.isEnabled() || this.embeddingRefreshInFlight) {
      return;
    }
    setImmediate(() => {
      void this.refreshEmbeddingsNow({ maxBatches: 4 }).catch(() => undefined);
    });
  }

  /**
   * Incrementally embeds chunks whose `content_hash` is missing or stale in `knowledge_embeddings`.
   * Unchanged chunks are never re-embedded. Non-fatal on network/HTTP/timeout failures.
   */
  public async refreshEmbeddingsNow(opts?: {
    maxBatches?: number;
  }): Promise<KnowledgeEmbeddingRefreshStats> {
    if (!this.embeddingClient.isEnabled()) {
      return {
        enabled: false,
        modelId: this.embeddingClient.modelId,
        embedded: 0,
        skipped: 0,
        failed: false,
      };
    }

    this.ensureSynced();

    if (this.embeddingRefreshInFlight) {
      return {
        enabled: true,
        modelId: this.embeddingClient.modelId,
        embedded: 0,
        skipped: 0,
        failed: false,
      };
    }

    this.embeddingRefreshInFlight = true;
    const modelId = this.embeddingClient.modelId;
    const maxBatches = Math.max(1, Math.min(50, Math.trunc(opts?.maxBatches ?? 8)));
    let embedded = 0;
    let failed = false;

    try {
      for (let b = 0; b < maxBatches; b += 1) {
        if (this.disposed) break;
        const missing = this.ctx.orchestrator.listChunksMissingEmbeddings(
          modelId,
          EMBEDDING_BATCH_SIZE,
        );
        if (missing.length === 0) break;

        const texts = missing.map((ch) =>
          redactSecrets(
            [ch.name, ch.sectionTitle, ch.summary, ch.content.slice(0, 1600)]
              .filter(Boolean)
              .join("\n"),
          ),
        );
        const vectors = await this.embeddingClient.embedTexts(texts);
        if (!vectors || vectors.length !== missing.length) {
          failed = true;
          break;
        }

        const now = Date.now();
        for (let i = 0; i < missing.length; i += 1) {
          const ch = missing[i]!;
          const vec = vectors[i]!;
          this.ctx.orchestrator.upsertKnowledgeEmbedding({
            chunkId: ch.chunkId,
            modelId,
            dim: vec.length,
            vecBlob: float32ToBuffer(vec),
            contentHash: ch.contentHash,
            updatedAt: now,
          });
          embedded += 1;
        }

        if (missing.length < EMBEDDING_BATCH_SIZE) break;
      }
    } catch {
      failed = true;
    } finally {
      this.embeddingRefreshInFlight = false;
    }

    return {
      enabled: true,
      modelId,
      embedded,
      skipped: 0,
      failed,
    };
  }

  private getCachedQueryVector(query: string): Float32Array | null {
    const key = `${this.embeddingClient.modelId}:${query.trim().toLowerCase()}`;
    const entry = this.queryVectorCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > QUERY_VECTOR_CACHE_TTL_MS) {
      this.queryVectorCache.delete(key);
      return null;
    }
    return entry.vec;
  }

  private setCachedQueryVector(query: string, vec: Float32Array): void {
    const key = `${this.embeddingClient.modelId}:${query.trim().toLowerCase()}`;
    if (this.queryVectorCache.size >= QUERY_VECTOR_CACHE_MAX) {
      const oldestKey = this.queryVectorCache.keys().next().value;
      if (oldestKey !== undefined) this.queryVectorCache.delete(oldestKey);
    }
    this.queryVectorCache.set(key, { vec, cachedAt: Date.now() });
  }

  private resolveVisibilityContext(target?: BotKnowledgeTarget, scopeAll?: boolean): {
    scopeAll: boolean;
    botSlug: string | null;
    projectSlug: string | null;
    packSlugs: Set<string>;
    allowedSkills: Set<string> | null;
  } {
    if (scopeAll) {
      return {
        scopeAll: true,
        botSlug: null,
        projectSlug: null,
        packSlugs: new Set(),
        allowedSkills: null,
      };
    }

    const botSlug = target?.slug?.trim() ? toBotSlug(target.slug) : null;
    let projectSlug: string | null = null;
    if (target?.projectSlug?.trim()) {
      projectSlug = target.projectSlug.trim();
    } else if (target?.projectName?.trim()) {
      projectSlug = toProjectSlug(target.projectName);
    } else if (target?.projectId?.trim()) {
      try {
        projectSlug = this.ctx.services.memory.resolveProjectScope(target.projectId, {
          requireKnownProject: false,
        }).slug;
      } catch {
        projectSlug = null;
      }
    }

    const packSlugs = new Set(
      (target?.skillPacks ?? [])
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => toBotSlug(p)),
    );

    const enabled = (target?.enabledSkills ?? []).map((s) => s.trim()).filter(Boolean);
    const rawPacks = (target?.skillPacks ?? []).map((p) => p.trim()).filter(Boolean);
    let allowedSkills: Set<string> | null = null;
    if ((enabled.length > 0 || rawPacks.length > 0) && !enabled.includes("*")) {
      const union = new Set<string>(enabled);
      for (const pack of rawPacks) {
        for (const sk of this.ctx.knowledge.readSkillPack(pack)) {
          if (sk.trim()) union.add(sk.trim());
        }
      }
      allowedSkills = union;
    }

    return { scopeAll: false, botSlug, projectSlug, packSlugs, allowedSkills };
  }

  private isChunkVisible(
    chunk: KnowledgeChunkRecord,
    vis: ReturnType<KnowledgeIndexService["resolveVisibilityContext"]>,
  ): boolean {
    if (vis.scopeAll) return true;

    if (chunk.docKind === "skill" || chunk.docKind === "skill_ref") {
      // Bot-private skills are ALWAYS allowed for their owning Bot (mirroring KnowledgeRegistry)
      if (chunk.scope === "bot") {
        return Boolean(vis.botSlug && chunk.scopeId === vis.botSlug);
      }
      if (vis.allowedSkills && !vis.allowedSkills.has(chunk.name)) {
        return false;
      }
      return chunk.scope === "global" || chunk.scope === "external";
    }

    if (chunk.docKind === "invariant") {
      if (chunk.scope === "global") return true;
      if (chunk.scope === "bot") return Boolean(vis.botSlug && chunk.scopeId === vis.botSlug);
      return false;
    }

    // memory
    if (chunk.scope === "global") return true;
    if (chunk.scope === "bot") return Boolean(vis.botSlug && chunk.scopeId === vis.botSlug);
    if (chunk.scope === "project") {
      return Boolean(vis.projectSlug && chunk.scopeId === vis.projectSlug);
    }
    if (chunk.scope === "pack") return Boolean(chunk.scopeId && vis.packSlugs.has(chunk.scopeId));
    return false;
  }

  /**
   * Synchronous Hybrid RRF search (used on latency-sensitive sync paths like per-turn `<turn_recall>`):
   * Fuses Lexical BM25 + Alias Expansion + Entity 1-Hop Graph + cached Query Vector (never stalls!).
   */
  public hybridSearchSync(
    query: string,
    target?: BotKnowledgeTarget,
    opts: HybridSearchOptions = {},
  ): HybridKnowledgeSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const cachedVec = this.embeddingClient.isEnabled() ? this.getCachedQueryVector(trimmed) : null;
    if (!cachedVec && this.embeddingClient.isEnabled() && !this.disposed) {
      // Warm query vector cache asynchronously without blocking the caller
      void this.embeddingClient
        .embedQuery(trimmed, { timeoutMs: DEFAULT_VECTOR_QUERY_BUDGET_MS })
        .then((vec) => {
          if (vec && !this.disposed) this.setCachedQueryVector(trimmed, vec);
        })
        .catch(() => undefined);
    }

    return this.executeHybridFusion(trimmed, target, opts, cachedVec);
  }

  /**
   * Asynchronous Hybrid RRF search (used by `nous_knowledge_search`, REST `/api/v1/knowledge/search`,
   * and `MemoryConsolidatorService`):
   * Attempts a fast budgeted query embedding (when enabled and embeddings exist) with seamless
   * non-fatal fallback to Lexical BM25 + Alias Expansion + Entity 1-Hop Graph.
   */
  public async hybridSearch(
    query: string,
    target?: BotKnowledgeTarget,
    opts: HybridSearchOptions = {},
  ): Promise<HybridKnowledgeSearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    this.ensureSynced();

    let queryVec: Float32Array | null = null;
    if (this.embeddingClient.isEnabled()) {
      const existingEmbeddings = this.ctx.orchestrator.listKnowledgeEmbeddings(
        this.embeddingClient.modelId,
      );
      if (existingEmbeddings.length > 0) {
        queryVec = this.getCachedQueryVector(trimmed);
        if (!queryVec) {
          const budgetMs = opts.queryTimeoutMs ?? Math.min(
            this.searchConfig.embedding.timeoutMs,
            DEFAULT_VECTOR_QUERY_BUDGET_MS,
          );
          try {
            queryVec = await this.embeddingClient.embedQuery(trimmed, { timeoutMs: budgetMs });
            if (queryVec) {
              this.setCachedQueryVector(trimmed, queryVec);
            }
          } catch {
            queryVec = null;
          }
        }
      }
    }

    return this.executeHybridFusion(trimmed, target, opts, queryVec);
  }

  private executeHybridFusion(
    trimmedQuery: string,
    target: BotKnowledgeTarget | undefined,
    opts: HybridSearchOptions,
    queryVec: Float32Array | null,
  ): HybridKnowledgeSearchHit[] {
    this.ensureSynced();

    const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 20)));
    const vis = this.resolveVisibilityContext(target, opts.scopeAll);

    const allChunks = this.ctx.orchestrator.listKnowledgeChunks(
      opts.docKinds && opts.docKinds.length > 0 ? { docKinds: opts.docKinds } : undefined,
    );
    const visibleChunks = allChunks.filter((ch) => this.isChunkVisible(ch, vis));
    if (visibleChunks.length === 0) return [];

    const chunkById = new Map(visibleChunks.map((ch) => [ch.chunkId, ch]));

    // Build lookup maps for memory cards (confidence, triggers, updatedAt) and skill reference counts
    const memoryCardByChunkId = new Map<string, MemoryCardDetail>();
    if (!opts.docKinds || opts.docKinds.includes("memory")) {
      const allCards = this.ctx.knowledge.memory.listCards({ scope: "all", includeExpired: false });
      for (const card of allCards) {
        const cid = `mem:${card.scope}:${card.scopeId ?? ""}:${card.category}:${card.key}`;
        memoryCardByChunkId.set(cid, card);
      }
    }

    const skillEntryByName = this.cachedSkillEntriesByName;

    const statsByCardKey = new Map(
      this.ctx.orchestrator.listMemoryCardStats().map((s) => [s.cardKey, s]),
    );
    const utilityByKindKey = new Map<string, { utilityScore: number; totalInjections: number; userCorrected: number }>();
    try {
      for (const u of this.ctx.orchestrator.getKnowledgeItemUtilities()) {
        utilityByKindKey.set(`${u.itemKind}:${u.itemKey}`, {
          utilityScore: u.utilityScore,
          totalInjections: u.totalInjections,
          userCorrected: u.userCorrected,
        });
      }
    } catch {
      // Utility attribution lookup is best-effort
    }

    // Expand query using configured + built-in technical alias groups
    const expanded = expandQueryWithAliases(trimmedQuery, this.searchConfig.aliasGroups);
    const queryLower = trimmedQuery.toLowerCase();
    const specificQueryTokens = new Set(
      tokenizeBilingualText(trimmedQuery).tokens.filter(
        (t) => t.length >= 2 && !GENERIC_SKILL_REF_TOKENS.has(t),
      ),
    );

    // ---- Signal 1: Lexical BM25 (SQLite FTS5 trigram + Calibrated Bilingual BM25) ----
    const ftsMatches = this.ctx.orchestrator.searchKnowledgeChunksFts(expanded.expandedTokens, {
      limit: 120,
    });
    const ftsRankByChunkId = new Map<string, number>();
    let ftsRank = 0;
    for (const m of ftsMatches) {
      if (!chunkById.has(m.chunkId)) continue;
      ftsRank += 1;
      ftsRankByChunkId.set(m.chunkId, ftsRank);
    }

    // Calibrated BM25 over visible chunks (using expanded query so synonyms & aliases match directly)
    const bm25Docs: KnowledgeSearchDocument[] = visibleChunks.map((ch) => {
      const memCard = ch.docKind === "memory" ? memoryCardByChunkId.get(ch.chunkId) : undefined;
      const skEntry =
        ch.docKind === "skill" || ch.docKind === "skill_ref"
          ? skillEntryByName.get(ch.name)
          : undefined;
      return {
        kind: ch.docKind === "memory" ? "memory" : ch.docKind === "invariant" ? "invariant" : "skill",
        name: ch.chunkId,
        source: ch.scope as KnowledgeSearchDocument["source"],
        path: ch.refPath || undefined,
        description: `${ch.name} ${ch.sectionTitle} ${ch.summary} ${ch.entities.join(" ")}`,
        body: ch.content,
        references:
          ch.docKind === "skill" ? (skEntry?.references ?? []) : [],
        ...(memCard?.triggers ? { triggers: memCard.triggers } : {}),
        ...(skEntry?.triggers ? { triggers: skEntry.triggers } : {}),
      };
    });

    const bm25Hits = searchKnowledgeIndex(expanded.expandedQueryText, bm25Docs, {
      limit: Math.min(visibleChunks.length, 120),
    });
    const bm25HitByChunkId = new Map(bm25Hits.map((h) => [h.name, h]));

    // Combine BM25 score + FTS5 trigram rank into a unified lexical rank per chunk
    const lexicalCandidates: Array<{ chunkId: string; lexScore: number }> = [];
    for (const ch of visibleChunks) {
      const memCard = ch.docKind === "memory" ? memoryCardByChunkId.get(ch.chunkId) : undefined;
      const skEntry =
        ch.docKind === "skill" || ch.docKind === "skill_ref"
          ? skillEntryByName.get(ch.name)
          : undefined;
      const negKeywords = memCard?.triggers?.negativeKeywords ?? skEntry?.triggers?.negativeKeywords ?? [];
      if (
        negKeywords.some((nk) => {
          const clean = nk.trim().toLowerCase();
          return clean.length > 0 && queryLower.includes(clean);
        })
      ) {
        continue;
      }

      const bm25Score = bm25HitByChunkId.get(ch.chunkId)?.score ?? 0;
      const ftsR = ftsRankByChunkId.get(ch.chunkId);
      const ftsBonus = ftsR !== undefined ? 4.0 / (1 + Math.log2(ftsR)) : 0;
      const combined = bm25Score + ftsBonus;
      if (combined > 0) {
        lexicalCandidates.push({ chunkId: ch.chunkId, lexScore: combined });
      }
    }
    lexicalCandidates.sort((a, b) => b.lexScore - a.lexScore || a.chunkId.localeCompare(b.chunkId));
    const lexicalRankByChunkId = new Map<string, number>();
    lexicalCandidates.forEach((c, idx) => lexicalRankByChunkId.set(c.chunkId, idx + 1));

    // ---- Signal 2: Dense Vector Cosine ----
    const vectorRankByChunkId = new Map<string, { rank: number; score: number }>();
    if (queryVec && this.embeddingClient.isEnabled()) {
      const embeddings = this.ctx.orchestrator.listKnowledgeEmbeddings(
        this.embeddingClient.modelId,
      );
      const vecScored: Array<{ chunkId: string; sim: number }> = [];
      for (const emb of embeddings) {
        if (!chunkById.has(emb.chunkId)) continue;
        const vec = bufferToFloat32(emb.vecBlob);
        const sim = cosineSimilarity(queryVec, vec);
        if (sim >= 0.2) {
          vecScored.push({ chunkId: emb.chunkId, sim });
        }
      }
      vecScored.sort((a, b) => b.sim - a.sim || a.chunkId.localeCompare(b.chunkId));
      vecScored.slice(0, 60).forEach((item, idx) => {
        vectorRankByChunkId.set(item.chunkId, { rank: idx + 1, score: item.sim });
      });
    }

    // ---- Signal 3: Entity 1-Hop Graph Expansion ----
    const directQueryEntities = new Set<string>([
      ...extractCanonicalEntities(trimmedQuery, 16),
      ...expanded.aliasTerms.map((t) => t.toLowerCase()),
    ]);
    // Collect 1-hop neighbor entities from the Top-3 lexical hits
    const hop1Entities = new Set<string>();
    for (const top of lexicalCandidates.slice(0, 3)) {
      const ch = chunkById.get(top.chunkId);
      if (!ch) continue;
      for (const ent of ch.entities) {
        if (!directQueryEntities.has(ent)) {
          hop1Entities.add(ent);
        }
      }
    }

    const entityScored: Array<{ chunkId: string; entScore: number; matchedEntities: string[] }> = [];
    for (const ch of visibleChunks) {
      if (ch.entities.length === 0) continue;
      let entScore = 0;
      const matchedEntities: string[] = [];
      for (const ent of ch.entities) {
        if (directQueryEntities.has(ent)) {
          entScore += 2.0;
          matchedEntities.push(ent);
        } else if (hop1Entities.has(ent)) {
          entScore += 1.0;
          matchedEntities.push(ent);
        }
      }
      if (entScore > 0) {
        entityScored.push({ chunkId: ch.chunkId, entScore, matchedEntities });
      }
    }
    entityScored.sort((a, b) => b.entScore - a.entScore || a.chunkId.localeCompare(b.chunkId));
    const entityRankByChunkId = new Map<string, { rank: number; matchedEntities: string[] }>();
    entityScored.slice(0, 60).forEach((item, idx) => {
      entityRankByChunkId.set(item.chunkId, {
        rank: idx + 1,
        matchedEntities: item.matchedEntities,
      });
    });

    // ---- RRF Fusion + Logical Document Collapse ----
    interface AggregatedHit {
      docKey: string;
      kind: "skill" | "invariant" | "memory";
      name: string;
      source?: HybridKnowledgeSearchHit["source"];
      scopeId: string | null;
      path?: string;
      description?: string;
      snippet: string;
      chunkId: string;
      score: number;
      confidence?: number;
      entities: string[];
      matchedTerms: Set<string>;
      matchedReferences: string[];
      referenceCount?: number;
      signals: NonNullable<HybridKnowledgeSearchHit["signals"]>;
    }

    const aggregated = new Map<string, AggregatedHit>();
    const candidateChunkIds = new Set<string>([
      ...lexicalRankByChunkId.keys(),
      ...vectorRankByChunkId.keys(),
      ...entityRankByChunkId.keys(),
    ]);

    for (const chunkId of candidateChunkIds) {
      const ch = chunkById.get(chunkId);
      if (!ch) continue;

      const lexRank = lexicalRankByChunkId.get(chunkId);
      const vecInfo = vectorRankByChunkId.get(chunkId);
      const entInfo = entityRankByChunkId.get(chunkId);

      // Pure 1-hop entity hits require either a direct entity match OR strong 1-hop connection
      const memCard = ch.docKind === "memory" ? memoryCardByChunkId.get(chunkId) : undefined;
      const skEntry =
        ch.docKind === "skill" || ch.docKind === "skill_ref"
          ? skillEntryByName.get(ch.name)
          : undefined;

      const confidence =
        ch.docKind === "memory"
          ? (memCard?.confidence ?? MEMORY_CARD_DEFAULT_CONFIDENCE)
          : ch.docKind === "invariant"
            ? 1.0
            : 0.9;

      let utilityBoost = 0;
      if (memCard) {
        const statKey = buildMemoryCardStatKey(
          memCard.scope,
          memCard.scopeId,
          memCard.category,
          memCard.key,
        );
        const stat = statsByCardKey.get(statKey);
        if (stat && stat.hitCount > 0) {
          utilityBoost += Math.min(0.15, Math.log1p(stat.hitCount) * 0.05);
        }
        if (memCard.pinned) {
          utilityBoost += 0.06;
        }
      }

      let rrfScore = computeHybridRrfScore({
        id: chunkId,
        lexicalRank: lexRank,
        vectorRank: vecInfo?.rank,
        entityRank: entInfo?.rank,
        scopeAffinity: scopeAffinityFor(ch.scope),
        confidence,
        utilityBoost,
      });

      // Preserve Phase 1 mega-skill reference-count dilution so concise exact memory cards win
      const refCount = skEntry?.referenceCount ?? skEntry?.references?.length ?? 0;
      if ((ch.docKind === "skill" || ch.docKind === "skill_ref") && refCount > 10) {
        const dilution = 1 / (1 + 0.35 * Math.log2(refCount / 8));
        rrfScore = Math.round(rrfScore * dilution * 1000) / 1000;
      }

      // Mega-skill `skill_ref` noise guard: suppress generic single-token ref matches
      if (ch.docKind === "skill_ref" && refCount > MEGA_SKILL_REFERENCE_THRESHOLD) {
        const refToks = new Set(
          tokenizeBilingualText(`${ch.refPath.replace(/\.md$/i, "")} ${ch.sectionTitle}`).tokens.filter(
            (t) => t.length >= 2 && !GENERIC_SKILL_REF_TOKENS.has(t),
          ),
        );
        let specificOverlap = 0;
        for (const qt of specificQueryTokens) {
          if (refToks.has(qt)) specificOverlap += 1;
        }
        if (specificOverlap < 2) {
          continue;
        }
      }

      // Closed-loop Utility Attribution ranking multiplier (bounded 0.80..1.35)
      const attrLookupKey =
        ch.docKind === "memory" && memCard
          ? `memory:${buildMemoryCardStatKey(memCard.scope, memCard.scopeId, memCard.category, memCard.key)}`
          : ch.docKind === "skill" || ch.docKind === "skill_ref"
            ? `skill:${ch.name}`
            : null;
      if (attrLookupKey) {
        const util = utilityByKindKey.get(attrLookupKey);
        if (util && util.totalInjections > 0) {
          // Neutral at ~0.35 utilityScore; penalizes high user_corrected down to 0.80, boosts high helped/prevented up to 1.35
          const clampedUtil = Math.max(0, Math.min(2.0, util.utilityScore));
          const multiplier = Math.max(0.8, Math.min(1.35, 0.8 + 0.275 * clampedUtil));
          rrfScore = Math.round(rrfScore * multiplier * 1000) / 1000;
        }
      }

      // Bonus for exact memory card key/name match against query
      if (ch.docKind === "memory") {
        const normalizedName = ch.name.toLowerCase();
        const normalizedSection = ch.sectionTitle.toLowerCase();
        if (
          queryLower.length >= 2 &&
          (normalizedName.includes(queryLower) ||
            normalizedSection.includes(queryLower) ||
            ch.summary.toLowerCase().includes(queryLower))
        ) {
          rrfScore = Math.round((rrfScore + 4.5) * 1000) / 1000;
        }
      }

      const kind: "skill" | "invariant" | "memory" =
        ch.docKind === "memory" ? "memory" : ch.docKind === "invariant" ? "invariant" : "skill";
      const docKey =
        kind === "skill"
          ? `skill:${ch.name}`
          : kind === "invariant"
            ? `inv:${ch.scope}:${ch.scopeId}:${ch.name}`
            : `mem:${ch.scope}:${ch.scopeId}:${ch.name}`;

      const bm25Hit = bm25HitByChunkId.get(chunkId);
      const matchedTerms = new Set<string>(bm25Hit?.matchedTerms ?? []);
      if (entInfo) {
        for (const e of entInfo.matchedEntities) matchedTerms.add(e);
      }

      const rawSnippet = ch.summary || ch.content.replace(/\s+/g, " ").trim();
      const snippet = rawSnippet.length > 200 ? `${rawSnippet.slice(0, 197)}...` : rawSnippet;

      const existing = aggregated.get(docKey);
      if (!existing) {
        const matchedRefs: string[] = [];
        if (ch.docKind === "skill_ref" && ch.refPath) {
          matchedRefs.push(ch.refPath);
        } else if (bm25Hit?.matchedReferences?.length) {
          matchedRefs.push(...bm25Hit.matchedReferences.slice(0, 3));
        }

        aggregated.set(docKey, {
          docKey,
          kind,
          name: ch.name,
          source: ch.scope as HybridKnowledgeSearchHit["source"],
          scopeId: ch.scopeId || null,
          path: ch.docKind === "skill_ref" ? skEntry?.path : (ch.refPath || undefined),
          description: ch.docKind === "skill" || ch.docKind === "skill_ref"
            ? (skEntry?.description ?? ch.summary)
            : ch.summary,
          snippet,
          chunkId,
          score: rrfScore,
          ...(kind === "memory" ? { confidence } : {}),
          entities: ch.entities,
          matchedTerms,
          matchedReferences: matchedRefs,
          ...(kind === "skill" && refCount > 0 ? { referenceCount: refCount } : {}),
          signals: {
            ...(lexRank !== undefined ? { lexicalRank: lexRank } : {}),
            ...(vecInfo !== undefined
              ? { vectorRank: vecInfo.rank, vectorScore: Math.round(vecInfo.score * 1000) / 1000 }
              : {}),
            ...(entInfo !== undefined ? { entityRank: entInfo.rank } : {}),
            ...(expanded.aliasTerms.length > 0 ? { aliasExpanded: true } : {}),
          },
        });
      } else {
        // Merge best score & matched references across sections/refs of the same skill
        if (rrfScore > existing.score) {
          existing.score = rrfScore;
          existing.chunkId = chunkId;
          if (ch.docKind !== "skill_ref") {
            existing.snippet = snippet;
          }
          existing.signals = {
            ...(lexRank !== undefined ? { lexicalRank: lexRank } : existing.signals.lexicalRank !== undefined ? { lexicalRank: existing.signals.lexicalRank } : {}),
            ...(vecInfo !== undefined
              ? { vectorRank: vecInfo.rank, vectorScore: Math.round(vecInfo.score * 1000) / 1000 }
              : existing.signals.vectorRank !== undefined
                ? { vectorRank: existing.signals.vectorRank, vectorScore: existing.signals.vectorScore }
                : {}),
            ...(entInfo !== undefined ? { entityRank: entInfo.rank } : existing.signals.entityRank !== undefined ? { entityRank: existing.signals.entityRank } : {}),
            ...(expanded.aliasTerms.length > 0 ? { aliasExpanded: true } : {}),
          };
        }
        for (const t of matchedTerms) existing.matchedTerms.add(t);
        if (ch.docKind === "skill_ref" && ch.refPath && !existing.matchedReferences.includes(ch.refPath)) {
          if (existing.matchedReferences.length < 3) {
            existing.matchedReferences.push(ch.refPath);
          }
        }
        if (bm25Hit?.matchedReferences) {
          for (const mr of bm25Hit.matchedReferences) {
            if (!existing.matchedReferences.includes(mr) && existing.matchedReferences.length < 3) {
              existing.matchedReferences.push(mr);
            }
          }
        }
      }
    }

    return [...aggregated.values()]
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .slice(0, limit)
      .map((item) => ({
        kind: item.kind,
        name: item.name,
        score: item.score,
        ...(item.source ? { source: item.source } : {}),
        ...(item.path ? { path: item.path } : {}),
        ...(item.description ? { description: item.description } : {}),
        matchedTerms: [...item.matchedTerms].slice(0, 12),
        snippet: item.snippet,
        ...(item.referenceCount !== undefined && item.referenceCount > 0
          ? {
              referenceCount: item.referenceCount,
              ...(item.matchedReferences.length > 0
                ? { matchedReferences: item.matchedReferences.slice(0, 3) }
                : {}),
            }
          : {}),
        chunkId: item.chunkId,
        scopeId: item.scopeId,
        ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
        ...(item.entities.length > 0 ? { entities: item.entities } : {}),
        signals: item.signals,
      }));
  }
}
