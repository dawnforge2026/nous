import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  Bookmark,
  Copy,
  Eye,
  Plus,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { BotSummary } from "../lib/api.js";
import {
  deletePromptTemplate,
  dispatchPromptTemplatesChanged,
  extractTemplateVariables,
  fetchPromptTemplates,
  filterPromptTemplates,
  OPEN_TEMPLATE_MANAGER_EVENT,
  PROMPT_TEMPLATE_CATEGORIES,
  PROMPT_TEMPLATE_CATEGORY_LABELS,
  PROMPT_TEMPLATE_SOURCE_LABELS,
  renderPromptTemplate,
  savePromptTemplate,
  slugifyTemplateTitle,
  TEMPLATE_SLUG_RE,
  type OpenTemplateManagerDetail,
  type PromptTemplateCategory,
  type PromptTemplateRecord,
  type PromptTemplateScope,
} from "../lib/prompt-templates.js";
import { useConfirm } from "./ConfirmDialog.js";

export interface PromptTemplateManagerModalProps {
  hubUrl: string;
  bots: BotSummary[];
  activeBotId?: string | null;
  /** Optional controlled open state for tests or embedded usage. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Optional callback to immediately insert a template from the manager. */
  onUseTemplate?: (tpl: PromptTemplateRecord) => void;
  /** Optional initial event detail passed when lazily mounted from `OPEN_TEMPLATE_MANAGER_EVENT`. */
  initialOpenDetail?: OpenTemplateManagerDetail | null;
}

interface TemplateFormState {
  name: string;
  title: string;
  description: string;
  category: PromptTemplateCategory;
  scope: PromptTemplateScope;
  botId: string;
  ownerBotId: string;
  body: string;
  isEditingExisting: boolean;
  originalSource: PromptTemplateRecord["source"] | null;
}

function emptyForm(activeBotId?: string | null): TemplateFormState {
  return {
    name: "",
    title: "",
    description: "",
    category: "engineering",
    scope: "global",
    botId: activeBotId ?? "",
    ownerBotId: "",
    body: "",
    isEditingExisting: false,
    originalSource: null,
  };
}

/**
 * Resolves which `botId` should be reloaded after saving a prompt template so a newly
 * saved `scope="bot"` template stays visible and selected instead of vanishing or re-binding
 * to a different Bot's same-slug template.
 */
export function resolvePromptTemplateReloadBotId(
  savedScope: PromptTemplateScope,
  savedBotId: string,
  contextBotId: string,
  activeBotId: string | null | undefined,
): string | undefined {
  if (savedScope === "bot" && savedBotId.trim()) {
    return savedBotId.trim();
  }
  return contextBotId.trim() || activeBotId?.trim() || undefined;
}

/**
 * Resolves the owning `botId` when deleting a `scope="bot"` template.
 * Always prioritizes the template's owning/form botId over ambient context so deleting
 * Bot B's template can never accidentally target Bot A.
 */
export function resolvePromptTemplateDeleteBotId(
  ownerBotId: string,
  formBotId: string,
  contextBotId: string,
  activeBotId: string | null | undefined,
): string | undefined {
  return ownerBotId.trim() || formBotId.trim() || contextBotId.trim() || activeBotId?.trim() || undefined;
}

/**
 * Pure dirty-state comparator for PromptTemplateManagerModal unsaved-edit protection.
 */
export function isPromptTemplateFormDirty(
  form: Pick<TemplateFormState, "name" | "title" | "description" | "category" | "scope" | "botId" | "body">,
  baseline: Pick<TemplateFormState, "name" | "title" | "description" | "category" | "scope" | "botId" | "body"> | null,
  isPureBuiltin: boolean,
): boolean {
  if (isPureBuiltin || !baseline) return false;
  if (
    form.name !== baseline.name ||
    form.title !== baseline.title ||
    form.description !== baseline.description ||
    form.category !== baseline.category ||
    form.scope !== baseline.scope ||
    form.body !== baseline.body
  ) {
    return true;
  }
  if (form.scope === "bot" && form.botId !== baseline.botId) {
    return true;
  }
  return false;
}

