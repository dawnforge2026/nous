import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bot,
  CheckCircle2,
  Eye,
  FilePlus2,
  FileText,
  FolderGit2,
  GitBranch,
  GitCompare,
  Layers,
  Loader2,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  classifyWorktreeHealth,
  formatByteSize,
  formatCompactNumber,
  formatNodeDisplay,
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  parseWorkstreamTags,
  suggestDocSlug,
  utf8ByteLength,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
  WORKSTREAM_DOC_SLUG_RE,
  WORKSTREAM_STAGE_PRESETS,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionContextMode,
  type SessionSummary,
  type WorkstreamArchivePreview,
  type WorkstreamArchiveResult,
  type WorkstreamDetailResponse,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamRecord,
  type WorkstreamSummary,
  type WorkstreamWorktreeHealth,
  type WorktreeRecord,
} from "../lib/api.js";
import { isTauriDesktop } from "../lib/tauri-bridge.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import { MarkdownRenderer } from "../components/MarkdownRenderer.js";
import type { InspectorTab } from "../components/RightInspector.js";

export type WorkstreamSubTab = "brief" | "sessions" | "worktrees" | "archive";

export interface WorkstreamViewProps {
  hubUrl: string;
  workstreamId: string;
  workstreamSummary?: WorkstreamSummary | null;
  bots: BotSummary[];
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  theme: "light" | "dark";
  onOpenSession: (sessionId: string) => void;
  onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenInspector?: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onDeleted: () => void;
  onRefresh: () => void;
}

interface LiveProjectWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

function sessionStatusMeta(status: string): { dotClass: string; label?: string; badgeClass?: string } {
  if (status === "running" || status === "checkpointing") {
    return { dotClass: "running", label: "执行中", badgeClass: "ui-badge-accent" };
  }
  if (status === "awaiting_approval") {
    return { dotClass: "warn", label: "待审批", badgeClass: "ui-badge-warn" };
  }
  if (status === "failed" || status === "error") {
    return { dotClass: "danger", label: "失败", badgeClass: "ui-badge-danger" };
  }
  if (status === "cancelled") {
    return { dotClass: "offline", label: "已中止" };
  }
  return { dotClass: "offline" };
}

function byteMeterColor(used: number, max: number): string {
  if (used > max) return "var(--status-danger)";
  if (used >= max * 0.85) return "var(--status-warn)";
  return "var(--accent-primary)";
}

