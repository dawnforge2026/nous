import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import {
  getSessionDisplayTitle,
  HubApiError,
  hubFetch,
  normalizePermissionCapability,
  type BotSummary,
  type InboxPayload,
  type LiveStepUsage,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type WorkstreamSummary,
} from "../lib/api.js";
import type { DiffReviewDispatchMode } from "../lib/diff-review.js";
import {
  resolveLogicalLaneKey,
  retainLiveRolloverOnRouteChange,
  routeToHash,
  type ConnectionState,
  type LiveRolloverEvent,
  type MainRoute,
  type SidebarSection,
} from "../lib/app-routing.js";
import { filterActiveFoldedChains, foldRolloverChains } from "../lib/rollover-chains.js";
import { isTauriDesktop, setBadgeCount, setWindowTitle } from "../lib/tauri-bridge.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorDiffMode, InspectorTab } from "../components/RightInspector.js";

export interface UseCockpitSessionsParams {
  hubUrl: string;
  connState: ConnectionState;
  route: MainRoute;
  setRoute: Dispatch<SetStateAction<MainRoute>>;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload | null;
  clickedSessionSection: { sessionId: string; section: SidebarSection } | null;
  setClickedSessionSection: Dispatch<
    SetStateAction<{ sessionId: string; section: SidebarSection } | null>
  >;
  inspectorOpen: boolean;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  setInspectorMaximized: Dispatch<SetStateAction<boolean>>;
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>;
  setInspectorDiffRange: Dispatch<
    SetStateAction<{ fromRef?: string; toRef?: string; turnIndex?: number } | null>
  >;
  setInspectorWorktreePath: Dispatch<SetStateAction<string | null>>;
  setInspectorDiffMode: Dispatch<SetStateAction<InspectorDiffMode | undefined>>;
  setInspectorChildSessionId: Dispatch<SetStateAction<string | null>>;
  setInspectorFocusBotId: Dispatch<SetStateAction<string | null>>;
  inspectorTerminalNodeId: string | undefined;
  setInspectorTerminalNodeId: Dispatch<SetStateAction<string | undefined>>;
  setInspectorTerminalName?: Dispatch<SetStateAction<string | null>>;
  setInspectorFilePath: Dispatch<SetStateAction<string | null>>;
  setSidebarHidden: Dispatch<SetStateAction<boolean>>;
  sessionInspectorOpenPrefRef: MutableRefObject<boolean>;
  setLiveRolloverEvent: Dispatch<SetStateAction<LiveRolloverEvent | null>>;
  setLiveStepUsageBySession: Dispatch<SetStateAction<Record<string, LiveStepUsage>>>;
  confirmLeaveUnsavedDrafts: (next?: MainRoute) => Promise<boolean>;
  navigateGuarded: (
    next: MainRoute,
    opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
  ) => Promise<boolean>;
  navigateGuardedRef: MutableRefObject<
    (
      next: MainRoute,
      opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
    ) => Promise<boolean>
  >;
  openInspectorPanel: () => void;
  closeInspectorPanel: () => void;
  refreshSessions: () => Promise<void>;
  refreshWorkstreams: () => Promise<void>;
  refreshInbox: () => Promise<void>;
}

