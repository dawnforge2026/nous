import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import {
  fetchSessionArchivePreview,
  getSessionDisplayTitle,
  HubApiError,
  hubFetch,
  normalizePermissionCapability,
  type BotSummary,
  type InboxPayload,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type TerminalAttentionRecord,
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
import { clearSessionLaneUnseen } from "../lib/session-read-state.js";
import {
  isTauriDesktop,
  setBadgeCount,
  setTrayStatus,
  setWindowTitle,
  type TrayLampStatus,
} from "../lib/tauri-bridge.js";
import { getInspectorPaneState, hasSavedInspectorTab } from "../lib/ui-prefs.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorDiffMode, InspectorTab } from "../components/RightInspector.js";
import { filterMainSessions, isSidechatSession } from "./useHubConnection.js";

export type AttentionItemKind =
  | "approval"
  | "decision"
  | "takeover"
  | "draft"
  | "terminal";

export interface SessionAttentionCounts {
  approvals: number;
  decisions: number;
  takeovers: number;
  drafts: number;
  terminals: number;
  total: number;
}

export interface ChildAttentionSource {
  sessionId: string;
  botId?: string;
  botName: string;
  sessionTitle?: string | null;
  counts: SessionAttentionCounts;
}

export interface SessionAttentionSummary {
  total: number;
  approvals: number;
  decisions: number;
  takeovers: number;
  drafts: number;
  terminals: number;
  direct: SessionAttentionCounts;
  childTotal: number;
  childSources: ChildAttentionSource[];
  breakdownText: string;
}

export interface WorkstreamAttentionSummary {
  workstreamId: string;
  total: number;
  approvals: number;
  decisions: number;
  takeovers: number;
  drafts: number;
  terminals: number;
  breakdownText: string;
}

export interface AggregatedAttentionResult {
  attentionBySessionId: Map<string, SessionAttentionSummary>;
  attentionByWorkstreamId: Map<string, WorkstreamAttentionSummary>;
  totalWorkstreamAttention: number;
  globalAttentionCounts: SessionAttentionCounts;
  pendingApprovalsByWorkstreamId: Map<string, number>;
  pendingApprovalSessionIds: Set<string>;
  totalWorkstreamPendingApprovals: number;
}

function emptyAttentionCounts(): SessionAttentionCounts {
  return {
    approvals: 0,
    decisions: 0,
    takeovers: 0,
    drafts: 0,
    terminals: 0,
    total: 0,
  };
}

function incrementAttentionKind(counts: SessionAttentionCounts, kind: AttentionItemKind): void {
  if (kind === "approval") counts.approvals += 1;
  else if (kind === "decision") counts.decisions += 1;
  else if (kind === "takeover") counts.takeovers += 1;
  else if (kind === "draft") counts.drafts += 1;
  else counts.terminals += 1;
  counts.total += 1;
}

function addAttentionCounts(target: SessionAttentionCounts, src: SessionAttentionCounts): void {
  target.approvals += src.approvals;
  target.decisions += src.decisions;
  target.takeovers += src.takeovers;
  target.drafts += src.drafts;
  target.terminals += src.terminals;
  target.total += src.total;
}

export function formatAttentionBreakdown(
  counts: Pick<
    SessionAttentionCounts,
    "decisions" | "approvals" | "takeovers" | "drafts" | "terminals"
  >,
  childSources?: readonly ChildAttentionSource[],
): string {
  const parts: string[] = [];
  if (counts.decisions > 0) parts.push(`${counts.decisions} 决策`);
  if (counts.approvals > 0) parts.push(`${counts.approvals} 审批`);
  if (counts.takeovers > 0) parts.push(`${counts.takeovers} 接管`);
  if (counts.drafts > 0) parts.push(`${counts.drafts} 提案`);
  if (counts.terminals > 0) parts.push(`${counts.terminals} 终端`);
  const base = parts.join(" · ");
  if (childSources && childSources.length > 0) {
    const names = [...new Set(childSources.map((c) => c.botName).filter(Boolean))];
    const childHint =
      names.length === 1
        ? `子会话 · ${names[0]} 待你处理`
        : names.length > 1
          ? `子会话 · ${names.slice(0, 2).join("、")}${names.length > 2 ? "…" : ""} 待你处理`
          : `子会话 (${childSources.length}) 待你处理`;
    return base ? `${base} · ${childHint}` : childHint;
  }
  return base;
}

interface RawAttentionItem {
  itemKey: string;
  kind: AttentionItemKind;
  sessionId?: string;
  botId?: string;
  botName?: string;
}

function extractTerminalAttentionList(inbox: InboxPayload | null): TerminalAttentionRecord[] {
  if (!inbox) return [];
  const legacyPlural = (
    inbox as InboxPayload & { pendingTerminalAttentions?: TerminalAttentionRecord[] }
  ).pendingTerminalAttentions;
  return inbox.pendingTerminalAttention ?? legacyPlural ?? [];
}

/**
 * Pure all-type attention aggregator for Wave B2:
 * - Aggregates pendingApprovals, pendingDecisions, pendingTakeovers, pendingDrafts, and pendingTerminalAttention(s).
 * - Builds per-session (`attentionBySessionId`) and per-Workstream (`attentionByWorkstreamId`) maps.
 * - Rolls up delegated child/descendant sessions' pending items onto their parent/root session (and rollover chain
 *   segments), preserving child `sessionId` and `botName` provenance without crossing `edgeKind === "fork"`
 *   or double-counting Workstream items.
 */
export function aggregateInboxAttention(params: {
  inbox: InboxPayload | null;
  sessions: readonly SessionSummary[];
  bots: readonly BotSummary[];
  activeWorkstreams?: readonly WorkstreamSummary[];
}): AggregatedAttentionResult {
  const { inbox, sessions, bots, activeWorkstreams } = params;
  const sessionById = new Map<string, SessionSummary>(sessions.map((s) => [s.id, s]));
  const botById = new Map<string, BotSummary>(bots.map((b) => [b.id, b]));
  const foldedChains = foldRolloverChains(sessions);
  const chainBySessionId = new Map<string, string[]>();
  for (const chain of foldedChains) {
    for (const id of chain.allIds) {
      chainBySessionId.set(id, chain.allIds);
    }
  }

  const rawItems: RawAttentionItem[] = [];
  if (inbox) {
    for (const appr of inbox.pendingApprovals ?? []) {
      rawItems.push({
        itemKey: `approval:${appr.approvalId}`,
        kind: "approval",
        sessionId: appr.sessionId?.trim() || undefined,
        botId: appr.botId?.trim() || undefined,
      });
    }
    for (const dec of inbox.pendingDecisions ?? []) {
      if (dec.status && dec.status !== "pending") continue;
      rawItems.push({
        itemKey: `decision:${dec.id}`,
        kind: "decision",
        sessionId: dec.sessionId?.trim() || undefined,
        botId: dec.botId?.trim() || undefined,
        botName: dec.botName?.trim() || undefined,
      });
    }
    for (const tk of inbox.pendingTakeovers ?? []) {
      if (tk.status && tk.status !== "waiting_human" && tk.status !== "in_progress") continue;
      rawItems.push({
        itemKey: `takeover:${tk.id}`,
        kind: "takeover",
        sessionId: tk.sessionId?.trim() || undefined,
        botId: tk.botId?.trim() || undefined,
        botName: tk.botName?.trim() || undefined,
      });
    }
    for (const draft of inbox.pendingDrafts ?? []) {
      if (draft.status && draft.status !== "proposed") continue;
      const draftSessId =
        draft.sourceSession?.trim() ||
        (draft as { sessionId?: string }).sessionId?.trim() ||
        undefined;
      rawItems.push({
        itemKey: `draft:${draft.id}`,
        kind: "draft",
        sessionId: draftSessId,
        botId: draft.sourceBotId?.trim() || undefined,
        botName: draft.sourceBotName?.trim() || undefined,
      });
    }
    for (const term of extractTerminalAttentionList(inbox)) {
      if (term.status && term.status !== "open") continue;
      const termSessId =
        (term as TerminalAttentionRecord & { sessionId?: string; sourceSessionId?: string })
          .sessionId?.trim() ||
        (term as TerminalAttentionRecord & { sourceSessionId?: string }).sourceSessionId?.trim() ||
        undefined;
      rawItems.push({
        itemKey: `terminal:${term.id}`,
        kind: "terminal",
        sessionId: termSessId,
      });
    }
  }

  interface SessionAccumulator {
    direct: SessionAttentionCounts;
    directKeys: Set<string>;
    childMap: Map<
      string,
      {
        sessionId: string;
        botId?: string;
        botName: string;
        sessionTitle?: string | null;
        counts: SessionAttentionCounts;
        keys: Set<string>;
      }
    >;
  }

  const sessionAccMap = new Map<string, SessionAccumulator>();
  const ensureSessionAcc = (sid: string): SessionAccumulator => {
    let acc = sessionAccMap.get(sid);
    if (!acc) {
      acc = {
        direct: emptyAttentionCounts(),
        directKeys: new Set(),
        childMap: new Map(),
      };
      sessionAccMap.set(sid, acc);
    }
    return acc;
  };

  interface WorkstreamAccumulator {
    counts: SessionAttentionCounts;
    keys: Set<string>;
  }
  const wsAccMap = new Map<string, WorkstreamAccumulator>();
  const ensureWsAcc = (wid: string): WorkstreamAccumulator => {
    let acc = wsAccMap.get(wid);
    if (!acc) {
      acc = { counts: emptyAttentionCounts(), keys: new Set() };
      wsAccMap.set(wid, acc);
    }
    return acc;
  };

  const globalAttentionCounts = emptyAttentionCounts();
  const seenGlobalKeys = new Set<string>();
  const pendingApprovalSessionIds = new Set<string>();

  for (const item of rawItems) {
    if (seenGlobalKeys.has(item.itemKey)) continue;
    seenGlobalKeys.add(item.itemKey);
    incrementAttentionKind(globalAttentionCounts, item.kind);

    const srcSid = item.sessionId;
    if (!srcSid) continue;

    // 1. Direct attribution on source session
    const srcAcc = ensureSessionAcc(srcSid);
    if (!srcAcc.directKeys.has(item.itemKey)) {
      srcAcc.directKeys.add(item.itemKey);
      incrementAttentionKind(srcAcc.direct, item.kind);
    }
    if (item.kind === "approval") {
      pendingApprovalSessionIds.add(srcSid);
    }

    const srcSess = sessionById.get(srcSid);
    const srcChainIdSet = new Set(chainBySessionId.get(srcSid) ?? [srcSid]);
    const srcBotId = srcSess?.botId ?? item.botId;
    const srcBotName =
      item.botName ||
      (srcBotId ? botById.get(srcBotId)?.name : undefined) ||
      srcBotId ||
      "Bot";
    const srcSessionTitle = srcSess?.title ?? srcSess?.firstUserPreview ?? null;

    // 2. Walk up delegation ancestors (crossing rollover transparently, NEVER crossing forks)
    const ancestorTargets = new Set<string>();
    let resolvedWorkstreamId: string | null = srcSess?.workstreamId?.trim() || null;

    if (srcSess) {
      const visited = new Set<string>([srcSid]);
      let curr: SessionSummary | undefined = srcSess;

      while (curr) {
        if (!resolvedWorkstreamId && curr.workstreamId?.trim()) {
          resolvedWorkstreamId = curr.workstreamId.trim();
        }
        // Forked sessions are independent branches: never roll up to fork origin
        if (curr.edgeKind === "fork") {
          break;
        }

        const currChainIdSet = new Set(chainBySessionId.get(curr.id) ?? [curr.id]);
        const parentId = curr.parentSessionId?.trim();
        const rootId = curr.rootSessionId?.trim();

        if (parentId && !visited.has(parentId)) {
          visited.add(parentId);
          const isSameChainRollover =
            curr.edgeKind === "rollover" && currChainIdSet.has(parentId);
          if (!isSameChainRollover && !srcChainIdSet.has(parentId)) {
            const parentChainIds = chainBySessionId.get(parentId) ?? [parentId];
            for (const targetId of parentChainIds) {
              if (!srcChainIdSet.has(targetId)) {
                ancestorTargets.add(targetId);
              }
            }
          }
          const parentSess = sessionById.get(parentId);
          if (parentSess) {
            curr = parentSess;
            continue;
          }
          // Parent missing from sessions list: fall back to rootSessionId if distinct
          if (
            rootId &&
            rootId !== curr.id &&
            !visited.has(rootId) &&
            !srcChainIdSet.has(rootId)
          ) {
            visited.add(rootId);
            const rootChainIds = chainBySessionId.get(rootId) ?? [rootId];
            for (const targetId of rootChainIds) {
              if (!srcChainIdSet.has(targetId)) {
                ancestorTargets.add(targetId);
              }
            }
            curr = sessionById.get(rootId);
            continue;
          }
          break;
        }

        if (
          curr.edgeKind !== "rollover" &&
          rootId &&
          rootId !== curr.id &&
          !visited.has(rootId) &&
          !srcChainIdSet.has(rootId)
        ) {
          visited.add(rootId);
          const rootChainIds = chainBySessionId.get(rootId) ?? [rootId];
          for (const targetId of rootChainIds) {
            if (!srcChainIdSet.has(targetId)) {
              ancestorTargets.add(targetId);
            }
          }
          curr = sessionById.get(rootId);
          continue;
        }

        break;
      }
    }

    // 3. Apply child rollup to every discovered ancestor session
    for (const ancId of ancestorTargets) {
      const ancAcc = ensureSessionAcc(ancId);
      let childEntry = ancAcc.childMap.get(srcSid);
      if (!childEntry) {
        childEntry = {
          sessionId: srcSid,
          ...(srcBotId ? { botId: srcBotId } : {}),
          botName: srcBotName,
          sessionTitle: srcSessionTitle,
          counts: emptyAttentionCounts(),
          keys: new Set(),
        };
        ancAcc.childMap.set(srcSid, childEntry);
      }
      if (!childEntry.keys.has(item.itemKey)) {
        childEntry.keys.add(item.itemKey);
        incrementAttentionKind(childEntry.counts, item.kind);
      }
      if (item.kind === "approval") {
        pendingApprovalSessionIds.add(ancId);
      }
      if (!resolvedWorkstreamId) {
        const ancWs = sessionById.get(ancId)?.workstreamId?.trim();
        if (ancWs) resolvedWorkstreamId = ancWs;
      }
    }

    // 4. Attribute to Workstream (strictly deduplicated by itemKey)
    if (resolvedWorkstreamId) {
      const wsAcc = ensureWsAcc(resolvedWorkstreamId);
      if (!wsAcc.keys.has(item.itemKey)) {
        wsAcc.keys.add(item.itemKey);
        incrementAttentionKind(wsAcc.counts, item.kind);
      }
    }
  }

  // Finalize per-session attention map
  const attentionBySessionId = new Map<string, SessionAttentionSummary>();
  for (const [sid, acc] of sessionAccMap.entries()) {
    const childSources: ChildAttentionSource[] = [];
    const combined = { ...acc.direct };
    let childTotal = 0;

    for (const child of acc.childMap.values()) {
      childSources.push({
        sessionId: child.sessionId,
        ...(child.botId ? { botId: child.botId } : {}),
        botName: child.botName,
        sessionTitle: child.sessionTitle,
        counts: { ...child.counts },
      });
      addAttentionCounts(combined, child.counts);
      childTotal += child.counts.total;
    }

    if (combined.total > 0) {
      attentionBySessionId.set(sid, {
        ...combined,
        direct: { ...acc.direct },
        childTotal,
        childSources,
        breakdownText: formatAttentionBreakdown(combined, childSources),
      });
    }
  }

  // Finalize per-Workstream attention map + backwards-compatible approval counts
  const attentionByWorkstreamId = new Map<string, WorkstreamAttentionSummary>();
  const pendingApprovalsByWorkstreamId = new Map<string, number>();

  for (const [wid, acc] of wsAccMap.entries()) {
    if (acc.counts.total > 0) {
      attentionByWorkstreamId.set(wid, {
        workstreamId: wid,
        ...acc.counts,
        breakdownText: formatAttentionBreakdown(acc.counts),
      });
    }
    if (acc.counts.approvals > 0) {
      pendingApprovalsByWorkstreamId.set(wid, acc.counts.approvals);
    }
  }

  let totalWorkstreamAttention = 0;
  let totalWorkstreamPendingApprovals = 0;
  if (activeWorkstreams) {
    for (const ws of activeWorkstreams) {
      totalWorkstreamAttention += attentionByWorkstreamId.get(ws.id)?.total ?? 0;
      totalWorkstreamPendingApprovals += pendingApprovalsByWorkstreamId.get(ws.id) ?? 0;
    }
  } else {
    for (const wsSummary of attentionByWorkstreamId.values()) {
      totalWorkstreamAttention += wsSummary.total;
      totalWorkstreamPendingApprovals += wsSummary.approvals;
    }
  }

  return {
    attentionBySessionId,
    attentionByWorkstreamId,
    totalWorkstreamAttention,
    globalAttentionCounts,
    pendingApprovalsByWorkstreamId,
    pendingApprovalSessionIds,
    totalWorkstreamPendingApprovals,
  };
}

/**
 * Merges attention summaries across all segments of a folded rollover chain `[S1 ... Sk]`
 * without double-counting shared rolled-up delegated child sessions.
 */
export function resolveChainAttention(
  chainAllIds: readonly string[],
  attentionBySessionId: ReadonlyMap<string, SessionAttentionSummary> | undefined,
): SessionAttentionSummary | null {
  if (!attentionBySessionId || chainAllIds.length === 0) return null;
  if (chainAllIds.length === 1) {
    return attentionBySessionId.get(chainAllIds[0]!) ?? null;
  }

  const chainIdSet = new Set(chainAllIds);
  const direct = emptyAttentionCounts();
  const childBySessionId = new Map<string, ChildAttentionSource>();

  for (const sid of chainIdSet) {
    const entry = attentionBySessionId.get(sid);
    if (!entry) continue;
    addAttentionCounts(direct, entry.direct);
    for (const child of entry.childSources) {
      if (chainIdSet.has(child.sessionId)) continue;
      if (!childBySessionId.has(child.sessionId)) {
        childBySessionId.set(child.sessionId, child);
      }
    }
  }

  const combined = { ...direct };
  const childSources: ChildAttentionSource[] = [];
  let childTotal = 0;
  for (const child of childBySessionId.values()) {
    childSources.push(child);
    addAttentionCounts(combined, child.counts);
    childTotal += child.counts.total;
  }

  if (combined.total <= 0) return null;

  return {
    ...combined,
    direct,
    childTotal,
    childSources,
    breakdownText: formatAttentionBreakdown(combined, childSources),
  };
}

/**
 * Synchronizes the OS Dock/Taskbar badge count only from the primary desktop window (`"main"`).
 * Secondary pop-out windows (`isSecondaryWindow === true`) are suppressed so they never overwrite
 * global desktop badge state.
 */
export function syncPrimaryWindowBadgeCount(params: {
  isSecondaryWindow?: boolean;
  connState: ConnectionState;
  inboxBadgeCount: number;
}): boolean {
  if (params.isSecondaryWindow) return false;
  void setBadgeCount(
    params.connState === "connected" && params.inboxBadgeCount > 0 ? params.inboxBadgeCount : null,
  );
  return true;
}

/**
 * Synchronizes the OS system tray lamp, tooltip, and live `"待你处理 (N)"` pending count
 * only from the primary desktop window (`"main"`).
 */
export function syncPrimaryWindowTrayStatus(params: {
  isSecondaryWindow?: boolean;
  wsConnected: boolean;
  onlineNodes: number;
  totalNodes: number;
  activeProfile: string;
  connState: ConnectionState;
  inboxBadgeCount: number;
}): boolean {
  if (params.isSecondaryWindow) return false;
  const status: TrayLampStatus = !params.wsConnected
    ? "offline"
    : params.onlineNodes > 0
      ? "online"
      : "degraded";
  const tooltip = `Nous (${params.activeProfile}) · ${params.wsConnected ? "Hub 在线" : "重连中"} · ${params.onlineNodes}/${params.totalNodes} 节点在线`;
  const pendingCount =
    params.connState === "connected" && params.inboxBadgeCount > 0 ? params.inboxBadgeCount : 0;
  void setTrayStatus(status, tooltip, pendingCount);
  return true;
}

/**
 * Resolves which RightInspector tab to display when reopening via smart toggle (`Cmd+.` / `Ctrl+\`).
 * - On `project` routes: defaults to `"diff"`.
 * - On `session` routes: preserves the user's current/saved tab (e.g. `"files"`, `"web"`, `"sidechat"`,
 *   `"diff"`, `"child"`, `"schedule"`, `"info"`) across `Cmd+.` close/reopen toggles, only falling back
 *   to the initial smart default (`"diff"` when worktree exists, else `"info"`) if no tab has ever been
 *   selected or visited yet.
 */
export function resolveInspectorTabOnSmartToggle(params: {
  routeKind: MainRoute["kind"];
  hasWorktree: boolean;
  currentTab: InspectorTab;
  hasExplicitOrSavedTab: boolean;
}): InspectorTab {
  if (params.routeKind === "project") {
    return "diff";
  }
  if (params.routeKind === "session") {
    if (params.hasExplicitOrSavedTab) {
      return params.currentTab === "terminal" ? "info" : params.currentTab;
    }
    return params.hasWorktree ? "diff" : "info";
  }
  return "info";
}

export interface UseCockpitSessionsParams {
  hubUrl: string;
  connState: ConnectionState;
  activeProfile?: string;
  wsConnected?: boolean;
  onlineNodes?: number;
  isSecondaryWindow?: boolean;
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
  splitSessionId?: string | null;
  inspectedSessionId?: string | null;
  setInspectedSessionId?: Dispatch<SetStateAction<string | null>>;
  setLiveRolloverEvent: Dispatch<SetStateAction<LiveRolloverEvent | null>>;
  clearLiveStepUsage: (sessionId: string) => void;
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
  activeProfile = "work",
  wsConnected = false,
  onlineNodes = 0,
  isSecondaryWindow = false,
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
  splitSessionId = null,
  inspectedSessionId = null,
  setInspectedSessionId,
  setLiveRolloverEvent,
  clearLiveStepUsage,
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
    setInspectedSessionId?.(null);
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
    setInspectedSessionId,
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

  const mainSessions = useMemo(() => filterMainSessions(sessions), [sessions]);
  const allFoldedChains = useMemo(() => foldRolloverChains(mainSessions), [mainSessions]);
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

  // Auto-clear unseen task-completed/error markers whenever the active session lane is viewed/focused
  useEffect(() => {
    if (route.kind !== "session") return;
    const targetIds = [
      route.sessionId,
      activeLogicalLaneKey,
      activeSession?.id,
      activeSession?.logicalLaneId,
      ...(activeRolloverChainIds ?? []),
    ];
    const clearIfVisible = () => {
      if (typeof document === "undefined" || !document.hidden) {
        clearSessionLaneUnseen(targetIds);
      }
    };
    clearIfVisible();
    const onVisibility = () => {
      if (document.visibilityState === "visible") clearIfVisible();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", clearIfVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", clearIfVisible);
    };
  }, [
    route,
    activeLogicalLaneKey,
    activeSession?.id,
    activeSession?.logicalLaneId,
    activeRolloverChainIds,
  ]);

  const childSessionsForActive = useMemo(() => {
    if (!activeSession) return [];
    const chainIdSet = new Set(activeRolloverChainIds ?? [activeSession.id]);
    const directNext = activeSession.rolledOverTo?.trim();
    if (directNext) chainIdSet.add(directNext);
    const activeLaneId = activeSession.logicalLaneId?.trim() || null;
    return mainSessions.filter((s) => {
      if (isSidechatSession(s)) return false;
      if (!s.parentSessionId || !chainIdSet.has(s.parentSessionId)) return false;
      if (chainIdSet.has(s.id)) return false;
      if (s.edgeKind === "rollover") return false;
      if (activeLaneId && s.logicalLaneId?.trim() === activeLaneId) return false;
      return true;
    });
  }, [activeSession, activeRolloverChainIds, mainSessions]);

  // Clear stale inspectedSessionId if the secondary split session closes or disappears
  useEffect(() => {
    if (!inspectedSessionId) return;
    if (route.kind !== "session") {
      setInspectedSessionId?.(null);
      return;
    }
    const matchesPrimary = Boolean(activeSession && inspectedSessionId === activeSession.id);
    const matchesSplit = Boolean(
      splitSessionId &&
        inspectedSessionId === splitSessionId &&
        sessions.some((s) => s.id === splitSessionId),
    );
    if (!matchesPrimary && !matchesSplit) {
      setInspectedSessionId?.(null);
    }
  }, [inspectedSessionId, route.kind, activeSession, splitSessionId, sessions, setInspectedSessionId]);

  const inspectedSession = useMemo(() => {
    if (
      route.kind === "session" &&
      inspectedSessionId &&
      splitSessionId &&
      inspectedSessionId === splitSessionId
    ) {
      const splitMatch = sessions.find((s) => s.id === splitSessionId) ?? null;
      if (splitMatch) return splitMatch;
    }
    return activeSession;
  }, [route.kind, inspectedSessionId, splitSessionId, sessions, activeSession]);

  const isInspectingSplitSecondary = Boolean(
    route.kind === "session" &&
      activeSession &&
      splitSessionId &&
      inspectedSession &&
      inspectedSession.id === splitSessionId &&
      inspectedSession.id !== activeSession.id,
  );

  const inspectedBot = useMemo(() => {
    if (!isInspectingSplitSecondary || !inspectedSession) return activeBot;
    return bots.find((b) => b.id === inspectedSession.botId) ?? null;
  }, [isInspectingSplitSecondary, inspectedSession, activeBot, bots]);

  const inspectedNode = useMemo(() => {
    if (!isInspectingSplitSecondary || !inspectedSession) return activeNode;
    const nid = inspectorTerminalNodeId ?? inspectedSession.nodeId ?? inspectedBot?.defaultNodeId;
    return nid ? nodes.find((n) => n.id === nid) ?? null : null;
  }, [isInspectingSplitSecondary, inspectedSession, activeNode, inspectorTerminalNodeId, inspectedBot, nodes]);

  const inspectedProject = useMemo(() => {
    if (!isInspectingSplitSecondary || !inspectedSession) return activeProject;
    return inspectedSession.projectId
      ? projects.find((p) => p.id === inspectedSession.projectId) ?? null
      : null;
  }, [isInspectingSplitSecondary, inspectedSession, activeProject, projects]);

  const inspectedRolloverChainIds = useMemo(() => {
    if (!isInspectingSplitSecondary || !inspectedSession) return activeRolloverChainIds;
    const chain = allFoldedChains.find((c) => c.allIds.includes(inspectedSession.id)) ?? null;
    return chain?.allIds ?? [inspectedSession.id];
  }, [isInspectingSplitSecondary, inspectedSession, activeRolloverChainIds, allFoldedChains]);

  const inspectedChildSessions = useMemo(() => {
    if (!isInspectingSplitSecondary || !inspectedSession) return childSessionsForActive;
    const chainIdSet = new Set(inspectedRolloverChainIds ?? [inspectedSession.id]);
    const directNext = inspectedSession.rolledOverTo?.trim();
    if (directNext) chainIdSet.add(directNext);
    const laneId = inspectedSession.logicalLaneId?.trim() || null;
    return mainSessions.filter((s) => {
      if (isSidechatSession(s)) return false;
      if (!s.parentSessionId || !chainIdSet.has(s.parentSessionId)) return false;
      if (chainIdSet.has(s.id)) return false;
      if (s.edgeKind === "rollover") return false;
      if (laneId && s.logicalLaneId?.trim() === laneId) return false;
      return true;
    });
  }, [isInspectingSplitSecondary, inspectedSession, childSessionsForActive, inspectedRolloverChainIds, mainSessions]);

  const inspectorSplitPaneIndicator = useMemo(() => {
    if (
      route.kind !== "session" ||
      !activeSession ||
      !splitSessionId ||
      splitSessionId === activeSession.id ||
      !inspectedSession
    ) {
      return null;
    }
    const splitExists = sessions.some((s) => s.id === splitSessionId);
    if (!splitExists) return null;
    const pane: "primary" | "secondary" = isInspectingSplitSecondary ? "secondary" : "primary";
    const title = getSessionDisplayTitle(inspectedSession, inspectedBot?.name);
    return { pane, sessionId: inspectedSession.id, sessionTitle: title };
  }, [
    route.kind,
    activeSession,
    splitSessionId,
    inspectedSession,
    sessions,
    isInspectingSplitSecondary,
    inspectedBot?.name,
  ]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pendingTakeoverCount = inbox?.pendingTakeovers?.length ?? 0;
  const pendingTerminalAttentionCount = extractTerminalAttentionList(inbox).length;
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

  const {
    attentionBySessionId,
    attentionByWorkstreamId,
    totalWorkstreamAttention,
    globalAttentionCounts,
    pendingApprovalsByWorkstreamId,
    pendingApprovalSessionIds,
    totalWorkstreamPendingApprovals,
  } = useMemo(
    () =>
      aggregateInboxAttention({
        inbox,
        sessions,
        bots,
        activeWorkstreams,
      }),
    [inbox, sessions, bots, activeWorkstreams],
  );

  const nonArchivedSessions = useMemo(
    () =>
      mainSessions
        .filter((s) => !s.archived && !isSidechatSession(s))
        .sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt,
        ),
    [mainSessions],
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
    } else if (route.kind === "cua") {
      pageTitle = "远程桌面 CUA 控制台 — Nous";
    } else if (route.kind === "browser") {
      pageTitle =
        pendingTakeoverCount > 0 ? `浏览器接管 (${pendingTakeoverCount}) — Nous` : "浏览器接管 — Nous";
    } else if (route.kind === "observatory") {
      pageTitle = "运行观测与定时任务 — Nous";
    } else if (route.kind === "settings") {
      pageTitle = "系统设置 — Nous";
    } else if (route.kind === "plugin") {
      pageTitle = `${route.surfaceId} (${route.pluginId}) — Nous`;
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

  // Sync macOS Dock / Windows Taskbar badge count (P1-05; suppressed on secondary pop-out windows)
  useEffect(() => {
    syncPrimaryWindowBadgeCount({
      isSecondaryWindow,
      connState,
      inboxBadgeCount,
    });
  }, [isSecondaryWindow, connState, inboxBadgeCount]);

  // Sync Tauri system tray status, tooltip, and live pendingCount (suppressed on secondary windows)
  useEffect(() => {
    syncPrimaryWindowTrayStatus({
      isSecondaryWindow,
      wsConnected,
      onlineNodes,
      totalNodes: nodes.length,
      activeProfile,
      connState,
      inboxBadgeCount,
    });
  }, [
    isSecondaryWindow,
    wsConnected,
    onlineNodes,
    nodes.length,
    activeProfile,
    connState,
    inboxBadgeCount,
  ]);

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

      clearLiveStepUsage(prevSessionId);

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
      clearLiveStepUsage,
      setClickedSessionSection,
      setLiveRolloverEvent,
      setRoute,
      refreshSessions,
      refreshWorkstreams,
    ],
  );

  const toggleInspectorSmart = useCallback(
    (targetSessionId?: string, opts?: { defaultTab?: InspectorTab }) => {
      const normalizedTargetId = targetSessionId?.trim() || null;
      if (inspectorOpen) {
        if (normalizedTargetId && inspectedSession?.id && normalizedTargetId !== inspectedSession.id) {
          setInspectedSessionId?.(normalizedTargetId);
          return;
        }
        closeInspectorPanel();
        return;
      }
      if (normalizedTargetId) {
        setInspectedSessionId?.(normalizedTargetId);
      }
      if (route.kind === "project") {
        setInspectorTab("diff");
        setInspectorDiffMode("working_tree");
        setInspectorWorktreePath(activeProject?.repoPath ?? null);
      } else if (route.kind === "session") {
        const targetSess = normalizedTargetId
          ? (sessions.find((s) => s.id === normalizedTargetId) ?? activeSession)
          : activeSession;
        const hasExplicitOrSavedTab =
          hasSavedInspectorTab() || Boolean(getInspectorPaneState(targetSess?.id));
        setInspectorTab((prev) => {
          if (!hasExplicitOrSavedTab && opts?.defaultTab) {
            return opts.defaultTab === "terminal" ? "info" : opts.defaultTab;
          }
          return resolveInspectorTabOnSmartToggle({
            routeKind: route.kind,
            hasWorktree: Boolean(targetSess?.worktreePath),
            currentTab: prev,
            hasExplicitOrSavedTab,
          });
        });
      } else {
        setInspectorTab("info");
      }
      openInspectorPanel();
    },
    [
      inspectorOpen,
      inspectedSession?.id,
      closeInspectorPanel,
      openInspectorPanel,
      route.kind,
      activeProject,
      activeSession,
      sessions,
      setInspectedSessionId,
      setInspectorTab,
      setInspectorDiffMode,
      setInspectorWorktreePath,
    ],
  );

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
      let cancelPendingWakeups = false;

      if (nextArchived) {
        try {
          const preview = await fetchSessionArchivePreview(hubUrl, sess.id);
          if (preview.hasRisks) {
            const title = getSessionDisplayTitle(sess, botById.get(sess.botId)?.name);
            const items: string[] = [];
            if (preview.pendingWakeupsCount > 0) {
              items.push(`${preview.pendingWakeupsCount} 个尚未触发的定时唤醒（确认归档将自动取消）`);
            }
            if (preview.pendingDecisionsCount > 0) {
              items.push(`${preview.pendingDecisionsCount} 张待回答决策卡`);
            }
            if (preview.pendingApprovalsCount > 0 || preview.pendingTakeoversCount > 0) {
              items.push(
                `${preview.pendingApprovalsCount + preview.pendingTakeoversCount} 项待审批/人工接管请求`,
              );
            }
            if (preview.activeDelegationsCount > 0) {
              items.push(`${preview.activeDelegationsCount} 个运行中的委派子会话`);
            }
            if (preview.running) {
              items.push("当前会话仍有运行中的回合");
            }
            const ok = await confirm({
              title: `确认归档会话「${title}」？`,
              description: `检测到以下未结异步项，归档可能导致状态中断：\n• ${items.join("\n• ")}`,
              confirmLabel:
                preview.pendingWakeupsCount > 0 ? "归档并取消唤醒" : "确认归档",
              variant: "danger",
            });
            if (!ok) return;
            cancelPendingWakeups = preview.pendingWakeupsCount > 0;
          }
        } catch {
          // Graceful fallback for older hubs without archive-preview endpoint
        }
      }

      try {
        const results = await Promise.allSettled(
          targetIds.map((id) =>
            hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: JSON.stringify({
                archived: nextArchived,
                ...(nextArchived && cancelPendingWakeups ? { cancelPendingWakeups: true } : {}),
              }),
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
    [botById, confirm, fullChainIdsBySessionId, hubUrl, navigateGuarded, refreshSessions, route],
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
      const targetSession = inspectedSession ?? activeSession;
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
      inspectedSession,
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
    inspectedSession,
    inspectedBot,
    inspectedNode,
    inspectedProject,
    inspectedRolloverChainIds,
    inspectedChildSessions,
    inspectorSplitPaneIndicator,
    nodeById,
    botById,
    pendingTakeoverCount,
    inboxBadgeCount,
    attentionBySessionId,
    attentionByWorkstreamId,
    totalWorkstreamAttention,
    globalAttentionCounts,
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
