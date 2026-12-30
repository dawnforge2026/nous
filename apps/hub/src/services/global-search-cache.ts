import type { BotRecord } from "@nous/core-engine";
import {
  extractMarkdownHeadings,
  type BotKnowledgeTarget,
  type KnowledgeSearchDocument,
} from "@nous/knowledge";
import type { MemoryCardDetail } from "@nous/protocol";
import type { HubContext } from "../context.js";

/**
 * Default bounded TTL (20 seconds) for cached global-search knowledge & memory corpus snapshots.
 * Mutations through Hub APIs/services invalidate immediately; TTL acts as a safety ceiling for
 * external edits to the knowledge repository.
 */
export const DEFAULT_GLOBAL_SEARCH_CACHE_TTL_MS = 20_000;
const MAX_CACHED_KNOWLEDGE_KEYS = 32;

export interface CachedMemoryCorpusSnapshot {
  cards: MemoryCardDetail[];
  cardByPath: Map<string, MemoryCardDetail>;
  docs: KnowledgeSearchDocument[];
  loadedAt: number;
}

export interface CachedKnowledgeDocEntry {
  doc: KnowledgeSearchDocument;
  knowledgeKind: "skill" | "invariant" | "soul";
  botId?: string;
}

export interface CachedKnowledgeCorpusSnapshot {
  entries: CachedKnowledgeDocEntry[];
  docs: KnowledgeSearchDocument[];
  botFingerprint: string;
  loadedAt: number;
}

export interface GlobalSearchCacheStats {
  memoryDiskLoads: number;
  memoryCacheHits: number;
  knowledgeDiskLoads: number;
  knowledgeCacheHits: number;
  invalidations: number;
}

export interface GlobalSearchCorpusCacheOptions {
  ttlMs?: number;
  now?: () => number;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Non-blocking TTL + write-invalidated in-memory corpus cache for `GET /api/v1/search/global`.
 *
 * Eliminates per-request synchronous `readdirSync`/`readFileSync` loops across all bots and memory
 * cards on warm requests (<20ms) while yielding to the Node.js event loop during cold/invalidated
 * refreshes so concurrent streaming sessions are never stalled.
 */
export class GlobalSearchCorpusCache {
  private readonly ttlMs: number;
  private readonly now: () => number;

  private memorySnapshot: CachedMemoryCorpusSnapshot | null = null;
  private memoryInFlight: Promise<CachedMemoryCorpusSnapshot> | null = null;
  private memoryEpoch = 0;

  private readonly knowledgeSnapshots = new Map<string, CachedKnowledgeCorpusSnapshot>();
  private readonly knowledgeInFlight = new Map<string, Promise<CachedKnowledgeCorpusSnapshot>>();
  private knowledgeEpoch = 0;

  private memoryDiskLoads = 0;
  private memoryCacheHits = 0;
  private knowledgeDiskLoads = 0;
  private knowledgeCacheHits = 0;
  private invalidations = 0;

  constructor(
    private readonly ctx: HubContext,
    opts: GlobalSearchCorpusCacheOptions = {},
  ) {
    this.ttlMs = Math.max(0, Math.trunc(opts.ttlMs ?? DEFAULT_GLOBAL_SEARCH_CACHE_TTL_MS));
    this.now = opts.now ?? Date.now;
  }

  public getStats(): GlobalSearchCacheStats {
    return {
      memoryDiskLoads: this.memoryDiskLoads,
      memoryCacheHits: this.memoryCacheHits,
      knowledgeDiskLoads: this.knowledgeDiskLoads,
      knowledgeCacheHits: this.knowledgeCacheHits,
      invalidations: this.invalidations,
    };
  }

  public invalidateMemory(): void {
    this.memoryEpoch += 1;
    this.memorySnapshot = null;
    this.memoryInFlight = null;
    this.invalidations += 1;
  }

  public invalidateKnowledge(): void {
    this.knowledgeEpoch += 1;
    this.knowledgeSnapshots.clear();
    this.knowledgeInFlight.clear();
    this.invalidations += 1;
  }

  public invalidateAll(): void {
    this.memoryEpoch += 1;
    this.knowledgeEpoch += 1;
    this.memorySnapshot = null;
    this.memoryInFlight = null;
    this.knowledgeSnapshots.clear();
    this.knowledgeInFlight.clear();
    this.invalidations += 1;
  }

