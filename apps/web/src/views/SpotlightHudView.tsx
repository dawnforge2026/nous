import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowUpRight,
  Bot,
  Check,
  ClipboardPaste,
  CornerDownLeft,
  FileText,
  Globe,
  HelpCircle,
  Inbox,
  Loader2,
  Pin,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import {
  formatRelativeTime,
  hubFetch,
  normalizePermissionCapability,
  type ApprovalDecision,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type InboxPayload,
  type NodeSummary,
  type PendingApprovalRecord,
  type ResolvedTheme,
  type SessionSummary,
} from "../lib/api.js";
import { routeToHash } from "../lib/app-routing.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import { isMacOS, macDragRegionProps } from "../lib/platform.js";
import {
  detectActiveSlashTemplateQuery,
  fetchPromptTemplates,
  filterPromptTemplates,
  renderPromptTemplate,
  type PromptTemplateRecord,
} from "../lib/prompt-templates.js";
import {
  focusDesktopMainWithRoute,
  hideDesktopSpotlightHud,
  isTauriDesktop,
  readDesktopClipboardText,
  setSpotlightPinnedOrBusy,
  subscribeSpotlightOpened,
} from "../lib/tauri-bridge.js";

export const SPOTLIGHT_LAST_BOT_STORAGE_KEY = "nous.spotlight.lastBotId";

export interface ParsedSpotlightInput {
  matchedBot: BotSummary | null;
  cleanPrompt: string;
  activeBotQuery: string | null;
  activeTemplateQuery: string | null;
}

export type SpotlightNeedsYouItem =
  | {
      kind: "approval";
      id: string;
      isHardL2: boolean;
      title: string;
      subtitle: string;
      botName: string;
      matchedRule?: string;
      createdAt: number;
      hashRoute: string;
      approval: PendingApprovalRecord;
    }
  | {
      kind: "decision";
      id: string;
      title: string;
      subtitle: string;
      botName: string;
      createdAt: number;
      hashRoute: string;
      decision: DecisionRequestRecord;
    }
  | {
      kind: "takeover";
      id: string;
      title: string;
      subtitle: string;
      botName: string;
      createdAt: number;
      hashRoute: string;
      takeover: BrowserTakeoverRecord;
    };

/**
 * Mirrors NeedsYouView's strict Hard L2 risk classification: Hard L2 approvals MUST NEVER
 * expose a 1-click inline approve button in Spotlight HUD.
 */
export function isHardL2Approval(
  item: Pick<PendingApprovalRecord, "denyAllowSession">,
): boolean {
  return item.denyAllowSession === true;
}

function readSavedSpotlightBotId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const saved = window.localStorage.getItem(SPOTLIGHT_LAST_BOT_STORAGE_KEY)?.trim();
    return saved || null;
  } catch {
    return null;
  }
}

function saveSpotlightBotId(botId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SPOTLIGHT_LAST_BOT_STORAGE_KEY, botId);
  } catch {
    // Ignore storage restrictions
  }
}

/**
 * Picks the default target bot for Spotlight Quick-Dispatch:
 * 1. Last-used bot if still present
 * 2. First bot whose default node is online
 * 3. First available bot
 */
export function resolveDefaultSpotlightBot(
  bots: readonly BotSummary[],
  nodes: readonly NodeSummary[],
  lastBotId?: string | null,
): BotSummary | null {
  if (bots.length === 0) return null;
  if (lastBotId) {
    const saved = bots.find((b) => b.id === lastBotId);
    if (saved) return saved;
  }
  const onlineNodeIds = new Set(nodes.filter((n) => n.status === "online").map((n) => n.id));
  const onlineBot = bots.find((b) => onlineNodeIds.has(b.defaultNodeId));
  return onlineBot ?? bots[0] ?? null;
}

function matchBotByHandle(token: string, bots: readonly BotSummary[]): BotSummary | null {
  const lower = token.trim().toLowerCase();
  if (!lower) return null;
  return (
    bots.find((b) => b.slug?.toLowerCase() === lower) ??
    bots.find((b) => b.id.toLowerCase() === lower) ??
    bots.find((b) => b.name.toLowerCase() === lower) ??
    null
  );
}

/**
 * Parses leading `@bot` mention and `/template` trigger queries from the Spotlight input text.
 */
