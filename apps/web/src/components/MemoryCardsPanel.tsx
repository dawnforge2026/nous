import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import "../styles/studios-craft3.css";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Clock,
  Compass,
  Eye,
  FileText,
  FolderGit2,
  Globe,
  Info,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  deleteMemoryCard,
  EMPTY_MEMORY_SCOPE_QUOTA,
  fetchMemoryCard,
  fetchMemoryCards,
  hubFetch,
  HubApiError,
  promoteMemoryCard,
  upsertMemoryCard,
  type BotSummary,
  type MemoryCardCategory,
  type MemoryCardDetail,
  type MemoryCardRecord,
  type MemoryCardScope,
  type MemoryListResult,
  type MemoryScopeQuota,
  type ProjectSummary,
  type SkillDraftRecord,
} from "../lib/api.js";
import {
  isImeComposingKeyEvent,
  useImeCompositionGuard,
  type ImeCompositionState,
  type ImeKeyEventLike,
} from "../lib/ime.js";
import { formatShortcut } from "../lib/platform.js";
import { useConfirm } from "./ConfirmDialog.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

export const MEMORY_CARD_MAX_BYTES = 2048;
export const MEMORY_SUMMARY_MAX_CHARS = 160;
export const MEMORY_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type MemoryScopeFilter = "all" | MemoryCardScope;
export type MemoryCategoryFilter = "all" | MemoryCardCategory;
export type MemoryBudgetLevel = "ok" | "warn" | "danger";

export interface MemoryCategoryMeta {
  id: MemoryCardCategory;
  label: string;
  english: string;
  description: string;
  accentFg: string;
  accentBg: string;
}

export const MEMORY_CATEGORIES: readonly MemoryCardCategory[] = [
  "preference",
  "env",
  "map",
  "pitfall",
  "decision",
];

export const MEMORY_CATEGORY_META: Record<MemoryCardCategory, MemoryCategoryMeta> = {
  preference: {
    id: "preference",
    label: "偏好",
    english: "preference",
    description: "编码风格、沟通习惯、默认参数等长期偏好",
    accentFg: "var(--accent-primary)",
    accentBg: "var(--accent-soft)",
  },
  env: {
    id: "env",
    label: "环境",
    english: "env",
    description: "本机工具链、端口约定、运行时环境事实",
    accentFg: "var(--accent-teal)",
    accentBg: "var(--accent-teal-soft)",
  },
  map: {
    id: "map",
    label: "熟路图",
    english: "map",
    description: "仓库入口、模块边界、关键路径导航",
    accentFg: "var(--status-ok)",
    accentBg: "var(--status-ok-bg)",
  },
  pitfall: {
    id: "pitfall",
    label: "避坑",
    english: "pitfall",
    description: "高价值踩坑记录与规避方案（独立配额上限）",
    accentFg: "var(--status-warn)",
    accentBg: "var(--status-warn-bg)",
  },
  decision: {
    id: "decision",
    label: "决策",
    english: "decision",
    description: "架构权衡、技术选型与长期方案结论",
    accentFg: "var(--accent-primary)",
    accentBg: "var(--accent-soft)",
  },
};

export interface MemoryCardFocusTarget {
  scope: MemoryCardScope;
  scopeId?: string | null;
  category: MemoryCardCategory;
  key: string;
}

export interface MemoryCardsPanelProps {
  hubUrl: string;
  /** When set, opens inside per-Bot Knowledge editor; when null, opens in Global Settings. */
  botId: string | null;
  theme: "light" | "dark";
  /** Optional Bot defaultProjectId override (auto-resolved from /api/v1/bots when omitted). */
  defaultProjectId?: string | null;
  /** Optional card focus target (e.g., navigated from Doctor diagnostics). */
  initialFocusCard?: MemoryCardFocusTarget | null;
  /** Optional SSR/test overrides. */
  initialData?: MemoryListResult | null;
  initialSelectedDetail?: MemoryCardDetail | null;
  initialProjects?: ProjectSummary[];
  initialBots?: BotSummary[];
  initialPromoteResult?: SkillDraftRecord | null;
  initialScope?: MemoryScopeFilter;
  initialMode?: "inspect" | "create";
  /** Notifies parent when the Memory form has unsaved edits. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Notifies parent when a card is upserted, deleted, or promoted. */
  onMutated?: () => void;
  /** Optional custom navigation handler for Needs You (defaults to `#/needs-you`). */
  onNavigateToNeedsYou?: () => void;
}

const utf8Encoder = new TextEncoder();

export function computeUtf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/**
 * Resolves whether creating a card with `(scope, projectId/botId, category, key)` collides with
 * an existing card in `cards`, accounting for Hub returning `bot.slug` (rather than `bot.id`) in
 * `cards[].scopeId` for bot-scoped memory cards as well as project ID/slug aliases.
 */
export function findDuplicateMemoryCard(
  cards: readonly MemoryCardRecord[],
  target: {
    scope: MemoryCardScope;
    projectId?: string;
    botId?: string;
    lockedBotId?: string | null;
    category: MemoryCardCategory;
    key: string;
  },
  catalog?: {
    bots?: readonly Pick<BotSummary, "id" | "slug">[];
    projects?: readonly Pick<ProjectSummary, "id" | "name">[];
  },
): MemoryCardRecord | null {
  const cleanKey = target.key.trim();
  if (!cleanKey || !MEMORY_KEY_RE.test(cleanKey)) return null;

  if (target.scope === "global") {
    return (
      cards.find(
        (c) =>
          c.scope === "global" &&
          !c.scopeId &&
          c.category === target.category &&
          c.key === cleanKey,
      ) ?? null
    );
  }

  if (target.scope === "bot") {
    const rawBot = target.botId?.trim() || "";
    if (!rawBot) return null;
    const matchedBot = catalog?.bots?.find((b) => b.id === rawBot || b.slug === rawBot);
    const aliases = new Set<string>([rawBot]);
    if (matchedBot?.id) aliases.add(matchedBot.id);
    if (matchedBot?.slug) aliases.add(matchedBot.slug);

    const exact = cards.find(
      (c) =>
        c.scope === "bot" &&
        c.category === target.category &&
        c.key === cleanKey &&
        Boolean(c.scopeId && aliases.has(c.scopeId)),
    );
    if (exact) return exact;

    if (!matchedBot && target.lockedBotId && rawBot === target.lockedBotId) {
      return (
        cards.find(
          (c) => c.scope === "bot" && c.category === target.category && c.key === cleanKey,
        ) ?? null
      );
    }
    return null;
  }

  const rawProj = target.projectId?.trim() || "";
  if (!rawProj) return null;
  const matchedProj = catalog?.projects?.find((p) => p.id === rawProj || p.name === rawProj);
  const projAliases = new Set<string>([rawProj]);
  if (matchedProj?.id) projAliases.add(matchedProj.id);
  if (matchedProj?.name) {
    projAliases.add(matchedProj.name);
    const normalizedSlug = matchedProj.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (normalizedSlug) projAliases.add(normalizedSlug);
  }
  return (
    cards.find(
      (c) =>
        c.scope === "project" &&
        c.category === target.category &&
        c.key === cleanKey &&
        Boolean(c.scopeId && projAliases.has(c.scopeId)),
    ) ?? null
  );
}

export function evaluateMemoryByteBudget(
  content: string,
  maxBytes: number = MEMORY_CARD_MAX_BYTES,
): {
  byteSize: number;
  maxBytes: number;
  ratio: number;
  pct: number;
  level: MemoryBudgetLevel;
  overCap: boolean;
} {
  const byteSize = computeUtf8ByteLength(content);
  const ratio = maxBytes > 0 ? byteSize / maxBytes : 0;
  const pct = Math.min(100, Math.round(ratio * 100));
  const overCap = byteSize > maxBytes;
  const level: MemoryBudgetLevel = overCap ? "danger" : ratio >= 0.8 ? "warn" : "ok";
  return { byteSize, maxBytes, ratio, pct, level, overCap };
}

export function evaluateQuotaLevel(used: number, limit: number): MemoryBudgetLevel {
  if (limit <= 0) return used > 0 ? "danger" : "ok";
  const ratio = used / limit;
  if (ratio >= 1) return "danger";
  if (ratio >= 0.8) return "warn";
  return "ok";
}

export function evaluateMemoryQuotaStatus(quota: MemoryScopeQuota): {
  totalRatio: number;
  totalPct: number;
  totalLevel: MemoryBudgetLevel;
  pitfallRatio: number;
  pitfallPct: number;
  pitfallLevel: MemoryBudgetLevel;
  overallLevel: MemoryBudgetLevel;
} {
  const totalRatio = quota.limit > 0 ? quota.used / quota.limit : 0;
  const pitfallRatio = quota.pitfallLimit > 0 ? quota.pitfallUsed / quota.pitfallLimit : 0;
  const totalLevel = evaluateQuotaLevel(quota.used, quota.limit);
  const pitfallLevel = evaluateQuotaLevel(quota.pitfallUsed, quota.pitfallLimit);
  const overallLevel: MemoryBudgetLevel =
    totalLevel === "danger" || pitfallLevel === "danger"
      ? "danger"
      : totalLevel === "warn" || pitfallLevel === "warn"
        ? "warn"
        : "ok";
  return {
    totalRatio,
    totalPct: Math.min(100, Math.round(totalRatio * 100)),
    totalLevel,
    pitfallRatio,
    pitfallPct: Math.min(100, Math.round(pitfallRatio * 100)),
    pitfallLevel,
    overallLevel,
  };
}

