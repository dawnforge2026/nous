import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Edit3,
  Eye,
  FlaskConical,
  Loader2,
  Play,
  Plus,
  Power,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
  Webhook,
  Workflow,
  X,
} from "lucide-react";
import {
  createHubHook,
  deleteHubHook,
  dryRunHubHooks,
  fetchRecipes,
  updateHubHook,
  type GuardHookDecision,
  type HookDryRunEffectiveDecision,
  type HookDryRunMatchAction,
  type HubHookCreateInput,
  type HubHookDryRunResponse,
  type HubHookEventName,
  type HubHookRecord,
  type HubHookRunRecord,
  type HubHookUpdateInput,
  type WorkflowRecipeRecord,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";

export type HookAuditFilterCategory = "all" | "blocked" | "error" | "allow";
export type HookFormMode = "declarative_guard" | "webhook_observer" | "run_recipe_observer";
export type GuardFormAction = "deny" | "require_l2" | "allow";

export const GUARD_HOOK_EVENTS: readonly HubHookEventName[] = [
  "before_tool_call",
  "before_turn",
];

export const OBSERVER_HOOK_EVENTS: readonly HubHookEventName[] = [
  "after_turn",
  "after_tool_call",
  "session_created",
  "session_closed",
  "approval_requested",
  "approval_decided",
  "anomaly_detected",
  "budget_threshold_reached",
];

export const ALL_HOOK_EVENTS: readonly HubHookEventName[] = [
  "before_tool_call",
  "before_turn",
  "after_tool_call",
  "after_turn",
  "session_created",
  "session_closed",
  "approval_requested",
  "approval_decided",
  "anomaly_detected",
  "budget_threshold_reached",
];

export interface HookStarterPreset {
  key: "danger_guard" | "l2_command" | "turn_observer";
  testId: string;
  label: string;
  description: string;
  mode: HookFormMode;
  id: string;
  name: string;
  events: HubHookEventName[];
  action?: GuardFormAction;
  toolPattern?: string;
  inputPattern?: string;
  reason?: string;
  webhookUrl?: string;
  webhookHeadersText?: string;
}

export const HOOK_STARTER_PRESETS: readonly HookStarterPreset[] = [
  {
    key: "danger_guard",
    testId: "hook-preset-danger-guard",
    label: "高危工具拦截 Guard",
    description: "在调用高危命令或破坏性工具前立即拦截拒绝",
    mode: "declarative_guard",
    id: "guard-block-dangerous-tool",
    name: "高危工具拦截 Guard",
    events: ["before_tool_call"],
    action: "deny",
    toolPattern: "run_command",
    inputPattern: "rm -rf",
    reason: "Blocked destructive command by Guard hook",
  },
  {
    key: "l2_command",
    testId: "hook-preset-l2-command",
    label: "特定命令强制 L2 审批",
    description: "匹配敏感发布/推送命令时强制升级主人 L2 审批",
    mode: "declarative_guard",
    id: "guard-require-l2-command",
    name: "特定命令强制 L2 审批",
    events: ["before_tool_call"],
    action: "require_l2",
    toolPattern: "run_command",
    inputPattern: "/git\\s+push|deploy/i",
    reason: "Sensitive operation requires Owner L2 sign-off",
  },
  {
    key: "turn_observer",
    testId: "hook-preset-turn-observer",
    label: "Turn 完成 Webhook 通知 Observer",
    description: "回合结束后异步推送 Webhook 通知，不阻塞主链路",
    mode: "webhook_observer",
    id: "observer-turn-webhook",
    name: "Turn 完成 Webhook 通知 Observer",
    events: ["after_turn"],
    webhookUrl: "https://hooks.example.com/nous/turn-complete",
    webhookHeadersText: "X-Nous-Source: lifecycle-hook",
    reason: "Notify downstream webhook on turn completion",
  },
];

const HOOK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const HEADER_NAME_RE = /^[a-zA-Z0-9-]+$/;
const RESTRICTED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

export function guardActionToProtocolDecision(action: GuardFormAction): GuardHookDecision {
  if (action === "require_l2") return "escalate_l2";
  return action;
}

export function protocolDecisionToGuardAction(decision?: GuardHookDecision): GuardFormAction {
  if (decision === "escalate_l2") return "require_l2";
  if (decision === "allow") return "allow";
  return "deny";
}

export function validateWebhookUrlClient(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "请输入有效的 http:// 或 https:// Webhook URL";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Webhook URL 格式无效，必须为合法的 http(s) 地址";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `不支持的协议 "${parsed.protocol}"，仅允许 http:// 或 https://`;
  }
  if (parsed.username || parsed.password) {
    return "Webhook URL 不允许内嵌用户名或密码凭据";
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host === "metadata.goog" ||
    host === "metadata.azure.internal" ||
    host === "instance-data" ||
    host.startsWith("127.") ||
    host.startsWith("0.") ||
    host.startsWith("169.254.") ||
    host === "100.100.100.200" ||
    host === "::" ||
    host === "::1" ||
    host.startsWith("fe80:") ||
    host.startsWith("fe9") ||
    host.startsWith("fea") ||
    host.startsWith("feb") ||
    host === "fd00:ec2::254" ||
    host.includes("169.254.")
  ) {
    return `目标地址 "${parsed.hostname}" 被 SSRF 安全策略禁止（环回 / 链路本地 / 云元数据地址）`;
  }
  return null;
}