export function parseSpotlightInput(
  raw: string,
  bots: readonly BotSummary[],
): ParsedSpotlightInput {
  const trimmedStart = raw.trimStart();

  // Active leading `@query` autocomplete (no space yet)
  if (trimmedStart.startsWith("@")) {
    const spaceIdx = trimmedStart.search(/[\s\n\r]/);
    if (spaceIdx === -1) {
      const token = trimmedStart.slice(1);
      return {
        matchedBot: matchBotByHandle(token, bots),
        cleanPrompt: "",
        activeBotQuery: token,
        activeTemplateQuery: null,
      };
    }
    const token = trimmedStart.slice(1, spaceIdx);
    const rest = trimmedStart.slice(spaceIdx + 1).trimStart();
    const matched = matchBotByHandle(token, bots);
    if (matched) {
      return {
        matchedBot: matched,
        cleanPrompt: rest,
        activeBotQuery: null,
        activeTemplateQuery: detectActiveSlashTemplateQuery(rest),
      };
    }
  }

  return {
    matchedBot: null,
    cleanPrompt: raw,
    activeBotQuery: null,
    activeTemplateQuery: detectActiveSlashTemplateQuery(trimmedStart),
  };
}

/**
 * Extracts up to `limit` (default 3) top actionable Needs You items for inline Spotlight triage.
 */
export function buildSpotlightNeedsYouItems(
  inbox: InboxPayload | null,
  bots: readonly BotSummary[],
  limit = 3,
): SpotlightNeedsYouItem[] {
  if (!inbox || limit <= 0) return [];
  const botNameById = new Map(bots.map((b) => [b.id, b.name]));
  const items: SpotlightNeedsYouItem[] = [];

  for (const approval of inbox.pendingApprovals ?? []) {
    items.push({
      kind: "approval",
      id: `approval:${approval.approvalId}`,
      isHardL2: isHardL2Approval(approval),
      title: approval.toolName || "L2 操作审批",
      subtitle: approval.summary || approval.commandPreview || "等待确认执行",
      botName: botNameById.get(approval.botId) ?? approval.botId,
      matchedRule: approval.matchedRule,
      createdAt: approval.createdAt,
      hashRoute: approval.sessionId
        ? routeToHash({ kind: "session", sessionId: approval.sessionId })
        : "#/inbox",
      approval,
    });
  }

  for (const decision of inbox.pendingDecisions ?? []) {
    items.push({
      kind: "decision",
      id: `decision:${decision.id}`,
      title: decision.title || "待你决策",
      subtitle: decision.question || "Bot 等待你的明确决策",
      botName: botNameById.get(decision.botId) ?? decision.botId,
      createdAt: decision.createdAt,
      hashRoute: decision.sessionId
        ? routeToHash({ kind: "session", sessionId: decision.sessionId })
        : "#/inbox",
      decision,
    });
  }

  for (const takeover of inbox.pendingTakeovers ?? []) {
    items.push({
      kind: "takeover",
      id: `takeover:${takeover.id}`,
      title: `浏览器接管 · ${takeover.profileId || takeover.nodeId}`,
      subtitle: takeover.reason || "需要人工接管完成登录或验证",
      botName: (takeover.botId && botNameById.get(takeover.botId)) || takeover.nodeId,
      createdAt: takeover.createdAt,
      hashRoute: routeToHash({
        kind: "browser",
        nodeId: takeover.nodeId,
        profileId: takeover.profileId,
        leaseId: takeover.leaseId ?? undefined,
        takeoverId: takeover.id,
        mode: "interactive",
      }),
      takeover,
    });
  }

  return items.slice(0, limit);
}

/**
 * Dispatches a Spotlight Quick-Dispatch prompt to Hub (`POST /api/v1/sessions` +
 * `POST /api/v1/sessions/:id/turns`), then either jumps `"main"` to the new session
 * (`openInMain === true`) or hides the Spotlight HUD (`openInMain === false`).
 */
