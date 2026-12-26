import { useCallback, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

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
    isImeEnterOrComposing,
    isRecentlyComposing,
    blockPostCompositionFormEnter,
  };
}