export function useCockpitSessions({
  hubUrl,
  connState,
  route,
  setRoute,
  nodes,
  bots,
  sessions,
  setSessions,
  projects,
  workstreams,
  inbox,
  clickedSessionSection,
  setClickedSessionSection,
  inspectorOpen,
  setInspectorOpen,
  setInspectorMaximized,
  setInspectorTab,
  setInspectorDiffRange,
  setInspectorWorktreePath,
  setInspectorDiffMode,
  setInspectorChildSessionId,
  setInspectorFocusBotId,
  inspectorTerminalNodeId,
  setInspectorTerminalNodeId,
  setInspectorTerminalName,
  setInspectorFilePath,
  setSidebarHidden,
  sessionInspectorOpenPrefRef,
  setLiveRolloverEvent,
  setLiveStepUsageBySession,
  confirmLeaveUnsavedDrafts,
  navigateGuarded,
  navigateGuardedRef,
  openInspectorPanel,
  closeInspectorPanel,
  refreshSessions,
  refreshWorkstreams,
  refreshInbox,
}: UseCockpitSessionsParams) {
  const confirm = useConfirm();
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  // Sync active route -> URL hash without infinite loops once connected (PR-C-1)
  useEffect(() => {
    if (typeof window === "undefined" || connState !== "connected") return;
    const targetHash = routeToHash(route);
    if (window.location.hash === targetHash) return;
    if (!window.location.hash || window.location.hash === "#") {
      try {
        window.history.replaceState(null, "", targetHash);
      } catch {
        window.location.hash = targetHash;
      }
    } else {
      window.location.hash = targetHash;
    }
  }, [route, connState]);

  // RightInspector state hygiene & non-session auto-collapse / session restore (PR-A-P0-4, PR-C-2)
  const routeSessionId = route.kind === "session" ? route.sessionId : null;
  const routeProjectId = route.kind === "project" ? route.projectId : null;
  const prevInspectorContextRef = useRef<{
    kind: MainRoute["kind"];
    sessionId: string | null;
    projectId: string | null;
  }>({
    kind: route.kind,
    sessionId: routeSessionId,
    projectId: routeProjectId,
  });

  useEffect(() => {
    const prev = prevInspectorContextRef.current;
    const changed =
      prev.kind !== route.kind ||
      prev.sessionId !== routeSessionId ||
      prev.projectId !== routeProjectId;
    if (!changed) return;

    prevInspectorContextRef.current = {
      kind: route.kind,
      sessionId: routeSessionId,
      projectId: routeProjectId,
    };

    setInspectorWorktreePath(null);
    setInspectorTerminalNodeId(undefined);
    setInspectorTerminalName?.(null);
    setInspectorFilePath(null);
    setInspectorDiffRange(null);
    setInspectorDiffMode(undefined);
    setInspectorChildSessionId(null);
    setLiveRolloverEvent((prevEv) =>
      retainLiveRolloverOnRouteChange(prevEv, route.kind, routeSessionId),
    );

    if (route.kind !== "session") {
      setInspectorFocusBotId(null);
      setInspectorOpen(false);
      setInspectorMaximized(false);
    } else if (prev.kind !== "session") {
      if (sessionInspectorOpenPrefRef.current && typeof window !== "undefined" && window.innerWidth >= 900) {
        if (window.innerWidth < 1320) {
          setSidebarHidden(true);
        }
        setInspectorOpen(true);
      }
    }
  }, [
    route.kind,
    routeSessionId,
    routeProjectId,
    setInspectorWorktreePath,
    setInspectorTerminalNodeId,
    setInspectorTerminalName,
    setInspectorFilePath,
    setInspectorDiffRange,
    setInspectorDiffMode,
    setInspectorChildSessionId,
    setLiveRolloverEvent,
    setInspectorFocusBotId,
    setInspectorOpen,
    setInspectorMaximized,
    sessionInspectorOpenPrefRef,
    setSidebarHidden,
  ]);

  // Derived active context
  const activeSession = useMemo(
    () => (route.kind === "session" ? sessions.find((s) => s.id === route.sessionId) ?? null : null),
    [route, sessions],
  );
  const activeWorkstream = useMemo(
    () =>
      route.kind === "workstream"
        ? workstreams.find((w) => w.id === route.workstreamId) ?? null
        : null,
    [route, workstreams],
  );
  const activeWorkstreams = useMemo(
    () =>
      workstreams
        .filter((w) => w.status === "active")
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [workstreams],
  );
  const archivedWorkstreams = useMemo(
    () =>
      workstreams
        .filter((w) => w.status === "archived")
        .sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)),
    [workstreams],
  );
  const activeBot = useMemo(() => {
    if (route.kind === "bot") return bots.find((b) => b.id === route.botId) ?? null;
    if (activeSession) return bots.find((b) => b.id === activeSession.botId) ?? null;
    return null;
  }, [route, bots, activeSession]);
  const activeNode = useMemo(() => {
    const nid = inspectorTerminalNodeId ?? activeSession?.nodeId ?? activeBot?.defaultNodeId;
    return nid ? nodes.find((n) => n.id === nid) ?? null : null;
  }, [inspectorTerminalNodeId, activeSession, activeBot, nodes]);
  const activeProject = useMemo(() => {
    if (route.kind === "project") return projects.find((p) => p.id === route.projectId) ?? null;
    if (activeSession?.projectId) return projects.find((p) => p.id === activeSession.projectId) ?? null;
    return null;
  }, [route, projects, activeSession]);

  const allFoldedChains = useMemo(() => foldRolloverChains(sessions), [sessions]);
  const fullChainIdsBySessionId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const chain of allFoldedChains) {
      for (const id of chain.allIds) {
        map.set(id, chain.allIds);
      }
    }
    return map;
  }, [allFoldedChains]);
  const activeRolloverChain = useMemo(() => {
    if (!activeSession) return null;
    return allFoldedChains.find((c) => c.allIds.includes(activeSession.id)) ?? null;
  }, [activeSession, allFoldedChains]);
  const activeLogicalLaneKey = useMemo(
    () => resolveLogicalLaneKey(activeSession, activeRolloverChain),
    [activeSession, activeRolloverChain],
  );
  const activeRolloverSegments = useMemo(
    () => activeRolloverChain?.segments ?? (activeSession ? [activeSession] : undefined),
    [activeRolloverChain, activeSession],
  );
  const activeRolloverChainIds = useMemo(
    () => activeRolloverChain?.allIds ?? (activeSession ? [activeSession.id] : undefined),
    [activeRolloverChain, activeSession],
  );

  const childSessionsForActive = useMemo(() => {
    if (!activeSession) return [];
    const chainIdSet = new Set(activeRolloverChainIds ?? [activeSession.id]);
    const directNext = activeSession.rolledOverTo?.trim();
    if (directNext) chainIdSet.add(directNext);
    const activeLaneId = activeSession.logicalLaneId?.trim() || null;
    return sessions.filter((s) => {
      if (!s.parentSessionId || !chainIdSet.has(s.parentSessionId)) return false;
      if (chainIdSet.has(s.id)) return false;
      if (s.edgeKind === "rollover") return false;
      if (activeLaneId && s.logicalLaneId?.trim() === activeLaneId) return false;
      return true;
    });
  }, [activeSession, activeRolloverChainIds, sessions]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pendingTakeoverCount = inbox?.pendingTakeovers?.length ?? 0;
  const pendingTerminalAttentionCount = inbox?.pendingTerminalAttention?.length ?? 0;
  const inboxBadgeCount = inbox
    ? Math.max(
        inbox.totalCount ?? 0,
        (inbox.pendingApprovals?.length ?? 0) +
          (inbox.pendingDecisions?.length ?? 0) +
          pendingTakeoverCount +
          pendingTerminalAttentionCount +
          (inbox.pendingDrafts?.length ?? 0) +
          (inbox.offlineNodes?.length ?? 0) +
          (inbox.failedJobs?.length ?? 0),
      )
    : 0;

  const { pendingApprovalsByWorkstreamId, pendingApprovalSessionIds, totalWorkstreamPendingApprovals } =
    useMemo(() => {
      const wsCountMap = new Map<string, number>();
      const sessIdSet = new Set<string>();
      const sessionWsMap = new Map<string, string>();
      for (const s of sessions) {
        if (s.workstreamId) sessionWsMap.set(s.id, s.workstreamId);
      }
      for (const appr of inbox?.pendingApprovals ?? []) {
        sessIdSet.add(appr.sessionId);
        const wsId = sessionWsMap.get(appr.sessionId);
        if (wsId) {
          wsCountMap.set(wsId, (wsCountMap.get(wsId) ?? 0) + 1);
        }
      }
      let total = 0;
      for (const ws of activeWorkstreams) {
        total += wsCountMap.get(ws.id) ?? 0;
      }
      return {
        pendingApprovalsByWorkstreamId: wsCountMap,
        pendingApprovalSessionIds: sessIdSet,
        totalWorkstreamPendingApprovals: total,
      };
    }, [inbox?.pendingApprovals, sessions, activeWorkstreams]);

  const nonArchivedSessions = useMemo(
    () =>
      sessions
        .filter((s) => !s.archived)
        .sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt,
        ),
    [sessions],
  );
  const foldedNonArchivedChains = useMemo(
    () => filterActiveFoldedChains(foldRolloverChains(nonArchivedSessions)),
    [nonArchivedSessions],
  );
  const tempSessionChains = useMemo(
    () =>
      foldedNonArchivedChains.filter(
        (c) => !c.latest.workstreamId && c.latest.status !== "closed",
      ),
    [foldedNonArchivedChains],
  );
  const visibleSessions = useMemo(
    () => nonArchivedSessions.filter((s) => s.status !== "closed"),
    [nonArchivedSessions],
  );

  const effectiveHighlightedSection = useMemo<SidebarSection | null>(() => {
    if (route.kind !== "session" || !activeSession) return null;
    if (clickedSessionSection && clickedSessionSection.sessionId === activeSession.id) {
      return clickedSessionSection.section;
    }
    if (
      activeSession.workstreamId &&
      activeWorkstreams.some((w) => w.id === activeSession.workstreamId)
    ) {
      return "workstream";
    }
    if (
      !activeSession.workstreamId &&
      tempSessionChains.some((c) => c.allIds.includes(activeSession.id))
    ) {
      return "temp";
    }
    return "bot";
  }, [route.kind, activeSession, clickedSessionSection, activeWorkstreams, tempSessionChains]);

  // Dynamic OS Window Title synced to active route (P1-01, PR-B-2)
  useEffect(() => {
    if (connState !== "connected") {
      void setWindowTitle("连接到 Hub — Nous");
      return;
    }
    let pageTitle = "Nous";
    if (route.kind === "inbox") {
      pageTitle = inboxBadgeCount > 0 ? `待你处理 (${inboxBadgeCount}) — Nous` : "待你处理 — Nous";
    } else if (route.kind === "workstreams") {
      pageTitle = "需求与事项 — Nous";
    } else if (route.kind === "workstream" && activeWorkstream) {
      pageTitle = `${activeWorkstream.title} — Nous`;
    } else if (route.kind === "session" && activeSession) {
      const botName = botById.get(activeSession.botId)?.name;
      pageTitle = `${getSessionDisplayTitle(activeSession, botName)} — Nous`;
    } else if (route.kind === "bot" && activeBot) {
      pageTitle = `${activeBot.name} — Nous`;
    } else if (route.kind === "project" && activeProject) {
      pageTitle = `${activeProject.name} — Nous`;
    } else if (route.kind === "nodes") {
      pageTitle = "主机与节点 — Nous";
    } else if (route.kind === "browser") {
      pageTitle =
        pendingTakeoverCount > 0 ? `浏览器接管 (${pendingTakeoverCount}) — Nous` : "浏览器接管 — Nous";
    } else if (route.kind === "observatory") {
      pageTitle = "运行观测与定时任务 — Nous";
    } else if (route.kind === "settings") {
      pageTitle = "系统设置 — Nous";
    }
    void setWindowTitle(pageTitle);
  }, [
    connState,
    route,
    inboxBadgeCount,
    pendingTakeoverCount,
    activeWorkstream,
    activeSession,
    activeBot,
    activeProject,
    botById,
  ]);

  // Sync macOS Dock / Windows Taskbar badge count (P1-05)
  useEffect(() => {
    void setBadgeCount(connState === "connected" && inboxBadgeCount > 0 ? inboxBadgeCount : null);
  }, [connState, inboxBadgeCount]);

  const handleCreateSessionForBot = useCallback(
    async (botId: string) => {
      const ok = await confirmLeaveUnsavedDrafts();
      if (!ok) return;
      try {
        const res = await hubFetch<{ session: SessionSummary }>(hubUrl, "/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({
            botId,
            source: isTauriDesktop() ? "desktop" : "web",
          }),
        });
        await navigateGuardedRef.current(
          { kind: "session", sessionId: res.session.id },
          { highlightTurnIndex: null },
        );
        await refreshSessions();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "创建会话失败");
      }
    },
    [confirmLeaveUnsavedDrafts, hubUrl, navigateGuardedRef, refreshSessions],
  );

  const handleConsumeLiveRollover = useCallback(() => {
    setLiveRolloverEvent(null);
  }, [setLiveRolloverEvent]);

  const handleSeamlessSessionRollover = useCallback(
    (
      nextSessionId: string,
      prevSessionId: string,
      meta?: {
        rolloverReason?: string | null;
        continuityBrief?: string | null;
        logicalLaneId?: string;
      },
    ) => {
      if (!nextSessionId || nextSessionId === prevSessionId) return;
      const now = Date.now();
      setSessions((prev) => {
        const prevSess = prev.find((s) => s.id === prevSessionId);
        const resolvedLaneId =
          meta?.logicalLaneId?.trim() || prevSess?.logicalLaneId?.trim() || prevSessionId;
        let hasNext = false;
        const updated = prev.map((s) => {
          if (s.id === prevSessionId) {
            return {
              ...s,
              status: "closed",
              rolledOverTo: nextSessionId,
              logicalLaneId: resolvedLaneId,
              updatedAt: now,
            };
          }
          if (s.id === nextSessionId) {
            hasNext = true;
            return {
              ...s,
              logicalLaneId: s.logicalLaneId?.trim() || resolvedLaneId,
            };
          }
          return s;
        });

        if (!hasNext && prevSess) {
          const optimisticNext: SessionSummary = {
            ...prevSess,
            id: nextSessionId,
            parentSessionId: prevSessionId,
            rootSessionId: prevSess.rootSessionId ?? prevSessionId,
            edgeKind: "rollover",
            logicalLaneId: resolvedLaneId,
            status: "running",
            turnCount: 0,
            peakContextTokens: 0,
            lastTurnContextTokens: 0,
            lastTurnInputTokens: 0,
            totalInputTokens: 0,
            totalCachedTokens: 0,
            totalOutputTokens: 0,
            rolledOverTo: null,
            latestPlan: null,
            createdAt: now,
            updatedAt: now,
          };
          return [optimisticNext, ...updated];
        }
        return updated;
      });

      setLiveStepUsageBySession((prev) => {
        if (!(prevSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[prevSessionId];
        return next;
      });

      setClickedSessionSection((prev) =>
        prev?.sessionId === prevSessionId
          ? { sessionId: nextSessionId, section: prev.section }
          : prev,
      );
      setLiveRolloverEvent((prevEv) =>
        prevEv && (prevEv.toSessionId === nextSessionId || prevEv.fromSessionId === prevSessionId)
          ? null
          : prevEv,
      );

      const nextRoute: MainRoute = { kind: "session", sessionId: nextSessionId };
      setRoute(nextRoute);
      if (typeof window !== "undefined") {
        const targetHash = routeToHash(nextRoute);
        if (window.location.hash !== targetHash) {
          try {
            window.history.replaceState(null, "", targetHash);
          } catch {
            window.location.hash = targetHash;
          }
        }
      }
      void refreshSessions();
      void refreshWorkstreams();
    },
    [
      setSessions,
      setLiveStepUsageBySession,
      setClickedSessionSection,
      setLiveRolloverEvent,
      setRoute,
      refreshSessions,
      refreshWorkstreams,
    ],
  );

  const toggleInspectorSmart = useCallback(() => {
    if (inspectorOpen) {
      closeInspectorPanel();
      return;
    }
    if (route.kind === "project") {
      setInspectorTab("diff");
      setInspectorDiffMode("working_tree");
      setInspectorWorktreePath(activeProject?.repoPath ?? null);
    } else if (route.kind === "session") {
      setInspectorTab(activeSession?.worktreePath ? "diff" : "info");
    } else {
      setInspectorTab("info");
    }
    openInspectorPanel();
  }, [
    inspectorOpen,
    closeInspectorPanel,
    openInspectorPanel,
    route.kind,
    activeProject,
    activeSession,
    setInspectorTab,
    setInspectorDiffMode,
    setInspectorWorktreePath,
  ]);

  const handleTogglePinSession = useCallback(
    async (sess: SessionSummary) => {
      try {
        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ pinned: !sess.pinned }),
        });
        await refreshSessions();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新置顶状态失败");
      }
    },
    [hubUrl, refreshSessions],
  );

  const handleArchiveSession = useCallback(
    async (sess: SessionSummary, chainAllIds?: readonly string[]) => {
      const nextArchived = !sess.archived;
      const rawIds = fullChainIdsBySessionId.get(sess.id) ?? chainAllIds ?? [sess.id];
      const targetIds = [...new Set(rawIds.length > 0 ? rawIds : [sess.id])];
      try {
        const results = await Promise.allSettled(
          targetIds.map((id) =>
            hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: JSON.stringify({ archived: nextArchived }),
            }),
          ),
        );
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failures.length === targetIds.length) {
          throw failures[0]!.reason;
        }
        if (failures.length > 0) {
          toast.warning(
            nextArchived
              ? `已归档 ${targetIds.length - failures.length}/${targetIds.length} 段会话`
              : `已取消归档 ${targetIds.length - failures.length}/${targetIds.length} 段会话`,
          );
        } else {
          const suffix = targetIds.length > 1 ? `（共 ${targetIds.length} 段滚新历史）` : "";
          toast.success(nextArchived ? `已归档会话${suffix}` : `已取消归档${suffix}`);
        }
        if (nextArchived && route.kind === "session" && targetIds.includes(route.sessionId)) {
          void navigateGuarded({ kind: "inbox" });
        }
        await refreshSessions();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "归档会话失败");
      }
    },
    [fullChainIdsBySessionId, hubUrl, navigateGuarded, refreshSessions, route],
  );

  const handleCommitRenameSession = useCallback(
    async (sess: SessionSummary) => {
      const nextTitle = renameDraft.trim();
      setRenamingSessionId(null);
      if (!nextTitle || nextTitle === (sess.title ?? "")) return;
      try {
        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ title: nextTitle }),
        });
        await refreshSessions();
        toast.success("已重命名会话");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "重命名失败");
      }
    },
    [hubUrl, refreshSessions, renameDraft],
  );

  const handleDeleteSession = useCallback(
    async (sess: SessionSummary, chainAllIds?: readonly string[]) => {
      const botName = botById.get(sess.botId)?.name;
      const title = getSessionDisplayTitle(sess, botName);
      const rawIds = fullChainIdsBySessionId.get(sess.id) ?? chainAllIds ?? [sess.id];
      const targetIds = [...new Set(rawIds.length > 0 ? rawIds : [sess.id])];
      const ok = await confirm({
        title:
          targetIds.length > 1
            ? `永久删除会话「${title}」（含 ${targetIds.length} 段滚新历史）？`
            : `永久删除会话「${title}」？`,
        description:
          targetIds.length > 1
            ? `删除后将一并清除该滚新链的全部 ${targetIds.length} 段历史消息记录，操作不可恢复。`
            : "删除后将清除该会话及其历史消息记录，操作不可恢复。",
        confirmLabel: "永久删除",
        variant: "danger",
      });
      if (!ok) return;
      try {
        let deletedCount = 0;
        let lastError: unknown = null;
        for (const id of [...targetIds].reverse()) {
          try {
            await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
              method: "DELETE",
            });
            deletedCount += 1;
          } catch (err) {
            lastError = err;
          }
        }
        if (deletedCount === 0 && lastError) {
          throw lastError;
        }
        if (deletedCount < targetIds.length) {
          toast.warning(`已删除 ${deletedCount}/${targetIds.length} 段会话`);
        } else {
          toast.success(
            targetIds.length > 1 ? `已删除会话（共 ${targetIds.length} 段滚新历史）` : "已删除会话",
          );
        }
        if (route.kind === "session" && targetIds.includes(route.sessionId)) {
          void navigateGuarded({ kind: "inbox" });
        }
        await refreshSessions();
        await refreshInbox();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除会话失败");
      }
    },
    [botById, confirm, fullChainIdsBySessionId, hubUrl, navigateGuarded, refreshInbox, refreshSessions, route],
  );

  const handleSendDiffReviewComments = useCallback(
    async (payload: {
      markdown: string;
      commentCount: number;
      mode: DiffReviewDispatchMode;
    }): Promise<boolean> => {
      const targetSession = activeSession;
      if (!targetSession || targetSession.status === "closed" || targetSession.rolledOverTo) {
        toast.error("当前会话已关闭或已滚新，无法发送 Review 批注");
        return false;
      }
      const textToSend = payload.markdown.trim();
      if (!textToSend) return false;

      const targetBot = botById.get(targetSession.botId) ?? null;
      const targetProject = targetSession.projectId
        ? projects.find((p) => p.id === targetSession.projectId) ?? null
        : null;
      const effectiveCwd =
        targetSession.worktreePath || targetProject?.repoPath || targetBot?.homeDir || "";
      const permissionLevel = normalizePermissionCapability(targetBot?.permissionPolicy);

      const sendAsTurn = async (): Promise<boolean> => {
        const res = await hubFetch<{
          sessionId?: string;
          rolledOverFrom?: string;
          rolloverReason?: string | null;
          continuityBrief?: string | null;
        }>(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSession.id)}/turns`, {
          method: "POST",
          headers: {
            "x-caller-id": "nous-cockpit",
            "idempotency-key": `cockpit_diff_review_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          },
          body: JSON.stringify({
            userPrompt: textToSend,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            permissionLevel,
          }),
        });

        if (res?.sessionId && res.sessionId !== targetSession.id) {
          const fromId = res.rolledOverFrom || targetSession.id;
          toast.info("上下文已达滚新阈值，已将 Review 批注发送至续接新章节");
          handleSeamlessSessionRollover(res.sessionId, fromId, {
            rolloverReason: res.rolloverReason ?? null,
            continuityBrief: res.continuityBrief ?? null,
            logicalLaneId: targetSession.logicalLaneId ?? undefined,
          });
        } else {
          toast.success(`已发送 ${payload.commentCount} 条 Diff Review 批注给 Agent`);
          void refreshSessions();
        }
        return true;
      };

      try {
        if (payload.mode === "steer") {
          try {
            const steerRes = await hubFetch<{ ok: boolean }>(
              hubUrl,
              `/api/v1/sessions/${encodeURIComponent(targetSession.id)}/steer`,
              {
                method: "POST",
                body: JSON.stringify({ text: textToSend }),
              },
            );
            if (steerRes?.ok) {
              toast.success(`已通过实时纠偏发送 ${payload.commentCount} 条 Diff Review 批注`);
              void refreshSessions();
              return true;
            }
          } catch (err) {
            if (err instanceof HubApiError && err.status === 409) {
              // Active turn finished before steer landed — fall back seamlessly to POST /turns
              return await sendAsTurn();
            }
            throw err;
          }
        }
        return await sendAsTurn();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "发送 Diff Review 批注失败");
        return false;
      }
    },
    [
      activeSession,
      botById,
      projects,
      hubUrl,
      handleSeamlessSessionRollover,
      refreshSessions,
    ],
  );

  return {
    activeSession,
    activeWorkstream,
    activeWorkstreams,
    archivedWorkstreams,
    activeBot,
    activeNode,
    activeProject,
    activeLogicalLaneKey,
    activeRolloverSegments,
    activeRolloverChainIds,
    childSessionsForActive,
    nodeById,
    botById,
    pendingTakeoverCount,
    inboxBadgeCount,
    pendingApprovalsByWorkstreamId,
    pendingApprovalSessionIds,
    totalWorkstreamPendingApprovals,
    nonArchivedSessions,
    foldedNonArchivedChains,
    tempSessionChains,
    visibleSessions,
    effectiveHighlightedSection,
    renamingSessionId,
    setRenamingSessionId,
    renameDraft,
    setRenameDraft,
    handleCreateSessionForBot,
    handleConsumeLiveRollover,
    handleSeamlessSessionRollover,
    toggleInspectorSmart,
    handleTogglePinSession,
    handleArchiveSession,
    handleCommitRenameSession,
    handleDeleteSession,
    handleSendDiffReviewComments,
  };
}
