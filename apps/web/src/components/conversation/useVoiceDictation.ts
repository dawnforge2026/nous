import { useCallback, useEffect, useRef, useState } from "react";

export type VoiceDictationLang = "zh-CN" | "en-US";

export type VoiceDictationError =
  | "permission-denied"
  | "not-supported"
  | "network"
  | "no-speech"
  | "audio-capture"
  | "unknown";

export const VOICE_DICTATION_LANG_STORAGE_KEY = "nous.voice.dictationLang";

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence?: number;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function normalizeVoiceDictationLang(raw: unknown): VoiceDictationLang {
  return raw === "en-US" ? "en-US" : "zh-CN";
}

export function loadVoiceDictationLang(
  storage?: Pick<Storage, "getItem"> | null,
): VoiceDictationLang {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!target) return "zh-CN";
    return normalizeVoiceDictationLang(target.getItem(VOICE_DICTATION_LANG_STORAGE_KEY));
  } catch {
    return "zh-CN";
  }
}

export function saveVoiceDictationLang(
  lang: VoiceDictationLang,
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
    target.setItem(VOICE_DICTATION_LANG_STORAGE_KEY, normalizeVoiceDictationLang(lang));
  } catch {
    // Ignore storage quota or restricted webview storage errors
  }
}

export function resolveSpeechRecognitionCtor(
  win?: Record<string, unknown> | null,
): SpeechRecognitionCtor | null {
  try {
    const target =
      win !== undefined
        ? win
        : typeof window !== "undefined"
          ? (window as unknown as Record<string, unknown>)
          : null;
    if (!target) return null;
    const ctor = target.SpeechRecognition ?? target.webkitSpeechRecognition;
    return typeof ctor === "function" ? (ctor as SpeechRecognitionCtor) : null;
  } catch {
    return null;
  }
}

export function mapSpeechErrorCode(code: string | undefined | null): VoiceDictationError {
  const normalized = typeof code === "string" ? code.trim().toLowerCase() : "";
  switch (normalized) {
    case "not-allowed":
    case "service-not-allowed":
      return "permission-denied";
    case "not-supported":
      return "not-supported";
    case "network":
      return "network";
    case "no-speech":
      return "no-speech";
    case "audio-capture":
      return "audio-capture";
    default:
      return "unknown";
  }
}

export function getVoiceDictationErrorMessage(error: VoiceDictationError): string {
  switch (error) {
    case "permission-denied":
      return "麦克风权限被拒绝，请在浏览器或系统设置中允许麦克风访问";
    case "not-supported":
      return "当前浏览器环境不支持 Web Speech 语音听写（建议使用 Chrome / Edge / Safari）";
    case "network":
      return "语音识别服务网络异常，请检查网络连接后重试";
    case "no-speech":
      return "未检测到清晰语音，请靠近麦克风再试一次";
    case "audio-capture":
      return "未检测到可用麦克风设备";
    default:
      return "语音听写暂时不可用，请重试";
  }
}

/**
 * Inserts recognized final text at the textarea cursor cleanly without auto-submitting.
 * Adds a single ASCII space only when joining two Latin/digit words so CJK text stays natural.
 */
export function insertVoiceTextAtCursor(
  current: string,
  finalText: string,
  selectionStart?: number,
  selectionEnd?: number,
): { value: string; caret: number } {
  const cleanInsert = finalText.trim();
  if (!cleanInsert) {
    const safeCaret =
      typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
        ? Math.max(0, Math.min(current.length, Math.trunc(selectionEnd)))
        : current.length;
    return { value: current, caret: safeCaret };
  }
  const start =
    typeof selectionStart === "number" && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(current.length, Math.trunc(selectionStart)))
      : current.length;
  const end =
    typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
      ? Math.max(start, Math.min(current.length, Math.trunc(selectionEnd)))
      : start;

  const before = current.slice(0, start);
  const after = current.slice(end);
  const needsLeadingSpace =
    before.length > 0 &&
    /[A-Za-z0-9]$/.test(before) &&
    /^[A-Za-z0-9]/.test(cleanInsert);
  const needsTrailingSpace =
    after.length > 0 &&
    /[A-Za-z0-9]$/.test(cleanInsert) &&
    /^[A-Za-z0-9]/.test(after);

  const inserted = `${needsLeadingSpace ? " " : ""}${cleanInsert}${needsTrailingSpace ? " " : ""}`;
  const value = `${before}${inserted}${after}`;
  const caret = before.length + inserted.length;
  return { value, caret };
}

