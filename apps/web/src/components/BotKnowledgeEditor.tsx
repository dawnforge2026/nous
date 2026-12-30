import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { RangeSetBuilder } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import "../styles/studios-craft3.css";
import {
  AlertTriangle,
  BookMarked,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Eye,
  FileCode2,
  FileText,
  GitCommitHorizontal,
  History,
  Lock,
  Plus,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  WrapText,
  X,
} from "lucide-react";
import {
  hubFetch,
  HubApiError,
  type KnowledgeCommitSummary,
  type KnowledgeFileNode,
  type KnowledgeFileReadResult,
  type KnowledgeFileWriteResult,
  type KnowledgeTreeResponse,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import { formatShortcut } from "../lib/platform.js";
import "../styles/views-v2.css";
import { useConfirm } from "./ConfirmDialog.js";
import { KnowledgeHistoryAndDoctorPanel } from "./KnowledgeHistoryAndDoctorPanel.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { MemoryCardsPanel, type MemoryCardFocusTarget } from "./MemoryCardsPanel.js";

export const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function extractSkillSlugFromNode(node: KnowledgeFileNode): string | null {
  const m =
    /^external\/([^/]+)\/SKILL\.md$/i.exec(node.path) ??
    /^global\/skills\/([^/]+)\/SKILL\.md$/i.exec(node.path) ??
    /^bots\/[^/]+\/skills\/([^/]+)\/SKILL\.md$/i.exec(node.path);
  return m?.[1] ?? null;
}

export interface BotKnowledgeEditorProps {
  hubUrl: string;
  /** When set, opens Bot-scoped knowledge tree & editor. When null, opens Global Knowledge editor (Settings). */
  botId: string | null;
  theme: "light" | "dark";
  /** Optional callback invoked whenever the unsaved-edits dirty flag changes. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Optional Bot skill allowlist for immediate enabled-skill badges in the external skills tree. */
  enabledSkills?: string[];
  /** Optional Bot skill packs for enabled-skill resolution. */
  skillPacks?: string[];
  /** Optional callback to open the Compiled System Prompt Preview drawer from the toolbar. */
  onOpenPromptPreview?: () => void;
}

type ViewMode = "edit" | "split" | "preview";
type KnowledgeWorkspaceMode = "files" | "memory" | "history";

const cmBaseTheme = EditorView.theme({
  "&": {
    height: "100%",
  },
  ".cm-scroller": {
    overflow: "auto",
  },
  // Never underline YAML frontmatter (`---`) or Markdown headings in CodeMirror 6
  ".cm-content span": {
    textDecoration: "none",
  },
});

const cmLightTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#ffffff",
      color: "#1e293b",
    },
    ".cm-content": {
      caretColor: "#1d4ed8",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#1d4ed8",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "rgba(37, 99, 235, 0.16)",
      },
    ".cm-activeLine": {
      backgroundColor: "rgba(15, 23, 42, 0.035)",
    },
    ".cm-gutters": {
      backgroundColor: "#f8fafc",
      color: "#94a3b8",
      borderRight: "1px solid #e2e8f0",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "#f1f5f9",
      color: "#475569",
    },
    ".cm-md-heading": {
      color: "#1d4ed8",
      fontWeight: "650",
      textDecoration: "none",
    },
    ".cm-md-fm-fence": {
      color: "#64748b",
      fontWeight: "600",
      textDecoration: "none",
    },
    ".cm-md-fm-key": {
      color: "#0369a1",
      fontWeight: "600",
      textDecoration: "none",
    },
    ".cm-md-fm-val": {
      color: "#0f766e",
      textDecoration: "none",
    },
    ".cm-md-code-fence": {
      color: "#64748b",
      fontWeight: "600",
    },
    ".cm-md-code-block": {
      color: "#0f766e",
    },
    ".cm-md-code": {
      color: "#be185d",
      backgroundColor: "rgba(15, 23, 42, 0.045)",
      borderRadius: "3px",
    },
    ".cm-md-bold": {
      color: "#0f172a",
      fontWeight: "700",
    },
    ".cm-md-link": {
      color: "#2563eb",
      textDecoration: "none",
    },
    ".cm-md-quote": {
      color: "#64748b",
      fontStyle: "italic",
    },
    ".cm-md-list": {
      color: "#7c3aed",
      fontWeight: "600",
    },
    ".cm-md-comment": {
      color: "#64748b",
      fontStyle: "italic",
    },
  },
  { dark: false },
);

const decoHeading = Decoration.mark({ class: "cm-md-heading" });
const decoFmFence = Decoration.mark({ class: "cm-md-fm-fence" });
const decoFmKey = Decoration.mark({ class: "cm-md-fm-key" });
const decoFmVal = Decoration.mark({ class: "cm-md-fm-val" });
const decoCodeFence = Decoration.mark({ class: "cm-md-code-fence" });
const decoCodeBlock = Decoration.mark({ class: "cm-md-code-block" });
const decoInlineCode = Decoration.mark({ class: "cm-md-code" });
const decoBold = Decoration.mark({ class: "cm-md-bold" });
const decoLink = Decoration.mark({ class: "cm-md-link" });
const decoQuote = Decoration.mark({ class: "cm-md-quote" });
const decoList = Decoration.mark({ class: "cm-md-list" });
const decoComment = Decoration.mark({ class: "cm-md-comment" });