export function selectActiveMemoryQuota(
  quotas: MemoryListResult["quotas"] | null | undefined,
  opts: {
    scopeFilter: MemoryScopeFilter;
    botId: string | null;
    selectedProjectId: string;
    selectedBotId: string;
  },
): { label: string; quota: MemoryScopeQuota } {
  if (!quotas) {
    return { label: "全局配额", quota: EMPTY_MEMORY_SCOPE_QUOTA };
  }
  if (opts.scopeFilter === "global") {
    return { label: quotas.global.label || "全局 (Global)", quota: quotas.global };
  }
  if (opts.scopeFilter === "project") {
    if (opts.selectedProjectId && quotas.projects[opts.selectedProjectId]) {
      const q = quotas.projects[opts.selectedProjectId]!;
      return { label: q.label || `项目 · ${opts.selectedProjectId}`, quota: q };
    }
    const projList = Object.values(quotas.projects);
    if (projList.length === 1) {
      const only = projList[0]!;
      return { label: only.label || "项目配额", quota: only };
    }
    if (projList.length > 1) {
      return {
        label: `全部项目 (${projList.length})`,
        quota: projList.reduce<MemoryScopeQuota>(
          (acc, q) => ({
            used: acc.used + q.used,
            limit: acc.limit + q.limit,
            pitfallUsed: acc.pitfallUsed + q.pitfallUsed,
            pitfallLimit: acc.pitfallLimit + q.pitfallLimit,
          }),
          { used: 0, limit: 0, pitfallUsed: 0, pitfallLimit: 0 },
        ),
      };
    }
    return { label: "项目配额", quota: EMPTY_MEMORY_SCOPE_QUOTA };
  }
  if (opts.scopeFilter === "bot") {
    const targetBot = opts.botId || opts.selectedBotId;
    if (targetBot && quotas.bots[targetBot]) {
      const q = quotas.bots[targetBot]!;
      return { label: q.label || `Bot · ${targetBot}`, quota: q };
    }
    const botList = Object.values(quotas.bots);
    if (botList.length === 1) {
      const only = botList[0]!;
      return { label: only.label || "Bot 配额", quota: only };
    }
    if (botList.length > 1) {
      return {
        label: `全部 Bot (${botList.length})`,
        quota: botList.reduce<MemoryScopeQuota>(
          (acc, q) => ({
            used: acc.used + q.used,
            limit: acc.limit + q.limit,
            pitfallUsed: acc.pitfallUsed + q.pitfallUsed,
            pitfallLimit: acc.pitfallLimit + q.pitfallLimit,
          }),
          { used: 0, limit: 0, pitfallUsed: 0, pitfallLimit: 0 },
        ),
      };
    }
    return { label: "Bot 配额", quota: EMPTY_MEMORY_SCOPE_QUOTA };
  }

  // scopeFilter === "all"
  if (opts.botId && quotas.bots[opts.botId]) {
    const q = quotas.bots[opts.botId]!;
    return { label: q.label || "当前 Bot 配额", quota: q };
  }
  return { label: quotas.global.label || "全局 (Global)", quota: quotas.global };
}

export interface MemoryExpiryBadgeInfo {
  kind: "expired" | "expiring" | "ttl" | "stale" | "fresh";
  label: string;
  remainingDays: number | null;
}

export function computeExpiryStatus(
  card: Pick<MemoryCardRecord, "expiresAt" | "isExpired" | "isStale">,
  nowMs: number = Date.now(),
): MemoryExpiryBadgeInfo {
  if (card.isExpired) {
    return { kind: "expired", label: "已过期", remainingDays: 0 };
  }
  if (card.expiresAt) {
    const expMs = Date.parse(card.expiresAt);
    if (Number.isFinite(expMs)) {
      const diffMs = expMs - nowMs;
      if (diffMs <= 0) {
        return { kind: "expired", label: "已过期", remainingDays: 0 };
      }
      const remainingDays = Math.max(1, Math.ceil(diffMs / 86_400_000));
      if (remainingDays <= 7) {
        return { kind: "expiring", label: `剩余 ${remainingDays} 天`, remainingDays };
      }
      return { kind: "ttl", label: `剩余 ${remainingDays} 天`, remainingDays };
    }
  }
  if (card.isStale) {
    return { kind: "stale", label: "待复核 stale", remainingDays: null };
  }
  return { kind: "fresh", label: "", remainingDays: null };
}

export function filterMemoryCards(
  cards: MemoryCardRecord[],
  opts: {
    category?: MemoryCategoryFilter;
    query?: string;
  },
): MemoryCardRecord[] {
  const cat = opts.category ?? "all";
  const q = (opts.query ?? "").trim().toLowerCase();
  return cards.filter((card) => {
    if (cat !== "all" && card.category !== cat) return false;
    if (!q) return true;
    return (
      card.key.toLowerCase().includes(q) ||
      card.summary.toLowerCase().includes(q) ||
      card.scopeLabel.toLowerCase().includes(q) ||
      card.relativePath.toLowerCase().includes(q) ||
      card.category.toLowerCase().includes(q) ||
      MEMORY_CATEGORY_META[card.category].label.toLowerCase().includes(q)
    );
  });
}

