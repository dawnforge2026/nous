import { useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import type { BotSummary } from "../lib/api.js";
import { isEditableOrTerminalElement, type MainRoute } from "../lib/app-routing.js";
import {
  shouldBypassGlobalShortcutForBrowserTakeover,
  shouldBypassNativeMenuActionForBrowserTakeover,
} from "../lib/browser-takeover-ux.js";
import { isInspectorShortcutEvent, isSidechatShortcutEvent } from "../lib/platform.js";
import {
  confirmAppQuit,
  confirmQuitAck,
  isTauriDesktop,
  loadUiZoomFactor,
  setDesktopWebviewZoom,
  stepUiZoomFactor,
  subscribeNativeAction,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_STEP,
} from "../lib/tauri-bridge.js";
import type { WebBundleCheckTrigger } from "../lib/web-bundle-sync.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { OPEN_FIND_IN_PAGE_EVENT } from "../components/FindInPageBar.js";
import { TOGGLE_SHORTCUT_CHEATSHEET_EVENT } from "../components/ui/ShortcutCheatSheetModal.js";

export type CockpitShortcutIntent =
  | "close_inspector"
  | "toggle_needs_you_drawer"
  | "toggle_global_search"
  | "toggle_sidechat"
  | "toggle_inspector"
  | "toggle_cmdk"
  | "toggle_sidebar"
  | "open_settings"
  | "new_session"
  | "reload_data"
  | "history_back"
  | "history_forward"
  | "toggle_shortcut_cheatsheet"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset"
  | null;

export interface ClassifyShortcutInput {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
}

export interface ClassifyShortcutContext {
  inspectorOpen: boolean;
  hasModalOpen: boolean;
  shortcutCheatSheetOpen?: boolean;
  isEditable: boolean;
  isTauri: boolean;
  isMac?: boolean;
}

/**
 * Pure shortcut classifier shared by `useCockpitShortcuts` and unit tests.
 * Strictly guards against IME composition, editable inputs/terminals, and open modals.
 */
export function classifyCockpitShortcut(
  e: ClassifyShortcutInput,
  ctx: ClassifyShortcutContext,
): CockpitShortcutIntent {
  // Never intercept active IME composition events
  if (e.isComposing || e.keyCode === 229) return null;

  if (e.key === "Escape" && ctx.inspectorOpen && !e.defaultPrevented) {
    if (!ctx.hasModalOpen && !ctx.isEditable) {
      return "close_inspector";
    }
    return null;
  }

  const hasMod = Boolean(e.metaKey || e.ctrlKey);
  const keyLower = e.key.toLowerCase();

  // '?' (without Cmd/Ctrl/Alt) toggles Keyboard Shortcut Cheat-Sheet when not editing or blocked by another modal
  if (!hasMod && !e.altKey && e.key === "?") {
    if (!ctx.isEditable && (ctx.shortcutCheatSheetOpen || !ctx.hasModalOpen)) {
      return "toggle_shortcut_cheatsheet";
    }
    return null;
  }

  // Cmd/Ctrl + Shift + I -> toggle Needs You Drawer (checked before platform inspector fallback)
  if (hasMod && e.shiftKey && !e.altKey && keyLower === "i") {
    return "toggle_needs_you_drawer";
  }

  // Cmd/Ctrl + Shift + F -> toggle Global Search Modal
  if (hasMod && e.shiftKey && !e.altKey && keyLower === "f") {
    return "toggle_global_search";
  }

  // Cmd+Opt+S (macOS) / Ctrl+Alt+S (Windows/Linux) -> toggle Side Chat (旁聊)
  if (isSidechatShortcutEvent(e as KeyboardEvent, ctx.isMac)) {
    return "toggle_sidechat";
  }

  // Platform inspector toggle (macOS: Cmd+. / Cmd+\, Win/Linux: Ctrl+\)
  if (isInspectorShortcutEvent(e as KeyboardEvent, ctx.isMac)) {
    return "toggle_inspector";
  }

  if (!hasMod || e.altKey) return null;

  if (keyLower === "k" && !e.shiftKey) return "toggle_cmdk";
  if (keyLower === "b" && !e.shiftKey) return "toggle_sidebar";
  if (e.key === "," && !e.shiftKey) return "open_settings";

  if ((e.key === "[" || e.code === "BracketLeft") && !e.shiftKey) {
    return ctx.isEditable ? null : "history_back";
  }
  if ((e.key === "]" || e.code === "BracketRight") && !e.shiftKey) {
    return ctx.isEditable ? null : "history_forward";
  }

  if (keyLower === "n" && !e.shiftKey) {
    return ctx.isEditable ? null : "new_session";
  }

  if (ctx.isTauri && keyLower === "r" && !e.shiftKey) {
    return "reload_data";
  }

  // UI Zoom shortcuts: Cmd/Ctrl + = / + / - / 0
  if (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd") {
    return "zoom_in";
  }
  if ((e.key === "-" || e.code === "Minus" || e.code === "NumpadSubtract") && !e.shiftKey) {
    return "zoom_out";
  }
  if ((e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") && !e.shiftKey) {
    return "zoom_reset";
  }

  return null;
}

export interface UseCockpitShortcutsParams {
  disabled?: boolean;
  isMobileViewport: boolean;
  inspectorOpen: boolean;
  cmdkOpen: boolean;
  globalSearchOpen?: boolean;
  createBotOpen: boolean;
  createProjectOpen: boolean;
  createWorkstreamOpen: boolean;
  activeBot: BotSummary | null;
  bots: BotSummary[];
  setCmdkOpen: Dispatch<SetStateAction<boolean>>;
  setGlobalSearchOpen?: Dispatch<SetStateAction<boolean>>;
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
  disabled = false,
  isMobileViewport,
  inspectorOpen,
  cmdkOpen,
  globalSearchOpen = false,
  createBotOpen,
  createProjectOpen,
  createWorkstreamOpen,
  activeBot,
  bots,
  setCmdkOpen,
  setGlobalSearchOpen,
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
    return subscribeNativeAction((action, meta) => {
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
        if (meta?.source !== "command-palette" && isEditableOrTerminalElement(document.activeElement)) {
          return;
        }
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
      } else if (action === "find") {
        window.dispatchEvent(new CustomEvent(OPEN_FIND_IN_PAGE_EVENT));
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

  // Global Platform Keyboard Shortcuts (P1-02, PR-A-P0-4, PR-A-P0-7, PR-2, Calm Precision 2.0)
  useEffect(() => {
    if (disabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const targetElForGuard = e.target instanceof Element ? e.target : null;
      if (
        shouldBypassGlobalShortcutForBrowserTakeover(document.activeElement) ||
        shouldBypassGlobalShortcutForBrowserTakeover(targetElForGuard)
      ) {
        return;
      }

      const cheatSheetDialogOpen = Boolean(
        document.querySelector('[data-testid="shortcut-cheatsheet-modal"][data-state="open"]'),
      );
      const hasOtherDomDialogOpen = Array.from(
        document.querySelectorAll(
          '[role="dialog"][aria-modal="true"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], .radix-content',
        ),
      ).some((el) => el.getAttribute("data-testid") !== "shortcut-cheatsheet-modal");
      const hasOtherModalOpen =
        cmdkOpen ||
        globalSearchOpen ||
        createBotOpen ||
        createProjectOpen ||
        createWorkstreamOpen ||
        hasOtherDomDialogOpen;
      const hasModalOpen = hasOtherModalOpen || cheatSheetDialogOpen;
      const shortcutCheatSheetOpen = cheatSheetDialogOpen && !hasOtherModalOpen;
      const isEditable =
        isEditableOrTerminalElement(document.activeElement) ||
        isEditableOrTerminalElement(targetElForGuard);

      const intent = classifyCockpitShortcut(e, {
        inspectorOpen,
        hasModalOpen,
        shortcutCheatSheetOpen,
        isEditable,
        isTauri: isTauriDesktop(),
      });

      if (!intent) return;

      e.preventDefault();

      if (intent === "close_inspector") {
        closeInspectorPanel();
      } else if (intent === "toggle_shortcut_cheatsheet") {
        window.dispatchEvent(new CustomEvent(TOGGLE_SHORTCUT_CHEATSHEET_EVENT));
      } else if (intent === "toggle_needs_you_drawer") {
        const evt = new CustomEvent("nous:toggle-needs-you-drawer", { cancelable: true });
        window.dispatchEvent(evt);
        if (!evt.defaultPrevented) {
          document.getElementById("nav-inbox")?.click();
        }
      } else if (intent === "toggle_global_search") {
        setCmdkOpen(false);
        setGlobalSearchOpen?.((v) => !v);
      } else if (intent === "toggle_sidechat") {
        window.dispatchEvent(
          new CustomEvent("nous:open-inspector-tab", {
            cancelable: true,
            detail: { tab: "sidechat", toggle: true },
          }),
        );
      } else if (intent === "toggle_inspector") {
        toggleInspectorSmart();
      } else if (intent === "history_back") {
        window.history.back();
      } else if (intent === "history_forward") {
        window.history.forward();
      } else if (intent === "toggle_cmdk") {
        setGlobalSearchOpen?.(false);
        setCmdkOpen((v) => !v);
      } else if (intent === "toggle_sidebar") {
        if (isMobileViewport) {
          setMobileDrawerOpen((v) => !v);
        } else {
          setSidebarHidden((v) => !v);
        }
      } else if (intent === "open_settings") {
        void navigateGuarded({ kind: "settings" });
      } else if (intent === "new_session") {
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          void confirmLeaveUnsavedDrafts().then((ok) => {
            if (ok) setCreateBotOpen(true);
          });
        }
      } else if (intent === "reload_data") {
        void refreshAll(undefined, {
          checkWebBundleOnLegacyHub: true,
          webBundleTrigger: "manual",
        }).then((st) => {
          if (st === "connected") toast.success("已同步最新数据");
        });
      } else if (intent === "zoom_in") {
        void setDesktopWebviewZoom(stepUiZoomFactor(loadUiZoomFactor(), UI_ZOOM_STEP));
      } else if (intent === "zoom_out") {
        void setDesktopWebviewZoom(stepUiZoomFactor(loadUiZoomFactor(), -UI_ZOOM_STEP));
      } else if (intent === "zoom_reset") {
        void setDesktopWebviewZoom(UI_ZOOM_DEFAULT);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    disabled,
    refreshAll,
    isMobileViewport,
    inspectorOpen,
    cmdkOpen,
    globalSearchOpen,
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
    setGlobalSearchOpen,
    setMobileDrawerOpen,
    setSidebarHidden,
    setCreateBotOpen,
  ]);
}
