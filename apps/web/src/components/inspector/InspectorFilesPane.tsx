import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  FolderOpen,
  Grid2x2,
  Laptop,
  ListTree,
  Loader2,
  Maximize,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  SkipBack,
  SkipForward,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Tooltip } from "../ui/Tooltip.js";
import "../../styles/stage-composer-craft3.css";
import {
  buildFilePreviewMediaUrl,
  fetchFilePreview,
  fetchFilePreviewRawBlob,
  fetchRepoFile,
  fetchRepoTree,
  formatByteSize,
  HubApiError,
  openFileInExternalApp,
  type FilePreviewKind,
  type FilePreviewResponse,
  type NodeSummary,
  type RepoFileEntry,
} from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  buildVscodeRemoteSshUri,
  inferIsLocalNode,
  useNodeSshHostAliases,
} from "../../lib/link-policy.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import {
  isSvgFilePreview,
  sanitizeSvgMarkup,
  type SvgBackdropMode,
} from "../../lib/svg-renderer.js";
import {
  getDesktopRuntimeInfo,
  isTauriDesktop,
  openExternalUrl,
  openLocalFileInApp,
  saveAndOpenRemotePreviewFile,
  type DesktopRuntimeInfo,
} from "../../lib/tauri-bridge.js";
import { getInspectorPaneState, patchInspectorPaneState } from "../../lib/ui-prefs.js";
import {
  formatClickableFileRef,
  MarkdownRenderer,
  parseClickableFileRef,
} from "../MarkdownRenderer.js";
import { dispatchInsertComposerQuote } from "../conversation/useConversationActions.js";
import {
  FILE_PREVIEW_EXTENSION_LANGUAGE_MAP,
  FILE_PREVIEW_LINE_HEIGHT_PX,
  FILE_PREVIEW_MAX_HIGHLIGHT_LINES,
  FILE_PREVIEW_OVERSCAN_LINES,
  FILE_PREVIEW_PLAYBACK_RATES,
  FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS,
  appendDownloadQueryToMediaUrl,
  clampVideoFrameStepTime,
  computeVirtualizedLineWindow,
  findMatchingSourceLines,
  formatFileQuoteReference,
  formatMediaDuration,
  highlightSourceLines,
  parseHighlightedHtmlToLineTokens,
  resolveAudioFormatBadge,
  resolveFileHighlightLanguage,
  resolveNextLineSelection,
  type FilePreviewPlaybackRate,
  type HighlightedSourceToken,
  type VirtualizedLineWindow,
} from "./file-preview-helpers.js";
import {
  getAncestorDirPaths,
  getPathBasename,
  isAbortError,
  normalizeRepoRelPath,
  sortRepoEntries,
} from "./helpers.js";

export {
  FILE_PREVIEW_EXTENSION_LANGUAGE_MAP,
  FILE_PREVIEW_LINE_HEIGHT_PX,
  FILE_PREVIEW_MAX_HIGHLIGHT_LINES,
  FILE_PREVIEW_OVERSCAN_LINES,
  FILE_PREVIEW_PLAYBACK_RATES,
  FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS,
  appendDownloadQueryToMediaUrl,
  clampVideoFrameStepTime,
  computeVirtualizedLineWindow,
  findMatchingSourceLines,
  formatFileQuoteReference,
  formatMediaDuration,
  highlightSourceLines,
  parseHighlightedHtmlToLineTokens,
  resolveAudioFormatBadge,
  resolveFileHighlightLanguage,
  resolveNextLineSelection,
  type FilePreviewPlaybackRate,
  type HighlightedSourceToken,
  type VirtualizedLineWindow,
};

export interface LineHighlightRange {
  startLine: number;
  endLine: number;
}

export interface RecentPreviewFileItem {
  path: string;
  name: string;
  kind?: FilePreviewKind;
  openedAt: number;
}

export type MarkdownViewMode = "rendered" | "source";

export const FILE_PREVIEW_ZOOM_LEVELS = [25, 50, 75, 100, 125, 150, 200, 300] as const;
export const MAX_LOCAL_REMOTE_PREVIEW_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_RECENT_FILES = 16;

/**
 * Normalizes Rust/Node OS platform identifiers (`macos`/`darwin`, `windows`/`win32`, `linux`)
 * into canonical Node platform values for local-vs-remote node detection.
 */
export function normalizeDesktopPlatform(raw?: string | null): "darwin" | "win32" | "linux" | null {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "macos" || lower === "darwin") return "darwin";
  if (lower === "windows" || lower === "win32") return "win32";
  if (lower === "linux") return "linux";
  return null;
}

function normalizeHostnameForMatch(raw?: string | null): string {
  return (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.local\.?$/i, "")
    .replace(/\.$/, "");
}

/**
 * Determines whether `targetNode` represents the same local machine as the running Tauri desktop shell.
 */
export function isLocalDesktopNode(
  desktopInfo: Pick<DesktopRuntimeInfo, "platform" | "hostname"> | null,
  targetNode: Pick<NodeSummary, "id" | "name" | "platform"> | null,
): boolean {
  if (!desktopInfo || !targetNode) return false;
  const localPlatform = normalizeDesktopPlatform(desktopInfo.platform);
  const nodePlatform = normalizeDesktopPlatform(targetNode.platform);
  if (!localPlatform || !nodePlatform || localPlatform !== nodePlatform) {
    return false;
  }
  const localHost = normalizeHostnameForMatch(desktopInfo.hostname);
  if (!localHost) return false;
  return (
    normalizeHostnameForMatch(targetNode.name) === localHost ||
    normalizeHostnameForMatch(targetNode.id) === localHost
  );
}

/**
 * Encodes an `ArrayBuffer` into base64 safely in chunks so large buffers (up to 25 MiB) never
 * overflow JavaScript's call stack.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

/**
 * Normalizes optional 1-indexed `#Lstart-Lend` line numbers into a bounded range.
 */
export function normalizeLineHighlightRange(
  startLine?: number,
  endLine?: number,
  totalLines?: number,
): LineHighlightRange | null {
  if (typeof startLine !== "number" || !Number.isFinite(startLine) || startLine < 1) {
    return null;
  }
  const safeStart = Math.trunc(startLine);
  const rawEnd =
    typeof endLine === "number" && Number.isFinite(endLine) && endLine >= safeStart
      ? Math.trunc(endLine)
      : safeStart;
  if (typeof totalLines === "number" && Number.isFinite(totalLines) && totalLines >= 1) {
    const cappedStart = Math.min(safeStart, Math.trunc(totalLines));
    const cappedEnd = Math.min(Math.max(cappedStart, rawEnd), Math.trunc(totalLines));
    return { startLine: cappedStart, endLine: cappedEnd };
  }
  return { startLine: safeStart, endLine: rawEnd };
}

/**
 * Chooses the default Markdown view mode:
 * - `"source"` when a specific line-range highlight (`#Lstart-Lend`) was requested so the user
 *   immediately sees the highlighted source lines.
 * - `"rendered"` otherwise so Markdown docs open cleanly in rendered preview.
 */
export function resolveInitialMarkdownViewMode(
  kind: FilePreviewKind,
  highlightRange: LineHighlightRange | null,
): MarkdownViewMode {
  if (kind === "markdown" && !highlightRange) {
    return "rendered";
  }
  return "source";
}

/**
 * Prepends or promotes `item` in a bounded recent-opened-files list (case-sensitive dedup by path).
 */
export function upsertRecentPreviewFiles(
  list: readonly RecentPreviewFileItem[],
  item: RecentPreviewFileItem,
  maxItems = MAX_RECENT_FILES,
): RecentPreviewFileItem[] {
  const cleanPath = item.path.trim();
  if (!cleanPath) return [...list];
  const filtered = list.filter((entry) => entry.path !== cleanPath);
  return [item, ...filtered].slice(0, Math.max(1, maxItems));
}

/**
 * Removes a single path from the recent-opened-files list.
 */
export function removeRecentPreviewFile(
  list: readonly RecentPreviewFileItem[],
  targetPath: string,
): RecentPreviewFileItem[] {
  return list.filter((entry) => entry.path !== targetPath);
}

/**
 * Splits an absolute or relative file path into breadcrumb display segments.
 */
export function buildBreadcrumbSegments(rawPath: string): string[] {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized) return [];
  const parts = normalized.split("/").filter(Boolean);
  return parts;
}

export interface FileLocalityDescriptor {
  isLocal: boolean;
  badgeLabel: string;
  nodeName: string;
}

/**
 * Resolves the explicit file locality badge (`本机` vs `远端 · <NodeName>`).
 */
export function resolveFileLocality(args: {
  node: Pick<NodeSummary, "id" | "name"> | null | undefined;
  isLocalNode: boolean;
}): FileLocalityDescriptor {
  const nodeName = args.node?.name?.trim() || args.node?.id?.trim() || "远端节点";
  if (args.isLocalNode) {
    return {
      isLocal: true,
      badgeLabel: "本机",
      nodeName: args.node?.name?.trim() || "本机",
    };
  }
  return {
    isLocal: false,
    badgeLabel: `远端 · ${nodeName}`,
    nodeName,
  };
}

/**
 * Clicked file links always default to a collapsed directory tree (`true`) so the user
 * gets 100% of the inspector width for focused reading.
 */
export function resolveTreeCollapsedForFileLink(hasRequestedFile: boolean): boolean {
  return hasRequestedFile;
}

export interface InspectorFilesPaneProps {
  hubUrl: string;
  theme?: "light" | "dark";
  sessionId?: string | null;
  nodeId: string | null;
  node?: NodeSummary | null;
  /** Optional explicit locality override (auto-inferred from desktopInfo / hubUrl when omitted). */
  isLocalNode?: boolean;
  cwd: string | null;
  maximized: boolean;
  onToggleMaximize?: () => void;
  active: boolean;
  requestedFilePath: string | null;
  onConsumedRequestedFilePath: () => void;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  /** Optional handler invoked when quoting `#Lstart-Lend` into the active composer. */
  onQuoteToChat?: (quoteText: string) => void;
}

function revokeBlobUrl(url: string | null): void {
  if (url && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked object URLs
    }
  }
}

/**
 * Releases an active HTML `<video>` / `<audio>` element cleanly so browsers and WKWebView
 * immediately abort in-flight Range fetches (triggering `http_cancel` over E2EE Relay).
 */
export function releaseMediaElement(el: HTMLMediaElement | null): void {
  if (!el) return;
  try {
    if (!el.paused && typeof el.pause === "function") {
      el.pause();
    }
  } catch {
    // Ignore pause errors in headless/JSDOM environments
  }
  try {
    el.removeAttribute("src");
    if (typeof el.load === "function") {
      el.load();
    }
  } catch {
    // Ignore media reset errors in headless/JSDOM environments
  }
}

/**
 * Returns true when a media `error` event corresponds to an intentional abort or cleared `src`
 * (e.g. switching files, closing preview, or `MEDIA_ERR_ABORTED === 1`) so callers never trigger
 * retry storms or spurious fallback errors.
 */
export function isMediaElementAbortError(el: HTMLMediaElement | null): boolean {
  if (!el) return true;
  if (!el.getAttribute("src")) return true;
  return el.error?.code === 1;
}

function isAbsoluteFilePath(rawPath: string): boolean {
  const t = rawPath.trim();
  return t.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(t) || t.startsWith("\\\\");
}

function inferRelativeToCwd(filePath: string, cwd: string | null): string | null {
  if (!cwd) return null;
  const normFile = filePath.replace(/\\/g, "/");
  const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!isAbsoluteFilePath(normFile)) {
    return normalizeRepoRelPath(normFile) || null;
  }
  if (normFile.startsWith(`${normCwd}/`)) {
    return normalizeRepoRelPath(normFile.slice(normCwd.length + 1)) || null;
  }
  return null;
}