export interface UseVoiceDictationOptions {
  sessionId: string;
  onFinalTranscript: (text: string) => void;
  /** Optional guard returning true when a CJK IME composition is in progress. */
  isImeComposing?: () => boolean;
  /** Optional dependency-injected constructor for deterministic unit tests. */
  speechRecognitionCtor?: SpeechRecognitionCtor | null;
}

export interface VoiceDictationState {
  isSupported: boolean;
  isListening: boolean;
  lang: VoiceDictationLang;
  setLang: (next: VoiceDictationLang) => void;
  toggleLang: () => void;
  interimTranscript: string;
  error: VoiceDictationError | null;
  clearError: () => void;
  start: () => void;
  stop: () => void;
  toggle: () => void;
}

export function useVoiceDictation({
  sessionId,
  onFinalTranscript,
  isImeComposing,
  speechRecognitionCtor,
}: UseVoiceDictationOptions): VoiceDictationState {
  const resolvedCtor =
    speechRecognitionCtor !== undefined
      ? speechRecognitionCtor
      : resolveSpeechRecognitionCtor();
  const isSupported = resolvedCtor !== null;

  const [lang, setLangState] = useState<VoiceDictationLang>(() => loadVoiceDictationLang());
  const [isListening, setIsListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [error, setError] = useState<VoiceDictationError | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const pendingFinalBufferRef = useRef<string[]>([]);
  const onFinalTranscriptRef = useRef(onFinalTranscript);
  onFinalTranscriptRef.current = onFinalTranscript;
  const isImeComposingRef = useRef(isImeComposing);
  isImeComposingRef.current = isImeComposing;
  const langRef = useRef<VoiceDictationLang>(lang);
  langRef.current = lang;
  const isListeningRef = useRef(false);
  isListeningRef.current = isListening;
  const ctorRef = useRef<SpeechRecognitionCtor | null>(resolvedCtor);
  ctorRef.current = resolvedCtor;

  const flushBufferedFinals = useCallback(() => {
    if (pendingFinalBufferRef.current.length === 0) return;
    if (isImeComposingRef.current?.()) return;
    const joined = pendingFinalBufferRef.current.join(" ").trim();
    pendingFinalBufferRef.current = [];
    if (joined) {
      onFinalTranscriptRef.current(joined);
    }
  }, []);

  const abortInstance = useCallback((instance: SpeechRecognitionLike | null) => {
    if (!instance) return;
    instance.onstart = null;
    instance.onend = null;
    instance.onerror = null;
    instance.onresult = null;
    try {
      instance.abort();
    } catch {
      // ignore already-stopped recognition errors
    }
  }, []);

  const stop = useCallback(() => {
    const inst = recognitionRef.current;
    recognitionRef.current = null;
    setIsListening(false);
    setInterimTranscript("");
    if (inst) {
      inst.onstart = null;
      inst.onend = null;
      inst.onerror = null;
      inst.onresult = null;
      try {
        inst.stop();
      } catch {
        try {
          inst.abort();
        } catch {
          // ignore
        }
      }
    }
    flushBufferedFinals();
  }, [flushBufferedFinals]);

  const startWithLang = useCallback(
    (targetLang: VoiceDictationLang) => {
      const Ctor = ctorRef.current;
      if (!Ctor) {
        setIsListening(false);
        setInterimTranscript("");
        setError("not-supported");
        return;
      }

      if (recognitionRef.current) {
        abortInstance(recognitionRef.current);
        recognitionRef.current = null;
      }

      setError(null);
      setInterimTranscript("");

      let instance: SpeechRecognitionLike;
      try {
        instance = new Ctor();
      } catch {
        setError("not-supported");
        setIsListening(false);
        return;
      }

      instance.lang = targetLang;
      instance.continuous = true;
      instance.interimResults = true;

      instance.onstart = () => {
        if (recognitionRef.current !== instance) return;
        setIsListening(true);
        setError(null);
      };

      instance.onresult = (ev: SpeechRecognitionEventLike) => {
        if (recognitionRef.current !== instance) return;
        let interim = "";
        const finals: string[] = [];
        const startIdx = Math.max(0, ev.resultIndex ?? 0);
        for (let i = startIdx; i < ev.results.length; i++) {
          const result = ev.results[i];
          if (!result || result.length === 0) continue;
          const alt = result[0];
          const text = typeof alt?.transcript === "string" ? alt.transcript : "";
          if (!text) continue;
          if (result.isFinal) {
            finals.push(text.trim());
          } else {
            interim += text;
          }
        }
        setInterimTranscript(interim.trim());

        const finalMerged = finals.filter(Boolean).join(" ").trim();
        if (finalMerged) {
          if (isImeComposingRef.current?.()) {
            pendingFinalBufferRef.current.push(finalMerged);
          } else {
            const combined = [...pendingFinalBufferRef.current, finalMerged].join(" ").trim();
            pendingFinalBufferRef.current = [];
            onFinalTranscriptRef.current(combined);
          }
        } else if (!isImeComposingRef.current?.()) {
          flushBufferedFinals();
        }
      };

      instance.onerror = (ev: SpeechRecognitionErrorEventLike) => {
        if (recognitionRef.current !== instance) return;
        const code = typeof ev?.error === "string" ? ev.error.trim().toLowerCase() : "";
        if (code === "aborted") {
          setIsListening(false);
          setInterimTranscript("");
          return;
        }
        setError(mapSpeechErrorCode(code));
        setIsListening(false);
        setInterimTranscript("");
        recognitionRef.current = null;
      };

      instance.onend = () => {
        if (recognitionRef.current !== instance) return;
        recognitionRef.current = null;
        setIsListening(false);
        setInterimTranscript("");
        flushBufferedFinals();
      };

      recognitionRef.current = instance;
      try {
        instance.start();
        setIsListening(true);
      } catch (err) {
        recognitionRef.current = null;
        setIsListening(false);
        const msg = err instanceof Error ? err.name.toLowerCase() : "";
        setError(msg.includes("notallowed") ? "permission-denied" : "unknown");
      }
    },
    [abortInstance, flushBufferedFinals],
  );

  const start = useCallback(() => {
    startWithLang(langRef.current);
  }, [startWithLang]);

  const toggle = useCallback(() => {
    if (isListeningRef.current) {
      stop();
    } else {
      start();
    }
  }, [start, stop]);

  const setLang = useCallback(
    (next: VoiceDictationLang) => {
      const normalized = normalizeVoiceDictationLang(next);
      langRef.current = normalized;
      setLangState(normalized);
      saveVoiceDictationLang(normalized);
      if (isListeningRef.current) {
        startWithLang(normalized);
      }
    },
    [startWithLang],
  );

  const toggleLang = useCallback(() => {
    setLang(langRef.current === "zh-CN" ? "en-US" : "zh-CN");
  }, [setLang]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  // Abort cleanly on session switch
  useEffect(() => {
    if (recognitionRef.current) {
      abortInstance(recognitionRef.current);
      recognitionRef.current = null;
    }
    pendingFinalBufferRef.current = [];
    setIsListening(false);
    setInterimTranscript("");
    setError(null);
  }, [sessionId, abortInstance]);

  // Abort cleanly on unmount
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        abortInstance(recognitionRef.current);
        recognitionRef.current = null;
      }
      pendingFinalBufferRef.current = [];
    };
  }, [abortInstance]);

  return {
    isSupported,
    isListening,
    lang,
    setLang,
    toggleLang,
    interimTranscript,
    error,
    clearError,
    start,
    stop,
    toggle,
  };
}
