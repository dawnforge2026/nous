import { useCallback, useState, type MutableRefObject } from "react";
import { toast } from "sonner";
import {
  cancelBrowserTakeover,
  closeNodeBrowserTab,
  completeBrowserTakeover,
  createBrowserTakeover,
  escalateBrowserProfileMode,
  fetchBrowserTakeovers,
  fetchNodeBrowserProfiles,
  fetchNodeBrowserTabs,
  focusBrowserWindow,
  focusNodeBrowserTab,
  navigateNodeBrowser,
  type BrowserLaunchMode,
  type BrowserProfileSummary,
  type BrowserSsoHealth,
  type BrowserStreamMode,
  type BrowserTabInfo,
  type BrowserTakeoverRecord,
  type NodeSummary,
} from "../../lib/api.js";
import {
  formatBrowserEscalateError,
  normalizeBrowserNavigateUrl,
  resolveDefaultStreamModeForTab,
  type ActiveBrowserLeaseRef,
  type BrowserLeaseOwnership,
  type BrowserTakeoverRouteParams,
} from "../../lib/browser-takeover-ux.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import { isSafeHttpUrl, type ActiveBotLeaseInfo } from "./helpers.js";

export interface UseBrowserActionsArgs {
  hubUrl: string;
  nodeId: string;
  profileId: string;
  leaseId: string | null;
  streaming: boolean;
  streamMode: BrowserStreamMode;
  currentUrl: string;
  urlInput: string;
  runSsoProbeOnComplete: boolean;
  activeTakeover: BrowserTakeoverRecord | null;
  selectedProfile: BrowserProfileSummary | null;
  activeBotLease: ActiveBotLeaseInfo | null;
  nodeById: Map<string, NodeSummary>;
  activeLeaseRef: MutableRefObject<ActiveBrowserLeaseRef | null>;
  urlEditingRef: MutableRefObject<boolean>;
  setOpenTakeovers: React.Dispatch<React.SetStateAction<BrowserTakeoverRecord[]>>;
  setProfiles: React.Dispatch<React.SetStateAction<BrowserProfileSummary[]>>;
  setProfilesLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setTabs: React.Dispatch<React.SetStateAction<BrowserTabInfo[]>>;
  setCurrentUrl: React.Dispatch<React.SetStateAction<string>>;
  setUrlInput: React.Dispatch<React.SetStateAction<string>>;
  setUrlError: React.Dispatch<React.SetStateAction<string | null>>;
  setLeaseId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveTakeoverId: React.Dispatch<React.SetStateAction<string | null>>;
  setStatusMsg: React.Dispatch<React.SetStateAction<string | null>>;
  setSsoHealth: React.Dispatch<React.SetStateAction<BrowserSsoHealth | null>>;
  syncRouteParams: (nextParams: BrowserTakeoverRouteParams) => void;
  sendSetMode: (
    mode: BrowserStreamMode,
    opts?: { leaseId?: string | null; takeoverId?: string | null },
  ) => void;
  startStream: (
    opts: {
      nodeId: string;
      profileId: string;
      mode: BrowserStreamMode;
      leaseId?: string | null;
      takeoverId?: string | null;
    },
    internal?: { isAutoReconnect?: boolean },
  ) => void;
  focusCanvasImeTrap: () => void;
  handleOpenProfile: (
    targetProfileId: string,
    opts?: { initialUrl?: string; attachExistingOnly?: boolean },
  ) => Promise<void>;
  onRefreshInbox?: () => void;
  onRefreshSessions?: () => void;
  onLaunchModeChanged?: (nextMode: BrowserLaunchMode) => void;
}