export async function dispatchSpotlightPrompt(params: {
  hubUrl: string;
  bot: Pick<BotSummary, "id" | "homeDir" | "permissionPolicy">;
  prompt: string;
  openInMain: boolean;
}): Promise<{ sessionId: string }> {
  const created = await hubFetch<{ session: SessionSummary }>(params.hubUrl, "/api/v1/sessions", {
    method: "POST",
    body: JSON.stringify({
      botId: params.bot.id,
      source: isTauriDesktop() ? "desktop" : "web",
    }),
  });
  const newSessionId = created.session.id;
  await hubFetch(params.hubUrl, `/api/v1/sessions/${encodeURIComponent(newSessionId)}/turns`, {
    method: "POST",
    headers: {
      "x-caller-id": "nous-spotlight",
      "idempotency-key": `spotlight_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    },
    body: JSON.stringify({
      userPrompt: params.prompt,
      ...(params.bot.homeDir ? { cwd: params.bot.homeDir } : {}),
      permissionLevel: normalizePermissionCapability(params.bot.permissionPolicy),
    }),
  });

  saveSpotlightBotId(params.bot.id);
  if (params.openInMain) {
    await focusDesktopMainWithRoute(routeToHash({ kind: "session", sessionId: newSessionId }));
  } else {
    await hideDesktopSpotlightHud();
  }
  return { sessionId: newSessionId };
}

/**
 * Resolves a Soft L2 approval inline via `/api/v1/approvals/:id/resolve`.
 * Hard L2 approvals NEVER execute inline approval: they redirect to main window review instead.
 */
export async function resolveSpotlightApprovalAction(params: {
  hubUrl: string;
  approval: PendingApprovalRecord;
  decision: Extract<ApprovalDecision, "allow_once" | "reject">;
}): Promise<"resolved" | "redirected_hard_l2"> {
  if (isHardL2Approval(params.approval) && params.decision !== "reject") {
    await focusDesktopMainWithRoute(
      params.approval.sessionId
        ? routeToHash({ kind: "session", sessionId: params.approval.sessionId })
        : "#/inbox",
    );
    return "redirected_hard_l2";
  }
  await hubFetch(
    params.hubUrl,
    `/api/v1/approvals/${encodeURIComponent(params.approval.approvalId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify({
        sessionId: params.approval.sessionId,
        decision: params.decision,
        resolvedBy: "owner-cockpit",
      }),
    },
  );
  return "resolved";
}

/**
 * Handles Spotlight Escape press: closes an open picker menu first, otherwise immediately
 * invokes `hideDesktopSpotlightHud()`.
 */
export async function triggerSpotlightEscape(params: {
  menuOpen: boolean;
  onCloseMenu?: () => void;
  onDismiss?: () => void;
}): Promise<"closed_menu" | "hidden"> {
  if (params.menuOpen) {
    params.onCloseMenu?.();
    return "closed_menu";
  }
  await hideDesktopSpotlightHud();
  params.onDismiss?.();
  return "hidden";
}

export interface SpotlightHudViewProps {
  hubUrl: string;
  booting?: boolean;
  theme?: ResolvedTheme;
  bots: BotSummary[];
  nodes: NodeSummary[];
  inbox: InboxPayload | null;
  /** Optional override for tests to inject templates synchronously without network fetch. */
  initialTemplates?: PromptTemplateRecord[];
  onRefreshInbox?: () => void;
  onRefreshSessions?: () => void;
  onDismiss?: () => void;
}

export function SpotlightHudView({
  hubUrl,
  booting = false,
  theme = "light",
  bots,
  nodes,
  inbox,
  initialTemplates,
  onRefreshInbox,
  onRefreshSessions,
  onDismiss,
}: SpotlightHudViewProps) {
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const ime = useImeCompositionGuard();
  const isMac = isMacOS();

  const defaultBot = useMemo(
    () => resolveDefaultSpotlightBot(bots, nodes, readSavedSpotlightBotId()),
    [bots, nodes],
  );
  const [selectedBotId, setSelectedBotId] = useState<string | null>(() => defaultBot?.id ?? null);
  const [promptText, setPromptText] = useState("");
  const [botPickerOpen, setBotPickerOpen] = useState(false);
  const [templatePickerForced, setTemplatePickerForced] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [templates, setTemplates] = useState<PromptTemplateRecord[]>(() => initialTemplates ?? []);
  const [dispatching, setDispatching] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; message: string } | null>(null);

  // Keep Tauri Spotlight blur-guard flag synced when pinned or actively submitting/resolving
  const spotlightGuardActive = pinned || dispatching || Boolean(busyApprovalId);
  useEffect(() => {
    void setSpotlightPinnedOrBusy(spotlightGuardActive);
  }, [spotlightGuardActive]);
  useEffect(() => {
    return () => {
      void setSpotlightPinnedOrBusy(false);
    };
  }, []);

  useEffect(() => {
    if (!selectedBotId && defaultBot) {
      setSelectedBotId(defaultBot.id);
    } else if (selectedBotId && bots.length > 0 && !bots.some((b) => b.id === selectedBotId)) {
      setSelectedBotId(defaultBot?.id ?? null);
    }
  }, [selectedBotId, defaultBot, bots]);

  const parsedInput = useMemo(() => parseSpotlightInput(promptText, bots), [promptText, bots]);
  const effectiveBot = useMemo(() => {
    if (parsedInput.matchedBot) return parsedInput.matchedBot;
    if (selectedBotId) {
      const explicit = bots.find((b) => b.id === selectedBotId);
      if (explicit) return explicit;
    }
    return defaultBot;
  }, [parsedInput.matchedBot, selectedBotId, bots, defaultBot]);

  const onlineNodeIds = useMemo(
    () => new Set(nodes.filter((n) => n.status === "online").map((n) => n.id)),
    [nodes],
  );

  // Auto-focus input on mount & whenever Tauri summons the Spotlight window
  useEffect(() => {
    const focusInput = () => {
      setFeedback(null);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    };
    focusInput();
    const unsub = subscribeSpotlightOpened(focusInput);
    const onWinFocus = () => {
      inputRef.current?.focus();
    };
    window.addEventListener("focus", onWinFocus);
    return () => {
      unsub();
      window.removeEventListener("focus", onWinFocus);
    };
  }, []);

  // Load prompt templates for the active bot (reusing existing Hub template catalog)
  useEffect(() => {
    if (initialTemplates) return;
    if (!hubUrl) return;
    const controller = new AbortController();
    void fetchPromptTemplates(hubUrl, {
      botId: effectiveBot?.id,
      signal: controller.signal,
    })
      .then((list) => setTemplates(list))
      .catch(() => {
        // Non-blocking: Spotlight remains usable without templates
      });
    return () => controller.abort();
  }, [hubUrl, effectiveBot?.id, initialTemplates]);

  const filteredBots = useMemo(() => {
    const q = (parsedInput.activeBotQuery ?? "").trim().toLowerCase();
    if (!q) return bots;
    return bots.filter((b) => {
      const hay = `${b.name} ${b.slug ?? ""} ${b.id} ${b.description ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [bots, parsedInput.activeBotQuery]);

  const showBotMenu = botPickerOpen || parsedInput.activeBotQuery !== null;
  const templateQuery = templatePickerForced
    ? (parsedInput.activeTemplateQuery ?? "")
    : parsedInput.activeTemplateQuery;
  const filteredTemplates = useMemo(() => {
    if (templateQuery === null) return [];
    return filterPromptTemplates(templates, templateQuery).slice(0, 6);
  }, [templates, templateQuery]);
  const showTemplateMenu = !showBotMenu && templateQuery !== null && filteredTemplates.length > 0;

  useEffect(() => {
    setHighlightedIndex(0);
  }, [showBotMenu, showTemplateMenu, parsedInput.activeBotQuery, templateQuery]);

  const totalActionableCount = useMemo(() => {
    if (!inbox) return 0;
    return (
      (inbox.pendingApprovals?.length ?? 0) +
      (inbox.pendingDecisions?.length ?? 0) +
      (inbox.pendingTakeovers?.length ?? 0)
    );
  }, [inbox]);

  const topNeedsYou = useMemo(
    () => buildSpotlightNeedsYouItems(inbox, bots, 3),
    [inbox, bots],
  );

  const handleHide = useCallback(async () => {
    setBotPickerOpen(false);
    setTemplatePickerForced(false);
    setPinned(false);
    await setSpotlightPinnedOrBusy(false);
    await hideDesktopSpotlightHud();
    onDismiss?.();
  }, [onDismiss]);

  const handleSelectBot = useCallback(
    (bot: BotSummary) => {
      setSelectedBotId(bot.id);
      saveSpotlightBotId(bot.id);
      setBotPickerOpen(false);
      // If user was typing `@partial`, remove the leading `@partial` token cleanly
      if (parsedInput.activeBotQuery !== null) {
        setPromptText("");
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    },
    [parsedInput.activeBotQuery],
  );

  const handleInsertTemplate = useCallback(
    (tpl: PromptTemplateRecord) => {
      const { rendered } = renderPromptTemplate(tpl);
      setTemplatePickerForced(false);
      if (parsedInput.matchedBot) {
        const handle = parsedInput.matchedBot.slug || parsedInput.matchedBot.name;
        setPromptText(`@${handle} ${rendered}`);
      } else {
        setPromptText(rendered);
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    },
    [parsedInput.matchedBot],
  );

  const handlePasteClipboard = useCallback(async () => {
    const text = await readDesktopClipboardText();
    if (!text || !text.trim()) {
      toast.info("剪贴板暂无可粘贴的文本");
      return;
    }
    setPromptText((prev) => (prev.trim().length > 0 ? `${prev}\n${text}` : text));
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const handleDispatch = useCallback(
    async (openInMain: boolean) => {
      if (dispatching) return;
      const targetBot = effectiveBot;
      const promptBody = parsedInput.cleanPrompt.trim();
      if (!targetBot) {
        setFeedback({ kind: "err", message: "暂无可用 Bot，请先在主窗口创建一个 Bot" });
        return;
      }
      if (!promptBody) {
        setFeedback({ kind: "err", message: "请输入要派发的任务内容" });
        inputRef.current?.focus();
        return;
      }

      setDispatching(true);
      setFeedback(null);
      try {
        await dispatchSpotlightPrompt({
          hubUrl,
          bot: targetBot,
          prompt: promptBody,
          openInMain,
        });
        setPromptText("");
        setBotPickerOpen(false);
        setTemplatePickerForced(false);
        setFeedback({
          kind: "ok",
          message: `已派发给 ${targetBot.name}`,
        });
        onRefreshSessions?.();
        if (!openInMain) {
          onDismiss?.();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "派单失败，请检查 Hub 连接";
        setFeedback({ kind: "err", message: msg });
        toast.error(msg);
      } finally {
        setDispatching(false);
      }
    },
    [dispatching, effectiveBot, parsedInput.cleanPrompt, hubUrl, onRefreshSessions, onDismiss],
  );

  const handleResolveSoftApproval = useCallback(
    async (approval: PendingApprovalRecord, decision: Extract<ApprovalDecision, "allow_once" | "reject">) => {
      setBusyApprovalId(approval.approvalId);
      try {
        const outcome = await resolveSpotlightApprovalAction({
          hubUrl,
          approval,
          decision,
        });
        if (outcome === "redirected_hard_l2") {
          return;
        }
        setFeedback({
          kind: "ok",
          message: decision === "reject" ? "已拒绝 L2 操作" : "已放行 L2 操作",
        });
        onRefreshInbox?.();
        onRefreshSessions?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "审批操作失败";
        setFeedback({ kind: "err", message: msg });
        toast.error(msg);
      } finally {
        setBusyApprovalId(null);
      }
    },
    [hubUrl, onRefreshInbox, onRefreshSessions],
  );

  const handleOpenInMain = useCallback(async (hashRoute: string) => {
    await focusDesktopMainWithRoute(hashRoute);
  }, []);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (ime.isImeEnterOrComposing(e)) return;

    if (e.key === "Escape") {
      e.preventDefault();
      void triggerSpotlightEscape({
        menuOpen: showBotMenu || showTemplateMenu,
        onCloseMenu: () => {
          setBotPickerOpen(false);
          setTemplatePickerForced(false);
        },
        onDismiss,
      });
      return;
    }

    if (showBotMenu && filteredBots.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((i) => (i + 1) % filteredBots.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((i) => (i - 1 + filteredBots.length) % filteredBots.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const picked = filteredBots[highlightedIndex] ?? filteredBots[0];
        if (picked) handleSelectBot(picked);
        return;
      }
    }

    if (showTemplateMenu && filteredTemplates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((i) => (i + 1) % filteredTemplates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((i) => (i - 1 + filteredTemplates.length) % filteredTemplates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const picked = filteredTemplates[highlightedIndex] ?? filteredTemplates[0];
        if (picked) handleInsertTemplate(picked);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const openInMain = Boolean(e.metaKey || e.ctrlKey);
      void handleDispatch(openInMain);
    }
  };

  const isDark = theme === "dark";

  if (booting) {
    return (
      <div
        data-testid="spotlight-booting"
        style={{
          width: "100%",
          height: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          background: isTauriDesktop() ? "transparent" : "var(--bg-canvas)",
          color: "var(--text-muted)",
          fontSize: 13,
        }}
      >
        <RefreshCw size={14} className="nous-spin" color="var(--accent-primary)" />
        <span>正在连接 Nous Hub...</span>
      </div>
    );
  }

  return (
    <div
      data-testid="spotlight-hud"
      data-theme={theme}
      style={{
        width: "100%",
        height: "100%",
        minHeight: "100vh",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        padding: isTauriDesktop() ? 8 : "44px 16px 24px",
        boxSizing: "border-box",
        background: isTauriDesktop() ? "transparent" : "var(--bg-canvas)",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 624,
          borderRadius: 16,
          background: "var(--bg-surface)",
          border: "1px solid var(--border-strong)",
          boxShadow: isDark
            ? "0 20px 52px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255, 255, 255, 0.06)"
            : "0 20px 48px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Top Bar: Brand + Target Bot Pill + Clipboard & Template Actions */}
        <div
          {...macDragRegionProps(isTauriDesktop())}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "10px 14px 8px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-elevated)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span
              style={{
                width: 24,
                height: 24,
                borderRadius: 7,
                background: "var(--accent-primary)",
                color: "#fff",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Sparkles size={13} />
            </span>
            <button
              type="button"
              data-testid="spotlight-bot-pill"
              onClick={() => {
                setTemplatePickerForced(false);
                setBotPickerOpen((v) => !v);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "4px 10px",
                borderRadius: 999,
                border: "1px solid var(--border-strong)",
                background: "var(--bg-surface)",
                color: "var(--text-primary)",
                fontSize: 12.5,
                fontWeight: 600,
                cursor: "pointer",
                maxWidth: 230,
                minWidth: 0,
              }}
              title={
                effectiveBot
                  ? `切换派单目标 Bot：${effectiveBot.name}${effectiveBot.slug ? ` (@${effectiveBot.slug})` : ""}（或在输入框输入 @名称）`
                  : "切换派单目标 Bot（或在输入框输入 @名称）"
              }
            >
              <Bot size={13} color="var(--accent-primary)" />
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {effectiveBot ? `@${effectiveBot.slug || effectiveBot.name}` : "选择 Bot"}
              </span>
              {effectiveBot && (
                <span
                  aria-label={onlineNodeIds.has(effectiveBot.defaultNodeId) ? "节点在线" : "节点离线"}
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: onlineNodeIds.has(effectiveBot.defaultNodeId)
                      ? "var(--status-ok, #16a34a)"
                      : "var(--text-muted)",
                    flexShrink: 0,
                  }}
                />
              )}
            </button>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="spotlight-template-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => {
                setBotPickerOpen(false);
                setTemplatePickerForced((v) => !v);
                inputRef.current?.focus();
              }}
              title="插入提示词模板 (/template)"
            >
              <FileText size={12} />
              <span>/模板</span>
            </button>
            <button
              type="button"
              data-testid="spotlight-paste-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => void handlePasteClipboard()}
              title="从剪贴板粘贴文本"
            >
              <ClipboardPaste size={12} />
              <span>粘贴剪贴板</span>
            </button>
            <button
              type="button"
              data-testid="spotlight-pin-btn"
              data-pinned={pinned ? "true" : "false"}
              aria-pressed={pinned}
              className={`ui-btn ui-btn-xs ${pinned ? "ui-btn-selected" : "ui-btn-ghost"}`}
              onClick={() => setPinned((v) => !v)}
              title={pinned ? "取消固定（失焦时自动隐藏）" : "固定窗口（失焦不自动隐藏）"}
              aria-label={pinned ? "取消固定快速派单窗口" : "固定快速派单窗口"}
            >
              <Pin size={12} />
            </button>
            <button
              type="button"
              data-testid="spotlight-close-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-label="关闭快速派单"
              onClick={() => void handleHide()}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        {/* Quick-Dispatch Input Bar */}
        <div style={{ padding: "12px 14px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
          <textarea
            ref={inputRef}
            data-testid="spotlight-input"
            rows={2}
            value={promptText}
            onChange={(e) => {
              setPromptText(e.target.value);
              if (feedback) setFeedback(null);
            }}
            onKeyDown={handleInputKeyDown}
            {...ime.compositionProps}
            placeholder={
              effectiveBot
                ? `向 ${effectiveBot.name} 快速派单… 支持 @bot 切换、/template 插入模板`
                : "输入要派发的任务… 支持 @bot 与 /template"
            }
            style={{
              width: "100%",
              resize: "none",
              border: "none",
              outline: "none",
              background: "transparent",
              color: "var(--text-primary)",
              fontSize: 15,
              lineHeight: 1.5,
              fontFamily: "inherit",
              padding: 0,
              minHeight: 48,
              maxHeight: 112,
            }}
          />

          {/* @bot Autocomplete Popover */}
          {showBotMenu && (
            <div
              data-testid="spotlight-bot-menu"
              role="listbox"
              aria-label="选择目标 Bot"
              style={{
                borderRadius: 10,
                border: "1px solid var(--border-strong)",
                background: "var(--bg-elevated)",
                padding: 4,
                display: "flex",
                flexDirection: "column",
                gap: 2,
                maxHeight: 150,
                overflowY: "auto",
              }}
            >
              {filteredBots.length === 0 ? (
                <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-muted)" }}>
                  未找到匹配的 Bot
                </div>
              ) : (
                filteredBots.map((bot, idx) => {
                  const active = idx === highlightedIndex;
                  const online = onlineNodeIds.has(bot.defaultNodeId);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid={`spotlight-bot-option-${bot.slug || bot.id}`}
                      onClick={() => handleSelectBot(bot)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        width: "100%",
                        textAlign: "left",
                        padding: "6px 10px",
                        borderRadius: 7,
                        border: "none",
                        cursor: "pointer",
                        background: active ? "var(--bg-hover)" : "transparent",
                        color: "var(--text-primary)",
                        fontSize: 12.5,
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <Bot size={13} color="var(--accent-primary)" />
                        <strong>{bot.name}</strong>
                        {bot.slug && (
                          <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                            @{bot.slug}
                          </span>
                        )}
                      </span>
                      <span
                        className="ui-badge"
                        style={{
                          fontSize: 10.5,
                          color: online ? "var(--status-ok, #16a34a)" : "var(--text-muted)",
                        }}
                      >
                        {online ? "在线" : "离线"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {/* /template Quick Insertion Popover */}
          {showTemplateMenu && (
            <div
              data-testid="spotlight-template-menu"
              role="listbox"
              aria-label="插入提示词模板"
              style={{
                borderRadius: 10,
                border: "1px solid var(--border-strong)",
                background: "var(--bg-elevated)",
                padding: 4,
                display: "flex",
                flexDirection: "column",
                gap: 2,
                maxHeight: 150,
                overflowY: "auto",
              }}
            >
              {filteredTemplates.map((tpl, idx) => {
                const active = idx === highlightedIndex;
                return (
                  <button
                    key={`${tpl.source}:${tpl.name}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-testid={`spotlight-template-option-${tpl.name}`}
                    onClick={() => handleInsertTemplate(tpl)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      width: "100%",
                      textAlign: "left",
                      padding: "6px 10px",
                      borderRadius: 7,
                      border: "none",
                      cursor: "pointer",
                      background: active ? "var(--bg-hover)" : "transparent",
                      color: "var(--text-primary)",
                      fontSize: 12.5,
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span className="mono" style={{ color: "var(--accent-primary)", fontWeight: 600 }}>
                        /{tpl.name}
                      </span>
                      <span
                        title={tpl.title}
                        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      >
                        {tpl.title}
                      </span>
                    </span>
                    <span style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                      回车插入
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Status Feedback Banner */}
          {feedback && (
            <div
              data-testid="spotlight-feedback"
              role="status"
              style={{
                fontSize: 12,
                padding: "5px 10px",
                borderRadius: 8,
                background:
                  feedback.kind === "ok" ? "var(--status-ok-bg, rgba(22,163,74,0.12))" : "var(--status-danger-bg)",
                color:
                  feedback.kind === "ok" ? "var(--status-ok, #16a34a)" : "var(--status-danger)",
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              {feedback.kind === "ok" ? <Check size={13} /> : <ShieldAlert size={13} />}
              <span>{feedback.message}</span>
            </div>
          )}

          {/* Action Footer */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
              paddingTop: 6,
              borderTop: "1px solid var(--border-hairline)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11.5, color: "var(--text-muted)" }}>
              <span>
                <kbd className="mono">Enter</kbd> 派单并隐藏
              </span>
              <span>
                <kbd className="mono">{isMac ? "⌘↵" : "Ctrl+↵"}</kbd> 派单并跳至主窗口
              </span>
              <span>
                <kbd className="mono">Esc</kbd> 关闭
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                data-testid="spotlight-dispatch-open-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                disabled={dispatching || !parsedInput.cleanPrompt.trim() || !effectiveBot}
                onClick={() => void handleDispatch(true)}
              >
                <ArrowUpRight size={12} />
                <span>派单并打开</span>
              </button>
              <button
                type="button"
                data-testid="spotlight-dispatch-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={dispatching || !parsedInput.cleanPrompt.trim() || !effectiveBot}
                onClick={() => void handleDispatch(false)}
              >
                {dispatching ? <Loader2 size={12} className="nous-spin" /> : <Send size={12} />}
                <span>派单</span>
                <CornerDownLeft size={11} />
              </button>
            </div>
          </div>
        </div>

        {/* Inline Top-3 Needs You Quick-Triage Strip */}
        {topNeedsYou.length > 0 && (
          <div
            data-testid="spotlight-needs-you-strip"
            style={{
              borderTop: "1px solid var(--border-hairline)",
              background: "var(--bg-elevated)",
              padding: "10px 14px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 12,
                fontWeight: 650,
                color: "var(--text-secondary)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Inbox size={13} color="var(--status-warn)" />
                <span>待你处理 ({totalActionableCount})</span>
              </span>
              <button
                type="button"
                data-testid="spotlight-open-inbox-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => void handleOpenInMain("#/inbox")}
              >
                <span>{totalActionableCount > 3 ? `查看全部 ${totalActionableCount} 项` : "在主窗口打开待办"}</span>
                <ArrowUpRight size={11} />
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {topNeedsYou.map((item) => {
                if (item.kind === "approval") {
                  const busy = busyApprovalId === item.approval.approvalId;
                  return (
                    <div
                      key={item.id}
                      data-testid={`spotlight-triage-approval-${item.approval.approvalId}`}
                      data-risk-tier={item.isHardL2 ? "hard_l2" : "soft_l2"}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "8px 10px",
                        borderRadius: 10,
                        border: `1px solid ${item.isHardL2 ? "var(--status-danger)" : "var(--border-hairline)"}`,
                        background: item.isHardL2 ? "var(--status-danger-bg)" : "var(--bg-surface)",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <ShieldAlert
                            size={13}
                            color={item.isHardL2 ? "var(--status-danger)" : "var(--status-warn)"}
                          />
                          <strong style={{ fontSize: 12.5 }}>{item.title}</strong>
                          <span
                            data-testid={item.isHardL2 ? "spotlight-hard-l2-badge" : "spotlight-soft-l2-badge"}
                            className={`ui-badge ${item.isHardL2 ? "ui-badge-danger" : "ui-badge-warn"}`}
                            style={{ fontSize: 10.5 }}
                          >
                            {item.isHardL2 ? "高危必审" : "常规审批"}
                          </span>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {item.botName} · {formatRelativeTime(item.createdAt)}
                          </span>
                        </div>
                        <div
                          style={{
                            fontSize: 12,
                            color: "var(--text-secondary)",
                            marginTop: 2,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={item.subtitle}
                        >
                          {item.subtitle}
                        </div>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                        {!item.isHardL2 ? (
                          <>
                            <button
                              type="button"
                              data-testid={`spotlight-approve-${item.approval.approvalId}`}
                              className="ui-btn ui-btn-primary ui-btn-xs"
                              disabled={busy}
                              onClick={() => void handleResolveSoftApproval(item.approval, "allow_once")}
                            >
                              {busy ? <Loader2 size={11} className="nous-spin" /> : <Check size={11} />}
                              <span>放行</span>
                            </button>
                            <button
                              type="button"
                              data-testid={`spotlight-deny-${item.approval.approvalId}`}
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              disabled={busy}
                              onClick={() => void handleResolveSoftApproval(item.approval, "reject")}
                            >
                              <span>拒绝</span>
                            </button>
                            <button
                              type="button"
                              data-testid={`spotlight-open-main-${item.approval.approvalId}`}
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              onClick={() => void handleOpenInMain(item.hashRoute)}
                              title="在主窗口打开"
                            >
                              <ArrowUpRight size={12} />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            data-testid={`spotlight-open-main-${item.approval.approvalId}`}
                            className="ui-btn ui-btn-danger ui-btn-xs"
                            onClick={() => void handleOpenInMain(item.hashRoute)}
                          >
                            <span>打开主窗口审查</span>
                            <ArrowUpRight size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                }

                const Icon = item.kind === "decision" ? HelpCircle : Globe;
                const badgeLabel = item.kind === "decision" ? "待决策" : "浏览器接管";

                return (
                  <div
                    key={item.id}
                    data-testid={`spotlight-triage-${item.kind}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Icon size={13} color="var(--accent-primary)" />
                        <strong style={{ fontSize: 12.5 }}>{item.title}</strong>
                        <span className="ui-badge" style={{ fontSize: 10.5 }}>
                          {badgeLabel}
                        </span>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {item.botName} · {formatRelativeTime(item.createdAt)}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 12,
                          color: "var(--text-secondary)",
                          marginTop: 2,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={item.subtitle}
                      >
                        {item.subtitle}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`spotlight-open-main-${item.id}`}
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ flexShrink: 0 }}
                      onClick={() => void handleOpenInMain(item.hashRoute)}
                    >
                      <span>打开主窗口审查</span>
                      <ArrowUpRight size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