export function WorkstreamView({
  hubUrl,
  workstreamId,
  workstreamSummary,
  bots,
  nodes,
  projects,
  theme,
  onOpenSession,
  onOpenBot,
  onOpenProject,
  onOpenInspector,
  onDeleted,
  onRefresh,
}: WorkstreamViewProps) {
  const confirm = useConfirm();

  const [subTab, setSubTab] = useState<WorkstreamSubTab>("brief");
  const [detail, setDetail] = useState<WorkstreamDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Brief & metadata editor state
  const [editTitle, setEditTitle] = useState("");
  const [editCoordinatorBotId, setEditCoordinatorBotId] = useState("");
  const [editTagsText, setEditTagsText] = useState("");
  const [editBriefMd, setEditBriefMd] = useState("");
  const [briefPreviewMode, setBriefPreviewMode] = useState(false);
  const [savingBrief, setSavingBrief] = useState(false);

  // On-demand docs state
  const [selectedDocSlug, setSelectedDocSlug] = useState<string | null>(null);
  const [creatingNewDoc, setCreatingNewDoc] = useState(false);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [docSlugInput, setDocSlugInput] = useState("");
  const [docTitleInput, setDocTitleInput] = useState("");
  const [docContentInput, setDocContentInput] = useState("");
  const [docPreviewMode, setDocPreviewMode] = useState(false);
  const [savingDoc, setSavingDoc] = useState(false);
  const [deletingDocSlug, setDeletingDocSlug] = useState<string | null>(null);

  // Staged sessions tab state
  const [stageFilter, setStageFilter] = useState<string>("__all__");
  const [newSessionFormOpen, setNewSessionFormOpen] = useState(false);
  const [sessBotId, setSessBotId] = useState("");
  const [sessTitle, setSessTitle] = useState("");
  const [sessStageTag, setSessStageTag] = useState("");
  const [sessContextMode, setSessContextMode] = useState<SessionContextMode>("standard");
  const [sessProjectId, setSessProjectId] = useState("");
  const [sessWorktreeMode, setSessWorktreeMode] = useState<"new_worktree" | "existing_worktree" | "main_checkout">(
    "new_worktree",
  );
  const [sessBranch, setSessBranch] = useState("");
  const [sessBaseRef, setSessBaseRef] = useState("");
  const [sessWorktreePath, setSessWorktreePath] = useState("");
  const [liveProjectWorktrees, setLiveProjectWorktrees] = useState<LiveProjectWorktreeEntry[]>([]);
  const [creatingSession, setCreatingSession] = useState(false);
  const projectManuallyPickedRef = useRef(false);

  // Archive preview & live worktree health state
  const [archivePreview, setArchivePreview] = useState<WorkstreamArchivePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [closureSummaryDraft, setClosureSummaryDraft] = useState("");
  const [closureEdited, setClosureEdited] = useState(false);
  const [closeSessions, setCloseSessions] = useState(true);
  const [cancelRunningSessions, setCancelRunningSessions] = useState(false);
  const [selectedRemoveIds, setSelectedRemoveIds] = useState<Set<string>>(new Set());
  const [confirmedForceIds, setConfirmedForceIds] = useState<Set<string>>(new Set());
  const [archiving, setArchiving] = useState(false);
  const [reopenRestoreSessions, setReopenRestoreSessions] = useState(true);
  const [reopening, setReopening] = useState(false);
  const [deletingWorkstream, setDeletingWorkstream] = useState(false);

  const detailReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const docReqSeqRef = useRef(0);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const ws: WorkstreamRecord | null = detail?.workstream ?? workstreamSummary ?? null;
  const isArchived = ws?.status === "archived";
  const coordinatorBot = ws?.coordinatorBotId ? botById.get(ws.coordinatorBotId) ?? null : null;

  const docs = detail?.docs ?? [];
  const sessions = detail?.sessions ?? [];
  const worktrees = detail?.worktrees ?? [];

  const loadDetail = useCallback(async () => {
    const seq = ++detailReqSeqRef.current;
    setLoadingDetail(true);
    setDetailError(null);
    try {
      const res = await hubFetch<WorkstreamDetailResponse>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}`,
      );
      if (seq !== detailReqSeqRef.current) return;
      setDetail(res);
      setEditTitle(res.workstream.title);
      setEditCoordinatorBotId(res.workstream.coordinatorBotId ?? "");
      setEditTagsText((res.workstream.tags ?? []).join(", "));
      setEditBriefMd(res.workstream.briefMd ?? "");
      setSessBotId((prev) => prev || res.workstream.coordinatorBotId || bots[0]?.id || "");
    } catch (err) {
      if (seq !== detailReqSeqRef.current) return;
      setDetailError(err instanceof Error ? err.message : "加载事项详情失败");
    } finally {
      if (seq === detailReqSeqRef.current) {
        setLoadingDetail(false);
      }
    }
  }, [hubUrl, workstreamId, bots]);

  const loadArchivePreview = useCallback(
    async (opts?: { resetClosure?: boolean }) => {
      const seq = ++previewReqSeqRef.current;
      setLoadingPreview(true);
      setPreviewError(null);
      try {
        const res = await hubFetch<WorkstreamArchivePreview>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/archive-preview`,
        );
        if (seq !== previewReqSeqRef.current) return;
        setArchivePreview(res);
        setClosureSummaryDraft((prev) =>
          opts?.resetClosure || (!closureEdited && !prev.trim()) ? res.suggestedClosureSummary : prev,
        );
      } catch (err) {
        if (seq !== previewReqSeqRef.current) return;
        setPreviewError(err instanceof Error ? err.message : "获取归档状态预览失败");
      } finally {
        if (seq === previewReqSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [hubUrl, workstreamId, closureEdited],
  );

  // Reset cleanly on workstream switch
  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    setSubTab("brief");
    setSelectedDocSlug(null);
    setCreatingNewDoc(false);
    setDocSlugInput("");
    setDocTitleInput("");
    setDocContentInput("");
    setDocPreviewMode(false);
    setBriefPreviewMode(false);
    setStageFilter("__all__");
    setNewSessionFormOpen(false);
    setSessTitle("");
    setSessStageTag("");
    setSessContextMode("standard");
    setSessProjectId("");
    setSessWorktreeMode("new_worktree");
    setSessBranch("");
    setSessBaseRef("");
    setSessWorktreePath("");
    projectManuallyPickedRef.current = false;
    setArchivePreview(null);
    setPreviewError(null);
    setClosureSummaryDraft("");
    setClosureEdited(false);
    setCloseSessions(true);
    setCancelRunningSessions(false);
    setSelectedRemoveIds(new Set());
    setConfirmedForceIds(new Set());
    void loadDetail();
  }, [workstreamId]);

  // Auto-load archive preview when entering worktrees or archive tab
  useEffect(() => {
    if (subTab === "archive" && !isArchived && !archivePreview && !loadingPreview) {
      void loadArchivePreview();
    } else if (subTab === "worktrees" && worktrees.length > 0 && !archivePreview && !loadingPreview) {
      void loadArchivePreview();
    }
  }, [subTab, isArchived, archivePreview, loadingPreview, worktrees.length, loadArchivePreview]);

  // Sync default project & baseRef when selecting Bot or Project in the new staged session form
  const selectedSessionProject = useMemo(
    () => (sessProjectId ? projectById.get(sessProjectId) ?? null : null),
    [sessProjectId, projectById],
  );

  useEffect(() => {
    if (selectedSessionProject) {
      setSessBaseRef(selectedSessionProject.defaultBranch || "main");
    } else {
      setSessBaseRef("");
    }
  }, [selectedSessionProject?.id, selectedSessionProject?.defaultBranch]);

  // Load live project worktrees when user picks `existing_worktree` mode
  useEffect(() => {
    if (!newSessionFormOpen || !selectedSessionProject || sessWorktreeMode !== "existing_worktree") {
      setLiveProjectWorktrees([]);
      return;
    }
    const pNode = nodeById.get(selectedSessionProject.nodeId);
    if (!pNode || pNode.status !== "online") {
      setLiveProjectWorktrees([]);
      return;
    }
    let cancelled = false;
    void hubFetch<{ worktrees: LiveProjectWorktreeEntry[] }>(
      hubUrl,
      `/api/v1/nodes/${encodeURIComponent(selectedSessionProject.nodeId)}/worktrees?repoPath=${encodeURIComponent(selectedSessionProject.repoPath)}`,
    )
      .then((res) => {
        if (!cancelled) setLiveProjectWorktrees(res.worktrees ?? []);
      })
      .catch(() => {
        if (!cancelled) setLiveProjectWorktrees([]);
      });
    return () => {
      cancelled = true;
    };
  }, [hubUrl, newSessionFormOpen, selectedSessionProject, sessWorktreeMode, nodeById]);

  const healthByWorktreeId = useMemo(() => {
    const map = new Map<string, WorkstreamWorktreeHealth>();
    for (const item of archivePreview?.worktrees ?? []) {
      map.set(item.worktree.id, item);
    }
    return map;
  }, [archivePreview]);

  // Distinct stage tags for session filtering
  const stageStats = useMemo(() => {
    const counts = new Map<string, number>();
    let untagged = 0;
    for (const s of sessions) {
      const tag = s.stageTag?.trim();
      if (tag) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      } else {
        untagged += 1;
      }
    }
    return { tags: [...counts.entries()], untagged };
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    if (stageFilter === "__all__") return sorted;
    if (stageFilter === "__untagged__") return sorted.filter((s) => !s.stageTag?.trim());
    return sorted.filter((s) => s.stageTag?.trim() === stageFilter);
  }, [sessions, stageFilter]);

  // Existing worktree choices for the selected project in the new staged session form
  const existingWorktreeChoices = useMemo(() => {
    if (!selectedSessionProject) return [] as Array<{ path: string; label: string; fromWorkstream: boolean }>;
    const seen = new Set<string>();
    const out: Array<{ path: string; label: string; fromWorkstream: boolean }> = [];
    for (const wt of worktrees) {
      if (wt.status === "cleaned") continue;
      if (
        wt.projectId === selectedSessionProject.id ||
        (wt.nodeId === selectedSessionProject.nodeId && wt.repoPath === selectedSessionProject.repoPath)
      ) {
        if (!seen.has(wt.worktreePath)) {
          seen.add(wt.worktreePath);
          out.push({
            path: wt.worktreePath,
            label: `${wt.branch} · 本事项记录 (${wt.worktreePath})`,
            fromWorkstream: true,
          });
        }
      }
    }
    for (const live of liveProjectWorktrees) {
      if (!seen.has(live.path)) {
        seen.add(live.path);
        const br = live.branch?.replace(/^refs\/heads\//, "") || "detached";
        out.push({
          path: live.path,
          label: `${br} · 节点实时 (${live.path})`,
          fromWorkstream: false,
        });
      }
    }
    return out;
  }, [selectedSessionProject, worktrees, liveProjectWorktrees]);

  // Brief byte metrics
  const briefBytes = useMemo(() => utf8ByteLength(editBriefMd), [editBriefMd]);
  const docBytes = useMemo(() => utf8ByteLength(docContentInput), [docContentInput]);
  const closureBytes = useMemo(() => utf8ByteLength(closureSummaryDraft), [closureSummaryDraft]);

  const briefDirty = useMemo(() => {
    if (!detail) return false;
    const origTags = (detail.workstream.tags ?? []).join(", ");
    return (
      editTitle !== detail.workstream.title ||
      editCoordinatorBotId !== (detail.workstream.coordinatorBotId ?? "") ||
      editTagsText !== origTags ||
      editBriefMd !== (detail.workstream.briefMd ?? "")
    );
  }, [detail, editTitle, editCoordinatorBotId, editTagsText, editBriefMd]);

  async function handleSaveBrief(e?: React.FormEvent) {
    e?.preventDefault();
    if (!ws || isArchived) return;
    if (!editTitle.trim()) {
      toast.error("事项标题不能为空");
      return;
    }
    if (briefBytes > WORKSTREAM_BRIEF_MAX_BYTES) {
      toast.error(`共享契约超过 ${WORKSTREAM_BRIEF_MAX_BYTES} B 上限，请将长文档移入右侧按需文档`);
      return;
    }
    setSavingBrief(true);
    try {
      const res = await hubFetch<{ workstream: WorkstreamRecord }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(ws.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            title: editTitle.trim(),
            coordinatorBotId: editCoordinatorBotId || null,
            briefMd: editBriefMd,
            tags: parseWorkstreamTags(editTagsText),
          }),
        },
      );
      setDetail((prev) => (prev ? { ...prev, workstream: res.workstream } : prev));
      setEditTitle(res.workstream.title);
      setEditCoordinatorBotId(res.workstream.coordinatorBotId ?? "");
      setEditTagsText((res.workstream.tags ?? []).join(", "));
      setEditBriefMd(res.workstream.briefMd ?? "");
      toast.success("已保存事项共享契约与配置");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存事项契约失败");
    } finally {
      setSavingBrief(false);
    }
  }

  async function handleOpenDoc(docSummary: WorkstreamDocSummary) {
    const seq = ++docReqSeqRef.current;
    setCreatingNewDoc(false);
    setSelectedDocSlug(docSummary.slug);
    setDocSlugInput(docSummary.slug);
    setDocTitleInput(docSummary.title);
    setDocPreviewMode(false);
    setLoadingDoc(true);
    try {
      const res = await hubFetch<{ doc: WorkstreamDoc }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(docSummary.slug)}`,
      );
      if (seq !== docReqSeqRef.current) return;
      setDocSlugInput(res.doc.slug);
      setDocTitleInput(res.doc.title);
      setDocContentInput(res.doc.contentMd);
    } catch (err) {
      if (seq !== docReqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "读取文档失败");
    } finally {
      if (seq === docReqSeqRef.current) {
        setLoadingDoc(false);
      }
    }
  }

  function handleStartNewDoc() {
    setSelectedDocSlug(null);
    setCreatingNewDoc(true);
    setDocSlugInput("");
    setDocTitleInput("");
    setDocContentInput("");
    setDocPreviewMode(false);
  }

  async function handleSaveDoc(e: React.FormEvent) {
    e.preventDefault();
    if (isArchived) return;
    const title = docTitleInput.trim();
    if (!title) {
      toast.error("请填写文档标题");
      return;
    }
    const slug = (creatingNewDoc ? docSlugInput.trim() || suggestDocSlug(title) : selectedDocSlug ?? "").toLowerCase();
    if (!WORKSTREAM_DOC_SLUG_RE.test(slug)) {
      toast.error("文档 Slug 仅支持小写字母、数字、中划线与下划线，且需以字母或数字开头");
      return;
    }
    if (docBytes > WORKSTREAM_DOC_MAX_BYTES) {
      toast.error(`按需文档超过 ${WORKSTREAM_DOC_MAX_BYTES} B (64 KB) 上限`);
      return;
    }

    setSavingDoc(true);
    try {
      const res = await hubFetch<{ doc: WorkstreamDoc }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            title,
            contentMd: docContentInput,
          }),
        },
      );
      toast.success(`已保存文档「${res.doc.title}」`);
      setCreatingNewDoc(false);
      setSelectedDocSlug(res.doc.slug);
      setDocSlugInput(res.doc.slug);
      await loadDetail();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存文档失败");
    } finally {
      setSavingDoc(false);
    }
  }

  async function handleDeleteDoc(docSummary: WorkstreamDocSummary) {
    const ok = await confirm({
      title: `删除按需文档「${docSummary.title}」？`,
      description: "删除后该文档将从本事项中永久移除，不可撤销。",
      detail: `slug: ${docSummary.slug} · ${formatByteSize(docSummary.byteSize)}`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;

    setDeletingDocSlug(docSummary.slug);
    try {
      await hubFetch<{ deleted: boolean }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(docSummary.slug)}`,
        { method: "DELETE" },
      );
      toast.success(`已删除文档「${docSummary.title}」`);
      if (selectedDocSlug === docSummary.slug) {
        setSelectedDocSlug(null);
        setCreatingNewDoc(false);
        setDocSlugInput("");
        setDocTitleInput("");
        setDocContentInput("");
      }
      await loadDetail();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除文档失败");
    } finally {
      setDeletingDocSlug(null);
    }
  }

  function handleSelectSessionBot(nextBotId: string) {
    setSessBotId(nextBotId);
    if (!projectManuallyPickedRef.current) {
      const chosenBot = botById.get(nextBotId);
      if (chosenBot?.defaultProjectId && projectById.has(chosenBot.defaultProjectId)) {
        setSessProjectId(chosenBot.defaultProjectId);
      }
    }
  }

  function handleReuseWorktreeForSession(wt: WorktreeRecord) {
    setSubTab("sessions");
    setNewSessionFormOpen(true);
    const matchedProj =
      (wt.projectId ? projectById.get(wt.projectId) : null) ??
      projects.find((p) => p.repoPath === wt.repoPath && p.nodeId === wt.nodeId) ??
      null;
    if (matchedProj) {
      projectManuallyPickedRef.current = true;
      setSessProjectId(matchedProj.id);
    }
    setSessWorktreeMode("existing_worktree");
    setSessWorktreePath(wt.worktreePath);
    if (!sessStageTag) {
      setSessStageTag("修Bug");
    }
  }

  async function handleCreateStagedSession(e: React.FormEvent) {
    e.preventDefault();
    if (isArchived) return;
    const targetBotId = sessBotId || ws?.coordinatorBotId || bots[0]?.id || "";
    if (!targetBotId) {
      toast.error("请先创建一个 Bot 再发起阶段会话");
      return;
    }
    if (sessProjectId && sessWorktreeMode === "existing_worktree" && !sessWorktreePath.trim()) {
      toast.error("请选择或填写要复用的 Worktree 路径");
      return;
    }
    setCreatingSession(true);
    try {
      const body: Record<string, unknown> = {
        botId: targetBotId,
        contextMode: sessContextMode,
        source: isTauriDesktop() ? "desktop" : "web",
      };
      if (sessTitle.trim()) body.title = sessTitle.trim();
      if (sessStageTag.trim()) body.stageTag = sessStageTag.trim();
      if (sessProjectId) {
        body.projectId = sessProjectId;
        body.mode = sessWorktreeMode;
        if (sessWorktreeMode === "new_worktree") {
          if (sessBranch.trim()) body.branch = sessBranch.trim();
          if (sessBaseRef.trim()) body.baseRef = sessBaseRef.trim();
        } else if (sessWorktreeMode === "existing_worktree") {
          body.worktreePath = sessWorktreePath.trim();
        }
      }

      const res = await hubFetch<{ session: SessionSummary }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      );
      toast.success("已创建事项阶段会话");
      setSessTitle("");
      setSessBranch("");
      setNewSessionFormOpen(false);
      onRefresh();
      onOpenSession(res.session.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建阶段会话失败");
    } finally {
      setCreatingSession(false);
    }
  }

  async function handleToggleRemoveWorktree(item: WorkstreamWorktreeHealth) {
    const id = item.worktree.id;
    const health = classifyWorktreeHealth(item);
    if (!health.canRemove) return;

    if (selectedRemoveIds.has(id)) {
      setSelectedRemoveIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setConfirmedForceIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      return;
    }

    if (health.requiresForce) {
      const ok = await confirm({
        title: `强制清理有风险的 Worktree (${item.worktree.branch})？`,
        description: `${health.detail}\n\n勾选后将在归档时对此 Worktree 执行强制移除（git worktree remove --force），未提交改动将无法恢复！`,
        detail: item.worktree.worktreePath,
        confirmLabel: "我已知晓风险，允许强制清理",
        variant: "danger",
      });
      if (!ok) return;
      setConfirmedForceIds((prev) => new Set(prev).add(id));
    }

    setSelectedRemoveIds((prev) => new Set(prev).add(id));
  }

  function handleSelectAllSafeWorktrees() {
    if (!archivePreview) return;
    const next = new Set(selectedRemoveIds);
    for (const item of archivePreview.worktrees) {
      const health = classifyWorktreeHealth(item);
      if (health.canRemove && !health.requiresForce) {
        next.add(item.worktree.id);
      }
    }
    setSelectedRemoveIds(next);
  }

  async function handleArchiveSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!ws || isArchived) return;
    if (closureBytes > WORKSTREAM_CLOSURE_MAX_BYTES) {
      toast.error(`结项快照超过 ${WORKSTREAM_CLOSURE_MAX_BYTES} B 上限`);
      return;
    }

    const removeWorktreeIds = [...selectedRemoveIds];
    const forceWorktreeIds = [...confirmedForceIds].filter((id) => selectedRemoveIds.has(id));

    const warningParts: string[] = [];
    if (closeSessions) warningParts.push("归档本事项下所有活跃会话（可在归档记录中冷检索）");
    if (cancelRunningSessions && (archivePreview?.runningSessionCount ?? 0) > 0) {
      warningParts.push(`中止 ${archivePreview?.runningSessionCount} 个仍在运行的会话`);
    }
    if (removeWorktreeIds.length > 0) {
      warningParts.push(
        `清理 ${removeWorktreeIds.length} 个 Worktree 目录${forceWorktreeIds.length > 0 ? `（含 ${forceWorktreeIds.length} 个强制清理）` : ""}`,
      );
    }

    const ok = await confirm({
      title: `确认结项并归档「${ws.title}」？`,
      description:
        warningParts.length > 0
          ? `归档后事项将进入冷归档状态（新事项零污染），并执行：\n• ${warningParts.join("\n• ")}`
          : "归档后事项将冻结共享契约并写入冷检索索引，可随时重新激活。",
      confirmLabel: forceWorktreeIds.length > 0 ? "确认归档并强制清理" : "确认归档",
      variant: forceWorktreeIds.length > 0 ? "danger" : "default",
    });
    if (!ok) return;

    setArchiving(true);
    try {
      const res = await hubFetch<WorkstreamArchiveResult>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(ws.id)}/archive`,
        {
          method: "POST",
          body: JSON.stringify({
            closureSummary: closureSummaryDraft.trim() || undefined,
            closeSessions,
            cancelRunningSessions,
            removeWorktreeIds,
            forceWorktreeIds,
          }),
        },
      );
      if (res.failedWorktrees && res.failedWorktrees.length > 0) {
        toast.warning(
          `事项已归档（回收 ${res.removedWorktreeIds.length} 个 Worktree，${res.failedWorktrees.length} 个清理失败）`,
          {
            description: res.failedWorktrees.map((f) => `${f.worktreePath ?? f.worktreeId}: ${f.error}`).join("; "),
          },
        );
      } else {
        toast.success(
          `事项「${res.workstream.title}」已归档（归档 ${res.archivedSessionIds.length} 条会话，回收 ${res.removedWorktreeIds.length} 个 Worktree）`,
        );
      }
      setSelectedRemoveIds(new Set());
      setConfirmedForceIds(new Set());
      setArchivePreview(null);
      await loadDetail();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "归档事项失败");
    } finally {
      setArchiving(false);
    }
  }

  async function handleReopenWorkstream(restoreSessionsOverride?: boolean) {
    if (!ws || !isArchived) return;
    const restore = restoreSessionsOverride ?? reopenRestoreSessions;
    const ok = await confirm({
      title: `重新激活事项「${ws.title}」？`,
      description: restore
        ? "事项将恢复为活跃状态，并同步恢复关联的历史会话以便继续推进。"
        : "事项将恢复为活跃状态（历史已归档会话保持归档，你可以新建阶段会话）。",
      confirmLabel: "重新激活",
    });
    if (!ok) return;

    setReopening(true);
    try {
      const res = await hubFetch<{ workstream: WorkstreamRecord; restoredSessionIds: string[] }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(ws.id)}/reopen`,
        {
          method: "POST",
          body: JSON.stringify({ restoreSessions: restore }),
        },
      );
      toast.success(
        `已重新激活事项「${res.workstream.title}」${res.restoredSessionIds.length > 0 ? `（恢复 ${res.restoredSessionIds.length} 条会话）` : ""}`,
      );
      setArchivePreview(null);
      await loadDetail();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重新激活事项失败");
    } finally {
      setReopening(false);
    }
  }

  async function handleDeleteWorkstream() {
    if (!ws) return;
    const ok = await confirm({
      title: `永久删除事项记录「${ws.title}」？`,
      description:
        "将从 Hub 数据库删除该事项及其按需文档，并解除关联会话与 Worktree 台账挂载（不会删除任何磁盘代码仓库或历史会话消息）。此操作不可撤销。",
      detail: `${ws.title} (${ws.id})`,
      confirmLabel: "永久删除事项",
      variant: "danger",
    });
    if (!ok) return;

    setDeletingWorkstream(true);
    try {
      await hubFetch<{ deleted: boolean }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(ws.id)}`,
        { method: "DELETE" },
      );
      toast.success(`已删除事项记录「${ws.title}」`);
      onRefresh();
      onDeleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除事项失败");
    } finally {
      setDeletingWorkstream(false);
    }
  }

  if (loadingDetail && !ws) {
    return (
      <div style={{ height: "100%", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="nous-skeleton" style={{ height: 32, width: "42%" }} />
        <div className="nous-skeleton" style={{ height: 140, width: "100%" }} />
        <div className="nous-skeleton" style={{ height: 220, width: "100%" }} />
      </div>
    );
  }

  if (detailError && !ws) {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          color: "var(--text-muted)",
          padding: 24,
        }}
      >
        <AlertTriangle size={24} color="var(--status-danger)" />
        <div style={{ fontSize: 14, color: "var(--text-primary)", fontWeight: 600 }}>无法加载事项详情</div>
        <div style={{ fontSize: 12.5 }}>{detailError}</div>
        <button type="button" className="ui-btn ui-btn-sm" onClick={() => void loadDetail()}>
          <RefreshCw size={13} /> 重试
        </button>
      </div>
    );
  }

  if (!ws) return null;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar Header */}
      <header className="nous-topbar" style={{ padding: "0 16px", background: "var(--bg-canvas)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <Layers
            size={16}
            color={isArchived ? "var(--text-muted)" : "var(--accent-primary)"}
            style={{ flexShrink: 0 }}
          />
          <h1
            title={ws.title}
            style={{
              margin: 0,
              fontSize: 14.5,
              fontWeight: 650,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
            }}
          >
            {ws.title}
          </h1>
          <span
            className={`ui-badge ${isArchived ? "" : "ui-badge-ok"}`}
            style={{ flexShrink: 0 }}
          >
            {isArchived ? "已归档" : "进行中"}
          </span>
          {coordinatorBot && (
            <button
              type="button"
              className="ui-badge ui-badge-accent"
              style={{ border: "none", cursor: "pointer", flexShrink: 0 }}
              title={`主控 Bot：${coordinatorBot.name}（点击查看 Bot）`}
              onClick={() => onOpenBot(coordinatorBot.id)}
            >
              <Bot size={11} />
              <span>主控 · {coordinatorBot.name}</span>
            </button>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {!isArchived && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={() => {
                setSubTab("sessions");
                setNewSessionFormOpen(true);
              }}
            >
              <Plus size={14} />
              <span>新建阶段会话</span>
            </button>
          )}
          {!isArchived ? (
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => {
                setSubTab("archive");
                void loadArchivePreview();
              }}
            >
              <Archive size={13} />
              <span>归档</span>
            </button>
          ) : (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={reopening}
              onClick={() => void handleReopenWorkstream(true)}
            >
              <ArchiveRestore size={13} />
              <span>{reopening ? "激活中..." : "重新打开"}</span>
            </button>
          )}
        </div>
      </header>

      {/* Sub-tabs bar (Radix Tabs matching BotHubView style) */}
      <div
        style={{
          padding: "0 16px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        <Tabs.Root value={subTab} onValueChange={(v) => setSubTab(v as WorkstreamSubTab)}>
          <Tabs.List style={{ display: "flex", gap: 4, overflowX: "auto" }}>
            {(
              [
                { id: "brief", label: `契约与文档 (${docs.length})`, icon: FileText },
                { id: "sessions", label: `阶段会话 (${sessions.length})`, icon: MessageSquare },
                { id: "worktrees", label: `跨仓 Worktrees (${worktrees.length})`, icon: GitBranch },
                { id: "archive", label: isArchived ? "归档快照与恢复" : "结项归档", icon: Archive },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <Tabs.Trigger
                  key={item.id}
                  value={item.id}
                  style={{
                    border: "none",
                    borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                    background: "transparent",
                    padding: "9px 12px 10px",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 13,
                    fontWeight: active ? 600 : 500,
                    color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <Icon size={14} />
                  <span>{item.label}</span>
                </Tabs.Trigger>
              );
            })}
          </Tabs.List>
        </Tabs.Root>
      </div>

      {/* Sub-tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 20px 28px" }}>
        {/* ================================================================ */}
        {/* TAB 1: Brief & On-Demand Docs                                     */}
        {/* ================================================================ */}
        {subTab === "brief" && (
          <div
            style={{
              maxWidth: 1120,
              margin: "0 auto",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))",
              gap: 16,
              alignItems: "start",
            }}
          >
            {/* Left / Top: Shared Contract (briefMd) + Metadata */}
            <form
              onSubmit={(e) => void handleSaveBrief(e)}
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <Sparkles size={15} color="var(--accent-primary)" />
                  <strong style={{ fontSize: 14 }}>共享契约 (brief_md)</strong>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <div className="nous-segmented">
                    <button
                      type="button"
                      className="nous-segmented-item"
                      data-active={!briefPreviewMode}
                      style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
                      onClick={() => setBriefPreviewMode(false)}
                    >
                      <Pencil size={11} /> 编辑
                    </button>
                    <button
                      type="button"
                      className="nous-segmented-item"
                      data-active={briefPreviewMode}
                      style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
                      onClick={() => setBriefPreviewMode(true)}
                    >
                      <Eye size={11} /> 预览
                    </button>
                  </div>
                </div>
              </div>

              {/* Single-Writer Governance Banner */}
              <div
                style={{
                  padding: "7px 10px",
                  borderRadius: 8,
                  background: editCoordinatorBotId ? "var(--accent-teal-soft)" : "var(--bg-subtle)",
                  color: editCoordinatorBotId ? "var(--accent-teal)" : "var(--text-secondary)",
                  fontSize: 12,
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  lineHeight: 1.45,
                }}
              >
                <Lock size={13} style={{ flexShrink: 0 }} />
                <span>
                  {editCoordinatorBotId
                    ? `权威写者：仅主控 Bot（${botById.get(editCoordinatorBotId)?.name ?? editCoordinatorBotId}）或你可编辑`
                    : "未指定主控 Bot：你与任意 L1 可读写 Bot 均可更新此契约与文档（L0 只读 Bot 禁止写入）"}
                </span>
              </div>

              {/* Compact Metadata Controls */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>事项标题</label>
                  <input
                    className="ui-input"
                    value={editTitle}
                    disabled={isArchived}
                    onChange={(e) => setEditTitle(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>主控 Bot（单写者）</label>
                  <select
                    className="ui-select"
                    value={editCoordinatorBotId}
                    disabled={isArchived}
                    onChange={(e) => setEditCoordinatorBotId(e.target.value)}
                  >
                    <option value="">不指定（自由协同）</option>
                    {bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                  标签（逗号分隔，可选）
                </label>
                <input
                  className="ui-input"
                  value={editTagsText}
                  disabled={isArchived}
                  placeholder="例如：architecture, release, perf"
                  onChange={(e) => setEditTagsText(e.target.value)}
                />
              </div>

              {/* Brief Editor / Preview */}
              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 }}>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>契约正文（每轮自动注入活跃会话）</label>
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: byteMeterColor(briefBytes, WORKSTREAM_BRIEF_MAX_BYTES),
                    }}
                  >
                    {briefBytes} / {WORKSTREAM_BRIEF_MAX_BYTES} B
                  </span>
                </div>
                {/* Live UTF-8 capacity meter */}
                <div
                  style={{
                    height: 4,
                    borderRadius: 999,
                    background: "var(--bg-subtle)",
                    overflow: "hidden",
                    marginBottom: 8,
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${Math.min(100, Math.round((briefBytes / WORKSTREAM_BRIEF_MAX_BYTES) * 100))}%`,
                      background: byteMeterColor(briefBytes, WORKSTREAM_BRIEF_MAX_BYTES),
                      transition: "width 120ms ease",
                    }}
                  />
                </div>

                {briefPreviewMode ? (
                  <div
                    style={{
                      minHeight: 240,
                      maxHeight: 460,
                      overflowY: "auto",
                      padding: 12,
                      borderRadius: 9,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                    }}
                  >
                    {editBriefMd.trim() ? (
                      <MarkdownRenderer content={editBriefMd} eventId={`ws_brief_${ws.id}`} theme={theme} />
                    ) : (
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>暂无共享契约内容。</div>
                    )}
                  </div>
                ) : (
                  <textarea
                    className="ui-textarea mono"
                    rows={12}
                    disabled={isArchived}
                    value={editBriefMd}
                    onChange={(e) => setEditBriefMd(e.target.value)}
                    placeholder="记录本事项的单一事实目标、关键接口契约与非目标边界（硬上限 8 KB，长文档请放右侧按需文档）..."
                    style={{ fontSize: 12.5, lineHeight: 1.55, resize: "vertical" }}
                  />
                )}
                {briefBytes > WORKSTREAM_BRIEF_MAX_BYTES && (
                  <div style={{ fontSize: 11.5, color: "var(--status-danger)", marginTop: 4 }}>
                    已超出 8192 B 上限（超出 {briefBytes - WORKSTREAM_BRIEF_MAX_BYTES} B），请精简或拆分至按需文档。
                  </div>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  更新于 {formatRelativeTime(ws.updatedAt)}
                </span>
                {!isArchived && (
                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={savingBrief || briefBytes > WORKSTREAM_BRIEF_MAX_BYTES || !briefDirty}
                  >
                    <Save size={13} />
                    <span>{savingBrief ? "保存中..." : "保存契约"}</span>
                  </button>
                )}
              </div>
            </form>

            {/* Right / Bottom: On-Demand Docs (workstream_docs) */}
            <div
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <FileText size={15} color="var(--accent-teal)" />
                  <strong style={{ fontSize: 14 }}>按需文档 ({docs.length})</strong>
                </div>
                {!isArchived && (
                  <button type="button" className="ui-btn ui-btn-sm" onClick={handleStartNewDoc}>
                    <FilePlus2 size={13} />
                    <span>新建文档</span>
                  </button>
                )}
              </div>

              <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                按需文档仅向会话暴露目录（slug / title / 大小），Bot 通过 <code className="mono">nous_workstream_read_doc</code> 按需读取，避免膨胀 Prompt。单篇上限 64 KB。
              </div>

              {/* Docs List */}
              {docs.length === 0 ? (
                <div
                  style={{
                    padding: "20px 14px",
                    borderRadius: 10,
                    border: "1px dashed var(--border-strong)",
                    textAlign: "center",
                    fontSize: 12.5,
                    color: "var(--text-muted)",
                  }}
                >
                  暂无按需文档（可用于存放方案设计、API 契约、排查日志等大段材料）。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {docs.map((doc) => {
                    const isSelected = !creatingNewDoc && selectedDocSlug === doc.slug;
                    return (
                      <div
                        key={doc.id}
                        style={{
                          border: `1px solid ${isSelected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                          borderRadius: 9,
                          background: isSelected ? "var(--bg-active)" : "var(--bg-subtle)",
                          padding: "8px 10px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => void handleOpenDoc(doc)}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            border: "none",
                            background: "transparent",
                            padding: 0,
                            textAlign: "left",
                            cursor: "pointer",
                            color: "var(--text-primary)",
                          }}
                        >
                          <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {doc.title}
                          </div>
                          <div style={{ fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                            <span className="mono">{doc.slug}</span>
                            <span>·</span>
                            <span className="mono">{formatByteSize(doc.byteSize)}</span>
                            <span>·</span>
                            <span>{formatRelativeTime(doc.updatedAt)}</span>
                          </div>
                        </button>
                        {!isArchived && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-danger ui-btn-xs"
                            disabled={deletingDocSlug === doc.slug}
                            onClick={() => void handleDeleteDoc(doc)}
                            title="删除文档"
                            aria-label={`删除文档 ${doc.title}`}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Inline Doc Editor */}
              {(creatingNewDoc || selectedDocSlug) && (
                <form
                  onSubmit={(e) => void handleSaveDoc(e)}
                  style={{
                    borderTop: "1px solid var(--border-hairline)",
                    paddingTop: 12,
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>
                      {creatingNewDoc ? "新建按需文档" : `编辑文档：${selectedDocSlug}`}
                    </strong>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <div className="nous-segmented">
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={!docPreviewMode}
                          style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                          onClick={() => setDocPreviewMode(false)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={docPreviewMode}
                          style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                          onClick={() => setDocPreviewMode(true)}
                        >
                          预览
                        </button>
                      </div>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={() => {
                          setCreatingNewDoc(false);
                          setSelectedDocSlug(null);
                        }}
                        aria-label="关闭文档编辑器"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>

                  {loadingDoc ? (
                    <div className="nous-skeleton" style={{ height: 180 }} />
                  ) : (
                    <>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                        <div>
                          <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>文档标题</label>
                          <input
                            className="ui-input"
                            disabled={isArchived}
                            placeholder="如：接口协议草案"
                            value={docTitleInput}
                            onChange={(e) => setDocTitleInput(e.target.value)}
                            required
                          />
                        </div>
                        <div>
                          <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                            文档 Slug (唯一标识)
                          </label>
                          <input
                            className="ui-input mono"
                            disabled={!creatingNewDoc || isArchived}
                            placeholder="如：api-contract（留空自动生成）"
                            value={docSlugInput}
                            onChange={(e) => setDocSlugInput(e.target.value.toLowerCase())}
                          />
                        </div>
                      </div>

                      <div>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                          <label style={{ fontSize: 11.5, fontWeight: 600 }}>文档正文 (Markdown)</label>
                          <span
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              fontWeight: 600,
                              color: byteMeterColor(docBytes, WORKSTREAM_DOC_MAX_BYTES),
                            }}
                          >
                            {docBytes} / {WORKSTREAM_DOC_MAX_BYTES} B ({formatByteSize(docBytes)} / 64 KB)
                          </span>
                        </div>
                        <div
                          style={{
                            height: 4,
                            borderRadius: 999,
                            background: "var(--bg-subtle)",
                            overflow: "hidden",
                            marginBottom: 8,
                          }}
                        >
                          <div
                            style={{
                              height: "100%",
                              width: `${Math.min(100, Math.round((docBytes / WORKSTREAM_DOC_MAX_BYTES) * 100))}%`,
                              background: byteMeterColor(docBytes, WORKSTREAM_DOC_MAX_BYTES),
                            }}
                          />
                        </div>

                        {docPreviewMode ? (
                          <div
                            style={{
                              minHeight: 180,
                              maxHeight: 380,
                              overflowY: "auto",
                              padding: 12,
                              borderRadius: 9,
                              border: "1px solid var(--border-hairline)",
                              background: "var(--bg-subtle)",
                            }}
                          >
                            <MarkdownRenderer
                              content={docContentInput || "*暂无内容*"}
                              eventId={`ws_doc_${selectedDocSlug ?? "new"}`}
                              theme={theme}
                            />
                          </div>
                        ) : (
                          <textarea
                            className="ui-textarea mono"
                            rows={10}
                            disabled={isArchived}
                            value={docContentInput}
                            onChange={(e) => setDocContentInput(e.target.value)}
                            placeholder="输入详细设计文档、需求说明、接口定义或评审清单..."
                            style={{ fontSize: 12.5, lineHeight: 1.55, resize: "vertical" }}
                          />
                        )}
                      </div>

                      {!isArchived && (
                        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                          <button
                            type="submit"
                            className="ui-btn ui-btn-primary ui-btn-sm"
                            disabled={savingDoc || docBytes > WORKSTREAM_DOC_MAX_BYTES}
                          >
                            <Save size={13} />
                            <span>{savingDoc ? "保存中..." : "保存文档"}</span>
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </form>
              )}
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 2: Staged Sessions                                            */}
        {/* ================================================================ */}
        {subTab === "sessions" && (
          <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
            {/* Inline New Staged Session Composer */}
            {!isArchived && (newSessionFormOpen || sessions.length === 0) && (
              <form
                onSubmit={(e) => void handleCreateStagedSession(e)}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 12,
                  padding: 16,
                  background: "var(--bg-sidebar)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 14 }}>新建阶段会话</strong>
                  {sessions.length > 0 && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setNewSessionFormOpen(false)}
                    >
                      <X size={13} /> 收起
                    </button>
                  )}
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 10 }}>
                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>指派 Bot</label>
                    <select
                      className="ui-select"
                      value={sessBotId}
                      onChange={(e) => handleSelectSessionBot(e.target.value)}
                    >
                      {bots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} ({b.defaultModel})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                      阶段标签（可选）
                    </label>
                    <input
                      className="ui-input"
                      placeholder="如：调研 / 方案 / 开发 / 修Bug / Review"
                      value={sessStageTag}
                      onChange={(e) => setSessStageTag(e.target.value)}
                    />
                  </div>

                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                      会话标题（可选）
                    </label>
                    <input
                      className="ui-input"
                      placeholder="留空自动按首条消息命名"
                      value={sessTitle}
                      onChange={(e) => setSessTitle(e.target.value)}
                    />
                  </div>
                </div>

                {/* Quick Stage Chips + Context Mode */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>快捷阶段：</span>
                    {WORKSTREAM_STAGE_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`ui-btn ui-btn-xs ${sessStageTag === preset ? "ui-btn-primary" : ""}`}
                        onClick={() => {
                          setSessStageTag(preset);
                          if (preset === "Review") {
                            setSessContextMode("minimal");
                          }
                        }}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>上下文模式：</span>
                    <div className="nous-segmented">
                      <button
                        type="button"
                        className="nous-segmented-item"
                        data-active={sessContextMode === "standard"}
                        style={{ height: 24, padding: "0 9px", fontSize: 11.5 }}
                        onClick={() => setSessContextMode("standard")}
                      >
                        standard 标准
                      </button>
                      <button
                        type="button"
                        className="nous-segmented-item"
                        data-active={sessContextMode === "minimal"}
                        style={{ height: 24, padding: "0 9px", fontSize: 11.5 }}
                        onClick={() => setSessContextMode("minimal")}
                        title="仅注入目标首段与按需文档目录，减少确认偏误（适合独立 Review）"
                      >
                        minimal 极简视角
                      </button>
                    </div>
                  </div>
                </div>

                {/* Optional Project & Worktree Mode */}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                      绑定代码仓库（可选）
                    </label>
                    <select
                      className="ui-select"
                      value={sessProjectId}
                      onChange={(e) => {
                        projectManuallyPickedRef.current = true;
                        setSessProjectId(e.target.value);
                      }}
                    >
                      <option value="">不绑定仓库（纯对话 / 协调）</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.defaultBranch} · {p.nodeId})
                        </option>
                      ))}
                    </select>
                  </div>

                  {sessProjectId && (
                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>工作目录模式</label>
                      <select
                        className="ui-select"
                        value={sessWorktreeMode}
                        onChange={(e) =>
                          setSessWorktreeMode(
                            e.target.value as "new_worktree" | "existing_worktree" | "main_checkout",
                          )
                        }
                      >
                        <option value="new_worktree">新建隔离 Worktree</option>
                        <option value="existing_worktree">复用已有 Worktree（适合修 Bug / 续作）</option>
                        <option value="main_checkout">直接使用主检出目录</option>
                      </select>
                    </div>
                  )}

                  {sessProjectId && sessWorktreeMode === "new_worktree" && (
                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                        新分支名（留空自动生成）
                      </label>
                      <input
                        className="ui-input mono"
                        placeholder={`基于 ${sessBaseRef || selectedSessionProject?.defaultBranch || "main"}`}
                        value={sessBranch}
                        onChange={(e) => setSessBranch(e.target.value)}
                      />
                    </div>
                  )}

                  {sessProjectId && sessWorktreeMode === "existing_worktree" && (
                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                        选择或输入 Worktree 路径
                      </label>
                      {existingWorktreeChoices.length > 0 && (
                        <select
                          className="ui-select mono"
                          style={{ marginBottom: 6 }}
                          value={
                            existingWorktreeChoices.some((c) => c.path === sessWorktreePath) ? sessWorktreePath : ""
                          }
                          onChange={(e) => {
                            if (e.target.value) setSessWorktreePath(e.target.value);
                          }}
                        >
                          <option value="">-- 从已有 Worktree 选择 --</option>
                          {existingWorktreeChoices.map((c) => (
                            <option key={c.path} value={c.path}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      )}
                      <input
                        className="ui-input mono"
                        placeholder="/path/to/.nous-worktrees/..."
                        value={sessWorktreePath}
                        onChange={(e) => setSessWorktreePath(e.target.value)}
                      />
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={creatingSession || bots.length === 0}
                  >
                    <MessageSquarePlus size={14} />
                    <span>{creatingSession ? "创建中..." : "创建并进入会话"}</span>
                  </button>
                </div>
              </form>
            )}

            {/* Stage Filter Bar */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={`ui-btn ui-btn-xs ${stageFilter === "__all__" ? "ui-btn-primary" : ""}`}
                  onClick={() => setStageFilter("__all__")}
                >
                  全部 ({sessions.length})
                </button>
                {stageStats.tags.map(([tag, count]) => (
                  <button
                    key={tag}
                    type="button"
                    className={`ui-btn ui-btn-xs ${stageFilter === tag ? "ui-btn-primary" : ""}`}
                    onClick={() => setStageFilter(tag)}
                  >
                    {tag} ({count})
                  </button>
                ))}
                {stageStats.untagged > 0 && stageStats.tags.length > 0 && (
                  <button
                    type="button"
                    className={`ui-btn ui-btn-xs ${stageFilter === "__untagged__" ? "ui-btn-primary" : ""}`}
                    onClick={() => setStageFilter("__untagged__")}
                  >
                    未标记 ({stageStats.untagged})
                  </button>
                )}
              </div>

              {!isArchived && !newSessionFormOpen && sessions.length > 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  onClick={() => setNewSessionFormOpen(true)}
                >
                  <Plus size={12} /> 新建阶段会话
                </button>
              )}
            </div>

            {/* Session Cards */}
            {filteredSessions.length === 0 ? (
              <div
                style={{
                  padding: "36px 20px",
                  borderRadius: 12,
                  border: "1px dashed var(--border-strong)",
                  textAlign: "center",
                  color: "var(--text-muted)",
                  fontSize: 13,
                }}
              >
                当前筛选下暂无关联会话。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {filteredSessions.map((sess) => {
                  const sBot = botById.get(sess.botId);
                  const statusInfo = sessionStatusMeta(sess.status);
                  const titleText = getSessionDisplayTitle(sess, sBot?.name);
                  return (
                    <div
                      key={sess.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => onOpenSession(sess.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpenSession(sess.id);
                        }
                      }}
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: 11,
                        padding: "11px 14px",
                        background: "var(--bg-surface)",
                        opacity: sess.archived ? 0.68 : 1,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                          <span className={`status-dot ${statusInfo.dotClass}`} />
                          <strong
                            style={{
                              fontSize: 13.5,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {titleText}
                          </strong>
                          <span className="ui-badge">
                            <Bot size={10} /> {sBot?.name ?? sess.botId}
                          </span>
                          {sess.stageTag && (
                            <span className="ui-badge ui-badge-accent">{sess.stageTag}</span>
                          )}
                          {sess.contextMode === "minimal" && (
                            <span className="ui-badge ui-badge-warn">minimal</span>
                          )}
                          {sess.branchName && (
                            <span className="ui-badge mono">
                              <GitBranch size={10} /> {sess.branchName}
                            </span>
                          )}
                          {statusInfo.label && (
                            <span className={`ui-badge ${statusInfo.badgeClass ?? ""}`}>{statusInfo.label}</span>
                          )}
                          {sess.archived && <span className="ui-badge">已归档</span>}
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                          {sess.turnCount} 轮 ·{" "}
                          {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens ·{" "}
                          <span className="mono">{sess.model}</span> · {formatRelativeTime(sess.updatedAt)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 3: Cross-Repo Worktrees                                       */}
        {/* ================================================================ */}
        {subTab === "worktrees" && (
          <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div>
                <strong style={{ fontSize: 14 }}>跨节点 / 跨仓 Worktrees 台账 ({worktrees.length})</strong>
                <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                  自动登记本事项下各端新建或挂载的 Git Worktree，支持一键实时健康探测与复用。
                </div>
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                disabled={loadingPreview}
                onClick={() => void loadArchivePreview()}
              >
                <RefreshCw size={13} className={loadingPreview ? "animate-spin" : ""} />
                <span>{loadingPreview ? "探测中..." : "刷新实时状态"}</span>
              </button>
            </div>

            {previewError && (
              <div
                style={{
                  padding: "8px 12px",
                  borderRadius: 9,
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12.5,
                }}
              >
                实时状态探测失败：{previewError}
              </div>
            )}

            {worktrees.length === 0 ? (
              <div
                style={{
                  padding: "40px 20px",
                  borderRadius: 12,
                  border: "1px dashed var(--border-strong)",
                  textAlign: "center",
                  color: "var(--text-muted)",
                  fontSize: 13,
                }}
              >
                本事项尚未登记跨仓 Worktree。在「阶段会话」中选择代码仓库并创建 Worktree 后将自动汇总至此。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {worktrees.map((wt) => {
                  const proj = wt.projectId ? projectById.get(wt.projectId) ?? null : null;
                  const node = nodeById.get(wt.nodeId) ?? null;
                  const healthItem = healthByWorktreeId.get(wt.id);
                  const healthDisplay = healthItem ? classifyWorktreeHealth(healthItem) : null;
                  const nodeOnline = healthItem ? healthItem.nodeOnline : node?.status === "online";

                  return (
                    <div
                      key={wt.id}
                      style={{
                        border: `1px solid ${healthDisplay?.requiresForce ? "var(--status-danger)" : "var(--border-hairline)"}`,
                        borderRadius: 11,
                        padding: "12px 14px",
                        background: "var(--bg-surface)",
                        opacity: wt.status === "cleaned" ? 0.65 : 1,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                        <div style={{ minWidth: 0, flex: "1 1 280px", display: "flex", flexDirection: "column", gap: 5 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            {proj ? (
                              <button
                                type="button"
                                className="ui-badge"
                                style={{ border: "none", cursor: "pointer" }}
                                onClick={() => onOpenProject(proj.id)}
                              >
                                <FolderGit2 size={10} color="var(--accent-teal)" />
                                <span>{proj.name}</span>
                              </button>
                            ) : (
                              <span className="ui-badge mono">
                                <FolderGit2 size={10} /> {wt.repoPath.split(/[\\/]/).pop() || wt.repoPath}
                              </span>
                            )}

                            <span className={`ui-badge ${nodeOnline ? "ui-badge-ok" : "ui-badge-warn"}`}>
                              <span className={`status-dot ${nodeOnline ? "online" : "offline"}`} />
                              {node ? formatNodeDisplay(node) : wt.nodeId}
                            </span>

                            <span className="ui-badge mono">
                              <GitBranch size={10} /> {wt.branch}
                              {wt.baseRef ? ` ← ${wt.baseRef}` : ""}
                            </span>

                            {healthDisplay ? (
                              <span className={`ui-badge ${healthDisplay.badgeClass}`}>{healthDisplay.label}</span>
                            ) : (
                              <span className="ui-badge">
                                {wt.status === "cleaned" ? "已清理" : wt.status === "archived" ? "已归档" : "活跃"}
                              </span>
                            )}
                          </div>

                          <div
                            className="mono"
                            style={{ fontSize: 11.5, color: "var(--text-muted)", wordBreak: "break-all" }}
                          >
                            {wt.worktreePath}
                          </div>

                          {healthDisplay && (healthDisplay.requiresForce || healthDisplay.kind === "offline") && (
                            <div
                              style={{
                                fontSize: 12,
                                color:
                                  healthDisplay.kind === "offline"
                                    ? "var(--status-warn)"
                                    : "var(--status-danger)",
                                display: "flex",
                                alignItems: "center",
                                gap: 5,
                              }}
                            >
                              <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                              <span>{healthDisplay.detail}</span>
                            </div>
                          )}
                        </div>

                        {wt.status !== "cleaned" && (
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                            {!isArchived && (
                              <button
                                type="button"
                                className="ui-btn ui-btn-primary ui-btn-xs"
                                onClick={() => handleReuseWorktreeForSession(wt)}
                                title="复用该 Worktree 发起新阶段会话（如修 Bug / 补充提交）"
                              >
                                <MessageSquarePlus size={12} />
                                <span>复用开聊</span>
                              </button>
                            )}
                            {onOpenInspector && nodeOnline && (
                              <>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-xs"
                                  onClick={() =>
                                    onOpenInspector("diff", {
                                      nodeId: wt.nodeId,
                                      worktreePath: wt.worktreePath,
                                      diffMode: "working_tree",
                                    })
                                  }
                                >
                                  <GitCompare size={12} /> Diff
                                </button>
                                <button
                                  type="button"
                                  className="ui-btn ui-btn-xs"
                                  onClick={() =>
                                    onOpenInspector("terminal", {
                                      nodeId: wt.nodeId,
                                      worktreePath: wt.worktreePath,
                                    })
                                  }
                                >
                                  <Terminal size={12} /> 终端
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 4: Closure & Archive / Reopen                                 */}
        {/* ================================================================ */}
        {subTab === "archive" && !isArchived && (
          <form
            onSubmit={(e) => void handleArchiveSubmit(e)}
            style={{ maxWidth: 860, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div>
                <strong style={{ fontSize: 15 }}>事项结项与安全归档</strong>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                  冻结短暂记忆并写入冷检索索引，安全核验全部跨仓 Worktree 后按勾选回收。
                </div>
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                disabled={loadingPreview}
                onClick={() => void loadArchivePreview()}
              >
                <RefreshCw size={13} className={loadingPreview ? "animate-spin" : ""} />
                <span>{loadingPreview ? "检测中..." : "重新检测 Git 状态"}</span>
              </button>
            </div>

            {previewError && (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12.5,
                }}
              >
                归档预览加载失败：{previewError}
              </div>
            )}

            {loadingPreview && !archivePreview ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="nous-skeleton" style={{ height: 68 }} />
                <div className="nous-skeleton" style={{ height: 180 }} />
              </div>
            ) : (
              <>
                {/* Metrics & Running Sessions Warning */}
                {archivePreview && (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                      gap: 10,
                    }}
                  >
                    <div
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: 10,
                        padding: "10px 12px",
                        background: "var(--bg-surface)",
                      }}
                    >
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>活跃 / 总会话</div>
                      <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                        {archivePreview.activeSessionCount} / {archivePreview.totalSessionCount}
                      </div>
                    </div>
                    <div
                      style={{
                        border: `1px solid ${archivePreview.runningSessionCount > 0 ? "var(--status-warn)" : "var(--border-hairline)"}`,
                        borderRadius: 10,
                        padding: "10px 12px",
                        background: archivePreview.runningSessionCount > 0 ? "var(--status-warn-bg)" : "var(--bg-surface)",
                      }}
                    >
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>运行中会话</div>
                      <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                        {archivePreview.runningSessionCount}
                      </div>
                    </div>
                    <div
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: 10,
                        padding: "10px 12px",
                        background: "var(--bg-surface)",
                      }}
                    >
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>关联 Worktrees</div>
                      <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                        {archivePreview.worktrees.length}
                      </div>
                    </div>
                  </div>
                )}

                {/* Closure Summary Editor */}
                <section
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 12,
                    padding: 16,
                    background: "var(--bg-surface)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5 }}>结项快照 (Closure Summary · 写入冷检索索引)</strong>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {archivePreview && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => {
                            setClosureSummaryDraft(archivePreview.suggestedClosureSummary);
                            setClosureEdited(false);
                          }}
                        >
                          重置为自动摘要
                        </button>
                      )}
                      <span
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: byteMeterColor(closureBytes, WORKSTREAM_CLOSURE_MAX_BYTES),
                        }}
                      >
                        {closureBytes} / {WORKSTREAM_CLOSURE_MAX_BYTES} B
                      </span>
                    </div>
                  </div>

                  <textarea
                    className="ui-textarea mono"
                    rows={9}
                    value={closureSummaryDraft}
                    onChange={(e) => {
                      setClosureSummaryDraft(e.target.value);
                      setClosureEdited(true);
                    }}
                    placeholder="汇总本事项最终方案、关键变更分支与后续遗留项（严禁包含密钥/Token）..."
                    style={{ fontSize: 12.5, lineHeight: 1.55 }}
                  />

                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={closeSessions}
                        onChange={(e) => setCloseSessions(e.target.checked)}
                      />
                      <span>归档事项下的活跃会话（保留完整历史用于冷检索，不再占侧栏焦点）</span>
                    </label>

                    {(archivePreview?.runningSessionCount ?? 0) > 0 && (
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 7,
                          fontSize: 12.5,
                          cursor: "pointer",
                          color: "var(--status-warn)",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={cancelRunningSessions}
                          onChange={(e) => setCancelRunningSessions(e.target.checked)}
                        />
                        <span>
                          强制中止当前正在运行的 {archivePreview?.runningSessionCount} 个会话后再归档
                        </span>
                      </label>
                    )}
                  </div>
                </section>

                {/* Linked Worktrees Safety Checklist */}
                <section
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 12,
                    padding: 16,
                    background: "var(--bg-surface)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5 }}>
                      跨仓 Worktree 安全清理清单 ({archivePreview?.worktrees.length ?? worktrees.length})
                    </strong>
                    {archivePreview &&
                      archivePreview.worktrees.some((w) => {
                        const h = classifyWorktreeHealth(w);
                        return h.canRemove && !h.requiresForce;
                      }) && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={handleSelectAllSafeWorktrees}
                        >
                          <CheckCircle2 size={12} /> 勾选全部安全可回收项
                        </button>
                      )}
                  </div>

                  {!archivePreview || archivePreview.worktrees.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      本事项无关联 Worktree，可直接归档。
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {archivePreview.worktrees.map((item) => {
                        const health = classifyWorktreeHealth(item);
                        const checked = selectedRemoveIds.has(item.worktree.id);
                        const isForceConfirmed = confirmedForceIds.has(item.worktree.id);
                        const node = nodeById.get(item.worktree.nodeId);

                        return (
                          <div
                            key={item.worktree.id}
                            style={{
                              border: `1px solid ${health.requiresForce ? "var(--status-danger)" : "var(--border-hairline)"}`,
                              borderRadius: 10,
                              padding: "10px 12px",
                              background: health.requiresForce ? "var(--status-danger-bg)" : "var(--bg-subtle)",
                              display: "flex",
                              alignItems: "flex-start",
                              gap: 10,
                            }}
                          >
                            <input
                              type="checkbox"
                              style={{ marginTop: 3 }}
                              disabled={!health.canRemove}
                              checked={checked}
                              onChange={() => void handleToggleRemoveWorktree(item)}
                              aria-label={`选择清理 Worktree ${item.worktree.branch}`}
                            />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span className="ui-badge mono">
                                  <GitBranch size={10} /> {item.worktree.branch}
                                </span>
                                <span className="ui-badge">
                                  {node ? formatNodeDisplay(node) : item.worktree.nodeId}
                                </span>
                                <span className={`ui-badge ${health.badgeClass}`}>{health.label}</span>
                                {checked && isForceConfirmed && (
                                  <span className="ui-badge ui-badge-danger">已确认强制清理</span>
                                )}
                              </div>
                              <div
                                className="mono"
                                style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, wordBreak: "break-all" }}
                              >
                                {item.worktree.worktreePath}
                              </div>
                              <div
                                style={{
                                  fontSize: 12,
                                  marginTop: 4,
                                  color: health.requiresForce
                                    ? "var(--status-danger)"
                                    : health.kind === "offline"
                                      ? "var(--status-warn)"
                                      : "var(--text-secondary)",
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 5,
                                }}
                              >
                                {health.requiresForce && <ShieldAlert size={13} style={{ flexShrink: 0 }} />}
                                <span>{health.detail}</span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger ui-btn-sm"
                    disabled={deletingWorkstream}
                    onClick={() => void handleDeleteWorkstream()}
                  >
                    <Trash2 size={13} />
                    <span>{deletingWorkstream ? "删除中..." : "删除事项记录"}</span>
                  </button>

                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary"
                    disabled={archiving || closureBytes > WORKSTREAM_CLOSURE_MAX_BYTES}
                  >
                    {archiving ? <Loader2 size={14} className="animate-spin" /> : <Archive size={14} />}
                    <span>{archiving ? "归档执行中..." : "确认结项并归档"}</span>
                  </button>
                </div>
              </>
            )}
          </form>
        )}

        {/* Archived Workstream View inside Archive Tab */}
        {subTab === "archive" && isArchived && (
          <div style={{ maxWidth: 840, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <Archive size={16} color="var(--text-muted)" />
                  <strong style={{ fontSize: 14.5 }}>已冻结结项快照 (Closure Summary)</strong>
                </div>
                {ws.archivedAt && (
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    归档于 {formatRelativeTime(ws.archivedAt)}
                  </span>
                )}
              </div>

              <div
                style={{
                  padding: 14,
                  borderRadius: 10,
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                {ws.closureSummary?.trim() ? (
                  <MarkdownRenderer
                    content={ws.closureSummary}
                    eventId={`ws_closure_${ws.id}`}
                    theme={theme}
                  />
                ) : (
                  <div style={{ fontSize: 13, color: "var(--text-muted)" }}>未填写结项摘要。</div>
                )}
              </div>
            </section>

            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <strong style={{ fontSize: 14 }}>恢复或清理事项</strong>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={reopenRestoreSessions}
                  onChange={(e) => setReopenRestoreSessions(e.target.checked)}
                />
                <span>重新激活时同时恢复关联的已归档会话</span>
              </label>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={reopening}
                  onClick={() => void handleReopenWorkstream()}
                >
                  <ArchiveRestore size={14} />
                  <span>{reopening ? "激活中..." : "重新激活事项"}</span>
                </button>

                <button
                  type="button"
                  className="ui-btn ui-btn-danger ui-btn-sm"
                  disabled={deletingWorkstream}
                  onClick={() => void handleDeleteWorkstream()}
                >
                  <Trash2 size={14} />
                  <span>{deletingWorkstream ? "删除中..." : "删除事项记录"}</span>
                </button>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