export function InspectorFilesPane({
  hubUrl,
  theme = "light",
  sessionId = null,
  nodeId,
  node = null,
  isLocalNode: isLocalNodeProp,
  cwd,
  maximized,
  onToggleMaximize: _onToggleMaximize,
  active,
  requestedFilePath,
  onConsumedRequestedFilePath,
  onOpenFile,
  onOpenWebPreview,
  onQuoteToChat,
}: InspectorFilesPaneProps) {
  const savedFilesState = getInspectorPaneState(sessionId);
  const [dirEntries, setDirEntries] = useState<Record<string, RepoFileEntry[]>>({});
  const [dirTruncated, setDirTruncated] = useState<Record<string, boolean>>({});
  const [dirLoading, setDirLoading] = useState<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>(
    () => savedFilesState?.filesExpandedDirs ?? {},
  );
  const [activeDirPath, setActiveDirPath] = useState<string>("");
  void activeDirPath;
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(() =>
    requestedFilePath?.trim()
      ? resolveTreeCollapsedForFileLink(true)
      : (savedFilesState?.filesTreeCollapsed ?? false),
  );
  const restoredOpenFileForKeyRef = useRef<string | null>(null);
  const mountedFilesStateRef = useRef(false);
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null);
  const sshAliases = useNodeSshHostAliases();

  useEffect(() => {
    if (typeof isLocalNodeProp === "boolean" || !isTauriDesktop()) return;
    let cancelled = false;
    void getDesktopRuntimeInfo().then((info) => {
      if (!cancelled) setDesktopInfo(info);
    });
    return () => {
      cancelled = true;
    };
  }, [isLocalNodeProp]);

  const effectiveIsLocalNode =
    typeof isLocalNodeProp === "boolean"
      ? isLocalNodeProp
      : inferIsLocalNode(node, { desktopInfo, hubUrl });
  const fileLocality = useMemo(
    () => resolveFileLocality({ node, isLocalNode: effectiveIsLocalNode }),
    [node, effectiveIsLocalNode],
  );
  const configuredSshHost = useMemo(() => {
    const targetNodeId = node?.id ?? nodeId ?? "";
    return targetNodeId ? (sshAliases[targetNodeId] ?? null) : null;
  }, [node?.id, nodeId, sshAliases]);

  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [preview, setPreview] = useState<FilePreviewResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [highlightRange, setHighlightRange] = useState<LineHighlightRange | null>(null);
  const [markdownMode, setMarkdownMode] = useState<MarkdownViewMode>("rendered");

  const [rawBlobUrl, setRawBlobUrl] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [rawError, setRawError] = useState<string | null>(null);
  const [svgSourceText, setSvgSourceText] = useState<string | null>(null);
  const [svgViewMode, setSvgViewMode] = useState<"preview" | "source">("preview");
  const [svgBackdrop, setSvgBackdrop] = useState<SvgBackdropMode>("checkerboard");
  const [imageCheckerboard, setImageCheckerboard] = useState(false);
  const [imageDims, setImageDims] = useState<{ width: number; height: number } | null>(null);
  const [imageZoomPct, setImageZoomPct] = useState<number | "fit">("fit");
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [isPanningImage, setIsPanningImage] = useState(false);
  const imageStageRef = useRef<HTMLDivElement | null>(null);
  const imagePanStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  }>({ active: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 });

  const [videoMeta, setVideoMeta] = useState<{
    width: number;
    height: number;
    duration: number | null;
  } | null>(null);
  const [audioDuration, setAudioDuration] = useState<number | null>(null);
  const [mediaPlaybackRate, setMediaPlaybackRate] = useState<FilePreviewPlaybackRate>(1);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaRefreshing, setMediaRefreshing] = useState(false);
  const [videoLightboxOpen, setVideoLightboxOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoLightboxRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mediaTokenRefreshCountRef = useRef(0);
  const mediaTokenRefreshingRef = useRef(false);

  const [recentFiles, setRecentFiles] = useState<RecentPreviewFileItem[]>([]);
  const [recentPopoverOpen, setRecentPopoverOpen] = useState(false);
  const [quickOpenInput, setQuickOpenInput] = useState("");
  const [copiedPath, setCopiedPath] = useState(false);
  const [openingApp, setOpeningApp] = useState<"vscode" | "default" | null>(null);

  // Virtualized source viewport & Shift+Click range anchor & scoped in-file Cmd+F state
  const [sourceScrollTop, setSourceScrollTop] = useState(0);
  const [sourceViewportHeight, setSourceViewportHeight] = useState(480);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIdx, setFindMatchIdx] = useState(0);
  const findIme = useImeCompositionGuard();

  const paneContainerRef = useRef<HTMLDivElement | null>(null);
  const sourceScrollRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const selectionAnchorLineRef = useRef<number | null>(null);

  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const selectedFilePathRef = useRef(selectedFilePath);
  selectedFilePathRef.current = selectedFilePath;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const fileLoadingRef = useRef(fileLoading);
  fileLoadingRef.current = fileLoading;
  const rawBlobUrlRef = useRef<string | null>(null);
  const highlightedRowRef = useRef<HTMLTableRowElement | null>(null);

  const targetScopeRef = useRef<string>("");
  const fileReqSeqRef = useRef(0);
  const fileAbortRef = useRef<AbortController | null>(null);
  const rawAbortRef = useRef<AbortController | null>(null);
  const treeAbortsRef = useRef<Map<string, AbortController>>(new Map());

  const hasNodeTarget = Boolean(nodeId || sessionId);
  const hasRepoTree = Boolean(nodeId && cwd);
  const targetKey = `${hubUrl}|${nodeId ?? ""}|${sessionId ?? ""}|${cwd ?? ""}`;

  const clearRawBlob = useCallback(() => {
    rawAbortRef.current?.abort();
    rawAbortRef.current = null;
    if (rawBlobUrlRef.current) {
      revokeBlobUrl(rawBlobUrlRef.current);
      rawBlobUrlRef.current = null;
    }
    setRawBlobUrl(null);
    setRawLoading(false);
    setRawError(null);
    setSvgSourceText(null);
    setImageDims(null);
  }, []);

  const resetMediaPreviewState = useCallback(() => {
    setVideoMeta(null);
    setAudioDuration(null);
    setMediaPlaybackRate(1);
    setMediaError(null);
    setMediaRefreshing(false);
    setVideoLightboxOpen(false);
    mediaTokenRefreshCountRef.current = 0;
    mediaTokenRefreshingRef.current = false;
  }, []);

  const abortAllRequests = useCallback(() => {
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    rawAbortRef.current?.abort();
    rawAbortRef.current = null;
    for (const ac of treeAbortsRef.current.values()) {
      ac.abort();
    }
    treeAbortsRef.current.clear();
  }, []);

  const currentFilesSessionId = sessionId ?? null;
  const [hydratedFilesSessionId, setHydratedFilesSessionId] = useState<string | null>(
    currentFilesSessionId,
  );

  // Reset repo tree cache whenever target scope changes (preserve recent files for same node)
  useEffect(() => {
    targetScopeRef.current = targetKey;
    abortAllRequests();
    clearRawBlob();
    resetMediaPreviewState();
    fileReqSeqRef.current += 1;
    const saved = getInspectorPaneState(currentFilesSessionId);
    restoredOpenFileForKeyRef.current = null;
    selectedFilePathRef.current = null;
    setDirEntries({});
    setDirTruncated({});
    setDirLoading({});
    setDirErrors({});
    setExpandedDirs(saved?.filesExpandedDirs ?? {});
    setActiveDirPath("");
    setTreeCollapsed(
      requestedFilePath?.trim()
        ? resolveTreeCollapsedForFileLink(true)
        : (saved?.filesTreeCollapsed ?? false),
    );
    setSelectedFilePath(null);
    setPreview(null);
    setFileLoading(false);
    setFileError(null);
    setHighlightRange(null);
    setHydratedFilesSessionId(currentFilesSessionId);
    return () => {
      abortAllRequests();
      clearRawBlob();
      resetMediaPreviewState();
    };
  }, [targetKey, currentFilesSessionId, abortAllRequests, clearRawBlob, resetMediaPreviewState]);

  const loadDirectory = useCallback(
    async (dirPath: string, opts?: { force?: boolean }) => {
      if (!nodeId || !cwd) return;
      const scopeSnapshot = targetScopeRef.current;
      if (!opts?.force && dirPath in dirEntriesRef.current) return;

      treeAbortsRef.current.get(dirPath)?.abort();
      const ac = new AbortController();
      treeAbortsRef.current.set(dirPath, ac);

      setDirLoading((prev) => ({ ...prev, [dirPath]: true }));
      setDirErrors((prev) => {
        if (!(dirPath in prev)) return prev;
        const next = { ...prev };
        delete next[dirPath];
        return next;
      });

      try {
        const res = await fetchRepoTree(hubUrl, nodeId, cwd, dirPath || undefined, {
          signal: ac.signal,
        });
        if (ac.signal.aborted || targetScopeRef.current !== scopeSnapshot) return;
        const sorted = sortRepoEntries(res.entries ?? []);
        setDirEntries((prev) => ({ ...prev, [dirPath]: sorted }));
        setDirTruncated((prev) => ({ ...prev, [dirPath]: Boolean(res.truncated) }));
      } catch (err) {
        if (isAbortError(err) || ac.signal.aborted || targetScopeRef.current !== scopeSnapshot) {
          return;
        }
        setDirErrors((prev) => ({
          ...prev,
          [dirPath]: err instanceof Error ? err.message : "读取目录失败",
        }));
      } finally {
        if (treeAbortsRef.current.get(dirPath) === ac) {
          treeAbortsRef.current.delete(dirPath);
        }
        if (targetScopeRef.current === scopeSnapshot) {
          setDirLoading((prev) => ({ ...prev, [dirPath]: false }));
        }
      }
    },
    [hubUrl, nodeId, cwd],
  );

  const loadRawBinaryPreview = useCallback(
    async (
      canonicalPath: string,
      kind: FilePreviewKind,
      seq: number,
      scopeSnapshot: string,
      isSvg = false,
    ) => {
      if (!hasNodeTarget) return;
      clearRawBlob();
      const ac = new AbortController();
      rawAbortRef.current = ac;
      setRawLoading(true);
      setRawError(null);
      try {
        const { blob, contentType } = await fetchFilePreviewRawBlob(
          hubUrl,
          { sessionId, nodeId },
          canonicalPath,
          { cwd, signal: ac.signal },
        );
        if (
          ac.signal.aborted ||
          seq !== fileReqSeqRef.current ||
          targetScopeRef.current !== scopeSnapshot
        ) {
          return;
        }
        let typedBlob: Blob;
        if (isSvg) {
          const text = await blob.text();
          if (
            ac.signal.aborted ||
            seq !== fileReqSeqRef.current ||
            targetScopeRef.current !== scopeSnapshot
          ) {
            return;
          }
          setSvgSourceText(text);
          const sanitized = sanitizeSvgMarkup(text);
          if (!sanitized.ok) {
            setRawError(sanitized.error);
            return;
          }
          typedBlob = new Blob([sanitized.svg], { type: "image/svg+xml;charset=utf-8" });
        } else {
          typedBlob =
            kind === "pdf" && !blob.type.includes("pdf")
              ? new Blob([blob], { type: "application/pdf" })
              : blob.type
                ? blob
                : new Blob([blob], { type: contentType });
        }
        const url = URL.createObjectURL(typedBlob);
        rawBlobUrlRef.current = url;
        setRawBlobUrl(url);
      } catch (err) {
        if (
          isAbortError(err) ||
          ac.signal.aborted ||
          seq !== fileReqSeqRef.current ||
          targetScopeRef.current !== scopeSnapshot
        ) {
          return;
        }
        setRawError(err instanceof Error ? err.message : "加载二进制预览失败");
      } finally {
        if (seq === fileReqSeqRef.current && targetScopeRef.current === scopeSnapshot) {
          setRawLoading(false);
        }
      }
    },
    [hubUrl, sessionId, nodeId, cwd, hasNodeTarget, clearRawBlob],
  );

  const openFilePreview = useCallback(
    async (
      rawInput: string,
      opts?: { force?: boolean; expandAncestors?: boolean },
    ) => {
      if (!hasNodeTarget) return;
      const trimmed = rawInput.trim();
      if (!trimmed) return;

      const parsedRef = parseClickableFileRef(trimmed, { allowBareKnownFiles: true });
      const targetPath = parsedRef?.path ?? trimmed;
      const nextHighlight = normalizeLineHighlightRange(parsedRef?.startLine, parsedRef?.endLine);

      const scopeSnapshot = targetScopeRef.current;
      const relInRepo = inferRelativeToCwd(targetPath, cwd);

      if (relInRepo && hasRepoTree) {
        const ancestors = getAncestorDirPaths(relInRepo);
        const parentDir = ancestors[ancestors.length - 1] ?? "";
        setActiveDirPath(parentDir);
        if (opts?.expandAncestors) {
          const toExpand: Record<string, boolean> = {};
          for (const anc of ancestors) {
            if (anc) toExpand[anc] = true;
          }
          if (Object.keys(toExpand).length > 0) {
            setExpandedDirs((prev) => ({ ...prev, ...toExpand }));
          }
          for (const anc of ancestors) {
            if (!(anc in dirEntriesRef.current)) {
              void loadDirectory(anc);
            }
          }
        }
      }

      // If the same file is already loaded and only line highlight changed, update highlight smoothly!
      if (
        !opts?.force &&
        previewRef.current &&
        (selectedFilePathRef.current === targetPath || previewRef.current.path === targetPath) &&
        !fileLoadingRef.current
      ) {
        setHighlightRange(nextHighlight);
        if (previewRef.current.kind === "markdown" && nextHighlight) {
          setMarkdownMode("source");
        }
        return;
      }

      fileAbortRef.current?.abort();
      const ac = new AbortController();
      fileAbortRef.current = ac;
      const seq = ++fileReqSeqRef.current;

      clearRawBlob();
      resetMediaPreviewState();
      setSelectedFilePath(targetPath);
      setHighlightRange(nextHighlight);
      setImageZoomPct("fit");
      setFileLoading(true);
      setFileError(null);
      if (previewRef.current?.path !== targetPath) {
        setPreview(null);
      }

      try {
        let result: FilePreviewResponse;
        try {
          result = await fetchFilePreview(
            hubUrl,
            { sessionId, nodeId },
            targetPath,
            { cwd: isAbsoluteFilePath(targetPath) ? undefined : cwd, signal: ac.signal },
          );
        } catch (err) {
          // Graceful backward compatibility with older Hubs lacking `/files/preview`
          if (
            err instanceof HubApiError &&
            err.status === 404 &&
            nodeId &&
            cwd &&
            relInRepo
          ) {
            const legacy = await fetchRepoFile(hubUrl, nodeId, cwd, relInRepo, {
              signal: ac.signal,
            });
            const extMatch = /\.[^./\\]+$/.exec(legacy.path);
            const ext = extMatch ? extMatch[0].toLowerCase() : "";
            const isMd = ext === ".md" || ext === ".markdown" || ext === ".mdx";
            result = {
              nodeId,
              path: legacy.path,
              name: getPathBasename(legacy.path),
              ext,
              kind: legacy.binary ? "binary" : isMd ? "markdown" : "text",
              mimeType: legacy.binary
                ? "application/octet-stream"
                : isMd
                  ? "text/markdown; charset=utf-8"
                  : "text/plain; charset=utf-8",
              size: legacy.size,
              truncated: legacy.truncated,
              tooLarge: false,
              maxBytes: 256 * 1024,
              content: legacy.binary ? undefined : legacy.content,
            };
          } else {
            throw err;
          }
        }

        if (
          ac.signal.aborted ||
          seq !== fileReqSeqRef.current ||
          targetScopeRef.current !== scopeSnapshot
        ) {
          return;
        }

        setPreview(result);
        setSelectedFilePath(result.path);
        setMarkdownMode(resolveInitialMarkdownViewMode(result.kind, nextHighlight));
        const svgMatch = isSvgFilePreview(result);
        setSvgViewMode(svgMatch && nextHighlight ? "source" : "preview");
        setRecentFiles((prev) =>
          upsertRecentPreviewFiles(prev, {
            path: result.path,
            name: result.name || getPathBasename(result.path),
            kind: result.kind,
            openedAt: Date.now(),
          }),
        );

        if ((result.kind === "image" || result.kind === "pdf") && !result.tooLarge) {
          if (svgMatch && result.content) {
            setSvgSourceText(result.content);
            const sanitized = sanitizeSvgMarkup(result.content);
            if (sanitized.ok) {
              const svgBlob = new Blob([sanitized.svg], { type: "image/svg+xml;charset=utf-8" });
              const url = URL.createObjectURL(svgBlob);
              rawBlobUrlRef.current = url;
              setRawBlobUrl(url);
            } else {
              setRawError(sanitized.error);
            }
          } else {
            void loadRawBinaryPreview(result.path, result.kind, seq, scopeSnapshot, svgMatch);
          }
        }
      } catch (err) {
        if (
          isAbortError(err) ||
          ac.signal.aborted ||
          seq !== fileReqSeqRef.current ||
          targetScopeRef.current !== scopeSnapshot
        ) {
          return;
        }
        setPreview(null);
        setFileError(err instanceof Error ? err.message : "读取文件内容失败");
      } finally {
        if (seq === fileReqSeqRef.current && targetScopeRef.current === scopeSnapshot) {
          setFileLoading(false);
        }
      }
    },
    [
      hasNodeTarget,
      hasRepoTree,
      hubUrl,
      sessionId,
      nodeId,
      cwd,
      loadDirectory,
      clearRawBlob,
      resetMediaPreviewState,
      loadRawBinaryPreview,
    ],
  );

  // Lazy-load repo root directory when Files tab becomes active and a repo cwd is bound
  useEffect(() => {
    if (!active || !hasRepoTree) return;
    if (!("" in dirEntriesRef.current)) {
      void loadDirectory("");
    }
  }, [active, hasRepoTree, loadDirectory]);

  // Consume requested file path (from initialFilePath or Markdown click, preserving #Lstart-Lend)
  // Defaults to collapsed directory tree (`treeCollapsed = true`) for focused full-width reading.
  useEffect(() => {
    if (!active || !requestedFilePath || !hasNodeTarget) return;
    const raw = requestedFilePath.trim();
    onConsumedRequestedFilePath();
    if (!raw) return;
    restoredOpenFileForKeyRef.current = targetKey;
    setTreeCollapsed(resolveTreeCollapsedForFileLink(true));
    void openFilePreview(raw, { expandAncestors: false });
  }, [active, requestedFilePath, hasNodeTarget, targetKey, onConsumedRequestedFilePath, openFilePreview]);

  // Restore last opened file path when re-opening RightInspector via Cmd+. within the same session
  useEffect(() => {
    if (!active || requestedFilePath?.trim() || !hasNodeTarget) return;
    if (hydratedFilesSessionId !== currentFilesSessionId) return;
    if (restoredOpenFileForKeyRef.current === targetKey) return;
    restoredOpenFileForKeyRef.current = targetKey;
    const saved = getInspectorPaneState(currentFilesSessionId);
    if (saved?.openFilePath && !selectedFilePathRef.current) {
      void openFilePreview(saved.openFilePath, { expandAncestors: true });
    }
  }, [active, requestedFilePath, hasNodeTarget, targetKey, currentFilesSessionId, hydratedFilesSessionId, openFilePreview]);

  // Persist open file path & tree prefs for Cmd+. toggle retention within the same session
  useEffect(() => {
    if (!mountedFilesStateRef.current) {
      mountedFilesStateRef.current = true;
      return;
    }
    if (hydratedFilesSessionId !== currentFilesSessionId) return;
    patchInspectorPaneState(currentFilesSessionId, {
      openFilePath: selectedFilePath,
      filesTreeCollapsed: treeCollapsed,
      filesExpandedDirs: expandedDirs,
    });
  }, [currentFilesSessionId, hydratedFilesSessionId, selectedFilePath, treeCollapsed, expandedDirs]);

  const handleCloseCurrentFile = useCallback(() => {
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    fileReqSeqRef.current += 1;
    clearRawBlob();
    resetMediaPreviewState();
    selectedFilePathRef.current = null;
    previewRef.current = null;
    setSelectedFilePath(null);
    setPreview(null);
    setFileLoading(false);
    setFileError(null);
    setHighlightRange(null);
    setFindOpen(false);
    setImageLightboxOpen(false);
    if (hasRepoTree) {
      setTreeCollapsed(false);
    }
    patchInspectorPaneState(currentFilesSessionId, {
      openFilePath: null,
      ...(hasRepoTree ? { filesTreeCollapsed: false } : {}),
    });
  }, [clearRawBlob, resetMediaPreviewState, currentFilesSessionId, hasRepoTree]);

  const isSvgFile = useMemo(
    () => Boolean(preview && isSvgFilePreview(preview)),
    [preview],
  );

  const codeLines = useMemo(() => {
    if (!preview) return [];
    if (isSvgFile && preview.kind === "image") {
      const text = svgSourceText ?? preview.content ?? "";
      if (text.length === 0) return [];
      return text.replace(/\r\n/g, "\n").split("\n");
    }
    if (preview.kind !== "text" && preview.kind !== "markdown") return [];
    const text = preview.content ?? "";
    if (text.length === 0) return [];
    return text.replace(/\r\n/g, "\n").split("\n");
  }, [preview, isSvgFile, svgSourceText]);

  const detectedLanguage = useMemo(() => {
    if (isSvgFile) return "xml";
    return resolveFileHighlightLanguage(preview?.path ?? selectedFilePath ?? "");
  }, [isSvgFile, preview?.path, selectedFilePath]);

  const highlightedLines = useMemo(
    () => highlightSourceLines(codeLines, detectedLanguage),
    [codeLines, detectedLanguage],
  );

  const effectiveHighlight = useMemo(
    () =>
      highlightRange
        ? normalizeLineHighlightRange(
            highlightRange.startLine,
            highlightRange.endLine,
            codeLines.length > 0 ? codeLines.length : undefined,
          )
        : null,
    [highlightRange, codeLines.length],
  );

  const findMatches = useMemo(
    () => (findOpen ? findMatchingSourceLines(codeLines, findQuery) : []),
    [findOpen, codeLines, findQuery],
  );
  const findMatchSet = useMemo(() => new Set(findMatches), [findMatches]);
  const clampedFindIdx =
    findMatches.length > 0 ? Math.max(0, Math.min(findMatchIdx, findMatches.length - 1)) : -1;
  const activeFindLine = clampedFindIdx >= 0 ? (findMatches[clampedFindIdx] ?? null) : null;

  const virtualWindow = useMemo(
    () =>
      computeVirtualizedLineWindow({
        totalLines: codeLines.length,
        scrollTop: sourceScrollTop,
        viewportHeight: sourceViewportHeight,
      }),
    [codeLines.length, sourceScrollTop, sourceViewportHeight],
  );

  // Track source scroll container height for accurate virtualization windowing
  useEffect(() => {
    const el = sourceScrollRef.current;
    if (!el) return;
    if (el.clientHeight > 0) {
      setSourceViewportHeight(el.clientHeight);
    }
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0) {
        setSourceViewportHeight(el.clientHeight);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [active, preview?.path, markdownMode]);

  // Reset scroll position, selection anchor & find match cursor when switching files
  useEffect(() => {
    selectionAnchorLineRef.current = highlightRange?.startLine ?? null;
    setSourceScrollTop(0);
    setFindMatchIdx(0);
    if (sourceScrollRef.current && !highlightRange) {
      sourceScrollRef.current.scrollTop = 0;
    }
  }, [preview?.path]);

  useEffect(() => {
    setFindMatchIdx(0);
  }, [findQuery]);

  const scrollSourceToLine = useCallback(
    (lineNum: number, behavior: ScrollBehavior = "smooth") => {
      if (lineNum < 1) return;
      const container = sourceScrollRef.current;
      if (!container) {
        const rowEl = highlightedRowRef.current;
        if (rowEl && typeof rowEl.scrollIntoView === "function") {
          rowEl.scrollIntoView({ behavior, block: "center" });
        }
        return;
      }
      const vh = container.clientHeight || sourceViewportHeight || 480;
      const targetTop = Math.max(
        0,
        (lineNum - 1) * FILE_PREVIEW_LINE_HEIGHT_PX - Math.round(vh / 3),
      );
      setSourceScrollTop(targetTop);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({ top: targetTop, behavior });
      } else {
        container.scrollTop = targetTop;
      }
    },
    [sourceViewportHeight],
  );

  // Smoothly auto-scroll to highlighted `startLine` when source lines render (works with virtualization!)
  useEffect(() => {
    if (!effectiveHighlight) return;
    if (preview?.kind === "markdown" && markdownMode === "rendered") return;
    scrollSourceToLine(effectiveHighlight.startLine, "smooth");
  }, [effectiveHighlight, preview?.path, preview?.kind, markdownMode, codeLines.length, scrollSourceToLine]);

  // Scroll to active in-file find match
  useEffect(() => {
    if (!findOpen || activeFindLine === null) return;
    scrollSourceToLine(activeFindLine, "smooth");
  }, [findOpen, activeFindLine, scrollSourceToLine]);

  // Scoped in-file Cmd/Ctrl+F when focus lives inside `[data-testid="inspector-files-pane"]`
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") {
        return;
      }
      const paneEl = paneContainerRef.current;
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      if (!paneEl || !activeEl || !paneEl.contains(activeEl)) return;
      if (!preview || (preview.kind !== "text" && preview.kind !== "markdown")) return;
      e.preventDefault();
      e.stopPropagation();
      if (preview.kind === "markdown" && markdownMode === "rendered") {
        setMarkdownMode("source");
      }
      setFindOpen(true);
      window.requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, preview, markdownMode]);

  const handleToggleDir = useCallback(
    (dirPath: string) => {
      setActiveDirPath(dirPath);
      const isExpanded = Boolean(expandedDirsRef.current[dirPath]);
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: !isExpanded }));
      if (!isExpanded && !(dirPath in dirEntriesRef.current)) {
        void loadDirectory(dirPath);
      }
    },
    [loadDirectory],
  );

  const handleRefresh = useCallback(() => {
    if (hasRepoTree) {
      void loadDirectory("", { force: true });
      for (const [dirPath, isOpen] of Object.entries(expandedDirsRef.current)) {
        if (isOpen) {
          void loadDirectory(dirPath, { force: true });
        }
      }
    }
    if (selectedFilePathRef.current) {
      const target = effectiveHighlight
        ? formatClickableFileRef({
            path: selectedFilePathRef.current,
            startLine: effectiveHighlight.startLine,
            endLine: effectiveHighlight.endLine,
          })
        : selectedFilePathRef.current;
      void openFilePreview(target, { force: true });
    }
  }, [hasRepoTree, loadDirectory, openFilePreview, effectiveHighlight]);

  useEffect(() => {
    if ((!imageLightboxOpen && !videoLightboxOpen) || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setImageLightboxOpen(false);
        setVideoLightboxOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [imageLightboxOpen, videoLightboxOpen]);

  const handleImageWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (e.ctrlKey || e.metaKey || imageZoomPct === "fit") {
        if (Math.abs(e.deltaY) < 4) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 1 : -1;
        setImageZoomPct((prev) => {
          const current = prev === "fit" ? 100 : prev;
          const idx = FILE_PREVIEW_ZOOM_LEVELS.findIndex((z) => z >= current);
          const baseIdx = idx === -1 ? FILE_PREVIEW_ZOOM_LEVELS.length - 1 : idx;
          const nextIdx = Math.max(0, Math.min(FILE_PREVIEW_ZOOM_LEVELS.length - 1, baseIdx + delta));
          return FILE_PREVIEW_ZOOM_LEVELS[nextIdx]!;
        });
      }
    },
    [imageZoomPct],
  );

  const handleImagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (imageZoomPct === "fit" || e.button !== 0) return;
      const el = imageStageRef.current;
      if (!el) return;
      imagePanStateRef.current = {
        active: true,
        startX: e.clientX,
        startY: e.clientY,
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
      };
      setIsPanningImage(true);
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    [imageZoomPct],
  );

  const handleImagePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = imagePanStateRef.current;
    if (!pan.active) return;
    const el = imageStageRef.current;
    if (!el) return;
    el.scrollLeft = pan.scrollLeft - (e.clientX - pan.startX);
    el.scrollTop = pan.scrollTop - (e.clientY - pan.startY);
  }, []);

  const handleImagePointerEnd = useCallback(() => {
    if (!imagePanStateRef.current.active) return;
    imagePanStateRef.current.active = false;
    setIsPanningImage(false);
  }, []);

  const displayFullPath = preview?.path ?? selectedFilePath ?? "";

  const mediaRawBaseUrl = useMemo(() => {
    if (!preview || (preview.kind !== "video" && preview.kind !== "audio")) return null;
    return buildFilePreviewMediaUrl(hubUrl, preview.streamUrl ?? preview.rawUrl);
  }, [hubUrl, preview]);

  const videoStreamUrl = useMemo(() => {
    if (!preview || preview.kind !== "video") return null;
    return buildFilePreviewMediaUrl(hubUrl, preview.streamUrl ?? preview.rawUrl, {
      appendVideoPosterFragment: true,
    });
  }, [hubUrl, preview]);

  const audioStreamUrl = useMemo(() => {
    if (!preview || preview.kind !== "audio") return null;
    return mediaRawBaseUrl;
  }, [preview, mediaRawBaseUrl]);

  // Immediately abort in-flight browser Range requests when switching files, closing preview, or unmounting
  useEffect(() => {
    if (!videoStreamUrl) return;
    const el = videoRef.current;
    const capturedUrl = videoStreamUrl;
    return () => {
      if (el && (!el.isConnected || el.getAttribute("src") === capturedUrl)) {
        releaseMediaElement(el);
      }
    };
  }, [videoStreamUrl]);

  useEffect(() => {
    if (!audioStreamUrl) return;
    const el = audioRef.current;
    const capturedUrl = audioStreamUrl;
    return () => {
      if (el && (!el.isConnected || el.getAttribute("src") === capturedUrl)) {
        releaseMediaElement(el);
      }
    };
  }, [audioStreamUrl]);

  useEffect(() => {
    if (!videoLightboxOpen || !videoStreamUrl) return;
    const el = videoLightboxRef.current;
    const capturedUrl = videoStreamUrl;
    return () => {
      if (el && (!el.isConnected || el.getAttribute("src") === capturedUrl)) {
        releaseMediaElement(el);
      }
    };
  }, [videoLightboxOpen, videoStreamUrl]);

  const mediaDownloadUrl = useMemo(() => {
    if (!preview || (preview.kind !== "video" && preview.kind !== "audio")) return null;
    const directBase = buildFilePreviewMediaUrl(hubUrl, preview.streamUrl);
    return directBase ? appendDownloadQueryToMediaUrl(directBase) : null;
  }, [hubUrl, preview]);

  const handleSetMediaPlaybackRate = useCallback((rate: FilePreviewPlaybackRate) => {
    setMediaPlaybackRate(rate);
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
    if (videoLightboxRef.current) {
      videoLightboxRef.current.playbackRate = rate;
    }
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
  }, []);

  const handleVideoFrameStep = useCallback(
    (direction: -1 | 1) => {
      const video = videoRef.current;
      if (!video) return;
      if (!video.paused && typeof video.pause === "function") {
        video.pause();
      }
      const duration =
        Number.isFinite(video.duration) && video.duration >= 0
          ? video.duration
          : (videoMeta?.duration ?? null);
      video.currentTime = clampVideoFrameStepTime(
        video.currentTime,
        direction * FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS,
        duration,
      );
    },
    [videoMeta?.duration],
  );

  const handleMediaElementError = useCallback(async () => {
    const currentPreview = previewRef.current;
    if (!currentPreview || !hasNodeTarget) return;
    if (currentPreview.kind !== "video" && currentPreview.kind !== "audio") return;
    if (mediaTokenRefreshingRef.current) return;

    const fallbackMessage =
      currentPreview.kind === "video"
        ? "当前浏览器无法解码或播放该视频格式（例如 MKV/AVI 等封装），请尝试重试、下载到本地或使用系统默认应用打开。"
        : "当前浏览器无法解码或播放该音频格式，请尝试重试、下载到本地或使用系统默认应用打开。";

    if (mediaTokenRefreshCountRef.current < 1) {
      mediaTokenRefreshCountRef.current = 1;
      mediaTokenRefreshingRef.current = true;
      setMediaRefreshing(true);
      const seq = fileReqSeqRef.current;
      const scopeSnapshot = targetScopeRef.current;
      const targetPath = currentPreview.path;
      const prevUrl = currentPreview.streamUrl ?? currentPreview.rawUrl ?? "";
      try {
        const refreshed = await fetchFilePreview(
          hubUrl,
          { sessionId, nodeId },
          targetPath,
          { cwd: isAbsoluteFilePath(targetPath) ? undefined : cwd },
        );
        if (seq !== fileReqSeqRef.current || targetScopeRef.current !== scopeSnapshot) {
          return;
        }
        const nextUrl = refreshed.streamUrl ?? refreshed.rawUrl ?? "";
        if (!nextUrl) {
          setMediaError(fallbackMessage);
          return;
        }
        setPreview(refreshed);
        setMediaError(null);
        if (nextUrl === prevUrl) {
          const el = currentPreview.kind === "video" ? videoRef.current : audioRef.current;
          if (el && typeof el.load === "function") {
            el.load();
          }
        }
      } catch (err) {
        if (seq !== fileReqSeqRef.current || targetScopeRef.current !== scopeSnapshot) {
          return;
        }
        setMediaError(err instanceof Error ? err.message : fallbackMessage);
      } finally {
        mediaTokenRefreshingRef.current = false;
        if (seq === fileReqSeqRef.current && targetScopeRef.current === scopeSnapshot) {
          setMediaRefreshing(false);
        }
      }
      return;
    }

    setMediaError(fallbackMessage);
  }, [hasNodeTarget, hubUrl, sessionId, nodeId, cwd]);

  const handleQuoteSelectionToChat = useCallback(() => {
    if (!displayFullPath || !effectiveHighlight) return;
    const quote = formatFileQuoteReference(displayFullPath, effectiveHighlight, cwd);
    if (onQuoteToChat) {
      onQuoteToChat(quote);
    } else {
      dispatchInsertComposerQuote(quote, sessionId);
    }
    toast.success(`已引用 ${quote} 到对话输入框`);
  }, [displayFullPath, effectiveHighlight, cwd, onQuoteToChat, sessionId]);

  const handleCopyPath = useCallback(async () => {
    if (!displayFullPath) return;
    const copyText = effectiveHighlight
      ? formatClickableFileRef({
          path: displayFullPath,
          startLine: effectiveHighlight.startLine,
          endLine: effectiveHighlight.endLine,
        })
      : displayFullPath;
    const ok = await copyTextToClipboard(copyText);
    if (ok) {
      setCopiedPath(true);
      toast.success("已复制文件路径");
      window.setTimeout(() => setCopiedPath(false), 1600);
    } else {
      toast.error("复制路径失败");
    }
  }, [displayFullPath, effectiveHighlight]);

  const handleOpenVscodeRemoteSsh = useCallback(async () => {
    if (!displayFullPath) return;
    if (!configuredSshHost) {
      toast.info("请先在「系统设置 → 链接打开与远端预览」中为该节点配置 SSH Host 别名");
      return;
    }
    const line = effectiveHighlight?.startLine;
    const uri = buildVscodeRemoteSshUri(configuredSshHost, displayFullPath, line);
    if (!uri) {
      toast.error("无法构造 VS Code Remote-SSH 链接，请检查 SSH 别名与文件路径");
      return;
    }
    await openExternalUrl(uri);
    toast.success(`正在通过 VS Code Remote-SSH (${configuredSshHost}) 打开文件`);
  }, [displayFullPath, configuredSshHost, effectiveHighlight]);

  const handleDownloadReadOnlyTempCopy = useCallback(async () => {
    if (!displayFullPath || !hasNodeTarget) return;
    if (
      preview &&
      (preview.kind === "video" || preview.kind === "audio") &&
      mediaDownloadUrl &&
      (!isTauriDesktop() || preview.size > MAX_LOCAL_REMOTE_PREVIEW_BYTES)
    ) {
      const filename = preview.name || getPathBasename(displayFullPath);
      if (isTauriDesktop()) {
        await openExternalUrl(mediaDownloadUrl);
        return;
      }
      if (typeof document !== "undefined") {
        const anchor = document.createElement("a");
        anchor.href = mediaDownloadUrl;
        anchor.download = filename;
        anchor.rel = "noopener noreferrer";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        toast.success("已开始下载媒体文件");
        return;
      }
    }
    setOpeningApp("default");
    const line = effectiveHighlight?.startLine;
    try {
      if (preview && preview.size > MAX_LOCAL_REMOTE_PREVIEW_BYTES) {
        toast.error(
          `文件超过 ${formatByteSize(MAX_LOCAL_REMOTE_PREVIEW_BYTES)} 本地临时副本上限，请复制远端路径查看`,
        );
        return;
      }
      const { blob } = await fetchFilePreviewRawBlob(
        hubUrl,
        { sessionId, nodeId },
        displayFullPath,
        { cwd: isAbsoluteFilePath(displayFullPath) ? undefined : cwd },
      );
      if (blob.size > MAX_LOCAL_REMOTE_PREVIEW_BYTES) {
        toast.error(
          `文件超过 ${formatByteSize(MAX_LOCAL_REMOTE_PREVIEW_BYTES)} 本地临时副本上限，请复制远端路径查看`,
        );
        return;
      }
      const filename = preview?.name || getPathBasename(displayFullPath);
      if (isTauriDesktop()) {
        const contentBase64 = arrayBufferToBase64(await blob.arrayBuffer());
        const remoteRes = await saveAndOpenRemotePreviewFile({
          nodeId: nodeId ?? node?.id ?? "remote",
          remotePath: displayFullPath,
          filename,
          contentBase64,
          app: "default",
          ...(line !== undefined ? { line } : {}),
        });
        if (remoteRes.opened) {
          toast.success("已下载临时只读副本并在本机打开（注意：修改不会同步回远端节点）");
          return;
        }
        if (!remoteRes.unsupported) {
          toast.error(remoteRes.message || "打开临时只读副本失败，请尝试复制远端路径");
          return;
        }
      }
      // Browser fallback: trigger explicit local file download
      const dlUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = dlUrl;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        toast.success("已下载临时只读副本（修改不会同步回远端节点）");
      } finally {
        window.setTimeout(() => revokeBlobUrl(dlUrl), 5_000);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "下载临时只读副本失败");
    } finally {
      setOpeningApp(null);
    }
  }, [displayFullPath, hasNodeTarget, hubUrl, sessionId, nodeId, node, cwd, effectiveHighlight, preview, mediaDownloadUrl]);

  const handleDownloadMediaFile = useCallback(async () => {
    if (!displayFullPath) return;
    const filename = preview?.name || getPathBasename(displayFullPath);
    if (mediaDownloadUrl) {
      if (isTauriDesktop()) {
        await openExternalUrl(mediaDownloadUrl);
        return;
      }
      if (typeof document !== "undefined") {
        const anchor = document.createElement("a");
        anchor.href = mediaDownloadUrl;
        anchor.download = filename;
        anchor.rel = "noopener noreferrer";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return;
      }
    }
    await handleDownloadReadOnlyTempCopy();
  }, [displayFullPath, preview?.name, mediaDownloadUrl, handleDownloadReadOnlyTempCopy]);

  const handleOpenExternalApp = useCallback(
    async (app: "vscode" | "default") => {
      if (!displayFullPath || !hasNodeTarget) return;
      setOpeningApp(app);
      const line = effectiveHighlight?.startLine;
      try {
        if (isTauriDesktop()) {
          const desktopInfo = await getDesktopRuntimeInfo();
          const localPlatform = normalizeDesktopPlatform(desktopInfo?.platform);
          const nodePlatform = normalizeDesktopPlatform(node?.platform);
          const platformMatches = !localPlatform || !nodePlatform || localPlatform === nodePlatform;
          const isMatchedLocal = isLocalDesktopNode(desktopInfo, node);

          // 1. If target node matches this local desktop (or same OS + absolute file exists locally),
          //    open the editable original file directly on this machine.
          let fallbackToHub = false;
          if ((isMatchedLocal || platformMatches) && isAbsoluteFilePath(displayFullPath)) {
            const localRes = await openLocalFileInApp({
              path: displayFullPath,
              app,
              ...(line !== undefined ? { line } : {}),
            });
            if (localRes.opened) {
              toast.success(
                app === "vscode" ? "已在本机 VS Code 中打开" : "已通过本机默认应用打开",
              );
              return;
            }
            if (localRes.unsupported) {
              fallbackToHub = true;
            } else if (localRes.reason !== "FILE_NOT_FOUND") {
              toast.error(
                localRes.message ||
                  (app === "vscode"
                    ? "本机打开 VS Code 失败，请检查是否已安装 code CLI"
                    : "本机默认应用打开失败"),
              );
              return;
            }
            // FILE_NOT_FOUND on same-OS node means the file lives on another machine -> download copy below.
          }

          // 2. Remote node (or file not present locally): download bytes via Hub and open local read-only copy.
          if (!fallbackToHub) {
            if (preview && preview.size > MAX_LOCAL_REMOTE_PREVIEW_BYTES) {
              toast.error(
                `文件超过 ${formatByteSize(MAX_LOCAL_REMOTE_PREVIEW_BYTES)} 本地副本打开上限，请复制路径查看`,
              );
              return;
            }
            const { blob } = await fetchFilePreviewRawBlob(
              hubUrl,
              { sessionId, nodeId },
              displayFullPath,
              { cwd: isAbsoluteFilePath(displayFullPath) ? undefined : cwd },
            );
            if (blob.size > MAX_LOCAL_REMOTE_PREVIEW_BYTES) {
              toast.error(
                `文件超过 ${formatByteSize(MAX_LOCAL_REMOTE_PREVIEW_BYTES)} 本地副本打开上限，请复制路径查看`,
              );
              return;
            }
            const contentBase64 = arrayBufferToBase64(await blob.arrayBuffer());
            const remoteRes = await saveAndOpenRemotePreviewFile({
              nodeId: nodeId ?? node?.id ?? "remote",
              remotePath: displayFullPath,
              filename: preview?.name || getPathBasename(displayFullPath),
              contentBase64,
              app,
              ...(line !== undefined ? { line } : {}),
            });
            if (remoteRes.opened) {
              toast.success(
                app === "vscode"
                  ? "已下载远端副本并在本机 VS Code 中打开"
                  : "已下载远端副本并在本机默认应用中打开",
              );
              return;
            }
            if (!remoteRes.unsupported) {
              toast.error(remoteRes.message || "打开远端文件本地副本失败，可尝试复制路径");
              return;
            }
          }
        }

        const res = await openFileInExternalApp(
          hubUrl,
          { sessionId, nodeId },
          {
            path: displayFullPath,
            cwd: isAbsoluteFilePath(displayFullPath) ? undefined : cwd,
            app,
            ...(line !== undefined ? { line } : {}),
          },
        );
        if (res.opened) {
          toast.success(app === "vscode" ? "已在 VS Code 中打开" : "已通过系统默认应用打开");
        } else {
          toast.info(res.message || "远端节点不支持直接唤起桌面应用，请点击「复制路径」在本地打开");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "外部打开失败，可尝试复制路径");
      } finally {
        setOpeningApp(null);
      }
    },
    [displayFullPath, hasNodeTarget, hubUrl, sessionId, nodeId, node, cwd, effectiveHighlight, preview],
  );

  const handleNestedFileClick = useCallback(
    (nestedPath: string) => {
      if (onOpenFile) {
        onOpenFile(nestedPath);
      } else {
        void openFilePreview(nestedPath, { expandAncestors: true });
      }
    },
    [onOpenFile, openFilePreview],
  );

  const stepImageZoom = (delta: number) => {
    const current = imageZoomPct === "fit" ? 100 : imageZoomPct;
    const idx = FILE_PREVIEW_ZOOM_LEVELS.findIndex((z) => z >= current);
    const baseIdx = idx === -1 ? FILE_PREVIEW_ZOOM_LEVELS.length - 1 : idx;
    const nextIdx = Math.max(0, Math.min(FILE_PREVIEW_ZOOM_LEVELS.length - 1, baseIdx + delta));
    setImageZoomPct(FILE_PREVIEW_ZOOM_LEVELS[nextIdx]!);
  };

  if (!hasNodeTarget) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: active ? "flex" : "none",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          textAlign: "center",
          gap: 10,
          color: "var(--text-muted)",
        }}
      >
        <div
          style={{
            width: 40,
            height: 40,
            borderRadius: "var(--radius-md)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "var(--text-secondary)",
          }}
        >
          <FolderOpen size={18} />
        </div>
        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
          未绑定目标节点
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.65, maxWidth: 320 }}>
          请先打开任意会话或项目，即可预览节点允许目录（<code className="mono">allowedRoots</code>）下的 Markdown、代码、图片、视频、音频与 PDF 文件。
        </div>
      </div>
    );
  }

  const repoLabel = cwd ? getPathBasename(cwd) : "";
  const relSelectedInRepo = selectedFilePath ? inferRelativeToCwd(selectedFilePath, cwd) : null;

  const rootEntries = dirEntries[""] ?? [];
  const rootLoading = Boolean(dirLoading[""]);
  const rootError = dirErrors[""] ?? null;

  const renderDirectoryNodes = (dirPath: string, depth: number) => {
    const entries = dirEntries[dirPath] ?? [];
    const loading = Boolean(dirLoading[dirPath]);
    const err = dirErrors[dirPath];
    const truncated = Boolean(dirTruncated[dirPath]);

    if (loading && entries.length === 0) {
      return (
        <div
          style={{
            padding: `4px 10px 4px ${12 + depth * 14}px`,
            fontSize: 11.5,
            color: "var(--text-faint)",
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
          }}
        >
          <Loader2 size={11} className="animate-spin" />
          <span>加载中...</span>
        </div>
      );
    }

    if (err) {
      return (
        <div
          style={{
            padding: `4px 10px 4px ${12 + depth * 14}px`,
            fontSize: 11.5,
            color: "var(--status-danger)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {err}
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => void loadDirectory(dirPath, { force: true })}
          >
            重试
          </button>
        </div>
      );
    }

    if (entries.length === 0) {
      return (
        <div
          style={{
            padding: `4px 10px 4px ${12 + depth * 14}px`,
            fontSize: 11.5,
            color: "var(--text-faint)",
            fontStyle: "italic",
          }}
        >
          （空目录）
        </div>
      );
    }

    return (
      <>
        {entries.map((entry) => {
          const entryPath = entry.path || (dirPath ? `${dirPath}/${entry.name}` : entry.name);
          const isDir = entry.kind === "dir";
          const isExpanded = isDir && Boolean(expandedDirs[entryPath]);
          const isSelected = !isDir && relSelectedInRepo === entryPath;
          const isEntryLoading = isDir && Boolean(dirLoading[entryPath]);

          return (
            <div key={entryPath}>
              <button
                type="button"
                onClick={() => {
                  if (isDir) {
                    handleToggleDir(entryPath);
                  } else {
                    void openFilePreview(entryPath);
                  }
                }}
                title={entryPath}
                style={{
                  width: "100%",
                  border: "none",
                  background: isSelected ? "var(--accent-soft)" : "transparent",
                  color: isSelected ? "var(--accent-primary)" : "var(--text-primary)",
                  fontWeight: isSelected ? 600 : 400,
                  padding: `4px 10px 4px ${8 + depth * 14}px`,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  fontSize: 12,
                  cursor: "pointer",
                  textAlign: "left",
                  borderRadius: 0,
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {isDir ? (
                    isEntryLoading ? (
                      <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    ) : isExpanded ? (
                      <ChevronDown size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    ) : (
                      <ChevronRight size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    )
                  ) : (
                    <span style={{ width: 12, flexShrink: 0 }} />
                  )}
                  {isDir ? (
                    isExpanded ? (
                      <FolderOpen size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    ) : (
                      <Folder size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    )
                  ) : (
                    <FileCode2
                      size={13}
                      style={{
                        flexShrink: 0,
                        color: isSelected ? "var(--accent-primary)" : "var(--text-muted)",
                      }}
                    />
                  )}
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {entry.name}
                  </span>
                </span>
                {!isDir && typeof entry.size === "number" && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: "var(--text-faint)",
                      flexShrink: 0,
                    }}
                  >
                    {formatByteSize(entry.size)}
                  </span>
                )}
              </button>
              {isDir && isExpanded && renderDirectoryNodes(entryPath, depth + 1)}
            </div>
          );
        })}
        {truncated && (
          <div
            style={{
              padding: `4px 10px 6px ${12 + depth * 14}px`,
              fontSize: 11,
              color: "var(--status-warn)",
            }}
          >
            目录项过多，仅展示前 {entries.length} 项
          </div>
        )}
      </>
    );
  };

  const showTreePane = hasRepoTree && (!selectedFilePath || !treeCollapsed);
  const showPreviewPane = !hasRepoTree || maximized || Boolean(selectedFilePath);

  const renderFileKindIcon = (
    kind?: FilePreviewKind,
    size = 13,
    color = "var(--accent-primary)",
  ) => {
    if (kind === "image") {
      return <FileImage size={size} style={{ flexShrink: 0, color }} />;
    }
    if (kind === "video") {
      return <FileVideo size={size} style={{ flexShrink: 0, color }} />;
    }
    if (kind === "audio") {
      return <FileAudio size={size} style={{ flexShrink: 0, color }} />;
    }
    if (kind === "markdown" || kind === "pdf") {
      return <FileText size={size} style={{ flexShrink: 0, color }} />;
    }
    return <FileCode2 size={size} style={{ flexShrink: 0, color }} />;
  };

  const fileIcon = renderFileKindIcon(preview?.kind);

  const renderSourceLinesTable = () => {
    if (codeLines.length === 0) {
      return (
        <div style={{ padding: 20, fontSize: 12, color: "var(--text-faint)", fontStyle: "italic" }}>
          （空文件）
        </div>
      );
    }
    const visibleSlice = codeLines.slice(virtualWindow.startIndex, virtualWindow.endIndex);
    return (
      <table
        className="mono"
        data-testid="file-preview-source-table"
        data-language={detectedLanguage ?? "plain"}
        data-highlighted-syntax={highlightedLines ? "true" : "false"}
        data-total-lines={codeLines.length}
        data-rendered-lines={visibleSlice.length}
        style={{
          width: "100%",
          borderCollapse: "collapse",
          fontSize: 12,
          lineHeight: `${FILE_PREVIEW_LINE_HEIGHT_PX}px`,
          tabSize: 2,
        }}
      >
        <tbody>
          {virtualWindow.topSpacerHeight > 0 && (
            <tr aria-hidden="true" data-virtual-spacer="top">
              <td colSpan={2} style={{ height: virtualWindow.topSpacerHeight, padding: 0, border: "none" }} />
            </tr>
          )}
          {visibleSlice.map((line, relIdx) => {
            const idx = virtualWindow.startIndex + relIdx;
            const lineNum = idx + 1;
            const isHighlighted = Boolean(
              effectiveHighlight &&
                lineNum >= effectiveHighlight.startLine &&
                lineNum <= effectiveHighlight.endLine,
            );
            const isStartRow = Boolean(effectiveHighlight && lineNum === effectiveHighlight.startLine);
            const isFindMatch = findMatchSet.has(lineNum);
            const isActiveFind = activeFindLine === lineNum;
            const lineTokens = highlightedLines?.[idx];

            return (
              <tr
                key={idx}
                ref={isStartRow ? highlightedRowRef : undefined}
                data-line={lineNum}
                data-highlighted={isHighlighted ? "true" : "false"}
                data-find-match={isFindMatch ? "true" : undefined}
                data-find-active={isActiveFind ? "true" : undefined}
                style={{
                  height: FILE_PREVIEW_LINE_HEIGHT_PX,
                  background: isActiveFind
                    ? "color-mix(in srgb, var(--status-warn) 26%, transparent)"
                    : isHighlighted
                      ? "color-mix(in srgb, var(--accent-primary) 14%, transparent)"
                      : isFindMatch
                        ? "color-mix(in srgb, var(--status-warn) 12%, transparent)"
                        : undefined,
                }}
              >
                <td
                  onClick={(e) => {
                    const next = resolveNextLineSelection(
                      effectiveHighlight,
                      selectionAnchorLineRef.current,
                      lineNum,
                      e.shiftKey,
                    );
                    selectionAnchorLineRef.current = next.nextAnchor;
                    setHighlightRange(next.range);
                  }}
                  title={`点击高亮第 ${lineNum} 行（Shift+点击选择行范围）`}
                  style={{
                    width: 1,
                    minWidth: 44,
                    height: FILE_PREVIEW_LINE_HEIGHT_PX,
                    padding: "0 10px 0 8px",
                    textAlign: "right",
                    verticalAlign: "top",
                    color: isHighlighted ? "var(--accent-primary)" : "var(--text-faint)",
                    fontWeight: isHighlighted ? 700 : 400,
                    borderRight: "1px solid var(--border-hairline)",
                    borderLeft: isHighlighted
                      ? "3px solid var(--accent-primary)"
                      : "3px solid transparent",
                    background: isHighlighted
                      ? "color-mix(in srgb, var(--accent-primary) 18%, var(--bg-subtle))"
                      : "var(--bg-subtle)",
                    userSelect: "none",
                    WebkitUserSelect: "none",
                    fontSize: 11,
                    cursor: "pointer",
                  }}
                >
                  {lineNum}
                </td>
                <td
                  style={{
                    height: FILE_PREVIEW_LINE_HEIGHT_PX,
                    padding: "0 12px",
                    whiteSpace: "pre",
                    color: "var(--text-primary)",
                    verticalAlign: "top",
                  }}
                >
                  {lineTokens !== undefined ? (
                    <code
                      className="hljs"
                      style={{ background: "transparent", padding: 0, font: "inherit" }}
                    >
                      {lineTokens.length > 0
                        ? lineTokens.map((tok, tokIdx) =>
                            tok.className ? (
                              <span key={tokIdx} className={tok.className}>
                                {tok.text}
                              </span>
                            ) : (
                              tok.text
                            ),
                          )
                        : " "}
                    </code>
                  ) : (
                    line || " "
                  )}
                </td>
              </tr>
            );
          })}
          {virtualWindow.bottomSpacerHeight > 0 && (
            <tr aria-hidden="true" data-virtual-spacer="bottom">
              <td colSpan={2} style={{ height: virtualWindow.bottomSpacerHeight, padding: 0, border: "none" }} />
            </tr>
          )}
        </tbody>
      </table>
    );
  };

  const activeImageCheckerboard = isSvgFile
    ? svgBackdrop === "checkerboard"
    : imageCheckerboard;

  const toggleImageCheckerboard = () => {
    if (isSvgFile) {
      setSvgBackdrop((cur) => (cur === "checkerboard" ? (theme === "dark" ? "dark" : "light") : "checkerboard"));
    } else {
      setImageCheckerboard((v) => !v);
    }
  };

  const renderOpenInMenu = (triggerTestId: string, compactIconOnly = true) => (
    <DropdownMenu.Root>
      <Tooltip content="在外部应用中打开">
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            data-testid={triggerTestId}
            className="ui-btn ui-btn-ghost ui-btn-xs"
            disabled={openingApp !== null}
            aria-label="打开方式"
            style={{
              height: 24,
              padding: compactIconOnly ? "0 5px" : "0 7px",
              gap: 3,
              flexShrink: 0,
            }}
          >
            {openingApp !== null ? (
              <Loader2 size={11.5} className="animate-spin" />
            ) : (
              <ExternalLink size={11.5} />
            )}
            {!compactIconOnly && <span>打开方式</span>}
            <ChevronDown size={10} />
          </button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          data-testid={fileLocality.isLocal ? "file-local-open-menu" : "file-remote-open-menu"}
          className="radix-menu"
          style={{
            zIndex: 1250,
            minWidth: fileLocality.isLocal ? 200 : 264,
            padding: 4,
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          {fileLocality.isLocal ? (
            <>
              <DropdownMenu.Item
                data-testid="file-open-local-vscode-btn"
                onSelect={() => void handleOpenExternalApp("vscode")}
                className="radix-menu-item"
                style={{
                  padding: "6px 8px",
                  borderRadius: "var(--radius-sm)",
                  cursor: "pointer",
                  outline: "none",
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  fontSize: 12,
                }}
              >
                <Code2 size={12} color="var(--accent-primary)" />
                <span>在 VS Code 中打开</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                data-testid="file-open-local-default-btn"
                onSelect={() => void handleOpenExternalApp("default")}
                className="radix-menu-item"
                style={{
                  padding: "6px 8px",
                  borderRadius: "var(--radius-sm)",
                  cursor: "pointer",
                  outline: "none",
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  fontSize: 12,
                }}
              >
                <ExternalLink size={12} />
                <span>使用系统默认应用打开</span>
              </DropdownMenu.Item>
            </>
          ) : (
            <>
              <DropdownMenu.Item
                data-testid="file-open-vscode-remote-ssh"
                onSelect={() => void handleOpenVscodeRemoteSsh()}
                className="radix-menu-item"
                style={{
                  padding: "7px 9px",
                  borderRadius: "var(--radius-sm)",
                  cursor: "pointer",
                  outline: "none",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                  <Code2 size={12} color="var(--accent-primary)" />
                  <span>在 VS Code Remote-SSH 中打开</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)", paddingLeft: 18 }}>
                  {configuredSshHost
                    ? `直连远端主机 ${configuredSshHost} 编辑原文件`
                    : "需先在设置中为该节点配置 SSH Host 别名"}
                </span>
              </DropdownMenu.Item>
              <DropdownMenu.Separator
                style={{
                  height: 1,
                  background: "var(--border-hairline)",
                  margin: "2px 4px",
                }}
              />
              <DropdownMenu.Item
                data-testid="file-download-readonly-temp-copy"
                onSelect={() => void handleDownloadReadOnlyTempCopy()}
                className="radix-menu-item"
                style={{
                  padding: "7px 9px",
                  borderRadius: "var(--radius-sm)",
                  cursor: "pointer",
                  outline: "none",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                  <Download size={12} />
                  <span>下载临时只读副本到本地打开</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--status-warn)", paddingLeft: 18 }}>
                  仅本地只读快照，修改不会同步回远端节点
                </span>
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );

  const activeFileDisplayName = selectedFilePath
    ? (preview?.name ?? getPathBasename(displayFullPath))
    : (repoLabel || "文件预览");
  const isImagePreviewActive = Boolean(
    selectedFilePath && preview?.kind === "image" && (!isSvgFile || svgViewMode === "preview"),
  );
  const isMediaPreviewActive = Boolean(
    selectedFilePath &&
      preview &&
      !preview.tooLarge &&
      !mediaError &&
      ((preview.kind === "video" && Boolean(videoStreamUrl)) ||
        (preview.kind === "audio" && Boolean(audioStreamUrl))),
  );
  const isTextOrMdPreviewActive = Boolean(
    selectedFilePath && preview && (preview.kind === "text" || preview.kind === "markdown"),
  );

  const renderMediaErrorFallback = (mediaKind: "video" | "audio") => (
    <div
      data-testid="file-preview-media-error"
      style={{
        flex: 1,
        padding: 28,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        textAlign: "center",
        gap: 10,
        color: "var(--text-muted)",
        background: "var(--bg-subtle)",
      }}
    >
      <div
        style={{
          width: 44,
          height: 44,
          borderRadius: "var(--radius-md)",
          background: "var(--status-warn-bg)",
          color: "var(--status-warn)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {mediaKind === "video" ? <FileVideo size={20} /> : <FileAudio size={20} />}
      </div>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
        {mediaKind === "video" ? "视频无法在当前浏览器内直接播放" : "音频无法在当前浏览器内直接播放"}
      </div>
      <div style={{ fontSize: 12, lineHeight: 1.6, maxWidth: 380 }}>
        {mediaError ??
          "可能是媒体令牌已失效或浏览器不支持该封装/编码格式，可尝试重试、下载到本地或使用系统默认应用打开。"}
      </div>
      {preview && (
        <div className="mono" style={{ fontSize: 11.5 }}>
          {preview.name} · {formatByteSize(preview.size)}
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 4 }}>
        <button
          type="button"
          data-testid="file-preview-media-retry-btn"
          className="ui-btn ui-btn-xs"
          onClick={() => {
            if (displayFullPath) {
              void openFilePreview(displayFullPath, { force: true });
            }
          }}
        >
          <RotateCcw size={12} />
          <span>重试</span>
        </button>
        <button
          type="button"
          data-testid="file-preview-media-error-download-btn"
          className="ui-btn ui-btn-xs"
          onClick={() => void handleDownloadMediaFile()}
        >
          <Download size={12} />
          <span>下载</span>
        </button>
        <button
          type="button"
          data-testid="file-preview-media-error-open-btn"
          className="ui-btn ui-btn-xs"
          onClick={() => void handleOpenExternalApp("default")}
        >
          <ExternalLink size={12} />
          <span>系统默认应用打开</span>
        </button>
      </div>
    </div>
  );

  return (
    <div
      ref={paneContainerRef}
      tabIndex={-1}
      data-testid="inspector-files-pane"
      style={{
        flex: 1,
        minHeight: 0,
        display: active ? "flex" : "none",
        flexDirection: "column",
        outline: "none",
        position: "relative",
      }}
    >
      {/* Single 40px Sleek Header Row (Craft 3.0 — zero multi-row chrome bloat) */}
      <div
        data-testid="file-preview-header"
        style={{
          height: "var(--inspector-subbar-height, 40px)",
          minHeight: "var(--inspector-subbar-height, 40px)",
          padding: "0 var(--inspector-bar-pad-x, 10px)",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "nowrap",
          overflow: "hidden",
          flexShrink: 0,
        }}
      >
        {/* Left: compact file icon + cleanly truncated filename + inline metadata badges */}
        <div
          data-testid="file-preview-header-meta"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            minWidth: 0,
            flex: "1 1 auto",
            overflow: "hidden",
            whiteSpace: "nowrap",
          }}
        >
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            {selectedFilePath ? fileIcon : <FolderOpen size={13} style={{ color: "var(--accent-primary)" }} />}
          </span>
          <Tooltip
            content={
              selectedFilePath
                ? `${displayFullPath}（点击复制路径）`
                : "点击打开路径或查看最近文件"
            }
          >
            <button
              type="button"
              data-testid="file-preview-title-btn"
              className="mono"
              onClick={() => {
                if (selectedFilePath) {
                  void handleCopyPath();
                } else {
                  setRecentPopoverOpen(true);
                }
              }}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                cursor: "pointer",
                fontSize: 12,
                fontWeight: 600,
                color: "var(--text-primary)",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                textAlign: "left",
              }}
            >
              {activeFileDisplayName}
            </button>
          </Tooltip>

          {selectedFilePath && (
            <span
              data-testid="file-locality-badge"
              data-locality={fileLocality.isLocal ? "local" : "remote"}
              className={`ui-badge ${fileLocality.isLocal ? "ui-badge-ok" : "ui-badge-accent"}`}
              style={{
                fontSize: 10,
                padding: "1px 5px",
                flexShrink: 0,
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
              }}
              title={
                fileLocality.isLocal
                  ? "本机文件"
                  : `远端节点文件 (${fileLocality.nodeName})`
              }
            >
              {fileLocality.isLocal ? <Laptop size={9.5} /> : <Server size={9.5} />}
              <span>{fileLocality.isLocal ? "本机" : fileLocality.nodeName}</span>
            </span>
          )}

          {selectedFilePath && preview && (
            <span
              className="ui-badge mono"
              style={{ fontSize: 10, padding: "1px 5px", flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {formatByteSize(preview.size)}
            </span>
          )}

          {selectedFilePath && preview?.kind === "image" && imageDims && (
            <span
              className="ui-badge mono"
              style={{ fontSize: 10, padding: "1px 5px", flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {imageDims.width}×{imageDims.height}
            </span>
          )}

          {selectedFilePath && (preview?.kind === "text" || preview?.kind === "markdown") && (
            <span
              data-testid="file-preview-line-count-badge"
              className="ui-badge mono"
              style={{ fontSize: 10, padding: "1px 5px", flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {codeLines.length} 行
            </span>
          )}

          {selectedFilePath && effectiveHighlight && (
            <span
              className="ui-badge ui-badge-accent mono"
              style={{ fontSize: 10, padding: "1px 5px", flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {effectiveHighlight.startLine === effectiveHighlight.endLine
                ? `L${effectiveHighlight.startLine}`
                : `L${effectiveHighlight.startLine}-L${effectiveHighlight.endLine}`}
            </span>
          )}
        </div>

        {/* Right: compact tree icon + Recent & Quick-Open Popover + mode toggle + compact actions + refresh */}
        <div
          data-testid="file-preview-header-actions"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 3,
            flexShrink: 0,
            flexWrap: "nowrap",
            maxWidth: "100%",
          }}
        >
          {hasRepoTree && (
            <Tooltip content={treeCollapsed ? "展开目录树" : "折叠目录树"}>
              <button
                type="button"
                data-testid="files-toggle-tree-btn"
                className={`ui-btn ui-btn-xs ${!treeCollapsed ? "ui-btn-selected" : "ui-btn-ghost"}`}
                aria-label="切换目录树"
                style={{ width: 24, padding: 0 }}
                onClick={() => {
                  setTreeCollapsed((prev) => {
                    const nextCollapsed = !prev;
                    if (!nextCollapsed && relSelectedInRepo) {
                      const ancestors = getAncestorDirPaths(relSelectedInRepo);
                      const toExpand: Record<string, boolean> = {};
                      for (const anc of ancestors) {
                        if (anc) toExpand[anc] = true;
                        if (!(anc in dirEntriesRef.current)) {
                          void loadDirectory(anc);
                        }
                      }
                      if (Object.keys(toExpand).length > 0) {
                        setExpandedDirs((curr) => ({ ...curr, ...toExpand }));
                      }
                    }
                    return nextCollapsed;
                  });
                }}
              >
                <ListTree size={12.5} />
              </button>
            </Tooltip>
          )}

          {/* Recent Files + Quick Path Open Popover */}
          <Popover.Root open={recentPopoverOpen} onOpenChange={setRecentPopoverOpen}>
            <Tooltip content="最近文件与快速打开路径">
              <Popover.Trigger asChild>
                <button
                  type="button"
                  data-testid="files-recent-popover-trigger"
                  className={`ui-btn ui-btn-xs ${recentPopoverOpen ? "ui-btn-selected" : "ui-btn-ghost"}`}
                  style={{ height: 24, padding: "0 6px", gap: 3, flexShrink: 0 }}
                >
                  <Clock size={11.5} />
                  <span>最近{recentFiles.length > 0 ? ` (${recentFiles.length})` : ""}</span>
                  <ChevronDown size={10} />
                </button>
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Content
                align="end"
                sideOffset={6}
                data-testid="files-recent-popover"
                className="radix-menu"
                style={{
                  zIndex: 90,
                  width: 320,
                  maxWidth: "calc(100vw - 24px)",
                  padding: 8,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (quickOpenInput.trim()) {
                      setTreeCollapsed(true);
                      void openFilePreview(quickOpenInput.trim());
                      setRecentPopoverOpen(false);
                    }
                  }}
                  style={{ display: "flex", alignItems: "center", gap: 5 }}
                >
                  <input
                    type="text"
                    data-testid="files-quick-open-input"
                    className="ui-input mono"
                    value={quickOpenInput}
                    onChange={(e) => setQuickOpenInput(e.target.value)}
                    placeholder="输入路径或 file:// 链接（支持 #L12-L34）"
                    aria-label="打开文件路径"
                    style={{ flex: 1, minWidth: 0, height: 26, padding: "0 8px", fontSize: 11.5 }}
                  />
                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    disabled={!quickOpenInput.trim()}
                    style={{ height: 26, flexShrink: 0 }}
                  >
                    打开
                  </button>
                </form>

                <div
                  style={{
                    borderTop: "1px solid var(--border-hairline)",
                    paddingTop: 6,
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      padding: "0 4px 2px",
                    }}
                  >
                    <span style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>
                      最近打开 ({recentFiles.length})
                    </span>
                    {recentFiles.length > 0 && (
                      <button
                        type="button"
                        data-testid="recent-preview-files-clear-btn"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ height: 20, padding: "0 5px", fontSize: 10.5, color: "var(--text-muted)" }}
                        onClick={() => setRecentFiles([])}
                      >
                        清空最近记录
                      </button>
                    )}
                  </div>
                  {recentFiles.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: "var(--text-faint)", padding: "8px 4px", textAlign: "center" }}>
                      暂无最近预览记录
                    </div>
                  ) : (
                    <div
                      data-testid="recent-preview-files"
                      style={{
                        maxHeight: 220,
                        overflowY: "auto",
                        display: "flex",
                        flexDirection: "column",
                        gap: 2,
                      }}
                    >
                      {recentFiles.map((item) => {
                        const isCur = item.path === displayFullPath;
                        const parentDir = item.path.includes("/")
                          ? item.path.slice(0, item.path.lastIndexOf("/"))
                          : "";
                        return (
                          <div key={item.path} className="nous-recent-file-row">
                            <button
                              type="button"
                              data-testid="recent-preview-file-chip"
                              data-active={isCur ? "true" : "false"}
                              className={`ui-btn ui-btn-xs ${isCur ? "ui-btn-selected" : "ui-btn-ghost"}`}
                              title={item.path}
                              onClick={() => {
                                setTreeCollapsed(true);
                                void openFilePreview(item.path);
                                setRecentPopoverOpen(false);
                              }}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                height: "auto",
                                minHeight: 30,
                                padding: "5px 8px",
                                display: "block",
                                textAlign: "left",
                                overflow: "hidden",
                              }}
                            >
                              <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                {renderFileKindIcon(item.kind, 11.5, isCur ? "var(--accent-primary)" : "var(--text-muted)")}
                                <span
                                  className="mono"
                                  style={{ display: "block", minWidth: 0, flex: 1, fontSize: 11.5, fontWeight: isCur ? 600 : 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {item.name}
                                </span>
                              </span>
                              {parentDir && (
                                <span
                                  className="mono"
                                  style={{
                                    display: "block",
                                    fontSize: 10,
                                    color: "var(--text-muted)",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                    marginTop: 1,
                                  }}
                                >
                                  {parentDir}
                                </span>
                              )}
                            </button>
                            <button
                              type="button"
                              data-testid="recent-preview-file-remove-btn"
                              className="nous-recent-file-remove"
                              aria-label={`移除最近文件 ${item.name}`}
                              title="从最近记录中移除"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRecentFiles((prev) => removeRecentPreviewFile(prev, item.path));
                              }}
                            >
                              <X size={11} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>

          {/* Markdown Rendered / Source Toggle */}
          {selectedFilePath && preview?.kind === "markdown" && (
            <div
              role="group"
              aria-label="Markdown 预览模式"
              data-testid="markdown-view-toggle"
              style={{
                display: "inline-flex",
                alignItems: "center",
                flexShrink: 0,
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-sm)",
                padding: 1,
                background: "var(--bg-subtle)",
              }}
            >
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${markdownMode === "rendered" ? "ui-btn-selected" : "ui-btn-ghost"}`}
                style={{ height: 20, padding: "0 6px", border: "none" }}
                onClick={() => setMarkdownMode("rendered")}
              >
                <Eye size={11} />
                <span>渲染</span>
              </button>
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${markdownMode === "source" ? "ui-btn-selected" : "ui-btn-ghost"}`}
                style={{ height: 20, padding: "0 6px", border: "none" }}
                onClick={() => setMarkdownMode("source")}
              >
                <Code2 size={11} />
                <span>源码</span>
              </button>
            </div>
          )}

          {/* SVG Preview / Source Toggle */}
          {selectedFilePath && preview?.kind === "image" && isSvgFile && (
            <div
              role="group"
              aria-label="SVG 预览模式"
              data-testid="file-svg-view-toggle"
              style={{
                display: "inline-flex",
                alignItems: "center",
                flexShrink: 0,
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-sm)",
                padding: 1,
                background: "var(--bg-subtle)",
              }}
            >
              <button
                type="button"
                data-testid="file-svg-tab-preview"
                className={`ui-btn ui-btn-xs ${svgViewMode === "preview" ? "ui-btn-selected" : "ui-btn-ghost"}`}
                style={{ height: 20, padding: "0 6px", border: "none" }}
                onClick={() => setSvgViewMode("preview")}
              >
                <Eye size={11} />
                <span>预览</span>
              </button>
              <button
                type="button"
                data-testid="file-svg-tab-source"
                className={`ui-btn ui-btn-xs ${svgViewMode === "source" ? "ui-btn-selected" : "ui-btn-ghost"}`}
                style={{ height: 20, padding: "0 6px", border: "none" }}
                onClick={() => setSvgViewMode("source")}
              >
                <Code2 size={11} />
                <span>源码</span>
              </button>
            </div>
          )}

          {/* Code / Markdown compact icon actions (Image controls live in the floating bottom pill!) */}
          {isTextOrMdPreviewActive && (
            <Tooltip content="在当前文件中查找" shortcut="⌘F">
              <button
                type="button"
                data-testid="file-preview-find-btn"
                className={`ui-btn ui-btn-xs ${findOpen ? "ui-btn-selected" : "ui-btn-ghost"}`}
                aria-label="文件内查找"
                style={{ width: 24, padding: 0 }}
                onClick={() => {
                  setFindOpen((v) => !v);
                  window.setTimeout(() => findInputRef.current?.focus(), 20);
                }}
              >
                <Search size={12} />
              </button>
            </Tooltip>
          )}

          {selectedFilePath && !isImagePreviewActive && !isMediaPreviewActive && (
            <>
              <Tooltip content={copiedPath ? "已复制路径" : fileLocality.isLocal ? "复制完整路径" : "复制远端路径"}>
                <button
                  type="button"
                  data-testid={fileLocality.isLocal ? "file-copy-path-btn" : "file-copy-remote-path-btn"}
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  aria-label="复制文件路径"
                  style={{ width: 24, padding: 0 }}
                  onClick={() => void handleCopyPath()}
                >
                  {copiedPath ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
                </button>
              </Tooltip>
              {renderOpenInMenu(
                fileLocality.isLocal ? "file-local-open-menu-trigger" : "file-remote-open-menu-trigger",
                true,
              )}
            </>
          )}

          <Tooltip content="刷新">
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={handleRefresh}
              aria-label="刷新文件"
              style={{ width: 24, padding: 0 }}
            >
              <RefreshCw size={12} className={rootLoading || fileLoading ? "nous-spin" : ""} />
            </button>
          </Tooltip>

          {selectedFilePath && (
            <Tooltip content="关闭当前文件">
              <button
                type="button"
                data-testid="inspector-file-close-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={handleCloseCurrentFile}
                aria-label="关闭当前文件"
                style={{ width: 24, padding: 0 }}
              >
                <X size={12.5} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Main Split: Repo Tree (when bound) + Universal Previewer */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: maximized ? "row" : "column",
          overflow: "hidden",
        }}
      >
        {/* Directory Tree Pane (only when bound to a repo/worktree) */}
        {showTreePane && (
          <div
            style={{
              ...(maximized
                ? {
                    width: 264,
                    minWidth: 200,
                    maxWidth: "38%",
                    borderRight: "1px solid var(--border-hairline)",
                    height: "100%",
                  }
                : selectedFilePath
                  ? {
                      height: "30%",
                      minHeight: 112,
                      maxHeight: 220,
                      borderBottom: "1px solid var(--border-hairline)",
                      flexShrink: 0,
                    }
                  : {
                      flex: 1,
                      minHeight: 0,
                    }),
              overflowY: "auto",
              background: "var(--bg-surface)",
              padding: "4px 0",
            }}
          >
            {rootLoading && rootEntries.length === 0 ? (
              <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="nous-skeleton" style={{ height: 18, width: "62%" }} />
                <div className="nous-skeleton" style={{ height: 18, width: "78%" }} />
                <div className="nous-skeleton" style={{ height: 18, width: "54%" }} />
                <div className="nous-skeleton" style={{ height: 18, width: "70%" }} />
              </div>
            ) : rootError && rootEntries.length === 0 ? (
              <div
                style={{
                  margin: 12,
                  padding: 10,
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <span>{rootError}</span>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => void loadDirectory("", { force: true })}
                >
                  重新加载
                </button>
              </div>
            ) : (
              renderDirectoryNodes("", 0)
            )}
          </div>
        )}

        {/* Universal File Preview Pane */}
        {showPreviewPane && (
          <div
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              background: "var(--bg-surface)",
              position: "relative",
            }}
          >
            {!selectedFilePath ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                  color: "var(--text-muted)",
                  fontSize: 12.5,
                  padding: 24,
                  textAlign: "center",
                }}
              >
                <FileCode2 size={22} style={{ opacity: 0.65 }} />
                <div style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                  {hasRepoTree ? "点击目录树文件查看预览" : "点击对话中的文件链接即可在此预览"}
                </div>
                <div style={{ fontSize: 12, lineHeight: 1.6, maxWidth: 320 }}>
                  支持 Markdown 渲染/源码切换、代码行号高亮（<code className="mono">#L12-L34</code>）、图片缩放、视频/音频流式播放与 PDF 内嵌预览；无需绑定 Git Worktree 也可使用。
                </div>
              </div>
            ) : (
              <>

                {/* Truncated File Banner */}
                {preview?.truncated && (preview.kind === "text" || preview.kind === "markdown") && (
                  <div
                    style={{
                      padding: "6px 10px",
                      borderBottom: "1px solid var(--border-hairline)",
                      background: "var(--status-warn-bg)",
                      color: "var(--status-warn)",
                      fontSize: 11.5,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>
                      文件内容超过 {formatByteSize(preview.maxBytes)} 上限，仅展示前段只读预览（完整大小{" "}
                      {formatByteSize(preview.size)}）
                    </span>
                  </div>
                )}

                {/* Scoped In-File Find Bar (Cmd/Ctrl+F inside InspectorFilesPane) */}
                {findOpen && (preview?.kind === "text" || preview?.kind === "markdown") && (
                  <div
                    data-testid="file-preview-find-bar"
                    role="search"
                    aria-label="在当前文件中查找"
                    style={{
                      padding: "5px 10px",
                      borderBottom: "1px solid var(--border-hairline)",
                      background: "var(--bg-sidebar)",
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    <Search size={12.5} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                    <input
                      ref={findInputRef}
                      type="text"
                      data-testid="file-preview-find-input"
                      className="ui-input mono"
                      value={findQuery}
                      onChange={(e) => setFindQuery(e.target.value)}
                      placeholder="在当前文件中查找..."
                      aria-label="搜索文件内容"
                      style={{ flex: 1, minWidth: 0, height: 24, padding: "0 8px", fontSize: 11.5 }}
                      {...findIme.compositionProps}
                      onKeyDown={(e) => {
                        if (findIme.isImeEnterOrComposing(e)) return;
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setFindOpen(false);
                          return;
                        }
                        if (e.key === "Enter" && findMatches.length > 0) {
                          e.preventDefault();
                          const delta = e.shiftKey ? -1 : 1;
                          setFindMatchIdx(
                            (prev) => (prev + delta + findMatches.length) % findMatches.length,
                          );
                        }
                      }}
                    />
                    <span
                      data-testid="file-preview-find-counter"
                      className="mono"
                      style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}
                    >
                      {findMatches.length > 0
                        ? `${clampedFindIdx + 1} / ${findMatches.length}`
                        : findQuery.trim()
                          ? "0 / 0"
                          : ""}
                    </span>
                    <button
                      type="button"
                      data-testid="file-preview-find-prev"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={findMatches.length === 0}
                      onClick={() =>
                        setFindMatchIdx(
                          (prev) => (prev - 1 + findMatches.length) % findMatches.length,
                        )
                      }
                      aria-label="上一处匹配"
                      style={{ width: 22, padding: 0 }}
                    >
                      <ChevronUp size={12} />
                    </button>
                    <button
                      type="button"
                      data-testid="file-preview-find-next"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={findMatches.length === 0}
                      onClick={() =>
                        setFindMatchIdx((prev) => (prev + 1) % findMatches.length)
                      }
                      aria-label="下一处匹配"
                      style={{ width: 22, padding: 0 }}
                    >
                      <ChevronDown size={12} />
                    </button>
                    <button
                      type="button"
                      data-testid="file-preview-find-close"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setFindOpen(false)}
                      aria-label="关闭文件查找"
                      style={{ width: 22, padding: 0 }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                )}

                {/* Preview Body */}
                <div
                  ref={sourceScrollRef}
                  onScroll={(e) => {
                    const top = e.currentTarget.scrollTop;
                    setSourceScrollTop(top);
                  }}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflow: "auto",
                    background:
                      preview?.kind === "markdown" && markdownMode === "rendered"
                        ? "var(--bg-surface)"
                        : "var(--bg-code)",
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {fileLoading && !preview ? (
                    <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
                      <div className="nous-skeleton" style={{ height: 14, width: "70%" }} />
                      <div className="nous-skeleton" style={{ height: 14, width: "92%" }} />
                      <div className="nous-skeleton" style={{ height: 14, width: "80%" }} />
                      <div className="nous-skeleton" style={{ height: 14, width: "60%" }} />
                    </div>
                  ) : fileError ? (
                    <div
                      style={{
                        margin: 14,
                        padding: 12,
                        borderRadius: "var(--radius-sm)",
                        background: "var(--status-danger-bg)",
                        color: "var(--status-danger)",
                        fontSize: 12,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <span>{fileError}</span>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => void openFilePreview(selectedFilePath, { force: true })}
                        >
                          重试读取
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => void handleCopyPath()}
                        >
                          复制路径
                        </button>
                      </div>
                    </div>
                  ) : preview?.tooLarge ? (
                    <div
                      style={{
                        flex: 1,
                        padding: 28,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        textAlign: "center",
                        gap: 10,
                        color: "var(--text-muted)",
                      }}
                    >
                      <AlertTriangle size={22} color="var(--status-warn)" />
                      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                        文件体积超出内嵌预览上限（{formatByteSize(preview.maxBytes)}）
                      </div>
                      <div className="mono" style={{ fontSize: 11.5 }}>
                        {preview.path} · {formatByteSize(preview.size)}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() =>
                            void (fileLocality.isLocal
                              ? handleOpenExternalApp("default")
                              : handleDownloadReadOnlyTempCopy())
                          }
                        >
                          {fileLocality.isLocal ? <ExternalLink size={12} /> : <Download size={12} />}
                          <span>
                            {fileLocality.isLocal ? "系统默认打开" : "下载临时只读副本到本地打开"}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => void handleCopyPath()}
                        >
                          <Copy size={12} />
                          <span>{fileLocality.isLocal ? "复制路径" : "复制远端路径"}</span>
                        </button>
                      </div>
                    </div>
                  ) : preview?.kind === "image" && isSvgFile && svgViewMode === "source" ? (
                    <div data-testid="file-preview-svg-source" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
                      {rawLoading && codeLines.length === 0 ? (
                        <div style={{ padding: 16, display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-muted)", fontSize: 12 }}>
                          <Loader2 size={14} className="animate-spin" />
                          <span>正在加载 SVG 源码...</span>
                        </div>
                      ) : (
                        renderSourceLinesTable()
                      )}
                    </div>
                  ) : preview?.kind === "image" ? (
                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        position: "relative",
                        display: "flex",
                        flexDirection: "column",
                        overflow: "hidden",
                        background: "var(--bg-subtle)",
                      }}
                    >
                      <div
                        ref={imageStageRef}
                        data-testid="file-preview-image-container"
                        className={activeImageCheckerboard ? "nous-svg-backdrop-surface" : undefined}
                        data-svg-backdrop={
                          isSvgFile
                            ? svgBackdrop
                            : activeImageCheckerboard
                              ? "checkerboard"
                              : undefined
                        }
                        onWheel={handleImageWheel}
                        onPointerDown={handleImagePointerDown}
                        onPointerMove={handleImagePointerMove}
                        onPointerUp={handleImagePointerEnd}
                        onPointerCancel={handleImagePointerEnd}
                        style={{
                          flex: 1,
                          minHeight: 0,
                          overflow: "auto",
                          display: "flex",
                          alignItems: "flex-start",
                          justifyContent: "flex-start",
                          padding: "16px 16px 64px",
                          cursor:
                            imageZoomPct === "fit"
                              ? "default"
                              : isPanningImage
                                ? "grabbing"
                                : "grab",
                          userSelect: isPanningImage ? "none" : undefined,
                        }}
                      >
                        {rawLoading && !rawBlobUrl ? (
                          <div style={{ margin: "auto", display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-muted)", fontSize: 12 }}>
                            <Loader2 size={14} className="animate-spin" />
                            <span>正在加载图片...</span>
                          </div>
                        ) : rawError ? (
                          <div style={{ margin: "auto", color: "var(--status-danger)", fontSize: 12 }}>{rawError}</div>
                        ) : rawBlobUrl ? (
                          <img
                            src={rawBlobUrl}
                            alt={preview.name}
                            draggable={false}
                            onLoad={(e) => {
                              setImageDims({
                                width: e.currentTarget.naturalWidth,
                                height: e.currentTarget.naturalHeight,
                              });
                            }}
                            style={
                              imageZoomPct === "fit"
                                ? {
                                    margin: "auto",
                                    flexShrink: 0,
                                    display: "block",
                                    maxWidth: "100%",
                                    maxHeight: "100%",
                                    objectFit: "contain",
                                    borderRadius: "var(--radius-sm)",
                                    boxShadow: "var(--shadow-sm)",
                                  }
                                : {
                                    margin: "auto",
                                    flexShrink: 0,
                                    display: "block",
                                    width: imageDims
                                      ? `${Math.round((imageDims.width * imageZoomPct) / 100)}px`
                                      : `${imageZoomPct}%`,
                                    height: "auto",
                                    borderRadius: "var(--radius-sm)",
                                    boxShadow: "var(--shadow-sm)",
                                  }
                            }
                          />
                        ) : null}
                      </div>

                      {/* Floating Translucent Bottom Pill Overlay (macOS Preview / Figma style) */}
                      {rawBlobUrl && (
                        <div
                          data-testid="file-image-floating-toolbar"
                          className="v2-image-floating-pill"
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          <Tooltip content="缩小">
                            <button
                              type="button"
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              onClick={() => stepImageZoom(-1)}
                              aria-label="缩小"
                              style={{ width: 24, padding: 0 }}
                            >
                              <ZoomOut size={12.5} />
                            </button>
                          </Tooltip>
                          <Tooltip content="切换适应画布 / 100%">
                            <button
                              type="button"
                              data-testid="file-image-zoom-reset-btn"
                              className="ui-btn ui-btn-ghost ui-btn-xs mono"
                              onClick={() => setImageZoomPct((z) => (z === "fit" ? 100 : "fit"))}
                              style={{ minWidth: 42, padding: "0 5px", whiteSpace: "nowrap" }}
                            >
                              {imageZoomPct === "fit" ? "适应" : `${imageZoomPct}%`}
                            </button>
                          </Tooltip>
                          <Tooltip content="放大">
                            <button
                              type="button"
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              onClick={() => stepImageZoom(1)}
                              aria-label="放大"
                              style={{ width: 24, padding: 0 }}
                            >
                              <ZoomIn size={12.5} />
                            </button>
                          </Tooltip>

                          <span className="v2-floating-pill-divider" aria-hidden="true" />

                          <Tooltip content="切换透明棋盘格背景">
                            <button
                              type="button"
                              data-testid="file-svg-bg-checkerboard"
                              className={`ui-btn ui-btn-xs ${activeImageCheckerboard ? "ui-btn-selected" : "ui-btn-ghost"}`}
                              onClick={toggleImageCheckerboard}
                              aria-label="棋盘格背景"
                              style={{ width: 24, padding: 0 }}
                            >
                              <Grid2x2 size={12} />
                            </button>
                          </Tooltip>

                          <Tooltip content={copiedPath ? "已复制路径" : "复制路径"}>
                            <button
                              type="button"
                              data-testid={fileLocality.isLocal ? "file-copy-path-btn" : "file-copy-remote-path-btn"}
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              onClick={() => void handleCopyPath()}
                              aria-label="复制路径"
                              style={{ width: 24, padding: 0 }}
                            >
                              {copiedPath ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
                            </button>
                          </Tooltip>

                          {renderOpenInMenu(
                            fileLocality.isLocal ? "file-local-open-menu-trigger" : "file-remote-open-menu-trigger",
                            true,
                          )}

                          <span className="v2-floating-pill-divider" aria-hidden="true" />

                          <Tooltip content="全屏灯箱查看">
                            <button
                              type="button"
                              data-testid="file-image-lightbox-btn"
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              onClick={() => setImageLightboxOpen(true)}
                              aria-label="全屏灯箱"
                              style={{ width: 24, padding: 0 }}
                            >
                              <Maximize size={12} />
                            </button>
                          </Tooltip>
                        </div>
                      )}
                    </div>
                  ) : preview?.kind === "pdf" ? (
                    <div
                      data-testid="file-preview-pdf-container"
                      style={{
                        flex: 1,
                        minHeight: 0,
                        display: "flex",
                        flexDirection: "column",
                      }}
                    >
                      {rawLoading && !rawBlobUrl ? (
                        <div
                          style={{
                            flex: 1,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: 6,
                            color: "var(--text-muted)",
                            fontSize: 12,
                          }}
                        >
                          <Loader2 size={14} className="animate-spin" />
                          <span>正在加载 PDF 文档...</span>
                        </div>
                      ) : rawError ? (
                        <div style={{ padding: 16, color: "var(--status-danger)", fontSize: 12 }}>
                          {rawError}
                        </div>
                      ) : rawBlobUrl ? (
                        <>
                          <div
                            style={{
                              padding: "5px 10px",
                              borderBottom: "1px solid var(--border-hairline)",
                              background: "var(--bg-subtle)",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              fontSize: 11.5,
                              color: "var(--text-muted)",
                              flexShrink: 0,
                            }}
                          >
                            <span>若当前 WebView 不支持内嵌 PDF 渲染，可使用外部打开或下载查看。</span>
                            <a
                              href={rawBlobUrl}
                              download={preview.name}
                              className="ui-btn ui-btn-xs"
                              style={{ textDecoration: "none", flexShrink: 0 }}
                            >
                              <Download size={11} />
                              <span>下载 PDF</span>
                            </a>
                          </div>
                          <object
                            data={rawBlobUrl}
                            type="application/pdf"
                            aria-label={preview.name}
                            style={{ flex: 1, width: "100%", height: "100%", border: "none" }}
                          >
                            <iframe
                              src={rawBlobUrl}
                              title={preview.name}
                              style={{ width: "100%", height: "100%", border: "none" }}
                            />
                          </object>
                        </>
                      ) : null}
                    </div>
                  ) : preview?.kind === "video" ? (
                    mediaError || !videoStreamUrl ? (
                      renderMediaErrorFallback("video")
                    ) : (
                      <div
                        data-testid="file-preview-video-container"
                        style={{
                          flex: 1,
                          minHeight: 0,
                          display: "flex",
                          flexDirection: "column",
                          overflow: "hidden",
                          background: "var(--bg-subtle)",
                        }}
                      >
                        <div
                          style={{
                            flex: 1,
                            minHeight: 0,
                            position: "relative",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            background: "#090a0d",
                            overflow: "hidden",
                          }}
                        >
                          <video
                            key={preview.path}
                            ref={videoRef}
                            src={videoStreamUrl}
                            controls
                            playsInline
                            preload="metadata"
                            data-testid="file-preview-video-player"
                            onLoadedMetadata={(e) => {
                              const el = e.currentTarget;
                              el.playbackRate = mediaPlaybackRate;
                              setVideoMeta({
                                width: el.videoWidth || 0,
                                height: el.videoHeight || 0,
                                duration:
                                  Number.isFinite(el.duration) && el.duration >= 0
                                    ? el.duration
                                    : null,
                              });
                              setMediaError(null);
                            }}
                            onError={(e) => {
                              if (isMediaElementAbortError(e.currentTarget)) return;
                              void handleMediaElementError();
                            }}
                            style={{
                              maxWidth: "100%",
                              maxHeight: "100%",
                              width: "100%",
                              height: "100%",
                              objectFit: "contain",
                              display: "block",
                            }}
                          />
                          {mediaRefreshing && (
                            <div
                              data-testid="file-preview-media-refreshing"
                              style={{
                                position: "absolute",
                                top: 12,
                                left: "50%",
                                transform: "translateX(-50%)",
                                padding: "4px 10px",
                                borderRadius: 999,
                                background: "rgba(9, 10, 13, 0.78)",
                                color: "#e2e8f0",
                                fontSize: 11.5,
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                              }}
                            >
                              <Loader2 size={12} className="animate-spin" />
                              <span>正在刷新播放令牌...</span>
                            </div>
                          )}
                        </div>

                        {/* Compact Video Info & Controls Bottom Bar */}
                        <div
                          data-testid="file-preview-video-toolbar"
                          style={{
                            padding: "6px 10px",
                            borderTop: "1px solid var(--border-hairline)",
                            background: "var(--bg-surface)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            gap: 8,
                            flexShrink: 0,
                          }}
                        >
                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              flexWrap: "wrap",
                              minWidth: 0,
                            }}
                          >
                            {videoMeta && videoMeta.width > 0 && videoMeta.height > 0 && (
                              <span
                                data-testid="file-preview-video-resolution"
                                className="ui-badge mono"
                                style={{ fontSize: 10.5, padding: "1px 6px" }}
                              >
                                {videoMeta.width} × {videoMeta.height}
                              </span>
                            )}
                            <span
                              data-testid="file-preview-video-duration"
                              className="ui-badge mono"
                              style={{ fontSize: 10.5, padding: "1px 6px" }}
                            >
                              {formatMediaDuration(videoMeta?.duration)}
                            </span>
                            <span
                              data-testid="file-preview-video-size"
                              className="ui-badge mono"
                              style={{ fontSize: 10.5, padding: "1px 6px" }}
                            >
                              {formatByteSize(preview.size)}
                            </span>
                          </div>

                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              flexWrap: "wrap",
                            }}
                          >
                            <div
                              role="group"
                              aria-label="视频播放倍速"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                border: "1px solid var(--border-hairline)",
                                borderRadius: "var(--radius-sm)",
                                padding: 1,
                                background: "var(--bg-subtle)",
                              }}
                            >
                              {FILE_PREVIEW_PLAYBACK_RATES.map((rate) => (
                                <button
                                  key={rate}
                                  type="button"
                                  data-testid={`file-preview-video-rate-${rate}`}
                                  aria-pressed={mediaPlaybackRate === rate}
                                  className={`ui-btn ui-btn-xs mono ${
                                    mediaPlaybackRate === rate ? "ui-btn-selected" : "ui-btn-ghost"
                                  }`}
                                  style={{ height: 20, padding: "0 5px", border: "none", fontSize: 10.5 }}
                                  onClick={() => handleSetMediaPlaybackRate(rate)}
                                >
                                  {rate}x
                                </button>
                              ))}
                            </div>

                            <Tooltip content="上一帧 (-1/30s)">
                              <button
                                type="button"
                                data-testid="file-preview-video-step-back"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                aria-label="上一帧 (-1/30s)"
                                style={{ width: 24, padding: 0 }}
                                onClick={() => handleVideoFrameStep(-1)}
                              >
                                <SkipBack size={12} />
                              </button>
                            </Tooltip>
                            <Tooltip content="下一帧 (+1/30s)">
                              <button
                                type="button"
                                data-testid="file-preview-video-step-forward"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                aria-label="下一帧 (+1/30s)"
                                style={{ width: 24, padding: 0 }}
                                onClick={() => handleVideoFrameStep(1)}
                              >
                                <SkipForward size={12} />
                              </button>
                            </Tooltip>

                            <Tooltip content="全屏灯箱播放">
                              <button
                                type="button"
                                data-testid="file-preview-video-lightbox-btn"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                aria-label="全屏灯箱播放"
                                style={{ width: 24, padding: 0 }}
                                onClick={() => {
                                  if (
                                    videoRef.current &&
                                    !videoRef.current.paused &&
                                    typeof videoRef.current.pause === "function"
                                  ) {
                                    videoRef.current.pause();
                                  }
                                  setVideoLightboxOpen(true);
                                }}
                              >
                                <Maximize size={12} />
                              </button>
                            </Tooltip>

                            <Tooltip content={copiedPath ? "已复制路径" : "复制路径"}>
                              <button
                                type="button"
                                data-testid={
                                  fileLocality.isLocal
                                    ? "file-copy-path-btn"
                                    : "file-copy-remote-path-btn"
                                }
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                aria-label="复制路径"
                                style={{ width: 24, padding: 0 }}
                                onClick={() => void handleCopyPath()}
                              >
                                {copiedPath ? (
                                  <Check size={12} color="var(--status-ok)" />
                                ) : (
                                  <Copy size={12} />
                                )}
                              </button>
                            </Tooltip>

                            <Tooltip content="下载视频">
                              <button
                                type="button"
                                data-testid="file-preview-video-download-btn"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                aria-label="下载视频"
                                style={{ width: 24, padding: 0 }}
                                onClick={() => void handleDownloadMediaFile()}
                              >
                                <Download size={12} />
                              </button>
                            </Tooltip>

                            {renderOpenInMenu(
                              fileLocality.isLocal
                                ? "file-local-open-menu-trigger"
                                : "file-remote-open-menu-trigger",
                              true,
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  ) : preview?.kind === "audio" ? (
                    mediaError || !audioStreamUrl ? (
                      renderMediaErrorFallback("audio")
                    ) : (
                      <div
                        style={{
                          flex: 1,
                          minHeight: 0,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          padding: 24,
                          background: "var(--bg-subtle)",
                        }}
                      >
                        <div
                          data-testid="file-preview-audio-card"
                          style={{
                            width: "100%",
                            maxWidth: 520,
                            padding: 20,
                            borderRadius: "var(--radius-md)",
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-surface)",
                            boxShadow: "var(--shadow-sm)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 14,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                            <div
                              style={{
                                width: 42,
                                height: 42,
                                borderRadius: "var(--radius-md)",
                                background: "var(--accent-soft)",
                                color: "var(--accent-primary)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                flexShrink: 0,
                              }}
                            >
                              <FileAudio size={20} />
                            </div>
                            <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 4 }}>
                              <div
                                className="mono"
                                title={preview.path}
                                style={{
                                  fontSize: 13,
                                  fontWeight: 600,
                                  color: "var(--text-primary)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {preview.name}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span
                                  data-testid="file-preview-audio-format-badge"
                                  className="ui-badge ui-badge-accent mono"
                                  style={{ fontSize: 10, padding: "1px 6px" }}
                                >
                                  {resolveAudioFormatBadge(preview.ext, preview.mimeType, preview.name)}
                                </span>
                                <span
                                  data-testid="file-preview-audio-duration"
                                  className="ui-badge mono"
                                  style={{ fontSize: 10, padding: "1px 6px" }}
                                >
                                  {formatMediaDuration(audioDuration)}
                                </span>
                                <span
                                  data-testid="file-preview-audio-size"
                                  className="ui-badge mono"
                                  style={{ fontSize: 10, padding: "1px 6px" }}
                                >
                                  {formatByteSize(preview.size)}
                                </span>
                              </div>
                            </div>
                          </div>

                          <audio
                            key={preview.path}
                            ref={audioRef}
                            src={audioStreamUrl}
                            controls
                            preload="metadata"
                            data-testid="file-preview-audio-player"
                            onLoadedMetadata={(e) => {
                              const el = e.currentTarget;
                              el.playbackRate = mediaPlaybackRate;
                              setAudioDuration(
                                Number.isFinite(el.duration) && el.duration >= 0
                                  ? el.duration
                                  : null,
                              );
                              setMediaError(null);
                            }}
                            onError={(e) => {
                              if (isMediaElementAbortError(e.currentTarget)) return;
                              void handleMediaElementError();
                            }}
                            style={{ width: "100%" }}
                          />

                          {mediaRefreshing && (
                            <div
                              data-testid="file-preview-media-refreshing"
                              style={{
                                fontSize: 11.5,
                                color: "var(--text-muted)",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                              }}
                            >
                              <Loader2 size={12} className="animate-spin" />
                              <span>正在刷新播放令牌...</span>
                            </div>
                          )}

                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              flexWrap: "wrap",
                              gap: 8,
                              paddingTop: 6,
                              borderTop: "1px solid var(--border-hairline)",
                            }}
                          >
                            <div
                              role="group"
                              aria-label="音频播放倍速"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                border: "1px solid var(--border-hairline)",
                                borderRadius: "var(--radius-sm)",
                                padding: 1,
                                background: "var(--bg-subtle)",
                              }}
                            >
                              {FILE_PREVIEW_PLAYBACK_RATES.map((rate) => (
                                <button
                                  key={rate}
                                  type="button"
                                  data-testid={`file-preview-audio-rate-${rate}`}
                                  aria-pressed={mediaPlaybackRate === rate}
                                  className={`ui-btn ui-btn-xs mono ${
                                    mediaPlaybackRate === rate ? "ui-btn-selected" : "ui-btn-ghost"
                                  }`}
                                  style={{ height: 22, padding: "0 6px", border: "none", fontSize: 11 }}
                                  onClick={() => handleSetMediaPlaybackRate(rate)}
                                >
                                  {rate}x
                                </button>
                              ))}
                            </div>

                            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <Tooltip content={copiedPath ? "已复制路径" : "复制路径"}>
                                <button
                                  type="button"
                                  data-testid={
                                    fileLocality.isLocal
                                      ? "file-copy-path-btn"
                                      : "file-copy-remote-path-btn"
                                  }
                                  className="ui-btn ui-btn-ghost ui-btn-xs"
                                  aria-label="复制路径"
                                  style={{ width: 24, padding: 0 }}
                                  onClick={() => void handleCopyPath()}
                                >
                                  {copiedPath ? (
                                    <Check size={12} color="var(--status-ok)" />
                                  ) : (
                                    <Copy size={12} />
                                  )}
                                </button>
                              </Tooltip>
                              <Tooltip content="下载音频">
                                <button
                                  type="button"
                                  data-testid="file-preview-audio-download-btn"
                                  className="ui-btn ui-btn-ghost ui-btn-xs"
                                  aria-label="下载音频"
                                  style={{ width: 24, padding: 0 }}
                                  onClick={() => void handleDownloadMediaFile()}
                                >
                                  <Download size={12} />
                                </button>
                              </Tooltip>
                              {renderOpenInMenu(
                                fileLocality.isLocal
                                  ? "file-local-open-menu-trigger"
                                  : "file-remote-open-menu-trigger",
                                true,
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    )
                  ) : preview?.kind === "binary" ? (
                    <div
                      style={{
                        flex: 1,
                        padding: 28,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        textAlign: "center",
                        gap: 8,
                        color: "var(--text-muted)",
                      }}
                    >
                      <FileCode2 size={22} style={{ opacity: 0.7 }} />
                      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                        二进制文件不支持文本预览
                      </div>
                      <div className="mono" style={{ fontSize: 11.5 }}>
                        {preview.path} · {preview.mimeType} · {formatByteSize(preview.size)}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() =>
                            void (fileLocality.isLocal
                              ? handleOpenExternalApp("default")
                              : handleDownloadReadOnlyTempCopy())
                          }
                        >
                          {fileLocality.isLocal ? <ExternalLink size={12} /> : <Download size={12} />}
                          <span>
                            {fileLocality.isLocal ? "系统默认打开" : "下载临时只读副本到本地打开"}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => void handleCopyPath()}
                        >
                          <Copy size={12} />
                          <span>{fileLocality.isLocal ? "复制路径" : "复制远端路径"}</span>
                        </button>
                      </div>
                    </div>
                  ) : preview?.kind === "markdown" && markdownMode === "rendered" ? (
                    <div
                      data-testid="file-preview-markdown-rendered"
                      style={{ padding: "14px 18px", flex: 1, minHeight: 0 }}
                    >
                      <MarkdownRenderer
                        content={preview.content ?? ""}
                        eventId={`file_preview_${preview.path}`}
                        theme={theme}
                        onFileClick={handleNestedFileClick}
                        onWebPreviewClick={onOpenWebPreview}
                        linkContext={{
                          hubUrl,
                          activeNodeId: node?.id ?? nodeId,
                          activeNodeName: node?.name ?? nodeId,
                          isLocalNode: effectiveIsLocalNode,
                        }}
                      />
                    </div>
                  ) : preview ? (
                    renderSourceLinesTable()
                  ) : null}
                </div>

                {/* Floating Quote-to-Chat Pill when source lines are selected */}
                {effectiveHighlight &&
                  preview &&
                  (preview.kind === "text" ||
                    (preview.kind === "markdown" && markdownMode === "source")) && (
                    <div
                      style={{
                        position: "absolute",
                        bottom: 14,
                        right: 16,
                        zIndex: 12,
                      }}
                    >
                      <button
                        type="button"
                        data-testid="file-preview-quote-btn"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        onClick={handleQuoteSelectionToChat}
                        title="将所选行范围作为 @path#Lstart-Lend 插入当前对话输入框"
                        style={{
                          height: 28,
                          padding: "0 11px",
                          borderRadius: 999,
                          boxShadow: "var(--shadow-md)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <MessageSquarePlus size={12} />
                        <span>
                          {effectiveHighlight.startLine === effectiveHighlight.endLine
                            ? `引用 #L${effectiveHighlight.startLine} 到对话`
                            : `引用 #L${effectiveHighlight.startLine}-L${effectiveHighlight.endLine} 到对话`}
                        </span>
                      </button>
                    </div>
                  )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Fullscreen Video Lightbox */}
      {videoLightboxOpen &&
        videoStreamUrl &&
        preview?.kind === "video" &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`视频全屏预览: ${preview.name}`}
            data-testid="file-preview-video-lightbox"
            onClick={() => setVideoLightboxOpen(false)}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: "var(--z-lightbox, 1200)" as unknown as number,
              background: "rgba(9, 10, 13, 0.88)",
              backdropFilter: "blur(8px)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              padding: 28,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                position: "fixed",
                top: 16,
                right: 18,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <span
                className="mono"
                style={{
                  fontSize: 12,
                  color: "#e2e8f0",
                  padding: "4px 10px",
                  borderRadius: 999,
                  background: "rgba(255,255,255,0.1)",
                }}
              >
                {preview.name}
                {videoMeta && videoMeta.width > 0 && videoMeta.height > 0
                  ? ` · ${videoMeta.width}×${videoMeta.height}`
                  : ""}
              </span>
              <button
                type="button"
                data-testid="file-preview-video-lightbox-close"
                className="ui-btn ui-btn-xs"
                onClick={() => setVideoLightboxOpen(false)}
                aria-label="关闭视频全屏灯箱"
                style={{ borderRadius: 999 }}
              >
                <X size={13} />
                <span>关闭</span>
              </button>
            </div>
            <video
              key={preview.path}
              ref={videoLightboxRef}
              src={videoStreamUrl}
              controls
              playsInline
              autoPlay
              onClick={(e) => e.stopPropagation()}
              onLoadedMetadata={(e) => {
                e.currentTarget.playbackRate = mediaPlaybackRate;
              }}
              style={{
                maxWidth: "92vw",
                maxHeight: "86vh",
                borderRadius: "var(--radius-md)",
                boxShadow: "var(--shadow-float)",
                background: "#000",
              }}
            />
          </div>,
          document.body,
        )}

      {/* Fullscreen Image Lightbox */}
      {imageLightboxOpen &&
        rawBlobUrl &&
        preview?.kind === "image" &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`图片全屏预览: ${preview.name}`}
            data-testid="file-image-lightbox"
            onClick={() => setImageLightboxOpen(false)}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: "var(--z-lightbox, 1200)" as unknown as number,
              background: "rgba(9, 10, 13, 0.86)",
              backdropFilter: "blur(8px)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              padding: 28,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                position: "fixed",
                top: 16,
                right: 18,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <span
                className="mono"
                style={{
                  fontSize: 12,
                  color: "#e2e8f0",
                  padding: "4px 10px",
                  borderRadius: 999,
                  background: "rgba(255,255,255,0.1)",
                }}
              >
                {preview.name}
                {imageDims ? ` · ${imageDims.width}×${imageDims.height}` : ""}
              </span>
              <button
                type="button"
                data-testid="file-image-lightbox-close"
                className="ui-btn ui-btn-xs"
                onClick={() => setImageLightboxOpen(false)}
                aria-label="关闭全屏灯箱"
                style={{ borderRadius: 999 }}
              >
                <X size={13} />
                <span>关闭</span>
              </button>
            </div>
            <img
              src={rawBlobUrl}
              alt={preview.name}
              onClick={(e) => e.stopPropagation()}
              style={{
                maxWidth: "92vw",
                maxHeight: "86vh",
                objectFit: "contain",
                borderRadius: "var(--radius-md)",
                boxShadow: "var(--shadow-float)",
              }}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}
