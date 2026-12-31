import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { isMacOS } from "./platform.js";

/**
 * Persisted send-shortcut preference for `<ConversationComposer>`:
 * - `"enter"`: `Enter` sends, `Shift+Enter` inserts a newline (default for backward compatibility).
 * - `"mod_enter"`: `⌘/Ctrl+Enter` sends, `Enter` inserts a newline.
 */
export type ComposerSendShortcut = "enter" | "mod_enter";

export const COMPOSER_SEND_SHORTCUT_STORAGE_KEY = "nous.composer.sendShortcut";
export const COMPOSER_SEND_SHORTCUT_CHANGED_EVENT = "nous:send-shortcut-changed";

export function normalizeComposerSendShortcut(raw: unknown): ComposerSendShortcut {
  return raw === "mod_enter" ? "mod_enter" : "enter";
}

export function resolveComposerSendShortcutFromEvent(evt: Event): ComposerSendShortcut {
  if ("detail" in evt) {
    const detail = (evt as CustomEvent<unknown>).detail;
    if (typeof detail === "string") {
      return normalizeComposerSendShortcut(detail);
    }
    if (detail && typeof detail === "object") {
      const obj = detail as { sendShortcut?: unknown; mode?: unknown };
      if (obj.sendShortcut !== undefined) {
        return normalizeComposerSendShortcut(obj.sendShortcut);
      }
      if (obj.mode !== undefined) {
        return normalizeComposerSendShortcut(obj.mode);
      }
    }
  }
  return loadComposerSendShortcut();
}

/**
 * Shared React hook that subscribes to the user's persisted send-shortcut preference
 * (`"enter"` vs `"mod_enter"`), staying live-synced with `SettingsView` and other tabs.
 */
export function useComposerSendShortcut(): ComposerSendShortcut {
  const [shortcut, setShortcut] = useState<ComposerSendShortcut>(() => loadComposerSendShortcut());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSync = (evt: Event) => {
      setShortcut(resolveComposerSendShortcutFromEvent(evt));
    };
    window.addEventListener(COMPOSER_SEND_SHORTCUT_CHANGED_EVENT, onSync);
    window.addEventListener("storage", onSync);
    return () => {
      window.removeEventListener(COMPOSER_SEND_SHORTCUT_CHANGED_EVENT, onSync);
      window.removeEventListener("storage", onSync);
    };
  }, []);

  return shortcut;
}

export function loadComposerSendShortcut(
  storage?: Pick<Storage, "getItem"> | null,
): ComposerSendShortcut {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!target) return "enter";
    return normalizeComposerSendShortcut(target.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY));
  } catch {
    return "enter";
  }
}

export function saveComposerSendShortcut(
  pref: ComposerSendShortcut,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!target) return;
    target.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, normalizeComposerSendShortcut(pref));
  } catch {
    // Ignore storage quota or restricted webview storage errors
  }
}

