import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  buildMemoryCardStatKey,
  GuardrailError,
  isSilentNoReply,
  matchesCronExpression,
  validateCronExpression,
  type BotRecord,
  type NodeRecord,
  type SessionRecord,
} from "@nous/core-engine";
import {
  buildMemoryPromoteDraftContent,
  computeBilingualTokenSimilarity,
  findSimilarSkillOrDraft,
  hasExplicitFrictionHeading,
  isIntentionalCancellationError,
  isTaskKillOrCancelToolCall,
  redactSecrets,
  searchKnowledgeIndex,
  toBotSlug,
  toProjectSlug,
  type KnowledgeSearchDocument,
} from "@nous/knowledge";
import {
  DEFAULT_MEMORY_CONSOLIDATOR_CONFIG,
  LIVE_STATE_BOARD_DEFAULT_TTL_DAYS,
  LIVE_STATE_BOARD_MAX_SUMMARY_CHARS,
  MEMORY_CARD_MAX_SUMMARY_CHARS,
  MemoryCardCategorySchema,
  MemoryCardEntitiesSchema,
  MemoryCardEvidenceSchema,
  MemoryCardKeyRegex,
  MemoryCardPathGlobsSchema,
  MemoryCardScopeSchema,
  MemoryCardStageTagsSchema,
  MemoryCardSupersedesSchema,
  MemoryCardTriggersSchema,
  MemoryConsolidatorConfigSchema,
  type MemoryCardCategory,
  type MemoryCardDetail,
  type MemoryCardScope,
  type MemoryConsolidationOp,
  type MemoryConsolidationRun,
  type MemoryConsolidationRunStatus,
  type MemoryConsolidatorConfig,
  type ProjectRecord,
  type SkillDraft,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { truncateToUtf8Bytes } from "../utils/http-helpers.js";
import { isUnderRemoteRoot } from "../utils/path-git.js";

const CONSOLIDATOR_DEFAULT_MAX_OPS_PER_RUN = 4;
const CONSOLIDATOR_TURN_EVIDENCE_MAX_BYTES = 8 * 1024;
const CONSOLIDATOR_PRECEDING_TURN_MAX_BYTES = 1500;
const CONSOLIDATOR_TOP_MATCHING_CARDS = 5;
const CONSOLIDATOR_MULTI_STEP_MIN_NON_READ_TOOLS = 5;
const CONSOLIDATOR_MULTI_STEP_MIN_CATEGORIES = 2;
const CONSOLIDATOR_ANTI_CHURN_SIMILARITY_THRESHOLD = 0.94;
const CONSOLIDATOR_MAX_SKILL_SEEDS_PER_RUN = 2;
const CONSOLIDATOR_PROMOTION_CANDIDATE_MIN_HITS = 3;
const CONSOLIDATOR_SUMMARY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DAILY_GC_CHECK_INTERVAL_MS = 25_000;
const FALLBACK_DAILY_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_REASON_PREFIX = "[update]";

const SYNTHETIC_PROMPT_PREFIX_RE =
  /^\s*\[(?:SCHEDULED_WAKEUP|EXTERNAL_DELEGATION_UPDATE|SYSTEM_CONTEXT_UPDATE|POST_DEPLOY_VERIFY)\b/i;

const EXPLICIT_USER_CORRECTION_CUE_ZH_RE =
  /记住|记一下|记下来|以后别|以后不要|以后默认|以后统一|以后请|以后都|别再|不要再|不对|错了|搞错了|不是这样|不要这样|下次记得|下次注意|下次别|更新记忆|写进记忆|写入记忆|存到记忆|默认改为|统一改为/;
const EXPLICIT_USER_CORRECTION_CUE_EN_RE =
  /\b(?:that(?:'s| is)\s+wrong|you(?:'re| are)\s+wrong|not like that|stop asking|stop doing|from now on|remember(?:\s*:|\s+to|\s+that)?|update memory|save (?:this )?(?:to|in) memory|keep in mind|next time(?:,|\s+please|\s+remember|\s+use|\s+don'?t|\s+do not))\b|\b(?:don'?t|do not)\b[^\r\n]{0,48}\banymore\b/i;

const USER_MEMORY_CORRECTION_CUE_ZH_RE = EXPLICIT_USER_CORRECTION_CUE_ZH_RE;
const USER_MEMORY_CORRECTION_CUE_EN_RE =
  /\b(?:wrong|not like that|stop asking|from now on|always|never|remember|update memory|save (?:this )?(?:to|in) memory|keep in mind)\b|\b(?:don'?t|do not)\b[^\r\n]{0,48}\banymore\b/i;

const READ_ONLY_TOOL_NAME_RE =
  /(?:^|_)(?:read|view|get|list|search|find|grep|glob|ls|cat|head|tail|stat|status|inspect|check|describe|show|fetch_doc|load_skill)(?:$|_)/i;

const EXACT_TRANSIENT_POLICY_DENIAL_RE =
  /\b(?:readonly_root_write_denied|READONLY_ROOT_FORBIDDEN|permission\s+check\s+failed(?:\s+for\s+unsandboxed)?|user\s+denied\s+permission)\b/i;

const BROAD_POLICY_DENIAL_CUE_RE =
  /\b(?:l[02]_write_or_exec_denied|invariant_guard_denied|FORBIDDEN_BY_L0_POLICY|policy_strict_ask|unsandboxed\s+command\s+(?:denied|rejected|blocked)|tool\s+permission\s+(?:denied|rejected)|approval\s+(?:denied|rejected)|permission\s+(?:denied|rejected)\s+by\s+(?:policy|user|guard))\b|权限(?:检查|校验)失败|用户拒绝(?:了)?权限|只读目录(?:写入)?被拒绝|沙箱外(?:命令)?权限被拒/i;

const SELF_BAN_DIRECTIVE_RE =
  /\b(?:forbid|prohibit|ban|never\s+(?:run|execute|invoke|call|use)|do\s+not\s+(?:run|execute|invoke|call)|don'?t\s+(?:run|execute|invoke|call)|avoid\s+(?:running|executing|calling)|must\s+not\s+(?:run|execute)|(?:ask|tell|prompt|instruct|have)\s+(?:the\s+)?user\s+to\s+(?:run|execute|perform|do)|in\s+(?:their|the|a)?\s*local\s+terminal|manually\s+in\s+(?:a\s+)?terminal|cannot\s+be\s+run\s+(?:by|from)\s+(?:the\s+)?agent)\b|禁止(?:运行|执行|调用)|不要(?:再)?(?:运行|执行|调用)|不得(?:运行|执行|调用)|(?:请|让|要求|提示)用户(?:在本地终端|自行|手动)(?:运行|执行)|本地终端(?:运行|执行)|让用户手动/i;

export type MemoryConsolidationTriggerReason =
  | "explicit_friction"
  | "user_correction_or_remember"
  | "error_recovery"
  | "rollover_or_deep_turn"
  | "manual";

export type MemoryConsolidationDetailStatus =
  | "noop"
  | "applied"
  | "partial"
  | "skipped_offline"
  | "timeout"
  | "error";

export interface TurnTriggerEvaluation {
  shouldTrigger: boolean;
  reason?: MemoryConsolidationTriggerReason;
  skipReason?: string;
}

export interface TurnSignalScoreResult {
  score: number;
  reasons: string[];
  primaryReason?: MemoryConsolidationTriggerReason;
  isCorrection: boolean;
  isRollover: boolean;
  hasStructuralCorrection: boolean;
}

export interface MemoryConsolidationOpExecutionResult {
  op:
    | "upsert"
    | "update"
    | "corroborate"
    | "upsert_state_board"
    | "emit_skill_seed"
    | "delete"
    | "propose_promote";
  scope: MemoryCardScope | string;
  category?: MemoryCardCategory;
  key: string;
  outcome: "applied" | "skipped_duplicate" | "skipped_stale" | "skipped_filtered" | "error";
  commitOid?: string;
  draftId?: string;
  seedId?: string;
  boardId?: string;
  downgradedFrom?: "upsert" | "update";
  reason?: string;
  error?: string;
}

export interface EnrichedMemoryConsolidationRun extends MemoryConsolidationRun {
  detailStatus: MemoryConsolidationDetailStatus;
  opResults?: MemoryConsolidationOpExecutionResult[];
}

export interface MemoryConsolidationOpsByType {
  upsert: number;
  update: number;
  corroborate: number;
  upsert_state_board: number;
  emit_skill_seed: number;
  delete: number;
  propose_promote: number;
}

export interface MemoryConsolidationSummary {
  totalRuns: number;
  noopRuns: number;
  appliedRuns: number;
  errorRuns: number;
  noopRate: number;
  totalOps: number;
  opsByType: MemoryConsolidationOpsByType;
}

export interface MemoryConsolidationsListResponse {
  runs: EnrichedMemoryConsolidationRun[];
  summary: MemoryConsolidationSummary;
}

export interface MemoryGcExpiredItem {
  scope: MemoryCardScope;
  scopeId: string | null;
  category: MemoryCardCategory;
  key: string;
  relativePath: string;
  expiresAt: string | null;
}

export interface MemoryGcStaleItem {
  scope: MemoryCardScope;
  scopeId: string | null;
  category: MemoryCardCategory;
  key: string;
  verifiedAt: string;
  ageDays: number;
  alreadyFlagged: boolean;
}

export interface MemoryGcPromotionCandidate {
  scope: MemoryCardScope;
  scopeId: string | null;
  scopeLabel: string;
  category: MemoryCardCategory;
  key: string;
  summary: string;
  hitCount: number;
}

export interface MemoryGcResult {
  dryRun: boolean;
  expiredRemoved: MemoryGcExpiredItem[];
  expiredStateBoardsRemoved: number;
  staleFlagged: MemoryGcStaleItem[];
  promotionCandidates: MemoryGcPromotionCandidate[];
  commitOids: string[];
}

const RawConsolidatorOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("upsert"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    summary: z.string().trim().min(1).max(MEMORY_CARD_MAX_SUMMARY_CHARS),
    content: z.string().min(1),
    ttlDays: z.number().int().positive().max(3650).nullable().optional(),
    pinned: z.boolean().optional(),
    triggers: MemoryCardTriggersSchema.optional(),
    pathGlobs: MemoryCardPathGlobsSchema.optional(),
    stageTags: MemoryCardStageTagsSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    entities: MemoryCardEntitiesSchema.optional(),
    evidence: MemoryCardEvidenceSchema.optional(),
    supersedes: MemoryCardSupersedesSchema.optional(),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("update"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    summary: z.string().trim().min(1).max(MEMORY_CARD_MAX_SUMMARY_CHARS).optional(),
    content: z.string().min(1).optional(),
    ttlDays: z.number().int().positive().max(3650).nullable().optional(),
    pinned: z.boolean().optional(),
    triggers: MemoryCardTriggersSchema.optional(),
    pathGlobs: MemoryCardPathGlobsSchema.optional(),
    stageTags: MemoryCardStageTagsSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    entities: MemoryCardEntitiesSchema.optional(),
    evidence: MemoryCardEvidenceSchema.optional(),
    supersedes: MemoryCardSupersedesSchema.optional(),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("corroborate"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("upsert_state_board"),
    scope: MemoryCardScopeSchema,
    scopeId: z.string().trim().max(128).optional(),
    packId: z.string().trim().min(1).optional(),
    key: z.string().regex(MemoryCardKeyRegex),
    summary: z.string().trim().min(1).max(LIVE_STATE_BOARD_MAX_SUMMARY_CHARS),
    content: z.string().min(1),
    ttlDays: z.number().int().min(1).max(365).optional(),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("emit_skill_seed"),
    scope: z.string().trim().min(1).optional().default("bot"),
    title: z.string().trim().min(1).max(160),
    problem: z.string().trim().min(1).max(1000),
    steps: z.array(z.string().trim().min(1).max(400)).min(1).max(20),
    verification: z.string().max(1000).optional().default(""),
    domainTags: z.array(z.string().trim().min(1).max(64)).max(16).optional().default([]),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.literal("delete"),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    reason: z.string().trim().max(240).optional(),
  }),
  z.object({
    op: z.enum(["propose_promote", "promote"]),
    scope: MemoryCardScopeSchema,
    packId: z.string().trim().min(1).optional(),
    category: MemoryCardCategorySchema,
    key: z.string().regex(MemoryCardKeyRegex),
    targetKind: z.enum(["skill", "invariant"]),
    title: z.string().trim().min(1).max(120).optional(),
    reason: z.string().trim().max(240).optional(),
  }),
]);

export const ConsolidatorPlanSchema = z.object({
  ops: z.array(RawConsolidatorOpSchema).default([]),
  summary: z.string().trim().max(400).optional(),
});
export type ConsolidatorPlan = z.infer<typeof ConsolidatorPlanSchema>;
export type RawConsolidatorOp = z.infer<typeof RawConsolidatorOpSchema>;

export interface MemoryConsolidatorServiceOptions {
  config?: Partial<MemoryConsolidatorConfig>;
  /** Override GC scheduler tick interval (ms); 0 disables the background timer (useful in tests). */
  gcTickMs?: number;
  /** Optional deterministic clock override for tests. */
  now?: () => Date;
}

export function deriveConsolidationDetailStatus(
  run: Pick<MemoryConsolidationRun, "status" | "errorMessage">,
): MemoryConsolidationDetailStatus {
  if (run.status === "noop") return "noop";
  if (run.status === "skipped") return "skipped_offline";
  if (run.status === "succeeded") {
    return run.errorMessage?.startsWith("partial:") ? "partial" : "applied";
  }
  return run.errorMessage?.startsWith("timeout:") ? "timeout" : "error";
}

export function isSyntheticOrAutomatedPrompt(promptText: string): boolean {
  const trimmed = promptText.trim();
  if (!trimmed) return false;
  return SYNTHETIC_PROMPT_PREFIX_RE.test(trimmed) || trimmed.includes("<turn_recall>");
}

/**
 * Strict human correction / explicit preference cue matcher used by Sleep Reflection
 * `repeated_correction` mining and `userCorrected` attribution.
 * Excludes synthetic/system/scheduled prompts and avoids false positives on ordinary
 * task specifications containing standalone words like `默认` / `统一` / `always` / `never`.
 */
export function matchesExplicitUserCorrectionCue(promptText: string): boolean {
  const trimmed = promptText.trim();
  if (!trimmed || isSyntheticOrAutomatedPrompt(trimmed)) return false;
  return (
    EXPLICIT_USER_CORRECTION_CUE_ZH_RE.test(trimmed) ||
    EXPLICIT_USER_CORRECTION_CUE_EN_RE.test(trimmed)
  );
}

export function matchesUserMemoryOrCorrectionCue(promptText: string): boolean {
  const trimmed = promptText.trim();
  if (!trimmed || isSyntheticOrAutomatedPrompt(trimmed)) return false;
  return (
    USER_MEMORY_CORRECTION_CUE_ZH_RE.test(trimmed) ||
    USER_MEMORY_CORRECTION_CUE_EN_RE.test(trimmed)
  );
}

/**
 * Strips optional markdown code fences and parses + validates a Consolidator JSON plan.
 */
export function parseConsolidationPlanText(rawText: string): ConsolidatorPlan {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Consolidator returned empty output");
  }

  let candidate = trimmed;
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fenced?.[1]) {
    candidate = fenced[1].trim();
  } else {
    const embeddedFence = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
    if (embeddedFence?.[1]) {
      candidate = embeddedFence[1].trim();
    }
  }

  const parsed: unknown = JSON.parse(candidate);
  return ConsolidatorPlanSchema.parse(parsed);
}

/**
 * Deterministic anti-self-poisoning guard: rejects background consolidator `pitfall` upserts/updates
 * that encode transient tool/sandbox/policy rejections (`readonly_root_write_denied`,
 * `READONLY_ROOT_FORBIDDEN`, `permission check failed for unsandboxed`, `user denied permission`, etc.)
 * as permanent "forbid running X / ask user to run in local terminal" rules.
 * Declarative permissions and guardrails belong in `profile.json` / `INVARIANTS.md`, never L4 memory.
 */
export function detectPolicyDenialSelfBanOp(
  op: RawConsolidatorOp,
  existingCard?: Pick<MemoryCardDetail, "summary" | "content"> | null,
): string | null {
  if ((op.op !== "upsert" && op.op !== "update") || op.category !== "pitfall") {
    return null;
  }
  const combined = [
    op.key,
    op.summary ?? existingCard?.summary ?? "",
    op.content ?? existingCard?.content ?? "",
    op.reason ?? "",
  ].join("\n");

  if (EXACT_TRANSIENT_POLICY_DENIAL_RE.test(combined)) {
    return "policy_denial_self_ban: transient tool/policy rejection must not be persisted as a pitfall card";
  }
  if (BROAD_POLICY_DENIAL_CUE_RE.test(combined) && SELF_BAN_DIRECTIVE_RE.test(combined)) {
    return "policy_denial_self_ban: policy/permission denial must not be encoded as a permanent self-ban pitfall";
  }
  return null;
}

function computeMemoryCardFingerprint(card: MemoryCardDetail | null): string | null {
  if (!card) return null;
  return createHash("sha256")
    .update(
      JSON.stringify({
        updatedAt: card.updatedAt,
        verifiedAt: card.verifiedAt,
        ttlDays: card.ttlDays,
        summary: card.summary,
        content: card.content,
      }),
    )
    .digest("hex");
}

function formatUpdateReason(reason?: string): string {
  const clean = reason?.trim() ?? "";
  if (!clean) return UPDATE_REASON_PREFIX;
  if (clean.startsWith(UPDATE_REASON_PREFIX)) return clean.slice(0, 240);
  return `${UPDATE_REASON_PREFIX} ${clean}`.slice(0, 240);
}

function normalizeTitleSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isReadOnlyToolName(rawName: string): boolean {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return true;
  if (
    lower === "read_file" ||
    lower === "list_dir" ||
    lower === "find_by_name" ||
    lower === "grep_search" ||
    lower === "nous_memory_read" ||
    lower === "nous_knowledge_search" ||
    lower === "nous_knowledge_load_skill" ||
    lower === "nous_state_board_read" ||
    lower === "nous_session_status" ||
    lower === "nous_bot_list"
  ) {
    return true;
  }
  return READ_ONLY_TOOL_NAME_RE.test(lower);
}

export function classifyConsolidatorToolCategory(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  if (isReadOnlyToolName(lower)) return "read";
  if (/(?:write|edit|patch|create_file|replace|save|delete_file|remove_file)/.test(lower)) return "edit";
  if (/(?:bash|shell|exec|command|terminal|pty|run_)/.test(lower)) return "exec";
  if (/(?:git|worktree|branch|commit|pr|diff)/.test(lower)) return "git";
  if (/(?:browser|playwright|cdp|click|navigate|fill)/.test(lower)) return "browser";
  if (/(?:computer|mobile|cua|screen|tap|swipe)/.test(lower)) return "cua";
  if (/(?:delegate|race|recipe|workstream|bot_)/.test(lower)) return "orchestrate";
  if (/(?:memory|knowledge|state_board|draft)/.test(lower)) return "knowledge";
  return "other";
}

function isTransientPolicyDenialText(text: string): boolean {
  if (!text) return false;
  return EXACT_TRANSIENT_POLICY_DENIAL_RE.test(text) || BROAD_POLICY_DENIAL_CUE_RE.test(text);
}

function compactJsonSnippet(val: unknown, maxChars = 140): string {
  if (val === undefined || val === null) return "";
  const raw = typeof val === "string" ? val : JSON.stringify(val);
  const redacted = redactSecrets(raw).replace(/\s+/g, " ").trim();
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 3)}...` : redacted;
}

function hasStructuralCardMetadataChanged(
  existing: MemoryCardDetail,
  next: {
    ttlDays: number | null;
    pinned?: boolean;
    triggers?: MemoryCardDetail["triggers"];
    pathGlobs?: string[];
    stageTags?: string[];
    entities?: string[];
    supersedes?: string[];
  },
): boolean {
  const stableEq = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if ((existing.ttlDays ?? null) !== (next.ttlDays ?? null)) return true;
  if (Boolean(existing.pinned) !== Boolean(next.pinned)) return true;
  if (!stableEq(existing.triggers, next.triggers)) return true;
  if (!stableEq(existing.pathGlobs, next.pathGlobs)) return true;
  if (!stableEq(existing.stageTags, next.stageTags)) return true;
  if (!stableEq(existing.entities, next.entities)) return true;
  if (!stableEq(existing.supersedes, next.supersedes)) return true;
  return false;
}

function parseIsoUtcDayMs(dateStr: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isFinite(dt.getTime()) ? dt.getTime() : null;
}

export class MemoryConsolidatorService {
  private readonly config: MemoryConsolidatorConfig;
  private readonly gcTickMs: number;
  private readonly nowFn: () => Date;
  private readonly inFlightSessions = new Set<string>();
  private readonly lastTriggeredAtBySession = new Map<string, number>();
  private readonly pendingRolloverConsolidations = new Map<
    string,
    { continuityBrief?: string }
  >();
  private gcTimer: NodeJS.Timeout | null = null;
  private lastGcMinuteBucket = -1;
  private gcInFlight = false;

  constructor(
    private readonly ctx: HubContext,
    opts: MemoryConsolidatorServiceOptions = {},
  ) {
    const raw = opts.config ?? {};
    this.config = MemoryConsolidatorConfigSchema.parse({
      ...DEFAULT_MEMORY_CONSOLIDATOR_CONFIG,
      maxOpsPerRun: CONSOLIDATOR_DEFAULT_MAX_OPS_PER_RUN,
      ...raw,
    });
    this.gcTickMs = opts.gcTickMs ?? DAILY_GC_CHECK_INTERVAL_MS;
    this.nowFn = opts.now ?? (() => new Date());
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public getConfig(): MemoryConsolidatorConfig {
    return { ...this.config };
  }

  /**
   * Transparent 0-LLM composite signal scorer replacing coarse `toolCallCount >= 6` gating:
   * - `+4`: User correction / preference / instruction cue (EN/ZH) OR structural correction event (`user_steer`, `rollback`, rejected `approval_res`)
   * - `+4`: Genuine non-cancelled, non-policy-denial tool `isError` followed by distinct successful recovery in the turn
   * - `+3`: Session rollover (`isRollover`) or explicit `## Friction` heading
   * - `+2`: Complex novel multi-step execution (`>= 5` distinct non-read tool calls across `>= 2` tool categories)
   */
  public computeTurnSignalScore(params: {
    sessionId: string;
    turnIndex?: number;
    finalText?: string;
    isRollover?: boolean;
    continuityBrief?: string;
  }): TurnSignalScoreResult {
    const sess = this.ctx.orchestrator.getSession(params.sessionId);
    const reasons: string[] = [];
    let score = 0;
    let isCorrection = false;
    let hasStructuralCorrection = false;
    let hasExplicitFriction = false;
    let hasErrorRecovery = false;
    let hasMultiStep = false;
    const isRollover = Boolean(
      params.isRollover && (params.continuityBrief ?? sess?.continuityBrief ?? "").trim().length > 0,
    );

    if (isRollover) {
      score += 3;
      reasons.push("rollover(+3)");
    }

    const finalText = params.finalText ?? "";
    if (!isRollover && hasExplicitFrictionHeading(finalText)) {
      score += 3;
      hasExplicitFriction = true;
      reasons.push("explicit_friction(+3)");
    }

    if (sess && !isRollover) {
      const events = this.ctx.orchestrator.listSessionEvents(params.sessionId, { tail: 250 });
      const targetTurnIndex = params.turnIndex ?? sess.turnCount;
      const turnEvents = events.filter((e) => e.turnIndex === targetTurnIndex);

      let hasCorrectionCue = false;
      for (const ev of turnEvents) {
        const p =
          ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : {};
        if (ev.kind === "user_msg") {
          const userText = typeof p.text === "string" ? p.text : "";
          if (matchesUserMemoryOrCorrectionCue(userText)) {
            hasCorrectionCue = true;
          }
        } else if (ev.kind === "user_steer" || ev.kind === "rollback") {
          hasStructuralCorrection = true;
        } else if (ev.kind === "approval_res") {
          const decision = typeof p.decision === "string" ? p.decision.toLowerCase() : "";
          if (decision === "reject" || decision === "denied" || p.approved === false) {
            hasStructuralCorrection = true;
          }
        }
      }

      if (hasCorrectionCue || hasStructuralCorrection) {
        score += 4;
        isCorrection = true;
        reasons.push(hasStructuralCorrection ? "structural_correction(+4)" : "user_correction_cue(+4)");
      }

      // Track actionable tool errors followed by distinct successful recovery + non-read multi-step diversity
      let killCallSeenRecently = 0;
      let actionableErrorCallId: string | null = null;
      let hadActionableToolError = false;
      let hadDistinctRecoveryAfterError = false;
      const nonReadCallIds = new Set<string>();
      const nonReadCategories = new Set<string>();
      const toolNameByCallId = new Map<string, string>();
      let synthIdx = 0;

      for (const ev of turnEvents) {
        const p =
          ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : {};
        if (ev.kind === "tool_call" || ev.kind === "tool_start") {
          const rawName = typeof p.name === "string" ? p.name : typeof p.toolName === "string" ? p.toolName : "";
          const callId =
            typeof p.callId === "string" && p.callId.trim()
              ? p.callId.trim()
              : `anon_${(synthIdx += 1)}`;
          toolNameByCallId.set(callId, rawName);

          if (isTaskKillOrCancelToolCall(rawName, p.input)) {
            killCallSeenRecently = 3;
          }

          const cat = classifyConsolidatorToolCategory(rawName);
          if (cat !== "read") {
            nonReadCallIds.add(callId);
            nonReadCategories.add(cat);
          }
        } else if (ev.kind === "tool_result" || ev.kind === "tool_end") {
          const callId = typeof p.callId === "string" && p.callId.trim() ? p.callId.trim() : null;
          if (p.isError === true) {
            const rawOut = typeof p.output === "string" ? p.output : "";
            if (
              !isIntentionalCancellationError(rawOut, p) &&
              !isTransientPolicyDenialText(rawOut) &&
              killCallSeenRecently <= 0
            ) {
              hadActionableToolError = true;
              actionableErrorCallId = callId ?? `err_${synthIdx}`;
            }
          } else if (hadActionableToolError) {
            // Distinct successful tool result after the actionable error proves recovery
            if (!callId || callId !== actionableErrorCallId) {
              hadDistinctRecoveryAfterError = true;
            }
          }
          if (killCallSeenRecently > 0) {
            killCallSeenRecently -= 1;
          }
        }
      }

      if (hadActionableToolError && hadDistinctRecoveryAfterError) {
        score += 4;
        hasErrorRecovery = true;
        reasons.push("error_recovery(+4)");
      }

      if (
        nonReadCallIds.size >= CONSOLIDATOR_MULTI_STEP_MIN_NON_READ_TOOLS &&
        nonReadCategories.size >= CONSOLIDATOR_MULTI_STEP_MIN_CATEGORIES
      ) {
        score += 2;
        hasMultiStep = true;
        reasons.push(`multi_step(${nonReadCallIds.size}calls/${nonReadCategories.size}cats,+2)`);
      }
    }

    let primaryReason: MemoryConsolidationTriggerReason | undefined;
    if (isRollover) {
      primaryReason = "rollover_or_deep_turn";
    } else if (hasExplicitFriction) {
      primaryReason = "explicit_friction";
    } else if (isCorrection) {
      primaryReason = "user_correction_or_remember";
    } else if (hasErrorRecovery) {
      primaryReason = "error_recovery";
    } else if (hasMultiStep) {
      primaryReason = "rollover_or_deep_turn";
    }

    return {
      score,
      reasons,
      primaryReason,
      isCorrection,
      isRollover,
      hasStructuralCorrection,
    };
  }

  /**
   * High-signal trigger gate determining whether a completed turn or rollover warrants
   * launching a read-only background Diff-First consolidation pass.
   */
  public evaluateTurnTrigger(params: {
    sessionId: string;
    turnIndex?: number;
    finalText?: string;
    isRollover?: boolean;
    continuityBrief?: string;
  }): TurnTriggerEvaluation {
    if (!this.config.enabled) {
      return { shouldTrigger: false, skipReason: "consolidator_disabled" };
    }
    if (!params.sessionId || params.sessionId.startsWith("ephem_")) {
      return { shouldTrigger: false, skipReason: "ephemeral_session" };
    }

    const sess = this.ctx.orchestrator.getSession(params.sessionId);
    if (!sess) {
      return { shouldTrigger: false, skipReason: "session_not_found" };
    }

    const effPerm = this.ctx.orchestrator.getSessionEffectivePermission(params.sessionId);
    const isReadOnlyOrNonOwner = this.ctx.orchestrator.isReadOnlyOrNonOwnerSession(params.sessionId);
    if (effPerm === "L0" || isReadOnlyOrNonOwner) {
      return { shouldTrigger: false, skipReason: "l0_or_readonly" };
    }

    if (params.isRollover) {
      const brief = (params.continuityBrief ?? sess.continuityBrief ?? "").trim();
      if (!brief) {
        return { shouldTrigger: false, skipReason: "rollover_empty_brief" };
      }
      return { shouldTrigger: true, reason: "rollover_or_deep_turn" };
    }

    const finalText = params.finalText ?? "";
    if (!finalText.trim() || isSilentNoReply(finalText)) {
      return { shouldTrigger: false, skipReason: "silent_or_empty_reply" };
    }

    const signal = this.computeTurnSignalScore(params);
    if (signal.score < this.config.minSignalScore || !signal.primaryReason) {
      return { shouldTrigger: false, skipReason: "low_signal_turn" };
    }

    // Per-session cooldown applies to non-correction / non-rollover triggers
    if (
      !signal.isCorrection &&
      !signal.isRollover &&
      this.config.sessionCooldownMs > 0
    ) {
      const lastAt = this.lastTriggeredAtBySession.get(params.sessionId);
      const nowMs = this.nowFn().getTime();
      if (lastAt !== undefined && nowMs - lastAt < this.config.sessionCooldownMs) {
        return { shouldTrigger: false, skipReason: "session_cooldown" };
      }
    }

    return { shouldTrigger: true, reason: signal.primaryReason };
  }

  /**
   * Non-blocking post-turn hook called from `outbox-and-events.ts` after `assistant_final`.
   */
  public schedulePostTurnConsolidation(params: {
    sessionId: string;
    turnIndex: number;
    finalText: string;
  }): boolean {
    const evalResult = this.evaluateTurnTrigger(params);
    if (!evalResult.shouldTrigger || !evalResult.reason) {
      return false;
    }
    if (this.inFlightSessions.has(params.sessionId)) {
      return false;
    }
    this.lastTriggeredAtBySession.set(params.sessionId, this.nowFn().getTime());
    const triggerReason = evalResult.reason;
    setImmediate(() => {
      void this.consolidateSession({
        sessionId: params.sessionId,
        turnIndex: params.turnIndex,
        triggerReason,
      }).catch(() => undefined);
    });
    return true;
  }

  /**
   * Non-blocking rollover hook called from `outbox-and-events.ts` after `session_rolled_over`.
   */
  public scheduleRolloverConsolidation(params: {
    sessionId: string;
    continuityBrief?: string;
  }): boolean {
    const evalResult = this.evaluateTurnTrigger({
      sessionId: params.sessionId,
      isRollover: true,
      continuityBrief: params.continuityBrief,
    });
    if (!evalResult.shouldTrigger || !evalResult.reason) {
      return false;
    }
    if (this.inFlightSessions.has(params.sessionId)) {
      // Queue rollover consolidation behind an in-flight post-turn consolidation instead of dropping it
      this.pendingRolloverConsolidations.set(params.sessionId, {
        ...(params.continuityBrief !== undefined ? { continuityBrief: params.continuityBrief } : {}),
      });
      return true;
    }
    setImmediate(() => {
      void this.consolidateSession({
        sessionId: params.sessionId,
        triggerReason: "rollover_or_deep_turn",
        continuityBrief: params.continuityBrief,
      }).catch(() => undefined);
    });
    return true;
  }

  private resolveExecutionTarget(
    sess: SessionRecord,
    bot: BotRecord | null,
  ): { node: NodeRecord; provider: string; model: string; cwd: string } | null {
    const configuredNode = this.config.nodeId?.trim();
    const configuredProvider = this.config.provider?.trim();
    const wantExplicitNode = Boolean(configuredNode && configuredNode.toLowerCase() !== "auto");
    const wantExplicitProvider = Boolean(
      configuredProvider && configuredProvider.toLowerCase() !== "auto",
    );

    const tryNode = (
      node: NodeRecord | null | undefined,
    ): { node: NodeRecord; provider: string; model: string; cwd: string } | null => {
      if (!node || node.status !== "online") return null;
      if (!this.ctx.nodeBridge.isNodeConnected(node.id)) return null;

      const availableProviders = node.capabilities.acpProviders ?? [];
      let provider: string;
      if (wantExplicitProvider && configuredProvider) {
        if (availableProviders.length > 0 && !availableProviders.includes(configuredProvider)) {
          return null;
        }
        provider = configuredProvider;
      } else if (
        bot?.defaultProvider &&
        (availableProviders.length === 0 || availableProviders.includes(bot.defaultProvider))
      ) {
        provider = bot.defaultProvider;
      } else if (availableProviders.length > 0) {
        provider = availableProviders[0]!;
      } else {
        provider = bot?.defaultProvider || "codex-acp";
      }

      let cwd =
        bot?.homeDir ||
        this.ctx.defaultCwd ||
        node.allowedRoots[0] ||
        (node.allowedRoots.length === 0 ? process.cwd() : "");
      if (
        node.allowedRoots.length > 0 &&
        (!cwd || !isUnderRemoteRoot(node.platform, cwd, node.allowedRoots))
      ) {
        cwd = node.allowedRoots[0]!;
      }
      if (!cwd) return null;

      const model =
        this.config.model?.trim() ||
        (provider === bot?.defaultProvider ? bot?.defaultModel : undefined) ||
        "default";

      return { node, provider, model, cwd };
    };

    if (wantExplicitNode && configuredNode) {
      return tryNode(this.ctx.orchestrator.getNode(configuredNode));
    }

    const sessionNode = tryNode(this.ctx.orchestrator.getNode(sess.nodeId));
    if (sessionNode) return sessionNode;

    for (const candidate of this.ctx.orchestrator.listNodes()) {
      if (candidate.id === sess.nodeId) continue;
      const matched = tryNode(candidate);
      if (matched) return matched;
    }

    return null;
  }

  public buildTurnEvidence(params: {
    session: SessionRecord;
    turnIndex?: number;
    continuityBrief?: string;
    triggerReason?: string;
  }): { evidenceText: string; searchQueryText: string } {
    const lines: string[] = [];
    const queryParts: string[] = [];

    if (params.continuityBrief?.trim()) {
      const brief = redactSecrets(params.continuityBrief.trim());
      lines.push("### Session Rollover Continuity Brief", brief, "");
      queryParts.push(brief.slice(0, 800));
    }

    const allEvents = this.ctx.orchestrator.listSessionEvents(params.session.id, { tail: 250 });
    const targetTurn = params.turnIndex ?? params.session.turnCount;
    const turnEvents =
      targetTurn > 0 ? allEvents.filter((e) => e.turnIndex === targetTurn) : allEvents.slice(-40);
    const chosenEvents = turnEvents.length > 0 ? turnEvents : allEvents.slice(-40);

    const userPrompts: string[] = [];
    const assistantFinals: string[] = [];
    const toolErrorLines: string[] = [];
    let hasCorrectionSignal = params.triggerReason === "user_correction_or_remember";

    // Build tool call lookup for compact Error -> Remediation/Fix tool pairs
    const callInfoById = new Map<string, { name: string; inputSnippet: string }>();
    let pendingErrorPair: { toolName: string; inputSnippet: string; errorLine: string } | null = null;
    const errorFixPairs: string[] = [];

    for (const ev of chosenEvents) {
      const p =
        ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      if (ev.kind === "user_steer" || ev.kind === "rollback") {
        hasCorrectionSignal = true;
      } else if (ev.kind === "approval_res") {
        const dec = typeof p.decision === "string" ? p.decision.toLowerCase() : "";
        if (dec === "reject" || dec === "denied" || p.approved === false) {
          hasCorrectionSignal = true;
        }
      } else if (ev.kind === "user_msg" && typeof p.text === "string" && p.text.trim()) {
        const redacted = redactSecrets(p.text.trim());
        if (matchesUserMemoryOrCorrectionCue(redacted)) {
          hasCorrectionSignal = true;
        }
        userPrompts.push(redacted);
        queryParts.push(redacted.slice(0, 600));
      } else if (ev.kind === "tool_call" || ev.kind === "tool_start") {
        const callId = typeof p.callId === "string" && p.callId.trim() ? p.callId.trim() : "";
        const name = typeof p.name === "string" ? p.name : typeof p.toolName === "string" ? p.toolName : "tool";
        if (callId) {
          callInfoById.set(callId, {
            name,
            inputSnippet: compactJsonSnippet(p.input, 120),
          });
        }
      } else if (
        ev.kind === "assistant_final" &&
        typeof p.finalText === "string" &&
        p.finalText.trim()
      ) {
        const redacted = redactSecrets(p.finalText.trim());
        assistantFinals.push(redacted);
        queryParts.push(redacted.slice(0, 800));
      } else if (ev.kind === "tool_result" || ev.kind === "tool_end") {
        const callId = typeof p.callId === "string" && p.callId.trim() ? p.callId.trim() : "";
        const callMeta = callId ? callInfoById.get(callId) : undefined;
        const toolName =
          callMeta?.name ||
          (typeof p.name === "string" ? p.name : typeof p.toolName === "string" ? p.toolName : "tool");
        const out = typeof p.output === "string" ? redactSecrets(p.output.trim()) : "";
        if (p.isError === true) {
          if (!isIntentionalCancellationError(out, p) && !isTransientPolicyDenialText(out)) {
            const compactOut = out.replace(/\s+/g, " ").slice(0, 260);
            toolErrorLines.push(`- [${toolName}] ERROR: ${compactOut}`);
            queryParts.push(`${toolName} ${compactOut.slice(0, 200)}`);
            pendingErrorPair = {
              toolName,
              inputSnippet: callMeta?.inputSnippet ?? "",
              errorLine: compactOut.slice(0, 180),
            };
          }
        } else if (pendingErrorPair) {
          const fixOut = out.replace(/\s+/g, " ").slice(0, 160);
          const errInput = pendingErrorPair.inputSnippet ? `(${pendingErrorPair.inputSnippet})` : "";
          const fixInput = callMeta?.inputSnippet ? `(${callMeta.inputSnippet})` : "";
          errorFixPairs.push(
            `- ERROR [${pendingErrorPair.toolName}${errInput}]: ${pendingErrorPair.errorLine} -> FIX [${toolName}${fixInput}]: ${fixOut || "ok"}`,
          );
          pendingErrorPair = null;
        }
      }
    }

    // On user correction / steer / rollback turns, ALWAYS attach preceding assistant turn summary (<= 1500B)
    if (hasCorrectionSignal && targetTurn > 1) {
      const prevFinals = allEvents.filter(
        (e) =>
          e.turnIndex === targetTurn - 1 &&
          e.kind === "assistant_final" &&
          e.payload &&
          typeof e.payload === "object" &&
          typeof (e.payload as { finalText?: unknown }).finalText === "string",
      );
      const lastPrev = prevFinals[prevFinals.length - 1];
      const prevTextRaw = lastPrev
        ? String((lastPrev.payload as { finalText?: string }).finalText ?? "").trim()
        : "";
      if (prevTextRaw) {
        const prevClipped = truncateToUtf8Bytes(
          redactSecrets(prevTextRaw),
          CONSOLIDATOR_PRECEDING_TURN_MAX_BYTES,
        );
        lines.push("### Preceding Assistant Turn (Being Corrected)", prevClipped, "");
        queryParts.push(prevClipped.slice(0, 500));
      }
    }

    if (userPrompts.length > 0) {
      lines.push("### User Prompt", userPrompts.join("\n\n"), "");
    }
    if (errorFixPairs.length > 0) {
      lines.push("### Error -> Remediation Pairs", ...errorFixPairs.slice(0, 8), "");
    } else if (toolErrorLines.length > 0) {
      lines.push("### Tool Errors Encountered & Recovered", ...toolErrorLines.slice(0, 12), "");
    }
    if (assistantFinals.length > 0) {
      lines.push("### Assistant Final Response", assistantFinals.join("\n\n"), "");
    }

    const rawEvidence = lines.join("\n").trim() || "(no turn evidence available)";
    const evidenceText = truncateToUtf8Bytes(
      redactSecrets(rawEvidence),
      CONSOLIDATOR_TURN_EVIDENCE_MAX_BYTES,
    );
    const searchQueryText = queryParts.join(" ").slice(0, 1500);
    return { evidenceText, searchQueryText };
  }

  private async collectVisibleCardsAndPrompt(params: {
    session: SessionRecord;
    bot: BotRecord | null;
    project: ProjectRecord | null;
    packSlugs: readonly string[];
    triggerReason: string;
    evidenceText: string;
    searchQueryText: string;
  }): Promise<{ systemPrompt: string; userPrompt: string }> {
    const botSlug = params.bot?.slug ?? null;
    const projectSlug = params.project ? toProjectSlug(params.project.name) : null;
    const packSlugs = [...params.packSlugs];

    const visibleCards: MemoryCardDetail[] = [];
    if (botSlug) {
      visibleCards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "bot",
          botSlug,
          includeExpired: false,
        }),
      );
    }
    if (projectSlug) {
      visibleCards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "project",
          projectSlug,
          includeExpired: false,
        }),
      );
    }
    if (packSlugs.length > 0) {
      visibleCards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "pack",
          packSlugs,
          includeExpired: false,
        }),
      );
    }
    visibleCards.push(
      ...this.ctx.knowledge.memory.listCards({
        scope: "global",
        includeExpired: false,
      }),
    );

    const compiledIndex = this.ctx.knowledge.memory.compileL4IndexSection({
      botSlug,
      projectSlug,
      packSlugs,
    });

    // Find up to 5 top-matching existing cards via KnowledgeIndexService.hybridSearch (fallback: searchKnowledgeIndex)
    const cardByChunkId = new Map(
      visibleCards.map((card) => [
        `mem:${card.scope}:${card.scopeId ?? ""}:${card.category}:${card.key}`,
        card,
      ]),
    );
    const cardByDocName = new Map(
      visibleCards.map((card) => [
        `${card.scope}:${card.scope === "pack" && card.scopeId ? `${card.scopeId}:` : ""}${card.category}/${card.key}`,
        card,
      ]),
    );
    const matchedCards: MemoryCardDetail[] = [];
    const seenMatched = new Set<string>();
    if (visibleCards.length > 0 && params.searchQueryText.trim()) {
      if (this.ctx.services.knowledgeIndex) {
        try {
          const target = this.ctx.services.knowledge.botKnowledgeTarget(params.bot, {
            projectId: params.project?.id ?? params.session.projectId ?? undefined,
          });
          const hybridHits = await this.ctx.services.knowledgeIndex.hybridSearch(
            params.searchQueryText,
            target,
            {
              limit: CONSOLIDATOR_TOP_MATCHING_CARDS,
              docKinds: ["memory"],
            },
          );
          for (const hit of hybridHits) {
            const card = hit.chunkId ? cardByChunkId.get(hit.chunkId) : undefined;
            if (card && !seenMatched.has(card.relativePath)) {
              seenMatched.add(card.relativePath);
              matchedCards.push(card);
            }
          }
        } catch {
          // Fall back to direct BM25 below
        }
      }

      if (matchedCards.length === 0) {
        const docs: KnowledgeSearchDocument[] = visibleCards.map((card) => ({
          kind: "memory",
          name: `${card.scope}:${card.scope === "pack" && card.scopeId ? `${card.scopeId}:` : ""}${card.category}/${card.key}`,
          source: card.scope,
          path: card.relativePath,
          description: card.summary,
          body: card.content,
          ...(card.triggers ? { triggers: card.triggers } : {}),
        }));
        const hits = searchKnowledgeIndex(params.searchQueryText, docs, {
          limit: CONSOLIDATOR_TOP_MATCHING_CARDS,
        });
        for (const hit of hits) {
          const card = cardByDocName.get(hit.name);
          if (card && !seenMatched.has(card.relativePath)) {
            seenMatched.add(card.relativePath);
            matchedCards.push(card);
          }
        }
      }
    }

    const relevantBoards = this.ctx.services.stateBoards
      ? this.ctx.services.stateBoards.selectRelevantBoardsForSession(
          params.session,
          params.searchQueryText || params.evidenceText.slice(0, 600),
          { maxBoards: 3 },
        )
      : [];

    const availableScopes: string[] = ["global"];
    if (projectSlug) availableScopes.push(`project (${params.project!.name})`);
    if (packSlugs.length > 0) availableScopes.push(`pack (${packSlugs.join(", ")})`);
    if (botSlug) availableScopes.push(`bot (${params.bot!.name})`);

    const systemPrompt = [
      "You are a read-only Diff-First State Memory Consolidator.",
      "Do NOT run tools, do NOT edit files, and do NOT summarize chronological work logs or single-task progress.",
      'Default to {"ops":[]} (NOOP).',
      `Emit at most ${this.config.maxOpsPerRun} ops ONLY for durable current truth (preference, env, map, pitfall, decision), zero-churn corroboration ("corroborate"), volatile status trackers ("upsert_state_board"), or reusable multi-step procedures ("emit_skill_seed").`,
      "Prefer \"corroborate\" instead of rewriting an existing card whose core fact is already accurate.",
      "Route volatile release trackers, active sprint status, or in-flight checklists to \"upsert_state_board\" (NEVER churn durable Git memory cards for ephemeral status).",
      "Use \"emit_skill_seed\" (at most 2 per run) ONLY when a turn demonstrated a concrete, reusable multi-step troubleshooting or engineering workflow with verification.",
      "NEVER include secrets, API keys, tokens, cookies, passwords, or private credentials.",
      "NEVER upsert or update a pitfall card that encodes transient tool, sandbox, or policy rejections (e.g. readonly_root_write_denied, READONLY_ROOT_FORBIDDEN, permission check failed for unsandboxed, user denied permission) as permanent 'forbid running X' or 'ask user to run in local terminal' restrictions.",
      "Declarative permissions, read-only roots, and guardrails belong in profile.json / INVARIANTS.md, never auto-generated from error_recovery into L4 memory.",
      "Keep each card body concise (<= 2048 UTF-8 bytes) and summary <= 160 chars.",
      `Allowed scopes for this session: ${availableScopes.join(", ")}.`,
      "Output ONLY strict JSON (no prose outside JSON) matching this schema:",
      '{"ops":[{"op":"upsert"|"update"|"corroborate"|"delete"|"propose_promote"|"upsert_state_board"|"emit_skill_seed","scope":"global"|"project"|"pack"|"bot","packId":"optional pack slug","category":"preference"|"env"|"map"|"pitfall"|"decision","key":"slug-key","summary":"<=160 chars","content":"<=2048B markdown","confidence":0.85,"entities":["entity-slug"],"supersedes":["old-key"],"ttlDays":null,"targetKind":"skill"|"invariant","title":"optional title","problem":"for emit_skill_seed","steps":["step 1"],"verification":"for emit_skill_seed","domainTags":["tag"],"reason":"optional reason"}]}',
    ].join("\n");

    const promptSections: string[] = [
      `Trigger reason: ${params.triggerReason}`,
      "",
      "## Current Active Memory Index",
      compiledIndex.section || "(no active memory cards yet)",
      "",
    ];

    if (matchedCards.length > 0) {
      promptSections.push("## Top Matching Existing Memory Cards (Full Text)");
      for (const card of matchedCards) {
        promptSections.push(
          `### [${card.scope}:${card.scope === "pack" && card.scopeId ? `${card.scopeId}:` : ""}${card.category}/${card.key}] (${card.summary})`,
          card.content,
          "",
        );
      }
    }

    if (relevantBoards.length > 0) {
      promptSections.push("## Relevant Active Live State Boards");
      for (const board of relevantBoards) {
        const bScope = board.scope === "global" ? "global" : `${board.scope}:${board.scopeId}`;
        promptSections.push(`### [${bScope}/${board.key}] (${board.summary})`, board.content, "");
      }
    }

    promptSections.push("## Turn Evidence (Redacted)", params.evidenceText);

    return {
      systemPrompt,
      userPrompt: promptSections.join("\n"),
    };
  }

  private snapshotVisibleCardFingerprints(
    bot: BotRecord | null,
    project: ProjectRecord | null,
    packSlugs: readonly string[],
  ): Map<string, string> {
    const snapshot = new Map<string, string>();
    const botSlug = bot?.slug ?? null;
    const projectSlug = project ? toProjectSlug(project.name) : null;

    const cards: MemoryCardDetail[] = [];
    if (botSlug) {
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "bot",
          botSlug,
          includeExpired: true,
        }),
      );
    }
    if (projectSlug) {
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "project",
          projectSlug,
          includeExpired: true,
        }),
      );
    }
    if (packSlugs.length > 0) {
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "pack",
          packSlugs,
          includeExpired: true,
        }),
      );
    }
    cards.push(
      ...this.ctx.knowledge.memory.listCards({
        scope: "global",
        includeExpired: true,
      }),
    );

    for (const card of cards) {
      const fp = computeMemoryCardFingerprint(card);
      if (fp) {
        const scopeKey = card.scope === "pack" ? `pack:${card.scopeId ?? ""}` : card.scope;
        snapshot.set(`${scopeKey}/${card.category}/${card.key}`, fp);
      }
    }
    return snapshot;
  }

  private async runEphemeralConsolidatorTurn(params: {
    target: { node: NodeRecord; provider: string; model: string; cwd: string };
    sessionId: string;
    systemPrompt: string;
    userPrompt: string;
  }): Promise<string> {
    const runId = `ephem_mem_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const ephemeralSessionId = `ephem_mem_${params.sessionId}_${runId.slice(-6)}`;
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
              reason: "memory_consolidation_timeout",
            },
            "control",
          );
        }
        reject(new Error(`Memory consolidation timed out after ${timeoutMs}ms`));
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

  private hasDuplicatePromoteDraft(
    card: MemoryCardDetail,
    targetKind: "skill" | "invariant",
    candidateTitle: string,
    candidateContentMd: string,
    existingDrafts: readonly SkillDraft[],
    sessionId: string,
  ): boolean {
    const normalizedCandidateTitle = normalizeTitleSlug(candidateTitle);
    const cardRefMarker = `${card.scope}${card.scopeId ? `:${card.scopeId}` : ""}/${card.category}/${card.key}`;
    const invIdMatch = /^-\s+\[([a-z0-9_-]+)\]/im.exec(candidateContentMd);
    const candidateInvId = invIdMatch?.[1]?.toLowerCase() ?? null;

    for (const draft of existingDrafts) {
      if (
        draft.status !== "proposed" &&
        draft.status !== "approved" &&
        draft.status !== "applied" &&
        draft.status !== "rejected"
      ) {
        continue;
      }
      if (draft.kind !== targetKind) continue;

      if (
        normalizedCandidateTitle &&
        normalizeTitleSlug(draft.title) === normalizedCandidateTitle
      ) {
        return true;
      }
      if (draft.contentMd.includes(cardRefMarker)) {
        return true;
      }
      if (candidateInvId && draft.contentMd.toLowerCase().includes(`[${candidateInvId}]`)) {
        return true;
      }
    }

    const match = findSimilarSkillOrDraft(
      {
        symptom: card.summary,
        rootCause: card.key,
        fix: card.content.slice(0, 240),
        sourceSessionId: sessionId,
        suggestedSkillName: normalizedCandidateTitle || undefined,
      },
      [],
      existingDrafts.filter(
        (d) =>
          d.status === "proposed" ||
          d.status === "approved" ||
          d.status === "applied" ||
          d.status === "rejected",
      ),
    );
    return match?.kind === "pending_draft";
  }

  /**
   * Executes a single Diff-First background memory consolidation run for a session.
   * Never throws for operational failures (offline node, timeout, malformed JSON, quota/secret errors);
   * records run outcome cleanly in SQLite `memory_consolidation_runs`.
   * Throws `GuardrailError` only for invalid direct API preconditions (`SESSION_NOT_FOUND`, `FORBIDDEN_BY_L0_POLICY`).
   */
  public async consolidateSession(params: {
    sessionId: string;
    triggerReason: string;
    turnIndex?: number;
    continuityBrief?: string;
    manual?: boolean;
  }): Promise<EnrichedMemoryConsolidationRun> {
    const startedAt = Date.now();
    const session = this.ctx.orchestrator.getSession(params.sessionId);
    if (!session) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    }

    if (session.id.startsWith("ephem_")) {
      throw new GuardrailError(
        "FORBIDDEN_BY_L0_POLICY",
        "Cannot consolidate ephemeral internal sessions.",
      );
    }

    const effPerm = this.ctx.orchestrator.getSessionEffectivePermission(session.id);
    const isReadOnlyOrNonOwner = this.ctx.orchestrator.isReadOnlyOrNonOwnerSession(session.id);
    if (effPerm === "L0" || isReadOnlyOrNonOwner) {
      throw new GuardrailError(
        "FORBIDDEN_BY_L0_POLICY",
        "L0 / read-only / non-owner sessions cannot trigger memory consolidation.",
      );
    }

    if (this.inFlightSessions.has(session.id)) {
      const existing = this.ctx.orchestrator.recordMemoryConsolidationRun({
        sessionId: session.id,
        botId: session.botId,
        projectId: session.projectId,
        triggerReason: params.triggerReason,
        status: "skipped",
        ops: [],
        errorMessage: "skipped_in_flight: consolidation already running for this session",
        durationMs: Date.now() - startedAt,
      });
      return {
        ...existing,
        detailStatus: deriveConsolidationDetailStatus(existing),
      };
    }

    this.inFlightSessions.add(session.id);
    try {
      const bot = this.ctx.orchestrator.getBot(session.botId);
      const effectiveProjectId = session.projectId ?? bot?.defaultProjectId ?? null;
      const project = effectiveProjectId
        ? this.ctx.orchestrator.getProject(effectiveProjectId)
        : null;
      const packSlugs = [
        ...new Set(
          (bot?.skillPacks ?? [])
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p) => toBotSlug(p)),
        ),
      ];
      const packSlugSet = new Set(packSlugs);

      const target = this.resolveExecutionTarget(session, bot);
      if (!target) {
        const rec = this.ctx.orchestrator.recordMemoryConsolidationRun({
          sessionId: session.id,
          botId: session.botId,
          projectId: effectiveProjectId,
          triggerReason: params.triggerReason,
          status: "skipped",
          ops: [],
          errorMessage: "skipped_offline: no online node available for configured consolidator provider",
          durationMs: Date.now() - startedAt,
        });
        return {
          ...rec,
          detailStatus: "skipped_offline",
        };
      }

      const { evidenceText, searchQueryText } = this.buildTurnEvidence({
        session,
        turnIndex: params.turnIndex,
        continuityBrief: params.continuityBrief,
        triggerReason: params.triggerReason,
      });
      const cardSnapshot = this.snapshotVisibleCardFingerprints(bot, project, packSlugs);
      const { systemPrompt, userPrompt } = await this.collectVisibleCardsAndPrompt({
        session,
        bot,
        project,
        packSlugs,
        triggerReason: params.triggerReason,
        evidenceText,
        searchQueryText,
      });

      let rawOutput: string;
      try {
        rawOutput = await this.runEphemeralConsolidatorTurn({
          target,
          sessionId: session.id,
          systemPrompt,
          userPrompt,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = /timed out/i.test(msg);
        const rec = this.ctx.orchestrator.recordMemoryConsolidationRun({
          sessionId: session.id,
          botId: session.botId,
          projectId: effectiveProjectId,
          triggerReason: params.triggerReason,
          status: "failed",
          ops: [],
          errorMessage: isTimeout ? `timeout: ${redactSecrets(msg)}` : redactSecrets(msg),
          durationMs: Date.now() - startedAt,
        });
        return {
          ...rec,
          detailStatus: isTimeout ? "timeout" : "error",
        };
      }

      let plan: ConsolidatorPlan;
      try {
        plan = parseConsolidationPlanText(rawOutput);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const rec = this.ctx.orchestrator.recordMemoryConsolidationRun({
          sessionId: session.id,
          botId: session.botId,
          projectId: effectiveProjectId,
          triggerReason: params.triggerReason,
          status: "failed",
          ops: [],
          errorMessage: `invalid_plan: ${redactSecrets(msg).slice(0, 300)}`,
          durationMs: Date.now() - startedAt,
        });
        return {
          ...rec,
          detailStatus: "error",
        };
      }

      const boundedOps = plan.ops.slice(0, this.config.maxOpsPerRun);
      if (boundedOps.length === 0) {
        const rec = this.ctx.orchestrator.recordMemoryConsolidationRun({
          sessionId: session.id,
          botId: session.botId,
          projectId: effectiveProjectId,
          triggerReason: params.triggerReason,
          status: "noop",
          ops: [],
          durationMs: Date.now() - startedAt,
        });
        return {
          ...rec,
          detailStatus: "noop",
          opResults: [],
        };
      }

      const appliedPersistedOps: MemoryConsolidationOp[] = [];
      const opResults: MemoryConsolidationOpExecutionResult[] = [];
      const opErrors: string[] = [];
      let lastCommitOid: string | null = null;
      let emittedSkillSeeds = 0;
      const existingDrafts = this.ctx.orchestrator.listSkillDrafts();

      for (const op of boundedOps) {
        // ---- Skill Seed Capture (`emit_skill_seed`) ----
        if (op.op === "emit_skill_seed") {
          const cleanTitle = redactSecrets(op.title).trim();
          if (emittedSkillSeeds >= CONSOLIDATOR_MAX_SKILL_SEEDS_PER_RUN) {
            opResults.push({
              op: "emit_skill_seed",
              scope: op.scope ?? "bot",
              key: cleanTitle || "seed",
              outcome: "skipped_filtered",
              reason: `max_skill_seeds_per_run (${CONSOLIDATOR_MAX_SKILL_SEEDS_PER_RUN})`,
            });
            continue;
          }
          try {
            const dup = this.ctx.orchestrator.findDuplicateSkillSeed({
              sourceSession: session.id,
              title: cleanTitle,
            });
            if (dup) {
              opResults.push({
                op: "emit_skill_seed",
                scope: op.scope ?? "bot",
                key: cleanTitle,
                outcome: "skipped_duplicate",
                seedId: dup.id,
              });
              continue;
            }
            const safeProblem = redactSecrets(op.problem).trim();
            const safeSteps = op.steps.map((s) => redactSecrets(s).trim()).filter(Boolean);
            const safeVerification = redactSecrets(op.verification ?? "").trim();
            const safeTags = (op.domainTags ?? [])
              .map((t) => redactSecrets(t).trim().toLowerCase())
              .filter(Boolean);

            const seed = this.ctx.orchestrator.createSkillSeed({
              botId: session.botId,
              projectId: effectiveProjectId,
              scope: op.scope ?? "bot",
              domainTags: safeTags,
              title: cleanTitle,
              problem: safeProblem,
              steps: safeSteps,
              verification: safeVerification,
              sourceSession: session.id,
              turnIndex: params.turnIndex ?? session.turnCount,
            });
            emittedSkillSeeds += 1;
            appliedPersistedOps.push({
              op: "emit_skill_seed",
              scope: seed.scope,
              title: seed.title,
              problem: seed.problem,
              steps: seed.steps,
              verification: seed.verification,
              domainTags: seed.domainTags,
              ...(op.reason ? { reason: op.reason } : {}),
            });
            opResults.push({
              op: "emit_skill_seed",
              scope: seed.scope,
              key: seed.title,
              outcome: "applied",
              seedId: seed.id,
            });
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            opErrors.push(`emit_skill_seed ${cleanTitle}: ${msg}`);
            opResults.push({
              op: "emit_skill_seed",
              scope: op.scope ?? "bot",
              key: cleanTitle || "seed",
              outcome: "error",
              error: msg,
            });
          }
          continue;
        }

        // ---- Live State Board (`upsert_state_board`) ----
        if (op.op === "upsert_state_board") {
          try {
            let resolvedPackId: string | undefined;
            if (op.scope === "pack") {
              const candidatePack = (op.packId ?? op.scopeId)?.trim()
                ? toBotSlug((op.packId ?? op.scopeId)!.trim())
                : packSlugs.length === 1
                  ? packSlugs[0]
                  : undefined;
              if (!candidatePack || !packSlugSet.has(candidatePack)) {
                throw new Error(
                  `INVALID_MEMORY_SCOPE: bot ${session.botId} is not subscribed to pack "${op.packId ?? op.scopeId ?? ""}"`,
                );
              }
              resolvedPackId = candidatePack;
            }
            if (op.scope === "project" && !effectiveProjectId) {
              throw new Error(
                `INVALID_MEMORY_SCOPE: session ${session.id} has no bound projectId or bot defaultProjectId`,
              );
            }
            const board = this.ctx.services.stateBoards.upsertBoard({
              scope: op.scope,
              ...(op.scope === "project" ? { projectId: effectiveProjectId ?? undefined } : {}),
              ...(op.scope === "pack" ? { packId: resolvedPackId } : {}),
              ...(op.scope === "bot" ? { botId: session.botId } : {}),
              key: op.key,
              summary: op.summary,
              content: op.content,
              ttlDays: op.ttlDays ?? LIVE_STATE_BOARD_DEFAULT_TTL_DAYS,
              sourceSession: session.id,
            });
            appliedPersistedOps.push({
              op: "upsert_state_board",
              scope: board.scope,
              ...(board.scopeId ? { scopeId: board.scopeId } : {}),
              ...(resolvedPackId ? { packId: resolvedPackId } : {}),
              key: board.key,
              summary: board.summary,
              content: board.content,
              ttlDays: board.ttlDays,
              ...(op.reason ? { reason: op.reason } : {}),
            });
            opResults.push({
              op: "upsert_state_board",
              scope: board.scope,
              key: board.key,
              outcome: "applied",
              boardId: board.id,
            });
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            opErrors.push(`upsert_state_board ${op.scope}/${op.key}: ${msg}`);
            opResults.push({
              op: "upsert_state_board",
              scope: op.scope,
              key: op.key,
              outcome: "error",
              error: msg,
            });
          }
          continue;
        }

        const normalizedKind: MemoryConsolidationOpExecutionResult["op"] =
          op.op === "promote" ? "propose_promote" : op.op;

        if (op.scope === "project" && !effectiveProjectId) {
          const errMsg = `INVALID_MEMORY_SCOPE: session ${session.id} has no bound projectId or bot defaultProjectId`;
          opErrors.push(`${op.op} ${op.scope}/${op.category}/${op.key}: ${errMsg}`);
          opResults.push({
            op: normalizedKind,
            scope: op.scope,
            category: op.category,
            key: op.key,
            outcome: "error",
            error: errMsg,
          });
          continue;
        }
        let resolvedPackId: string | undefined;
        if (op.scope === "pack") {
          const candidatePack = op.packId?.trim()
            ? toBotSlug(op.packId.trim())
            : packSlugs.length === 1
              ? packSlugs[0]
              : undefined;
          if (!candidatePack || !packSlugSet.has(candidatePack)) {
            const errMsg = `INVALID_MEMORY_SCOPE: bot ${session.botId} is not subscribed to pack "${op.packId ?? ""}"`;
            opErrors.push(`${op.op} ${op.scope}/${op.category}/${op.key}: ${errMsg}`);
            opResults.push({
              op: normalizedKind,
              scope: op.scope,
              category: op.category,
              key: op.key,
              outcome: "error",
              error: errMsg,
            });
            continue;
          }
          resolvedPackId = candidatePack;
        }
        if (op.scope === "bot" && !session.botId) {
          const errMsg = `INVALID_MEMORY_SCOPE: session ${session.id} has no bound botId`;
          opErrors.push(`${op.op} ${op.scope}/${op.category}/${op.key}: ${errMsg}`);
          opResults.push({
            op: normalizedKind,
            scope: op.scope,
            category: op.category,
            key: op.key,
            outcome: "error",
            error: errMsg,
          });
          continue;
        }

        const projectId = op.scope === "project" ? (effectiveProjectId ?? undefined) : undefined;
        const packId = op.scope === "pack" ? resolvedPackId : undefined;
        const botId = op.scope === "bot" ? session.botId : undefined;
        const snapshotScopeKey = op.scope === "pack" ? `pack:${packId ?? ""}` : op.scope;

        try {
          if (op.op === "corroborate") {
            const corRes = await this.ctx.services.memory.corroborateCard({
              scope: op.scope,
              category: op.category,
              key: op.key,
              projectId,
              packId,
              botId,
              sessionId: session.id,
              turnIndex: params.turnIndex ?? session.turnCount,
            });
            if (!corRes.changed) {
              opResults.push({
                op: "corroborate",
                scope: op.scope,
                category: op.category,
                key: op.key,
                outcome: "skipped_duplicate",
              });
              continue;
            }
            const snapshotKey = `${snapshotScopeKey}/${op.category}/${op.key}`;
            const newFp = computeMemoryCardFingerprint(corRes.card);
            if (newFp) cardSnapshot.set(snapshotKey, newFp);
            lastCommitOid = corRes.commitOid;
            appliedPersistedOps.push({
              op: "corroborate",
              scope: op.scope,
              ...(packId ? { packId } : {}),
              category: op.category,
              key: op.key,
              ...(op.reason ? { reason: op.reason } : {}),
            });
            opResults.push({
              op: "corroborate",
              scope: op.scope,
              category: op.category,
              key: op.key,
              outcome: "applied",
              commitOid: corRes.commitOid,
            });
          } else if (op.op === "upsert" || op.op === "update") {
            const existingCard = this.ctx.services.memory.readCard({
              scope: op.scope,
              category: op.category,
              key: op.key,
              projectId,
              packId,
              botId,
              recordHit: false,
            });
            const isUpdate = op.op === "update" || existingCard !== null;

            // 1. Deterministic anti-self-poisoning filter: never persist policy-denial self-ban pitfalls
            const selfBanReason = detectPolicyDenialSelfBanOp(op, existingCard);
            if (selfBanReason) {
              opResults.push({
                op: isUpdate ? "update" : "upsert",
                scope: op.scope,
                category: op.category,
                key: op.key,
                outcome: "skipped_filtered",
                reason: selfBanReason,
              });
              continue;
            }

            // 2. Optimistic concurrency / stale-overwrite guard: skip if target card was modified concurrently
            const snapshotKey = `${snapshotScopeKey}/${op.category}/${op.key}`;
            const expectedFingerprint = cardSnapshot.get(snapshotKey) ?? null;
            const currentFingerprint = computeMemoryCardFingerprint(existingCard);
            if (currentFingerprint !== expectedFingerprint) {
              opResults.push({
                op: isUpdate ? "update" : "upsert",
                scope: op.scope,
                category: op.category,
                key: op.key,
                outcome: "skipped_stale",
                reason: "concurrent_modification",
              });
              continue;
            }

            const resolvedSummary = op.summary ?? existingCard?.summary;
            const resolvedContent = op.content ?? existingCard?.content;
            if (!resolvedSummary || !resolvedContent) {
              throw new Error(
                `update requires summary and content when card ${op.scope}/${op.category}/${op.key} does not exist`,
              );
            }
            const resolvedTtl =
              op.ttlDays !== undefined ? op.ttlDays : (existingCard?.ttlDays ?? null);
            const resolvedPinned =
              op.pinned !== undefined ? op.pinned : existingCard?.pinned;
            const resolvedTriggers =
              op.triggers !== undefined ? op.triggers : existingCard?.triggers;
            const resolvedPathGlobs =
              op.pathGlobs !== undefined ? op.pathGlobs : existingCard?.pathGlobs;
            const resolvedStageTags =
              op.stageTags !== undefined ? op.stageTags : existingCard?.stageTags;
            const resolvedEntities =
              op.entities !== undefined ? op.entities : existingCard?.entities;
            const resolvedSupersedes =
              op.supersedes !== undefined ? op.supersedes : existingCard?.supersedes;
            const resolvedConfidence =
              op.confidence !== undefined ? op.confidence : existingCard?.confidence;
            const resolvedEvidence =
              op.evidence !== undefined ? op.evidence : existingCard?.evidence;

            // 3. Anti-Churn Semantic Guard: if updating an existing card with similarity >= 0.94
            //    and zero structural metadata changes, downgrade to zero-churn `corroborate`!
            if (existingCard) {
              const metadataChanged = hasStructuralCardMetadataChanged(existingCard, {
                ttlDays: resolvedTtl,
                pinned: resolvedPinned,
                triggers: resolvedTriggers,
                pathGlobs: resolvedPathGlobs,
                stageTags: resolvedStageTags,
                entities: resolvedEntities,
                supersedes: resolvedSupersedes,
              });
              if (!metadataChanged) {
                const sim = computeBilingualTokenSimilarity(
                  `${existingCard.summary}\n${existingCard.content}`,
                  `${resolvedSummary}\n${resolvedContent}`,
                );
                if (sim >= CONSOLIDATOR_ANTI_CHURN_SIMILARITY_THRESHOLD) {
                  const corRes = await this.ctx.services.memory.corroborateCard({
                    scope: op.scope,
                    category: op.category,
                    key: op.key,
                    projectId,
                    packId,
                    botId,
                    sessionId: session.id,
                    turnIndex: params.turnIndex ?? session.turnCount,
                  });
                  if (!corRes.changed) {
                    opResults.push({
                      op: "corroborate",
                      scope: op.scope,
                      category: op.category,
                      key: op.key,
                      outcome: "skipped_duplicate",
                      downgradedFrom: op.op,
                      reason: `anti_churn_similarity(${sim.toFixed(2)})`,
                    });
                    continue;
                  }
                  const newFp = computeMemoryCardFingerprint(corRes.card);
                  if (newFp) cardSnapshot.set(snapshotKey, newFp);
                  lastCommitOid = corRes.commitOid;
                  appliedPersistedOps.push({
                    op: "corroborate",
                    scope: op.scope,
                    ...(packId ? { packId } : {}),
                    category: op.category,
                    key: op.key,
                    reason: `anti_churn_downgrade(${sim.toFixed(2)})`,
                  });
                  opResults.push({
                    op: "corroborate",
                    scope: op.scope,
                    category: op.category,
                    key: op.key,
                    outcome: "applied",
                    commitOid: corRes.commitOid,
                    downgradedFrom: op.op,
                    reason: `anti_churn_similarity(${sim.toFixed(2)})`,
                  });
                  continue;
                }
              }
            }

            const commitVerb = op.op === "update" ? "update" : "upsert";
            const upsertRes = await this.ctx.services.memory.upsertCard({
              scope: op.scope,
              projectId,
              packId,
              botId,
              category: op.category,
              key: op.key,
              summary: resolvedSummary,
              content: resolvedContent,
              ttlDays: resolvedTtl,
              ...(resolvedPinned !== undefined ? { pinned: resolvedPinned } : {}),
              ...(resolvedTriggers !== undefined ? { triggers: resolvedTriggers } : {}),
              ...(resolvedPathGlobs !== undefined ? { pathGlobs: resolvedPathGlobs } : {}),
              ...(resolvedStageTags !== undefined ? { stageTags: resolvedStageTags } : {}),
              ...(resolvedConfidence !== undefined ? { confidence: resolvedConfidence } : {}),
              ...(resolvedEntities !== undefined ? { entities: resolvedEntities } : {}),
              ...(resolvedEvidence !== undefined ? { evidence: resolvedEvidence } : {}),
              ...(resolvedSupersedes !== undefined ? { supersedes: resolvedSupersedes } : {}),
              sourceSession: session.id,
              commitMessage: `memory(consolidate): ${commitVerb} ${op.scope}/${op.category}/${op.key} [${session.id}]`,
            });
            const newFingerprint = computeMemoryCardFingerprint(upsertRes.card);
            if (newFingerprint) {
              cardSnapshot.set(snapshotKey, newFingerprint);
            }
            lastCommitOid = upsertRes.commitOid;
            appliedPersistedOps.push({
              op: "upsert",
              scope: op.scope,
              ...(packId ? { packId } : {}),
              category: op.category,
              key: op.key,
              summary: upsertRes.card.summary,
              content: upsertRes.card.content,
              ttlDays: upsertRes.card.ttlDays,
              reason: isUpdate ? formatUpdateReason(op.reason) : op.reason,
            });
            opResults.push({
              op: isUpdate ? "update" : "upsert",
              scope: op.scope,
              category: op.category,
              key: op.key,
              outcome: "applied",
              commitOid: upsertRes.commitOid,
            });
          } else if (op.op === "delete") {
            const snapshotKey = `${snapshotScopeKey}/${op.category}/${op.key}`;
            const expectedFingerprint = cardSnapshot.get(snapshotKey) ?? null;
            const existingCard = this.ctx.services.memory.readCard({
              scope: op.scope,
              category: op.category,
              key: op.key,
              projectId,
              packId,
              botId,
              recordHit: false,
            });
            const currentFingerprint = computeMemoryCardFingerprint(existingCard);
            if (currentFingerprint !== expectedFingerprint) {
              opResults.push({
                op: "delete",
                scope: op.scope,
                category: op.category,
                key: op.key,
                outcome: "skipped_stale",
                reason: "concurrent_modification",
              });
              continue;
            }
            const reason = op.reason?.trim() || "consolidator_cleanup";
            const delRes = await this.ctx.services.memory.deleteCard({
              scope: op.scope,
              projectId,
              packId,
              botId,
              category: op.category,
              key: op.key,
              reason,
            });
            cardSnapshot.delete(snapshotKey);
            lastCommitOid = delRes.commitOid;
            appliedPersistedOps.push({
              op: "delete",
              scope: op.scope,
              ...(packId ? { packId } : {}),
              category: op.category,
              key: op.key,
              reason,
            });
            opResults.push({
              op: "delete",
              scope: op.scope,
              category: op.category,
              key: op.key,
              outcome: "applied",
              commitOid: delRes.commitOid,
            });
          } else if (op.op === "propose_promote" || op.op === "promote") {
            const card = this.ctx.services.memory.readCard({
              scope: op.scope,
              projectId,
              packId,
              botId,
              category: op.category,
              key: op.key,
              recordHit: false,
            });
            if (!card) {
              throw new Error(
                `MEMORY_CARD_NOT_FOUND: ${op.scope}/${op.category}/${op.key}`,
              );
            }
            const candidate = buildMemoryPromoteDraftContent(card, op.targetKind, {
              title: op.title,
            });
            if (
              this.hasDuplicatePromoteDraft(
                card,
                op.targetKind,
                candidate.title,
                candidate.contentMd,
                existingDrafts,
                session.id,
              )
            ) {
              opResults.push({
                op: "propose_promote",
                scope: op.scope,
                category: op.category,
                key: op.key,
                outcome: "skipped_duplicate",
              });
              continue;
            }
            const promoted = this.ctx.services.memory.promoteCardToDraft({
              scope: op.scope,
              projectId,
              packId,
              botId,
              category: op.category,
              key: op.key,
              targetKind: op.targetKind,
              title: op.title,
              sourceSession: session.id,
            });
            existingDrafts.push(promoted.draft);
            appliedPersistedOps.push({
              op: "promote",
              scope: op.scope,
              ...(packId ? { packId } : {}),
              category: op.category,
              key: op.key,
              targetKind: op.targetKind,
              ...(op.title ? { title: op.title } : {}),
              ...(op.reason ? { reason: op.reason } : {}),
            });
            opResults.push({
              op: "propose_promote",
              scope: op.scope,
              category: op.category,
              key: op.key,
              outcome: "applied",
              draftId: promoted.draft.id,
            });
          }
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          opErrors.push(`${op.op} ${op.scope}/${op.category}/${op.key}: ${msg}`);
          opResults.push({
            op: normalizedKind,
            scope: op.scope,
            category: op.category,
            key: op.key,
            outcome: "error",
            error: msg,
          });
        }
      }

      let status: MemoryConsolidationRunStatus;
      let detailStatus: MemoryConsolidationDetailStatus;
      let errorMessage: string | null = null;

      if (appliedPersistedOps.length > 0 && opErrors.length === 0) {
        status = "succeeded";
        detailStatus = "applied";
      } else if (appliedPersistedOps.length > 0 && opErrors.length > 0) {
        status = "succeeded";
        detailStatus = "partial";
        errorMessage = `partial: ${opErrors.join("; ")}`.slice(0, 600);
      } else if (opErrors.length > 0) {
        status = "failed";
        detailStatus = "error";
        errorMessage = opErrors.join("; ").slice(0, 600);
      } else {
        // All ops were skipped duplicates (no state changes performed)
        status = "noop";
        detailStatus = "noop";
      }

      const rec = this.ctx.orchestrator.recordMemoryConsolidationRun({
        sessionId: session.id,
        botId: session.botId,
        projectId: effectiveProjectId,
        triggerReason: params.triggerReason,
        status,
        ops: appliedPersistedOps,
        commitOid: lastCommitOid,
        errorMessage,
        durationMs: Date.now() - startedAt,
      });

      return {
        ...rec,
        detailStatus,
        opResults,
      };
    } finally {
      this.inFlightSessions.delete(session.id);
      const queuedRollover = this.pendingRolloverConsolidations.get(session.id);
      if (queuedRollover) {
        this.pendingRolloverConsolidations.delete(session.id);
        setImmediate(() => {
          void this.consolidateSession({
            sessionId: session.id,
            triggerReason: "rollover_or_deep_turn",
            ...(queuedRollover.continuityBrief !== undefined
              ? { continuityBrief: queuedRollover.continuityBrief }
              : {}),
          }).catch(() => undefined);
        });
      }
    }
  }

  /**
   * Lists recent consolidation runs and aggregates 7-day telemetry KPIs.
   */
  public listConsolidations(opts?: {
    limit?: number;
    sessionId?: string;
    windowMs?: number;
  }): MemoryConsolidationsListResponse {
    const limit = Math.max(1, Math.min(200, Math.trunc(opts?.limit ?? 30)));
    const sessionId = opts?.sessionId?.trim() || undefined;
    const rawRuns = this.ctx.orchestrator.listMemoryConsolidationRuns({
      ...(sessionId ? { sessionId } : {}),
      limit,
    });
    const runs: EnrichedMemoryConsolidationRun[] = rawRuns.map((run) => ({
      ...run,
      detailStatus: deriveConsolidationDetailStatus(run),
    }));

    const windowRuns = this.ctx.orchestrator.listMemoryConsolidationRuns({
      ...(sessionId ? { sessionId } : {}),
      limit: 200,
    });
    const nowMs = this.nowFn().getTime();
    const cutoffMs = nowMs - (opts?.windowMs ?? CONSOLIDATOR_SUMMARY_WINDOW_MS);
    const recentWindowRuns = windowRuns.filter((r) => r.createdAt >= cutoffMs);

    let noopRuns = 0;
    let appliedRuns = 0;
    let errorRuns = 0;
    const opsByType: MemoryConsolidationOpsByType = {
      upsert: 0,
      update: 0,
      corroborate: 0,
      upsert_state_board: 0,
      emit_skill_seed: 0,
      delete: 0,
      propose_promote: 0,
    };

    for (const run of recentWindowRuns) {
      if (run.status === "noop") noopRuns += 1;
      else if (run.status === "succeeded") appliedRuns += 1;
      else if (run.status === "failed") errorRuns += 1;

      for (const op of run.ops) {
        if (op.op === "upsert") {
          if (op.reason?.startsWith(UPDATE_REASON_PREFIX)) {
            opsByType.update += 1;
          } else {
            opsByType.upsert += 1;
          }
        } else if (op.op === "corroborate") {
          opsByType.corroborate += 1;
        } else if (op.op === "upsert_state_board") {
          opsByType.upsert_state_board += 1;
        } else if (op.op === "emit_skill_seed") {
          opsByType.emit_skill_seed += 1;
        } else if (op.op === "delete") {
          opsByType.delete += 1;
        } else if (op.op === "promote") {
          opsByType.propose_promote += 1;
        }
      }
    }

    const totalRuns = recentWindowRuns.length;
    const noopRate = totalRuns > 0 ? Number((noopRuns / totalRuns).toFixed(4)) : 0;
    const totalOps =
      opsByType.upsert +
      opsByType.update +
      opsByType.corroborate +
      opsByType.upsert_state_board +
      opsByType.emit_skill_seed +
      opsByType.delete +
      opsByType.propose_promote;

    return {
      runs,
      summary: {
        totalRuns,
        noopRuns,
        appliedRuns,
        errorRuns,
        noopRate,
        totalOps,
        opsByType,
      },
    };
  }

  /**
   * Anti-Entropy Memory GC across all scopes (`global`, `projects/*`, `bots/*`):
   * 1. Removes expired TTL cards (`isExpired === true`) with isolated Git commits and removes stale stats rows.
   * 2. Flags zero-hit stale cards (`hitCount === 0` and `verifiedAt > 60d`) idempotently in `memory_card_stats`.
   * 3. Surfaces mature `pitfall` cards (`hitCount >= 3`, not yet promoted) as promotion candidates.
   */
  public async runMemoryGc(opts?: { dryRun?: boolean; now?: Date }): Promise<MemoryGcResult> {
    const dryRun = opts?.dryRun === true;
    const now = opts?.now ?? this.nowFn();
    const nowMs = now.getTime();
    const nowUtcDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

    const allCards = this.ctx.knowledge.memory.listCards({
      scope: "all",
      includeExpired: true,
      now,
    });
    const allStats = this.ctx.orchestrator.listMemoryCardStats();
    const statsByKey = new Map(allStats.map((s) => [s.cardKey, s]));
    const projectsBySlug = new Map<string, ProjectRecord>();
    for (const p of this.ctx.orchestrator.listProjects()) {
      const slug = toProjectSlug(p.name);
      if (!projectsBySlug.has(slug)) projectsBySlug.set(slug, p);
    }
    const botsBySlug = new Map<string, BotRecord>();
    for (const b of this.ctx.orchestrator.listBots()) {
      botsBySlug.set(b.slug, b);
    }
    const existingDrafts = this.ctx.orchestrator.listSkillDrafts();

    const expiredRemoved: MemoryGcExpiredItem[] = [];
    const staleFlagged: MemoryGcStaleItem[] = [];
    const promotionCandidates: MemoryGcPromotionCandidate[] = [];
    const commitOids: string[] = [];
    const liveCardKeys = new Set<string>();

    const mapPublicScope = (card: MemoryCardDetail): { scopeId: string | null; scopeLabel: string } => {
      if (card.scope === "project" && card.scopeId) {
        const proj = projectsBySlug.get(card.scopeId);
        return { scopeId: proj?.id ?? card.scopeId, scopeLabel: proj?.name ?? card.scopeId };
      }
      if (card.scope === "pack" && card.scopeId) {
        return { scopeId: card.scopeId, scopeLabel: card.scopeId };
      }
      if (card.scope === "bot" && card.scopeId) {
        const bot = botsBySlug.get(card.scopeId);
        return { scopeId: bot?.slug ?? card.scopeId, scopeLabel: bot?.name ?? card.scopeId };
      }
      return { scopeId: null, scopeLabel: "global" };
    };

    for (const card of allCards) {
      const statKey = buildMemoryCardStatKey(card.scope, card.scopeId, card.category, card.key);
      const stat = statsByKey.get(statKey);
      const hitCount = stat?.hitCount ?? 0;
      const pubScope = mapPublicScope(card);

      if (card.isExpired) {
        expiredRemoved.push({
          scope: card.scope,
          scopeId: pubScope.scopeId,
          category: card.category,
          key: card.key,
          relativePath: card.relativePath,
          expiresAt: card.expiresAt,
        });
        if (!dryRun) {
          const delRes = await this.ctx.knowledge.memory.deleteCard({
            scope: card.scope,
            scopeSlug: card.scopeId,
            category: card.category,
            key: card.key,
            reason: `memory(gc): remove expired ${card.scope}/${card.category}/${card.key}`,
          });
          commitOids.push(delRes.commitOid);
          this.ctx.orchestrator.deleteMemoryCardStat({
            scope: card.scope,
            scopeId: card.scopeId,
            category: card.category,
            key: card.key,
          });
          this.ctx.services.globalSearchCache?.invalidateMemory();
        }
        continue;
      }

      liveCardKeys.add(statKey);

      if (hitCount === 0 && card.isStale) {
        const verifiedMs = parseIsoUtcDayMs(card.verifiedAt) ?? nowUtcDayMs;
        const ageDays = Math.max(0, Math.floor((nowUtcDayMs - verifiedMs) / 86_400_000));
        const alreadyFlagged = Boolean(stat?.staleFlaggedAt);
        staleFlagged.push({
          scope: card.scope,
          scopeId: pubScope.scopeId,
          category: card.category,
          key: card.key,
          verifiedAt: card.verifiedAt,
          ageDays,
          alreadyFlagged,
        });
        if (!dryRun && !alreadyFlagged) {
          this.ctx.orchestrator.flagMemoryCardStale({
            scope: card.scope,
            scopeId: card.scopeId,
            category: card.category,
            key: card.key,
            now: nowMs,
          });
        }
      }

      if (
        card.category === "pitfall" &&
        hitCount >= CONSOLIDATOR_PROMOTION_CANDIDATE_MIN_HITS &&
        !this.isCardAlreadyPromoted(card, pubScope.scopeId, existingDrafts)
      ) {
        promotionCandidates.push({
          scope: card.scope,
          scopeId: pubScope.scopeId,
          scopeLabel: pubScope.scopeLabel,
          category: card.category,
          key: card.key,
          summary: card.summary,
          hitCount,
        });
      }
    }

    // Remove orphaned stats rows whose cards no longer exist on disk
    if (!dryRun) {
      for (const stat of allStats) {
        if (!liveCardKeys.has(stat.cardKey)) {
          this.ctx.orchestrator.deleteMemoryCardStat({
            scope: stat.scope,
            scopeId: stat.scopeId || null,
            category: stat.category,
            key: stat.key,
          });
        }
      }
    }

    // Prune expired volatile Live State Boards (zero Git churn)
    let expiredStateBoardsRemoved = 0;
    if (dryRun) {
      const allBoards = this.ctx.orchestrator.listLiveStateBoards({
        includeExpired: true,
        now: nowMs,
      });
      expiredStateBoardsRemoved = allBoards.filter((b) => b.expiresAt <= nowMs).length;
    } else {
      expiredStateBoardsRemoved = this.ctx.orchestrator.pruneExpiredStateBoards(nowMs);
    }

    return {
      dryRun,
      expiredRemoved,
      expiredStateBoardsRemoved,
      staleFlagged,
      promotionCandidates,
      commitOids,
    };
  }

  private isCardAlreadyPromoted(
    card: MemoryCardDetail,
    publicScopeId: string | null,
    existingDrafts: readonly SkillDraft[],
  ): boolean {
    const diskRef = `${card.scope}${card.scopeId ? `:${card.scopeId}` : ""}/${card.category}/${card.key}`;
    const publicRef = `${card.scope}${publicScopeId ? `:${publicScopeId}` : ""}/${card.category}/${card.key}`;
    const expectedSkillSlug = normalizeTitleSlug(`${card.category}-${card.key}`);
    const expectedInvId = `inv-${normalizeTitleSlug(card.key)}`;

    for (const draft of existingDrafts) {
      if (draft.sourceKind !== "memory_promote") continue;
      const draftSlug = normalizeTitleSlug(draft.title);
      if (
        draft.contentMd.includes(diskRef) ||
        draft.contentMd.includes(publicRef) ||
        draftSlug === expectedSkillSlug ||
        draft.contentMd.toLowerCase().includes(`[${expectedInvId}]`)
      ) {
        return true;
      }
    }
    return false;
  }

  public startGcScheduler(): void {
    if (this.gcTimer || this.gcTickMs <= 0) return;

    let cronValid = false;
    try {
      validateCronExpression(this.config.dailyGcCron);
      cronValid = true;
    } catch {
      cronValid = false;
    }

    if (cronValid) {
      this.gcTimer = setInterval(() => {
        if (this.gcInFlight) return;
        const now = this.nowFn();
        const minuteBucket = Math.floor(now.getTime() / 60_000);
        if (minuteBucket === this.lastGcMinuteBucket) return;
        try {
          if (!matchesCronExpression(this.config.dailyGcCron, now)) return;
        } catch {
          return;
        }
        this.lastGcMinuteBucket = minuteBucket;
        this.gcInFlight = true;
        void this.runMemoryGc({ dryRun: false, now })
          .catch(() => undefined)
          .finally(() => {
            this.gcInFlight = false;
          });
      }, this.gcTickMs);
    } else {
      this.gcTimer = setInterval(() => {
        if (this.gcInFlight) return;
        this.gcInFlight = true;
        void this.runMemoryGc({ dryRun: false })
          .catch(() => undefined)
          .finally(() => {
            this.gcInFlight = false;
          });
      }, FALLBACK_DAILY_GC_INTERVAL_MS);
    }
    this.gcTimer.unref?.();
  }

  public stopGcScheduler(): void {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
  }
}