export function PromptTemplateManagerModal({
  hubUrl,
  bots,
  activeBotId = null,
  open: controlledOpen,
  onOpenChange,
  onUseTemplate,
  initialOpenDetail = null,
}: PromptTemplateManagerModalProps) {
  const confirm = useConfirm();
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof controlledOpen === "boolean";
  const open = isControlled ? controlledOpen : internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const [templates, setTemplates] = useState<PromptTemplateRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<PromptTemplateCategory | "all">("all");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [contextBotId, setContextBotId] = useState<string>(activeBotId ?? "");
  const [form, setForm] = useState<TemplateFormState>(() => emptyForm(activeBotId));
  const [baselineForm, setBaselineForm] = useState<TemplateFormState | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const loadCtrlRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);
  const confirmingDiscardRef = useRef(false);
  const skipNextContextReloadRef = useRef<string | null>(null);
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);

  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;
    loadCtrlRef.current?.abort();
    loadCtrlRef.current = null;
    loadSeqRef.current += 1;
    skipNextContextReloadRef.current = null;
    setTemplates([]);
    setSelectedSlug(null);
    setCreatingNew(false);
    setBaselineForm(null);
    setFormError(null);
  }, [hubUrl]);

  const loadTemplates = useCallback(
    async (botRef?: string) => {
      const targetHubUrl = hubUrl;
      if (!targetHubUrl) return;
      loadCtrlRef.current?.abort();
      const ctrl = new AbortController();
      loadCtrlRef.current = ctrl;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const list = await fetchPromptTemplates(targetHubUrl, {
          ...(botRef ? { botId: botRef } : {}),
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || seq !== loadSeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        setTemplates(list);
      } catch (err) {
        if (ctrl.signal.aborted || seq !== loadSeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        toast.error(err instanceof Error ? err.message : "加载提示词模板失败");
      } finally {
        if (!ctrl.signal.aborted && seq === loadSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setLoading(false);
        }
      }
    },
    [hubUrl],
  );

  // Abort any in-flight load on unmount or when modal closes
  useEffect(() => {
    if (!open) {
      loadCtrlRef.current?.abort();
      loadCtrlRef.current = null;
      loadSeqRef.current += 1;
      skipNextContextReloadRef.current = null;
      setLoading(false);
    }
    return () => {
      loadCtrlRef.current?.abort();
    };
  }, [open]);

  const applyOpenDetail = useCallback(
    (detail?: OpenTemplateManagerDetail | null) => {
      const resolvedBotId = detail?.botId !== undefined ? (detail.botId ?? "") : (activeBotId ?? "");
      setContextBotId(resolvedBotId);
      setFormError(null);
      setShowPreview(false);
      if (detail?.mode === "create" || detail?.prefillBody) {
        const title = detail?.prefillTitle?.trim() || "";
        const nextForm: TemplateFormState = {
          name: title ? slugifyTemplateTitle(title) : "",
          title,
          description: "",
          category: "custom",
          scope: "global",
          botId: resolvedBotId || bots[0]?.id || "",
          ownerBotId: "",
          body: detail?.prefillBody ?? "",
          isEditingExisting: false,
          originalSource: null,
        };
        setCreatingNew(true);
        setSelectedSlug(null);
        setForm(nextForm);
        setBaselineForm(nextForm);
      } else {
        setCreatingNew(false);
      }
      setOpen(true);
    },
    [activeBotId, bots, setOpen],
  );

  const initialDetailAppliedRef = useRef(false);
  useEffect(() => {
    if (initialDetailAppliedRef.current || initialOpenDetail === null) return;
    initialDetailAppliedRef.current = true;
    applyOpenDetail(initialOpenDetail);
  }, [initialOpenDetail, applyOpenDetail]);

  // Listen to global `nous:open-template-manager` trigger from Composer, TurnBlock, BotHubView, SettingsView, CommandPalette
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<OpenTemplateManagerDetail | undefined>).detail;
      applyOpenDetail(detail);
    };
    window.addEventListener(OPEN_TEMPLATE_MANAGER_EVENT, handler);
    return () => window.removeEventListener(OPEN_TEMPLATE_MANAGER_EVENT, handler);
  }, [applyOpenDetail]);

  useEffect(() => {
    if (!open) return;
    const effectiveBotId = contextBotId || activeBotId || undefined;
    if (skipNextContextReloadRef.current && skipNextContextReloadRef.current === effectiveBotId) {
      skipNextContextReloadRef.current = null;
      return;
    }
    skipNextContextReloadRef.current = null;
    void loadTemplates(effectiveBotId);
  }, [open, contextBotId, activeBotId, loadTemplates]);

  const filteredTemplates = useMemo(
    () => filterPromptTemplates(templates, searchQuery, categoryFilter),
    [templates, searchQuery, categoryFilter],
  );

  const selectedTemplate = useMemo(
    () => (selectedSlug ? templates.find((t) => t.name === selectedSlug) ?? null : null),
    [templates, selectedSlug],
  );

  const isViewingPureBuiltin = !creatingNew && selectedTemplate?.source === "builtin";
  const isDirty = useMemo(
    () => isPromptTemplateFormDirty(form, baselineForm, isViewingPureBuiltin),
    [form, baselineForm, isViewingPureBuiltin],
  );

  const confirmDiscardIfDirty = useCallback(
    async (actionLabel: string): Promise<boolean> => {
      if (!isDirty) return true;
      if (confirmingDiscardRef.current) return false;
      confirmingDiscardRef.current = true;
      try {
        return await confirm({
          title: "放弃未保存的模板修改？",
          description: `当前提示词模板仍有未保存的编辑内容，${actionLabel}后这些修改将会丢失。`,
          confirmLabel: "放弃修改",
          cancelLabel: "继续编辑",
          variant: "danger",
        });
      } finally {
        confirmingDiscardRef.current = false;
      }
    },
    [confirm, isDirty],
  );

  const handleRequestOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        setOpen(true);
        return;
      }
      if (!isDirty) {
        setOpen(false);
        return;
      }
      void confirmDiscardIfDirty("关闭弹窗").then((ok) => {
        if (ok) {
          setBaselineForm(null);
          setOpen(false);
        }
      });
    },
    [confirmDiscardIfDirty, isDirty, setOpen],
  );

  // Auto-select first template when list opens in browse mode
  useEffect(() => {
    if (!open || creatingNew) return;
    if (!selectedSlug && templates.length > 0) {
      const first = templates[0]!;
      const resolvedOwnerBotId =
        first.source === "bot" ? (contextBotId || activeBotId || bots[0]?.id || "") : "";
      const nextForm: TemplateFormState = {
        name: first.name,
        title: first.title,
        description: first.description,
        category: first.category,
        scope: first.source === "bot" ? "bot" : "global",
        botId: resolvedOwnerBotId || contextBotId || activeBotId || bots[0]?.id || "",
        ownerBotId: resolvedOwnerBotId,
        body: first.body,
        isEditingExisting: true,
        originalSource: first.source,
      };
      setSelectedSlug(first.name);
      setForm(nextForm);
      setBaselineForm(nextForm);
    }
  }, [open, creatingNew, selectedSlug, templates, contextBotId, activeBotId, bots]);

  const selectTemplateForView = async (tpl: PromptTemplateRecord) => {
    if (!creatingNew && selectedSlug === tpl.name) return;
    if (!(await confirmDiscardIfDirty("切换模板"))) return;
    const resolvedOwnerBotId =
      tpl.source === "bot" ? (contextBotId || activeBotId || bots[0]?.id || "") : "";
    const nextForm: TemplateFormState = {
      name: tpl.name,
      title: tpl.title,
      description: tpl.description,
      category: tpl.category,
      scope: tpl.source === "bot" ? "bot" : "global",
      botId: resolvedOwnerBotId || contextBotId || activeBotId || bots[0]?.id || "",
      ownerBotId: resolvedOwnerBotId,
      body: tpl.body,
      isEditingExisting: true,
      originalSource: tpl.source,
    };
    setCreatingNew(false);
    setSelectedSlug(tpl.name);
    setFormError(null);
    setShowPreview(false);
    setForm(nextForm);
    setBaselineForm(nextForm);
  };

  const handleStartNew = async () => {
    if (!(await confirmDiscardIfDirty("新建模板"))) return;
    const nextForm = emptyForm(contextBotId || activeBotId || bots[0]?.id || "");
    setCreatingNew(true);
    setSelectedSlug(null);
    setFormError(null);
    setShowPreview(false);
    setForm(nextForm);
    setBaselineForm(nextForm);
  };

  const handleCustomizeBuiltin = async (tpl: PromptTemplateRecord) => {
    if (!(await confirmDiscardIfDirty("复制内置模板"))) return;
    const nextForm: TemplateFormState = {
      name: tpl.name,
      title: `${tpl.title} (自定义)`,
      description: tpl.description,
      category: tpl.category,
      scope: "global",
      botId: contextBotId || activeBotId || bots[0]?.id || "",
      ownerBotId: "",
      body: tpl.body,
      isEditingExisting: false,
      originalSource: null,
    };
    setCreatingNew(true);
    setSelectedSlug(null);
    setFormError(null);
    setShowPreview(false);
    setForm(nextForm);
    setBaselineForm(nextForm);
  };

  const detectedVars = useMemo(() => extractTemplateVariables(form.body), [form.body]);
  const livePreview = useMemo(
    () =>
      renderPromptTemplate(
        { body: form.body, variables: detectedVars },
        Object.fromEntries(detectedVars.map((v) => [v.name, `<${v.name}>`])),
      ),
    [form.body, detectedVars],
  );

  const handleSave = async () => {
    setFormError(null);
    const cleanName = form.name.trim().toLowerCase();
    const cleanTitle = form.title.trim();
    const cleanBody = form.body.trim();
    if (!TEMPLATE_SLUG_RE.test(cleanName)) {
      setFormError("模板标识（slug）需为小写字母/数字开头，仅含 a-z、0-9、-、_");
      return;
    }
    if (!cleanTitle) {
      setFormError("请输入模板标题");
      return;
    }
    if (!cleanBody) {
      setFormError("请输入提示词正文内容");
      return;
    }
    if (form.scope === "bot" && !form.botId) {
      setFormError("Bot 专属模板必须选择目标 Bot");
      return;
    }

    const savedScope = form.scope;
    const savedBotId = savedScope === "bot" ? form.botId : "";
    const targetHubUrl = hubUrl;
    setSaving(true);
    try {
      const saved = await savePromptTemplate(targetHubUrl, {
        name: cleanName,
        title: cleanTitle,
        description: form.description.trim(),
        category: form.category,
        scope: savedScope,
        ...(savedScope === "bot" ? { botId: savedBotId } : {}),
        body: form.body,
      });
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已保存模板 /${saved.template.name}（已提交至 Knowledge Git）`);
      dispatchPromptTemplatesChanged();
      const reloadBotId = resolvePromptTemplateReloadBotId(
        savedScope,
        savedBotId,
        contextBotId,
        activeBotId,
      );
      const shouldSyncContextBot =
        savedScope === "bot" && Boolean(savedBotId) && savedBotId !== contextBotId;
      await loadTemplates(reloadBotId);
      if (hubUrlRef.current !== targetHubUrl) return;
      if (shouldSyncContextBot) {
        skipNextContextReloadRef.current = savedBotId;
        setContextBotId(savedBotId);
      }
      const nextForm: TemplateFormState = {
        name: saved.template.name,
        title: saved.template.title,
        description: saved.template.description,
        category: saved.template.category,
        scope: saved.template.source === "bot" ? "bot" : "global",
        botId: savedBotId || form.botId,
        ownerBotId: saved.template.source === "bot" ? savedBotId : "",
        body: saved.template.body,
        isEditingExisting: true,
        originalSource: saved.template.source,
      };
      setCreatingNew(false);
      setSelectedSlug(saved.template.name);
      setForm(nextForm);
      setBaselineForm(nextForm);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存模板失败";
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedTemplate || selectedTemplate.source === "builtin") return;
    const ok = await confirm({
      title: `删除提示词模板 /${selectedTemplate.name}？`,
      description: selectedTemplate.overridesBuiltin
        ? "删除自定义覆盖后，将自动恢复同名的内置默认模板。"
        : "将从 Knowledge Git 仓库移除此模板并记录一次删除提交。",
      confirmLabel: "确认删除",
      cancelLabel: "取消",
      variant: "danger",
    });
    if (!ok) return;

    const targetHubUrl = hubUrl;
    setDeleting(true);
    try {
      const scope: PromptTemplateScope = selectedTemplate.source === "bot" ? "bot" : "global";
      const deleteBotId =
        scope === "bot"
          ? resolvePromptTemplateDeleteBotId(form.ownerBotId, form.botId, contextBotId, activeBotId)
          : undefined;
      await deletePromptTemplate(targetHubUrl, selectedTemplate.name, {
        scope,
        ...(scope === "bot" && deleteBotId ? { botId: deleteBotId } : {}),
      });
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已删除模板 /${selectedTemplate.name}`);
      dispatchPromptTemplatesChanged();
      setSelectedSlug(null);
      setBaselineForm(null);
      await loadTemplates(
        scope === "bot" && deleteBotId ? deleteBotId : contextBotId || activeBotId || undefined,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除模板失败");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={handleRequestOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          data-testid="prompt-template-manager-modal"
          style={{
            maxWidth: 880,
            width: "min(94vw, 880px)",
            height: "min(82vh, 660px)",
            padding: 0,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          {/* Header */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "14px 18px",
              borderBottom: "1px solid var(--border-hairline)",
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Bookmark size={16} style={{ color: "var(--accent-primary)" }} />
              <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                提示词模板管理
              </Dialog.Title>
              <span className="ui-badge">Git 版本管理</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                data-testid="template-manager-new-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                onClick={() => void handleStartNew()}
              >
                <Plus size={12.5} />
                <span>新建模板</span>
              </button>
              <Dialog.Close asChild>
                <button type="button" className="nous-icon-btn" aria-label="关闭提示词模板管理">
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          <Dialog.Description style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>
            创建、编辑、预览或删除保存在 Knowledge Git 仓库中的斜杠提示词模板。
          </Dialog.Description>

          {/* Two-column body (stacks vertically on <=720px) */}
          <div className="nous-split-pane">
            {/* Left sidebar list */}
            <div
              className="nous-split-pane-sidebar"
              style={{
                background: "var(--bg-subtle)",
              }}
            >
              <div style={{ padding: 10, display: "flex", flexDirection: "column", gap: 7, borderBottom: "1px solid var(--border-hairline)" }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "0 8px",
                    height: 30,
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-surface)",
                  }}
                >
                  <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="筛选模板..."
                    aria-label="筛选模板"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      border: "none",
                      outline: "none",
                      background: "transparent",
                      color: "var(--text-primary)",
                      fontSize: 12,
                    }}
                  />
                </div>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  {(["all", ...PROMPT_TEMPLATE_CATEGORIES] as const).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      className={`ui-btn ui-btn-xs ${categoryFilter === cat ? "ui-btn-primary" : "ui-btn-ghost"}`}
                      style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                      onClick={() => setCategoryFilter(cat)}
                    >
                      {cat === "all" ? "全部" : PROMPT_TEMPLATE_CATEGORY_LABELS[cat]}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ flex: 1, overflowY: "auto", padding: 6, display: "flex", flexDirection: "column", gap: 3 }}>
                {loading && templates.length === 0 ? (
                  <div style={{ padding: 16, fontSize: 12, color: "var(--text-muted)", textAlign: "center" }}>
                    加载中...
                  </div>
                ) : filteredTemplates.length === 0 ? (
                  <div style={{ padding: 16, fontSize: 12, color: "var(--text-muted)", textAlign: "center" }}>
                    暂无匹配模板
                  </div>
                ) : (
                  filteredTemplates.map((tpl) => {
                    const active = !creatingNew && selectedSlug === tpl.name;
                    return (
                      <button
                        key={tpl.name}
                        type="button"
                        data-testid={`template-manager-item-${tpl.name}`}
                        className="sidebar-nav-item"
                        data-active={active}
                        style={{
                          padding: "7px 9px",
                          flexDirection: "column",
                          alignItems: "stretch",
                          gap: 3,
                        }}
                        onClick={() => void selectTemplateForView(tpl)}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 5 }}>
                          <span className="mono" style={{ fontSize: 12, fontWeight: 650, overflow: "hidden", textOverflow: "ellipsis" }}>
                            /{tpl.name}
                          </span>
                          <span
                            className={`ui-badge ${tpl.source === "builtin" ? "" : "ui-badge-accent"}`}
                            style={{ fontSize: 10, padding: "0 5px", flexShrink: 0 }}
                          >
                            {PROMPT_TEMPLATE_SOURCE_LABELS[tpl.source]}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {tpl.title}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right editor / inspector pane */}
            <div className="nous-split-pane-main">
              <div style={{ flex: 1, overflowY: "auto", padding: "16px 18px", display: "flex", flexDirection: "column", gap: 12 }}>
                {isViewingPureBuiltin && selectedTemplate ? (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "8px 12px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      fontSize: 12,
                    }}
                  >
                    <span style={{ color: "var(--text-secondary)" }}>
                      此模板为系统<strong>内置</strong>只读模板；点击右侧按钮可复制并保存为你的自定义版本。
                    </span>
                    <button
                      type="button"
                      data-testid="template-customize-builtin-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      style={{ flexShrink: 0 }}
                      onClick={() => void handleCustomizeBuiltin(selectedTemplate)}
                    >
                      <Copy size={12} />
                      <span>复制并自定义</span>
                    </button>
                  </div>
                ) : null}

                {formError && (
                  <div
                    data-testid="template-form-error"
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--status-danger)",
                      background: "color-mix(in srgb, var(--status-danger) 10%, var(--bg-surface))",
                      color: "var(--status-danger)",
                      fontSize: 12,
                    }}
                  >
                    {formError}
                  </div>
                )}

                <div className="nous-form-grid-2">
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                      斜杠标识 (slug)
                    </span>
                    <input
                      type="text"
                      className="ui-input mono"
                      data-testid="template-form-name"
                      disabled={isViewingPureBuiltin}
                      value={form.name}
                      onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                      placeholder="例如：release-audit"
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                      显示标题
                    </span>
                    <input
                      type="text"
                      className="ui-input"
                      data-testid="template-form-title"
                      disabled={isViewingPureBuiltin}
                      value={form.title}
                      onChange={(e) => {
                        const nextTitle = e.target.value;
                        setForm((f) => ({
                          ...f,
                          title: nextTitle,
                          ...(!f.isEditingExisting && !f.name ? { name: slugifyTemplateTitle(nextTitle) } : {}),
                        }));
                      }}
                      placeholder="例如：发布前检查清单"
                    />
                  </label>
                </div>

                <div className="nous-form-grid-2">
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                      分类
                    </span>
                    <select
                      className="ui-select"
                      data-testid="template-form-category"
                      disabled={isViewingPureBuiltin}
                      value={form.category}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, category: e.target.value as PromptTemplateCategory }))
                      }
                    >
                      {PROMPT_TEMPLATE_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {PROMPT_TEMPLATE_CATEGORY_LABELS[cat]} ({cat})
                        </option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                      存储作用域
                    </span>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <select
                        className="ui-select"
                        data-testid="template-form-scope"
                        disabled={isViewingPureBuiltin}
                        value={form.scope}
                        onChange={(e) =>
                          setForm((f) => ({ ...f, scope: e.target.value as PromptTemplateScope }))
                        }
                        style={{ flex: 1, minWidth: 120 }}
                      >
                        <option value="global">全局共享 (global/templates)</option>
                        {bots.length > 0 && <option value="bot">Bot 专属 (bots/slug/templates)</option>}
                      </select>
                      {form.scope === "bot" && bots.length > 0 && (
                        <select
                          className="ui-select"
                          data-testid="template-form-bot-select"
                          disabled={isViewingPureBuiltin}
                          value={form.botId}
                          onChange={(e) => setForm((f) => ({ ...f, botId: e.target.value }))}
                          style={{ flex: 1, minWidth: 120 }}
                        >
                          {bots.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </label>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                    简介（可选）
                  </span>
                  <input
                    type="text"
                    className="ui-input"
                    data-testid="template-form-description"
                    disabled={isViewingPureBuiltin}
                    value={form.description}
                    onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                    placeholder="简述适用场景，便于斜杠菜单快速筛选"
                  />
                </label>

                <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                      提示词正文（使用 <code className="mono">{`{{variable}}`}</code> 自动声明变量）
                    </span>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setShowPreview((v) => !v)}
                    >
                      <Eye size={12} />
                      <span>{showPreview ? "返回编辑" : "预览渲染"}</span>
                    </button>
                  </div>

                  {showPreview ? (
                    <pre
                      style={{
                        margin: 0,
                        padding: 12,
                        minHeight: 160,
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-hairline)",
                        background: "var(--bg-subtle)",
                        fontSize: 13,
                        lineHeight: 1.6,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        fontFamily: "inherit",
                      }}
                    >
                      {livePreview.rendered || "（正文为空）"}
                    </pre>
                  ) : (
                    <textarea
                      className="ui-input"
                      data-testid="template-form-body"
                      disabled={isViewingPureBuiltin}
                      rows={8}
                      value={form.body}
                      onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
                      placeholder="例如：请对 {{target}} 进行全面代码审查，重点关注 {{focus}}..."
                      style={{
                        minHeight: 160,
                        resize: "vertical",
                        fontFamily: "var(--font-mono)",
                        fontSize: 12.5,
                        lineHeight: 1.55,
                        padding: "9px 10px",
                      }}
                    />
                  )}

                  {detectedVars.length > 0 && (
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
                      <span style={{ color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <Sparkles size={11.5} />
                        检测到变量：
                      </span>
                      {detectedVars.map((v) => (
                        <code key={v.name} className="ui-badge mono">
                          {`{{${v.name}}}`}
                        </code>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Footer actions */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "10px 18px",
                  borderTop: "1px solid var(--border-hairline)",
                  background: "var(--bg-subtle)",
                  flexShrink: 0,
                }}
              >
                <div>
                  {!creatingNew && selectedTemplate && selectedTemplate.source !== "builtin" && (
                    <button
                      type="button"
                      data-testid="template-form-delete-btn"
                      className="ui-btn ui-btn-danger-ghost ui-btn-sm"
                      disabled={deleting || saving}
                      onClick={() => void handleDelete()}
                    >
                      <Trash2 size={13} />
                      <span>{deleting ? "删除中..." : "删除模板"}</span>
                    </button>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {!creatingNew && selectedTemplate && onUseTemplate && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => {
                        onUseTemplate(selectedTemplate);
                        setOpen(false);
                      }}
                    >
                      立即使用
                    </button>
                  )}
                  {!isViewingPureBuiltin && (
                    <button
                      type="button"
                      data-testid="template-form-save-btn"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={saving}
                      onClick={() => void handleSave()}
                    >
                      <Save size={13} />
                      <span>{saving ? "保存中..." : "保存到 Git 仓库"}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
