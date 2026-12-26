import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Folder,
  FolderOpen,
  ListTree,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import {
  fetchRepoFile,
  fetchRepoTree,
  formatByteSize,
  type RepoFileContent,
  type RepoFileEntry,
} from "../../lib/api.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import {
  getAncestorDirPaths,
  getPathBasename,
  isAbortError,
  normalizeRepoRelPath,
  sortRepoEntries,
} from "./helpers.js";

export interface InspectorFilesPaneProps {
  hubUrl: string;
  nodeId: string | null;
  cwd: string | null;
  maximized: boolean;
  active: boolean;
  requestedFilePath: string | null;
  onConsumedRequestedFilePath: () => void;
}

export function InspectorFilesPane({
  hubUrl,
  nodeId,
  cwd,
  maximized,
  active,
  requestedFilePath,
  onConsumedRequestedFilePath,
}: InspectorFilesPaneProps) {
  const [dirEntries, setDirEntries] = useState<Record<string, RepoFileEntry[]>>({});
  const [dirTruncated, setDirTruncated] = useState<Record<string, boolean>>({});
  const [dirLoading, setDirLoading] = useState<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [activeDirPath, setActiveDirPath] = useState<string>("");
  const [treeCollapsed, setTreeCollapsed] = useState(false);

  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<RepoFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const selectedFilePathRef = useRef(selectedFilePath);
  selectedFilePathRef.current = selectedFilePath;
  const fileContentRef = useRef(fileContent);
  fileContentRef.current = fileContent;
  const fileLoadingRef = useRef(fileLoading);
  fileLoadingRef.current = fileLoading;

  const targetScopeRef = useRef<string>("");
  const fileReqSeqRef = useRef(0);
  const fileAbortRef = useRef<AbortController | null>(null);
  const treeAbortsRef = useRef<Map<string, AbortController>>(new Map());

  const targetKey = nodeId && cwd ? `${hubUrl}|${nodeId}|${cwd}` : "";

  const abortAllRequests = useCallback(() => {
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    for (const ac of treeAbortsRef.current.values()) {
      ac.abort();
    }
    treeAbortsRef.current.clear();
  }, []);

  // Reset browser cache whenever target node or worktree/repo changes
  useEffect(() => {
    targetScopeRef.current = targetKey;
    abortAllRequests();
    fileReqSeqRef.current += 1;
    setDirEntries({});
    setDirTruncated({});
    setDirLoading({});
    setDirErrors({});
    setExpandedDirs({});
    setActiveDirPath("");
    setTreeCollapsed(false);
    setSelectedFilePath(null);
    setFileContent(null);
    setFileLoading(false);
    setFileError(null);
    return () => {
      abortAllRequests();
    };
  }, [targetKey, abortAllRequests]);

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

  const openFilePreview = useCallback(
    async (rawPath: string, opts?: { force?: boolean; expandAncestors?: boolean }) => {
      if (!nodeId || !cwd) return;
      const relPath = normalizeRepoRelPath(rawPath);
      if (!relPath) return;

      const scopeSnapshot = targetScopeRef.current;
      const ancestors = getAncestorDirPaths(relPath);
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

      if (
        !opts?.force &&
        selectedFilePathRef.current === relPath &&
        (fileLoadingRef.current || fileContentRef.current?.path === relPath)
      ) {
        return;
      }

      fileAbortRef.current?.abort();
      const ac = new AbortController();
      fileAbortRef.current = ac;
      const seq = ++fileReqSeqRef.current;

      setSelectedFilePath(relPath);
      setFileLoading(true);
      setFileError(null);
      if (fileContentRef.current?.path !== relPath) {
        setFileContent(null);
      }

      try {
        const res = await fetchRepoFile(hubUrl, nodeId, cwd, relPath, { signal: ac.signal });
        if (ac.signal.aborted || seq !== fileReqSeqRef.current || targetScopeRef.current !== scopeSnapshot) {
          return;
        }
        setFileContent(res);
      } catch (err) {
        if (
          isAbortError(err) ||
          ac.signal.aborted ||
          seq !== fileReqSeqRef.current ||
          targetScopeRef.current !== scopeSnapshot
        ) {
          return;
        }
        setFileContent(null);
        setFileError(err instanceof Error ? err.message : "读取文件内容失败");
      } finally {
        if (seq === fileReqSeqRef.current && targetScopeRef.current === scopeSnapshot) {
          setFileLoading(false);
        }
      }
    },
    [hubUrl, nodeId, cwd, loadDirectory],
  );

  // Lazy-load root directory when Files tab becomes active
  useEffect(() => {
    if (!active || !nodeId || !cwd) return;
    if (!("" in dirEntriesRef.current)) {
      void loadDirectory("");
    }
  }, [active, nodeId, cwd, loadDirectory]);

  // Consume requested file path (from initialFilePath or Markdown click)
  useEffect(() => {
    if (!active || !requestedFilePath || !nodeId || !cwd) return;
    const normalized = normalizeRepoRelPath(requestedFilePath);
    onConsumedRequestedFilePath();
    if (!normalized) return;
    setTreeCollapsed(false);
    void openFilePreview(normalized, { expandAncestors: true });
  }, [active, requestedFilePath, nodeId, cwd, onConsumedRequestedFilePath, openFilePreview]);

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

  const handleRefreshTree = useCallback(() => {
    if (!nodeId || !cwd) return;
    void loadDirectory("", { force: true });
    for (const [dirPath, isOpen] of Object.entries(expandedDirsRef.current)) {
      if (isOpen) {
        void loadDirectory(dirPath, { force: true });
      }
    }
    if (selectedFilePathRef.current) {
      void openFilePreview(selectedFilePathRef.current, { force: true });
    }
  }, [nodeId, cwd, loadDirectory, openFilePreview]);

  const handleBreadcrumbClick = useCallback(
    (dirPath: string) => {
      setTreeCollapsed(false);
      setActiveDirPath(dirPath);
      if (!dirPath) {
        setSelectedFilePath(null);
        setFileContent(null);
        setFileError(null);
        if (!("" in dirEntriesRef.current)) {
          void loadDirectory("");
        }
        return;
      }
      const parts = dirPath.split("/").filter(Boolean);
      const toExpand: Record<string, boolean> = {};
      for (let i = 0; i < parts.length; i++) {
        const p = parts.slice(0, i + 1).join("/");
        toExpand[p] = true;
        if (!(p in dirEntriesRef.current)) {
          void loadDirectory(p);
        }
      }
      setExpandedDirs((prev) => ({ ...prev, ...toExpand }));
    },
    [loadDirectory],
  );

  const handleCopyRelPath = useCallback(async () => {
    if (!selectedFilePath) return;
    const ok = await copyTextToClipboard(selectedFilePath);
    if (ok) {
      setCopiedPath(true);
      toast.success("已复制相对路径");
      window.setTimeout(() => setCopiedPath(false), 1600);
    } else {
      toast.error("复制路径失败");
    }
  }, [selectedFilePath]);

  const codeLines = useMemo(() => {
    if (!fileContent || fileContent.binary) return [];
    if (fileContent.content.length === 0) return [];
    return fileContent.content.replace(/\r\n/g, "\n").split("\n");
  }, [fileContent]);

  if (!nodeId || !cwd) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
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
          当前视图未关联代码仓库
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.65, maxWidth: 320 }}>
          打开绑定了项目 Worktree 的会话，或在左侧 <strong>Projects 项目</strong> 中选择仓库后，即可只读浏览目录树与代码文件。
        </div>
      </div>
    );
  }

  const repoLabel = getPathBasename(cwd);
  const breadcrumbTarget = selectedFilePath ?? activeDirPath;
  const breadcrumbParts = breadcrumbTarget ? breadcrumbTarget.split("/").filter(Boolean) : [];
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
          const isSelected = !isDir && selectedFilePath === entryPath;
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

  const showPreviewPane = maximized || Boolean(selectedFilePath);
  const showTreePane = maximized || !selectedFilePath || !treeCollapsed;

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      {/* Breadcrumb & Toolbar */}
      <div
        style={{
          padding: "7px 10px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            minWidth: 0,
            flex: 1,
            overflowX: "auto",
            scrollbarWidth: "none",
            fontSize: 11.5,
          }}
        >
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs mono"
            style={{
              height: 22,
              padding: "0 5px",
              fontSize: 11.5,
              color: breadcrumbParts.length === 0 ? "var(--accent-primary)" : "var(--text-secondary)",
              fontWeight: breadcrumbParts.length === 0 ? 600 : 500,
              flexShrink: 0,
            }}
            title={cwd}
            onClick={() => handleBreadcrumbClick("")}
          >
            {repoLabel}
          </button>
          {breadcrumbParts.map((part, idx) => {
            const segPath = breadcrumbParts.slice(0, idx + 1).join("/");
            const isLast = idx === breadcrumbParts.length - 1;
            const isFileLeaf = isLast && selectedFilePath === segPath;
            return (
              <span
                key={segPath}
                style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}
              >
                <span style={{ color: "var(--text-faint)" }}>/</span>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs mono"
                  style={{
                    height: 22,
                    padding: "0 5px",
                    fontSize: 11.5,
                    color: isLast ? "var(--accent-primary)" : "var(--text-secondary)",
                    fontWeight: isLast ? 600 : 500,
                  }}
                  onClick={() => {
                    if (isFileLeaf) return;
                    handleBreadcrumbClick(segPath);
                  }}
                >
                  {part}
                </button>
              </span>
            );
          })}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {!maximized && selectedFilePath && (
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${!treeCollapsed ? "ui-btn-primary" : ""}`}
              onClick={() => setTreeCollapsed((v) => !v)}
              title={treeCollapsed ? "展开目录树" : "折叠目录树以专注阅读代码"}
            >
              <ListTree size={12} />
              <span>{treeCollapsed ? "目录" : "收起树"}</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={handleRefreshTree}
            title="刷新目录树与当前文件"
          >
            <RefreshCw size={12} className={rootLoading || fileLoading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Main Split: Side-by-side when maximized, vertical stack when compact */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: maximized ? "row" : "column",
          overflow: "hidden",
        }}
      >
        {/* Directory Tree Pane */}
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
                      height: "36%",
                      minHeight: 130,
                      maxHeight: 260,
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

        {/* Read-only Code Preview Pane */}
        {showPreviewPane && (
          <div
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              background: "var(--bg-surface)",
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
                  padding: 20,
                }}
              >
                <FileCode2 size={20} style={{ opacity: 0.65 }} />
                <span>点击左侧文件查看只读源码预览</span>
              </div>
            ) : (
              <>
                {/* File Header */}
                <div
                  style={{
                    padding: "6px 10px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexShrink: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                      flex: 1,
                    }}
                  >
                    <FileCode2 size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    <span
                      className="mono"
                      title={selectedFilePath}
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {selectedFilePath}
                    </span>
                    {fileContent && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                        {formatByteSize(fileContent.size)}
                      </span>
                    )}
                    {fileContent && !fileContent.binary && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                        {codeLines.length} 行
                      </span>
                    )}
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => void handleCopyRelPath()}
                      title="复制相对路径"
                    >
                      {copiedPath ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedPath ? "已复制" : "复制路径"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => {
                        setSelectedFilePath(null);
                        setFileContent(null);
                        setFileError(null);
                        setTreeCollapsed(false);
                      }}
                      title="关闭预览"
                      aria-label="关闭预览"
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>

                {/* Truncated File Banner */}
                {fileContent?.truncated && !fileContent.binary && (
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
                      文件内容较大，仅展示前段只读预览（已截断，完整大小 {formatByteSize(fileContent.size)}）
                    </span>
                  </div>
                )}

                {/* Preview Body */}
                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflow: "auto",
                    background: "var(--bg-code)",
                  }}
                >
                  {fileLoading && !fileContent ? (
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
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        style={{ alignSelf: "flex-start" }}
                        onClick={() => void openFilePreview(selectedFilePath, { force: true })}
                      >
                        重试读取
                      </button>
                    </div>
                  ) : fileContent?.binary ? (
                    <div
                      style={{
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
                        {fileContent.path} · {formatByteSize(fileContent.size)}
                      </div>
                    </div>
                  ) : fileContent && codeLines.length === 0 ? (
                    <div
                      style={{
                        padding: 20,
                        fontSize: 12,
                        color: "var(--text-faint)",
                        fontStyle: "italic",
                      }}
                    >
                      （空文件）
                    </div>
                  ) : fileContent ? (
                    <table
                      className="mono"
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        fontSize: 12,
                        lineHeight: 1.55,
                        tabSize: 2,
                      }}
                    >
                      <tbody>
                        {codeLines.map((line, idx) => (
                          <tr key={idx}>
                            <td
                              style={{
                                width: 1,
                                minWidth: 38,
                                padding: "0 10px 0 8px",
                                textAlign: "right",
                                verticalAlign: "top",
                                color: "var(--text-faint)",
                                borderRight: "1px solid var(--border-hairline)",
                                background: "var(--bg-subtle)",
                                userSelect: "none",
                                WebkitUserSelect: "none",
                                fontSize: 11,
                              }}
                            >
                              {idx + 1}
                            </td>
                            <td
                              style={{
                                padding: "0 12px",
                                whiteSpace: "pre",
                                color: "var(--text-primary)",
                                verticalAlign: "top",
                              }}
                            >
                              {line || " "}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : null}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