export interface SendShortcutKeyEventLike extends ImeKeyEventLike {
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

/**
 * Evaluates whether a composer `keydown` event should trigger Send/Steer under the
 * configured `ComposerSendShortcut` mode while ALWAYS enforcing CJK IME composition
 * and 80ms Safari/macOS WKWebView post-`compositionend` ghost-Enter protection first.
 */
export function shouldTriggerComposerSend(
  e: SendShortcutKeyEventLike,
  mode: ComposerSendShortcut,
  imeState?: ImeCompositionState,
  guardMs: number = IME_POST_COMPOSITION_ENTER_GUARD_MS,
): boolean {
  if (isImeComposingKeyEvent(e, imeState, guardMs)) {
    return false;
  }
  if (e.key !== "Enter") return false;
  if (mode === "mod_enter") {
    return Boolean((e.metaKey || e.ctrlKey) && !e.altKey);
  }
  return !e.shiftKey && !e.altKey;
}

export interface SendShortcutLabels {
  modLabel: "⌘" | "Ctrl";
  compactPillLabel: string;
  sendComboLabel: string;
  newlineComboLabel: string;
  hintText: string;
  enterOptionLabel: string;
  modEnterOptionLabel: string;
}

export function formatSendShortcutLabels(
  mode: ComposerSendShortcut,
  macOverride?: boolean,
): SendShortcutLabels {
  const mac = macOverride ?? isMacOS();
  const modLabel: "⌘" | "Ctrl" = mac ? "⌘" : "Ctrl";
  const modCombo = `${modLabel}+Enter`;
  if (mode === "mod_enter") {
    return {
      modLabel,
      compactPillLabel: `${modCombo} 发送`,
      sendComboLabel: modCombo,
      newlineComboLabel: "Enter",
      hintText: `${modCombo} 发送，Enter 换行`,
      enterOptionLabel: "Enter 发送 / Shift+Enter 换行",
      modEnterOptionLabel: `${modCombo} 发送 / Enter 换行`,
    };
  }
  return {
    modLabel,
    compactPillLabel: "Enter 发送",
    sendComboLabel: "Enter",
    newlineComboLabel: "Shift+Enter",
    hintText: "Enter 发送，Shift+Enter 换行",
    enterOptionLabel: "Enter 发送 / Shift+Enter 换行",
    modEnterOptionLabel: `${modCombo} 发送 / Enter 换行`,
  };
}

export type BusyComposerAction = "none" | "queue" | "steer";

/**
 * Resolves Enter-key action while a turn is running:
 * - Default send key triggers `busySendMode` (`"queue"` by default).
 * - Alternate shortcut (`Cmd/Ctrl+Enter` or `Alt+Enter` under Enter-send; `Alt+Enter` or
 *   `Cmd/Ctrl+Shift+Enter` under Mod+Enter-send) triggers the opposite action.
 * - Always respects IME composition & post-compositionend ghost-Enter guard.
 */
export function resolveBusyComposerEnterAction(
  e: SendShortcutKeyEventLike,
  params: {
    sendShortcut: ComposerSendShortcut;
    busySendMode: "queue" | "steer";
    imeState?: ImeCompositionState;
    guardMs?: number;
  },
): BusyComposerAction {
  const { sendShortcut, busySendMode, imeState, guardMs = IME_POST_COMPOSITION_ENTER_GUARD_MS } = params;
  if (isImeComposingKeyEvent(e, imeState, guardMs)) return "none";
  if (e.key !== "Enter") return "none";

  const alternateMode: "queue" | "steer" = busySendMode === "queue" ? "steer" : "queue";
  const hasMod = Boolean(e.metaKey || e.ctrlKey);
  const hasAlt = Boolean(e.altKey);
  const hasShift = Boolean(e.shiftKey);

  if (sendShortcut === "enter") {
    if ((hasMod || hasAlt) && !hasShift) return alternateMode;
    if (!hasShift && !hasMod && !hasAlt) return busySendMode;
    return "none";
  }

  // sendShortcut === "mod_enter"
  if ((hasAlt && !hasMod && !hasShift) || (hasMod && hasShift && !hasAlt)) {
    return alternateMode;
  }
  if (hasMod && !hasAlt && !hasShift) {
    return busySendMode;
  }
  return "none";
}

export function formatBusyComposerHints(params: {
  sendShortcut: ComposerSendShortcut;
  busySendMode: "queue" | "steer";
  supportsNativeSteer: boolean;
  isMac?: boolean;
  isMobile?: boolean;
}): {
  placeholder: string;
  sendTitle: string;
  sendAriaLabel: string;
  stopTitle: string;
} {
  const { sendShortcut, busySendMode, supportsNativeSteer, isMac, isMobile = false } = params;
  const mac = isMac ?? isMacOS();
  const mod = mac ? "⌘" : "Ctrl+";
  const steerWord = supportsNativeSteer ? "立即插话" : "打断纠偏";
  const defaultActionLabel = busySendMode === "queue" ? "排队" : steerWord;
  const altActionLabel = busySendMode === "queue" ? steerWord : "排队";

  if (isMobile) {
    return {
      placeholder:
        busySendMode === "queue" ? "运行中 · 输入加入待发队列…" : `运行中 · 输入${steerWord}…`,
      sendTitle: busySendMode === "queue" ? "加入待发队列" : steerWord,
      sendAriaLabel: busySendMode === "queue" ? "加入待发队列" : steerWord,
      stopTitle: "停止生成",
    };
  }

  const defaultKey = sendShortcut === "enter" ? "Enter" : `${mod}Enter`;
  const altKey = sendShortcut === "enter" ? `${mod}Enter` : "Alt+Enter";
  const placeholder = `${defaultKey} ${defaultActionLabel} · ${altKey} ${altActionLabel} · Esc 停止`;
  return {
    placeholder,
    sendTitle: `${defaultActionLabel} (${defaultKey}) · ${altKey} ${altActionLabel} · Esc 停止`,
    sendAriaLabel: busySendMode === "queue" ? "加入待发队列" : steerWord,
    stopTitle: "停止生成 (Esc)",
  };
}

/**
 * Guard window (ms) after `compositionend` during which a trailing `Enter` keydown
 * is treated as an IME candidate-confirmation ghost Enter.
 *
 * Safari and macOS Tauri WKWebView notoriously dispatch `compositionend` BEFORE
 * the confirming `keydown("Enter")`, leaving `event.isComposing === false` on that
 * Enter event. 80ms reliably covers WKWebView dispatch jitter while staying far
 * below deliberate human double-Enter (~180ms+).
 */
export const IME_POST_COMPOSITION_ENTER_GUARD_MS = 80;

export interface ImeKeyEventLike {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export interface ImeCompositionState {
  composing?: boolean;
  lastCompositionEndAt?: number;
  now?: number;
}

/**
 * Returns true if `e` is a trailing Safari/WKWebView ghost `Enter` fired immediately
 * after `compositionend` (when `isComposing` has already flipped to `false`).
 */
export function isPostCompositionEnter(
  e: ImeKeyEventLike,
  lastCompositionEndAt: number | undefined,
  now: number = Date.now(),
  guardMs: number = IME_POST_COMPOSITION_ENTER_GUARD_MS,
): boolean {
  if (e.key !== "Enter") return false;
  if (typeof lastCompositionEndAt !== "number" || lastCompositionEndAt <= 0) return false;
  const elapsed = now - lastCompositionEndAt;
  return elapsed >= 0 && elapsed < guardMs;
}

/**
 * Returns true if a keyboard event belongs to an active CJK IME composition session
 * or a Safari/WKWebView post-`compositionend` ghost `Enter` and MUST NOT trigger
 * form submission or Enter-to-send actions.
 */
export function isImeComposingKeyEvent(
  e: ImeKeyEventLike,
  state?: ImeCompositionState,
  guardMs: number = IME_POST_COMPOSITION_ENTER_GUARD_MS,
): boolean {
  const isComposing = Boolean(e.isComposing ?? e.nativeEvent?.isComposing);
  const keyCode = e.keyCode ?? e.nativeEvent?.keyCode;
  if (isComposing || keyCode === 229 || e.key === "Process") {
    return true;
  }
  if (state?.composing) {
    return true;
  }
  return isPostCompositionEnter(e, state?.lastCompositionEndAt, state?.now, guardMs);
}

/**
 * Returns true if the input is currently composing or just finished composition
 * within `guardMs`. Safe to check inside `<form onSubmit>` handlers without calling
 * `preventDefault()` during active IME candidate selection.
 */
export function isRecentlyComposingState(
  state: ImeCompositionState,
  guardMs: number = IME_POST_COMPOSITION_ENTER_GUARD_MS,
): boolean {
  if (state.composing) return true;
  if (typeof state.lastCompositionEndAt !== "number" || state.lastCompositionEndAt <= 0) {
    return false;
  }
  const now = state.now ?? Date.now();
  const elapsed = now - state.lastCompositionEndAt;
  return elapsed >= 0 && elapsed < guardMs;
}

/**
 * Unified React hook that guards any `<input>` / `<textarea>` against premature
 * CJK IME Enter-to-submit across Chrome, Firefox, Edge, WebView2, and macOS Tauri WKWebView.
 */
export function useImeCompositionGuard(guardMs: number = IME_POST_COMPOSITION_ENTER_GUARD_MS) {
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  const compositionProps = useMemo(
    () => ({
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionEnd: () => {
        composingRef.current = false;
        lastCompositionEndAtRef.current = Date.now();
      },
    }),
    [],
  );

  const isImeEnterOrComposing = useCallback(
    (e: ImeKeyEventLike): boolean =>
      isImeComposingKeyEvent(
        e,
        {
          composing: composingRef.current,
          lastCompositionEndAt: lastCompositionEndAtRef.current,
        },
        guardMs,
      ),
    [guardMs],
  );

  const isRecentlyComposing = useCallback(
    (): boolean =>
      isRecentlyComposingState(
        {
          composing: composingRef.current,
          lastCompositionEndAt: lastCompositionEndAtRef.current,
        },
        guardMs,
      ),
    [guardMs],
  );

  /**
   * For `<input>` elements inside `<form onSubmit>`: prevents browser form submission on
   * post-`compositionend` ghost `Enter` without blocking native IME composition keys.
   */
  const blockPostCompositionFormEnter = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>): boolean => {
      if (
        !e.nativeEvent.isComposing &&
        isPostCompositionEnter(e, lastCompositionEndAtRef.current, Date.now(), guardMs)
      ) {
        e.preventDefault();
        return true;
      }
      return false;
    },
    [guardMs],
  );

  return {
    compositionProps,
    isComposingRef: composingRef,
    isImeEnterOrComposing,
    isRecentlyComposing,
    blockPostCompositionFormEnter,
  };
}