function buildMarkdownLightDecorations(view: EditorView): DecorationSet {
  const doc = view.state.doc;
  const builder = new RangeSetBuilder<Decoration>();
  if (doc.lines === 0) return builder.finish();

  // Detect YAML frontmatter (`---` ... `---`) at top of document so it is never underlined as Setext H2
  let fmEndLine = 0;
  if (doc.lines >= 3 && doc.line(1).text.trim() === "---") {
    const scanMax = Math.min(doc.lines, 80);
    for (let ln = 2; ln <= scanMax; ln++) {
      const t = doc.line(ln).text.trim();
      if (t === "---" || t === "...") {
        fmEndLine = ln;
        break;
      }
    }
  }

  let maxVisibleLine = 0;
  const visibleLineNums = new Set<number>();
  for (const range of view.visibleRanges) {
    const startLn = doc.lineAt(range.from).number;
    const endLn = doc.lineAt(range.to).number;
    if (endLn > maxVisibleLine) maxVisibleLine = endLn;
    for (let ln = startLn; ln <= endLn; ln++) {
      visibleLineNums.add(ln);
    }
  }
  if (maxVisibleLine === 0) return builder.finish();

  const marks: Array<{ from: number; to: number; deco: Decoration }> = [];
  let inCodeFence = false;

  for (let ln = 1; ln <= maxVisibleLine; ln++) {
    const line = doc.line(ln);
    const text = line.text;
    const visible = visibleLineNums.has(ln);

    if (fmEndLine > 0 && ln <= fmEndLine) {
      if (visible && line.from < line.to) {
        if (ln === 1 || ln === fmEndLine) {
          marks.push({ from: line.from, to: line.to, deco: decoFmFence });
        } else {
          const kv = /^(\s*[A-Za-z0-9_.-]+\s*:)(\s*)(.*)$/.exec(text);
          if (kv) {
            const keyEnd = line.from + kv[1]!.length;
            marks.push({ from: line.from, to: keyEnd, deco: decoFmKey });
            const valStart = keyEnd + kv[2]!.length;
            if (kv[3] && valStart < line.to) {
              marks.push({ from: valStart, to: line.to, deco: decoFmVal });
            }
          } else {
            marks.push({ from: line.from, to: line.to, deco: decoFmVal });
          }
        }
      }
      continue;
    }

    if (/^\s*(?:```|~~~)/.test(text)) {
      inCodeFence = !inCodeFence;
      if (visible && line.from < line.to) {
        marks.push({ from: line.from, to: line.to, deco: decoCodeFence });
      }
      continue;
    }

    if (!visible || line.from >= line.to) continue;

    if (inCodeFence) {
      marks.push({ from: line.from, to: line.to, deco: decoCodeBlock });
      continue;
    }

    if (/^\s*#{1,6}\s+/.test(text)) {
      marks.push({ from: line.from, to: line.to, deco: decoHeading });
      continue;
    }

    if (/^\s*>\s?/.test(text)) {
      marks.push({ from: line.from, to: line.to, deco: decoQuote });
      continue;
    }

    const lineMarks: Array<{ from: number; to: number; deco: Decoration }> = [];
    const listMatch = /^(\s*(?:[-*+]|\d+\.)\s)/.exec(text);
    if (listMatch) {
      lineMarks.push({ from: line.from, to: line.from + listMatch[1]!.length, deco: decoList });
    }

    const inlinePatterns: Array<[RegExp, Decoration]> = [
      [/<!--[\s\S]*?-->/g, decoComment],
      [/`[^`\n]+`/g, decoInlineCode],
      [/\*\*[^*\n]+\*\*/g, decoBold],
      [/\[[^\]\n]+\]\([^)\n]+\)/g, decoLink],
    ];
    for (const [re, deco] of inlinePatterns) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const from = line.from + m.index;
        const to = from + m[0].length;
        if (from < to) lineMarks.push({ from, to, deco });
      }
    }

    lineMarks.sort((a, b) => a.from - b.from || a.to - b.to);
    let cursor = line.from;
    for (const item of lineMarks) {
      if (item.from >= cursor && item.from < item.to) {
        marks.push(item);
        cursor = item.to;
      }
    }
  }

  for (const m of marks) {
    builder.add(m.from, m.to, m.deco);
  }
  return builder.finish();
}

const markdownLightHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildMarkdownLightDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildMarkdownLightDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