export function parseWebhookHeadersInput(
  raw: string,
): { headers?: Record<string, string>; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const result: Record<string, string> = {};

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        error: `Headers JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Headers JSON 必须为键值对对象" };
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const k = key.trim();
      if (!HEADER_NAME_RE.test(k)) {
        return { error: `非法 Header 名称 "${k}"（仅允许字母、数字和连字符）` };
      }
      if (RESTRICTED_HEADER_NAMES.has(k.toLowerCase())) {
        return { error: `禁止覆盖受限传输层 Header "${k}"` };
      }
      result[k] = String(value ?? "");
    }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      const idx = clean.indexOf(":");
      if (idx <= 0) {
        return { error: `Header 行格式错误 "${clean}"，请使用 "Header-Name: value" 或 JSON` };
      }
      const key = clean.slice(0, idx).trim();
      const val = clean.slice(idx + 1).trim();
      if (!HEADER_NAME_RE.test(key)) {
        return { error: `非法 Header 名称 "${key}"（仅允许字母、数字和连字符）` };
      }
      if (RESTRICTED_HEADER_NAMES.has(key.toLowerCase())) {
        return { error: `禁止覆盖受限传输层 Header "${key}"` };
      }
      result[key] = val;
    }
  }

  if (Object.keys(result).length > 16) {
    return { error: "自定义 Webhook Header 数量不能超过 16 个" };
  }
  return Object.keys(result).length > 0 ? { headers: result } : {};
}

export function formatWebhookHeadersForInput(headers?: Record<string, string>): string {
  if (!headers) return "";
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

export function formatEffectiveDecisionBadge(decision: HookDryRunEffectiveDecision): {
  label: string;
  badgeClass: string;
} {
  switch (decision) {
    case "deny":
      return { label: "拦截 (deny)", badgeClass: "ui-badge ui-badge-danger" };
    case "require_l2":
      return { label: "升级 L2 (require_l2)", badgeClass: "ui-badge ui-badge-warn" };
    case "mutate":
      return { label: "变更 (mutate)", badgeClass: "ui-badge ui-badge-info" };
    case "allow":
    default:
      return { label: "允许 (allow)", badgeClass: "ui-badge ui-badge-ok" };
  }
}

export function formatMatchActionBadge(action: HookDryRunMatchAction): {
  label: string;
  badgeClass: string;
} {
  switch (action) {
    case "deny":
      return { label: "拦截 · deny", badgeClass: "ui-badge ui-badge-danger mono" };
    case "require_l2":
      return { label: "升级 L2 · require_l2", badgeClass: "ui-badge ui-badge-warn mono" };
    case "allow":
      return { label: "放行 · allow", badgeClass: "ui-badge ui-badge-ok mono" };
    case "observe":
      return { label: "旁路观测 · observe", badgeClass: "ui-badge ui-badge-info mono" };
    case "webhook_skipped":
      return { label: "Webhook 跳过 · dry-run", badgeClass: "ui-badge mono" };
    case "local_skipped":
      return { label: "Local 跳过 · dry-run", badgeClass: "ui-badge mono" };
    case "mutate":
      return { label: "变更 · mutate", badgeClass: "ui-badge ui-badge-info mono" };
  }
}

export function formatAuditOutcomeBadgeClass(outcome: HubHookRunRecord["outcome"]): string {
  switch (outcome) {
    case "deny":
      return "ui-badge ui-badge-danger mono";
    case "escalate_l2":
      return "ui-badge ui-badge-warn mono";
    case "error":
    case "timeout":
      return "ui-badge ui-badge-danger mono";
    case "allow":
    case "observed":
      return "ui-badge ui-badge-ok mono";
  }
}

export function filterHookAuditRuns(
  runs: readonly HubHookRunRecord[],
  hooksById: ReadonlyMap<string, HubHookRecord>,
  category: HookAuditFilterCategory,
  query: string,
): HubHookRunRecord[] {
  const q = query.trim().toLowerCase();
  return runs.filter((run) => {
    if (category === "blocked" && run.outcome !== "deny" && run.outcome !== "escalate_l2") {
      return false;
    }
    if (category === "error" && run.outcome !== "error" && run.outcome !== "timeout") {
      return false;
    }
    if (category === "allow" && run.outcome !== "allow" && run.outcome !== "observed") {
      return false;
    }
    if (!q) return true;
    const hookName = hooksById.get(run.hookId)?.name ?? "";
    return (
      run.hookId.toLowerCase().includes(q) ||
      hookName.toLowerCase().includes(q) ||
      run.eventName.toLowerCase().includes(q) ||
      (run.toolName ?? "").toLowerCase().includes(q) ||
      (run.reason ?? "").toLowerCase().includes(q) ||
      run.outcome.toLowerCase().includes(q)
    );
  });
}

function makeUniqueHookId(baseId: string, existingHooks: readonly HubHookRecord[]): string {
  const existing = new Set(existingHooks.map((h) => h.id));
  if (!existing.has(baseId)) return baseId;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${baseId}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${baseId}-${Date.now().toString(36)}`;
}

export interface LifecycleHooksStudioProps {
  hubUrl: string;
  hooks: HubHookRecord[];
  runs: HubHookRunRecord[];
  loading: boolean;
  onRefresh: () => void | Promise<void>;
  onHooksMutated: () => void | Promise<void>;
}