export function useBrowserActions(args: UseBrowserActionsArgs) {
  const {
    hubUrl,
    nodeId,
    profileId,
    leaseId,
    streaming,
    streamMode,
    currentUrl,
    urlInput,
    runSsoProbeOnComplete,
    activeTakeover,
    selectedProfile,
    activeBotLease,
    nodeById,
    activeLeaseRef,
    urlEditingRef,
    setOpenTakeovers,
    setProfiles,
    setProfilesLoading,
    setTabs,
    setCurrentUrl,
    setUrlInput,
    setUrlError,
    setLeaseId,
    setActiveTakeoverId,
    setStatusMsg,
    setSsoHealth,
    syncRouteParams,
    sendSetMode,
    startStream,
    focusCanvasImeTrap,
    handleOpenProfile,
    onRefreshInbox,
    onRefreshSessions,
    onLaunchModeChanged,
  } = args;

  const confirm = useConfirm();
  const [tabsBusy, setTabsBusy] = useState(false);
  const [navBusy, setNavBusy] = useState(false);
  const [resolvingTakeover, setResolvingTakeover] = useState<"complete" | "cancel" | null>(null);
  const [interruptingBot, setInterruptingBot] = useState(false);
  const [modeActionBusy, setModeActionBusy] = useState<"focus" | "escalate" | null>(null);

  const refreshTakeovers = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetchBrowserTakeovers(hubUrl, { status: "open", signal });
        setOpenTakeovers(res.takeovers ?? []);
      } catch {
        // Keep last known takeovers on transient abort/network error
      }
    },
    [hubUrl, setOpenTakeovers],
  );

  const refreshProfiles = useCallback(
    async (targetNodeId: string, signal?: AbortSignal) => {
      const targetNode = nodeById.get(targetNodeId);
      if (!targetNodeId || targetNode?.status !== "online" || !targetNode.capabilities?.agentBrowser) {
        setProfiles([]);
        return;
      }
      setProfilesLoading(true);
      try {
        const res = await fetchNodeBrowserProfiles(hubUrl, targetNodeId, { signal });
        setProfiles(res.profiles ?? []);
      } catch {
        // Non-fatal
      } finally {
        setProfilesLoading(false);
      }
    },
    [hubUrl, nodeById, setProfiles, setProfilesLoading],
  );

  const refreshTabs = useCallback(
    async (targetNodeId: string, targetProfileId: string, signal?: AbortSignal) => {
      const targetNode = nodeById.get(targetNodeId);
      if (
        !targetNodeId ||
        !targetProfileId.trim() ||
        targetNode?.status !== "online" ||
        !targetNode.capabilities?.agentBrowser
      ) {
        setTabs([]);
        return;
      }
      try {
        const res = await fetchNodeBrowserTabs(hubUrl, targetNodeId, targetProfileId.trim(), {
          signal,
        });
        const nextTabs = res.tabs ?? [];
        setTabs(nextTabs);
        const active = nextTabs.find((t) => t.active) ?? nextTabs[0];
        if (active?.url && isSafeHttpUrl(active.url)) {
          setCurrentUrl(active.url);
          if (!urlEditingRef.current) {
            setUrlInput(active.url);
          }
        }
      } catch {
        // Non-fatal when daemon hasn't launched yet
      }
    },
    [hubUrl, nodeById, setTabs, setCurrentUrl, setUrlInput, urlEditingRef],
  );

  async function handleCompleteTakeover() {
    if (!activeTakeover || resolvingTakeover) return;
    setResolvingTakeover("complete");
    setStatusMsg(null);
    try {
      const effectiveCheckUrl =
        activeTakeover.checkUrl ??
        selectedProfile?.meta?.checkUrl ??
        (isSafeHttpUrl(currentUrl) ? currentUrl : undefined);
      const effectiveLoginPattern =
        activeTakeover.loginUrlPattern ?? selectedProfile?.meta?.loginUrlPattern ?? undefined;

      const res = await completeBrowserTakeover(hubUrl, activeTakeover.id, {
        runSsoProbe: runSsoProbeOnComplete && Boolean(effectiveCheckUrl),
        ...(runSsoProbeOnComplete && effectiveCheckUrl ? { checkUrl: effectiveCheckUrl } : {}),
        ...(runSsoProbeOnComplete && effectiveLoginPattern
          ? { loginUrlPattern: effectiveLoginPattern }
          : {}),
      });

      if (res.sso) {
        setSsoHealth(res.sso);
      }

      const ssoSummary = res.sso
        ? `（登录态：${res.sso.status === "healthy" ? "正常" : res.sso.status}）`
        : "";
      toast.success(
        res.resumed
          ? `已交还给 Bot 继续执行${ssoSummary}`
          : `已完成接管${ssoSummary}`,
      );

      setActiveTakeoverId(null);
      if (activeLeaseRef.current) {
        activeLeaseRef.current = {
          ...activeLeaseRef.current,
          ownership: "bot_spectate",
        };
      }
      if (streaming) {
        sendSetMode("spectate", { leaseId: activeTakeover.leaseId ?? leaseId });
      }
      syncRouteParams({
        nodeId,
        profileId,
        ...(activeTakeover.leaseId ? { leaseId: activeTakeover.leaseId } : {}),
        mode: "spectate",
      });
      void refreshTakeovers();
      void refreshProfiles(nodeId);
      onRefreshInbox?.();
      onRefreshSessions?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "交还 Bot 失败");
    } finally {
      setResolvingTakeover(null);
    }
  }

  async function handleCancelTakeover() {
    if (!activeTakeover || resolvingTakeover) return;
    setResolvingTakeover("cancel");
    try {
      await cancelBrowserTakeover(hubUrl, activeTakeover.id, {
        reason: "user_cancelled_in_takeover_center",
      });
      toast.info("已取消本次浏览器接管");
      setActiveTakeoverId(null);
      if (activeLeaseRef.current) {
        activeLeaseRef.current = {
          ...activeLeaseRef.current,
          ownership: "bot_spectate",
        };
      }
      if (streaming) {
        sendSetMode("spectate", { leaseId: activeTakeover.leaseId ?? leaseId });
      }
      syncRouteParams({
        nodeId,
        profileId,
        ...(activeTakeover.leaseId ? { leaseId: activeTakeover.leaseId } : {}),
        mode: "spectate",
      });
      void refreshTakeovers();
      void refreshProfiles(nodeId);
      onRefreshInbox?.();
      onRefreshSessions?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消接管失败");
    } finally {
      setResolvingTakeover(null);
    }
  }

  async function handleInterruptBotAndTakeover() {
    if (!nodeId || !profileId.trim() || interruptingBot) return;
    const botTarget = activeBotLease;
    if (!botTarget) {
      sendSetMode("interactive", { leaseId });
      focusCanvasImeTrap();
      toast.success("已切换为交互操作模式");
      return;
    }

    setInterruptingBot(true);
    try {
      const res = await createBrowserTakeover(hubUrl, {
        sessionId: botTarget.sessionId,
        nodeId,
        profileId: profileId.trim(),
        ...(botTarget.leaseId ? { leaseId: botTarget.leaseId } : {}),
        origin: "human_interrupt",
        reason: "用户主动暂停 Bot 并接管当前页面",
        ...(isSafeHttpUrl(currentUrl) ? { hintUrl: currentUrl } : {}),
      });
      const created = res.takeover;
      setActiveTakeoverId(created.id);
      if (created.leaseId) {
        setLeaseId(created.leaseId);
        activeLeaseRef.current = {
          hubUrl,
          nodeId,
          profileId: profileId.trim(),
          leaseId: created.leaseId,
          ownership: "bot_takeover",
        };
      }
      if (streaming) {
        sendSetMode("interactive", {
          leaseId: created.leaseId ?? botTarget.leaseId,
          takeoverId: created.id,
        });
      } else {
        startStream({
          nodeId,
          profileId: profileId.trim(),
          mode: "interactive",
          leaseId: created.leaseId ?? botTarget.leaseId ?? null,
          takeoverId: created.id,
        });
      }
      syncRouteParams({
        nodeId,
        profileId: profileId.trim(),
        ...(created.leaseId ? { leaseId: created.leaseId } : {}),
        takeoverId: created.id,
        mode: "interactive",
      });
      toast.success("已暂停 Bot 浏览器写入并切入人工接管模式");
      void refreshTakeovers();
      void refreshProfiles(nodeId);
      onRefreshInbox?.();
      onRefreshSessions?.();
      window.setTimeout(focusCanvasImeTrap, 60);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "暂停 Bot 并接管失败");
    } finally {
      setInterruptingBot(false);
    }
  }

  async function handleNavigateAction(action: "back" | "forward" | "reload") {
    if (!nodeId || !profileId.trim() || !streaming || streamMode === "spectate" || navBusy) return;
    setNavBusy(true);
    setUrlError(null);
    try {
      await navigateNodeBrowser(hubUrl, nodeId, {
        profileId: profileId.trim(),
        ...(leaseId ? { leaseId } : {}),
        action,
      });
      focusCanvasImeTrap();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "页面导航失败");
    } finally {
      setNavBusy(false);
    }
  }

  async function handleUrlSubmit(e: React.FormEvent) {
    e.preventDefault();
    const res = normalizeBrowserNavigateUrl(urlInput);
    if (!res.ok) {
      setUrlError(res.error);
      toast.error(res.error);
      return;
    }
    setUrlError(null);
    urlEditingRef.current = false;

    if (!streaming) {
      await handleOpenProfile(profileId, { initialUrl: res.url });
      return;
    }
    if (streamMode === "spectate") {
      toast.warning("旁观模式下禁止修改网址，请先点击「暂停 Bot 并接管」");
      return;
    }

    setNavBusy(true);
    try {
      await navigateNodeBrowser(hubUrl, nodeId, {
        profileId: profileId.trim(),
        ...(leaseId ? { leaseId } : {}),
        action: "open",
        url: res.url,
      });
      setCurrentUrl(res.url);
      setUrlInput(res.url);
      focusCanvasImeTrap();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "打开目标网址失败");
    } finally {
      setNavBusy(false);
    }
  }

  async function handleFocusTab(tab: BrowserTabInfo) {
    if (!nodeId || !profileId.trim() || tabsBusy) return;
    setTabsBusy(true);
    try {
      const target = tab.label || tab.tabId;
      await focusNodeBrowserTab(hubUrl, nodeId, { profileId: profileId.trim(), target });
      const nextMode = resolveDefaultStreamModeForTab(tab, activeTakeover?.leaseId);
      const prevActiveLease = activeLeaseRef.current;
      const nextOwnership: BrowserLeaseOwnership =
        tab.owner === "bot"
          ? nextMode === "interactive"
            ? "bot_takeover"
            : "bot_spectate"
          : prevActiveLease && prevActiveLease.leaseId === tab.leaseId
            ? prevActiveLease.ownership
            : "bot_spectate";

      if (tab.leaseId) {
        setLeaseId(tab.leaseId);
        activeLeaseRef.current = {
          hubUrl,
          nodeId,
          profileId: profileId.trim(),
          leaseId: tab.leaseId,
          ownership: nextOwnership,
        };
      }
      if (isSafeHttpUrl(tab.url)) {
        setCurrentUrl(tab.url);
        if (!urlEditingRef.current) setUrlInput(tab.url);
      }
      if (streaming) {
        sendSetMode(nextMode, {
          leaseId: tab.leaseId ?? undefined,
          takeoverId: activeTakeover?.id,
        });
      } else {
        startStream({
          nodeId,
          profileId: profileId.trim(),
          mode: nextMode,
          leaseId: tab.leaseId ?? null,
          takeoverId: activeTakeover?.id ?? null,
        });
      }
      void refreshTabs(nodeId, profileId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换标签页失败");
    } finally {
      setTabsBusy(false);
    }
  }

  async function handleCloseTab(e: React.MouseEvent, tab: BrowserTabInfo) {
    e.stopPropagation();
    if (!nodeId || !profileId.trim() || tabsBusy) return;
    if (tab.owner === "bot") {
      const ok = await confirm({
        title: "关闭 Bot 正在使用的标签页？",
        description: "该标签页归属于 Bot 会话，关闭后可能需要 Bot 重新打开页面。",
        confirmLabel: "确认关闭",
        cancelLabel: "取消",
        variant: "danger",
      });
      if (!ok) return;
    }
    setTabsBusy(true);
    try {
      const target = tab.label || tab.tabId;
      await closeNodeBrowserTab(hubUrl, nodeId, { profileId: profileId.trim(), target });
      if (activeLeaseRef.current?.leaseId && activeLeaseRef.current.leaseId === tab.leaseId) {
        activeLeaseRef.current = null;
        setLeaseId(null);
      }
      void refreshTabs(nodeId, profileId);
      void refreshProfiles(nodeId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "关闭标签页失败");
    } finally {
      setTabsBusy(false);
    }
  }

  async function handleFocusBrowserWindow() {
    const cleanProfile = profileId.trim();
    if (!nodeId || !cleanProfile || modeActionBusy) return;
    setModeActionBusy("focus");
    try {
      const res = await focusBrowserWindow(
        hubUrl,
        nodeId,
        cleanProfile,
        leaseId ? { leaseId } : {},
      );
      if (res.focused) {
        toast.success("已将真实浏览器窗口置前");
        setStatusMsg("已将真实浏览器窗口置前。");
      } else {
        const msg = res.detail || "未能自动置前窗口，请手动切换到本机浏览器窗口。";
        toast.info(msg);
        setStatusMsg(msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "置前真窗口失败";
      toast.error(msg);
      setStatusMsg(msg);
    } finally {
      setModeActionBusy(null);
    }
  }

  async function handleEscalateHeadedMode() {
    const cleanProfile = profileId.trim();
    if (!nodeId || !cleanProfile || modeActionBusy) return;
    setModeActionBusy("escalate");
    try {
      const res = await escalateBrowserProfileMode(hubUrl, nodeId, cleanProfile, {
        ...(leaseId ? { leaseId } : {}),
        targetMode: "headed",
        inputMode: "human",
        focusWindow: true,
      });
      onLaunchModeChanged?.(res.launchMode || "headed");
      const msg = res.focused
        ? "已切换为有头真窗口并置前显示。"
        : res.detail || "已切换为有头真窗口模式。";
      toast.success(res.focused ? "已切换为有头真窗口并置前" : "已切换为有头真窗口模式");
      setStatusMsg(msg);
      void refreshProfiles(nodeId);
      void refreshTabs(nodeId, cleanProfile);
    } catch (err) {
      const msg = formatBrowserEscalateError(err);
      toast.error(msg);
      setStatusMsg(msg);
    } finally {
      setModeActionBusy(null);
    }
  }

  return {
    tabsBusy,
    setTabsBusy,
    navBusy,
    resolvingTakeover,
    interruptingBot,
    modeActionBusy,
    refreshTakeovers,
    refreshProfiles,
    refreshTabs,
    handleCompleteTakeover,
    handleCancelTakeover,
    handleInterruptBotAndTakeover,
    handleNavigateAction,
    handleUrlSubmit,
    handleFocusTab,
    handleCloseTab,
    handleFocusBrowserWindow,
    handleEscalateHeadedMode,
  };
}
