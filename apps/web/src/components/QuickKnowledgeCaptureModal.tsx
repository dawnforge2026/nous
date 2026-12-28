import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { BookmarkPlus, Brain, Loader2, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  hubFetch,
  upsertMemoryCard,
  type BotSummary,
  type MemoryCardCategory,
  type MemoryCardScope,
  type SkillDraftRecord,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";

export type QuickCaptureMode = "memory" | "invariant";

export type QuickCaptureGuardPreset =
  | "none"
  | "deny:cmd"
  | "deny:cmd_regex"
  | "escalate_l2:path"
  | "deny:path";

export interface QuickKnowledgeCapturePrefill {
  source: "approval_reject" | "approval" | "chat";
  defaultTab?: QuickCaptureMode;
  botId?: string | null;
  projectId?: string | null;
  sessionId?: string | null;
  defaultScope?: MemoryCardScope;
  defaultCategory?: MemoryCardCategory;
  excerpt?: string;
  commandHint?: string;
  pathHint?: string;
  toolName?: string;
  matchedRule?: string;
}

export const MEMORY_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const INVARIANT_ID_PATTERN = /^[a-zA-Z0-9._-]{2,64}$/;
export const MEMORY_SUMMARY_MAX_CHARS = 160;
export const MEMORY_CONTENT_MAX_UTF8_BYTES = 2048;

const utf8Encoder = new TextEncoder();

export function measureUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function formatTodayIsoDate(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Generates a valid ASCII key/ID from arbitrary (including CJK) text.
 * Always produces a valid slug matching `^[a-z0-9][a-z0-9._-]{1,63}$`.
 */
export function suggestAsciiSlug(
  rawText: string,
  prefix: "mem" | "inv",
  now: Date = new Date(),
): string {
  const cleaned = rawText
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .replace(/-{2,}/g, "-");

  const withPrefix = cleaned
    ? cleaned.startsWith(`${prefix}-`)
      ? cleaned
      : `${prefix}-${cleaned}`
    : `${prefix}-note-${formatTodayIsoDate(now).replace(/-/g, "")}`;

  const truncated = withPrefix.slice(0, 48).replace(/[._-]+$/, "");
  if (MEMORY_KEY_PATTERN.test(truncated)) {
    return truncated;
  }
  return `${prefix}-note-${formatTodayIsoDate(now).replace(/-/g, "")}`;
}

export function buildInvariantDraftMarkdown(params: {
  id: string;
  verifiedAt: string;
  rule: string;
  guardPreset: QuickCaptureGuardPreset;
  guardPattern: string;
}): string {
  const id = params.id.trim();
  const verifiedAt = params.verifiedAt.trim();
  const rule = params.rule.replace(/\r?\n+/g, " ").trim();
  const pattern = params.guardPattern.trim();
  const guardTag =
    params.guardPreset !== "none" && pattern
      ? ` [guard:${params.guardPreset}=${pattern}]`
      : "";
  return `- [${id}] (verified_at: ${verifiedAt}) ${rule}${guardTag}`;
}

function extractLikelyPathFromCommand(command?: string): string | undefined {
  if (!command) return undefined;
  const match = /(?:^|[\s"'=<>])((?:\/[A-Za-z0-9._-]+){1,4}\/?|[A-Za-z]:\\[^\s"']+)/.exec(command);
  return match?.[1]?.trim();
}

export function buildQuickCapturePrefillFromApproval(
  approval: {
    toolName: string;
    summary?: string;
    commandPreview?: string;
    matchedSnippet?: string;
    matchedRule?: string;
    sessionId?: string;
    botId?: string;
  },
  opts?: { rejected?: boolean; projectId?: string | null },
): QuickKnowledgeCapturePrefill {
  const snippet = (approval.matchedSnippet || approval.commandPreview || "").trim();
  const summary = (approval.summary || "").trim();
  const excerpt = snippet
    ? `${summary ? `${summary}\n\n` : ""}触发操作 (${approval.toolName}):\n${snippet}`
    : summary || `敏感操作 (${approval.toolName})`;
  const pathHint = extractLikelyPathFromCommand(snippet);

  return {
    source: opts?.rejected ? "approval_reject" : "approval",
    defaultTab: "memory",
    botId: approval.botId ?? null,
    projectId: opts?.projectId ?? null,
    sessionId: approval.sessionId ?? null,
    defaultCategory: "pitfall",
    excerpt,
    commandHint: snippet || undefined,
    pathHint,
    toolName: approval.toolName,
    matchedRule: approval.matchedRule,
  };
}

export function buildQuickCapturePrefillFromChatMessage(params: {
  text: string;
  role: "user" | "assistant";
  sessionId?: string | null;
  botId?: string | null;
  projectId?: string | null;
}): QuickKnowledgeCapturePrefill {
  const cleaned = params.text.trim();
  return {
    source: "chat",
    defaultTab: "memory",
    botId: params.botId ?? null,
    projectId: params.projectId ?? null,
    sessionId: params.sessionId ?? null,
    defaultCategory: "preference",
    excerpt: cleaned,
  };
}

export interface InitialCaptureFormState {
  tab: QuickCaptureMode;
  scope: MemoryCardScope;
  botId: string;
  category: MemoryCardCategory;
  memoryKey: string;
  summary: string;
  content: string;
  ttlDays: string;
  invariantId: string;
  verifiedAt: string;
  invariantRule: string;
  guardPreset: QuickCaptureGuardPreset;
  guardPattern: string;
}

export function inferInitialCaptureState(
  prefill: QuickKnowledgeCapturePrefill | null,
  now: Date = new Date(),
): InitialCaptureFormState {
  const today = formatTodayIsoDate(now);
  const rawExcerpt = (prefill?.excerpt ?? "").trim();
  const firstLine =
    rawExcerpt
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";

  const isApproval = prefill?.source === "approval_reject" || prefill?.source === "approval";
  const defaultScope: MemoryCardScope =
    prefill?.defaultScope ??
    (prefill?.botId ? "bot" : prefill?.projectId ? "project" : "global");
  const defaultCategory: MemoryCardCategory =
    prefill?.defaultCategory ?? (isApproval ? "pitfall" : "preference");

  const slugSeed =
    prefill?.matchedRule?.replace(/^invariant_guard:/, "") ||
    prefill?.toolName ||
    firstLine.slice(0, 48);

  const summaryBase = isApproval
    ? prefill?.commandHint
      ? `避免/确认执行: ${prefill.commandHint.replace(/\s+/g, " ").trim()}`
      : firstLine || `审批避坑 (${prefill?.toolName ?? "tool"})`
    : firstLine || "会话沉淀经验";
  const summary = summaryBase.slice(0, MEMORY_SUMMARY_MAX_CHARS);

  // Truncate initial content safely within 2048 UTF-8 bytes
  let content = rawExcerpt || summary;
  while (measureUtf8Bytes(content) > MEMORY_CONTENT_MAX_UTF8_BYTES - 16) {
    content = content.slice(0, Math.max(0, content.length - 64));
  }

  let guardPreset: QuickCaptureGuardPreset = "none";
  let guardPattern = "";
  if (isApproval) {
    const toolLower = (prefill?.toolName ?? "").toLowerCase();
    if (prefill?.pathHint && /(edit|write|delete|patch|file)/i.test(toolLower)) {
      guardPreset = "escalate_l2:path";
      guardPattern = prefill.pathHint;
    } else if (prefill?.commandHint) {
      guardPreset = "deny:cmd";
      guardPattern = prefill.commandHint.split(/\r?\n/)[0]!.trim().slice(0, 120);
    }
  }

  const invariantRule = isApproval
    ? prefill?.commandHint
      ? `禁止或需人工确认执行高风险操作：${prefill.commandHint.replace(/\s+/g, " ").trim().slice(0, 140)}`
      : summary
    : firstLine.slice(0, 180);

  return {
    tab: prefill?.defaultTab ?? "memory",
    scope: defaultScope,
    botId: prefill?.botId ?? "",
    category: defaultCategory,
    memoryKey: suggestAsciiSlug(slugSeed, "mem", now),
    summary,
    content,
    ttlDays: "",
    invariantId: suggestAsciiSlug(slugSeed, "inv", now),
    verifiedAt: today,
    invariantRule,
    guardPreset,
    guardPattern,
  };
}

export interface QuickKnowledgeCaptureModalProps {
  open: boolean;
  hubUrl: string;
  prefill: QuickKnowledgeCapturePrefill | null;
  bots?: readonly BotSummary[];
  onClose: () => void;
  onSaved?: (result: { kind: QuickCaptureMode; keyOrId: string }) => void;
}

const GUARD_PRESET_OPTIONS: ReadonlyArray<{
  value: QuickCaptureGuardPreset;
  label: string;
  placeholder: string;
}> = [
  { value: "none", label: "无硬护栏（仅 L2 提示词约束）", placeholder: "" },
  { value: "deny:cmd", label: "禁止命令包含 (deny:cmd)", placeholder: "例如：--no-verify" },
  {
    value: "deny:cmd_regex",
    label: "禁止命令正则 (deny:cmd_regex)",
    placeholder: "例如：git\\s+push\\s+.*(--force|-f)\\b",
  },
  {
    value: "escalate_l2:path",
    label: "强制 L2 审批路径 (escalate_l2:path)",
    placeholder: "例如：/etc/ 或 infra/prod/",
  },
  {
    value: "deny:path",
    label: "禁止编辑路径 (deny:path)",
    placeholder: "例如：.github/workflows/",
  },
];

const CATEGORY_OPTIONS: ReadonlyArray<{ value: MemoryCardCategory; label: string }> = [
  { value: "pitfall", label: "踩坑避雷 (pitfall)" },
  { value: "preference", label: "偏好规范 (preference)" },
  { value: "env", label: "环境 / 事实 (env)" },
  { value: "map", label: "路径地图 (map)" },
];

export function QuickKnowledgeCaptureModal({
  open,
  hubUrl,
  prefill,
  bots = [],
  onClose,
  onSaved,
}: QuickKnowledgeCaptureModalProps) {
  const ime = useImeCompositionGuard();
  const [form, setForm] = useState<InitialCaptureFormState>(() =>
    inferInitialCaptureState(prefill),
  );
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    const next = inferInitialCaptureState(prefill);
    if (next.scope === "bot" && !next.botId && bots.length > 0) {
      next.botId = bots[0]!.id;
    }
    setForm(next);
    setSubmitting(false);
  }, [open, prefill, bots]);

  const contentBytes = useMemo(() => measureUtf8Bytes(form.content), [form.content]);
  const summaryLen = form.summary.trim().length;
  const memoryKeyValid = MEMORY_KEY_PATTERN.test(form.memoryKey.trim());
  const contentWithinCap = contentBytes > 0 && contentBytes <= MEMORY_CONTENT_MAX_UTF8_BYTES;
  const summaryWithinCap = summaryLen > 0 && summaryLen <= MEMORY_SUMMARY_MAX_CHARS;

  const parsedTtl = useMemo(() => {
    const raw = form.ttlDays.trim();
    if (!raw) return { valid: true as const, value: null as number | null };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 3650) {
      return { valid: false as const, value: null as number | null };
    }
    return { valid: true as const, value: n };
  }, [form.ttlDays]);

  const memoryCanSubmit =
    !submitting &&
    memoryKeyValid &&
    summaryWithinCap &&
    contentWithinCap &&
    parsedTtl.valid &&
    (form.scope !== "bot" || Boolean(form.botId.trim())) &&
    (form.scope !== "project" || Boolean(prefill?.projectId));

  const invariantIdValid = INVARIANT_ID_PATTERN.test(form.invariantId.trim());
  const verifiedAtValid = /^\d{4}-\d{2}-\d{2}$/.test(form.verifiedAt.trim());
  const guardPatternValid =
    form.guardPreset === "none" ||
    (form.guardPattern.trim().length > 0 && form.guardPattern.trim().length <= 256);

  const invariantPreview = useMemo(
    () =>
      buildInvariantDraftMarkdown({
        id: form.invariantId || "inv-rule",
        verifiedAt: form.verifiedAt || formatTodayIsoDate(),
        rule: form.invariantRule || "在此填写红线规则说明",
        guardPreset: form.guardPreset,
        guardPattern: form.guardPattern,
      }),
    [form.invariantId, form.verifiedAt, form.invariantRule, form.guardPreset, form.guardPattern],
  );

  const invariantCanSubmit =
    !submitting &&
    invariantIdValid &&
    verifiedAtValid &&
    form.invariantRule.trim().length > 0 &&
    guardPatternValid;

  async function handleSubmitMemory() {
    if (!memoryCanSubmit) return;
    setSubmitting(true);
    try {
      await upsertMemoryCard(hubUrl, {
        scope: form.scope,
        ...(form.scope === "bot" ? { botId: form.botId.trim() } : {}),
        ...(form.scope === "project" && prefill?.projectId ? { projectId: prefill.projectId } : {}),
        category: form.category,
        key: form.memoryKey.trim(),
        summary: form.summary.trim(),
        content: form.content.trim(),
        ...(parsedTtl.value !== null ? { ttlDays: parsedTtl.value } : {}),
        commitMessage: `memory(quick-capture): save ${form.category}/${form.memoryKey.trim()}`,
      });
      toast.success(`已保存现态记忆「${form.category}/${form.memoryKey.trim()}」`);
      onSaved?.({ kind: "memory", keyOrId: form.memoryKey.trim() });
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存记忆卡片失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitInvariant() {
    if (!invariantCanSubmit) return;
    setSubmitting(true);
    try {
      const id = form.invariantId.trim();
      const contentMd = `# INVARIANTS\n\n${invariantPreview}\n`;
      await hubFetch<{ draft: SkillDraftRecord }>(hubUrl, "/api/v1/knowledge/drafts", {
        method: "POST",
        body: JSON.stringify({
          kind: "invariant",
          title: `红线提案: ${id}`,
          contentMd,
          sourceSession: prefill?.sessionId || "cockpit-quick-capture",
          sourceKind: "manual",
        }),
      });
      toast.success(`已提交硬红线提案「${id}」，可在待办提案中审核入库`);
      onSaved?.({ kind: "invariant", keyOrId: id });
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交硬红线提案失败");
    } finally {
      setSubmitting(false);
    }
  }

  function handleShortcutKeyDown(e: React.KeyboardEvent) {
    if (ime.isImeEnterOrComposing(e)) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (form.tab === "memory") {
        void handleSubmitMemory();
      } else {
        void handleSubmitInvariant();
      }
    }
  }

  const activeGuardMeta =
    GUARD_PRESET_OPTIONS.find((opt) => opt.value === form.guardPreset) ?? GUARD_PRESET_OPTIONS[0]!;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.48)",
            backdropFilter: "blur(2px)",
            zIndex: 120,
          }}
        />
        <Dialog.Content
          data-testid="quick-knowledge-capture-modal"
          onEscapeKeyDown={(e) => {
            if (ime.isRecentlyComposing() || submitting) {
              e.preventDefault();
            }
          }}
          onKeyDown={handleShortcutKeyDown}
          style={{
            position: "fixed",
            top: "50%",
            left: "50%",
            transform: "translate(-50%, -50%)",
            width: "min(560px, calc(100vw - 28px))",
            maxHeight: "min(86vh, 720px)",
            overflowY: "auto",
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            borderRadius: 14,
            boxShadow: "0 20px 60px rgba(15, 23, 42, 0.25)",
            padding: 18,
            zIndex: 121,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          {/* Header */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <BookmarkPlus size={17} color="var(--accent-primary)" />
              <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                快速沉淀知识
              </Dialog.Title>
              <span className="ui-badge" style={{ fontSize: 10.5 }}>
                {prefill?.source === "approval_reject"
                  ? "审批拒绝回流"
                  : prefill?.source === "approval"
                    ? "来自 L2 审批"
                    : "来自对话消息"}
              </span>
            </div>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-label="关闭快速沉淀弹窗"
              disabled={submitting}
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>

          <Dialog.Description style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
            一键将纠偏或避坑经验保存为 L4 现态记忆卡片，或提议带运行时护栏的 L2 硬红线草案。
          </Dialog.Description>

          {/* Mode Tabs */}
          <div
            role="tablist"
            aria-label="知识沉淀类型"
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 6,
              padding: 4,
              borderRadius: 10,
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-hairline)",
            }}
          >
            <button
              type="button"
              role="tab"
              data-testid="quick-capture-tab-memory"
              aria-selected={form.tab === "memory"}
              className={`ui-btn ui-btn-sm ${form.tab === "memory" ? "ui-btn-primary" : "ui-btn-ghost"}`}
              style={{ justifyContent: "center" }}
              onClick={() => setForm((f) => ({ ...f, tab: "memory" }))}
            >
              <Brain size={13} />
              <span>存为现态记忆 (Memory)</span>
            </button>
            <button
              type="button"
              role="tab"
              data-testid="quick-capture-tab-invariant"
              aria-selected={form.tab === "invariant"}
              className={`ui-btn ui-btn-sm ${form.tab === "invariant" ? "ui-btn-primary" : "ui-btn-ghost"}`}
              style={{ justifyContent: "center" }}
              onClick={() => setForm((f) => ({ ...f, tab: "invariant" }))}
            >
              <ShieldAlert size={13} />
              <span>提议硬红线 (Invariant)</span>
            </button>
          </div>

          {form.tab === "memory" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 11 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>作用域 (Scope)</span>
                  <select
                    data-testid="quick-capture-memory-scope"
                    className="ui-input"
                    value={form.scope}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, scope: e.target.value as MemoryCardScope }))
                    }
                  >
                    <option value="bot" disabled={!form.botId && bots.length === 0}>
                      当前 Bot (bot)
                    </option>
                    <option value="project" disabled={!prefill?.projectId}>
                      当前项目 (project)
                    </option>
                    <option value="global">全局共享 (global)</option>
                  </select>
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>分类 (Category)</span>
                  <select
                    data-testid="quick-capture-memory-category"
                    className="ui-input"
                    value={form.category}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, category: e.target.value as MemoryCardCategory }))
                    }
                  >
                    {CATEGORY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {form.scope === "bot" && bots.length > 0 && (
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>目标 Bot</span>
                  <select
                    data-testid="quick-capture-memory-bot"
                    className="ui-input"
                    value={form.botId}
                    onChange={(e) => setForm((f) => ({ ...f, botId: e.target.value }))}
                  >
                    {bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.slug})
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>
                    ASCII 标识 Key
                  </span>
                  <input
                    type="text"
                    data-testid="quick-capture-memory-key"
                    className="ui-input mono"
                    value={form.memoryKey}
                    placeholder="mem-avoid-no-verify"
                    {...ime.compositionProps}
                    onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                    onChange={(e) => setForm((f) => ({ ...f, memoryKey: e.target.value }))}
                  />
                  {!memoryKeyValid && (
                    <span style={{ fontSize: 11, color: "var(--status-danger)" }}>
                      需为 2~64 位小写字母/数字开头，仅含 a-z 0-9 . _ -
                    </span>
                  )}
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>
                    有效期 TTL (天，可选)
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    data-testid="quick-capture-memory-ttl"
                    className="ui-input mono"
                    value={form.ttlDays}
                    placeholder="留空永久"
                    {...ime.compositionProps}
                    onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                    onChange={(e) => setForm((f) => ({ ...f, ttlDays: e.target.value }))}
                  />
                  {!parsedTtl.valid && (
                    <span style={{ fontSize: 11, color: "var(--status-danger)" }}>
                      需为 1~3650 整数
                    </span>
                  )}
                </label>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>一句话摘要 (Summary)</span>
                  <span
                    className="mono"
                    data-testid="quick-capture-summary-counter"
                    style={{
                      fontSize: 11,
                      color: summaryLen > MEMORY_SUMMARY_MAX_CHARS ? "var(--status-danger)" : "var(--text-muted)",
                    }}
                  >
                    {summaryLen} / {MEMORY_SUMMARY_MAX_CHARS}
                  </span>
                </div>
                <input
                  type="text"
                  data-testid="quick-capture-memory-summary"
                  className="ui-input"
                  value={form.summary}
                  maxLength={MEMORY_SUMMARY_MAX_CHARS + 20}
                  placeholder="简明概括结论或避坑要点..."
                  {...ime.compositionProps}
                  onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                  onChange={(e) => setForm((f) => ({ ...f, summary: e.target.value }))}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>记忆正文 (Markdown)</span>
                  <span
                    className="mono"
                    data-testid="quick-capture-bytes-counter"
                    style={{
                      fontSize: 11,
                      color:
                        contentBytes > MEMORY_CONTENT_MAX_UTF8_BYTES
                          ? "var(--status-danger)"
                          : "var(--text-muted)",
                      fontWeight: contentBytes > MEMORY_CONTENT_MAX_UTF8_BYTES ? 650 : 400,
                    }}
                  >
                    {contentBytes} / {MEMORY_CONTENT_MAX_UTF8_BYTES} B
                  </span>
                </div>
                <textarea
                  rows={5}
                  data-testid="quick-capture-memory-content"
                  className="ui-input"
                  value={form.content}
                  placeholder="记录背景、触发条件、正确做法..."
                  {...ime.compositionProps}
                  onChange={(e) => setForm((f) => ({ ...f, content: e.target.value }))}
                  style={{ resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
                />
              </label>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm"
                  disabled={submitting}
                  onClick={onClose}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="quick-capture-submit-memory-btn"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={!memoryCanSubmit}
                  onClick={() => void handleSubmitMemory()}
                >
                  {submitting ? <Loader2 size={13} className="nous-spin" /> : <Brain size={13} />}
                  <span>{submitting ? "保存中..." : "保存记忆卡片"}</span>
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 11 }}>
              <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>红线 ID</span>
                  <input
                    type="text"
                    data-testid="quick-capture-invariant-id"
                    className="ui-input mono"
                    value={form.invariantId}
                    placeholder="inv-no-skip-hooks"
                    {...ime.compositionProps}
                    onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                    onChange={(e) => setForm((f) => ({ ...f, invariantId: e.target.value }))}
                  />
                  {!invariantIdValid && (
                    <span style={{ fontSize: 11, color: "var(--status-danger)" }}>
                      需为 2~64 位字母/数字/._-
                    </span>
                  )}
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>verified_at</span>
                  <input
                    type="text"
                    data-testid="quick-capture-invariant-date"
                    className="ui-input mono"
                    value={form.verifiedAt}
                    placeholder="YYYY-MM-DD"
                    {...ime.compositionProps}
                    onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                    onChange={(e) => setForm((f) => ({ ...f, verifiedAt: e.target.value }))}
                  />
                </label>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>硬红线规则描述</span>
                <textarea
                  rows={2}
                  data-testid="quick-capture-invariant-rule"
                  className="ui-input"
                  value={form.invariantRule}
                  placeholder="例如：严禁使用 --no-verify 绕过 Git 钩子"
                  {...ime.compositionProps}
                  onChange={(e) => setForm((f) => ({ ...f, invariantRule: e.target.value }))}
                  style={{ resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
                />
              </label>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>
                    运行时硬护栏 (可选)
                  </span>
                  <select
                    data-testid="quick-capture-guard-preset"
                    className="ui-input"
                    value={form.guardPreset}
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        guardPreset: e.target.value as QuickCaptureGuardPreset,
                      }))
                    }
                  >
                    {GUARD_PRESET_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                {form.guardPreset !== "none" && (
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>匹配模式 (Pattern)</span>
                    <input
                      type="text"
                      data-testid="quick-capture-guard-pattern"
                      className="ui-input mono"
                      value={form.guardPattern}
                      placeholder={activeGuardMeta.placeholder}
                      {...ime.compositionProps}
                      onKeyDown={(e) => ime.blockPostCompositionFormEnter(e)}
                      onChange={(e) => setForm((f) => ({ ...f, guardPattern: e.target.value }))}
                    />
                  </label>
                )}
              </div>

              {/* Live Invariant Markdown Preview */}
              <div
                style={{
                  borderRadius: 8,
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-subtle)",
                  padding: "8px 10px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--text-muted)",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <ShieldCheck size={12} color="var(--accent-primary)" />
                  <span>INVARIANTS.md 预览</span>
                </div>
                <pre
                  data-testid="quick-capture-invariant-preview"
                  className="mono"
                  style={{
                    margin: 0,
                    fontSize: 11.5,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    color: "var(--text-primary)",
                  }}
                >
                  {invariantPreview}
                </pre>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm"
                  disabled={submitting}
                  onClick={onClose}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="quick-capture-submit-invariant-btn"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={!invariantCanSubmit}
                  onClick={() => void handleSubmitInvariant()}
                >
                  {submitting ? <Loader2 size={13} className="nous-spin" /> : <ShieldAlert size={13} />}
                  <span>{submitting ? "提交中..." : "提议为硬红线"}</span>
                </button>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
