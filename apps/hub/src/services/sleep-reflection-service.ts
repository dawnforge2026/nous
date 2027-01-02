import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  buildMemoryCardStatKey,
  matchesCronExpression,
  validateCronExpression,
  type NodeRecord,
} from "@nous/core-engine";
import {
  bufferToFloat32,
  computeBilingualTokenSimilarity,
  computeKnowledgeHealthReport,
  cosineSimilarity,
  evaluateDraftQualityGate,
  isIntentionalCancellationError,
  isSafeAutoApplicableSkillPatch,
  mineReflectionClusters,
  normalizeReflectionInvariantMarkdown,
  redactSecrets,
  type ExistingInvariantSummary,
  type ExistingMemoryCardSummary,
  type KnowledgeRepoDiagnosticReport,
  type ReflectionCluster,
  type ReflectionMemoryUtilityEntry,
  type ReflectionToolErrorEntry,
  type ReflectionUserCorrectionEntry,
} from "@nous/knowledge";
import {
  DEFAULT_KNOWLEDGE_REFLECTION_CONFIG,
  KnowledgeReflectionConfigSchema,
  SkillDraftCriticScoresSchema,
  SkillDraftKindSchema,
  SkillDraftModeSchema,
  type KnowledgeHealthReport,
  type KnowledgeReflectionConfig,
  type KnowledgeReflectionRun,
  type SkillDraft,
  type SkillDraftCriticScores,
  type SkillDraftKind,
  type SkillDraftMode,
  type SkillDraftQualityReport,
} from "@nous/protocol";
import type { EnrichedSkillDraft, HubContext } from "../context.js";
import {
  isSyntheticOrAutomatedPrompt,
  matchesExplicitUserCorrectionCue,
} from "./memory-consolidator.js";

const MS_PER_DAY = 86_400_000;
const REFLECTION_SCHEDULER_TICK_MS = 30_000;
const BLOATED_SKILL_BYTES = 6144;
const VECTOR_DEDUP_EMBED_TIMEOUT_MS = 2500;
const MAX_PROMPT_INVARIANTS = 20;
const MAX_PROMPT_MEMORY_CARDS = 8;
const MAX_VECTOR_COMPARE_ITEMS = 24;

export interface ReflectionSynthesizedCandidate {
  kind: SkillDraftKind;
  title: string;
  contentMd: string;
  draftMode: SkillDraftMode;
  targetSkillName?: string | null;
  targetBotSlug?: string | null;
  criticScores?: SkillDraftCriticScores;
}

export type ReflectionCandidateSynthesizer = (params: {
  cluster: ReflectionCluster;
  existingSkillMd: string | null;
  prompt: string;
}) => Promise<ReflectionSynthesizedCandidate | null>;

export interface SleepReflectionServiceOptions {
  config?: Partial<KnowledgeReflectionConfig>;
  tickMs?: number;
  now?: () => Date;
  synthesizeCandidate?: ReflectionCandidateSynthesizer;
}

export interface SleepReflectionRunOptions {
  dryRun?: boolean;
  lookbackDays?: number;
  triggerReason?: string;
  now?: Date;
}

export interface SleepReflectionAutoAppliedPatch {
  clusterId: string;
  targetSkillName: string;
  relativePath: string;
  commitOid: string;
  undoHint: string;
  qualityReport: SkillDraftQualityReport;
}

export interface SleepReflectionRejectedCandidate {
  clusterId: string;
  title: string;
  draftMode: SkillDraftMode;
  rejectionReasons: string[];
  qualityReport: SkillDraftQualityReport;
}

export interface SleepReflectionRunResult {
  run: KnowledgeReflectionRun;
  dryRun: boolean;
  clusters: ReflectionCluster[];
  createdDrafts: EnrichedSkillDraft[];
  autoAppliedPatches: SleepReflectionAutoAppliedPatch[];
  rejectedCandidates: SleepReflectionRejectedCandidate[];
  previewCandidates?: Array<{
    clusterId: string;
    title: string;
    kind: SkillDraftKind;
    draftMode: SkillDraftMode;
    targetSkillName: string | null;
    wouldAutoApply: boolean;
    qualityReport: SkillDraftQualityReport;
  }>;
}

const RawLlmReflectionCandidateSchema = z.object({
  kind: SkillDraftKindSchema.default("skill"),
  title: z.string().trim().min(1).max(160),
  contentMd: z.string().min(1),
  draftMode: SkillDraftModeSchema.default("new"),
  targetSkillName: z.string().trim().min(1).nullable().optional(),
  criticScores: SkillDraftCriticScoresSchema.optional(),
});

function parseReflectionCandidateJson(rawText: string): ReflectionSynthesizedCandidate | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (fenced?.[1]) {
    candidate = fenced[1].trim();
  }
  const parsed: unknown = JSON.parse(candidate);
  if (parsed && typeof parsed === "object" && "skip" in parsed && (parsed as { skip?: unknown }).skip === true) {
    return null;
  }
  const validated = RawLlmReflectionCandidateSchema.parse(parsed);
  return {
    kind: validated.kind,
    title: validated.title,
    contentMd: validated.contentMd,
    draftMode: validated.draftMode,
    targetSkillName: validated.targetSkillName ?? null,
    ...(validated.criticScores ? { criticScores: validated.criticScores } : {}),
  };
}