function formatCommitTime(authoredAt?: string): string {
  if (!authoredAt) return "";
  const date = new Date(authoredAt);
  if (Number.isNaN(date.getTime())) return authoredAt.slice(0, 16);
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${m}-${d} ${hh}:${mm}`;
}

export function BotKnowledgeEditor({
  hubUrl,
  botId,
  theme,
  onDirtyChange,
  enabledSkills,
  skillPacks,
  onOpenPromptPreview,
}: BotKnowledgeEditorProps) {
  const confirm = useConfirm();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef(0);
  const treeSeqRef = useRef(0);
  const botSwitchPromptSeqRef = useRef(0);
  const lastPromptedBotIdRef = useRef<string | null | undefined>(undefined);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const [activeBotId, setActiveBotId] = useState<string | null>(botId);
  const [containerWidth, setContainerWidth] = useState<number>(960);
  const [tree, setTree] = useState<KnowledgeTreeResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(true);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [fileMeta, setFileMeta] = useState<KnowledgeFileReadResult | null>(null);
  const [content, setContent] = useState<string>("");
  const [savedContent, setSavedContent] = useState<string>("");
  const [viewMode, setViewMode] = useState<ViewMode>("edit");
  const [wrapLines, setWrapLines] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [confirmGlobalChecked, setConfirmGlobalChecked] = useState(false);

  // External read-only skills filter + collapsible group (collapsed by default to eliminate 30+ row spam)
  const [extSkillQuery, setExtSkillQuery] = useState("");
  const [extSkillsExpanded, setExtSkillsExpanded] = useState(false);
  const [compiledSkillNames, setCompiledSkillNames] = useState<Set<string> | null>(null);
  const [commitsExpanded, setCommitsExpanded] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<KnowledgeWorkspaceMode>("files");
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [memoryFocusCard, setMemoryFocusCard] = useState<MemoryCardFocusTarget | null>(null);

  // Create Skill modal state
  const [newSkillOpen, setNewSkillOpen] = useState(false);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillDesc, setNewSkillDesc] = useState("");
  const [creatingSkill, setCreatingSkill] = useState(false);
  const [createSkillError, setCreateSkillError] = useState<string | null>(null);
  const createSkillIme = useImeCompositionGuard();

  const isNarrow = containerWidth < 640;
  const canSplit = containerWidth >= 880;
  const effectiveViewMode: ViewMode = viewMode === "split" && !canSplit ? "edit" : viewMode;

  const isGlobalMode = !activeBotId;
  const isReadOnly = Boolean(fileMeta && (!fileMeta.editable || fileMeta.scope === "external"));
  const isDirty = !loadingFile && Boolean(fileMeta) && !isReadOnly && content !== savedContent;
  const hasUnsavedChanges = isDirty || memoryDirty;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const selectedPathRef = useRef(selectedPath);
  selectedPathRef.current = selectedPath;
  const isEditingGlobalFile = fileMeta?.scope === "global";

  // Notify parent views (BotHubView / SettingsView / App) whenever unsaved-edits state changes
  useEffect(() => {
    onDirtyChangeRef.current?.(hasUnsavedChanges);
  }, [hasUnsavedChanges]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  // Load compiled active skill names for current Bot so external read-only skills display accurate「当前 Bot 已启用」badges
  const enabledSkillsKey = (enabledSkills ?? []).join("\u0000");
  const skillPacksKey = (skillPacks ?? []).join("\u0000");
  useEffect(() => {
    if (!activeBotId) {
      setCompiledSkillNames(null);
      return;
    }
    let cancelled = false;
    void hubFetch<{ skillIndex?: Array<{ name: string }> }>(
      hubUrl,
      `/api/v1/knowledge/context?botId=${encodeURIComponent(activeBotId)}`,
    )
      .then((res) => {
        if (!cancelled) {
          setCompiledSkillNames(new Set((res.skillIndex ?? []).map((s) => s.name)));
        }
      })
      .catch(() => {
        if (!cancelled) setCompiledSkillNames(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hubUrl, activeBotId, enabledSkillsKey, skillPacksKey]);

  const isSkillEnabledForBot = useCallback(
    (node: KnowledgeFileNode): boolean => {
      if (!activeBotId) return false;
      const slug = extractSkillSlugFromNode(node);
      if (!slug) return false;
      if (compiledSkillNames !== null) {
        return compiledSkillNames.has(slug);
      }
      const explicitSkills = enabledSkills ?? [];
      const explicitPacks = skillPacks ?? [];
      if ((explicitSkills.length === 0 && explicitPacks.length === 0) || explicitSkills.includes("*")) {
        return true;
      }
      return explicitSkills.includes(slug);
    },
    [activeBotId, compiledSkillNames, enabledSkills, skillPacks],
  );

  // Guard direct botId / global-mode prop transitions if mounted without a changing key while dirty,
  // and automatically re-sync to parent `botId` once a deferred dirty draft is saved or reverted.
  useEffect(() => {
    if (botId === activeBotId) {
      lastPromptedBotIdRef.current = undefined;
      return;
    }
    if (!hasUnsavedChanges) {
      lastPromptedBotIdRef.current = undefined;
      setActiveBotId(botId);
      setSelectedPath("");
      return;
    }
    if (lastPromptedBotIdRef.current === botId) {
      return;
    }
    lastPromptedBotIdRef.current = botId;
    const seq = ++botSwitchPromptSeqRef.current;
    void confirm({
      title: "放弃未保存的知识库修改？",
      description: memoryDirty
        ? "当前现态记忆卡仍有未提交的修改，切换 Bot 或编辑模式后这些编辑将被清空。"
        : "当前知识文件仍有未提交的修改，切换 Bot 或编辑模式后这些编辑将被清空。",
      detail: selectedPathRef.current || undefined,
      confirmLabel: "放弃修改并切换",
      cancelLabel: "留在当前页",
      variant: "danger",
    }).then((ok) => {
      if (seq !== botSwitchPromptSeqRef.current) return;
      if (ok) {
        lastPromptedBotIdRef.current = undefined;
        setMemoryDirty(false);
        setActiveBotId(botId);
        setSelectedPath("");
      }
    });
  }, [botId, activeBotId, hasUnsavedChanges, memoryDirty, confirm]);

  const handleSwitchWorkspaceMode = useCallback(
    async (nextMode: KnowledgeWorkspaceMode) => {
      if (nextMode === workspaceMode) return;
      if (workspaceMode === "memory" && memoryDirty) {
        const ok = await confirm({
          title: "放弃未保存的现态记忆修改？",
          description: "现态记忆编辑器中仍有未提交的修改，切换工作区视图后这些编辑将被清空。",
          confirmLabel: "放弃修改并切换",
          cancelLabel: "留在当前页",
          variant: "danger",
        });
        if (!ok) return;
        setMemoryDirty(false);
      }
      setWorkspaceMode(nextMode);
    },
    [workspaceMode, memoryDirty, confirm],
  );

  const canSave = Boolean(
    !saving &&
      !loadingFile &&
      fileMeta &&
      !isReadOnly &&
      selectedPath &&
      isDirty &&
      (!isEditingGlobalFile || confirmGlobalChecked),
  );

  // Track responsive container width cleanly (works inside Settings, BotHub, and mobile viewports)
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setContainerWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const loadTree = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++treeSeqRef.current;
      if (!opts?.silent) {
        setTreeLoading(true);
      }
      try {
        const endpoint = activeBotId
          ? `/api/v1/bots/${encodeURIComponent(activeBotId)}/knowledge/tree`
          : "/api/v1/knowledge/tree";
        const res = await hubFetch<KnowledgeTreeResponse>(hubUrl, endpoint);
        if (seq !== treeSeqRef.current) return;
        setTree(res);
        setSelectedPath((prev) => {
          const allPaths = [
            ...res.files.map((f) => f.path),
            ...res.globalFiles.map((f) => f.path),
            ...(res.externalSkills ?? []).map((f) => f.path),
          ];
          if (prev && allPaths.includes(prev)) return prev;
          return isGlobalMode
            ? res.globalFiles[0]?.path ?? res.externalSkills?.[0]?.path ?? ""
            : res.files[0]?.path ?? res.globalFiles[0]?.path ?? res.externalSkills?.[0]?.path ?? "";
        });
      } catch (err) {
        if (seq !== treeSeqRef.current) return;
        setErrorBanner(err instanceof Error ? err.message : "加载知识目录失败");
      } finally {
        if (seq === treeSeqRef.current && !opts?.silent) {
          setTreeLoading(false);
        }
      }
    },
    [hubUrl, activeBotId, isGlobalMode],
  );

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  const loadFile = useCallback(
    async (relPath: string) => {
      if (!relPath) {
        setFileMeta(null);
        setContent("");
        setSavedContent("");
        return;
      }
      const seq = ++loadSeqRef.current;
      // Clear stale metadata immediately to prevent blank-overwrite during loading (P0-07)
      setLoadingFile(true);
      setFileMeta(null);
      setContent("");
      setSavedContent("");
      setErrorBanner(null);
      setConfirmGlobalChecked(false);
      try {
        const endpoint = activeBotId
          ? `/api/v1/bots/${encodeURIComponent(activeBotId)}/knowledge/file?path=${encodeURIComponent(relPath)}`
          : `/api/v1/knowledge/file?path=${encodeURIComponent(relPath)}`;
        const res = await hubFetch<KnowledgeFileReadResult>(hubUrl, endpoint);
        if (seq !== loadSeqRef.current) return;
        setFileMeta(res);
        setContent(res.content);
        setSavedContent(res.content);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setErrorBanner(err instanceof Error ? err.message : "读取文件失败");
      } finally {
        if (seq === loadSeqRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [hubUrl, activeBotId],
  );

  useEffect(() => {
    if (selectedPath) {
      void loadFile(selectedPath);
    } else {
      setFileMeta(null);
      setContent("");
      setSavedContent("");
    }
  }, [selectedPath, loadFile]);

  const handleSelectPath = useCallback(
    async (nextPath: string) => {
      if (!nextPath || nextPath === selectedPath) return;
      if (isDirty) {
        const ok = await confirm({
          title: "放弃未保存的修改？",
          description: "当前知识文件仍有未提交的修改，切换文件后这些编辑将被清空。",
          detail: selectedPath,
          confirmLabel: "放弃修改并切换",
          cancelLabel: "留在当前页",
          variant: "danger",
        });
        if (!ok) return;
      }
      setWorkspaceMode("files");
      setSelectedPath(nextPath);
    },
    [selectedPath, isDirty, confirm],
  );

  const handleOpenNewSkill = useCallback(async () => {
    if (isDirty) {
      const ok = await confirm({
        title: "放弃未保存的修改并新建 Skill？",
        description: "当前知识文件仍有未提交的修改，新建并打开 Skill 后这些编辑将被清空。",
        detail: selectedPath,
        confirmLabel: "放弃修改并切换",
        cancelLabel: "留在当前页",
        variant: "danger",
      });
      if (!ok) return;
    }
    setNewSkillOpen(true);
  }, [isDirty, selectedPath, confirm]);

  const handleSave = useCallback(async () => {
    if (!canSave) {
      if (!loadingFile && fileMeta && isEditingGlobalFile && !confirmGlobalChecked && isDirty) {
        setErrorBanner("保存全局知识文件前，请先勾选下方“我已确认修改全局规则”复选框。");
      }
      return;
    }
    const savedPath = selectedPath;
    const savedText = content;
    const seqAtSave = loadSeqRef.current;
    setSaving(true);
    setErrorBanner(null);
    try {
      const endpoint = activeBotId
        ? `/api/v1/bots/${encodeURIComponent(activeBotId)}/knowledge/file`
        : "/api/v1/knowledge/file";
      const res = await hubFetch<KnowledgeFileWriteResult>(hubUrl, endpoint, {
        method: "PUT",
        body: JSON.stringify({
          path: savedPath,
          content: savedText,
          confirmGlobal: isEditingGlobalFile ? confirmGlobalChecked : undefined,
        }),
      });
      // Update clean baseline & fileMeta IN PLACE without clearing `content` or calling `loadFile`
      // so CodeMirror scroll position and cursor line stay 100% still (PR-C-5),
      // strictly guarded against stale async saves after file/bot switch.
      if (seqAtSave === loadSeqRef.current && selectedPathRef.current === savedPath) {
        setSavedContent(savedText);
        if (isEditingGlobalFile) {
          setConfirmGlobalChecked(false);
        }
        setFileMeta((prev) => {
          if (!prev || prev.path !== savedPath) return prev;
          const optimisticCommit: KnowledgeCommitSummary | null =
            res.changed && res.commitOid
              ? {
                  oid: res.commitOid,
                  shortOid: res.commitOid.slice(0, 7),
                  subject: `Update ${savedPath}`,
                  authoredAt: new Date().toISOString(),
                }
              : null;
          const nextCommits =
            optimisticCommit && !prev.commits.some((c) => c.oid === optimisticCommit.oid)
              ? [optimisticCommit, ...prev.commits].slice(0, 8)
              : prev.commits;
          return {
            ...prev,
            exists: true,
            commits: nextCommits,
          };
        });
      }
      toast.success(
        res.changed
          ? `已保存并自动提交 Git (${res.commitOid.slice(0, 7)})，下一轮立即生效`
          : "文件内容无变化",
      );
      if (botId === activeBotId) {
        // Silently sync sidebar budgets & exact Git commit subjects without disturbing editor state
        void loadTree({ silent: true });
        if (res.changed) {
          const readEndpoint = activeBotId
            ? `/api/v1/bots/${encodeURIComponent(activeBotId)}/knowledge/file?path=${encodeURIComponent(savedPath)}`
            : `/api/v1/knowledge/file?path=${encodeURIComponent(savedPath)}`;
          void hubFetch<KnowledgeFileReadResult>(hubUrl, readEndpoint)
            .then((fresh) => {
              if (seqAtSave !== loadSeqRef.current || selectedPathRef.current !== savedPath) return;
              setFileMeta((prev) =>
                prev && prev.path === savedPath
                  ? {
                      ...prev,
                      exists: fresh.exists,
                      editable: fresh.editable,
                      deletable: fresh.deletable,
                      commits: fresh.commits,
                    }
                  : prev,
              );
            })
            .catch(() => undefined);
        }
      }
    } catch (err) {
      // Secret Guard & validation errors display cleanly in the top banner ONLY (P2-6)
      const msg =
        err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "保存失败";
      setErrorBanner(msg);
    } finally {
      setSaving(false);
    }
  }, [
    canSave,
    loadingFile,
    fileMeta,
    isEditingGlobalFile,
    confirmGlobalChecked,
    isDirty,
    botId,
    activeBotId,
    hubUrl,
    selectedPath,
    content,
    loadTree,
  ]);

  // Cmd/Ctrl+S keyboard shortcut inside file editor (strictly gated by workspaceMode === "files" and canSave)
  useEffect(() => {
    if (workspaceMode !== "files") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (canSave) {
          void handleSave();
        } else if (!loadingFile && fileMeta && isEditingGlobalFile && !confirmGlobalChecked && isDirty) {
          setErrorBanner("保存全局知识文件前，请先勾选下方“我已确认修改全局规则”复选框。");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [workspaceMode, canSave, handleSave, loadingFile, fileMeta, isEditingGlobalFile, confirmGlobalChecked, isDirty]);

  const trimmedSkillSlug = newSkillName.trim();
  const skillSlugValid = SKILL_SLUG_RE.test(trimmedSkillSlug);
  const canResolveSkillPath = !activeBotId || Boolean(tree?.botSlug);
  const targetSkillRel = useMemo(() => {
    if (!trimmedSkillSlug || !canResolveSkillPath) return "";
    return activeBotId && tree?.botSlug
      ? `bots/${tree.botSlug}/skills/${trimmedSkillSlug}/SKILL.md`
      : `global/skills/${trimmedSkillSlug}/SKILL.md`;
  }, [trimmedSkillSlug, canResolveSkillPath, activeBotId, tree?.botSlug]);

  const duplicateSkillExists = useMemo(() => {
    if (!skillSlugValid || !targetSkillRel || !tree) return false;
    const allKnown = [...(tree.files ?? []), ...(tree.globalFiles ?? [])];
    return allKnown.some((f) => f.exists && f.path === targetSkillRel);
  }, [skillSlugValid, targetSkillRel, tree]);

  const skillSlugError =
    trimmedSkillSlug.length > 0 && !skillSlugValid
      ? "名称必须以小写字母或数字开头，仅允许小写字母、数字、下划线(_)与连字符(-)，长度 1~64"
      : null;

  async function handleCreateSkill(e: React.FormEvent) {
    e.preventDefault();
    if (creatingSkill || createSkillIme.isRecentlyComposing()) return;
    if (!skillSlugValid) {
      return;
    }
    if (!canResolveSkillPath || !targetSkillRel) {
      setCreateSkillError("正在加载 Bot 知识目录信息，请稍候再试。");
      return;
    }
    if (duplicateSkillExists) {
      setCreateSkillError(`Skill "${trimmedSkillSlug}" 已存在 (${targetSkillRel})，请更换名称或直接在左侧列表中编辑。`);
      return;
    }
    const safeName = trimmedSkillSlug;
    const targetRel = targetSkillRel;
    const safeDescriptionYaml = JSON.stringify(newSkillDesc.trim() || `${safeName} skill instructions`);
    const starter = `---\nname: ${safeName}\ndescription: ${safeDescriptionYaml}\n---\n\n# ${safeName}\n\n## 使用时机\n\n- 描述何时加载此技能\n\n## 执行步骤\n\n1. \n`;
    setCreateSkillError(null);
    setCreatingSkill(true);
    try {
      const endpoint = activeBotId
        ? `/api/v1/bots/${encodeURIComponent(activeBotId)}/knowledge/file`
        : "/api/v1/knowledge/file";
      await hubFetch(hubUrl, endpoint, {
        method: "PUT",
        body: JSON.stringify({
          path: targetRel,
          content: starter,
          confirmGlobal: !activeBotId ? true : undefined,
        }),
      });
      setNewSkillOpen(false);
      setNewSkillName("");
      setNewSkillDesc("");
      setCreateSkillError(null);
      await loadTree();
      setSelectedPath(targetRel);
      toast.success(`已创建技能 ${safeName}`);
    } catch (err) {
      const msg = err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "创建 Skill 失败";
      setCreateSkillError(msg);
      setErrorBanner(msg);
    } finally {
      setCreatingSkill(false);
    }
  }

  async function handleDeleteCurrent() {
    if (!fileMeta?.deletable || !selectedPath || isReadOnly) return;
    const ok = await confirm({
      title: "删除知识文件",
      description: "确定删除该知识文件？该操作会自动生成一条 Git 提交，可随时从提交历史一键还原。",
      detail: selectedPath,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      const endpoint = activeBotId
        ? `/api/v1/bots/${encodeURIComponent(activeBotId)}/knowledge/file?path=${encodeURIComponent(selectedPath)}${isEditingGlobalFile ? "&confirmGlobal=true" : ""}`
        : `/api/v1/knowledge/file?path=${encodeURIComponent(selectedPath)}&confirmGlobal=true`;
      await hubFetch(hubUrl, endpoint, { method: "DELETE" });
      toast.success(`已删除 ${selectedPath}`);
      setFileMeta(null);
      setContent("");
      setSavedContent("");
      setSelectedPath("");
      await loadTree();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "删除失败");
    }
  }

  async function handleRevertCommit(commit: KnowledgeCommitSummary) {
    const ok = await confirm({
      title: "还原历史 Git 提交",
      description: `确定一键还原提交 ${commit.shortOid}？系统将生成一条新的 revert 提交，下一轮对话立即生效。`,
      detail: `${commit.shortOid} · ${commit.subject}`,
      confirmLabel: "确认还原",
      variant: "danger",
    });
    if (!ok) return;
    try {
      const res = await hubFetch<{ commitOid?: string; newCommitSha?: string }>(
        hubUrl,
        "/api/v1/knowledge/revert",
        {
          method: "POST",
          body: JSON.stringify({ sha: commit.oid, commitOid: commit.oid }),
        },
      );
      const newSha = res.newCommitSha ?? res.commitOid ?? "";
      toast.success(`已还原并生成新提交 ${newSha.slice(0, 7)}`);
      await loadTree();
      if (selectedPath) await loadFile(selectedPath);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "还原失败");
    }
  }

  const cmExtensions = useMemo(() => {
    const exts = [markdown(), cmBaseTheme];
    if (theme === "light") {
      exts.push(markdownLightHighlighter);
    }
    if (wrapLines) {
      exts.push(EditorView.lineWrapping);
    }
    return exts;
  }, [wrapLines, theme]);

  const byteCount = useMemo(() => new TextEncoder().encode(content).length, [content]);

  // Live INVARIANTS.md budget (条数/30 · 字节/4096B)
  const invariantsBudgetInfo = useMemo(() => {
    if (fileMeta?.kind !== "invariants" && !selectedPath.endsWith("INVARIANTS.md")) {
      return null;
    }
    const serverBudget =
      fileMeta?.scope === "global" ? tree?.globalInvariantsBudget : tree?.invariantsBudget;
    const maxLines = serverBudget?.maxLines ?? 30;
    const maxBytes = serverBudget?.maxBytes ?? 4096;
    const liveRules = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#")).length;
    const lineCount = fileMeta ? liveRules : serverBudget?.lineCount ?? 0;
    const bytes = fileMeta ? byteCount : serverBudget?.byteSize ?? 0;
    const overLimit = lineCount > maxLines || bytes > maxBytes;
    const nearLimit = !overLimit && (lineCount >= Math.floor(maxLines * 0.8) || bytes >= Math.floor(maxBytes * 0.8));
    return { lineCount, maxLines, byteSize: bytes, maxBytes, overLimit, nearLimit };
  }, [fileMeta, selectedPath, tree?.invariantsBudget, tree?.globalInvariantsBudget, content, byteCount]);

  const externalSkills = tree?.externalSkills ?? [];
  const enabledExternalCount = useMemo(
    () => (activeBotId ? externalSkills.filter((f) => isSkillEnabledForBot(f)).length : 0),
    [activeBotId, externalSkills, isSkillEnabledForBot],
  );
  const showExternalSkillsList =
    extSkillsExpanded ||
    extSkillQuery.trim().length > 0 ||
    externalSkills.some((f) => f.path === selectedPath);
  const filteredExternalSkills = useMemo(() => {
    const q = extSkillQuery.trim().toLowerCase();
    if (!q) return externalSkills;
    return externalSkills.filter((f) => {
      const slug = extractSkillSlugFromNode(f)?.toLowerCase() ?? "";
      return (
        f.name.toLowerCase().includes(q) ||
        f.path.toLowerCase().includes(q) ||
        slug.includes(q) ||
        (f.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [externalSkills, extSkillQuery]);

  const selectedExternalEnabled = useMemo(() => {
    if (!activeBotId || !selectedPath) return false;
    const matched = externalSkills.find((f) => f.path === selectedPath);
    return matched ? isSkillEnabledForBot(matched) : false;
  }, [activeBotId, selectedPath, externalSkills, isSkillEnabledForBot]);

  const renderTreeItem = (node: KnowledgeFileNode) => {
    const active = node.path === selectedPath;
    const isExt = node.scope === "external";
    const enabledForBot = isExt && isSkillEnabledForBot(node);
    return (
      <button
        key={node.path}
        type="button"
        onClick={() => void handleSelectPath(node.path)}
        title={
          [
            node.description ? `${node.name} — ${node.description}` : node.path,
            enabledForBot ? "当前 Bot 已启用" : "",
          ]
            .filter(Boolean)
            .join(" · ")
        }
        style={{
          width: "100%",
          border: "none",
          background: active ? "var(--bg-active)" : "transparent",
          color: active ? "var(--accent-primary)" : "var(--text-primary)",
          borderRadius: "var(--radius-sm)",
          padding: "5px 8px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          cursor: "pointer",
          fontSize: 12.5,
          textAlign: "left",
          fontWeight: active ? 600 : 400,
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          {isExt ? (
            <BookMarked size={12} style={{ flexShrink: 0, color: enabledForBot ? "var(--accent-teal)" : "var(--text-muted)" }} />
          ) : node.scope === "global" ? (
            <Lock size={12} style={{ flexShrink: 0 }} />
          ) : (
            <FileText size={13} style={{ flexShrink: 0 }} />
          )}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {node.name}
          </span>
        </span>
        {isExt ? (
          enabledForBot ? (
            <span
              className="v2-skill-enabled-dot"
              title="当前 Bot 已启用"
              aria-label="当前 Bot 已启用"
            />
          ) : (
            <span style={{ fontSize: 10, color: "var(--text-faint)", flexShrink: 0 }}>只读</span>
          )
        ) : !node.exists ? (
          <span style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}>未建</span>
        ) : null}
      </button>
    );
  };

  return (
    <div
      ref={rootRef}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        border: "1px solid var(--border-hairline)",
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
        background: "var(--bg-surface)",
      }}
    >
      {/* Top-Level Workspace Mode Switcher: Files · Memory · History & Doctor */}
      <div
        data-testid="knowledge-workspace-tabs"
        style={{
          padding: "7px 12px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div className="nous-segmented" role="tablist" aria-label="知识库工作区视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={workspaceMode === "files"}
            data-active={workspaceMode === "files"}
            data-testid="knowledge-mode-files"
            className="nous-segmented-item"
            onClick={() => void handleSwitchWorkspaceMode("files")}
            style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
          >
            <FileText size={12} />
            <span>{isNarrow ? "文件" : "文件 (SOUL / Invariants / Skills)"}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={workspaceMode === "memory"}
            data-active={workspaceMode === "memory"}
            data-testid="knowledge-mode-memory"
            className="nous-segmented-item"
            onClick={() => void handleSwitchWorkspaceMode("memory")}
            style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
          >
            <Brain size={12} />
            <span>{isNarrow ? "现态记忆" : "现态记忆 (Memory)"}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={workspaceMode === "history"}
            data-active={workspaceMode === "history"}
            data-testid="knowledge-history-doctor-toggle"
            className="nous-segmented-item"
            onClick={() => void handleSwitchWorkspaceMode(workspaceMode === "history" ? "files" : "history")}
            style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            title="查看知识库 Git 版本历史、差异对比、安全回滚与新鲜度体检"
          >
            <History size={12} />
            <span>版本历史与体检</span>
          </button>
        </div>

        {onOpenPromptPreview && !isGlobalMode && (
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={onOpenPromptPreview}
            title="预览最终注入模型的编译后完整 System Prompt (L1 + L2 + L3)"
          >
            <FileCode2 size={12} />
            <span>编译后 Prompt</span>
          </button>
        )}
      </div>

      {workspaceMode === "memory" ? (
        <MemoryCardsPanel
          key={activeBotId ?? "global"}
          hubUrl={hubUrl}
          botId={activeBotId}
          theme={theme}
          initialFocusCard={memoryFocusCard}
          onDirtyChange={setMemoryDirty}
          onMutated={() => void loadTree({ silent: true })}
        />
      ) : workspaceMode === "history" ? (
        <KnowledgeHistoryAndDoctorPanel
          hubUrl={hubUrl}
          theme={theme}
          activeFilePath={selectedPath || undefined}
          onMutated={() => {
            void loadTree({ silent: true });
            if (selectedPathRef.current && !isDirtyRef.current) {
              void loadFile(selectedPathRef.current);
            }
          }}
          onNavigateToMemoryCard={(target) => {
            setMemoryFocusCard(target);
            setWorkspaceMode("memory");
          }}
          onNavigateToMemory={() => setWorkspaceMode("memory")}
          onClose={() => setWorkspaceMode("files")}
        />
      ) : (
        <div
          style={{
            display: "flex",
            flexDirection: isNarrow ? "column" : "row",
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
          }}
        >
      {/* Mobile / Narrow (<640px) Top File Picker Bar */}
      {isNarrow ? (
        <div
          style={{
            padding: "8px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-sidebar)",
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
          }}
        >
          <select
            aria-label="选择知识文件"
            className="ui-select mono"
            style={{ flex: 1, minWidth: 0, padding: "5px 8px", fontSize: 12 }}
            value={selectedPath}
            onChange={(e) => void handleSelectPath(e.target.value)}
          >
            {!isGlobalMode && (tree?.files ?? []).length > 0 && (
              <optgroup label="Bot 专属知识">
                {(tree?.files ?? []).map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.name}
                    {!f.exists ? " (未建)" : ""}
                  </option>
                ))}
              </optgroup>
            )}
            {(tree?.globalFiles ?? []).length > 0 && (
              <optgroup label="全局共享规则">
                {(tree?.globalFiles ?? []).map((f) => (
                  <option key={f.path} value={f.path}>
                    [全局] {f.name}
                  </option>
                ))}
              </optgroup>
            )}
            {externalSkills.length > 0 && (
              <optgroup label="外部共享技能 (只读)">
                {externalSkills.map((f) => (
                  <option key={f.path} value={f.path}>
                    [外部只读{isSkillEnabledForBot(f) ? " · 当前 Bot 已启用" : ""}] {f.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={() => void handleOpenNewSkill()}
            title="新建 Skill"
            style={{ flexShrink: 0 }}
          >
            <Plus size={12} />
            <span>Skill</span>
          </button>
        </div>
      ) : (
        /* Desktop Left File Tree */
        <aside
          style={{
            width: 236,
            flexShrink: 0,
            borderRight: "1px solid var(--border-hairline)",
            background: "var(--bg-sidebar)",
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 12,
            overflowY: "auto",
          }}
        >
          {treeLoading && !tree ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 4 }}>
              <div className="nous-skeleton" style={{ height: 14, width: "60%" }} />
              <div className="nous-skeleton" style={{ height: 26, width: "100%" }} />
              <div className="nous-skeleton" style={{ height: 26, width: "92%" }} />
              <div className="nous-skeleton" style={{ height: 26, width: "85%" }} />
            </div>
          ) : (
            <>
              {!isGlobalMode && (
                <div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "0 4px 6px",
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      textTransform: "uppercase",
                    }}
                  >
                    <span>本 Bot 专属知识</span>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => void handleOpenNewSkill()}
                      title="新建 Bot 专属 Skill"
                    >
                      <Plus size={12} />
                      <span>Skill</span>
                    </button>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    {(tree?.files ?? []).map(renderTreeItem)}
                  </div>
                </div>
              )}

              <div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "0 4px 6px",
                    fontSize: 11,
                    fontWeight: 600,
                    color: "var(--text-muted)",
                    textTransform: "uppercase",
                  }}
                >
                  <span>全局共享规则</span>
                  {isGlobalMode && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => void handleOpenNewSkill()}
                      title="新建全局共享 Skill"
                    >
                      <Plus size={12} />
                      <span>Skill</span>
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {(tree?.globalFiles ?? []).map(renderTreeItem)}
                </div>
              </div>

              {externalSkills.length > 0 && (
                <div
                  data-testid="external-skills-group"
                  style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 10 }}
                >
                  <button
                    type="button"
                    className="v2-knowledge-group-toggle"
                    data-testid="external-skills-toggle"
                    aria-expanded={showExternalSkillsList}
                    onClick={() => setExtSkillsExpanded((v) => !v)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {showExternalSkillsList ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span>外部共享技能 (只读)</span>
                    </span>
                    <span className="mono" style={{ fontSize: 10.5 }}>
                      {enabledExternalCount > 0
                        ? `${enabledExternalCount}/${externalSkills.length}`
                        : externalSkills.length}
                    </span>
                  </button>

                  {showExternalSkillsList && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ position: "relative", marginBottom: 6 }}>
                        <Search
                          size={12}
                          style={{
                            position: "absolute",
                            left: 8,
                            top: "50%",
                            transform: "translateY(-50%)",
                            color: "var(--text-faint)",
                            pointerEvents: "none",
                          }}
                        />
                        <input
                          type="search"
                          aria-label="搜索外部共享技能文件名"
                          className="ui-input"
                          style={{
                            fontSize: 11.5,
                            padding: "4px 24px 4px 24px",
                            height: 27,
                          }}
                          placeholder="按文件名搜索技能..."
                          value={extSkillQuery}
                          onChange={(e) => setExtSkillQuery(e.target.value)}
                        />
                        {extSkillQuery && (
                          <button
                            type="button"
                            aria-label="清空技能搜索"
                            onClick={() => setExtSkillQuery("")}
                            style={{
                              position: "absolute",
                              right: 4,
                              top: "50%",
                              transform: "translateY(-50%)",
                              border: "none",
                              background: "transparent",
                              color: "var(--text-faint)",
                              cursor: "pointer",
                              padding: 2,
                              display: "inline-flex",
                            }}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        {filteredExternalSkills.length > 0 ? (
                          filteredExternalSkills.map(renderTreeItem)
                        ) : (
                          <div style={{ fontSize: 11.5, color: "var(--text-faint)", padding: "6px 8px" }}>
                            未匹配到外部技能
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </aside>
      )}

      {/* Right CodeMirror 6 Editor & History */}
      <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {/* Toolbar */}
        <div
          style={{
            padding: "7px 12px",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
            {!isNarrow && (
              <span
                className="mono"
                title={selectedPath}
                style={{
                  fontSize: 12.5,
                  fontWeight: 600,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 260,
                }}
              >
                {selectedPath || "请选择文件"}
              </span>
            )}
            {isDirty && <span className="ui-badge ui-badge-warn">未保存</span>}
            {isEditingGlobalFile && <span className="ui-badge ui-badge-danger">全局生效</span>}
            {isReadOnly && <span className="ui-badge">只读</span>}
            {selectedExternalEnabled && (
              <span className="ui-badge ui-badge-ok">
                <CheckCircle2 size={10} />
                <span>当前 Bot 已启用</span>
              </span>
            )}
            {invariantsBudgetInfo ? (
              <span
                className={`ui-badge mono ${
                  invariantsBudgetInfo.overLimit
                    ? "ui-badge-danger"
                    : invariantsBudgetInfo.nearLimit
                      ? "ui-badge-warn"
                      : ""
                }`}
                title="INVARIANTS.md 硬约束预算上限：30 条 / 4096 字节"
              >
                {invariantsBudgetInfo.lineCount}/{invariantsBudgetInfo.maxLines} 条 ·{" "}
                {invariantsBudgetInfo.byteSize}/{invariantsBudgetInfo.maxBytes}B
              </span>
            ) : (
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {byteCount} B
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${wrapLines ? "ui-btn-ok" : ""}`}
              onClick={() => setWrapLines((v) => !v)}
              title={wrapLines ? "关闭自动换行" : "开启自动换行"}
            >
              <WrapText size={12} />
              {!isNarrow && <span>自动换行</span>}
            </button>

            {canSplit && (
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${effectiveViewMode === "split" ? "ui-btn-selected" : "ui-btn-subtle"}`}
                onClick={() => setViewMode((m) => (m === "split" ? "edit" : "split"))}
                title="编辑与 Markdown 分屏实时预览"
              >
                <Columns2 size={12} />
                <span>分屏</span>
              </button>
            )}

            <button
              type="button"
              className={`ui-btn ui-btn-xs ${effectiveViewMode === "preview" ? "ui-btn-selected" : "ui-btn-subtle"}`}
              onClick={() => setViewMode((m) => (m === "preview" ? "edit" : "preview"))}
            >
              <Eye size={12} />
              <span>{effectiveViewMode === "preview" ? "返回编辑" : "预览"}</span>
            </button>

            {!isReadOnly && fileMeta?.deletable && fileMeta.exists && (
              <button
                type="button"
                className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                onClick={() => void handleDeleteCurrent()}
              >
                <Trash2 size={12} />
                {!isNarrow && <span>删除</span>}
              </button>
            )}

            {!isReadOnly && (
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={!canSave}
                onClick={() => void handleSave()}
                title={`保存并自动 Git Commit (${formatShortcut("S")})`}
              >
                <Save size={12} />
                <span>{saving ? "提交中..." : "保存并提交"}</span>
              </button>
            )}
          </div>
        </div>

        {/* Secret Guard / Validation Alert (top banner ONLY — no duplicate toast) */}
        {errorBanner && (
          <div
            role="alert"
            style={{
              padding: "9px 12px",
              background: "var(--status-danger-bg)",
              color: "var(--status-danger)",
              fontSize: 12.5,
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexShrink: 0,
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <ShieldAlert size={15} style={{ flexShrink: 0 }} />
              <span style={{ wordBreak: "break-word" }}>{errorBanner}</span>
            </span>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setErrorBanner(null)}
              aria-label="关闭错误提示"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* Read-only notice for External Shared Skills */}
        {isReadOnly && !loadingFile && (
          <div
            style={{
              padding: "7px 12px",
              background: "var(--accent-teal-soft)",
              color: "var(--accent-teal)",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
              fontSize: 12,
              flexShrink: 0,
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <BookMarked size={13} style={{ flexShrink: 0 }} />
              <span>此文件来自宿主外部共享技能目录（只读展示，不支持在线修改或删除）。</span>
            </span>
            {selectedExternalEnabled && (
              <span className="ui-badge ui-badge-ok">
                <CheckCircle2 size={10} />
                <span>当前 Bot 已启用</span>
              </span>
            )}
          </div>
        )}

        {/* Double-confirmation guard for Global files */}
        {isEditingGlobalFile && !loadingFile && (
          <div
            style={{
              padding: "8px 12px",
              background: "var(--status-warn-bg)",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              fontSize: 12,
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                color: "var(--status-warn)",
                fontWeight: 500,
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>此文件属于全局知识层，保存后将立即注入所有 Bot 的系统提示词。</span>
            </span>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              <input
                type="checkbox"
                checked={confirmGlobalChecked}
                onChange={(e) => setConfirmGlobalChecked(e.target.checked)}
              />
              <span>我已确认修改全局规则</span>
            </label>
          </div>
        )}

        {/* Editor & Live Preview Area */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            display: "flex",
            position: "relative",
          }}
        >
          {loadingFile ? (
            <div style={{ padding: 20, width: "100%", display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="nous-skeleton" style={{ height: 18, width: "42%" }} />
              <div className="nous-skeleton" style={{ height: 14, width: "92%" }} />
              <div className="nous-skeleton" style={{ height: 14, width: "86%" }} />
              <div className="nous-skeleton" style={{ height: 14, width: "74%" }} />
              <div className="nous-skeleton" style={{ height: 14, width: "88%" }} />
            </div>
          ) : (
            <>
              <div
                className="nous-cm-wrap"
                style={{
                  display: effectiveViewMode === "preview" ? "none" : "block",
                  flex: 1,
                  minWidth: 0,
                  height: "100%",
                }}
              >
                <CodeMirror
                  value={content}
                  height="100%"
                  extensions={cmExtensions}
                  theme={theme === "dark" ? oneDark : cmLightTheme}
                  readOnly={isReadOnly}
                  editable={!isReadOnly}
                  onChange={(val) => {
                    if (!isReadOnly) setContent(val);
                  }}
                  basicSetup={{
                    lineNumbers: true,
                    foldGutter: true,
                    highlightActiveLine: !isReadOnly,
                    syntaxHighlighting: theme === "dark",
                  }}
                />
              </div>

              {(effectiveViewMode === "preview" || effectiveViewMode === "split") && (
                <div
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: "100%",
                    overflowY: "auto",
                    padding: 18,
                    borderLeft:
                      effectiveViewMode === "split" ? "1px solid var(--border-hairline)" : undefined,
                    background: "var(--bg-canvas)",
                  }}
                >
                  <MarkdownRenderer
                    content={content || "_暂无内容_"}
                    eventId={`preview_${selectedPath}`}
                    theme={theme}
                  />
                </div>
              )}
            </>
          )}
        </div>

        {/* Default-Collapsed Single-Line Git Commit History Footer — maximizes CodeMirror vertical height (PR-C-5) */}
        {!isReadOnly && (
          <div
            style={{
              borderTop: "1px solid var(--border-hairline)",
              background: "var(--bg-sidebar)",
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              aria-expanded={commitsExpanded}
              onClick={() => setCommitsExpanded((v) => !v)}
              style={{
                width: "100%",
                border: "none",
                background: "transparent",
                padding: "6px 12px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 11.5,
                color: "var(--text-muted)",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                {commitsExpanded ? (
                  <ChevronDown size={13} style={{ flexShrink: 0 }} />
                ) : (
                  <ChevronUp size={13} style={{ flexShrink: 0 }} />
                )}
                <History size={12} style={{ flexShrink: 0 }} />
                <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>
                  最近 Git 提交 · Secret Guard
                </span>
                <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)", whiteSpace: "nowrap" }}>
                  ({fileMeta?.commits?.length ?? 0} 条)
                </span>
                {!commitsExpanded && fileMeta?.commits?.[0] && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: "var(--text-faint)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    · {fileMeta.commits[0].shortOid} {formatCommitTime(fileMeta.commits[0].authoredAt)}
                  </span>
                )}
              </span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                <Sparkles size={11} /> 下一轮自动生效
              </span>
            </button>

            {commitsExpanded && (
              <div
                style={{
                  padding: "4px 12px 9px",
                  maxHeight: 148,
                  overflowY: "auto",
                  borderTop: "1px solid var(--border-hairline)",
                }}
              >
                {fileMeta?.commits && fileMeta.commits.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {fileMeta.commits.map((c) => (
                      <div
                        key={c.oid}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          fontSize: 12,
                        }}
                      >
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            minWidth: 0,
                            overflow: "hidden",
                          }}
                        >
                          <GitCommitHorizontal size={13} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                          <span className="mono" style={{ fontSize: 11, color: "var(--accent-primary)", flexShrink: 0 }}>
                            {c.shortOid}
                          </span>
                          <span
                            title={c.subject}
                            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {c.subject}
                          </span>
                          {c.authoredAt && (
                            <span
                              className="mono"
                              title={c.authoredAt}
                              style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}
                            >
                              · {formatCommitTime(c.authoredAt)}
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => void handleRevertCommit(c)}
                          style={{ flexShrink: 0 }}
                        >
                          <RotateCcw size={11} />
                          <span>还原</span>
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>尚无针对该文件的提交记录</div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
        </div>
      )}

      {/* Create Skill Modal (accessible from top toolbar on both desktop and mobile) */}
      <Dialog.Root
        open={newSkillOpen}
        onOpenChange={(open) => {
          if (!open && creatingSkill) return;
          setNewSkillOpen(open);
          if (!open) {
            setNewSkillName("");
            setNewSkillDesc("");
            setCreateSkillError(null);
          } else {
            setCreateSkillError(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content" style={{ width: "min(440px, calc(100vw - 24px))" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <Dialog.Title style={{ margin: 0, fontSize: 15.5, fontWeight: 650 }}>
                {isGlobalMode ? "新建全局共享 Skill" : "新建 Bot 专属 Skill"}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  aria-label="关闭"
                  disabled={creatingSkill}
                >
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description style={{ margin: "0 0 14px", fontSize: 12.5, color: "var(--text-muted)" }}>
              将自动创建标准 <code className="mono">SKILL.md</code> 模板并提交至本地知识 Git 仓库。
            </Dialog.Description>
            <form onSubmit={(e) => void handleCreateSkill(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {createSkillError && (
                <div
                  role="alert"
                  data-testid="create-skill-error"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--status-danger-bg)",
                    color: "var(--status-danger)",
                    fontSize: 12,
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 6,
                  }}
                >
                  <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{createSkillError}</span>
                </div>
              )}
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  Skill 标识 (slug)
                </label>
                <input
                  autoFocus
                  data-testid="create-skill-slug-input"
                  className="ui-input mono"
                  placeholder="例如：release-checklist"
                  value={newSkillName}
                  {...createSkillIme.compositionProps}
                  onKeyDown={(e) => createSkillIme.blockPostCompositionFormEnter(e)}
                  onChange={(e) => {
                    setNewSkillName(e.target.value);
                    if (createSkillError) setCreateSkillError(null);
                  }}
                />
                {skillSlugError ? (
                  <div style={{ fontSize: 11.5, color: "var(--status-danger)", marginTop: 4 }}>
                    {skillSlugError}
                  </div>
                ) : duplicateSkillExists ? (
                  <div
                    role="alert"
                    data-testid="create-skill-conflict-warning"
                    style={{ fontSize: 11.5, color: "var(--status-danger)", marginTop: 4 }}
                  >
                    Skill "{trimmedSkillSlug}" 已存在，请更换标识或直接在左侧文件树中编辑现有文件。
                  </div>
                ) : !canResolveSkillPath ? (
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                    正在加载 Bot 目录信息，加载完成后可创建。
                  </div>
                ) : (
                  <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 4 }}>
                    规则：<code className="mono">^[a-z0-9][a-z0-9_-]&#123;0,63&#125;$</code>
                  </div>
                )}
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  用途简介
                </label>
                <input
                  data-testid="create-skill-desc-input"
                  className="ui-input"
                  placeholder="一句话描述何时触发该技能..."
                  value={newSkillDesc}
                  {...createSkillIme.compositionProps}
                  onKeyDown={(e) => createSkillIme.blockPostCompositionFormEnter(e)}
                  onChange={(e) => {
                    setNewSkillDesc(e.target.value);
                    if (createSkillError) setCreateSkillError(null);
                  }}
                />
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-sm"
                  disabled={creatingSkill}
                  onClick={() => setNewSkillOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="create-skill-submit-btn"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={creatingSkill || !skillSlugValid || !canResolveSkillPath || duplicateSkillExists}
                >
                  <Plus size={13} />
                  <span>{creatingSkill ? "创建中..." : "创建并打开"}</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
