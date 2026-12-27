import { useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import type { BotSummary } from "../lib/api.js";
import { isEditableOrTerminalElement, type MainRoute } from "../lib/app-routing.js";
import {
  shouldBypassGlobalShortcutForBrowserTakeover,
  shouldBypassNativeMenuActionForBrowserTakeover,
} from "../lib/browser-takeover-ux.js";
import { isInspectorShortcutEvent } from "../lib/platform.js";
import {
  confirmAppQuit,
  confirmQuitAck,
  isTauriDesktop,
  subscribeNativeAction,
} from "../lib/tauri-bridge.js";
import type { WebBundleCheckTrigger } from "../lib/web-bundle-sync.js";
import { useConfirm } from "../components/ConfirmDialog.js";

export interface UseCockpitShortcutsParams {
  isMobileViewport: boolean;
  inspectorOpen: boolean;
  cmdkOpen: boolean;
  createBotOpen: boolean;
  createProjectOpen: boolean;
  createWorkstreamOpen: boolean;
  activeBot: BotSummary | null;
  bots: BotSummary[];
  setCmdkOpen: Dispatch<SetStateAction<boolean>>;
  setMobileDrawerOpen: Dispatch<SetStateAction<boolean>>;
  setSidebarHidden: Dispatch<SetStateAction<boolean>>;
  setCreateBotOpen: Dispatch<SetStateAction<boolean>>;
  closeInspectorPanel: () => void;
  toggleInspectorSmart: () => void;
  handleCreateSessionForBot: (botId: string) => Promise<void>;
  confirmLeaveUnsavedDrafts: (next?: MainRoute) => Promise<boolean>;
  navigateGuarded: (next: MainRoute) => Promise<boolean>;
  refreshAll: (
    targetUrl?: string,
    opts?: {
      checkWebBundleOnLegacyHub?: boolean;
      webBundleTrigger?: WebBundleCheckTrigger;
    },
  ) => Promise<"connected" | "auth_required" | "connection_error" | "aborted">;
  hasUnsavedDrafts: () => boolean;
  knowledgeDirtyRef: MutableRefObject<boolean>;
  workstreamDirtyRef: MutableRefObject<boolean>;
}

export function useCockpitShortcuts({
  isMobileViewport,
  inspectorOpen,
  cmdkOpen,
  createBotOpen,
  createProjectOpen,
  createWorkstreamOpen,
  activeBot,
  bots,
  setCmdkOpen,
  setMobileDrawerOpen,
  setSidebarHidden,
  setCreateBotOpen,
  closeInspectorPanel,
  toggleInspectorSmart,
  handleCreateSessionForBot,
  confirmLeaveUnsavedDrafts,
  navigateGuarded,
  refreshAll,
  hasUnsavedDrafts,
  knowledgeDirtyRef,
  workstreamDirtyRef,
}: UseCockpitShortcutsParams) {
  const confirm = useConfirm();
  const quitConfirmingRef = useRef(false);

  // Guard browser tab / desktop window reload or close while unsaved drafts exist
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedDrafts()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedDrafts]);

  // Native menu bar & tray action handler (`nous:native-action`, P1-03, PR-A-P0-7, PR-2)
  useEffect(() => {
    return subscribeNativeAction((action) => {
      if (shouldBypassNativeMenuActionForBrowserTakeover(action, document.activeElement)) {
        return;
      }
      if (action === "open-command-palette") {
        setCmdkOpen((v) => !v);
      } else if (action === "open-settings") {
        void navigateGuarded({ kind: "settings" });
      } else if (action === "toggle-sidebar") {
        if (isMobileViewport) {
          setMobileDrawerOpen((v) => !v);
        } else {
          setSidebarHidden((v) => !v);
        }
      } else if (action === "toggle-inspector") {
        toggleInspectorSmart();
      } else if (action === "new-session") {
        if (isEditableOrTerminalElement(document.activeElement)) return;
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          void confirmLeaveUnsavedDrafts().then((ok) => {
            if (ok) setCreateBotOpen(true);
          });
        }
      } else if (action === "reload-data") {
        void refreshAll(undefined, {
          checkWebBundleOnLegacyHub: true,
          webBundleTrigger: "manual",
        }).then((st) => {
          if (st === "connected") toast.success("已同步最新数据");
        });
      } else if (action === "quit-requested") {
        // Immediately ACK receipt so Rust's 1500ms fail-safe watchdog stands down while user decides (DESKTOP-P1-1)
        void confirmQuitAck();
        if (quitConfirmingRef.current) return;
        if (!hasUnsavedDrafts()) {
          void confirmAppQuit();
          return;
        }
        quitConfirmingRef.current = true;
        void confirm({
          title: "有未保存的草稿，确定要退出 Nous 吗？",
          description: "当前编辑器仍有未保存的修改，直接退出将丢失这些更改。",
          confirmLabel: "放弃并退出",
          cancelLabel: "留在当前页",
          variant: "danger",
        })
          .then((ok) => {
            if (ok) {
              knowledgeDirtyRef.current = false;
              workstreamDirtyRef.current = false;
              void confirmAppQuit();
            }
          })
          .finally(() => {
            quitConfirmingRef.current = false;
          });
      }
    });
  }, [
    isMobileViewport,
    toggleInspectorSmart,
    activeBot,
    bots,
    handleCreateSessionForBot,
    confirmLeaveUnsavedDrafts,
    navigateGuarded,
    refreshAll,
    hasUnsavedDrafts,
    confirm,
    setCmdkOpen,
    setMobileDrawerOpen,
    setSidebarHidden,
    setCreateBotOpen,
    knowledgeDirtyRef,
    workstreamDirtyRef,
  ]);

  // Global Platform Keyboard Shortcuts (P1-02, PR-A-P0-4, PR-A-P0-7, PR-2)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetElForGuard = e.target instanceof Element ? e.target : null;
      if (
        shouldBypassGlobalShortcutForBrowserTakeover(document.activeElement) ||
        shouldBypassGlobalShortcutForBrowserTakeover(targetElForGuard)
      ) {
        return;
      }
      if (e.key === "Escape" && inspectorOpen && !e.defaultPrevented) {
        const hasModalOpen =
          cmdkOpen ||
          createBotOpen ||
          createProjectOpen ||
          createWorkstreamOpen ||
          Boolean(
            document.querySelector(
              '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], .radix-content',
            ),
          );
        const activeEl = document.activeElement;
        const targetEl = e.target instanceof Element ? e.target : null;
        if (
          !hasModalOpen &&
          !isEditableOrTerminalElement(activeEl) &&
          !isEditableOrTerminalElement(targetEl)
        ) {
          e.preventDefault();
          closeInspectorPanel();
          return;
        }
      }

      if (isInspectorShortcutEvent(e)) {
        e.preventDefault();
        toggleInspectorSmart();
        return;
      }

      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();

      if (key === "k") {
        e.preventDefault();
        setCmdkOpen((v) => !v);
      } else if (key === "b") {
        e.preventDefault();
        if (isMobileViewport) {
          setMobileDrawerOpen((v) => !v);
        } else {
          setSidebarHidden((v) => !v);
        }
      } else if (e.key === ",") {
        e.preventDefault();
        void navigateGuarded({ kind: "settings" });
      } else if (key === "n" && !e.shiftKey) {
        if (isEditableOrTerminalElement(document.activeElement)) return;
        e.preventDefault();
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          void confirmLeaveUnsavedDrafts().then((ok) => {
            if (ok) setCreateBotOpen(true);
          });
        }
      } else if (isTauriDesktop() && key === "r") {
        e.preventDefault();
        void refreshAll(undefined, {
          checkWebBundleOnLegacyHub: true,
          webBundleTrigger: "manual",
        }).then((st) => {
          if (st === "connected") toast.success("已同步最新数据");
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    refreshAll,
    isMobileViewport,
    inspectorOpen,
    cmdkOpen,
    createBotOpen,
    createProjectOpen,
    createWorkstreamOpen,
    closeInspectorPanel,
    toggleInspectorSmart,
    activeBot,
    bots,
    handleCreateSessionForBot,
    confirmLeaveUnsavedDrafts,
    navigateGuarded,
    setCmdkOpen,
    setMobileDrawerOpen,
    setSidebarHidden,
    setCreateBotOpen,
  ]);
}