  public async getMemorySnapshot(): Promise<CachedMemoryCorpusSnapshot> {
    const nowMs = this.now();
    if (
      this.ttlMs > 0 &&
      this.memorySnapshot &&
      nowMs - this.memorySnapshot.loadedAt < this.ttlMs
    ) {
      this.memoryCacheHits += 1;
      return this.memorySnapshot;
    }

    if (this.memoryInFlight) {
      return this.memoryInFlight;
    }

    const startEpoch = this.memoryEpoch;
    const loadPromise = (async (): Promise<CachedMemoryCorpusSnapshot> => {
      // Yield once so queued WS delta flushes / HTTP frames run before scanning disk
      await yieldToEventLoop();
      this.memoryDiskLoads += 1;
      const cards = this.ctx.knowledge.listMemoryCards({
        scope: "all",
        includeExpired: false,
      });
      const cardByPath = new Map<string, MemoryCardDetail>();
      const docs: KnowledgeSearchDocument[] = [];
      for (let i = 0; i < cards.length; i += 1) {
        const card = cards[i]!;
        cardByPath.set(card.relativePath, card);
        docs.push({
          kind: "memory",
          name: `${card.category}/${card.key}`,
          source: card.scope,
          path: card.relativePath,
          description: card.summary,
          headings: card.content ? extractMarkdownHeadings(card.content) : [],
          body: `${card.summary}\n${card.content}`,
        });
        if ((i + 1) % 64 === 0) {
          await yieldToEventLoop();
        }
      }
      const snapshot: CachedMemoryCorpusSnapshot = {
        cards,
        cardByPath,
        docs,
        loadedAt: this.now(),
      };
      if (this.ttlMs > 0 && this.memoryEpoch === startEpoch) {
        this.memorySnapshot = snapshot;
      }
      return snapshot;
    })().finally(() => {
      if (this.memoryInFlight === loadPromise) {
        this.memoryInFlight = null;
      }
    });

    this.memoryInFlight = loadPromise;
    return loadPromise;
  }

  private computeBotFingerprint(matchedBot: BotRecord | null, allBots: readonly BotRecord[]): string {
    if (matchedBot) {
      return [
        matchedBot.id,
        matchedBot.slug,
        matchedBot.name,
        matchedBot.defaultProjectId ?? "",
        matchedBot.enabledSkills.join(","),
        matchedBot.skillPacks.join(","),
      ].join("|");
    }
    return allBots
      .map((b) =>
        [
          b.id,
          b.slug,
          b.name,
          b.defaultProjectId ?? "",
          b.enabledSkills.join(","),
          b.skillPacks.join(","),
        ].join("|"),
      )
      .join(";");
  }

  private collectKnowledgeDocsForTarget(
    target: BotKnowledgeTarget | undefined,
    opts: {
      botId?: string;
      botName?: string;
      botSlug?: string;
      seenIds: Set<string>;
      entries: CachedKnowledgeDocEntry[];
    },
  ): void {
    const pushEntry = (
      id: string,
      knowledgeKind: "skill" | "invariant" | "soul",
      doc: KnowledgeSearchDocument,
      botId?: string,
    ) => {
      if (opts.seenIds.has(id)) return;
      opts.seenIds.add(id);
      opts.entries.push({
        doc,
        knowledgeKind,
        ...(botId ? { botId } : {}),
      });
    };

    // 1. Skills
    const skillIndex = this.ctx.knowledge.listSkillIndex(target);
    for (const entry of skillIndex) {
      const id = `knowledge:skill:${entry.path ?? entry.name}`;
      if (opts.seenIds.has(id)) continue;
      const loaded = this.ctx.knowledge.loadSkill(entry.name, target);
      const body = loaded?.body ?? "";
      const triggers = loaded?.triggers ?? entry.triggers;
      pushEntry(
        id,
        "skill",
        {
          kind: "skill",
          name: entry.name,
          source: entry.source,
          path: entry.path,
          description: entry.description,
          headings: body ? extractMarkdownHeadings(body) : [],
          references: loaded?.references ?? entry.references ?? [],
          body,
          ...(triggers ? { triggers } : {}),
        },
        opts.botId,
      );
    }

    // 2. Invariants
    const invariants = this.ctx.knowledge.readInvariants(target).entries;
    for (const inv of invariants) {
      const id = `knowledge:invariant:${inv.id}`;
      pushEntry(
        id,
        "invariant",
        {
          kind: "invariant",
          name: inv.id,
          source: target ? "bot" : "global",
          description: inv.rule,
          body: inv.rule,
        },
        opts.botId,
      );
    }

    // 3. SOUL.md
    const compiled = this.ctx.knowledge.compileTurnContext(target);
    if (compiled.soulMd?.trim()) {
      const soulPath = opts.botSlug ? `bots/${opts.botSlug}/SOUL.md` : "SOUL.md";
      const id = `knowledge:soul:${soulPath}`;
      pushEntry(
        id,
        "soul",
        {
          kind: "invariant",
          name: opts.botName ? `${opts.botName} · SOUL.md` : "SOUL.md",
          source: opts.botSlug ? "bot" : "global",
          path: soulPath,
          description: opts.botName ? `Bot Soul (${opts.botName})` : "Global Soul",
          headings: extractMarkdownHeadings(compiled.soulMd),
          body: compiled.soulMd,
        },
        opts.botId,
      );
    }
  }

