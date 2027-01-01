import { useCallback, useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  CheckCircle2,
  Clock,
  Edit3,
  ExternalLink,
  GitBranch,
  Loader2,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import {
  approveRecipeGate,
  cancelRecipeRun,
  deleteRecipe,
  fetchRecipeRuns,
  fetchRecipes,
  runRecipe,
  saveRecipe,
  type BotSummary,
  type RecipeInputField,
  type RecipeInputFieldType,
  type RecipeStage,
  type RecipeStageKind,
  type WorkflowRecipeRecord,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowStageRunRecord,
  type WorkflowStageRunStatus,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";

export interface WorkflowRecipesPanelProps {
  hubUrl: string;
  workstreamId?: string;
  bots?: BotSummary[];
  eventTick?: number;
  workstreamEventTick?: number;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkstream?: (workstreamId: string) => void;
  onRefreshWorkstreams?: () => void;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function formatStageDuration(
  startedAt: number | null,
  finishedAt: number | null,
  now = Date.now(),
): string {
  if (!startedAt) return "—";
  const end = finishedAt ?? now;
  const elapsedMs = Math.max(0, end - startedAt);
  if (elapsedMs < 1_000) return `${elapsedMs}ms`;
  const totalSec = Math.round(elapsedMs / 100) / 10;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return `${mins}m ${remSec}s`;
}

export function formatRunStatusMeta(status: WorkflowRunStatus): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case "running":
      return { label: "执行中", badgeClass: "ui-badge ui-badge-info" };
    case "waiting_gate":
      return { label: "待门禁审批", badgeClass: "ui-badge ui-badge-warn" };
    case "completed":
      return { label: "已完成", badgeClass: "ui-badge ui-badge-ok" };
    case "failed":
      return { label: "失败", badgeClass: "ui-badge ui-badge-danger" };
    case "cancelled":
    default:
      return { label: "已取消", badgeClass: "ui-badge" };
  }
}

export function formatStageStatusMeta(status: WorkflowStageRunStatus): {
  label: string;
  badgeClass: string;
  borderColor: string;
} {
  switch (status) {
    case "running":
      return {
        label: "执行中",
        badgeClass: "ui-badge ui-badge-info",
        borderColor: "var(--accent-primary)",
      };
    case "waiting_gate":
      return {
        label: "等待审批",
        badgeClass: "ui-badge ui-badge-warn",
        borderColor: "var(--status-warn)",
      };
    case "completed":
      return {
        label: "已完成",
        badgeClass: "ui-badge ui-badge-ok",
        borderColor: "var(--status-ok, #22c55e)",
      };
    case "failed":
      return {
        label: "失败",
        badgeClass: "ui-badge ui-badge-danger",
        borderColor: "var(--status-danger)",
      };
    case "cancelled":
      return {
        label: "已取消",
        badgeClass: "ui-badge",
        borderColor: "var(--border-hairline)",
      };
    case "pending":
    default:
      return {
        label: "待执行",
        badgeClass: "ui-badge",
        borderColor: "var(--border-hairline)",
      };
  }
}

function StageStatusIcon({ status }: { status: WorkflowStageRunStatus }) {
  switch (status) {
    case "running":
      return <Loader2 size={13} className="spin" color="var(--accent-primary)" />;
    case "waiting_gate":
      return <PauseCircle size={13} color="var(--status-warn)" />;
    case "completed":
      return <CheckCircle2 size={13} color="var(--status-ok, #22c55e)" />;
    case "failed":
      return <AlertTriangle size={13} color="var(--status-danger)" />;
    case "cancelled":
      return <Ban size={13} color="var(--text-muted)" />;
    case "pending":
    default:
      return <Clock size={13} color="var(--text-muted)" />;
  }
}

interface StageDraft {
  id: string;
  name: string;
  kind: RecipeStageKind;
  botSlug: string;
  promptTemplate: string;
  contextMode: "standard" | "minimal";
  approvalGate: boolean;
  approvalPrompt: string;
  dependsOn: string[];
  maxRetries: string;
}

interface InputDraft {
  key: string;
  label: string;
  type: RecipeInputFieldType;
  required: boolean;
  defaultValue: string;
  optionsText: string;
}

function makeEmptyStageDraft(index: number, prevStageId?: string): StageDraft {
  return {
    id: `stage-${index + 1}`,
    name: `阶段 ${index + 1}`,
    kind: "bot",
    botSlug: "",
    promptTemplate: prevStageId
      ? "基于上一阶段结果继续推进：\n\n{{prev.summary}}"
      : "请执行目标任务：{{inputs.target}}",
    contextMode: "standard",
    approvalGate: false,
    approvalPrompt: "",
    dependsOn: prevStageId ? [prevStageId] : [],
    maxRetries: "0",
  };
}

export function WorkflowRecipesPanel({
  hubUrl,
  workstreamId,
  bots = [],
  eventTick,
  workstreamEventTick,
  onOpenSession,
  onOpenWorkstream,
  onRefreshWorkstreams,
}: WorkflowRecipesPanelProps) {
  const confirm = useConfirm();

  const [recipes, setRecipes] = useState<WorkflowRecipeRecord[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedSlug, setSelectedSlug] = useState<string>("");
  const [inputValues, setInputValues] = useState<Record<string, string | boolean>>({});
  const [runTitle, setRunTitle] = useState("");
  const [launching, setLaunching] = useState(false);

  const [approvingRunId, setApprovingRunId] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);

  // Create / Edit Recipe Modal State
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRecipe, setEditingRecipe] = useState<WorkflowRecipeRecord | null>(null);
  const [draftSlug, setDraftSlug] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftTagsText, setDraftTagsText] = useState("");
  const [draftInputs, setDraftInputs] = useState<InputDraft[]>([]);
  const [draftStages, setDraftStages] = useState<StageDraft[]>([]);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [savingRecipe, setSavingRecipe] = useState(false);

  const loadData = useCallback(async () => {
    if (!hubUrl) return;
    setLoading(true);
    setError(null);
    try {
      const [recRes, runsRes] = await Promise.all([
        fetchRecipes(hubUrl),
        fetchRecipeRuns(hubUrl, {
          ...(workstreamId ? { workstreamId } : {}),
          limit: 30,
        }),
      ]);
      setRecipes(recRes.recipes ?? []);
      setRuns(runsRes.runs ?? []);
      setSelectedSlug((prev) => {
        if (prev && recRes.recipes.some((r) => r.slug === prev)) return prev;
        return recRes.recipes[0]?.slug ?? "";
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载自动化配方失败");
    } finally {
      setLoading(false);
    }
  }, [hubUrl, workstreamId]);

  useEffect(() => {
    void loadData();
  }, [loadData, eventTick, workstreamEventTick]);

  const selectedRecipe = useMemo(
    () => recipes.find((r) => r.slug === selectedSlug) ?? recipes[0] ?? null,
    [recipes, selectedSlug],
  );

  // Reset typed input defaults when switching selected recipe
  useEffect(() => {
    if (!selectedRecipe) return;
    const next: Record<string, string | boolean> = {};
    for (const field of selectedRecipe.inputs) {
      if (field.type === "boolean") {
        next[field.key] =
          field.defaultValue?.toLowerCase() === "true" || field.defaultValue === "1";
      } else if (field.type === "select") {
        next[field.key] = field.defaultValue ?? field.options?.[0] ?? "";
      } else {
        next[field.key] = field.defaultValue ?? "";
      }
    }
    setInputValues(next);
    setRunTitle("");
  }, [selectedRecipe?.slug]);

  function openCreateEditor() {
    setEditingRecipe(null);
    setDraftSlug(`custom-recipe-${Math.random().toString(36).slice(2, 6)}`);
    setDraftName("");
    setDraftDescription("");
    setDraftTagsText("automation");
    setDraftInputs([
      {
        key: "target",
        label: "目标对象",
        type: "string",
        required: true,
        defaultValue: "",
        optionsText: "",
      },
    ]);
    setDraftStages([makeEmptyStageDraft(0), makeEmptyStageDraft(1, "stage-1")]);
    setEditorError(null);
    setEditorOpen(true);
  }

  function openEditEditor(recipe: WorkflowRecipeRecord) {
    setEditingRecipe(recipe);
    setDraftSlug(recipe.slug);
    setDraftName(recipe.name);
    setDraftDescription(recipe.description ?? "");
    setDraftTagsText((recipe.tags ?? []).join(", "));
    setDraftInputs(
      recipe.inputs.map((inp) => ({
        key: inp.key,
        label: inp.label,
        type: inp.type,
        required: Boolean(inp.required),
        defaultValue: inp.defaultValue ?? "",
        optionsText: (inp.options ?? []).join(", "),
      })),
    );
    setDraftStages(
      recipe.stages.map((st) => ({
        id: st.id,
        name: st.name,
        kind: st.kind ?? "bot",
        botSlug: st.botSlug ?? st.botId ?? "",
        promptTemplate: st.promptTemplate ?? "",
        contextMode: st.contextMode ?? "standard",
        approvalGate: Boolean(st.approvalGate),
        approvalPrompt: st.approvalPrompt ?? "",
        dependsOn: [...(st.dependsOn ?? [])],
        maxRetries: String(st.maxRetries ?? 0),
      })),
    );
    setEditorError(null);
    setEditorOpen(true);
  }

  async function handleSaveRecipe(e: React.FormEvent) {
    e.preventDefault();
    setEditorError(null);

    const cleanSlug = draftSlug.trim().toLowerCase();
    if (!SLUG_RE.test(cleanSlug)) {
      setEditorError("配方 Slug 需为小写字母/数字/连字符（如 release-pipeline）");
      return;
    }
    if (!draftName.trim()) {
      setEditorError("请填写配方名称");
      return;
    }
    if (draftStages.length === 0) {
      setEditorError("至少需要 1 个执行阶段");
      return;
    }

    const inputs: RecipeInputField[] = draftInputs
      .filter((inp) => inp.key.trim().length > 0)
      .map((inp) => {
        const opts =
          inp.type === "select"
            ? inp.optionsText
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;
        return {
          key: inp.key.trim(),
          label: inp.label.trim() || inp.key.trim(),
          type: inp.type,
          required: inp.required,
          ...(inp.defaultValue.trim() ? { defaultValue: inp.defaultValue.trim() } : {}),
          ...(opts && opts.length > 0 ? { options: opts } : {}),
        };
      });

    const stages: RecipeStage[] = draftStages.map((st, idx) => {
      const retries = Number(st.maxRetries);
      return {
        id: st.id.trim() || `stage-${idx + 1}`,
        name: st.name.trim() || `阶段 ${idx + 1}`,
        kind: st.kind,
        ...(st.botSlug.trim() ? { botSlug: st.botSlug.trim() } : {}),
        promptTemplate: st.promptTemplate.trim(),
        contextMode: st.contextMode,
        ...(st.approvalGate ? { approvalGate: true } : {}),
        ...(st.approvalGate && st.approvalPrompt.trim()
          ? { approvalPrompt: st.approvalPrompt.trim() }
          : {}),
        ...(st.dependsOn.length > 0 ? { dependsOn: st.dependsOn } : {}),
        ...(Number.isInteger(retries) && retries > 0 ? { maxRetries: Math.min(5, retries) } : {}),
      };
    });

    const tags = draftTagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    setSavingRecipe(true);
    try {
      const res = await saveRecipe(hubUrl, cleanSlug, {
        slug: cleanSlug,
        name: draftName.trim(),
        description: draftDescription.trim(),
        version: (editingRecipe?.version ?? 0) + 1,
        inputs,
        stages,
        ...(tags.length > 0 ? { tags } : {}),
      });
      toast.success(`已保存配方「${res.recipe.name}」并提交到知识库`);
      setEditorOpen(false);
      setSelectedSlug(res.recipe.slug);
      await loadData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存配方失败";
      setEditorError(msg);
      toast.error(msg);
    } finally {
      setSavingRecipe(false);
    }
  }

  async function handleDeleteRecipe(recipe: WorkflowRecipeRecord) {
    const ok = await confirm({
      title: `删除自定义配方「${recipe.name}」？`,
      description: "将从 Knowledge Git 仓库移除该 recipes/<slug>.json 文件（历史运行记录不受影响）。",
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;
    setDeletingSlug(recipe.slug);
    try {
      await deleteRecipe(hubUrl, recipe.slug);
      toast.success(`已删除配方「${recipe.name}」`);
      await loadData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除配方失败");
    } finally {
      setDeletingSlug(null);
    }
  }

  async function handleLaunchRecipe(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedRecipe || !hubUrl) return;
    setLaunching(true);
    try {
      const normalizedInputs: Record<string, unknown> = {};
      for (const field of selectedRecipe.inputs) {
        const val = inputValues[field.key];
        if (field.type === "boolean") {
          normalizedInputs[field.key] = Boolean(val);
        } else if (field.type === "number") {
          const str = String(val ?? "").trim();
          if (str !== "") normalizedInputs[field.key] = Number(str);
        } else {
          const str = String(val ?? "").trim();
          if (str !== "") normalizedInputs[field.key] = str;
        }
      }
      const res = await runRecipe(hubUrl, selectedRecipe.slug, {
        inputs: normalizedInputs,
        ...(workstreamId ? { workstreamId } : {}),
        ...(runTitle.trim() ? { title: runTitle.trim() } : {}),
      });
      toast.success(`已启动配方「${selectedRecipe.name}」(Run ${res.run.id})`);
      setRunTitle("");
      await loadData();
      onRefreshWorkstreams?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动配方失败");
    } finally {
      setLaunching(false);
    }
  }

  async function handleApproveGate(run: WorkflowRunRecord, stage?: WorkflowStageRunRecord) {
    if (!hubUrl) return;
    setApprovingRunId(run.id);
    try {
      await approveRecipeGate(hubUrl, run.id, stage ? { stageId: stage.stageId } : undefined);
      toast.success(`已批准门禁，正在推进下一阶段`);
      await loadData();
      onRefreshWorkstreams?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批准门禁失败");
    } finally {
      setApprovingRunId(null);
    }
  }

  async function handleCancelRun(run: WorkflowRunRecord) {
    if (!hubUrl) return;
    setCancellingRunId(run.id);
    try {
      await cancelRecipeRun(hubUrl, run.id, "Cancelled from Workflow Recipes UI");
      toast.success(`已取消运行 ${run.id}`);
      await loadData();
      onRefreshWorkstreams?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消运行失败");
    } finally {
      setCancellingRunId(null);
    }
  }

  const botNameById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);

  return (
    <div
      data-testid="workflow-recipes-panel"
      style={{
        maxWidth: 1180,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        gap: 18,
      }}
    >
      {/* Top Action Bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Workflow size={16} color="var(--accent-primary)" />
          <strong style={{ fontSize: 14.5, fontWeight: 650, color: "var(--text-primary)" }}>
            自动化配方 (Workflow Recipes)
          </strong>
          <span className="ui-badge mono">{recipes.length} 配方</span>
          <span className="ui-badge mono">{runs.length} 运行记录</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            data-testid="recipe-new-btn"
            className="ui-btn ui-btn-primary ui-btn-xs"
            disabled={!hubUrl}
            onClick={openCreateEditor}
          >
            <Plus size={12} />
            <span>新建配方</span>
          </button>
          <button
            type="button"
            data-testid="recipe-refresh-btn"
            className="ui-btn ui-btn-xs"
            disabled={loading || !hubUrl}
            onClick={() => void loadData()}
          >
            {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
            <span>刷新</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: "var(--radius-sm)",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            fontSize: 12.5,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* Recipe Catalog + Launch Form */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
          gap: 14,
          alignItems: "start",
        }}
      >
        {/* Left: Recipe Catalog List */}
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-md, 10px)",
            background: "var(--bg-surface)",
            padding: 14,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
            配方库（内置 & Knowledge Git 托管）
          </div>
          {recipes.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "16px 0" }}>
              暂无可用配方
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {recipes.map((recipe) => {
                const isSelected = selectedRecipe?.slug === recipe.slug;
                return (
                  <div
                    key={recipe.slug}
                    data-testid={`recipe-card-${recipe.slug}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedSlug(recipe.slug)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedSlug(recipe.slug);
                      }
                    }}
                    style={{
                      padding: 11,
                      borderRadius: "var(--radius-sm)",
                      border: `1px solid ${isSelected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                      background: isSelected ? "var(--bg-subtle)" : "transparent",
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 13, color: "var(--text-primary)" }}>
                          {recipe.name}
                        </strong>
                        <span className={`ui-badge ${recipe.builtin ? "" : "ui-badge-accent"}`}>
                          {recipe.builtin ? "内置" : recipe.overridesBuiltin ? "已覆写内置" : "自定义"}
                        </span>
                      </div>
                      <span className="ui-badge mono">{recipe.stages.length} 阶段</span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.45 }}>
                      {recipe.description || "无描述"}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                        <code className="ui-badge mono">{recipe.slug}</code>
                        {(recipe.tags ?? []).slice(0, 3).map((tag) => (
                          <span key={tag} className="ui-badge">
                            #{tag}
                          </span>
                        ))}
                      </div>
                      <div style={{ display: "flex", gap: 4 }}>
                        <button
                          type="button"
                          data-testid={`recipe-edit-${recipe.slug}`}
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={(e) => {
                            e.stopPropagation();
                            openEditEditor(recipe);
                          }}
                        >
                          <Edit3 size={11} />
                          <span>编辑</span>
                        </button>
                        {!recipe.builtin && (
                          <button
                            type="button"
                            data-testid={`recipe-delete-${recipe.slug}`}
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ color: "var(--status-danger)" }}
                            disabled={deletingSlug === recipe.slug}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteRecipe(recipe);
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Selected Recipe Details & Launch Form */}
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-md, 10px)",
            background: "var(--bg-surface)",
            padding: 14,
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          {selectedRecipe ? (
            <form
              onSubmit={(e) => void handleLaunchRecipe(e)}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 650, color: "var(--text-primary)" }}>
                    {selectedRecipe.name}
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {selectedRecipe.slug} · {selectedRecipe.stages.length} stages
                  </div>
                </div>
                <button
                  type="submit"
                  data-testid="recipe-launch-btn"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={launching || !hubUrl}
                >
                  {launching ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                  <span>启动配方</span>
                </button>
              </div>

              {/* Stage Blueprint Preview */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                {selectedRecipe.stages.map((st, idx) => (
                  <div
                    key={st.id}
                    style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                  >
                    {idx > 0 && <ArrowRight size={12} color="var(--text-muted)" />}
                    <span className="ui-badge">
                      <span>{st.name}</span>
                      {st.approvalGate && (
                        <ShieldCheck
                          size={11}
                          color="var(--status-warn)"
                          aria-label="包含审批门禁"
                        />
                      )}
                    </span>
                  </div>
                ))}
              </div>

              {/* Optional Run Title */}
              {!workstreamId && (
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                    新建需求标题 (可选)
                  </span>
                  <input
                    data-testid="recipe-run-title-input"
                    className="ui-input"
                    placeholder={`Recipe: ${selectedRecipe.name}`}
                    value={runTitle}
                    onChange={(e) => setRunTitle(e.target.value)}
                  />
                </label>
              )}

              {/* Typed Inputs */}
              {selectedRecipe.inputs.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
                    配方参数 (Inputs)
                  </div>
                  {selectedRecipe.inputs.map((field) => (
                    <label
                      key={field.key}
                      style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}
                    >
                      <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                        {field.label}
                        {field.required ? " *" : ""}{" "}
                        <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {field.key}
                        </code>
                      </span>
                      {field.type === "select" ? (
                        <select
                          data-testid={`recipe-input-${field.key}`}
                          className="ui-input"
                          required={Boolean(field.required)}
                          value={String(inputValues[field.key] ?? "")}
                          onChange={(e) =>
                            setInputValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                        >
                          {(field.options ?? []).map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      ) : field.type === "boolean" ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <input
                            data-testid={`recipe-input-${field.key}`}
                            type="checkbox"
                            checked={Boolean(inputValues[field.key])}
                            onChange={(e) =>
                              setInputValues((prev) => ({ ...prev, [field.key]: e.target.checked }))
                            }
                          />
                          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            {field.description || "启用该开关"}
                          </span>
                        </div>
                      ) : (
                        <input
                          data-testid={`recipe-input-${field.key}`}
                          className="ui-input"
                          type={field.type === "number" ? "number" : "text"}
                          required={Boolean(field.required)}
                          placeholder={field.description || field.defaultValue || `输入 ${field.label}`}
                          value={String(inputValues[field.key] ?? "")}
                          onChange={(e) =>
                            setInputValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                        />
                      )}
                    </label>
                  ))}
                </div>
              )}
            </form>
          ) : (
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: 16 }}>
              从左侧选择一个自动化配方，或点击「新建配方」创建自定义多阶段工作流。
            </div>
          )}
        </div>
      </div>

      {/* Live Runs & Horizontal Stage Pipeline Stepper */}
      <div
        data-testid="recipe-runs-section"
        style={{
          border: "1px solid var(--border-hairline)",
          borderRadius: "var(--radius-md, 10px)",
          background: "var(--bg-surface)",
          padding: 14,
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 650 }}>
            <Sparkles size={14} color="var(--accent-primary)" />
            <span>运行管线 (Live Stage Pipeline)</span>
          </div>
          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            支持阶段会话跳转、门禁审批与自动串联推进
          </span>
        </div>

        {runs.length === 0 ? (
          <div
            style={{
              padding: "24px 12px",
              textAlign: "center",
              fontSize: 12.5,
              color: "var(--text-muted)",
              border: "1px dashed var(--border-hairline)",
              borderRadius: "var(--radius-sm)",
            }}
          >
            暂无配方运行记录。填写参数并点击「启动配方」开始自动化多阶段执行。
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {runs.map((run) => {
              const runMeta = formatRunStatusMeta(run.status);
              const waitingStage = run.stages.find((s) => s.status === "waiting_gate");
              const isActive = run.status === "running" || run.status === "waiting_gate";

              return (
                <div
                  key={run.id}
                  data-testid={`recipe-run-card-${run.id}`}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-subtle)",
                    padding: 12,
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  {/* Run Header */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13, color: "var(--text-primary)" }}>
                        {run.recipeName}
                      </strong>
                      <span className={runMeta.badgeClass}>{runMeta.label}</span>
                      <code className="ui-badge mono">{run.id}</code>
                      {run.origin === "hook_recipe" && (
                        <span className="ui-badge ui-badge-accent">Hook 自动触发</span>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {!workstreamId && onOpenWorkstream && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => onOpenWorkstream(run.workstreamId)}
                        >
                          <GitBranch size={11} />
                          <span>打开需求</span>
                        </button>
                      )}
                      {waitingStage && (
                        <button
                          type="button"
                          data-testid="recipe-approve-gate-btn"
                          className="ui-btn ui-btn-primary ui-btn-xs"
                          disabled={approvingRunId === run.id}
                          onClick={() => void handleApproveGate(run, waitingStage)}
                        >
                          {approvingRunId === run.id ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <ShieldCheck size={12} />
                          )}
                          <span>批准并继续下一阶段</span>
                        </button>
                      )}
                      {isActive && (
                        <button
                          type="button"
                          data-testid="recipe-cancel-run-btn"
                          className="ui-btn ui-btn-xs"
                          style={{ color: "var(--status-danger)" }}
                          disabled={cancellingRunId === run.id}
                          onClick={() => void handleCancelRun(run)}
                        >
                          {cancellingRunId === run.id ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Ban size={12} />
                          )}
                          <span>取消</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Horizontal Stage Pipeline Stepper */}
                  <div
                    data-testid="recipe-stage-stepper"
                    style={{
                      display: "flex",
                      alignItems: "stretch",
                      gap: 8,
                      overflowX: "auto",
                      paddingBottom: 4,
                    }}
                  >
                    {run.stages.map((stage, idx) => {
                      const stMeta = formatStageStatusMeta(stage.status);
                      const botLabel = stage.botId ? botNameById.get(stage.botId) : null;
                      return (
                        <div
                          key={stage.stageId}
                          style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}
                        >
                          {idx > 0 && <ArrowRight size={14} color="var(--text-muted)" />}
                          <div
                            data-testid={`recipe-stage-${stage.stageId}`}
                            style={{
                              minWidth: 195,
                              maxWidth: 250,
                              padding: "9px 10px",
                              borderRadius: "var(--radius-sm)",
                              border: `1px solid ${stMeta.borderColor}`,
                              background: "var(--bg-surface)",
                              display: "flex",
                              flexDirection: "column",
                              gap: 5,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 6,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                <StageStatusIcon status={stage.status} />
                                <span
                                  style={{
                                    fontSize: 12.5,
                                    fontWeight: 600,
                                    color: "var(--text-primary)",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                  title={stage.stageName}
                                >
                                  {stage.stageName}
                                </span>
                              </div>
                              <span className={stMeta.badgeClass} style={{ fontSize: 10.5 }}>
                                {stMeta.label}
                              </span>
                            </div>

                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 6,
                                fontSize: 11,
                                color: "var(--text-muted)",
                              }}
                            >
                              <span className="mono">
                                {formatStageDuration(stage.startedAt, stage.finishedAt)}
                              </span>
                              {botLabel && <span>{botLabel}</span>}
                              {stage.approvalGate && (
                                <span style={{ color: "var(--status-warn)", fontWeight: 550 }}>
                                  Gate
                                </span>
                              )}
                            </div>

                            {stage.errorText && (
                              <div
                                style={{
                                  fontSize: 11,
                                  color: "var(--status-danger)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                                title={stage.errorText}
                              >
                                {stage.errorText}
                              </div>
                            )}

                            {stage.sessionId && onOpenSession && (
                              <button
                                type="button"
                                data-testid={`recipe-stage-jump-${stage.stageId}`}
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                style={{ justifyContent: "flex-start", padding: "2px 6px", marginTop: 2 }}
                                onClick={() => onOpenSession(stage.sessionId!)}
                              >
                                <ExternalLink size={11} />
                                <span>跳转会话</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {run.errorText && (
                    <div style={{ fontSize: 11.5, color: "var(--status-danger)" }}>
                      错误：{run.errorText}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Create / Edit Recipe Modal */}
      <Dialog.Root open={editorOpen} onOpenChange={setEditorOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" style={{ zIndex: 70 }} />
          <Dialog.Content
            data-testid="recipe-editor-modal"
            className="radix-content"
            style={{
              zIndex: 71,
              width: "min(720px, calc(100vw - 24px))",
              maxHeight: "calc(var(--nous-vh, 100vh) - 48px)",
              overflowY: "auto",
              padding: 20,
            }}
            aria-describedby="recipe-editor-desc"
          >
            <form
              onSubmit={(e) => void handleSaveRecipe(e)}
              style={{ display: "flex", flexDirection: "column", gap: 14 }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                <div>
                  <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                    {editingRecipe ? `编辑配方 · ${editingRecipe.slug}` : "新建自动化配方"}
                  </Dialog.Title>
                  <Dialog.Description
                    id="recipe-editor-desc"
                    style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-muted)" }}
                  >
                    配方以 JSON 存入 Knowledge Git 仓库 (`recipes/&lt;slug&gt;.json`)，自动执行 DAG 无环校验与密钥脱敏红线检查。
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
                    <X size={15} />
                  </button>
                </Dialog.Close>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Slug *</span>
                  <input
                    data-testid="recipe-editor-slug"
                    className="ui-input mono"
                    required
                    disabled={Boolean(editingRecipe)}
                    value={draftSlug}
                    onChange={(e) => setDraftSlug(e.target.value)}
                    placeholder="pr-audit-custom"
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>名称 *</span>
                  <input
                    data-testid="recipe-editor-name"
                    className="ui-input"
                    required
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder="例如 发布前多阶段审计"
                  />
                </label>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>描述</span>
                  <input
                    className="ui-input"
                    value={draftDescription}
                    onChange={(e) => setDraftDescription(e.target.value)}
                    placeholder="描述该自动化配方的适用场景"
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>标签 (逗号分隔)</span>
                  <input
                    className="ui-input"
                    value={draftTagsText}
                    onChange={(e) => setDraftTagsText(e.target.value)}
                    placeholder="engineering, qa"
                  />
                </label>
              </div>

              {/* Inputs Builder */}
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>输入参数 (Inputs)</span>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    onClick={() =>
                      setDraftInputs((prev) => [
                        ...prev,
                        {
                          key: `param_${prev.length + 1}`,
                          label: `参数 ${prev.length + 1}`,
                          type: "string",
                          required: false,
                          defaultValue: "",
                          optionsText: "",
                        },
                      ])
                    }
                  >
                    <Plus size={11} />
                    <span>添加参数</span>
                  </button>
                </div>
                {draftInputs.map((inp, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr 100px 1fr auto",
                      gap: 6,
                      alignItems: "center",
                    }}
                  >
                    <input
                      className="ui-input mono"
                      placeholder="key"
                      value={inp.key}
                      onChange={(e) =>
                        setDraftInputs((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item)),
                        )
                      }
                    />
                    <input
                      className="ui-input"
                      placeholder="显示名称"
                      value={inp.label}
                      onChange={(e) =>
                        setDraftInputs((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, label: e.target.value } : item)),
                        )
                      }
                    />
                    <select
                      className="ui-input"
                      value={inp.type}
                      onChange={(e) =>
                        setDraftInputs((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, type: e.target.value as RecipeInputFieldType } : item,
                          ),
                        )
                      }
                    >
                      <option value="string">string</option>
                      <option value="number">number</option>
                      <option value="boolean">boolean</option>
                      <option value="select">select</option>
                    </select>
                    <input
                      className="ui-input"
                      placeholder={inp.type === "select" ? "选项: a, b, c" : "默认值"}
                      value={inp.type === "select" ? inp.optionsText : inp.defaultValue}
                      onChange={(e) =>
                        setDraftInputs((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? inp.type === "select"
                                ? { ...item, optionsText: e.target.value }
                                : { ...item, defaultValue: e.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setDraftInputs((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>

              {/* Stages Builder */}
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>执行阶段 (Stages · DAG)</span>
                  <button
                    type="button"
                    data-testid="recipe-editor-add-stage"
                    className="ui-btn ui-btn-xs"
                    disabled={draftStages.length >= 12}
                    onClick={() =>
                      setDraftStages((prev) => [
                        ...prev,
                        makeEmptyStageDraft(prev.length, prev[prev.length - 1]?.id),
                      ])
                    }
                  >
                    <Plus size={11} />
                    <span>添加阶段</span>
                  </button>
                </div>

                {draftStages.map((st, idx) => {
                  const otherStages = draftStages.filter((_, i) => i !== idx);
                  return (
                    <div
                      key={idx}
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        padding: 10,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr auto", gap: 6 }}>
                        <input
                          className="ui-input mono"
                          placeholder="stage id"
                          value={st.id}
                          onChange={(e) =>
                            setDraftStages((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, id: e.target.value } : item)),
                            )
                          }
                        />
                        <input
                          className="ui-input"
                          placeholder="阶段名称"
                          value={st.name}
                          onChange={(e) =>
                            setDraftStages((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item)),
                            )
                          }
                        />
                        <select
                          className="ui-input"
                          value={st.botSlug}
                          onChange={(e) =>
                            setDraftStages((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, botSlug: e.target.value } : item)),
                            )
                          }
                        >
                          <option value="">默认 Bot</option>
                          {bots.map((b) => (
                            <option key={b.id} value={b.slug || b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          disabled={draftStages.length <= 1}
                          onClick={() => setDraftStages((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>

                      <textarea
                        className="ui-input mono"
                        rows={2}
                        placeholder="Prompt 模板，支持 {{inputs.key}} 和 {{prev.summary}}"
                        value={st.promptTemplate}
                        onChange={(e) =>
                          setDraftStages((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, promptTemplate: e.target.value } : item,
                            ),
                          )
                        }
                      />

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                          fontSize: 12,
                        }}
                      >
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <input
                            data-testid={`recipe-editor-stage-gate-${idx}`}
                            type="checkbox"
                            checked={st.approvalGate}
                            onChange={(e) =>
                              setDraftStages((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, approvalGate: e.target.checked } : item,
                                ),
                              )
                            }
                          />
                          <span>完成后暂停等待人工审批门禁 (approvalGate)</span>
                        </label>

                        {otherStages.length > 0 && (
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span style={{ color: "var(--text-muted)", fontSize: 11.5 }}>依赖阶段:</span>
                            {otherStages.map((other) => {
                              const checked = st.dependsOn.includes(other.id);
                              return (
                                <label
                                  key={other.id}
                                  style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 11.5 }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      const nextDeps = e.target.checked
                                        ? [...st.dependsOn, other.id]
                                        : st.dependsOn.filter((d) => d !== other.id);
                                      setDraftStages((prev) =>
                                        prev.map((item, i) =>
                                          i === idx ? { ...item, dependsOn: nextDeps } : item,
                                        ),
                                      );
                                    }}
                                  />
                                  <span className="mono">{other.id}</span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {st.approvalGate && (
                        <input
                          className="ui-input"
                          placeholder="审批门禁提示语（可选）"
                          value={st.approvalPrompt}
                          onChange={(e) =>
                            setDraftStages((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, approvalPrompt: e.target.value } : item,
                              ),
                            )
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>

              {editorError && (
                <div
                  data-testid="recipe-editor-error"
                  style={{
                    fontSize: 12,
                    color: "var(--status-danger)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--status-danger-bg)",
                  }}
                >
                  {editorError}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-sm"
                  onClick={() => setEditorOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="recipe-editor-submit"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={savingRecipe}
                >
                  {savingRecipe ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                  <span>保存配方</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