function extractToolCallContextCue(payload: Record<string, unknown>): string | undefined {
  const input =
    payload.input && typeof payload.input === "object" && !Array.isArray(payload.input)
      ? (payload.input as Record<string, unknown>)
      : null;
  if (!input) return undefined;
  const candidateKeys = [
    "command",
    "cmd",
    "CommandLine",
    "path",
    "file_path",
    "filePath",
    "Path",
    "url",
    "target",
    "query",
  ];
  for (const k of candidateKeys) {
    const val = input[k];
    if (typeof val === "string" && val.trim()) {
      const clean = redactSecrets(val)
        .replace(/(?:\/Users\/|\/home\/)[^\s:'"`]+/gi, "<user_path>")
        .replace(/[A-Za-z]:\\Users\\[^\s:'"`]+/gi, "<user_path>")
        .replace(/\/tmp\/[^\s:'"`]+/gi, "<tmp_path>")
        .replace(/\s+/g, " ")
        .trim();
      if (clean) return clean.slice(0, 96);
    }
  }
  return undefined;
}

function selectRelevantPromptMemoryCards(
  cluster: ReflectionCluster,
  existingMemoryCards: readonly ExistingMemoryCardSummary[],
): ExistingMemoryCardSummary[] {
  if (existingMemoryCards.length === 0) return [];
  const clusterText = `${cluster.title} ${cluster.summary} ${cluster.samples.slice(0, 2).join(" ")}`;
  const scored = existingMemoryCards.map((card) => {
    const cardKey = `${card.scope}:${card.scope === "global" ? "" : (card.scopeId ?? "")}:${card.category}:${card.key}`;
    const isSource = Boolean(cluster.sourceMemoryCardKey && cluster.sourceMemoryCardKey === cardKey);
    const sim = computeBilingualTokenSimilarity(clusterText, `${card.key} ${card.summary}`);
    const score = (isSource ? 2.0 : 0) + sim + (card.category === "pitfall" ? 0.1 : 0);
    return { card, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored
    .filter((item) => item.score >= 0.15)
    .slice(0, MAX_PROMPT_MEMORY_CARDS)
    .map((item) => item.card);
}

function buildReflectionSynthesisPrompt(
  cluster: ReflectionCluster,
  existingSkillMd: string | null,
  context?: {
    existingInvariants?: readonly ExistingInvariantSummary[];
    matchingMemoryCards?: readonly ExistingMemoryCardSummary[];
  },
): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    "You are Nous Nightly Sleep Reflection & Skill Crystallizer (L0 read-only).",
    "Synthesize ONE clean, reusable, parameterized skill or invariant from cross-session evidence — OR return {\"skip\": true}.",
    "VALUE & LAYER DISCIPLINE (CRITICAL):",
    "- Return {\"skip\": true} whenever existing L2 invariants or existing L4 pitfall memory cards already cover the behavior on demand.",
    "- Return {\"skip\": true} whenever the cluster lacks concrete, generalizable, actionable value.",
    "- Prefer {\"skip\": true} (zero drafts) over low-value, redundant, or single-bot operational restatements.",
    "- NEVER copy a working L4 pitfall memory card into permanent L2 INVARIANTS.md (L4 JIT recall + reactive pitfall_hint already handles it with zero global prompt tax).",
    "STRICT HYGIENE RULES:",
    "- NEVER include secrets, tokens, API keys, passwords, cookies.",
    "- NEVER include host user paths (/Users/..., /home/..., C:\\Users\\...), /tmp/... paths, sess_* IDs, brain/<uuid> paths, or raw command slugs.",
    "- Parameterize paths/URLs/IDs with placeholders like <repoPath>, <targetUrl>, <serviceName>.",
    "- Keep SKILL.md body <= 4096 bytes with crisp YAML frontmatter (name, description, triggers.keywords/commands/errorPatterns) and concrete steps + verification.",
    "- When kind='invariant', contentMd MUST follow the exact canonical single-line format: '- [inv-short-kebab-slug] (verified_at: YYYY-MM-DD) <single-line concise rule>' (example: '- [inv-prefer-http-api] (verified_at: 2026-12-30) Always use the documented HTTP API instead of ad-hoc CLI scraping.').",
    "- If updating an existing skill, set draftMode='patch' and targetSkillName, preserving all existing rules cleanly.",
    "Return ONLY valid JSON matching: { kind: 'skill'|'invariant', draftMode: 'new'|'patch', targetSkillName?: string|null, title: string, contentMd: string, criticScores: { generalizability: 1..5, actionability: 1..5, nonRedundancy: 1..5 } } or { skip: true }.",
  ].join("\n");

  const lines: string[] = [
    `Cluster kind: ${cluster.kind}`,
    `Cluster title: ${cluster.title}`,
    `Summary: ${cluster.summary}`,
    `Distinct sessions (${cluster.sessionIds.length}): ${cluster.sessionIds.length} sessions`,
    `Suggested draft kind: ${cluster.suggestedDraftKind}`,
    `Suggested draft mode: ${cluster.suggestedDraftMode}`,
  ];
  if (cluster.targetSkillName) {
    lines.push(`Target existing skill: ${cluster.targetSkillName}`);
  }
  lines.push("Samples (redacted):");
  for (const sample of cluster.samples.slice(0, 5)) {
    lines.push(`- ${redactSecrets(sample).slice(0, 400)}`);
  }
  if (existingSkillMd) {
    lines.push("\nExisting SKILL.md to patch:");
    lines.push(redactSecrets(existingSkillMd).slice(0, 3500));
  }
  const existingInvariants = context?.existingInvariants ?? [];
  if (existingInvariants.length > 0) {
    lines.push("\nExisting L2 INVARIANTS.md rules (do NOT duplicate; return {\"skip\": true} if already covered):");
    for (const inv of existingInvariants.slice(0, MAX_PROMPT_INVARIANTS)) {
      lines.push(`- [${inv.id}] ${redactSecrets(inv.rule).slice(0, 180)}`);
    }
  }
  const matchingMemoryCards = context?.matchingMemoryCards ?? [];
  if (matchingMemoryCards.length > 0) {
    lines.push("\nRelated existing L4 memory cards (if L4 already covers this on demand, return {\"skip\": true}):");
    for (const card of matchingMemoryCards.slice(0, MAX_PROMPT_MEMORY_CARDS)) {
      lines.push(`- [${card.scope}:${card.category}/${card.key}] ${redactSecrets(card.summary).slice(0, 180)}`);
    }
  }

  return { systemPrompt, userPrompt: lines.join("\n") };
}

/**
 * Nightly Sleep Reflection & LLM Skill Crystallizer Service (Knowledge & Memory OS v2 — Phase 3):
 * - Deterministically mines cross-session patterns via `mineReflectionClusters`
 * - Synthesizes parameterized skills/patches/invariants via read-only L0 ephemeral ACP turn
 * - Filters 100% of candidates through the 6-Gate Automated Quality & Shadow Replay Gate
 * - Supports opt-in L1 safe additive skill-patch auto-apply (`autoApplySafeSkillPatches`) with atomic Git commit
 * - Computes honest 0-100 Knowledge Health Score & KPIs
 */
export class SleepReflectionService {
  private readonly config: KnowledgeReflectionConfig;
  private readonly tickMs: number;
  private readonly nowFn: () => Date;
  private readonly synthesizeCandidateOverride?: ReflectionCandidateSynthesizer;
  private timer: NodeJS.Timeout | null = null;
  private lastMinuteBucket = -1;
  private runInFlight = false;

  constructor(
    private readonly ctx: HubContext,
    opts: SleepReflectionServiceOptions = {},
  ) {
    this.config = KnowledgeReflectionConfigSchema.parse({
      ...DEFAULT_KNOWLEDGE_REFLECTION_CONFIG,
      ...(opts.config ?? {}),
    });
    this.tickMs = opts.tickMs ?? REFLECTION_SCHEDULER_TICK_MS;
    this.nowFn = opts.now ?? (() => new Date());
    this.synthesizeCandidateOverride = opts.synthesizeCandidate;
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public getConfig(): KnowledgeReflectionConfig {
    return { ...this.config };
  }

  public startScheduler(): void {
    if (this.timer || this.tickMs <= 0 || !this.config.enabled) return;

    let cronValid = false;
    try {
      validateCronExpression(this.config.cron);
      cronValid = true;
    } catch {
      cronValid = false;
    }
    if (!cronValid) return;

    this.timer = setInterval(() => {
      if (this.runInFlight) return;
      const now = this.nowFn();
      const bucket = Math.floor(now.getTime() / 60_000);
      if (bucket === this.lastMinuteBucket) return;
      try {
        if (!matchesCronExpression(this.config.cron, now)) return;
      } catch {
        return;
      }
      this.lastMinuteBucket = bucket;
      void this.runReflection({ triggerReason: "cron", now }).catch(() => undefined);
    }, this.tickMs);
    this.timer.unref?.();
  }

  public stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private resolveEphemeralExecutionTarget(): {
    node: NodeRecord;
    provider: string;
    model: string;
    cwd: string;
  } | null {
    const nodes = this.ctx.orchestrator.listNodes();
    const onlineNodes = nodes.filter(
      (n) => n.status === "online" && this.ctx.nodeBridge.isNodeConnected(n.id),
    );
    if (onlineNodes.length === 0) return null;

    const preferredNode = this.config.nodeId
      ? onlineNodes.find((n) => n.id === this.config.nodeId)
      : onlineNodes[0];
    const node = preferredNode ?? onlineNodes[0];
    if (!node) return null;

    const providers = node.capabilities.acpProviders ?? [];
    const provider =
      this.config.provider && providers.includes(this.config.provider)
        ? this.config.provider
        : this.config.provider ?? providers[0];
    if (!provider) return null;

    const model = this.config.model ?? "default";
    const cwd = node.allowedRoots[0] ?? this.ctx.defaultCwd ?? process.cwd();
    return { node, provider, model, cwd };
  }

  private async runEphemeralReflectionTurn(params: {
    target: { node: NodeRecord; provider: string; model: string; cwd: string };
    clusterId: string;
    systemPrompt: string;
    userPrompt: string;
  }): Promise<string> {
    const runId = `ephem_refl_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const ephemeralSessionId = `ephem_refl_${params.clusterId}_${runId.slice(-6)}`;
    const timeoutMs = this.config.timeoutMs;

    const completion = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ctx.ephemeralRunResolvers.delete(runId);
        if (this.ctx.nodeBridge.isNodeConnected(params.target.node.id)) {
          this.ctx.nodeBridge.sendNodeNotification(
            params.target.node.id,
            "session.cancel",
            {
              sessionId: ephemeralSessionId,
              runId,
              newGeneration: 2,
              reason: "sleep_reflection_timeout",
            },
            "control",
          );
        }
        reject(new Error(`Sleep reflection timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.ctx.ephemeralRunResolvers.set(runId, { resolve, reject, timer });
    });
    completion.catch(() => undefined);

    try {
      await this.ctx.nodeBridge.callNodeRpc(
        params.target.node.id,
        "session.run_turn",
        {
          runId,
          sessionId: ephemeralSessionId,
          generation: 1,
          provider: params.target.provider,
          model: params.target.model,
          effort: "low",
          cwd: params.target.cwd,
          systemPrompt: params.systemPrompt,
          userPrompt: params.userPrompt,
          artifacts: [],
          permissionLevel: "L0",
          acpPermissionPolicy: "strict_ask",
          useSandbox: this.ctx.defaultUseSandbox,
          allowedDomains: [],
          mcpServers: [],
        },
        { priority: "normal", timeoutMs: Math.min(10_000, timeoutMs) },
      );
      return await completion;
    } catch (err) {
      const pending = this.ctx.ephemeralRunResolvers.get(runId);
      if (pending) {
        clearTimeout(pending.timer);
        this.ctx.ephemeralRunResolvers.delete(runId);
      }
      throw err;
    }
  }

  private loadExistingManagedSkillMd(
    skillName: string,
    botSlug?: string | null,
  ): string | null {
    const target = botSlug ? { slug: botSlug } : undefined;
    const loaded = this.ctx.knowledge.loadSkill(skillName, target);
    if (!loaded || loaded.source === "external") return null;
    return loaded.raw;
  }

  /**
   * Best-effort cross-lingual vector cosine dedup checks when embeddings are enabled.
   * Strictly non-fatal on embed failure or timeout.
   */
  private async computeBestEffortVectorDedupSimilarities(params: {
    candidateText: string;
    rejectedDrafts: readonly Pick<SkillDraft, "id" | "title" | "contentMd">[];
    existingInvariants: readonly ExistingInvariantSummary[];
    existingMemoryCards: readonly ExistingMemoryCardSummary[];
    vectorCache: Map<string, Float32Array>;
  }): Promise<{
    maxRejectedDraftSimilarity?: number;
    maxExistingInvariantSimilarity?: number;
    maxExistingMemorySimilarity?: number;
  }> {
    const embeddingClient = this.ctx.services.knowledgeIndex?.getEmbeddingClient();
    if (!embeddingClient || !embeddingClient.isEnabled()) {
      return {};
    }

    try {
      const candidateVec = await embeddingClient.embedQuery(
        redactSecrets(params.candidateText).slice(0, 2000),
        { timeoutMs: VECTOR_DEDUP_EMBED_TIMEOUT_MS },
      );
      if (!candidateVec) return {};

      const storedEmbeddings = this.ctx.orchestrator.listKnowledgeEmbeddings(embeddingClient.modelId);
      const storedByChunkId = new Map<string, Float32Array>();
      for (const emb of storedEmbeddings) {
        if (emb.dim === candidateVec.length && emb.vecBlob.byteLength > 0) {
          storedByChunkId.set(emb.chunkId, bufferToFloat32(emb.vecBlob));
        }
      }

      const toEmbedKeys: string[] = [];
      const toEmbedTexts: string[] = [];
      const scheduleEmbed = (cacheKey: string, text: string) => {
        if (params.vectorCache.has(cacheKey)) return;
        if (toEmbedKeys.length >= MAX_VECTOR_COMPARE_ITEMS * 2) return;
        toEmbedKeys.push(cacheKey);
        toEmbedTexts.push(redactSecrets(text).slice(0, 1200));
      };

      const rejectedSlice = params.rejectedDrafts.slice(0, MAX_VECTOR_COMPARE_ITEMS);
      for (const d of rejectedSlice) {
        scheduleEmbed(`rej:${d.id}`, `${d.title}\n${d.contentMd.slice(0, 600)}`);
      }

      const invSlice = params.existingInvariants.slice(0, MAX_VECTOR_COMPARE_ITEMS);
      for (const inv of invSlice) {
        const chunkKey =
          inv.scope && inv.scope.startsWith("bot:")
            ? `inv:bot:${inv.scope.slice(4)}:${inv.id}`
            : `inv:global::${inv.id}`;
        const stored = storedByChunkId.get(chunkKey);
        if (stored) {
          params.vectorCache.set(`inv:${inv.scope ?? "global"}:${inv.id}`, stored);
        } else {
          scheduleEmbed(`inv:${inv.scope ?? "global"}:${inv.id}`, `${inv.id} ${inv.rule}`);
        }
      }

      const pitfallCards = params.existingMemoryCards
        .filter((c) => c.category === "pitfall")
        .slice(0, MAX_VECTOR_COMPARE_ITEMS);
      for (const mc of pitfallCards) {
        const scopeId = mc.scope === "global" ? "" : (mc.scopeId ?? "");
        const chunkKey = `mem:${mc.scope}:${scopeId}:${mc.category}:${mc.key}`;
        const stored = storedByChunkId.get(chunkKey);
        if (stored) {
          params.vectorCache.set(chunkKey, stored);
        } else {
          scheduleEmbed(chunkKey, `${mc.key} ${mc.summary}`);
        }
      }

      if (toEmbedTexts.length > 0) {
        const embedded = await embeddingClient.embedTexts(toEmbedTexts, {
          timeoutMs: VECTOR_DEDUP_EMBED_TIMEOUT_MS,
        });
        if (embedded && embedded.length === toEmbedKeys.length) {
          for (let i = 0; i < toEmbedKeys.length; i += 1) {
            params.vectorCache.set(toEmbedKeys[i]!, embedded[i]!);
          }
        }
      }

      let maxRejectedDraftSimilarity: number | undefined;
      for (const d of rejectedSlice) {
        const vec = params.vectorCache.get(`rej:${d.id}`);
        if (!vec) continue;
        const sim = cosineSimilarity(candidateVec, vec);
        if (maxRejectedDraftSimilarity === undefined || sim > maxRejectedDraftSimilarity) {
          maxRejectedDraftSimilarity = sim;
        }
      }

      let maxExistingInvariantSimilarity: number | undefined;
      for (const inv of invSlice) {
        const vec = params.vectorCache.get(`inv:${inv.scope ?? "global"}:${inv.id}`);
        if (!vec) continue;
        const sim = cosineSimilarity(candidateVec, vec);
        if (maxExistingInvariantSimilarity === undefined || sim > maxExistingInvariantSimilarity) {
          maxExistingInvariantSimilarity = sim;
        }
      }

      let maxExistingMemorySimilarity: number | undefined;
      for (const mc of pitfallCards) {
        const scopeId = mc.scope === "global" ? "" : (mc.scopeId ?? "");
        const vec = params.vectorCache.get(`mem:${mc.scope}:${scopeId}:${mc.category}:${mc.key}`);
        if (!vec) continue;
        const sim = cosineSimilarity(candidateVec, vec);
        if (maxExistingMemorySimilarity === undefined || sim > maxExistingMemorySimilarity) {
          maxExistingMemorySimilarity = sim;
        }
      }

      return {
        ...(maxRejectedDraftSimilarity !== undefined ? { maxRejectedDraftSimilarity } : {}),
        ...(maxExistingInvariantSimilarity !== undefined ? { maxExistingInvariantSimilarity } : {}),
        ...(maxExistingMemorySimilarity !== undefined ? { maxExistingMemorySimilarity } : {}),
      };
    } catch {
      return {};
    }
  }

  public async runReflection(
    opts: SleepReflectionRunOptions = {},
  ): Promise<SleepReflectionRunResult> {
    const startedAt = Date.now();
    const dryRun = Boolean(opts.dryRun);
    const nowDate = opts.now ?? this.nowFn();
    const windowEnd = nowDate.getTime();
    const lookbackDays = Math.max(
      1,
      Math.min(30, Math.trunc(opts.lookbackDays ?? this.config.lookbackDays)),
    );
    const windowStart = windowEnd - lookbackDays * MS_PER_DAY;
    const triggerReason = opts.triggerReason?.trim() || (dryRun ? "manual_dry_run" : "manual");

    if (this.runInFlight) {
      const run = this.ctx.orchestrator.recordKnowledgeReflectionRun({
        triggerReason,
        windowStart,
        windowEnd,
        status: "skipped",
        summary: { reason: "reflection_already_in_flight" },
        durationMs: Date.now() - startedAt,
        createdAt: windowEnd,
      });
      return {
        run,
        dryRun,
        clusters: [],
        createdDrafts: [],
        autoAppliedPatches: [],
        rejectedCandidates: [],
      };
    }

    this.runInFlight = true;
    try {
      // 1. Collect lookback data from SQLite & KnowledgeRegistry
      const skillSeeds = this.ctx.orchestrator.listSkillSeeds({
        status: "open",
        sinceMs: windowStart,
        limit: 200,
      });
      const recentEvents = this.ctx.orchestrator.listRecentSessionEventsByKinds({
        kinds: ["tool_call", "tool_start", "tool_result", "tool_end", "user_msg"],
        sinceMs: windowStart,
        untilMs: windowEnd,
        limit: 1600,
      });

      const toolErrorsBySession: ReflectionToolErrorEntry[] = [];
      const userCorrectionsBySession: ReflectionUserCorrectionEntry[] = [];
      const promptsBySession = new Map<string, string[]>();

      // Replay in chronological order so tool_call context and subsequent in-turn recovery are accurately linked
      const chronologicalEvents = [...recentEvents].reverse();
      const callMetaByTurnCall = new Map<string, { toolName?: string; contextCue?: string }>();
      const pendingTurnErrors = new Map<string, ReflectionToolErrorEntry[]>();

      for (const ev of chronologicalEvents) {
        const turnKey = `${ev.sessionId}:${ev.turnIndex}`;
        if (ev.kind === "tool_call" || ev.kind === "tool_start") {
          const callId = typeof ev.payload.callId === "string" ? ev.payload.callId.trim() : "";
          const toolName =
            typeof ev.payload.name === "string"
              ? ev.payload.name
              : typeof ev.payload.toolName === "string"
                ? ev.payload.toolName
                : undefined;
          const contextCue = extractToolCallContextCue(ev.payload);
          if (callId) {
            callMetaByTurnCall.set(`${turnKey}:${callId}`, { toolName, contextCue });
          }
          if (toolName) {
            callMetaByTurnCall.set(`${turnKey}:last:${toolName}`, { toolName, contextCue });
          }
        } else if (ev.kind === "tool_result" || ev.kind === "tool_end") {
          if (ev.payload.isError === true) {
            const rawOut = typeof ev.payload.output === "string" ? ev.payload.output : "";
            if (!rawOut.trim() || isIntentionalCancellationError(rawOut, ev.payload)) continue;
            const callId = typeof ev.payload.callId === "string" ? ev.payload.callId.trim() : "";
            const rawToolName =
              typeof ev.payload.name === "string"
                ? ev.payload.name
                : typeof ev.payload.toolName === "string"
                  ? ev.payload.toolName
                  : undefined;
            const callMeta =
              (callId ? callMetaByTurnCall.get(`${turnKey}:${callId}`) : undefined) ??
              (rawToolName ? callMetaByTurnCall.get(`${turnKey}:last:${rawToolName}`) : undefined);
            const entry: ReflectionToolErrorEntry = {
              sessionId: ev.sessionId,
              botId: ev.botId,
              toolName: rawToolName ?? callMeta?.toolName,
              errorText: redactSecrets(rawOut),
              ...(callMeta?.contextCue ? { contextCue: callMeta.contextCue } : {}),
              recoveredInTurn: false,
              createdAt: ev.createdAt,
            };
            toolErrorsBySession.push(entry);
            let turnErrs = pendingTurnErrors.get(turnKey);
            if (!turnErrs) {
              turnErrs = [];
              pendingTurnErrors.set(turnKey, turnErrs);
            }
            turnErrs.push(entry);
          } else {
            // A subsequent successful tool call in the same turn indicates recovery
            const priorErrs = pendingTurnErrors.get(turnKey);
            if (priorErrs && priorErrs.length > 0) {
              for (const errEntry of priorErrs) {
                errEntry.recoveredInTurn = true;
              }
              pendingTurnErrors.delete(turnKey);
            }
          }
        } else if (ev.kind === "user_msg") {
          const text =
            typeof ev.payload.text === "string"
              ? ev.payload.text
              : typeof ev.payload.userPrompt === "string"
                ? ev.payload.userPrompt
                : "";
          const clean = redactSecrets(text).trim();
          if (!clean || isSyntheticOrAutomatedPrompt(clean)) continue;
          let list = promptsBySession.get(ev.sessionId);
          if (!list) {
            list = [];
            promptsBySession.set(ev.sessionId, list);
          }
          if (list.length < 10) list.push(clean);
          // Exclude delegated child sessions, sidechat sessions, and room_lane sessions from repeated human correction mining
          if (
            ev.parentSessionId == null &&
            ev.edgeKind !== "sidechat" &&
            ev.edgeKind !== "room_lane" &&
            matchesExplicitUserCorrectionCue(clean)
          ) {
            userCorrectionsBySession.push({
              sessionId: ev.sessionId,
              botId: ev.botId,
              promptText: clean,
              turnIndex: ev.turnIndex,
              createdAt: ev.createdAt,
            });
          }
        }
      }

      const allCards = this.ctx.knowledge.memory.listCards({
        scope: "all",
        includeExpired: false,
      });
      const memUtilities = this.ctx.orchestrator.getKnowledgeItemUtilities({ itemKind: "memory" });
      const utilByKey = new Map(memUtilities.map((u) => [u.itemKey, u]));
      const attrSessionsByKey = this.ctx.orchestrator.listKnowledgeAttributionSessionIdsByItemKey({
        itemKind: "memory",
      });
      const memoryCardsWithUtility: ReflectionMemoryUtilityEntry[] = allCards.map((card) => {
        const cardKey = buildMemoryCardStatKey(card.scope, card.scopeId, card.category, card.key);
        const util = utilByKey.get(cardKey);
        return {
          card,
          totalInjections: util?.totalInjections ?? 0,
          helped: util?.helped ?? 0,
          errorPrevented: util?.errorPrevented ?? 0,
          userCorrected: util?.userCorrected ?? 0,
          lastUsedAt: util?.lastUsedAt ?? card.lastHitAt ?? null,
          sessionIds: attrSessionsByKey.get(cardKey) ?? [],
        };
      });

      const indexableKnowledge = this.ctx.knowledge.listAllIndexableKnowledgeEntries({
        includeExternalSkills: false,
      });
      const existingInvariants: ExistingInvariantSummary[] = indexableKnowledge.invariants.map(
        (item) => ({
          id: item.entry.id,
          rule: item.entry.rule,
          scope: item.scope === "bot" && item.scopeId ? `bot:${item.scopeId}` : item.scope,
        }),
      );
      const existingMemoryCards: ExistingMemoryCardSummary[] = allCards.map((c) => ({
        scope: c.scope,
        scopeId: c.scopeId,
        category: c.category,
        key: c.key,
        summary: c.summary,
      }));

      const existingSkills = this.ctx.knowledge.listSkillIndex();
      const existingDrafts = this.ctx.orchestrator.listSkillDrafts();
      const rejectedDrafts = existingDrafts.filter((d) => d.status === "rejected");
      const blockingDrafts = existingDrafts.filter(
        (d) => d.status === "rejected" || d.status === "proposed",
      );

      // 2. Deterministic 0-LLM cross-session cluster mining
      const mined = mineReflectionClusters({
        minClusterSessions: this.config.minClusterSessions,
        nowMs: windowEnd,
        skillSeeds,
        toolErrorsBySession,
        userCorrectionsBySession,
        memoryCardsWithUtility,
        existingSkills,
        existingInvariants,
        rejectedDrafts: blockingDrafts,
      });

      const actionableClusters = mined.clusters.filter((c) => c.suggestedDraftKind !== "prune");
      const deadWeightClusters = mined.clusters.filter((c) => c.suggestedDraftKind === "prune");

      if (actionableClusters.length === 0) {
        const run = this.ctx.orchestrator.recordKnowledgeReflectionRun({
          triggerReason,
          windowStart,
          windowEnd,
          status: "noop",
          clustersFound: mined.clusters.length,
          summary: {
            dryRun,
            countsByKind: mined.countsByKind,
            deadWeightCandidates: deadWeightClusters.map((c) => c.title),
          },
          durationMs: Date.now() - startedAt,
          createdAt: windowEnd,
        });
        return {
          run,
          dryRun,
          clusters: mined.clusters,
          createdDrafts: [],
          autoAppliedPatches: [],
          rejectedCandidates: [],
          ...(dryRun ? { previewCandidates: [] } : {}),
        };
      }

      const execTarget = this.synthesizeCandidateOverride
        ? null
        : this.resolveEphemeralExecutionTarget();

      if (!this.synthesizeCandidateOverride && !execTarget && !dryRun) {
        const run = this.ctx.orchestrator.recordKnowledgeReflectionRun({
          triggerReason,
          windowStart,
          windowEnd,
          status: "skipped",
          clustersFound: mined.clusters.length,
          summary: {
            dryRun,
            reason: "no_online_node_or_provider",
            countsByKind: mined.countsByKind,
          },
          durationMs: Date.now() - startedAt,
          createdAt: windowEnd,
        });
        return {
          run,
          dryRun,
          clusters: mined.clusters,
          createdDrafts: [],
          autoAppliedPatches: [],
          rejectedCandidates: [],
        };
      }

      const createdDrafts: EnrichedSkillDraft[] = [];
      const autoAppliedPatches: SleepReflectionAutoAppliedPatch[] = [];
      const rejectedCandidates: SleepReflectionRejectedCandidate[] = [];
      const previewCandidates: NonNullable<SleepReflectionRunResult["previewCandidates"]> = [];
      const activeDraftsPool = [...existingDrafts];
      const runVectorCache = new Map<string, Float32Array>();

      let draftsProposed = 0;
      let draftsRejectedByGate = 0;
      let patchesAutoApplied = 0;

      const selectedClusters = actionableClusters.slice(0, this.config.maxDraftsPerRun);

      for (const cluster of selectedClusters) {
        const clusterBotSlug = (() => {
          const firstBotId = cluster.botIds[0];
          if (!firstBotId) return null;
          const bot = this.ctx.orchestrator.getBotByNameOrId(firstBotId);
          return bot?.slug ?? null;
        })();

        const existingSkillMd = cluster.targetSkillName
          ? this.loadExistingManagedSkillMd(cluster.targetSkillName, clusterBotSlug)
          : null;

        const matchingMemoryCards = selectRelevantPromptMemoryCards(cluster, existingMemoryCards);
        const { systemPrompt, userPrompt } = buildReflectionSynthesisPrompt(
          cluster,
          existingSkillMd,
          {
            existingInvariants,
            matchingMemoryCards,
          },
        );

        let candidate: ReflectionSynthesizedCandidate | null = null;
        if (this.synthesizeCandidateOverride) {
          candidate = await this.synthesizeCandidateOverride({
            cluster,
            existingSkillMd,
            prompt: userPrompt,
          });
        } else if (execTarget) {
          try {
            const rawText = await this.runEphemeralReflectionTurn({
              target: execTarget,
              clusterId: cluster.id,
              systemPrompt,
              userPrompt,
            });
            candidate = parseReflectionCandidateJson(rawText);
          } catch {
            candidate = null;
          }
        }

        if (!candidate) continue;

        const effectiveTargetSkill = candidate.targetSkillName?.trim() || cluster.targetSkillName || null;
        const effectiveExistingSkillMd =
          candidate.draftMode === "patch" && effectiveTargetSkill
            ? existingSkillMd ??
              this.loadExistingManagedSkillMd(
                effectiveTargetSkill,
                candidate.targetBotSlug ?? clusterBotSlug,
              )
            : null;

        // Gather positive (sourcePrompts) and negative (unrelatedPrompts) sets for Shadow Replay
        const clusterSessionSet = new Set(cluster.sessionIds);
        const sourcePrompts: string[] = [];
        for (const sid of cluster.sessionIds) {
          const sp = promptsBySession.get(sid);
          if (sp) sourcePrompts.push(...sp);
        }
        if (sourcePrompts.length === 0) {
          sourcePrompts.push(...cluster.samples.slice(0, 3));
        }

        const unrelatedPrompts: string[] = [];
        for (const [sid, list] of promptsBySession) {
          if (clusterSessionSet.has(sid)) continue;
          for (const p of list) {
            unrelatedPrompts.push(p);
            if (unrelatedPrompts.length >= 100) break;
          }
          if (unrelatedPrompts.length >= 100) break;
        }

        // Deterministic auto-normalizer for Sleep Reflection invariant formatting before Gate 1
        const verifiedDate = nowDate.toISOString().slice(0, 10);
        const effectiveContentMd =
          candidate.kind === "invariant"
            ? normalizeReflectionInvariantMarkdown(
                candidate.contentMd,
                candidate.title,
                verifiedDate,
              )
            : candidate.contentMd;

        // Best-effort vector cosine dedup similarities when embeddings are enabled (non-fatal)
        const vectorSims = await this.computeBestEffortVectorDedupSimilarities({
          candidateText: `${candidate.title}\n${effectiveContentMd}`,
          rejectedDrafts,
          existingInvariants,
          existingMemoryCards,
          vectorCache: runVectorCache,
        });

        // Gate 1..5 automated quality & Shadow Replay eval
        const qualityReport = evaluateDraftQualityGate({
          kind: candidate.kind,
          title: candidate.title,
          contentMd: effectiveContentMd,
          draftMode: candidate.draftMode,
          targetSkillName: effectiveTargetSkill,
          existingSkillMd: effectiveExistingSkillMd,
          existingSkills,
          existingDrafts: activeDraftsPool,
          existingInvariants,
          existingMemoryCards,
          clusterFingerprint: cluster.fingerprint,
          sourceMemoryCardKey: cluster.sourceMemoryCardKey,
          allowMemoryPromotionInvariant: Boolean(
            cluster.kind === "mature_pitfall_promotion" &&
              cluster.suggestedDraftKind === "invariant",
          ),
          ...vectorSims,
          sourceSessions: cluster.sessionIds,
          sourcePrompts,
          unrelatedPrompts,
          criticScores: candidate.criticScores,
        });

        if (!qualityReport.passed) {
          draftsRejectedByGate += 1;
          rejectedCandidates.push({
            clusterId: cluster.id,
            title: candidate.title,
            draftMode: candidate.draftMode,
            rejectionReasons: qualityReport.rejectionReasons,
            qualityReport,
          });
          continue;
        }

        // Gate 6: Check if opt-in safe additive skill-patch auto-apply is eligible
        const patchSafety =
          candidate.kind === "skill" &&
          candidate.draftMode === "patch" &&
          effectiveTargetSkill &&
          effectiveExistingSkillMd
            ? isSafeAutoApplicableSkillPatch({
                existingSkillMd: effectiveExistingSkillMd,
                patchedSkillMd: candidate.contentMd,
                draftMode: "patch",
                targetSkillName: effectiveTargetSkill,
              })
            : { safe: false, netByteDelta: 0, deletedLineCount: 0 };

        const canAutoApply = Boolean(
          this.config.autoApplySafeSkillPatches && patchSafety.safe && effectiveTargetSkill,
        );

        if (dryRun) {
          previewCandidates.push({
            clusterId: cluster.id,
            title: candidate.title,
            kind: candidate.kind,
            draftMode: candidate.draftMode,
            targetSkillName: effectiveTargetSkill,
            wouldAutoApply: canAutoApply,
            qualityReport,
          });
          continue;
        }

        if (canAutoApply && effectiveTargetSkill) {
          const applied = await this.ctx.knowledge.applySafeReflectionSkillPatch({
            targetSkillName: effectiveTargetSkill,
            patchedSkillMd: candidate.contentMd,
            ...(candidate.targetBotSlug || clusterBotSlug
              ? { targetBotSlug: candidate.targetBotSlug ?? clusterBotSlug ?? undefined }
              : {}),
            commitMessage: `skill(reflection-patch): ${candidate.title}`,
          });
          patchesAutoApplied += 1;
          const undoHint = `POST /api/v1/knowledge/revert {"sha":"${applied.commitOid}"}`;
          autoAppliedPatches.push({
            clusterId: cluster.id,
            targetSkillName: effectiveTargetSkill,
            relativePath: applied.relativePath,
            commitOid: applied.commitOid,
            undoHint,
            qualityReport,
          });
          try {
            this.ctx.services.knowledgeIndex?.syncNow();
          } catch {
            // Best-effort sync
          }
          this.ctx.broadcastUi({
            scope: "durable",
            event: {
              kind: "reflection_patch_applied",
              payload: {
                targetSkillName: effectiveTargetSkill,
                relativePath: applied.relativePath,
                commitOid: applied.commitOid,
                undoHint,
                title: candidate.title,
              },
              createdAt: Date.now(),
            },
          });
        } else {
          const sourceSession = cluster.sessionIds[0] ?? "sleep_reflection";
          const draft = this.ctx.orchestrator.createSkillDraft({
            kind: candidate.kind,
            sourceSession,
            title: candidate.title,
            contentMd: effectiveContentMd,
            sourceKind: "sleep_reflection",
            draftMode: candidate.draftMode,
            targetSkillName: effectiveTargetSkill,
            qualityReport,
          });
          activeDraftsPool.push(draft);
          draftsProposed += 1;
          const enriched = this.ctx.services.knowledge.enrichDraftWithSourceBot(draft);
          createdDrafts.push(enriched);

          this.ctx.broadcastUi({
            scope: "durable",
            event: {
              kind: "draft_proposed",
              sessionId: sourceSession,
              payload: {
                draftId: draft.id,
                title: draft.title,
                sourceKind: draft.sourceKind,
                draftMode: draft.draftMode,
                targetSkillName: draft.targetSkillName ?? null,
              },
              createdAt: Date.now(),
            },
          });
        }

        // Mark consumed skill_seeds as synthesized
        for (const seedId of cluster.seedIds ?? []) {
          this.ctx.orchestrator.updateSkillSeedStatus(seedId, "synthesized", cluster.id);
        }
      }

      const finalStatus =
        dryRun || draftsProposed > 0 || patchesAutoApplied > 0 || draftsRejectedByGate > 0
          ? "succeeded"
          : "noop";

      const run = this.ctx.orchestrator.recordKnowledgeReflectionRun({
        triggerReason,
        windowStart,
        windowEnd,
        status: finalStatus,
        clustersFound: mined.clusters.length,
        draftsProposed,
        draftsRejectedByGate,
        patchesAutoApplied,
        memoryPruned: 0,
        summary: {
          dryRun,
          countsByKind: mined.countsByKind,
          deadWeightCandidates: deadWeightClusters.map((c) => c.title),
          rejectedCandidates: rejectedCandidates.map((r) => ({
            clusterId: r.clusterId,
            title: r.title,
            reasons: r.rejectionReasons,
          })),
          autoAppliedPatches: autoAppliedPatches.map((p) => ({
            targetSkillName: p.targetSkillName,
            commitOid: p.commitOid,
            relativePath: p.relativePath,
          })),
          ...(dryRun ? { previewCount: previewCandidates.length } : {}),
        },
        durationMs: Date.now() - startedAt,
        createdAt: windowEnd,
      });

      return {
        run,
        dryRun,
        clusters: mined.clusters,
        createdDrafts,
        autoAppliedPatches,
        rejectedCandidates,
        ...(dryRun ? { previewCandidates } : {}),
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const run = this.ctx.orchestrator.recordKnowledgeReflectionRun({
        triggerReason,
        windowStart,
        windowEnd,
        status: "failed",
        errorMessage: msg,
        durationMs: Date.now() - startedAt,
        createdAt: windowEnd,
      });
      return {
        run,
        dryRun,
        clusters: [],
        createdDrafts: [],
        autoAppliedPatches: [],
        rejectedCandidates: [],
      };
    } finally {
      this.runInFlight = false;
    }
  }

  /**
   * Computes the honest 0-100 Knowledge Health Score, grade, 8 KPIs, and actionable warnings
   * combining Knowledge repo diagnostics, SQLite attribution/stats, draft yield, consolidator signal rate,
   * L4 truncation detection, bloated skill audit, open skill seeds, and active state boards.
   */
  public computeHealthReport(opts?: {
    staleInvariantDays?: number;
    now?: Date;
  }): {
    baseDiagnostics: KnowledgeRepoDiagnosticReport;
    memoryDiagnostics: ReturnType<HubContext["services"]["memory"]["buildMemoryDiagnostics"]>;
    health: KnowledgeHealthReport;
  } {
    const nowDate = opts?.now ?? this.nowFn();
    const nowMs = nowDate.getTime();
    const since14d = nowMs - 14 * MS_PER_DAY;
    const since7d = nowMs - 7 * MS_PER_DAY;

    const baseDiagnostics = this.ctx.knowledge.diagnose({
      staleInvariantDays: opts?.staleInvariantDays ?? 90,
      now: nowDate,
    });
    const memoryDiagnostics = this.ctx.services.memory.buildMemoryDiagnostics();

    // Draft approval yield
    const allDrafts = this.ctx.orchestrator.listSkillDrafts();
    const appliedDrafts = allDrafts.filter((d) => d.status === "applied").length;
    const rejectedDrafts = allDrafts.filter((d) => d.status === "rejected").length;

    // Memory active utilization over last 14d (stats hit_count/last_hit_at OR attribution events)
    const allCards = this.ctx.knowledge.memory.listCards({ scope: "all", includeExpired: false });
    const cardStats = this.ctx.orchestrator.listMemoryCardStats();
    const recentMemAttr = this.ctx.orchestrator.getKnowledgeItemUtilities({
      itemKind: "memory",
      sinceMs: since14d,
    });
    const activeMemKeys = new Set<string>();
    for (const s of cardStats) {
      if (s.hitCount > 0 && s.lastHitAt && s.lastHitAt >= since14d) {
        activeMemKeys.add(s.cardKey);
      }
    }
    for (const u of recentMemAttr) {
      if (u.totalInjections > 0) {
        activeMemKeys.add(u.itemKey);
      }
    }
    let activeMemoryCards14d = 0;
    for (const c of allCards) {
      const ck = buildMemoryCardStatKey(c.scope, c.scopeId, c.category, c.key);
      if (activeMemKeys.has(ck)) activeMemoryCards14d += 1;
    }

    // Managed skills & bloat check (>6144B SKILL.md with 0 references) & 14d trigger coverage
    const indexable = this.ctx.knowledge.listAllIndexableKnowledgeEntries({
      includeExternalSkills: false,
    });
    const managedSkillNames = new Set<string>();
    let bloatedSkills = 0;
    for (const sk of indexable.skills) {
      if (sk.scope === "external") continue;
      managedSkillNames.add(sk.entry.name);
      const refCount = sk.entry.referenceCount ?? sk.entry.references?.length ?? 0;
      const bodyBytes = Buffer.byteLength(sk.loaded?.body ?? "", "utf-8");
      if (bodyBytes > BLOATED_SKILL_BYTES && refCount === 0) {
        bloatedSkills += 1;
      }
    }

    const recentSkillAttr = this.ctx.orchestrator.getKnowledgeItemUtilities({
      itemKind: "skill",
      sinceMs: since14d,
    });
    const activeSkillNames = new Set(
      recentSkillAttr.filter((u) => u.totalInjections > 0).map((u) => u.itemKey),
    );
    let activeSkills14d = 0;
    for (const name of managedSkillNames) {
      if (activeSkillNames.has(name)) activeSkills14d += 1;
    }

    // Consolidator 7d signal rate (1 - noopRate)
    const consolidatorRuns = this.ctx.orchestrator
      .listMemoryConsolidationRuns({ limit: 200 })
      .filter((r) => r.createdAt >= since7d);
    const consolidatorNoopRuns7d = consolidatorRuns.filter((r) => r.status === "noop").length;

    // L4 truncation detection per bot (>50% visible cards omitted or any pinned/preference card omitted)
    const bots = this.ctx.orchestrator.listBots();
    let l4TruncationBots = 0;
    for (const bot of bots) {
      const target = this.ctx.services.knowledge.botKnowledgeTarget(bot);
      const compiled = this.ctx.knowledge.compileTurnContext(target);
      const visibleCards = this.ctx.knowledge.memory.listCards({
        scope: "all",
        includeExpired: false,
      }).filter((c) => {
        if (c.scope === "global") return true;
        if (c.scope === "bot") return c.scopeId === bot.slug;
        if (c.scope === "project") return Boolean(target?.projectSlug && c.scopeId === target.projectSlug);
        if (c.scope === "pack") {
          return Boolean(c.scopeId && (bot.skillPacks ?? []).includes(c.scopeId));
        }
        return false;
      });
      if (visibleCards.length === 0) continue;
      const renderedIndex = compiled.systemPromptSection ?? "";
      let omittedCount = 0;
      let criticalEvicted = false;
      for (const c of visibleCards) {
        const marker = `${c.category}/${c.key}`;
        if (!renderedIndex.includes(marker)) {
          omittedCount += 1;
          if (c.pinned || c.category === "preference") {
            criticalEvicted = true;
          }
        }
      }
      if (criticalEvicted || omittedCount / visibleCards.length > 0.5) {
        l4TruncationBots += 1;
      }
    }

    const openSkillSeeds = this.ctx.orchestrator.listSkillSeeds({
      status: "open",
      limit: 200,
    }).length;
    const activeStateBoards = this.ctx.orchestrator.listLiveStateBoards({
      includeExpired: false,
      now: nowMs,
    }).length;

    const health = computeKnowledgeHealthReport({
      invalidSkillsCount: baseDiagnostics.invalidSkills.length,
      shadowedSkillsCount: baseDiagnostics.shadowedSkills.length,
      staleInvariantsCount: baseDiagnostics.staleInvariants.length,
      expiredCardsCount: memoryDiagnostics.expiredCards.length,
      quotaWarningsCount: memoryDiagnostics.quotaWarnings.length,
      totalMemoryCards: allCards.length,
      activeMemoryCards14d,
      totalManagedSkills: managedSkillNames.size,
      activeSkills14d,
      appliedDrafts,
      rejectedDrafts,
      consolidatorRuns7d: consolidatorRuns.length,
      consolidatorNoopRuns7d,
      l4TruncationBots,
      bloatedSkills,
      openSkillSeeds,
      activeStateBoards,
    });

    return { baseDiagnostics, memoryDiagnostics, health };
  }
}