  public async getKnowledgeSnapshot(
    matchedBot?: BotRecord | null,
  ): Promise<CachedKnowledgeCorpusSnapshot> {
    const bot = matchedBot ?? null;
    const cacheKey = bot ? `bot:${bot.id}` : "__all__";
    const allBots = bot ? [] : this.ctx.orchestrator.listBots();
    const botFingerprint = this.computeBotFingerprint(bot, allBots);
    const nowMs = this.now();

    const cached = this.knowledgeSnapshots.get(cacheKey);
    if (
      this.ttlMs > 0 &&
      cached &&
      cached.botFingerprint === botFingerprint &&
      nowMs - cached.loadedAt < this.ttlMs
    ) {
      this.knowledgeCacheHits += 1;
      return cached;
    }

    const inFlightKey = `${cacheKey}\0${botFingerprint}`;
    const existingInFlight = this.knowledgeInFlight.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const startEpoch = this.knowledgeEpoch;
    const loadPromise = (async (): Promise<CachedKnowledgeCorpusSnapshot> => {
      await yieldToEventLoop();
      this.knowledgeDiskLoads += 1;
      const seenIds = new Set<string>();
      const entries: CachedKnowledgeDocEntry[] = [];

      if (bot) {
        const botTarget = this.ctx.services.knowledge.botKnowledgeTarget(bot);
        this.collectKnowledgeDocsForTarget(botTarget, {
          botId: bot.id,
          botName: bot.name,
          botSlug: bot.slug,
          seenIds,
          entries,
        });
      } else {
        // Global corpus first
        this.collectKnowledgeDocsForTarget(undefined, {
          seenIds,
          entries,
        });
        // Then per-bot corpus, yielding between bots to prevent event-loop stalls
        for (const b of allBots) {
          await yieldToEventLoop();
          const bTarget = this.ctx.services.knowledge.botKnowledgeTarget(b);
          this.collectKnowledgeDocsForTarget(bTarget, {
            botId: b.id,
            botName: b.name,
            botSlug: b.slug,
            seenIds,
            entries,
          });
        }
      }

      const snapshot: CachedKnowledgeCorpusSnapshot = {
        entries,
        docs: entries.map((e) => e.doc),
        botFingerprint,
        loadedAt: this.now(),
      };

      if (this.ttlMs > 0 && this.knowledgeEpoch === startEpoch) {
        if (!this.knowledgeSnapshots.has(cacheKey) && this.knowledgeSnapshots.size >= MAX_CACHED_KNOWLEDGE_KEYS) {
          const oldest = this.knowledgeSnapshots.keys().next().value;
          if (oldest !== undefined) {
            this.knowledgeSnapshots.delete(oldest);
          }
        }
        this.knowledgeSnapshots.set(cacheKey, snapshot);
      }

      return snapshot;
    })().finally(() => {
      if (this.knowledgeInFlight.get(inFlightKey) === loadPromise) {
        this.knowledgeInFlight.delete(inFlightKey);
      }
    });

    this.knowledgeInFlight.set(inFlightKey, loadPromise);
    return loadPromise;
  }
}