export interface MemoryShortcutKeyEvent extends ImeKeyEventLike {
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/**
 * Evaluates keyboard shortcuts inside `MemoryCardsPanel` while strictly respecting CJK IME
 * composition state (including macOS WKWebView / Safari 80ms post-`compositionend` ghost Enter).
 */
export function shouldHandleMemoryShortcut(
  e: MemoryShortcutKeyEvent,
  kind: "save" | "submit_enter",
  imeState?: ImeCompositionState,
): boolean {
  if (isImeComposingKeyEvent(e, imeState)) {
    return false;
  }
  if (kind === "save") {
    return Boolean((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s");
  }
  return e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
}

export function buildCardIdentity(
  card: Pick<MemoryCardRecord, "scope" | "scopeId" | "category" | "key">,
): string {
  return `${card.scope}:${card.scopeId ?? ""}:${card.category}:${card.key}`;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}天前`;
  return iso.slice(0, 10);
}

function formatScopePillLabel(card: Pick<MemoryCardRecord, "scope" | "scopeLabel" | "scopeId">): string {
  if (card.scopeLabel?.trim()) return card.scopeLabel;
  if (card.scope === "global") return "全局";
  if (card.scope === "project") return card.scopeId ? `项目 · ${card.scopeId}` : "项目";
  return card.scopeId ? `Bot · ${card.scopeId}` : "Bot";
}

function barColorForLevel(level: MemoryBudgetLevel): string {
  if (level === "danger") return "var(--status-danger)";
  if (level === "warn") return "var(--status-warn)";
  return "var(--accent-primary)";
}

function badgeClassForLevel(level: MemoryBudgetLevel): string {
  if (level === "danger") return "ui-badge ui-badge-danger";
  if (level === "warn") return "ui-badge ui-badge-warn";
  return "ui-badge";
}

export function MemoryCardsPanel({
  hubUrl,
  botId,
  theme,
  defaultProjectId,
  initialFocusCard = null,
  initialData = null,
  initialSelectedDetail = null,
  initialProjects,
  initialBots,
  initialPromoteResult = null,
  initialScope = "all",
  initialMode = "inspect",
  onDirtyChange,
  onMutated,
  onNavigateToNeedsYou,
}: MemoryCardsPanelProps) {
  const confirm = useConfirm();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const isDirtyRef = useRef(false);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const ime = useImeCompositionGuard();

  const [containerWidth, setContainerWidth] = useState(960);
  const isNarrow = containerWidth < 720;

  // Scope & filter state
  const [scopeFilter, setScopeFilter] = useState<MemoryScopeFilter>(initialScope);
  const [categoryFilter, setCategoryFilter] = useState<MemoryCategoryFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [includeExpired, setIncludeExpired] = useState(false);

  // Projects & Bots catalog (for project/bot selectors and auto-detecting Bot's defaultProjectId)
  const [projects, setProjects] = useState<ProjectSummary[]>(initialProjects ?? []);
  const [bots, setBots] = useState<BotSummary[]>(initialBots ?? []);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(defaultProjectId ?? "");
  const [selectedBotId, setSelectedBotId] = useState<string>(botId ?? "");
  const [catalogReady, setCatalogReady] = useState<boolean>(
    Boolean(initialData || !botId || defaultProjectId !== undefined || initialBots),
  );

  // List & quota data
  const [listData, setListData] = useState<MemoryListResult | null>(initialData);
  const [listLoading, setListLoading] = useState(!initialData);
  const [listError, setListError] = useState<string | null>(null);

  // Selected card / Create mode state
  const [mode, setMode] = useState<"inspect" | "create">(initialMode);
  const [selectedId, setSelectedId] = useState<string>(
    initialSelectedDetail ? buildCardIdentity(initialSelectedDetail) : "",
  );
  const [selectedDetail, setSelectedDetail] = useState<MemoryCardDetail | null>(
    initialSelectedDetail,
  );
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [previewMarkdown, setPreviewMarkdown] = useState(false);

  // Editable form fields
  const [formScope, setFormScope] = useState<MemoryCardScope>(
    initialSelectedDetail?.scope ?? (botId ? "bot" : "global"),
  );
  const [formProjectId, setFormProjectId] = useState<string>(
    initialSelectedDetail?.scope === "project"
      ? initialSelectedDetail.scopeId ?? ""
      : defaultProjectId ?? "",
  );
  const [formBotId, setFormBotId] = useState<string>(
    initialSelectedDetail?.scope === "bot"
      ? initialSelectedDetail.scopeId ?? botId ?? ""
      : botId ?? "",
  );
  const [formCategory, setFormCategory] = useState<MemoryCardCategory>(
    initialSelectedDetail?.category ?? "preference",
  );
  const [formKey, setFormKey] = useState<string>(initialSelectedDetail?.key ?? "");
  const [formSummary, setFormSummary] = useState<string>(initialSelectedDetail?.summary ?? "");
  const [formContent, setFormContent] = useState<string>(initialSelectedDetail?.content ?? "");
  const [formTtlDays, setFormTtlDays] = useState<string>(
    initialSelectedDetail?.ttlDays != null ? String(initialSelectedDetail.ttlDays) : "",
  );
  const [formCommitMessage, setFormCommitMessage] = useState<string>("");
  const [saving, setSaving] = useState(false);

  // Delete modal state
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleting, setDeleting] = useState(false);

  // Promote modal & feedback banner state
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteKind, setPromoteKind] = useState<"skill" | "invariant">("skill");
  const [promoteTitle, setPromoteTitle] = useState("");
  const [promoting, setPromoting] = useState(false);
  const [promotedDraft, setPromotedDraft] = useState<SkillDraftRecord | null>(initialPromoteResult);

  // Track responsive container width
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setContainerWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Load projects & bots catalog (for Project selector & Bot's defaultProjectId)
  useEffect(() => {
    if (initialProjects && initialBots) {
      if (botId && defaultProjectId === undefined) {
        const matchedBot = initialBots.find((b) => b.id === botId);
        if (matchedBot?.defaultProjectId) {
          setSelectedProjectId(matchedBot.defaultProjectId);
        }
      }
      setCatalogReady(true);
      return;
    }
    let cancelled = false;
    void Promise.all([
      initialProjects
        ? Promise.resolve({ projects: initialProjects })
        : hubFetch<{ projects: ProjectSummary[] }>(hubUrl, "/api/v1/projects").catch(() => ({
            projects: [] as ProjectSummary[],
          })),
      initialBots
        ? Promise.resolve({ bots: initialBots })
        : hubFetch<{ bots: BotSummary[] }>(hubUrl, "/api/v1/bots").catch(() => ({
            bots: [] as BotSummary[],
          })),
    ]).then(([projRes, botRes]) => {
      if (cancelled) return;
      const nextProjects = projRes.projects ?? [];
      const nextBots = botRes.bots ?? [];
      setProjects(nextProjects);
      setBots(nextBots);
      if (botId && defaultProjectId === undefined) {
        const matched = nextBots.find((b) => b.id === botId);
        if (matched?.defaultProjectId) {
          setSelectedProjectId((prev) => prev || matched.defaultProjectId || "");
        }
      }
      setCatalogReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [hubUrl, botId, defaultProjectId, initialProjects, initialBots]);

  // Keep bot selectors & create form bound to current botId prop when switched in place
  useEffect(() => {
    if (botId) {
      setSelectedBotId(botId);
      setFormBotId(botId);
    }
  }, [botId]);

  // Apply external focus target (e.g., clicked from Doctor diagnostics)
  useEffect(() => {
    if (!initialFocusCard) return;
    setMode("inspect");
    if (initialFocusCard.scope === "project" && initialFocusCard.scopeId) {
      setSelectedProjectId(initialFocusCard.scopeId);
    }
    if (initialFocusCard.scope === "bot" && initialFocusCard.scopeId && !botId) {
      setSelectedBotId(initialFocusCard.scopeId);
    }
    setIncludeExpired(true);
    setSelectedId(
      buildCardIdentity({
        scope: initialFocusCard.scope,
        scopeId: initialFocusCard.scopeId ?? null,
        category: initialFocusCard.category,
        key: initialFocusCard.key,
      }),
    );
  }, [initialFocusCard, botId]);

  const effectiveBotId = botId || selectedBotId || undefined;
  const effectiveProjectId = selectedProjectId || undefined;

  const hydrateFormFromDetail = useCallback((detail: MemoryCardDetail) => {
    setFormScope(detail.scope);
    setFormProjectId(detail.scope === "project" ? detail.scopeId ?? "" : "");
    setFormBotId(detail.scope === "bot" ? detail.scopeId ?? "" : "");
    setFormCategory(detail.category);
    setFormKey(detail.key);
    setFormSummary(detail.summary);
    setFormContent(detail.content);
    setFormTtlDays(detail.ttlDays != null ? String(detail.ttlDays) : "");
    setFormCommitMessage("");
  }, []);

  const loadCards = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++listSeqRef.current;
      if (!opts?.silent) setListLoading(true);
      setListError(null);
      try {
        const res = await fetchMemoryCards(hubUrl, {
          scope: scopeFilter,
          projectId:
            scopeFilter === "project" || scopeFilter === "all" ? effectiveProjectId : undefined,
          botId: scopeFilter === "bot" || scopeFilter === "all" ? effectiveBotId : undefined,
          includeExpired,
        });
        if (seq !== listSeqRef.current) return;
        setListData(res);
      } catch (err) {
        if (seq !== listSeqRef.current) return;
        setListError(
          err instanceof HubApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "加载现态记忆失败",
        );
      } finally {
        if (seq === listSeqRef.current && !opts?.silent) {
          setListLoading(false);
        }
      }
    },
    [hubUrl, scopeFilter, effectiveProjectId, effectiveBotId, includeExpired],
  );

  useEffect(() => {
    if (initialData) return;
    if (!catalogReady) return;
    void loadCards();
  }, [loadCards, catalogReady, initialData]);

  const allCards = listData?.cards ?? [];
  const visibleCards = useMemo(
    () =>
      filterMemoryCards(allCards, {
        category: categoryFilter,
        query: searchQuery,
      }),
    [allCards, categoryFilter, searchQuery],
  );

  // Auto-select first card when entering inspect mode with no valid selection
  const loadCardDetail = useCallback(
    async (card: Pick<MemoryCardRecord, "scope" | "scopeId" | "category" | "key">) => {
      const seq = ++detailSeqRef.current;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const res = await fetchMemoryCard(hubUrl, {
          scope: card.scope,
          category: card.category,
          key: card.key,
          projectId: card.scope === "project" ? card.scopeId : undefined,
          botId: card.scope === "bot" ? card.scopeId : undefined,
        });
        if (seq !== detailSeqRef.current) return;
        setSelectedDetail(res.card);
        hydrateFormFromDetail(res.card);
      } catch (err) {
        if (seq !== detailSeqRef.current) return;
        setDetailError(
          err instanceof HubApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "读取记忆卡详情失败",
        );
      } finally {
        if (seq === detailSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [hubUrl, hydrateFormFromDetail],
  );

  const confirmDiscardIfDirty = useCallback(
    async (description: string): Promise<boolean> => {
      if (!isDirtyRef.current) return true;
      return confirm({
        title: "放弃未保存的现态记忆修改？",
        description,
        confirmLabel: "放弃修改并继续",
        cancelLabel: "留在当前编辑",
        variant: "danger",
      });
    },
    [confirm],
  );

  const handleSelectCard = useCallback(
    async (card: MemoryCardRecord) => {
      const id = buildCardIdentity(card);
      if (mode === "inspect" && selectedId === id) {
        return;
      }
      const ok = await confirmDiscardIfDirty("当前现态记忆卡仍有未提交的修改，切换记忆卡后这些编辑将被清空。");
      if (!ok) return;
      setMode("inspect");
      setPreviewMarkdown(false);
      setPromotedDraft(null);
      setSelectedId(id);
      if (initialSelectedDetail && buildCardIdentity(initialSelectedDetail) === id) {
        detailSeqRef.current += 1;
        setDetailLoading(false);
        setSelectedDetail(initialSelectedDetail);
        hydrateFormFromDetail(initialSelectedDetail);
        return;
      }
      void loadCardDetail(card);
    },
    [mode, selectedId, confirmDiscardIfDirty, initialSelectedDetail, hydrateFormFromDetail, loadCardDetail],
  );

  const handleChangeScopeFilter = useCallback(
    async (nextScope: MemoryScopeFilter) => {
      if (nextScope === scopeFilter) return;
      const ok = await confirmDiscardIfDirty("当前现态记忆卡仍有未提交的修改，切换作用域后这些编辑将被清空。");
      if (!ok) return;
      setScopeFilter(nextScope);
    },
    [scopeFilter, confirmDiscardIfDirty],
  );

  const handleChangeSelectedProjectId = useCallback(
    async (nextProjectId: string) => {
      if (nextProjectId === selectedProjectId) return;
      const ok = await confirmDiscardIfDirty("当前现态记忆卡仍有未提交的修改，切换项目作用域后这些编辑将被清空。");
      if (!ok) return;
      setSelectedProjectId(nextProjectId);
    },
    [selectedProjectId, confirmDiscardIfDirty],
  );

  const handleChangeSelectedBotId = useCallback(
    async (nextBotId: string) => {
      if (nextBotId === selectedBotId) return;
      const ok = await confirmDiscardIfDirty("当前现态记忆卡仍有未提交的修改，切换 Bot 作用域后这些编辑将被清空。");
      if (!ok) return;
      setSelectedBotId(nextBotId);
    },
    [selectedBotId, confirmDiscardIfDirty],
  );

  useEffect(() => {
    if (mode !== "inspect") return;
    if (initialSelectedDetail && selectedDetail && buildCardIdentity(selectedDetail) === selectedId) {
      return;
    }
    if (selectedId) {
      const matched = allCards.find((c) => buildCardIdentity(c) === selectedId);
      if (matched) {
        if (!selectedDetail || buildCardIdentity(selectedDetail) !== selectedId) {
          void loadCardDetail(matched);
        }
        return;
      }
      if (
        initialFocusCard &&
        buildCardIdentity({
          scope: initialFocusCard.scope,
          scopeId: initialFocusCard.scopeId ?? null,
          category: initialFocusCard.category,
          key: initialFocusCard.key,
        }) === selectedId
      ) {
        void loadCardDetail({
          scope: initialFocusCard.scope,
          scopeId: initialFocusCard.scopeId ?? null,
          category: initialFocusCard.category,
          key: initialFocusCard.key,
        });
        return;
      }
      // Cross-scope switch left selectedId outside current allCards: re-select first visible card or clear stale inspector
      if (!listLoading && listData !== null) {
        if (visibleCards.length > 0) {
          const first = visibleCards[0]!;
          setSelectedId(buildCardIdentity(first));
          void loadCardDetail(first);
        } else {
          detailSeqRef.current += 1;
          setDetailLoading(false);
          setSelectedId("");
          setSelectedDetail(null);
        }
        return;
      }
    }
    if (visibleCards.length > 0 && !selectedDetail) {
      const first = visibleCards[0]!;
      setSelectedId(buildCardIdentity(first));
      void loadCardDetail(first);
    }
  }, [
    mode,
    selectedId,
    allCards,
    visibleCards,
    selectedDetail,
    listLoading,
    listData,
    initialSelectedDetail,
    initialFocusCard,
    loadCardDetail,
  ]);

  const startCreateCard = useCallback(async () => {
    const ok = await confirmDiscardIfDirty("当前现态记忆卡仍有未提交的修改，新建现态卡将清空这些编辑。");
    if (!ok) return;
    detailSeqRef.current += 1;
    setDetailLoading(false);
    setMode("create");
    setPreviewMarkdown(false);
    setDetailError(null);
    setPromotedDraft(null);
    const defaultScope: MemoryCardScope =
      scopeFilter === "global" || scopeFilter === "project" || scopeFilter === "bot"
        ? scopeFilter
        : botId
          ? "bot"
          : "global";
    setFormScope(defaultScope);
    setFormProjectId(selectedProjectId || projects[0]?.id || "");
    setFormBotId(botId || selectedBotId || bots[0]?.id || "");
    setFormCategory(categoryFilter !== "all" ? categoryFilter : "preference");
    setFormKey("");
    setFormSummary("");
    setFormContent("");
    setFormTtlDays("");
    setFormCommitMessage("");
  }, [confirmDiscardIfDirty, scopeFilter, botId, selectedProjectId, projects, selectedBotId, bots, categoryFilter]);

  // Validation & dirty tracking
  const byteBudget = useMemo(() => evaluateMemoryByteBudget(formContent), [formContent]);
  const summaryLength = formSummary.length;
  const summaryOverCap = summaryLength > MEMORY_SUMMARY_MAX_CHARS;
  const trimmedKey = formKey.trim();
  const keyValid = MEMORY_KEY_RE.test(trimmedKey);

  const parsedTtl = useMemo(() => {
    const raw = formTtlDays.trim();
    if (!raw) return { valid: true, value: null as number | null };
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0 || n > 3650) {
      return { valid: false, value: null as number | null };
    }
    return { valid: true, value: n };
  }, [formTtlDays]);

  const resolvedFormBotId = botId || formBotId.trim();

  const scopeTargetValid =
    formScope === "global" ||
    (formScope === "project" && Boolean(formProjectId.trim())) ||
    (formScope === "bot" && Boolean(resolvedFormBotId));

  const duplicateExistingCard = useMemo(() => {
    if (mode !== "create" || !trimmedKey || !keyValid) return null;
    return findDuplicateMemoryCard(
      allCards,
      {
        scope: formScope,
        projectId: formProjectId,
        botId: resolvedFormBotId,
        lockedBotId: botId,
        category: formCategory,
        key: trimmedKey,
      },
      { bots, projects },
    );
  }, [mode, trimmedKey, keyValid, allCards, formScope, formProjectId, resolvedFormBotId, botId, formCategory, bots, projects]);

  const isDirty = useMemo(() => {
    if (mode === "create") {
      return Boolean(formKey.trim() || formSummary.trim() || formContent.trim() || formTtlDays.trim());
    }
    if (!selectedDetail) return false;
    const origTtl = selectedDetail.ttlDays != null ? String(selectedDetail.ttlDays) : "";
    return (
      formSummary !== selectedDetail.summary ||
      formContent !== selectedDetail.content ||
      formTtlDays.trim() !== origTtl ||
      formCommitMessage.trim().length > 0
    );
  }, [mode, selectedDetail, formKey, formSummary, formContent, formTtlDays, formCommitMessage]);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const canSave = Boolean(
    !saving &&
      !detailLoading &&
      !listData?.unsupported &&
      scopeTargetValid &&
      keyValid &&
      formSummary.trim().length > 0 &&
      !summaryOverCap &&
      formContent.trim().length > 0 &&
      !byteBudget.overCap &&
      parsedTtl.valid &&
      (mode === "create" || isDirty),
  );

  const handleSave = useCallback(async () => {
    if (!canSave) return;
    let existingDuplicate = mode === "create" ? duplicateExistingCard : null;
    if (mode === "create" && !existingDuplicate && scopeFilter !== "all" && scopeFilter !== formScope) {
      try {
        const probe = await fetchMemoryCards(hubUrl, {
          scope: formScope,
          projectId: formScope === "project" ? formProjectId.trim() : undefined,
          botId: formScope === "bot" ? resolvedFormBotId : undefined,
          includeExpired: true,
        });
        existingDuplicate = findDuplicateMemoryCard(
          probe.cards ?? [],
          {
            scope: formScope,
            projectId: formProjectId,
            botId: resolvedFormBotId,
            lockedBotId: botId,
            category: formCategory,
            key: trimmedKey,
          },
          { bots, projects },
        );
      } catch {
        // Non-fatal: proceed to server upsert if probe cannot complete
      }
    }
    if (mode === "create" && existingDuplicate) {
      const ok = await confirm({
        title: "覆盖已存在的现态记忆卡？",
        description: `相同作用域与分类下已存在键名 "${trimmedKey}" 的现态记忆卡，继续保存将直接覆盖原内容。`,
        detail: existingDuplicate.summary || existingDuplicate.key,
        confirmLabel: "确认覆盖",
        cancelLabel: "取消",
        variant: "danger",
      });
      if (!ok) return;
    }
    detailSeqRef.current += 1;
    setDetailLoading(false);
    setSaving(true);
    setDetailError(null);
    try {
      const res = await upsertMemoryCard(hubUrl, {
        scope: formScope,
        projectId: formScope === "project" ? formProjectId.trim() : undefined,
        botId: formScope === "bot" ? resolvedFormBotId : undefined,
        category: formCategory,
        key: trimmedKey,
        summary: formSummary.trim(),
        content: formContent,
        ttlDays: parsedTtl.value,
        commitMessage: formCommitMessage.trim() || undefined,
      });
      detailSeqRef.current += 1;
      setDetailLoading(false);
      setMode("inspect");
      setSelectedDetail(res.card);
      setSelectedId(buildCardIdentity(res.card));
      hydrateFormFromDetail(res.card);
      toast.success(
        `已保存现态卡 ${res.card.key} (${res.commitOid.slice(0, 7)})，下一轮按需生效`,
      );
      onMutated?.();
      await loadCards({ silent: true });
    } catch (err) {
      const msg =
        err instanceof HubApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "保存现态卡失败";
      setDetailError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  }, [
    canSave,
    mode,
    duplicateExistingCard,
    scopeFilter,
    botId,
    bots,
    projects,
    confirm,
    hubUrl,
    formScope,
    formProjectId,
    resolvedFormBotId,
    formCategory,
    trimmedKey,
    formSummary,
    formContent,
    parsedTtl.value,
    formCommitMessage,
    hydrateFormFromDetail,
    onMutated,
    loadCards,
  ]);

  // Global Cmd/Ctrl+S inside Memory panel with CJK IME composition & modal isolation safety
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (deleteOpen || promoteOpen) return;
      if (
        shouldHandleMemoryShortcut(e, "save") &&
        !ime.isImeEnterOrComposing(e)
      ) {
        e.preventDefault();
        if (canSave) {
          void handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canSave, handleSave, ime, deleteOpen, promoteOpen]);

  const handleConfirmDelete = useCallback(async () => {
    if (!selectedDetail || deleting) return;
    setDeleting(true);
    setDetailError(null);
    try {
      const res = await deleteMemoryCard(hubUrl, {
        scope: selectedDetail.scope,
        category: selectedDetail.category,
        key: selectedDetail.key,
        projectId: selectedDetail.scope === "project" ? selectedDetail.scopeId : undefined,
        botId: selectedDetail.scope === "bot" ? selectedDetail.scopeId : undefined,
        reason: deleteReason.trim() || undefined,
      });
      detailSeqRef.current += 1;
      setDetailLoading(false);
      setDeleteOpen(false);
      setDeleteReason("");
      setSelectedDetail(null);
      setSelectedId("");
      toast.success(`已删除现态卡 ${selectedDetail.key} (${res.commitOid.slice(0, 7)})`);
      onMutated?.();
      await loadCards();
    } catch (err) {
      const msg =
        err instanceof HubApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "删除现态卡失败";
      setDetailError(msg);
      toast.error(msg);
    } finally {
      setDeleting(false);
    }
  }, [selectedDetail, deleting, hubUrl, deleteReason, onMutated, loadCards]);

  const handleOpenPromote = useCallback(
    (targetKind: "skill" | "invariant") => {
      if (!selectedDetail) return;
      setPromoteKind(targetKind);
      setPromoteTitle(selectedDetail.summary || selectedDetail.key);
      setPromoteOpen(true);
    },
    [selectedDetail],
  );

  const handleConfirmPromote = useCallback(async () => {
    if (!selectedDetail || promoting) return;
    setPromoting(true);
    setDetailError(null);
    try {
      const res = await promoteMemoryCard(hubUrl, {
        scope: selectedDetail.scope,
        category: selectedDetail.category,
        key: selectedDetail.key,
        projectId: selectedDetail.scope === "project" ? selectedDetail.scopeId : undefined,
        botId: selectedDetail.scope === "bot" ? selectedDetail.scopeId : undefined,
        targetKind: promoteKind,
        title: promoteTitle.trim() || undefined,
      });
      setPromoteOpen(false);
      setPromotedDraft(res.draft);
      toast.success(
        `已生成${promoteKind === "skill" ? " Skill " : "硬约束 "}提案草案，请前往「需要你」审批`,
      );
      onMutated?.();
    } catch (err) {
      const msg =
        err instanceof HubApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "生成升级提案失败";
      setDetailError(msg);
      toast.error(msg);
    } finally {
      setPromoting(false);
    }
  }, [selectedDetail, promoting, hubUrl, promoteKind, promoteTitle, onMutated]);

  const activeQuotaInfo = useMemo(
    () =>
      selectActiveMemoryQuota(listData?.quotas, {
        scopeFilter,
        botId,
        selectedProjectId,
        selectedBotId,
      }),
    [listData?.quotas, scopeFilter, botId, selectedProjectId, selectedBotId],
  );
  const quotaStatus = useMemo(
    () => evaluateMemoryQuotaStatus(activeQuotaInfo.quota),
    [activeQuotaInfo.quota],
  );

  const handleNeedsYouJump = useCallback(() => {
    if (onNavigateToNeedsYou) {
      onNavigateToNeedsYou();
      return;
    }
    if (typeof window !== "undefined") {
      window.location.hash = "#/needs-you";
    }
  }, [onNavigateToNeedsYou]);

  const activeScopeButtonLabel = botId ? "当前 Bot" : "Bot";

  return (
    <div
      ref={rootRef}
      data-testid="memory-cards-panel"
      data-theme-mode={theme}
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        height: "100%",
        background: "var(--bg-surface)",
        overflow: "hidden",
      }}
    >
      {/* Top Filter & Scope Control Bar */}
      <div
        style={{
          padding: "9px 12px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          flexDirection: "column",
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          {/* Scope Switcher */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div className="nous-segmented" role="tablist" aria-label="现态记忆作用域切换">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "global", label: "全局" },
                  { id: "project", label: "项目" },
                  { id: "bot", label: activeScopeButtonLabel },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={scopeFilter === tab.id}
                  data-active={scopeFilter === tab.id}
                  data-testid={`memory-scope-${tab.id}`}
                  className="nous-segmented-item"
                  onClick={() => void handleChangeScopeFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Project Picker (available in All & Project scope so users can inspect any project) */}
            {(scopeFilter === "project" || scopeFilter === "all") && projects.length > 0 && (
              <select
                aria-label="选择项目作用域"
                data-testid="memory-project-select"
                className="ui-select"
                style={{ height: 28, fontSize: 12, padding: "2px 24px 2px 8px", maxWidth: 200 }}
                value={selectedProjectId}
                onChange={(e) => void handleChangeSelectedProjectId(e.target.value)}
              >
                <option value="">全部项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}

            {/* Bot Picker (only when opened in Global Settings & viewing Bot scope) */}
            {!botId && scopeFilter === "bot" && bots.length > 0 && (
              <select
                aria-label="选择 Bot 作用域"
                data-testid="memory-bot-select"
                className="ui-select"
                style={{ height: 28, fontSize: 12, padding: "2px 24px 2px 8px", maxWidth: 200 }}
                value={selectedBotId}
                onChange={(e) => void handleChangeSelectedBotId(e.target.value)}
              >
                <option value="">全部 Bot</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Right Actions */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              data-testid="memory-refresh-btn"
              onClick={() => void loadCards()}
              title="刷新现态记忆卡与配额"
            >
              <RefreshCw size={12} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-xs"
              data-testid="memory-new-card-btn"
              disabled={Boolean(listData?.unsupported)}
              onClick={() => void startCreateCard()}
            >
              <Plus size={12} />
              <span>新建现态卡</span>
            </button>
          </div>
        </div>

        {/* Category Filter Pills + Instant Search + Include Expired */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            <button
              type="button"
              data-testid="memory-cat-all"
              data-active={categoryFilter === "all"}
              onClick={() => setCategoryFilter("all")}
              className={`ui-btn ui-btn-xs ${categoryFilter === "all" ? "ui-btn-selected" : "ui-btn-subtle"}`}
            >
              全部 ({allCards.length})
            </button>
            {MEMORY_CATEGORIES.map((cat) => {
              const meta = MEMORY_CATEGORY_META[cat];
              const active = categoryFilter === cat;
              const count = allCards.filter((c) => c.category === cat).length;
              return (
                <button
                  key={cat}
                  type="button"
                  data-testid={`memory-cat-${cat}`}
                  data-active={active}
                  onClick={() => setCategoryFilter(cat)}
                  className="ui-btn ui-btn-xs"
                  style={
                    active
                      ? {
                          background: meta.accentBg,
                          color: meta.accentFg,
                          borderColor: meta.accentFg,
                          fontWeight: 600,
                        }
                      : undefined
                  }
                >
                  <span>{meta.label}</span>
                  <span className="mono" style={{ fontSize: 10.5, opacity: 0.8 }}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div style={{ position: "relative", minWidth: 170 }}>
              <Search
                size={12}
                style={{
                  position: "absolute",
                  left: 8,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-faint)",
                  pointerEvents: "none",
                }}
              />
              <input
                type="search"
                aria-label="搜索现态记忆卡"
                data-testid="memory-search-input"
                className="ui-input"
                style={{ fontSize: 12, padding: "4px 24px 4px 25px", height: 27, width: 195 }}
                placeholder="筛选 key / 摘要..."
                value={searchQuery}
                {...ime.compositionProps}
                onKeyDown={(e) => {
                  if (ime.isImeEnterOrComposing(e)) return;
                  if (e.key === "Escape" && searchQuery) {
                    setSearchQuery("");
                  }
                }}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery("")}
                  style={{
                    position: "absolute",
                    right: 4,
                    top: "50%",
                    transform: "translateY(-50%)",
                    border: "none",
                    background: "transparent",
                    color: "var(--text-faint)",
                    cursor: "pointer",
                    padding: 2,
                    display: "inline-flex",
                  }}
                >
                  <X size={11} />
                </button>
              )}
            </div>

            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              <input
                type="checkbox"
                data-testid="memory-include-expired-toggle"
                checked={includeExpired}
                onChange={(e) => setIncludeExpired(e.target.checked)}
              />
              <span>显示已过期</span>
            </label>
          </div>
        </div>

        {/* Bounded Quota Bar */}
        <div
          data-testid="memory-quota-bar"
          data-quota-level={quotaStatus.overallLevel}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            padding: "6px 10px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            fontSize: 11.5,
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <Sliders size={12} color="var(--text-muted)" />
            <span>{activeQuotaInfo.label}</span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", flex: "1 1 280px", justifyContent: "flex-end" }}>
            {/* Total Quota */}
            <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 165 }}>
              <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>现态卡</span>
              <div
                style={{
                  width: 72,
                  height: 6,
                  borderRadius: 999,
                  background: "var(--bg-subtle)",
                  overflow: "hidden",
                  flexShrink: 0,
                }}
              >
                <div
                  data-testid="memory-quota-total-fill"
                  data-level={quotaStatus.totalLevel}
                  style={{
                    width: `${quotaStatus.totalPct}%`,
                    height: "100%",
                    borderRadius: 999,
                    background: barColorForLevel(quotaStatus.totalLevel),
                    transition: "width 180ms ease",
                  }}
                />
              </div>
              <span
                data-testid="memory-quota-total-text"
                className={`${badgeClassForLevel(quotaStatus.totalLevel)} mono`}
                style={{ fontSize: 10.5, padding: "0 6px" }}
              >
                {activeQuotaInfo.quota.used} / {activeQuotaInfo.quota.limit}
              </span>
            </div>

            {/* Pitfall Quota */}
            <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 165 }}>
              <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>避坑上限</span>
              <div
                style={{
                  width: 60,
                  height: 6,
                  borderRadius: 999,
                  background: "var(--bg-subtle)",
                  overflow: "hidden",
                  flexShrink: 0,
                }}
              >
                <div
                  data-testid="memory-quota-pitfall-fill"
                  data-level={quotaStatus.pitfallLevel}
                  style={{
                    width: `${quotaStatus.pitfallPct}%`,
                    height: "100%",
                    borderRadius: 999,
                    background: barColorForLevel(quotaStatus.pitfallLevel),
                    transition: "width 180ms ease",
                  }}
                />
              </div>
              <span
                data-testid="memory-quota-pitfall-text"
                className={`${badgeClassForLevel(quotaStatus.pitfallLevel)} mono`}
                style={{ fontSize: 10.5, padding: "0 6px" }}
              >
                {activeQuotaInfo.quota.pitfallUsed} / {activeQuotaInfo.quota.pitfallLimit}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Older Hub 404 Graceful Notice */}
      {listData?.unsupported && (
        <div
          data-testid="memory-unsupported-banner"
          style={{
            padding: "10px 14px",
            background: "var(--accent-soft)",
            color: "var(--accent-primary)",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 12.5,
            flexShrink: 0,
          }}
        >
          <Info size={15} style={{ flexShrink: 0 }} />
          <span>
            当前连接的 Hub 尚未启用 Bounded State Memory 接口（HTTP 404）。升级 Hub 后即可管理现态记忆卡并一键升级为 Skill / 硬约束提案。
          </span>
        </div>
      )}

      {/* Promote-to-Draft Success Feedback Banner */}
      {promotedDraft && (
        <div
          data-testid="memory-promote-feedback-banner"
          style={{
            padding: "9px 14px",
            background: "var(--status-ok-bg)",
            color: "var(--status-ok)",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            fontSize: 12.5,
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>
              已提交升级提案：<strong>{promotedDraft.title}</strong>（
              {promotedDraft.kind === "invariant" ? "硬约束草案" : "Skill 草案"} ·{" "}
              <code className="mono">{promotedDraft.id}</code>）
            </span>
          </span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <a
              href="#/needs-you"
              data-testid="memory-promote-needs-you-link"
              className="ui-btn ui-btn-ok ui-btn-xs"
              onClick={(e) => {
                if (onNavigateToNeedsYou) {
                  e.preventDefault();
                }
                handleNeedsYouJump();
              }}
              style={{ textDecoration: "none" }}
            >
              <span>前往「需要你」审批</span>
              <ArrowUpRight size={12} />
            </a>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-label="关闭提案提示"
              onClick={() => setPromotedDraft(null)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Error Banner */}
      {(listError || detailError) && (
        <div
          role="alert"
          data-testid="memory-error-banner"
          style={{
            padding: "8px 12px",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            fontSize: 12.5,
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <ShieldAlert size={14} style={{ flexShrink: 0 }} />
            <span>{detailError || listError}</span>
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => {
              setListError(null);
              setDetailError(null);
            }}
            aria-label="关闭错误"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Main Split Content: Left Card List + Right Detail Inspector */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: isNarrow ? "column" : "row",
          overflow: "hidden",
        }}
      >
        {/* Left Card List */}
        <div
          data-testid="memory-card-list"
          style={{
            width: isNarrow ? "100%" : 340,
            maxWidth: isNarrow ? "100%" : "44%",
            maxHeight: isNarrow ? "40%" : undefined,
            flexShrink: 0,
            borderRight: isNarrow ? undefined : "1px solid var(--border-hairline)",
            borderBottom: isNarrow ? "1px solid var(--border-hairline)" : undefined,
            overflowY: "auto",
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 7,
            background: "var(--bg-canvas)",
          }}
        >
          {listLoading && allCards.length === 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="nous-skeleton" style={{ height: 76, width: "100%" }} />
              <div className="nous-skeleton" style={{ height: 76, width: "100%" }} />
              <div className="nous-skeleton" style={{ height: 76, width: "100%" }} />
            </div>
          ) : visibleCards.length === 0 ? (
            <div
              data-testid="memory-empty-state"
              style={{
                padding: "28px 14px",
                textAlign: "center",
                color: "var(--text-muted)",
                fontSize: 12.5,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Compass size={20} color="var(--text-faint)" />
              <div>
                {allCards.length === 0
                  ? "当前作用域暂无现态记忆卡"
                  : "未匹配到符合筛选条件的现态记忆卡"}
              </div>
              {!listData?.unsupported && (
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={() => void startCreateCard()}
                >
                  <Plus size={12} />
                  <span>创建第一张现态卡</span>
                </button>
              )}
            </div>
          ) : (
            visibleCards.map((card) => {
              const id = buildCardIdentity(card);
              const selected = mode === "inspect" && id === selectedId;
              const catMeta = MEMORY_CATEGORY_META[card.category];
              const expiry = computeExpiryStatus(card);
              const cardBytesLevel: MemoryBudgetLevel =
                card.byteSize > MEMORY_CARD_MAX_BYTES
                  ? "danger"
                  : card.byteSize >= Math.floor(MEMORY_CARD_MAX_BYTES * 0.8)
                    ? "warn"
                    : "ok";

              return (
                <button
                  key={id}
                  type="button"
                  data-testid="memory-card-item"
                  data-card-key={card.key}
                  data-card-scope={card.scope}
                  data-card-category={card.category}
                  data-selected={selected ? "true" : "false"}
                  onClick={() => void handleSelectCard(card)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: "9px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: `1px solid ${selected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                    background: selected ? "var(--accent-soft)" : "var(--bg-surface)",
                    opacity: card.isExpired ? 0.72 : 1,
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    color: "var(--text-primary)",
                  }}
                >
                  {/* Top Badges Row */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                      <span
                        className="ui-badge"
                        style={{
                          fontSize: 10.5,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                        }}
                      >
                        {card.scope === "global" ? (
                          <Globe size={10} />
                        ) : card.scope === "project" ? (
                          <FolderGit2 size={10} />
                        ) : (
                          <Bot size={10} />
                        )}
                        <span>{formatScopePillLabel(card)}</span>
                      </span>
                      <span
                        className="ui-badge"
                        style={{
                          fontSize: 10.5,
                          color: catMeta.accentFg,
                          background: catMeta.accentBg,
                          borderColor: "transparent",
                          fontWeight: 600,
                        }}
                      >
                        {catMeta.label}
                      </span>
                    </div>

                    <span
                      className="ui-badge mono"
                      title={`累计按需命中 ${card.hitCount} 次`}
                      style={{ fontSize: 10, padding: "0 5px" }}
                    >
                      命中 {card.hitCount}
                    </span>
                  </div>

                  {/* Key */}
                  <div
                    className="mono"
                    title={card.relativePath}
                    style={{
                      fontSize: 12.5,
                      fontWeight: 650,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {card.key}
                  </div>

                  {/* 1-line summary */}
                  <div
                    title={card.summary}
                    style={{
                      fontSize: 12,
                      color: "var(--text-secondary)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {card.summary}
                  </div>

                  {/* Footer Metadata: updatedAt, TTL/stale, bytes */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      flexWrap: "wrap",
                      fontSize: 10.5,
                      color: "var(--text-faint)",
                    }}
                  >
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        <Clock size={10} />
                        <span>{formatShortDate(card.updatedAt)}</span>
                      </span>
                      {expiry.label && (
                        <span
                          data-testid="memory-card-expiry-badge"
                          data-expiry-kind={expiry.kind}
                          className={`ui-badge ${
                            expiry.kind === "expired"
                              ? "ui-badge-danger"
                              : expiry.kind === "expiring" || expiry.kind === "stale"
                                ? "ui-badge-warn"
                                : ""
                          }`}
                          style={{ fontSize: 10, padding: "0 5px" }}
                        >
                          {expiry.label}
                        </span>
                      )}
                    </div>

                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        color:
                          cardBytesLevel === "danger"
                            ? "var(--status-danger)"
                            : cardBytesLevel === "warn"
                              ? "var(--status-warn)"
                              : "var(--text-faint)",
                      }}
                    >
                      {card.byteSize} B / {MEMORY_CARD_MAX_BYTES} B
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Right Detail Inspector / Editor */}
        <div
          data-testid="memory-detail-inspector"
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            overflowY: "auto",
            padding: 14,
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          {detailLoading ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="nous-skeleton" style={{ height: 22, width: "50%" }} />
              <div className="nous-skeleton" style={{ height: 34, width: "100%" }} />
              <div className="nous-skeleton" style={{ height: 180, width: "100%" }} />
            </div>
          ) : mode === "inspect" && !selectedDetail ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--text-muted)",
                fontSize: 13,
                gap: 10,
                padding: 20,
                textAlign: "center",
              }}
            >
              <FileText size={22} color="var(--text-faint)" />
              <div>选择左侧任意现态记忆卡查看或编辑，或点击右上角「新建现态卡」。</div>
            </div>
          ) : (
            <>
              {/* Inspector Header */}
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                  paddingBottom: 10,
                  borderBottom: "1px solid var(--border-hairline)",
                }}
              >
                <div style={{ minWidth: 0, flex: "1 1 220px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 14 }}>
                      {mode === "create" ? "新建现态记忆卡" : selectedDetail?.key}
                    </strong>
                    {mode === "inspect" && selectedDetail && (
                      <>
                        <span className="ui-badge">{formatScopePillLabel(selectedDetail)}</span>
                        <span
                          className="ui-badge"
                          style={{
                            color: MEMORY_CATEGORY_META[selectedDetail.category].accentFg,
                            background: MEMORY_CATEGORY_META[selectedDetail.category].accentBg,
                            borderColor: "transparent",
                          }}
                        >
                          {MEMORY_CATEGORY_META[selectedDetail.category].label} (
                          {selectedDetail.category})
                        </span>
                        {isDirty && <span className="ui-badge ui-badge-warn">未保存</span>}
                      </>
                    )}
                  </div>
                  {mode === "inspect" && selectedDetail ? (
                    <div
                      style={{
                        marginTop: 4,
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <code className="mono">{selectedDetail.relativePath}</code>
                      <span>·</span>
                      <span>命中 {selectedDetail.hitCount} 次</span>
                      <span>·</span>
                      <span>复核 {selectedDetail.verifiedAt.slice(0, 10)}</span>
                      {selectedDetail.sourceSession && (
                        <>
                          <span>·</span>
                          <span className="mono">来源会话 {selectedDetail.sourceSession.slice(0, 8)}</span>
                        </>
                      )}
                    </div>
                  ) : (
                    <div style={{ marginTop: 4, fontSize: 12, color: "var(--text-muted)" }}>
                      有界现态卡单卡硬上限 {MEMORY_CARD_MAX_BYTES} 字节，支持覆写更新、TTL 过期与一键升级为 Skill / 硬约束提案。
                    </div>
                  )}
                </div>

                {/* Action Buttons */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {mode === "inspect" && selectedDetail && (
                    <>
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        data-testid="memory-promote-skill-btn"
                        onClick={() => handleOpenPromote("skill")}
                        title="将此现态卡升级为 Skill 草案并提交至「需要你」审批"
                      >
                        <Sparkles size={12} />
                        <span>升为 Skill 提案</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        data-testid="memory-promote-invariant-btn"
                        onClick={() => handleOpenPromote("invariant")}
                        title="将此现态卡升级为硬约束草案并提交至「需要你」审批"
                      >
                        <AlertTriangle size={12} />
                        <span>升为硬约束</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                        data-testid="memory-delete-btn"
                        onClick={() => {
                          setDeleteReason("");
                          setDeleteOpen(true);
                        }}
                      >
                        <Trash2 size={12} />
                        <span>删除</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    data-testid="memory-save-btn"
                    disabled={!canSave}
                    onClick={() => void handleSave()}
                    title={`保存覆写并提交 Git (${formatShortcut("S")})`}
                  >
                    <Save size={12} />
                    <span>{saving ? "保存中..." : "保存覆写"}</span>
                  </button>
                </div>
              </div>

              {/* Create-Only Identity Fields (Scope, Target, Category, Key) */}
              {mode === "create" && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
                    gap: 10,
                    padding: 10,
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-canvas)",
                  }}
                >
                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                      作用域 (Scope)
                    </label>
                    <select
                      aria-label="新卡作用域"
                      data-testid="memory-form-scope"
                      className="ui-select"
                      value={formScope}
                      onChange={(e) => setFormScope(e.target.value as MemoryCardScope)}
                    >
                      <option value="global">全局 (Global)</option>
                      <option value="project">项目 (Project)</option>
                      <option value="bot">Bot</option>
                    </select>
                  </div>

                  {formScope === "project" && (
                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                        目标项目
                      </label>
                      {projects.length > 0 ? (
                        <select
                          aria-label="目标项目"
                          data-testid="memory-form-project"
                          className="ui-select"
                          value={formProjectId}
                          onChange={(e) => setFormProjectId(e.target.value)}
                        >
                          <option value="">请选择项目...</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label="目标项目 ID"
                          className="ui-input mono"
                          placeholder="project-id"
                          value={formProjectId}
                          {...ime.compositionProps}
                          onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                          onChange={(e) => setFormProjectId(e.target.value)}
                        />
                      )}
                    </div>
                  )}

                  {formScope === "bot" && (
                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                        目标 Bot
                      </label>
                      {botId ? (
                        <input
                          aria-label="目标 Bot"
                          className="ui-input mono"
                          value={resolvedFormBotId}
                          readOnly
                          disabled
                        />
                      ) : bots.length > 0 ? (
                        <select
                          aria-label="目标 Bot"
                          data-testid="memory-form-bot"
                          className="ui-select"
                          value={formBotId}
                          onChange={(e) => setFormBotId(e.target.value)}
                        >
                          <option value="">请选择 Bot...</option>
                          {bots.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label="目标 Bot ID"
                          className="ui-input mono"
                          placeholder="bot-id"
                          value={formBotId}
                          {...ime.compositionProps}
                          onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                          onChange={(e) => setFormBotId(e.target.value)}
                        />
                      )}
                    </div>
                  )}

                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                      分类 (Category)
                    </label>
                    <select
                      aria-label="新卡分类"
                      data-testid="memory-form-category"
                      className="ui-select"
                      value={formCategory}
                      onChange={(e) => setFormCategory(e.target.value as MemoryCardCategory)}
                    >
                      {MEMORY_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {MEMORY_CATEGORY_META[cat].label} ({cat})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                      卡键名 (Key)
                    </label>
                    <input
                      aria-label="卡键名"
                      data-testid="memory-form-key"
                      className="ui-input mono"
                      placeholder="例如：build-pnpm-offline"
                      value={formKey}
                      {...ime.compositionProps}
                      onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                      onChange={(e) => setFormKey(e.target.value)}
                    />
                    {trimmedKey.length > 0 && !keyValid && (
                      <div style={{ fontSize: 11, color: "var(--status-danger)", marginTop: 3 }}>
                        仅支持小写字母、数字、点(.)、下划线(_)与连字符(-)
                      </div>
                    )}
                    {duplicateExistingCard && (
                      <div
                        data-testid="memory-duplicate-warning"
                        role="alert"
                        style={{ fontSize: 11, color: "var(--status-warn)", marginTop: 3 }}
                      >
                        已存在同键名现态卡 ({duplicateExistingCard.key})，保存前将提示确认是否覆盖
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Summary Field with <= 160 chars Counter */}
              <div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 4,
                  }}
                >
                  <label htmlFor="memory-summary-input" style={{ fontSize: 12, fontWeight: 600 }}>
                    一句话摘要 (Summary)
                  </label>
                  <span
                    data-testid="memory-summary-counter"
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: summaryOverCap
                        ? "var(--status-danger)"
                        : summaryLength >= 140
                          ? "var(--status-warn)"
                          : "var(--text-muted)",
                    }}
                  >
                    {summaryLength} / {MEMORY_SUMMARY_MAX_CHARS}
                  </span>
                </div>
                <input
                  id="memory-summary-input"
                  data-testid="memory-summary-input"
                  className="ui-input"
                  placeholder="160 字以内，供系统索引召回与列表一览..."
                  value={formSummary}
                  {...ime.compositionProps}
                  onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                  onChange={(e) => setFormSummary(e.target.value)}
                />
              </div>

              {/* Markdown Content Editor + Live UTF-8 Byte Counter vs 2048 B Hard Cap */}
              <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 200 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    marginBottom: 5,
                  }}
                >
                  <label htmlFor="memory-content-input" style={{ fontSize: 12, fontWeight: 600 }}>
                    现态正文 (Markdown)
                  </label>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span
                      data-testid="memory-byte-counter"
                      data-budget-level={byteBudget.level}
                      className={`${badgeClassForLevel(byteBudget.level)} mono`}
                      style={{ fontSize: 10.5 }}
                    >
                      {byteBudget.byteSize} B / {byteBudget.maxBytes} B ({byteBudget.pct}%)
                    </span>
                    <button
                      type="button"
                      className={`ui-btn ui-btn-xs ${previewMarkdown ? "ui-btn-selected" : "ui-btn-subtle"}`}
                      data-testid="memory-preview-toggle"
                      onClick={() => setPreviewMarkdown((v) => !v)}
                    >
                      <Eye size={12} />
                      <span>{previewMarkdown ? "编辑" : "预览"}</span>
                    </button>
                  </div>
                </div>

                {/* Byte Utilization Progress Strip */}
                <div
                  style={{
                    height: 4,
                    width: "100%",
                    borderRadius: 999,
                    background: "var(--bg-subtle)",
                    overflow: "hidden",
                    marginBottom: 6,
                  }}
                >
                  <div
                    data-testid="memory-byte-progress"
                    data-level={byteBudget.level}
                    style={{
                      width: `${byteBudget.pct}%`,
                      height: "100%",
                      borderRadius: 999,
                      background: barColorForLevel(byteBudget.level),
                      transition: "width 150ms ease",
                    }}
                  />
                </div>

                {previewMarkdown ? (
                  <div
                    data-testid="memory-markdown-preview"
                    style={{
                      flex: 1,
                      minHeight: 180,
                      overflowY: "auto",
                      padding: 12,
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-canvas)",
                    }}
                  >
                    <MarkdownRenderer
                      content={formContent || "_暂无内容_"}
                      eventId={`mem_preview_${trimmedKey || "new"}`}
                      theme={theme}
                    />
                  </div>
                ) : (
                  <textarea
                    id="memory-content-input"
                    data-testid="memory-content-input"
                    className="ui-input mono"
                    style={{
                      flex: 1,
                      minHeight: 190,
                      resize: "vertical",
                      lineHeight: 1.55,
                      fontSize: 12.5,
                      padding: 10,
                    }}
                    placeholder="记录当前有效状态、约定、避坑点或命令（覆写式维护，严禁写入密钥/Token）..."
                    value={formContent}
                    {...ime.compositionProps}
                    onChange={(e) => setFormContent(e.target.value)}
                  />
                )}

                {byteBudget.overCap && (
                  <div
                    data-testid="memory-byte-overcap-warning"
                    style={{
                      marginTop: 5,
                      fontSize: 11.5,
                      color: "var(--status-danger)",
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <ShieldAlert size={13} />
                    <span>
                      已超出单卡 {MEMORY_CARD_MAX_BYTES} B 硬上限（超出{" "}
                      {byteBudget.byteSize - MEMORY_CARD_MAX_BYTES} B），请精简内容后再保存，或升级为完整 Skill。
                    </span>
                  </div>
                )}
              </div>

              {/* Optional TTL Days & Commit Message */}
              <div className="nous-form-grid-2">
                <div>
                  <label htmlFor="memory-ttl-input" style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    有效期 TTL (天，留空为长期)
                  </label>
                  <input
                    id="memory-ttl-input"
                    data-testid="memory-ttl-input"
                    type="number"
                    min={1}
                    max={3650}
                    className="ui-input mono"
                    placeholder="例如 30"
                    value={formTtlDays}
                    {...ime.compositionProps}
                    onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                    onChange={(e) => setFormTtlDays(e.target.value)}
                  />
                  {!parsedTtl.valid && (
                    <div style={{ fontSize: 11, color: "var(--status-danger)", marginTop: 3 }}>
                      请输入 1~3650 的整数，或留空
                    </div>
                  )}
                </div>

                <div>
                  <label htmlFor="memory-commit-msg-input" style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    提交说明 (可选)
                  </label>
                  <input
                    id="memory-commit-msg-input"
                    data-testid="memory-commit-msg-input"
                    className="ui-input"
                    placeholder="默认自动生成 memory(...): upsert ..."
                    value={formCommitMessage}
                    {...ime.compositionProps}
                    onKeyDown={(e) => {
                      if (shouldHandleMemoryShortcut(e, "submit_enter")) {
                        if (!ime.isImeEnterOrComposing(e) && canSave) {
                          e.preventDefault();
                          void handleSave();
                        }
                      }
                    }}
                    onChange={(e) => setFormCommitMessage(e.target.value)}
                  />
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Delete Confirmation Dialog with Optional Reason */}
      <Dialog.Root open={deleteOpen} onOpenChange={setDeleteOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content" style={{ width: "min(430px, calc(100vw - 24px))" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                删除现态记忆卡
              </Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description style={{ margin: "0 0 12px", fontSize: 12.5, color: "var(--text-muted)" }}>
              确定删除 <code className="mono">{selectedDetail?.key}</code>？删除将写入知识库 Git 历史，随时可一键回滚恢复。
            </Dialog.Description>
            <div style={{ marginBottom: 14 }}>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                删除原因 (可选)
              </label>
              <input
                data-testid="memory-delete-reason-input"
                className="ui-input"
                placeholder="例如：已过期 / 迁移至正式 Skill"
                value={deleteReason}
                {...ime.compositionProps}
                onKeyDown={(e) => {
                  if (shouldHandleMemoryShortcut(e, "submit_enter") && !ime.isImeEnterOrComposing(e)) {
                    e.preventDefault();
                    void handleConfirmDelete();
                  }
                }}
                onChange={(e) => setDeleteReason(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="ui-btn ui-btn-sm" onClick={() => setDeleteOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-danger ui-btn-sm"
                data-testid="memory-delete-confirm-btn"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
              >
                <Trash2 size={13} />
                <span>{deleting ? "删除中..." : "确认删除"}</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Promote-to-Draft Dialog */}
      <Dialog.Root open={promoteOpen} onOpenChange={setPromoteOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content" style={{ width: "min(450px, calc(100vw - 24px))" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                升级为正式知识提案 (Promote to Draft)
              </Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description style={{ margin: "0 0 12px", fontSize: 12.5, color: "var(--text-muted)" }}>
              将高频验证过的现态记忆 <code className="mono">{selectedDetail?.key}</code> 转化为待审批草案，提交后可在「需要你」面板审核落库。
            </Dialog.Description>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                  目标知识类型
                </label>
                <div className="nous-segmented" role="radiogroup" aria-label="目标提案类型">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={promoteKind === "skill"}
                    data-active={promoteKind === "skill"}
                    data-testid="memory-promote-kind-skill"
                    className="nous-segmented-item"
                    onClick={() => setPromoteKind("skill")}
                  >
                    Skill 草案 (SKILL.md)
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={promoteKind === "invariant"}
                    data-active={promoteKind === "invariant"}
                    data-testid="memory-promote-kind-invariant"
                    className="nous-segmented-item"
                    onClick={() => setPromoteKind("invariant")}
                  >
                    硬约束草案 (INVARIANTS.md)
                  </button>
                </div>
              </div>

              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  提案标题 (可选)
                </label>
                <input
                  data-testid="memory-promote-title-input"
                  className="ui-input"
                  placeholder={selectedDetail?.summary || selectedDetail?.key}
                  value={promoteTitle}
                  {...ime.compositionProps}
                  onKeyDown={(e) => {
                    if (shouldHandleMemoryShortcut(e, "submit_enter") && !ime.isImeEnterOrComposing(e)) {
                      e.preventDefault();
                      void handleConfirmPromote();
                    }
                  }}
                  onChange={(e) => setPromoteTitle(e.target.value)}
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 2 }}>
                <button type="button" className="ui-btn ui-btn-sm" onClick={() => setPromoteOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  data-testid="memory-promote-confirm-btn"
                  disabled={promoting}
                  onClick={() => void handleConfirmPromote()}
                >
                  <Sparkles size={13} />
                  <span>{promoting ? "提交中..." : "生成提案草案"}</span>
                </button>
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