export function LifecycleHooksStudio({
  hubUrl,
  hooks,
  runs,
  loading,
  onRefresh,
  onHooksMutated,
}: LifecycleHooksStudioProps) {
  const confirm = useConfirm();

  // Create / Edit Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingHook, setEditingHook] = useState<HubHookRecord | null>(null);
  const [formMode, setFormMode] = useState<HookFormMode>("declarative_guard");
  const [formId, setFormId] = useState("");
  const [formName, setFormName] = useState("");
  const [formEvents, setFormEvents] = useState<HubHookEventName[]>(["before_tool_call"]);
  const [formAction, setFormAction] = useState<GuardFormAction>("deny");
  const [formToolPattern, setFormToolPattern] = useState("");
  const [formInputPattern, setFormInputPattern] = useState("");
  const [formBotId, setFormBotId] = useState("");
  const [formReason, setFormReason] = useState("");
  const [formWebhookUrl, setFormWebhookUrl] = useState("");
  const [formWebhookHeaders, setFormWebhookHeaders] = useState("");
  const [formRecipeSlug, setFormRecipeSlug] = useState("");
  const [formRecipeCooldownMs, setFormRecipeCooldownMs] = useState("60000");
  const [availableRecipes, setAvailableRecipes] = useState<WorkflowRecipeRecord[]>([]);
  const [formTimeoutMs, setFormTimeoutMs] = useState("2000");
  const [formPriority, setFormPriority] = useState("0");
  const [formFailPolicy, setFormFailPolicy] = useState<"fail_closed" | "fail_open">("fail_closed");
  const [formError, setFormError] = useState<string | null>(null);
  const [formSubmitting, setFormSubmitting] = useState(false);

  // Per-hook busy states
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());

  // Dry-Run Tester state
  const [dryRunExpanded, setDryRunExpanded] = useState(true);
  const [dryRunEvent, setDryRunEvent] = useState<HubHookEventName>("before_tool_call");
  const [dryRunHookId, setDryRunHookId] = useState("");
  const [dryRunToolName, setDryRunToolName] = useState("");
  const [dryRunPrompt, setDryRunPrompt] = useState("");
  const [dryRunArgsText, setDryRunArgsText] = useState("");
  const [dryRunBotId, setDryRunBotId] = useState("");
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = useState<HubHookDryRunResponse | null>(null);

  // Audit Explorer filter state
  const [auditFilter, setAuditFilter] = useState<HookAuditFilterCategory>("all");
  const [auditSearch, setAuditSearch] = useState("");
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  // Cross-Hub isolation & stale prop suppression until parent supplies new Hub data
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);
  const prevHooksRef = useRef(hooks);
  const prevRunsRef = useRef(runs);
  const staleHooksRef = useRef<HubHookRecord[] | null>(null);
  const staleRunsRef = useRef<HubHookRunRecord[] | null>(null);
  const dryRunSeqRef = useRef(0);

  if (prevHubUrlRef.current !== hubUrl) {
    if (hooks === prevHooksRef.current && hooks.length > 0) {
      staleHooksRef.current = hooks;
    } else {
      staleHooksRef.current = null;
    }
    if (runs === prevRunsRef.current && runs.length > 0) {
      staleRunsRef.current = runs;
    } else {
      staleRunsRef.current = null;
    }
  } else {
    if (staleHooksRef.current && hooks !== staleHooksRef.current) {
      staleHooksRef.current = null;
    }
    if (staleRunsRef.current && runs !== staleRunsRef.current) {
      staleRunsRef.current = null;
    }
  }
  prevHooksRef.current = hooks;
  prevRunsRef.current = runs;

  const effectiveHooks = staleHooksRef.current === hooks ? [] : hooks;
  const effectiveRuns = staleRunsRef.current === runs ? [] : runs;

  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;
    dryRunSeqRef.current += 1;
    setModalOpen(false);
    setEditingHook(null);
    setFormError(null);
    setFormSubmitting(false);
    setDryRunResult(null);
    setDryRunError(null);
    setDryRunBusy(false);
    setDryRunHookId("");
    setTogglingId(null);
    setDeletingIds(new Set());
    setExpandedRunId(null);
  }, [hubUrl]);

  const clearDryRunState = () => {
    dryRunSeqRef.current += 1;
    setDryRunResult(null);
    setDryRunError(null);
  };

  const hooksById = useMemo(() => {
    const map = new Map<string, HubHookRecord>();
    for (const h of effectiveHooks) map.set(h.id, h);
    return map;
  }, [effectiveHooks]);

  const auditCounts = useMemo(() => {
    let blocked = 0;
    let error = 0;
    let allow = 0;
    for (const r of effectiveRuns) {
      if (r.outcome === "deny" || r.outcome === "escalate_l2") blocked += 1;
      else if (r.outcome === "error" || r.outcome === "timeout") error += 1;
      else allow += 1;
    }
    return { all: effectiveRuns.length, blocked, error, allow };
  }, [effectiveRuns]);

  const filteredRuns = useMemo(
    () => filterHookAuditRuns(effectiveRuns, hooksById, auditFilter, auditSearch),
    [effectiveRuns, hooksById, auditFilter, auditSearch],
  );

  useEffect(() => {
    if (!modalOpen || !hubUrl) return;
    let cancelled = false;
    void fetchRecipes(hubUrl)
      .then((res) => {
        if (cancelled) return;
        const list = res.recipes ?? [];
        setAvailableRecipes(list);
        setFormRecipeSlug((prev) => prev || list[0]?.slug || "");
      })
      .catch(() => {
        // Recipes endpoint optional in isolated unit tests
      });
    return () => {
      cancelled = true;
    };
  }, [modalOpen, hubUrl]);

  function resetCreateForm() {
    setEditingHook(null);
    setFormMode("declarative_guard");
    setFormId(makeUniqueHookId("guard-custom-rule", hooks));
    setFormName("");
    setFormEvents(["before_tool_call"]);
    setFormAction("deny");
    setFormToolPattern("");
    setFormInputPattern("");
    setFormBotId("");
    setFormReason("");
    setFormWebhookUrl("");
    setFormWebhookHeaders("");
    setFormRecipeSlug(availableRecipes[0]?.slug ?? "");
    setFormRecipeCooldownMs("60000");
    setFormTimeoutMs("2000");
    setFormPriority("0");
    setFormFailPolicy("fail_closed");
    setFormError(null);
  }

  function openCreateModal() {
    resetCreateForm();
    setModalOpen(true);
  }

  function openEditModal(hook: HubHookRecord) {
    setEditingHook(hook);
    const mode: HookFormMode =
      hook.handlerType === "run_recipe"
        ? "run_recipe_observer"
        : hook.kind === "observer" || hook.handlerType === "webhook"
          ? "webhook_observer"
          : "declarative_guard";
    setFormMode(mode);
    setFormId(hook.id);
    setFormName(hook.name ?? "");
    setFormEvents(hook.events.length > 0 ? [...hook.events] : ["before_tool_call"]);
    setFormAction(protocolDecisionToGuardAction(hook.decision));
    setFormToolPattern(hook.toolPattern ?? "");
    setFormInputPattern(hook.inputPattern ?? "");
    setFormBotId(hook.botId ?? "");
    setFormReason(hook.reason ?? "");
    setFormWebhookUrl(hook.webhookUrl ?? "");
    setFormWebhookHeaders(formatWebhookHeadersForInput(hook.webhookHeaders));
    setFormRecipeSlug(hook.recipeConfig?.recipeSlug ?? availableRecipes[0]?.slug ?? "");
    setFormRecipeCooldownMs(String(hook.recipeConfig?.cooldownMs ?? 60_000));
    setFormTimeoutMs(String(hook.timeoutMs ?? 2000));
    setFormPriority(String(hook.priority ?? 0));
    setFormFailPolicy(hook.failPolicy ?? "fail_closed");
    setFormError(null);
    setModalOpen(true);
  }

  function applyStarterPreset(preset: HookStarterPreset) {
    setFormMode(preset.mode);
    setFormId(makeUniqueHookId(preset.id, hooks));
    setFormName(preset.name);
    setFormEvents([...preset.events]);
    setFormAction(preset.action ?? "deny");
    setFormToolPattern(preset.toolPattern ?? "");
    setFormInputPattern(preset.inputPattern ?? "");
    setFormBotId("");
    setFormReason(preset.reason ?? "");
    setFormWebhookUrl(preset.webhookUrl ?? "");
    setFormWebhookHeaders(preset.webhookHeadersText ?? "");
    setFormTimeoutMs("2000");
    setFormPriority("0");
    setFormFailPolicy("fail_closed");
    setFormError(null);
  }

  function handleSwitchFormMode(nextMode: HookFormMode) {
    if (editingHook) return;
    setFormMode(nextMode);
    setFormError(null);
    if (nextMode === "declarative_guard") {
      setFormEvents(["before_tool_call"]);
      if (formId.startsWith("observer-") || formId.startsWith("recipe-")) {
        setFormId(makeUniqueHookId("guard-custom-rule", hooks));
      }
    } else if (nextMode === "run_recipe_observer") {
      setFormEvents(["anomaly_detected"]);
      if (formId.startsWith("guard-") || formId.startsWith("observer-")) {
        setFormId(makeUniqueHookId("recipe-observer-hook", hooks));
      }
      if (!formRecipeSlug && availableRecipes[0]) {
        setFormRecipeSlug(availableRecipes[0].slug);
      }
    } else {
      setFormEvents(["after_turn"]);
      if (formId.startsWith("guard-") || formId.startsWith("recipe-")) {
        setFormId(makeUniqueHookId("observer-webhook", hooks));
      }
    }
  }

  function toggleEvent(ev: HubHookEventName) {
    setFormEvents((prev) => {
      if (prev.includes(ev)) {
        return prev.length > 1 ? prev.filter((item) => item !== ev) : prev;
      }
      return [...prev, ev];
    });
  }

  async function handleSubmitHookForm(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);

    const id = formId.trim();
    if (!editingHook) {
      if (!HOOK_ID_RE.test(id)) {
        setFormError("Hook ID 需以字母或数字开头，且仅包含字母、数字、_ . : -");
        return;
      }
    }
    if (formEvents.length === 0) {
      setFormError("请至少选择一个触发事件");
      return;
    }

    const timeoutMs = Number(formTimeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000) {
      setFormError("超时时间必须为 100 ~ 10000 毫秒的整数");
      return;
    }
    const priority = Number(formPriority);
    if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
      setFormError("优先级必须为 -1000 ~ 1000 之间的整数");
      return;
    }

    const isGuard = editingHook
      ? editingHook.kind === "guard"
      : formMode === "declarative_guard";
    const isWebhook = editingHook
      ? editingHook.handlerType === "webhook"
      : formMode === "webhook_observer";
    const isRunRecipe = editingHook
      ? editingHook.handlerType === "run_recipe"
      : formMode === "run_recipe_observer";

    let webhookHeaders: Record<string, string> | undefined;
    if (isWebhook) {
      const urlErr = validateWebhookUrlClient(formWebhookUrl);
      if (urlErr) {
        setFormError(urlErr);
        return;
      }
      const parsedHeaders = parseWebhookHeadersInput(formWebhookHeaders);
      if (parsedHeaders.error) {
        setFormError(parsedHeaders.error);
        return;
      }
      webhookHeaders = parsedHeaders.headers;
    }

    let recipeConfig: { recipeSlug: string; cooldownMs: number } | undefined;
    if (isRunRecipe) {
      const cleanSlug = formRecipeSlug.trim();
      if (!cleanSlug) {
        setFormError("请选择要触发的自动化配方 (recipeSlug)");
        return;
      }
      const cooldownMs = Number(formRecipeCooldownMs);
      if (!Number.isInteger(cooldownMs) || cooldownMs < 100 || cooldownMs > 86_400_000) {
        setFormError("冷却时间 cooldownMs 必须为 100 ~ 86400000 毫秒的整数（默认 60000）");
        return;
      }
      recipeConfig = { recipeSlug: cleanSlug, cooldownMs };
    }

    const targetHubUrl = hubUrl;
    setFormSubmitting(true);
    try {
      if (editingHook) {
        const patch: HubHookUpdateInput = {
          name: formName.trim() || null,
          events: formEvents,
          reason: formReason.trim() || null,
          toolPattern: formToolPattern.trim() || null,
          inputPattern: formInputPattern.trim() || null,
          botId: formBotId.trim() || null,
          timeoutMs,
          priority,
          failPolicy: formFailPolicy,
          ...(isGuard && editingHook.handlerType === "declarative"
            ? { decision: guardActionToProtocolDecision(formAction) }
            : {}),
          ...(isWebhook
            ? {
                webhookUrl: formWebhookUrl.trim(),
                webhookHeaders: webhookHeaders ?? null,
              }
            : {}),
          ...(isRunRecipe && recipeConfig ? { recipeConfig } : {}),
        };
        await updateHubHook(targetHubUrl, editingHook.id, patch);
        if (hubUrlRef.current !== targetHubUrl) return;
        toast.success(`已更新 Hook "${formName.trim() || editingHook.id}"`);
      } else {
        const payload: HubHookCreateInput = {
          id,
          name: formName.trim() || undefined,
          kind: isGuard ? "guard" : "observer",
          handlerType: isRunRecipe ? "run_recipe" : isWebhook ? "webhook" : "declarative",
          events: formEvents,
          ...(isGuard ? { decision: guardActionToProtocolDecision(formAction) } : {}),
          ...(formReason.trim() ? { reason: formReason.trim() } : {}),
          ...(formToolPattern.trim() ? { toolPattern: formToolPattern.trim() } : {}),
          ...(formInputPattern.trim() ? { inputPattern: formInputPattern.trim() } : {}),
          ...(formBotId.trim() ? { botId: formBotId.trim() } : {}),
          ...(isWebhook
            ? {
                webhookUrl: formWebhookUrl.trim(),
                ...(webhookHeaders ? { webhookHeaders } : {}),
              }
            : {}),
          ...(isRunRecipe && recipeConfig ? { recipeConfig } : {}),
          timeoutMs,
          priority,
          failPolicy: formFailPolicy,
          enabled: true,
        };
        await createHubHook(targetHubUrl, payload);
        if (hubUrlRef.current !== targetHubUrl) return;
        toast.success(`已创建 Hook "${payload.name || payload.id}"`);
      }
      setModalOpen(false);
      clearDryRunState();
      await onHooksMutated();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      const msg = err instanceof Error ? err.message : "保存 Hook 失败";
      setFormError(msg);
      toast.error(msg);
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setFormSubmitting(false);
      }
    }
  }

  async function handleToggleHookEnabled(hook: HubHookRecord) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl || togglingId) return;
    setTogglingId(hook.id);
    try {
      const next = !hook.enabled;
      await updateHubHook(targetHubUrl, hook.id, { enabled: next });
      if (hubUrlRef.current !== targetHubUrl) return;
      clearDryRunState();
      toast.success(next ? `已启用 Hook "${hook.name || hook.id}"` : `已停用 Hook "${hook.name || hook.id}"`);
      await onHooksMutated();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "切换 Hook 状态失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setTogglingId((prev) => (prev === hook.id ? null : prev));
      }
    }
  }

  async function handleDeleteHook(hook: HubHookRecord) {
    if (deletingIds.has(hook.id)) return;
    const targetHubUrl = hubUrl;
    const ok = await confirm({
      title: `删除 Hook「${hook.name || hook.id}」？`,
      description: "删除后将立即停止拦截或观测后续事件（历史审计记录仍保留在 hub_hook_runs 中）。",
      detail: `${hook.id} · ${hook.kind} (${hook.handlerType}) · ${hook.events.join(", ")}`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.add(hook.id);
      return next;
    });
    try {
      await deleteHubHook(targetHubUrl, hook.id);
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已删除 Hook "${hook.name || hook.id}"`);
      if (dryRunHookId === hook.id) setDryRunHookId("");
      clearDryRunState();
      await onHooksMutated();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "删除 Hook 失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setDeletingIds((prev) => {
          if (!prev.has(hook.id)) return prev;
          const next = new Set(prev);
          next.delete(hook.id);
          return next;
        });
      }
    }
  }

  function handleQuickTestHook(hook: HubHookRecord) {
    setDryRunExpanded(true);
    setDryRunEvent(hook.events[0] ?? "before_tool_call");
    setDryRunHookId(hook.id);
    if (hook.toolPattern && !hook.toolPattern.includes("*") && !hook.toolPattern.startsWith("/")) {
      setDryRunToolName(hook.toolPattern);
    }
    setDryRunError(null);
  }

  async function handleRunDryRun(e: React.FormEvent) {
    e.preventDefault();
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    setDryRunError(null);

    let parsedArgs: Record<string, unknown> | undefined;
    const rawArgs = dryRunArgsText.trim();
    if (rawArgs) {
      try {
        const obj: unknown = JSON.parse(rawArgs);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          setDryRunError("Args JSON 必须是 JSON 对象，例如 {\"command\": \"rm -rf /tmp\"}");
          return;
        }
        parsedArgs = obj as Record<string, unknown>;
      } catch (err) {
        setDryRunError(`Args JSON 格式错误：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    const seq = ++dryRunSeqRef.current;
    setDryRunBusy(true);
    try {
      const res = await dryRunHubHooks(targetHubUrl, {
        event: dryRunEvent,
        ...(dryRunToolName.trim() ? { toolName: dryRunToolName.trim() } : {}),
        ...(dryRunPrompt.trim() ? { userPrompt: dryRunPrompt.trim() } : {}),
        ...(parsedArgs ? { args: parsedArgs } : {}),
        ...(dryRunBotId.trim() ? { botId: dryRunBotId.trim() } : {}),
        ...(dryRunHookId ? { hookId: dryRunHookId } : {}),
      });
      if (seq !== dryRunSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      setDryRunResult(res);
    } catch (err) {
      if (seq !== dryRunSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      const msg = err instanceof Error ? err.message : "模拟评估失败";
      setDryRunError(msg);
      toast.error(msg);
    } finally {
      if (seq === dryRunSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setDryRunBusy(false);
      }
    }
  }

  const availableFormEvents =
    editingHook
      ? editingHook.kind === "guard"
        ? GUARD_HOOK_EVENTS
        : OBSERVER_HOOK_EVENTS
      : formMode === "declarative_guard"
        ? GUARD_HOOK_EVENTS
        : OBSERVER_HOOK_EVENTS;

  const isGuardForm = editingHook
    ? editingHook.kind === "guard"
    : formMode === "declarative_guard";
  const isWebhookForm = editingHook
    ? editingHook.handlerType === "webhook"
    : formMode === "webhook_observer";
  const isRunRecipeForm = editingHook
    ? editingHook.handlerType === "run_recipe"
    : formMode === "run_recipe_observer";

  return (
    <section id="lifecycle-hooks-studio" data-testid="hub-hooks-panel" className="v2-settings-card">
      <div
        data-testid="lifecycle-hooks-studio"
        style={{ display: "flex", flexDirection: "column", gap: 14 }}
      >
        {/* Header Bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14, flexWrap: "wrap" }}>
            <Activity size={15} color="var(--accent-primary)" />
            <span>Hub Lifecycle Hooks</span>
            <span className="ui-badge mono">{effectiveHooks.length} hooks</span>
            <span className="ui-badge mono">{effectiveRuns.length} recent runs</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              data-testid="hook-create-btn"
              className="ui-btn ui-btn-primary ui-btn-xs"
              disabled={!hubUrl}
              onClick={openCreateModal}
            >
              <Plus size={12} />
              <span>新建 Hook</span>
            </button>
            <button
              type="button"
              data-testid="hook-dry-run-toggle-btn"
              className="ui-btn ui-btn-xs"
              onClick={() => setDryRunExpanded((v) => !v)}
            >
              <FlaskConical size={12} />
              <span>{dryRunExpanded ? "收起模拟测试" : "模拟测试 (Dry-Run)"}</span>
            </button>
            <button
              type="button"
              data-testid="hook-refresh-btn"
              className="ui-btn ui-btn-xs"
              disabled={loading || !hubUrl}
              onClick={() => void onRefresh()}
            >
              {loading ? <Loader2 size={12} className="nous-spin" /> : <RefreshCw size={12} />}
              <span>刷新审计</span>
            </button>
          </div>
        </div>

        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.55 }}>
          Guard Hook 在工具调用与回合提交前同步执行（仅支持单调收紧，不可降级 L2 或绕过 L0）；Observer Hook 异步旁路记录审计或发送 Webhook，绝不阻塞主链路。
        </div>

        {/* Active Hooks List */}
        <div data-testid="hook-list" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {effectiveHooks.length === 0 ? (
            <div
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                padding: "12px 14px",
                borderRadius: "var(--radius-sm)",
                border: "1px dashed var(--border-hairline)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <span>
                当前未注册运行时 Lifecycle Hooks。点击右上角「新建 Hook」可视化创建安全 Guard 或 Webhook Observer，也可使用 CLI <code className="mono">nous hooks test</code> 模拟评估。
              </span>
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                disabled={!hubUrl}
                onClick={openCreateModal}
              >
                <Plus size={12} />
                <span>创建第一个 Hook</span>
              </button>
            </div>
          ) : (
            effectiveHooks.map((hook) => {
              const isGuard = hook.kind === "guard";
              const isLocal = hook.handlerType === "local";
              return (
                <div
                  key={hook.id}
                  data-testid={`hook-item-${hook.id}`}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: "10px 12px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: hook.enabled ? "transparent" : "var(--bg-subtle)",
                    opacity: hook.enabled ? 1 : 0.72,
                    fontSize: 12,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
                      <span className={`ui-badge mono ${isGuard ? "ui-badge-warn" : "ui-badge-info"}`}>
                        {isGuard ? "Guard" : "Observer"}
                      </span>
                      <strong style={{ fontSize: 12.5 }}>{hook.name || hook.id}</strong>
                      {hook.name && hook.name !== hook.id && (
                        <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {hook.id}
                        </code>
                      )}
                      {hook.events.map((ev) => (
                        <code key={ev} className="ui-badge mono">
                          {ev}
                        </code>
                      ))}
                      {isGuard && hook.decision && (
                        <span
                          className={`ui-badge mono ${
                            hook.decision === "deny"
                              ? "ui-badge-danger"
                              : hook.decision === "escalate_l2"
                                ? "ui-badge-warn"
                                : "ui-badge-ok"
                          }`}
                        >
                          {hook.decision}
                        </span>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                      <span className={`ui-badge ${hook.enabled ? "ui-badge-ok" : ""}`}>
                        {hook.enabled ? "enabled" : "disabled"}
                      </span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        title="在模拟测试面板中测试此 Hook"
                        onClick={() => handleQuickTestHook(hook)}
                      >
                        <Play size={11} />
                        <span>测试</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`hook-toggle-${hook.id}`}
                        className="ui-btn ui-btn-xs"
                        disabled={!hubUrl || togglingId === hook.id}
                        title={hook.enabled ? "停用 Hook" : "启用 Hook"}
                        onClick={() => void handleToggleHookEnabled(hook)}
                      >
                        {togglingId === hook.id ? (
                          <Loader2 size={11} className="nous-spin" />
                        ) : (
                          <Power size={11} />
                        )}
                        <span>{hook.enabled ? "停用" : "启用"}</span>
                      </button>
                      {!isLocal && (
                        <button
                          type="button"
                          data-testid={`hook-edit-${hook.id}`}
                          className="ui-btn ui-btn-xs"
                          disabled={!hubUrl}
                          title="编辑 Hook"
                          onClick={() => openEditModal(hook)}
                        >
                          <Edit3 size={11} />
                          <span>编辑</span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`hook-delete-${hook.id}`}
                        className="ui-btn ui-btn-xs"
                        disabled={!hubUrl || deletingIds.has(hook.id)}
                        title="删除 Hook"
                        onClick={() => void handleDeleteHook(hook)}
                        style={{ color: "var(--status-danger)" }}
                      >
                        {deletingIds.has(hook.id) ? (
                          <Loader2 size={11} className="nous-spin" />
                        ) : (
                          <Trash2 size={11} />
                        )}
                        <span>删除</span>
                      </button>
                    </div>
                  </div>

                  {/* Matcher & metadata row */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexWrap: "wrap",
                      color: "var(--text-muted)",
                      fontSize: 11.5,
                    }}
                  >
                    <span className="ui-badge mono">{hook.handlerType}</span>
                    {hook.toolPattern && <code className="ui-badge mono">tool: {hook.toolPattern}</code>}
                    {hook.inputPattern && <code className="ui-badge mono">input: {hook.inputPattern}</code>}
                    {hook.botId && <code className="ui-badge mono">bot: {hook.botId}</code>}
                    {hook.webhookUrl && (
                      <code className="ui-badge mono" style={{ maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {hook.webhookUrl}
                      </code>
                    )}
                    {hook.recipeConfig && (
                      <code className="ui-badge ui-badge-accent mono">
                        recipe: {hook.recipeConfig.recipeSlug} · cooldown {hook.recipeConfig.cooldownMs ?? 60_000}ms
                      </code>
                    )}
                    <span className="ui-badge mono">{hook.timeoutMs}ms</span>
                    <span className="ui-badge mono">{hook.failPolicy}</span>
                    {hook.reason && (
                      <span style={{ color: "var(--text-secondary)" }}>· {hook.reason}</span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Live Dry-Run Tester Panel */}
        {dryRunExpanded && (
          <div
            data-testid="hook-dry-run-panel"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              padding: 12,
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-subtle)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12.5 }}>
                <FlaskConical size={14} color="var(--accent-primary)" />
                <span>模拟测试 (Dry-Run)</span>
                <span className="ui-badge">只读评估 · 零副作用 · 不写审计</span>
              </div>
            </div>

            <form onSubmit={(e) => void handleRunDryRun(e)} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                  gap: 8,
                }}
              >
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-muted)" }}>触发事件 (Event)</span>
                  <select
                    data-testid="dry-run-event"
                    className="ui-select mono"
                    value={dryRunEvent}
                    onChange={(e) => setDryRunEvent(e.target.value as HubHookEventName)}
                  >
                    {ALL_HOOK_EVENTS.map((ev) => (
                      <option key={ev} value={ev}>
                        {ev}
                      </option>
                    ))}
                  </select>
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-muted)" }}>评估范围 (Scope)</span>
                  <select
                    data-testid="dry-run-hook-id"
                    className="ui-select"
                    value={dryRunHookId}
                    onChange={(e) => setDryRunHookId(e.target.value)}
                  >
                    <option value="">全部已启用 Hooks</option>
                    {effectiveHooks.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.name ? `${h.name} (${h.id})` : h.id}
                      </option>
                    ))}
                  </select>
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-muted)" }}>工具名 (Tool Name)</span>
                  <input
                    data-testid="dry-run-tool-name"
                    className="ui-input mono"
                    placeholder="例如 run_command / nous_channel_send"
                    value={dryRunToolName}
                    onChange={(e) => setDryRunToolName(e.target.value)}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-muted)" }}>Bot ID / Slug (可选)</span>
                  <input
                    data-testid="dry-run-bot-id"
                    className="ui-input mono"
                    placeholder="留空则不限 Bot"
                    value={dryRunBotId}
                    onChange={(e) => setDryRunBotId(e.target.value)}
                  />
                </label>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
                  gap: 8,
                }}
              >
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-muted)" }}>示例 Prompt / 输入文本</span>
                  <input
                    data-testid="dry-run-prompt"
                    className="ui-input"
                    placeholder="例如 Please run rm -rf /tmp/demo"
                    value={dryRunPrompt}
                    onChange={(e) => setDryRunPrompt(e.target.value)}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-muted)" }}>工具参数 Args JSON (可选)</span>
                  <input
                    data-testid="dry-run-args"
                    className="ui-input mono"
                    placeholder='例如 {"command": "rm -rf /tmp/demo"}'
                    value={dryRunArgsText}
                    onChange={(e) => setDryRunArgsText(e.target.value)}
                  />
                </label>
              </div>

              {dryRunError && (
                <div
                  data-testid="dry-run-error"
                  style={{
                    fontSize: 12,
                    color: "var(--status-danger)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <AlertTriangle size={13} />
                  <span>{dryRunError}</span>
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="submit"
                  data-testid="dry-run-submit-btn"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  disabled={dryRunBusy || !hubUrl}
                >
                  {dryRunBusy ? <Loader2 size={12} className="nous-spin" /> : <Play size={12} />}
                  <span>运行模拟评估</span>
                </button>
                {dryRunResult && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => setDryRunResult(null)}
                  >
                    清空结果
                  </button>
                )}
              </div>
            </form>

            {dryRunResult && (
              <div
                data-testid="dry-run-result"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-surface, var(--bg-panel))",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 12, fontWeight: 600 }}>最终决策：</span>
                    {(() => {
                      const meta = formatEffectiveDecisionBadge(dryRunResult.effectiveDecision);
                      return (
                        <span data-testid="dry-run-decision-badge" className={meta.badgeClass}>
                          {meta.label}
                        </span>
                      );
                    })()}
                    <code className="ui-badge mono">{dryRunResult.event}</code>
                    <span className="ui-badge mono">
                      命中 {dryRunResult.matchedHooks.length} 个 Hook
                    </span>
                  </div>
                </div>

                {dryRunResult.matchedHooks.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6 }}>
                    <CheckCircle2 size={13} color="var(--status-ok)" />
                    <span>无匹配的 Hook（默认放行，未产生任何副作用或审计写入）。</span>
                  </div>
                ) : (
                  <div data-testid="dry-run-matched-list" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {dryRunResult.matchedHooks.map((m) => {
                      const actionBadge = formatMatchActionBadge(m.action);
                      return (
                        <div
                          key={m.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            padding: "6px 10px",
                            borderRadius: "var(--radius-sm)",
                            background: "var(--bg-subtle)",
                            fontSize: 11.5,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className={actionBadge.badgeClass}>{actionBadge.label}</span>
                            <span className="ui-badge mono">{m.kind}</span>
                            <strong>{m.name}</strong>
                            {m.matchedPattern && (
                              <code className="ui-badge mono">match: {m.matchedPattern}</code>
                            )}
                            {m.reason && <span style={{ color: "var(--text-muted)" }}>· {m.reason}</span>}
                          </div>
                          <span className="mono" style={{ color: "var(--text-muted)" }}>
                            {m.durationMs}ms
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Filterable Audit Run Explorer (hub_hook_runs) */}
        <div
          data-testid="hook-audit-explorer"
          style={{ display: "flex", flexDirection: "column", gap: 8 }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              最近执行审计（hub_hook_runs）
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {(
                [
                  { id: "all", label: `全部 (${auditCounts.all})`, testId: "hook-audit-filter-all" },
                  { id: "blocked", label: `拦截/拒绝 (${auditCounts.blocked})`, testId: "hook-audit-filter-blocked" },
                  { id: "error", label: `报错 (${auditCounts.error})`, testId: "hook-audit-filter-error" },
                  { id: "allow", label: `放行 (${auditCounts.allow})`, testId: "hook-audit-filter-allow" },
                ] as const
              ).map((pill) => {
                const active = auditFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    data-testid={pill.testId}
                    className={`ui-btn ui-btn-xs ${active ? "ui-btn-primary" : ""}`}
                    onClick={() => setAuditFilter(pill.id)}
                  >
                    {pill.label}
                  </button>
                );
              })}
              <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                <Search
                  size={12}
                  style={{
                    position: "absolute",
                    left: 8,
                    color: "var(--text-muted)",
                    pointerEvents: "none",
                  }}
                />
                <input
                  data-testid="hook-audit-search"
                  className="ui-input"
                  style={{ paddingLeft: 24, height: 26, fontSize: 11.5, width: 170 }}
                  placeholder="搜索 Hook ID / 名称 / 工具"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                />
              </div>
            </div>
          </div>

          {filteredRuns.length === 0 ? (
            <div
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                padding: "10px 12px",
                borderRadius: "var(--radius-sm)",
                border: "1px dashed var(--border-hairline)",
              }}
            >
              {effectiveRuns.length === 0
                ? "暂无执行审计记录（触发真实 Guard 或 Observer Hook 后将记录于此）。"
                : "当前筛选条件下无匹配的审计记录。"}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 260, overflowY: "auto" }}>
              {filteredRuns.map((run) => {
                const expanded = expandedRunId === run.id;
                const hookName = hooksById.get(run.hookId)?.name;
                return (
                  <div
                    key={run.id}
                    data-testid={`hook-audit-row-${run.id}`}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: expanded ? "1px solid var(--border-strong, var(--border-hairline))" : "1px solid transparent",
                      fontSize: 11.5,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedRunId(expanded ? null : run.id)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "6px 10px",
                        background: "transparent",
                        border: "none",
                        color: "inherit",
                        cursor: "pointer",
                        textAlign: "left",
                        width: "100%",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        <span className={formatAuditOutcomeBadgeClass(run.outcome)}>
                          {run.outcome}
                        </span>
                        <code className="mono">{run.eventName}</code>
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {hookName ? `${hookName} (${run.hookId})` : run.hookId}
                        </span>
                        {run.toolName && (
                          <code className="mono" style={{ color: "var(--text-muted)" }}>
                            {run.toolName}
                          </code>
                        )}
                        {run.reason && (
                          <span style={{ color: "var(--text-muted)" }}>· {run.reason}</span>
                        )}
                      </div>
                      <span className="mono" style={{ color: "var(--text-muted)" }}>
                        {run.durationMs}ms
                      </span>
                    </button>

                    {expanded && (
                      <div
                        data-testid={`hook-audit-detail-${run.id}`}
                        className="mono"
                        style={{
                          padding: "8px 12px",
                          borderTop: "1px solid var(--border-hairline)",
                          fontSize: 11,
                          color: "var(--text-secondary)",
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                          gap: 6,
                        }}
                      >
                        <div>runId: {run.id}</div>
                        <div>hookId: {run.hookId}</div>
                        <div>kind: {run.hookKind}</div>
                        <div>event: {run.eventName}</div>
                        <div>outcome: {run.outcome}</div>
                        <div>duration: {run.durationMs}ms</div>
                        <div>sessionId: {run.sessionId ?? "—"}</div>
                        <div>botId: {run.botId ?? "—"}</div>
                        <div>toolName: {run.toolName ?? "—"}</div>
                        <div>time: {new Date(run.createdAt).toLocaleString()}</div>
                        {run.reason && (
                          <div style={{ gridColumn: "1 / -1", whiteSpace: "pre-wrap" }}>
                            reason: {run.reason}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Create / Edit Hook Modal */}
      <Dialog.Root open={modalOpen} onOpenChange={setModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            data-testid="hook-create-modal"
            className="radix-content"
            style={{
              width: "min(620px, calc(100vw - 24px))",
              maxHeight: "calc(100vh - 48px)",
              overflowY: "auto",
              padding: 20,
            }}
            aria-describedby="hook-modal-desc"
          >
            <form
              onSubmit={(e) => void handleSubmitHookForm(e)}
              style={{ display: "flex", flexDirection: "column", gap: 14 }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {isGuardForm ? (
                    <ShieldAlert size={18} color="var(--accent-primary)" />
                  ) : (
                    <Webhook size={18} color="var(--accent-primary)" />
                  )}
                  <div>
                    <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                      {editingHook ? `编辑 Hook · ${editingHook.id}` : "新建 Lifecycle Hook"}
                    </Dialog.Title>
                    <Dialog.Description
                      id="hook-modal-desc"
                      style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-muted)" }}
                    >
                      可视化配置 Declarative Guard 拦截/审批策略或异步 Webhook Observer 通知。
                    </Dialog.Description>
                  </div>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    aria-label="关闭弹窗"
                  >
                    <X size={15} />
                  </button>
                </Dialog.Close>
              </div>

              {/* Starter Presets (Create Mode) */}
              {!editingHook && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 4 }}>
                    <Sparkles size={12} />
                    <span>快捷模板 (Starter Presets)</span>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 6 }}>
                    {HOOK_STARTER_PRESETS.map((preset) => (
                      <button
                        key={preset.key}
                        type="button"
                        data-testid={preset.testId}
                        className="ui-btn ui-btn-xs"
                        style={{
                          flexDirection: "column",
                          alignItems: "flex-start",
                          height: "auto",
                          padding: "8px 10px",
                          textAlign: "left",
                          gap: 3,
                        }}
                        onClick={() => applyStarterPreset(preset)}
                      >
                        <span style={{ fontWeight: 600, fontSize: 12 }}>{preset.label}</span>
                        <span style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400, whiteSpace: "normal", lineHeight: 1.35 }}>
                          {preset.description}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Mode Switcher (Create Mode) */}
              {!editingHook && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    data-testid="hook-mode-guard"
                    className={`ui-btn ui-btn-sm ${formMode === "declarative_guard" ? "ui-btn-primary" : ""}`}
                    style={{ flex: "1 1 160px", justifyContent: "center" }}
                    onClick={() => handleSwitchFormMode("declarative_guard")}
                  >
                    <Shield size={13} />
                    <span>Declarative Guard (拦截/L2)</span>
                  </button>
                  <button
                    type="button"
                    data-testid="hook-mode-observer"
                    className={`ui-btn ui-btn-sm ${formMode === "webhook_observer" ? "ui-btn-primary" : ""}`}
                    style={{ flex: "1 1 160px", justifyContent: "center" }}
                    onClick={() => handleSwitchFormMode("webhook_observer")}
                  >
                    <Eye size={13} />
                    <span>Webhook Observer (异步通知)</span>
                  </button>
                  <button
                    type="button"
                    data-testid="hook-mode-run-recipe"
                    className={`ui-btn ui-btn-sm ${formMode === "run_recipe_observer" ? "ui-btn-primary" : ""}`}
                    style={{ flex: "1 1 180px", justifyContent: "center" }}
                    onClick={() => handleSwitchFormMode("run_recipe_observer")}
                  >
                    <Workflow size={13} />
                    <span>触发自动化配方 (run_recipe)</span>
                  </button>
                </div>
              )}

              {/* ID & Name */}
              <div className="nous-form-grid-2">
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>Hook ID *</span>
                  <input
                    data-testid="hook-form-id"
                    className="ui-input mono"
                    required
                    disabled={Boolean(editingHook)}
                    placeholder="guard-block-rm"
                    value={formId}
                    onChange={(e) => setFormId(e.target.value)}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>显示名称 (Name)</span>
                  <input
                    data-testid="hook-form-name"
                    className="ui-input"
                    placeholder="例如 高危工具拦截"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                  />
                </label>
              </div>

              {/* Events Selector */}
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12, color: "var(--text-secondary)", fontWeight: 500 }}>
                  触发事件 (Events) *
                </span>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {availableFormEvents.map((ev) => {
                    const selected = formEvents.includes(ev);
                    return (
                      <button
                        key={ev}
                        type="button"
                        data-testid={`hook-form-event-${ev}`}
                        className={`ui-btn ui-btn-xs mono ${selected ? "ui-btn-primary" : ""}`}
                        onClick={() => toggleEvent(ev)}
                      >
                        {ev}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Guard Declarative Action */}
              {isGuardForm && !isWebhookForm && (
                <div className="nous-form-grid-2">
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                      命中动作 (Action) *
                    </span>
                    <select
                      data-testid="hook-form-action"
                      className="ui-select"
                      value={formAction}
                      onChange={(e) => setFormAction(e.target.value as GuardFormAction)}
                    >
                      <option value="deny">拦截拒绝 (deny)</option>
                      <option value="require_l2">强制 L2 审批 (require_l2)</option>
                      <option value="allow">显式放行 (allow)</option>
                    </select>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                      失败兜底策略 (Fail Policy)
                    </span>
                    <select
                      data-testid="hook-form-fail-policy"
                      className="ui-select mono"
                      value={formFailPolicy}
                      onChange={(e) =>
                        setFormFailPolicy(e.target.value as "fail_closed" | "fail_open")
                      }
                    >
                      <option value="fail_closed">fail_closed (默认安全收紧)</option>
                      <option value="fail_open">fail_open (出错时放行)</option>
                    </select>
                  </label>
                </div>
              )}

              {/* Webhook URL & Optional Headers */}
              {isWebhookForm && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                      Webhook URL (http / https) *
                    </span>
                    <input
                      data-testid="hook-form-webhook-url"
                      className="ui-input mono"
                      required
                      placeholder="https://hooks.example.com/nous/events"
                      value={formWebhookUrl}
                      onChange={(e) => setFormWebhookUrl(e.target.value)}
                    />
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      自动拒绝环回、链路本地及云元数据地址（如 169.254.169.254 / fe80::/10 / localhost）。
                    </span>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                      自定义请求头 (Optional Headers，每行 Key: Value 或 JSON)
                    </span>
                    <textarea
                      data-testid="hook-form-webhook-headers"
                      className="ui-input mono"
                      rows={2}
                      placeholder={"X-Hook-Source: nous\nX-Env: staging"}
                      value={formWebhookHeaders}
                      onChange={(e) => setFormWebhookHeaders(e.target.value)}
                    />
                  </label>
                </div>
              )}

              {/* Run Recipe Observer Configuration */}
              {isRunRecipeForm && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 160px", gap: 10 }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                        目标自动化配方 (Recipe) *
                      </span>
                      {availableRecipes.length > 0 ? (
                        <select
                          data-testid="hook-form-recipe-slug"
                          className="ui-select mono"
                          value={formRecipeSlug}
                          onChange={(e) => setFormRecipeSlug(e.target.value)}
                        >
                          {availableRecipes.map((r) => (
                            <option key={r.slug} value={r.slug}>
                              {r.name} ({r.slug})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          data-testid="hook-form-recipe-slug"
                          className="ui-input mono"
                          required
                          placeholder="pr-audit-pipeline"
                          value={formRecipeSlug}
                          onChange={(e) => setFormRecipeSlug(e.target.value)}
                        />
                      )}
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                        冷却时间 cooldownMs *
                      </span>
                      <input
                        data-testid="hook-form-recipe-cooldown-ms"
                        type="number"
                        className="ui-input mono"
                        min={100}
                        max={86400000}
                        value={formRecipeCooldownMs}
                        onChange={(e) => setFormRecipeCooldownMs(e.target.value)}
                      />
                    </label>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    严格 Observer-Only 异步触发：内置防抖冷却 (默认 60000ms) 与 maxDepth=1 防递归循环熔断（由 Hook 触发产生的会话绝不再次触发 run_recipe）。
                  </span>
                </div>
              )}

              {/* Matchers */}
              <div className="nous-form-grid-2">
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                    工具匹配 (Tool Pattern，支持 * 或 /regex/)
                  </span>
                  <input
                    data-testid="hook-form-tool-pattern"
                    className="ui-input mono"
                    placeholder="例如 run_command 或 nous_channel_*"
                    value={formToolPattern}
                    onChange={(e) => setFormToolPattern(e.target.value)}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                    内容匹配 (Input Pattern，子串或 /regex/)
                  </span>
                  <input
                    data-testid="hook-form-input-pattern"
                    className="ui-input mono"
                    placeholder="例如 rm -rf 或 /drop\\s+table/i"
                    value={formInputPattern}
                    onChange={(e) => setFormInputPattern(e.target.value)}
                  />
                </label>
              </div>

              {/* Reason */}
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                  原因说明 (Reason，写入审计与拦截提示)
                </span>
                <input
                  data-testid="hook-form-reason"
                  className="ui-input"
                  placeholder="例如 Destructive command blocked by safety guard"
                  value={formReason}
                  onChange={(e) => setFormReason(e.target.value)}
                />
              </label>

              {/* Optional Scope / Priority / Timeout */}
              <div className="nous-form-grid-scope">
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                    限定 Bot (可选 ID/Slug)
                  </span>
                  <input
                    data-testid="hook-form-bot-id"
                    className="ui-input mono"
                    placeholder="留空对全部 Bot 生效"
                    value={formBotId}
                    onChange={(e) => setFormBotId(e.target.value)}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>优先级</span>
                  <input
                    data-testid="hook-form-priority"
                    type="number"
                    className="ui-input mono"
                    min={-1000}
                    max={1000}
                    value={formPriority}
                    onChange={(e) => setFormPriority(e.target.value)}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>超时 (ms)</span>
                  <input
                    data-testid="hook-form-timeout"
                    type="number"
                    className="ui-input mono"
                    min={100}
                    max={10000}
                    value={formTimeoutMs}
                    onChange={(e) => setFormTimeoutMs(e.target.value)}
                  />
                </label>
              </div>

              {formError && (
                <div
                  data-testid="hook-form-error"
                  style={{
                    fontSize: 12,
                    color: "var(--status-danger)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--status-danger-bg)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                  <span>{formError}</span>
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-sm"
                  onClick={() => setModalOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="hook-form-submit"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={formSubmitting}
                >
                  {formSubmitting ? <Loader2 size={13} className="nous-spin" /> : <Plus size={13} />}
                  <span>{editingHook ? "保存修改" : "创建 Hook"}</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
